// Injuries and bans for the whole league, from FPL's own flags.
const LEFT_CLUB = /\b(joined|loan|departed|left|permanent\w*|free agent|returned to|released|contract)\b/i;
const OVERVIEW_LIMITS = { out: 15, suspended: 10, doubtful: 15 };
const GROUP_TITLES = { out: 'Out', suspended: 'Suspended', doubtful: 'Doubtful' };
const CLUB_NICKNAMES = {
  'man united': 'MUN', 'man u': 'MUN', 'manchester united': 'MUN', 'manchester city': 'MCI', tottenham: 'TOT', 'tottenham hotspur': 'TOT',
  'nottingham forest': 'NFO', wolves: 'WOL', 'wolverhampton wanderers': 'WOL', 'west ham united': 'WHU', 'brighton and hove albion': 'BHA',
};

/** Flagged players in three groups, most-owned first, and how many were left out because they no longer play there. */
function leagueInjuries_(game, teamId) {
  const groups = { out: [], suspended: [], doubtful: [] };
  let gone = 0;
  game.bootstrap.elements
    .filter((p) => (!teamId || p.team === teamId) && fplFlag_(p))
    .sort((a, b) => num_(b.selected_by_percent) - num_(a.selected_by_percent) || b.total_points - a.total_points)
    .forEach((p) => {
      if (p.status === 'u' && LEFT_CLUB.test(p.news || '')) gone += 1;
      else groups[p.status === 's' ? 'suspended' : p.status === 'd' || p.status === 'a' ? 'doubtful' : 'out'].push(p);
    });
  return { groups: groups, gone: gone, total: groups.out.length + groups.suspended.length + groups.doubtful.length };
}

function findClub_(query, game) {
  const target = normText_(query).replace(/['’]s$/, '').replace(/^the /, '');
  if (target.length < 3) return null;
  const teams = game.bootstrap.teams;
  const code = CLUB_NICKNAMES[target];
  const exact = teams.find((t) => t.short_name === code || normText_(t.name) === target || normText_(t.short_name) === target);
  if (exact) return exact;
  const close = teams.filter((t) => target.startsWith(normText_(t.name) + ' ') || mentions_(t.name, [target]));
  return close.length === 1 ? close[0] : null;
}

function injuryLine_(game, player, withClub) {
  const flag = fplFlag_(player);
  const link = !withClub && flag.url ? ', <a href="' + escapeHtml_(flag.url) + '">club link</a>' : '';
  return '• <b>' + escapeHtml_(player.web_name) + '</b> (' + (withClub ? game.teams[player.team].short_name + ', ' : '')
    + num_(player.selected_by_percent).toFixed(1) + '%): ' + escapeHtml_(flag.text) + (flag.at ? ' (' + flag.at + link + ')' : '');
}

function goneText_(count) {
  return count ? ['Not listed: ' + count + (count === 1 ? ' player who has' : ' players who have') + ' left or gone on loan.'] : [];
}

const INJURY_SOURCE = 'Source: FPL. The date is when FPL posted the news, and the % is the share of FPL teams that own the player.';

function clubButtons_(game, extra) {
  const buttons = game.bootstrap.teams.map((t) => ({ text: t.short_name + ' ' + leagueInjuries_(game, t.id).total, callback_data: 'inj:' + t.id }));
  const rows = extra || [];
  for (let i = 0; i < buttons.length; i += 4) rows.push(buttons.slice(i, i + 4));
  return { inline_keyboard: rows };
}

function renderAllInjuries_(game) {
  const found = leagueInjuries_(game);
  const limits = Object.assign({}, OVERVIEW_LIMITS);
  for (;;) {
    const lines = ['<b>Injuries and bans: all clubs</b>', found.total + ' players are out, suspended or doubtful. Most-owned first.'];
    let shown = 0;
    Object.keys(GROUP_TITLES).forEach((key) => {
      const all = found.groups[key];
      if (!all.length) return;
      const some = all.slice(0, limits[key]);
      shown += some.length;
      lines.push('', '<b>' + GROUP_TITLES[key] + '</b> (' + (some.length < all.length ? 'showing ' + some.length + ' of ' : '') + all.length + ')');
      some.forEach((p) => lines.push(injuryLine_(game, p, true)));
    });
    lines.push('');
    if (shown < found.total) lines.push('<b>' + (found.total - shown) + ' more are not shown.</b> Tap a club below to see everyone there.');
    goneText_(found.gone).forEach((line) => lines.push(line));
    lines.push(INJURY_SOURCE);
    const text = lines.join('\n');
    if (visibleLength_(text) <= MAX_MESSAGE) return text;
    const longest = Object.keys(limits).sort((a, b) => limits[b] - limits[a])[0];
    if (limits[longest] <= 1) return text;
    limits[longest] -= 1;
  }
}

/** Every flagged player at one club. Returns more than one message if they do not fit, and drops nobody. */
function renderClubInjuries_(game, teamId) {
  const found = leagueInjuries_(game, teamId);
  const lines = ['<b>Injuries and bans: ' + escapeHtml_(game.teams[teamId].name) + '</b>'];
  if (!found.total) lines.push('FPL lists no injured, suspended or doubtful players.');
  Object.keys(GROUP_TITLES).filter((key) => found.groups[key].length).forEach((key) => {
    lines.push('', '<b>' + GROUP_TITLES[key] + '</b> (' + found.groups[key].length + ')');
    found.groups[key].forEach((p) => lines.push(injuryLine_(game, p, false)));
  });
  lines.push('');
  goneText_(found.gone).forEach((line) => lines.push(line));
  lines.push(INJURY_SOURCE);
  const messages = [''];
  lines.forEach((line) => {
    const longer = messages[messages.length - 1] + (messages[messages.length - 1] ? '\n' : '') + line;
    if (visibleLength_(longer) <= MAX_MESSAGE) messages[messages.length - 1] = longer;
    else messages.push(line);
  });
  return messages;
}

/** With `messageId` the list replaces that message, so browsing clubs does not fill the chat. */
function sendAllInjuries_(messageId) {
  const game = loadGame_();
  const text = renderAllInjuries_(game);
  return messageId ? edit_(messageId, text, clubButtons_(game)) : send_(text, clubButtons_(game));
}

function sendClubInjuries_(game, teamId, messageId) {
  if (!game.teams[teamId]) return undefined;
  const messages = renderClubInjuries_(game, teamId);
  const markup = clubButtons_(game, [[{ text: '← All clubs', callback_data: 'injall' }]]);
  if (messageId) edit_(messageId, messages[0], markup);
  else send_(messages[0], markup);
  messages.slice(1).forEach((text) => send_(text));
  return undefined;
}
