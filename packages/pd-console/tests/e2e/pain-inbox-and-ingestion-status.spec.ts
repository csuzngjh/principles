import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { SqliteConnection } from '@principles/core/runtime';
import { expect, test as base, type APIResponse, type Page, type Response } from '@playwright/test';
import { closeServices, handleRequest, initServices } from '../../src/server/index.js';

const packageDir = fileURLToPath(new URL('../../', import.meta.url));
const flowUrl = '/api/ingestion/flow-status';
/** One known flow metric: a real count, read at request time. */
const knownMetric = (value: number) => expect.objectContaining({ value, status: 'known' });
const inboxUrl = '/api/pain-inbox';
const perceptionUrl = '/api/config/pain-perception';

const test = base.extend<{ degraded: boolean; consoleFixture: { url: string; workspace: string } }>({
  degraded: [false, { option: true }],
  consoleFixture: async ({ degraded }, use) => {
    const root = mkdtempSync(join(tmpdir(), 'pd-console-pain-flow-'));
    const workspace = join(root, 'workspace');
    // The real experiment resolver correctly refuses inherited host paths
    // outside this root. Keep local installations out of the fixture.
    const env = {
      PD_EXPERIMENT_ROOT: root, PD_WORKSPACE_DIR: workspace,
      CODEX_HOME: undefined, WORKBUDDY_CONFIG_DIR: undefined,
      OPENCLAW_HOME: undefined, OPENCLAW_STATE_DIR: undefined,
    };
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    try {
      mkdirSync(workspace);
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      execFileSync(process.execPath, [
        '--import', 'tsx', 'scripts/e2e-seed.ts', workspace,
        degraded ? '--pain-flow-degraded' : '--pain-flow',
      ], { cwd: packageDir, timeout: 20_000 });
      const server = createServer(handleRequest(await initServices(workspace)));
      try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('Expected a loopback TCP address');
        await use({ url: `http://127.0.0.1:${address.port}`, workspace });
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      try {
        await closeServices();
      } finally {
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  },
});

async function data(response: APIResponse | Response): Promise<unknown> {
  expect(response.status(), response.url()).toBe(200);
  const body = await response.json() as { success: boolean; data: unknown };
  expect(body.success).toBe(true);
  return body.data;
}

const waitForPost = (page: Page, pathname: string) => page.waitForResponse(
  (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === pathname,
);
const inboxAction = (id: string, action: string) => `${inboxUrl}/${encodeURIComponent(`oc:e2e-flow-${id}`)}/${action}`;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('pd-language', 'en'));
});

test('opens Inbox by default and persists confirm, dismiss and acknowledgement independently', async ({ page, consoleFixture }) => {
  const { url, workspace } = consoleFixture;
  await page.clock.install();
  const card = (text: string) => page.getByRole('article').filter({ hasText: text });
  const approve = card('E2E: confirm this correction');
  const dismiss = card('E2E: dismiss this correction');
  const acknowledge = card('E2E: acknowledge this observation');
  await page.goto(`${url}/#/pain`);
  expect(await data(await page.request.get(url + inboxUrl))).toMatchObject({ total: 3 });
  const inboxTab = page.getByRole('tab', { name: 'Pending Deviations' });
  await expect(inboxTab).toHaveAttribute('aria-selected', 'true');
  await expect(approve).toBeVisible();
  await expect(dismiss).toBeVisible();
  await expect(acknowledge).toBeVisible();
  await expect(card('E2E: expired correction')).toHaveCount(0);

  const approval = waitForPost(page, inboxAction('approve', 'approve'));
  await approve.getByRole('button', { name: 'Confirm as Pain' }).click();
  const approved = await data(await approval) as { canonicalPainId: string; diagnosticianTaskId: string };
  expect(approved).toMatchObject({
    disposition: 'inbox_approved', canonicalPainId: expect.any(String), diagnosticianTaskId: expect.any(String),
  });
  await expect(page.getByRole('button', { name: 'View Diagnosis Progress' })).toBeVisible();
  await expect(approve).toHaveCount(0);

  const dismissButton = () => dismiss.getByRole('button', { name: 'Dismiss', exact: true });
  await dismissButton().click();
  await expect(dismiss).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await page.clock.runFor(5_001);
  await expect(dismiss).toBeVisible();
  expect(await data(await page.request.get(url + inboxUrl))).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ id: 'oc:e2e-flow-dismiss', status: 'inbox_candidate' })]),
  });

  const dismissal = waitForPost(page, inboxAction('dismiss', 'dismiss'));
  await dismissButton().click();
  await page.clock.runFor(5_001);
  expect(await data(await dismissal)).toMatchObject({ disposition: 'inbox_dismissed' });

  const acknowledgement = waitForPost(page, inboxAction('acknowledge', 'approve'));
  await acknowledge.getByRole('button', { name: 'Mark Acknowledged Observation' }).click();
  expect(await data(await acknowledgement)).toMatchObject({ disposition: 'acknowledged_observation' });
  await expect(page.getByText('Recorded as an acknowledged observation.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'View Diagnosis Progress' })).toHaveCount(0);

  await page.reload();
  await expect(inboxTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'No confirmable candidates yet' })).toBeVisible();
  expect(await data(await page.request.get(url + inboxUrl))).toMatchObject({ items: [], total: 0 });
  expect(await data(await page.request.get(url + flowUrl))).toMatchObject({
    metrics: {
      approvedLast7d: knownMetric(1), acknowledgedLast7d: knownMetric(1),
      dismissedLast7d: knownMetric(1), painEventsLast7d: knownMetric(1),
    },
  });

  const trajectory = new Database(join(workspace, '.state', 'trajectory.db'), { readonly: true, fileMustExist: true });
  try {
    expect(trajectory.prepare('SELECT canonical_pain_id FROM pain_events').all())
      .toEqual([{ canonical_pain_id: approved.canonicalPainId }]);
    expect(trajectory.prepare("SELECT diagnostician_task_id FROM governance_signal_admissions WHERE decision = 'inbox_approved'").all())
      .toEqual([{ diagnostician_task_id: approved.diagnosticianTaskId }]);
  } finally {
    trajectory.close();
  }
  const state = new SqliteConnection({ workspaceDir: workspace, readonly: true });
  try {
    expect(state.getDb().prepare("SELECT task_id, input_ref, status FROM tasks WHERE task_kind = 'diagnostician'").all())
      .toEqual([{ task_id: approved.diagnosticianTaskId, input_ref: approved.canonicalPainId, status: 'pending' }]);
  } finally {
    state.close();
  }
});

test('renders the real seven-day totals without duplicate, old or expired observations', async ({ page, consoleFixture }) => {
  await page.goto(`${consoleFixture.url}/#/ingestion-status`);
  const summary = page.getByRole('button', { name: /7-Day Pain Perception Flow/ });
  await expect(summary).toHaveAttribute('aria-expanded', 'false');
  await expect(summary).toContainText('3 pending candidate(s)');
  await summary.click();
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText('Deduplicated Turns', { exact: true }).locator('..')).toHaveText(/Deduplicated Turns\s*5/);
  await expect(page.getByText('Host-deduplicated count:', { exact: false })).toHaveText(
    'Host-deduplicated count: OpenClaw 3 (user_turns only) + Codex 1 + WorkBuddy 1 (active governance_observations only).',
  );
  expect(await data(await page.request.get(consoleFixture.url + flowUrl))).toMatchObject({
    degraded: false, trajectoryDbReadable: true,
    metrics: {
      windowDays: 7,
      totalUserTurns: knownMetric(5),
      activeInbox: knownMetric(3),
      userTurns: { openclaw: knownMetric(3), codex: knownMetric(1), workbuddy: knownMetric(1) },
    },
  });
});

test.describe('unreadable trajectory database', () => {
  test.use({ degraded: true });

  test('shows a degraded flow rather than a healthy empty inbox', async ({ page, consoleFixture }) => {
    await page.goto(`${consoleFixture.url}/#/ingestion-status`);
    const summary = page.getByRole('button', { name: /7-Day Pain Perception Flow/ });
    await expect(summary).toContainText('flow state unknown');
    await summary.click();
    await expect(page.getByText(/shown as unreadable instead of 0/)).toContainText('trajectory_db_unreadable');
    // an unread metric is rendered as unreadable — never as a 0 that looks like a healthy empty state
    await expect(page.getByText('Deduplicated Turns', { exact: true }).locator('..')).toHaveText(/Deduplicated Turns\s*unreadable/);
    expect(await data(await page.request.get(consoleFixture.url + flowUrl))).toMatchObject({
      degraded: true,
      trajectoryDbPresent: true,
      trajectoryDbReadable: false,
      degradationReason: expect.stringContaining('trajectory_db_unreadable'),
      hasConfirmableCandidates: null,
      metrics: { totalUserTurns: expect.objectContaining({ value: null, status: 'unavailable' }) },
    });
  });
});

test('WorkBuddy disclosure is not consent until the user explicitly confirms', async ({ page, consoleFixture }) => {
  const { url } = consoleFixture;
  await page.goto(`${url}/#/ingestion-status`);
  const controls = page.getByRole('heading', { name: 'Automatic Perception & Consent Controls' })
    .locator('xpath=ancestor::section[1]');
  const host = controls.getByRole('heading', { name: 'WorkBuddy', exact: true }).locator('xpath=../../..');
  const disclose = host.getByRole('button', { name: 'Read Disclosure & Authorize' });
  const confirm = host.getByRole('button', { name: 'I Have Read Disclosure & Authorize' });
  const consent = async () => data(await page.request.get(url + perceptionUrl));
  await expect(host.getByText('Awaiting Consent')).toBeVisible();
  const pending = await consent() as { hosts: { workbuddy: { currentDisclosureVersion: string } } };
  expect(pending.hosts.workbuddy).toMatchObject({ consentDecision: 'not_present' });

  await disclose.click();
  await expect(host.getByText(pending.hosts.workbuddy.currentDisclosureVersion, { exact: true })).toBeVisible();
  await expect(confirm).toBeVisible();
  await host.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(await consent()).toMatchObject({ hosts: { workbuddy: { consentDecision: 'not_present' } } });

  await disclose.click();
  const granted = waitForPost(page, `${perceptionUrl}/grant-consent`);
  await confirm.click();
  expect(await data(await granted)).toMatchObject({
    host: 'workbuddy', consent: { decision: 'granted', disclosureVersion: pending.hosts.workbuddy.currentDisclosureVersion },
  });
  await expect(host.getByText('Authorized', { exact: true })).toBeVisible();
  await page.reload();
  await expect(host.getByText('Authorized', { exact: true })).toBeVisible();
  await expect(host.getByRole('button', { name: 'Revoke & Purge' })).toBeVisible();
  expect(await consent()).toMatchObject({ hosts: { workbuddy: { consentDecision: 'granted' } } });
});

test.describe('approval on a stale Inbox card', () => {
  const outcomes = [
    ['expired', 'This item expired before approval.', false],
    ['source_revoked', 'Source consent was revoked. No diagnosis was queued.', false],
    ['already_in_progress', 'Approval is already in progress. Refresh to check the result.', true],
  ] as const;

  for (const [outcome, notice, stillVisible] of outcomes) {
    test(`reports ${outcome} without claiming a diagnosis was queued`, async ({ page, consoleFixture }) => {
      const { url, workspace } = consoleFixture;
      await page.goto(`${url}/#/pain`);
      const card = page.getByRole('article').filter({ hasText: 'E2E: confirm this correction' });
      await expect(card).toBeVisible();

      const trajectory = new Database(join(workspace, '.state', 'trajectory.db'), { fileMustExist: true });
      try {
        if (outcome === 'expired') {
          const expired = new Date(Date.now() - 8 * 86_400_000).toISOString();
          expect(trajectory.prepare("UPDATE signal_confirmations SET created_at = ? WHERE id = 'e2e-flow-approve'")
            .run(expired).changes).toBe(1);
        } else if (outcome === 'source_revoked') {
          expect(await data(await page.request.post(url + perceptionUrl + '/revoke-consent', {
            data: { host: 'openclaw' },
          }))).toMatchObject({ consent: { decision: 'revoked' } });
        } else {
          // Arrange the durable state immediately after another approval has
          // won the CAS and before it has queued any task. The second click
          // still traverses the real browser, route and state machine.
          const now = new Date().toISOString();
          trajectory.transaction(() => {
            expect(trajectory.prepare("UPDATE signal_confirmations SET resolution = 'inbox_approving' WHERE id = 'e2e-flow-approve'")
              .run().changes).toBe(1);
            trajectory.prepare(`
              INSERT INTO governance_signal_admissions
                (host_kind, logical_observation_key, rollout_identity, root_session_id, signal_kind,
                 decision, task_payload_json, created_at, updated_at)
              VALUES ('openclaw', 'openclaw:confirmation:e2e-flow-approve', 'e2e-flow-session-approve',
                      'e2e-flow-session-approve', 'user_correction', 'inbox_approving', ?, ?, ?)
            `).run(JSON.stringify({ ownerApproval: { claimToken: 'other-click', claimedAt: now } }), now, now);
          })();
        }

        const pending = waitForPost(page, inboxAction('approve', 'approve'));
        await card.getByRole('button', { name: 'Confirm as Pain' }).click();
        expect(await data(await pending)).toMatchObject({ disposition: outcome });
        expect(trajectory.prepare('SELECT canonical_pain_id FROM pain_events').all()).toEqual([]);
        const state = new SqliteConnection({ workspaceDir: workspace, readonly: true });
        try {
          expect(state.getDb().prepare("SELECT task_id FROM tasks WHERE task_kind = 'diagnostician'").all()).toEqual([]);
        } finally {
          state.close();
        }

        await expect(page.getByRole('button', { name: 'View Diagnosis Progress' })).toHaveCount(0);
        await expect(page.getByText(notice, { exact: true })).toBeVisible();
        await expect(card).toHaveCount(stillVisible ? 1 : 0);
        if (outcome === 'source_revoked') {
          await page.reload();
          await expect(page.getByRole('heading', { name: 'No confirmable candidates yet' })).toBeVisible();
        }
      } finally {
        trajectory.close();
      }
    });
  }
});

test('snoozes an actual inbox card, preserves it across reload, and lets the Owner restore it', async ({ page, consoleFixture }) => {
  const { url } = consoleFixture;
  await page.goto(`${url}/#/pain`);
  const card = page.getByRole('article').filter({ hasText: 'E2E: confirm this correction' });
  await expect(card).toBeVisible();
  await expect(page.getByRole('button', { name: 'Snoozed (0)', exact: true })).toBeVisible();

  await card.getByRole('button', { name: 'Snooze', exact: true }).click();
  await expect(card.getByRole('button', { name: 'In 24 hours' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'In 7 days' })).toBeVisible();
  const snooze = waitForPost(page, inboxAction('approve', 'snooze'));
  await card.getByRole('button', { name: 'In 3 days' }).click();
  const result = await data(await snooze) as { snoozedUntil: string };
  expect(result).toMatchObject({ disposition: 'snoozed', snoozedUntil: expect.any(String) });
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Snoozed (1)', exact: true })).toBeVisible();
  expect(await data(await page.request.get(url + inboxUrl))).toMatchObject({ total: 2, snoozedCount: 1 });

  await page.reload();
  await expect(page.getByRole('button', { name: 'Snoozed (1)', exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: 'Snoozed (1)', exact: true }).click();
  await expect(card.getByText(/Returns to To Review on/)).toBeVisible();
  await expect(card.getByRole('button', { name: 'Confirm as Pain' })).toBeVisible();
  const restore = waitForPost(page, inboxAction('approve', 'unsnooze'));
  await card.getByRole('button', { name: 'Unsnooze' }).click();
  expect(await data(await restore)).toMatchObject({ disposition: 'unsnoozed' });
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Snoozed (0)', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'To Review', exact: true }).click();
  await expect(card).toBeVisible();
  expect(await data(await page.request.get(url + inboxUrl))).toMatchObject({ total: 3, snoozedCount: 0 });
});

test('refreshes an open pending view when a snoozed item becomes due', async ({ page, consoleFixture }) => {
  const { url, workspace } = consoleFixture;
  const snooze = await page.request.post(url + inboxAction('approve', 'snooze'), { data: { preset: '24h' } });
  expect(await data(snooze)).toMatchObject({ disposition: 'snoozed' });

  const now = Date.now();
  const due = now + 30_000;
  const db = new Database(join(workspace, '.state', 'trajectory.db'));
  try {
    const setDue = db.prepare("UPDATE pain_inbox_snoozes SET snoozed_until = ? WHERE item_id = 'oc:e2e-flow-approve'");
    expect(setDue.run(new Date(due).toISOString()).changes).toBe(1);
    await page.clock.install({ time: now });
    await page.goto(`${url}/#/pain`);
    const card = page.getByRole('article').filter({ hasText: 'E2E: confirm this correction' });
    await expect(page.getByRole('button', { name: 'Snoozed (1)', exact: true })).toBeVisible();
    await expect(card).toHaveCount(0);

    // Advance the fixture's persisted deadline for the real server and drive
    // the browser's already-armed timer to the prior deadline. No reload.
    expect(setDue.run(new Date(now - 1000).toISOString()).changes).toBe(1);
    await page.clock.fastForward(due - now + 1000);
    await expect(card).toBeVisible();
    await expect(page.getByRole('button', { name: 'Snoozed (0)', exact: true })).toBeVisible();
  } finally {
    db.close();
  }
});

function pauseResponse() {
  let hold!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { hold = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { held, hold, released, release };
}

for (const action of ['approve', 'dismiss'] as const) {
  test(`keeps the inbox usable when ${action} completes during a manual refresh`, async ({ page, consoleFixture }) => {
    const { url } = consoleFixture;
    const mutation = pauseResponse();
    const refresh = pauseResponse();
    const card = (id: typeof action) => page.getByRole('article').filter({ hasText: `E2E: ${id === 'approve' ? 'confirm' : 'dismiss'} this correction` });
    const remaining = card(action === 'approve' ? 'dismiss' : 'approve');
    if (action === 'dismiss') await page.clock.install();
    await page.goto(`${url}/#/pain`);
    await expect(card(action)).toBeVisible();

    await page.route((u) => u.pathname === inboxAction(action, action), async (route) => {
      const response = await route.fetch();
      mutation.hold();
      await mutation.released;
      await route.fulfill({ response });
    });
    await page.route((u) => u.pathname === inboxUrl, async (route) => {
      const response = await route.fetch();
      refresh.hold();
      await refresh.released;
      await route.fulfill({ response });
    }, { times: 1 });

    try {
      await card(action).getByRole('button', {
        name: action === 'approve' ? 'Confirm as Pain' : 'Dismiss', exact: true,
      }).click();
      if (action === 'dismiss') await page.clock.runFor(5001);
      await mutation.held;
      const button = page.getByRole('button', { name: 'Refresh', exact: true });
      await button.click();
      await refresh.held;
      await expect(button).toBeDisabled();

      const changed = waitForPost(page, inboxAction(action, action));
      mutation.release();
      expect(await data(await changed)).toMatchObject({ disposition: action === 'approve' ? 'inbox_approved' : 'inbox_dismissed' });
      const loaded = page.waitForResponse((res) => new URL(res.url()).pathname === inboxUrl);
      refresh.release();
      expect(await data(await loaded)).toMatchObject({ total: 2 });
      await expect(remaining).toBeVisible();
      await expect(card(action)).toHaveCount(0);
      await expect(button).toBeEnabled();
    } finally {
      mutation.release();
      refresh.release();
    }
  });
}
