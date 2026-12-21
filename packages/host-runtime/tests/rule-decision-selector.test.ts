/**
 * Task 4.1 (requirements 2.1, 2.2, 2.5): `evaluateRuleActivation` and `loadActivePolicies` read the
 * same latest-decision row (one shared selector), and a NULL-enforcement latest row stays
 * `enforcement_missing` in both (design D1: the reader stays strict).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateRuleActivation } from '../src/rule-activation-evaluability.js';
import { loadActivePolicies } from '../src/rule-policy-active.js';
import { createWorkspace, removeWorkspace, seedPolicy, type EnforcementSeed, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const OBSERVE: EnforcementSeed = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };
const remind = (waiverQuota: number): EnforcementSeed => ({ start: 'remind', escalateAfterReminders: 2, waiverQuota });

let workspace: Workspace;
beforeEach(() => { workspace = createWorkspace(); });
afterEach(() => { removeWorkspace(workspace); });

function addDecision(activationId: string, artifactId: string, row: {
  n: number; decision: 'promote_live' | 'continue_observing' | 'recover_to_shadow';
  principal: 'configured_owner' | 'system_safety'; reason: string; enforcement: EnforcementSeed | null;
}): void {
  const db = workspace.connection.getDb();
  const seeded = db.prepare('SELECT artifact_digest FROM activation_decisions WHERE activation_id = ? ORDER BY rowid LIMIT 1').get(activationId) as { artifact_digest: string };
  const owner = row.principal === 'configured_owner';
  db.prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, policy_version, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    `sel-${activationId}-${row.n}`, activationId, artifactId, seeded.artifact_digest,
    row.enforcement === null ? null : JSON.stringify(row.enforcement),
    row.decision, row.principal, owner ? 'owner-test' : null, owner ? 'console_token' : 'system', owner ? 'cred-test' : null,
    owner ? null : 'rule-policy-challenger-trial-v1', row.reason, `2026-12-06T00:00:0${row.n}.000Z`,
  );
}

function bothReaders(activationId: string, artifactId: string): { evaluable: unknown; active: readonly { activationId: string; enforcement: unknown }[]; faults: readonly { activationId: string; reason: string }[] } {
  const load = loadActivePolicies(workspace.connection);
  return {
    evaluable: evaluateRuleActivation(workspace.connection.getDb(), activationId, artifactId),
    active: load.active.filter((p) => p.activationId === activationId),
    faults: load.faults.filter((f) => f.activationId === activationId),
  };
}

describe('a NULL-enforcement latest decision stays enforcement_missing (D1: reader stays strict)', () => {
  it('both readers report enforcement_missing even though an earlier decision carried enforcement', async () => {
    const { artifactId, activationId } = await seedPolicy(workspace.connection, { ruleId: 'rule-null-latest', action: 'code_tool_hook_shadow_activate', enforcement: remind(3) });
    expect(bothReaders(activationId, artifactId).evaluable).toEqual({ evaluable: true });
    addDecision(activationId, artifactId, { n: 1, decision: 'continue_observing', principal: 'configured_owner', reason: 'continue-observing', enforcement: null });

    const result = bothReaders(activationId, artifactId);
    expect(result.evaluable).toMatchObject({ evaluable: false, reason: expect.stringMatching(/^enforcement_missing/) });
    expect(result.active).toEqual([]);
    expect(result.faults).toHaveLength(1);
    expect(result.faults[0]?.reason).toMatch(/^enforcement_missing/);
  });
});

describe('both readers select the same decision row', () => {
  it('shadow activation: newest Owner row wins; a newer non-owner row and a newer challenger-trial row are ignored', async () => {
    const { artifactId, activationId } = await seedPolicy(workspace.connection, { ruleId: 'rule-same-row', action: 'code_tool_hook_shadow_activate', enforcement: OBSERVE });
    addDecision(activationId, artifactId, { n: 1, decision: 'promote_live', principal: 'configured_owner', reason: 'p', enforcement: remind(0) });
    addDecision(activationId, artifactId, { n: 2, decision: 'continue_observing', principal: 'configured_owner', reason: 'c', enforcement: remind(1) });
    addDecision(activationId, artifactId, { n: 3, decision: 'recover_to_shadow', principal: 'configured_owner', reason: 'r', enforcement: remind(3) });
    // Newer rows that must not bind this shadow activation; NULL enforcement would make a wrong pick visible.
    addDecision(activationId, artifactId, { n: 4, decision: 'continue_observing', principal: 'system_safety', reason: 'other', enforcement: null });
    addDecision(activationId, artifactId, { n: 5, decision: 'continue_observing', principal: 'system_safety', reason: 'policy_challenger_trial_start', enforcement: null });

    const result = bothReaders(activationId, artifactId);
    expect(result.evaluable).toEqual({ evaluable: true });
    expect(result.faults).toEqual([]);
    expect(result.active).toHaveLength(1);
    expect(result.active[0]?.enforcement).toEqual(remind(3));
  });

  it('challenger activation: only the system_safety trial-start row binds; a newer Owner row is ignored', async () => {
    const { artifactId, activationId } = await seedPolicy(workspace.connection, { ruleId: 'rule-same-row-chal', action: 'code_tool_hook_challenger_activate', enforcement: remind(2) });
    addDecision(activationId, artifactId, { n: 1, decision: 'continue_observing', principal: 'configured_owner', reason: 'c', enforcement: null });
    addDecision(activationId, artifactId, { n: 2, decision: 'continue_observing', principal: 'system_safety', reason: 'other', enforcement: null });

    const result = bothReaders(activationId, artifactId);
    expect(result.evaluable).toEqual({ evaluable: true });
    expect(result.faults).toEqual([]);
    expect(result.active[0]?.enforcement).toEqual(remind(2));
  });
});
