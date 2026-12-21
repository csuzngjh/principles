import type { Database } from 'better-sqlite3';

interface LeaseRunBinding {
  taskId: string;
  leaseGeneration: number;
  owner: string;
  runId: string;
}

/** Written only by lease acquisition, within the transaction that creates the Run. */
export function bindAcquiredLeaseRun(db: Database, binding: LeaseRunBinding): void {
  // This optional side table leaves the existing state.db baseline readable
  // by older runtimes. In particular, their unbound runs are not inferred.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_lease_run_bindings (
      task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
      lease_generation INTEGER NOT NULL CHECK (lease_generation > 0),
      lease_owner TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE
    )
  `);
  db.prepare(`
    INSERT INTO task_lease_run_bindings (task_id, lease_generation, lease_owner, run_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(task_id) DO UPDATE SET
      lease_generation = excluded.lease_generation, lease_owner = excluded.lease_owner, run_id = excluded.run_id
  `).run(binding.taskId, binding.leaseGeneration, binding.owner, binding.runId);
}

interface ExpiredLeaseRun {
  taskId: string;
  leaseGeneration: number;
  owner: string | null;
  endedAt: string;
  errorCategory: 'lease_expired' | 'workspace_dirty';
}

/** Called after the task's expired-lease CAS, before that same transaction commits. */
export function closeExpiredLeaseRun(db: Database, lease: ExpiredLeaseRun): void {
  if (lease.owner === null || lease.leaseGeneration <= 0) return;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_lease_run_bindings'").get() === undefined) {
    return; // Existing DB/current lease was minted by an older writer.
  }
  db.prepare(`
    UPDATE runs SET execution_status = 'failed', ended_at = ?, updated_at = ?,
      reason = 'lease_expired', error_category = ?
    WHERE task_id = ? AND execution_status = 'running' AND ended_at IS NULL
      AND run_id = (
        SELECT run_id FROM task_lease_run_bindings
        WHERE task_id = ? AND lease_generation = ? AND lease_owner = ?
      )
  `).run(lease.endedAt, lease.endedAt, lease.errorCategory, lease.taskId, lease.taskId, lease.leaseGeneration, lease.owner);
}
