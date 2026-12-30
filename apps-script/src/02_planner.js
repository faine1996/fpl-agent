// Port of src/fpl_agent/planner.py and guards.py. test/golden.json pins the scores, lineup, captain and chip
// rebuilds to the Python output. Ordinary transfers differ on purpose: gain is measured on the whole squad.
const FDR_MULT = { 1: 1.25, 2: 1.12, 3: 1.0, 4: 0.88, 5: 0.76 };
const HORIZON_WEIGHTS_4 = [1.0, 0.8, 0.65, 0.5];
const HORIZON_WEIGHTS_6 = [1.0, 0.85, 0.72, 0.6, 0.5, 0.42];
const MIN_TRANSFER_GAIN = 1.5;
const HIT_TRANSFER_GAIN = 4.5;
const MIN_CANDIDATE_AVAIL = 0.75;
const CAPTAIN_CEILING_MULT = { 1: 0.0, 2: 0.9, 3: 1.08, 4: 1.12 };
const SQUAD_LIMITS = { 1: 2, 2: 5, 3: 5, 4: 3 };
const START_LIMITS = { 1: [1, 1], 2: [3, 5], 3: [2, 5], 4: [1, 3] };
const MAX_PER_CLUB = 3;
const MAX_HITS = 0;
const BENCH_WEIGHT = 0.1;
const POSITION = { 1: 'GK', 2: 'DEF', 3: 'MID', 4: 'FWD' };

function countBy_(ids, fn) {
  const out = {};
  ids.forEach((id) => {
    out[fn(id)] = (out[fn(id)] || 0) + 1;
  });
  return out;
}

function chance_(player) {
  const raw = player.chance_of_playing_next_round;
  return raw === null || raw === undefined || raw === '' ? null : parseInt(raw, 10);
}

/** [availability for the next gameweek, availability for later gameweeks] */
function availability_(player) {
  const status = player.status || 'a';
  const chance = chance_(player);
  if (status === 'a') return [chance !== null ? chance / 100 : 1, 1];
  if (status === 'd') {
    const next = chance !== null ? chance / 100 : 0.5;
    return [next, Math.max(0.75, next)];
  }
  if (status === 's') {
    const news = String(player.news || '').toLowerCase();
    return [0, news.includes('3') || news.includes('three') || news.includes('violent') ? 0.35 : 0.75];
  }
  return [0, 0.15];
}

function fixtureIndex_(fixtures) {
  const idx = {};
  const add = (team, event, entry) => {
    idx[team] = idx[team] || {};
    idx[team][event] = idx[team][event] || [];
    idx[team][event].push(entry);
  };
  fixtures.forEach((fx) => {
    if (fx.event === null || fx.event === undefined) return;
    add(fx.team_h, fx.event, { difficulty: fx.team_h_difficulty || 3, home: true, opponent: fx.team_a });
    add(fx.team_a, fx.event, { difficulty: fx.team_a_difficulty || 3, home: false, opponent: fx.team_h });
  });
  return idx;
}

function minutesShare_(player, completedEvents) {
  return completedEvents > 0 ? Math.min(1, (player.minutes || 0) / (completedEvents * 90)) : 1;
}

function scorePlayers_(bootstrap, fixtures, gw, weights) {
  const completed = bootstrap.events.filter((ev) => ev.finished).length;
  const idx = fixtureIndex_(fixtures);
  const events = weights.map((_, i) => gw + i).filter((ev) => ev <= 38);
  const scores = { next: {}, horizon: {}, captain: {} };
  bootstrap.elements.forEach((pl) => {
    const xgi = num_(pl.expected_goal_involvements_per_90);
    const xgc = num_(pl.expected_goals_conceded_per_90);
    const underlying = pl.element_type <= 2 ? Math.max(0, 1.8 - xgc) * 1.1 + xgi * 3 : xgi * 4.5;
    let base = 0.5 * num_(pl.form) + 0.35 * num_(pl.points_per_game) + 0.15 * underlying;
    if (completed > 0) base *= 0.55 + 0.45 * minutesShare_(pl, completed);
    const avail = availability_(pl);
    let nextFactor = 1;
    const perGw = events.map((ev, i) => {
      const games = (idx[pl.team] || {})[ev] || [];
      const factor = games.reduce((sum, g) => sum + (FDR_MULT[g.difficulty] || 1) + (g.home ? 0.05 : -0.04), 0);
      if (i === 0) nextFactor = factor;
      return Math.max(0, base * factor * avail[i === 0 ? 0 : 1]);
    });
    const next = perGw.length ? perGw[0] : 0;
    scores.next[pl.id] = round_(next, 3);
    scores.horizon[pl.id] = round_(perGw.reduce((sum, s, i) => sum + s * weights[i], 0), 3);
    scores.captain[pl.id] = round_(
      (next + xgi * 2.5 * nextFactor * avail[0]) * CAPTAIN_CEILING_MULT[pl.element_type], 3);
  });
  return scores;
}

function rankCaptains_(starters, scores, byId) {
  const outfield = starters.filter((id) => byId[id].element_type !== 1);
  return (outfield.length >= 2 ? outfield : starters)
    .slice()
    .sort((a, b) => scores.captain[b] - scores.captain[a] || scores.next[b] - scores.next[a]);
}

function pickCaptains_(starters, scores, byId, prefs) {
  const ranked = rankCaptains_(starters, scores, byId);
  const captain = starters.includes(prefs.captain) ? prefs.captain : ranked.find((id) => id !== prefs.vice) || ranked[0];
  const vice = starters.includes(prefs.vice) && prefs.vice !== captain ? prefs.vice : ranked.find((id) => id !== captain);
  return [captain, vice];
}

function asPicks_(ordered, captain, vice) {
  return ordered.map((id, i) => ({
    element: id, position: i + 1, is_captain: id === captain, is_vice_captain: id === vice,
  }));
}

/** The legal starting XI with the highest total `priority`, plus everyone left over. */
function bestEleven_(squad, byId, priority) {
  const byType = { 1: [], 2: [], 3: [], 4: [] };
  squad.forEach((id) => byType[byId[id].element_type].push(id));
  Object.values(byType).forEach((group) => group.sort((a, b) => priority(b) - priority(a)));

  let best = null;
  for (let d = 3; d <= 5; d++) {
    for (let m = 2; m <= 5; m++) {
      const f = 10 - d - m;
      if (f < 1 || f > 3) continue;
      const xi = [byType[1][0]].concat(byType[2].slice(0, d), byType[3].slice(0, m), byType[4].slice(0, f));
      const total = xi.reduce((sum, id) => sum + priority(id), 0);
      if (!best || total > best.total) best = { total: total, xi: xi, d: d, m: m, f: f };
    }
  }
  return {
    xi: best.xi, total: best.total, keeper: byType[1][1],
    bench: byType[2].slice(best.d).concat(byType[3].slice(best.m), byType[4].slice(best.f)),
  };
}

function pickLineup_(squad, scores, byId, prefs) {
  // Someone the user wants as captain or vice has to start.
  const start = new Set((prefs.start || []).concat([prefs.captain, prefs.vice]));
  const bench = new Set((prefs.bench || []).filter((id) => !start.has(id)));
  const best = bestEleven_(squad, byId, (id) => scores.next[id] + (start.has(id) ? 1000 : bench.has(id) ? -1000 : 0));
  const benchOutfield = best.bench
    .sort((a, b) => (bench.has(a) ? 1 : 0) - (bench.has(b) ? 1 : 0) || scores.next[b] - scores.next[a]);
  const cv = pickCaptains_(best.xi, scores, byId, prefs);
  return asPicks_(best.xi.concat([best.keeper], benchOutfield), cv[0], cv[1]);
}

/** What a squad is worth over the coming gameweeks. Bench players count a little, the spare goalkeeper not at all. */
function squadValue_(squad, horizon, byId) {
  const best = bestEleven_(squad, byId, (id) => horizon[id]);
  return best.total + BENCH_WEIGHT * best.bench.reduce((sum, id) => sum + horizon[id], 0);
}

function rebuildSquad_(team, bootstrap, byId, objective, lockedIn) {
  const sell = {};
  team.picks.forEach((p) => { sell[p.element] = p.selling_price; });
  const cost = (id) => (sell[id] !== undefined ? sell[id] : byId[id].now_cost);
  const locked = new Set(lockedIn);
  const squad = [];
  const clubs = {};
  const types = {};
  const add = (el) => {
    squad.push(el.id);
    types[el.element_type] = (types[el.element_type] || 0) + 1;
    clubs[el.team] = (clubs[el.team] || 0) + 1;
  };
  Array.from(locked).sort((a, b) => a - b).forEach((id) => {
    const el = byId[id];
    if ((types[el.element_type] || 0) < SQUAD_LIMITS[el.element_type] && (clubs[el.team] || 0) < MAX_PER_CLUB) add(el);
  });
  [1, 2, 3, 4].forEach((type) => {
    const usable = (p) => (availability_(p)[0] >= MIN_CANDIDATE_AVAIL ? 0 : 1);
    bootstrap.elements
      .filter((p) => p.element_type === type && !squad.includes(p.id))
      .sort((a, b) => usable(a) - usable(b) || cost(a.id) - cost(b.id))
      .forEach((p) => {
        if ((types[type] || 0) < SQUAD_LIMITS[type] && (clubs[p.team] || 0) < MAX_PER_CLUB) add(p);
      });
  });

  let budget = team.picks.reduce((sum, p) => sum + p.selling_price, 0) + team.bank
    - squad.reduce((sum, id) => sum + cost(id), 0);
  const pool = { 1: [], 2: [], 3: [], 4: [] };
  bootstrap.elements.forEach((el) => {
    const avail = availability_(el);
    if (avail[0] >= MIN_CANDIDATE_AVAIL || avail[1] >= 0.9) pool[el.element_type].push(el);
  });
  ['ratio', 'raw'].forEach((phase) => {
    for (let round = 0; round < 50; round++) {
      let best = null;
      let bestMetric = 1e-6;
      squad.forEach((out, i) => {
        if (locked.has(out)) return;
        const outEl = byId[out];
        pool[outEl.element_type].forEach((cand) => {
          if (squad.includes(cand.id)) return;
          const diff = cost(cand.id) - cost(out);
          if (diff > budget) return;
          if (cand.team !== outEl.team && (clubs[cand.team] || 0) >= MAX_PER_CLUB) return;
          const gain = objective[cand.id] - objective[out];
          if (gain <= 0.05) return;
          const metric = phase === 'ratio' && diff > 0 ? gain / Math.max(1, diff) : gain;
          if (metric > bestMetric) {
            bestMetric = metric;
            best = { i: i, out: out, in: cand.id, diff: diff };
          }
        });
      });
      if (!best) break;
      clubs[byId[best.out].team] -= 1;
      clubs[byId[best.in].team] = (clubs[byId[best.in].team] || 0) + 1;
      squad[best.i] = best.in;
      budget -= best.diff;
    }
  });

  const old = team.picks.map((p) => p.element);
  const moves = [];
  [1, 2, 3, 4].forEach((type) => {
    const outs = old.filter((id) => !squad.includes(id) && byId[id].element_type === type)
      .sort((a, b) => objective[a] - objective[b]);
    const ins = squad.filter((id) => !old.includes(id) && byId[id].element_type === type)
      .sort((a, b) => objective[b] - objective[a]);
    outs.forEach((out, i) => {
      const gain = round_(objective[ins[i]] - objective[out], 2);
      moves.push({ out: out, in: ins[i], sell: sell[out], buy: byId[ins[i]].now_cost, gain: gain, why: 'rebuild' });
    });
  });
  return moves;
}

/**
 * team: { picks: [{element, position, is_captain, is_vice_captain, selling_price}], bank, freeTransfers, chips }
 * prefs: { captain, vice, start: [], bench: [], transfers: [{out, in}] } with player ids
 */
function buildProposal_(team, bootstrap, fixtures, gw, chip, prefs) {
  const byId = {};
  bootstrap.elements.forEach((p) => { byId[p.id] = p; });
  const clubName = (id) => bootstrap.teams.find((t) => t.id === id).short_name;
  const name = (id) => byId[id].web_name;
  const scores = scorePlayers_(bootstrap, fixtures, gw, chip === 'wildcard' ? HORIZON_WEIGHTS_6 : HORIZON_WEIGHTS_4);
  const notes = [];
  const moves = [];
  const sell = {};
  team.picks.forEach((p) => { sell[p.element] = p.selling_price; });

  if (chip === 'wildcard' || chip === 'freehit') {
    const objective = chip === 'freehit' ? scores.next : scores.horizon;
    const locked = (prefs.transfers || []).map((t) => t.in);
    rebuildSquad_(team, bootstrap, byId, objective, locked).forEach((m) => moves.push(m));
  } else {
    const working = new Set(team.picks.map((p) => p.element));
    const clubs = countBy_(Array.from(working), (id) => byId[id].team);
    const bought = new Set();
    let bank = team.bank;
    const apply = (move) => {
      moves.push(move);
      working.delete(move.out);
      working.add(move.in);
      bought.add(move.in);
      clubs[byId[move.out].team] -= 1;
      clubs[byId[move.in].team] = (clubs[byId[move.in].team] || 0) + 1;
      bank -= move.buy - move.sell;
    };

    (prefs.transfers || []).forEach((t) => {
      const label = name(t.out) + ' to ' + name(t.in);
      const out = byId[t.out];
      const inn = byId[t.in];
      if (!working.has(t.out) || working.has(t.in)) notes.push('Skipped your transfer ' + label + ': it does not fit the current squad.');
      else if (out.element_type !== inn.element_type) notes.push('Skipped your transfer ' + label + ': they play different positions.');
      else if (inn.now_cost - sell[t.out] > bank) notes.push('Skipped your transfer ' + label + ': not enough money.');
      else if (inn.team !== out.team && (clubs[inn.team] || 0) >= MAX_PER_CLUB) notes.push('Skipped your transfer ' + label + ': you already have 3 players from ' + clubName(inn.team) + '.');
      else {
        apply({
          out: t.out, in: t.in, sell: sell[t.out], buy: inn.now_cost,
          gain: round_(scores.horizon[t.in] - scores.horizon[t.out], 2), why: 'yours',
        });
      }
    });

    const slots = Math.max(0, Math.min(team.freeTransfers + MAX_HITS, 2) - moves.length);
    for (let step = 0; step < slots; step++) {
      const isHit = moves.length >= team.freeTransfers;
      const before = squadValue_(Array.from(working), scores.horizon, byId);
      let best = null;
      Array.from(working).sort((a, b) => a - b).filter((id) => !bought.has(id)).forEach((out) => {
        const outEl = byId[out];
        const forced = availability_(outEl)[0] === 0 && ['i', 'u', 'n'].includes(outEl.status);
        const threshold = isHit ? HIT_TRANSFER_GAIN : forced ? 0.1 : MIN_TRANSFER_GAIN;
        const inn = bootstrap.elements
          .filter((cand) => cand.element_type === outEl.element_type && !working.has(cand.id))
          .filter((cand) => cand.now_cost <= sell[out] + bank && availability_(cand)[0] >= MIN_CANDIDATE_AVAIL)
          .filter((cand) => cand.team === outEl.team || (clubs[cand.team] || 0) < MAX_PER_CLUB)
          .reduce((top, cand) => (!top || scores.horizon[cand.id] > scores.horizon[top.id] ? cand : top), null);
        if (!inn) return;
        // Measured on the whole squad, so a better spare goalkeeper is not mistaken for a better team.
        const after = squadValue_(Array.from(working).filter((id) => id !== out).concat([inn.id]), scores.horizon, byId);
        const gain = round_(after - before, 2);
        if (gain >= threshold && gain > (best ? best.gain : -1)) {
          best = { out: out, in: inn.id, sell: sell[out], buy: inn.now_cost, gain: gain, why: forced ? 'flagged' : 'upgrade' };
        }
      });
      if (!best) break;
      apply(best);
    }
  }
  return { gw: gw, chip: chip || null, moves: moves, scores: scores, notes: notes, prefs: prefs };
}

function validatePicks_(picks, byId) {
  const fail = (msg) => { throw new Error(msg); };
  if (picks.length !== 15) fail('The squad must have 15 players.');
  if (new Set(picks.map((p) => p.element)).size !== 15) fail('The same player appears twice.');
  if (picks.map((p) => p.position).sort((a, b) => a - b).some((pos, i) => pos !== i + 1)) fail('Squad positions are not 1 to 15.');
  picks.forEach((p) => { if (!byId[p.element]) fail('Unknown player ' + p.element + '.'); });
  const ids = picks.map((p) => p.element);
  const xi = picks.filter((p) => p.position <= 11);
  const types = countBy_(ids, (id) => byId[id].element_type);
  const startTypes = countBy_(xi.map((p) => p.element), (id) => byId[id].element_type);
  const clubs = countBy_(ids, (id) => byId[id].team);
  Object.keys(SQUAD_LIMITS).forEach((t) => {
    if (types[t] !== SQUAD_LIMITS[t]) fail('The squad needs ' + SQUAD_LIMITS[t] + ' ' + POSITION[t] + ' players.');
    const count = startTypes[t] || 0;
    if (count < START_LIMITS[t][0] || count > START_LIMITS[t][1]) fail('That formation is not allowed.');
  });
  if (Object.values(clubs).some((count) => count > MAX_PER_CLUB)) fail('More than 3 players from one club.');
  if (byId[picks.find((p) => p.position === 12).element].element_type !== 1) fail('The first bench spot must be the goalkeeper.');
  const captains = xi.filter((p) => p.is_captain);
  const vices = xi.filter((p) => p.is_vice_captain);
  if (picks.filter((p) => p.is_captain).length !== 1 || captains.length !== 1) fail('There must be one captain, in the starting XI.');
  if (picks.filter((p) => p.is_vice_captain).length !== 1 || vices.length !== 1) fail('There must be one vice-captain, in the starting XI.');
  if (captains[0].element === vices[0].element) fail('Captain and vice-captain must be different players.');
}

function validateTransfers_(team, moves, byId, chip) {
  const fail = (msg) => { throw new Error(msg); };
  const sell = {};
  team.picks.forEach((p) => { sell[p.element] = p.selling_price; });
  const squad = new Set(team.picks.map((p) => p.element));
  let spend = 0;
  moves.forEach((m) => {
    if (!byId[m.in]) fail('Unknown player ' + m.in + '.');
    if (!squad.has(m.out)) fail('You no longer own ' + (byId[m.out] || {}).web_name + '.');
    if (squad.has(m.in)) fail('You already own ' + byId[m.in].web_name + '.');
    if (sell[m.out] !== undefined && m.sell !== sell[m.out]) fail('The selling price of ' + byId[m.out].web_name + ' changed.');
    if (m.buy !== byId[m.in].now_cost) fail('The price of ' + byId[m.in].web_name + ' changed.');
    squad.delete(m.out);
    squad.add(m.in);
    spend += m.buy - m.sell;
  });
  const ids = Array.from(squad);
  if (ids.length !== 15) fail('The squad must have 15 players.');
  if (spend > team.bank) fail('Not enough money: this costs ' + money_(spend) + ' and you have ' + money_(team.bank) + '.');
  const types = countBy_(ids, (id) => byId[id].element_type);
  if (Object.keys(SQUAD_LIMITS).some((t) => types[t] !== SQUAD_LIMITS[t])) fail('Those transfers break the squad positions.');
  if (Object.values(countBy_(ids, (id) => byId[id].team)).some((n) => n > MAX_PER_CLUB)) fail('More than 3 players from one club.');
  const extra = chip === 'wildcard' || chip === 'freehit' ? 0 : Math.max(0, moves.length - team.freeTransfers);
  if (extra > MAX_HITS) fail('That needs ' + extra + ' more free transfer(s) than you have.');
  return { hitPoints: extra * 4, bankAfter: team.bank - spend };
}

/** Turn a proposal plus the on/off switches into a checked team. Never throws: problems come back in `error`. */
function resolvePlan_(proposal, team, byId, switches) {
  const sw = Object.assign({ moves: proposal.moves.map(() => true), lineup: true, captain: true, chip: true }, switches || {});
  const moves = proposal.moves.filter((_, i) => sw.moves[i]);
  const chip = sw.chip ? proposal.chip : null;
  try {
    const money = validateTransfers_(team, moves, byId, chip);
    const swap = {};
    moves.forEach((m) => { swap[m.out] = m.in; });
    const current = team.picks.slice().sort((a, b) => a.position - b.position);
    const now = (id) => (swap[id] !== undefined ? swap[id] : id);
    const oldCaptain = now(current.find((p) => p.is_captain).element);
    const oldVice = now(current.find((p) => p.is_vice_captain).element);
    let ordered = current.map((p) => now(p.element));
    let cv = [oldCaptain, oldVice];
    if (sw.lineup) {
      const prefs = sw.captain ? proposal.prefs : Object.assign({}, proposal.prefs, { captain: null, vice: null });
      const lineup = pickLineup_(ordered, proposal.scores, byId, prefs);
      const starters = lineup.slice(0, 11).map((p) => p.element);
      ordered = lineup.map((p) => p.element);
      if (sw.captain || !starters.includes(oldCaptain) || !starters.includes(oldVice)) {
        cv = [lineup.find((p) => p.is_captain).element, lineup.find((p) => p.is_vice_captain).element];
      }
    } else if (sw.captain) {
      cv = pickCaptains_(ordered.slice(0, 11), proposal.scores, byId, proposal.prefs);
    }
    const picks = asPicks_(ordered, cv[0], cv[1]);
    validatePicks_(picks, byId);
    return {
      moves: moves, picks: picks, chip: chip, hitPoints: money.hitPoints, bankAfter: money.bankAfter,
      saveTeam: !!(sw.lineup || sw.captain || chip || moves.length),
    };
  } catch (err) {
    return { error: err.message, moves: moves, chip: chip };
  }
}
