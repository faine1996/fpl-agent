// Runs Code.gs outside Google, with stand-ins for the Apps Script services it uses.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

function formatDate(date, tz, pattern) {
  const parts = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(date).forEach((p) => { parts[p.type] = p.value; });
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(parts.month) - 1];
  const day = String(Number(parts.day));
  const known = {
    'EEE d MMM HH:mm': `${parts.weekday} ${day} ${month} ${parts.hour}:${parts.minute}`,
    'd MMM': `${day} ${month}`,
    'yyyy-MM-dd': `${parts.year}-${parts.month}-${parts.day}`,
    Z: (parts.timeZoneName.replace('GMT', '').replace(':', '') || '+0000'),
  };
  if (!(pattern in known)) throw new Error('Date pattern not supported by the harness: ' + pattern);
  return known[pattern];
}

/** `fetch(url, options)` returns { code, text } or throws. `props` seeds Script Properties. */
function createBot({ fetch, props = {}, now, serviceUrl = null }) {
  const store = new Map(Object.entries(props));
  const clock = { now: now === undefined ? null : now };
  const calls = [];
  const triggers = [];
  let locked = false;
  class FakeDate extends Date {
    constructor(...args) {
      if (args.length) super(...args);
      else super(FakeDate.now());
    }
    static now() { return clock.now === null ? Date.now() : clock.now; }
  }
  const context = {
    Date: FakeDate,
    console: { log: (t) => logs.push(t) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (store.has(k) ? store.get(k) : null),
        setProperty: (k, v) => {
          if (typeof v !== 'string') throw new Error('Property values must be strings: ' + k);
          if (Buffer.byteLength(v) > 9 * 1024) throw new Error('Property over 9 KB: ' + k);
          store.set(k, v);
        },
        deleteProperty: (k) => store.delete(k),
      }),
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => { if (locked) throw new Error('Nested or leaked lock'); locked = true; },
        releaseLock: () => { locked = false; },
      }),
    },
    UrlFetchApp: {
      fetch: (url, options = {}) => {
        calls.push({ url, options, locked });
        const res = fetch(url, options);
        return { getResponseCode: () => res.code, getContentText: () => res.text };
      },
    },
    Utilities: { formatDate, sleep: () => {}, getUuid: () => crypto.randomUUID() },
    HtmlService: { createHtmlOutput: (text) => ({ kind: 'html', text }) },
    ScriptApp: {
      getService: () => ({ getUrl: () => serviceUrl }),
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: (fn) => ({ timeBased: () => ({ everyMinutes: (n) => ({ create: () => triggers.push({ getHandlerFunction: () => fn, minutes: n }) }) }) }),
    },
  };
  const logs = [];
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8'), context);
  return {
    run: (expr) => vm.runInContext(expr, context),
    call: (fn, ...args) => vm.runInContext(fn, context)(...args),
    store, clock, calls, logs, triggers,
    state: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
  };
}

module.exports = { createBot };
