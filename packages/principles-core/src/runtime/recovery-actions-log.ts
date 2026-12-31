/**
 * recovery-actions-log.ts — append-only JSONL audit log for Owner-triggered
 * governance recovery actions (Governance Recovery Actions v1, SPEC §10).
 *
 * Storage: <workspace>/.state/recovery_actions.jsonl
 * Each line is one complete JSON record (the established append-only audit
 * pattern; no new DB tables, SPEC §10 "优先复用现有 persistence").
 *
 * Non-goals:
 * - Does not modify state.db (the recovery itself is done by
 *   RecoverySweepService / owner-retry; this log only records the action)
 * - Does not provide UI writers (recovery writes come from the Console route;
 *   PRI-983 evidence actions attach_evidence/resume_evidence are written by
 *   the core owner-evidence-recovery service that the CLI entry drives)
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { FailedTaskRecoveryAuditRecord } from './internalization/pitask-metadata.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export type RecoveryActionKind = 'recover';

export type RecoveryActionResult =
  /** failed → pending via RecoverySweepService.recoverFailedTask */
  | 'recovered'
  /** needs_human_review → pending via owner authority reset */
  | 'requeued';

export interface RecoveryActionRecord {
  /** Random id for this audit line */
  actionId: string;
  taskId: string;
  action: RecoveryActionKind;
  /** Status before the recovery mutation (e.g. 'failed', 'needs_human_review') */
  previousStatus: string;
  /** Who triggered the action (e.g. 'console'); null when unknown */
  operator: string | null;
  /** Optional owner-supplied reason (bounded free text) */
  reason: string | null;
  /**
   * True when the recovery bypassed an exhausted attempt budget
   * (recoverFailedTask force path). Absent on records written before this
   * field existed and on non-forced recoveries.
   */
  forceApplied?: boolean;
  /**
   * PRI-991: attempt budget BEFORE the recovery reset (single-task path
   * records it so the audit shows 3/3 → 0/6 style transitions). Absent on
   * legacy records.
   */
  previousAttemptCount?: number;
  createdAt: string;
  result: RecoveryActionResult;
}

export interface AppendRecoveryActionInput {
  taskId: string;
  previousStatus: string;
  result: RecoveryActionResult;
  operator?: string;
  reason?: string | null;
  forceApplied?: boolean;
  previousAttemptCount?: number;
  /**
   * PRI-991 (P1-03): caller-supplied actionId matching the durable
   * `failedTaskRecoveries` facts embedded in the task row by the same
   * recovery CAS. Required for the strict single-task path so the JSONL
   * projection and the row fact are the SAME audit event; omitted (fresh
   * random id) keeps the legacy caller contract.
   */
  actionId?: string;
}

// ── Validation ─────────────────────────────────────────────────────────────────

const VALID_RESULTS = new Set<string>(['recovered', 'requeued']);

function validateResult(result: string): asserts result is RecoveryActionResult {
  if (!VALID_RESULTS.has(result)) {
    throw new Error(`Invalid recovery result: '${result}'. Must be one of: recovered, requeued`);
  }
}

/** Bounded reason text (append log lines stay readable; rc-8 bounded serialization). */
const MAX_REASON_LENGTH = 2000;

function normalizeReason(reason: string | null | undefined): string | null {
  if (typeof reason !== 'string' || reason.length === 0) return null;
  return reason.length > MAX_REASON_LENGTH ? reason.slice(0, MAX_REASON_LENGTH) : reason;
}

// ── Core Functions ─────────────────────────────────────────────────────────────

function getLogPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.state', 'recovery_actions.jsonl');
}

function ensureStateDir(workspaceDir: string): void {
  const stateDir = path.join(workspaceDir, '.state');
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }
}

/**
 * Append a recovery action record to the audit log.
 *
 * Best-effort by design: an audit-write failure must not turn an already
 * committed task recovery into a reported failure, but it is never silent —
 * the error propagates to the caller, which logs it (rc-9).
 */
export function appendRecoveryAction(
  workspaceDir: string,
  input: AppendRecoveryActionInput,
): RecoveryActionRecord {
  validateResult(input.result);

  ensureStateDir(workspaceDir);

  const record: RecoveryActionRecord = {
    actionId: input.actionId ?? crypto.randomUUID(),
    taskId: input.taskId,
    action: 'recover',
    previousStatus: input.previousStatus,
    operator: input.operator ?? null,
    reason: normalizeReason(input.reason ?? null),
    // Omitted (not false) so records of ordinary recoveries stay identical to
    // the pre-force field set — old readers and line diffs don't see noise.
    ...(input.forceApplied === true ? { forceApplied: true as const } : {}),
    ...(typeof input.previousAttemptCount === 'number' && Number.isSafeInteger(input.previousAttemptCount)
      ? { previousAttemptCount: input.previousAttemptCount }
      : {}),
    createdAt: new Date().toISOString(),
    result: input.result,
  };

  const logPath = getLogPath(workspaceDir);
  fs.appendFileSync(logPath, JSON.stringify(record) + '\n', 'utf-8');

  return record;
}

function isRecoveryActionRecord(value: unknown): value is RecoveryActionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    Object.hasOwn(rec, 'actionId') && typeof rec.actionId === 'string' &&
    Object.hasOwn(rec, 'taskId') && typeof rec.taskId === 'string' &&
    Object.hasOwn(rec, 'action') && rec.action === 'recover' &&
    Object.hasOwn(rec, 'previousStatus') && typeof rec.previousStatus === 'string' &&
    Object.hasOwn(rec, 'operator') && (rec.operator === null || typeof rec.operator === 'string') &&
    Object.hasOwn(rec, 'reason') && (rec.reason === null || typeof rec.reason === 'string') &&
    // forceApplied is optional (legacy records predate it): absent is fine,
    // present-but-non-boolean means the line is malformed (rc-3).
    (!Object.hasOwn(rec, 'forceApplied') || typeof rec.forceApplied === 'boolean') &&
    // previousAttemptCount is optional (PRI-991): same absent-fine /
    // present-must-be-shape contract (rc-3).
    (!Object.hasOwn(rec, 'previousAttemptCount') || (typeof rec.previousAttemptCount === 'number' && Number.isSafeInteger(rec.previousAttemptCount))) &&
    Object.hasOwn(rec, 'createdAt') && typeof rec.createdAt === 'string' &&
    Object.hasOwn(rec, 'result') && typeof rec.result === 'string' && VALID_RESULTS.has(rec.result)
  );
}

/**
 * List recovery action records from the audit log.
 *
 * @param workspaceDir - The workspace root directory
 * @param filter - Optional filter by taskId
 * @returns Array of recovery action records (oldest first)
 */
export function listRecoveryActions(
  workspaceDir: string,
  filter?: { taskId?: string },
): RecoveryActionRecord[] {
  const logPath = getLogPath(workspaceDir);

  if (!fs.existsSync(logPath)) {
    return [];
  }

  const content = fs.readFileSync(logPath, 'utf-8');
  const lines = content.split('\n');
  const records: RecoveryActionRecord[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      // rc-1/rc-2: log lines are untrusted persisted data — full shape-check
      // via a type guard, never an `as` cast (rc-5: Object.hasOwn, not `in`).
      if (isRecoveryActionRecord(parsed)) {
        if (filter?.taskId && parsed.taskId !== filter.taskId) {
          continue;
        }
        records.push(parsed);
      }
    } catch {
      // Skip corrupt lines — continue processing
    }
  }

  return records;
}

// ── Owner evidence actions (PRI-983, SPEC-PD-IAER-001 FR-03/FR-06) ────────────
//
// The same append-only audit channel (one file, one Owner-governance action
// history) records the two B1 evidence operations:
//   - `attach_evidence`: an authorized Owner wrote an evidence selection into
//     pi_metadata (the task STAYS needs_human_review — attach never unblocks);
//   - `resume_evidence`: the authorized, digest-verified authority reset that
//     returned the task to pending. `previousAttemptCount` is recorded BEFORE
//     the reset — ownerRetryNeedsHumanReviewTask zeroes the attempt budget,
//     and FR-06 requires that reset to be explicit + audited, never silent.
//
// Deliberately NOT `ownerResolutions` metadata: that log is the verdict-decision
// authority with decision-specific validation (reviewKey uniqueness,
// RUNNER_DECISIONS vocabulary); evidence attachment carries neither.

export type OwnerEvidenceActionKind = 'attach_evidence' | 'resume_evidence';

export interface OwnerEvidenceActionRecord {
  actionId: string;
  taskId: string;
  action: OwnerEvidenceActionKind;
  /** Canonical pain id the attached selection references. */
  painId: string;
  /** Attach revision of the selection (1 = first attach). */
  revision: number;
  /** `sha256:<hex>` digest of the assembled pack this action is anchored to. */
  contentDigest: string;
  /** Only on resume: the attempt budget BEFORE the explicit authority reset. */
  previousAttemptCount?: number;
  /** Operator label (--decidedBy); null when not supplied. */
  operator: string | null;
  createdAt: string;
}

export interface AppendOwnerEvidenceActionInput {
  taskId: string;
  action: OwnerEvidenceActionKind;
  painId: string;
  revision: number;
  contentDigest: string;
  previousAttemptCount?: number;
  operator?: string | null;
}

const OWNER_EVIDENCE_ACTION_KINDS: ReadonlySet<string> = new Set(['attach_evidence', 'resume_evidence']);

/**
 * Append an Owner evidence action to the same audit log. Same best-effort
 * contract as appendRecoveryAction: errors propagate to the caller (rc-9,
 * never silent) but the state mutation they audit has already been committed.
 */
export function appendOwnerEvidenceAction(
  workspaceDir: string,
  input: AppendOwnerEvidenceActionInput,
): OwnerEvidenceActionRecord {
  if (!OWNER_EVIDENCE_ACTION_KINDS.has(input.action)) {
    throw new Error(`Invalid owner evidence action: '${input.action}'. Must be one of: attach_evidence, resume_evidence`);
  }
  if (typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 1) {
    throw new Error(`Invalid owner evidence revision: '${input.revision}'. Must be a positive integer`);
  }

  ensureStateDir(workspaceDir);

  const record: OwnerEvidenceActionRecord = {
    actionId: crypto.randomUUID(),
    taskId: input.taskId,
    action: input.action,
    painId: input.painId,
    revision: input.revision,
    contentDigest: input.contentDigest,
    ...(input.previousAttemptCount !== undefined ? { previousAttemptCount: input.previousAttemptCount } : {}),
    operator: input.operator ?? null,
    createdAt: new Date().toISOString(),
  };

  fs.appendFileSync(getLogPath(workspaceDir), JSON.stringify(record) + '\n', 'utf-8');
  return record;
}

function isOwnerEvidenceActionRecord(value: unknown): value is OwnerEvidenceActionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    Object.hasOwn(rec, 'actionId') && typeof rec.actionId === 'string' &&
    Object.hasOwn(rec, 'taskId') && typeof rec.taskId === 'string' &&
    Object.hasOwn(rec, 'action') && typeof rec.action === 'string' &&
    OWNER_EVIDENCE_ACTION_KINDS.has(rec.action) &&
    Object.hasOwn(rec, 'painId') && typeof rec.painId === 'string' &&
    Object.hasOwn(rec, 'revision') && typeof rec.revision === 'number' &&
    Object.hasOwn(rec, 'contentDigest') && typeof rec.contentDigest === 'string' &&
    (!Object.hasOwn(rec, 'previousAttemptCount') || (typeof rec.previousAttemptCount === 'number' && Number.isSafeInteger(rec.previousAttemptCount))) &&
    Object.hasOwn(rec, 'operator') && (rec.operator === null || typeof rec.operator === 'string') &&
    Object.hasOwn(rec, 'createdAt') && typeof rec.createdAt === 'string'
  );
}

/**
 * List Owner evidence action records from the audit log (oldest first).
 * `recover`-kind lines and corrupt lines are skipped — each record family
 * reads only its own shape.
 */
export function listOwnerEvidenceActions(
  workspaceDir: string,
  filter?: { taskId?: string },
): OwnerEvidenceActionRecord[] {
  const logPath = getLogPath(workspaceDir);

  if (!fs.existsSync(logPath)) {
    return [];
  }

  const content = fs.readFileSync(logPath, 'utf-8');
  const records: OwnerEvidenceActionRecord[] = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isOwnerEvidenceActionRecord(parsed)) {
        if (filter?.taskId && parsed.taskId !== filter.taskId) {
          continue;
        }
        records.push(parsed);
      }
    } catch {
      // Skip corrupt lines — continue processing
    }
  }
  return records;
}

/**
 * PRI-991 (r2 P2): the JSONL projection is a read-check-append sequence —
 * concurrent confirm/repair processes can each observe an actionId missing
 * and append it twice. This lock (O_EXCL create, git-12 precedent: an
 * existing lock is never overwritten or auto-deleted) serializes ALL
 * projections for one workspace so the check+append pair is atomic. A stale
 * lock from a crashed holder blocks projections until a human removes it —
 * the durable row facts are unaffected.
 */
function projectionLockPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.state', 'recovery_actions.jsonl.lock');
}

interface ProjectionOutcome {
  ok: boolean;
  projected: number;
  skipped: number;
  reasonCode?: string;
  reason?: string;
  nextAction?: string;
}

/**
 * Project the durable recovery facts that are missing from the JSONL,
 * serialized by the projection lock. Sync I/O inside the lock keeps the
 * check+append pair atomic within the process and the lock file arbitrates
 * across processes. Returns which records were projected / already present,
 * or a structured refusal (lock held / sink failure) with ZERO appends.
 */
export function projectRecoveryRecordsOnce(workspaceDir: string, taskId: string, input: { records: readonly FailedTaskRecoveryAuditRecord[]; reason?: string | null }): ProjectionOutcome {
  const { records, reason } = input;
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const lockPath = projectionLockPath(workspaceDir);
  let lockFd: number;
  try {
    lockFd = fs.openSync(lockPath, 'wx');
  } catch {
    return {
      ok: false,
      projected: 0,
      skipped: 0,
      reasonCode: 'audit_projection_locked',
      reason: `Another projection holds ${lockPath}`,
      nextAction: 'Wait for the concurrent projection to finish, or (if its holder process is gone) remove the stale lock file manually, then re-run',
    };
  }
  try {
    // Write holder info THROUGH the already-held wx descriptor — reopening
    // the path by name would be a file-system race (CodeQL js/file-system-
    // race): the fd pins the inode this process created.
    try {
      fs.writeFileSync(lockFd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
    } catch {
      // Holder info is best-effort debugging aid — never blocks projection.
    }
    const projectedIds = new Set(listRecoveryActions(workspaceDir, { taskId }).map((a) => a.actionId));
    const missing = records.filter((r) => !projectedIds.has(r.actionId));
    for (const record of missing) {
      appendRecoveryAction(workspaceDir, {
        actionId: record.actionId,
        taskId,
        previousStatus: record.previousStatus,
        result: 'recovered',
        operator: record.operator ?? undefined,
        forceApplied: record.budgetResetApplied,
        previousAttemptCount: record.previousAttemptCount,
        reason,
      });
    }
    return { ok: true, projected: missing.length, skipped: records.length - missing.length };
  } catch (err: unknown) {
    return {
      ok: false,
      projected: 0,
      skipped: 0,
      reasonCode: 'audit_projection_failed',
      reason: err instanceof Error ? err.message : String(err),
      nextAction: 'Fix the audit sink (workspace/.state/recovery_actions.jsonl); the durable row facts are untouched — re-run --repair-audit afterwards',
    };
  } finally {
    fs.closeSync(lockFd);
    fs.rmSync(lockPath, { force: true });
  }
}
