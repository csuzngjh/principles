/**
 * Task status-transition legality — single source of truth (SPEC-PD-FORMAL-VERIFICATION-002 §4.3, OD-3).
 *
 * The table content is the M0 census output (PR #3083): every edge below was
 * either dynamically observed through production write paths against real
 * file-backed SQLite or statically inventoried at a named production call site.
 *
 * Two classes:
 *
 *   normal      — forward lifecycle flow. ANY writer may perform these through
 *                 generic task-store patches.
 *   exceptional — backward/parking edges. Only a caller that declares the
 *                 matching authority may perform them, and each authority is
 *                 confined to the exact edges its sanctioned entry points own.
 *
 * `canTransitionTo` (internalization-task-guards.ts) delegates to the normal
 * table here so documentation and enforcement share one source (OD-3).
 *
 * Enforcement lives in the task store as an atomic SQL predicate on the UPDATE
 * itself — never read-then-write, because Companion and CLI are separate
 * processes and `runWriteUnit` is process-local (SPEC v0.2 C6).
 */
import { PDRuntimeError } from '../../error-categories.js';
import type { PDTaskStatus } from '../../task-status.js';

// ── Status domain: the canonical PDTaskStatus (task-status.ts) — re-exported
// here so transition-policy consumers import policy and domain from one module.
export type { PDTaskStatus } from '../../task-status.js';

/**
 * Normal forward edges, census-verified.
 *
 *   pending    → leased            LeaseManager.acquireLease
 *   leased     → succeeded         markTaskSucceeded (fenced)
 *   leased     → failed            markTaskFailed (fenced) / sweep exhaustion / split-diag failParent
 *   leased     → retry_wait        markTaskRetryWait (fenced) / sweep backoff
 *   leased     → needs_human_review markTaskNeedsHumanReview (fenced) / runner park writes
 *   leased     → pending           releaseLease (fenced)
 *   retry_wait → leased            acquireLease direct re-lease after backoff
 *                                  (the pre-census table missed this NORMAL edge entirely)
 */
export const NORMAL_STATUS_EDGES: Readonly<Record<PDTaskStatus, readonly PDTaskStatus[]>> = {
  pending: ['leased'],
  leased: ['succeeded', 'failed', 'retry_wait', 'needs_human_review', 'pending'],
  retry_wait: ['leased'],
  succeeded: [],
  failed: [],
  needs_human_review: [],
};

// ── Exceptional-edge authorities ─────────────────────────────────────────────

/**
 * Named sanctioned entry points. The authority a caller declares is a claim
 * about WHO it is; the store only checks the edge is inside that authority's
 * set. Adding an authority here is an Owner-visible decision (SPEC §5).
 */
export const TRANSITION_AUTHORITIES = {
  /** recoverFailedTask / recoverSingleFailedTask — Console failed-tasks route, `pd runtime recovery failed-tasks`, `pd pain retry`. Budget accounting lives in buildFailedRecoveryPatch. */
  failed_task_recovery: {
    edges: [['failed', 'pending']],
  },
  /** PainSignalBridge re-trigger on new pain evidence (OD-1 decision A: new evidence opens a new attempt epoch with its own accounting — attemptCount reset, no maxAttempts extension). */
  pain_retrigger: {
    edges: [
      ['failed', 'pending'],
      ['retry_wait', 'pending'],
    ],
  },
  /** ownerRetryNeedsHumanReviewTask — the console/CLI "Recover" action for tasks parked in needs_human_review (both the legacy plain-write path and the PRI-983 CAS variant). */
  owner_retry: {
    edges: [['needs_human_review', 'pending']],
  },
  /**
   * SPEC-PD-EVIDENCE-RECOVERY-001 FR-06: bounded machine-sourced reopen for
   * tasks parked strictly on resolvable evidence/identity waits (never Owner
   * decisions, never already-dispatched or revoked tasks).
   */
  machine_evidence_reopen: {
    edges: [['needs_human_review', 'pending']],
  },
  /**
   * Causal-idempotent revision reopening: reopenTaskForRevision, rule-binding
   * revision, rule-source correction, orchestrator revise-epoch. The reopen
   * state matrix (revision-reopen-preview-confirm-parity.test.ts) is the
   * production contract evidence: pending is a same-status no-op edge, and
   * retry_wait IS an accepted source — the Owner may commission a revision
   * while the task sits in backoff; the reopen ends the backoff immediately.
   */
  revision_reopen: {
    edges: [
      ['succeeded', 'pending'],
      ['needs_human_review', 'pending'],
      ['retry_wait', 'pending'],
    ],
  },
  /**
   * Split-diagnostician pipeline self-management: Stage-C cache invalidation
   * reset (succeeded → pending, attemptCount preserved), ensureSubTask re-pend
   * (retry_wait|failed → pending), budget-exhausted-before-lease failure
   * (pending → failed — the documented exception: no lease was ever acquired).
   */
  diagnostician_pipeline: {
    edges: [
      ['succeeded', 'pending'],
      ['retry_wait', 'pending'],
      ['failed', 'pending'],
      ['pending', 'failed'],
    ],
  },
  /** Parking a wake-eligible task for Owner attention before execution: artificer-intent preflight, consumer-evidence preflight, pain-bridge validation-failure visibility write. */
  owner_attention_park: {
    edges: [
      ['pending', 'needs_human_review'],
      ['retry_wait', 'needs_human_review'],
    ],
  },
  /**
   * InternalizationIntegrityRemediation operator repair (pd runtime
   * internalization-integrity-repair): a corrupted dreamer — succeeded but
   * missing its artifact — is re-queued for re-execution. Fresh-epoch
   * accounting (attemptCount reset, result cleared), so the target is
   * `pending` like every other fresh-epoch entry (pain_retrigger OD-1,
   * failed_task_recovery) — `retry_wait` would assert a transient-failure
   * backoff that never happened.
   */
  integrity_remediation: {
    edges: [['succeeded', 'pending']],
  },
  /**
   * reopenDiagnosticianFamilyInConnection — the store-level atomic family
   * reopen IS the sanctioned entry point (pain-evidence recovery, pd pain
   * retry): the authority is baked into the method rather than declared by
   * callers. leased → pending needs no authority (normal edge; the method
   * only ever clears EXPIRED leases — a live lease aborts the reopen).
   * pending → pending is a same-status write, always legal.
   */
  diagnostician_family_reopen: {
    edges: [
      ['succeeded', 'pending'],
      ['failed', 'pending'],
      ['needs_human_review', 'pending'],
      ['retry_wait', 'pending'],
    ],
  },
} as const satisfies Record<string, { readonly edges: readonly (readonly [PDTaskStatus, PDTaskStatus])[] }>;

export type TaskTransitionAuthority = keyof typeof TRANSITION_AUTHORITIES;

/**
 * Write-time options for status-writing store methods. The authority is a
 * claim about WHO the writer is; it never widens the normal forward edges,
 * it only unlocks the exceptional edges that authority's sanctioned entry
 * points own. Not part of the patch payload — folding it into the patch type
 * would let it leak into TaskRecord.
 */
export interface TransitionWriteOptions {
  readonly transitionAuthority?: TaskTransitionAuthority;
}

// ── Pure predicates ──────────────────────────────────────────────────────────

/** Same-status writes are not transitions and are always legal. */
export function isStatusTransitionLegal(
  from: PDTaskStatus,
  to: PDTaskStatus,
  authority?: TaskTransitionAuthority,
): boolean {
  if (from === to) return true;
  if ((NORMAL_STATUS_EDGES[from] ?? []).includes(to)) return true;
  if (authority !== undefined) {
    return TRANSITION_AUTHORITIES[authority].edges.some(([f, t]) => f === from && t === to);
  }
  return false;
}

export function assertStatusTransitionLegal(
  from: PDTaskStatus,
  to: PDTaskStatus,
  options: { readonly authority?: TaskTransitionAuthority; readonly context: string },
): void {
  if (isStatusTransitionLegal(from, to, options.authority)) return;
  throw new PDRuntimeError(
    'input_invalid',
    `illegal status transition ${from} → ${to}${options.authority !== undefined ? ` (authority: ${options.authority})` : ' (no transition authority declared)'} at ${options.context}. ` +
      'Normal forward edges need no authority; exceptional edges may only be performed by their sanctioned entry points (task-status-transitions.ts).',
    { taskId: options.context, fromStatus: from, toStatus: to, authority: options.authority ?? null },
  );
}

// ── Atomic SQL predicate ─────────────────────────────────────────────────────

/**
 * SQL fragment appended to the UPDATE's WHERE clause, binding the target status
 * as a parameter exactly once. The legality check rides the same atomic
 * statement as the write — there is no read-then-write window (SPEC v0.2 C6).
 *
 * Shape:
 *   AND (
 *     status = <target>                     -- same-status write: not a transition
 *     OR (status = 'pending' AND <target> = 'leased')
 *     OR (status = 'leased' AND <target> IN (...))
 *     OR (status = 'retry_wait' AND <target> = 'leased')
 *     [OR (status = <ex-from> AND <target> = <ex-to>) ... authority extras]
 *   )
 *
 * The target comparison values are parameterized; the status literals are
 * inlined because they come from the closed static tables above, never from
 * caller input.
 */
export function legalTransitionSql(target: PDTaskStatus, authority?: TaskTransitionAuthority): { sql: string; params: unknown[] } {
  const clauses: string[] = ['status = ?'];
  const params: unknown[] = [target];
  for (const [from, targets] of Object.entries(NORMAL_STATUS_EDGES) as [PDTaskStatus, readonly PDTaskStatus[]][]) {
    if (targets.length === 0) continue;
    const list = targets.map((t) => `'${t}'`).join(', ');
    clauses.push(`(status = '${from}' AND ? IN (${list}))`);
    params.push(target);
  }
  if (authority !== undefined) {
    for (const [from, to] of TRANSITION_AUTHORITIES[authority].edges) {
      clauses.push(`(status = '${from}' AND ? = '${to}')`);
      params.push(target);
    }
  }
  return { sql: `AND (${clauses.join(' OR ')})`, params };
}
