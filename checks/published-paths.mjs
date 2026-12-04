import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const [mode, installed] = process.argv.slice(2);
const directory = await mkdtemp(join(tmpdir(), '반품 검수 '));
const installedPkgs = resolve(installed, 'node_modules/@ihyeon');
async function entry(name) {
  const root = join(installedPkgs, name);
  const { bin, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  console.log(name, version, process.platform, process.version);
  return join(root, bin[name]);
}

async function withLoopbackProcess(cli, args, verify) {
  const child = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  const timeout = setTimeout(() => child.kill(), 20000);
  try {
    for await (const line of output) {
      const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url) { await verify(url); return; }
    }
    throw new Error('The local CLI exited before printing its address.');
  } finally {
    clearTimeout(timeout);
    output.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

function withConsole(cli, verify, dataDir = join(directory, '로컬 데이터')) {
  return withLoopbackProcess(cli, ['--data-dir', dataDir, '--port', '0', '--lang', 'en'], verify);
}

async function browserCase(flow, workspace) {
  const fixture = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end('<h1>Windows Flow QA fixture</h1>');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const origin = 'http://127.0.0.1:' + fixture.address().port;
  const run = (...args) => promisify(execFile)(process.execPath, [flow, ...args, '--workspace', workspace], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
  });
  try {
    await run('connect', 'browser', '--url', origin);
    const suite = join(workspace, 'cases', '브라우저.json');
    await writeFile(suite, JSON.stringify({
      schemaVersion: 'flow-qa/suite-1', id: 'windows', title: 'Windows QA',
      requirements: [{ id: 'R1', text: 'Show the fixture title' }],
      cases: [{ id: 'TC-01', title: 'Fixture title', requirementIds: ['R1'], preconditions: [], questions: [], steps: [
        { type: 'open', path: '/' },
        { type: 'assertText', locator: { by: 'role', value: 'heading' }, expected: 'Windows Flow QA fixture', match: 'equals' },
      ] }],
    }));
    await run('run', suite, '--target', 'browser');
    const runs = join(workspace, '.flowqa', 'runs');
    const [id] = (await readdir(runs)).filter(name => !name.startsWith('.'));
    const archive = join(runs, id);
    const report = JSON.parse(await readFile(join(archive, 'qa-report.json'), 'utf8'));
    assert.equal(report.cases[0].id, 'TC-01');
    assert.equal(report.cases[0].status, 'passed');
    assert.match((await run('report', archive)).stdout, /Fixture title/);
    console.log('Flow QA web case executed and its saved report reopened.');
  } finally {
    await new Promise(resolve => fixture.close(resolve));
  }
}

async function largeDraft(error, run) {
  const root = join(installedPkgs, 'error-to-test');
  const profile = join(root, 'examples', 'profile.json');
  const sample = JSON.parse(await readFile(join(root, 'examples', 'errors.json'), 'utf8'));
  sample.events = sample.events.filter(event => event.type !== 'manual');
  const input = join(directory, '초안 입력.json');
  const bundle = join(directory, '초안 번들');
  const output = join(directory, '자동 검토');
  await writeFile(input, JSON.stringify(sample));
  run(error, 'analyze', '--input', input, '--profile', profile, '--out', bundle);
  const require = createRequire(join(resolve(installed), 'package.json'));
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const args = ['review', bundle, '--input', input, '--profile', profile];
  const raw = JSON.stringify(Array.from({ length: 70 }, () => ({
    type: 'fill', locator: { by: 'label', value: 'Sample notes' }, value: 'x'.repeat(7900),
  })), null, 2);
  try {
    const page = await browser.newPage();
    const editor = page.getByLabel('Test steps · JSON array').first();
    let file;
    await withLoopbackProcess(error, [...args, '--out', output], async origin => {
      await page.goto(origin);
      await editor.fill(raw);
      const waiting = page.waitForResponse(response => response.url().endsWith('/api/draft'));
      await page.getByRole('button', { name: 'Save draft' }).click();
      const response = await waiting;
      const result = await response.json();
      assert.equal(response.status(), 200, result.error);
      file = join(output, result.file);
      const saved = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(Object.values(saved.stepText)[0], raw);
      assert.equal(saved.profile.scenarios.find(rule => Object.hasOwn(saved.stepText, rule.id)).steps.length, 0);
    });
    await withLoopbackProcess(error, [...args, '--out', join(directory, '검토 다시 열기'), '--draft', file], async origin => {
      await page.goto(origin);
      assert.equal(await editor.inputValue(), raw);
    });
    console.log('Error to Test browser saved and reopened the large draft.');
  } finally {
    await browser.close();
  }
}

try {
  if (mode === 'return') {
    const cli = await entry('return-review-console');
    const record = '/api/returns/RET-2418';
    const source = join(directory, '로컬 데이터');
    const restored = join(directory, '복원 데이터');
    const backup = join(directory, '검수 백업.sqlite');
    const cliRun = (...args) => execFileSync(process.execPath, [cli, ...args, '--lang', 'en'], {
      cwd: directory, encoding: 'utf8', timeout: 15000,
    });
    const supportsBackup = cliRun('--help').includes('backup --out');
    let hold;
    await withConsole(cli, async origin => {
      const first = await fetch(origin + record);
      assert.equal((await first.json()).record.status, 'pending');
      hold = {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'If-Match': first.headers.get('etag'), 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ reviewer: '민서', memo: '합성 검수 사유' }),
      };
      const update = await fetch(origin + record + '/hold', hold);
      assert.equal(update.status, 200);
      if (supportsBackup) cliRun('backup', '--data-dir', source, '--out', backup);
    });
    if (supportsBackup) {
      cliRun('restore', '--from', backup, '--data-dir', restored);
      const { DatabaseSync } = await import('node:sqlite');
      const broken = join(directory, '손상된 백업.sqlite');
      const rejected = join(directory, '복원 거부');
      await copyFile(backup, broken);
      const db = new DatabaseSync(broken);
      try {
        db.prepare('UPDATE return_records SET payload = ? WHERE id = ?').run('{', 'RET-2418');
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      } finally {
        db.close();
      }
      assert.throws(() => cliRun('restore', '--from', broken, '--data-dir', rejected), /not a valid/);
      await assert.rejects(access(rejected), { code: 'ENOENT' });
      console.log('Logically invalid SQLite snapshot refused before activation.');
    }
    await withConsole(cli, async origin => {
      const current = (await (await fetch(origin + record)).json()).record;
      assert.equal(current.status, 'held');
      assert.equal(current.events.at(-1).memo, '합성 검수 사유');
      assert.equal((await fetch(origin + record + '/hold', hold)).status, 200);
    }, supportsBackup ? restored : source);
    console.log(supportsBackup ? 'Live snapshot and restored receipt verified.' : 'Restart and saved receipt verified.');
  } else if (mode === 'cli') {
    const flow = await entry('flow-qa');
    const error = await entry('error-to-test');
    const run = (cli, ...args) => execFileSync(process.execPath, [cli, ...args], { cwd: directory, encoding: 'utf8', timeout: 30000 });
    const workspace = join(directory, '실행 공간');
    run(flow, 'init', workspace);
    run(flow, 'connect', 'test', '--url', 'http://127.0.0.1:4111', '--workspace', workspace);
    const config = JSON.parse(await readFile(join(workspace, 'flowqa.config.json'), 'utf8'));
    assert.equal(config.targets.test.baseUrl ?? config.targets.test.url, 'http://127.0.0.1:4111');
    const logs = join(directory, '오류 기록.json');
    const bundle = join(directory, '검토 결과');
    const ref = { project: 'windows-demo', eventId: 'sample-event' };
    const event = { ...ref, schemaVersion: 1, environment: 'test', release: 'test', sdkVersion: '0.2.32', occurredAt: '2026-11-30T00:00:00.000Z', viewId: 'demo', sequence: 1, elapsedMs: 1, type: 'javascript', message: '합성 오류', page: 'http://localhost/details', runtime: 'browser' };
    await writeFile(logs, JSON.stringify({ schemaVersion: 1, events: [event] }));
    run(error, 'analyze', '--input', logs, '--out', bundle);
    const result = JSON.parse(run(error, 'trace', bundle, '--reference', JSON.stringify(ref), '--format', 'json'));
    assert.ok(result.found && result.matches.length === 1);
    await browserCase(flow, workspace);
    await largeDraft(error, run);
  } else {
    throw new Error('Choose return or cli and pass a public npm consumer directory.');
  }
  console.log('Published package path check passed.');
} finally {
  await rm(directory, { recursive: true, force: true });
}
