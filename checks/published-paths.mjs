import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const [mode, installed] = process.argv.slice(2);
const directory = await mkdtemp(join(tmpdir(), '반품 검수 '));
const installedPkgs = resolve(installed, 'node_modules/@ihyeon');
async function entry(name) {
  const root = join(installedPkgs, name);
  const { bin, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  console.log(name, version, process.platform, process.version);
  return join(root, bin[name]);
}

async function withConsole(cli, verify, dataDir = join(directory, '로컬 데이터')) {
  const child = spawn(process.execPath, [cli, '--data-dir', dataDir, '--port', '0', '--lang', 'en'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  const timeout = setTimeout(() => child.kill(), 20000);
  try {
    for await (const line of output) {
      const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url) { await verify(url); return; }
    }
    throw new Error('Return Desk exited before printing its address.');
  } finally {
    clearTimeout(timeout);
    output.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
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
    if (supportsBackup) cliRun('restore', '--from', backup, '--data-dir', restored);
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
  } else {
    throw new Error('Choose return or cli and pass a public npm consumer directory.');
  }
  console.log('Published package path check passed.');
} finally {
  await rm(directory, { recursive: true, force: true });
}
