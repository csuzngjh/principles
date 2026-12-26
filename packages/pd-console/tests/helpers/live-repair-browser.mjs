// Run after build:ui with PD_IMPACT_BROWSER=1 on the isolated HTTP integration fixture.
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';

const [, , base, activation] = process.argv;
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch();
const page = await browser.newPage();
page.setDefaultTimeout(18000);
try {
  for (const language of ['zh-CN', 'en']) for (const width of [390, 1280]) {
    await page.goto(base + '/api/health');
    await page.evaluate(lang => localStorage.setItem('pd-language', lang), language);
    await page.setViewportSize({ width, height: 840 });
    await page.goto(base + '/');
    const link = page.getByTestId('rule-glance-review-enforcement');
    assert.match(await link.innerText(), language === 'zh-CN' ? /[一-龥]/ : /[a-z]/i);
    await link.click();
    await page.getByTestId('policy-enforcement-choice').waitFor();
    assert.equal(await page.getByTestId('activation-check-summary').count(), 0);
    const review = page.getByTestId('owner-review-' + activation);
    const verify = review.getByTestId('rule-verify');
    await verify.locator('summary').click();
    assert.equal(await verify.locator('li:visible').count(), 3);
    await review.getByTestId('unknown-events').click();
    await page.getByText(language === 'zh-CN' ? /动态命令的实际内容/ : /dynamic command/).first().waitFor();
    assert.equal(await page.getByText(language === 'zh-CN' ? /动态命令的实际内容/ : /dynamic command/).count(), 20);
    assert.deepEqual(await page.getByText(/session-private|pages\.rulePolicy/).allTextContents(), []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  await page.getByTestId('policy-enforcement-start-' + activation).selectOption('block');
  await page.getByTestId('policy-enforcement-choice').locator('select').last().selectOption('0');
  page.once('dialog', dialog => dialog.accept());
  const response = page.waitForResponse(res => res.url().endsWith('/recover-to-shadow'));
  await page.getByTestId('restart-with-level-' + activation).click();
  const result = await response;
  assert.equal(result.status(), 200);
  const { data } = await result.json();
  await page.getByTestId('owner-review-' + data.shadowActivationId).waitFor();
  process.stdout.write(result.request().postData());
} catch (error) {
  console.error(page.url(), (await page.locator('body').innerText()).slice(0, 900));
  throw error;
} finally {
  await browser.close();
}
