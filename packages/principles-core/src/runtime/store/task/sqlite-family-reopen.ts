/**
 * SPEC-CODEX-PAIN-CLOSURE-001 CR-06 (review round-3 P1): atomic diagnostician
 * family reopen — one SQLite transaction re-opens the parent diagnostician
 * task and all existing stage tasks. A LIVE (unexpired) lease on any member
 * aborts the whole reopen (rollback; the running diagnosis wins). An already-
 * expired lease is safely cleared with an incremented lease_generation so
 * recovery does not deadlock waiting for a prior sweep. Store-owned SQL (PRI-47).
 */
import type { SqliteConnection } from '../sqlite-connection.js';
import { assertStatusTransitionLegal } from './task-status-transitions.js';
import type { PDTaskStatus } from '../../task-status.js';

interface FamilyReopenInput {
  readonly parentTaskId: string;
  readonly stageTaskIds: readonly string[];
  readonly parentPatch: { diagnosticJson?: string };
}

function isLiveLease(row: { status: string; lease_expires_at: string | null }, nowMs: number): boolean {
  if (row.status !== 'leased') return false;
  if (row.lease_expires_at === null || row.lease_expires_at.length === 0) return true;
  const expMs = Date.parse(row.lease_expires_at);
  return Number.isNaN(expMs) || expMs > nowMs;
}

export function reopenDiagnosticianFamilyInConnection(
  connection: SqliteConnection,
  input: FamilyReopenInput,
): { reopened: boolean; leased: string[] } {
  const db = connection.getDb();
  const ids = [input.parentTaskId, ...input.stageTaskIds];
  const leased: string[] = [];
  const apply = db.transaction((): boolean => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (const taskId of ids) {
      const row = db.prepare('SELECT status, lease_owner, lease_expires_at FROM tasks WHERE task_id = ?').get(taskId) as
        { status: string; lease_owner: string | null; lease_expires_at: string | null } | undefined;
      if (row === undefined) continue; // stage not created (flat pipeline)
      if (isLiveLease(row, nowMs)) leased.push(taskId);
    }
    if (leased.length > 0) return false; // rollback: a live diagnosis owns a member
    // SPEC-002 §4.3 (I1): validate every member's edge BEFORE writing. The
    // read-then-write ordering is sound here — unlike the general case —
    // because both ride the same `.immediate()` transaction: SQLite's single
    // writer lock admits no interleaving writer between the check and the
    // UPDATEs. A violation throws, rolling the whole reopen back atomically.
    // Given the closed status enum every reachable edge is legal (this method
    // is the sanctioned entry point); the assert is defense-in-depth against
    // enum growth or future misuse, not a runtime-reachable failure.
    for (const taskId of ids) {
      const row = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId) as { status: PDTaskStatus } | undefined;
      if (row === undefined) continue;
      assertStatusTransitionLegal(row.status, 'pending', { authority: 'diagnostician_family_reopen', context: `reopenDiagnosticianFamily(${taskId})` });
    }
    for (const taskId of ids) {
      const exists = db.prepare('SELECT 1 FROM tasks WHERE task_id = ?').get(taskId);
      if (exists === undefined) continue;
      if (taskId === input.parentTaskId) {
        db.prepare(
          "UPDATE tasks SET status = 'pending', attempt_count = 0, lease_owner = NULL, lease_expires_at = NULL, lease_generation = COALESCE(lease_generation, 0) + 1, updated_at = ?, diagnostic_json = COALESCE(?, diagnostic_json) WHERE task_id = ?",
        ).run(nowIso, input.parentPatch.diagnosticJson ?? null, taskId);
      } else {
        db.prepare(
          "UPDATE tasks SET status = 'pending', attempt_count = 0, lease_owner = NULL, lease_expires_at = NULL, lease_generation = COALESCE(lease_generation, 0) + 1, updated_at = ? WHERE task_id = ?",
        ).run(nowIso, taskId);
      }
    }
    return true;
  });
  const reopened = apply.immediate();
  return { reopened, leased };
}
