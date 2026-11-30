import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createReturnServer } from '../server/index.mjs';
import { openReturnStorage } from '../server/storage.mjs';
import fixtures from '../shared/fixtures.json' with { type: 'json' };

const directory = await mkdtemp(join(tmpdir(), 'return-held-preferences-'));
const browser = await chromium.launch();
const seeded = fixtures.map(record => {
  const heldAt = {
    'RET-2418': '2026-11-20T10:00:00Z',
    'RET-2421': '2026-11-19T10:00:00Z',
    'RET-2423': '2026-11-18T10:00:00Z',
  }[record.id];
  return heldAt ? { ...record, status: 'held', version: record.version + 1,
    events: [...record.events, { id: `hold-${record.id}`, at: heldAt, actor: '민서', label: '검수 보류', memo: '합성 재검수 사유' }],
  } : record;
});
const firstPath = join(directory, 'first.sqlite');
const secondPath = join(directory, 'second.sqlite');
const firstStorage = openReturnStorage({ databasePath: firstPath, fixtures: seeded });
const firstWorkspace = firstStorage.workspaceId;
firstStorage.close();
const secondStorage = openReturnStorage({ databasePath: secondPath, fixtures: seeded });
assert.notEqual(secondStorage.workspaceId, firstWorkspace);
secondStorage.close();

let server;
async function start(databasePath, port = 0) {
  server = createReturnServer({ databasePath });
  server.listen(port, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  if (!server) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  server = undefined;
}

const table = page => page.getByRole('table', { name: 'Returns awaiting reinspection' });
const firstRow = page => page.locator('.held-review .hds-tableScroll table tbody tr').first();
async function firstId(page) {
  return (await firstRow(page).innerText()).match(/RET-\d+/)?.[0];
}

async function assertPreferences(page, filter, column, direction) {
  assert.equal(await page.getByRole('button', { name: filter, exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await table(page).getByRole('columnheader', { name: new RegExp(column) }).getAttribute('aria-sort'), direction);
}

try {
  let origin = await start(firstPath);
  const port = Number(new URL(origin).port);
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  page.setDefaultTimeout(10_000);
  let releaseQueue;
  const queueGate = new Promise(resolve => { releaseQueue = resolve; });
  let queueContinued;
  const routeDone = new Promise(resolve => { queueContinued = resolve; });
  await page.route('**/api/returns', async route => {
    await queueGate;
    await route.continue();
    queueContinued();
  });
  await page.goto(`${origin}/?lang=en`);
  const unassigned = page.getByRole('button', { name: 'Unassigned', exact: true });
  await unassigned.waitFor();
  assert.equal(await unassigned.isDisabled(), true, 'filters remain unavailable until the workspace is accepted');
  assert.equal(await table(page).getByRole('button', { name: /Held since/ }).count(), 0,
    'sort controls remain unavailable until the workspace is accepted');
  releaseQueue();
  await routeDone;
  await page.unroute('**/api/returns');
  await page.waitForFunction(() => document.querySelector('.held-controls button')?.disabled === false);
  await firstRow(page).getByText('RET-2418').waitFor();

  await unassigned.click();
  await table(page).getByRole('button', { name: /Held since/ }).click();
  await assertPreferences(page, 'Unassigned', 'Held since', 'ascending');
  assert.equal(await firstId(page), 'RET-2423', 'oldest held return comes before the oldest received return');
  const key = `return-review:held-prefs:${JSON.stringify([firstWorkspace, '민서'])}`;
  assert.deepEqual(JSON.parse(await page.evaluate(key => sessionStorage.getItem(key), key)), {
    assignmentFilter: 'unassigned', sort: { columnId: 'heldSince', direction: 'asc' },
  }, 'session storage contains only the held-list choices');
  await page.getByRole('navigation', { name: /Returns awaiting reinspection.*pagination/i })
    .getByRole('button', { name: /Page 2/i }).click();
  assert.equal(await firstId(page), 'RET-2418');
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await firstRow(page).getByText('RET-2423').waitFor();
  await page.getByRole('navigation', { name: /Returns awaiting reinspection.*pagination/i })
    .getByRole('button', { name: /Page 2/i }).click();
  assert.equal(await firstId(page), 'RET-2418');
  await page.reload();
  await firstRow(page).getByText('RET-2423').waitFor();
  await assertPreferences(page, 'Unassigned', 'Held since', 'ascending');

  const assignment = await fetch(`${origin}/api/returns/RET-2423`);
  const assigned = await fetch(`${origin}/api/returns/RET-2423/assign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'If-Match': assignment.headers.get('etag'),
      'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({ reviewer: '지훈' }),
  });
  assert.equal(assigned.status, 200);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await firstRow(page).getByText('RET-2421').waitFor();
  await assertPreferences(page, 'Unassigned', 'Held since', 'ascending');

  const reviewer = page.getByRole('combobox', { name: 'Reviewer' });
  await reviewer.selectOption('지훈');
  assert.equal(await unassigned.getAttribute('aria-pressed'), 'false');
  assert.equal(await table(page).getByRole('columnheader', { name: /Received at/ }).getAttribute('aria-sort'), 'ascending');
  await page.getByRole('button', { name: 'Assigned to me', exact: true }).click();
  await table(page).getByRole('button', { name: /Held since/ }).click();
  await assertPreferences(page, 'Assigned to me', 'Held since', 'ascending');
  assert.equal(await firstId(page), 'RET-2423');
  await reviewer.selectOption('민서');
  await assertPreferences(page, 'Unassigned', 'Held since', 'ascending');
  await page.getByRole('combobox', { name: 'Language' }).selectOption('ko');
  assert.equal(await page.getByRole('button', { name: '미배정', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByRole('table', { name: '보류 재검수 목록' })
    .getByRole('columnheader', { name: /보류 시작 시각/ }).getAttribute('aria-sort'), 'ascending');
  assert.equal(await firstId(page), 'RET-2421');
  await page.getByRole('combobox', { name: '언어' }).selectOption('en');
  await reviewer.selectOption('지훈');
  await assertPreferences(page, 'Assigned to me', 'Held since', 'ascending');

  await stop();
  origin = await start(secondPath, port);
  await page.reload();
  await firstRow(page).getByText('RET-2418').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Assigned to me', exact: true }).getAttribute('aria-pressed'), 'false');
  assert.equal(await table(page).getByRole('columnheader', { name: /Received at/ }).getAttribute('aria-sort'), 'ascending');
  await unassigned.click();
  await table(page).getByRole('button', { name: /Held since/ }).click();
  await table(page).getByRole('button', { name: /Held since/ }).click();
  await assertPreferences(page, 'Unassigned', 'Held since', 'descending');
  await stop();
  origin = await start(firstPath, port);
  await page.reload();
  await firstRow(page).getByText('RET-2423').waitFor();
  await assertPreferences(page, 'Assigned to me', 'Held since', 'ascending');
  await reviewer.selectOption('민서');
  await firstRow(page).getByText('RET-2421').waitFor();
  await assertPreferences(page, 'Unassigned', 'Held since', 'ascending');

  await page.evaluate(({ key }) => sessionStorage.setItem(key, JSON.stringify({ assignmentFilter: 'unassigned',
    sort: { columnId: 'heldSince', direction: 'asc', unexpected: 'discard' } })), { key });
  await page.reload();
  await firstRow(page).getByText('RET-2421').waitFor();
  await unassigned.click();
  assert.deepEqual(JSON.parse(await page.evaluate(key => sessionStorage.getItem(key), key)), {
    assignmentFilter: 'all', sort: { columnId: 'heldSince', direction: 'asc' },
  }, 'unexpected saved fields are not written back');
  await page.evaluate(key => sessionStorage.setItem(key, '{'), key);
  await page.reload();
  await firstRow(page).getByText('RET-2418').waitFor();
  assert.equal(await unassigned.getAttribute('aria-pressed'), 'false', 'invalid storage falls back to the default filter');
  assert.equal(await table(page).getByRole('columnheader', { name: /Received at/ }).getAttribute('aria-sort'), 'ascending');
  await page.evaluate(({ key }) => sessionStorage.setItem(key, JSON.stringify({ assignmentFilter: 'unassigned', sort: null })), { key });
  await page.reload();
  await firstRow(page).getByText('RET-2418').waitFor();
  assert.equal(await unassigned.getAttribute('aria-pressed'), 'true');
  assert.equal(await table(page).getByRole('columnheader', { name: /Received at/ }).getAttribute('aria-sort'), null);
  assert.equal(await table(page).getByRole('columnheader', { name: /Held since/ }).getAttribute('aria-sort'), null);

  const blocked = await browser.newPage();
  blocked.setDefaultTimeout(10_000);
  await blocked.addInitScript(() => {
    Storage.prototype.getItem = () => { throw new Error('storage denied'); };
    Storage.prototype.setItem = () => { throw new Error('storage denied'); };
  });
  await blocked.goto(`${origin}/?lang=en`);
  await firstRow(blocked).getByText('RET-2418').waitFor();
  await blocked.getByRole('button', { name: 'Unassigned', exact: true }).click();
  await table(blocked).getByRole('button', { name: /Held since/ }).click();
  await assertPreferences(blocked, 'Unassigned', 'Held since', 'ascending');
  assert.equal(await firstId(blocked), 'RET-2421', 'inaccessible storage leaves the current page usable');
  console.log('Held preferences: initial load, reload, live assignment, reviewer/workspace scope, language, invalid/null/inaccessible storage passed.');
} finally {
  await browser.close();
  await stop();
  await rm(directory, { recursive: true, force: true });
}
