/**
 * Shared Diagnostician candidate selection (SPEC-PD-AGENT-PAIN-INGRESS-001
 * §8.4.3 / TECHNICAL-DESIGN §8.4.3).
 *
 * Extracted verbatim from the Codex worker so the Codex worker and OpenClaw's
 * L3 automatic execution pick from ONE implementation instead of two copies.
 * The fair-share cursor keeps living in the existing `reconciliation_cursor`
 * authority — no new table, no new column, no new parameter. Only the scope KEY
 * became host-neutral (`diagnostician-fair-share`), which changes one rotation
 * starting point and no task data (rollback = restore the old key).
 *
 * A host-specific consumer reads and writes cursors keyed by ITS host: two
 * hosts scan different task sets, and one shared cursor per status let each
 * of them read the position the other had just written (a paged scan parked
 * past every row of the other host; a fair-share rotation frozen on one
 * class per host). The host-neutral scan keeps the original keys.
 */
import { missingBehaviorProof } from './behavior-target-provenance.js';
import { DIAGNOSIS_HELD_RECOVERY_STATES } from './pain-admission-disposition.js';
import { isRetryWaitBackoffElapsed } from './internalization/internalization-task-guards.js';
import type { TaskRecord } from './task-status.js';
import type { RuntimeStateManager } from './store/runtime-state-manager.js';

/** Host-neutral fair-share cursor scope. */
export const DIAGNOSTICIAN_FAIR_SHARE_SCOPE = 'diagnostician-fair-share';

/** The cursor scope of one consuming host; the original key when the scan is host-neutral. */
function cursorScope(base: string, hostKind: string | undefined): string {
  return hostKind === undefined ? base : `${base}:${hostKind}`;
}

export interface DiagnosticianCandidateStatePort {
  readonly workspaceDir?: string;
  listTasks: RuntimeStateManager['listTasks'];
  getDiagnosticianServiceCursor: RuntimeStateManager['getDiagnosticianServiceCursor'];
  setDiagnosticianServiceCursor: RuntimeStateManager['setDiagnosticianServiceCursor'];
}

/**
 * Oldest pending diagnostician first; retry_wait candidates are filtered to
 * those whose backoff window has ELAPSED, so an old-but-still-waiting task
 * cannot starve a younger eligible one (review P1). The candidate set stays
 * bounded (`limit`), and executePendingDiagnosis re-enforces the backoff
 * window on the chosen task — no double bookkeeping.
 *
 * Fair-share (SPEC §9.1): pending and due-retry are both continuously-eligible
 * classes; neither may starve the other while new pending signals keep
 * arriving. A persistent round-robin cursor alternates service between the two
 * classes — each eligible class is served at least every other cycle, well
 * inside the 3-full-cycle bound. Single-eligible work is always served.
 *
 * Source attribution (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.5): a
 * host-specific consumer passes its own `hostKind` and then only ever claims
 * tasks whose ORIGINAL `diagnostic_json.hostKind` is that host, plus
 * unattributed tasks (no host recorded). Another host's task is filtered
 * inside the store query — before ORDER BY/LIMIT — so it neither gets a lease
 * it would be diagnosed with the wrong host semantics nor displaces this
 * host's candidate from the bounded window. Omitting `hostKind` keeps the
 * host-neutral scan (the OpenClaw auto-run entry that serves any approved
 * host's task).
 */
// eslint-disable-next-line @typescript-eslint/max-params -- 4th param is the additive optional consuming-host scope; keeping (stateManager, limit, nowIso) positional preserves the existing exported signature and all call sites
export async function pickDiagnosticianCandidate(
  stateManager: DiagnosticianCandidateStatePort,
  limit: number,
  nowIso: string,
  hostKind?: string,
): Promise<TaskRecord | null> {
  // PRI-1274 / PRI-1283: waiting tasks and consent-blocked tasks are excluded
  // INSIDE the store query (before ORDER BY + LIMIT). A blocked task must not
  // consume the bounded candidate window or be diagnosed without authorized
  // target evidence; only the explicit waiting state is worker-reconciled.
  // Legacy ready rows stay immutable, but must not head-block later work.
  // Scan at most one additional page per class, resuming on later cycles.
  const nowMs = Date.now();
  const fairShareScope = cursorScope(DIAGNOSTICIAN_FAIR_SHARE_SCOPE, hostKind);
  async function eligible(status: 'pending' | 'retry_wait'): Promise<TaskRecord | undefined> {
    const page = (afterCursor?: { updatedAt: string; taskId: string }) => stateManager.listTasks({
      taskKind: 'diagnostician', status, orderBy: 'updated_at_asc', limit,
      ...(afterCursor ? { afterCursor } : {}),
      ...(status === 'retry_wait' ? { retryWaitBackoffElapsedAtMs: nowMs } : {}),
      excludeRecoveryStates: DIAGNOSIS_HELD_RECOVERY_STATES,
      ...(hostKind !== undefined ? { diagnosticHostKinds: [hostKind, ''] } : {}),
    });
    const blocked = (task: TaskRecord) => missingBehaviorProof(task, stateManager.workspaceDir);
    const usable = (task: TaskRecord) => isRetryWaitBackoffElapsed(task.status, task.leaseExpiresAt, nowMs) && !blocked(task);
    const first = await page();
    const match = first.find(usable);
    const end = first.at(-1);
    if (match || !end || first.length < limit || !first.some(blocked)) return match;
    const scope = cursorScope('diagnostician-proof-scan:' + status, hostKind);
    const cursor = await stateManager.getDiagnosticianServiceCursor(scope);
    const next = await page(cursor?.lastUpdatedAt
      ? { updatedAt: cursor.lastUpdatedAt, taskId: cursor.lastTaskId }
      : { updatedAt: end.updatedAt, taskId: end.taskId });
    const tail = next.at(-1);
    const result = next.find(usable);
    await stateManager.setDiagnosticianServiceCursor(scope, !result && tail && next.length === limit
      ? { lastUpdatedAt: tail.updatedAt, lastTaskId: tail.taskId }
      : { lastUpdatedAt: '', lastTaskId: '' });
    return result;
  }
  const pendingTask = await eligible('pending');
  const retryTask = await eligible('retry_wait') ?? null;
  if (pendingTask === undefined && retryTask === null) return null;
  if (retryTask === null) {
    await stateManager.setDiagnosticianServiceCursor(fairShareScope, { lastUpdatedAt: nowIso, lastTaskId: 'pending' });
    return pendingTask ?? null;
  }
  if (pendingTask === undefined) {
    await stateManager.setDiagnosticianServiceCursor(fairShareScope, { lastUpdatedAt: nowIso, lastTaskId: 'retry_wait' });
    return retryTask;
  }
  const cursor = await stateManager.getDiagnosticianServiceCursor(fairShareScope);
  const serveRetryFirst = cursor?.lastTaskId !== 'retry_wait';
  const servedClass = serveRetryFirst ? 'retry_wait' : 'pending';
  await stateManager.setDiagnosticianServiceCursor(fairShareScope, { lastUpdatedAt: nowIso, lastTaskId: servedClass });
  return serveRetryFirst ? retryTask : pendingTask;
}
