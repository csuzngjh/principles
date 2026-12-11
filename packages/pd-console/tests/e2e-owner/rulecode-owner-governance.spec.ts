import { expect, test } from '@playwright/test';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

test('authenticated Owner promotes and rejects exact shadow activations without CLI', async ({ page, request }) => {
  await page.goto('/#/activation');
  await expect(page).toHaveURL(/#\/(?:focus|welcome|activation)$/);
  await page.goto('/#/activation');

  const promotionReview = page.getByTestId('owner-review-act-rule-shadow-e2e');
  await expect(promotionReview).toBeVisible();
  await expect(promotionReview).toContainText('可以推进');
  await expect(promotionReview).toContainText(/Owner Identity Configuration|拥有者身份配置/);
  await expect(promotionReview).toContainText(/Passed|已通过/);
  // RulePolicy promotion requires an explicit Owner enforcement choice; the
  // fixture's suggested value is block / never escalate / one waiver.
  const enforcementChoice = promotionReview.getByTestId('policy-enforcement-choice');
  await enforcementChoice.locator('select').nth(0).selectOption('block');
  await enforcementChoice.locator('select').nth(2).selectOption('1');
  const promoteResponse = page.waitForResponse(response => response.url().endsWith('/act-rule-shadow-e2e/promote'));
  await promotionReview.getByRole('button', { name: /Confirm Live|确认上线/ }).click();
  expect((await promoteResponse).status()).toBe(200);

  const authorization = {};
  const promotedReviewResponse = await request.get('/api/activations/act-rule-shadow-e2e/owner-review', {
    headers: authorization,
  });
  expect(promotedReviewResponse.status()).toBe(200);
  const promotedReview: unknown = await promotedReviewResponse.json();
  if (!isRecord(promotedReview) || !isRecord(promotedReview.data) || !Array.isArray(promotedReview.data.decisions)) {
    throw new Error('Promoted Owner review response shape is invalid');
  }
  const promotionDecision = promotedReview.data.decisions.find(decision => isRecord(decision) && decision.decision === 'promote_live');
  expect(promotionDecision).toMatchObject({
    decision: 'promote_live',
    principal: { kind: 'configured_owner', ownerId: 'owner-e2e' },
    authentication: { method: 'local_owner_session', credentialId: 'credential-e2e' },
  });

  // Owner panels are intentionally lazy: the review body is only fetched after
  // its activation card approaches the viewport. Bring the second card into
  // view instead of assuming both panels are eagerly mounted.
  await page.getByTestId('activation-card-act-rule-reject-e2e').scrollIntoViewIfNeeded();
  const rejectReview = page.getByTestId('owner-review-act-rule-reject-e2e');
  await expect(rejectReview).toBeVisible();
  const rejectResponse = page.waitForResponse(response => response.url().endsWith('/act-rule-reject-e2e/reject-after-shadow'));
  await rejectReview.getByRole('button', { name: /Reject and deactivate|拒绝并停用/ }).click();
  expect((await rejectResponse).status()).toBe(200);

  const activationsResponse = await request.get('/api/activations', { headers: authorization });
  const activations: unknown = await activationsResponse.json();
  if (!isRecord(activations) || !isRecord(activations.data) || !Array.isArray(activations.data.activations)) {
    throw new Error('Activation list response shape is invalid');
  }
  const promoted = activations.data.activations.find(item => isRecord(item) && item.activationId === 'act-rule-shadow-e2e');
  const rejected = activations.data.activations.find(item => isRecord(item) && item.activationId === 'act-rule-reject-e2e');
  expect(promoted).toMatchObject({ action: 'code_tool_hook_live_activate', status: 'active' });
  expect(rejected).toMatchObject({ action: 'code_tool_hook_shadow_activate', status: 'deactivated' });
});
