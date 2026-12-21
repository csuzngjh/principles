/**
 * Task 2.3 (requirement 1.6): across consecutive Owner continue_observing decisions the rule stays
 * evaluable AND its effective enforcement (what parseActivePolicy loads from the decision row the
 * production gate binds) is unchanged. Real SQLite; the writer is the core store the Console uses.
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

  it('an explicit enforcement becomes the new effective one and the next inherit-only call keeps it', async () => {
    const { artifactId, activationId } = await seedPolicy(workspace.connection, { ruleId: 'rule-seq-2', action: 'code_tool_hook_shadow_activate', enforcement: OBSERVE });
    const db = workspace.connection.getDb();
    await continueObserving(activationId, artifactId, 1, REMIND);
    expect(effectiveEnforcement(activationId, artifactId)).toEqual(REMIND);
    await continueObserving(activationId, artifactId, 2);
    expect(evaluateRuleActivation(db, activationId, artifactId)).toEqual({ evaluable: true });
    expect(effectiveEnforcement(activationId, artifactId)).toEqual(REMIND);
  });
});
