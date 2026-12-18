/**
 * Mandatory Negative Controls for SPEC-PD-FORMAL-VERIFICATION-003 M3 (§4.6).
 *
 * Proves every invariant checker (I1, I2, I4, I5, I6, I7, I8, I9) turns RED
 * immediately when a violation is injected and returns GREEN on clean state.
 */
import { describe, expect, it } from 'vitest';
import {
  checkActivationInvariants,
  type GovernanceWorldSnapshot,
} from './activation-stateful-invariants.js';

function mustFirst<T>(items: readonly T[]): T {
  const first = items[0];
  if (first === undefined) throw new Error('Expected non-empty fixture list');
  return first;
}

function cleanSnapshot(): GovernanceWorldSnapshot {
  return {
    activations: [
      {
        activationId: 'act-live-1',
        idempotencyKey: 'art-1::code_tool_hook',
        artifactId: 'art-1',
        lineageId: 'principle-1',
        channel: 'code_tool_hook',
        action: 'code_tool_hook_live_activate',
        deactivatedAt: null,
      },
    ],
    controls: [
      {
        activationId: 'act-live-1',
        enforcement: 'eligible',
        isolationDecisionId: null,
        version: 1,
      },
    ],
    decisions: [
      {
        decisionId: 'dec-promote-1',
        subjectKind: 'activation',
        activationId: 'act-live-1',
        artifactId: 'art-1',
        artifactDigest: 'sha256:art-1',
        decision: 'promote_live',
        principalKind: 'configured_owner',
        authenticationMethod: 'console_token',
      },
    ],
    pauses: [],
    approvals: [
      {
        approvalId: 'appr-1',
        artifactId: 'art-1',
        channel: 'code_tool_hook',
        status: 'approved',
      },
    ],
    previousDecisionCount: 1,
    recoveredSourceToShadow: new Map(),
  };
}

describe('SPEC-003 M3 Mandatory Negative Controls (I1, I2, I4–I9)', () => {
  it('clean baseline snapshot passes with zero violations', () => {
    expect(checkActivationInvariants(cleanSnapshot())).toEqual([]);
  });

  it('I1 negative control: illegal (channel, action) pair turns checker RED', () => {
    const snap = cleanSnapshot();
    const mutated: GovernanceWorldSnapshot = {
      ...snap,
      activations: [{ ...mustFirst(snap.activations), channel: 'prompt', action: 'code_tool_hook_live_activate' }],
    };
    expect(checkActivationInvariants(mutated).some((v) => v.invariant === 'I1')).toBe(true);
  });

  it('I2 negative control: LIVE activation without configured_owner promote_live decision turns checker RED', () => {
    const snap = cleanSnapshot();
    const mutated: GovernanceWorldSnapshot = {
      ...snap,
      decisions: [{ ...mustFirst(snap.decisions), principalKind: 'system_safety', authenticationMethod: 'system' }],
    };
    expect(checkActivationInvariants(mutated).some((v) => v.invariant === 'I2')).toBe(true);
  });

  it('I4 negative control: two active eligible LIVE activations in the same lineage turn checker RED', () => {
    const snap = cleanSnapshot();
    const mutated: GovernanceWorldSnapshot = {
      ...snap,
      activations: [
        ...snap.activations,
        {
          activationId: 'act-live-2',
          idempotencyKey: 'art-2::code_tool_hook',
          artifactId: 'art-2',
          lineageId: 'principle-1',
          channel: 'code_tool_hook',
          action: 'code_tool_hook_live_activate',
          deactivatedAt: null,
        },
      ],
      controls: [
        ...snap.controls,
        { activationId: 'act-live-2', enforcement: 'eligible', isolationDecisionId: null, version: 1 },
      ],
      decisions: [
        ...snap.decisions,
        {
          decisionId: 'dec-promote-2',
          subjectKind: 'activation',
          activationId: 'act-live-2',
          artifactId: 'art-2',
          artifactDigest: 'sha256:art-2',
          decision: 'promote_live',
          principalKind: 'configured_owner',
          authenticationMethod: 'console_token',
        },
      ],
    };
    expect(checkActivationInvariants(mutated).some((v) => v.invariant === 'I4')).toBe(true);
  });

  it('I5 negative control: two active global pauses turn checker RED', () => {
    const snap = cleanSnapshot();
    const mutated: GovernanceWorldSnapshot = {
      ...snap,
      pauses: [
        { pauseId: 'p-1', status: 'paused', version: 1 },
        { pauseId: 'p-2', status: 'paused', version: 1 },
      ],
    };
    expect(checkActivationInvariants(mutated).some((v) => v.invariant === 'I5')).toBe(true);
  });

  it('I6 negative control: safety_isolated shadow activation or unbound recovered shadow turns checker RED', () => {
    const snap = cleanSnapshot();
    const isolatedShadow: GovernanceWorldSnapshot = {
      ...snap,
      activations: [{ ...mustFirst(snap.activations), action: 'code_tool_hook_shadow_activate' }],
      controls: [{ ...mustFirst(snap.controls), enforcement: 'safety_isolated', isolationDecisionId: 'dec-iso-1' }],
    };
    expect(checkActivationInvariants(isolatedShadow).some((v) => v.invariant === 'I6')).toBe(true);

    const unboundRecovery: GovernanceWorldSnapshot = {
      ...snap,
      activations: [
        { ...mustFirst(snap.activations), deactivatedAt: '2026-12-18T00:05:00.000Z' },
        {
          activationId: 'act-shd-rec',
          idempotencyKey: 'rec:act-live-1',
          artifactId: 'art-1',
          lineageId: 'principle-1',
          channel: 'code_tool_hook',
          action: 'code_tool_hook_shadow_activate',
          deactivatedAt: null,
        },
      ],
      controls: [
        { ...mustFirst(snap.controls), enforcement: 'safety_isolated', isolationDecisionId: 'dec-iso-1' },
        { activationId: 'act-shd-rec', enforcement: 'eligible', isolationDecisionId: null, version: 1 },
      ],
      recoveredSourceToShadow: new Map([['act-live-1', 'act-shd-rec']]),
    };
    expect(checkActivationInvariants(unboundRecovery).some((v) => v.invariant === 'I6')).toBe(true);
  });

  it('I7 negative control: deactivated code_tool_hook without audit decision or shrunken decisions turns checker RED', () => {
    const snap = cleanSnapshot();
    const unauditedDeact: GovernanceWorldSnapshot = {
      ...snap,
      activations: [{ ...mustFirst(snap.activations), deactivatedAt: '2026-12-18T00:05:00.000Z' }],
    };
    expect(checkActivationInvariants(unauditedDeact).some((v) => v.invariant === 'I7')).toBe(true);

    const shrunken: GovernanceWorldSnapshot = {
      ...snap,
      previousDecisionCount: 5,
    };
    expect(checkActivationInvariants(shrunken).some((v) => v.invariant === 'I7')).toBe(true);
  });

  it('I8 negative control: pending approval coexisting with active activation turns checker RED', () => {
    const snap = cleanSnapshot();
    const mutated: GovernanceWorldSnapshot = {
      ...snap,
      approvals: [{ ...mustFirst(snap.approvals), status: 'pending' }],
    };
    expect(checkActivationInvariants(mutated).some((v) => v.invariant === 'I8')).toBe(true);
  });

  it('I9 negative control: recovered shadow inheriting source isolationDecisionId turns checker RED', () => {
    const snap = cleanSnapshot();
    const mutated: GovernanceWorldSnapshot = {
      ...snap,
      activations: [
        { ...mustFirst(snap.activations), deactivatedAt: '2026-12-18T00:05:00.000Z' },
        {
          activationId: 'act-shd-rec',
          idempotencyKey: 'rec:act-live-1',
          artifactId: 'art-1',
          lineageId: 'principle-1',
          channel: 'code_tool_hook',
          action: 'code_tool_hook_shadow_activate',
          deactivatedAt: null,
        },
      ],
      controls: [
        { ...mustFirst(snap.controls), enforcement: 'safety_isolated', isolationDecisionId: 'dec-iso-1' },
        { activationId: 'act-shd-rec', enforcement: 'eligible', isolationDecisionId: 'dec-iso-1', version: 1 },
      ],
      decisions: [
        ...snap.decisions,
        {
          decisionId: 'dec-rec-1',
          subjectKind: 'activation',
          activationId: 'act-live-1',
          artifactId: 'art-1',
          artifactDigest: 'sha256:art-1',
          decision: 'recover_to_shadow',
          principalKind: 'configured_owner',
          authenticationMethod: 'console_token',
        },
        {
          decisionId: 'dec-rec-1:shadow',
          subjectKind: 'activation',
          activationId: 'act-shd-rec',
          artifactId: 'art-1',
          artifactDigest: 'sha256:art-1',
          decision: 'continue_observing',
          principalKind: 'configured_owner',
          authenticationMethod: 'console_token',
        },
      ],
      recoveredSourceToShadow: new Map([['act-live-1', 'act-shd-rec']]),
    };
    expect(checkActivationInvariants(mutated).some((v) => v.invariant === 'I9')).toBe(true);
  });
});
