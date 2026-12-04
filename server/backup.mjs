import { link, lstat, mkdir, mkdtemp, open, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class BackupError extends Error {
  constructor(code, cause) {
    super(code, { cause });
    this.code = code;
  }
}

export async function backupDatabase(source, destination) {
  let database;
  try {
    if (!(await lstat(source)).isFile()) throw new Error('Expected a regular file');
    database = new DatabaseSync(source, { readOnly: true });
    database.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000');
    const integrity = database.prepare('PRAGMA integrity_check(1)').get();
    if (integrity.integrity_check !== 'ok' ||
        typeof database.prepare("SELECT value FROM workspace_metadata WHERE key = 'generation'").get()?.value !== 'string') {
      throw new Error('Invalid Return Desk database');
    }
    database.prepare('SELECT id, ordinal, payload FROM return_records LIMIT 0');
    database.prepare('SELECT idempotency_key, response_json, etag FROM approval_receipts LIMIT 0');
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
      const snapshot = await open(file, 'r+');
      try { await snapshot.sync(); } finally { await snapshot.close(); }
      await link(file, destination);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch (error) {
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
