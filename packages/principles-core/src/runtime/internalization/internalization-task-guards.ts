/**
 * Internalization Task Guards (PRI-62)
 *
 * Pure Boolean guard functions that validate individual conditions
 * for the Internalization Engine state machine.
 *
 * Key constraints (ADR-0003 Section 3.9):
 *   - Terminal task states: succeeded and failed only
 *   - resultRef is immutable only after status transitions to succeeded
 *   - lastError can be updated during retry_wait and failed transitions
 *   - dependencyTaskIds gating must fail closed
 *
 * @see docs/adr/0003-peer-agent-state-machine-orchestration.md
 */

import type { PDTaskStatus, TaskRecord } from '../task-status.js';
import { NORMAL_STATUS_EDGES } from '../store/task/task-status-transitions.js';
import type { PITaskRecord, PIArtifact } from './peer-runner-contracts.js';

// ── Lease Acquisition Guards ─────────────────────────────────────────────────

/**
 * Backoff predicate (single authority, shared by canRetryNow and non-PI
 * callers such as the PainSignalBridge pending-diagnosis path, PRI-624).
 *
 * When a task enters retry_wait, recovery-sweep sets leaseExpiresAt to
 * now + backoffMs (the "retry-after" deadline). The task should NOT be
 * re-leased until that deadline has passed. For non-retry_wait statuses the
 * answer is always true (no backoff gating applies).
 */
export function isRetryWaitBackoffElapsed(status: PDTaskStatus, leaseExpiresAt: string | null | undefined, nowMs: number = Date.now()): boolean {
  if (status !== 'retry_wait') return true;
  if (!leaseExpiresAt) return true;
  const retryAfterMs = new Date(leaseExpiresAt).getTime();
  if (Number.isNaN(retryAfterMs)) return true;
  return retryAfterMs <= nowMs;
}

export function canRetryNow(task: PITaskRecord, nowMs: number = Date.now()): boolean {
  return isRetryWaitBackoffElapsed(task.status, task.leaseExpiresAt, nowMs);
}

/**
 * Returns true if the task status allows acquiring a lease.
 *
 * Only `pending` and `retry_wait` can be leased:
 *   - pending: task is waiting for a runner to pick it up
 *   - retry_wait: task is recovering after a transient failure
 *
 * Terminal states (succeeded/failed) are not leaseable.
 * `leased` tasks already have an active lease and cannot be re-leased.
 *
 * Note: This does NOT check backoff timing. Use canRetryNow() to gate
 * retry_wait tasks whose backoff period has not yet expired.
 */
export function canAcquireLease(task: PITaskRecord): boolean {
  return task.status === 'pending' || task.status === 'retry_wait';
}

// ── Dependency Gate ───────────────────────────────────────────────────────────

/**
 * Returns true if ALL dependency tasks have reached succeeded state.
 *
 * Fail-closed: if ANY dependency is not found in the dependencies array,
 * or is not in succeeded state, returns false.
 *
 * Empty dependencyTaskIds means no gating — returns true.
 */
export function areDependenciesMet(
  task: PITaskRecord,
  dependencies: readonly TaskRecord[],
): boolean {
  if (task.dependencyTaskIds.length === 0) {
    return true;
  }

  const depMap = new Map(dependencies.map(d => [d.taskId, d]));

  for (const depId of task.dependencyTaskIds) {
    const dep = depMap.get(depId);
    if (!dep || dep.status !== 'succeeded') {
      return false;
    }
  }

  return true;
}

// ── Status Transition Guards ─────────────────────────────────────────────────

/**
 * Returns true if a PDTaskStatus transition is a NORMAL forward edge — one any
 * writer may perform through generic task-store patches (OD-3, SPEC-002 §4.3).
 *
 * The table delegates to `NORMAL_STATUS_EDGES` in
 * `store/task/task-status-transitions.ts` — documentation and enforcement
 * share one source. The M0 census (PR #3083) corrected the pre-enforcement
 * table this function used to hard-code:
 *
 *   ADDED   retry_wait  → leased    acquireLease re-leases directly after
 *                                   backoff; the old table missed this NORMAL
 *                                   edge entirely (its own comment admitted
 *                                   "recovery sweep resets" to pending, which
 *                                   the sweep never does)
 *   REMOVED retry_wait  → pending   never a normal edge — only the pain
 *                                   re-trigger performs it (exceptional,
 *                                   `pain_retrigger` authority)
 *   REMOVED succeeded   → pending   exceptional — `revision_reopen` /
 *                                   `diagnostician_pipeline` /
 *                                   `diagnostician_family_reopen` authorities
 *   REMOVED needs_human_review → pending  exceptional — `owner_retry` /
 *                                   `revision_reopen` /
 *                                   `diagnostician_family_reopen` authorities
 *   REMOVED the "failed is terminal" absolutism — `failed_task_recovery`,
 *                                   `pain_retrigger` and `diagnostician_pipeline`
 *                                   own sanctioned failed → pending edges
 *
 * Exceptional backward/parking edges are not "invalid" — they require their
 * sanctioned authority at the store. This predicate answers the narrower
 * question: may ANY writer perform this edge without declaring authority?
 */
export function canTransitionTo(currentStatus: PDTaskStatus, newStatus: PDTaskStatus): boolean {
  return (NORMAL_STATUS_EDGES[currentStatus] ?? []).includes(newStatus);
}

// ── Immutability Guards ─────────────────────────────────────────────────────

/**
 * Returns true if resultRef is now immutable (task reached succeeded).
 *
 * Per ADR-0003: resultRef becomes immutable after task enters succeeded state.
 * Before succeeded, resultRef may still be set or updated.
 */
export function isResultRefImmutable(task: PITaskRecord): boolean {
  return task.status === 'succeeded';
}

/**
 * Returns true if lastError can be updated for this task.
 *
 * lastError can be updated during retry_wait and failed transitions.
 * It is NOT updated during pending (no error yet) or succeeded (terminal).
 */
export function canUpdateLastError(task: PITaskRecord): boolean {
  return task.status === 'retry_wait' || task.status === 'failed';
}

// ── Artifact Guards ──────────────────────────────────────────────────────────

/**
 * Returns true if the artifact has been rejected by the evaluator.
 *
 * Per ADR-0003 Section 3.7: rejected artifacts trigger a corrective feedback
 * loop but do NOT directly set the source task to failed.
 */
export function isArtifactRejected(artifact: PIArtifact): boolean {
  return artifact.validationStatus === 'rejected';
}

// ── Three Strikes Out Guards (PRI-141) ──────────────────────────────────────

export const DEFAULT_UNRESOLVABLE_THRESHOLD = 3;

export function isUnresolvable(task: PITaskRecord, threshold: number = DEFAULT_UNRESOLVABLE_THRESHOLD): boolean {
  const count = task.rejectionCount ?? 0;
  return count >= threshold;
}

export function recordRejection(task: PITaskRecord): PITaskRecord {
  const currentCount = task.rejectionCount ?? 0;
  return {
    ...task,
    rejectionCount: currentCount + 1,
    updatedAt: new Date().toISOString(),
  };
}

// ── Retry Wait Staleness TTL (PRI-442) ───────────────────────────────────────

/**
 * Default maximum time a task may remain in `retry_wait` before being
 * considered stale. 24 hours — conservative threshold; if a task has been
 * in retry_wait this long without recovery, something is likely wrong
 * (e.g. recovery sweep not running, persistent transient failure).
 */
export const DEFAULT_RETRY_WAIT_STALE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
