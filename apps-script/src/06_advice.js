const CHIP_NAMES = { wildcard: 'Wildcard', freehit: 'Free Hit', bboost: 'Bench Boost', '3xc': 'Triple Captain' };
const CUTOFF_HOURS = 5;
const MAX_MESSAGE = 3900;

function prefsFor_(gw) {
  const saved = (readState_('S_PREFS', {}) || {})[gw] || {};
  return {
    captain: saved.captain || null, vice: saved.vice || null, chip: saved.chip || null,
    start: saved.start || [], bench: saved.bench || [], transfers: saved.transfers || [],
  };
}

function fixtureText_(game, player, gw) {
  const games = (game.index[player.team] || {})[gw] || [];
  if (!games.length) return 'no match';
  return games.map((g) => (g.home ? 'home to ' : 'away at ') + game.teams[g.opponent].name + ' (difficulty ' + g.difficulty + '/5)').join(' and ');
}

/** The checked facts about one player. Gemini sees these and nothing else. */
function playerFacts_(game, id, gw) {
  const p = game.byId[id];
  return {
    id: id,
    name: p.web_name,
    club: game.teams[p.team].name,
    position: POSITION[p.element_type],
    price: money_(p.now_cost),
    form: num_(p.form),
    points_per_game: num_(p.points_per_game),
    expected_goals_and_assists_per_90: num_(p.expected_goal_involvements_per_90),
    expected_goals_conceded_per_90: num_(p.expected_goals_conceded_per_90),
    minutes_played_percent: Math.round(minutesShare_(p, game.completed) * 100),
    penalties: p.penalties_order === 1,
    fixture: fixtureText_(game, p, gw),
  };
}

function plainReason_(facts) {
  const bits = ['Form ' + facts.form.toFixed(1)];
  if (facts.position === 'GK' || facts.position === 'DEF') bits.push(facts.expected_goals_conceded_per_90.toFixed(2) + ' expected goals conceded per 90');
  if (facts.position !== 'GK') bits.push(facts.expected_goals_and_assists_per_90.toFixed(2) + ' expected goals + assists per 90');
  bits.push(facts.minutes_played_percent + '% of minutes');
  if (facts.penalties) bits.push('first-choice penalty taker');
  const fixture = facts.fixture === 'no match' ? 'No match this gameweek' : facts.fixture[0].toUpperCase() + facts.fixture.slice(1);
  return fixture + '. ' + bits.join(', ') + '.';
}

/** Everything one message needs. Throws only when FPL data or the squad cannot be loaded. */
function buildAdvice_(game, team) {
  const gw = game.event.id;
  const prefs = prefsFor_(gw);
  let chip = prefs.chip;
  const notes = [];
  if (chip && !team.chips.some((c) => c.name === chip)) {
    notes.push(CHIP_NAMES[chip] + ' is not available for this gameweek, so I left it out.');
    chip = null;
  }
  const proposal = buildProposal_(team, game.bootstrap, game.fixtures, gw, chip, prefs);
  const plan = resolvePlan_(proposal, team, game.byId);
  if (plan.error) throw new Error('I could not build a legal team: ' + plan.error);
  team.chips.filter((c) => c.lastGw - gw <= 2 && c.name !== chip).forEach((c) => {
    notes.push(CHIP_NAMES[c.name] + (c.lastGw === gw ? ' expires after this gameweek.' : ' expires after GW' + c.lastGw + '.'));
  });
  if (team.warning) notes.push(team.warning);
  if (team.source === 'public') {
    notes.push('Based on your GW' + team.asOfGw + ' squad. Free transfers are my estimate, and changes you made since then are not visible to me, so check both in the FPL app.');
  }
  return {
    game: game, team: team, gw: gw, proposal: proposal, plan: plan, notes: proposal.notes.concat(notes),
    news: { quotes: {}, stories: [], failed: false }, words: { summary: '', reasons: {} },
  };
}

function keyPicks_(advice) {
  const plan = advice.plan;
  const scores = advice.proposal.scores;
  const captain = plan.picks.find((p) => p.is_captain).element;
  const vice = plan.picks.find((p) => p.is_vice_captain).element;
  const outfield = plan.picks.filter((p) => p.position <= 11 && advice.game.byId[p.element].element_type !== 1);
  const rows = [];
  const add = (id, role) => { if (!rows.some((r) => r.id === id)) rows.push({ id: id, role: role }); };
  const manyMoves = plan.moves.length > 3;
  plan.moves.slice().sort((a, b) => b.gain - a.gain).slice(0, manyMoves ? 4 : 3).forEach((m) => add(m.in, 'Transfer in'));
  add(captain, 'Captain');
  add(vice, 'Vice-captain');
  outfield.map((p) => p.element).sort((a, b) => scores.next[b] - scores.next[a]).slice(0, 4).forEach((id) => add(id, 'Starts'));
  const closest = outfield.map((p) => p.element).sort((a, b) => scores.next[a] - scores.next[b])[0];
  add(closest, 'Close call, starts');
  return rows;
}

/** Slower extras: official club news and Gemini wording. Both are optional. */
function enrichAdvice_(advice) {
  const ids = advice.team.picks.map((p) => p.element).concat(advice.plan.moves.map((m) => m.in));
  advice.news = clubNews_(advice.game, ids, advice.gw);
  advice.words = explainPicks_(advice.gw, keyPicks_(advice).map((row) =>
    Object.assign({ role: row.role }, playerFacts_(advice.game, row.id, advice.gw))));
  return advice;
}

function newsLines_(game, ids, news) {
  const lines = [];
  ids.forEach((id) => {
    const p = game.byId[id];
    const flag = fplFlag_(p);
    const quote = news.quotes[id];
    if (!flag && !quote) return;
    const bits = [];
    if (flag) {
      const source = flag.url ? '<a href="' + escapeHtml_(flag.url) + '">club link</a>' : '';
      bits.push(escapeHtml_(flag.text) + ' (FPL' + (flag.at ? ', ' + flag.at : '') + (source ? ', ' + source : '') + ')');
    }
    if (quote) {
      bits.push('“' + escapeHtml_(quote.text) + '” (<a href="' + escapeHtml_(quote.url) + '">' + escapeHtml_(quote.club) + '</a>, ' + israelDay_(quote.at) + ')');
    }
    lines.push('• <b>' + escapeHtml_(p.web_name) + '</b>: ' + bits.join(' '));
  });
  return lines;
}

function whyMove_(move) {
  if (move.why === 'yours') return 'your choice';
  if (move.why === 'flagged') return 'replaces an unavailable player';
  return 'adds ' + move.gain.toFixed(1) + ' to your team score over the next gameweeks';
}

function renderAdvice_(advice, title) {
  const game = advice.game;
  const plan = advice.plan;
  const deadline = Date.parse(game.event.deadline_time);
  const cutoff = deadline - CUTOFF_HOURS * HOUR_MS;
  const label = (id) => escapeHtml_(game.byId[id].web_name) + ' (' + game.teams[game.byId[id].team].short_name + ')';
  const doubt = (id) => (fplFlag_(game.byId[id]) ? '*' : '');
  const shortName = (p) => escapeHtml_(game.byId[p.element].web_name) + doubt(p.element) + (p.is_captain ? ' (C)' : p.is_vice_captain ? ' (V)' : '');
  const xi = plan.picks.filter((p) => p.position <= 11);
  const bench = plan.picks.filter((p) => p.position > 11);

  const head = ['<b>GW' + advice.gw + ' advice' + (title ? ': ' + escapeHtml_(title) : '') + '</b>'];
  if (Date.now() < cutoff) {
    head.push('Make changes by <b>' + israelTime_(cutoff) + '</b>. The deadline is ' + israelTime_(deadline) + ' (Israel time).');
  } else {
    head.push('<b>Less than ' + CUTOFF_HOURS + ' hours to go.</b> The deadline is ' + israelTime_(deadline) + ' (Israel time). FPL may be slow, so act now.');
  }
  if (advice.words.summary) head.push('', escapeHtml_(advice.words.summary));

  const team = ['', '<b>Transfers</b> (' + advice.team.freeTransfers + ' free, ' + money_(advice.team.bank) + ' in the bank)'];
  if (plan.chip) team.push('Chip: <b>' + CHIP_NAMES[plan.chip] + '</b>');
  if (plan.moves.length) {
    plan.moves.forEach((m) => team.push('• ' + label(m.out) + ' → <b>' + label(m.in) + '</b>, ' + money_(m.buy) + ', ' + whyMove_(m)));
  } else {
    team.push('None. Save the free transfer: no swap gains enough.');
  }
  const captain = plan.picks.find((p) => p.is_captain);
  const vice = plan.picks.find((p) => p.is_vice_captain);
  team.push('', '<b>Captain:</b> ' + label(captain.element), '<b>Vice-captain:</b> ' + label(vice.element), '', '<b>Starting XI</b>');
  [1, 2, 3, 4].forEach((type) => {
    team.push(POSITION[type] + ': ' + xi.filter((p) => game.byId[p.element].element_type === type).map(shortName).join(', '));
  });
  team.push('<b>Bench, in order:</b> ' + bench.map(shortName).join(', '));

  const why = keyPicks_(advice).map((row) => '• <b>' + escapeHtml_(game.byId[row.id].web_name) + '</b> (' + row.role.toLowerCase() + '): '
    + escapeHtml_(advice.words.reasons[row.id] || plainReason_(playerFacts_(game, row.id, advice.gw))));
  const ids = plan.picks.map((p) => p.element).concat(plan.moves.map((m) => m.out));
  const news = newsLines_(game, ids, advice.news);
  if (!news.length) news.push('FPL lists no problems for these players.');
  if (advice.news.failed) news.push('I could not reach the club news feed, so this is FPL news only.');
  const notes = advice.notes.map((n) => '• ' + escapeHtml_(n));

  // One message is one delivery, so shorten the longest optional parts instead of splitting.
  for (;;) {
    const text = [].concat(head, team, ['', '<b>Why</b>'], why, ['', '<b>Injuries and team news</b>' + (news.some((l) => l[0] === '•') ? ' (* in the team above)' : '')], news,
      notes.length ? ['', '<b>Good to know</b>'].concat(notes) : []).join('\n');
    if (visibleLength_(text) <= MAX_MESSAGE) return text;
    if (why.length > 3) why.pop();
    else if (news.length > 3) news.pop();
    else if (notes.length) notes.pop();
    else return text;
  }
}

function adviceButtons_() {
  return {
    inline_keyboard: [
      [{ text: 'Review and save this team', callback_data: 'review' }],
      [{ text: 'Injury news', callback_data: 'news' }, { text: 'All injuries', callback_data: 'inj' }],
      [{ text: 'Captain options', callback_data: 'captain' }, { text: 'Refresh', callback_data: 'advice' }],
      [{ text: 'Open FPL', url: 'https://fantasy.premierleague.com/transfers' }],
    ],
  };
}

function loadAdvice_() {
  const game = loadGame_();
  if (!game.event) return null;
  return buildAdvice_(game, loadTeam_(game));
}
