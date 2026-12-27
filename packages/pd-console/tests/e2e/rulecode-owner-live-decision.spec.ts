import { expect, test } from '@playwright/test';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

test.describe('RuleCode Owner live-decision safety journey', () => {
  // Isolation: Playwright retries re-run this test against the SAME server and
  // workspace (workers=1, one seeded webServer per run). This journey performs
  // irreversible break-glass mutations:
  //   - "Pause all Live RuleCode" flips the seeded shadow activation to
  //     readiness=blocked and removes its rulecode_decision from
  //     /api/governance/owner-decisions. The default e2e server cannot release
  //     the pause (release requires a configured Owner identity, and the
  //     fixture's identity is shared with the earlier steps), so no cleanup
  //     can restore the precondition.
  //   - "Emergency deactivate" on a live activation is terminal; there is no
  //     reactivation route.
  // A retry therefore can never observe the seeded preconditions again — CI
  // retry #1/#2 deterministically failed at "Seeded RuleCode owner decision is
  // missing" after attempt 1 paused RuleCode. Retries would only mask the real
  // first failure, so this spec opts out instead of inheriting mutated state.
  test.describe.configure({ retries: 0 });

  test('shows bounded evidence and performs break-glass containment without CLI or host restart', async ({ page, request }) => {
    const decisionsResponse = await request.get('/api/governance/owner-decisions');
    expect(decisionsResponse.status()).toBe(200);
    const decisionsBody: unknown = await decisionsResponse.json();
    if (!isRecord(decisionsBody) || !isRecord(decisionsBody.data) || !Array.isArray(decisionsBody.data.items)) {
      throw new Error('Owner decision response shape is invalid');
    }
    const shadowDecision = decisionsBody.data.items.find(item => isRecord(item) && item.kind === 'rulecode_decision');
    if (!isRecord(shadowDecision) || typeof shadowDecision.taskId !== 'string' || typeof shadowDecision.reviewKey !== 'string') {
      throw new Error('Seeded RuleCode owner decision is missing');
    }

    await page.goto('/#/workbench');
    // The workbench is the Owner inbox. The activation page remains the authority for
    // RuleCode evidence and containment controls.
    const item = page.getByTestId('owner-work-item').and(page.locator(`[data-item-key="decision:${shadowDecision.reviewKey}"]`));
    await expect(item).toBeVisible();
    await item.click();
    const activationCta = page.getByTestId(`go-activation-${shadowDecision.taskId}`);
    await expect(activationCta).toBeVisible();
    await activationCta.click();
    // Deep link (adhoc-20260921): the CTA lands on the linked activation card
    // instead of the top of the activation list.
    const expectedActivationHash = `#/activation?activationId=${encodeURIComponent(shadowDecision.taskId)}`;
    await expect(page).toHaveURL(new RegExp(`${expectedActivationHash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));

    const shadowCard = page.getByTestId('activation-card-act-rule-shadow-e2e');
    const liveCard = page.getByTestId('activation-card-act-rule-live-e2e');
    await expect(shadowCard).toBeVisible();
    await expect(liveCard).toBeVisible();

    const shadowReview = page.getByTestId('owner-review-act-rule-shadow-e2e');
    // The route intentionally runs real bounded CLI recovery probes inside the
    // console's 10s request budget; give the first render the budget plus
    // serialization headroom instead of the generic 5s locator default.
    await expect(shadowReview).toBeVisible({ timeout: 12_000 });
    await expect(shadowReview).toContainText('20');
    // PRI-1417 i18n: promotion safety check names/status render localized
    // (en: "Host Liveness Composition: Passed", zh: "宿主存活性与探针组合: 已通过").
    await expect(shadowReview).toContainText(/Host Liveness Composition|宿主存活性与探针组合/);
    await expect(shadowReview).toContainText(/Passed|已通过/);
    await expect(shadowReview).toContainText(/Owner Identity Configuration|拥有者身份配置/);
    await expect(shadowReview).toContainText(/Failed|未通过/);
    await expect(shadowReview).toContainText(/Promotion controls are disabled|拥有者决策功能尚未开放/);

    // Pause reloads the whole activation list. Observe the successor generation's
    // browser requests before the mutation so a fast lazy load cannot be missed.
    const oldShadowReview = await shadowReview.elementHandle();
    let activationReloadSeen = false;
    let liveReviewRequestSeen = false;
    const reloadResponse = page.waitForResponse(response => {
      if (response.request().method() !== 'GET' || new URL(response.url()).pathname !== '/api/activations') return false;
      activationReloadSeen = true;
      return true;
    });
    const liveReviewRequest = page.waitForRequest(req => {
      if (!activationReloadSeen || req.method() !== 'GET'
        || new URL(req.url()).pathname !== '/api/activations/act-rule-live-e2e/owner-review') return false;
      liveReviewRequestSeen = true;
      return true;
    });
    const pauseResponse = page.waitForResponse(response => response.url().endsWith('/api/activations/emergency-pause'));
    await page.getByTestId('activation-pause-all').click();
    expect((await pauseResponse).status()).toBe(200);
    expect((await reloadResponse).status()).toBe(200);
    await expect.poll(() => oldShadowReview.evaluate(node => node.isConnected)).toBe(false);
    await oldShadowReview.dispose();
    await expect(page.getByTestId('activation-global-paused')).toBeVisible();
    // The deep-linked shadow panel scrolls when its new review arrives. Wait
    // for that successor panel before moving to the separate live card.
    await expect(shadowReview).toBeVisible({ timeout: 12_000 });
    await expect(shadowReview).toBeInViewport();

    const pausedReview = await request.get('/api/activations/act-rule-shadow-e2e/owner-review');
    expect(pausedReview.status()).toBe(200);
    const pausedBody: unknown = await pausedReview.json();
    expect(pausedBody).toMatchObject({
      success: true,
      data: { activation: { activationId: 'act-rule-shadow-e2e' }, globalPause: { status: 'paused' } },
    });

    // Visibility alone is not viewport intersection. Scroll the current lazy
    // surface until its browser GET actually starts; only harmless scrolling
    // is polled, never the irreversible pause or emergency action.
    const liveReview = liveCard.getByTestId('owner-review-act-rule-live-e2e');
    const liveReviewLoading = liveCard.getByText(/Loading safety evidence|正在加载安全证据/);
    const liveSurface = liveReview.or(liveReviewLoading);
    await expect.poll(async () => {
      if (!liveReviewRequestSeen) await liveSurface.scrollIntoViewIfNeeded();
      return liveReviewRequestSeen;
    }).toBe(true);
    const liveResponse = await (await liveReviewRequest).response();
    expect(liveResponse?.status()).toBe(200);
    await expect(liveReview).toBeVisible({ timeout: 12_000 });
    const emergencyButton = liveReview.getByRole('button', { name: /Emergency deactivate|紧急停用/ });
    await expect(emergencyButton).toBeEnabled();

    const emergencyResponse = page.waitForResponse(response => response.url().endsWith('/act-rule-live-e2e/emergency-deactivate'));
    await emergencyButton.click();
    expect((await emergencyResponse).status()).toBe(200);

    const activationResponse = await request.get('/api/activations');
    const activationBody: unknown = await activationResponse.json();
    expect(activationResponse.status(), JSON.stringify(activationBody)).toBe(200);
    if (!isRecord(activationBody) || activationBody.success !== true || !isRecord(activationBody.data)
      || !Array.isArray(activationBody.data.activations)) throw new Error('Activation response shape is invalid');
    const deactivated = activationBody.data.activations.find(item => isRecord(item) && item.activationId === 'act-rule-live-e2e');
    expect(deactivated).toMatchObject({ activationId: 'act-rule-live-e2e', status: 'deactivated' });
  });
});
