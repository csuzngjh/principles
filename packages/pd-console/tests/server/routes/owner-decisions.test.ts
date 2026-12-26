import { writeLedgerFixture } from '../../ledger-fixture.js';
/**
 * PRI-629 — /api/governance/owner-decisions 集成测试（真实 state.db）。
 *
 * 覆盖验收矩阵:
 *   - GET list: decision-capable NHR 出现为决策项 (持久化 humanReviewContext);
 *     recovery-only NHR 不出现;badge N = items.total
 *   - POST resolve accept_current: 落库 pending resolution + 任务翻 pending
 *   - POST stale reviewKey → 409 stale_owner_decision
 *   - POST conflicting action → 409 already_resolved
 *   - POST 同动作重放 → 幂等 resolved
 *   - body 校验失败 → 400; 身份由服务端注入 (body 无身份字段)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  SqliteConnection,
  SqliteApprovalQueueStore,
  createRuntimeStateHandle,
  createPITaskDiagnosticJson,
  hydratePITaskRecord,
} from '@principles/core/runtime';
import { handleOwnerDecisionsRoute } from '../../../src/server/routes/owner-decisions.js';
import type { OwnerDecisionRouteContext } from '../../../src/server/routes/owner-decisions.js';
import { ActivationsConsoleModel } from '../../../src/server/models/ActivationsConsoleModel.js';

const EVAL_ID = 'evaluator-001';
const DREAMER_ID = 'dreamer-candidate-console';
const CORRELATION_ID = 'candidate-console';
const ROLLOUT_ID = 'rollout-reviewer-001';
const ARTIFER_ID = 'artificer-repair-evaluator-001-r2';
const SCRIBE_ID = 'scribe-001';
const RUN_ID = 'run-evaluator-001';
const ARTIFACT_ID = `pi-art-${EVAL_ID}-${RUN_ID}`;
const ARTIFICER_ARTIFACT_ID = `pi-art-${ARTIFER_ID}-run-1`;
const SCRIBE_ARTIFACT_ID = `pi-art-${SCRIBE_ID}-run-1`;

function evaluatorMeta(extra: Record<string, unknown> = {}): string {
  return createPITaskDiagnosticJson({
    dependencyTaskIds: [ARTIFER_ID],
    parentTaskId: DREAMER_ID,
    correlationId: CORRELATION_ID,
    channel: 'prompt',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
    runnerDecision: 'needs_revision',
    completionIntent: { decision: 'needs_revision', sourceRunId: RUN_ID, revisionEpoch: 0, status: 'pending' },
    humanReviewContext: {
      reasonCode: 'evaluator_repair_budget_exhausted', sourceRunId: RUN_ID,
      sourceArtifactId: ARTIFACT_ID, revisionEpoch: 0, createdAt: '2026-08-30T00:00:00.000Z',
    },
    ...extra,
  } as never);
}

let tmpDir: string;
let workspaceDir: string;

function setupDb(): SqliteConnection {
  const conn = new SqliteConnection(workspaceDir);
  const db = conn.getDb();
  const now = '2026-08-30T00:00:00.000Z';
  const insert = db.prepare(
    `INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, diagnostic_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const dreamerDiagnostic = JSON.parse(createPITaskDiagnosticJson({ dependencyTaskIds: [], correlationId: CORRELATION_ID, channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [] } as never)) as Record<string, unknown>;
  dreamerDiagnostic.candidateId = CORRELATION_ID;
  insert.run(DREAMER_ID, 'dreamer', 'succeeded', now, now, 0, 3, JSON.stringify(dreamerDiagnostic));
  // Canonical evaluator NHR: context and verdict were persisted together.
  insert.run(EVAL_ID, 'evaluator', 'needs_human_review', now, now, 2, 3, evaluatorMeta());
  insert.run(ARTIFER_ID, 'artificer', 'succeeded', now, now, 1, 3, createPITaskDiagnosticJson({
    dependencyTaskIds: [SCRIBE_ID],
    parentTaskId: EVAL_ID,
    correlationId: CORRELATION_ID,
    channel: 'prompt',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
    // PRI-1299 clean-slate: production repair rows are born with the explicit
    // durable role; verifyRepairTaskIdentity fail-closed rejects rows missing it.
    repairTaskRole: 'repair_artificer',
    repairPayload: {
      requiredChanges: ['fix'], concerns: [], previousScore: 0.7, repairIteration: 2,
      sourceArtificerArtifactId: 'pi-art-old', sourceEvaluatorTaskId: EVAL_ID, sourceEvaluatorRunId: RUN_ID,
    },
  } as never));
  insert.run(SCRIBE_ID, 'scribe', 'succeeded', now, now, 0, 3, createPITaskDiagnosticJson({
    dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300_000,
    inputArtifactRefs: [], outputArtifactRefs: [],
  } as never));
  // rollout NHR: recovery-only reason → 不进 inbox
  insert.run(ROLLOUT_ID, 'rollout_reviewer', 'needs_human_review', now, now, 1, 3, createPITaskDiagnosticJson({
    dependencyTaskIds: [EVAL_ID],
    channel: 'prompt',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
    runnerDecision: 'needs_revision',
    humanReviewContext: {
      reasonCode: 'rollout_dispatch_not_wired', sourceRunId: RUN_ID,
      sourceArtifactId: `pi-art-${ROLLOUT_ID}-${RUN_ID}`, revisionEpoch: 0, createdAt: now,
    },
  } as never));

  const insertArtifact = db.prepare(
    `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertArtifact.run(SCRIBE_ARTIFACT_ID, 'principle', SCRIBE_ID, '[]', 'pending', JSON.stringify({
    principleDraft: {
      title: 'Confirm destructive changes',
      statement: 'Confirm the exact target before destructive changes.',
      rationale: 'Prevents irreversible changes against an ambiguous target.',
      applicability: ['filesystem writes'],
    },
  }), now, now);
  insertArtifact.run(ARTIFICER_ARTIFACT_ID, 'principle', ARTIFER_ID, JSON.stringify([SCRIBE_ARTIFACT_ID]), 'pending', JSON.stringify({
    implementationSummary: 'Adds a confirmation gate before destructive writes.',
    affectedTools: ['write_file', 'apply_patch'],
    risks: ['May require one Owner interaction.'],
  }), now, now);
  insertArtifact.run(ARTIFACT_ID, 'principle', EVAL_ID, JSON.stringify([ARTIFICER_ARTIFACT_ID]), 'pending', JSON.stringify({
    taskId: EVAL_ID,
    sourceArtificerArtifactId: ARTIFICER_ARTIFACT_ID,
    evaluation: {
      decision: 'needs_revision', summary: 's', score: 0.72,
      strengths: [], concerns: ['c'], requiredChanges: ['fix timeout'],
    },
    sourceTrace: { artificerArtifactId: ARTIFICER_ARTIFACT_ID },
    risks: [], generatedAt: now,
  }), now, now);

  const insertRun = db.prepare(
    `INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, created_at, updated_at, output_payload, attempt_number)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertRun.run(RUN_ID, EVAL_ID, 'evaluator', 'succeeded', now, now, now, JSON.stringify({
    taskId: EVAL_ID,
    sourceArtificerArtifactId: 'pi-art-old',
    evaluation: {
      decision: 'needs_revision', summary: 's', score: 0.72,
      strengths: [], concerns: ['c'], requiredChanges: ['fix timeout'],
    },
    sourceTrace: { artificerArtifactId: 'pi-art-old' },
    risks: [], generatedAt: now,
  }), 1);
  return conn;
}

function makeReq(method: string, body?: unknown): IncomingMessage {
  const payload = Buffer.from(body === undefined ? '' : JSON.stringify(body), 'utf8');
  const listeners: Record<string, (chunk?: Buffer) => void> = {};
  const req = {
    method,
    url: '/api/governance/owner-decisions',
    on(event: string, cb: (chunk?: Buffer) => void) {
      listeners[event] = cb;
      if (event === 'end') {
        queueMicrotask(() => {
          if (payload.length > 0) {
            (listeners.data ?? (() => {}))(payload);
          }
          (listeners.end ?? (() => {}))();
        });
      }
      return req;
    },
  };
  return req as unknown as IncomingMessage;
}

function makeRes(): ServerResponse & { _body: string; statusCode: number } {
  const res = {
    statusCode: 200,
    _body: '',
    writeHead(code: number) { res.statusCode = code; },
    end(chunk?: string) { if (chunk) res._body += chunk; },
  };
  return res as unknown as ServerResponse & { _body: string; statusCode: number };
}

function parse(res: { _body: string }): { success: boolean; data?: unknown; error?: string; nextAction?: string } {
  return JSON.parse(res._body);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-owner-decisions-'));
  workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
});

afterEach(() => {
  // Windows: WAL/SHM 句柄释放有延迟,带重试清理 (EPERM 已知环境陷阱)
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return;
    } catch {
      // retry
    }
  }
});

const ctxBase = (subPath: string): OwnerDecisionRouteContext & { subPath: string } => ({
  workspaceDir,
  subPath,
  ownerIdentity: { ownerId: 'owner-test', credentialId: 'cred-test' },
});

describe('GET /api/governance/owner-decisions', () => {
  it('lists decision-capable items only (persisted decision context); recovery NHR excluded; badge = total', async () => {
    setupDb().close();
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    const body = parse(res);
    expect(body.success).toBe(true);
    const data = body.data as {
      items: Array<{ kind: string; taskId: string; reasonCode: string }>;
      total: number;
      readIssues: unknown[];
    };
    expect(data.total).toBe(1);
    expect(data.items[0].taskId).toBe(EVAL_ID);
    expect(data.items[0].kind).toBe('evaluator_review');
    expect(data.items[0].reasonCode).toBe('evaluator_repair_budget_exhausted');
    // rc-9 噪声守卫：没有跳过/失败时不得凭空产生 issue。
    expect(data.readIssues).toEqual([]);
  });

  it('does not list an evaluator without context, even when a verdict, intent, repair budget and artifact remain', async () => {
    const conn = setupDb();
    conn.getDb().prepare('UPDATE tasks SET diagnostic_json = ? WHERE task_id = ?')
      .run(evaluatorMeta({ humanReviewContext: undefined }), EVAL_ID);
    conn.close();

    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    expect(parse(res)).toMatchObject({ success: true, data: { items: [], total: 0 } });
  });

  it('returns empty list when state.db is absent (fresh workspace)', async () => {
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    const body = parse(res);
    expect(body.success).toBe(true);
    expect((body.data as { total: number }).total).toBe(0);
  });

  it('PRI-787: rollout decision item carries a fixed label as title — the review summary renders once as summary', async () => {
    const conn = setupDb();
    const db = conn.getDb();
    const now = '2026-08-30T00:00:00.000Z';
    const rolloutTaskId = 'rollout-reviewer-787';
    const rolloutArtifactId = `pi-art-${rolloutTaskId}-${RUN_ID}`;
    db.prepare(
      `INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, diagnostic_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(rolloutTaskId, 'rollout_reviewer', 'needs_human_review', now, now, 1, 3, createPITaskDiagnosticJson({
      dependencyTaskIds: [EVAL_ID],
      channel: 'prompt',
      timeoutMs: 300_000,
      inputArtifactRefs: [],
      outputArtifactRefs: [],
      runnerDecision: 'needs_revision',
      humanReviewContext: {
        reasonCode: 'rollout_revision_budget_exhausted', sourceRunId: RUN_ID,
        sourceArtifactId: rolloutArtifactId, revisionEpoch: 0, createdAt: now,
      },
    } as never));
    db.prepare(
      `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(rolloutArtifactId, 'rollout_review', rolloutTaskId, JSON.stringify([ARTIFACT_ID]), 'pending', JSON.stringify({
      taskId: rolloutTaskId,
      review: {
        summary: 'The rollout reviewer assessment text (owner-facing summary).',
        requiredChanges: [],
        rolloutRisks: [],
      },
      risks: [],
      generatedAt: now,
    }), now, now);
    conn.close();

    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    const data = parse(res).data as {
      items: Array<{ kind: string; taskId: string; title: string; summary: string; allowedActions: string[] }>;
      total: number;
    };
    const item = data.items.find((entry) => entry.taskId === rolloutTaskId);
    expect(item).toBeDefined();
    expect(item?.kind).toBe('rollout_review');
    // title 固定文案；评审原文只由 summary 承载一次
    expect(item?.title).toBe('Rollout 评审需要你的判断');
    expect(item?.summary).toBe('The rollout reviewer assessment text (owner-facing summary).');
    expect(item?.title).not.toBe(item?.summary);
    expect(item?.allowedActions).toContain('reject_current');
  });

  it('keeps an Owner-required decision visible when its evidence artifact is missing', async () => {
    const conn = setupDb();
    conn.getDb().prepare('DELETE FROM pi_artifacts WHERE artifact_id = ?').run(ARTIFACT_ID);
    conn.close();
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    const data = parse(res).data as {
      items: Array<{ taskId: string; allowedActions: string[]; evidenceUnavailableReason?: string }>;
      total: number;
    };
    expect(data.total).toBe(1);
    expect(data.items[0]).toMatchObject({ taskId: EVAL_ID, allowedActions: [] });
    expect(data.items[0]?.evidenceUnavailableReason).toContain('decision_artifact_missing');
  });

  it('does not let a producer-declared origin hide a durable task decision', async () => {
    const conn = setupDb();
    const now = '2026-08-30T00:00:00.000Z';
    conn.getDb().prepare(
      'UPDATE pi_artifacts SET content_json = ? WHERE artifact_id = ?',
    ).run(JSON.stringify({
      origin: 'synthetic',
      taskId: EVAL_ID,
      sourceArtificerArtifactId: ARTIFICER_ARTIFACT_ID,
      evaluation: {
        decision: 'needs_revision', summary: 's', score: 0.72,
        strengths: [], concerns: ['c'], requiredChanges: ['fix timeout'],
      },
      sourceTrace: { artificerArtifactId: ARTIFICER_ARTIFACT_ID },
      risks: [], generatedAt: now,
    }), ARTIFACT_ID);
    conn.close();

    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    const data = parse(res).data as { items: Array<{ taskId: string }>; total: number };
    expect(data.total).toBe(1);
    expect(data.items[0]?.taskId).toBe(EVAL_ID);
  });

  it('does not let producer-declared origin hide a durable RuleCode decision', async () => {
    const conn = setupDb();
    const now = '2026-08-30T00:00:00.000Z';
    conn.getDb().prepare(
      `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
       VALUES (?, 'rule', ?, '[]', 'validated', ?, ?, ?)`,
    ).run('rule-demo-1', 'demo-task', JSON.stringify({ origin: 'demo', ruleId: 'demo-rule' }), now, now);
    conn.getDb().prepare(
      `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
       VALUES (?, ?, ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', ?, ?, NULL, NULL)`,
    ).run('activation-demo-1', 'idem-demo-1', 'rule-demo-1', 'impl://demo', now);
    conn.close();

    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    const data = (parse(res).data as { items: Array<{ kind: string }>; total: number });
    expect(data.total).toBe(1);
    expect(data.items.some(item => item.kind === 'rulecode_decision')).toBe(false);
  });

  it.each([
    { status: 'ready' as const, visible: true },
    { status: 'evidence_insufficient' as const, visible: true },
    { status: 'blocked' as const, visible: false },
    { status: 'unavailable' as const, visible: false },
  ])('shows RuleCode shadow decisions only for actionable readiness ($status)', async ({ status, visible }) => {
    const conn = setupDb();
    const now = '2026-08-30T00:00:00.000Z';
    conn.getDb().prepare(
      `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
       VALUES ('rule-readiness', 'rule', 'rule-task', '[]', 'validated', '{}', ?, ?)`,
    ).run(now, now);
    conn.getDb().prepare(
      `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
       VALUES ('activation-readiness', 'idem-readiness', 'rule-readiness', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://readiness', ?, NULL, NULL)`,
    ).run(now);
    conn.close();

    const review = { readiness: { status } } as never;
    const getOwnerReview = vi.spyOn(ActivationsConsoleModel.prototype, 'getOwnerReview').mockResolvedValue(review);
    try {
      const res = makeRes();
      await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
      const data = parse(res).data as { items: Array<{ kind: string; taskId: string }>; total: number };
      expect(data.items.some(item => item.kind === 'rulecode_decision' && item.taskId === 'activation-readiness')).toBe(visible);
    } finally {
      getOwnerReview.mockRestore();
    }
  });

  it('rc-9: a shadow decision whose owner-review read throws is counted and attributed, not silently dropped', async () => {
    const conn = setupDb();
    const now = '2026-08-30T00:00:00.000Z';
    conn.getDb().prepare(
      `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
       VALUES ('rule-unreadable', 'rule', 'rule-task', '[]', 'validated', '{}', ?, ?)`,
    ).run(now, now);
    conn.getDb().prepare(
      `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
       VALUES ('activation-unreadable', 'idem-unreadable', 'rule-unreadable', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://unreadable', ?, NULL, NULL)`,
    ).run(now);
    conn.close();

    const getOwnerReview = vi.spyOn(ActivationsConsoleModel.prototype, 'getOwnerReview')
      .mockRejectedValue(new Error('database is locked'));
    try {
      const res = makeRes();
      await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
      const data = parse(res).data as {
        items: Array<{ kind: string; taskId: string }>;
        readIssues: Array<Record<string, unknown>>;
      };
      // 今天:该条目直接消失且没有任何信号 → 本断言会红(readIssues 不存在)。
      expect(data.items.some(item => item.taskId === 'activation-unreadable')).toBe(false);
      expect(data.readIssues).toEqual([
        {
          scope: 'rulecode_shadow',
          reason: 'owner_review_read_failed',
          count: 1,
          sampleActivationIds: ['activation-unreadable'],
          detail: 'database is locked',
        },
      ]);
    } finally {
      getOwnerReview.mockRestore();
    }
  });

  it('rc-9: a shadow decision skipped for non-actionable readiness is counted with its readiness reason', async () => {
    const conn = setupDb();
    const now = '2026-08-30T00:00:00.000Z';
    conn.getDb().prepare(
      `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
       VALUES ('rule-blocked', 'rule', 'rule-task', '[]', 'validated', '{}', ?, ?)`,
    ).run(now, now);
    conn.getDb().prepare(
      `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
       VALUES ('activation-blocked', 'idem-blocked', 'rule-blocked', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://blocked', ?, NULL, NULL)`,
    ).run(now);
    conn.close();

    const getOwnerReview = vi.spyOn(ActivationsConsoleModel.prototype, 'getOwnerReview')
      .mockResolvedValue({ readiness: { status: 'blocked' } } as never);
    try {
      const res = makeRes();
      await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
      const data = parse(res).data as {
        items: Array<{ kind: string; taskId: string }>;
        readIssues: Array<Record<string, unknown>>;
      };
      expect(data.items.some(item => item.taskId === 'activation-blocked')).toBe(false);
      expect(data.readIssues).toEqual([
        {
          scope: 'rulecode_shadow',
          reason: 'readiness_not_actionable',
          count: 1,
          sampleActivationIds: ['activation-blocked'],
          detail: 'readiness=blocked',
        },
      ]);
    } finally {
      getOwnerReview.mockRestore();
    }
  });

  function seedShadowActivations(conn: SqliteConnection, ids: readonly string[]): void {
    const now = '2026-08-30T00:00:00.000Z';
    for (const [index, id] of ids.entries()) {
      conn.getDb().prepare(
        `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
         VALUES (?, 'rule', ?, '[]', 'validated', '{}', ?, ?)`,
      ).run(`rule-${id}`, `rule-task-${id}`, now, now);
      conn.getDb().prepare(
        `INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
         VALUES (?, ?, ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', ?, ?, NULL, NULL)`,
      ).run(id, `idem-${id}-${index}`, `rule-${id}`, `impl://${id}`, now);
    }
  }

  it('PRI-1058: shadow owner-reviews are read concurrently, and the projection keeps row order', async () => {
    const conn = setupDb();
    const ids = ['activation-a', 'activation-b', 'activation-c'];
    seedShadowActivations(conn, ids);
    conn.close();

    let inFlight = 0;
    let maxInFlight = 0;
    const getOwnerReview = vi.spyOn(ActivationsConsoleModel.prototype, 'getOwnerReview')
      .mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 60));
        inFlight -= 1;
        return { readiness: { status: 'ready' } } as never;
      });
    try {
      const res = makeRes();
      await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
      const data = parse(res).data as { items: Array<{ kind: string; taskId: string }> };
      // Before PRI-1058 the loop awaited each review, so this was 1 and the
      // list cost grew as N × two CLI probes against a fixed request budget.
      expect(maxInFlight).toBe(3);
      // Concurrency must not reorder the projection.
      expect(data.items.filter(item => item.kind === 'rulecode_decision').map(item => item.taskId)).toEqual(ids);
    } finally {
      getOwnerReview.mockRestore();
    }
  });

  it('PRI-1058: read-issue attribution follows row order, not completion order', async () => {
    const conn = setupDb();
    const ids = ['activation-a', 'activation-b', 'activation-c'];
    seedShadowActivations(conn, ids);
    conn.close();

    // Deliberately finish in the opposite order of the rows.
    const delays: Record<string, number> = { 'activation-a': 80, 'activation-b': 40, 'activation-c': 0 };
    const getOwnerReview = vi.spyOn(ActivationsConsoleModel.prototype, 'getOwnerReview')
      .mockImplementation(async (activationId: string) => {
        await new Promise(resolve => setTimeout(resolve, delays[activationId] ?? 0));
        if (activationId === 'activation-a') throw new Error('row A read failed');
        if (activationId === 'activation-b') return { readiness: { status: 'blocked' } } as never;
        return { readiness: { status: 'ready' } } as never;
      });
    try {
      const res = makeRes();
      await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
      const data = parse(res).data as {
        items: Array<{ kind: string; taskId: string }>;
        readIssues: Array<Record<string, unknown>>;
      };
      expect(data.items.filter(item => item.kind === 'rulecode_decision').map(item => item.taskId))
        .toEqual(['activation-c']);
      expect(data.readIssues).toEqual([
        {
          scope: 'rulecode_shadow',
          reason: 'owner_review_read_failed',
          count: 1,
          sampleActivationIds: ['activation-a'],
          detail: 'row A read failed',
        },
        {
          scope: 'rulecode_shadow',
          reason: 'readiness_not_actionable',
          count: 1,
          sampleActivationIds: ['activation-b'],
          detail: 'readiness=blocked',
        },
      ]);
    } finally {
      getOwnerReview.mockRestore();
    }
  });
});

describe('POST /api/governance/owner-decisions/:taskId/resolve', () => {
  async function listItem() {
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    const body = parse(res) as { data: { items: Array<Record<string, unknown>> } };
    return body.data.items[0]!;
  }

  it('accept_current records pending resolution and flips the task to pending (authority durable)', async () => {
    setupDb().close();
    const item = await listItem();
    const body = {
      action: 'accept_current',
      reviewKey: item.reviewKey,
      expectedRevisionEpoch: item.expectedRevisionEpoch,
      expectedSourceRunId: item.expectedSourceRunId,
      expectedSourceArtifactId: item.expectedSourceArtifactId,
      expectedSourceArtifactHash: item.expectedSourceArtifactHash,
      expectedEvidenceDigest: item.expectedEvidenceDigest,
      ownerInstruction: null,
    };
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', body), res, ctxBase(`/${EVAL_ID}/resolve`));
    const parsed = parse(res);
    expect(parsed.success).toBe(true);
    expect((parsed.data as { runnerWillApply: boolean }).runnerWillApply).toBe(true);

    const handle = await createRuntimeStateHandle({ workspaceDir });
    try {
      const task = await handle.stateManager.getTask(EVAL_ID);
      expect(task?.status).toBe('pending');
      const pi = JSON.parse(task?.diagnosticJson ?? '{}') as {
        pi_metadata: { runnerDecision?: string; ownerResolutions?: Array<{ status: string; effectiveDecision: string; ownerId: string }> };
      };
      expect(pi.pi_metadata.runnerDecision).toBe('needs_revision'); // INV-03
      expect(pi.pi_metadata.ownerResolutions?.[0].status).toBe('pending');
      expect(pi.pi_metadata.ownerResolutions?.[0].effectiveDecision).toBe('approved');
      expect(pi.pi_metadata.ownerResolutions?.[0].ownerId).toBe('owner-test'); // server-side identity
    } finally {
      await handle.close();
    }
  });

  it('refuses mutation without an authenticated configured Owner and does not change state', async () => {
    setupDb().close();
    const item = await listItem();
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', {
      action: 'reject_current', reviewKey: item.reviewKey,
      expectedRevisionEpoch: item.expectedRevisionEpoch,
      expectedSourceRunId: item.expectedSourceRunId,
      expectedSourceArtifactId: item.expectedSourceArtifactId,
      expectedSourceArtifactHash: item.expectedSourceArtifactHash,
      expectedEvidenceDigest: item.expectedEvidenceDigest,
      ownerInstruction: null,
    }), res, { ...ctxBase(`/${EVAL_ID}/resolve`), ownerIdentity: null });
    expect(res.statusCode).toBe(403);
    expect(parse(res).error).toBe('owner_authentication_required');

    const handle = await createRuntimeStateHandle({ workspaceDir });
    try {
      const task = await handle.stateManager.getTask(EVAL_ID);
      expect(task?.status).toBe('needs_human_review');
      expect(hydratePITaskRecord(task!)?.ownerResolutions).toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it('partial evidence requires an explicit acknowledgement before accept', async () => {
    const conn = setupDb();
    conn.getDb().prepare('DELETE FROM pi_artifacts WHERE artifact_id = ?').run(SCRIBE_ARTIFACT_ID);
    conn.close();
    const item = await listItem();
    const body = {
      action: 'accept_current', reviewKey: item.reviewKey,
      expectedRevisionEpoch: item.expectedRevisionEpoch,
      expectedSourceRunId: item.expectedSourceRunId,
      expectedSourceArtifactId: item.expectedSourceArtifactId,
      expectedSourceArtifactHash: item.expectedSourceArtifactHash,
      expectedEvidenceDigest: item.expectedEvidenceDigest,
      ownerInstruction: null,
    };
    const refused = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', body), refused, ctxBase(`/${EVAL_ID}/resolve`));
    expect(refused.statusCode).toBe(409);
    expect(parse(refused).error).toBe('evidence_acknowledgement_required');

    const accepted = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', {
      ...body, acknowledgement: { kind: 'partial_evidence', acknowledged: true },
    }), accepted, ctxBase(`/${EVAL_ID}/resolve`));
    expect(parse(accepted).success).toBe(true);

    const handle = await createRuntimeStateHandle({ workspaceDir });
    try {
      const task = await handle.stateManager.getTask(EVAL_ID);
      const diagnostic = JSON.parse(task?.diagnosticJson ?? '{}') as {
        pi_metadata?: { ownerResolutions?: Array<{ evidenceDigest?: string; evidenceAcknowledgement?: { kind: string; acknowledged: boolean } }> };
      };
      expect(diagnostic.pi_metadata?.ownerResolutions?.[0]).toMatchObject({
        evidenceDigest: item.expectedEvidenceDigest,
        evidenceAcknowledgement: { kind: 'partial_evidence', acknowledged: true },
      });
    } finally {
      await handle.close();
    }
  });

  it('normalizes a blank acknowledgement note so persisted metadata remains hydratable', async () => {
    const conn = setupDb();
    conn.getDb().prepare('DELETE FROM pi_artifacts WHERE artifact_id = ?').run(SCRIBE_ARTIFACT_ID);
    conn.close();
    const item = await listItem();
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', {
      action: 'accept_current', reviewKey: item.reviewKey,
      expectedRevisionEpoch: item.expectedRevisionEpoch,
      expectedSourceRunId: item.expectedSourceRunId,
      expectedSourceArtifactId: item.expectedSourceArtifactId,
      expectedSourceArtifactHash: item.expectedSourceArtifactHash,
      expectedEvidenceDigest: item.expectedEvidenceDigest,
      acknowledgement: { kind: 'partial_evidence', acknowledged: true, note: '   ' },
      ownerInstruction: null,
    }), res, ctxBase(`/${EVAL_ID}/resolve`));
    expect(parse(res).success).toBe(true);

    const handle = await createRuntimeStateHandle({ workspaceDir });
    try {
      const task = await handle.stateManager.getTask(EVAL_ID);
      const hydrated = task ? hydratePITaskRecord(task) : null;
      expect(hydrated).not.toBeNull();
      expect(hydrated?.ownerResolutions?.[0]?.evidenceAcknowledgement?.note).toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it('stale hash → 409 stale_owner_decision, nothing mutated', async () => {
    setupDb().close();
    const item = await listItem();
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', {
      action: 'accept_current',
      reviewKey: item.reviewKey,
      expectedRevisionEpoch: item.expectedRevisionEpoch,
      expectedSourceRunId: item.expectedSourceRunId,
      expectedSourceArtifactId: item.expectedSourceArtifactId,
      expectedSourceArtifactHash: 'deadbeef'.repeat(8),
      expectedEvidenceDigest: item.expectedEvidenceDigest,
      ownerInstruction: null,
    }), res, ctxBase(`/${EVAL_ID}/resolve`));
    expect(res.statusCode).toBe(409);
    expect(parse(res).error).toBe('stale_owner_decision');
  });

  it('conflicting second action → 409 already_resolved; same action replay → idempotent', async () => {
    setupDb().close();
    const item = await listItem();
    const makeBody = (action: string) => ({
      action,
      reviewKey: item.reviewKey,
      expectedRevisionEpoch: item.expectedRevisionEpoch,
      expectedSourceRunId: item.expectedSourceRunId,
      expectedSourceArtifactId: item.expectedSourceArtifactId,
      expectedSourceArtifactHash: item.expectedSourceArtifactHash,
      expectedEvidenceDigest: item.expectedEvidenceDigest,
      ownerInstruction: null,
    });
    const first = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', makeBody('reject_current')), first, ctxBase(`/${EVAL_ID}/resolve`));
    expect(parse(first).success).toBe(true);

    const conflict = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', makeBody('accept_current')), conflict, ctxBase(`/${EVAL_ID}/resolve`));
    expect(conflict.statusCode).toBe(409);
    expect(parse(conflict).error).toBe('already_resolved');

    const replay = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', makeBody('reject_current')), replay, ctxBase(`/${EVAL_ID}/resolve`));
    expect(parse(replay).success).toBe(true);
  });

  it('unknown task → 404 task_not_found', async () => {
    setupDb().close();
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', {
      action: 'accept_current', reviewKey: 'odk_x', expectedRevisionEpoch: 0,
      expectedSourceRunId: 'run-x', expectedSourceArtifactId: 'pi-art-x',
      expectedSourceArtifactHash: 'h'.repeat(64), expectedEvidenceDigest: 'e'.repeat(64), ownerInstruction: null,
    }), res, ctxBase('/evaluator-does-not-exist/resolve'));
    expect(res.statusCode).toBe(404);
    expect(parse(res).error).toBe('task_not_found');
  });

  it('non-decision task (recovery-class reason) → 409 not_decision_capable with blockers', async () => {
    const conn = setupDb();
    // rollout NHR with recovery-only context (from fixture) — POST 应拒绝
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', {
      action: 'accept_current', reviewKey: 'odk_x', expectedRevisionEpoch: 0,
      expectedSourceRunId: 'run-x', expectedSourceArtifactId: 'pi-art-x',
      expectedSourceArtifactHash: 'h'.repeat(64), expectedEvidenceDigest: 'e'.repeat(64), ownerInstruction: null,
    }), res, ctxBase(`/${ROLLOUT_ID}/resolve`));
    expect(res.statusCode).toBe(409);
    const body = parse(res) as { error: string; blockers?: string[]; nextAction?: string };
    expect(body.error).toBe('not_decision_capable');
    expect(Array.isArray(body.blockers)).toBe(true);
    expect(body.nextAction).toContain('governance focus');
    conn.close();
  });

  it('malformed body → 400 (rc-3 fail loud)', async () => {
    setupDb().close();
    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('POST', { action: 'accept_current' }), res, ctxBase(`/${EVAL_ID}/resolve`));
    expect(res.statusCode).toBe(400);
  });
});

// ── activation_approval principleId 深链（adhoc-20260921）────────────────────
// 「前往部署审批」CTA 依据条目上的 principleId 直达 /principles/:id。服务端
// 必须把 approval.artifactId 解析为 LEDGER-VALIDATED principle id（直接命中
// 也要过 hasPrinciple 校验，PR #1789 评审契约）填入既有 principleId 字段；
// 校验失败时不带该字段（UI 回退审查列表链接）。

const LINKED_ARTIFACT_ID = 'pi-art-approval-linked';
const LINKED_PRINCIPLE_ID = '6d2f3fe6-b465-4a77-ad6b-af10aac5fc7d';
const UNLINKED_ARTIFACT_ID = 'pi-art-approval-unlinked';

function setupApprovalDb(): SqliteConnection {
  const conn = setupDb();
  const db = conn.getDb();
  const now = '2026-08-30T00:00:00.000Z';
  db.prepare(
    `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(LINKED_ARTIFACT_ID, 'principle', 'task-approval-linked', LINKED_PRINCIPLE_ID, '[]', 'validated',
    JSON.stringify({ principleId: LINKED_PRINCIPLE_ID, title: '深链解析测试' }), now, now);
  // 无 source_principle_id、无 dreamer 血缘 → lineage 解析必然 unresolved
  db.prepare(
    `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(UNLINKED_ARTIFACT_ID, 'principle', 'task-approval-unlinked', null, '[]', 'validated', '{}', now, now);

  // 直接命中也必须经过 ledger 校验（评审契约）— 为 linked 用例注册真实原则，
  // 使该用例验证"真实可解析"而不是固定直通契约。结构镜像 e2e-seed 的 ledger。
  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const ledger = {
    _tree: {
      principles: {
        [LINKED_PRINCIPLE_ID]: {
          id: LINKED_PRINCIPLE_ID,
          status: 'active',
          text: '深链解析测试原则',
          triggerPattern: 'on-deep-link',
          action: '测试动作',
          evaluability: 'deterministic',
          priority: 'P1',
          scope: 'general',
          domain: '',
          valueScore: 0,
          adherenceRate: 0,
          painPreventedCount: 0,
          ruleIds: [],
          conflictsWithPrincipleIds: [],
          derivedFromPainIds: [],
          createdAt: now,
          updatedAt: now,
        },
      },
      rules: {},
    },
  };
  writeLedgerFixture(stateDir, JSON.stringify(ledger), 'utf8');
  return conn;
}

describe('GET owner-decisions: activation_approval principleId deep link', () => {
  it('pending approval whose direct hit is a real ledger principle carries its principleId', async () => {
    const conn = setupApprovalDb();
    await new SqliteApprovalQueueStore(conn).enqueue(
      { artifactId: LINKED_ARTIFACT_ID, channel: 'prompt', riskLevel: 'low', confidence: 0.9 },
      '2026-08-30T00:00:00.000Z',
    );
    conn.close();

    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    const data = parse(res).data as { items: Array<{ kind: string; taskId: string; principleId?: string }> };
    const item = data.items.find((entry) => entry.kind === 'activation_approval' && entry.taskId === LINKED_ARTIFACT_ID);
    expect(item).toBeDefined();
    expect(item?.principleId).toBe(LINKED_PRINCIPLE_ID);
  });

  it('pending approval whose direct hit is NOT in the ledger omits principleId (no dead-end deep link)', async () => {
    // 直通契约负向对照：列上有 id 但 ledger 无此原则 → 不得作为深链目标输出
    // （pre-fix 状态下该断言失败——那时直接透传列值）。
    const conn = setupApprovalDb();
    // unlinked 工件：列值为 null → 唯一可解析路径是血缘，必然 unresolved
    await new SqliteApprovalQueueStore(conn).enqueue(
      { artifactId: UNLINKED_ARTIFACT_ID, channel: 'code_tool_hook', riskLevel: 'high', confidence: 0.9 },
      '2026-08-30T00:00:00.000Z',
    );
    // stale-hit 工件：列上有 id，但 ledger 只注册了 LINKED_PRINCIPLE_ID
    const db = conn.getDb();
    const now = '2026-08-30T00:00:00.000Z';
    const STALE_ARTIFACT_ID = 'pi-art-approval-stale';
    db.prepare(
      `INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(STALE_ARTIFACT_ID, 'principle', 'task-approval-stale', 'p-stale-not-in-ledger', '[]', 'validated',
      JSON.stringify({ principleId: 'p-stale-not-in-ledger', title: '陈旧绑定' }), now, now);
    await new SqliteApprovalQueueStore(conn).enqueue(
      { artifactId: STALE_ARTIFACT_ID, channel: 'prompt', riskLevel: 'low', confidence: 0.9 },
      '2026-08-30T00:00:00.000Z',
    );
    conn.close();

    const res = makeRes();
    await handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''));
    const data = parse(res).data as { items: Array<{ kind: string; taskId: string; principleId?: string }> };
    const unlinked = data.items.find((entry) => entry.kind === 'activation_approval' && entry.taskId === UNLINKED_ARTIFACT_ID);
    expect(unlinked).toBeDefined();
    expect(unlinked?.principleId).toBeUndefined();
    const stale = data.items.find((entry) => entry.kind === 'activation_approval' && entry.taskId === STALE_ARTIFACT_ID);
    expect(stale).toBeDefined();
    expect(stale?.principleId).toBeUndefined();
  });
});

describe('GET owner-decisions: response already answered by the timeout path', () => {
  it('drops the late error write instead of throwing ERR_HTTP_HEADERS_SENT', async () => {
    // asyncHandler answers 504 after 10s while the route keeps running; a list
    // failure arriving afterwards used to re-write headers and mask the real
    // cause. Model failure is forced by making state.db unopenable.
    fs.mkdirSync(path.join(workspaceDir, '.pd', 'state.db'), { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const writes: string[] = [];
    const res = {
      statusCode: 504,
      headersSent: true,
      writableEnded: true,
      writeHead(code: number) { writes.push(`writeHead:${code}`); },
      end(chunk?: string) { writes.push(`end:${chunk ?? ''}`); },
    } as unknown as ServerResponse;

    await expect(handleOwnerDecisionsRoute(makeReq('GET'), res, ctxBase(''))).resolves.toBeUndefined();

    expect(writes).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('headers already sent');
    warn.mockRestore();
  });
});
