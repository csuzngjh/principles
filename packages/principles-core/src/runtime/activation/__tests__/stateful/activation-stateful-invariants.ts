/**
 * Pure Invariant Checkers for SPEC-PD-FORMAL-VERIFICATION-003 M3 Stateful Harness.
 *
 * Zero I/O dependencies: operates strictly on snapshots read from SQLite by the
 * stateful test harness and negative-control suite.
 */
import {
  deriveEffectiveActivationState,
  isValidChannelAction,
  type GovernanceChannel,
} from '../../activation-transitions.js';

export interface ActivationSnapshotRow {
  readonly activationId: string;
  readonly idempotencyKey: string;
  readonly artifactId: string;
  readonly lineageId: string | null;
  readonly channel: GovernanceChannel;
  readonly action: string;
  readonly deactivatedAt: string | null;
}

export interface ControlSnapshotRow {
  readonly activationId: string;
  readonly enforcement: 'eligible' | 'safety_isolated';
  readonly isolationDecisionId: string | null;
  readonly version: number;
}

export interface DecisionSnapshotRow {
  readonly decisionId: string;
  readonly subjectKind: 'activation' | 'all_live_rulecode';
  readonly activationId: string | null;
  readonly artifactId: string | null;
  readonly artifactDigest: string | null;
  readonly decision: string;
  readonly principalKind: string;
  readonly authenticationMethod: string;
}

export interface GlobalPauseSnapshotRow {
  readonly pauseId: string;
  readonly status: 'paused' | 'released';
  readonly version: number;
}

export interface ApprovalSnapshotRow {
  readonly approvalId: string;
  readonly artifactId: string;
  readonly channel: GovernanceChannel;
  readonly status: 'pending' | 'approved' | 'rejected';
}

export interface GovernanceWorldSnapshot {
  readonly activations: readonly ActivationSnapshotRow[];
  readonly controls: readonly ControlSnapshotRow[];
  readonly decisions: readonly DecisionSnapshotRow[];
  readonly pauses: readonly GlobalPauseSnapshotRow[];
  readonly approvals: readonly ApprovalSnapshotRow[];
  readonly previousDecisionCount: number;
  readonly recoveredSourceToShadow: ReadonlyMap<string, string>;
}

export interface InvariantViolation {
  readonly invariant: 'I1' | 'I2' | 'I4' | 'I5' | 'I6' | 'I7' | 'I8' | 'I9';
  readonly detail: string;
}

export function checkActivationInvariants(snapshot: GovernanceWorldSnapshot): readonly InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const controlByActivation = new Map<string, ControlSnapshotRow>();
  for (const c of snapshot.controls) {
    controlByActivation.set(c.activationId, c);
  }

  // I1: Every persisted activation must have a legal (channel, action) pair,
  // and every code_tool_hook activation must have a control row.
  for (const act of snapshot.activations) {
    if (!isValidChannelAction(act.channel, act.action)) {
      violations.push({
        invariant: 'I1',
        detail: `Illegal (channel=${act.channel}, action=${act.action}) on ${act.activationId}`,
      });
    }
    if (act.channel === 'code_tool_hook' && !controlByActivation.has(act.activationId)) {
      violations.push({
        invariant: 'I1',
        detail: `Missing activation_control_states row for code_tool_hook ${act.activationId}`,
      });
    }
  }

  // I2: Every code_tool_hook LIVE activation must be backed by a configured_owner promote_live decision.
  for (const act of snapshot.activations) {
    if (act.channel === 'code_tool_hook' && act.action === 'code_tool_hook_live_activate') {
      const hasOwnerPromote = snapshot.decisions.some(
        (d) =>
          d.subjectKind === 'activation'
          && d.activationId === act.activationId
          && d.decision === 'promote_live'
          && d.principalKind === 'configured_owner'
          && d.artifactDigest !== null
          && d.artifactDigest.length > 0,
      );
      if (!hasOwnerPromote) {
        violations.push({
          invariant: 'I2',
          detail: `LIVE activation ${act.activationId} lacks configured_owner promote_live decision`,
        });
      }
    }
  }

  // I4: At most one active eligible LIVE code_tool_hook activation per lineage.
  const activeLiveByLineage = new Map<string, string[]>();
  for (const act of snapshot.activations) {
    if (act.channel !== 'code_tool_hook' || act.action !== 'code_tool_hook_live_activate' || act.deactivatedAt !== null) {
      continue;
    }
    const ctrl = controlByActivation.get(act.activationId);
    if (ctrl?.enforcement !== 'eligible') continue;
    const key = act.lineageId ?? act.artifactId;
    const list = activeLiveByLineage.get(key) ?? [];
    list.push(act.activationId);
    activeLiveByLineage.set(key, list);
  }
  for (const [lineage, ids] of activeLiveByLineage.entries()) {
    if (ids.length > 1) {
      violations.push({
        invariant: 'I4',
        detail: `Multiple active eligible LIVE activations for lineage ${lineage}: ${ids.join(', ')}`,
      });
    }
  }

  // I5: At most one active paused global_rulecode_pauses row, and when paused all live rows project to LIVE_PAUSED.
  const activePauses = snapshot.pauses.filter((p) => p.status === 'paused');
  if (activePauses.length > 1) {
    violations.push({
      invariant: 'I5',
      detail: `Multiple active global pauses: ${activePauses.map((p) => p.pauseId).join(', ')}`,
    });
  }
  const globalPauseStatus = activePauses.length > 0 ? 'paused' : 'none';
  if (globalPauseStatus === 'paused') {
    for (const act of snapshot.activations) {
      if (act.channel !== 'code_tool_hook' || act.action !== 'code_tool_hook_live_activate' || act.deactivatedAt !== null) {
        continue;
      }
      const ctrl = controlByActivation.get(act.activationId);
      if (ctrl?.enforcement !== 'eligible') continue;
      const projected = deriveEffectiveActivationState({
        channel: act.channel,
        action: act.action,
        deactivatedAt: act.deactivatedAt,
        controlEnforcement: ctrl.enforcement,
        globalPauseStatus,
      });
      if (projected !== 'LIVE_PAUSED') {
        violations.push({
          invariant: 'I5',
          detail: `Active live activation ${act.activationId} projected to ${projected} during global pause`,
        });
      }
    }
  }

  // I6: safety_isolated applies strictly to code_tool_hook_live_activate rows,
  // and recovered shadow activations must have a bound configured_owner decision + deactivated source.
  for (const act of snapshot.activations) {
    const ctrl = controlByActivation.get(act.activationId);
    if (ctrl?.enforcement === 'safety_isolated' && act.action !== 'code_tool_hook_live_activate') {
      violations.push({
        invariant: 'I6',
        detail: `Non-live activation ${act.activationId} (${act.action}) is safety_isolated`,
      });
    }
  }
  for (const [sourceId, shadowId] of snapshot.recoveredSourceToShadow.entries()) {
    const src = snapshot.activations.find((a) => a.activationId === sourceId);
    const shd = snapshot.activations.find((a) => a.activationId === shadowId);
    if (src && src.deactivatedAt === null) {
      violations.push({
        invariant: 'I6',
        detail: `Recovered source activation ${sourceId} was not deactivated`,
      });
    }
    if (!shd || shd.action !== 'code_tool_hook_shadow_activate') {
      violations.push({
        invariant: 'I6',
        detail: `Recovered shadow activation ${shadowId} missing or wrong action`,
      });
    }
    const hasBinding = snapshot.decisions.some(
      (d) =>
        d.subjectKind === 'activation'
        && d.activationId === shadowId
        && d.decision === 'continue_observing'
        && d.principalKind === 'configured_owner'
        && d.artifactDigest !== null
        && d.artifactDigest.length > 0,
    );
    if (!hasBinding) {
      violations.push({
        invariant: 'I6',
        detail: `Recovered shadow activation ${shadowId} lacks configured_owner digest-binding decision`,
      });
    }
  }

  // I7: activation_decisions is strictly append-only, and every deactivated code_tool_hook row has an audit decision.
  if (snapshot.decisions.length < snapshot.previousDecisionCount) {
    violations.push({
      invariant: 'I7',
      detail: `activation_decisions shrank from ${snapshot.previousDecisionCount} to ${snapshot.decisions.length}`,
    });
  }
  const deactivationDecisions = new Set([
    'reject_after_shadow',
    'emergency_deactivate',
    'supersede',
    'recover_to_shadow',
  ]);
  for (const act of snapshot.activations) {
    if (act.channel === 'code_tool_hook' && act.deactivatedAt !== null) {
      const hasAudit = snapshot.decisions.some(
        (d) => d.subjectKind === 'activation' && d.activationId === act.activationId && deactivationDecisions.has(d.decision),
      );
      if (!hasAudit) {
        violations.push({
          invariant: 'I7',
          detail: `Deactivated code_tool_hook ${act.activationId} has no immutable audit decision`,
        });
      }
    }
  }

  // I8: No approval in 'pending' status may have an active activation for the same (artifact_id, channel).
  for (const appr of snapshot.approvals) {
    if (appr.status !== 'pending') continue;
    const activeConflict = snapshot.activations.find(
      (a) => a.artifactId === appr.artifactId && a.channel === appr.channel && a.deactivatedAt === null,
    );
    if (activeConflict) {
      violations.push({
        invariant: 'I8',
        detail: `Pending approval ${appr.approvalId} coexists with active activation ${activeConflict.activationId}`,
      });
    }
  }

  // I9: Recovered shadow activation must not inherit the source activation's safety_isolated control state.
  for (const [sourceId, shadowId] of snapshot.recoveredSourceToShadow.entries()) {
    const srcCtrl = controlByActivation.get(sourceId);
    const shdCtrl = controlByActivation.get(shadowId);
    if (srcCtrl?.isolationDecisionId && shdCtrl?.isolationDecisionId === srcCtrl.isolationDecisionId) {
      violations.push({
        invariant: 'I9',
        detail: `Recovered shadow ${shadowId} inherited isolationDecisionId from source ${sourceId}`,
      });
    }
    if (shdCtrl && shdCtrl.enforcement === 'safety_isolated') {
      const shdAct = snapshot.activations.find((a) => a.activationId === shadowId);
      if (shdAct && shdAct.action === 'code_tool_hook_shadow_activate') {
        violations.push({
          invariant: 'I9',
          detail: `Recovered shadow ${shadowId} leaked into safety_isolated state`,
        });
      }
    }
  }

  return violations;
}
