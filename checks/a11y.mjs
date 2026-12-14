import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createReturnServer } from '../server/index.mjs';

const require = createRequire(import.meta.url);

async function resolveAxeCorePath() {
  const configured = process.env.AXE_CORE_PATH?.trim();
  if (configured) {
    const resolved = resolve(configured);
    const info = await stat(resolved).catch(() => null);
    if (info?.isFile()) return resolved;
    if (info?.isDirectory()) {
      for (const candidate of [
        join(resolved, 'axe.min.js'),
        join(resolved, 'axe.js'),
        join(resolved, 'node_modules', 'axe-core', 'axe.min.js'),
      ]) {
        const candidateInfo = await stat(candidate).catch(() => null);
        if (candidateInfo?.isFile()) return candidate;
      }
    }
    throw new Error(`AXE_CORE_PATH does not point to an axe-core bundle: ${configured}`);
  }
  try {
    return require.resolve('axe-core/axe.min.js');
  } catch {
    throw new Error(
      'axe-core bundle not found. Install axe-core in a temporary directory and set AXE_CORE_PATH=/path/to/axe.min.js.',
    );
  }
}

async function seedTransition(origin, id, command, reviewer, memo = '') {
  const detail = await fetch(`${origin}/api/returns/${id}`);
  assert.equal(detail.status, 200, `Failed to load ${id}`);
  const response = await fetch(`${origin}/api/returns/${id}/${command}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'If-Match': detail.headers.get('etag'),
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({ reviewer, memo }),
  });
  assert.equal(response.status, 200, `Failed to ${command} ${id}: ${await response.text()}`);
}

async function auditPage(page, axeSource, viewName) {
  const hasAxe = await page.evaluate(() => typeof window.axe?.run === 'function');
  if (!hasAxe) {
    await page.addScriptTag({ content: axeSource });
  }
  const results = await page.evaluate(() => window.axe.run({
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] },
  }));
  const summary = {
    view: viewName,
    passes: results.passes.length,
    incomplete: results.incomplete.length,
    violations: results.violations.map(violation => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      nodes: violation.nodes.map(node => ({
        target: node.target,
        failureSummary: node.failureSummary,
      })),
    })),
  };
  return summary;
}

const localeChecks = {
  ko: {
    pendingHeading: '클래식 레더 토트',
    heldHeading: '워시드 코튼 재킷',
    approvedHeading: '캔버스 로우 스니커즈',
    rejectedHeading: '오버사이즈 스트라이프 셔츠',
    approveButton: '승인하기',
    approveDialog: '반품 승인',
    rejectButton: '반려하기',
    rejectDialog: '재검수 반려',
    cancelButton: '취소',
  },
  en: {
    pendingHeading: 'Classic Leather Tote',
    heldHeading: 'Washed Cotton Jacket',
    approvedHeading: 'Canvas Low-Top Sneakers',
    rejectedHeading: 'Oversized Stripe Shirt',
    approveButton: 'Approve return',
    approveDialog: 'Approve return',
    rejectButton: 'Reject return',
    rejectDialog: 'Reject after reinspection',
    cancelButton: 'Cancel',
  },
};

const axePath = await resolveAxeCorePath();
const axeSource = await readFile(axePath, 'utf8');
const server = createReturnServer();
let browser;

try {
  server.listen(0, '127.0.0.1');
  await new Promise(resolveListen => server.once('listening', resolveListen));
  const origin = `http://127.0.0.1:${server.address().port}`;

  // Seed diverse queue & detail states: held+assigned, pending, held+unassigned, approved, rejected.
  await seedTransition(origin, 'RET-2418', 'hold', '지훈', '실물 재검수 필요');
  await seedTransition(origin, 'RET-2418', 'assign', '민서');
  await seedTransition(origin, 'RET-2423', 'hold', '지훈', '봉제 마감 확인');
  await seedTransition(origin, 'RET-2426', 'approve', '민서', '정상 입고 확인');
  await seedTransition(origin, 'RET-2429', 'hold', '민서', '오염 여부 확인');
  await seedTransition(origin, 'RET-2429', 'reject', '지훈', '착용 흔적 확인');

  browser = await chromium.launch();
  const reports = [];

  for (const [lang, labels] of Object.entries(localeChecks)) {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);

      // 1. Desktop: pending detail + populated hold queue DataTable
      await page.goto(`${origin}/?lang=${lang}&id=RET-2421`);
      await page.waitForFunction(expected => document.documentElement.lang === expected, lang);
      await page.getByRole('heading', { name: labels.pendingHeading }).waitFor();
      await page.locator('.held-review table tbody tr').first().waitFor();
      reports.push(await auditPage(page, axeSource, `${lang}:desktop-pending-and-held-queue`));

      // 2. Desktop: open approval dialog
      await page.getByRole('button', { name: labels.approveButton, exact: true }).click();
      await page.getByRole('dialog', { name: labels.approveDialog }).waitFor();
      reports.push(await auditPage(page, axeSource, `${lang}:desktop-approve-dialog`));
      await page.getByRole('button', { name: labels.cancelButton, exact: true }).click();
      await page.getByRole('dialog', { name: labels.approveDialog }).waitFor({ state: 'hidden' });

      // 3. Desktop: held & assigned detail view
      await page.getByTestId('row-RET-2418').click();
      await page.getByRole('heading', { name: labels.heldHeading }).waitFor();
      reports.push(await auditPage(page, axeSource, `${lang}:desktop-held-detail`));

      // 4. Desktop: open reject dialog on held return
      await page.getByRole('button', { name: labels.rejectButton, exact: true }).click();
      await page.getByRole('dialog', { name: labels.rejectDialog }).waitFor();
      reports.push(await auditPage(page, axeSource, `${lang}:desktop-reject-dialog`));
      await page.getByRole('button', { name: labels.cancelButton, exact: true }).click();
      await page.getByRole('dialog', { name: labels.rejectDialog }).waitFor({ state: 'hidden' });

      // 5. Desktop: approved & rejected detail views
      await page.getByTestId('row-RET-2426').click();
      await page.getByRole('heading', { name: labels.approvedHeading }).waitFor();
      reports.push(await auditPage(page, axeSource, `${lang}:desktop-approved-detail`));

      await page.getByTestId('row-RET-2429').click();
      await page.getByRole('heading', { name: labels.rejectedHeading }).waitFor();
      reports.push(await auditPage(page, axeSource, `${lang}:desktop-rejected-detail`));
    } finally {
      await context.close();
    }

    // 6-7. Mobile: queue + held table view and detail view
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const mobile = await mobileContext.newPage();
      mobile.setDefaultTimeout(10_000);

      await mobile.goto(`${origin}/?lang=${lang}`);
      await mobile.waitForFunction(expected => document.documentElement.lang === expected, lang);
      await mobile.getByTestId('row-RET-2418').waitFor();
      reports.push(await auditPage(mobile, axeSource, `${lang}:mobile-queue-and-held-table`));

      await mobile.getByTestId('row-RET-2418').click();
      await mobile.getByRole('heading', { name: labels.heldHeading }).waitFor();
      reports.push(await auditPage(mobile, axeSource, `${lang}:mobile-held-detail`));
    } finally {
      await mobileContext.close();
    }
  }

  const failures = reports.filter(report => report.violations.length > 0);
  for (const report of reports) {
    console.log(
      `[a11y] ${report.view}: ${report.violations.length} violations, ${report.passes} passes (${report.incomplete} incomplete)`,
    );
  }
  if (failures.length > 0) {
    console.error(JSON.stringify(failures, null, 2));
  }
  assert.equal(
    failures.length,
    0,
    `Found WCAG 2.0 A/AA violations in ${failures.length} view(s): ${failures.map(item => item.view).join(', ')}`,
  );
  console.log(`WCAG 2.0 A/AA accessibility audit passed across ${reports.length} views (ko & en).`);
} finally {
  await browser?.close();
  if (server.listening) {
    server.closeAllConnections();
    await new Promise(resolveClose => server.close(resolveClose));
  }
}
