export type BackupErrorCode = 'invalidSource' | 'targetExists' | 'copyFailed';

export class BackupError extends Error {
  readonly code: BackupErrorCode;
  constructor(code: BackupErrorCode, cause?: unknown);
}

export function backupDatabase(source: string, destination: string): Promise<void>;

export function restoreDatabase(source: string, directory: string, databaseFile: string): Promise<void>;
