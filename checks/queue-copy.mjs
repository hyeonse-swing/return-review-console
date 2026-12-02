import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createReturnServer } from '../server/index.mjs';
import { openReturnStorage } from '../server/storage.mjs';
import fixtures from '../shared/fixtures.json' with { type: 'json' };

const directory = await mkdtemp(join(tmpdir(), 'return-queue-copy-'));
const firstPath = join(directory, 'first.sqlite');
const secondPath = join(directory, 'second.sqlite');
for (const [path, records] of [[firstPath, fixtures], [secondPath, [{ ...fixtures[1], id: 'RET-9999' }]]]) {
  const storage = openReturnStorage({ databasePath: path, fixtures: records });
  storage.close();
}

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

const browser = await chromium.launch();
try {
  const origin = await start(firstPath);
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    window.__copiedIds = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: text => { window.__copiedIds.push(text); return Promise.resolve(); } },
    });
  });
  await page.goto(origin);
  const copy = page.locator('.queue-copy');
  const button = copy.getByRole('button', { name: '표시된 반품 번호 복사' });
  const rows = page.locator('.queue .row-id');
  const visibleIds = () => rows.allTextContents();
  const copiedIds = () => page.evaluate(() => window.__copiedIds.at(-1));
  await page.getByTestId('row-RET-2418').waitFor();

  const allIds = await visibleIds();
  assert.equal(allIds.length, fixtures.length);
  await button.click();
  assert.equal(await copiedIds(), allIds.join('\n'));
  assert.match(await copy.getByRole('status').innerText(), /복사했어요/);
  await page.evaluate(() => {
    window.__pendingCopies = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => new Promise((resolve, reject) => window.__pendingCopies.push({ resolve, reject })) },
    });
  });
  await button.click();
  await button.click();
  await page.waitForFunction(() => window.__pendingCopies.length === 2);
  await page.evaluate(() => window.__pendingCopies[1].resolve());
  await copy.getByRole('status').getByText('표시된 반품 번호를 복사했어요.').waitFor();
  await page.evaluate(() => window.__pendingCopies[0].reject(new Error('Older copy rejected')));
  await page.waitForTimeout(50);
  assert.equal(await copy.getByRole('status').innerText(), '표시된 반품 번호를 복사했어요.');
  assert.equal(await copy.getByRole('textbox', { name: '반품 번호 직접 복사' }).count(), 0);
  await button.click();
  await button.click();
  await page.waitForFunction(() => window.__pendingCopies.length === 4);
  await page.evaluate(() => window.__pendingCopies[3].reject(new Error('Latest copy rejected')));
  await copy.getByRole('textbox', { name: '반품 번호 직접 복사' }).waitFor();
  await page.evaluate(() => window.__pendingCopies[2].resolve());
  await page.waitForTimeout(50);
  assert.match(await copy.getByRole('status').innerText(), /복사하지 못했어요/);
  assert.equal(await copy.getByRole('textbox', { name: '반품 번호 직접 복사' }).inputValue(), allIds.join('\n'));
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: text => { window.__copiedIds.push(text); return Promise.resolve(); } },
  }));

  const search = page.getByRole('searchbox', { name: '반품 검색' });
  await search.fill('코튼');
  assert.deepEqual(await visibleIds(), ['RET-2418']);
  await button.click();
  assert.equal(await copiedIds(), 'RET-2418');
  await search.fill('');
  await page.locator('.queue-controls .filters').getByRole('button', { name: '검수 대기', exact: true }).click();
  const pendingIds = await visibleIds();
  assert.ok(pendingIds.length > 1 && pendingIds.length < allIds.length);
  await button.click();
  assert.equal(await copiedIds(), pendingIds.join('\n'));
  await page.locator('.queue-controls .filters').getByRole('button', { name: '전체' }).click();

  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: () => Promise.reject(new Error('Clipboard unavailable')) },
  }));
  await button.click();
  const fallback = copy.getByRole('textbox', { name: '반품 번호 직접 복사' });
  await fallback.waitFor();
  assert.equal(await fallback.inputValue(), allIds.join('\n'));
  assert.equal(await fallback.getAttribute('readonly'), '');
  assert.equal(await fallback.evaluate(node => node.selectionStart), 0);
  assert.equal(await fallback.evaluate(node => node.selectionEnd), allIds.join('\n').length);

  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: () => new Promise((_resolve, reject) => { window.__rejectCopy = reject; }) },
  }));
  await button.click();
  await search.fill('없는-반품');
  assert.equal(await button.isDisabled(), true);
  assert.equal(await fallback.count(), 0);
  await page.evaluate(() => window.__rejectCopy(new Error('Late rejection after search')));
  await page.waitForTimeout(50);
  assert.equal(await copy.locator('p[role="status"]').innerText(), '');
  assert.equal(await fallback.count(), 0);

  await search.fill('');
  await button.click();
  const port = Number(new URL(origin).port);
  await stop();
  await start(secondPath, port);
  await page.getByRole('button', { name: '새로고침' }).click();
  await page.getByTestId('row-RET-9999').waitFor();
  assert.equal((await visibleIds()).length, allIds.length + 1);
  assert.ok((await visibleIds()).includes('RET-9999'));
  await page.evaluate(() => window.__rejectCopy(new Error('Late rejection after workspace change')));
  await page.waitForTimeout(50);
  assert.equal(await copy.locator('p[role="status"]').innerText(), '');
  assert.equal(await fallback.count(), 0);

  let releaseQueue;
  const queueGate = new Promise(resolve => { releaseQueue = resolve; });
  await page.route('**/api/returns', async route => {
    await queueGate;
    await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  });
  await page.getByRole('button', { name: '새로고침' }).click();
  assert.equal(await button.isDisabled(), true);
  releaseQueue();
  await page.getByRole('alert').getByText('반품 목록을 불러오지 못했어요.').waitFor();
  assert.equal(await button.isDisabled(), true);
  await page.close();
  console.log('queue copy: search/status order, empty/loading/error, manual copy, stale condition/workspace passed');
} finally {
  await browser.close();
  await stop();
  await rm(directory, { recursive: true, force: true });
}
