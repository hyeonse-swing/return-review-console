import { init } from '@ihyeon/browser-error-log';
let collecting = false;
function enableQaDiagnostics() {
  if (collecting || isWebDemo) return;
  collecting = true;
  init({
    project: 'return-review-console',
    endpoint: '/api/client-errors',
    preset: 'minimal',
    captureNetwork: true,
    shouldCaptureHttp: status => status >= 500,
    flushIntervalMs: 150,
  });
}

export interface ReturnRecord {
  id: string;
  item: string;
  sku: string;
  reason: string;
  receivedAt: string;
  condition: string;
  warehouse: string;
  status: 'pending' | 'held' | 'approved' | 'rejected';
  assignee?: string;
  version: number;
  customer: string;
  events: Array<{ id: string; at: string; actor: string; label: string; memo?: string }>;
}

export interface ReturnDetail {
  record: ReturnRecord;
  etag: string;
  workspaceId: string;
}

export const isWebDemo = import.meta.env.MODE === 'demo';

export async function resetWebDemo(): Promise<void> {
  if (isWebDemo) await (await import('./demo')).resetDemo();
}

function detailUrl(id: string) {
  return `/api/returns/${encodeURIComponent(id)}`;
}

export async function loadQueue(signal: AbortSignal): Promise<{ records: ReturnRecord[]; workspaceId: string }> {
  if (isWebDemo) return (await import('./demo')).demoQueue(signal);
  const response = await fetch('/api/returns', { signal });
  const workspaceId = response.headers.get('X-Workspace-Id');
  if (!response.ok || !workspaceId) throw new Error('Queue unavailable');
  if (response.headers.get('X-Local-QA') === '1') enableQaDiagnostics();
  const { records } = await response.json() as { records: ReturnRecord[] };
  return { records, workspaceId };
}

export async function loadDetail(id: string, signal: AbortSignal): Promise<ReturnDetail> {
  if (isWebDemo) return (await import('./demo')).demoDetail(id, signal);
  const response = await fetch(detailUrl(id), { signal });
  const etag = response.headers.get('ETag');
  const workspaceId = response.headers.get('X-Workspace-Id');
  if (!response.ok || !etag || !workspaceId) throw new Error('Return detail unavailable');
  const { record } = await response.json() as { record: ReturnRecord };
  return { record, etag, workspaceId };
}

export type ReviewCommand = 'approve' | 'hold' | 'reapprove' | 'reject';
export type AssignmentCommand = 'assign' | 'unassign';
export type ReviewResult =
  | { kind: 'approved'; record: ReturnRecord; etag: string; workspaceId: string }
  | { kind: 'conflict'; record: ReturnRecord; etag: string; workspaceId: string }
  | { kind: 'failed' }
  | { kind: 'uncertain' };

export async function submitReview(command: ReviewCommand | AssignmentCommand, detail: ReturnDetail, reviewer: string, memo: string, operationKey: string): Promise<ReviewResult> {
  try {
    if (isWebDemo) return await (await import('./demo')).demoReview(command, detail, reviewer, memo, operationKey);
    const response = await fetch(`${detailUrl(detail.record.id)}/${command}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-Match': detail.etag, 'Idempotency-Key': operationKey,
        'X-Workspace-Id': detail.workspaceId },
      body: JSON.stringify({ reviewer, memo }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok || response.status === 412 || response.status === 409) {
      const { record } = await response.json() as { record?: ReturnRecord };
      if (record && typeof record.version === 'number') {
        const etag = response.headers.get('ETag') ?? `"${record.version}"`;
        const workspaceId = response.headers.get('X-Workspace-Id');
        if (!workspaceId) return { kind: 'uncertain' };
        if (response.ok && response.headers.get('X-Idempotency-Replay') === '1') {
          const latest = await loadDetail(record.id, AbortSignal.timeout(10_000));
          return { kind: latest.workspaceId === detail.workspaceId ? 'approved' : 'conflict', ...latest };
        }
        return { kind: response.ok ? 'approved' : 'conflict', record, etag, workspaceId };
      }
      return { kind: response.ok ? 'uncertain' : 'failed' };
    }
    if (response.status === 503) {
      const { code } = await response.json() as { code?: string };
      return { kind: code === 'APPROVAL_UNAVAILABLE' || code === 'REVIEW_UNAVAILABLE' ? 'failed' : 'uncertain' };
    }
    return { kind: response.status < 500 ? 'failed' : 'uncertain' };
  } catch {
    return { kind: 'uncertain' };
  }
}

export function approve(detail: ReturnDetail, reviewer: string, memo: string, operationKey: string): Promise<ReviewResult> {
  return submitReview('approve', detail, reviewer, memo, operationKey);
}
