// Version-sync helper: updates the four places that carry the version, inserts
// a README changelog section, and runs all local checks. It deliberately does
// NOT commit, publish, tag or push — releasing requires explicit approval.
//
// Usage:
//   node scripts/release.mjs 1.9.0 --title "安全与可靠性加固" \
//     --notes "访问密码改 PBKDF2；Host 请求校验收紧" --notes "保存失败显式告警"
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const version = args.find((a) => /^\d+\.\d+\.\d+$/.test(a));
if (!version) {
  console.error('usage: node scripts/release.mjs <major.minor.patch> [--title "..."] [--notes "..."] [--date YYYY-MM-DD]');
  process.exit(1);
}
function opt(name) {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : undefined;
}
function optAll(name) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--' + name && args[i + 1]) out.push(args[i + 1]);
  }
  return out;
}
const title = opt('title') || '版本更新';
const notes = optAll('notes');
const date = opt('date') || new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());

function replaceOnce(file, regex, replacement) {
  const full = path.join(root, file);
  const src = fs.readFileSync(full, 'utf8');
  const matches = src.match(regex);
  if (!matches || matches.length !== 1) throw new Error(`${file}: expected 1 version match, got ${matches ? matches.length : 0}`);
  fs.writeFileSync(full, src.replace(regex, replacement), 'utf8');
  console.log(`✓ ${file} → ${version}`);
}

replaceOnce('client.js', /var VERSION = '\d+\.\d+\.\d+';/, `var VERSION = '${version}';`);
replaceOnce('index.js', /const CURRENT_VERSION = '\d+\.\d+\.\d+'/, `const CURRENT_VERSION = '${version}'`);
replaceOnce('package.json', /"version": "\d+\.\d+\.\d+"/, `"version": "${version}"`);

const readme = path.join(root, 'README.md');
let md = fs.readFileSync(readme, 'utf8');
const marker = '## 更新日志 / Changelog\n\n';
const idx = md.indexOf(marker);
if (idx < 0) throw new Error('README.md: changelog heading not found');
if (md.slice(idx).includes(`### ${version} —`)) throw new Error(`README.md: ${version} changelog already exists`);
const section = `### ${version} — ${date} — ${title}\n\n`
  + (notes.length ? notes.map((n) => `- ${n}`).join('\n') + '\n\n' : '- 详见提交记录。\n\n');
md = md.slice(0, idx + marker.length) + section + md.slice(idx + marker.length);
fs.writeFileSync(readme, md, 'utf8');
console.log(`✓ README.md changelog ${version}`);

const checks = [
  ['syntax client.js', process.execPath, ['--check', 'client.js']],
  ['syntax index.js', process.execPath, ['--check', 'index.js']],
  ['host boundary tests', process.execPath, ['scripts/test-host.mjs']],
  ['security hash tests', process.execPath, ['scripts/test-security-hash.mjs']],
  ['format round-trips', process.execPath, ['scripts/test-formats.mjs']],
  ['bridge scope tests', process.execPath, ['scripts/test-bridge-scope.mjs']],
  ['UI smoke tests', process.execPath, ['scripts/test-ui.mjs']],
  ['package consistency', process.execPath, ['scripts/check-package.mjs']],
];
for (const [label, cmd, argv] of checks) {
  execFileSync(cmd, argv, { cwd: root, stdio: 'pipe' });
  console.log(`✓ ${label}`);
}
console.log(`\nLocal prep for ${version} complete. Publish/tag/push only after explicit user approval.`);
