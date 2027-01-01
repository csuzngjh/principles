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
import { PDRuntimeError } from '../../error-categories.js';
import { createHash, randomUUID } from 'node:crypto';
import { hydratePITaskRecord, mergePITaskMetadata, createPITaskDiagnosticJson, parsePITaskMetadata, FAILED_TASK_RECOVERY_RETENTION } from '../../internalization/pitask-metadata.js';

/** TaskRecord.diagnosticJson is optional — normalize to the store's null contract. */
export function readRawDiagnosticJson(task: TaskRecord): string | null {
  return typeof task.diagnosticJson === 'string' ? task.diagnosticJson : null;
}

/**
 * PRI-991 (P1-02): recovery metadata guard — the recovery qualification
 * contract over the task's diagnostic payload. This is a STRUCTURAL check
 * only; the governance judgment itself stays with the ONE hydration
 * authority (hydratePITaskRecord) — no second parser, no second truth.
 *
 *   'absent'  — no payload or valid JSON without the `pi_metadata` key:
 *               legal legacy shape (production: failed diagnostician tasks).
 *               A completion intent cannot exist where there is no PI
 *               metadata, so recovery may proceed (batch parity, T02-F).
 *   'valid'   — `pi_metadata` present and hydrates through the single
 *               authority; the completionIntent guard is meaningful.
 *   'invalid' — unparseable JSON, or `pi_metadata` present but failing
 *               hydration: a corrupted governance record must fail CLOSED
 *               (`invalid_task_metadata`), never read as "no intent" (T02-A/B/C).
 */
type RecoveryMetadataGuard =
  | { state: 'absent' }
  | { state: 'valid'; piTask: NonNullable<ReturnType<typeof hydratePITaskRecord>> }
  | { state: 'invalid' };

export function assessRecoveryMetadataGuard(task: TaskRecord): RecoveryMetadataGuard {
  const raw = readRawDiagnosticJson(task);
  if (raw === null || raw.trim() === '') return { state: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: 'invalid' };
  }
  const hasPiMetadata = typeof parsed === 'object'
    && parsed !== null
    && !Array.isArray(parsed)
    && Object.hasOwn(parsed, 'pi_metadata');
  if (!hasPiMetadata) return { state: 'absent' };
  const piTask = hydratePITaskRecord(task);
  if (piTask === null) return { state: 'invalid' };
  return { state: 'valid', piTask };
}

/** The existing task audit fact travels in the same write as recovery. */
export function addFailedRecoveryAuditFact(
  metadata: RecoveryMetadataGuard,
  patch: TaskStoreUpdatePatch,
  details: { attemptCount: number; maxAttempts: number; newMaxAttempts: number; budgetResetApplied: boolean; operator?: string },
): string {
  const actionId = randomUUID();
  if (metadata.state === 'valid') {
    const merged = mergePITaskMetadata(metadata.piTask, {
      failedTaskRecoveries: [
        ...(metadata.piTask.failedTaskRecoveries ?? []),
        {
          actionId, recoveredAt: new Date().toISOString(), operator: details.operator?.trim() || null,
          previousStatus: 'failed', previousAttemptCount: details.attemptCount,
          previousMaxAttempts: details.maxAttempts, newMaxAttempts: details.newMaxAttempts,
          budgetResetApplied: details.budgetResetApplied,
        },
      ].slice(-FAILED_TASK_RECOVERY_RETENTION),
    });
    patch.diagnosticJson = createPITaskDiagnosticJson(merged);
  }
  return actionId;
}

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

// The evidence scan races ordinary Pain recovery and the diagnostic Worker.
// Only the latest successful round may spend new evidence. Reopening and
// recording its receipt must succeed together, including across split stages.
export function reconcileDiagnosisEvidenceInConnection(connection: SqliteConnection, input: {
  candidateId: string;
  parentTaskId: string;
  painId: string;
  sourceJson: string | null;
  admissionJson: string;
  nextJson: string;
  changed: boolean;
}): boolean {
  const db = connection.getDb();
  return db.transaction(() => {
    const eligible = db.prepare(`
      SELECT 1 FROM principle_candidates c
      JOIN tasks t ON t.task_id = c.task_id
      JOIN tasks parent ON parent.task_id = ?
      WHERE c.candidate_id = ? AND c.status = 'pending' AND c.admission_json = ?
        AND (t.task_id = parent.task_id OR
          (t.task_kind IN ('diag_router','diag_distiller','diag_rootcause') AND t.input_ref = parent.task_id))
        AND parent.task_kind = 'diagnostician' AND parent.status = 'succeeded'
        AND parent.input_ref = ? AND parent.diagnostic_json IS ?
        AND c.source_run_id = (SELECT run_id FROM runs WHERE task_id = t.task_id
          AND execution_status = 'succeeded' ORDER BY started_at DESC, rowid DESC LIMIT 1)
    `).get(input.parentTaskId, input.candidateId, input.admissionJson, input.painId, input.sourceJson);
    if (!eligible) return false;
    if (input.changed) {
      const result = reopenDiagnosticianFamilyInConnection(connection, {
        parentTaskId: input.parentTaskId,
        stageTaskIds: ['diag_rootcause', 'diag_distiller', 'diag_router'].map(stage => `${stage}-${input.parentTaskId}`),
        parentPatch: {},
      });
      if (!result.reopened) return false;
    }
    const receipt = db.prepare('UPDATE principle_candidates SET admission_json = ? WHERE candidate_id = ? AND admission_json = ?')
      .run(input.nextJson, input.candidateId, input.admissionJson);
    if (receipt.changes !== 1) throw new Error('evidence_recovery_receipt_conflict');
    return input.changed;
  }).immediate();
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
export interface FailedDiagnosisRecoveryPlan {
  snapshot: string;
  members: { taskId: string; status: PDTaskStatus; attemptCount: number; maxAttempts: number }[];
}

function readDiagnosisRecoveryPlan(connection: SqliteConnection, parentTaskId: string, allowRetryWait = false) {
  const db = connection.getDb();
  const rowSchema = Type.Object({
    task_id: TaskRecordSchema.properties.taskId,
    task_kind: TaskRecordSchema.properties.taskKind,
    input_ref: Type.Union([Type.String(), Type.Null()]),
    status: TaskRecordSchema.properties.status,
    attempt_count: TaskRecordSchema.properties.attemptCount,
    max_attempts: TaskRecordSchema.properties.maxAttempts,
    lease_owner: Type.Union([Type.String(), Type.Null()]),
    lease_expires_at: Type.Union([Type.String(), Type.Null()]),
    lease_generation: Type.Integer({ minimum: 0 }),
    diagnostic_json: Type.Union([Type.String(), Type.Null()]),
    result_ref: Type.Union([Type.String(), Type.Null()]),
    created_at: TaskRecordSchema.properties.createdAt,
    updated_at: TaskRecordSchema.properties.updatedAt,
  });
  const read = db.prepare('SELECT task_id, task_kind, input_ref, status, attempt_count, max_attempts, lease_owner, lease_expires_at, lease_generation, diagnostic_json, result_ref, created_at, updated_at FROM tasks WHERE task_id = ?');
  const readRow = (taskId: string) => {
    const row = read.get(taskId);
    if (row === undefined) return undefined;
    if (!Value.Check(rowSchema, row)) {
      throw new PDRuntimeError('storage_unavailable', `Diagnosis family task ${taskId} has invalid stored fields`);
    }
    return row;
  };
  const parent = readRow(parentTaskId);
  if (!parent || parent.task_kind !== 'diagnostician' ||
      (parent.status !== 'failed' && !(allowRetryWait && parent.status === 'retry_wait'))) return null;
  const family = [parent];
  for (const kind of ['diag_rootcause', 'diag_distiller', 'diag_router']) {
    const child = readRow(`${kind}-${parentTaskId}`);
    if (!child) continue;
    if (child.task_kind !== kind || child.input_ref !== parentTaskId) {
      throw new PDRuntimeError('lease_conflict', `Diagnosis stage ${child.task_id} is not bound to this parent`);
    }
    if (!['failed', 'pending', 'succeeded', 'retry_wait'].includes(child.status)) {
      throw new PDRuntimeError('lease_conflict', `Diagnosis stage ${child.task_id} is ${child.status}; family not recovered`);
    }
    family.push(child);
  }
  const boundStages = db.prepare(
    "SELECT task_id FROM tasks WHERE input_ref = ? AND task_kind IN ('diag_rootcause','diag_distiller','diag_router')",
  ).all(parentTaskId);
  if (boundStages.some((row) => !Value.Check(Type.Object({ task_id: Type.String() }), row)
      || !family.some(member => member.task_id === row.task_id))) {
    throw new PDRuntimeError('lease_conflict', 'Diagnosis family contains a noncanonical stage binding; family not recovered');
  }
  for (const row of family) {
    if (row.lease_owner !== null || row.lease_expires_at !== null) {
      throw new PDRuntimeError('lease_conflict', `Diagnosis family task ${row.task_id} still has a lease; family not recovered`);
    }
  }
  const metadataByTask = new Map<string, RecoveryMetadataGuard>();
  for (const row of family) {
    const metadata = assessRecoveryMetadataGuard({
      taskId: row.task_id, taskKind: row.task_kind, status: row.status,
      attemptCount: row.attempt_count, maxAttempts: row.max_attempts,
      createdAt: row.created_at, updatedAt: row.updated_at, inputRef: row.input_ref ?? undefined,
      diagnosticJson: row.diagnostic_json ?? undefined, resultRef: row.result_ref ?? undefined,
      leaseGeneration: row.lease_generation,
    });
    if (metadata.state === 'invalid' ||
        (metadata.state === 'valid' && metadata.piTask.completionIntent?.status === 'pending')) {
      throw new PDRuntimeError('lease_conflict', `Diagnosis family task ${row.task_id} has unresolved or invalid recovery metadata`);
    }
    metadataByTask.set(row.task_id, metadata);
  }
  return { family, metadataByTask, snapshot: createHash('sha256').update(JSON.stringify(family)).digest('hex') };
}

export function inspectFailedDiagnosisRecoveryPlanInConnection(
  connection: SqliteConnection, parentTaskId: string,
): FailedDiagnosisRecoveryPlan | null {
  return connection.getDb().transaction(() => {
    const plan = readDiagnosisRecoveryPlan(connection, parentTaskId);
    return plan && {
      snapshot: plan.snapshot,
      members: plan.family.map(row => ({
        taskId: row.task_id, status: row.status, attemptCount: row.attempt_count, maxAttempts: row.max_attempts,
      })),
    };
  }).deferred();
}

export function isSingleDiagnosisRecoveryPlan(plan: FailedDiagnosisRecoveryPlan | null, taskId: string): boolean {
  return plan !== null && plan.members.every(member => member.taskId === taskId ||
    member.status === 'succeeded' || member.status === 'pending');
}

/**
 * Owner briefs describe a pending approval, not the principle lifecycle itself.
 * Only an exact, already-decided approval subject proves this brief is obsolete.
 * Missing/malformed/other input references are not evidence of a settled approval.
 */
export function isDecidedOwnerBriefInConnection(connection: SqliteConnection, taskId: string): boolean {
  const row: unknown = connection.getDb().prepare(`
    SELECT t.input_ref, t.diagnostic_json
    FROM tasks t JOIN approvals a ON a.approval_id = t.input_ref
    WHERE t.task_id = ? AND t.task_kind = 'owner_brief'
      AND a.status IN ('approved', 'rejected', 'cancelled')
  `).get(taskId);
  if (!Value.Check(Type.Object({ input_ref: Type.String(), diagnostic_json: Type.String() }), row)) return false;
  const refs = parsePITaskMetadata(row.diagnostic_json)?.inputArtifactRefs;
  return refs?.length === 1 && refs[0]?.artifactType === 'approval_subject' && refs[0].ref === row.input_ref;
}

/** Caller is already in the write transaction, so the same family qualification
 * cannot be invalidated by insertion of another stage before the CAS. */
export function isSingleRecoveryScopeInConnection(connection: SqliteConnection, taskId: string): boolean {
  const row = connection.getDb().prepare('SELECT task_kind FROM tasks WHERE task_id = ?').get(taskId);
  if (!Value.Check(Type.Object({ task_kind: Type.String() }), row)) return false;
  if (['diag_rootcause', 'diag_distiller', 'diag_router'].includes(row.task_kind)) return false;
  if (row.task_kind === 'owner_brief') return !isDecidedOwnerBriefInConnection(connection, taskId);
  if (row.task_kind !== 'diagnostician') return true;
  try {
    const plan = readDiagnosisRecoveryPlan(connection, taskId);
    return plan !== null && plan.family.every(member => member.task_id === taskId ||
      member.status === 'succeeded' || member.status === 'pending');
  } catch {
    return false;
  }
}

export function recoverFailedDiagnosticianFamilyInConnection(
  connection: SqliteConnection, input: { parentTaskId: string; force: boolean; allowRetryWait?: boolean; authorizedFailedTaskIds?: readonly string[]; expectedSnapshot?: string; operator?: string },
): FailedTaskRecoveryResult[] {
  const { parentTaskId, force, allowRetryWait = false } = input;
  const db = connection.getDb();
  return db.transaction(() => {
    const plan = readDiagnosisRecoveryPlan(connection, parentTaskId, allowRetryWait);
    if (!plan) return [];
    if (input.expectedSnapshot !== undefined && input.expectedSnapshot !== plan.snapshot) {
      throw new PDRuntimeError('lease_conflict', 'Diagnosis recovery preview is stale; inspect again before confirming');
    }
    const failed = plan.family.filter(row => row.status === 'failed');
    if (input.authorizedFailedTaskIds &&
        (failed.length !== input.authorizedFailedTaskIds.length ||
          failed.some(row => !input.authorizedFailedTaskIds?.includes(row.task_id)))) {
      throw new PDRuntimeError('lease_conflict', 'Diagnosis family membership changed or is outside the authorized scope');
    }
    const nowIso = new Date().toISOString();
    const recovered: FailedTaskRecoveryResult[] = [];
    for (const row of failed) {
      const { isExhausted, newMaxAttempts, patch } = buildFailedRecoveryPatch({
        attemptCount: row.attempt_count, maxAttempts: row.max_attempts,
      }, force);
      if (isExhausted && !force) {
        throw new PDRuntimeError('input_invalid',
          `Task ${row.task_id} has exhausted max attempts (${row.attempt_count}/${row.max_attempts}); inspect and explicitly authorize its budget extension.`);
      }
      assertStatusTransitionLegal(row.status, 'pending', { authority: 'failed_task_recovery',
        context: `recoverFailedDiagnosticianFamily(${row.task_id})` });
      const metadata = plan.metadataByTask.get(row.task_id);
      if (!metadata) throw new PDRuntimeError('storage_unavailable', 'Recovery metadata missing from authorized plan');
      const actionId = addFailedRecoveryAuditFact(metadata, patch, {
        attemptCount: row.attempt_count, maxAttempts: row.max_attempts, newMaxAttempts,
        budgetResetApplied: isExhausted && force, operator: input.operator,
      });
      db.prepare("UPDATE tasks SET status = ?, attempt_count = ?, max_attempts = ?, last_error = ?, lease_owner = ?, lease_expires_at = ?, result_ref = ?, updated_at = ?, diagnostic_json = COALESCE(?, diagnostic_json) WHERE task_id = ?")
        .run(patch.status, patch.attemptCount, newMaxAttempts, patch.lastError, patch.leaseOwner, patch.leaseExpiresAt, patch.resultRef, nowIso, patch.diagnosticJson ?? null, row.task_id);
      recovered.push({ taskId: row.task_id, previousStatus: row.status, newStatus: 'pending',
        attemptCount: 0, maxAttempts: newMaxAttempts, forceApplied: isExhausted && force,
        previousAttemptCount: row.attempt_count, previousMaxAttempts: row.max_attempts, actionId });
    }
    return recovered;
  }).immediate();
}
