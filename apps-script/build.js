// Joins src/*.js into the single Code.gs that gets pasted into Apps Script. `--check` fails if it is out of date.
const fs = require('node:fs');
const path = require('node:path');

const src = path.join(__dirname, 'src');
const target = path.join(__dirname, 'Code.gs');
const header = '// Generated from apps-script/src by `node apps-script/build.js`. Edit the files in src, not this one.\n';
const code = header + fs.readdirSync(src).filter((f) => f.endsWith('.js')).sort()
  .map((f) => '\n// ---------- ' + f + ' ----------\n' + fs.readFileSync(path.join(src, f), 'utf8')).join('');

if (process.argv.includes('--check')) {
  if (fs.readFileSync(target, 'utf8') !== code) {
    console.error('Code.gs is out of date. Run: node apps-script/build.js');
    process.exit(1);
  }
} else {
  fs.writeFileSync(target, code);
}
