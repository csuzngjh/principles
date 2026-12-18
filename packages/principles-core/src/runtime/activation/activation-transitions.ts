/**
 * Declarative Single Source of Truth for Activation & Approval Governance
 * (SPEC-PD-FORMAL-VERIFICATION-003 §4.2).
 *
 * Internal module (not exported from `@principles/core/runtime`): zero I/O
 * dependencies. Consumed by SQLite stores, Memory stores, and verification tests
 * so documentation, runtime write-boundary guards, and property tests share one
 * authoritative definition.
 */
import type { ActivationDecisionKind, ActivationDecisionRecord } from './activation-control-types.js';
import type { ActivationStatusRecord, ApprovalStatus } from './activation-types.js';

export type GovernanceChannel = ActivationStatusRecord['channel'];

export type EffectiveActivationState =
  | 'SHADOW'
  | 'CHALLENGER'
  | 'LIVE'
  | 'LIVE_PAUSED'
  | 'ISOLATED'
  | 'ACTIVE_LOW_RISK'
  | 'DEACTIVATED'
  | 'INVALID';

export const VALID_CHANNEL_ACTIONS = Object.freeze({
  prompt: ['prompt_activate'],
  skill: ['skill_activate'],
  defer_archive: ['defer_archive_activate'],
  code_tool_hook: [
    'code_tool_hook_shadow_activate',
    'code_tool_hook_challenger_activate',
    'code_tool_hook_live_activate',
  ],
} as const satisfies Readonly<Record<GovernanceChannel, readonly string[]>>);

export function isValidChannelAction(channel: GovernanceChannel, action: string): boolean {
  const allowed: readonly string[] = VALID_CHANNEL_ACTIONS[channel];
  return allowed.includes(action);
}

export function assertChannelActionLegal(channel: GovernanceChannel, action: string): void {
  if (!isValidChannelAction(channel, action)) {
    throw new Error(
      `Activation transition guard refused illegal (channel='${channel}', action='${action}') pair`,
    );
  }
}

export interface EffectiveStateInput {
  readonly channel: GovernanceChannel;
  readonly action: string;
  readonly deactivatedAt: string | null;
  readonly controlEnforcement: 'eligible' | 'safety_isolated' | 'missing';
  readonly globalPauseStatus: 'paused' | 'released' | 'none';
}

export function deriveEffectiveActivationState(input: EffectiveStateInput): EffectiveActivationState {
  if (input.channel === 'prompt' || input.channel === 'skill' || input.channel === 'defer_archive') {
    if (!isValidChannelAction(input.channel, input.action)) return 'INVALID';
    return input.deactivatedAt !== null ? 'DEACTIVATED' : 'ACTIVE_LOW_RISK';
  }
  if (!isValidChannelAction('code_tool_hook', input.action)) return 'INVALID';
  if (input.deactivatedAt !== null) return 'DEACTIVATED';
  if (input.controlEnforcement === 'safety_isolated') return 'ISOLATED';
  if (input.controlEnforcement === 'missing') return 'INVALID';
  if (input.action === 'code_tool_hook_shadow_activate') return 'SHADOW';
  if (input.action === 'code_tool_hook_challenger_activate') return 'CHALLENGER';
  return input.globalPauseStatus === 'paused' ? 'LIVE_PAUSED' : 'LIVE';
}

type PrincipalKind = ActivationDecisionRecord['principal']['kind'];
type AuthMethod = ActivationDecisionRecord['authentication']['method'];
type SubjectKind = ActivationDecisionRecord['subject']['kind'];

interface DecisionAuthorityRule {
  readonly subjectKind: SubjectKind;
  readonly principals: readonly PrincipalKind[];
  readonly authMethods: readonly AuthMethod[];
  readonly edgeClass: 'normal' | 'exceptional';
}

const OWNER_AUTH_METHODS: readonly AuthMethod[] = [
  'console_token',
  'cli_owner_credential',
  'local_owner_session',
];

export const ACTIVATION_DECISION_AUTHORITY: Readonly<Record<ActivationDecisionKind, DecisionAuthorityRule>> = Object.freeze({
  continue_observing: {
    subjectKind: 'activation',
    principals: ['configured_owner', 'system_safety'],
    authMethods: [...OWNER_AUTH_METHODS, 'system'],
    edgeClass: 'normal',
  },
  promote_live: {
    subjectKind: 'activation',
    principals: ['configured_owner'],
    authMethods: OWNER_AUTH_METHODS,
    edgeClass: 'normal',
  },
  reject_after_shadow: {
    subjectKind: 'activation',
    principals: ['configured_owner'],
    authMethods: OWNER_AUTH_METHODS,
    edgeClass: 'normal',
  },
  emergency_deactivate: {
    subjectKind: 'activation',
    principals: ['configured_owner', 'break_glass'],
    authMethods: [...OWNER_AUTH_METHODS, 'local_break_glass'],
    edgeClass: 'normal',
  },
  supersede: {
    subjectKind: 'activation',
    principals: ['configured_owner'],
    authMethods: OWNER_AUTH_METHODS,
    edgeClass: 'normal',
  },
  safety_isolate: {
    subjectKind: 'activation',
    principals: ['system_safety'],
    authMethods: ['system'],
    edgeClass: 'exceptional',
  },
  recover_to_shadow: {
    subjectKind: 'activation',
    principals: ['configured_owner'],
    authMethods: OWNER_AUTH_METHODS,
    edgeClass: 'exceptional',
  },
  global_emergency_pause: {
    subjectKind: 'all_live_rulecode',
    principals: ['configured_owner', 'break_glass'],
    authMethods: [...OWNER_AUTH_METHODS, 'local_break_glass'],
    edgeClass: 'exceptional',
  },
  global_emergency_pause_release: {
    subjectKind: 'all_live_rulecode',
    principals: ['configured_owner'],
    authMethods: OWNER_AUTH_METHODS,
    edgeClass: 'exceptional',
  },
});

export function isActivationDecisionAuthorized(decision: ActivationDecisionRecord): boolean {
  const rule = ACTIVATION_DECISION_AUTHORITY[decision.decision];
  if (decision.subject.kind !== rule.subjectKind) return false;
  if (!rule.principals.includes(decision.principal.kind)) return false;
  if (!rule.authMethods.includes(decision.authentication.method)) return false;
  // Principal-auth pairing guard: owner principal must use owner auth; system must use system; break_glass must use local_break_glass
  if (decision.principal.kind === 'configured_owner') {
    return OWNER_AUTH_METHODS.includes(decision.authentication.method);
  }
  if (decision.principal.kind === 'system_safety') {
    return decision.authentication.method === 'system';
  }
  return decision.authentication.method === 'local_break_glass';
}

export function assertActivationDecisionAuthorized(decision: ActivationDecisionRecord): void {
  if (!isActivationDecisionAuthorized(decision)) {
    throw new Error(
      `Activation transition guard refused unauthorized decision '${decision.decision}' for principal '${decision.principal.kind}' with auth '${decision.authentication.method}'`,
    );
  }
}

export function canApprovalTransition(
  fromStatus: ApprovalStatus,
  toStatus: ApprovalStatus,
  hasActiveActivation: boolean,
): { readonly allowed: boolean; readonly edgeClass: 'normal' | 'exceptional' | 'forbidden' } {
  if (fromStatus === 'pending' && (toStatus === 'approved' || toStatus === 'rejected')) {
    return { allowed: true, edgeClass: 'normal' };
  }
  if (fromStatus === 'approved' && toStatus === 'pending') {
    return hasActiveActivation
      ? { allowed: false, edgeClass: 'forbidden' }
      : { allowed: true, edgeClass: 'exceptional' };
  }
  return { allowed: false, edgeClass: 'forbidden' };
}
