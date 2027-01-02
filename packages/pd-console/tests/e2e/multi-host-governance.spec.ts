import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createAggregateFixture, cleanupConsoleFixtures, initStateDb, seedTestOpportunities } from '../server/helpers/aggregate-console-fixture.js';

test('the same Pain page re-reads both lists across all host scopes', async ({page}) => {
  const fixture = await createAggregateFixture({withThird:true, withLedgers:true});
  await initStateDb(fixture.primary);
  mkdirSync(join(fixture.alpha,'.state'),{recursive:true});
  const server = createServer(fixture.handler);
  try {
    await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback listener');
    const reads = (host: string | null) => ['/api/evidence-chain','/api/pain-inbox'].map(route =>
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === route && url.searchParams.get('host') === host;
      }));
    const initial = reads(null);
    await page.goto(`http://127.0.0.1:${address.port}/#/pain`);
    for (const result of await Promise.all(initial)) expect(result.status()).toBe(200);
    const documentId = await page.evaluate(() => performance.timeOrigin);
    for (const host of ['openclaw','codex','workbuddy',null]) {
      const tab = page.getByTestId(`scope-tab-${host ?? 'all'}`).first();
      const pending = reads(host);
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected','true');
      for (const response of await Promise.all(pending)) {
        expect(response.status()).toBe(200);
        const {data} = await response.json();
        expect(data.hostKind).toBe(host);
        expect(data.read.ok).toBe(host === null ? 3 : host === 'workbuddy' ? 2 : 1);
      }
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentId);
    }
    const target = fixture.target(fixture.alpha);
    await page.goto(`http://127.0.0.1:${address.port}/?workspaceRef=${target.workspaceRef}#/ingestion-status`);
    const panel = page.getByTestId('dataset-health');
    await expect(panel).toBeVisible();
    for (const paused of [true,false]) {
      const response = page.waitForResponse(r => r.url().endsWith('/api/ingestion/dataset-health') && r.request().method() === 'PATCH');
      await panel.getByRole('button').click();
      const result = await response;
      expect(result.status()).toBe(200);
      expect((await result.json()).data.paused).toBe(paused);
      expect(result.request().headers()['x-pd-workspace-ref']).toBe(target.workspaceRef);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    cleanupConsoleFixtures();
  }
});


test('a source detail survives history and cannot be retargeted by switching hosts', async ({ page, context }, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 3840, height: 2160 });
  const fixture = await createAggregateFixture({ withThird: true, withLedgers: true });
  await initStateDb(fixture.primary);
  const target = fixture.target(fixture.alpha);
  const server = createServer(fixture.handler);
  try {
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const origin = `http://127.0.0.1:${address.port}`;
    const writes: string[] = [];
    page.on('request', req => {
      if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method()) && new URL(req.url()).pathname !== '/api/console/targets/refresh') writes.push(req.url());
    });
    const tab = (host: string) => page.getByTestId('scope-tab-' + host).first();
    const named = origin + '/#/ingestion-status?workspaceRef=' + target.workspaceRef;
    // Returning Owner: the empty fixture has no INTENT yet; do not create one just to browse.
    await page.addInitScript(() => localStorage.setItem('pd_intent_onboarding_dismissed', 'true'));
    await page.goto(named);
    await expect(page.getByTestId('dataset-health')).toBeVisible();
    await tab('workbuddy').click();
    await expect(page).toHaveURL(origin + '/?host=workbuddy#/ingestion-status');
    await expect(page.getByTestId('ingestion-workspace')).toHaveCount(2);
    await expect(page.getByTestId('requires-target-choice')).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(named);
    await expect(page.getByTestId('dataset-health')).toBeVisible();
    await page.goForward();
    await expect(tab('workbuddy')).toHaveAttribute('aria-selected', 'true');
    await page.reload();
    await expect(page.getByTestId('ingestion-workspace')).toHaveCount(2);
    await expect(page.getByTestId('ingestion-workspace-loading')).toHaveCount(0);
    const screenshot = testInfo.outputPath('workbuddy-collection-health-4k.png');
    await page.screenshot({ path: screenshot });
    await testInfo.attach('workbuddy-collection-health-4k', { path: screenshot, contentType: 'image/png' });
    await page.setViewportSize({ width: 1440, height: 900 });
    const copy = await context.newPage();
    await copy.goto(page.url());
    await expect(copy.getByTestId('scope-tab-workbuddy').first()).toHaveAttribute('aria-selected', 'true');
    await copy.close();
    // A separate original-source bookmark: even when the record was removed,
    // switching hosts must return to the catalog, not try the ID in another workspace.
    const detail = await context.newPage();
    const reads: string[] = [];
    detail.on('request', req => {
      if (new URL(req.url()).pathname === '/api/principles/local-id') reads.push(req.headers()['x-pd-workspace-ref']);
      if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method()) && new URL(req.url()).pathname !== '/api/console/targets/refresh') writes.push(req.url());
    });
    await detail.goto(origin + '/?workspaceRef=' + target.workspaceRef + '#/principles/local-id?workspaceRef=' + target.workspaceRef);
    await expect.poll(() => reads).toContain(target.workspaceRef);
    await detail.getByTestId('scope-tab-openclaw').first().click();
    await expect(detail).toHaveURL(origin + '/?host=openclaw#/principles');
    expect([...new Set(reads)]).toEqual([target.workspaceRef]);
    await detail.close();
    expect(writes).toEqual([]);
  } finally {
    server.closeAllConnections();
    server.close();
    cleanupConsoleFixtures();
  }
});

for (const host of ['all','openclaw','codex','workbuddy']) {
  test('all 13 sidebar entries preserve the ' + host + ' scope and never write', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const fixture = await createAggregateFixture({ withThird: true, withLedgers: true });
    await initStateDb(fixture.primary);
    seedTestOpportunities(fixture.alpha, 'codex', 2);
    seedTestOpportunities(fixture.beta, 'openclaw', 1);
    seedTestOpportunities(fixture.gamma!, 'workbuddy', 3);
    const server = createServer(fixture.handler);
    try {
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture address');
      const origin = 'http://127.0.0.1:' + address.port;
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.addInitScript(() => localStorage.setItem('pd_intent_onboarding_dismissed', 'true'));
      const writes: string[] = [];
      page.on('request', req => {
        if (['POST','PATCH','PUT','DELETE'].includes(req.method()) && new URL(req.url()).pathname !== '/api/console/targets/refresh') writes.push(req.url());
      });
      const tab = (kind: string) => page.getByTestId('scope-tab-' + kind).first();
      await page.goto(origin + '/#/focus');
      const documentStart = await page.evaluate(() => performance.timeOrigin);
      const paths = ['focus','pain','principles','activation','ingestion-status','debt','intent','control-center','examiner','failed-tasks','settings','update','report-problem'];
      await tab(host).click();
      for (const path of paths) {
        const link = page.getByTestId('nav-' + path).first();
        if ((await link.getAttribute('tabindex')) === '-1') await page.getByTestId('nav-group-explore-toggle').first().click();
        await link.click();
        await expect(page).toHaveURL(origin + '/' + (host === 'all' ? '' : '?host=' + host) + '#/' + path);
        await expect(tab(host)).toHaveAttribute('aria-selected', 'true');
        if (path === 'ingestion-status') {
          await expect(page.getByTestId('ingestion-workspace')).toHaveCount(host === 'all' ? 3 : host === 'workbuddy' ? 2 : 1);
          const inventory = [['codex', 2], ['openclaw', 1], ['workbuddy', 3]] as const;
          for (const [kind, count] of inventory) {
            if (host === 'all' || kind === host) {
              const rows = page.getByTestId('dataset-overview').filter({ hasText: new RegExp(count + ' 次观察') });
              await expect(rows).toHaveCount(1);
            }
          }
          if (host === 'all') {
            // Capture settled results, not the earlier SQLite read while CLI reports are still in flight.
            await expect(page.getByTestId('ingestion-workspace-loading')).toHaveCount(0, { timeout: 25_000 });
            await expect(page.locator('[data-testid="ingestion-workspace"][data-status="ok"]')).toHaveCount(3);
            // In the release-like fixture the repository's real, built CLI must have answered every workspace.
            // The standalone Console CI job can legitimately run before that separate package is built.
            if (process.env.PD_E2E_REQUIRE_HEALTH_REPORT === '1') {
              await expect(page.getByTestId('ingestion-workspace-unknown')).toHaveCount(0);
              await expect(page.getByTestId('ingestion-host-codex')).toHaveCount(1);
              await expect(page.getByTestId('ingestion-host-openclaw')).toHaveCount(1);
              await expect(page.getByTestId('ingestion-host-workbuddy')).toHaveCount(2);
            }
            for (const [size, width, height] of [['4k',3840,2160], ['1080p',1920,1080]] as const) {
              await page.setViewportSize({ width, height });
              const path = testInfo.outputPath('three-host-collection-health-' + size + '.png');
              await page.screenshot({ path });
              await testInfo.attach('three-host-collection-health-' + size, { path, contentType: 'image/png' });
            }
            await page.setViewportSize({ width: 1440, height: 900 });
          }
        } else if (['settings','intent','report-problem','examiner','control-center'].includes(path)) {
          await expect(page.getByTestId('requires-target-choice')).toHaveCount(host === 'all' || host === 'workbuddy' ? 1 : 0);
        }
      }
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
      expect(writes).toEqual([]);
    } finally {
      server.closeAllConnections();
      server.close();
      cleanupConsoleFixtures();
    }
  });
}
