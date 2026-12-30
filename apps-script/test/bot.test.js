const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createBot } = require('./harness');

const snap = JSON.parse(fs.readFileSync(path.join(__dirname, 'snapshot.json')));
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'golden.json')));
const CHAT = '777';
const KEY = 'k'.repeat(64);
const DEADLINE = Date.parse('2027-01-01T18:30:00Z');
const THURSDAY_EVENING = Date.parse('2026-12-31T17:00:00Z'); // 19:00 in Israel
const FINAL = Date.parse('2027-01-01T12:00:00Z'); // 14:00 in Israel, 90 minutes before the cutoff
const byId = new Map(snap.bootstrap.elements.map((p) => [p.id, p]));
const squad = snap.picks.picks.map((p) => p.element);
const clone = (x) => JSON.parse(JSON.stringify(x));
const ok = (body) => ({ code: 200, text: typeof body === 'string' ? body : JSON.stringify(body) });

/** A bot wired to fake FPL, Premier League, Gemini and Telegram servers. `routes` override any of them. */
function world({ now = THURSDAY_EVENING, props = {}, routes = {}, data = snap } = {}) {
  const sent = [];
  const fpl = [];
  const myTeam = {
    picks: data.picks.picks.map((p) => ({ ...p, selling_price: byId.get(p.element).now_cost })),
    transfers: { bank: 29, limit: 1, made: 0 },
    chips: [{ name: 'freehit', status_for_entry: 'available', stop_event: 19 }],
  };
  const state = { myTeam, refreshes: 0, telegram: () => null, gemini: () => ({ code: 503, text: 'busy' }) };
  const base = {
    'fantasy.premierleague.com/api/bootstrap-static/': () => ok(data.bootstrap),
    'fantasy.premierleague.com/api/fixtures/': () => ok(data.fixtures),
    'fantasy.premierleague.com/api/entry/55/history/': () => ok(data.history),
    'fantasy.premierleague.com/api/entry/55/transfers/': () => ok(data.transfers),
    'fantasy.premierleague.com/api/entry/55/event/18/picks/': () => ok(data.picks),
    'fantasy.premierleague.com/api/entry/55/': () => ok(data.entry),
    'fantasy.premierleague.com/api/my-team/55/': (url, o) => {
      if (o.method === 'post') {
        const body = JSON.parse(o.payload);
        fpl.push({ url, body });
        state.myTeam.picks = body.picks.map((p) => ({ ...p, selling_price: byId.get(p.element).now_cost }));
        return ok({});
      }
      return ok(state.myTeam);
    },
    'fantasy.premierleague.com/api/transfers/': (url, o) => {
      const body = JSON.parse(o.payload);
      fpl.push({ url, body });
      body.transfers.forEach((t) => {
        const pick = state.myTeam.picks.find((p) => p.element === t.element_out);
        pick.element = t.element_in;
        pick.selling_price = t.purchase_price;
      });
      return ok({});
    },
    'account.premierleague.com/as/token': () => {
      state.refreshes += 1;
      return ok({ access_token: 'access-' + state.refreshes, refresh_token: 'refresh-' + state.refreshes, expires_in: 3600 });
    },
    'api.premierleague.com/content': () => ok({ content: [] }),
    'generativelanguage.googleapis.com': (url, o) => state.gemini(JSON.parse(o.payload), url),
    'api.telegram.org': (url, o) => {
      const method = url.split('/').pop();
      const body = JSON.parse(o.payload);
      const special = state.telegram(method, body);
      if (special) return special;
      sent.push({ method, ...body });
      return ok({ ok: true, result: { message_id: sent.length } });
    },
    'script.google.com/macros': () => ok('FPL helper is running.'),
  };
  const bot = createBot({
    now,
    props: { TELEGRAM_BOT_TOKEN: '123:SECRETBOT', TELEGRAM_CHAT_ID: CHAT, FPL_TEAM_ID: '55', S_WEBHOOK_KEY: KEY, ...props },
    fetch: (url, options) => {
      const table = { ...base, ...routes };
      const hit = Object.keys(table).filter((k) => url.includes(k)).sort((a, b) => b.length - a.length)[0];
      if (!hit) throw new Error('Unexpected request: ' + url);
      return table[hit](url, options);
    },
  });
  let nextUpdate = 1000;
  const post = (update, key = KEY) => bot.call('doPost', { parameter: { k: key }, postData: { contents: JSON.stringify(update) } });
  const who = { chat: { id: Number(CHAT), type: 'private' }, from: { id: Number(CHAT) } };
  return Object.assign(bot, {
    sent, fpl, world: state, post,
    say: (text) => post({ update_id: nextUpdate++, message: { message_id: 1, ...who, text } }),
    tap: (data, messageId = 9) => post({ update_id: nextUpdate++, callback_query: { id: 'q', from: who.from, message: { message_id: messageId, chat: who.chat }, data } }),
    messages: () => sent.filter((m) => m.method === 'sendMessage'),
    last: () => sent.filter((m) => ['sendMessage', 'editMessageText'].includes(m.method)).at(-1),
  });
}

const LIVE = { LIVE_MODE: 'on', FPL_REFRESH_TOKEN: 'refresh-0', GITHUB_WORKFLOW_DISABLED: 'yes' };
const geminiJson = (body) => ok({ candidates: [{ content: { parts: [{ text: JSON.stringify(body) }] } }] });
const buttons = (message) => message.reply_markup.inline_keyboard.flat();
const press = (w, label) => w.tap(buttons(w.last()).find((b) => b.text.includes(label)).callback_data);

function team(overrides = {}) {
  return {
    picks: snap.picks.picks.map((p) => ({ ...p, selling_price: byId.get(p.element).now_cost })),
    bank: snap.picks.entry_history.bank, freeTransfers: 0, chips: [], ...overrides,
  };
}

// ---------- Planner ----------

test('scores match the original Python planner for every player', () => {
  const scores = world().call('scorePlayers_', snap.bootstrap, snap.fixtures, snap.gw, [1, 0.8, 0.65, 0.5]);
  ['next', 'horizon', 'captain'].forEach((kind, i) => {
    Object.entries(golden.scores[i]).forEach(([id, value]) => {
      assert.ok(Math.abs(scores[kind][id] - value) < 0.0011, `${kind} ${id}: ${scores[kind][id]} vs ${value}`);
    });
  });
});

for (const [name, expected] of Object.entries(golden.cases)) {
  test(`team for "${name}" matches the original Python planner`, () => {
    const w = world();
    const prefs = { captain: expected.captain, bench: expected.bench };
    const proposal = w.call('buildProposal_', team(), snap.bootstrap, snap.fixtures, snap.gw, expected.chip, prefs);
    const plan = w.call('resolvePlan_', proposal, team(), Object.fromEntries(byId));
    assert.equal(plan.error, undefined);
    assert.deepEqual(clone(plan.moves.map((m) => [m.out, m.in])), expected.moves.map((m) => m.slice(0, 2)));
    // Order inside the XI has no meaning. Bench order does.
    const inOrder = (rows) => rows.slice(0, 11).sort((a, b) => a[0] - b[0]).concat(rows.slice(11));
    assert.deepEqual(inOrder(clone(plan.picks.map((p) => [p.element, p.is_captain, p.is_vice_captain]))), inOrder(expected.picks));
    assert.equal(plan.bankAfter, expected.bank);
  });
}

test('suggested transfers are free, affordable, legal and improve the team that plays', () => {
  const w = world();
  for (const freeTransfers of [0, 1, 2, 5]) {
    const t = team({ freeTransfers });
    const proposal = w.call('buildProposal_', t, snap.bootstrap, snap.fixtures, snap.gw, null, {});
    const plan = w.call('resolvePlan_', proposal, t, Object.fromEntries(byId));
    assert.equal(plan.error, undefined);
    assert.ok(plan.moves.length <= Math.min(2, freeTransfers));
    assert.equal(plan.hitPoints, 0);
    assert.ok(plan.bankAfter >= 0);
    plan.moves.forEach((m) => assert.ok(m.gain >= 0.1));
  }
});

test('illegal teams and transfers are refused', () => {
  const w = world();
  const ids = Object.fromEntries(byId);
  const picks = golden.cases.hold.picks.map((p, i) => ({ element: p[0], position: i + 1, is_captain: p[1], is_vice_captain: p[2] }));
  w.call('validatePicks_', picks, ids);
  const bad = (change) => { const copy = clone(picks); change(copy); return () => w.call('validatePicks_', copy, ids); };
  assert.throws(bad((p) => { p[1].element = p[2].element; }), /twice/);
  assert.throws(bad((p) => { p.forEach((x) => { x.is_captain = false; }); }), /one captain/);
  assert.throws(bad((p) => { [p[0].element, p[12].element] = [p[12].element, p[0].element]; }), /formation/);
  assert.throws(bad((p) => p.pop()), /15 players/);
  const out = team().picks[0];
  const inn = snap.bootstrap.elements.find((p) => p.element_type === byId.get(out.element).element_type && !squad.includes(p.id));
  const move = { out: out.element, in: inn.id, sell: out.selling_price, buy: inn.now_cost };
  assert.throws(() => w.call('validateTransfers_', team(), [move], ids, null), /free transfer/);
  assert.throws(() => w.call('validateTransfers_', team({ freeTransfers: 1 }), [{ ...move, buy: 1 }], ids, null), /price/);
  assert.throws(() => w.call('validateTransfers_', team({ freeTransfers: 1, bank: -500 }), [move], ids, null), /Not enough money/);
});

// ---------- Public squad ----------

test('the public squad gets selling prices, chips and free transfers without a login', () => {
  const w = world();
  w.run('var g = loadGame_(); var t = publicTeam_(g);');
  assert.equal(w.run('t.picks.length'), 15);
  assert.equal(w.call('sellingPrice_', 50, 55), 52);
  assert.equal(w.call('sellingPrice_', 50, 48), 48);
  const free = (transfers, chips = []) => w.call('estimateFreeTransfers_',
    { current: transfers.map((n, i) => ({ event: i + 1, event_transfers: n })), chips }, 1, transfers.length + 1);
  assert.equal(free([0]), 1);
  assert.equal(free([0, 0]), 2);
  assert.equal(free([0, 1]), 1);
  assert.equal(free([0, 0, 0, 0, 0, 0, 0]), 5);
  assert.equal(free([0, 0, 9], [{ event: 3, name: 'wildcard' }]), 2);
  assert.equal(w.call('openChips_', snap.bootstrap, [{ name: 'wildcard', event: 4 }], 19).some((c) => c.name === 'wildcard'), false);
  assert.equal(w.call('openChips_', snap.bootstrap, [{ name: 'wildcard', event: 4 }], 20).some((c) => c.name === 'wildcard'), true);
});

test('after a Free Hit week the earlier squad is used', () => {
  const w = world({
    routes: {
      'fantasy.premierleague.com/api/entry/55/event/18/picks/': () => ok({ ...snap.picks, active_chip: 'freehit', picks: [] }),
      'fantasy.premierleague.com/api/entry/55/event/17/picks/': () => ok(snap.picks),
    },
  });
  assert.equal(w.run('publicTeam_(loadGame_()).asOfGw'), 17);
});

// ---------- Schedule ----------

test('send times follow each deadline, in Israel time, across midweek, weekend and summer time', () => {
  const w = world();
  const at = (iso) => {
    const t = w.call('sendTimes_', { deadline_time: iso });
    return [t.first, t.final, t.cutoff].map((ms) => w.call('israelTime_', ms));
  };
  assert.deepEqual(at('2027-01-01T18:30:00Z'), ['Thu 31 Dec 19:00', 'Fri 1 Jan 14:00', 'Fri 1 Jan 15:30']);
  assert.deepEqual(at('2027-01-05T18:00:00Z'), ['Mon 4 Jan 19:00', 'Tue 5 Jan 13:30', 'Tue 5 Jan 15:00']);
  assert.deepEqual(at('2027-01-16T11:00:00Z'), ['Fri 15 Jan 19:00', 'Sat 16 Jan 06:30', 'Sat 16 Jan 08:00']);
  assert.deepEqual(at('2027-03-26T17:30:00Z'), ['Thu 25 Mar 19:00', 'Fri 26 Mar 14:00', 'Fri 26 Mar 15:30']);
});

test('every remaining gameweek gets two messages, both at least 5 hours early, when only the clock moves', () => {
  const upcoming = snap.bootstrap.events.filter((ev) => Date.parse(ev.deadline_time) > THURSDAY_EVENING);
  const data = clone(snap);
  const w = world({ data, now: THURSDAY_EVENING - 60 * 60 * 1000 });
  const log = [];
  const end = Date.parse(upcoming.at(-1).deadline_time) + 1000;
  // Only the scheduling is under test, so a light delivery stands in for building 40 messages.
  w.run(`deliver_ = (event, key) => { markSent_(event.id, key, { state: 'sent', at: Date.now() }); delivered.push([event.id, key, Date.now()]); }; var delivered = [];`);
  for (; w.clock.now < end; w.clock.now += 15 * 60 * 1000) w.call('tick');
  log.push(...clone(w.run('delivered')));
  assert.deepEqual(log.map((d) => [d[0], d[1]]), upcoming.flatMap((ev) => [[ev.id, 'first'], [ev.id, 'final']]));
  log.forEach(([id, , at]) => {
    const deadline = Date.parse(upcoming.find((ev) => ev.id === id).deadline_time);
    assert.ok(deadline - at >= 5 * 3600 * 1000 + 60 * 60 * 1000, `GW${id} left ${(deadline - at) / 3600000} hours`);
  });
});

test('each version is sent once even when the clock keeps running', () => {
  const w = world();
  for (let i = 0; i < 4; i++) { w.call('tick'); w.clock.now += 15 * 60 * 1000; }
  assert.equal(w.messages().length, 1);
  assert.match(w.messages()[0].text, /GW19 advice: first version/);
  w.clock.now = FINAL;
  for (let i = 0; i < 4; i++) { w.call('tick'); w.clock.now += 15 * 60 * 1000; }
  assert.equal(w.messages().length, 2);
  assert.match(w.messages()[1].text, /final version/);
});

test('a quiet run makes no requests', () => {
  const w = world({ now: THURSDAY_EVENING - 5 * 3600 * 1000 });
  w.call('tick');
  const before = w.calls.length;
  w.clock.now += 15 * 60 * 1000;
  w.call('tick');
  assert.equal(w.calls.length, before);
});

test('a failed run is recovered by the next one', () => {
  let down = true;
  const w = world({ routes: { 'fantasy.premierleague.com/api/fixtures/': () => (down ? { code: 503, text: '' } : ok(snap.fixtures)) } });
  assert.throws(() => w.call('tick'));
  assert.equal(w.messages().length, 0);
  down = false;
  w.clock.now += 15 * 60 * 1000;
  w.call('tick');
  assert.equal(w.messages().length, 1);
});

test('a Telegram refusal is retried, and a run that died while sending is retried after its claim goes stale', () => {
  const w = world();
  w.world.telegram = (method) => (method === 'sendMessage' ? { code: 429, text: '{"ok":false,"description":"Too Many Requests"}' } : null);
  assert.throws(() => w.call('tick'));
  assert.equal(w.state('S_SENT')[19].first, undefined);
  w.world.telegram = (method) => { if (method === 'sendMessage') throw new Error('timeout'); return null; };
  assert.throws(() => w.call('tick'));
  assert.equal(w.state('S_SENT')[19].first.state, 'sending');
  w.world.telegram = () => null;
  w.clock.now += 5 * 60 * 1000;
  w.call('tick');
  assert.equal(w.messages().length, 0);
  w.clock.now += 10 * 60 * 1000;
  w.call('tick');
  assert.equal(w.messages().length, 1);
});

test('repeated failures before the cutoff produce one honest warning, and the advice still follows', () => {
  let down = true;
  const w = world({ now: FINAL, routes: { 'fantasy.premierleague.com/api/entry/55/': () => (down ? { code: 503, text: '' } : ok(snap.entry)) } });
  for (let i = 0; i < 4; i++) { try { w.call('tick'); } catch (err) { /* Apps Script records it */ } w.clock.now += 15 * 60 * 1000; }
  assert.equal(w.messages().length, 1);
  assert.match(w.messages()[0].text, /could not prepare your advice yet/);
  down = false;
  w.call('tick');
  assert.match(w.last().text, /final version/);
});

test('a missed final is sent late with a warning, and nothing is sent after the deadline', () => {
  const late = world({ now: DEADLINE - 2 * 3600 * 1000 });
  late.call('tick');
  assert.match(late.last().text, /Less than 5 hours to go/);
  const over = world({ now: DEADLINE + 1000 });
  over.call('tick');
  assert.equal(over.messages().length, 0);
});

test('a moved deadline is noticed before sending', () => {
  const data = clone(snap);
  const w = world({ data, now: FINAL - 60 * 60 * 1000 });
  w.call('tick');
  w.sent.length = 0;
  data.bootstrap.events.find((ev) => ev.id === 19).deadline_time = '2027-01-02T18:30:00Z';
  w.clock.now = FINAL;
  w.call('tick');
  assert.equal(w.messages().length, 0);
});

// ---------- Advice text ----------

test('advice is complete and useful with no Gemini key', () => {
  const w = world();
  w.call('tick');
  const { text } = w.last();
  for (const part of ['Fri 1 Jan 15:30', 'Transfers', 'Captain:', 'Vice-captain:', 'Starting XI', 'Bench, in order', 'Why', 'Form ', 'difficulty', 'Injuries and team news']) assert.ok(text.includes(part), part);
  assert.equal(w.calls.some((c) => c.url.includes('generativelanguage')), false);
  assert.ok(w.call('visibleLength_', text) <= 3900);
});

test('Gemini wording is used, but its invented injuries and numbers are removed', () => {
  const w = world({ props: { GEMINI_API_KEY: 'gem-secret' } });
  w.world.gemini = (body) => {
    const picks = JSON.parse(body.contents[0].parts[0].text).picks;
    return geminiJson({
      summary: 'A calm week with a strong captain.',
      picks: picks.map((p, i) => ({ id: p.id, reason: ['He is in great form at home.', 'He has a hamstring injury.', 'He has scored 987 goals.'][i % 3] })),
    });
  };
  w.call('tick');
  const { text } = w.last();
  assert.match(text, /A calm week with a strong captain/);
  assert.match(text, /He is in great form at home/);
  assert.doesNotMatch(text, /hamstring|987/);
});

test('advice is sent when every Gemini model fails', () => {
  const w = world({ props: { GEMINI_API_KEY: 'gem-secret' } });
  w.call('tick');
  assert.match(w.last().text, /Starting XI/);
  assert.equal(w.calls.filter((c) => c.url.includes('generativelanguage')).length, 3);
});

test('FPL flags and club quotes are shown with source and date, and old or unrelated news is not', () => {
  const data = clone(snap);
  const flagged = data.bootstrap.elements.find((p) => p.id === squad[5]);
  Object.assign(flagged, { status: 'd', chance_of_playing_next_round: 50, news: 'Knee injury - 50% chance of playing', news_added: '2026-12-30T10:00:00Z' });
  const club = data.bootstrap.teams.find((t) => t.id === flagged.team);
  const item = (title, at, url) => ({ title, publishFrom: Date.parse(at), hotlinkUrl: url, tags: [{ label: 'OptaID_t' + club.code }] });
  const w = world({
    data,
    now: FINAL,
    routes: {
      'api.premierleague.com/content': () => ok({ content: [item('Boss update', '2027-01-01T10:00:00Z', 'https://club.example/new'), item('Old update', '2026-12-20T10:00:00Z', 'https://club.example/old')] }),
      'club.example/new': () => ok(`<p>The boss has provided an update on ${flagged.second_name}.</p><p>${flagged.second_name} trained on Thursday &amp; is available for selection.</p>`),
    },
  });
  w.call('tick');
  const { text } = w.last();
  assert.match(text, /Knee injury - 50% chance of playing \(FPL, 30 Dec\)/);
  assert.match(text, /trained on Thursday &amp; is available for selection/);
  assert.match(text, /https:\/\/club\.example\/new/);
  assert.equal(w.calls.some((c) => c.url.includes('/old')), false);
});

test('a surname shared inside a club is not matched to either player', () => {
  const w = world();
  const names = (web, all) => clone(w.call('uniqueNames_', all.find((p) => p.web_name === web), all));
  const player = (id, first, second, web) => ({ id, first_name: first, second_name: second, web_name: web, known_name: '' });
  assert.deepEqual(names('Gomes', [player(1, 'João', 'Gomes', 'Gomes'), player(2, 'Toti', 'Gomes', 'Toti')]), ['joao gomes']);
});

test('when the club news feed is down the message says so', () => {
  const w = world({ routes: { 'api.premierleague.com/content': () => ({ code: 500, text: '' }) } });
  w.call('tick');
  assert.match(w.last().text, /could not reach the club news feed/);
});

// ---------- Webhook ----------

test('every webhook answer is plain HTML, never a ContentService redirect', () => {
  const w = world();
  assert.equal(w.say('help').kind, 'html');
  assert.equal(w.post({ update_id: 1 }, 'wrong').kind, 'html');
  assert.equal(w.call('doPost', undefined).kind, 'html');
  assert.equal(w.call('doGet').kind, 'html');
  assert.equal(fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8').includes('ContentService.'), false);
});

test('a wrong key, a missing key, another chat and another sender are all ignored', () => {
  const w = world();
  const message = (chat, from) => ({ update_id: Math.floor(Math.random() * 1e9), message: { chat: { id: chat }, from: { id: from }, text: 'help' } });
  w.post(message(777, 777), 'x'.repeat(64));
  w.post(message(777, 777), '');
  w.post(message(1, 1));
  w.post(message(777, 1));
  w.post({ update_id: 5, callback_query: { id: 'q', from: { id: 1 }, message: { message_id: 1, chat: { id: 777 } }, data: 'review' } });
  assert.equal(w.sent.length, 0);
  const noKey = world({ props: { S_WEBHOOK_KEY: '' } });
  noKey.post(message(777, 777), '');
  assert.equal(noKey.sent.length, 0);
});

test('a repeated update_id is handled once', () => {
  const w = world();
  const update = { update_id: 42, message: { chat: { id: 777 }, from: { id: 777 }, text: 'help' } };
  w.post(update);
  w.post(update);
  assert.equal(w.messages().length, 1);
});

test('an error becomes a readable reply without secrets', () => {
  const w = world({ routes: { 'fantasy.premierleague.com/api/bootstrap-static/': () => { throw new Error('bad address https://x/bot123:SECRETBOT/y'); } } });
  w.say('advice');
  assert.match(w.last().text, /did not work/);
  assert.doesNotMatch(w.last().text + w.logs.join(), /SECRETBOT/);
});

// ---------- Chat ----------

test('plain messages are understood without Gemini', () => {
  const w = world();
  const parse = (text) => { const r = clone(w.call('parseMessage_', text)); return r && [r.intent, ...(r.names || []), ...(r.chip !== undefined ? [r.chip] : [])]; };
  const cases = {
    'Team advice': ['advice'], 'Who should I start?': ['advice'], '/preview': ['advice'], 'Who should I captain?': ['captain_options'],
    'Injury news': ['news'], Status: ['status'], '/start': ['help'], help: ['help'], 'yes': ['confirm_hint'],
    'captain Haaland': ['captain', 'haaland'], '/cap Rogers': ['captain', 'rogers'], 'make Palmer my captain': ['captain', 'palmer'],
    'vice captain Rice': ['vice', 'rice'], 'please bench Virgil': ['bench', 'virgil'], 'start Hill': ['start', 'hill'],
    'sell Isak for Watkins': ['transfer', 'isak', 'watkins'], '/swap Robinson > Vuskovic': ['transfer', 'robinson', 'vuskovic'],
    'bring in Saka for Rice': ['transfer', 'rice', 'saka'], 'use my wildcard': ['chip', 'wildcard'], 'cancel wildcard': ['chip', null],
    'is Saka fit?': ['player', 'saka'], 'Palmer or Rice?': ['compare', 'palmer', 'rice'], 'should I captain Salah or Haaland': ['compare', 'salah', 'haaland'],
    'forget my changes': ['clear'],
  };
  for (const [text, expected] of Object.entries(cases)) assert.deepEqual(parse(text), expected, text);
  for (const text of ['should I captain Salah?', "don't captain Haaland", 'when should I use my wildcard?', 'captain Salah unless he is injured']) assert.equal(parse(text), null, text);
});

test('an instruction changes the advice, is remembered for the scheduled message, and can be undone', () => {
  const w = world();
  const starter = byId.get(golden.cases.hold.picks[4][0]);
  w.say('captain ' + starter.web_name);
  assert.ok(w.messages().some((m) => m.text.includes('Noted for GW19') && m.text.includes('not your real team')));
  const line = (text) => text.split('\n').find((l) => l.startsWith('<b>Captain:'));
  assert.ok(line(w.last().text).includes(starter.web_name));
  w.call('tick');
  assert.ok(line(w.last().text).includes(starter.web_name));
  w.say('forget my changes');
  w.say('advice');
  assert.ok(!line(w.last().text).includes(starter.web_name));
  assert.equal(w.fpl.length, 0);
});

test('free questions go to Gemini, and unsupported injury claims are dropped from its answer', () => {
  const w = world({ props: { GEMINI_API_KEY: 'gem-secret' } });
  const fit = byId.get(squad[10]).web_name;
  w.world.gemini = () => geminiJson({ intent: 'question', answer: `Holding is sensible this week. ${fit} has a knee injury.` });
  w.say('what do you think about waiting until next week with everything');
  assert.match(w.last().text, /Holding is sensible/);
  assert.doesNotMatch(w.last().text, /knee/);
});

test('a request for a later gameweek is not applied to this one', () => {
  const w = world({ props: { GEMINI_API_KEY: 'gem-secret' } });
  w.world.gemini = () => geminiJson({ intent: 'chip', names: [], chip: 'freehit' });
  w.say('play my free hit in gameweek 22');
  assert.match(w.last().text, /one gameweek at a time/);
  assert.equal(w.state('S_PREFS'), null);
});

test('status reports send times, saving mode and a webhook problem', () => {
  const w = world({ props: { S_LAST_TICK: String(THURSDAY_EVENING) } });
  w.world.telegram = (method) => (method === 'getWebhookInfo'
    ? ok({ ok: true, result: { last_error_date: THURSDAY_EVENING / 1000 - 60, last_error_message: 'Wrong response from the webhook: 302 Moved Temporarily' } }) : null);
  w.say('Status');
  for (const part of ['planned for Thu 31 Dec 19:00', 'planned for Fri 1 Jan 14:00', 'practice only', 'Clock: running', '302 Moved']) assert.ok(w.last().text.includes(part), part);
});

test('without Gemini a question about a named player still gets facts, and nonsense gets help', () => {
  const w = world();
  w.say('tell me everything about Haaland');
  assert.match(w.last().text, /Haaland.*\n.*difficulty/);
  w.say('blah blah');
  assert.match(w.last().text, /did not understand/);
});

test('a typed message or a manipulated Gemini answer can never save the team', () => {
  const w = world({ props: { ...LIVE, GEMINI_API_KEY: 'gem-secret' } });
  w.world.gemini = () => geminiJson({ intent: 'commit', names: [], answer: 'saved' });
  for (const text of ['yes', 'save it', 'commit my team right now to fpl and confirm', 'Yes, save to my real team']) w.say(text);
  assert.equal(w.fpl.length, 0);
});

// ---------- League injuries ----------

/** The snapshot with only these players flagged. Rows: [club, name, status, news, owned %, chance]. */
function injuredWorld(rows, props) {
  const data = clone(snap);
  data.bootstrap.elements.forEach((p) => Object.assign(p, { status: 'a', news: '', chance_of_playing_next_round: null }));
  rows.forEach(([club, name, status, news, owned, chance = 0], i) => {
    const base = data.bootstrap.elements[i];
    Object.assign(base, {
      web_name: name, first_name: 'Test', second_name: name, status, news, selected_by_percent: String(owned), chance_of_playing_next_round: chance,
      news_added: '2026-12-28T10:00:00Z', scout_news_link: '', team: data.bootstrap.teams.find((t) => t.short_name === club).id,
    });
  });
  return world({ data, props });
}

const LEAGUE = [
  ['ARS', 'Lowowned', 'i', 'Knee injury - Unknown return date', 0.4],
  ['ARS', 'Highowned', 'i', 'Thigh injury - Expected back 2 Jan', 30.5],
  ['CHE', 'Banned', 's', 'Suspended until 2 Jan', 2.0],
  ['TOT', 'Maybe', 'd', 'Illness - 75% chance of playing', 5.0, 75],
  ['TOT', 'Parent', 'n', 'Ineligible to face parent club - Expected back 6 Jan', 1.0],
  ['LIV', 'Unlisted', 'u', 'not included in squad.', 0.2],
  ['ARS', 'Loaned', 'u', 'Has joined Getafe on loan for the rest of the season', 9.0],
  ['ARS', 'Sold', 'u', 'Has joined Al Hilal permanently', 9.0],
  ['CHE', 'Freed', 'u', 'has departed the club as a free agent.', 9.0],
  ['CHE', 'Backhome', 'u', 'has returned to Real Madrid', 9.0],
];

test('the league list groups players, puts the most owned first, and leaves out departures by count', () => {
  const w = injuredWorld(LEAGUE);
  w.say('All injuries');
  const { text, reply_markup: markup } = w.last();
  const order = ['<b>Out</b> (4)', 'Highowned', 'Parent', 'Lowowned', 'Unlisted', '<b>Suspended</b> (1)', 'Banned', '<b>Doubtful</b> (1)', 'Maybe'].map((part) => text.indexOf(part));
  assert.ok(order.every((at, i) => at > (i ? order[i - 1] : 0)), order.join());
  assert.match(text, /Highowned<\/b> \(ARS, 30\.5%\): Thigh injury - Expected back 2 Jan \(28 Dec\)/);
  assert.doesNotMatch(text, /Loaned|Sold|Freed|Backhome|not shown/);
  assert.match(text, /Not listed: 4 players who have left or gone on loan/);
  assert.match(text, /Source: FPL/);
  assert.equal(markup.inline_keyboard.flat().length, 20);
  assert.ok(markup.inline_keyboard.flat().some((b) => b.text === 'ARS 2'));
});

test('a long league list says how many are hidden, and the club pages together show everyone', () => {
  const clubs = snap.bootstrap.teams.map((t) => t.short_name);
  const rows = Array.from({ length: 400 }, (_, i) => [clubs[i % 20], 'Player' + String(i).padStart(3, '0') + 'x', ['i', 's', 'd'][i % 3],
    'A rather long injury description that FPL might write one day - Unknown return date', (400 - i) / 10]);
  const w = injuredWorld(rows);
  w.say('all injuries');
  const overview = w.last();
  assert.ok(w.call('visibleLength_', overview.text) <= 3900);
  const shown = overview.text.match(/Player\d{3}x/g).length;
  assert.equal(Number(/(\d+) more are not shown/.exec(overview.text)[1]), 400 - shown);
  assert.match(overview.text, /Tap a club below to see everyone there/);
  const seen = new Set();
  buttons(overview).forEach((b) => {
    w.sent.length = 0;
    w.tap(b.callback_data, 5);
    const pages = w.sent.filter((m) => m.text && m.method !== 'answerCallbackQuery');
    pages.forEach((m) => {
      assert.ok(w.call('visibleLength_', m.text) <= 3900);
      (m.text.match(/Player\d{3}x/g) || []).forEach((name) => seen.add(name));
    });
  });
  assert.equal(seen.size, 400);
});

test('a club page that does not fit continues in another message without losing anyone', () => {
  const rows = Array.from({ length: 60 }, (_, i) => ['ARS', 'Player' + String(i).padStart(3, '0') + 'x', 'i', 'A rather long injury description that FPL might write - Unknown return date', 1]);
  const w = injuredWorld(rows);
  w.say('Arsenal injuries');
  assert.ok(w.messages().length > 1);
  assert.equal(w.messages().flatMap((m) => m.text.match(/Player\d{3}x/g) || []).length, 60);
});

test('browsing clubs edits the list in place, and the advice button opens a new message', () => {
  const w = injuredWorld(LEAGUE);
  w.tap('inj', 3);
  assert.equal(w.last().method, 'sendMessage');
  const arsenal = buttons(w.last()).find((b) => b.text.startsWith('ARS'));
  w.tap(arsenal.callback_data, 4);
  assert.equal(w.last().method, 'editMessageText');
  assert.equal(w.last().message_id, 4);
  assert.match(w.last().text, /Injuries and bans: Arsenal/);
  assert.doesNotMatch(w.last().text, /Banned|Maybe/);
  press(w, 'All clubs');
  assert.match(w.last().text, /all clubs/);
  w.tap('inj:999', 4);
  assert.match(w.last().text, /all clubs/);
});

test('injury phrases reach the squad, the league, a club or a player without Gemini', () => {
  const w = injuredWorld(LEAGUE);
  const intent = (text) => clone(w.call('parseMessage_', text));
  for (const text of ['All injuries', 'show me all the injuries', 'league injuries', 'who is injured in the league?', 'injuries across the league', 'every injury in the premier league', 'suspended players']) assert.equal(intent(text).intent, 'all_news', text);
  for (const text of ['Injury news', 'injuries', 'any injuries?', 'latest injury news', 'my injuries', 'are all my players injured?']) assert.equal(intent(text).intent, 'news', text);
  for (const text of ['captain Salah unless he is injured', 'sell all injured players']) assert.equal(intent(text), null, text);
  for (const [text, club] of [['Arsenal injuries', 'Arsenal'], ['all Arsenal injuries', 'Arsenal'], ["Arsenal's injuries", 'Arsenal'], ['who is injured at Spurs?', 'Spurs'],
    ['any Villa injuries', 'Aston Villa'], ['man united team news', 'Man Utd'], ['injuries at Nottingham Forest', 'Nott&#39;m Forest'], ['Leeds injuries', 'Leeds']]) {
    w.say(text);
    assert.ok(w.last().text.includes('Injuries and bans: ' + club.replace('&#39;', "'")), text + ' -> ' + w.last().text.slice(0, 80));
  }
  assert.match(w.last().text, /no injured, suspended or doubtful players/);
  w.say('Highowned injury news');
  assert.match(w.last().text, /Highowned<\/b> \(ARS.*Thigh injury/s);
});

test('the buttons are visible: on the keyboard and under the advice', () => {
  const w = world();
  w.say('help');
  assert.deepEqual(clone(w.last().reply_markup.keyboard[1].map((b) => b.text)), ['Injury news', 'All injuries']);
  w.say('Team advice');
  assert.ok(buttons(w.last()).some((b) => b.text === 'All injuries' && b.callback_data === 'inj'));
});

// ---------- Saving ----------

test('practice mode is the default and never posts to FPL or logs in', () => {
  for (const props of [{}, { LIVE_MODE: 'on' }, { LIVE_MODE: 'on', FPL_REFRESH_TOKEN: 'refresh-0' }, { ...LIVE, LIVE_MODE: '' }]) {
    const w = world({ props });
    w.tap('review');
    assert.match(w.last().text, /Practice mode/);
    press(w, 'Practice save');
    assert.match(w.last().text, /nothing was sent to FPL/);
    assert.equal(w.fpl.length, 0);
    if (!props.GITHUB_WORKFLOW_DISABLED) assert.equal(w.world.refreshes, 0);
  }
});

test('live mode saves once after the button, with the payload FPL expects', () => {
  const w = world({ props: LIVE });
  w.tap('review');
  assert.match(w.last().text, /real FPL team/);
  assert.equal(w.fpl.length, 0);
  const go = buttons(w.last()).find((b) => b.text === 'Yes, save to my real team').callback_data;
  w.tap(go);
  w.tap(go);
  assert.match(w.last().text, /no longer active/);
  assert.ok(w.sent.some((m) => /<b>Saved\.<\/b>/.test(m.text || '')));
  assert.equal(w.fpl.filter((c) => c.url.includes('my-team')).length, 1);
  const transfers = w.fpl.find((c) => c.url.endsWith('/transfers/'));
  assert.deepEqual(Object.keys(transfers.body).sort(), ['chip', 'confirmed', 'entry', 'event', 'transfers']);
  assert.equal(transfers.body.entry, 55);
  assert.equal(transfers.body.event, 19);
  const lineup = w.fpl.find((c) => c.url.includes('my-team')).body;
  assert.equal(lineup.picks.length, 15);
  assert.equal(lineup.picks.filter((p) => p.is_captain).length, 1);
});

test('switches change what is saved, and cancel saves nothing', () => {
  const w = world({ props: LIVE });
  w.tap('review');
  press(w, '→');
  press(w, 'Yes, save');
  assert.equal(w.fpl.some((c) => c.url.endsWith('/transfers/')), false);
  assert.equal(w.fpl.length, 1);
  const other = world({ props: LIVE });
  other.tap('review');
  const go = buttons(other.last()).find((b) => b.text.startsWith('Yes')).callback_data;
  press(other, 'Cancel');
  other.tap(go);
  assert.equal(other.fpl.length, 0);
});

test('a save stops when the team changed, the review is old, or the deadline passed', () => {
  const changed = world({ props: LIVE });
  changed.tap('review');
  changed.world.myTeam.transfers.bank += 1;
  press(changed, 'Yes, save');
  assert.match(changed.last().text, /changed since this review/);
  const old = world({ props: LIVE });
  old.tap('review');
  old.clock.now += 3 * 3600 * 1000;
  press(old, 'Yes, save');
  assert.match(old.last().text, /no longer active/);
  const late = world({ props: LIVE, now: DEADLINE - 60 * 1000 });
  late.tap('review');
  late.clock.now += 2 * 60 * 1000;
  press(late, 'Yes, save');
  assert.match(late.last().text, /deadline has passed/);
  assert.equal(changed.fpl.length + old.fpl.length + late.fpl.length, 0);
});

test('a half-finished save is reported and never repeated', () => {
  const w = world({ props: LIVE, routes: { 'fantasy.premierleague.com/api/my-team/55/': (url, o) => (o.method === 'post' ? { code: 500, text: 'busy' } : ok(w.world.myTeam)) } });
  w.tap('review');
  press(w, 'Yes, save');
  assert.match(w.last().text, /did not finish.*transfers went through/s);
  assert.equal(w.calls.filter((c) => c.options.method === 'post' && c.url.includes('my-team')).length, 1);
});

test('the rotated login token is saved, refreshed under the lock, and reused until it expires', () => {
  const w = world({ props: LIVE });
  w.run('accessToken_(); accessToken_();');
  assert.equal(w.world.refreshes, 1);
  assert.equal(w.store.get('FPL_REFRESH_TOKEN'), 'refresh-1');
  assert.ok(w.calls.filter((c) => c.url.includes('/as/token')).every((c) => c.locked));
  w.clock.now += 3600 * 1000;
  w.run('accessToken_()');
  assert.equal(w.store.get('FPL_REFRESH_TOKEN'), 'refresh-2');
});

test('a broken login falls back to the public team and says so', () => {
  const w = world({ props: LIVE, routes: { 'account.premierleague.com/as/token': () => ({ code: 400, text: '{"error":"invalid_grant"}' }) } });
  w.call('tick');
  assert.match(w.last().text, /could not log in to FPL/);
  assert.match(w.last().text, /Starting XI/);
});

// ---------- Setup ----------

test('setup registers one trigger and a secret webhook, and can be repeated', () => {
  const w = world({ props: { S_WEBHOOK_KEY: '', WEB_APP_URL: 'https://script.google.com/macros/s/abc/exec' } });
  w.call('setup');
  const first = w.sent.find((m) => m.method === 'setWebhook');
  assert.match(first.url, /\/exec\?k=[0-9a-f]{64}$/);
  w.call('setup');
  assert.equal(w.triggers.length, 1);
  assert.equal(w.triggers[0].minutes, 15);
  assert.equal(w.sent.filter((m) => m.method === 'setWebhook').at(-1).url, first.url);
  assert.match(w.last().text, /ready/);
});

test('setup is the first function in the file, where the Run menu starts', () => {
  const code = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');
  assert.equal(/^function (\w+[^_\W])\(/m.exec(code)[1], 'setup');
});

test('setup explains what is missing', () => {
  const url = 'https://script.google.com/macros/s/abc/exec';
  assert.throws(() => world({ props: { FPL_TEAM_ID: '' } }).call('setup'), /FPL_TEAM_ID/);
  assert.throws(() => world().call('setup'), /WEB_APP_URL/);
  assert.throws(() => world({ props: { WEB_APP_URL: url }, routes: { 'script.google.com/macros': () => ({ code: 302, text: '' }) } }).call('setup'), /Anyone/);
  const w = world({ props: { TELEGRAM_CHAT_ID: '', WEB_APP_URL: url } });
  w.world.telegram = (method) => (method === 'getUpdates' ? ok({ ok: true, result: [{ message: { chat: { id: 777, type: 'private', first_name: 'Faine' } } }] }) : null);
  assert.throws(() => w.call('setup'), /777 \(Faine\)/);
});
