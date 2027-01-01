import { assertVerdictAuthority, type VerdictAuthority } from '../lifecycle/verdict-authority.js';
/**
 * SQLite implementation of TaskStore.
 *
 * Uses better-sqlite3 transactions for atomic read-check-write operations.
 * Validates every row read with TypeBox Value.Check().
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Value } from '@sinclair/typebox/value';
import { TaskRecordSchema, type TaskRecord, type PDTaskStatus } from '../../task-status.js';
import { PDRuntimeError } from '../../error-categories.js';
import { isSingleRecoveryScopeInConnection } from './sqlite-family-reopen.js';
import type { SqliteConnection } from '../sqlite-connection.js';
import type { TaskStore, TaskStoreFilter, TaskStoreUpdatePatch } from './task-store.js';
import { assertStatusTransitionLegal, isStatusTransitionLegal, legalTransitionSql, type TaskTransitionAuthority, type TransitionWriteOptions } from './task-status-transitions.js';
import type { FailedTaskSummary, FailedTaskFilter, FailedTaskDetail } from './task-types.js';
import type { RunRecord } from '../run/run-store.js';
import { SqliteRunStore } from '../run/sqlite-run-store.js';
import { isRetryWaitBackoffElapsed } from '../../internalization/internalization-task-guards.js';
import { parseSeedSourcePainId } from '../../internalization/pitask-metadata.js';
import {
  appendLatePainReceiptObservation,
  type LateReceiptWriteDecision,
  type LateReceiptWriteResult,
} from '../sqlite-late-pain-receipt-store.js';

interface ArtifactContentPrecondition {
  readonly artifactId: string;
  readonly sourceTaskId: string;
  readonly lineageArtifactIdsJson: string;
  readonly contentJson: string;
}

export interface TaskArtifactCasInput {
  readonly taskId: string;
  readonly expectedDiagnosticJson: string | null;
  readonly artifacts: readonly ArtifactContentPrecondition[];
  readonly patch: TaskStoreUpdatePatch;
  /** SPEC-002 §4.3: exceptional-edge authority — see task-status-transitions.ts. */
  readonly transitionAuthority?: TaskTransitionAuthority;
}

// ── Field-level runtime readers for failed-task summary rows (rc-1, rc-3) ────
//
// These readers enforce that DB row fields have the expected runtime shape
// before being used. Required fields fail loud; nullable fields only accept
// string|null. This mirrors the pattern in sqlite-run-store.ts.

function readRequiredStringField(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new PDRuntimeError(
      'storage_unavailable',
      `Invalid task row: /${fieldName}: expected non-empty string, got ${value === null ? 'null' : typeof value}`,
    );
  }
  return value;
}

function readNullableStringField(
  value: unknown,
  fieldName: string,
  taskIdForError: string,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new PDRuntimeError(
      'storage_unavailable',
      `Task ${taskIdForError} has invalid schema: /${fieldName}: expected string|null, got ${typeof value}`,
    );
  }
  return value;
}

// Shared across every SqliteTaskStore instance in this process. Every top-level
// transaction AND every write that does not inherit the active transaction
// context takes a FIFO position here. SQLite transactions are connection-scoped:
// without write admission, an unrelated same-connection CRUD write executed
// during an async transaction callback would be captured by that transaction
// and could be rolled back after its caller already observed success.
const SQLITE_WRITE_TRANSACTION_QUEUE: { current: Promise<void> } = { current: Promise.resolve() };

function enqueueSqliteWriteUnit<T>(unit: () => Promise<T>): Promise<T> {
  const run = SQLITE_WRITE_TRANSACTION_QUEUE.current.then(unit);
  SQLITE_WRITE_TRANSACTION_QUEUE.current = run.then(() => undefined, () => undefined);
  return run;
}

interface SqliteWriteTransactionContext {
  active: boolean;
}

const retryGuardConnections = new WeakSet<ReturnType<SqliteConnection['getDb']>>();

function ensureRetryWaitGuard(db: ReturnType<SqliteConnection['getDb']>): void {
  if (retryGuardConnections.has(db)) return;
  db.function('pd_retry_wait_backoff_elapsed', { deterministic: true }, (deadline: unknown, nowMs: number) =>
    isRetryWaitBackoffElapsed('retry_wait', typeof deadline === 'string' ? deadline : null, nowMs) ? 1 : 0);
  retryGuardConnections.add(db);
}

export class SqliteTaskStore implements TaskStore {
  get workspaceDir(): string { return this.connection.workspaceDir; }
  private readonly transactionContext = new AsyncLocalStorage<SqliteWriteTransactionContext>();

  constructor(private readonly connection: SqliteConnection) {}

  async withWriteTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const inherited = this.transactionContext.getStore();
    if (inherited?.active) return fn();
    return enqueueSqliteWriteUnit(async () => {
      const db = this.connection.getDb();
      const context: SqliteWriteTransactionContext = { active: true };
      let began = false;
      try {
        db.prepare('BEGIN IMMEDIATE').run();
        began = true;
        const result = await this.transactionContext.run(context, fn);
        db.prepare('COMMIT').run();
        return result;
      } catch (error) {
        if (began) {
          try { db.prepare('ROLLBACK').run(); } catch { /* rollback best effort */ }
        }
        throw error;
      } finally {
        context.active = false;
      }
    });
  }

  /** Top-level publication may report success only after an actual COMMIT.
   * Join the same FIFO as async task writes; do not mistake an unrelated
   * connection-scoped savepoint (or inherited outer transaction) for durability.
   */
  async standaloneWriteUnit<T>(write: () => T | Promise<T>): Promise<T> {
    if (this.transactionContext.getStore()?.active) {
      throw new PDRuntimeError('input_invalid', 'Publication requires its own committed write unit');
    }
    return enqueueSqliteWriteUnit(async () => {
      const db = this.connection.getDb();
      if (db.inTransaction) {
        throw new PDRuntimeError('storage_unavailable', 'Publication cannot join an unowned transaction');
      }
      return write();
    });
  }

  async commitWriteUnit<T>(write: () => T): Promise<T> {
    return this.standaloneWriteUnit(() => this.connection.getDb().transaction(write).immediate());
  }

  private async runWriteUnit<T>(write: () => Promise<T>): Promise<T> {
    if (this.transactionContext.getStore()?.active) return write();
    return enqueueSqliteWriteUnit(write);
  }

  async createTask(record: Omit<TaskRecord, 'createdAt' | 'updatedAt'>): Promise<TaskRecord> {
    return this.runWriteUnit(async () => {
      const db = this.connection.getDb();
      const now = new Date().toISOString();

      db.prepare(`
        INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, lease_owner, lease_expires_at, last_error, input_ref, result_ref, diagnostic_json, lease_generation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.taskId,
        record.taskKind,
        record.status,
        now,
        now,
        record.attemptCount,
        record.maxAttempts,
        record.leaseOwner ?? null,
        record.leaseExpiresAt ?? null,
        record.lastError ?? null,
        record.inputRef ?? null,
        record.resultRef ?? null,
        record.diagnosticJson ?? null,
        record.leaseGeneration ?? 0,
      );

      return (await this.getTask(record.taskId)) as TaskRecord;
    });
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    return this.readTaskById(taskId);
  }

  private readTaskById(taskId: string): TaskRecord | null {
    const db = this.connection.getDb();
    const row = db
      .prepare('SELECT * FROM tasks WHERE task_id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.rowToRecord(row);
  }

  /**
   * Re-read and validate the root under the same SQLite write lock as the
   * observation append. Sync callback on purpose: yielding with a write
   * lock can block this process on another connection's synchronous open.
   * No lifecycle columns or execution outputs are changed by this lane.
   */
  async recordLatePainReceipt(
    taskId: string,
    decide: (snapshot: TaskRecord | null) => LateReceiptWriteDecision,
  ): Promise<LateReceiptWriteResult> {
    return this.runWriteUnit(async (): Promise<LateReceiptWriteResult> => {
      const db = this.connection.getDb();
      if (db.inTransaction) return { status: 'rejected', reasonCode: 'late_receipt_outer_transaction_active' };
      return db.transaction((): LateReceiptWriteResult => {
        const decision = decide(this.readTaskById(taskId));
        if (decision.status === 'rejected') return decision;
        if (decision.fact.taskId !== taskId) return { status: 'rejected', reasonCode: 'late_receipt_root_mismatch' };
        const written = appendLatePainReceiptObservation(this.connection, decision.fact);
        return written === 'conflict'
          ? { status: 'rejected', reasonCode: 'late_receipt_observation_conflict' }
          : { status: 'recorded', inserted: written === 'inserted' };
      }).immediate();
    });
  }

  async updateTask(taskId: string, patch: TaskStoreUpdatePatch, options?: TransitionWriteOptions): Promise<TaskRecord> {
    return this.runWriteUnit(async () => {
      const db = this.connection.getDb();
      const now = patch.updatedAt ?? new Date().toISOString();
      const sets: string[] = ['updated_at = ?'];
      const values: unknown[] = [now];

      if (patch.status !== undefined) { sets.push('status = ?'); values.push(patch.status); }
      if (patch.leaseOwner !== undefined) { sets.push('lease_owner = ?'); values.push(patch.leaseOwner); }
      if (patch.leaseExpiresAt !== undefined) { sets.push('lease_expires_at = ?'); values.push(patch.leaseExpiresAt); }
      if (patch.attemptCount !== undefined) { sets.push('attempt_count = ?'); values.push(patch.attemptCount); }
      if (patch.maxAttempts !== undefined) { sets.push('max_attempts = ?'); values.push(patch.maxAttempts); }
      if (patch.lastError !== undefined) { sets.push('last_error = ?'); values.push(patch.lastError); }
      if (patch.inputRef !== undefined) { sets.push('input_ref = ?'); values.push(patch.inputRef); }
      if (patch.resultRef !== undefined) { sets.push('result_ref = ?'); values.push(patch.resultRef); }
      if (patch.diagnosticJson !== undefined) { sets.push('diagnostic_json = ?'); values.push(patch.diagnosticJson); }

      values.push(taskId);

      // SPEC-002 §4.3 (I1): the transition-legality predicate rides the same
      // atomic UPDATE — no read-then-write window (Companion and CLI are
      // separate processes; runWriteUnit is process-local).
      let transitionSql = '';
      if (patch.status !== undefined) {
        const legality = legalTransitionSql(patch.status, options?.transitionAuthority);
        transitionSql = ` ${legality.sql}`;
        values.push(...legality.params);
      }

      const result = db
        .prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE task_id = ?${transitionSql}`)
        .run(...values);

      if (result.changes === 0) {
        if (patch.status !== undefined) {
          const current = await this.getTask(taskId);
          if (current !== null) {
            assertStatusTransitionLegal(current.status, patch.status, { authority: options?.transitionAuthority, context: `updateTask(${taskId})` });
          }
        }
        throw new PDRuntimeError('storage_unavailable', `Task not found: ${taskId}`);
      }

      return (await this.getTask(taskId)) as TaskRecord;
    });
  }

  // eslint-disable-next-line @typescript-eslint/max-params -- the 4th parameter is a CAS PRECONDITION (SPEC-PD-IAER-001 §6.3), not write payload: folding it into the patch type would let it leak into TaskRecord on unconditional updateTask paths.
  async updateTaskIfDiagnosticJsonUnchanged(
    taskId: string,
    expectedDiagnosticJson: string | null,
    patch: TaskStoreUpdatePatch,
    options?: {
      readonly expectedStatus?: string;
      readonly expectedAttemptCount?: number;
      readonly expectedMaxAttempts?: number;
      readonly expectedLeaseOwner?: string | null;
      readonly expectedLeaseExpiresAt?: string | null;
      /**
       * PRI-1274 review round 2 (directive G1): the lease GENERATION fencing
       * token joins the same conditional UPDATE. A recovery snapshot taken
       * before a worker took over (and minted a new generation) is defeated
       * even when status/owner/expiresAt happen to cycle back to the same
       * values (the ABA shape). Legacy rows read generation 0 through the
       * TaskRecord mapping — asserting 0 there is exactly the pre-takeover
       * state.
       */
      readonly expectedLeaseGeneration?: number;
      /** SPEC-002 §4.3: exceptional-edge authority — see TaskStore. */
      readonly transitionAuthority?: TaskTransitionAuthority;
      readonly verdictAuthority?: VerdictAuthority;
    },
  ): Promise<TaskRecord | null> {
    return this.updateTaskWithPreconditions({
      taskId,
      expectedDiagnosticJson,
      artifacts: [],
      patch,
      expectedStatus: options?.expectedStatus,
      expectedAttemptCount: options?.expectedAttemptCount,
      expectedMaxAttempts: options?.expectedMaxAttempts,
      expectedLeaseOwner: options?.expectedLeaseOwner,
      expectedLeaseExpiresAt: options?.expectedLeaseExpiresAt,
      expectedLeaseGeneration: options?.expectedLeaseGeneration,
      transitionAuthority: options?.transitionAuthority, verdictAuthority: options?.verdictAuthority,
    });
  }

  /**
   * Owner-decision CAS: task metadata and every evidence row used to build the
   * review must still be byte-equal in the same SQL statement that records the
   * decision. This closes the final evidence check-to-write window.
   */
  async updateTaskIfDiagnosticJsonAndArtifactsUnchanged(
    input: TaskArtifactCasInput,
  ): Promise<TaskRecord | null> {
    return this.updateTaskWithPreconditions(input);
  }

  private async updateTaskWithPreconditions(
    input: TaskArtifactCasInput & {
      readonly expectedStatus?: string;
      /**
       * PRI-991 (P1-04): full decision-snapshot preconditions. Every field the
       * caller's decision depends on joins the SAME conditional UPDATE, so a
       * concurrent writer that touches ANY of them (budget, lease) defeats the
       * write even when status/diagnostic_json are unchanged. All optional and
       * ANDed; `IS` gives NULL-safe equality for the lease columns.
       *
       * PRI-1274 review round 2 (directive G1): `expectedLeaseGeneration` is
       * the fencing token — a lease takeover ALWAYS mints a new generation, so
       * asserting it defeats the ABA shape where status/owner/expiresAt cycle
       * back but a different worker owns the task.
       */
      readonly expectedAttemptCount?: number;
      readonly expectedMaxAttempts?: number;
      readonly expectedLeaseOwner?: string | null;
      readonly expectedLeaseExpiresAt?: string | null;
      readonly expectedLeaseGeneration?: number;
      /** SPEC-002 §4.3: exceptional-edge authority — see TaskStore. */
      readonly transitionAuthority?: TaskTransitionAuthority;
      readonly verdictAuthority?: VerdictAuthority;
    },
  ): Promise<TaskRecord | null> {
    return this.runWriteUnit(async () => {
      const { taskId, expectedDiagnosticJson, artifacts, patch } = input;
      const db = this.connection.getDb();
    // SPEC-002 §4.3 (I1): with expectedStatus pinned, the exact edge is known
    // statically — the conditional UPDATE can only land while the row sits in
    // that status — so validate in memory before writing. An illegal edge is a
    // programming error, not a CAS miss: it throws rather than returning null.
    if (patch.status !== undefined && input.expectedStatus !== undefined) {
      assertStatusTransitionLegal(
        input.expectedStatus as TaskRecord['status'],
        patch.status,
        { authority: input.transitionAuthority, context: `updateTaskWithPreconditions(${taskId})` },
      );
    }
    const now = patch.updatedAt ?? new Date().toISOString();
    const sets: string[] = ['updated_at = ?'];
    const values: unknown[] = [now];

    if (patch.status !== undefined) { sets.push('status = ?'); values.push(patch.status); }
    if (patch.leaseOwner !== undefined) { sets.push('lease_owner = ?'); values.push(patch.leaseOwner); }
    if (patch.leaseExpiresAt !== undefined) { sets.push('lease_expires_at = ?'); values.push(patch.leaseExpiresAt); }
    if (patch.attemptCount !== undefined) { sets.push('attempt_count = ?'); values.push(patch.attemptCount); }
    if (patch.maxAttempts !== undefined) { sets.push('max_attempts = ?'); values.push(patch.maxAttempts); }
    if (patch.lastError !== undefined) { sets.push('last_error = ?'); values.push(patch.lastError); }
    if (patch.inputRef !== undefined) { sets.push('input_ref = ?'); values.push(patch.inputRef); }
    if (patch.resultRef !== undefined) { sets.push('result_ref = ?'); values.push(patch.resultRef); }
    if (patch.diagnosticJson !== undefined) { sets.push('diagnostic_json = ?'); values.push(patch.diagnosticJson); }

    values.push(taskId, expectedDiagnosticJson);
    // PRI-983 (SPEC §6.3): optional expected-status precondition — arbitrates
    // status-transition CAS whose metadata write is content-neutral.
    const statusCondition = input.expectedStatus !== undefined ? 'AND status IS ?' : '';
    if (input.expectedStatus !== undefined) {
      values.push(input.expectedStatus);
    }
    // PRI-991 (P1-04): full decision-snapshot preconditions (NULL-safe `IS`).
    const attemptCondition = input.expectedAttemptCount !== undefined ? 'AND attempt_count IS ?' : '';
    if (input.expectedAttemptCount !== undefined) values.push(input.expectedAttemptCount);
    const maxAttemptsCondition = input.expectedMaxAttempts !== undefined ? 'AND max_attempts IS ?' : '';
    if (input.expectedMaxAttempts !== undefined) values.push(input.expectedMaxAttempts);
    const leaseOwnerCondition = input.expectedLeaseOwner !== undefined ? 'AND lease_owner IS ?' : '';
    if (input.expectedLeaseOwner !== undefined) values.push(input.expectedLeaseOwner);
    const leaseExpiresCondition = input.expectedLeaseExpiresAt !== undefined ? 'AND lease_expires_at IS ?' : '';
    if (input.expectedLeaseExpiresAt !== undefined) values.push(input.expectedLeaseExpiresAt);
    const leaseGenerationCondition = input.expectedLeaseGeneration !== undefined ? 'AND lease_generation IS ?' : '';
    if (input.expectedLeaseGeneration !== undefined) values.push(input.expectedLeaseGeneration);
    const artifactConditions = artifacts.map(() => `EXISTS (
      SELECT 1 FROM pi_artifacts
      WHERE artifact_id = ?
        AND source_task_id IS ?
        AND lineage_artifact_ids IS ?
        AND content_json IS ?
    )`);
    for (const artifact of artifacts) {
      values.push(
        artifact.artifactId,
        artifact.sourceTaskId,
        artifact.lineageArtifactIdsJson,
        artifact.contentJson,
      );
    }

    // SPEC-002 §4.3: when expectedStatus is NOT pinned, the source status is
    // unknown at write time — the legality predicate joins the conditional
    // UPDATE itself, exactly like the plain-patch path. (With expectedStatus
    // pinned, the in-memory validation above already covers the exact edge.)
    let transitionSql = '';
    if (patch.status !== undefined && input.expectedStatus === undefined) {
      const legality = legalTransitionSql(patch.status, input.transitionAuthority);
      transitionSql = ` ${legality.sql}`;
      values.push(...legality.params);
    }

    const isSingleRecovery = input.transitionAuthority === 'failed_task_recovery';

    // Single conditional mutation: `IS` gives NULL-safe equality, so the
    // precondition covers both a NULL column and a byte-equal JSON string.
    const write = () => {
      if (isSingleRecovery && !isSingleRecoveryScopeInConnection(this.connection, taskId)) return null;
      if (input.verdictAuthority) assertVerdictAuthority(db, input.verdictAuthority, 'revision');
      return db
      .prepare(`UPDATE tasks SET ${sets.join(', ')}
        WHERE task_id = ? AND diagnostic_json IS ? ${statusCondition}
        ${attemptCondition}
        ${maxAttemptsCondition}
        ${leaseOwnerCondition}
        ${leaseExpiresCondition}
        ${leaseGenerationCondition}
        ${artifactConditions.map((condition) => `AND ${condition}`).join('\n')}${transitionSql}`)
      .run(...values);
    };
    const result = input.verdictAuthority || isSingleRecovery ? db.transaction(write).immediate() : write();

      if (result === null || result.changes === 0) {
        if (patch.status !== undefined) {
          // A null return conflates a genuine CAS miss with an illegal-edge
          // refusal. Disambiguate for diagnostics: if the row exists and the
          // edge its CURRENT status would form is illegal, the write could
          // never have been legal for this caller — fail loud instead of
          // silently reporting a stale snapshot.
          const current = await this.getTask(taskId);
          if (current !== null && !isStatusTransitionLegal(current.status, patch.status, input.transitionAuthority)) {
            assertStatusTransitionLegal(current.status, patch.status, { authority: input.transitionAuthority, context: `updateTaskWithPreconditions(${taskId})` });
          }
        }
        return null;
      }
      return (await this.getTask(taskId));
    });
  }

  async listTasks(filter?: TaskStoreFilter): Promise<TaskRecord[]> {
    const db = this.connection.getDb();
    let sql = 'SELECT * FROM tasks';
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (filter?.status) { conditions.push('status = ?'); values.push(filter.status); }
    if (filter?.statuses !== undefined && filter.statuses.length > 0) {
      const placeholders = filter.statuses.map(() => '?').join(', ');
      conditions.push(`status IN (${placeholders})`);
      values.push(...filter.statuses);
    }
    if (filter?.taskKind) { conditions.push('task_kind = ?'); values.push(filter.taskKind); }
    if (filter?.leaseExpiresAtBefore) {
      conditions.push('lease_expires_at IS NOT NULL AND lease_expires_at < ?');
      values.push(filter.leaseExpiresAtBefore);
    }
    if (filter?.retryWaitBackoffElapsedAtMs !== undefined) {
      // Same parser and inclusive boundary as lease acquisition (including
      // legacy missing/unparseable deadlines), before taking the bounded page.
      ensureRetryWaitGuard(db);
      conditions.push("(status <> 'retry_wait' OR pd_retry_wait_backoff_elapsed(lease_expires_at, ?) = 1)");
      values.push(filter.retryWaitBackoffElapsedAtMs);
    }
    if (filter?.afterCursor) {
      // Exclusive tuple cursor under the deterministic (updated_at, task_id)
      // order — pagination must never run on a non-deterministic ORDER BY.
      if (filter.orderBy === 'updated_at_asc') {
        conditions.push('(updated_at > ? OR (updated_at = ? AND task_id > ?))');
      } else if (filter.orderBy === 'updated_at_desc') {
        conditions.push('(updated_at < ? OR (updated_at = ? AND task_id < ?))');
      } else {
        throw new PDRuntimeError('input_invalid', 'afterCursor requires orderBy updated_at_asc|desc');
      }
      values.push(filter.afterCursor.updatedAt, filter.afterCursor.updatedAt, filter.afterCursor.taskId);
    }
    // PRI-1274 (B1 / P1-3): admission-disposition gating INSIDE the WHERE
    // clause, parameter-bound — deliberately before the ORDER BY/LIMIT so a
    // waiting task can never displace an admissible one inside a bounded
    // candidate window. `json_extract` returns NULL when the JSON has no
    // such key (or is not valid JSON), which COALESCEs to the empty string
    // and therefore never matches a named state.
    if (filter?.recoveryState !== undefined) {
      conditions.push("COALESCE(json_extract(diagnostic_json, '$.recovery.state'), '') = ?");
      values.push(filter.recoveryState);
    }
    if (filter?.excludeRecoveryStates !== undefined && filter.excludeRecoveryStates.length > 0) {
      const placeholders = filter.excludeRecoveryStates.map(() => '?').join(', ');
      conditions.push(`COALESCE(json_extract(diagnostic_json, '$.recovery.state'), '') NOT IN (${placeholders})`);
      values.push(...filter.excludeRecoveryStates);
    }
    if (filter?.diagnosticHostKinds !== undefined && filter.diagnosticHostKinds.length > 0) {
      const placeholders = filter.diagnosticHostKinds.map(() => '?').join(', ');
      // PRI-1296: a MISSING or NON-TEXT host value (number, boolean, object)
      // reads as the empty string — exactly what the in-memory store's reader
      // does. A bare `json_extract` returns such a value as itself, so it was
      // never equal to '' and the row vanished from a host's bounded window.
      // The `json_valid` guard keeps the shape of the neighbouring filters.
      conditions.push(`COALESCE(CASE WHEN json_valid(diagnostic_json) THEN (CASE WHEN json_type(diagnostic_json, '$.hostKind') = 'text' THEN json_extract(diagnostic_json, '$.hostKind') END) END, '') IN (${placeholders})`);
      values.push(...filter.diagnosticHostKinds);
    }
    // PRI-1299: successor lookup narrows candidates inside the same WHERE
    // clause. No COALESCE here: SQL NULL (missing/malformed JSON metadata)
    // must never compare equal to an empty-string filter — absence and the
    // empty value are distinct metadata states. json_valid guards legacy rows:
    // SQLite json_extract raises on malformed JSON instead of yielding NULL.
    if (filter?.piParentTaskId !== undefined) {
      conditions.push("(CASE WHEN json_valid(diagnostic_json) THEN (CASE WHEN json_type(diagnostic_json, '$.pi_metadata.parentTaskId') = 'text' THEN json_extract(diagnostic_json, '$.pi_metadata.parentTaskId') END) END) = ?");
      values.push(filter.piParentTaskId);
    }
    if (filter?.piChannel !== undefined) {
      conditions.push("(CASE WHEN json_valid(diagnostic_json) THEN (CASE WHEN json_type(diagnostic_json, '$.pi_metadata.channel') = 'text' THEN json_extract(diagnostic_json, '$.pi_metadata.channel') END) END) = ?");
      values.push(filter.piChannel);
    }
    if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
    if (filter?.orderBy === 'updated_at_asc') { sql += ' ORDER BY updated_at ASC, task_id ASC'; }
    else if (filter?.orderBy === 'updated_at_desc') { sql += ' ORDER BY updated_at DESC, task_id DESC'; }
    if (filter?.limit) { sql += ' LIMIT ?'; values.push(filter.limit); }
    if (filter?.offset) { sql += ' OFFSET ?'; values.push(filter.offset); }

    const rows = db.prepare(sql).all(...values) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRecord(row));
  }

  async deleteTask(taskId: string): Promise<boolean> {
    return this.runWriteUnit(async () => {
      const db = this.connection.getDb();
      const result = db.prepare('DELETE FROM tasks WHERE task_id = ?').run(taskId);
      return result.changes > 0;
    });
  }

  // ── Failed-task observability methods (Task 8) ────────────────────────────

  /**
   * Shared helper for listFailedTasks / countFailedTasks: build the
   * kind/since WHERE conditions and parameter values, scoped to the given
   * table alias. Keeping this in one place ensures the list query and the
   * count query stay consistent when since semantics or task_kind filtering
   * change — divergence would cause list/total mismatch in the Failed
   * Tasks UI pagination.
   */
  private static buildFailedTaskConditions(
    filter: Pick<FailedTaskFilter, 'kind' | 'since'> | undefined,
    tableAlias: string,
  ): { conditions: string[]; values: unknown[] } {
    const conditions: string[] = [`${tableAlias}status IN ('failed', 'needs_human_review')`];
    const values: unknown[] = [];

    if (filter?.kind !== undefined) {
      conditions.push(`${tableAlias}task_kind = ?`);
      values.push(filter.kind);
    }

    if (filter?.since !== undefined) {
      const sinceIso = new Date(filter.since).toISOString();
      conditions.push(
        `(SELECT MAX(r.started_at) FROM runs r WHERE r.task_id = ${tableAlias}task_id) >= ?`,
      );
      values.push(sinceIso);
    }

    return { conditions, values };
  }

  /**
   * List tasks in 'failed' or 'needs_human_review' status, sorted by last
   * attempt time descending (most recent failures first).
   *
   * `lastAttemptAt` is derived from `MAX(runs.started_at)` via a correlated
   * subquery; tasks with no runs have NULL lastAttemptAt and sort last
   * (NULL sorts last in SQLite DESC by default).
   *
   * `painId` is extracted from `diagnostic_json.sourcePainId` when present.
   *
   * @param filter Optional kind/since/limit/offset filter.
   */
  async listFailedTasks(filter?: FailedTaskFilter): Promise<FailedTaskSummary[]> {
    const db = this.connection.getDb();
    const { conditions, values } = SqliteTaskStore.buildFailedTaskConditions(filter, 't.');

    let sql = `
      SELECT
        t.task_id,
        t.task_kind,
        t.status,
        t.last_error,
        t.attempt_count,
        t.max_attempts,
        t.created_at,
        t.diagnostic_json,
        (SELECT MAX(r.started_at) FROM runs r WHERE r.task_id = t.task_id) AS last_attempt_at
      FROM tasks t
      WHERE ${conditions.join(' AND ')}
      ORDER BY last_attempt_at DESC, t.task_id DESC
    `;

    if (filter?.limit !== undefined) {
      sql += ' LIMIT ?';
      values.push(filter.limit);
    }
    if (filter?.offset !== undefined) {
      sql += ' OFFSET ?';
      values.push(filter.offset);
    }

    // runtime-contract-exempt: ERR-001 better-sqlite3 .all() returns unknown[]; narrowing to Record<string, unknown>[] is type-only (row fields are validated downstream in rowToFailedTaskSummary via typeof / Object.hasOwn)
    const rows = db.prepare(sql).all(...values) as Record<string, unknown>[];
    return rows.map((row) => SqliteTaskStore.rowToFailedTaskSummary(row));
  }

  /**
   * Fetch full detail for a single failed task: the task record, its run
   * history (most recent first), the last error category, and a pending
   * agent draft (null in Task 8; Task 13 wires the real store).
   *
   * Returns null if the task does not exist or is not in a failed /
   * needs_human_review status.
   */
  async getFailedTaskDetail(taskId: string): Promise<FailedTaskDetail | null> {
    const task = await this.getTask(taskId);
    if (!task) return null;
    if (task.status !== 'failed' && task.status !== 'needs_human_review') return null;

    // Reuse SqliteRunStore's tolerant reader — malformed historical run rows
    // are skipped rather than blocking the detail view. The tolerant method
    // tracks degraded runs internally (rc-9).
    const runStore = new SqliteRunStore(this.connection);
    const { runs: runsAsc } = await runStore.listValidRunsByTaskTolerant(taskId);
    const runs: RunRecord[] = [...runsAsc].reverse(); // DESC by startedAt

    return {
      task,
      runs,
      lastError: task.lastError ?? null,
      pendingAgentDraft: null, // Task 13 will wire PendingAgentDraftStore
    };
  }

  /**
   * Count tasks in 'failed' or 'needs_human_review' status, with the same
   * kind/since filtering as listFailedTasks. Used for pagination totals.
   */
  async countFailedTasks(filter?: Pick<FailedTaskFilter, 'kind' | 'since'>): Promise<number> {
    const db = this.connection.getDb();
    // tableAlias must be 'tasks.' (not '') so the correlated subquery
    // `r.task_id = tasks.task_id` resolves to the OUTER tasks table. With an
    // empty alias, `r.task_id = task_id` would resolve to the inner runs
    // table, making the subquery return MAX(runs.started_at) across ALL runs
    // and breaking the since filter (false-healthy count).
    const { conditions, values } = SqliteTaskStore.buildFailedTaskConditions(filter, 'tasks.');

    const sql = `SELECT COUNT(*) as cnt FROM tasks WHERE ${conditions.join(' AND ')}`;
    // runtime-contract-exempt: ERR-001 better-sqlite3 .get() returns unknown; narrowing to Record<string, unknown> | undefined is type-only (cnt field is validated below via typeof row.cnt === 'number')
    const row = db.prepare(sql).get(...values) as Record<string, unknown> | undefined;
    if (!row || typeof row.cnt !== 'number' || !Number.isInteger(row.cnt)) {
      throw new PDRuntimeError(
        'storage_unavailable',
        'countFailedTasks: expected integer cnt from COUNT(*) query',
      );
    }
    return row.cnt;
  }

  /**
   * PRI-955 (R1 F11 C2/C4): exact learning-queue aggregates for the Console
   * pipeline-health projection, computed in ONE read-only GROUP BY over the
   * authoritative tasks table (no second state, no LIMIT truncation):
   * - pendingCount per runner-kind task (status='pending')
   * - oldest pending created_at (queue age)
   * - newest succeeded updated_at per runner-kind task (recent-progress
   *   evidence, scoped to learning-pipeline kinds — a global MAX would let
   *   unrelated task kinds fake freshness)
   *
   * Read-only; throws storage_unavailable on malformed rows (rc-3), same as
   * countFailedTasks.
   */
  async aggregatePipelineHealth(): Promise<{
    pendingCount: number;
    dependencyBlockedCount: number;
    oldestPendingCreatedAt: string | null;
    oldestPendingTaskKind: string | null;
    lastSucceededAt: string | null;
    /** PRI-955 review P1: unresolved states that preclude 'healthy' */
    failedCount: number;
    needsHumanReviewCount: number;
    retryWaitCount: number;
  }> {
    const db = this.connection.getDb();
    const kinds = ['dreamer', 'philosopher', 'scribe', 'artificer', 'evaluator', 'rollout_reviewer'];
    const placeholders = kinds.map(() => '?').join(', ');
    // SPEC-PD-EVIDENCE-RECOVERY-001 FR-06 §5 (V10): separate runnable pending
    // tasks from those blocked by any missing or not-yet-successful dependency; count,
    // oldestPendingCreatedAt, and oldestPendingTaskKind MUST share the same runnable filter.
    const pendingRow = db.prepare(
      `SELECT COUNT(*) as cnt, MIN(t.created_at) as oldest, ` +
      `(SELECT t2.task_kind FROM tasks t2 WHERE t2.status = 'pending' AND t2.task_kind IN (${placeholders}) ` +
      ` AND NOT (json_valid(t2.diagnostic_json) AND EXISTS (` +
      `   SELECT 1 FROM json_each(t2.diagnostic_json, '$.pi_metadata.dependencyTaskIds') dep ` +
      `   LEFT JOIN tasks up ON up.task_id = dep.value WHERE up.task_id IS NULL OR up.status <> 'succeeded'` +
      ` )) ORDER BY t2.created_at ASC LIMIT 1) as oldest_kind ` +
      `FROM tasks t WHERE t.status = 'pending' AND t.task_kind IN (${placeholders}) ` +
      `AND NOT (json_valid(t.diagnostic_json) AND EXISTS (` +
      `  SELECT 1 FROM json_each(t.diagnostic_json, '$.pi_metadata.dependencyTaskIds') dep ` +
      `  LEFT JOIN tasks up ON up.task_id = dep.value WHERE up.task_id IS NULL OR up.status <> 'succeeded'` +
      `))`,
      // runtime-contract-exempt: ERR-001 better-sqlite3 .get() returns unknown; narrowing to Record<string, unknown> | undefined is type-only (cnt/oldest/oldest_kind are validated below via typeof checks)
    ).get(...kinds, ...kinds) as Record<string, unknown> | undefined;
    const depBlockedRow = db.prepare(
      `SELECT COUNT(*) as cnt FROM tasks t WHERE t.status = 'pending' AND t.task_kind IN (${placeholders}) ` +
      `AND json_valid(t.diagnostic_json) AND EXISTS (` +
      `  SELECT 1 FROM json_each(t.diagnostic_json, '$.pi_metadata.dependencyTaskIds') dep ` +
      `  LEFT JOIN tasks up ON up.task_id = dep.value WHERE up.task_id IS NULL OR up.status <> 'succeeded'` +
      `)`,
      // runtime-contract-exempt: ERR-001 better-sqlite3 .get() returns unknown
    ).get(...kinds) as Record<string, unknown> | undefined;
    const dependencyBlockedCount = typeof depBlockedRow?.cnt === 'number' && Number.isInteger(depBlockedRow.cnt)
      ? depBlockedRow.cnt : 0;
    if (!pendingRow || typeof pendingRow.cnt !== 'number' || !Number.isInteger(pendingRow.cnt)) {
      throw new PDRuntimeError(
        'storage_unavailable',
        'aggregatePipelineHealth: expected integer cnt from pending COUNT(*) query',
      );
    }
    const succeededRow = db.prepare(
      `SELECT MAX(updated_at) as last FROM tasks WHERE status = 'succeeded' AND task_kind IN (${placeholders})`
      // runtime-contract-exempt: ERR-001 better-sqlite3 .get() returns unknown; narrowing to Record<string, unknown> | undefined is type-only (last is validated below via typeof check)
    ).get(...kinds) as Record<string, unknown> | undefined;
    const lastRaw = succeededRow?.last;
    const lastSucceededAt = typeof lastRaw === 'string' && lastRaw.length > 0 ? lastRaw : null;
    // PRI-955 review P1: exact counts of unresolved states that preclude 'healthy'
    const unresolvedRow = db.prepare(
      `SELECT ` +
      `SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed_cnt, ` +
      `SUM(CASE WHEN status = 'needs_human_review' THEN 1 ELSE 0 END) as nhr_cnt, ` +
      `SUM(CASE WHEN status = 'retry_wait' THEN 1 ELSE 0 END) as retry_cnt ` +
      `FROM tasks WHERE task_kind IN (${placeholders})`
      // runtime-contract-exempt: ERR-001 better-sqlite3 .get() returns unknown; narrowing is type-only (all fields validated below via typeof checks)
    ).get(...kinds) as Record<string, unknown> | undefined;
    const oldestRaw = pendingRow.oldest;
    const failedRaw = unresolvedRow?.failed_cnt;
    const nhrRaw = unresolvedRow?.nhr_cnt;
    const retryRaw = unresolvedRow?.retry_cnt;
    return {
      pendingCount: Math.max(0, pendingRow.cnt),
      dependencyBlockedCount,
      oldestPendingCreatedAt: typeof oldestRaw === 'string' && oldestRaw.length > 0 ? oldestRaw : null,
      oldestPendingTaskKind: typeof pendingRow.oldest_kind === 'string' && pendingRow.oldest_kind.length > 0 ? pendingRow.oldest_kind : null,
      lastSucceededAt,
      failedCount: typeof failedRaw === 'number' && Number.isInteger(failedRaw) ? failedRaw : 0,
      needsHumanReviewCount: typeof nhrRaw === 'number' && Number.isInteger(nhrRaw) ? nhrRaw : 0,
      retryWaitCount: typeof retryRaw === 'number' && Number.isInteger(retryRaw) ? retryRaw : 0,
    };
  }

  /**
   * Convert a raw DB row into a validated FailedTaskSummary.
   *
   * Trust boundary (rc-1, rc-2, rc-3): the row is UNTRUSTED data. Each field
   * is read with a runtime guard; required fields fail loud, nullable fields
   * only accept their declared shape.
   */
  private static rowToFailedTaskSummary(row: Record<string, unknown>): FailedTaskSummary {
    const taskId = readRequiredStringField(row.task_id, 'task_id');
    const taskKind = readRequiredStringField(row.task_kind, 'task_kind');
    const createdAt = readRequiredStringField(row.created_at, 'created_at');

    // status: must be 'failed' or 'needs_human_review' (enforced by SQL WHERE,
    // but we validate the DB output per rc-1 — never trust the query alone).
    const statusRaw = row.status;
    if (statusRaw !== 'failed' && statusRaw !== 'needs_human_review') {
      throw new PDRuntimeError(
        'storage_unavailable',
        `Task ${taskId} has invalid status for failed-task summary: expected 'failed'|'needs_human_review', got ${statusRaw === null ? 'null' : typeof statusRaw}`,
      );
    }

    // attempt_count: required non-negative integer
    const attemptCountRaw = row.attempt_count;
    if (
      typeof attemptCountRaw !== 'number' ||
      !Number.isInteger(attemptCountRaw) ||
      attemptCountRaw < 0
    ) {
      throw new PDRuntimeError(
        'storage_unavailable',
        `Task ${taskId} has invalid attempt_count: expected non-negative integer, got ${attemptCountRaw === null ? 'null' : typeof attemptCountRaw}`,
      );
    }

    // max_attempts: required positive integer (retry budget; consumers pair it
    // with attemptCount to detect exhaustion)
    const maxAttemptsRaw = row.max_attempts;
    if (
      typeof maxAttemptsRaw !== 'number' ||
      !Number.isInteger(maxAttemptsRaw) ||
      maxAttemptsRaw < 1
    ) {
      throw new PDRuntimeError(
        'storage_unavailable',
        `Task ${taskId} has invalid max_attempts: expected positive integer, got ${maxAttemptsRaw === null ? 'null' : typeof maxAttemptsRaw}`,
      );
    }

    const lastError = readNullableStringField(row.last_error, 'last_error', taskId);
    const lastAttemptAt = readNullableStringField(row.last_attempt_at, 'last_attempt_at', taskId);
    // PRI-863: canonical reader; a non-string column fails loud
    // (storage_unavailable) via readNullableStringField, while a malformed
    // payload inside a valid string degrades to null (rc-9 — painId is an
    // optional summary field).
    const painId = parseSeedSourcePainId(
      readNullableStringField(row.diagnostic_json, 'diagnostic_json', taskId),
    );

    return {
      taskId,
      taskKind,
      painId,
      status: statusRaw,
      lastError,
      attemptCount: attemptCountRaw,
      maxAttempts: maxAttemptsRaw,
      createdAt,
      lastAttemptAt,
    };
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  private rowToRecord(this: SqliteTaskStore, row: Record<string, unknown>): TaskRecord {
    const taskId = String(row.task_id);
    const record: TaskRecord = {
      taskId,
      taskKind: String(row.task_kind),
      status: String(row.status) as PDTaskStatus,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      leaseOwner: row.lease_owner ? String(row.lease_owner) : undefined,
      leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : undefined,
      // Fencing token (SPEC §5.3): legacy rows read as 0, which is never a
      // valid fence — acquisition mints >= 1.
      leaseGeneration: Number(row.lease_generation ?? 0),
      attemptCount: Number(row.attempt_count ?? 0),
      maxAttempts: Number(row.max_attempts ?? 3),
      lastError: row.last_error ? String(row.last_error) as TaskRecord['lastError'] : null,
      inputRef: row.input_ref ? String(row.input_ref) : undefined,
      resultRef: row.result_ref ? String(row.result_ref) : undefined,
    };

    if (row.diagnostic_json && typeof row.diagnostic_json === 'string') {
      record.diagnosticJson = row.diagnostic_json;
    }

    if (!Value.Check(TaskRecordSchema, record)) {
      throw new PDRuntimeError(
        'storage_unavailable',
        `Task ${taskId} has invalid schema — DB may be corrupted`,
      );
    }

    return record;
  }
}
