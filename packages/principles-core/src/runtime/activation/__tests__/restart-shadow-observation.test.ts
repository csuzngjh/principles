/**
 * `restart_shadow_observation` end to end at the store + summary boundary.
 *
 * A shadow activation whose early detail rows were purged by a retention sweep that ran before
 * the active-shadow exemption can never pass the evidence gap check again: its session counter
 * outlives the rows it counts. The Owner restarts the observation instead. This proves the
 * restart actually clears `policy_shadow_aggregate_only` for the new window — including when a
 * host that still holds the pre-restart policy list records one more decision against the
 * closed activation in the same long-lived session.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteDecisionLedgerStore } from '../../store/rule-policy/sqlite-decision-ledger-store.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { readPolicyShadowSummary } from '../policy-shadow-summary.js';
import type { ActivationDecisionRecord } from '../activation-control-types.js';
import { validPolicyArtifact } from '../../internalization/__tests__/policy-artifact-test-fixture.js';

const DAY_MS = 86400000;
const RULE_ID = 'rule-policy-eval';
const ARTIFACT_ID = 'artifact-restart-observation';
const OLD_ACTIVATION_ID = 'act-shadow-before-restart';
const NEW_ACTIVATION_ID = 'act-shadow-after-restart';
const SESSION = 'long-lived-host-session';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function decisionInput(workspaceDir: string, activationId: string, toolCallId: string) {
  return {
    ruleId: RULE_ID, ruleLineageId: 'lineage-policy-eval', artifactId: ARTIFACT_ID, activationId, mode: 'shadow' as const,
    hostKind: 'openclaw' as const, projectWorkspacePath: workspaceDir, hostSessionId: SESSION, toolCallId,
    exprResult: 'false' as const, conclusion: 'observe' as const, missing: { acts: [], customChecks: [] },
    trace: { conditions: [], unknownFacts: [], notes: ['policy_conclusion:not_triggered'] }, facts: {}, advisoryDelivered: false,
  };
}

describe('restart_shadow_observation', () => {
  it('opens a readable evidence window after retention poisoned the previous one, even when the closed activation receives a late decision', async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'pd-shadow-restart-'));
    tempDirs.push(workspaceDir);
    const connection = new SqliteConnection({ workspaceDir, readonly: false });
    const db = connection.getDb();
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const activatedAt = new Date(nowMs - 12 * DAY_MS).toISOString();
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-restart', 'dreamer', 'succeeded', ?, ?)").run(activatedAt, activatedAt);
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES (?, 'rule', 'task-restart', ?, '["pi-art-restart"]', 'validated', ?, ?, ?)`)
      .run(ARTIFACT_ID, RULE_ID, JSON.stringify(validPolicyArtifact()), activatedAt, activatedAt);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at) VALUES (?, 'idem-shadow-before-restart', ?, 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-policy-eval', ?, NULL)`)
      .run(OLD_ACTIVATION_ID, ARTIFACT_ID, activatedAt);
    db.prepare(`INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at) VALUES (?, 'eligible', NULL, 1, ?)`)
      .run(OLD_ACTIVATION_ID, activatedAt);
    const ledger = new SqliteDecisionLedgerStore(connection);

    // The state an upgraded workspace is already in: a sweep that ran before the active-shadow
    // exemption removed the session's only detail row while its counter stayed.
    ledger.recordApplicable(decisionInput(workspaceDir, OLD_ACTIVATION_ID, 'old-1'), new Date(nowMs - 10 * DAY_MS));
    expect(db.prepare('DELETE FROM policy_decisions WHERE activation_id = ?').run(OLD_ACTIVATION_ID).changes).toBe(1);
    const poisoned = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: OLD_ACTIVATION_ID, now });
    expect(poisoned).toMatchObject({ observed: null, unavailableReason: 'policy_shadow_aggregate_only' });

    const restart: ActivationDecisionRecord = {
      decisionId: 'decision-restart-1',
      subject: { kind: 'activation', activationId: OLD_ACTIVATION_ID, artifactId: ARTIFACT_ID, artifactDigest: 'sha256:artifact' },
      decision: 'recover_to_shadow',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'console_token', credentialId: 'console-1' },
      reasonCode: 'restart_shadow_observation',
      note: 'The previous observation window can no longer be evaluated.',
      evidenceSnapshotId: null,
      decidedAt: new Date(nowMs - 60_000).toISOString(),
    };
    await expect(new SqliteActivationSafetyStore(connection).recoverToShadow(restart, { expectedControlVersion: 1, newActivationId: NEW_ACTIVATION_ID, idempotencyKey: 'restart-key-1' }))
      .resolves.toMatchObject({ sourceActivationId: OLD_ACTIVATION_ID, shadowActivationId: NEW_ACTIVATION_ID });

    // A host that still holds the pre-restart policy list records its last call against the
    // activation that was just closed, in the same session.
    ledger.recordApplicable(decisionInput(workspaceDir, OLD_ACTIVATION_ID, 'late-1'), new Date(nowMs - 30_000));

    // The fresh window must stay readable: that late row belongs to the old window and is not a
    // gap in the new one. Restoring an activation_id predicate in the gap check brings this back.
    const fresh = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: NEW_ACTIVATION_ID, now });
    expect(fresh.unavailableReason).toBeUndefined();
    expect(fresh).toMatchObject({ observed: 0, matched: 0 });

    // The new window starts its evidence budget from zero and accumulates normally.
    ledger.recordApplicable(decisionInput(workspaceDir, NEW_ACTIVATION_ID, 'new-1'), new Date(nowMs - 20_000));
    const accumulating = readPolicyShadowSummary({ workspaceDir, targetHostKind: 'openclaw', activationId: NEW_ACTIVATION_ID, now });
    expect(accumulating.unavailableReason).toBeUndefined();
    expect(accumulating).toMatchObject({ observed: 1, matched: 0, neutralControl: 1 });
    connection.close();
  });
});
