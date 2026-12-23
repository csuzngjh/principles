/* eslint-disable */
/**
 * B2/B3 regression: a review session must keep working after the first card.
 *
 * Every card is a route change on the same component instance. Before the fix,
 * `advance()` left `feedback` set and the next card rendered the previous
 * card's confirmation, so approve / reject / defer disappeared. Now the
 * receipt stays until the Owner chooses to continue. Walk two cards with
 * mocked reads; prove Back cannot reopen a decided card for another submit,
 * and reload resumes at the right position with the same progress count.
 */
import { test, expect, type Page } from '@playwright/test';

const NOW = new Date();
// Anchor both cards to the start of the LOCAL day. `NOW - 2h` / `NOW - 1h`
// makes the first card "yesterday" whenever CI runs between 01:00 and 02:00
// UTC; `splitReviewQueue` then orders today's card first and this two-card walk
// stops working. The fixtures must not depend on the wall-clock hour.
const DAY_START = new Date(NOW);
DAY_START.setHours(0, 1, 0, 0);
const FIRST_AT = DAY_START.toISOString();
const SECOND_AT = new Date(DAY_START.getTime() + 60_000).toISOString();
const GENERATED_AT = NOW.toISOString();

const GROUPED = {
  success: true,
  data: {
    generatedAt: GENERATED_AT,
    groups: [
      {
        principleId: 'principle-first',
        principleTitle: '先处理这一条',
        status: 'pending',
        records: [{ id: 'apr-session-first', artifactId: 'artifact-first', channel: 'prompt', createdAt: FIRST_AT, status: 'pending' }],
      },
      {
        principleId: 'principle-second',
        principleTitle: '再处理这一条',
        status: 'pending',
        // This test specifically needs a second card on the same component.
        // Prompt successors now use the versioned reader (see today-review.spec).
        records: [{ id: 'apr-session-second', artifactId: 'artifact-second', channel: 'defer_archive', createdAt: SECOND_AT, status: 'pending' }],
      },
    ],
  },
};

const APPROVED_RECORD = {
  success: true,
  data: {
    approvalId: 'apr-session-first',
    artifactId: 'artifact-first',
    channel: 'prompt',
    riskLevel: 'low',
    status: 'approved',
    requestedAt: FIRST_AT,
  },
};

async function installMocks(page: Page): Promise<void> {
  // The e2e server has no registered Owner identity, which locks decisions by
  // design. Patch the readiness projection so the card renders its normal
  // decision area.
  await page.route('**/api/governance/experience', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (json?.data?.readiness) {
      json.data.readiness.ownerIdentityConfiguration = 'configured';
    }
    await route.fulfill({ response, json });
  });
  // Keep the in-place ReviewCard session flow under test even when
  // owner_brief_generation defaults ON (which redirects /review/:id to /workbench).
  await page.route('**/api/config/summary', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (Array.isArray(json?.data?.features)) {
      for (const f of json.data.features) {
        if (f && f.id === 'owner_brief_generation') f.enabled = false;
      }
    }
    await route.fulfill({ response, json });
  });
  // Hermetic queue: no owner decisions, two approval cards in a fixed order.
  await page.route('**/api/governance/owner-decisions', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ success: true, data: { items: [], total: 0, generatedAt: GENERATED_AT, readIssues: [] } }),
  }));
  await page.route('**/api/approvals/grouped*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(GROUPED),
  }));
  await page.route('**/api/approvals/apr-session-first/approve', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(APPROVED_RECORD),
  }));
}

test.describe('review session: two cards in a row', () => {
  test('the next card keeps approve / reject / defer, and reload stays on it', async ({ page }) => {
    const approvalWrites: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && /\/api\/approvals\/[^/]+\/approve$/.test(new URL(request.url()).pathname)) {
        approvalWrites.push(new URL(request.url()).pathname);
      }
    });
    await page.clock.install({ time: NOW });
    await installMocks(page);
    // Keep a known prior page so Back tests app history, not about:blank.
    await page.goto('/#/focus');
    await page.evaluate(() => { window.location.hash = '/review/a%3Aapr-session-first'; });
    // A saved deep link still opens the exact original prompt in place.
    await expect(page).toHaveURL(/#\/review\/a%3Aapr-session-first$/);
    await expect(page.getByTestId('review-card')).toHaveAttribute('data-review-id', 'a:apr-session-first');
    await expect(page.getByTestId('review-approve')).toBeEnabled();

    await page.getByTestId('review-approve').click();

    // The receipt is the outcome. It must not disappear on a timer, or
    // resubmit the first decision while the user is reading it.
    const receipt = page.getByTestId('review-feedback');
    await expect(receipt).toHaveText(/已批准.*还剩 1 条。|Approved\. 1 left\./);
    await page.clock.runFor(1_500);
    await expect(page).toHaveURL(/#\/review\/a%3Aapr-session-first$/);
    await expect(page.getByTestId('review-card')).toHaveAttribute('data-review-id', 'a:apr-session-first');
    await expect(receipt).toBeVisible();
    await expect(page.getByTestId('review-approve')).toHaveCount(0);
    expect(approvalWrites).toEqual(['/api/approvals/apr-session-first/approve']);

    await page.getByRole('link', { name: /^(看下一条|Read the next one)$/ }).click();
    // The same component must show the next card's full action area.
    await expect(page.getByTestId('review-card')).toHaveAttribute('data-review-id', 'a:apr-session-second');
    await expect(page.getByTestId('review-feedback')).toHaveCount(0);
    await expect(page.getByTestId('review-approve')).toBeVisible();
    await expect(page.getByTestId('review-reject')).toBeVisible();
    await expect(page.getByTestId('review-defer')).toBeVisible();
    await expect(page.getByTestId('review-approve')).toBeEnabled();

    await page.goBack();
    await expect(page).toHaveURL(/#\/focus$/);
    await expect(page.getByTestId('review-card')).toHaveCount(0);
    expect(approvalWrites).toEqual(['/api/approvals/apr-session-first/approve']);
    await page.goForward();
    await expect(page).toHaveURL(/#\/review\/a%3Aapr-session-second$/);

    // Refresh: the session resumes on the same card and the progress count
    // matches the queue the server is serving.
    await page.reload();
    await expect(page.getByTestId('review-card')).toHaveAttribute('data-review-id', 'a:apr-session-second');
    await expect(page.getByTestId('review-progress')).toHaveText(/第 2 条 \/ 共 2 条|2 of 2/);
    await expect(page.getByTestId('review-approve')).toBeVisible();
    const decisions = await page.evaluate(() => JSON.parse(localStorage.getItem('pd.review.session') ?? 'null')?.decisions);
    expect(decisions).toEqual([expect.objectContaining({ id: 'a:apr-session-first', action: 'approve' })]);
    expect(approvalWrites).toEqual(['/api/approvals/apr-session-first/approve']);
  });
});
