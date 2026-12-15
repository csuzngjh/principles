/**
 * Independent reference semantics for the internalization kernel (SPEC-PD-FORMAL-VERIFICATION-002 §4.2).
 *
 * Written from the SPEC §3 invariant rules, with no call into the modules under
 * test (type imports only — the same discipline as rule-expression-reference.ts).
 * Where a rule is genuinely ambiguous in intent, the reference picks the most
 * defensible reading and the matrix tests report every disagreement as a
 * finding; nothing here is back-fitted to production behavior.
 */

// ── Shared vocabulary (type-only, no runtime import from production logic) ──

export type TaskStatus =
  | 'pending'
  | 'leased'
  | 'succeeded'
  | 'retry_wait'
  | 'failed'
  | 'needs_human_review';

export const ALL_TASK_STATUSES: readonly TaskStatus[] = [
  'pending',
  'leased',
  'succeeded',
  'retry_wait',
  'failed',
  'needs_human_review',
];

/** A dependency as the gate sees it: either resolved to a row or missing. */
export type DepView =
  | { readonly kind: 'missing' }
  | { readonly kind: 'present'; readonly status: TaskStatus };

// ── I2 — Readiness gate ─────────────────────────────────────────────────────

export type ReferenceGateDecision = 'proceed' | 'blocked' | 'dependency_failed' | 'retry_wait_pending';

export interface ReferenceGateInput {
  readonly taskStatus: TaskStatus;
  /**
   * Whether the retry_wait backoff deadline has passed. Only meaningful when
   * taskStatus is retry_wait; for other statuses the backoff never gates
   * (per isRetryWaitBackoffElapsed: non-retry_wait ⇒ true).
   */
  readonly backoffElapsed: boolean;
  readonly dependencies: readonly DepView[];
}

/**
 * SPEC §3 I2:
 *   proceed ⇒ every dependency exists and is succeeded, AND the task is
 *   pending or a backoff-elapsed retry_wait.
 *   A missing dependency never yields proceed.
 *   A failed dependency means the chain cannot advance on its own — the
 *   dependent can never be leased while it stands, so the outcome is
 *   dependency_failed regardless of other deps' states (waiting cannot fix a
 *   failed row; only recovery can, and recovery changes the row, re-evaluating
 *   the gate).
 */
export function referenceReadinessGate(input: ReferenceGateInput): ReferenceGateDecision {
  const leaseable = input.taskStatus === 'pending' || input.taskStatus === 'retry_wait';
  if (!leaseable) return 'blocked';
  if (input.taskStatus === 'retry_wait' && !input.backoffElapsed) return 'retry_wait_pending';

  let sawFailed = false;
  let sawNotSucceeded = false;
  for (const dep of input.dependencies) {
    if (dep.kind === 'missing') {
      sawNotSucceeded = true;
      continue;
    }
    if (dep.status === 'failed') {
      sawFailed = true;
    } else if (dep.status !== 'succeeded') {
      sawNotSucceeded = true;
    }
  }
  if (sawFailed) return 'dependency_failed';
  if (sawNotSucceeded) return 'blocked';
  return 'proceed';
}

// ── I3 — Transition arbitration ──────────────────────────────────────────────

export type ReferenceTransitionKind =
  | 'ADVANCE'
  | 'REVISION_REQUIRED'
  | 'REOPEN_SOURCE_EVALUATOR'
  | 'TERMINAL_REJECT'
  | 'HUMAN_REVIEW_REQUIRED'
  | 'NOT_ADVANCEABLE'
  | 'BLOCKED_MISSING_VERDICT';

export interface ReferenceArbitrationInput {
  readonly taskKind: string;
  readonly taskStatus: TaskStatus;
  /** Effective runner decision (post Owner override), or undefined when absent/invalid. */
  readonly runnerDecision: string | undefined;
  readonly isRepairTask: boolean;
  readonly adversarialReplayFailed: boolean;
  readonly ownerGoldenTraceProvenanceRecoveryRequired: boolean;
}

const REF_EVALUATOR_VERDICTS: ReadonlySet<string> = new Set(['approved', 'needs_revision', 'rejected']);
const REF_ROLLOUT_VERDICTS: ReadonlySet<string> = new Set(['approve_rollout', 'needs_revision', 'reject']);

/**
 * SPEC §3 I3:
 *   - Non-succeeded tasks never ADVANCE.
 *   - needs_human_review is the Owner-attention surface, not an advanceable state.
 *   - A completed repair artificer reopens its source evaluator instead of seeding.
 *   - Evaluator ADVANCE ⇔ effective verdict approved ∧ ¬replayFailed ∧ ¬provenanceRecovery.
 *   - Rollout ADVANCE ⇔ approve_rollout.
 *   - Decision runners without a valid durable verdict fail closed.
 *   - Non-decision runners advance on plain success.
 */
export function referenceTransitionArbitration(input: ReferenceArbitrationInput): ReferenceTransitionKind {
  if (input.taskStatus === 'needs_human_review') return 'HUMAN_REVIEW_REQUIRED';
  if (input.taskStatus !== 'succeeded') return 'NOT_ADVANCEABLE';

  if (input.isRepairTask && input.taskKind === 'artificer') return 'REOPEN_SOURCE_EVALUATOR';

  if (input.taskKind === 'evaluator') {
    if (input.runnerDecision === undefined || !REF_EVALUATOR_VERDICTS.has(input.runnerDecision)) {
      return 'BLOCKED_MISSING_VERDICT';
    }
    if (input.ownerGoldenTraceProvenanceRecoveryRequired) return 'REVISION_REQUIRED';
    if (input.runnerDecision === 'approved' && input.adversarialReplayFailed) return 'REVISION_REQUIRED';
    if (input.runnerDecision === 'approved') return 'ADVANCE';
    if (input.runnerDecision === 'needs_revision') return 'REVISION_REQUIRED';
    return 'TERMINAL_REJECT';
  }

  if (input.taskKind === 'rollout_reviewer') {
    if (input.runnerDecision === undefined || !REF_ROLLOUT_VERDICTS.has(input.runnerDecision)) {
      return 'BLOCKED_MISSING_VERDICT';
    }
    if (input.runnerDecision === 'approve_rollout') return 'ADVANCE';
    if (input.runnerDecision === 'needs_revision') return 'REVISION_REQUIRED';
    return 'TERMINAL_REJECT';
  }

  return 'ADVANCE';
}

// ── I1 — Transition table (census-declared, written independently) ───────────

/**
 * The normal forward edges as declared by SPEC §4.3 BEFORE the census:
 * what the reference believes the forward flow to be. The census test compares
 * this declaration against both `canTransitionTo` and the observed writes;
 * every difference is a census row, not a silent edit.
 */
export const REFERENCE_NORMAL_EDGES: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ['leased'],
  leased: ['succeeded', 'retry_wait', 'failed', 'pending', 'needs_human_review'],
  retry_wait: ['pending'],
  succeeded: [],
  failed: [],
  needs_human_review: ['pending'],
};
