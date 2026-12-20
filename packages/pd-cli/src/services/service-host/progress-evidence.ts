/**
 * lastProgressAt evidence (task §6, FR-10 / AC-12, TD §7.2).
 *
 * `lastProgressAt` must reflect ACTUAL persisted business progress — never
 * process start, PID liveness, worker "ready", or a bare cycle completion
 * over an empty backlog. The primary evidence source is the Workspace's own
 * task table in `.pd/state.db` (the single task authority, SPEC §9): the
 * adapter snapshots (taskId → status) read-only BEFORE and AFTER the cycle,
 * and progress is a NEW task or a STATUS transition. A pure `updatedAt`
 * bump (lease renewal without a state change) is deliberately NOT progress.
 *
 * Read semantics (rc-9 + PRI-991 discipline):
 *  - a workspace with NO state.db yet is an EMPTY task set (`storePresent:
 *    false`), never an error — nothing is persisted, so nothing progressed;
 *    the file is never created by this reader;
 *  - an existing store is opened read-only (pure readonly first; a
 *    query_only recovery open as fallback for WAL/shm corner states);
 *  - a store that exists but cannot be read (corrupt, locked) is a
 *    STRUCTURED failure — the adapter degrades rather than guessing.
 *
 * Secondary (corroborating) evidence comes from the Worker cycle's own
 * structured report (diagnostician succeeded, downstream ran, post-
 * processing resumed, catch-up ingested) — extracted separately by each
 * adapter because the two report shapes differ.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';

/** Bounded snapshot: the most recently updated tasks are the diff surface. */
const SNAPSHOT_LIMIT = 500;
const TASK_SNAPSHOT_SQL =
  'SELECT task_id AS taskId, status, updated_at AS updatedAt FROM tasks ORDER BY updated_at DESC LIMIT ?';

export interface TaskProgressSnapshot {
  /** taskId → status (the durable state machine position). */
  readonly tasks: ReadonlyMap<string, string>;
  /** taskId → updatedAt at snapshot time (per-task write timestamp). */
  readonly taskUpdatedAt: ReadonlyMap<string, string>;
  readonly maxUpdatedAt: string | null;
  /** False when no state.db exists yet (empty task set, not an error). */
  readonly storePresent: boolean;
}

export interface TaskProgressEvidence {
  /** At least one new task or status transition between the two snapshots. */
  readonly taskStateChanged: boolean;
  readonly changedCount: number;
  /** Max updatedAt among changed/new tasks — the progress timestamp, or null. */
  readonly changedAt: string | null;
}

export type TaskProgressRead =
  | { readonly ok: true; readonly snapshot: TaskProgressSnapshot }
  | { readonly ok: false; readonly reason: string };

interface TaskRow {
  taskId: string;
  status: string;
  updatedAt: string;
}

function isTaskRow(value: unknown): value is TaskRow {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.taskId === 'string'
    && typeof row.status === 'string'
    && typeof row.updatedAt === 'string';
}

/** Open the existing store for reading without creating or logically writing it. */
function openReadonly(dbPath: string, busyTimeoutMs: number): Database.Database {
  try {
    return openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs });
  } catch {
    // WAL corner states (checkpointed clean, no -shm) can defeat a pure
    // readonly open; a write-CAPABLE open performs the WAL/shm recovery with
    // `query_only` pinning the logical database against any write.
    return openSqliteDatabase(dbPath, {
      fileMustExist: true,
      busyTimeoutMs,
      wal: false,
      onOpen: (conn) => {
        conn.pragma('query_only = ON');
      },
    });
  }
}

/**
 * Read the (taskId → status) task snapshot. Side-effect free: a missing
 * state.db is an empty snapshot; the reader never creates the store.
 */
function emptySnapshot(): TaskProgressRead {
  return {
    ok: true,
    snapshot: { tasks: new Map(), taskUpdatedAt: new Map(), maxUpdatedAt: null, storePresent: false },
  };
}

export function readTaskProgressSnapshot(workspaceDir: string, options?: { busyTimeoutMs?: number }): TaskProgressRead {
  // P1-02 (final closure): the SQLite busy timeout is the CALLER's bounded
  // budget — for the shadow adapter that is the remaining workspace
  // deadline, never an independent fixed wait. A locked store then fails
  // inside the deadline instead of the read silently overrunning it.
  const busyTimeoutMs = Math.max(0, Math.floor(options?.busyTimeoutMs ?? 5_000));
  const dbPath = path.join(path.resolve(workspaceDir), '.pd', 'state.db');
  // P2-03 (final-remediation review): stat errors are CLASSIFIED — only a
  // genuine ENOENT is the empty-task-set case; every other failure
  // (EACCES/EPERM/EIO, a non-regular path, an unreadable parent) is
  // evidence-unavailable, never a fabricated "empty store".
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dbPath);
  } catch (error) {
    const code = (error as { code?: string }).code ?? 'unknown';
    if (code === 'ENOENT') return emptySnapshot();
    return { ok: false, reason: `progress_snapshot_stat_failed:${code}` };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: 'progress_snapshot_not_a_file' };
  }
  let db: Database.Database;
  try {
    db = openReadonly(dbPath, busyTimeoutMs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `progress_snapshot_open_failed:${message.slice(0, 160)}` };
  }
  try {
    const rows: unknown[] = db.prepare(TASK_SNAPSHOT_SQL).all(SNAPSHOT_LIMIT);
    const tasks = new Map<string, string>();
    const taskUpdatedAt = new Map<string, string>();
    let maxUpdatedAt: string | null = null;
    for (const row of rows) {
      if (!isTaskRow(row)) continue;
      tasks.set(row.taskId, row.status);
      taskUpdatedAt.set(row.taskId, row.updatedAt);
      if (maxUpdatedAt === null || row.updatedAt > maxUpdatedAt) maxUpdatedAt = row.updatedAt;
    }
    return { ok: true, snapshot: { tasks, taskUpdatedAt, maxUpdatedAt, storePresent: true } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `progress_snapshot_read_failed:${message.slice(0, 160)}` };
  } finally {
    try {
      db.close();
    } catch {
      // best-effort close of our own reader
    }
  }
}

/**
 * Diff two snapshots into progress evidence. A change is a NEW taskId or a
 * STATUS transition; updatedAt-only movement (lease renewal) does not count.
 *
 * `changedAt` is the max `updatedAt` over the tasks that ACTUALLY changed —
 * never the snapshot's global max: an unchanged task's lease renewal can hold
 * a later updatedAt than the real transition, and the renewal is deliberately
 * not progress (CodeRabbit review fix). When nothing changed it is null (a
 * completed-but-empty cycle keeps the prior value at the status layer, §6).
 */
export function diffTaskProgress(before: TaskProgressSnapshot, after: TaskProgressSnapshot): TaskProgressEvidence {
  let changedCount = 0;
  let changedAt: string | null = null;
  for (const [taskId, status] of after.tasks) {
    const previous = before.tasks.get(taskId);
    if (previous === undefined || previous !== status) {
      changedCount += 1;
      const stamp = after.taskUpdatedAt.get(taskId);
      if (stamp !== undefined && (changedAt === null || stamp > changedAt)) changedAt = stamp;
    }
  }
  // A task REMOVED between snapshots (e.g. cleanup) is not business progress
  // for this contract — only new/transitioned tasks count.
  const taskStateChanged = changedCount > 0;
  return {
    taskStateChanged,
    changedCount,
    changedAt: taskStateChanged ? changedAt : null,
  };
}
