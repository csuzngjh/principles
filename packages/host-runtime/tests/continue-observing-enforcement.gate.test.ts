/**
 * RED-first test for spec rule-policy-continue-observing-enforcement (task 1.2), production gate.
 * Real sequence on a real SQLite workspace: shadow RulePolicy approved WITH enforcement (observe),
 * the Owner's continue_observing (no enforcement) recorded through the real core store
 * (SqliteActivationSafetyStore.recordOwnerDecision, the same writer the Console model uses), then
 * the production RuleHost gate judges a write-class request. The gate must keep evaluating the rule
 * and persist a policy decision row.
 *
 * Cross-package limit: this test lives in host-runtime and uses the core store as the writer; the
 * Console model half is covered in packages/pd-console/tests/integration/continue-observing-enforcement.console.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteActivationSafetyStore, computeArtifactDigest, mapPiArtifactRow, type PiArtifactRow } from '@principles/core/runtime';
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
import { evaluateRuleActivation } from '../src/rule-activation-evaluability.js';
import {
  SESSION,
  createWorkspace,
  removeWorkspace,
  seedPolicy,
  writeEvent,
  type Workspace,
} from './helpers/rule-policy-gate-fixture.js';

const OBSERVE = { start: 'observe' as const, escalateAfterReminders: null, waiverQuota: 0 };
let workspace: Workspace;
beforeEach(() => { workspace = createWorkspace(); });
afterEach(() => { removeWorkspace(workspace); });

describe('production gate after Owner continue_observing without enforcement (task 1.2)', () => {
  it('still evaluates the shadow rule and writes a policy_decisions row', async () => {
    const { artifactId, activationId } = await seedPolicy(workspace.connection, {
      ruleId: 'rule-continue', action: 'code_tool_hook_shadow_activate', enforcement: OBSERVE,
    });
    const db = workspace.connection.getDb();
    expect(evaluateRuleActivation(db, activationId, artifactId)).toEqual({ evaluable: true });

    const artifactRow: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(artifactId);
    const digest = computeArtifactDigest(mapPiArtifactRow(artifactRow as PiArtifactRow));
    await new SqliteActivationSafetyStore(workspace.connection).recordOwnerDecision({
      decisionId: 'decision-continue-1',
      subject: { kind: 'activation', activationId, artifactId, artifactDigest: digest },
      decision: 'continue_observing', principal: { kind: 'configured_owner', ownerId: 'owner-test' },
      authentication: { method: 'console_token', credentialId: 'cred-test' },
      reasonCode: 'continue-observing', note: null, evidenceSnapshotId: null,
      decidedAt: '2026-12-06T00:00:00.000Z',
    }, 'continue-observing-key-1');

    const gate = createProductionRuleHostGate({ hostKind: 'codex', projectDir: workspace.project });
    const result = await gate(writeEvent(workspace));
    expect(result.decision).toBe('allow');
    expect(JSON.stringify(result.metadata?.evaluationFaults ?? [])).not.toContain('enforcement_missing');
    expect(JSON.stringify(result.warnings ?? [])).not.toContain('enforcement_missing');
    expect(evaluateRuleActivation(db, activationId, artifactId)).toEqual({ evaluable: true });
    const rows = workspace.ledger.listDecisionsForSession(workspace.project, SESSION, 100);
    expect(rows.map((row) => row.ruleId)).toContain('rule-continue');
  });
});
