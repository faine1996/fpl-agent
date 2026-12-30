// Prints real advice for a public FPL team. Reads public pages only: no Telegram, no login, nothing is saved.
// Usage: node apps-script/test/live.js <team id>
const { execFileSync } = require('node:child_process');
const { createBot } = require('./harness');

const teamId = process.argv[2];
if (!/^\d+$/.test(teamId || '')) {
  console.error('Usage: node apps-script/test/live.js <team id>');
  process.exit(1);
}
const allowed = /^https:\/\/(fantasy\.premierleague\.com\/api\/|api\.premierleague\.com\/content\/|[^/]+\/)/;
const bot = createBot({
  props: { FPL_TEAM_ID: teamId },
  fetch: (url, options) => {
    if (options.method === 'post' || !allowed.test(url) || /telegram|account\.premierleague/.test(url)) throw new Error('Blocked in the live check: ' + url);
    const out = execFileSync('curl', ['-sL', '-m', '30', '-w', '\n%{http_code}', url], { maxBuffer: 64 * 1024 * 1024 }).toString();
    const cut = out.lastIndexOf('\n');
    return { code: Number(out.slice(cut + 1)), text: out.slice(0, cut) };
  },
});
const started = Date.now();
bot.run('var advice = loadAdvice_();');
const quickMs = Date.now() - started;
bot.run('enrichAdvice_(advice);');
const html = bot.run("renderAdvice_(advice, 'first version')");
console.log(html);
console.log('\n--- visible characters:', bot.run('visibleLength_')(html), '| numbers ready in', quickMs, 'ms | with club news', Date.now() - started, 'ms');
console.log('--- requests:', bot.calls.length, '|', bot.logs.join(' | '));
