/**
 * Task 2.3 (requirement 1.6): across consecutive Owner continue_observing decisions the rule stays
 * evaluable AND its effective enforcement (what parseActivePolicy loads from the decision row the
 * production gate binds) is the approved level. Real SQLite; the writer is the core store the Console uses.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteActivationSafetyStore, computeArtifactDigest, mapPiArtifactRow, type PiArtifactRow } from '@principles/core/runtime';
import { LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL } from '../src/rule-decision-selector.js';
import { evaluateRuleActivation } from '../src/rule-activation-evaluability.js';
import { isPolicyArtifactContent, parseActivePolicy, type PolicyMode } from '../src/rule-policy-active.js';
import { createWorkspace, removeWorkspace, seedPolicy, type EnforcementSeed, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const OBSERVE: EnforcementSeed = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };
const REMIND: EnforcementSeed = { start: 'remind', escalateAfterReminders: 2, waiverQuota: 3 };

let workspace: Workspace;
beforeEach(() => { workspace = createWorkspace(); });
afterEach(() => { removeWorkspace(workspace); });

function effectiveEnforcement(activationId: string, artifactId: string): unknown {
  const db = workspace.connection.getDb();
  const row = db.prepare(`
    SELECT a.action, p.content_json, p.source_rule_id, d.enforcement_json
    FROM activations a JOIN pi_artifacts p ON a.artifact_id = p.artifact_id
    LEFT JOIN activation_decisions d ON d.rowid = (${LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL})
    WHERE a.activation_id = ? AND a.artifact_id = ?
  `).get(activationId, artifactId) as { action: string; content_json: string; source_rule_id: string | null; enforcement_json: string | null };
  const content: unknown = JSON.parse(row.content_json);
  if (!isPolicyArtifactContent(content)) throw new Error('fixture artifact is not a policy');
  const mode: PolicyMode = 'shadow';
  const parsed = parseActivePolicy({ activationId, artifactId, sourceRuleId: row.source_rule_id, mode }, content, row.enforcement_json);
  if (!parsed.ok) throw new Error(`policy not loadable: ${parsed.fault.reason}`);
  return parsed.active.enforcement;
}

async function continueObserving(activationId: string, artifactId: string, n: number, enforcement?: EnforcementSeed): Promise<void> {
  const db = workspace.connection.getDb();
  const artifactRow: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(artifactId);
  const digest = computeArtifactDigest(mapPiArtifactRow(artifactRow as PiArtifactRow));
  await new SqliteActivationSafetyStore(workspace.connection).recordOwnerDecision({
    decisionId: `decision-continue-${n}`,
    subject: { kind: 'activation', activationId, artifactId, artifactDigest: digest },
    decision: 'continue_observing', principal: { kind: 'configured_owner', ownerId: 'owner-test' },
    authentication: { method: 'console_token', credentialId: 'cred-test' },
    reasonCode: 'continue-observing', note: null, evidenceSnapshotId: null,
    decidedAt: `2026-12-06T00:00:0${n}.000Z`,
    ...(enforcement === undefined ? {} : { enforcement }),
  }, `continue-key-${n}`);
}

describe('consecutive continue_observing keeps the effective enforcement (requirement 1.6)', () => {
  it('two inherit-only calls: evaluable stays true and the enforcement equals the original', async () => {
    const { artifactId, activationId } = await seedPolicy(workspace.connection, { ruleId: 'rule-seq', action: 'code_tool_hook_shadow_activate', enforcement: REMIND });
    const db = workspace.connection.getDb();
    expect(evaluateRuleActivation(db, activationId, artifactId)).toEqual({ evaluable: true });
    const original = effectiveEnforcement(activationId, artifactId);
    expect(original).toEqual(REMIND);
    for (const n of [1, 2]) {
      await continueObserving(activationId, artifactId, n);
      expect(evaluateRuleActivation(db, activationId, artifactId)).toEqual({ evaluable: true });
      expect(effectiveEnforcement(activationId, artifactId)).toEqual(original);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM activation_decisions WHERE activation_id = ?').get(activationId)).toEqual({ n: 3 });
  });

  // SPEC-PD-RULE-POLICY-IMPACT-001 R1 narrows the contract this file used to pin: an explicit
  // enforcement on continue_observing no longer replaces the approved level. The new row would
  // become the value every later reader selects as the Owner's choice, so changing the level is
  // an approval and goes through recovery or promotion, not through "keep observing".
  it('an explicit level other than the approved one is refused and writes nothing; the next inherit-only call keeps the approved level', async () => {
    const { artifactId, activationId } = await seedPolicy(workspace.connection, { ruleId: 'rule-seq-2', action: 'code_tool_hook_shadow_activate', enforcement: OBSERVE });
    const db = workspace.connection.getDb();
    await expect(continueObserving(activationId, artifactId, 1, REMIND)).rejects.toMatchObject({
      code: 'policy_enforcement_change_requires_reapproval',
      detail: { reason: 'approved_level_change', allowedStarts: ['observe'] },
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM activation_decisions WHERE activation_id = ?').get(activationId)).toEqual({ n: 1 });
    expect(evaluateRuleActivation(db, activationId, artifactId)).toEqual({ evaluable: true });
    expect(effectiveEnforcement(activationId, artifactId)).toEqual(OBSERVE);
    await continueObserving(activationId, artifactId, 2);
    expect(effectiveEnforcement(activationId, artifactId)).toEqual(OBSERVE);
  });

  it('an explicit level that repeats the approved one is accepted', async () => {
    const { artifactId, activationId } = await seedPolicy(workspace.connection, { ruleId: 'rule-seq-3', action: 'code_tool_hook_shadow_activate', enforcement: OBSERVE });
    const db = workspace.connection.getDb();
    await continueObserving(activationId, artifactId, 1, OBSERVE);
    expect(evaluateRuleActivation(db, activationId, artifactId)).toEqual({ evaluable: true });
    expect(effectiveEnforcement(activationId, artifactId)).toEqual(OBSERVE);
  });

  it('an approved level that cannot act where the rule is judged is not carried forward: inherit and explicit are both refused and write nothing', async () => {
    // The fixture rule is judged before a write, where pushback has no branch (the reply has not
    // been sent yet). Seeding such a level stands in for a rule approved before this check existed.
    const PUSHBACK: EnforcementSeed = { start: 'pushback', escalateAfterReminders: null, waiverQuota: 0 };
    const { artifactId, activationId } = await seedPolicy(workspace.connection, { ruleId: 'rule-seq-4', action: 'code_tool_hook_shadow_activate', enforcement: PUSHBACK });
    const db = workspace.connection.getDb();
    for (const [n, explicit] of [[1, undefined], [2, REMIND], [3, PUSHBACK]] as const) {
      await expect(continueObserving(activationId, artifactId, n, explicit), `step ${n}`).rejects.toMatchObject({
        code: 'policy_enforcement_incompatible',
        detail: { reason: 'incompatible_enforcement', allowedStarts: ['observe', 'remind', 'block'] },
      });
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM activation_decisions WHERE activation_id = ?').get(activationId)).toEqual({ n: 1 });
    expect(effectiveEnforcement(activationId, artifactId)).toEqual(PUSHBACK);
  });
});
