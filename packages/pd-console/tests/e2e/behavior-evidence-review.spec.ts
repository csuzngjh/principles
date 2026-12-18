import { expect, test } from '@playwright/test';

// A deterministic UI contract. SQLite authorization, snapshot and CAS are exercised
// independently by tests/server/routes/failed-tasks.test.ts.
for (const width of [375, 1280]) {
  test('Owner can defer, edit, confirm and separately resume at ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const submissions: unknown[] = [];
    await page.route('**/api/failed-tasks/artificer-*', async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.data.diagnostics.humanReview.reasonCode = 'owner_behavior_examples_required';
      await route.fulfill({ response, json });
    });
    await page.route('**/api/failed-tasks/*/evidence', async route => {
      const req = route.request();
      if (req.method() === 'GET') {
        const examples = [1, 2, 3].map(id => ({ id, classes: [], tool: 'Write', result: 'success', at: '2026-01-0' + id + 'T00:00:00.000Z' }));
        return route.fulfill({ json: { success: true, data: { examples, revision: 0 } } });
      }
      const body = req.postDataJSON();
      submissions.push(body);
      const data = body.action === 'preview' ? { status: 'dry_run', digest: 'reviewed' }
        : body.action === 'attach' ? { status: 'attached', revision: 1 } : { status: 'resumed' };
      await route.fulfill({ json: { success: true, data } });
    });
    await page.goto('/#/failed-tasks');
    await page.locator('[data-testid^="detail-toggle-artificer-"]').first().click();
    const panel = page.getByTestId('behavior-evidence');
    const press = (key: string) => panel.getByTestId('examples-' + key).click();
    await press('load');
    await press('reject');
    await expect(panel.getByRole('radio')).toHaveCount(0);
    expect(submissions).toEqual([]);
    await press('load');
    await panel.getByRole('radio').first().check();
    await expect(panel.getByRole('checkbox').first()).toBeDisabled();
    await panel.getByRole('checkbox').nth(1).check();
    await panel.getByRole('textbox').fill('Verify before delivery');
    await press('preview');
    await expect(panel.getByTestId('examples-attach')).toBeVisible();
    await panel.getByRole('checkbox').nth(2).check();
    await expect(panel.getByTestId('examples-attach')).toHaveCount(0);
    await press('preview');
    await press('attach');
    await expect(panel.getByTestId('examples-resume')).toBeEnabled();
    expect(submissions).toHaveLength(3);
    await press('resume');
    await expect(panel.getByTestId('examples-load')).toBeDisabled();
    expect(submissions).toMatchObject([
      { action: 'preview', confirm: false, positives: [2] },
      { action: 'preview', confirm: false, positives: [2, 3] },
      { action: 'attach', digest: 'reviewed', confirm: true, revision: 0, negative: 1, positives: [2, 3] },
      { action: 'resume', confirm: true, revision: 1 },
    ]);
    expect(await panel.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(width);
  });
}
