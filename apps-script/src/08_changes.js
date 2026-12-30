// The only code that can change the real FPL team. It runs from a "Yes, save" button and nowhere else.
const REVIEW_TTL_MS = 2 * HOUR_MS;

function startReview_() {
  const game = loadGame_();
  if (!game.event) return send_('There is no gameweek left to save.');
  const team = liveMode_() ? loginTeam_(game) : loadTeam_(game);
  const advice = buildAdvice_(game, team);
  const review = {
    id: Utilities.getUuid().slice(0, 8),
    gw: advice.gw,
    at: Date.now(),
    live: liveMode_(),
    state: 'open',
    chip: advice.proposal.chip,
    moves: advice.proposal.moves.map((m) => ({ out: m.out, in: m.in, sell: m.sell, buy: m.buy })),
    switches: { moves: advice.proposal.moves.map(() => true), lineup: true, captain: true, chip: true },
    prefs: advice.proposal.prefs,
  };
  writeReview_(review, planFor_(review, game, team));
  const view = reviewView_(review, game, team);
  return send_(view.text, view.markup);
}

/** One open review at a time: a new one replaces the old, whose buttons then stop working. */
function writeReview_(review, plan) {
  review.shown = plan.error ? null : fingerprint_(plan);
  withLock_(() => writeState_('S_REVIEW', review));
}

function planFor_(review, game, team) {
  const scores = scorePlayers_(game.bootstrap, game.fixtures, review.gw, review.chip === 'wildcard' ? HORIZON_WEIGHTS_6 : HORIZON_WEIGHTS_4);
  return resolvePlan_({ moves: review.moves, chip: review.chip, prefs: review.prefs, scores: scores }, team, game.byId, review.switches);
}

function fingerprint_(plan) {
  return JSON.stringify([plan.moves.map((m) => [m.out, m.in, m.sell, m.buy]), plan.chip, plan.hitPoints, plan.bankAfter,
    plan.picks.map((p) => p.element + (p.is_captain ? 'C' : p.is_vice_captain ? 'V' : ''))]);
}

function reviewView_(review, game, team) {
  const plan = planFor_(review, game, team);
  const name = (id) => escapeHtml_(game.byId[id].web_name);
  const plain = (id) => game.byId[id].web_name;
  const lines = ['<b>GW' + review.gw + ': check before saving</b>'];
  lines.push(review.live ? 'This will change your real FPL team.' : 'Practice mode: nothing will be sent to FPL.');
  if (Date.parse(game.event.deadline_time) - Date.now() < CUTOFF_HOURS * HOUR_MS) {
    lines.push('Less than ' + CUTOFF_HOURS + ' hours to the deadline. FPL may be slow or refuse the change.');
  }
  lines.push('');
  if (plan.error) {
    lines.push('<b>This choice does not work:</b> ' + escapeHtml_(plan.error));
  } else {
    lines.push('<b>Transfers:</b> ' + (plan.moves.map((m) => name(m.out) + ' → ' + name(m.in)).join('; ') || 'none'));
    if (plan.chip) lines.push('<b>Chip:</b> ' + CHIP_NAMES[plan.chip]);
    lines.push('<b>Captain:</b> ' + name(plan.picks.find((p) => p.is_captain).element)
      + ', <b>vice:</b> ' + name(plan.picks.find((p) => p.is_vice_captain).element));
    lines.push('<b>XI:</b> ' + plan.picks.slice(0, 11).map((p) => name(p.element)).join(', '));
    lines.push('<b>Bench:</b> ' + plan.picks.slice(11).map((p) => name(p.element)).join(', '));
    lines.push('<b>Points cost:</b> ' + plan.hitPoints + ', <b>money left:</b> ' + money_(plan.bankAfter));
  }
  lines.push('', 'Tap a line to switch it on or off.');
  const cb = (action) => 'r:' + review.id + ':' + action;
  const mark = (on) => (on ? '✅ ' : '❌ ');
  const rows = review.moves.map((m, i) => [{ text: mark(review.switches.moves[i]) + plain(m.out) + ' → ' + plain(m.in), callback_data: cb('t' + i) }]);
  rows.push([
    { text: mark(review.switches.lineup) + 'Lineup', callback_data: cb('lineup') },
    { text: mark(review.switches.captain) + 'Captain', callback_data: cb('captain') },
  ]);
  if (review.chip) rows.push([{ text: mark(review.switches.chip) + CHIP_NAMES[review.chip], callback_data: cb('chip') }]);
  rows.push([
    { text: review.live ? 'Yes, save to my real team' : 'Practice save', callback_data: cb('go') },
    { text: 'Cancel', callback_data: cb('cancel') },
  ]);
  return { text: lines.join('\n'), markup: { inline_keyboard: rows } };
}

function handleReviewButton_(id, action, messageId) {
  const review = readState_('S_REVIEW', null);
  if (!review || review.id !== id || review.state !== 'open' || Date.now() - review.at > REVIEW_TTL_MS) {
    return edit_(messageId, 'This review is no longer active. Ask for <b>Team advice</b> to start again.');
  }
  if (action === 'cancel') {
    withLock_(() => writeState_('S_REVIEW', null));
    return edit_(messageId, 'Cancelled. Nothing was changed.');
  }
  if (action === 'go') return commitReview_(id, messageId);

  const move = /^t(\d+)$/.exec(action);
  if (move && Number(move[1]) < review.moves.length) review.switches.moves[Number(move[1])] = !review.switches.moves[Number(move[1])];
  else if (['lineup', 'captain', 'chip'].includes(action)) review.switches[action] = !review.switches[action];
  else return undefined;
  const game = loadGame_();
  const team = review.live ? loginTeam_(game) : loadTeam_(game);
  writeReview_(review, planFor_(review, game, team));
  const view = reviewView_(review, game, team);
  return edit_(messageId, view.text, view.markup);
}

function commitReview_(id, messageId) {
  // Claim first, so a repeated tap or a Telegram retry can never save twice.
  const review = withLock_(() => {
    const current = readState_('S_REVIEW', null);
    if (!current || current.id !== id || current.state !== 'open') return null;
    current.state = 'used';
    writeState_('S_REVIEW', current);
    return current;
  });
  if (!review) return undefined;
  const again = ' Ask for <b>Team advice</b> to start again.';
  if (review.live !== liveMode_()) return edit_(messageId, 'The saving mode changed since this review. Nothing was changed.' + again);

  let game;
  let team;
  try {
    game = loadGame_();
    team = review.live ? loginTeam_(game) : loadTeam_(game);
  } catch (err) {
    return edit_(messageId, 'I could not read your team, so nothing was changed. ' + escapeHtml_(redact_(err.message)) + again);
  }
  if (!game.event || game.event.id !== review.gw) return edit_(messageId, 'The GW' + review.gw + ' deadline has passed. Nothing was changed.');
  const plan = planFor_(review, game, team);
  if (plan.error) return edit_(messageId, 'Nothing was changed. ' + escapeHtml_(plan.error) + again);
  if (fingerprint_(plan) !== review.shown) {
    return edit_(messageId, 'Your team, prices or player news changed since this review, so nothing was saved.' + again);
  }
  if (!plan.saveTeam) return edit_(messageId, 'Nothing was selected, so nothing was changed.');
  if (!review.live) {
    return edit_(messageId, 'Practice save finished: the team is legal and <b>nothing was sent to FPL</b>. Make these changes yourself in the FPL app.');
  }

  let transfersDone = false;
  try {
    if (plan.moves.length) {
      postTransfers_(review.gw, plan.moves, plan.chip);
      transfersDone = true;
    }
    postLineup_(plan.picks, plan.chip);
  } catch (err) {
    log_('Save failed: ' + err.message);
    return edit_(messageId, '<b>The save did not finish.</b> '
      + (transfersDone ? 'Your transfers went through, but the lineup and captain may not have.' : 'I cannot tell whether anything changed.')
      + ' Open the FPL app and check your team now.\n' + escapeHtml_(redact_(err.message)));
  }
  let confirmed = false;
  try {
    const saved = {};
    loginTeam_(game).picks.forEach((p) => { saved[p.position] = p; });
    confirmed = plan.picks.every((p) => saved[p.position] && saved[p.position].element === p.element
      && !!saved[p.position].is_captain === p.is_captain && !!saved[p.position].is_vice_captain === p.is_vice_captain);
  } catch (err) {
    log_('Check after save failed: ' + err.message);
  }
  return edit_(messageId, confirmed
    ? '<b>Saved.</b> I read your GW' + review.gw + ' team back from FPL and it matches.'
    : '<b>FPL accepted the save, but I could not confirm the result.</b> Open the FPL app and check your team.');
}
