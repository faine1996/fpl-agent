// Official Premier League content feed: no key, club press-conference stories tagged by club and matchweek.
const PL_CONTENT = 'https://api.premierleague.com/content/premierleague';
const INJURY_FEED = PL_CONTENT + '/TEXT/EN/?tagNames=franchise:injury-news&limit=60';
const MAX_CLUB_PAGES = 6;
const STATUS_WORDS = /\b(injur\w*|fit|fitness|unfit|doubt\w*|knock|niggle\w*|hamstring|knee|ankle|calf|groin|thigh|achilles|muscle|muscular|ill|illness|sick|virus|suspen\w*|ban|banned|available|unavailable|availability|ruled out|sidelined|miss|misses|missed|missing|absent\w*|absence|without|return\w*|recover\w*|train|trained|training|assess\w*|surgery|scan|concussion|(?:his|match|['’]s) minutes|rest|rested|rotat\w*|out for|be out|is out|be back|not ready|back in|setback)\b/i;
// Opening lines such as "the manager has provided an update on X" name a player but say nothing about him.
const VAGUE = /\b(provid|giv|gave|offer|reveal|discuss|ask)\w*\b.*\b(update|latest)|^on whether\b/i;
const ACCENTS = { uml: '\u0308', acute: '\u0301', grave: '\u0300', circ: '\u0302', tilde: '\u0303', cedil: '\u0327', ring: '\u030a', caron: '\u030c' };

function decodeHtml_(html) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…', oslash: 'ø', szlig: 'ß' };
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&#(x?)([0-9a-f]+);/gi, (_, hex, code) => String.fromCodePoint(parseInt(code, hex ? 16 : 10)))
    .replace(/&([a-z])(uml|acute|grave|circ|tilde|cedil|ring|caron);/gi, (_, letter, mark) => (letter + ACCENTS[mark]).normalize('NFC'))
    .replace(/&([a-z]+);/gi, (all, key) => named[key.toLowerCase()] || all)
    .replace(/\s+/g, ' ')
    .trim();
}

function paragraphs_(html) {
  const clean = html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, '');
  return (clean.match(/<p[\s>][\s\S]*?<\/p>/gi) || []).map(decodeHtml_).filter((t) => t.length > 30);
}

function escapeRegex_(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Names that point to exactly one player at that club, so a shared surname is never misattributed. */
function uniqueNames_(player, clubPlayers) {
  return [player.web_name, player.second_name, player.first_name + ' ' + player.second_name, player.known_name]
    .map(normText_)
    .filter((name) => name.length > 2)
    .filter((name) => {
      const re = new RegExp('(^|[^a-z])' + escapeRegex_(name) + '([^a-z]|$)');
      return !clubPlayers.some((other) => other.id !== player.id
        && re.test(normText_([other.first_name, other.second_name, other.web_name].join(' '))));
    });
}

function mentions_(text, names) {
  const norm = normText_(text);
  return names.some((name) => new RegExp('(^|[^a-z])' + escapeRegex_(name) + '([^a-z]|$)').test(norm));
}

function findQuote_(texts, names) {
  for (const text of texts) {
    const hit = text.split(/(?<=[.!?]["”’']?)\s+/).find((s) => STATUS_WORDS.test(s) && !VAGUE.test(s) && mentions_(s, names));
    if (hit) return hit.length > 220 ? hit.slice(0, 217).trim() + '...' : hit;
  }
  return null;
}

/** Kick-off of the club's last league match before `gw`. Older team news was about that match, not this one. */
function lastKickoff_(game, teamId, gw) {
  return game.fixtures
    .filter((fx) => fx.event !== null && fx.event < gw && fx.kickoff_time && (fx.team_h === teamId || fx.team_a === teamId))
    .reduce((latest, fx) => Math.max(latest, Date.parse(fx.kickoff_time)), 0);
}

function clubStories_(game, gw) {
  const byCode = {};
  game.bootstrap.teams.forEach((t) => { byCode['OptaID_t' + t.code] = t.id; });
  return (getJson_(INJURY_FEED).content || [])
    .map((item) => {
      const labels = (item.tags || []).map((t) => t.label);
      const tag = labels.find((label) => byCode[label]);
      const weeks = labels.filter((l) => /^matchweek:\d+$/.test(l)).map((l) => Number(l.split(':')[1]));
      return { title: item.title, url: item.hotlinkUrl || '', at: item.publishFrom, team: tag ? byCode[tag] : null, weeks: weeks };
    })
    .filter((s) => s.team && s.at <= Date.now() && s.at > lastKickoff_(game, s.team, gw))
    .filter((s) => !s.weeks.length || s.weeks.some((week) => week >= gw))
    .sort((a, b) => b.at - a.at);
}

/**
 * Club news about `ids`, newest first. Every item keeps the club, date and link it came from.
 * Best effort: any failure returns fewer items and sets `failed`.
 */
function clubNews_(game, ids, gw) {
  const out = { quotes: {}, stories: [], failed: false };
  let stories;
  try {
    stories = clubStories_(game, gw);
  } catch (err) {
    log_('Team news feed failed: ' + err.message);
    out.failed = true;
    return out;
  }
  const clubs = new Set(ids.map((id) => game.byId[id].team));
  out.stories = stories.filter((s) => clubs.has(s.team));
  const pages = [];
  out.stories.forEach((s) => {
    if (/^https:\/\//.test(s.url) && !/youtu|\/video|onelink/.test(s.url) && !pages.some((p) => p.url === s.url)) pages.push(s);
  });
  const byClub = (team) => game.bootstrap.elements.filter((p) => p.team === team);
  const quoteTexts = (story, texts) => {
    ids.filter((id) => game.byId[id].team === story.team && !out.quotes[id]).forEach((id) => {
      const quote = findQuote_(texts, uniqueNames_(game.byId[id], byClub(story.team)));
      if (quote) out.quotes[id] = { text: quote, url: story.url, at: story.at, club: game.teams[story.team].name };
    });
  };
  pages.slice(0, MAX_CLUB_PAGES).forEach((story) => {
    try {
      const res = http_(story.url, { timeoutSeconds: 10 }, 1);
      if (res.code === 200) quoteTexts(story, paragraphs_(res.text));
    } catch (err) {
      log_('Club page skipped: ' + err.message);
    }
  });
  out.stories.forEach((story) => quoteTexts(story, [story.title]));
  return out;
}

/** FPL's own flag as plain text, or null when FPL lists no problem. */
function fplFlag_(player) {
  const chance = chance_(player);
  if (player.status === 'a' && !(chance !== null && chance < 100)) return null;
  const words = { d: 'Doubtful', i: 'Injured', s: 'Suspended', u: 'Not available', n: 'Not in the squad' };
  const text = player.news || (words[player.status] || 'Flagged') + (chance !== null ? ', ' + chance + '% chance of playing' : '');
  const date = player.news_added ? israelDay_(player.news_added) : null;
  return { text: text, at: date, url: /^https:\/\//.test(player.scout_news_link || '') ? player.scout_news_link : '' };
}
