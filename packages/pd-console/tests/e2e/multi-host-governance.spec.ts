import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createAggregateFixture, cleanupConsoleFixtures, initStateDb } from '../server/helpers/aggregate-console-fixture.js';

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
