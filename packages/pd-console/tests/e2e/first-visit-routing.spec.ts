import { expect, test } from '@playwright/test';
import { ONBOARDING_STORAGE_KEY_PREFIX } from '../../src/ui/utils/onboarding-state.js';

const workspace = { name: 'onboarding-fixture', path: '/onboarding-fixture', lastSync: null, config: null };

for (const [label, enabled, hasWorkspace, completed, destination] of [
  ['first visit with onboarding enabled', true, true, false, 'welcome'],
  ['completed onboarding for this workspace', true, true, true, 'focus'],
  ['onboarding disabled', false, true, false, 'focus'],
  ['workspace unavailable', true, false, false, 'focus'],
] as const) {
  test(label, async ({ page }) => {
    if (completed) {
      await page.addInitScript((key) => {
        localStorage.setItem(key, JSON.stringify({ completed: true, step: 4, status: 'skipped' }));
      }, `${ONBOARDING_STORAGE_KEY_PREFIX}_${workspace.name}`);
    }
    // Vary only this browser's inputs. The shared E2E workspace remains unchanged.
    await page.route('**/api/workspaces', (route) => route.fulfill({
      json: { success: true, data: hasWorkspace ? [workspace] : [] },
    }));
    await page.route('**/api/config/summary', async (route) => {
      const upstream = await route.fetch();
      const body = await upstream.json();
      expect(body.success).toBe(true);
      const flag = body.data.features.find((f: { id: string }) => f.id === 'new_user_onboarding');
      expect(flag).toBeDefined();
      flag.enabled = enabled;
      await route.fulfill({ response: upstream, json: body });
    });
    await page.goto('/#/splash');
    await expect(page).toHaveURL(new RegExp(`/#/${destination}$`));
    const wizard = page.getByRole('progressbar', { name: '' }).and(page.locator('[aria-valuetext]'));
    if (destination === 'welcome') {
      await expect(wizard).toBeVisible();
    } else {
      await expect(page.getByTestId('main-content')).toBeVisible();
      await expect(wizard).toHaveCount(0);
    }
  });
}
