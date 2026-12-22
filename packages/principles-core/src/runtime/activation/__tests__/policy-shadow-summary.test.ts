import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteDecisionLedgerStore } from '../../store/rule-policy/sqlite-decision-ledger-store.js';
import { readPolicyShadowSummary } from '../policy-shadow-summary.js';
import { validPolicyArtifact } from '../../internalization/__tests__/policy-artifact-test-fixture.js';

const ACTIVATION_ID = 'act-policy-summary';
const ARTIFACT_ID = 'artifact-policy-summary';
const RULE_ID = 'rule-policy-eval';
const ACTIVATED_AT = '2026-12-09T00:00:00.000Z';

function seedActivation(workspaceDir: string): SqliteConnection {
  const connection = new SqliteConnection({ workspaceDir, readonly: false });
  const db = connection.getDb();
  db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-policy-summary', 'dreamer', 'succeeded', ?, ?)").run(ACTIVATED_AT, ACTIVATED_AT);
  db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, 'rule', 'task-policy-summary', ?, '["pi-art-dreamer-policy-summary"]', 'validated', ?, ?, ?)`)
    .run(ARTIFACT_ID, RULE_ID, JSON.stringify(validPolicyArtifact()), ACTIVATED_AT, ACTIVATED_AT);
  db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
    VALUES (?, 'idem-policy-summary', ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-policy-eval', ?, NULL)`)
    .run(ACTIVATION_ID, ARTIFACT_ID, ACTIVATED_AT);
  return connection;
}

function recordEvidence(store: SqliteDecisionLedgerStore, workspaceDir: string): void {
  const base = Date.parse(ACTIVATED_AT);
  for (let index = 0; index < 5; index += 1) {
    store.bumpApplicable({ ruleId: RULE_ID, mode: 'shadow', hostSessionId: 'session-policy-summary' }, new Date(base + index));
  }
  const decision = (input: { toolCallId: string; offset: number; exprResult: 'true' | 'false' | 'unknown'; hostKind?: 'openclaw' | 'codex' }) => store.recordDecision({
    ruleId: RULE_ID,
    ruleLineageId: 'lineage-policy-eval',
    artifactId: ARTIFACT_ID,
    activationId: ACTIVATION_ID,
    mode: 'shadow',
    hostKind: input.hostKind ?? 'openclaw',
    projectWorkspacePath: workspaceDir,
    hostSessionId: 'session-policy-summary',
    toolCallId: input.toolCallId,
    exprResult: input.exprResult,
    conclusion: input.exprResult === 'unknown' ? 'unknown' : 'observe',
    missing: { acts: [], customChecks: [] },
    trace: { conditions: [], unknownFacts: [], notes: input.exprResult === 'false' ? ['policy_conclusion:not_triggered'] : [] },
    facts: {},
    advisoryDelivered: false,
  }, new Date(base + input.offset));
  decision({ toolCallId: 'neutral-0', offset: 0, exprResult: 'false' });
  decision({ toolCallId: 'neutral-4', offset: 4, exprResult: 'false' });
  decision({ toolCallId: 'tool-policy-1', offset: 1, exprResult: 'true' });
  decision({ toolCallId: 'tool-policy-2', offset: 2, exprResult: 'true', hostKind: 'codex' });
  decision({ toolCallId: 'tool-policy-3', offset: 3, exprResult: 'unknown' });
}

describe('readPolicyShadowSummary', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-shadow-summary-'));
  });

  afterEach(() => {
    fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('summarizes non-zero decision-ledger evidence and documents the counter/decision-row denominator semantics', () => {
    const connection = seedActivation(workspaceDir);
    const store = new SqliteDecisionLedgerStore(connection);
    recordEvidence(store, workspaceDir);
    connection.close();

    const summary = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: ACTIVATION_ID, now: '2026-12-09T00:00:01.000Z' });

    expect(summary).toMatchObject({
      observed: 4,
      applicableJudgments: 4,
      matched: 1,
      neutralControl: 2,
      triggerRate: 0.25,
      unknownRate: 0.25,
      errors: 0,
      firstObservedAt: ACTIVATED_AT,
      lastObservedAt: '2026-12-09T00:00:00.004Z',
    });
    expect(summary.unavailableReason).toBeUndefined();
    expect(summary.trial).toBeUndefined();
    const verify = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const rows = verify.getDb().prepare("SELECT COUNT(*) AS n FROM policy_decisions WHERE activation_id = ? AND mode = 'shadow'").get(ACTIVATION_ID) as { n: number };
      expect(rows.n).toBe(5);
      expect(summary.applicableJudgments).toBe(4);
    } finally {
      verify.close();
    }
  });

  it('reads the selected host’s complete evidence window', () => {
    const connection = seedActivation(workspaceDir);
    recordEvidence(new SqliteDecisionLedgerStore(connection), workspaceDir);
    connection.close();

    const now = '2026-12-09T00:00:01.000Z';
    const summary = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'codex', activationId: ACTIVATION_ID, now });
    expect(summary).toMatchObject({
      observed: 1, applicableJudgments: 1, matched: 1, neutralControl: 0,
      firstObservedAt: '2026-12-09T00:00:00.002Z', lastObservedAt: '2026-12-09T00:00:00.002Z',
    });
    expect(summary.unavailableReason).toBeUndefined();
    expect(readPolicyShadowSummary({ workspaceDir, targetHostKind: 'workbuddy', activationId: ACTIVATION_ID, now }))
      .toMatchObject({ observed: 0, matched: 0, firstObservedAt: null, lastObservedAt: null });
  });

  it('distinguishes an unresolved host from measured zero', () => {
    for (const targetHostKind of [undefined, 'host-unresolved']) {
      const summary = readPolicyShadowSummary({ workspaceDir, targetHostKind, activationId: ACTIVATION_ID });
      expect(summary).toMatchObject({ observed: null, unavailableReason: 'policy_shadow_target_host_unresolved' });
    }
  });

  it('documents aggregate-counter boundary overcount instead of inventing proration the schema cannot prove', () => {
    const connection = seedActivation(workspaceDir);
    const store = new SqliteDecisionLedgerStore(connection);
    const activatedMs = Date.parse(ACTIVATED_AT);
    store.bumpApplicable({ ruleId: RULE_ID, mode: 'shadow', hostSessionId: 'session-policy-summary' }, new Date(activatedMs - 1000));
    store.bumpApplicable({ ruleId: RULE_ID, mode: 'shadow', hostSessionId: 'session-policy-summary' }, new Date(activatedMs + 1000));
    connection.close();

    const summary = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: ACTIVATION_ID, now: '2026-12-09T00:00:02.000Z' });

    expect(summary.observed).toBeNull();
    expect(summary.unavailableReason).toBe('policy_shadow_aggregate_only');
  });

  it('keeps the eighth day in first promotion evidence and excludes future calls', () => {
    const connection = seedActivation(workspaceDir);
    const ledger = new SqliteDecisionLedgerStore(connection);
    for (const day of [0, 1, 7, 8]) {
      ledger.recordApplicable({
        ruleId: RULE_ID, ruleLineageId: 'lineage-policy-eval', artifactId: ARTIFACT_ID,
        activationId: ACTIVATION_ID, mode: 'shadow', hostKind: 'openclaw',
        projectWorkspacePath: workspaceDir, hostSessionId: 'one-session', toolCallId: 'call-' + day,
        exprResult: 'true', conclusion: 'block', missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] }, facts: {}, advisoryDelivered: false,
      }, new Date(Date.parse(ACTIVATED_AT) + day * 86400000));
    }
    connection.close();
    expect(readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: ACTIVATION_ID, now: '2026-12-16T12:00:00.000Z' }))
      .toMatchObject({ observed: 3, matched: 3, neutralControl: 0 });
  });

  it('returns a measured zero summary for a fresh activation with no evidence', () => {
    const connection = seedActivation(workspaceDir);
    connection.close();

    const summary = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: ACTIVATION_ID, now: '2026-12-09T00:00:01.000Z' });

    expect(summary).toMatchObject({ observed: 0, applicableJudgments: 0, matched: 0, neutralControl: 0, triggerRate: 0, unknownRate: 0 });
    expect(summary.unavailableReason).toBeUndefined();
  });

  it('does not let retention pruning of a prior shadow activation block a restored shadow activation in the same session', () => {
    const connection = seedActivation(workspaceDir);
    const db = connection.getDb();
    const ledger = new SqliteDecisionLedgerStore(connection);
    const nowMs = Date.now();
    const oldActivatedAt = new Date(nowMs - 20 * 86400000).toISOString();
    const oldDecisionAt = new Date(nowMs - 19 * 86400000);
    const oldDeactivatedAt = new Date(nowMs - 18 * 86400000).toISOString();
    const restoredActivatedAt = new Date(nowMs - 600000).toISOString();
    const newDecisionAt = new Date(nowMs - 300000);
    const brokenBumpAt = new Date(nowMs - 120000);
    const readAt = new Date(nowMs).toISOString();

    db.prepare('UPDATE activations SET activated_at = ?, deactivated_at = ? WHERE activation_id = ?')
      .run(oldActivatedAt, oldDeactivatedAt, ACTIVATION_ID);
    ledger.recordApplicable({
      ruleId: RULE_ID, ruleLineageId: 'lineage-policy-eval', artifactId: ARTIFACT_ID,
      activationId: ACTIVATION_ID, mode: 'shadow', hostKind: 'openclaw',
      projectWorkspacePath: workspaceDir, hostSessionId: 'reused-session', toolCallId: 'old-call-1',
      exprResult: 'true', conclusion: 'observe', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: {}, advisoryDelivered: false,
    }, oldDecisionAt);
    const restoredId = 'act-policy-summary-restored';
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES (?, 'idem-policy-summary-restored', ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-policy-eval', ?, NULL)`)
      .run(restoredId, ARTIFACT_ID, restoredActivatedAt);
    // Exercise the real retention purge on the prior activation's decision row while the session counter remains.
    expect(ledger.purgeDecisionsOlderThan(new Date(nowMs - 10 * 86400000)).purged).toBe(1);

    ledger.recordApplicable({
      ruleId: RULE_ID, ruleLineageId: 'lineage-policy-eval', artifactId: ARTIFACT_ID,
      activationId: restoredId, mode: 'shadow', hostKind: 'openclaw',
      projectWorkspacePath: workspaceDir, hostSessionId: 'reused-session', toolCallId: 'new-call-1',
      exprResult: 'false', conclusion: 'observe', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: ['policy_conclusion:not_triggered'] }, facts: {}, advisoryDelivered: false,
    }, newDecisionAt);
    connection.close();

    const summary = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: restoredId, now: readAt });
    expect(summary).toMatchObject({ observed: 1, applicableJudgments: 1, matched: 0, neutralControl: 1 });
    expect(summary.unavailableReason).toBeUndefined();

    // If the restored activation itself gains a counter-only bump without a decision row, still fail closed.
    const conn2 = new SqliteConnection({ workspaceDir, readonly: false });
    new SqliteDecisionLedgerStore(conn2).bumpApplicable(
      { ruleId: RULE_ID, mode: 'shadow', hostSessionId: 'reused-session' },
      brokenBumpAt,
    );
    conn2.close();
    const broken = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: restoredId, now: readAt });
    expect(broken.observed).toBeNull();
    expect(broken.unavailableReason).toBe('policy_shadow_aggregate_only');
  });

  it('preserves decisions belonging to an active shadow activation during retention purge', () => {
    const connection = seedActivation(workspaceDir);
    const db = connection.getDb();
    const ledger = new SqliteDecisionLedgerStore(connection);
    const nowMs = Date.now();
    const oldActivatedAt = new Date(nowMs - 12 * 86400000).toISOString();
    const oldDecisionAt = new Date(nowMs - 10 * 86400000);
    db.prepare('UPDATE activations SET activated_at = ?, deactivated_at = NULL WHERE activation_id = ?')
      .run(oldActivatedAt, ACTIVATION_ID);
    ledger.recordApplicable({
      ruleId: RULE_ID, ruleLineageId: 'lineage-policy-eval', artifactId: ARTIFACT_ID,
      activationId: ACTIVATION_ID, mode: 'shadow', hostKind: 'openclaw',
      projectWorkspacePath: workspaceDir, hostSessionId: 'active-shadow-session', toolCallId: 'old-active-call-1',
      exprResult: 'true', conclusion: 'observe', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: {}, advisoryDelivered: false,
    }, oldDecisionAt);

    // Nothing is deleted, and the result reports the kept row instead of hiding it.
    expect(ledger.purgeDecisionsOlderThan(new Date(nowMs - 8 * 86400000))).toEqual({ purged: 0, retainedForActiveShadow: { activations: 1, decisions: 1 } });
    connection.close();

    const summary = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: ACTIVATION_ID, now: new Date(nowMs).toISOString() });
    expect(summary.unavailableReason).toBeUndefined();
    expect(summary).toMatchObject({ observed: 1, matched: 1 });
  });
});
