// First in Code.gs on purpose: the editor's Run menu starts on the first function.

/** Run this once from the editor, and again after changing any script property. Safe to repeat. */
function setup() {
  const missing = ['TELEGRAM_BOT_TOKEN', 'FPL_TEAM_ID'].filter((n) => !setting_(n));
  if (missing.length) throw new Error('Add these script properties first: ' + missing.join(', '));
  const url = setting_('WEB_APP_URL');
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
