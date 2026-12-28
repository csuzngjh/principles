/**
 * Governance Signal Admission Storage — SQLite connection, schema DDL, and
 * read-only health count queries for trajectory.db governance tables.
 *
 * Extracted from governance-signal-admission.ts (PRI-1359) as a leaf module
 * with zero internal admission dependencies.
 */
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openSqliteDatabase, safeCloseSqliteDatabase } from './workspace-database.js';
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
    native_trigger_key TEXT,
    canonical_observation_key TEXT,
    wait_first_observed_at TEXT,
    wait_attempts INTEGER NOT NULL DEFAULT 0,
    wait_next_check_at TEXT,
    wait_deadline_at TEXT,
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
    // SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1 (recoverable wait before
    // admission): additive columns on workspaces whose admission table predates
    // the wait semantics. Idempotent ALTER, same pattern as the tool_calls
    // columns below; existing rows keep NULL (never waiting, never backfilled).
    for (const column of ['native_trigger_key TEXT', 'canonical_observation_key TEXT', 'wait_first_observed_at TEXT',
      'wait_attempts INTEGER NOT NULL DEFAULT 0', 'wait_next_check_at TEXT', 'wait_deadline_at TEXT']) {
      try {
        db.exec(`ALTER TABLE governance_signal_admissions ADD COLUMN ${column}`);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes('duplicate column name')) throw err;
      }
    }
    // §5.1.1 indexes: created AFTER the additive columns so a workspace whose
    // admission table predates the wait semantics gains the columns first.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_governance_signal_admissions_native_trigger
     ON governance_signal_admissions(native_trigger_key) WHERE native_trigger_key IS NOT NULL`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_governance_signal_admissions_awaiting
     ON governance_signal_admissions(decision, wait_next_check_at)`);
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

/**
 * The store genuinely does not exist (nothing can be waiting or recorded
 * there) — distinct from a store that exists but cannot be opened. A reader
 * that treats "no store" as a legitimate no-op must not extend that to a
 * locked or schema-refused database.
 */
export function isTrajectoryDbMissing(opened: OpenAdmissionStoreResult | Degradation): boolean {
  return !('db' in opened) && opened.reason === 'trajectory_db_not_found';
}

/**
 * No-DDL twin of `openAdmissionStore` for readers whose contract is "must not
 * write": no schema convergence, no CREATE/ALTER, no WAL change. The
 * connection is read-only, so a store whose tables or columns this runtime
 * expects are absent fails the reading query instead of being upgraded under
 * the reader. WAL safety stays with the caller: a read-only open of a WAL
 * file can still create workspace sidecars, so a strict reader hands it a
 * staged snapshot root rather than the workspace original.
 */
function openAdmissionStoreReadOnly(workspaceDir: string, factory?: ObservationDatabaseFactory): OpenAdmissionStoreResult | Degradation {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'trajectory_db_not_found', nextAction: 'initialize the selected PD workspace (pd runtime init) before reading admission counts' };
  }
  try {
    const db = openSqliteDatabase(dbPath, { ...(factory ? { factory } : {}), readonly: true });
    return { db, close: () => safeCloseSqliteDatabase(db) };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `trajectory_database_unavailable:${detail}`, nextAction: 'inspect or repair the selected PD trajectory database' };
  }
}

export function openAdmissionStore(workspaceDir: string, factory?: ObservationDatabaseFactory): OpenAdmissionStoreResult | Degradation {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'trajectory_db_not_found', nextAction: 'initialize the selected PD workspace (pd runtime init) before enabling conversation ingestion' };
  }
  try {
    const db = openSqliteDatabase(dbPath, {
      ...(factory ? { factory } : {}),
      convergeTrajectorySchema: true,
      onOpen: (conn) => {
        ensureGovernanceAdmissionSchema(conn);
        // The reconciliation pass reads observation-owned tables (promotion
        // tails): one open makes the whole governance schema ready.
        ensureGovernanceSchema(conn);
      },
    });
    return { db, close: () => safeCloseSqliteDatabase(db) };
  } catch (error) {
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
  /**
   * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1: live corrections whose
   * native identity is proven but whose behaviour evidence is not committed
   * yet (a RECOVERABLE wait — no Pain, no task, no quota). The two timestamps
   * are the "how long / when is it looked at again" facts of that wait.
   */
  readonly awaitingEvidence: number;
  readonly awaitingEvidenceOldestAt: string | null;
  readonly awaitingEvidenceNextCheckAt: string | null;
  /**
   * Which host each wait belongs to. A shared workspace serves several hosts,
   * so a per-host surface must never attribute another host's wait to itself.
   * The total above stays authoritative; rows of an unknown host are in the
   * total but in none of these three.
   */
  readonly awaitingEvidenceByHost: Readonly<Record<GovernanceAdmissionHostKind, number>>;
  /**
   * Waits that ran out of their deadline in the last 7 days (counted from the
   * time of expiry): the evidence never arrived and the correction was never
   * recorded as a Pain. Without this number a wait simply leaves
   * `awaitingEvidence` and the drop reads as "resolved".
   */
  readonly evidenceWaitExpiredLast7d: number;
  readonly evidenceWaitExpiredLast7dByHost: Readonly<Record<GovernanceAdmissionHostKind, number>>;
}

export type GovernanceAdmissionHostKind = 'openclaw' | 'codex' | 'workbuddy';
const ADMISSION_HOST_KINDS: readonly GovernanceAdmissionHostKind[] = ['openclaw', 'codex', 'workbuddy'];
const ADMISSION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const AWAITING_BY_HOST_SQL = `SELECT host_kind AS host, COUNT(*) AS n
      FROM governance_signal_admissions WHERE decision = 'awaiting_evidence' GROUP BY host_kind`;
const EXPIRED_BY_HOST_SQL = `SELECT host_kind AS host, COUNT(*) AS n
      FROM governance_signal_admissions
      WHERE decision = 'abandoned' AND reason = 'evidence_wait_expired' AND COALESCE(updated_at, created_at) >= ?
      GROUP BY host_kind`;

function emptyByHost(): Record<GovernanceAdmissionHostKind, number> {
  return { openclaw: 0, codex: 0, workbuddy: 0 };
}

function countByHost(rows: unknown, numberOr: (value: unknown) => number): Record<GovernanceAdmissionHostKind, number> {
  const counts = emptyByHost();
  if (!Array.isArray(rows)) return counts;
  for (const row of rows) {
    if (isRecord(row) && typeof row.host === 'string' && (ADMISSION_HOST_KINDS as readonly string[]).includes(row.host)) {
      counts[row.host as GovernanceAdmissionHostKind] += numberOr(row.n);
    }
  }
  return counts;
}

export type ReadGovernanceAdmissionCountsResult =
  | { ok: true; counts: GovernanceAdmissionCounts }
  | { ok: false; reason: string; nextAction: string };

export interface ReadGovernanceAdmissionCountsArgs {
  workspaceDir: string;
  databaseFactory?: ObservationDatabaseFactory;
  now?: Date;
  /**
   * Open the store without any DDL (see `openAdmissionStoreReadOnly`). A
   * caller whose contract forbids writes uses this with a staged snapshot of
   * the store; the default keeps the schema-converging open the Codex health
   * surface has always used.
   */
  readonly?: true;
}

/**
 * Bounded read-only counts for the §15 health surface: admitted-pain-without-
 * task count and promotion-tail states. Read-only — reconciliation itself
 * stays in `reconcileGovernanceContinuation`.
 */
export function readGovernanceAdmissionCounts(args: ReadGovernanceAdmissionCountsArgs): ReadGovernanceAdmissionCountsResult {
  const opened = args.readonly === true
    ? openAdmissionStoreReadOnly(args.workspaceDir, args.databaseFactory)
    : openAdmissionStore(args.workspaceDir, args.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const sinceIso = new Date((args.now ?? new Date()).getTime() - ADMISSION_WINDOW_MS).toISOString();
    const admissions = db.prepare(`SELECT
        SUM(CASE WHEN decision = 'admitted' THEN 1 ELSE 0 END) AS admitted,
        SUM(CASE WHEN decision = 'admitted' AND diagnostician_task_id IS NULL THEN 1 ELSE 0 END) AS admitted_without_task,
        MAX(CASE WHEN decision = 'admitted' THEN created_at END) AS last_admission,
        SUM(CASE WHEN decision = 'awaiting_evidence' THEN 1 ELSE 0 END) AS awaiting_evidence,
        MIN(CASE WHEN decision = 'awaiting_evidence' THEN wait_first_observed_at END) AS awaiting_oldest,
        MIN(CASE WHEN decision = 'awaiting_evidence' THEN wait_next_check_at END) AS awaiting_next_check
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
    const awaitingByHost = countByHost(db.prepare(AWAITING_BY_HOST_SQL).all(), numberOr);
    const expiredByHost = countByHost(db.prepare(EXPIRED_BY_HOST_SQL).all(sinceIso), numberOr);
    return {
      ok: true,
      counts: {
        admitted: numberOr(own(admissions, 'admitted')),
        admittedWithoutTask: numberOr(own(admissions, 'admitted_without_task')),
        pendingTails: numberOr(own(tailRow, 'pending')),
        staleTails: numberOr(own(tailRow, 'stale')),
        completedTails: numberOr(own(tailRow, 'completed')),
        lastAdmissionAt: stringOr(own(admissions, 'last_admission')),
        awaitingEvidence: numberOr(own(admissions, 'awaiting_evidence')),
        awaitingEvidenceOldestAt: stringOr(own(admissions, 'awaiting_oldest')),
        awaitingEvidenceNextCheckAt: stringOr(own(admissions, 'awaiting_next_check')),
        awaitingEvidenceByHost: awaitingByHost,
        evidenceWaitExpiredLast7d: ADMISSION_HOST_KINDS.reduce((total, kind) => total + expiredByHost[kind], 0),
        evidenceWaitExpiredLast7dByHost: expiredByHost,
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 160) : String(error);
    return { ok: false, reason: `governance_admission_counts_failed:${detail}`, nextAction: 'Inspect the workspace trajectory.db; the health surface degraded without mutating anything.' };
  } finally {
    close();
  }
}
