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
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { TaskRecordSchema, type PDTaskStatus, type TaskRecord } from '../../task-status.js';
import type { TaskStoreUpdatePatch } from './task-store.js';
import type { FailedTaskRecoveryResult } from '../../recovery-sweep-service.js';
import { assessRecoveryMetadataGuard } from '../../internalization/pitask-metadata.js';
import { PDRuntimeError } from '../../error-categories.js';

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

/**
 * ONE patch builder for the failed→pending reset — the legacy batch path and
 * the strict single-task path share this so the mutation content has exactly
 * one authority (P4). Budget semantics: exhausted + reset → maxAttempts =
 * max(maxAttempts, attemptCount) + 3, attemptCount 0; otherwise maxAttempts
 * unchanged, attemptCount 0. lastError / lease / resultRef cleared; runs,
 * artifacts are NEVER touched. The strict path additionally injects the
 * durable audit fact via `diagnosticJson` (P1-03) — the batch path keeps the
 * metadata payload untouched.
 */
export function buildFailedRecoveryPatch(
  task: Pick<TaskRecord, 'attemptCount' | 'maxAttempts'>,
  resetBudget: boolean,
): { isExhausted: boolean; newMaxAttempts: number; patch: TaskStoreUpdatePatch } {
  const isExhausted = task.attemptCount >= task.maxAttempts;
  const newMaxAttempts = isExhausted && resetBudget
    ? Math.max(task.maxAttempts, task.attemptCount) + 3
    : task.maxAttempts;
  return {
    isExhausted,
    newMaxAttempts,
    patch: {
      status: 'pending',
      attemptCount: 0,
      maxAttempts: newMaxAttempts,
      lastError: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      resultRef: null,
    },
  };
}

/** Same-evidence retry: successful stages and their artifacts are authoritative.
 * Do not use the owner-statement reopen above, which intentionally reruns them.
 * The parent becomes eligible for leasing only after all failed children have
 * been reset in the same immediate transaction.
 */
export function diagnosisRecoveryPreview(connection: SqliteConnection, parentId: string) {
  const ids = [parentId, ...['diag_rootcause','diag_distiller','diag_router'].map(kind => kind + '-' + parentId)];
  const rows = connection.getDb().prepare(
    'SELECT task_id,task_kind,input_ref,status,attempt_count,max_attempts,lease_generation,updated_at FROM tasks WHERE task_id IN (?,?,?,?) ORDER BY task_id',
  ).all(...ids);
  const schema = Type.Object({
    task_id:Type.String(),task_kind:Type.String(),input_ref:Type.Union([Type.String(),Type.Null()]),
    status:TaskRecordSchema.properties.status,attempt_count:TaskRecordSchema.properties.attemptCount,
    max_attempts:TaskRecordSchema.properties.maxAttempts,lease_generation:Type.Integer(),updated_at:Type.String(),
  });
  return rows.map(row => {
    if (!Value.Check(schema,row)) throw new PDRuntimeError('storage_unavailable','Invalid diagnosis recovery row');
    const budget = buildFailedRecoveryPatch({attemptCount:row.attempt_count,maxAttempts:row.max_attempts},true);
    return {taskId:row.task_id,status:row.status,attemptCount:row.attempt_count,maxAttempts:row.max_attempts,
      nextMaxAttempts:row.status === 'failed' ? budget.newMaxAttempts : row.max_attempts,
      generation:row.lease_generation,updatedAt:row.updated_at};
  });
}

export function recoverFailedDiagnosticianFamilyInConnection(
  connection: SqliteConnection, input: { parentTaskId: string; force: boolean; allowRetryWait?: boolean; expectedFamily?: string | null | readonly string[] },
): FailedTaskRecoveryResult[] {
  const { parentTaskId, force, allowRetryWait = false } = input;
  const db = connection.getDb();
  const rowSchema = Type.Object({
    task_id: TaskRecordSchema.properties.taskId,
    task_kind: TaskRecordSchema.properties.taskKind,
    input_ref: Type.Union([Type.String(), Type.Null()]),
    status: TaskRecordSchema.properties.status,
    attempt_count: TaskRecordSchema.properties.attemptCount,
    max_attempts: TaskRecordSchema.properties.maxAttempts,
    lease_generation: Type.Integer({minimum:0}), created_at:Type.String(), updated_at:Type.String(),
    diagnostic_json:Type.Union([Type.String(),Type.Null()]), lease_owner:Type.Null(), lease_expires_at:Type.Null(),
  });
  const read = db.prepare('SELECT task_id, task_kind, input_ref, status, attempt_count, max_attempts,lease_generation,created_at,updated_at,diagnostic_json,lease_owner,lease_expires_at FROM tasks WHERE task_id = ?');
  const readRow = (taskId: string) => {
    const row = read.get(taskId);
    if (row === undefined) return undefined;
    if (Value.Check(Type.Object({lease_owner:Type.Null(),lease_expires_at:Type.Null()}), row) === false) {
      throw new PDRuntimeError('lease_conflict', 'Diagnosis member still carries a lease. Wait for the recovery sweep.');
    }
    if (!Value.Check(rowSchema, row)) {
      throw new PDRuntimeError('storage_unavailable', `Diagnosis family task ${taskId} has invalid stored fields`);
    }
    const metadata = assessRecoveryMetadataGuard({
      taskId:row.task_id, taskKind:row.task_kind, status:row.status, createdAt:row.created_at, updatedAt:row.updated_at,
      attemptCount:row.attempt_count, maxAttempts:row.max_attempts, diagnosticJson:row.diagnostic_json ?? undefined,
    });
    if (metadata.state === 'invalid' || (metadata.state === 'valid' && metadata.piTask.completionIntent?.status === 'pending')) {
      throw new PDRuntimeError('lease_conflict','Invalid diagnosis metadata or pending completion. Inspect before retrying.');
    }
    return row;
  };
  return db.transaction(() => {
    if ((input.expectedFamily === null || typeof input.expectedFamily === 'string') && input.expectedFamily !== JSON.stringify(diagnosisRecoveryPreview(connection,parentTaskId))) {
      throw new PDRuntimeError('lease_conflict','Diagnosis preview missing or changed. Refresh Failed Tasks before confirming.');
    }
    const parent = readRow(parentTaskId);
    if (!parent || parent.task_kind !== 'diagnostician' ||
        (parent.status !== 'failed' && !(allowRetryWait && parent.status === 'retry_wait'))) return [];
    if (db.prepare(`SELECT 1 FROM tasks WHERE input_ref = ? AND task_kind IN ('diag_rootcause','diag_distiller','diag_router')
        AND task_id <> task_kind || '-' || ? LIMIT 1`).get(parentTaskId,parentTaskId)) {
      throw new PDRuntimeError('lease_conflict','Unexpected diagnosis member identity. Inspect before retrying.');
    }
    const family = [parent];
    for (const kind of ['diag_rootcause', 'diag_distiller', 'diag_router']) {
      const child = readRow(`${kind}-${parentTaskId}`);
      if (!child) continue;
      // ID alone is not sufficient to mutate another task.
      if (child.task_kind !== kind || child.input_ref !== parentTaskId) {
        throw new PDRuntimeError('lease_conflict', `Diagnosis stage ${child.task_id} is not bound to this parent`);
      }
      if (child.status === 'leased' || child.status === 'needs_human_review') {
        throw new PDRuntimeError('lease_conflict', `Diagnosis stage ${child.task_id} is ${child.status}; family not recovered`);
      }
      family.push(child);
    }
    const failed = family.filter(row => row.status === 'failed');
    // Batch consent covers the failed members enumerated by this invocation.
    // Console consent above pins the complete preview including unchanged stages.
    if (Array.isArray(input.expectedFamily)) {
      const expected = new Set(input.expectedFamily);
      if (failed.length !== expected.size || failed.some(row => !expected.has(row.task_id))) {
        throw new PDRuntimeError('lease_conflict','Failed diagnosis membership changed. Refresh the batch preview.');
      }
    }
    const nowIso = new Date().toISOString();
    const recovered: FailedTaskRecoveryResult[] = [];
    for (const row of failed) {
      const { isExhausted, newMaxAttempts, patch } = buildFailedRecoveryPatch({
        attemptCount: row.attempt_count, maxAttempts: row.max_attempts,
      }, force);
      if (isExhausted && !force) {
        throw new PDRuntimeError('input_invalid',
          `Task ${row.task_id} has exhausted max attempts (${row.attempt_count}/${row.max_attempts}). Use force to recover.`);
      }
      assertStatusTransitionLegal(row.status, 'pending', { authority: 'failed_task_recovery',
        context: `recoverFailedDiagnosticianFamily(${row.task_id})` });
      // This writer owns BEGIN IMMEDIATE: failed budget and identity cannot
      // change between the reads and writes, and any throw rolls back all.
      db.prepare("UPDATE tasks SET status = ?, attempt_count = ?, max_attempts = ?, last_error = ?, lease_owner = ?, lease_expires_at = ?, result_ref = ?, updated_at = ? WHERE task_id = ?")
        .run(patch.status, patch.attemptCount, newMaxAttempts, patch.lastError, patch.leaseOwner, patch.leaseExpiresAt, patch.resultRef, nowIso, row.task_id);
      recovered.push({ taskId: row.task_id, previousStatus: row.status, newStatus: 'pending',
        attemptCount: 0, maxAttempts: newMaxAttempts, forceApplied: isExhausted && force,
        previousAttemptCount: row.attempt_count, previousMaxAttempts: row.max_attempts });
    }
    return recovered;
  }).immediate();
}
