const OIDC_TOKEN_URL = 'https://account.premierleague.com/as/token';
const OIDC_CLIENT_ID = 'bfcbaf69-aade-4c1b-8f00-c1cb8a193030';
const MAX_FREE_TRANSFERS = 5;

function loginConfigured_() {
  return !!setting_('FPL_REFRESH_TOKEN') && isOn_('GITHUB_WORKFLOW_DISABLED');
}

function liveMode_() {
  return isOn_('LIVE_MODE') && loginConfigured_();
}

function teamId_() {
  const id = setting_('FPL_TEAM_ID');
  if (!/^\d+$/.test(id)) throw new Error('FPL_TEAM_ID is missing or is not a number.');
  return id;
}

/**
 * FPL refresh tokens are single-use: each refresh returns the next one. The lock covers the request and
 * the save, so two runs can never spend the same token.
 */
function accessToken_() {
  return withLock_(() => {
    const cached = readState_('S_ACCESS', null);
    if (cached && cached.token && cached.expires > Date.now() + 2 * MINUTE_MS) return cached.token;
    const res = http_(OIDC_TOKEN_URL, {
      method: 'post',
      payload: { grant_type: 'refresh_token', refresh_token: setting_('FPL_REFRESH_TOKEN'), client_id: OIDC_CLIENT_ID },
      headers: { Accept: 'application/json' },
    });
    if (res.code !== 200) throw new Error('FPL login was refused (HTTP ' + res.code + '). A new FPL_REFRESH_TOKEN is needed.');
    const data = JSON.parse(res.text);
    if (data.refresh_token) props_().setProperty('FPL_REFRESH_TOKEN', data.refresh_token);
    if (!data.access_token) throw new Error('FPL login did not return an access token.');
    writeState_('S_ACCESS', { token: data.access_token, expires: Date.now() + (Number(data.expires_in) || 300) * 1000 });
    return data.access_token;
  });
}

function fplAuthed_(path, body) {
  const options = { headers: { 'X-Api-Authorization': 'Bearer ' + accessToken_(), Accept: 'application/json' } };
  if (body) {
    options.method = 'post';
    options.contentType = 'application/json';
    options.payload = JSON.stringify(body);
  }
  const res = http_(FPL_API + path, options);
  if (res.code < 200 || res.code >= 300) {
    const error = new Error('FPL answered HTTP ' + res.code + ' for ' + path + ' ' + res.text.slice(0, 200));
    error.code = res.code;
    throw error;
  }
  return res.text ? JSON.parse(res.text) : {};
}

function loadGame_() {
  const bootstrap = getJson_(FPL_API + '/bootstrap-static/');
  const fixtures = getJson_(FPL_API + '/fixtures/');
  if (!bootstrap.elements || !bootstrap.events || !Array.isArray(fixtures)) throw new Error('FPL sent data in an unexpected shape.');
  const game = { bootstrap: bootstrap, fixtures: fixtures, byId: {}, teams: {}, index: fixtureIndex_(fixtures) };
  bootstrap.elements.forEach((p) => { game.byId[p.id] = p; });
  bootstrap.teams.forEach((t) => { game.teams[t.id] = t; });
  game.completed = bootstrap.events.filter((ev) => ev.finished).length;
  game.event = nextEvent_(bootstrap.events, Date.now());
  return game;
}

function nextEvent_(events, now) {
  return events.find((ev) => Date.parse(ev.deadline_time) > now) || null;
}

/** Chips for `gw` that the season rules allow and `used` ([{name, event}]) has not spent. */
function openChips_(bootstrap, used, gw) {
  return (bootstrap.chips || [])
    .filter((c) => gw >= c.start_event && gw <= c.stop_event)
    .filter((c) => !used.some((u) => u.name === c.name && u.event >= c.start_event && u.event <= c.stop_event))
    .map((c) => ({ name: c.name, lastGw: c.stop_event }));
}

/** Wildcard and Free Hit weeks keep saved transfers. Other weeks spend what was used, then add one, up to five. */
function estimateFreeTransfers_(history, startedEvent, gw) {
  const chipAt = {};
  history.chips.forEach((c) => { chipAt[c.event] = c.name; });
  let free = 1;
  history.current.filter((h) => h.event > startedEvent && h.event < gw).forEach((h) => {
    if (chipAt[h.event] === 'wildcard' || chipAt[h.event] === 'freehit') return;
    free = Math.min(MAX_FREE_TRANSFERS, Math.max(0, free - h.event_transfers) + 1);
  });
  return free;
}

function sellingPrice_(bought, now) {
  return now > bought ? bought + Math.floor((now - bought) / 2) : now;
}

/** Rebuild the squad from public pages, so advice needs no FPL login. */
function publicTeam_(game) {
  const base = FPL_API + '/entry/' + teamId_();
  const entry = getJson_(base + '/');
  if (!entry.current_event) throw new Error('FPL has not published a gameweek for this team yet.');
  const history = getJson_(base + '/history/');
  const transfers = getJson_(base + '/transfers/');
  let asOf = entry.current_event;
  let page = getJson_(base + '/event/' + asOf + '/picks/');
  if (page.active_chip === 'freehit' && asOf > 1) {
    // A Free Hit squad lasts one week, then the earlier squad comes back.
    asOf -= 1;
    page = getJson_(base + '/event/' + asOf + '/picks/');
  }
  const freeHits = history.chips.filter((c) => c.name === 'freehit').map((c) => c.event);
  const paid = {};
  transfers.slice().sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
    .filter((t) => !freeHits.includes(t.event))
    .forEach((t) => { paid[t.element_in] = t.element_in_cost; });
  return {
    source: 'public',
    asOfGw: asOf,
    name: entry.name,
    picks: page.picks.map((p) => {
      const el = game.byId[p.element];
      if (!el) throw new Error('A player in the squad has left the FPL game (id ' + p.element + ').');
      const bought = paid[p.element] !== undefined ? paid[p.element] : el.now_cost - el.cost_change_start;
      return {
        element: p.element, position: p.position, is_captain: p.is_captain, is_vice_captain: p.is_vice_captain,
        selling_price: sellingPrice_(bought, el.now_cost),
      };
    }),
    bank: page.entry_history.bank,
    freeTransfers: estimateFreeTransfers_(history, entry.started_event, game.event.id),
    chips: openChips_(game.bootstrap, history.chips, game.event.id),
  };
}

function loginTeam_(game) {
  const raw = fplAuthed_('/my-team/' + teamId_() + '/');
  const info = raw.transfers || {};
  return {
    source: 'login',
    picks: raw.picks.map((p) => ({
      element: p.element, position: p.position, is_captain: p.is_captain, is_vice_captain: p.is_vice_captain,
      selling_price: p.selling_price,
    })),
    bank: info.bank || 0,
    freeTransfers: info.limit === null || info.limit === undefined ? 0 : Math.max(0, info.limit - (info.made || 0)),
    chips: (raw.chips || []).filter((c) => c.status_for_entry === 'available')
      .map((c) => ({ name: c.name, lastGw: c.stop_event || game.event.id })),
  };
}

/** The logged-in team when a login is set up, otherwise the public one. A login problem never blocks advice. */
function loadTeam_(game) {
  if (loginConfigured_()) {
    try {
      return loginTeam_(game);
    } catch (err) {
      log_('Login team failed: ' + err.message);
      const team = publicTeam_(game);
      team.warning = 'I could not log in to FPL, so this uses your public team. ' + redact_(err.message);
      return team;
    }
  }
  return publicTeam_(game);
}

function apiTransfer_(move) {
  return { element_in: move.in, element_out: move.out, purchase_price: move.buy, selling_price: move.sell };
}

function postTransfers_(gw, moves, chip) {
  return fplAuthed_('/transfers/', {
    chip: chip === 'wildcard' || chip === 'freehit' ? chip : null,
    confirmed: true, entry: Number(teamId_()), event: gw, transfers: moves.map(apiTransfer_),
  });
}

function postLineup_(picks, chip) {
  return fplAuthed_('/my-team/' + teamId_() + '/', { chip: chip === 'bboost' || chip === '3xc' ? chip : null, picks: picks });
}
