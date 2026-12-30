const TZ = 'Asia/Jerusalem';
const FPL_API = 'https://fantasy.premierleague.com/api';
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function props_() {
  return PropertiesService.getScriptProperties();
}

function setting_(name, fallback) {
  const value = props_().getProperty(name);
  return value === null || value === undefined || String(value).trim() === '' ? fallback || '' : String(value).trim();
}

function isOn_(name) {
  return ['1', 'true', 'yes', 'on'].includes(setting_(name).toLowerCase());
}

function readState_(key, fallback) {
  const raw = props_().getProperty(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    return fallback;
  }
}

function writeState_(key, value) {
  props_().setProperty(key, JSON.stringify(value));
}

/** Script-wide lock. Keep the body short, and never nest calls. */
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/** Read-modify-write one JSON property under the lock. `fn` may mutate or return the new value. */
function updateState_(key, fallback, fn) {
  return withLock_(() => {
    const current = readState_(key, fallback);
    const next = fn(current);
    const value = next === undefined ? current : next;
    writeState_(key, value);
    return value;
  });
}

/** Secrets can appear in URLs inside error text, so strip every configured secret before logging or sending. */
function redact_(text) {
  let out = String(text);
  ['TELEGRAM_BOT_TOKEN', 'GEMINI_API_KEY', 'FPL_REFRESH_TOKEN', 'S_WEBHOOK_KEY'].forEach((name) => {
    const value = setting_(name);
    if (value) out = out.split(value).join('[hidden]');
  });
  const access = readState_('S_ACCESS', null);
  if (access && access.token) out = out.split(access.token).join('[hidden]');
  return out;
}

function log_(text) {
  console.log(redact_(text));
}

function escapeHtml_(text) {
  return String(text === null || text === undefined ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function visibleLength_(html) {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot);/g, ' ').length;
}

function normText_(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ø/gi, 'o')
    .replace(/ß/g, 'ss')
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function num_(value) {
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round_(value, places) {
  return Number(value.toFixed(places));
}

function money_(tenths) {
  return '£' + (tenths / 10).toFixed(1) + 'm';
}

function israelTime_(date) {
  return Utilities.formatDate(new Date(date), TZ, 'EEE d MMM HH:mm');
}

function israelDay_(date) {
  return Utilities.formatDate(new Date(date), TZ, 'd MMM');
}

/** Epoch ms of `hour`:00 Israel time, `dayOffset` days from the Israel calendar day containing `at`. */
function israelHour_(at, dayOffset, hour) {
  const ymd = Utilities.formatDate(new Date(at), TZ, 'yyyy-MM-dd').split('-').map(Number);
  const wall = Date.UTC(ymd[0], ymd[1] - 1, ymd[2] + dayOffset, hour);
  const offsetAt = (ms) => {
    const z = Utilities.formatDate(new Date(ms), TZ, 'Z');
    return (z[0] === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(3, 5))) * MINUTE_MS;
  };
  return wall - offsetAt(wall - offsetAt(wall));
}

/** HTTP with status handling. Only GETs are retried, because a repeated POST could act twice. */
function http_(url, options, tries) {
  const opts = Object.assign({ muteHttpExceptions: true, timeoutSeconds: 30 }, options || {});
  const attempts = tries || (opts.method === 'post' ? 1 : 3);
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) Utilities.sleep(1000 * Math.pow(2, i));
    try {
      const res = UrlFetchApp.fetch(url, opts);
      const code = res.getResponseCode();
      if (i < attempts - 1 && (code === 429 || code >= 500)) continue;
      return { code: code, text: res.getContentText() };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(redact_('Network error: ' + (lastError && lastError.message)));
}

function getJson_(url, options) {
  const res = http_(url, options);
  if (res.code < 200 || res.code >= 300) {
    const error = new Error('HTTP ' + res.code + ' from ' + redact_(url.split('?')[0]));
    error.code = res.code;
    throw error;
  }
  return JSON.parse(res.text);
}
