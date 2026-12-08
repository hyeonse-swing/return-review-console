import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/return-review-console.mjs', import.meta.url));
const rootDir = fileURLToPath(new URL('../', import.meta.url));

function localeEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.LC_ALL;
  delete env.LC_MESSAGES;
  delete env.LANG;
  return { ...env, ...overrides };
}

async function runHelp(args, envOverrides) {
  const { stdout } = await execute(process.execPath, [cli, ...args], {
    env: localeEnv(envOverrides),
    timeout: 15_000,
  });
  return stdout;
}

async function startCliUrl(args, envOverrides) {
  const child = spawn(process.execPath, [cli, ...args], {
    env: localeEnv(envOverrides),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const url = await new Promise((resolveUrl, reject) => {
      const timer = setTimeout(() => reject(new Error(`CLI timed out. ${stderr}`)), 15_000);
      child.stdout.on('data', chunk => {
        stdout += chunk;
        const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+\S*(?=\r?\n)/);
        if (match) {
          clearTimeout(timer);
          resolveUrl(match[0]);
        }
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`CLI exited ${code}: ${stderr}`)); });
    });
    return { url, stdout };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise(done => {
        child.once('exit', done);
        child.kill('SIGTERM');
      });
    }
  }
}

test('CLI default language follows LC_ALL > LC_MESSAGES > LANG > Intl locale and --lang overrides it', async () => {
  assert.match(await runHelp(['--help'], { LANG: 'ko_KR.UTF-8' }), /사용법:/);
  assert.match(await runHelp(['--help'], { LANG: 'en_US.UTF-8' }), /Usage:/);
  assert.match(await runHelp(['--help'], { LC_ALL: 'C', LANG: 'ko_KR.UTF-8' }), /Usage:/);
  assert.match(await runHelp(['--help'], { LC_MESSAGES: 'ko_KR.UTF-8', LANG: 'en_US.UTF-8' }), /사용법:/);
  assert.match(await runHelp(['--help'], { LC_ALL: 'ko_KR.UTF-8', LANG: 'en_US.UTF-8' }), /사용법:/);

  const unsetHelp = await runHelp(['--help'], {});
  const expectedIntlKo = /^ko(?:[-_.]|$)/i.test(Intl.DateTimeFormat().resolvedOptions().locale);
  assert.match(unsetHelp, expectedIntlKo ? /사용법:/ : /Usage:/);

  assert.match(await runHelp(['--lang', 'ko', '--help'], { LANG: 'en_US.UTF-8' }), /사용법:/);
  assert.match(await runHelp(['--lang', 'en', '--help'], { LANG: 'ko_KR.UTF-8' }), /Usage:/);
});

test('CLI startup URL reflects locale default and --lang override', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'return-cli-lang-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const enStart = await startCliUrl(['--data-dir', join(dir, 'en'), '--port', '0'], { LANG: 'en_US.UTF-8' });
  assert.equal(new URL(enStart.url).searchParams.get('lang'), 'en');
  assert.match(enStart.stdout, /Return Review Console running:/);

  const koStart = await startCliUrl(['--data-dir', join(dir, 'ko'), '--port', '0'], { LANG: 'ko_KR.UTF-8' });
  assert.equal(new URL(koStart.url).searchParams.get('lang'), 'ko');
  assert.match(koStart.stdout, /반품 검수 콘솔 실행 중:/);

  const overrideStart = await startCliUrl(['--data-dir', join(dir, 'override'), '--port', '0', '--lang', 'ko'], { LANG: 'en_US.UTF-8' });
  assert.equal(new URL(overrideStart.url).searchParams.get('lang'), 'ko');
  assert.match(overrideStart.stdout, /반품 검수 콘솔 실행 중:/);
});

test('CLI fails fast with a localized message on Node versions below 22.13.0 without creating data files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'return-cli-old-node-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const preload = join(dir, 'fake-node20.mjs');
  await writeFile(preload, `
    Object.defineProperty(process, 'version', { value: 'v20.20.2', configurable: true });
    Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '20.20.2' }, configurable: true });
  `);

  const enDir = join(dir, 'en-data');
  await assert.rejects(
    execute(process.execPath, ['--import', pathToFileURL(preload).href, cli, '--data-dir', enDir, '--port', '0'], {
      env: localeEnv({ LANG: 'en_US.UTF-8' }),
    }),
    error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Node\.js 22\.13\.0 or later is required \(current: v20\.20\.2\)/);
      assert.doesNotMatch(error.stderr, /ERR_UNKNOWN_BUILTIN_MODULE|at async/);
      return true;
    },
  );
  await assert.rejects(access(enDir), { code: 'ENOENT' });

  const koDir = join(dir, 'ko-data');
  await assert.rejects(
    execute(process.execPath, ['--import', pathToFileURL(preload).href, cli, '--data-dir', koDir, '--port', '0'], {
      env: localeEnv({ LANG: 'ko_KR.UTF-8' }),
    }),
    error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Node\.js 22\.13\.0 이상이 필요합니다 \(현재 버전: v20\.20\.2\)/);
      assert.doesNotMatch(error.stderr, /ERR_UNKNOWN_BUILTIN_MODULE|at async/);
      return true;
    },
  );
  await assert.rejects(access(koDir), { code: 'ENOENT' });

  await assert.rejects(
    execute(process.execPath, ['--import', pathToFileURL(preload).href, cli, 'backup', '--out', join(dir, 'b.sqlite'), '--lang', 'en'], {
      env: localeEnv({ LANG: 'ko_KR.UTF-8' }),
    }),
    error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Node\.js 22\.13\.0 or later is required/);
      return true;
    },
  );
});

test('package exports expose createReturnServer via ESM and Node >=22.13 require()', async () => {
  const esm = await import('@ihyeon/return-review-console');
  assert.equal(typeof esm.createReturnServer, 'function');

  const deep = await import('@ihyeon/return-review-console/server/index.mjs');
  assert.equal(deep.createReturnServer, esm.createReturnServer);

  const require = createRequire(join(rootDir, 'package.json'));
  const cjs = require('@ihyeon/return-review-console');
  assert.equal(typeof cjs.createReturnServer, 'function');
});
