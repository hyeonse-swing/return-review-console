export type ReturnStatus = 'pending' | 'held' | 'approved' | 'rejected';

export interface ReturnEvent {
  id: string;
  at: string;
  actor: string;
  label: string;
  memo?: string;
}

export interface ReturnRecord {
  id: string;
  item: string;
  sku: string;
  reason: string;
  receivedAt: string;
  condition: string;
  warehouse: string;
  customer: string;
  status: ReturnStatus;
  version: number;
  assignee?: string;
  events: ReturnEvent[];
}

export type TransitionCommand = 'approve' | 'hold' | 'reapprove' | 'reject' | 'assign' | 'unassign';

export interface ReturnStorageOptions {
  /**
   * Absolute path to the SQLite database file, or `undefined` for an in-memory database.
   */
  databasePath?: string;
  fixtures: ReturnRecord[];
}

export interface TransitionOptions {
  command: TransitionCommand;
  id: string;
  ifMatch: string;
  reviewer: string;
  memo: string;
  key?: string;
  unavailable?: boolean;
}

export type TransitionResult =
  | { kind: 'privateInput' }
  | { kind: 'notFound' }
  | { kind: 'reusedKey' }
  | { kind: 'unavailable' }
  | { kind: 'stale'; record: ReturnRecord; etag: string }
  | { kind: 'invalidTransition'; record: ReturnRecord; etag: string }
  | { kind: 'replay'; record: ReturnRecord; etag: string }
  | { kind: 'committed'; record: ReturnRecord; etag: string };

export type ApproveOptions = Omit<TransitionOptions, 'command'>;

export type ApproveResult =
  | { kind: 'privateInput' }
  | { kind: 'notFound' }
  | { kind: 'reusedKey' }
  | { kind: 'unavailable' }
  | { kind: 'stale'; record: ReturnRecord; etag: string }
  | { kind: 'alreadyApproved'; record: ReturnRecord; etag: string }
  | { kind: 'replay'; record: ReturnRecord; etag: string }
  | { kind: 'approved'; record: ReturnRecord; etag: string };

export interface ReturnStorage {
  readonly workspaceId: string;
  list(): ReturnRecord[];
  get(id: string): ReturnRecord | undefined;
  transition(options: TransitionOptions): TransitionResult;
  approve(options: ApproveOptions): ApproveResult;
  close(): void;
}

export class StorageError extends Error {
  constructor(message?: string);
}

export function openReturnStorage(options: ReturnStorageOptions): ReturnStorage;
