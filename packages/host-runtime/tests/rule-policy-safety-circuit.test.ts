import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteActivationSafetyStore,
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
} from '@principles/core/runtime';
import type { HostEvent } from '@principles/core/host';
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
import { evaluateRuleActivation } from '../src/rule-activation-evaluability.js';
import { loadActivePolicies } from '../src/rule-policy-active.js';
import {
  isProtectedRecoveryCommand,
  observeRulePolicySafety,
  resetRulePolicySafetyCircuitsForTests,
} from '../src/rule-policy-safety-circuit.js';
import {
  SESSION,
  bashEvent,
  createWorkspace,
  removeWorkspace,
  seedPolicy,
  writeEvent,
  type EnforcementSeed,
  type Workspace,
} from './helpers/rule-policy-gate-fixture.js';

const BLOCK: EnforcementSeed = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 };
const TRUSTED_PD = '/opt/pd-test/bin/pd';
const LIVE = 'code_tool_hook_live_activate';

let workspace: Workspace;

beforeEach(() => {
  resetRulePolicySafetyCircuitsForTests();
  workspace = createWorkspace();
});

afterEach(() => {
  resetRulePolicySafetyCircuitsForTests();
  removeWorkspace(workspace);
});

function makeGate(hostKind: 'openclaw' | 'codex' | 'workbuddy' = 'codex') {
  return createProductionRuleHostGate({
    hostKind,
    projectDir: workspace.project,
    rulePolicy: { pdBinary: { trusted: [TRUSTED_PD], source: 'path_lookup' } },
  });
}

function controlState(activationId: string): { enforcement: string; isolation_decision_id: string | null; version: number } | undefined {
  return workspace.connection.getDb().prepare(`
    SELECT enforcement, isolation_decision_id, version
    FROM activation_control_states
    WHERE activation_id = ?
  `).get(activationId) as { enforcement: string; isolation_decision_id: string | null; version: number } | undefined;
}

describe('shared RulePolicyV2 safety circuit breaker', () => {
  it('recognizes a protected recovery command only in command position', () => {
    expect(isProtectedRecoveryCommand('pd status')).toBe(true);
    expect(isProtectedRecoveryCommand('pd activation deactivate --activation-id act-1')).toBe(true);
    expect(isProtectedRecoveryCommand('pd activation emergency-pause')).toBe(true);
    expect(isProtectedRecoveryCommand('pd review')).toBe(true);
    expect(isProtectedRecoveryCommand('/usr/local/bin/pd status')).toBe(true);
    expect(isProtectedRecoveryCommand('pd.cmd status')).toBe(true);
    expect(isProtectedRecoveryCommand('npm test && pd status')).toBe(true);

    // The command must really invoke pd — arguments, quoted strings and
    // comments may not turn an ordinary command into a recovery capability.
    expect(isProtectedRecoveryCommand('npm test')).toBe(false);
    expect(isProtectedRecoveryCommand("printf 'pd status'; npm test")).toBe(false);
    expect(isProtectedRecoveryCommand('echo "pd activation deactivate"')).toBe(false);
    expect(isProtectedRecoveryCommand('git commit -m "pd status"')).toBe(false);
    expect(isProtectedRecoveryCommand('pd activation promote')).toBe(false);
    expect(isProtectedRecoveryCommand('')).toBe(false);
  });

  it('does not isolate a live rule whose block only mentions pd inside an argument', async () => {
    const { activationId } = await seedPolicy(workspace.connection, {
      ruleId: 'rule-argument-text',
      action: LIVE,
      enforcement: BLOCK,
      appliesTo: ['execute'],
      triggerKind: 'execute',
    });

    const gate = makeGate('codex');
    const result = await gate(bashEvent(workspace, "printf 'pd status'; npm test"));

    expect(result.decision).toBe('deny');
    expect(result.warnings?.join('\n') ?? '').not.toContain('activation_safety_circuit_tripped');
    expect(controlState(activationId)?.enforcement).toBe('eligible');
  });

  it('keeps the circuit window across independent hook module instances', async () => {
    const { activationId } = await seedPolicy(workspace.connection, {
      ruleId: 'rule-cross-process',
      action: LIVE,
      enforcement: BLOCK,
      appliesTo: ['write'],
      triggerKind: 'write',
    });

    const sample = {
      workspaceDir: workspace.gov,
      activationId,
      artifactId: 'artifact-cross-process',
      ruleId: 'rule-cross-process',
      appliesTo: ['write'] as const,
      canonicalKind: 'write' as const,
      toolName: 'write_file',
      params: {},
      decision: 'error' as const,
      matched: false,
    };

    // Codex spawns one hook subprocess per event: a fresh module instance is the
    // closest in-process equivalent, and it must still see the persisted window.
    for (let index = 0; index < 2; index += 1) {
      vi.resetModules();
      const fresh = await import('../src/rule-policy-safety-circuit.js');
      const outcome = await fresh.observeRulePolicySafety({ ...sample, appliesTo: [...sample.appliesTo] });
      expect(outcome.tripped).toBe(false);
    }
    vi.resetModules();
    const fresh = await import('../src/rule-policy-safety-circuit.js');
    const tripped = await fresh.observeRulePolicySafety({ ...sample, appliesTo: [...sample.appliesTo] });
    expect(tripped).toMatchObject({ tripped: true, tripReason: 'three_consecutive_errors' });
  });

  it('isolates a live RulePolicyV2 in state.db and fails open when it matches a protected pd recovery command', async () => {
    const { activationId, artifactId } = await seedPolicy(workspace.connection, {
      ruleId: 'rule-block-recovery',
      action: LIVE,
      enforcement: BLOCK,
      appliesTo: ['execute'],
      triggerKind: 'execute',
    });

    const gate = makeGate('codex');
    const tripped = await gate(bashEvent(workspace, `pd activation deactivate --activation-id ${activationId}`));

    expect(tripped.decision).toBe('allow');
    expect(tripped.metadata?.evaluatedLiveRules).toBe(0);
    expect(tripped.warnings?.join('\n')).toContain('activation_safety_circuit_tripped');
    expect(tripped.warnings?.join('\n')).toContain('protected_capability_matched');
    expect(tripped.metadata?.evaluationFaults).toEqual([
      expect.objectContaining({
        kind: 'unhealthy',
        activationId,
        artifactId,
        ruleId: 'rule-block-recovery',
        mode: 'live',
        reason: expect.stringContaining('protected_capability_matched'),
      }),
    ]);

    const state = controlState(activationId);
    expect(state?.enforcement).toBe('safety_isolated');
    expect(state?.isolation_decision_id).toBeTruthy();

    const after = await gate(bashEvent(workspace, 'npm test'));
    expect(after.decision).toBe('allow');
    expect(after.warnings?.join('\n')).toContain(`activation_safety_isolated: ${activationId}`);
  });

  it('trips on broad consecutive blocking across 3 distinct tool names on any host (openclaw/codex/workbuddy)', async () => {
    const { activationId } = await seedPolicy(workspace.connection, {
      ruleId: 'rule-broad-block',
      action: LIVE,
      enforcement: BLOCK,
      appliesTo: ['write'],
      triggerKind: 'write',
    });

    const makeWrite = (toolName: string, callId: string): HostEvent => ({
      kind: 'before_tool_call',
      context: { workspaceDir: workspace.gov, sessionId: SESSION, toolName, toolCallId: callId },
      rawPayload: { toolInput: { toolName, params: { path: `${workspace.project}/src/a.ts`, content: 'x' } } },
      source: 'test',
    });

    const openclawGate = makeGate('openclaw');
    const codexGate = makeGate('codex');
    const workbuddyGate = makeGate('workbuddy');

    expect((await openclawGate(makeWrite('write_file', 'c1'))).decision).toBe('deny');
    expect((await codexGate(makeWrite('edit_file', 'c2'))).decision).toBe('deny');
    expect((await workbuddyGate(makeWrite('write', 'c3'))).decision).toBe('deny');
    expect((await openclawGate(makeWrite('write_file', 'c4'))).decision).toBe('deny');

    const fifth = await codexGate(makeWrite('edit_file', 'c5'));
    expect(fifth.decision).toBe('allow');
    expect(fifth.warnings?.join('\n')).toContain('broad_consecutive_blocking');
    expect(controlState(activationId)?.enforcement).toBe('safety_isolated');
  });

  it('checks RulePolicyV2 appliesTo (not legacy affectedTools) for outside_scope_block_ratio and 3 consecutive errors', async () => {
    const ratioSeed = await seedPolicy(workspace.connection, {
      ruleId: 'rule-scope-ratio',
      action: LIVE,
      enforcement: BLOCK,
      appliesTo: ['write'],
      triggerKind: 'write',
    });

    for (let index = 0; index < 19; index += 1) {
      const outcome = await observeRulePolicySafety({
        workspaceDir: workspace.gov,
        activationId: ratioSeed.activationId,
        artifactId: ratioSeed.artifactId,
        ruleId: 'rule-scope-ratio',
        appliesTo: ['write'],
        canonicalKind: index < 17 ? 'execute' : 'write',
        toolName: 'bash',
        params: { command: 'echo ok' },
        decision: index < 17 ? 'block' : 'allow',
        matched: index < 17,
      });
      expect(outcome.tripped).toBe(false);
    }

    const ratioTrip = await observeRulePolicySafety({
      workspaceDir: workspace.gov,
      activationId: ratioSeed.activationId,
      artifactId: ratioSeed.artifactId,
      ruleId: 'rule-scope-ratio',
      appliesTo: ['write'],
      canonicalKind: 'write',
      toolName: 'write_file',
      params: {},
      decision: 'allow',
      matched: false,
    });
    expect(ratioTrip).toMatchObject({
      tripped: true,
      tripReason: 'outside_scope_block_ratio',
      isolated: true,
    });
    expect(controlState(ratioSeed.activationId)?.enforcement).toBe('safety_isolated');

    const errorSeed = await seedPolicy(workspace.connection, {
      ruleId: 'rule-three-errors',
      action: LIVE,
      enforcement: BLOCK,
      appliesTo: ['write'],
      triggerKind: 'write',
    });

    for (let index = 0; index < 2; index += 1) {
      const res = await observeRulePolicySafety({
        workspaceDir: workspace.gov,
        activationId: errorSeed.activationId,
        artifactId: errorSeed.artifactId,
        ruleId: 'rule-three-errors',
        appliesTo: ['write'],
        canonicalKind: 'write',
        toolName: 'write_file',
        params: {},
        decision: 'error',
        matched: false,
      });
      expect(res.tripped).toBe(false);
    }
    const errTrip = await observeRulePolicySafety({
      workspaceDir: workspace.gov,
      activationId: errorSeed.activationId,
      artifactId: errorSeed.artifactId,
      ruleId: 'rule-three-errors',
      appliesTo: ['write'],
      canonicalKind: 'write',
      toolName: 'write_file',
      params: {},
      decision: 'error',
      matched: false,
    });
    expect(errTrip).toMatchObject({
      tripped: true,
      tripReason: 'three_consecutive_errors',
      isolated: true,
    });
    expect(controlState(errorSeed.activationId)?.enforcement).toBe('safety_isolated');
  });

  it('recovers a safety-isolated live RulePolicyV2 to an evaluable shadow activation via recoverToShadow', async () => {
    const { activationId, artifactId } = await seedPolicy(workspace.connection, {
      ruleId: 'rule-recover-shadow',
      action: LIVE,
      enforcement: BLOCK,
      appliesTo: ['execute'],
      triggerKind: 'execute',
    });

    const gate = makeGate('codex');
    const tripped = await gate(bashEvent(workspace, `pd activation deactivate --activation-id ${activationId}`));
    expect(tripped.decision).toBe('allow');
    const isolated = controlState(activationId);
    expect(isolated?.enforcement).toBe('safety_isolated');

    const artifactRow = workspace.connection.getDb().prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(artifactId) as PiArtifactRow;
    const digest = computeArtifactDigest(mapPiArtifactRow(artifactRow));
    const recoveredActivationId = 'act-rule-recover-shadow-v2';
    const store = new SqliteActivationSafetyStore(workspace.connection);

    const recovery = await store.recoverToShadow({
      decisionId: 'dec-recover-shadow-1',
      subject: { kind: 'activation', activationId, artifactId, artifactDigest: digest },
      decision: 'recover_to_shadow',
      principal: { kind: 'configured_owner', ownerId: 'owner-test' },
      authentication: { method: 'console_token', credentialId: 'cred-test' },
      reasonCode: 'owner_recovers_to_shadow',
      note: 'Reviewed isolation evidence and recovered to shadow.',
      evidenceSnapshotId: null,
      decidedAt: '2026-12-20T10:00:00.000Z',
    }, {
      expectedControlVersion: isolated!.version,
      newActivationId: recoveredActivationId,
      idempotencyKey: 'recover-shadow-key-1',
    });

    expect(recovery.shadowActivationId).toBe(recoveredActivationId);
    expect(evaluateRuleActivation(workspace.connection.getDb(), recoveredActivationId, artifactId)).toEqual({ evaluable: true });

    const loaded = loadActivePolicies(workspace.connection);
    expect(loaded.active).toEqual(expect.arrayContaining([
      expect.objectContaining({
        activationId: recoveredActivationId,
        artifactId,
        ruleId: 'rule-recover-shadow',
        mode: 'shadow',
        enforcement: BLOCK,
      }),
    ]));

    // Confirm gate runs the recovered shadow policy without blocking or throwing faults for it.
    const writeAfter = await gate(writeEvent(workspace));
    expect(writeAfter.decision).toBe('allow');
  });
});
