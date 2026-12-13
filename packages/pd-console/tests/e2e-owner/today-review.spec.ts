import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { validateApprovalReview } from '../../src/ui/utils/approval-review.js';

const principleId = 'e2e00000-0000-4000-8000-000000000008';
const approvalId = 'apr-click-approve';
const endpoint = '/api/approvals/' + approvalId;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function installRevision(page: Page, request: APIRequestContext, withArchive = false) {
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
  const groups = withArchive ? [archive, revision] : [revision];
  await page.route('**/api/approvals/grouped*', route => route.fulfill({
    json: { success: true, data: { generatedAt, groups } },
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
  await page.route('**' + endpoint, route => route.fulfill({ json: changed ? stale : approval }));
  const writes: unknown[] = [];
  await page.route('**' + endpoint + '/approve', async route => {
    writes.push(route.request().postDataJSON());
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
  const { writes, guard } = await installRevision(page, request, true);
  await page.goto('/#/focus');
  await page.getByTestId('today-start').click();
  await expect(page.getByTestId('review-card')).toHaveAttribute('data-review-id', 'a:archive-first');
  await page.getByTestId('review-defer').click();
  await expect(page).toHaveURL(/#\/workbench\?review=approval%3Aapr-click-approve$/);
  await expect(page.getByTestId('review-approve')).toHaveCount(0);
  const adopt = page.getByTestId('approve-btn-' + principleId);
  const confirm = page.getByRole('checkbox', { name: /我已核对/ });
  await expect(confirm).toBeVisible();
  await expect(confirm).not.toBeChecked();
  await expect(adopt).toBeDisabled();
  await confirm.check();
  await expect(adopt).toBeEnabled();
  expect(writes).toEqual([]);
  const posted = page.waitForResponse(res => res.url().endsWith(endpoint + '/approve') && res.request().method() === 'POST');
  await adopt.click();
  expect((await posted).status()).toBe(409);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ expectedReview: guard, intentReviewed: true, reviewedArtifactId: guard.artifactId });
});
