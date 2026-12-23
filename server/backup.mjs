import { link, lstat, mkdir, mkdtemp, open, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class BackupError extends Error {
  constructor(code, cause) {
    super(code, { cause });
    this.code = code;
  }
}

function isSavedRecord(record, id) {
  return record?.id === id && typeof id === 'string' && id.length > 0 &&
    ['item', 'sku', 'reason', 'receivedAt', 'condition', 'warehouse', 'customer'].every(field => typeof record[field] === 'string') &&
    ['pending', 'held', 'approved', 'rejected'].includes(record.status) &&
    Number.isSafeInteger(record.version) && record.version > 0 &&
    (record.assignee === undefined || typeof record.assignee === 'string') &&
    Array.isArray(record.events) && record.events.every(event => event &&
      ['id', 'at', 'actor', 'label'].every(field => typeof event[field] === 'string') &&
      (event.memo === undefined || typeof event.memo === 'string'));
}

function validateSchema(database) {
  const objects = database.prepare(`
    SELECT name, type FROM sqlite_schema
    WHERE name IN ('return_records', 'approval_receipts', 'workspace_metadata')
  `).all();
  const typeOf = name => objects.find(object => object.name === name)?.type;
  const primaryKeyColumns = database.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0');
  const hasPrimaryKey = (table, column) => {
    const key = primaryKeyColumns.all(table);
    return key.length === 1 && key[0].name === column;
  };
  if (typeOf('return_records') !== 'table' || !hasPrimaryKey('return_records', 'id') ||
      typeOf('approval_receipts') !== 'table' || !hasPrimaryKey('approval_receipts', 'idempotency_key')) {
    throw new Error('Invalid Return Desk database');
  }
  database.prepare('SELECT id, ordinal, payload FROM return_records LIMIT 0');
  database.prepare(`
    SELECT idempotency_key, record_id, if_match, reviewer, memo, response_json, etag FROM approval_receipts LIMIT 0
  `);
  // Older releases have the records and receipts tables without a workspace generation.
  const metadata = typeOf('workspace_metadata');
  if (metadata !== undefined && (metadata !== 'table' || !hasPrimaryKey('workspace_metadata', 'key') ||
      typeof database.prepare("SELECT value FROM workspace_metadata WHERE key = 'generation'").get()?.value !== 'string')) {
    throw new Error('Invalid Return Desk workspace metadata');
  }
}

function validateSnapshot(file) {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    database.exec('PRAGMA trusted_schema = OFF');
    validateSchema(database);
    for (const row of database.prepare('SELECT id, payload FROM return_records').iterate()) {
      if (!isSavedRecord(JSON.parse(row.payload), row.id)) throw new Error('Invalid return record');
    }
    for (const row of database.prepare('SELECT record_id, response_json, etag FROM approval_receipts').iterate()) {
      if (!isSavedRecord(JSON.parse(row.response_json), row.record_id) || typeof row.etag !== 'string' || !row.etag) {
        throw new Error('Invalid approval receipt');
      }
    }
  } finally {
    database.close();
  }
}

export async function backupDatabase(source, destination) {
  let database;
  try {
    if (!(await lstat(source)).isFile()) throw new Error('Expected a regular file');
    database = new DatabaseSync(source, { readOnly: true });
    database.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000');
    const integrity = database.prepare('PRAGMA integrity_check(1)').get();
    if (integrity.integrity_check !== 'ok') {
      throw new Error('Invalid Return Desk database');
    }
    validateSchema(database);
  } catch (error) {
    database?.close();
    throw new BackupError('invalidSource', error);
  }
  try {
    const staging = await mkdtemp(join(dirname(destination), '.return-snapshot-'));
    try {
      const file = join(staging, 'snapshot.sqlite');
      const handle = await open(file, 'wx', 0o600);
      await handle.close();
      database.prepare('VACUUM INTO ?').run(file);
      // Validate the actual snapshot because a live workspace can change during a backup.
      try { validateSnapshot(file); } catch (error) { throw new BackupError('invalidSource', error); }
      const snapshot = await open(file, 'r+');
      try { await snapshot.sync(); } finally { await snapshot.close(); }
      await link(file, destination);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError(error.code === 'EEXIST' ? 'targetExists' : 'copyFailed', error);
  } finally {
    database.close();
  }
}

export async function restoreDatabase(source, directory, databaseFile) {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    throw new BackupError(error.code === 'EEXIST' ? 'targetExists' : 'copyFailed', error);
  }
  try {
    await backupDatabase(source, join(directory, databaseFile));
  } catch (error) {
    // Remove only our empty directory. Another process may have started using it.
    await rmdir(directory).catch(() => {});
    throw error;
  }
}
