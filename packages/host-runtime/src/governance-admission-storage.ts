/**
 * Governance Signal Admission Storage — SQLite connection, schema DDL, and
 * read-only health count queries for trajectory.db governance tables.
 *
 * Extracted from governance-signal-admission.ts (PRI-1359) as a leaf module
 * with zero internal admission dependencies.
 */
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { convergeTrajectorySchemaVersion } from '@principles/core/runtime/trajectory-schema';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { ensureGovernanceSchema, type ObservationDatabaseFactory } from './governance-observation-store.js';

/** CR-07: rate-limit bucket key for explicit Owner statements (no keyword rule version). */
export const EXPLICIT_OWNER_STATEMENT_RULE_VERSION = 9001;

export const MAX_REASON_BOUND = 300;

// ─── Small shared guards ────────────────────────────────────────────────────

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

export function rowField(row: unknown, key: string): unknown {
  return isRecord(row) ? own(row, key) : undefined;
}

export type Degradation = { ok: false; reason: string; nextAction: string };

// ─── Admission schema ───────────────────────────────────────────────────────

export type GovernanceSignalKind = 'user_correction' | 'tool_failure';

const ADMISSION_CREATE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS governance_signal_admissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host_kind TEXT NOT NULL,
    logical_observation_key TEXT NOT NULL,
    rollout_identity TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    signal_kind TEXT NOT NULL,
    decision TEXT NOT NULL,
    canonical_pain_id TEXT,
    diagnostician_task_id TEXT,
    rule_version INTEGER,
    reason TEXT,
    task_payload_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(logical_observation_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_governance_signal_admissions_missing_task
     ON governance_signal_admissions(decision, diagnostician_task_id)`,
  `CREATE TABLE IF NOT EXISTS governance_correction_rate_limits (
    root_session_id TEXT NOT NULL,
    rule_version INTEGER NOT NULL,
    window_start TEXT NOT NULL,
    count INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (root_session_id, rule_version)
  )`,
];

export function ensureGovernanceAdmissionSchema(db: Database.Database): void {
  db.transaction(() => {
    for (const statement of ADMISSION_CREATE_STATEMENTS) db.exec(statement);
    // SPEC-CODEX-PAIN-CLOSURE-001 CR-01: trajectory evidence writers persist
    // tool_calls; make sure the host tool-use-id join column exists on
    // workspaces whose base schema predates it (idempotent additive ALTER —
    // only when the table itself exists: governance-only databases without a
    // tool_calls table are a valid pre-existing state, not an error).
    const hasToolCalls = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tool_calls'").get() !== undefined;
    if (hasToolCalls) {
      try {
        db.exec('ALTER TABLE tool_calls ADD COLUMN tool_use_id TEXT');
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes('duplicate column name')) throw err;
      }
      try {
        // Additive project scope for live Codex admission rows. Existing rows
        // deliberately remain NULL because their originating cwd is unknown.
        db.exec('ALTER TABLE tool_calls ADD COLUMN project_dir TEXT');
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes('duplicate column name')) throw err;
      }
      try {
        // SPEC-RULECODE-HOST-PROMOTION-001 R2: additive producer host
        // attribution; legacy rows stay NULL (unprovable, never backfilled).
        db.exec('ALTER TABLE tool_calls ADD COLUMN host_kind TEXT');
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes('duplicate column name')) throw err;
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_tool_calls_session_tool_use_id ON tool_calls(session_id, tool_use_id)');
    }
  })();
}

export interface OpenAdmissionStoreResult {
  db: Database.Database;
  close(): void;
}

export function openAdmissionStore(workspaceDir: string, factory?: ObservationDatabaseFactory): OpenAdmissionStoreResult | Degradation {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'trajectory_db_not_found', nextAction: 'initialize the selected PD workspace (pd runtime init) before enabling conversation ingestion' };
  }
  let db: Database.Database | undefined;
  try {
    db = factory ? factory(dbPath) : new Database(dbPath);
    // Clean-Slate: prove the baseline before WAL/DDL can mutate the file.
    convergeTrajectorySchemaVersion(db);
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    ensureGovernanceAdmissionSchema(db);
    // The reconciliation pass reads observation-owned tables (promotion
    // tails): one open makes the whole governance schema ready.
    ensureGovernanceSchema(db);
    return { db, close: () => { try { db?.close(); } catch { /* write result already determined */ } } };
  } catch (error) {
    // PRI-624 discipline: a half-opened handle (e.g. a corrupt/non-SQLite
    // file that passes the lazy open but fails the first pragma) must be
    // closed here — the worker retries every cycle, so a leaked handle would
    // pin the workspace trajectory.db (and its temp dir) forever.
    try { db?.close(); } catch { /* best-effort cleanup of an unusable handle */ }
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `trajectory_database_unavailable:${detail}`, nextAction: 'inspect or repair the selected PD trajectory database' };
  }
}

// ─── Read-only admission counts (Slice D, SPEC rev 2 §15 health) ────────────

export interface GovernanceAdmissionCounts {
  readonly admitted: number;
  /** Admitted pains with no Diagnostician task link — the §15 orphan count. */
  readonly admittedWithoutTask: number;
  readonly pendingTails: number;
  readonly staleTails: number;
  readonly completedTails: number;
  readonly lastAdmissionAt: string | null;
}

export type ReadGovernanceAdmissionCountsResult =
  | { ok: true; counts: GovernanceAdmissionCounts }
  | { ok: false; reason: string; nextAction: string };

/**
 * Bounded read-only counts for the §15 health surface: admitted-pain-without-
 * task count and promotion-tail states. Read-only — reconciliation itself
 * stays in `reconcileGovernanceContinuation`.
 */
export function readGovernanceAdmissionCounts(args: { workspaceDir: string; databaseFactory?: ObservationDatabaseFactory }): ReadGovernanceAdmissionCountsResult {
  const opened = openAdmissionStore(args.workspaceDir, args.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const admissions = db.prepare(`SELECT
        SUM(CASE WHEN decision = 'admitted' THEN 1 ELSE 0 END) AS admitted,
        SUM(CASE WHEN decision = 'admitted' AND diagnostician_task_id IS NULL THEN 1 ELSE 0 END) AS admitted_without_task,
        MAX(CASE WHEN decision = 'admitted' THEN created_at END) AS last_admission
      FROM governance_signal_admissions`).get();
    if (!isRecord(admissions)) {
      return { ok: false, reason: 'governance_admission_counts_unavailable', nextAction: 'Inspect the governance_signal_admissions table in the workspace trajectory.db.' };
    }
    const numberOr = (value: unknown): number => (typeof value === 'number' ? value : 0);
    const stringOr = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
    const tails = db.prepare(`SELECT
        SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN state = 'stale' THEN 1 ELSE 0 END) AS stale,
        SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END) AS completed
      FROM governance_pending_promotion_tails`).get();
    const tailRow = isRecord(tails) ? tails : {};
    return {
      ok: true,
      counts: {
        admitted: numberOr(own(admissions, 'admitted')),
        admittedWithoutTask: numberOr(own(admissions, 'admitted_without_task')),
        pendingTails: numberOr(own(tailRow, 'pending')),
        staleTails: numberOr(own(tailRow, 'stale')),
        completedTails: numberOr(own(tailRow, 'completed')),
        lastAdmissionAt: stringOr(own(admissions, 'last_admission')),
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 160) : String(error);
    return { ok: false, reason: `governance_admission_counts_failed:${detail}`, nextAction: 'Inspect the workspace trajectory.db; the health surface degraded without mutating anything.' };
  } finally {
    close();
  }
}
