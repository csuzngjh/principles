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
    // Keep the classic reflection wording panel visible for typography/layout checks
    // (owner_brief_generation is default-on and otherwise replaces judgment-wording with OwnerBrief).
    await page.route('**/api/approvals/*/brief', route => route.fulfill({
      json: { success: true, data: { status: 'off' } },
    }));
    await page.goto('/#/reflection');
    const incident = page.getByTestId('reflection-incident');
    await expect(incident).toContainText(quote);
    await page.getByTestId('reflection-open').click();
    const proposal = page.getByTestId('reflection-proposal');
    await expect(proposal).toBeVisible();
    await expect(incident).toContainText(quote);
    const approve = page.getByTestId('approve-btn-' + principle);
    const reject = page.getByTestId('reject-btn-' + principle);
    await expect(approve).toBeEnabled();
    await expect(reject).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => window.scrollTo(0, 0)));
    // The existing pd-console CI job archives playwright-report, while the
    // Owner-only runner has a list reporter. Keep local captures per test.
    const name = 'reflection-decision-' + width + '.png';
    await page.screenshot({
      path: process.env.CI ? join(testInfo.config.rootDir, '../../playwright-report', name) : testInfo.outputPath(name),
      fullPage: true,
    });
    const back = page.getByTestId('judgment-return');
    await expect(back).toHaveAttribute('href', /\/focus$/);
    await expect(back).toBeInViewport({ ratio: 1 });
    const wording = page.getByTestId('judgment-wording');
    const [left, right, reading, sheet] = await Promise.all([
      incident.boundingBox(), proposal.boundingBox(), wording.boundingBox(), page.getByTestId('reflection-sheet').boundingBox(),
    ]);
    if (!left || !right || !reading || !sheet) throw new Error('Missing reflection panels');
    const textSize = await wording.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    const sourceArt = await incident.evaluate(el => getComputedStyle(el, '::after').backgroundImage);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // Bound the text measure rather than the decision card's padded outer box.
    expect(reading.width).toBeLessThanOrEqual(width === 390 ? 330 : 800);
    expect(reading.width / textSize).toBeLessThan(36);
    expect(reading.x).toBeGreaterThan(right.x);
    expect(reading.x + reading.width).toBeLessThan(right.x + right.width);
    expect(sheet.y).toBeLessThan(160); // never center a long reader far down the page
    expect(sheet.x).toBeGreaterThan(0);
    expect(sheet.x + sheet.width).toBeLessThan(width);
    if (width >= 1440) {
      expect(right.x).toBeGreaterThan(left.x + left.width);
      expect(Math.abs(right.y - left.y)).toBeLessThan(2);
      expect(reading.width).toBeGreaterThanOrEqual(width === 3840 ? 640 : 460);
      expect(textSize).toBeGreaterThanOrEqual(width === 3840 ? 30 : 20);
      expect(sourceArt).toContain('judgment-margin-art.webp');
    } else {
      expect(right.y).toBeGreaterThanOrEqual(left.y + left.height);
      expect(Math.abs(right.x - left.x)).toBeLessThan(2);
      expect(textSize).toBeGreaterThanOrEqual(16);
      expect(sourceArt).toBe('none');
    }
    await expect(approve).toBeInViewport({ ratio: 1 });
    await expect(reject).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId('judgment-material').locator('summary')).toBeInViewport({ ratio: 1 });

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(back).toBeInViewport({ ratio: 1 });
    await back.click();
    await expect(page).toHaveURL(/#\/focus$/);

    await page.goto('/#/workbench?review=' + encodeURIComponent('approval:apr-hook-bad-trace'));
    await expect(page.getByTestId('judgment-blocked')).toBeVisible();
    await expect(page.getByRole('button', { name: /^(采用|Adopt)$/ })).toHaveCount(0);
    await expect(page.getByTestId('judgment-material').locator('summary')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
