import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { backupDatabase, restoreDatabase } from './backup.mjs';
import { openReturnStorage } from './storage.mjs';
import fixtures from '../shared/fixtures.json' with { type: 'json' };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function removeDirectory(directory) {
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

async function withTempDirectory(prefix, run) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try {
    await run(directory);
  } finally {
    await removeDirectory(directory);
  }
}

function cloneFixture(id) {
  const match = fixtures.find(record => record.id === id);
  assert.ok(match, `Missing fixture ${id}`);
  return structuredClone(match);
}

async function assertColdBackup(root, source, request, approvedRecord, legacyEtag) {
  const original = await readFile(source);
  const snapshot = join(root, 'legacy-snapshot.sqlite');
  const restoreDir = join(root, 'restored-legacy');
  await backupDatabase(source, snapshot);
  await restoreDatabase(snapshot, restoreDir, 'console.sqlite');
  assert.deepEqual(await readFile(source), original);

  const storage = openReturnStorage({ databasePath: join(restoreDir, 'console.sqlite'), fixtures });
  try {
    assert.deepEqual(storage.get(request.id), approvedRecord);
    const retry = storage.approve(request);
    assert.equal(retry.kind, 'replay');
    assert.deepEqual(retry.record, approvedRecord);
    assert.equal(retry.etag, legacyEtag);
  } finally {
    storage.close();
  }
}

test('migrates 0.1.x SQLite database (no command column, no workspace_metadata) without data loss', async () => {
  await withTempDirectory('return-migration-v01-', async root => {
    const dbPath = join(root, 'console.sqlite');
    const approveKey = randomUUID();

    const approvedRecord = cloneFixture('RET-2418');
    approvedRecord.status = 'approved';
    approvedRecord.version = 2;
    approvedRecord.events.push({
      id: 'EV-LEGACY-01-APPROVE',
      at: '2026-11-19T02:10:00.000Z',
      actor: '민서',
      label: '검수 승인',
      memo: '포장 상태 양호',
    });

    const pendingRecord = cloneFixture('RET-2421');

    // Construct an authentic 0.1.x database: no workspace_metadata table, no command column.
    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE return_records (
          id TEXT PRIMARY KEY,
          ordinal INTEGER NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE TABLE approval_receipts (
          idempotency_key TEXT PRIMARY KEY,
          record_id TEXT NOT NULL,
          if_match TEXT NOT NULL,
          reviewer TEXT NOT NULL,
          memo TEXT NOT NULL,
          response_json TEXT NOT NULL,
          etag TEXT NOT NULL
        );
      `);
      const insertRecord = legacyDb.prepare('INSERT INTO return_records (id, ordinal, payload) VALUES (?, ?, ?)');
      insertRecord.run(approvedRecord.id, 0, JSON.stringify(approvedRecord));
      insertRecord.run(pendingRecord.id, 1, JSON.stringify(pendingRecord));
      legacyDb.prepare(`
        INSERT INTO approval_receipts (idempotency_key, record_id, if_match, reviewer, memo, response_json, etag)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(approveKey, approvedRecord.id, '"1"', '민서', '포장 상태 양호', JSON.stringify(approvedRecord), '"2"');
    } finally {
      legacyDb.close();
    }

    await assertColdBackup(root, dbPath, {
      id: approvedRecord.id, ifMatch: '"1"', reviewer: '민서', memo: '포장 상태 양호', key: approveKey,
    }, approvedRecord, '"2"');

    let workspaceId;
    const storage = openReturnStorage({ databasePath: dbPath, fixtures });
    try {
      workspaceId = storage.workspaceId;
      assert.match(workspaceId, UUID_PATTERN);

      // Existing approved record & audit history survive intact; missing fixtures are seeded additively.
      assert.deepEqual(storage.get('RET-2418'), approvedRecord);
      assert.deepEqual(storage.get('RET-2421'), pendingRecord);
      assert.equal(storage.list().length, fixtures.length);

      // Legacy approval receipt replays cleanly (command defaulted to 'approve') and blocks key reuse.
      const replayViaApprove = storage.approve({
        id: 'RET-2418', ifMatch: '"1"', reviewer: '민서', memo: '포장 상태 양호', key: approveKey,
      });
      assert.equal(replayViaApprove.kind, 'replay');
      assert.deepEqual(replayViaApprove.record, approvedRecord);
      assert.equal(replayViaApprove.etag, '"2"');

      const reusedAsHold = storage.transition({
        command: 'hold', id: 'RET-2418', ifMatch: '"1"', reviewer: '민서', memo: '포장 상태 양호', key: approveKey,
      });
      assert.equal(reusedAsHold.kind, 'reusedKey');

      // Legacy unprefixed ETag is rejected as stale for new writes, returning workspace-scoped ETag.
      const staleLegacyWrite = storage.transition({
        command: 'hold', id: 'RET-2421', ifMatch: '"1"', reviewer: '지훈', memo: '재검수 필요', key: randomUUID(),
      });
      assert.equal(staleLegacyWrite.kind, 'stale');
      assert.equal(staleLegacyWrite.etag, `"${workspaceId}:1"`);

      // Full new workflow (hold -> assign -> replay -> unassign -> assign -> reapprove) works cleanly.
      const hold = storage.transition({
        command: 'hold', id: 'RET-2421', ifMatch: staleLegacyWrite.etag, reviewer: '지훈', memo: '실물 재검수 필요', key: randomUUID(),
      });
      assert.equal(hold.kind, 'committed');
      assert.equal(hold.record.status, 'held');

      const assignKey = randomUUID();
      const assign = storage.transition({
        command: 'assign', id: 'RET-2421', ifMatch: hold.etag, reviewer: '민서', memo: '', key: assignKey,
      });
      assert.equal(assign.kind, 'committed');
      assert.equal(assign.record.assignee, '민서');

      const assignReplay = storage.transition({
        command: 'assign', id: 'RET-2421', ifMatch: hold.etag, reviewer: '민서', memo: '', key: assignKey,
      });
      assert.equal(assignReplay.kind, 'replay');
      assert.deepEqual(assignReplay.record, assign.record);

      const unassign = storage.transition({
        command: 'unassign', id: 'RET-2421', ifMatch: assign.etag, reviewer: '민서', memo: '', key: randomUUID(),
      });
      assert.equal(unassign.kind, 'committed');
      assert.equal(unassign.record.assignee, undefined);

      const secondAssign = storage.transition({
        command: 'assign', id: 'RET-2421', ifMatch: unassign.etag, reviewer: '지훈', memo: '', key: randomUUID(),
      });
      assert.equal(secondAssign.kind, 'committed');
      assert.equal(secondAssign.record.assignee, '지훈');

      const reapproveKey = randomUUID();
      const reapprove = storage.transition({
        command: 'reapprove', id: 'RET-2421', ifMatch: secondAssign.etag, reviewer: '지훈', memo: '재검수 이상 없음', key: reapproveKey,
      });
      assert.equal(reapprove.kind, 'committed');
      assert.equal(reapprove.record.status, 'approved');
      assert.equal(reapprove.record.assignee, undefined);

      // Backup and restore work cleanly on the migrated database.
      const backupFile = join(root, 'upgraded-v01.sqlite');
      const restoredDir = join(root, 'restored-v01');
      await backupDatabase(dbPath, backupFile);
      await restoreDatabase(backupFile, restoredDir, 'console.sqlite');

      const restored = openReturnStorage({ databasePath: join(restoredDir, 'console.sqlite'), fixtures });
      try {
        assert.equal(restored.workspaceId, workspaceId);
        assert.deepEqual(restored.get('RET-2418'), approvedRecord);
        assert.deepEqual(restored.get('RET-2421'), reapprove.record);
        assert.equal(restored.approve({
          id: 'RET-2418', ifMatch: '"1"', reviewer: '민서', memo: '포장 상태 양호', key: approveKey,
        }).kind, 'replay');
        assert.equal(restored.transition({
          command: 'reapprove', id: 'RET-2421', ifMatch: secondAssign.etag, reviewer: '지훈', memo: '재검수 이상 없음', key: reapproveKey,
        }).kind, 'replay');
      } finally {
        restored.close();
      }
    } finally {
      storage.close();
    }

    // Reopening preserves the migrated schema and generated workspaceId.
    const reopened = openReturnStorage({ databasePath: dbPath, fixtures });
    try {
      assert.equal(reopened.workspaceId, workspaceId);
      assert.deepEqual(reopened.get('RET-2418'), approvedRecord);
      assert.equal(reopened.get('RET-2421').status, 'approved');
    } finally {
      reopened.close();
    }
  });
});

test('migrates 0.2.x SQLite database (with command column, without workspace_metadata or assignee)', async () => {
  await withTempDirectory('return-migration-v02-', async root => {
    const dbPath = join(root, 'console.sqlite');
    const approveKey = randomUUID();
    const holdKey = randomUUID();
    const rejectHoldKey = randomUUID();
    const rejectKey = randomUUID();

    const approvedRecord = cloneFixture('RET-2418');
    approvedRecord.status = 'approved';
    approvedRecord.version = 2;
    approvedRecord.events.push({
      id: 'EV-LEGACY-02-APPROVE',
      at: '2026-11-20T01:00:00.000Z',
      actor: '민서',
      label: '검수 승인',
      memo: '기본 검수 통과',
    });

    const heldRecord = cloneFixture('RET-2421');
    heldRecord.status = 'held';
    heldRecord.version = 2;
    heldRecord.events.push({
      id: 'EV-LEGACY-02-HOLD',
      at: '2026-11-20T02:00:00.000Z',
      actor: '지훈',
      label: '검수 보류',
      memo: '가죽 스크래치 확인 필요',
    });

    const rejectedRecord = cloneFixture('RET-2423');
    rejectedRecord.status = 'rejected';
    rejectedRecord.version = 3;
    rejectedRecord.events.push(
      {
        id: 'EV-LEGACY-02-HOLD-2',
        at: '2026-11-20T03:00:00.000Z',
        actor: '민서',
        label: '검수 보류',
        memo: '단추 누락 의심',
      },
      {
        id: 'EV-LEGACY-02-REJECT',
        at: '2026-11-20T04:00:00.000Z',
        actor: '지훈',
        label: '재검수 반려',
        memo: '착용 흔적 및 단추 분실 확인',
      },
    );

    // Authentic 0.2.0-0.2.3 schema: command column present, no workspace_metadata table, unprefixed ETags.
    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE return_records (
          id TEXT PRIMARY KEY,
          ordinal INTEGER NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE TABLE approval_receipts (
          idempotency_key TEXT PRIMARY KEY,
          record_id TEXT NOT NULL,
          if_match TEXT NOT NULL,
          reviewer TEXT NOT NULL,
          memo TEXT NOT NULL,
          response_json TEXT NOT NULL,
          etag TEXT NOT NULL,
          command TEXT NOT NULL DEFAULT 'approve'
        );
      `);
      const insertRecord = legacyDb.prepare('INSERT INTO return_records (id, ordinal, payload) VALUES (?, ?, ?)');
      const seeded = new Map([
        ['RET-2418', approvedRecord],
        ['RET-2421', heldRecord],
        ['RET-2423', rejectedRecord],
      ]);
      fixtures.forEach((record, ordinal) => {
        const value = seeded.get(record.id) ?? record;
        insertRecord.run(value.id, ordinal, JSON.stringify(value));
      });

      const insertReceipt = legacyDb.prepare(`
        INSERT INTO approval_receipts (idempotency_key, record_id, if_match, reviewer, memo, response_json, etag, command)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertReceipt.run(approveKey, 'RET-2418', '"1"', '민서', '기본 검수 통과', JSON.stringify(approvedRecord), '"2"', 'approve');
      insertReceipt.run(holdKey, 'RET-2421', '"1"', '지훈', '가죽 스크래치 확인 필요', JSON.stringify(heldRecord), '"2"', 'hold');
      const midHeld = structuredClone(rejectedRecord);
      midHeld.status = 'held';
      midHeld.version = 2;
      midHeld.events = midHeld.events.slice(0, 2);
      insertReceipt.run(rejectHoldKey, 'RET-2423', '"1"', '민서', '단추 누락 의심', JSON.stringify(midHeld), '"2"', 'hold');
      insertReceipt.run(rejectKey, 'RET-2423', '"2"', '지훈', '착용 흔적 및 단추 분실 확인', JSON.stringify(rejectedRecord), '"3"', 'reject');
    } finally {
      legacyDb.close();
    }

    await assertColdBackup(root, dbPath, {
      id: approvedRecord.id, ifMatch: '"1"', reviewer: '민서', memo: '기본 검수 통과', key: approveKey,
    }, approvedRecord, '"2"');

    const storage = openReturnStorage({ databasePath: dbPath, fixtures });
    try {
      const { workspaceId } = storage;
      assert.match(workspaceId, UUID_PATTERN);

      // All legacy statuses & audit histories survive intact; pre-assignment held record reads unassigned.
      assert.deepEqual(storage.get('RET-2418'), approvedRecord);
      assert.deepEqual(storage.get('RET-2421'), heldRecord);
      assert.equal(storage.get('RET-2421').assignee, undefined);
      assert.deepEqual(storage.get('RET-2423'), rejectedRecord);

      // Legacy receipts replay faithfully and reject mismatched commands.
      assert.equal(storage.transition({
        command: 'hold', id: 'RET-2421', ifMatch: '"1"', reviewer: '지훈', memo: '가죽 스크래치 확인 필요', key: holdKey,
      }).kind, 'replay');
      assert.equal(storage.transition({
        command: 'reject', id: 'RET-2423', ifMatch: '"2"', reviewer: '지훈', memo: '착용 흔적 및 단추 분실 확인', key: rejectKey,
      }).kind, 'replay');
      assert.equal(storage.transition({
        command: 'reapprove', id: 'RET-2423', ifMatch: '"2"', reviewer: '지훈', memo: '착용 흔적 및 단추 분실 확인', key: rejectKey,
      }).kind, 'reusedKey');

      // Pre-existing held record can be assigned, released, reassigned, and rejected in the upgraded DB.
      const heldEtag = `"${workspaceId}:2"`;
      const claimed = storage.transition({
        command: 'assign', id: 'RET-2421', ifMatch: heldEtag, reviewer: '민서', memo: '', key: randomUUID(),
      });
      assert.equal(claimed.kind, 'committed');
      assert.equal(claimed.record.assignee, '민서');

      const rejected = storage.transition({
        command: 'reject', id: 'RET-2421', ifMatch: claimed.etag, reviewer: '민서', memo: '실물 스크래치 확정', key: randomUUID(),
      });
      assert.equal(rejected.kind, 'committed');
      assert.equal(rejected.record.status, 'rejected');
      assert.equal(rejected.record.assignee, undefined);
      assert.equal(rejected.record.events.at(-1).label, '재검수 반려');

      // Backup & restore preserve both migrated 0.2.x records/receipts and new transitions.
      const backupFile = join(root, 'upgraded-v02.sqlite');
      const restoredDir = join(root, 'restored-v02');
      await backupDatabase(dbPath, backupFile);
      await restoreDatabase(backupFile, restoredDir, 'console.sqlite');

      const restored = openReturnStorage({ databasePath: join(restoredDir, 'console.sqlite'), fixtures });
      try {
        assert.equal(restored.workspaceId, workspaceId);
        assert.deepEqual(restored.get('RET-2418'), approvedRecord);
        assert.deepEqual(restored.get('RET-2421'), rejected.record);
        assert.deepEqual(restored.get('RET-2423'), rejectedRecord);
        assert.equal(restored.transition({
          command: 'hold', id: 'RET-2421', ifMatch: '"1"', reviewer: '지훈', memo: '가죽 스크래치 확인 필요', key: holdKey,
        }).kind, 'replay');
      } finally {
        restored.close();
      }
    } finally {
      storage.close();
    }
  });
});

test('preserves 0.3.x SQLite database workspace generation, held assignment, and receipts', async () => {
  await withTempDirectory('return-migration-v03-', async root => {
    const dbPath = join(root, 'console.sqlite');
    const legacyWorkspaceId = '11111111-2222-4333-8444-555555555555';
    const holdKey = randomUUID();
    const assignKey = randomUUID();

    const heldMid = cloneFixture('RET-2418');
    heldMid.status = 'held';
    heldMid.version = 2;
    heldMid.events.push({
      id: 'EV-LEGACY-03-HOLD',
      at: '2026-11-25T01:00:00.000Z',
      actor: '지훈',
      label: '검수 보류',
      memo: '재봉선 확인 필요',
    });

    const assignedHeld = structuredClone(heldMid);
    assignedHeld.assignee = '민서';
    assignedHeld.version = 3;
    assignedHeld.events.push({
      id: 'EV-LEGACY-03-ASSIGN',
      at: '2026-11-25T01:10:00.000Z',
      actor: '민서',
      label: '재검수 담당',
    });

    // Authentic 0.2.8 / 0.3.x database with workspace_metadata, command column, and assigned held record.
    // Intentionally omit the last fixture to confirm additive seeding preserves existing rows.
    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE return_records (
          id TEXT PRIMARY KEY,
          ordinal INTEGER NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE TABLE approval_receipts (
          idempotency_key TEXT PRIMARY KEY,
          record_id TEXT NOT NULL,
          if_match TEXT NOT NULL,
          reviewer TEXT NOT NULL,
          memo TEXT NOT NULL,
          response_json TEXT NOT NULL,
          etag TEXT NOT NULL,
          command TEXT NOT NULL DEFAULT 'approve'
        );
        CREATE TABLE workspace_metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      legacyDb.prepare('INSERT INTO workspace_metadata (key, value) VALUES (?, ?)').run('generation', legacyWorkspaceId);
      const insertRecord = legacyDb.prepare('INSERT INTO return_records (id, ordinal, payload) VALUES (?, ?, ?)');
      fixtures.slice(0, -1).forEach((record, ordinal) => {
        const value = record.id === 'RET-2418' ? assignedHeld : record;
        insertRecord.run(value.id, ordinal, JSON.stringify(value));
      });
      const insertReceipt = legacyDb.prepare(`
        INSERT INTO approval_receipts (idempotency_key, record_id, if_match, reviewer, memo, response_json, etag, command)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertReceipt.run(
        holdKey, 'RET-2418', `"${legacyWorkspaceId}:1"`, '지훈', '재봉선 확인 필요',
        JSON.stringify(heldMid), `"${legacyWorkspaceId}:2"`, 'hold',
      );
      insertReceipt.run(
        assignKey, 'RET-2418', `"${legacyWorkspaceId}:2"`, '민서', '',
        JSON.stringify(assignedHeld), `"${legacyWorkspaceId}:3"`, 'assign',
      );
    } finally {
      legacyDb.close();
    }

    const storage = openReturnStorage({ databasePath: dbPath, fixtures });
    try {
      assert.equal(storage.workspaceId, legacyWorkspaceId);
      assert.deepEqual(storage.get('RET-2418'), assignedHeld);
      assert.equal(storage.list().length, fixtures.length);
      assert.equal(storage.get(fixtures.at(-1).id)?.status, 'pending');

      // Existing assign receipt replays cleanly with the preserved workspaceId.
      const assignReplay = storage.transition({
        command: 'assign', id: 'RET-2418', ifMatch: `"${legacyWorkspaceId}:2"`, reviewer: '민서', memo: '', key: assignKey,
      });
      assert.equal(assignReplay.kind, 'replay');
      assert.deepEqual(assignReplay.record, assignedHeld);
      assert.equal(assignReplay.etag, `"${legacyWorkspaceId}:3"`);

      // Existing assigned held record supports unassign -> reapprove cleanly.
      const unassigned = storage.transition({
        command: 'unassign', id: 'RET-2418', ifMatch: `"${legacyWorkspaceId}:3"`, reviewer: '민서', memo: '', key: randomUUID(),
      });
      assert.equal(unassigned.kind, 'committed');
      assert.equal(unassigned.record.assignee, undefined);

      const reapprovedKey = randomUUID();
      const reapproved = storage.transition({
        command: 'reapprove', id: 'RET-2418', ifMatch: unassigned.etag, reviewer: '지훈', memo: '재봉선 정상 확인', key: reapprovedKey,
      });
      assert.equal(reapproved.kind, 'committed');
      assert.equal(reapproved.record.status, 'approved');
      assert.equal(reapproved.etag, `"${legacyWorkspaceId}:5"`);

      // Backup & restore preserve the exact legacy workspaceId and all receipts.
      const backupFile = join(root, 'upgraded-v03.sqlite');
      const restoredDir = join(root, 'restored-v03');
      await backupDatabase(dbPath, backupFile);
      await restoreDatabase(backupFile, restoredDir, 'console.sqlite');

      const restored = openReturnStorage({ databasePath: join(restoredDir, 'console.sqlite'), fixtures });
      try {
        assert.equal(restored.workspaceId, legacyWorkspaceId);
        assert.deepEqual(restored.get('RET-2418'), reapproved.record);
        assert.equal(restored.transition({
          command: 'assign', id: 'RET-2418', ifMatch: `"${legacyWorkspaceId}:2"`, reviewer: '민서', memo: '', key: assignKey,
        }).kind, 'replay');
        assert.equal(restored.transition({
          command: 'reapprove', id: 'RET-2418', ifMatch: unassigned.etag, reviewer: '지훈', memo: '재봉선 정상 확인', key: reapprovedKey,
        }).kind, 'replay');
      } finally {
        restored.close();
      }
    } finally {
      storage.close();
    }
  });
});
