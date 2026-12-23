import { test, expect } from '@playwright/test';

test('Owner brief is default-on, bound to the actual review, toggleable off, and keeps sources accessible', async ({ page, request, baseURL }) => {
  const url = '/api/approvals/apr-click-approve/brief';
  const setFlag = async (enabled:boolean) => {
    const result = await request.patch('/api/config/features/owner_brief_generation', {data:{enabled},headers:{Origin:baseURL!}});
    expect(result.ok(),await result.text()).toBe(true);
  };
  const res = await request.get(url);
  expect(res.headers()['cache-control']).toContain('no-store');
  expect(await res.json()).toMatchObject({data:{status:'pending',origin:'templated',approvalId:'apr-click-approve',artifactId:'artifact-click-approve',recommendation:'none'}});
  await page.goto('/#/workbench?view=full&review=approval%3Aapr-click-approve');
  const brief = page.getByTestId('owner-brief');
  await expect(brief).toBeVisible();
  await brief.locator('summary').last().click();
  await expect(brief.locator('details[open]')).toContainText('高代价的共享状态写入');
  await brief.locator('header a, header button').click();
  await expect(page.getByTestId('approval-section-what')).toBeVisible();
  try {
    await setFlag(false);
    expect(await (await request.get(url)).json()).toMatchObject({data:{status:'off'}});
    await page.reload();
    await expect(page.getByTestId('approval-section-what')).toBeVisible();
    await expect(page.getByTestId('owner-brief')).toHaveCount(0);
  } finally {
    await setFlag(true);
  }
});
