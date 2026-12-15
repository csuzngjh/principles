import { test, expect } from '@playwright/test';
import { join } from 'node:path';

// Keep the real Owner permissions, approval material and source binding from
// e2e-seed. Supply a synthetic statement, not a saved user conversation.
const principle = 'e2e00000-0000-4000-8000-000000000008';
const quote = '我想先看看具体会改什么，再决定要不要改。别替我直接做决定。';

for (const [width, height] of [[390, 844], [1440, 900], [3840, 2160]] as const) {
  test('reflection reading and decision at ' + width, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    const generatedAt = new Date().toISOString();
    await page.route('**/api/evidence-chain*', route => route.fulfill({
      json: { success: true, data: { generatedAt, records: [{
        id: 'incident-layout', sourceKind: 'manual', state: 'owner-reviewable', hostKind: 'codex',
        observedAt: generatedAt, summary: quote, linkMode: 'canonical',
        canonicalPainId: 'pain-e2e-click-approve', linkedTaskId: 'task-click-approve', linkedPrincipleId: principle,
        correctionEvidence: { text: quote, ownerManual: true },
      }] } },
    }));
    await page.goto('/#/reflection');
    const incident = page.getByTestId('reflection-incident');
    await expect(incident).toContainText(quote);
    await page.getByTestId('reflection-open').click();
    const proposal = page.getByTestId('reflection-proposal');
    await expect(proposal).toBeVisible();
    await expect(incident).toContainText(quote);
    await expect(page.getByTestId('approve-btn-' + principle)).toBeVisible();
    await expect(page.getByTestId('reject-btn-' + principle)).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => window.scrollTo(0, 0)));
    // The existing pd-console CI job archives playwright-report, while the
    // Owner-only runner has a list reporter. Keep local captures per test.
    const name = 'reflection-decision-' + width + '.png';
    await page.screenshot({
      path: process.env.CI ? join(testInfo.config.rootDir, '../../playwright-report', name) : testInfo.outputPath(name),
      fullPage: true,
    });
    const left = await incident.boundingBox();
    const right = await proposal.boundingBox();
    if (!left || !right) throw new Error('Missing reflection panels');
    const textSize = await proposal.locator('.text-reading').first().evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (width === 3840) {
      expect(right.x).toBeGreaterThan(left.x + left.width);
      expect(Math.abs(right.y - left.y)).toBeLessThan(2);
      expect(right.width).toBeLessThanOrEqual(760);
      expect(right.width).toBeGreaterThanOrEqual(640);
      expect(textSize).toBeGreaterThanOrEqual(24);
      await expect(page.getByTestId('approve-btn-' + principle)).toBeInViewport();
    } else {
      expect(right.y).toBeGreaterThanOrEqual(left.y + left.height);
      expect(Math.abs(right.x - left.x)).toBeLessThan(2);
      expect(textSize).toBe(16);
    }
  });
}
