import { updatePrinciple } from '@principles/core/principle-tree-ledger';
import { SqliteActivationStateStore } from '@principles/core/runtime';
/**
 * Governance Approve → Activation Cross-Table Integration Tests
 *
 * Tests the happy-path cross-table consistency that existing tests miss:
 *   approvals-api.test.ts only tests activation_failed (no artifact);
 *   the happy path is only covered by E2E (focus-approve-flow.spec.ts).
 *
 * This file verifies the full approve → activation → list cycle through real
 * HTTP routes with real SQLite, locking the cross-table contract:
 *   1. POST /approve → activation written to activations table
 *   2. GET /api/activations returns the new activation
 *   3. GET /api/approvals shows status='approved'
 *   4. GET /api/approvals/grouped shows group status='approved'
 *   5. Idempotent re-approve → already_activated
 *   6. Approve then disable → GET activations shows 'deactivated'
 *
 * ERR entries considered:
 *   - ERR-004/008 (rc-6): lineage consistency — artifactId + channel must be
 *     consistent across approvals, activations, and grouped endpoints
 *   - ERR-002 (rc-9): degraded paths include reason + nextAction
 *   - ERR-001/005 (rc-1/rc-2): all HTTP response bodies treated as unknown,
 *     narrowed with typeof guards, no `as` bypass
 *   - ERR-026/037 (EP-09): fixtures match production schema (pi_artifacts +
 *     approvals tables created by real SqliteConnection)
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import * as yaml from 'js-yaml';
import {
  getDefaultPdConfig,
  SqliteConnection,
  SqliteApprovalQueueStore,
  SqlitePIArtifactStore,
  ApprovalQueue,
  PrincipleTreeLedgerAdapter,
} from '@principles/core/runtime';
import { loadLedger } from '@principles/core/principle-tree-ledger';
import type { LedgerPrincipleEntry } from '@principles/core/runtime';
import { createProductionHostRuntime, saveHostToolDeclaration } from '@principles/host-runtime';
// REAL v1 writer, resolved to openclaw-plugin source via vitest alias — the
// component production uses to emit injection events.
import { EventLog } from 'principles-disciple/event-log';
import { handleApprovalsRoute, disposeApprovalsModels } from '../../src/server/routes/approvals.js';
import { handleApprovalsGroupedRoute, disposeApprovalsGroupedModels } from '../../src/server/routes/approvals-grouped.js';
import { handleActivationsRoute, disposeActivationsModels } from '../../src/server/routes/activations.js';
import { sendJson, sendNotFound } from '../../src/server/utils/response.js';

// ── Runtime guards (no `as` on untrusted data) ─────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getStringField(obj: unknown, key: string): string | undefined {
  if (!isRecord(obj)) return undefined;
  const val = obj[key];
  return typeof val === 'string' ? val : undefined;
}

function getDataObject(body: unknown): Record<string, unknown> | undefined {
  if (!isRecord(body)) return undefined;
  const data = body.data;
  return isRecord(data) ? data : undefined;
}

// ── Test Setup ──────────────────────────────────────────────────────────────

let server: http.Server;
let baseUrl: string;
let tmpDir: string;
let sqliteConn: SqliteConnection;

async function fetchJson(urlPath: string, options?: RequestInit): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${baseUrl}${urlPath}`, options);
  const body = await res.json();
  return { status: res.status, body };
}

/**
 * Seed a ledger principle so the I3 activation identity gate (ledger MEMBERship,
 * not just UUID shape) accepts the artifact. Ledger principles are UUIDs minted
 * by intake; the fixtures here mint one directly.
 */
function seedLedgerPrinciple(principleId: string, text?: string): void {
  const stateDir = path.join(tmpDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  new PrincipleTreeLedgerAdapter({ stateDir }).writeProbationEntry({
    id: principleId,
    title: `Test ledger principle ${principleId}`,
    // Phase 7.2 B1: per-id default text — the exact-duplicate guard would
    // otherwise collapse every default fixture onto the first one.
    text: text ?? `Test ledger principle ${principleId}`,
    triggerPattern: 'before_tool_call',
    action: 'inject review note',
    status: 'probation',
    evaluability: 'weak_heuristic',
    sourceRef: `candidate://candidate-${principleId}`,
    createdAt: new Date().toISOString(),
  });
}

/** Mint a fresh ledger-shaped UUID principle id (ledger ids are UUIDs, not titles). */
function newPrincipleId(): string {
  return crypto.randomUUID();
}

async function seedPrincipleArtifact(
  artifactId: string,
  overrides?: Partial<{
    sourcePrincipleId: string;
    contentJson: Record<string, unknown>;
  }>,
): Promise<void> {
  const store = new SqlitePIArtifactStore(sqliteConn);
  const now = new Date().toISOString();
  await store.upsertArtifact({
    artifactId,
    artifactKind: 'principle',
    sourceTaskId: `task-${artifactId}`,
    sourcePrincipleId: overrides?.sourcePrincipleId ?? null,
    sourceRuleId: undefined,
    lineageArtifactIds: [],
    validationStatus: 'validated',
    contentJson: JSON.stringify(overrides?.contentJson ?? { principleId: artifactId, text: 'Test principle' }),
    createdAt: now,
    updatedAt: now,
  });
}

async function seedPendingApproval(approvalId: string, artifactId: string, channel: string): Promise<void> {
  const queue = new ApprovalQueue(new SqliteApprovalQueueStore(sqliteConn));
  await queue.enqueue({
    artifactId,
    channel: channel as 'prompt' | 'code_tool_hook' | 'defer_archive',
    riskLevel: 'low',
    confidence: 0.85,
    summary: `Test approval ${approvalId}`,
    triggerReason: 'Integration test seed',
  }, new Date().toISOString());
  // queue.enqueue generates the approvalId as apr_{channel}_{artifactId};
  // we need a specific approvalId, so update it directly.
  const db = sqliteConn.getDb();
  const generatedId = `apr_${channel}_${artifactId}`;
  if (generatedId !== approvalId) {
    db.prepare('UPDATE approvals SET approval_id = ? WHERE approval_id = ?').run(approvalId, generatedId);
  }
}

// ── PRI-1017: approval-warning budget fixture ───────────────────────────────

function deactivateActivePromptActivations(): void {
  sqliteConn.getDb()
    .prepare("UPDATE activations SET deactivated_at = ? WHERE channel = 'prompt' AND deactivated_at IS NULL")
    .run(new Date().toISOString());
}

function clearRuntimeBudgetLogs(): void {
  fs.rmSync(path.join(tmpDir, '.state', 'logs'), { recursive: true, force: true });
}

function ensureDefaultConfig(): void {
  const configPath = path.join(tmpDir, '.pd', 'config.yaml');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  try {
    fs.accessSync(configPath);
  } catch {
    fs.writeFileSync(configPath, yaml.dump(getDefaultPdConfig()), 'utf8');
  }
}

async function seedActivePromptFillers(label: string, count: number, textLength: number): Promise<void> {
  const db = sqliteConn.getDb();
  const base = Date.now();
  for (let i = 0; i < count; i += 1) {
    const artifactId = `art-${label}-filler-${i}-${base}`;
    const principleId = newPrincipleId();
    // Phase 7.2 B1 (CodeRabbit): per-filler text — identical texts would be
    // collapsed by the ledger's exact-duplicate guard, leaving later fillers'
    // activations pointing at principles that never registered. The suffix
    // lengthens the text slightly; capacity assertions use budget classes,
    // not exact lengths.
    const text = `${'F'.repeat(textLength)} (${label}-filler-${i}-${base})`;
    seedLedgerPrinciple(principleId, text);
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text },
    });
    db.prepare(
      `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
       VALUES (?, ?, ?, 'prompt', 'prompt_activate', ?, ?, NULL, NULL)`,
    ).run(
      `act_prompt_${principleId}`,
      `${artifactId}::prompt`,
      artifactId,
      `ledger://${principleId}`,
      new Date(base - (count - i) * 60_000).toISOString(),
    );
  }
}

/** Emit a REAL injection event through the production runtime + EventLog writer. */
async function dispatchRuntimeInjection(
  modelContext?: { contextTokenBudget: number; contextWindowSource: 'model'; modelId: string },
): Promise<void> {
  const eventLog = new EventLog(path.join(tmpDir, '.state'));
  try {
    const runtime = createProductionHostRuntime({
      hostKind: 'openclaw',
      events: {
        recordRuntimeActivationsInjected: (data) => eventLog.recordRuntimeActivationsInjected(data),
        recordToolCall: () => { /* not under test */ },
      },
    });
    await runtime.dispatch({
      kind: 'before_prompt_build',
      context: { workspaceDir: tmpDir, sessionId: 'sess-approve-budget', ...(modelContext !== undefined ? { modelContext } : {}) },
      rawPayload: {},
      source: 'openclaw:user_prompt_submit',
    });
    eventLog.flush();
  } finally {
    eventLog.dispose();
  }
}

/** Direct JSONL fixture for shapes the live dispatch cannot produce (age). */
function appendRawInjectionEvent(ts: string, data: Record<string, unknown>): void {
  const logsDir = path.join(tmpDir, '.state', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const date = ts.slice(0, 10);
  fs.appendFileSync(
    path.join(logsDir, `events_${date}.jsonl`),
    JSON.stringify({
      ts,
      date,
      type: 'runtime_v2_prompt_activations_injected',
      category: 'injected',
      sessionId: 'sess-approve-budget',
      data: {
        sessionId: 'sess-approve-budget',
        workspaceDir: tmpDir,
        activationIds: [],
        artifactIds: [],
        principleIds: [],
        injectedCount: 0,
        injectedCharCount: 0,
        budget: 10_000,
        hostKind: 'openclaw',
        budgetPolicyVersion: 'model_aware_v3',
        ...data,
      },
    }) + '\n',
    'utf8',
  );
}

/** Approve a fresh prompt principle and return the post-commit warning, if any. */
async function approveFreshPromptPrinciple(label: string, text: string): Promise<string | undefined> {
  const base = Date.now();
  const principleId = newPrincipleId();
  const artifactId = `art-${label}-new-${base}`;
  const approvalId = `apr-${label}-new-${base}`;
  // Phase 7.2 B1: this workspace is SHARED across the describe's tests, and
  // the ledger now rejects exact-duplicate texts — so every fixture principle
  // must carry a per-call-distinct text (label + timestamp keep ledger and
  // artifact consistent while preserving the budget-relevant length class).
  const uniqueText = `${text} (${label}-${base})`;
  seedLedgerPrinciple(principleId, uniqueText);
  await seedPrincipleArtifact(artifactId, {
    sourcePrincipleId: principleId,
    contentJson: { principleId, text: uniqueText },
  });
  await seedPendingApproval(approvalId, artifactId, 'prompt');
  const res = await fetchJson(`/api/approvals/${approvalId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: `PRI-1017 warning basis: ${label}` }),
  });
  expect(res.status).toBe(200);
  const data = getDataObject(res.body);
  expect(getStringField(data, 'status')).toBe('approved');
  return getStringField(data, 'warning');
}

// ── Integration Tests ───────────────────────────────────────────────────────

describe('Governance Approve → Activation Cross-Table Consistency', () => {
  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gov-approve-act-'));
    const stateDir = path.join(tmpDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    // PD_PROMPT_CAPACITY_V1 R-B2: prompt-channel approvals now pass the
    // route-aware capacity precheck. This fixture workspace is operated by
    // OpenClaw (its forecasts and copy expectations are the legacy list
    // route), so persist that declaration exactly like a real host would —
    // explicit host facts, unchanged observable expectations.
    const declared = saveHostToolDeclaration(tmpDir, {
      version: 1,
      hostKind: 'openclaw',
      mappings: [{ rawToolName: 'bash', canonicalKind: 'execute' }],
      declaredAt: new Date().toISOString(),
    });
    if (!declared.ok) throw new Error(`host declaration save failed: ${declared.reason}`);

    sqliteConn = new SqliteConnection({ workspaceDir: tmpDir });

    // Create HTTP server routing to all 3 governance route handlers
    function asyncHandler(fn: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) {
      return (req: http.IncomingMessage, res: http.ServerResponse) => {
        fn(req, res).catch((err: unknown) => {
          if (!res.headersSent) {
            sendJson(res, 500, { success: false, error: err instanceof Error ? err.message : 'Internal error' });
          }
        });
      };
    }

    server = http.createServer((req, res) => {
      const urlPath = req.url?.split('?')[0] ?? '/';
      if (urlPath === '/api/approvals/grouped') {
        asyncHandler((rq, rs) => handleApprovalsGroupedRoute(rq, rs, tmpDir))(req, res);
        return;
      }
      if (urlPath.startsWith('/api/approvals')) {
        const subPath = urlPath.slice('/api/approvals'.length);
        asyncHandler((rq, rs) => handleApprovalsRoute(rq, rs, tmpDir, subPath))(req, res);
        return;
      }
      if (urlPath.startsWith('/api/activations')) {
        const subPath = urlPath.slice('/api/activations'.length);
        asyncHandler((rq, rs) => handleActivationsRoute(rq, rs, tmpDir, subPath))(req, res);
        return;
      }
      sendNotFound(res, 'Not found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  }, 30000);

  afterAll(async () => {
    disposeApprovalsModels();
    disposeApprovalsGroupedModels();
    disposeActivationsModels();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { sqliteConn.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // ── 1. Approve prompt channel → activation appears in GET /activations ───

  it('approve prompt channel writes activation, visible in GET /api/activations', async () => {
    const artifactId = `art-prompt-approve-${Date.now()}`;
    const approvalId = `apr-prompt-approve-${Date.now()}`;
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'Prompt activation test principle');
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'Prompt activation test principle' },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    // Approve
    const approveRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Cross-table consistency test' }),
    });
    expect(approveRes.status).toBe(200);
    const approveData = getDataObject(approveRes.body);
    expect(approveData).toBeDefined();
    expect(getStringField(approveData, 'status')).toBe('approved');

    // Verify activation object in approve response
    const activation = approveData?.activation;
    expect(isRecord(activation)).toBe(true);
    if (isRecord(activation)) {
      expect(getStringField(activation, 'decision')).toBe('activated');
    }

    // GET /api/activations — cross-table verification
    const activationsRes = await fetchJson('/api/activations');
    expect(activationsRes.status).toBe(200);
    const activationsData = getDataObject(activationsRes.body);
    expect(activationsData).toBeDefined();
    const activationsArr = activationsData?.activations;
    expect(Array.isArray(activationsArr)).toBe(true);
    if (Array.isArray(activationsArr)) {
      const found = activationsArr.find(
        (a) => isRecord(a) && getStringField(a, 'artifactId') === artifactId,
      );
      expect(found).withContext('Activation for approved artifact must appear in GET /activations').toBeDefined();
      if (isRecord(found)) {
        expect(getStringField(found, 'channel')).toBe('prompt');
        expect(getStringField(found, 'status')).toBe('active');
        // rc-6: lineage consistency — artifactId + channel must match the approval
        expect(getStringField(found, 'artifactId')).toBe(artifactId);
      }
    }
  });

  // ── 2. Approve → GET /api/approvals shows status='approved' ───────────

  it('approve updates approval status, visible in GET /api/approvals?status=approved', async () => {
    const artifactId = `art-status-check-${Date.now()}`;
    const approvalId = `apr-status-check-${Date.now()}`;
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId);
    await seedPrincipleArtifact(artifactId, { sourcePrincipleId: principleId, contentJson: { principleId, text: 'Status check principle' } });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    // Approve
    const approveRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Status check test' }),
    });
    expect(approveRes.status).toBe(200);

    // GET /api/approvals?status=approved
    const listRes = await fetchJson('/api/approvals?status=approved');
    expect(listRes.status).toBe(200);
    const listData = getDataObject(listRes.body);
    expect(listData).toBeDefined();
    const items = listData?.items;
    expect(Array.isArray(items)).toBe(true);
    if (Array.isArray(items)) {
      const found = items.find(
        (i) => isRecord(i) && getStringField(i, 'approvalId') === approvalId,
      );
      expect(found).withContext('Approved approval must appear in GET /approvals?status=approved').toBeDefined();
      if (isRecord(found)) {
        expect(getStringField(found, 'status')).toBe('approved');
      }
    }
  });

  // ── 3. Approve → GET /api/approvals/grouped shows group status='approved'

  it('approve updates grouped endpoint, group status becomes approved', async () => {
    const principleId = newPrincipleId();
    const artifactId = `art-grouped-${Date.now()}`;
    const approvalId = `apr-grouped-${Date.now()}`;
    // The grouped resolver now ledger-validates direct hits (PR #1789 review
    // contract) — register the principle so the group keeps its principleId
    // instead of degrading to `unlinked:<artifactId>`. The same entry satisfies
    // the I3 activation identity gate (UUID + ledger member).
    seedLedgerPrinciple(principleId, 'Grouped endpoint test principle');
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'Grouped endpoint test principle' },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    // Before approve: group should be 'pending'
    const beforeRes = await fetchJson('/api/approvals/grouped');
    expect(beforeRes.status).toBe(200);
    const beforeData = getDataObject(beforeRes.body);
    expect(beforeData).toBeDefined();
    const beforeGroups = beforeData?.groups;
    expect(Array.isArray(beforeGroups)).toBe(true);

    // Approve
    const approveRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Grouped test' }),
    });
    expect(approveRes.status).toBe(200);

    // After approve: group should be 'approved'
    const afterRes = await fetchJson('/api/approvals/grouped');
    expect(afterRes.status).toBe(200);
    const afterData = getDataObject(afterRes.body);
    expect(afterData).toBeDefined();
    const afterGroups = afterData?.groups;
    expect(Array.isArray(afterGroups)).toBe(true);
    if (Array.isArray(afterGroups)) {
      const group = afterGroups.find(
        (g) => isRecord(g) && getStringField(g, 'principleId') === principleId,
      );
      expect(group).withContext('Group for approved principle must exist').toBeDefined();
      if (isRecord(group)) {
        expect(getStringField(group, 'status')).toBe('approved');
      }
    }
  });

  // ── 4. Idempotent re-approve → second approve returns 409 conflict ────────

  it('re-approving an already-approved approval returns 409 conflict', async () => {
    const artifactId = `art-idempotent-${Date.now()}`;
    const approvalId = `apr-idempotent-${Date.now()}`;
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId);
    await seedPrincipleArtifact(artifactId, { sourcePrincipleId: principleId, contentJson: { principleId, text: 'Idempotency principle' } });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    // First approve succeeds
    const firstRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'First approve' }),
    });
    expect(firstRes.status).toBe(200);

    // Second approve → 409 conflict (already_decided)
    const secondRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Second approve' }),
    });
    expect(secondRes.status).toBe(409);
  });

  // ── 5. Approve then disable → GET activations shows 'deactivated' ───────

  it('approve then disable activation → status becomes deactivated in GET /activations', async () => {
    const artifactId = `art-disable-${Date.now()}`;
    const approvalId = `apr-disable-${Date.now()}`;
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId);
    await seedPrincipleArtifact(artifactId, { sourcePrincipleId: principleId, contentJson: { principleId, text: 'Disable test principle' } });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    // Approve
    const approveRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Disable test' }),
    });
    expect(approveRes.status).toBe(200);

    // Find the activation ID from GET /activations
    const listRes = await fetchJson('/api/activations');
    expect(listRes.status).toBe(200);
    const listData = getDataObject(listRes.body);
    const activations = listData?.activations;
    expect(Array.isArray(activations)).toBe(true);
    let activationId: string | undefined;
    if (Array.isArray(activations)) {
      const found = activations.find(
        (a) => isRecord(a) && getStringField(a, 'artifactId') === artifactId,
      );
      if (isRecord(found)) {
        activationId = getStringField(found, 'activationId');
      }
    }
    expect(activationId).withContext('Must find activation ID to disable').toBeDefined();

    // Disable the activation
    const disableRes = await fetchJson(`/api/activations/${activationId}/disable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmed: true }),
    });
    expect(disableRes.status).toBe(200);

    // Verify status is now 'deactivated'
    const afterRes = await fetchJson('/api/activations');
    expect(afterRes.status).toBe(200);
    const afterData = getDataObject(afterRes.body);
    const afterActivations = afterData?.activations;
    expect(Array.isArray(afterActivations)).toBe(true);
    if (Array.isArray(afterActivations)) {
      const found = afterActivations.find(
        (a) => isRecord(a) && getStringField(a, 'artifactId') === artifactId,
      );
      expect(found).toBeDefined();
      if (isRecord(found)) {
        expect(getStringField(found, 'status')).toBe('deactivated');
      }
    }
  });

  // ── 6. rc-6: artifactId + channel consistency across all 3 endpoints ─────

  it('artifactId + channel are consistent across approvals, activations, and grouped', async () => {
    const principleId = newPrincipleId();
    const artifactId = `art-consistency-${Date.now()}`;
    const approvalId = `apr-consistency-${Date.now()}`;
    seedLedgerPrinciple(principleId, 'Consistency test');
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'Consistency test' },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    // Approve
    const approveRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Consistency test' }),
    });
    expect(approveRes.status).toBe(200);

    // Verify across all 3 endpoints
    const [approvalsRes, activationsRes, groupedRes] = await Promise.all([
      fetchJson(`/api/approvals?status=approved`),
      fetchJson('/api/activations'),
      fetchJson('/api/approvals/grouped'),
    ]);

    // Approvals: artifactId + channel
    const approvalsData = getDataObject(approvalsRes.body);
    const approvalsItems = approvalsData?.items;
    expect(Array.isArray(approvalsItems)).toBe(true);
    if (Array.isArray(approvalsItems)) {
      const apv = approvalsItems.find(
        (i) => isRecord(i) && getStringField(i, 'approvalId') === approvalId,
      );
      if (isRecord(apv)) {
        expect(getStringField(apv, 'artifactId')).toBe(artifactId);
        expect(getStringField(apv, 'channel')).toBe('prompt');
      }
    }

    // Activations: artifactId + channel
    const activationsData = getDataObject(activationsRes.body);
    const activationsArr = activationsData?.activations;
    expect(Array.isArray(activationsArr)).toBe(true);
    if (Array.isArray(activationsArr)) {
      const act = activationsArr.find(
        (a) => isRecord(a) && getStringField(a, 'artifactId') === artifactId,
      );
      if (isRecord(act)) {
        expect(getStringField(act, 'artifactId')).toBe(artifactId);
        expect(getStringField(act, 'channel')).toBe('prompt');
      }
    }

    // Grouped: principleId matches
    const groupedData = getDataObject(groupedRes.body);
    const groups = groupedData?.groups;
    expect(Array.isArray(groups)).toBe(true);
    if (Array.isArray(groups)) {
      const grp = groups.find(
        (g) => isRecord(g) && getStringField(g, 'principleId') === principleId,
      );
      if (isRecord(grp)) {
        expect(getStringField(grp, 'status')).toBe('approved');
      }
    }
  });

  // ── 7. Bug-O L3b: approve upgrades ledger principle 'candidate' -> 'active'

  it('approve upgrades the linked ledger principle from candidate to active (Bug-O L3b)', async () => {
    // The principle ID on the artifact MUST match the ledger principle id
    // — that is how ApprovalsConsoleModel.upgradeLedgerPrinciple resolves the
    // link via extractPrincipleId (column → contentJson fallback). Ledger ids
    // are UUIDs, which also satisfies the I3 activation identity gate.
    const principleId = newPrincipleId();
    const artifactId = `art-ledger-upgrade-${Date.now()}`;
    const approvalId = `apr-ledger-upgrade-${Date.now()}`;

    // Seed the ledger with a candidate principle before approving.
    // stateDir matches what ApprovalsConsoleModel uses:
    //   path.join(workspaceDir, '.state')  (see test-utils.ts createTestWorkspace)
    const stateDir = path.join(tmpDir, '.state');
    const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir });
    const probationEntry: LedgerPrincipleEntry = {
      id: principleId,
      title: `Ledger upgrade test principle ${principleId}`,
      text: 'Owner-approved behavior — must transition to active after approve.',
      triggerPattern: 'before_tool_call',
      action: 'inject review note',
      status: 'probation',
      evaluability: 'weak_heuristic',
      sourceRef: `candidate://candidate-${principleId}`,
      createdAt: new Date().toISOString(),
    };
    ledgerAdapter.writeProbationEntry(probationEntry);

    // Sanity check: ledger principle is a candidate before approve.
    const ledgerBefore = loadLedger(stateDir);
    expect(ledgerBefore.tree.principles[principleId]).toBeDefined();
    expect(ledgerBefore.tree.principles[principleId]?.status).toBe('candidate');

    // Seed artifact + pending approval pointing at the same principleId.
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'Ledger upgrade test principle' },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    // Approve — this must trigger the ledger upgrade via
    // ApprovalsConsoleModel.upgradeLedgerPrinciple (Bug-O L3b).
    const approveRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Ledger upgrade test' }),
    });
    expect(approveRes.status).toBe(200);

    // Verify the activation succeeded (no warning indicates ledger upgrade OK).
    const approveData = getDataObject(approveRes.body);
    expect(approveData).toBeDefined();
    expect(getStringField(approveData, 'status')).toBe('approved');
    const activation = approveData?.activation;
    expect(isRecord(activation)).toBe(true);
    if (isRecord(activation)) {
      expect(getStringField(activation, 'decision')).toBe('activated');
    }
    // No warning expected — the ledger upgrade should succeed silently.
    const warning = getStringField(approveData, 'warning');
    expect(warning).withContext(`Unexpected ledger warning: ${warning ?? '<none>'}`).toBeUndefined();

    // Cross-table verification: ledger principle status must now be 'active'.
    const ledgerAfter = loadLedger(stateDir);
    const stored = ledgerAfter.tree.principles[principleId];
    expect(stored).withContext('Ledger principle must still exist after approve').toBeDefined();
    expect(stored?.status).toBe('active');
    // updatedAt must be refreshed by activatePrinciple, not stay at the
    // original probation timestamp (rc-7 loop-state freshness).
    expect(stored?.updatedAt).not.toBe(probationEntry.createdAt);
  });

  // ── 8. I3 upgrade: an artifact whose stamped principle is NOT in the ledger
  //        is refused BEFORE the activation commit (fail-closed). Previously
  //        the activation was committed and only the ledger upgrade was
  //        skipped — that post-commit resolution is now the pre-commit gate.

  it('approve refuses (no activation) when the stamped principle is not a ledger member', async () => {
    // Artifact points at a UUID principleId that does NOT exist in the ledger.
    // UUID shape alone never proves membership: the identity gate runs BEFORE
    // the activation commit, so no untraceable activation fact is written.
    const principleId = newPrincipleId();
    const artifactId = `art-ledger-missing-${Date.now()}`;
    const approvalId = `apr-ledger-missing-${Date.now()}`;

    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'Principle with no ledger entry' },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    const approveRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Missing ledger test' }),
    });
    // The pre-commit identity gate refuses: the activation can never be traced
    // to an owner-approved ledger principle, so the approval must not produce
    // an activation fact. Since the approval precheck now resolves the same
    // ledger authority BEFORE writing, the refusal is a 422 (not a post-write
    // 500) and the approval stays pending.
    expect(approveRes.status).toBe(422);
    expect(JSON.stringify(approveRes.body)).toContain('principle_not_in_ledger');

    const detailRes = await fetchJson(`/api/approvals/${approvalId}`);
    expect(getStringField(getDataObject(detailRes.body), 'status')).toBe('pending');

    // Cross-table verification: no activation row exists for this artifact.
    const listRes = await fetchJson('/api/activations');
    expect(listRes.status).toBe(200);
    const listData = getDataObject(listRes.body);
    const activations = listData?.activations;
    if (Array.isArray(activations)) {
      const found = activations.find(
        (a) => isRecord(a) && getStringField(a, 'artifactId') === artifactId,
      );
      expect(found).withContext('No activation may exist for a non-ledger principle').toBeUndefined();
    }
  });

  // ── 9. PRI-890 (PRI-768 v6-02): prompt injection budget exclusion is
  //        surfaced as a non-fatal warning, never silently swallowed.

  it('approve warns when the prompt injection budget is saturated (PRI-890, rc-9)', async () => {
    // Pin the empty-basis fallback (4000c) so a leftover runtime observation
    // from an earlier test cannot widen the window and mask saturation.
    deactivateActivePromptActivations();
    clearRuntimeBudgetLogs();
    ensureDefaultConfig();
    // Saturate the 10000c baseline budget: 30 fillers × ~360c > 10000c.
    const fillerText = 'F'.repeat(320);
    const db = sqliteConn.getDb();
    const base = Date.now();
    for (let i = 0; i < 32; i += 1) {
      const artifactId = `art-budget-filler-${i}-${base}`;
      const principleId = newPrincipleId();
      seedLedgerPrinciple(principleId, fillerText);
      await seedPrincipleArtifact(artifactId, {
        sourcePrincipleId: principleId,
        contentJson: { principleId, text: fillerText },
      });
      db.prepare(
        `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
         VALUES (?, ?, ?, 'prompt', 'prompt_activate', ?, ?, NULL, NULL)`,
      ).run(
        `act_prompt_${principleId}`,
        `${artifactId}::prompt`,
        artifactId,
        `ledger://${principleId}`,
        new Date(base - (i + 1) * 60_000).toISOString(),
      );
    }

    // Approve a NEW prompt principle — it lands after the fillers in FIFO
    // order and must be reported as budget-excluded.
    const newPromptPrincipleId = newPrincipleId();
    const newArtifactId = `art-budget-new-${base}`;
    const newApprovalId = `apr-budget-new-${base}`;
    seedLedgerPrinciple(newPromptPrincipleId, 'N'.repeat(220));
    await seedPrincipleArtifact(newArtifactId, {
      sourcePrincipleId: newPromptPrincipleId,
      contentJson: { principleId: newPromptPrincipleId, text: 'N'.repeat(220) },
    });
    await seedPendingApproval(newApprovalId, newArtifactId, 'prompt');

    const approveRes = await fetchJson(`/api/approvals/${newApprovalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'PRI-890 budget saturation test' }),
    });
    expect(approveRes.status).toBe(200);

    const approveData = getDataObject(approveRes.body);
    expect(approveData).toBeDefined();
    expect(getStringField(approveData, 'status')).toBe('approved');
    const activation = approveData?.activation;
    expect(isRecord(activation)).toBe(true);
    if (isRecord(activation)) {
      // The activation is committed — exclusion is a warning, not a failure.
      expect(getStringField(activation, 'decision')).toBe('activated');
    }

    const warning = getStringField(approveData, 'warning');
    expect(warning).withContext('Budget exclusion must surface a warning').toBeDefined();
    // PR-1894: the live plugin-local route ROTATES, so a fresh activation that
    // FIFO would drop is queued, not starved. The old assertion expected
    // `injection_budget_excluded` + "deactivate older principles", which is
    // exactly the falsehood this fix removes.
    expect(warning).toContain('injection_budget_queued');
    expect(warning).toContain('nextAction=');
    expect(warning).toContain('deactivating older principles is NOT required');
  });

  // PRI-1137 final review P1-4: with SEVERAL hosts bound the workspace has no
  // single rotation authority, so the post-approval warning must NOT flatten
  // the aggregate into "all hosts are FIFO" (the pre-fix boolean behaviour).
  // It must report the per-host judgments instead — OpenClaw queues behind
  // fair rotation, Codex stays FIFO — and never claim a permanent queue.
  it('approve on a multi-host workspace reports per-host rotation judgments, not a FIFO starvation claim', async () => {
    deactivateActivePromptActivations();
    ensureDefaultConfig();
    const declarationPath = path.join(tmpDir, '.pd', 'host-tool-semantics', 'codex.json');
    const saved = saveHostToolDeclaration(tmpDir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'shell', canonicalKind: 'execute' }],
      declaredAt: new Date().toISOString(),
    });
    expect(saved.ok).toBe(true);
    try {
      await seedActivePromptFillers('multirot', 40, 320);
      const warning = await approveFreshPromptPrinciple('multirot', 'N'.repeat(320));
      expect(warning).withContext('saturated multi-host workspace must surface a warning').toBeDefined();
      expect(warning).toContain('injection_budget_rotation_unknown');
      expect(warning).toContain('binds no single host');
      // Per-host judgments, each under its own budget basis:
      expect(warning).toContain('openclaw=queued behind fair_rotation_v1');
      expect(warning).toContain('codex=FIFO by activated_at');
      // The flattened starvation claim is exactly what must be gone.
      expect(warning).not.toContain('injection_budget_excluded');
    } finally {
      // Restore the openclaw-only workspace the other tests in this file assume.
      fs.rmSync(declarationPath, { force: true });
    }
  });

  // PRI-1017 review finding P2-1: the post-approval warning is the THIRD
  // console surface changed by this PR and previously had no test that wrote a
  // runtime budget observation. These tests drive the real approve route (real
  // SQLite + real EventLog) across all four budget bases.

  it('approve warning runs under the observed 256K → 12800 budget and names its basis + observation time', async () => {
    deactivateActivePromptActivations();
    clearRuntimeBudgetLogs();
    ensureDefaultConfig();
    await seedActivePromptFillers('obs12800', 45, 320);
    await dispatchRuntimeInjection({ contextTokenBudget: 256_000, contextWindowSource: 'model', modelId: 'claude-sonnet-4-5' });

    const warning = await approveFreshPromptPrinciple('obs12800', 'N'.repeat(320));
    expect(warning).withContext('observed-budget exclusion must surface a warning').toBeDefined();
    expect(warning).toContain('(12800c');
    expect(warning).toContain('budget basis=runtime_observation (openclaw, observed at ');
    expect(warning).toContain('injection_budget_queued');
    clearRuntimeBudgetLogs();
  });

  it('approve warning runs under a usable runtime FALLBACK observation (10000) and carries the runtime reason', async () => {
    deactivateActivePromptActivations();
    clearRuntimeBudgetLogs();
    ensureDefaultConfig();
    await seedActivePromptFillers('obsfallback', 35, 320);
    await dispatchRuntimeInjection();

    const warning = await approveFreshPromptPrinciple('obsfallback', 'N'.repeat(320));
    expect(warning).toBeDefined();
    expect(warning).toContain('(10000c');
    expect(warning).toContain('budget basis=runtime_observation_fallback (openclaw, runtime reason=host_capacity_absent, observed at ');
    clearRuntimeBudgetLogs();
  });

  it('a stale observation is never presented as current: approve warning falls back to 10000 and says so', async () => {
    deactivateActivePromptActivations();
    clearRuntimeBudgetLogs();
    ensureDefaultConfig();
    await seedActivePromptFillers('obsstale', 35, 320);
    appendRawInjectionEvent(new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(), {
      budget: 12_800,
      budgetCapacitySource: 'host_effective_window',
      budgetCapacityStatus: 'confirmed',
      budgetContextWindowTokens: 256_000,
    });

    const warning = await approveFreshPromptPrinciple('obsstale', 'N'.repeat(320));
    expect(warning).toBeDefined();
    expect(warning).toContain('(10000c');
    expect(warning).toContain('budget basis=fixed_fallback (the runtime budget observation for openclaw is stale');
    clearRuntimeBudgetLogs();
  });

  it('with no observation at all the warning names the fixed fallback instead of staying silent', async () => {
    deactivateActivePromptActivations();
    clearRuntimeBudgetLogs();
    ensureDefaultConfig();
    await seedActivePromptFillers('obsnone', 35, 320);

    const warning = await approveFreshPromptPrinciple('obsnone', 'N'.repeat(320));
    expect(warning).toBeDefined();
    expect(warning).toContain('(10000c');
    expect(warning).toContain('budget basis=fixed_fallback (no runtime budget observation for openclaw)');
  });

  // PRI-1017 review finding P2-3: on an UNCONFIRMED route every per-host
  // forecast must carry ITS OWN budget basis — one host's confirmed observation
  // is never another host's confirmation, and a fallback must not read as a
  // measurement.
  //
  // Reachability, proven from the source rather than assumed: the real HTTP
  // approve route runs `precheckPromptCapacity` BEFORE any governance write
  // (PD_PROMPT_CAPACITY_V1 AC-07), and an unconfirmed route is refused there
  // (`category: 'route_unconfirmed'`), so the post-approval
  // `injection_capacity_unconfirmed` warning only fires in a route-flip race
  // between the precheck and the post-activation forecast. Testing it by
  // forcing that state would mean weakening the capacity gate, so these two
  // tests pin what production actually offers for the same mixed-observation
  // workspace: (1) the same-basis payload on the real grouped HTTP route, and
  // (2) the refuse-before-write behavior of the real approve HTTP route, which
  // must not be talked out of it by a fresh 256K observation — an observation
  // is budget evidence, never route evidence.
  it('one shared route with mixed budget bases: the grouped HTTP route gives every host its own budget provenance', async () => {
    clearRuntimeBudgetLogs();
    ensureDefaultConfig();

    // A second real host shares this workspace. PRI-1137 unified every host
    // onto ONE shared route, so the route is CONFIRMED even though budget
    // bases differ per host: each host's own observation is still its own
    // fact (host attribution survives the route unification).
    const declarationPath = path.join(tmpDir, '.pd', 'host-tool-semantics', 'codex.json');
    const saved = saveHostToolDeclaration(tmpDir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'shell', canonicalKind: 'execute' }],
      declaredAt: new Date().toISOString(),
    });
    expect(saved.ok).toBe(true);

    try {
      // openclaw: real production dispatch under a trusted 256K window.
      await dispatchRuntimeInjection({ contextTokenBudget: 256_000, contextWindowSource: 'model', modelId: 'claude-sonnet-4-5' });
      // codex: a usable observation that is itself the runtime's honest fallback.
      appendRawInjectionEvent(new Date().toISOString(), {
        hostKind: 'codex',
        budget: 10_000,
        budgetCapacitySource: 'legacy_fallback',
        budgetCapacityStatus: 'unknown',
        budgetFallbackReason: 'host_capacity_absent',
      });
      // workbuddy: only a 48h-old observation exists, so it must not be used.
      appendRawInjectionEvent(new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(), {
        hostKind: 'workbuddy',
        budget: 12_800,
        budgetCapacitySource: 'host_effective_window',
        budgetCapacityStatus: 'confirmed',
        budgetContextWindowTokens: 256_000,
      });

      const { status, body } = await fetchJson('/api/approvals/grouped');
      expect(status).toBe(200);
      const promptInjection = getDataObject(body)?.['promptInjection'];
      expect(isRecord(promptInjection)).toBe(true);
      expect(promptInjection!['capacityStatus']).toBe('confirmed');
      expect(promptInjection!['route']).toBe('shared_render');
      const perHost = promptInjection!['perHost'];
      expect(Array.isArray(perHost)).toBe(true);
      for (const entry of (perHost as unknown[]).filter(isRecord)) {
        expect(entry['route']).toBe('shared_render');
      }
      const byHost = new Map<string, Record<string, unknown>>((perHost as unknown[])
        .filter(isRecord)
        .map((entry) => [getStringField(entry, 'hostKind') ?? '', entry]));

      const openclaw = byHost.get('openclaw');
      expect(openclaw?.['budget']).toBe(12_800);
      expect(typeof openclaw?.['budgetObservedAt']).toBe('string');
      expect(openclaw?.['budgetFallbackReason']).toBeUndefined();

      const codex = byHost.get('codex');
      expect(codex?.['budget']).toBe(10_000);
      expect(codex?.['budgetCapacitySource']).toBe('legacy_fallback');
      expect(codex?.['budgetFallbackReason']).toBe('host_capacity_absent');
      expect(typeof codex?.['budgetObservedAt']).toBe('string');

      const workbuddy = byHost.get('workbuddy');
      expect(workbuddy?.['budget']).toBe(10_000);
      expect(workbuddy?.['budgetFallbackReason']).toBe('runtime_budget_observation_stale');
      expect(workbuddy?.['budgetObservedAt']).toBeUndefined();
    } finally {
      // Restore the single-host workspace so later tests keep the confirmed route.
      fs.rmSync(declarationPath, { force: true });
      clearRuntimeBudgetLogs();
    }
  });

  it('mixed observations under ONE shared route: the approve proceeds (an observation still never borrows another host’s window)', async () => {
    deactivateActivePromptActivations();
    clearRuntimeBudgetLogs();
    ensureDefaultConfig();

    const declarationPath = path.join(tmpDir, '.pd', 'host-tool-semantics', 'codex.json');
    const saved = saveHostToolDeclaration(tmpDir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'shell', canonicalKind: 'execute' }],
      declaredAt: new Date().toISOString(),
    });
    expect(saved.ok).toBe(true);

    const base = Date.now();
    const principleId = newPrincipleId();
    const artifactId = `art-mixed-unconf-${base}`;
    const approvalId = `apr-mixed-unconf-${base}`;
    seedLedgerPrinciple(principleId, 'mixed observation unconfirmed route principle');
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'mixed observation unconfirmed route principle' },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    try {
      await dispatchRuntimeInjection({ contextTokenBudget: 256_000, contextWindowSource: 'model', modelId: 'claude-sonnet-4-5' });
      appendRawInjectionEvent(new Date().toISOString(), {
        hostKind: 'codex',
        budget: 4000,
        budgetCapacitySource: 'legacy_fallback',
        budgetCapacityStatus: 'unknown',
        budgetFallbackReason: 'host_capacity_absent',
      });

      const res = await fetchJson(`/api/approvals/${approvalId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'PRI-1017 P2-3 mixed observations' }),
      });
      expect(res.status).toBe(200);
      const body = getDataObject(res.body);
      expect(body).toBeDefined();
      expect(getStringField(body, 'status')).toBe('approved');
      const activation = body?.activation;
      expect(isRecord(activation)).toBe(true);
      if (isRecord(activation)) {
        expect(getStringField(activation, 'decision')).toBe('activated');
      }

      // The single shared route is confirmed without borrowing the 256K
      // observation for codex/openclaw: a fresh observation is budget
      // evidence, never route evidence.
      const grouped = await fetchJson('/api/approvals/grouped');
      const promptInjection = getDataObject(grouped.body)?.['promptInjection'];
      expect(isRecord(promptInjection)).toBe(true);
      expect(promptInjection!['capacityStatus']).toBe('confirmed');

      // The governance write happened — the retired route refusal must not
      // linger on a workspace whose hosts now share one route.
      const detail = await fetchJson(`/api/approvals/${approvalId}`);
      expect(getStringField(getDataObject(detail.body), 'status')).toBe('approved');
    } finally {
      fs.rmSync(declarationPath, { force: true });
      clearRuntimeBudgetLogs();
    }
  });

  // PRI-1137: the only production route left is the shared renderer. OpenClaw
  // supplies a trusted round key, so an out-of-window activation is genuinely
  // QUEUED (fair rotation), never mislabeled as permanent starvation. Codex /
  // WorkBuddy have no round authority and report the same queue honestly.
  it('approve reports a queued (fair rotation) explanation when the OpenClaw production route rotates', async () => {
    {
      // Saturate the shared renderer: 4 long principles exceed the 10000c cap.
      const db = sqliteConn.getDb();
      const base = Date.now();
      for (let i = 0; i < 4; i += 1) {
        const fillerArtifact = `art-starve-filler-${i}-${base}`;
        const fillerPrinciple = newPrincipleId();
        seedLedgerPrinciple(fillerPrinciple, 'F'.repeat(2500));
        await seedPrincipleArtifact(fillerArtifact, {
          sourcePrincipleId: fillerPrinciple,
          contentJson: { principleId: fillerPrinciple, text: 'F'.repeat(2500) },
        });
        db.prepare(
          `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
           VALUES (?, ?, ?, 'prompt', 'prompt_activate', ?, ?, NULL, NULL)`,
        ).run(
          `act_prompt_${fillerPrinciple}`,
          `${fillerArtifact}::prompt`,
          fillerArtifact,
          `ledger://${fillerPrinciple}`,
          new Date(base - (3 - i) * 60_000).toISOString(),
        );
      }

      const starvePrinciple = newPrincipleId();
      const starveArtifact = `art-starve-new-${base}`;
      const starveApproval = `apr-starve-new-${base}`;
      seedLedgerPrinciple(starvePrinciple, 'S'.repeat(900));
      await seedPrincipleArtifact(starveArtifact, {
        sourcePrincipleId: starvePrinciple,
        contentJson: { principleId: starvePrinciple, text: 'S'.repeat(900) },
      });
      await seedPendingApproval(starveApproval, starveArtifact, 'prompt');

      const res = await fetchJson(`/api/approvals/${starveApproval}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'PR-1894 non-rotating route starvation' }),
      });
      expect(res.status).toBe(200);

      const warning = getStringField(getDataObject(res.body), 'warning');
      expect(warning).toBeDefined();
      // OpenClaw's production route rotates (trusted round key), so the
      // honest report is the QUEUED promise — never permanent starvation.
      expect(warning).toContain('injection_budget_queued');
      expect(warning).not.toContain('injection_budget_excluded');
      expect(warning).toContain('fair_rotation_v1');
      expect(warning).toContain('nextAction=');
    }
  });

  // PR-1894 review fix: on a ROTATING route the starvation branch must not
  // label the forecast's own legacy-FIFO policy as "the production selection
  // policy" — production runs fair rotation there. The console holds no round
  // key, so selectionPolicy is legacy_fifo_prefix_v1 while production rotates;
  // rendering that value as the production policy reintroduces the exact lie
  // this PR removes.
  //
  // PD_PROMPT_CAPACITY_V1 R-B2 supersedes the old expectation: an oversized
  // candidate can no longer be APPROVED at all (the pre-write gate refuses
  // with the reason + modification entry), so the post-commit starvation
  // warning for a just-approved oversized entry is unreachable by design.
  // The test now locks the stronger contract: the refusal itself.
  // PR-1894's FIFO-labeling invariant, restated for the new contract: an
  // OVERSIZED candidate can no longer be approved at all (pre-write 422), so
  // the old post-commit starvation warning is unreachable. The queued-path
  // policy wording (fair rotation, never legacy FIFO) is asserted on AC-09.
  it('approve refuses an oversized candidate pre-write on a rotating route (no activation, no FIFO-labeled warning possible)', async () => {
    // Fresh workspace: only oversized entries, so the new activation is
    // unreachable and the starvation branch would have been taken with productionRotation=rotates.
    sqliteConn.getDb()
      .prepare("UPDATE activations SET deactivated_at = ? WHERE channel = 'prompt' AND deactivated_at IS NULL")
      .run(new Date().toISOString());
    const db = sqliteConn.getDb();
    const base = Date.now();
    // Phase 7.2 B1: distinct oversized texts per fixture — the ledger's
    // exact-duplicate guard would otherwise collapse the fillers and the new
    // candidate onto one principle.
    const hugeText = (tag: string): string => `${'H'.repeat(34000)} (${tag})`;
    for (let i = 0; i < 2; i += 1) {
      const artifactId = `art-oversize-filler-${i}-${base}`;
      const principleId = newPrincipleId();
      const fillerText = hugeText(`filler-${i}-${base}`);
      seedLedgerPrinciple(principleId, fillerText);
      await seedPrincipleArtifact(artifactId, {
        sourcePrincipleId: principleId,
        contentJson: { principleId, text: fillerText },
      });
      db.prepare(
        `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
         VALUES (?, ?, ?, 'prompt', 'prompt_activate', ?, ?, NULL, NULL)`,
      ).run(
        `act_prompt_${principleId}`,
        `${artifactId}::prompt`,
        artifactId,
        `ledger://${principleId}`,
        new Date(base - (2 - i) * 60_000).toISOString(),
      );
    }

    const newPrinciple = newPrincipleId();
    const newArtifact = `art-oversize-new-${base}`;
    const newApproval = `apr-oversize-new-${base}`;
    const newText = hugeText(`new-${base}`);
    seedLedgerPrinciple(newPrinciple, newText);
    await seedPrincipleArtifact(newArtifact, {
      sourcePrincipleId: newPrinciple,
      contentJson: { principleId: newPrinciple, text: newText },
    });
    await seedPendingApproval(newApproval, newArtifact, 'prompt');

    const res = await fetchJson(`/api/approvals/${newApproval}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'oversized on rotating route is refused pre-write' }),
    });
    // R-B2: the oversized candidate is refused BEFORE any governance write —
    // no activation exists, so no starvation warning (FIFO-labeled or
    // otherwise) can be produced for it.
    expect(res.status).toBe(422);
    const body = res.body as { error?: string; message?: string };
    expect(body.error).toBe('prompt_capacity_refused');
    expect(typeof body.message === 'string' && body.message.includes('single_item_exceeds_budget')).toBe(true);
    const activationRow = db
      .prepare('SELECT COUNT(*) AS n FROM activations WHERE artifact_id = ?')
      .get(newArtifact) as { n: number };
    expect(activationRow.n).toBe(0);
  });

  it('approve stays warning-free for a prompt activation when the budget has room (PRI-890 positive path)', async () => {
    // Fixture reset: earlier tests in this file (notably the saturation test)
    // left prompt activations behind. Deactivate them all so this test
    // deterministically starts with a budget that has room, then assert the
    // spec's positive path: 预算有位 → included (no warning).
    sqliteConn.getDb()
      .prepare("UPDATE activations SET deactivated_at = ? WHERE channel = 'prompt' AND deactivated_at IS NULL")
      .run(new Date().toISOString());
    const base = Date.now();
    const artifactId = `art-budget-headroom-${base}`;
    const approvalId = `apr-budget-headroom-${base}`;
    const headroomPrincipleId = newPrincipleId();
    seedLedgerPrinciple(headroomPrincipleId, 'Headroom positive-path principle');
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: headroomPrincipleId,
      contentJson: { principleId: headroomPrincipleId, text: 'Headroom positive-path principle' },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    const approveRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'PRI-890 headroom positive path' }),
    });
    expect(approveRes.status).toBe(200);
    const approveData = getDataObject(approveRes.body);
    const activation = approveData?.activation;
    expect(isRecord(activation)).toBe(true);
    if (isRecord(activation)) {
      expect(getStringField(activation, 'decision')).toBe('activated');
    }
    // The INJECTION warning must be absent on the positive path. Other
    // non-fatal warnings are orthogonal to PRI-890 and may legitimately appear.
    const warning = getStringField(approveData, 'warning') ?? '';
    expect(warning).not.toContain('injection_budget_excluded');
    expect(warning).not.toContain('injection_excluded_non_budget');
    expect(warning).not.toContain('injection_budget_check_failed');
  });

  it('defer_archive approvals never ride the prompt budget check (PRI-890 channel guard)', async () => {
    // Channel-guard control: defer_archive does not ride the prompt injection
    // surface, so the injection-specific codes must never appear regardless
    // of budget state.
    const base = Date.now();
    const artifactId = `art-budget-defer-${base}`;
    const approvalId = `apr-budget-defer-${base}`;
    const deferPrincipleId = newPrincipleId();
    seedLedgerPrinciple(deferPrincipleId, 'Defer archive control principle');
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: deferPrincipleId,
      contentJson: { principleId: deferPrincipleId, text: 'Defer archive control principle' },
    });
    await seedPendingApproval(approvalId, artifactId, 'defer_archive');

    const approveRes = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'PRI-890 defer control' }),
    });
    expect(approveRes.status).toBe(200);
    const approveData = getDataObject(approveRes.body);
    const activation = approveData?.activation;
    expect(isRecord(activation)).toBe(true);
    if (isRecord(activation)) {
      expect(getStringField(activation, 'decision')).toBe('activated');
    }
    // (injection-specific codes must be absent rather than warning === undefined.)
    const warning = getStringField(approveData, 'warning') ?? '';
    expect(warning).not.toContain('injection_budget_excluded');
    expect(warning).not.toContain('injection_excluded_non_budget');
  });

  // ── PD_PROMPT_CAPACITY_V1 B1: 写入前容量预检（R-B2 / AC-07 / AC-08 / AC-09）──

  it('AC-07: approving an undeliverable prompt principle is refused BEFORE any write (422, approval stays pending, no activation, ledger stays candidate)', async () => {
    const base = Date.now();
    const artifactId = `art-oversized-${base}`;
    const approvalId = `apr-oversized-${base}`;
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'O'.repeat(34000));
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'O'.repeat(34000) },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    const res = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'undeliverable single item' }),
    });
    expect(res.status).toBe(422);
    const body = res.body as { error?: string; message?: string; nextAction?: unknown };
    expect(body.error).toBe('prompt_capacity_refused');
    expect(typeof body.message === 'string' && body.message.includes('single_item_exceeds_budget')).toBe(true);

    // 无非法写入：审批仍 pending、无激活行、账本仍是 candidate。
    const detail = await fetchJson(`/api/approvals/${approvalId}`);
    const detailStatus = getStringField(getDataObject(detail.body), 'status');
    expect(detailStatus).toBe('pending');
    const activationRow = sqliteConn.getDb()
      .prepare('SELECT COUNT(*) AS n FROM activations WHERE artifact_id = ?')
      .get(artifactId) as { n: number };
    expect(activationRow.n).toBe(0);
    const ledgerEntry = loadLedger(path.join(tmpDir, '.state')).tree.principles[principleId];
    // writeProbationEntry normalizes to 'candidate' — 未升级为 active 即为未发生账本写入。
    expect(ledgerEntry?.status).toBe('candidate');
  });

  it('AC-08: the submit-time precheck re-reads the artifact — a longer statement edited after the preview refuses the write', async () => {
    const base = Date.now();
    const artifactId = `art-preview-drift-${base}`;
    const approvalId = `apr-preview-drift-${base}`;
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'short text');
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'short text' },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    // 预览：分组接口此时判定可装入（fitsPromptBudget=true，随后的断言只在
    // 预检行为上，不依赖该字段的展示）。
    const groupedPreview = await fetchJson('/api/approvals/grouped');
    expect(groupedPreview.status).toBe(200);

    // 提交前工件被改长（模拟 Owner 在别处编辑/新版本就位）。
    const store = new SqlitePIArtifactStore(sqliteConn);
    await store.upsertArtifact({
      artifactId,
      artifactKind: 'principle',
      sourceTaskId: `task-${artifactId}`,
      sourcePrincipleId: principleId,
      sourceRuleId: undefined,
      lineageArtifactIds: [],
      validationStatus: 'validated',
      contentJson: JSON.stringify({ principleId, text: 'L'.repeat(34000) }),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const res = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'stale preview' }),
    });
    // 提交按新事实预检——旧预览不放行。
    expect(res.status).toBe(422);
    expect((res.body as { error?: string }).error).toBe('prompt_capacity_refused');
  });

  it('AC-07: unknown host attribution no longer refuses the approval — ONE shared route is confirmed without inventing a host', async () => {
    const base = Date.now();
    const artifactId = `art-unconfirmed-${base}`;
    const approvalId = `apr-unconfirmed-${base}`;
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'unconfirmed route principle');
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'unconfirmed route principle' },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    const declarationPath = path.join(tmpDir, '.pd', 'host-tool-semantics', 'openclaw.json');
    // CodeQL file-system-race: no existsSync probe — try/catch the read.
    let declarationBackup: string | null = null;
    try { declarationBackup = fs.readFileSync(declarationPath, 'utf8'); } catch { /* absent */ }
    fs.rmSync(declarationPath, { force: true });
    try {
      const res = await fetchJson(`/api/approvals/${approvalId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'no host facts' }),
      });
      expect(res.status).toBe(200);
      const body = getDataObject(res.body);
      expect(getStringField(body, 'status')).toBe('approved');
      const activation = body?.activation;
      expect(isRecord(activation)).toBe(true);
      if (isRecord(activation)) {
        expect(getStringField(activation, 'decision')).toBe('activated');
      }
      // 审批已写。
      const detail = await fetchJson(`/api/approvals/${approvalId}`);
      expect(getStringField(getDataObject(detail.body), 'status')).toBe('approved');

      // PRI-1137: with ONE shared route, unknown host attribution is a fact
      // gap — not a route ambiguity. The route stays confirmed without
      // fabricating a host, so this approval is no longer refused on that
      // basis (per-host budget attribution remains explicitly unknown).
      const grouped = await fetchJson('/api/approvals/grouped');
      const promptInjection = getDataObject(grouped.body)?.['promptInjection'];
      expect(isRecord(promptInjection)).toBe(true);
      expect(promptInjection!['capacityStatus']).toBe('confirmed');
      expect(promptInjection!['route']).toBe('shared_render');
    } finally {
      if (declarationBackup !== null) fs.writeFileSync(declarationPath, declarationBackup, 'utf8');
    }
  });

  it('SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6: cross-host aggregation stays monotone — with ONE route the same full-render cost applies everywhere', async () => {
    // PRI-1137: there is no second rendering route to mix in. A 31600-char
    // statement bills ≈32363 chars through the shared renderer, which exceeds
    // the 32000 max tier on EVERY host. The honest aggregation is therefore
    // exceeds_max_tier everywhere; the old model_dependent counterexample was
    // a property of the retired dual route and cannot survive unification.
    // Neither may the aggregation borrow a smaller per-host window to fake a
    // better verdict.
    const base = Date.now();
    const artifactId = `art-agg-cx-${base}`;
    const approvalId = `apr-agg-cx-${base}`;
    const principleId = newPrincipleId();
    seedLedgerPrinciple(principleId, 'M'.repeat(31600));
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: principleId,
      contentJson: { principleId, text: 'M'.repeat(31600) },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    const declarationPath = path.join(tmpDir, '.pd', 'host-tool-semantics', 'openclaw.json');
    let declarationBackup: string | null = null;
    try { declarationBackup = fs.readFileSync(declarationPath, 'utf8'); } catch { /* absent */ }
    fs.rmSync(declarationPath, { force: true });
    try {
      const grouped = await fetchJson('/api/approvals/grouped');
      expect(grouped.status).toBe(200);
      const data = getDataObject(grouped.body);
      expect(isRecord(data)).toBe(true);
      const groups = (data as { groups?: unknown[] }).groups ?? [];
      const match = groups.find((g) => isRecord(g) && (g as { principleId?: unknown }).principleId === principleId);
      expect(match, 'group for the aggregation-counterexample principle').toBeTruthy();
      const group = match as { promptBudgetTierFit?: string; fitsPromptBudget?: boolean };
      // ONE rendering route → the same 32363c cost on every host → every
      // host exceeds the max tier. The aggregation must report that plainly.
      expect(group.promptBudgetTierFit).toBe('exceeds_max_tier');
      expect(group.fitsPromptBudget).toBe(false);
    } finally {
      if (declarationBackup !== null) fs.writeFileSync(declarationPath, declarationBackup, 'utf8');
    }
  });

  it('AC-09: window full but single item deliverable → activation proceeds with the queued (rotation) explanation, not a global admission gate', async () => {
    const base = Date.now();
    // PRI-1137/Batch 2: the budget is billed by the ONE shared renderer — 1077
    // single-item wrapper (incl. always-on 355-char self-report footer) + directive id
    // + text (+ the 26c authority annotation). Saturate that 4000-char window while
    // leaving less than the new entry's cost, so the new entry is deliverable ALONE
    // yet does not fit next to the filler.
    const fillerPrinciple = newPrincipleId();
    const fillerLen = Math.max(0, 10_000 - 987 - fillerPrinciple.length - 26 - 40);
    seedLedgerPrinciple(fillerPrinciple, 'F'.repeat(fillerLen));
    const fillerArtifact = `art-window-filler-${base}`;
    await seedPrincipleArtifact(fillerArtifact, {
      sourcePrincipleId: fillerPrinciple,
      contentJson: { principleId: fillerPrinciple, text: 'F'.repeat(fillerLen) },
    });
    sqliteConn.getDb().prepare(
      `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
       VALUES (?, ?, ?, 'prompt', 'prompt_activate', ?, ?, NULL, NULL)`,
    ).run(`act_prompt_${fillerPrinciple}`, `${fillerArtifact}::prompt`, fillerArtifact, `ledger://${fillerPrinciple}`, new Date(base - 60_000).toISOString());

    const newPrinciple = newPrincipleId();
    seedLedgerPrinciple(newPrinciple, 'N'.repeat(100));
    const artifactId = `art-window-new-${base}`;
    const approvalId = `apr-window-new-${base}`;
    await seedPrincipleArtifact(artifactId, {
      sourcePrincipleId: newPrinciple,
      contentJson: { principleId: newPrinciple, text: 'N'.repeat(100) },
    });
    await seedPendingApproval(approvalId, artifactId, 'prompt');

    const res = await fetchJson(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'window full, single deliverable' }),
    });
    // 现有激活合同继续：写入成功（422 只属于单条不可交付/事实无法确认）。
    expect(res.status).toBe(200);
    const approveData = getDataObject(res.body);
    const activation = approveData?.activation;
    expect(isRecord(activation)).toBe(true);
    if (isRecord(activation)) expect(getStringField(activation, 'decision')).toBe('activated');
    // 轮转路由下的真实说明：排队而非饿死，且生产策略必须标注为公平轮转——
    // 这是 PR-1894 的 FIFO 标注不变量在新合同下的存续点（原 oversized 用例
    // 已被写入前拒绝取代）。
    const warning = getStringField(approveData, 'warning') ?? '';
    expect(warning).toContain('injection_budget_queued');
    expect(warning).toContain('production selection policy fair_rotation_v1');
    expect(warning).not.toContain('legacy_fifo_prefix_v1');
    // 清理：回收该轮注入行,避免污染后续断言。
    sqliteConn.getDb()
      .prepare('UPDATE activations SET deactivated_at = ? WHERE artifact_id = ?')
      .run(new Date().toISOString(), artifactId);
    sqliteConn.getDb()
      .prepare('UPDATE activations SET deactivated_at = ? WHERE artifact_id = ?')
      .run(new Date().toISOString(), fillerArtifact);
  });
  it.each(['temporary','persistent'] as const)('recovers an approved first prompt after a %s write failure without a second decision', async kind => {
    const pid=newPrincipleId(), aid='artifact-'+pid, id='approval-'+pid;
    const db=sqliteConn.getDb();
    seedLedgerPrinciple(pid);
    await seedPrincipleArtifact(aid,{sourcePrincipleId:pid,contentJson:{principleId:pid,text:'First prompt '+pid}});
    await seedPendingApproval(id,aid,'prompt');
    const detail=async()=>getDataObject((await fetchJson('/api/approvals/'+id)).body);
    const review=(await detail())?.review;
    if (!isRecord(review)) throw Error('missing approval guard');
    const post=(retry:boolean)=>fetchJson('/api/approvals/'+id+'/approve',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({expectedReview:review.expectedReview,...(retry?{retryActivation:true}:{note:'original approval'})})});
    const decision=()=>db.prepare('SELECT status,decided_by,decided_at,decision_note,artifact_digest FROM approvals WHERE approval_id=?').get(id);
    const count=()=>db.prepare('SELECT count(*) AS n FROM activations WHERE artifact_id=?').get(aid);
    const spy=kind==='temporary'?vi.spyOn(SqliteActivationStateStore.prototype,'recordActivation').mockRejectedValueOnce(new Error('database is locked')):undefined;
    if(kind==='persistent') db.exec("CREATE TRIGGER fixture_fail_prompt BEFORE INSERT ON activations WHEN NEW.channel='prompt' BEGIN SELECT RAISE(ABORT,'fixture persistent write failure'); END");
    try {
      const result=await post(false);
      if(kind==='temporary') {
        expect(result.status).toBe(200); expect(spy).toHaveBeenCalledTimes(2);
      } else {
        expect(result.status).toBe(500);
        expect(await detail()).toMatchObject({status:'approved',initialPromptPending:true});
        const original=decision();
        expect(original).toMatchObject({status:'approved',decision_note:'original approval'});
        expect(count()).toEqual({n:0});
        expect(JSON.stringify((await fetchJson('/api/approvals/grouped')).body)).toContain('"initialPromptPending":true');
        expect((await post(true)).status).toBe(500);
        expect(decision()).toEqual(original);
        db.exec('DROP TRIGGER fixture_fail_prompt');
        expect((await post(true)).status).toBe(200); expect(decision()).toEqual(original);
      }
      expect(count()).toEqual({n:1}); expect((await detail())?.initialPromptPending).toBeUndefined();
      db.prepare("UPDATE activations SET deactivated_at=? WHERE artifact_id=?").run(new Date().toISOString(),aid);
      expect((await post(true)).status).toBe(409);
      expect(db.prepare("SELECT 1 FROM activations WHERE artifact_id=? AND deactivated_at IS NULL").get(aid)).toBeUndefined();
    } finally { spy?.mockRestore(); db.exec('DROP TRIGGER IF EXISTS fixture_fail_prompt'); }
  });
  it.each(['archived','rejected','drift','unproven'] as const)('does not continue %s input on an old approval', async mode=>{
    const pid=newPrincipleId(), aid='ar-'+pid, id='apr-'+pid;
    seedLedgerPrinciple(pid);
    await seedPrincipleArtifact(aid,{sourcePrincipleId:pid,contentJson:{principleId:pid,text:'Keep '+pid}});
    await seedPendingApproval(id,aid,'prompt');
    const read=async()=>getDataObject((await fetchJson('/api/approvals/'+id)).body);
    const guard=(await read())?.review;
    if (!isRecord(guard)) throw Error('missing review');
    const submit=(retry:boolean)=>fetchJson('/api/approvals/'+id+'/approve',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({expectedReview:guard.expectedReview,...(retry?{retryActivation:true}:{})})});
    const db=sqliteConn.getDb();
    const spy=vi.spyOn(SqliteActivationStateStore.prototype,'recordActivation').mockRejectedValueOnce(new Error('temporary refusal for test'));
    try {
      expect((await submit(false)).status).toBe(500); expect((await read())?.initialPromptPending).toBe(true);
      if(mode==='archived') updatePrinciple(path.join(tmpDir,'.state'),pid,{status:'archived'});
      if(mode==='rejected') db.prepare("UPDATE approvals SET status='rejected' WHERE approval_id=?").run(id);
      if(mode==='drift') db.prepare("UPDATE pi_artifacts SET content_json=? WHERE artifact_id=?").run(JSON.stringify({principleId:pid,text:'Changed material.'}),aid);
      if(mode==='unproven') db.prepare("UPDATE approvals SET decided_at=? WHERE approval_id=?").run('2000-01-01T00:00:00.000Z',id);
      expect((await read())?.initialPromptPending).toBeUndefined(); expect((await submit(true)).status).toBe(409);
      expect(db.prepare('SELECT 1 FROM activations WHERE artifact_id=?').get(aid)).toBeUndefined();
    } finally { spy.mockRestore(); }
  });

  it('survives a genuine second-connection SQLite write lock until after the failure receipt and HTTP response',async()=>{
    const pid=newPrincipleId(),aid='busy-'+pid,id='first-'+pid;
    seedLedgerPrinciple(pid); await seedPrincipleArtifact(aid,{sourcePrincipleId:pid,contentJson:{principleId:pid,text:'Busy '+pid}});
    await seedPendingApproval(id,aid,'prompt');
    const detail=async()=>getDataObject((await fetchJson('/api/approvals/'+id)).body);
    const guard=(await detail())?.review;
    if(!isRecord(guard)) throw Error('missing review');
    const submit=(retry:boolean)=>fetchJson('/api/approvals/'+id+'/approve',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({expectedReview:guard.expectedReview,...(retry?{retryActivation:true}:{})})});
    const locker=sqliteConn.getDb();
    const get=SqliteConnection.prototype.getDb;
    const shortWait=vi.spyOn(SqliteConnection.prototype,'getDb').mockImplementation(function(this:SqliteConnection){
      const db=get.call(this); db.pragma('busy_timeout=35'); return db;
    });
    const real=SqliteActivationStateStore.prototype.recordActivation;
    const hold=vi.spyOn(SqliteActivationStateStore.prototype,'recordActivation').mockImplementationOnce(function(this:SqliteActivationStateStore,record){
      locker.exec('BEGIN IMMEDIATE'); return real.call(this,record);
    });
    try {
      const failed=await submit(false);
      expect(locker.inTransaction).toBe(true);
      expect(failed.status).toBe(500);
      expect(locker.prepare("SELECT status FROM approvals WHERE approval_id=?").get(id)).toEqual({status:'approved'});
      expect(locker.prepare('SELECT 1 FROM activations WHERE artifact_id=?').get(aid)).toBeUndefined();
      locker.exec('ROLLBACK');
      expect((await detail())?.initialPromptPending).toBe(true);
      expect((await submit(true)).status).toBe(200);
      expect(locker.prepare('SELECT count(*) n FROM activations WHERE artifact_id=?').get(aid)).toEqual({n:1});
      expect((await detail())?.initialPromptPending).toBeUndefined();
    } finally { if(locker.inTransaction) locker.exec('ROLLBACK'); hold.mockRestore(); shortWait.mockRestore(); }
  },30000);

});
