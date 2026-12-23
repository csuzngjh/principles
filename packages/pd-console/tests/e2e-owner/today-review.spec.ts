import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { validateApprovalReview } from '../../src/ui/utils/approval-review.js';

const principleId = 'e2e00000-0000-4000-8000-000000000008';
const approvalId = 'apr-click-approve';
const endpoint = '/api/approvals/' + approvalId;
async function readRevisionMaterials(page: Page) {
  const materials = page.getByTestId('judgment-material');
  await expect(materials).toBeVisible();
  if (await materials.getAttribute('open') === null) await materials.locator('summary').click();
  await expect(materials).toHaveAttribute('open', '');
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function installRevision(page: Page, request: APIRequestContext, options: { mixed?: boolean; simulateApproval?: boolean } = {}) {
  // The seeded Owner server supplies the real approval guard, decision permissions
  // and principle. Narrow the queue and model the incident and revision projection
  // without editing the shared fixture or accepting anything for other tests.
  const approval: unknown = await (await request.get(endpoint)).json();
  if (!object(approval) || !object(approval.data)) throw new Error('Missing approval fixture');
  const review = validateApprovalReview(approval.data);
  if (!review || review.expectedReview.artifactState !== 'present' || !review.material.exactBody) {
    throw new Error('Missing current approval material');
  }
  const guard = review.expectedReview;
  const grouped: unknown = await (await request.get('/api/approvals/grouped')).json();
  if (!object(grouped) || !object(grouped.data) || !Array.isArray(grouped.data.groups)) throw new Error('Missing queue');
  const group: unknown = grouped.data.groups.find((value: unknown) => object(value) && value.principleId === principleId);
  if (!object(group)) throw new Error('Missing pending principle');
  const revisionReview = {
    artifactId: guard.artifactId, artifactDigest: guard.artifactDigest,
    oldStatement: '不要直接修改。', newStatement: review.material.exactBody.text,
    intentFields: { ownerIntent: '先说明后果，让我决定。' },
  };
  const generatedAt = new Date().toISOString();
  const revision = { ...group, revisionReview };
  const archive = {
    principleId: 'archive-first', principleTitle: '先看存档建议', status: 'pending',
    records: [{ id: 'archive-first', artifactId: 'file-first', channel: 'defer_archive', status: 'pending', createdAt: generatedAt }],
  };
  const last = {
    principleId: 'tool-last', principleTitle: '最后看工具建议', status: 'pending',
    records: [{ id: 'tool-last', artifactId: 'tool', channel: 'code_tool_hook', status: 'pending',
      createdAt: new Date(Date.now() - 86_400_000).toISOString() }],
  };
  // Today's archive, the eight-day-old seeded prompt, then yesterday's tool.
  const groups = options.mixed ? [archive, revision, last] : [revision];
  if (options.mixed) {
    // Keep synthetic archive/tool queue cards on ReviewCard instead of redirecting to /workbench
    // under default-on owner_brief_generation.
    await page.route('**/api/config/summary', async route => {
      const response = await route.fetch();
      const body = await response.json() as {
        data?: { features?: Array<{ id: string; enabled: boolean }> };
      };
      if (body.data?.features) {
        body.data.features = body.data.features.map(f =>
          f.id === 'owner_brief_generation' ? { ...f, enabled: false } : f,
        );
      }
      await route.fulfill({ response, json: body });
    });
  }
  let recorded = false;
  const accepted = { success: true, data: { ...approval.data, status: 'approved' } };
  await page.route('**/api/approvals/grouped*', route => route.fulfill({
    json: { success: true, data: { generatedAt, groups: recorded ? groups.filter(item => item !== revision) : groups } },
  }));
  await page.route('**/api/governance/owner-decisions*', route => route.fulfill({
    json: { success: true, data: { generatedAt, items: [], readIssues: [], total: 0 } },
  }));
  await page.route('**/api/evidence-chain*', route => route.fulfill({
    json: { success: true, data: { generatedAt, records: [{
      id: 'incident-click', sourceKind: 'manual', state: 'owner-reviewable', hostKind: 'codex',
      observedAt: generatedAt, summary: '请先让我确认。', linkMode: 'canonical',
      canonicalPainId: 'pain-e2e-click-approve', linkedTaskId: 'task-click-approve', linkedPrincipleId: principleId,
      correctionEvidence: { text: '没有问过我，不要直接改。', ownerManual: true },
    }] } },
  }));
  let changed = false;
  const stale = structuredClone(approval);
  if (!object(stale.data) || !object(stale.data.review)) throw new Error('Invalid fixture');
  stale.data.review.expectedReview = { ...guard, artifactDigest: 'sha256:' + '0'.repeat(64) };
  await page.route('**' + endpoint, route => route.fulfill({ json: recorded ? accepted : changed ? stale : approval }));
  const writes: unknown[] = [];
  await page.route('**' + endpoint + '/approve', async route => {
    writes.push(route.request().postDataJSON());
    if (options.simulateApproval) {
      recorded = true;
      await route.fulfill({ json: accepted });
      return;
    }
    await route.fulfill({ status: 409, json: { success: false, error: 'stale_review' } });
  });
  return { writes, guard, changeVersion(value: boolean) { changed = value; } };
}

test('Today preserves the displayed version and requires an explicit revision review', async ({ page, request }) => {
  const { writes, guard, changeVersion } = await installRevision(page, request);
  await page.goto('/#/focus');
  await expect(page.getByTestId('today-incident')).toBeVisible();
  changeVersion(true);
  await page.getByTestId('today-start').click();
  await expect(page.getByTestId('reflection-changed')).toBeVisible();
  await expect(page.getByTestId('review-approve')).toHaveCount(0);
  await expect(page.getByTestId('approve-btn-' + principleId)).toHaveCount(0);
  expect(writes).toEqual([]);

  changeVersion(false);
  await page.goBack();
  await expect(page.getByTestId('today-incident')).toBeVisible();
  await page.getByTestId('today-continue').click();
  const adopt = page.getByTestId('approve-btn-' + principleId);
  const confirm = page.getByRole('checkbox', { name: /我已核对/ });
  await expect(confirm).toBeVisible();
  await expect(confirm).not.toBeChecked();
  await expect(adopt).toBeDisabled();
  await readRevisionMaterials(page);
  await confirm.check();
  await expect(adopt).toBeEnabled();
  expect(writes).toEqual([]);
  const posted = page.waitForResponse(response => response.url().endsWith(endpoint + '/approve') && response.request().method() === 'POST');
  await adopt.click();
  expect((await posted).status()).toBe(409);
  await expect(page.getByText(/这次决定尚未完成/)).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ expectedReview: guard, intentReviewed: true, reviewedArtifactId: guard.artifactId });
  await expect(page.getByTestId('reflection-receipt')).toHaveCount(0);
});

test('deferring an archive in Today opens the next prompt in the versioned reader', async ({ page, request }) => {
  const { writes, guard } = await installRevision(page, request, { mixed: true });
  await page.goto('/#/focus');
  await page.getByTestId('today-start').click();
  await expect(page.getByTestId('review-card')).toHaveAttribute('data-review-id', 'a:archive-first');
  await page.getByTestId('review-defer').click();
  await page.getByRole('link', { name: '看下一条' }).click();
  await expect(page).toHaveURL(/#\/workbench\?review=approval%3Aapr-click-approve(?:&from=reflection)?$/);
  await expect(page.getByTestId('review-approve')).toHaveCount(0);
  const adopt = page.getByTestId('approve-btn-' + principleId);
  const confirm = page.getByRole('checkbox', { name: /我已核对/ });
  await expect(confirm).toBeVisible();
  await expect(confirm).not.toBeChecked();
  await expect(adopt).toBeDisabled();
  await readRevisionMaterials(page);
  await confirm.check();
  await expect(adopt).toBeEnabled();
  expect(writes).toEqual([]);
  const posted = page.waitForResponse(res => res.url().endsWith(endpoint + '/approve') && res.request().method() === 'POST');
  await adopt.click();
  expect((await posted).status()).toBe(409);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ expectedReview: guard, intentReviewed: true, reviewedArtifactId: guard.artifactId });
  await expect(page.getByText(/这次决定尚未完成/)).toBeVisible();
  await page.getByRole('button', { name: '今天先放放', exact: true }).click();
  await page.getByRole('link', { name: '今天到这' }).click();
  await page.getByTestId('today-continue').click();
  await expect(page.getByTestId('review-card')).toHaveAttribute('data-review-id', 'a:tool-last');
  await page.getByTestId('review-defer').click();
  await page.getByRole('link', { name: '今天到这' }).click();
  await expect(page.getByTestId('today-finished')).toContainText('先放着 3 条');
  await page.getByRole('button', { name: '回去看那 3 条' }).click();
  await expect(page.getByTestId('review-card')).toHaveAttribute('data-review-id', 'a:archive-first');
  await page.getByTestId('review-defer').click();
  await page.getByRole('link', { name: '看下一条' }).click();
  await expect(page).toHaveURL(/#\/workbench\?review=approval%3Aapr-click-approve(?:&from=reflection)?$/);
  await page.getByRole('button', { name: '今天先放放', exact: true }).click();
  await page.getByRole('link', { name: '今天到这' }).click();
  await expect(page.getByTestId('today-finished')).toContainText('先放着 3 条');
  await page.getByRole('button', { name: '回去看那 3 条' }).click();
  await expect(page.getByTestId('review-card')).toHaveAttribute('data-review-id', 'a:tool-last');
  expect(writes).toHaveLength(1);
});

test('a saved revision opens the exact reader before any decision', async ({ page, request }) => {
  const { writes, guard } = await installRevision(page, request);
  await page.goto('/#/review/a%3Aapr-click-approve');
  await expect(page).toHaveURL(/#\/workbench\?review=approval%3Aapr-click-approve(?:&from=reflection)?$/);
  await expect(page.getByTestId('review-approve')).toHaveCount(0);
  await readRevisionMaterials(page);
  await expect(page.getByTestId('approval-comparison')).toContainText('不要直接修改。');
  const approve = page.getByTestId('approve-btn-' + principleId);
  const confirm = page.getByRole('checkbox', { name: /我已核对/ });
  await expect(confirm).not.toBeChecked();
  await expect(approve).toBeDisabled();
  await readRevisionMaterials(page);
  await confirm.check();
  await expect(approve).toBeEnabled();
  expect(writes).toEqual([]);
  const posted = page.waitForResponse(res => res.url().endsWith(endpoint + '/approve') && res.request().method() === 'POST');
  await approve.click();
  expect((await posted).status()).toBe(409);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ expectedReview: guard, intentReviewed: true, reviewedArtifactId: guard.artifactId });
  await expect(page.getByText(/这次决定尚未完成/)).toBeVisible();
  await expect(confirm).not.toBeChecked();
  await expect(approve).toBeDisabled();
});

test('reopening a parked prompt restores the exact quote and review without deciding for the Owner', async ({ page, request }) => {
  const { writes, guard } = await installRevision(page, request, { simulateApproval: true });
  const incident = page.getByTestId('reflection-incident');
  const adopt = page.getByTestId('approve-btn-' + principleId);
  const recap = page.getByTestId('today-finished');
  const reopen = recap.getByRole('button', { name: '回去看那 1 条' });
  await page.goto('/#/focus');
  await page.getByTestId('today-start').click();
  await expect(incident).toContainText('没有问过我，不要直接改。');
  await page.getByRole('button', { name: '今天先放放', exact: true }).click();
  await expect(page.getByTestId('reflection-held')).toBeVisible();
  await page.goBack();
  await expect(recap).toContainText('先放着 1 条');
  await reopen.press('Enter');
  await expect(incident).toContainText('没有问过我，不要直接改。');
  await expect(adopt).toBeDisabled();
  await page.goBack();
  await expect(recap).toContainText('先放着 1 条');
  await reopen.click();
  await expect(incident).toContainText('没有问过我，不要直接改。');
  expect(writes).toEqual([]);
  await readRevisionMaterials(page);
  await page.getByRole('checkbox', { name: /我已核对/ }).check();
  await adopt.click();
  await expect(page.getByTestId('reflection-receipt')).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ expectedReview: guard, intentReviewed: true, reviewedArtifactId: guard.artifactId });
  await page.goto('/#/focus');
  await expect(recap).toContainText('批准 1 条');
  await expect(recap).not.toContainText('先放着');
});

test('only Today carries deferral and decision counts into an unsourced approval', async ({ page, request }) => {
  const { writes, guard } = await installRevision(page, request, { simulateApproval: true });
  await page.route('**/api/evidence-chain*', route => route.fulfill({
    json: { success: true, data: { generatedAt: new Date().toISOString(), records: [] } },
  }));
  const adopt = page.getByTestId('approve-btn-' + principleId);
  const later = page.getByRole('button', { name: '今天先放放', exact: true });
  await page.goto('/#/workbench?review=approval%3Aapr-click-approve');
  await expect(page.getByTestId('judgment-blocked')).toContainText('暂时没有能核对的现场记录');
  await expect(adopt).toHaveCount(0);
  await expect(later).toHaveCount(0);

  await page.goto('/#/focus');
  await expect(page.getByTestId('today-source-gap')).toBeVisible();
  await page.getByTestId('today-start').click();
  await expect(page.getByTestId('judgment-blocked')).toContainText('现在还不能采用');
  await expect(adopt).toHaveCount(0);
  await readRevisionMaterials(page);
  await expect(page.getByTestId('approval-comparison')).toContainText('不要直接修改。');
  await expect(page.getByTestId('approval-comparison').locator('dd').filter({ hasText: '先说明后果，让我决定。' })).toBeVisible();
  await later.click();
  await page.getByRole('link', { name: '今天到这' }).click();
  await expect(page.getByTestId('today-finished')).toContainText('先放着 1 条');
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: '回去看那 1 条' }).click();
  await expect(later).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('today-finished')).toContainText('先放着 1 条');
  await page.getByRole('button', { name: '回去看那 1 条' }).click();
  await expect(adopt).toHaveCount(0);
  await readRevisionMaterials(page);
  await page.getByRole('link', { name: '去完整工作台核对或修订' }).click();
  await expect(adopt).toBeDisabled();
  await page.getByRole('checkbox', { name: /我已核对/ }).check();
  await adopt.click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('pd.review.session'))).toContain('"action":"approve"');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ expectedReview: guard, intentReviewed: true, reviewedArtifactId: guard.artifactId });
  await page.goto('/#/focus');
  await expect(page.getByTestId('today-finished')).toContainText('批准 1 条');
  await expect(page.getByTestId('today-finished')).not.toContainText('先放着');
});

test('opening a parked card retains the recap until an actual decision', async ({ page, request }, testInfo) => {
  const { writes } = await installRevision(page, request, { mixed: true, simulateApproval: true });
  await page.goto('/#/focus');
  const card = page.getByTestId('review-card');
  const recap = page.getByTestId('today-finished');
  const reopen = page.getByRole('button', { name: '回去看那 2 条' });
  await page.getByTestId('today-start').click();
  await expect(card).toHaveAttribute('data-review-id', 'a:archive-first');
  await page.getByTestId('review-defer').click();
  await page.getByRole('link', { name: '看下一条' }).click();
  await readRevisionMaterials(page);
  await page.getByRole('checkbox', { name: /我已核对/ }).check();
  await page.getByTestId('approve-btn-' + principleId).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('pd.review.session'))).toContain('"action":"approve"');
  await page.goto('/#/focus');
  await page.getByTestId('today-continue').click();
  await expect(card).toHaveAttribute('data-review-id', 'a:tool-last');
  await page.getByTestId('review-defer').click();
  await page.getByRole('link', { name: '今天到这' }).click();
  await expect(recap).toContainText('批准 1 条 · 先放着 2 条');

  await reopen.click();
  await expect(card).toHaveAttribute('data-review-id', 'a:archive-first');
  await page.goBack();
  await expect(recap).toContainText('批准 1 条 · 先放着 2 条');
  await page.screenshot({ path: testInfo.outputPath('return-to-today.png'), fullPage: true });
  await page.reload();
  await expect(recap).toContainText('批准 1 条 · 先放着 2 条');
  await reopen.click();
  await page.getByTestId('review-defer').click();
  await page.getByRole('link', { name: '看下一条' }).click();
  await expect(card).toHaveAttribute('data-review-id', 'a:tool-last');
  await page.getByTestId('review-defer').click();
  await page.getByRole('link', { name: '今天到这' }).click();
  await expect(recap).toContainText('批准 1 条 · 先放着 2 条');
  expect(writes).toHaveLength(1);
});

test('a bookmarked rule with incomplete material stays readable and quiet at 4K and on a phone', async ({ page }) => {
  const id = 'apr-hook-bad-trace';
  const actions: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') actions.push(request.url()); });
  for (const viewport of [{ width: 3840, height: 2160 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.goto('/#/workbench?review=' + encodeURIComponent('approval:' + id));
    await expect(page.getByTestId('judgment-blocked')).toContainText('现在还不能采用');
    await expect(page.getByTestId('reflection-proposal')).toContainText('采用方案不等于正式启用');
    await expect(page.getByTestId('owner-work-item')).toHaveCount(0);
    await expect(page.getByTestId('focus-pain-notice')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '采用', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    await page.getByTestId('judgment-material').locator('summary').press('Enter');
    await page.getByRole('link', { name: '去完整工作台核对或修订' }).click();
    await expect(page.locator('[data-item-key="approval:apr-hook-bad-trace"]')).toBeAttached();
    expect(await page.getByTestId('owner-work-item').count()).toBeGreaterThanOrEqual(6);
    await expect(page.getByTestId('owner-work-reading')).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId('judgment-blocked')).toBeVisible();
  }
  expect(actions).toEqual([]);
});

test('a locked approval explains the same Owner identity gate in every reader and sends no writes', async ({ page, request }) => {
  await installRevision(page, request);
  const writes: string[] = [];
  page.on('request', candidate => {
    if (candidate.method() === 'POST' && new URL(candidate.url()).pathname.startsWith(endpoint + '/')) writes.push(candidate.url());
  });
  let identity: 'missing' | 'invalid' | 'unavailable' = 'missing';
  await page.route('**/api/governance/experience', async route => {
    if (identity === 'unavailable') {
      await route.fulfill({ status: 503, json: { success: false, error: 'fixture_readiness_unavailable' } });
      return;
    }
    const response = await route.fetch();
    const fixture: unknown = await response.json();
    if (!object(fixture) || !object(fixture.data) || !object(fixture.data.readiness)) throw new Error('Missing Owner readiness fixture');
    fixture.data.readiness.ownerIdentityConfiguration = identity;
    await route.fulfill({ response, json: fixture });
  });
  const selected = 'review=' + encodeURIComponent('approval:' + approvalId);
  const identityReason = /拥有者身份未配置或无效/;
  const approve = page.getByTestId('approve-btn-' + principleId);
  const reject = page.getByTestId('reject-btn-' + principleId);
  const edit = page.getByTestId('edit-btn-' + principleId);
  const noActions = async () => {
    await expect(approve).toHaveCount(0);
    await expect(reject).toHaveCount(0);
    await expect(edit).toHaveCount(0);
  };

  // Exact bookmark: original evidence stays readable, but the missing Owner
  // identity is explained at the point where the actions would appear.
  await page.goto('/#/workbench?' + selected);
  await expect(page.getByTestId('reflection-incident')).toContainText('没有问过我，不要直接改。');
  await expect(page.getByTestId('reflection-readonly')).toContainText(identityReason);
  await noActions();

  // If we cannot confirm permission, don't incorrectly tell the Owner to
  // reconfigure their identity just because the readiness request failed.
  identity = 'unavailable';
  await page.goto('/#/workbench?' + selected);
  await expect(page.getByTestId('reflection-readonly')).toContainText('暂时无法确认审批权限');
  await noActions();

  // A quiet bookmark without the original incident must still explain why the
  // Owner cannot act, rather than substituting a generic read-only label.
  identity = 'invalid';
  await page.route('**/api/evidence-chain*', route => route.fulfill({
    json: { success: true, data: { generatedAt: new Date().toISOString(), records: [] } },
  }));
  await page.goto('/#/workbench?' + selected);
  await expect(page.getByTestId('judgment-blocked')).toContainText(identityReason);
  await noActions();

  await page.goto('/#/workbench?view=full&' + selected);
  const fullReader = page.getByTestId('owner-work-reading');
  await expect(fullReader.getByRole('alert').filter({ hasText: identityReason })).toBeVisible();
  await expect(approve).toBeDisabled();
  await expect(reject).toBeDisabled();
  await expect(edit).toBeDisabled();
  expect(writes).toEqual([]);
});

test('Today keeps human evidence with identifiers and submits only the reviewed version', async ({ page, request }) => {
  const { writes, guard } = await installRevision(page, request, { simulateApproval: true });
  await page.route('**/api/evidence-chain*', route => route.fulfill({
    json: { success: true, data: { generatedAt: new Date().toISOString(), records: [] } },
  }));
  const summary = '请在切换 test_region 前核对 /tmp/example.json 和原始配置。' + '请记录原因。'.repeat(45);
  await page.route('**/api/principles/*/owner-decision-view', async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.incidentSummary = { status: 'known', value: [{ text: summary, claimClass: 'pd_interpretation', evidenceRefs: [] }], evidenceRefs: [], reasons: [] };
    await route.fulfill({ json: body });
  });
  // Keep the non-brief judgment-evidence panel visible so the mocked owner-decision-view summary renders directly.
  await page.route('**/api/approvals/*/brief', route => route.fulfill({
    json: { success: true, data: { status: 'off' } },
  }));
  await page.goto('/#/focus');
  await page.getByTestId('today-start').click();
  await expect(page.getByTestId('judgment-evidence')).toContainText('test_region', { timeout: 4000 });
  const approve = page.getByTestId('approve-btn-' + principleId);
  await expect(approve).toBeDisabled();
  await readRevisionMaterials(page);
  await expect(page.getByTestId('judgment-material')).toContainText(summary);
  await page.getByRole('checkbox').first().check();
  await approve.click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ expectedReview: guard, intentReviewed: true });
});
