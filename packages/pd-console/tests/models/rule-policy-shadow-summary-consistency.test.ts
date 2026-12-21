import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteConnection, readPolicyShadowSummary } from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { ActivationsConsoleModel } from '../../src/server/models/ActivationsConsoleModel.js';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';

const ACTIVATION_ID = 'act-policy-console-consistency';
const ARTIFACT_ID = 'artifact-policy-console-consistency';
const RULE_ID = 'rule-policy-console';
const ACTIVATED_AT = '2026-12-09T00:00:00.000Z';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

describe('Console RulePolicy shadow-summary consistency', () => {
  let tempDir = '';
  let workspaceDir = '';
  let model: ActivationsConsoleModel;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-console-summary-'));
    workspaceDir = path.join(tempDir, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const connection = new SqliteConnection({ workspaceDir, readonly: false });
    const db = connection.getDb();
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-policy-console-consistency', 'dreamer', 'succeeded', ?, ?)").run(ACTIVATED_AT, ACTIVATED_AT);
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, 'rule', 'task-policy-console-consistency', ?, '["pi-art-dreamer-consistency"]', 'validated', ?, ?, ?)`)
      .run(ARTIFACT_ID, RULE_ID, JSON.stringify(validPolicyArtifact()), ACTIVATED_AT, ACTIVATED_AT);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
      VALUES (?, 'idem-policy-console-consistency', ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-policy-console', ?, NULL)`)
      .run(ACTIVATION_ID, ARTIFACT_ID, ACTIVATED_AT);
    db.prepare('INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES (?, ?, ?, ?)')
      .run(ACTIVATION_ID, 'eligible', 1, ACTIVATED_AT);

    const ledger = new SqliteDecisionLedgerStore(connection);
    const base = Date.parse(ACTIVATED_AT);
    for (let index = 0; index < 5; index += 1) {
      ledger.bumpApplicable({ ruleId: RULE_ID, mode: 'shadow', hostSessionId: 'session-policy-console-consistency' }, new Date(base + index));
    }
    for (const [toolCallId, offset, exprResult] of [['tool-console-1', 1, 'true'], ['tool-console-2', 2, 'true'], ['tool-console-3', 3, 'unknown'], ['neutral-0', 0, 'false'], ['neutral-4', 4, 'false']] as const) {
      ledger.recordDecision({
        ruleId: RULE_ID, ruleLineageId: 'lineage-policy-console', artifactId: ARTIFACT_ID, activationId: ACTIVATION_ID,
        mode: 'shadow', hostKind: 'openclaw', projectWorkspacePath: workspaceDir, hostSessionId: 'session-policy-console-consistency', toolCallId,
        exprResult, conclusion: exprResult === 'unknown' ? 'unknown' : 'observe', missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: exprResult === 'false' ? ['policy_conclusion:not_triggered'] : [] }, facts: {}, advisoryDelivered: false,
      }, new Date(base + offset));
    }
    connection.close();
    model = new ActivationsConsoleModel(workspaceDir);
  });

  afterEach(() => {
    model.dispose();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('uses the shared decision-ledger summary measurements in Owner review', { timeout: 20_000 }, async () => {
    const review = await model.getOwnerReview(ACTIVATION_ID);
    const direct = readPolicyShadowSummary({ workspaceDir, activationId: ACTIVATION_ID, targetHostKind: 'openclaw' });
    const summary: unknown = review.readiness.evidenceSnapshot.shadowSummary;
    if (!isRecord(summary)) throw new Error('shadow summary missing');

    expect({
      observed: summary.observed,
      applicableJudgments: summary.applicableJudgments,
      matched: summary.matched,
      neutralControl: summary.neutralControl,
      triggerRate: summary.triggerRate,
      unknownRate: summary.unknownRate,
      firstObservedAt: summary.firstObservedAt,
      lastObservedAt: summary.lastObservedAt,
    }).toEqual({
      observed: direct.observed,
      applicableJudgments: direct.applicableJudgments,
      matched: direct.matched,
      neutralControl: direct.neutralControl,
      triggerRate: direct.triggerRate,
      unknownRate: direct.unknownRate,
      firstObservedAt: direct.firstObservedAt,
      lastObservedAt: direct.lastObservedAt,
    });
    expect(direct).toMatchObject({ observed: 5, applicableJudgments: 5, matched: 2, neutralControl: 2, triggerRate: 0.4, unknownRate: 0.2 });
  });
});
