/**
 * Independent Reference Oracle for Activation & Approval Governance
 * (SPEC-PD-FORMAL-VERIFICATION-003 §4.3).
 *
 * ZERO imports from production modules under test. Derived strictly from the
 * formal state-machine and invariant rules in SPEC-PD-FORMAL-VERIFICATION-003 §3.
 */

export type RefChannel = 'prompt' | 'skill' | 'defer_archive' | 'code_tool_hook';

export type RefAction =
  | 'prompt_activate'
  | 'skill_activate'
  | 'defer_archive'
  | 'code_tool_hook_shadow_activate'
  | 'code_tool_hook_challenger_activate'
  | 'code_tool_hook_live_activate';

export type RefControlEnforcement = 'eligible' | 'safety_isolated' | 'missing';

export type RefGlobalPauseStatus = 'paused' | 'released' | 'none';

export type RefEffectiveState =
  | 'SHADOW'
  | 'CHALLENGER'
  | 'LIVE'
  | 'LIVE_PAUSED'
  | 'ISOLATED'
  | 'ACTIVE_LOW_RISK'
  | 'DEACTIVATED'
  | 'INVALID';

export type RefDecisionKind =
  | 'continue_observing'
  | 'promote_live'
  | 'reject_after_shadow'
  | 'emergency_deactivate'
  | 'global_emergency_pause'
  | 'global_emergency_pause_release'
  | 'safety_isolate'
  | 'recover_to_shadow'
  | 'supersede';

export type RefSubjectKind = 'activation' | 'all_live_rulecode';

export type RefPrincipalKind = 'configured_owner' | 'system_safety' | 'break_glass';

export type RefAuthMethod =
  | 'console_token'
  | 'cli_owner_credential'
  | 'local_owner_session'
  | 'system'
  | 'local_break_glass';

export type RefApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface RefStateProjectionInput {
  readonly channel: RefChannel;
  readonly action: string;
  readonly deactivatedAt: string | null;
  readonly controlEnforcement: RefControlEnforcement;
  readonly globalPauseStatus: RefGlobalPauseStatus;
}

/**
 * §3.1: Total, mutually exclusive projection of (activations, control_states, global_pause)
 * into an effective governance state.
 */
export function referenceDeriveEffectiveState(input: RefStateProjectionInput): RefEffectiveState {
  if (input.channel === 'prompt') {
    if (input.action !== 'prompt_activate') return 'INVALID';
    return input.deactivatedAt !== null ? 'DEACTIVATED' : 'ACTIVE_LOW_RISK';
  }
  if (input.channel === 'skill') {
    if (input.action !== 'skill_activate') return 'INVALID';
    return input.deactivatedAt !== null ? 'DEACTIVATED' : 'ACTIVE_LOW_RISK';
  }
  if (input.channel === 'defer_archive') {
    if (input.action !== 'defer_archive') return 'INVALID';
    return input.deactivatedAt !== null ? 'DEACTIVATED' : 'ACTIVE_LOW_RISK';
  }
  // channel === 'code_tool_hook'
  const validHookAction =
    input.action === 'code_tool_hook_shadow_activate'
    || input.action === 'code_tool_hook_challenger_activate'
    || input.action === 'code_tool_hook_live_activate';
  if (!validHookAction) return 'INVALID';
  if (input.deactivatedAt !== null) return 'DEACTIVATED';
  if (input.controlEnforcement === 'safety_isolated') return 'ISOLATED';
  if (input.controlEnforcement === 'missing') return 'INVALID';
  if (input.action === 'code_tool_hook_shadow_activate') return 'SHADOW';
  if (input.action === 'code_tool_hook_challenger_activate') return 'CHALLENGER';
  // action === 'code_tool_hook_live_activate' && controlEnforcement === 'eligible'
  return input.globalPauseStatus === 'paused' ? 'LIVE_PAUSED' : 'LIVE';
}

/**
 * I3 / I5 / I6: Whether an effective state is permitted to block/enforce on a live tool call.
 */
export function referenceCanBlockToolCall(state: RefEffectiveState): boolean {
  return state === 'LIVE';
}

/**
 * I2 / I5 / I6 / I7: Reference schema & authority predicate for `activation_decisions` rows.
 * Checks the DB-level structural invariants (subject shape, principal shape, auth-credential pairing)
 * AND the domain-level principal sovereignty rules (I2, I5, I6).
 */
export function referenceCheckDecisionSchema(input: {
  readonly subjectKind: RefSubjectKind;
  readonly hasActivationSubject: boolean;
  readonly principalKind: RefPrincipalKind;
  readonly hasOwnerId: boolean;
  readonly hasPolicyVersion: boolean;
  readonly breakGlassReason: string | null;
  readonly authMethod: RefAuthMethod;
  readonly hasCredentialId: boolean;
}): boolean {
  const subjectOk =
    (input.subjectKind === 'activation' && input.hasActivationSubject)
    || (input.subjectKind === 'all_live_rulecode' && !input.hasActivationSubject);
  if (!subjectOk) return false;

  const principalOk =
    (input.principalKind === 'configured_owner' && input.hasOwnerId && !input.hasPolicyVersion && input.breakGlassReason === null)
    || (input.principalKind === 'system_safety' && !input.hasOwnerId && input.hasPolicyVersion && input.breakGlassReason === null)
    || (input.principalKind === 'break_glass' && !input.hasOwnerId && !input.hasPolicyVersion && input.breakGlassReason === 'local_no_auth_emergency');
  if (!principalOk) return false;

  const isOwnerAuth =
    input.authMethod === 'console_token'
    || input.authMethod === 'cli_owner_credential'
    || input.authMethod === 'local_owner_session';
  const authOk =
    (isOwnerAuth && input.hasCredentialId)
    || ((input.authMethod === 'system' || input.authMethod === 'local_break_glass') && !input.hasCredentialId);
  return authOk;
}

/**
 * I2 / I5 / I6: Domain sovereignty rule — which principals may issue which decisions.
 */
export function referencePrincipalAuthorizedForDecision(input: {
  readonly decision: RefDecisionKind;
  readonly subjectKind: RefSubjectKind;
  readonly principalKind: RefPrincipalKind;
  readonly authMethod: RefAuthMethod;
}): boolean {
  const { decision, subjectKind, principalKind, authMethod } = input;
  const isOwnerAuth =
    authMethod === 'console_token'
    || authMethod === 'cli_owner_credential'
    || authMethod === 'local_owner_session';

  switch (decision) {
    case 'promote_live':
    case 'reject_after_shadow':
    case 'recover_to_shadow':
    case 'supersede':
      return subjectKind === 'activation' && principalKind === 'configured_owner' && isOwnerAuth;

    case 'continue_observing':
      // Owner shadow approval/observation OR system_safety challenger trial start
      return (
        subjectKind === 'activation'
        && (
          (principalKind === 'configured_owner' && isOwnerAuth)
          || (principalKind === 'system_safety' && authMethod === 'system')
        )
      );

    case 'emergency_deactivate':
      return (
        subjectKind === 'activation'
        && (
          (principalKind === 'configured_owner' && isOwnerAuth)
          || (principalKind === 'break_glass' && authMethod === 'local_break_glass')
        )
      );

    case 'safety_isolate':
      return subjectKind === 'activation' && principalKind === 'system_safety' && authMethod === 'system';

    case 'global_emergency_pause':
      return (
        subjectKind === 'all_live_rulecode'
        && (
          (principalKind === 'configured_owner' && isOwnerAuth)
          || (principalKind === 'break_glass' && authMethod === 'local_break_glass')
        )
      );

    case 'global_emergency_pause_release':
      return subjectKind === 'all_live_rulecode' && principalKind === 'configured_owner' && isOwnerAuth;
  }
}

/**
 * I8: Reference approval-queue transition legality (normal vs exceptional rollback edge).
 */
export function referenceCanApprovalTransition(
  fromStatus: RefApprovalStatus,
  toStatus: RefApprovalStatus,
  hasActiveActivationForArtifactAndChannel: boolean,
): { readonly allowed: boolean; readonly edgeClass: 'normal' | 'exceptional' | 'forbidden' } {
  if (fromStatus === 'pending' && (toStatus === 'approved' || toStatus === 'rejected')) {
    return { allowed: true, edgeClass: 'normal' };
  }
  if (fromStatus === 'approved' && toStatus === 'pending') {
    return hasActiveActivationForArtifactAndChannel
      ? { allowed: false, edgeClass: 'forbidden' }
      : { allowed: true, edgeClass: 'exceptional' };
  }
  return { allowed: false, edgeClass: 'forbidden' };
}
