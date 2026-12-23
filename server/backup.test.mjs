import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openReturnStorage } from './storage.mjs';

const cli = fileURLToPath(new URL('../bin/return-review-console.mjs', import.meta.url));
const fixtures = JSON.parse(await readFile(new URL('../shared/fixtures.json', import.meta.url), 'utf8'));
const execute = promisify(execFile);
const run = (...args) => execute(process.execPath, [cli, ...args, '--lang', 'en']);
const databaseFile = 'console.sqlite';

test('CLI backup and restore preserve live approvals and idempotency receipts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'return-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, '검수 데이터');
  const restored = join(root, '복원 폴더');
  const backup = join(root, '승인 이력.sqlite');
  await mkdir(source);
  const original = openReturnStorage({ databasePath: join(source, databaseFile), fixtures });
  try {
    const id = 'RET-2418';
    const request = { id, memo: '재포장 확인', reviewer: '민서', key: 'snapshot-fixture',
      ifMatch: `"${original.workspaceId}:${original.get(id).version}"` };
    const approved = original.approve(request);
    assert.equal(approved.kind, 'approved');
    assert.match((await run('backup', '--data-dir', source, '--out', backup)).stdout, /Backup file/);
    const originalBytes = await readFile(backup);
    await assert.rejects(run('backup', '--data-dir', source, '--out', backup), /already exists/);
    assert.deepEqual(await readFile(backup), originalBytes);
    assert.match((await run('restore', '--from', backup, '--data-dir', restored)).stdout, /Restored data directory/);
    await assert.rejects(run('restore', '--from', backup, '--data-dir', restored), /already exists/);
    const copy = openReturnStorage({ databasePath: join(restored, databaseFile), fixtures });
    try {
      assert.equal(copy.workspaceId, original.workspaceId);
      assert.deepEqual(copy.get(id), approved.record);
      assert.equal(copy.approve(request).kind, 'replay');
      assert.deepEqual(copy.get(id), approved.record);
    } finally { copy.close(); }
    assert.deepEqual(await readdir(restored), [databaseFile]);
  } finally { original.close(); }
});

test('missing or invalid source does not produce a backup or a restored directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'return-invalid-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bad = join(root, 'bad.sqlite');
  await writeFile(bad, 'invalid database');
  const restored = join(root, 'restored');
  const backup = join(root, 'backup.sqlite');
  await assert.rejects(run('restore', '--from', bad, '--data-dir', restored), /not a valid/);
  await assert.rejects(run('backup', '--out', backup, '--data-dir', join(root, 'missing')), /not a valid/);
  await assert.rejects(access(restored), { code: 'ENOENT' });
  await assert.rejects(access(backup), { code: 'ENOENT' });
});

test('restore rejects unreadable records and invalid receipts in structurally intact snapshots', async t => {
  const root = await mkdtemp(join(tmpdir(), 'return-invalid-payload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [kind, mutation] of [
    ['record', "UPDATE return_records SET payload = '{' WHERE id = 'RET-2418'"],
    ['receipt', "UPDATE approval_receipts SET response_json = '{}'"],
    ['metadata', "DELETE FROM workspace_metadata WHERE key = 'generation'"],
    ['schema', 'DROP TABLE workspace_metadata; ALTER TABLE approval_receipts DROP COLUMN reviewer'],
  ]) {
    const source = join(root, kind);
    const restored = join(root, kind + '-restored');
    await mkdir(source);
    const file = join(source, databaseFile);
    const storage = openReturnStorage({ databasePath: file, fixtures });
    const id = 'RET-2418';
    try {
      assert.equal(storage.approve({
        id, memo: '', reviewer: '민서', key: 'fixture-receipt', ifMatch: `"${storage.workspaceId}:1"`,
      }).kind, 'approved');
    } finally { storage.close(); }
    const db = new DatabaseSync(file);
    try {
      db.exec(mutation);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { db.close(); }
    const before = await readFile(file);
    await assert.rejects(run('restore', '--from', file, '--data-dir', restored), /not a valid/);
    await assert.rejects(access(restored), { code: 'ENOENT' });
    assert.deepEqual(await readFile(file), before);
  }
});

test('backup and restore require the primary keys used by storage', async t => {
  const root = await mkdtemp(join(tmpdir(), 'return-invalid-primary-keys-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [kind, table, replacement] of [
    ['legacy records without key', 'return_records', `
      DROP TABLE workspace_metadata;
      CREATE TABLE return_records AS SELECT * FROM original_data;
    `],
    ['receipts without key', 'approval_receipts', 'CREATE TABLE approval_receipts AS SELECT * FROM original_data;'],
    ['metadata without key', 'workspace_metadata', 'CREATE TABLE workspace_metadata AS SELECT * FROM original_data;'],
    ['composite record key', 'return_records', `
      CREATE TABLE return_records (
        id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (id, ordinal)
      );
      INSERT INTO return_records SELECT * FROM original_data;
    `],
  ]) {
    await t.test(kind, async () => {
      const source = join(root, kind);
      const file = join(source, databaseFile);
      const backup = join(root, kind + '.sqlite');
      const restored = join(root, kind + '-restored');
      await mkdir(source);
      const storage = openReturnStorage({ databasePath: file, fixtures });
      storage.close();

      const db = new DatabaseSync(file);
      try {
        db.exec(`ALTER TABLE ${table} RENAME TO original_data; ${replacement} DROP TABLE original_data;`);
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      } finally { db.close(); }

      const before = await readFile(file);
      await assert.rejects(run('backup', '--data-dir', source, '--out', backup), /not a valid/);
      await assert.rejects(run('restore', '--from', file, '--data-dir', restored), /not a valid/);
      await assert.rejects(access(backup), { code: 'ENOENT' });
      await assert.rejects(access(restored), { code: 'ENOENT' });
      assert.deepEqual(await readFile(file), before);
    });
  }
});
