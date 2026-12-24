import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteDecisionLedgerStore } from '../../store/rule-policy/sqlite-decision-ledger-store.js';
import { readPolicyShadowSummary } from '../policy-shadow-summary.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { computeArtifactDigest } from '../promotion-evidence-snapshot.js';
import { evaluateRuleCodePromotionReadiness, REQUIRED_PROMOTION_CHECK_IDS } from '../promotion-readiness-evaluator.js';
import type { PromotionEvidenceSnapshot } from '../rulecode-owner-decision-service.js';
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


  it.each(['complete', 'unpaired_then_paired', 'uncertain_equal_counts', 'overlapping_deletion'] as const)(
    'recovery after promotion and retention distinguishes complete current evidence from %s',
    async (scenario) => {
      const connection = seedActivation(workspaceDir);
      const db = connection.getDb();
      const ledger = new SqliteDecisionLedgerStore(connection);
      const safety = new SqliteActivationSafetyStore(connection);
      const nowMs = Date.now();
      const day = 86400000;
      const at = (offsetDays: number) => new Date(nowMs + offsetDays * day);
      const activatedAt = at(-30).toISOString();
      const recoveredAt = at(-12).toISOString();
      const restoredId = 'act-policy-promoted-recovery';
      const input = (activationId: string, toolCallId: string, exprResult: 'true' | 'false') => ({
        ruleId: RULE_ID, ruleLineageId: 'lineage-policy-eval', artifactId: ARTIFACT_ID,
        activationId, mode: 'shadow' as const, hostKind: 'openclaw' as const,
        projectWorkspacePath: workspaceDir, hostSessionId: 'continuing-session', toolCallId,
        exprResult, conclusion: 'observe' as const, missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: exprResult === 'false' ? ['policy_conclusion:not_triggered'] : [] },
        facts: {}, advisoryDelivered: false,
      });
      const summary = (activationId: string, now: string) => readPolicyShadowSummary({
        workspaceDir, targetHostKind: 'openclaw', activationId, now,
      });
      const checks = REQUIRED_PROMOTION_CHECK_IDS.map(checkId => ({ checkId, status: 'passed' as const }));
      try {
        db.prepare('UPDATE activations SET activated_at = ? WHERE activation_id = ?').run(activatedAt, ACTIVATION_ID);
        db.prepare("INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at) VALUES (?, 'eligible', NULL, 1, ?)").run(ACTIVATION_ID, activatedAt);
        const artifact = await new SqlitePIArtifactStore(connection).getArtifactById(ARTIFACT_ID);
        if (artifact === null) throw new Error('missing policy fixture artifact');
        const artifactDigest = computeArtifactDigest(artifact);
        const subject = { kind: 'activation' as const, activationId: ACTIVATION_ID, artifactId: ARTIFACT_ID, artifactDigest };
        const owner = { kind: 'configured_owner' as const, ownerId: 'owner-1' };
        const authentication = { method: 'console_token' as const, credentialId: 'console-1' };
        for (let index = 0; index < 6; index += 1) {
          ledger.recordApplicable(input(ACTIVATION_ID, 'old-' + index, index === 0 ? 'false' : 'true'), at(-29 + index / 100));
        }
        const promotedAt = at(-28).toISOString();
        const evidenceSnapshot: PromotionEvidenceSnapshot = {
          snapshotId: 'snapshot-promote-1', snapshotDigest: 'sha256:snapshot', artifactDigest,
          lineageRefs: ['task-policy-summary'], hostRuntimeVersion: 'test', safetyGateResults: checks,
          shadowSummary: summary(ACTIVATION_ID, promotedAt), configurationVersion: 'test',
          redaction: { version: 'test', rawParametersStored: false }, createdAt: promotedAt,
        };
        expect(evaluateRuleCodePromotionReadiness({ evaluationId: 'readiness-old', artifactId: ARTIFACT_ID, artifactDigest, evidenceSnapshot, checks }).status).toBe('ready');
        await safety.commitPromotion({
          decision: {
            decisionId: 'promote-1', subject, decision: 'promote_live', principal: owner, authentication,
            reasonCode: 'owner_accepts_shadow_evidence', note: 'Reviewed', evidenceSnapshotId: evidenceSnapshot.snapshotId,
            enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 }, decidedAt: promotedAt,
          },
          evidenceSnapshot, readinessEvaluationId: 'readiness-old', evidenceSnapshotDigest: evidenceSnapshot.snapshotDigest,
          expectedControlVersion: 1, idempotencyKey: 'promote-key',
        });
        await safety.safetyIsolate({
          decisionId: 'isolate-1', subject, decision: 'safety_isolate',
          principal: { kind: 'system_safety', policyVersion: 'test' }, authentication: { method: 'system' },
          reasonCode: 'host_liveness_risk', note: 'Synthetic safety isolation', evidenceSnapshotId: 'snapshot-promote-1', decidedAt: at(-13).toISOString(),
        }, 2);
        await safety.recoverToShadow({
          decisionId: 'recover-1', subject, decision: 'recover_to_shadow', principal: owner, authentication,
          reasonCode: 'owner_requests_revalidation', note: 'Collect new evidence', evidenceSnapshotId: null, decidedAt: recoveredAt,
        }, { expectedControlVersion: 3, newActivationId: restoredId, idempotencyKey: 'recover-key' });
        expect(db.prepare('SELECT action, promoted_at, deactivated_at FROM activations WHERE activation_id = ?').get(ACTIVATION_ID))
          .toEqual({ action: 'code_tool_hook_live_activate', promoted_at: promotedAt, deactivated_at: recoveredAt });
        // An old cached host list may emit one late shadow judgment after recovery.
        if (scenario === 'overlapping_deletion') {
          ledger.recordApplicable(input(ACTIVATION_ID, 'late-old', 'true'), at(-11.9));
        }
        expect(ledger.purgeDecisionsOlderThan(at(-10)).purged).toBe(scenario === 'overlapping_deletion' ? 7 : 6);
        for (let index = 0; index < 6; index += 1) {
          ledger.recordApplicable(input(restoredId, 'new-' + index, index === 0 ? 'false' : 'true'), at(-11 + index / 100));
        }
        if (scenario === 'unpaired_then_paired' || scenario === 'uncertain_equal_counts') {
          ledger.bumpApplicable({ ruleId: RULE_ID, mode: 'shadow', hostSessionId: 'continuing-session' }, at(-0.7));
          if (scenario === 'uncertain_equal_counts') {
            // Standalone writes cannot establish which judgment the counter counts.
            ledger.recordDecision(input(restoredId, 'unpaired-detail', 'false'), at(-0.7));
          }
          // A later complete pair may not hide the earlier unpaired judgment.
          ledger.recordApplicable(input(restoredId, 'new-later', 'true'), at(-0.5));
        }
        const readAt = at(0).toISOString();
        const current = summary(restoredId, readAt);
        const readiness = evaluateRuleCodePromotionReadiness({
          evaluationId: 'readiness-new', artifactId: ARTIFACT_ID, artifactDigest, checks,
          evidenceSnapshot: { ...evidenceSnapshot, shadowSummary: current, createdAt: readAt },
        });
        if (scenario === 'complete') {
          expect(db.prepare('SELECT applicable_count FROM policy_session_counters WHERE rule_id = ? AND mode = ? AND host_session_id = ?')
            .get(RULE_ID, 'shadow', 'continuing-session')).toEqual({ applicable_count: 12 });
          expect(db.prepare('SELECT deleted_count, uncertain FROM policy_decision_retention WHERE rule_id = ? AND mode = ? AND host_session_id = ?')
            .get(RULE_ID, 'shadow', 'continuing-session')).toEqual({ deleted_count: 6, uncertain: 0 });
          expect(current).toMatchObject({ observed: 6, applicableJudgments: 6, matched: 5, neutralControl: 1 });
          expect(current.unavailableReason).toBeUndefined();
          expect(readiness.status).toBe('ready');
        } else {
          expect(current).toMatchObject({ observed: null, unavailableReason: 'policy_shadow_aggregate_only' });
          expect(readiness.status).toBe('unavailable');
        }
      } finally {
        connection.close();
      }
    },
  );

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
