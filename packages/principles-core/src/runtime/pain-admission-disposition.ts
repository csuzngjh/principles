/**
 * PRI-1274 (B1): the versioned admission/recovery disposition block — the
 * ONE authority both writers persist inside the original task's
 * `diagnostic_json.recovery`:
 *
 *  - the receipt fallback (`pain-receipt-recovery.ts`) after a PostToolUse
 *    receipt restores (or refuses to restore) the submission identity;
 *    OpenClaw tasks without a provable same-run target identity remain in
 *    `waiting_for_receipt` until a target-bearing retry arrives;
 *  - `pd_submit_pain` itself at creation time, when the submission bound a
 *    session and named a target turn whose text is not yet collectable
 *    (`waiting_for_target_evidence`).
 *
 * The candidate picker's SQL gate excludes `waiting_for_receipt` and
 * `waiting_for_target_evidence` tasks BEFORE its ORDER BY/LIMIT; the manual
 * diagnosis entry point independently blocks `waiting_for_receipt`. The
 * workspace worker's reconcile flips `waiting_for_target_evidence` once the
 * authorized target-turn evidence exists — the states below are the whole
 * vocabulary for that hand-off (no new
 * TaskStatus; SPEC-PD-FEEDBACK-RESILIENCE-001 TD §3 step 9).
 *
 * Leaf module: normalized disposition vocabulary and pure decisions shared
 * by the bridge, submit capability and recovery with no runtime cycle.
 */

import type { HostSubmissionContextInvalidReason } from './host-submission-context.js';

/** Recovery/admission disposition states (SPEC TD §1.3 "Recovery disposition"). */
export type PainRecoveryState =
  // blocked_by_consent remains the minimal-identity-metadata disposition;
  // source-material denial has its own non-reconcilable diagnosis gate.
  | 'waiting_for_receipt'
  | 'waiting_for_target_evidence'
  | 'ready_for_diagnosis'
  | 'blocked_by_consent'
  | 'blocked_by_source_material_consent'
  | 'ambiguous_receipt'
  | 'recovery_exhausted'
  | 'unrecoverable';

export const PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION = 1 as const;

/**
 * The dispositions that hold a diagnosis task out of diagnosis because its
 * evidence is not admissible yet (waiting) or cannot be obtained (blocked):
 * the diagnosis candidate picker's store gate. A task in one of these states
 * is an incomplete candidate, never a complete event.
 */
export const DIAGNOSIS_HELD_RECOVERY_STATES: readonly PainRecoveryState[] = [
  'waiting_for_receipt',
  'waiting_for_target_evidence',
  'blocked_by_source_material_consent',
];

type BehaviorIdentityRefusalReason =
  | 'host_context_conflict' | 'host_context_invalid'
  | 'target_turn_identity_conflict' | 'target_turn_identity_invalid';

const NATIVE_IDENTITY_REFUSALS = {
  codex_turn_metadata_invalid: 'target_turn_identity_invalid',
  codex_submission_turn_invalid: 'target_turn_identity_invalid',
  host_context_v1_turn_invalid: 'target_turn_identity_invalid',
  host_context_v1_tool_call_invalid: 'target_turn_identity_invalid',
  workbuddy_baggage_session_conflict: 'host_context_conflict',
  workbuddy_context_conflict: 'host_context_conflict',
  behavior_target_invalid: 'target_turn_identity_invalid',
  behavior_target_hint_invalid: 'target_turn_identity_invalid',
  behavior_target_scope_conflict: 'target_turn_identity_conflict',
} as const satisfies Partial<Record<HostSubmissionContextInvalidReason, BehaviorIdentityRefusalReason>>;

/** Keep the precise native detail on the receipt and persist its refusal
 * class on the task. Unknown parser refusals stay invalid, not absence
 * or a guessed conflict. Missing metadata never enters this namespace. */
export function classifyHostIdentityRefusal(detail: string): BehaviorIdentityRefusalReason | undefined {
  if (detail === 'host_context_conflict') return detail;
  const prefix = 'host_context_invalid:';
  if (!detail.startsWith(prefix)) return undefined;
  const reason = detail.slice(prefix.length);
  return Object.hasOwn(NATIVE_IDENTITY_REFUSALS, reason)
    ? NATIVE_IDENTITY_REFUSALS[reason as keyof typeof NATIVE_IDENTITY_REFUSALS]
    : 'host_context_invalid';
}

export function isBehaviorIdentityRefusalReason(value: unknown): value is BehaviorIdentityRefusalReason {
  return value === 'host_context_conflict' || value === 'host_context_invalid'
    || value === 'target_turn_identity_conflict' || value === 'target_turn_identity_invalid';
}

/** Minimal reference to the receipt that drove (or was rejected for) this
 * task — identity fields only, never tool input/output text. */
export interface PainRecoveryReceiptRef {
  readonly schemaVersion: string;
  readonly capability: string;
  readonly status: string;
  readonly toolCallId: string;
  readonly receivedAt: string;
}

/** Versioned disposition persisted inside the original task's
 * `diagnostic_json` under the `recovery` key. */
export interface PainRecoveryDisposition {
  readonly schemaVersion: typeof PAIN_RECOVERY_DISPOSITION_SCHEMA_VERSION;
  readonly state: PainRecoveryState;
  readonly reasonCode: string;
  readonly attemptCount: number;
  readonly lastCheckedAt: string;
  readonly nextCheckAt?: string;
  readonly receiptRef?: PainRecoveryReceiptRef;
  readonly resolvedAt?: string;
}

/**
 * PRI-1274 r2b (devin finding 0004): THE one waiting rule, shared by the
 * submit path (`pd_submit_pain` prebind) and the receipt fallback recovery —
 * two paths, one admission semantics. A session-bound submission that named
 * a target turn waits for that turn's text ONLY when it carries no
 * independently admissible evidence; an explicit Owner statement
 * (`owner_expectation` anchor) is independently admissible under the
 * existing admission policy and never waits.
 */
export function targetEvidenceWaitRequired(input: {
  readonly hasVerifiedSession: boolean;
  readonly targetTurnId: string | undefined;
  readonly submittedEvidenceCount: number;
  readonly hasOwnerStatement: boolean;
}): boolean {
  return input.hasVerifiedSession
    && input.targetTurnId !== undefined
    && input.submittedEvidenceCount === 0
    && !input.hasOwnerStatement;
}
