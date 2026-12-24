// Run before dependencies or build steps. Never print matched text, even on CI.
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';

const checks = [
  ['developer home', /(?:\/Users\/|\/home\/|[a-zA-Z]:[\\/]+Users[\\/]+)[\w.-]+[\\/](?:Documents|Desktop|Downloads|Projects|GitHub|\.ssh|\.config|Library|AppData|work|code|src|dev)[\\/]/i],
  ['private temporary directory', /\/private\/var\/folders\/\w+\/[\w-]{8,}/],
  ['company contact', /[\w.+-]+@(?:[\w-]+\.)*(?:the-?swing|swingmobility|swingcorporation|swing|swap)[\w-]*\.[a-z]{2,}\b/i],
  ['access credential', /\b(?:gh[pousr]_[A-Za-z0-9]{32,}|github_pat_[A-Za-z0-9_]{35,}|npm_[A-Za-z0-9]{32,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{24,}|sk-(?:proj-)?[A-Za-z0-9_-]{36,})\b/],
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----\s+[A-Za-z0-9+/]{32,}/],
  ['embedded password', /https?:\/\/[^/\s:@"']{1,100}:[^/\s@"']{8,}@(?![\w.-]*\b(?:example\.(?:com|org|net|test)|localhost|[\w-]+\.invalid)\b)/i],
];
function inspect(text) {
  return checks.filter(([, rule]) => rule.test(text)).map(([label]) => label);
}

assert(inspect(['ghp', 'x'.repeat(36)].join('_')).includes('access credential'));
assert(inspect(['', 'Users', 'fixture', 'Documents', 'sample'].join('/')).includes('developer home'));
assert.deepEqual(inspect('https://example.invalid/?name=sample'), []);

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 });
}
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (['node_modules', '.git', '.vercel', 'dist', 'out', '.next', 'coverage'].includes(entry.name)) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : entry.isFile() ? [path] : [];
  });
}

let files;
try {
  files = git('ls-files', '-z').split('\0').filter(Boolean);
} catch {
  if (process.env.GITHUB_ACTIONS) throw new Error('Unable to inspect the tracked tree.');
  files = walk('.');
}
if (!files.length) throw new Error('No source files to inspect.');
let failures = 0;
if (process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main') {
  const emails = git('show', '-s', '--format=%ae%n%ce', 'HEAD').trim().split('\n');
  if (emails.some(email => !/@(?:users\.noreply\.)?github\.com$/i.test(email))) {
    console.error('Use GitHub noreply for the author and committer on main.');
    failures++;
  }
}
for (const file of files) {
  if (!lstatSync(file).isFile()) continue;
  const data = readFileSync(file);
  const findings = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$)[^/]+)?|id_rsa|.*\.(?:p12|p8|jks|mobileprovision|har))$/i.test(file)
    ? ['private file'] : [];
  if (!data.includes(0)) findings.push(...inspect(data.toString('utf8')));
  for (const label of findings) {
    console.error('Privacy check failed in ' + file + ' (' + label + ')');
    failures++;
  }
}
if (failures) process.exitCode = 1;
else console.log('Privacy check passed for ' + files.length + ' source files.');
