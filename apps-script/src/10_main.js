const FIRST_HOUR = 19;
const FINAL_MARGIN_MS = 90 * MINUTE_MS;
const CALENDAR_TTL_MS = 3 * HOUR_MS;
const STALE_CLAIM_MS = 10 * MINUTE_MS;

/** First: 19:00 Israel time on the evening before the cutoff day. Final: 90 minutes before the cutoff. */
function sendTimes_(event) {
  const deadline = Date.parse(event.deadline_time);
  const cutoff = deadline - CUTOFF_HOURS * HOUR_MS;
  return { first: israelHour_(cutoff, -1, FIRST_HOUR), final: cutoff - FINAL_MARGIN_MS, cutoff: cutoff, deadline: deadline };
}

/** Which message is due now: 'first', 'final' or null. A missed final is still sent, late, until the deadline. */
function dueMessage_(event, sent, now) {
  const times = sendTimes_(event);
  const open = (key) => {
    const entry = sent[key];
    return !entry || (entry.state === 'sending' && now - entry.at > STALE_CLAIM_MS);
  };
  if (now >= times.deadline || now < times.first) return null;
  if (now >= times.final) return open('final') ? 'final' : null;
  return open('first') ? 'first' : null;
}

function calendar_() {
  const cached = readState_('S_CALENDAR', null);
  const now = Date.now();
  if (cached && now - cached.at < CALENDAR_TTL_MS && cached.events.length) return cached.events;
  try {
    const events = getJson_(FPL_API + '/bootstrap-static/').events
      .filter((ev) => Date.parse(ev.deadline_time) > now)
      .map((ev) => ({ id: ev.id, deadline_time: ev.deadline_time }));
    writeState_('S_CALENDAR', { at: now, events: events });
    return events;
  } catch (err) {
    if (cached) return cached.events; // An old calendar beats missing a deadline.
    throw err;
  }
}

/** Runs every 15 minutes. Almost every run reads a few properties and stops. */
function tick() {
  props_().setProperty('S_LAST_TICK', String(Date.now()));
  const event = nextEvent_(calendar_(), Date.now());
  if (!event) return;
  const due = dueMessage_(event, readState_('S_SENT', {})[event.id] || {}, Date.now());
  if (due) deliver_(event, due);
}

function deliver_(event, key) {
  let html;
  let markup;
  try {
    const advice = loadAdvice_();
    // The deadline may have moved since the calendar was saved.
    if (!advice || advice.gw !== event.id || dueMessage_(advice.game.event, {}, Date.now()) !== key) {
      props_().deleteProperty('S_CALENDAR');
      return;
    }
    enrichAdvice_(advice);
    html = renderAdvice_(advice, key === 'first' ? 'first version' : 'final version');
    markup = adviceButtons_();
  } catch (err) {
    log_('Advice failed: ' + err.message);
    if (!warnOnce_(event, key, err)) throw err;
    return;
  }

  // Claim just before sending. If this run dies in between, the claim goes stale and a later run sends again.
  const claimed = withLock_(() => {
    const all = readState_('S_SENT', {});
    const entry = all[event.id] || {};
    if (dueMessage_(event, entry, Date.now()) !== key) return false;
    entry[key] = { state: 'sending', at: Date.now() };
    writeState_('S_SENT', { [event.id]: entry });
    return true;
  });
  if (!claimed) return;
  try {
    const id = send_(html, markup);
    markSent_(event.id, key, { state: 'sent', at: Date.now(), message: id });
  } catch (err) {
    if (err.rejected) markSent_(event.id, key, null);
    throw err;
  }
}

function markSent_(gw, key, entry) {
  updateState_('S_SENT', {}, (all) => {
    all[gw] = all[gw] || {};
    if (entry) all[gw][key] = entry;
    else delete all[gw][key];
  });
}

/** After three failed tries at the final message, say so once. Later runs keep trying to send the real advice. */
function warnOnce_(event, key, err) {
  const id = event.id + ':' + key;
  const state = updateState_('S_FAILS', {}, (s) => ({ id: id, count: s.id === id ? s.count + 1 : 1, warned: s.id === id && s.warned }));
  if (key !== 'final' || state.count < 3 || state.warned) return false;
  send_('<b>GW' + event.id + ': I could not prepare your advice yet.</b> I will keep trying. The deadline is '
    + israelTime_(event.deadline_time) + ' (Israel time), so check your team in the FPL app.\n' + escapeHtml_(redact_(err.message)));
  updateState_('S_FAILS', {}, (s) => { s.warned = true; });
  return true;
}

/** Plain HTML, because a ContentService reply is a redirect, which Telegram counts as a failure and retries. */
function reply_() {
  return HtmlService.createHtmlOutput('FPL helper is running.');
}

function doGet() {
  return reply_();
}

function sameText_(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isOwner_(update) {
  const owner = setting_('TELEGRAM_CHAT_ID');
  const query = update.callback_query;
  const message = query ? query.message : update.message;
  const from = query ? query.from : message && message.from;
  return !!owner && !!message && !!message.chat && !!from && String(message.chat.id) === owner && String(from.id) === owner;
}

/** True the first time an update_id is seen. */
function claimUpdate_(id) {
  return withLock_(() => {
    const seen = readState_('S_UPDATES', []);
    if (seen.includes(id)) return false;
    writeState_('S_UPDATES', seen.concat([id]).slice(-200));
    return true;
  });
}

/**
 * Telegram webhook. Apps Script cannot read request headers, so the secret travels in the URL (?k=...).
 * Strangers get the same reply as everyone else and nothing happens.
 */
function doPost(e) {
  try {
    if (!sameText_(String((e && e.parameter && e.parameter.k) || ''), setting_('S_WEBHOOK_KEY'))) return reply_();
    const update = JSON.parse(e.postData.contents);
    if (!Number.isInteger(update.update_id) || !isOwner_(update) || !claimUpdate_(update.update_id)) return reply_();
    try {
      if (update.callback_query) handleButton_(update.callback_query);
      else if (typeof update.message.text === 'string') handleText_(update.message.text);
      else send_('I can only read text messages.');
    } catch (err) {
      log_('Message failed: ' + (err.stack || err.message));
      send_('Sorry, that did not work: ' + escapeHtml_(redact_(err.message)) + '\nPlease try again in a minute.');
    }
  } catch (err) {
    log_('Webhook problem: ' + err.message);
  }
  return reply_();
}

/** Run this once from the editor, and again after changing any script property. Safe to repeat. */
function setup() {
  const missing = ['TELEGRAM_BOT_TOKEN', 'FPL_TEAM_ID'].filter((n) => !setting_(n));
  if (missing.length) throw new Error('Add these script properties first: ' + missing.join(', '));
  const url = setting_('WEB_APP_URL') || String(ScriptApp.getService().getUrl() || '');
  if (!setting_('TELEGRAM_CHAT_ID')) {
    telegram_('deleteWebhook', {});
    const chats = telegram_('getUpdates', { timeout: 0 }).map((u) => u.message).filter((m) => m && m.chat.type === 'private')
      .map((m) => m.chat.id + ' (' + (m.chat.first_name || '') + ')');
    throw new Error(chats.length ? 'Add the script property TELEGRAM_CHAT_ID. People who wrote to the bot: ' + Array.from(new Set(chats)).join(', ')
      : 'Send any message to your bot in Telegram, then run setup again to see your chat ID.');
  }
  if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(url)) throw new Error('Add the script property WEB_APP_URL. It is the web app link that ends in /exec, under Deploy > Manage deployments.');
  const page = http_(url, { followRedirects: false });
  if (page.code !== 200) {
    throw new Error('The web app is not open to Telegram (HTTP ' + page.code + '). In Deploy > Manage deployments set "Execute as" to Me and "Who has access" to Anyone.');
  }

  const game = loadGame_();
  if (!game.event) throw new Error('FPL shows no upcoming gameweek.');
  const team = loadTeam_(game);
  let news = 'working';
  try {
    getJson_(INJURY_FEED);
  } catch (err) {
    news = 'not reachable, FPL news only';
  }
  const gemini = !setting_('GEMINI_API_KEY') ? 'no key, built-in wording'
    : askGemini_('Reply with ok set to true.', {}, { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, 30) ? 'working' : 'not answering, built-in wording';

  if (!setting_('S_WEBHOOK_KEY')) props_().setProperty('S_WEBHOOK_KEY', (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  telegram_('setWebhook', {
    url: url + '?k=' + setting_('S_WEBHOOK_KEY'), allowed_updates: ['message', 'callback_query'], drop_pending_updates: true, max_connections: 5,
  });
  ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === 'tick').forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(15).create();
  props_().setProperty('S_LAST_TICK', String(Date.now()));

  const times = sendTimes_(game.event);
  send_([
    '<b>Your FPL helper is ready.</b>',
    'Team: ' + escapeHtml_(team.name || 'read through your FPL login'),
    'Next: GW' + game.event.id + ', deadline ' + israelTime_(times.deadline) + ' (Israel time)',
    'First advice: ' + israelTime_(times.first) + '. Final advice: ' + israelTime_(times.final) + '.',
    'Club news: ' + news + '. Gemini: ' + gemini + '.',
    'Saving: ' + (liveMode_() ? 'real team, only after you tap the save button' : 'practice only'),
    '', 'Tap <b>Team advice</b> below to try it.',
  ].join('\n'));
  log_('Setup finished. Check Telegram for a message from your bot.');
}

/** Turns the helper off: no more scheduled messages or replies. */
function stop() {
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  telegram_('deleteWebhook', {});
  log_('Stopped. Run setup to start again.');
}
