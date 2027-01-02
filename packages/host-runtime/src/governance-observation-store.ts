/**
 * Governance Observation Store — Codex Governance Closure Slice A (PRI-622).
 *
 * Host-neutral storage seam for bounded Governance Observations, per Codex
 * Governance Closure SPEC rev 2 §6/§7/§10/§11 and the Slice A Implementation
 * SPEC (2026-08-29). The Codex adapter decodes host transcripts and calls
 * {@link ingestGovernanceObservations}; this module owns everything below the
 * seam: sanitization at the persistence boundary, logical/physical identity
 * upsert and convergence, the transcript checkpoint, bounded retention
 * (latest ≤32 visible turns per rollout AND ≤7 days, whichever expires
 * sooner), compaction/rollback tombstones, and the promotion substrate
 * (≤12 preceding turns + trigger + next completed assistant turn with a
 * durable pending tail) that Slice B will drive after pain admission.
 *
 * Slice A creates NO pain identity: promotion accepts a caller-provided
 * pain reference only (SPEC §18).
 *
 * Storage authority: the existing Workspace trajectory store
 * `{workspace}/.state/trajectory.db`. The baseline schema is owned by
 * openclaw-plugin's `applyTrajectorySchema` (mirrored in core's
 * `ensureTrajectorySchema` for the pain tables). The `governance_*` tables
 * below are written and read ONLY by this module, so their DDL lives here —
 * idempotent, versioned by `governance_observation_schema_version`, and
 * additive to any existing trajectory.db (unknown tables are untouched by
 * the other owners). No raw transcript bytes, no second pain authority.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import { sanitizeString, sanitizeValue } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

// ─── Retention policy constants (Owner-approved, SPEC rev 2 §11) ────────────
export const GOVERNANCE_RETENTION_MAX_TURNS = 32;
export const GOVERNANCE_RETENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const GOVERNANCE_PROMOTION_PRECEDING_TURNS = 12;
export const GOVERNANCE_PENDING_TAIL_STALE_MS = 7 * 24 * 60 * 60 * 1000;

// Schema v4 (PRI-1171): additive contract widening over v3 — host_kind admits
// 'workbuddy'/'openclaw' (app-layer union; the DDL keeps unconstrained TEXT),
// and the checkpoint upsert is MAX-monotonic (concurrent Stop × worker
// catch-up must never drag a committed water mark backwards). No v3 DDL is
// rewritten; existing stores bump the version row on next open.
// Schema v5 (WB-1): additive `native_trigger_key` — see V5_ADDED_COLUMNS.
const GOVERNANCE_OBSERVATION_SCHEMA_VERSION = 5;
const MAX_TEXT_BOUND = 200; // matches MAX_EVIDENCE_VALUE_CHARS; guards stored identity fields
const MAX_JSON_COLUMN = 8_000;

/** Host taxonomy for governance observations (schema v4; PRI-1171 unification). */
export type GovernanceObservationHostKind = 'codex' | 'workbuddy' | 'openclaw';
/**
 * PRI-1171 P2: `reasoning` joins the kind union (`workbuddy` decoder was the
 * first producer). PRI-1179 added the Codex producer: only the rollout's
 * plaintext `summary` is stored — never the encrypted reasoning body. The
 * stored bound stays governed by the caller's text policy.
 */
export type GovernanceObservationKind = 'user_turn' | 'assistant_turn' | 'tool_call' | 'reasoning';
export type GovernanceObservationSource = 'live_hook' | 'transcript';
export type GovernanceObservationCompleteness = 'complete' | 'partial';
/** `quarantined` (Slice D §15): audited, permanently-invalid row; bodies dropped, metadata kept. */
export type GovernanceRetentionClass = 'operational' | 'promoted' | 'expired' | 'rolled_back' | 'quarantined';

export interface GovernanceObservationInput {
  readonly hostKind: GovernanceObservationHostKind;
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly parentRolloutIdentity?: string;
  readonly agentIdentity?: string;
  readonly agentDepth?: number;

  readonly hostTurnId: string;
  readonly kind: GovernanceObservationKind;

  /** Semantic convergence identity (SPEC §6). Built by the host adapter. */
  readonly logicalObservationKey: string;
  /** Physical replay identity: `host|rollout|ordinal` (SPEC §6). */
  readonly transcriptRecordKey?: string;
  /**
   * Byte offset of the source record start — the durable transcript SOURCE
   * ORDER (records are append-only, so byte position is strictly increasing
   * within one rollout). All before/after/last-N/next-assistant logic orders
   * by this value, never by the SQLite insertion id: a live hook row is
   * inserted BEFORE the older history that a later catch-up ingests, so
   * insertion order is not transcript order (PR #1455 review P1).
   */
  readonly recordByteStart?: number;
  /** Per-rollout physical record ordinal (G1 §4) — tiebreaker/telemetry alongside the byte order. */
  readonly recordOrdinal?: number;

  readonly assistantItemId?: string;
  /** assistant phase: 'commentary' | 'final_answer' (assistant_turn only). */
  readonly phase?: string;
  readonly toolUseId?: string;
  /** Transcript model-level call id (call_*) — different id space than toolUseId. */
  readonly transcriptToolCallId?: string;
  /**
   * WB-1 (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.3): the host-native LIVE
   * trigger identity that announced this user turn (built only by
   * `buildWorkbuddyNativeTriggerKey`). A transcript user turn carries it when the
   * host's own record proves it is the same event the live hook saw — never by
   * text, adjacency or timestamps. It is the ONLY bridge between the live
   * admission marker and the durable observation identity.
   */
  readonly nativeTriggerKey?: string;

  readonly visibleText?: string;
  readonly toolFacts?: unknown;

  readonly source: GovernanceObservationSource;
  readonly completeness: GovernanceObservationCompleteness;
  readonly observedAt: string;
  /** Original Codex user-message record timestamp, never the decoder's clock fallback. */
  readonly nativeUserMessageTime?: string;
  /**
   * PRI-1378: the transcript record's OWN timestamp that produced this
   * observation, present only when the record carried a trustworthy clock —
   * never the decoder's replay-time fallback. Carried so downstream evidence
   * writers (CR-01 verified-outcome INSERT) can stamp the recorded event time
   * instead of the replay/write time when a transcript is re-read from zero.
   */
  readonly nativeRecordTime?: string;
}

export interface GovernanceCheckpointInput {
  readonly hostKind: GovernanceObservationHostKind;
  readonly rolloutIdentity: string;
  readonly byteOffset: number;
  readonly lastOrdinal: number;
  readonly cliVersion?: string;
  readonly rootSessionId: string;
  readonly incompleteTail: boolean;
}

export interface GovernanceIngestDegradation {
  readonly reason: string;
  readonly ordinal?: number;
  readonly nextAction?: string;
}

/**
 * PRI-1377: an unresolved lineage conflict. The checkpoint does not advance
 * past the offending record, so the same conflict is reported on every replay
 * until an Operator decides. These fields name the exact row that
 * `pd codex ingest quarantine --record` expects and where decoding resumes.
 */
export interface GovernanceIngestConflict {
  readonly logicalKey: string;
  /** The kept row (first committed content), now marked partial. */
  readonly existingRecordId: number | null;
  /** Transcript ordinal of the offending incoming record. */
  readonly ordinal: number | null;
  /** Byte offset of the offending record — where the checkpoint is held. */
  readonly recordByteStart: number | null;
}

export interface IngestGovernanceObservationsResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly nextAction?: string;
  readonly inserted: number;
  readonly enriched: number;
  readonly duplicates: number;
  readonly checkpointCommitted: boolean;
  readonly warnings: readonly string[];
  /** Present only for `logical_key_content_conflict`. */
  readonly conflict?: GovernanceIngestConflict;
}

export interface GovernanceCheckpointRecord {
  readonly hostKind: string;
  readonly rolloutIdentity: string;
  readonly byteOffset: number;
  readonly lastOrdinal: number;
  readonly cliVersion: string | null;
  readonly rootSessionId: string;
  readonly incompleteTail: boolean;
  readonly lastDegradationReason: string | null;
  readonly lastDegradationOrdinal: number | null;
  readonly updatedAt: string;
}

export interface GovernanceObservationRecord {
  readonly id: number;
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly hostTurnId: string;
  readonly kind: GovernanceObservationKind;
  readonly logicalKey: string;
  readonly transcriptRecordKey: string | null;
  readonly sourceOrder: number | null;
  readonly sourceOrdinal: number | null;
  readonly assistantItemId: string | null;
  readonly phase: string | null;
  readonly toolUseId: string | null;
  readonly transcriptToolCallId: string | null;
  readonly nativeTriggerKey: string | null;
  readonly visibleText: string | null;
  readonly sanitizedToolFactsJson: string | null;
  readonly source: GovernanceObservationSource;
  readonly completeness: GovernanceObservationCompleteness;
  readonly retentionClass: GovernanceRetentionClass;
  readonly observedAt: string;
  readonly promotionRef: string | null;
}

/**
 * The ONE composition of the WorkBuddy live trigger identity. The live hook
 * path (`admitTrustedWorkbuddyLiveCorrection`) and the transcript decoder both
 * call it, so the two id spaces can only ever meet through this exact string.
 * Both ids are lowercased: the transcript locator canonicalises the session
 * uuid to lowercase while the native hook payload may carry either case.
 */
export function buildWorkbuddyNativeTriggerKey(sessionId: string, generationId: string): string {
  return JSON.stringify(['workbuddy', sessionId.trim().toLowerCase(), generationId.trim().toLowerCase()]);
}

/**
 * Inverse of {@link buildWorkbuddyNativeTriggerKey} for a key read back from
 * storage: the host-announced session / generation ids, or null for any other
 * shape. Nothing is inferred — a malformed key is simply not a trigger.
 */
export function parseWorkbuddyNativeTriggerKey(key: string): { sessionId: string; generationId: string } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(key); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== 'workbuddy') return null;
  const sessionId: unknown = parsed[1];
  const generationId: unknown = parsed[2];
  if (typeof sessionId !== 'string' || typeof generationId !== 'string' || sessionId.length === 0 || generationId.length === 0) return null;
  return { sessionId, generationId };
}

/**
 * The session-scoped prefix shared by every trigger key of ONE native session
 * (the Stop-hook wake-up examines exactly its own session's waits). Derived
 * from the same composition as the key itself, so the two cannot drift. The
 * trailing `",` closes the session element: without it the prefix of session
 * `abc` would also match every wait of session `abcd`.
 */
export function buildWorkbuddyNativeTriggerSessionPrefix(sessionId: string): string {
  return `${JSON.stringify(['workbuddy', sessionId.trim().toLowerCase()]).slice(0, -1)},`;
}

export interface PromoteGovernanceEvidenceInput {
  readonly workspaceDir: string;
  readonly hostKind: GovernanceObservationHostKind;
  readonly rolloutIdentity: string;
  readonly triggerLogicalKey: string;
  /** Caller-provided pain reference. Slice A never mints a pain identity (SPEC §18). */
  readonly painRef: string;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type PromoteGovernanceEvidenceResult =
  | { ok: true; promoted: number; tailState: 'completed' | 'pending'; warnings: readonly string[] }
  | { ok: false; reason: string; nextAction: string };

export type ObservationDatabaseFactory = (databasePath: string) => Database.Database;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

function boundedString(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  return value.length > max ? value.slice(0, max) : value;
}

function safeJson(value: unknown): string | null {
  try {
    const text = JSON.stringify(value);
    if (typeof text !== 'string') return null;
    if (text.length <= MAX_JSON_COLUMN) return text;
    // Truncating a serialized JSON document mid-value yields INVALID JSON.
    // Keep the column bound while staying parseable: store an ESCAPED
    // fragment inside a small wrapper object, shrinking until the wrapper
    // itself fits (escaping can expand the fragment, so verify each round).
    let keep = text.length;
    while (keep > 0) {
      keep = Math.max(0, keep - Math.max(200, Math.floor(keep / 4)));
      const wrapped = JSON.stringify({ truncated: true, preview: text.slice(0, keep) });
      if (wrapped.length <= MAX_JSON_COLUMN) return wrapped;
    }
    return '{"truncated":true,"preview":""}';
  } catch {
    return null;
  }
}

/**
 * Merge a LATER window's tool facts onto an already-committed PARTIAL tool_call
 * row. A host may split one execution across windows (WorkBuddy keys call and
 * result by callId, each decode window is byte-bounded), so the result arrives
 * as a second observation with the same logical key. `fill` alone would drop
 * the result preview because the call's facts column is already non-null.
 * Only two well-formed `facts` envelopes are merged; anything else returns
 * null so the caller can keep the existing `fill` behaviour.
 */
function mergeToolFactsJson(existingJson: unknown, incomingJson: string | null): string | null {
  if (typeof existingJson !== 'string' || incomingJson === null) return null;
  try {
    const existing: unknown = JSON.parse(existingJson);
    const incoming: unknown = JSON.parse(incomingJson);
    if (!isRecord(existing) || !isRecord(incoming)) return null;
    const existingFacts = existing.facts;
    const incomingFacts = incoming.facts;
    if (!isRecord(existingFacts) || !isRecord(incomingFacts)) return null;
    const merged: Record<string, unknown> = { ...existingFacts };
    for (const [key, value] of Object.entries(incomingFacts)) {
      if (value !== null && value !== undefined) merged[key] = value;
    }
    return safeJson({ facts: merged });
  } catch {
    return null;
  }
}

const CREATE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS governance_observation_schema_version (version INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS governance_rollouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host_kind TEXT NOT NULL,
    rollout_identity TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    parent_rollout_id TEXT,
    agent_identity TEXT,
    agent_depth INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(host_kind, rollout_identity)
  )`,
  `CREATE TABLE IF NOT EXISTS governance_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rollout_row_id INTEGER NOT NULL,
    host_kind TEXT NOT NULL,
    rollout_identity TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    host_turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    logical_key TEXT NOT NULL,
    transcript_record_key TEXT,
    source_order INTEGER,
    source_ordinal INTEGER,
    assistant_item_id TEXT,
    phase TEXT,
    tool_use_id TEXT,
    transcript_tool_call_id TEXT,
    native_trigger_key TEXT,
    visible_text TEXT,
    sanitized_tool_facts_json TEXT,
    source TEXT NOT NULL,
    completeness TEXT NOT NULL,
    retention_class TEXT NOT NULL DEFAULT 'operational',
    observed_at TEXT NOT NULL,
    promoted_at TEXT,
    promotion_ref TEXT,
    expired_at TEXT,
    UNIQUE(logical_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_governance_observations_source_order
     ON governance_observations(rollout_row_id, source_order)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_governance_observations_physical
     ON governance_observations(transcript_record_key) WHERE transcript_record_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_governance_observations_rollout_turn
     ON governance_observations(rollout_row_id, host_turn_id)`,
  `CREATE INDEX IF NOT EXISTS idx_governance_observations_retention
     ON governance_observations(retention_class, observed_at)`,
  `CREATE TABLE IF NOT EXISTS governance_transcript_checkpoints (
    host_kind TEXT NOT NULL,
    rollout_identity TEXT NOT NULL,
    byte_offset INTEGER NOT NULL,
    last_ordinal INTEGER NOT NULL,
    cli_version TEXT,
    root_session_id TEXT NOT NULL,
    incomplete_tail INTEGER NOT NULL DEFAULT 0,
    last_degradation_reason TEXT,
    last_degradation_ordinal INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (host_kind, rollout_identity)
  )`,
  `CREATE TABLE IF NOT EXISTS governance_pending_promotion_tails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rollout_row_id INTEGER NOT NULL,
    host_kind TEXT NOT NULL,
    rollout_identity TEXT NOT NULL,
    trigger_logical_key TEXT NOT NULL,
    pain_ref TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    completed_at TEXT,
    stale_at TEXT,
    UNIQUE(rollout_row_id, trigger_logical_key, pain_ref)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_governance_pending_tails_state
     ON governance_pending_promotion_tails(state, created_at)`,
];

/** Column additions after v1 (dev databases created before the source-order fix). */
const V2_ADDED_COLUMNS = [
  { table: 'governance_observations', name: 'source_order', type: 'INTEGER' },
  { table: 'governance_observations', name: 'source_ordinal', type: 'INTEGER' },
];

/** Column additions in v3 (Slice D §15 quarantine: audited recovery metadata). */
const V3_ADDED_COLUMNS = [
  { table: 'governance_observations', name: 'quarantined_at', type: 'TEXT' },
  { table: 'governance_observations', name: 'quarantine_reason', type: 'TEXT' },
  { table: 'governance_observations', name: 'quarantine_digest', type: 'TEXT' },
  { table: 'governance_observations', name: 'quarantine_operator', type: 'TEXT' },
  { table: 'governance_observations', name: 'quarantine_gap', type: 'TEXT' },
];

/** Column additions in v5 (WB-1: host-native live trigger identity on transcript user turns). */
const V5_ADDED_COLUMNS = [
  { table: 'governance_observations', name: 'native_trigger_key', type: 'TEXT' },
];

function ensureGovernanceObservationSchema(db: Database.Database): void {
  db.transaction(() => {
    for (const statement of CREATE_STATEMENTS) db.exec(statement);
    for (const column of [...V2_ADDED_COLUMNS, ...V3_ADDED_COLUMNS, ...V5_ADDED_COLUMNS]) {
      try {
        db.exec(`ALTER TABLE ${column.table} ADD COLUMN ${column.name} ${column.type}`);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes('duplicate column name')) throw error;
      }
    }
    // v5 index: created AFTER the additive columns so a store whose table
    // predates `native_trigger_key` gains the column first (creating the index
    // before the ALTER fails the whole open on an existing workspace).
    db.exec(`CREATE INDEX IF NOT EXISTS idx_governance_observations_native_trigger
     ON governance_observations(host_kind, native_trigger_key) WHERE native_trigger_key IS NOT NULL`);
    const row = db.prepare('SELECT version FROM governance_observation_schema_version LIMIT 1').get();
    const current = isRecord(row) ? own(row, 'version') : undefined;
    if (typeof current !== 'number') {
      db.prepare('INSERT INTO governance_observation_schema_version (version) VALUES (?)').run(GOVERNANCE_OBSERVATION_SCHEMA_VERSION);
    } else if (current < GOVERNANCE_OBSERVATION_SCHEMA_VERSION) {
      db.prepare('UPDATE governance_observation_schema_version SET version = ?').run(GOVERNANCE_OBSERVATION_SCHEMA_VERSION);
    }
  })();
}

/**
 * Shared with the sibling governance-signal-admission module (Slice B): both
 * modules own separate governance_* tables in the same trajectory.db, and the
 * admission/reconciliation paths read observation-owned tables (promotion
 * tails). One open must make the whole governance schema ready.
 */
export function ensureGovernanceSchema(db: Database.Database): void {
  ensureGovernanceObservationSchema(db);
}

interface OpenStoreResult {
  db: Database.Database;
  close(): void;
  /** rc-9: observable, non-fatal degradations discovered while opening. */
  warnings: string[];
}

type Degradation = { ok: false; reason: string; nextAction: string };

/**
 * Open the workspace trajectory database for governance observations.
 *
 * Returns a {@link Degradation} when the database file is absent or cannot be
 * opened. Non-fatal degradations (journal_mode switch losing a race) are
 * reported through `warnings` instead of failing the write (rc-9).
 */
function openStore(workspaceDir: string, factory?: ObservationDatabaseFactory, readonly = false): OpenStoreResult | Degradation {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'trajectory_db_not_found', nextAction: 'initialize the selected PD workspace (pd runtime init) before enabling conversation ingestion' };
  }
  const warnings: string[] = [];
  try {
    const db = openSqliteDatabase(dbPath, { ...(factory ? { factory } : {}), ...(readonly ? { readonly: true } : { wal: false }) });
    // Health readers never initialize or migrate an observation store.
    if (readonly) return { db, close: () => { try { db.close(); } catch { /* read completed */ } }, warnings };
    // Switching journal_mode takes an exclusive lock, and SQLITE_BUSY on this
    // pragma is NOT covered by busy_timeout. Two hooks that start at the same
    // moment can collide here; neither the mode nor the data is corrupted, and
    // whoever wins performs the switch. Read the mode first (lock-free) and
    // never fail ingestion just because this optimization lost the race.
    //
    // Deliberate choice: NO retry. The losing opener keeps the previous
    // rollback-journal mode for THIS connection only. WAL is a concurrency
    // optimization, not a correctness requirement — writes already run under
    // BEGIN IMMEDIATE with busy_timeout, so isolation and durability are
    // unchanged; the winner's switch is persisted for every later open. The
    // fallback is reported (rc-9: never silent) through `warnings`.
    try {
      const journalMode = db.pragma('journal_mode', { simple: true });
      if (typeof journalMode !== 'string' || journalMode.toLowerCase() !== 'wal') {
        db.pragma('journal_mode = WAL');
      }
    } catch {
      warnings.push('journal_mode_switch_deferred');
    }
    ensureGovernanceObservationSchema(db);
    /** Close the connection; a close failure must not mask the already-determined write result. */
    const close = (): void => { try { db.close(); } catch { /* write result already determined */ } };
    return { db, close, warnings };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `trajectory_database_unavailable:${detail}`, nextAction: 'inspect or repair the selected PD trajectory database' };
  }
}

function rowField(row: unknown, key: string): unknown {
  return isRecord(row) ? own(row, key) : undefined;
}

/** One row mapper for every `governance_observations` reader (list, native-trigger lookup). */
function mapObservationRow(row: unknown): GovernanceObservationRecord {
  return {
    id: Number(rowField(row, 'id')),
    rolloutIdentity: String(rowField(row, 'rollout_identity')),
    rootSessionId: String(rowField(row, 'root_session_id')),
    hostTurnId: String(rowField(row, 'host_turn_id')),
    kind: rowField(row, 'kind') as GovernanceObservationKind,
    logicalKey: String(rowField(row, 'logical_key')),
    transcriptRecordKey: typeof rowField(row, 'transcript_record_key') === 'string' ? (rowField(row, 'transcript_record_key') as string) : null,
    sourceOrder: typeof rowField(row, 'source_order') === 'number' ? (rowField(row, 'source_order') as number) : null,
    sourceOrdinal: typeof rowField(row, 'source_ordinal') === 'number' ? (rowField(row, 'source_ordinal') as number) : null,
    assistantItemId: typeof rowField(row, 'assistant_item_id') === 'string' ? (rowField(row, 'assistant_item_id') as string) : null,
    phase: typeof rowField(row, 'phase') === 'string' ? (rowField(row, 'phase') as string) : null,
    toolUseId: typeof rowField(row, 'tool_use_id') === 'string' ? (rowField(row, 'tool_use_id') as string) : null,
    transcriptToolCallId: typeof rowField(row, 'transcript_tool_call_id') === 'string' ? (rowField(row, 'transcript_tool_call_id') as string) : null,
    nativeTriggerKey: typeof rowField(row, 'native_trigger_key') === 'string' ? (rowField(row, 'native_trigger_key') as string) : null,
    visibleText: typeof rowField(row, 'visible_text') === 'string' ? (rowField(row, 'visible_text') as string) : null,
    sanitizedToolFactsJson: typeof rowField(row, 'sanitized_tool_facts_json') === 'string' ? (rowField(row, 'sanitized_tool_facts_json') as string) : null,
    source: rowField(row, 'source') as GovernanceObservationSource,
    completeness: rowField(row, 'completeness') as GovernanceObservationCompleteness,
    retentionClass: rowField(row, 'retention_class') as GovernanceRetentionClass,
    observedAt: String(rowField(row, 'observed_at')),
    promotionRef: typeof rowField(row, 'promotion_ref') === 'string' ? (rowField(row, 'promotion_ref') as string) : null,
  };
}

export type FindObservationByNativeTriggerResult =
  | { ok: true; matches: readonly GovernanceObservationRecord[] }
  | { ok: false; reason: string; nextAction: string };

/**
 * Resolve the durable observations that a live trigger identity maps to.
 * `LIMIT 3` keeps ambiguity explicit: the caller MUST refuse to map when more
 * than one user turn claims the same native trigger (two records, one live
 * event — never pick one).
 */
export function findGovernanceObservationsByNativeTrigger(input: {
  readonly workspaceDir: string;
  readonly hostKind: GovernanceObservationHostKind;
  readonly nativeTriggerKey: string;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): FindObservationByNativeTriggerResult {
  const opened = openStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const rows = db.prepare(`SELECT * FROM governance_observations
      WHERE host_kind = ? AND native_trigger_key = ? AND kind = 'user_turn'
        AND retention_class IN ('operational', 'promoted')
      ORDER BY id LIMIT 3`)
      .all(input.hostKind, input.nativeTriggerKey);
    return { ok: true, matches: rows.map((row) => mapObservationRow(row)) };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `native_trigger_lookup_failed:${detail}`, nextAction: 'inspect the workspace trajectory database; the awaiting marker stays durable and unconverted.' };
  } finally {
    close();
  }
}

function upsertRollout(db: Database.Database, input: GovernanceRolloutDescriptor, now: string): number {
  const existing = db.prepare('SELECT id FROM governance_rollouts WHERE host_kind = ? AND rollout_identity = ?').get(input.hostKind, input.rolloutIdentity);
  const existingId = rowField(existing, 'id');
  if (typeof existingId === 'number') {
    db.prepare('UPDATE governance_rollouts SET root_session_id = ?, parent_rollout_id = COALESCE(?, parent_rollout_id), agent_identity = COALESCE(?, agent_identity), agent_depth = COALESCE(?, agent_depth), updated_at = ? WHERE id = ?')
      .run(input.rootSessionId, input.parentRolloutIdentity ?? null, input.agentIdentity ?? null, input.agentDepth ?? null, now, existingId);
    return existingId;
  }
  const result = db.prepare('INSERT INTO governance_rollouts (host_kind, rollout_identity, root_session_id, parent_rollout_id, agent_identity, agent_depth, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(input.hostKind, input.rolloutIdentity, input.rootSessionId, input.parentRolloutIdentity ?? null, boundedString(input.agentIdentity, MAX_TEXT_BOUND), input.agentDepth ?? null, now, now);
  return Number(result.lastInsertRowid);
}

interface ObservationOutcome {
  disposition: 'inserted' | 'enriched' | 'duplicate' | 'conflict';
  stopByteStart?: number;
  /** Conflict only: the kept row an Operator may quarantine. */
  existingRecordId?: number;
  /** Inserted only: the row is an additional user message of a Codex turn (PRI-1377). */
  additionalUserMessage?: true;
}

/**
 * PRI-1377: how long after the live hook saw a Codex prompt its own transcript
 * record may be written. The hook runs before the turn starts; the rollout
 * writes the message when the turn begins. A follow-up the user types later
 * lands minutes away, on the other side of this window.
 */
const CODEX_LIVE_TRANSCRIPT_SAME_MESSAGE_WINDOW_MS = 30_000;

/**
 * PRI-1377: does this transcript user message differ from the stored row
 * because it is ANOTHER message of the same turn? Codex Desktop keeps one turn
 * id for every message the user sends while the turn is still running, so
 * `…|<turn>|user` names the turn's first message, not its only one.
 *
 * It is another message only when the record is not the row's own record
 * replayed with changed words, and it was written at a clearly different time
 * than the row's message. The rollout carries one message on two channels
 * within milliseconds, and the live hook sees a prompt within moments of its
 * record: records that close together with different words are two sources
 * disagreeing about ONE message — a lineage conflict, never a second message.
 * A record without a trustworthy time cannot be told apart and stays a conflict.
 */
function isAdditionalUserMessage(existing: Record<string, unknown>, input: GovernanceObservationInput): boolean {
  const baseRecordKey = rowField(existing, 'transcript_record_key');
  const baseOrdinal = rowField(existing, 'source_ordinal');
  if ((typeof baseRecordKey === 'string' && baseRecordKey === input.transcriptRecordKey)
    || (typeof baseOrdinal === 'number' && baseOrdinal === input.recordOrdinal)) return false;
  if (input.nativeUserMessageTime === undefined) return false;
  const seenAt = Date.parse(String(rowField(existing, 'observed_at')));
  const nativeAt = Date.parse(input.nativeUserMessageTime);
  if (!Number.isFinite(seenAt) || !Number.isFinite(nativeAt)) return false;
  return Math.abs(nativeAt - seenAt) > CODEX_LIVE_TRANSCRIPT_SAME_MESSAGE_WINDOW_MS;
}

function insertObservation(args: {
  db: Database.Database;
  rolloutRowId: number;
  input: GovernanceObservationInput;
  /** Differs from the input's key only for an additional user message of a Codex turn. */
  logicalKey: string;
  workspaceDir: string;
  maxVisibleTextChars: number | undefined;
}): ObservationOutcome {
  const { db, rolloutRowId, input, logicalKey, workspaceDir, maxVisibleTextChars } = args;
  // Physical replay guard: the same transcript record decoded twice (crash
  // before checkpoint, or a re-invoked hook) must not contribute twice.
  if (input.transcriptRecordKey !== undefined) {
    const physical = db.prepare('SELECT id FROM governance_observations WHERE transcript_record_key = ?').get(input.transcriptRecordKey);
    if (isRecord(physical)) return { disposition: 'duplicate' };
  }
  const boundVisibleText = (value: string): string => sanitizeString(value, workspaceDir, maxVisibleTextChars);
  const sanitizedText = input.visibleText !== undefined ? boundVisibleText(input.visibleText) : null;
  const facts = input.toolFacts !== undefined ? safeJson({ facts: sanitizeValue(input.toolFacts, 0, { workspaceDir, preview: 'toolFacts' }) }) : null;
  db.prepare(`INSERT INTO governance_observations
    (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key, transcript_record_key, source_order, source_ordinal, assistant_item_id, phase, tool_use_id, transcript_tool_call_id, native_trigger_key, visible_text, sanitized_tool_facts_json, source, completeness, retention_class, observed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'operational', ?)`)
    .run(rolloutRowId, input.hostKind, input.rolloutIdentity, input.rootSessionId, input.hostTurnId, input.kind, logicalKey,
      input.transcriptRecordKey ?? null, input.recordByteStart ?? null, input.recordOrdinal ?? null,
      boundedString(input.assistantItemId, MAX_TEXT_BOUND), boundedString(input.phase, MAX_TEXT_BOUND) ?? null,
      boundedString(input.toolUseId, MAX_TEXT_BOUND), boundedString(input.transcriptToolCallId, MAX_TEXT_BOUND),
      boundedString(input.nativeTriggerKey, MAX_TEXT_BOUND),
      sanitizedText, facts, input.source, input.completeness, input.observedAt);
  return { disposition: 'inserted' };
}

interface ApplyObservationArgs {
  db: Database.Database;
  rolloutRowId: number;
  input: GovernanceObservationInput;
  workspaceDir: string;
  /**
   * PRI-1179: content bound for `visible_text`, supplied by the conversation-
   * ingestion text policy (200 bounded / 20,000 full tier). `undefined` keeps
   * the generic evidence bound (`MAX_EVIDENCE_VALUE_CHARS`).
   */
  maxVisibleTextChars?: number;
}

/**
 * Apply one observation against its logical key and report what happened.
 *
 * - `inserted`: new key (a duplicate physical record is reported separately);
 * - `enriched`: the existing row gained identity/ordering/completion facts;
 * - `duplicate`: replay produced nothing new;
 * - `conflict`: a user utterance disagrees for the same key — keep the first
 *   committed content, mark partial, and report where the checkpoint must stop.
 * Never overwrites committed content silently (source precedence, SPEC §10).
 */
function applyObservation({ db, rolloutRowId, input, workspaceDir, maxVisibleTextChars }: ApplyObservationArgs): ObservationOutcome {
  // One bound for every visible_text use in this function: the insert, the
  // user-turn conflict comparison and the fill path must agree, otherwise a
  // full-tier row would look like a content mismatch on the next replay.
  const boundVisibleText = (value: string): string => sanitizeString(value, workspaceDir, maxVisibleTextChars);
  const byKey = db.prepare('SELECT * FROM governance_observations WHERE logical_key = ?').get(input.logicalObservationKey);
  let existing: unknown = byKey;
  if (input.hostKind === 'codex' && input.kind === 'user_turn' && input.source === 'transcript' && input.transcriptRecordKey !== undefined) {
    const physical = db.prepare('SELECT * FROM governance_observations WHERE transcript_record_key = ?').get(input.transcriptRecordKey);
    if (isRecord(physical)) existing = physical;
  }
  // Cross-window tool completion by STABLE identity (P2 review): the call row
  // is keyed by its transcript record, so a later window's result cannot derive
  // the same logical key. Reconnect it to the single still-partial call row
  // that carries the same `tool_use_id`. `LIMIT 2` makes ambiguity explicit:
  // duplicate callIds across windows yield two candidates and are NOT merged.
  if (!isRecord(byKey)
    && input.kind === 'tool_call'
    && input.completeness === 'complete'
    && typeof input.toolUseId === 'string'
    && input.toolUseId.length > 0) {
    const partials = db.prepare(
      `SELECT * FROM governance_observations
        WHERE rollout_row_id = ? AND kind = 'tool_call' AND completeness = 'partial' AND tool_use_id = ?
        LIMIT 2`,
    ).all(rolloutRowId, input.toolUseId);
    if (partials.length === 1) [existing] = partials;
  }
  if (!isRecord(existing)) {
    return insertObservation({ db, rolloutRowId, input, logicalKey: input.logicalObservationKey, workspaceDir, maxVisibleTextChars });
  }
  // Desktop UserMessage wraps the live prompt with a terminal newline and,
  // for attachments, an initial newline. Compare only within the same
  // authenticated turn. Preserve the original text and all inner whitespace.
  const userTextMatches = (row: Record<string, unknown>, rowText: unknown): boolean => typeof rowText === 'string' && typeof input.visibleText === 'string' && (
    boundVisibleText(input.visibleText) === rowText ||
    (input.hostKind === 'codex' && input.kind === 'user_turn' && input.source === 'transcript'
      && row.host_kind === input.hostKind && row.kind === input.kind
      && row.rollout_row_id === rolloutRowId && row.root_session_id === input.rootSessionId
      && row.host_turn_id === input.hostTurnId && rowText.length > 0
      && input.visibleText.endsWith('\n')
      && boundVisibleText(input.visibleText.replace(/^\r?\n|\r?\n$/g, '')) === rowText)
  );
  let matchesUserText = userTextMatches(existing, rowField(existing, 'visible_text'));
  // PRI-1377: a Codex transcript message with other words is an additional
  // message of the same turn only when it is outside the 30s same-message
  // window of EVERY existing user_turn row in this turn. Within 30s of any
  // row: matching text converges as its dual-channel twin; differing text is a
  // lineage conflict on that row. Outside 30s of all rows: insert under its
  // own ordinal key even if the text repeats an earlier message.
  if (!matchesUserText
    && input.hostKind === 'codex'
    && input.kind === 'user_turn'
    && input.source === 'transcript'
    && input.visibleText !== undefined
    && typeof rowField(existing, 'visible_text') === 'string'
    && isAdditionalUserMessage(existing, input)) {
    const turnRows = db.prepare(`SELECT * FROM governance_observations
      WHERE rollout_row_id = ? AND kind = 'user_turn' AND host_turn_id = ? AND id <> ?
      ORDER BY id ASC`)
      .all(rolloutRowId, input.hostTurnId, rowField(existing, 'id'));
    const sameWindow = turnRows.find((candidate): candidate is Record<string, unknown> =>
      isRecord(candidate) && !isAdditionalUserMessage(candidate, input));
    if (sameWindow !== undefined) {
      existing = sameWindow;
      matchesUserText = userTextMatches(sameWindow, rowField(sameWindow, 'visible_text'));
    } else {
      const suffix = input.recordOrdinal ?? createHash('sha256').update(boundVisibleText(input.visibleText)).digest('hex').slice(0, 16);
      const inserted = insertObservation({ db, rolloutRowId, input, logicalKey: `${input.logicalObservationKey}|${suffix}`, workspaceDir, maxVisibleTextChars });
      return inserted.disposition === 'inserted' ? { ...inserted, additionalUserMessage: true } : inserted;
    }
  }

  const existingId = rowField(existing, 'id');
  const existingText = rowField(existing, 'visible_text');
  // Source precedence (SPEC §10): user rows created live are enriched by the
  // transcript with identity/ordering; tool rows created live are enriched or
  // no-op'd by tool_use_id; assistant content comes only from the transcript.
  // A user content mismatch for one logical key is a lineage conflict: keep
  // the first committed content, mark partial, and stop checkpoint advance at
  // the conflicting record — never overwrite silently. (Codex reached this
  // point only for two sources disagreeing about ONE message; an additional
  // message of the turn was stored above.)
  if (input.kind === 'user_turn'
    && input.source === 'transcript'
    && input.visibleText !== undefined
    && typeof existingText === 'string'
    && !matchesUserText) {
    db.prepare("UPDATE governance_observations SET completeness = 'partial' WHERE id = ?").run(existingId);
    return { disposition: 'conflict', stopByteStart: input.recordByteStart, existingRecordId: typeof existingId === 'number' ? existingId : undefined };
  }

  // Two DISTINCT executions reusing one callId in DIFFERENT decode windows
  // share the `call:<callId>` logical key. Without this guard the second
  // call's partial observation is silently absorbed into the first (fill and
  // fact-merge never overwrite committed fields), so an execution disappears.
  // A different transcript record is a lineage conflict: keep the first, mark
  // it partial, and stop at the offending record (P2 review).
  const existingRecordKey = rowField(existing, 'transcript_record_key');
  if (input.kind === 'tool_call'
    && input.completeness === 'partial'
    && typeof existingRecordKey === 'string'
    && existingRecordKey.length > 0
    && input.transcriptRecordKey !== undefined
    && existingRecordKey !== input.transcriptRecordKey) {
    db.prepare("UPDATE governance_observations SET completeness = 'partial' WHERE id = ?").run(existingId);
    return { disposition: 'conflict', stopByteStart: input.recordByteStart, existingRecordId: typeof existingId === 'number' ? existingId : undefined };
  }

  const updates: string[] = [];
  const values: unknown[] = [];
  /** Queue a column only when the stored value is still absent (never overwrite committed content). */
  const fill = (column: string, value: unknown) => {
    const current = rowField(existing, column);
    if ((current === null || current === undefined) && value !== null && value !== undefined) {
      updates.push(`${column} = ?`);
      values.push(value);
    }
  };
  fill('transcript_record_key', input.transcriptRecordKey ?? null);
  // Transcript replay enriches the live row with its real transcript position
  // (PR #1455 review P1): all ordering logic reads source_order, so a live row
  // must gain it the moment the transcript catch-up converges the same event.
  fill('source_order', input.recordByteStart);
  fill('source_ordinal', input.recordOrdinal);
  fill('assistant_item_id', boundedString(input.assistantItemId, MAX_TEXT_BOUND));
  fill('phase', boundedString(input.phase, MAX_TEXT_BOUND));
  fill('tool_use_id', boundedString(input.toolUseId, MAX_TEXT_BOUND));
  fill('transcript_tool_call_id', boundedString(input.transcriptToolCallId, MAX_TEXT_BOUND));
  fill('native_trigger_key', boundedString(input.nativeTriggerKey, MAX_TEXT_BOUND));
  // A terminal retention class (expired / quarantined) must not regain a body
  // through replay enrichment — the same P2-review rule the tool-facts path
  // below already enforces. Without this guard an expired row whose text was
  // NULLed by retention could be refilled by a later catch-up replay of the
  // same logical key, and the turn reader would then serve post-retention
  // text into a diagnosis context.
  const replayRetentionClass = rowField(existing, 'retention_class');
  const replayRowActive = replayRetentionClass === 'operational' || replayRetentionClass === 'promoted';
  if (replayRowActive) {
    fill('visible_text', input.visibleText !== undefined ? boundVisibleText(input.visibleText) : null);
  }
  // A live Codex prompt was stamped when received, not when the user spoke.
  // The first matching transcript record supplies the original time just as it
  // supplies transcript position. Never use the decoder's fallback clock,
  // another session's record, or a replay of an already positioned row.
  const nativeTime = input.nativeUserMessageTime;
  const nativeMs = typeof nativeTime === 'string' ? Date.parse(nativeTime) : NaN;
  if (replayRowActive
    && input.hostKind === 'codex' && input.kind === 'user_turn'
    && input.source === 'transcript' && input.completeness === 'complete'
    && rowField(existing, 'source') === 'live_hook'
    && rowField(existing, 'kind') === 'user_turn'
    && rowField(existing, 'host_kind') === input.hostKind
    && rowField(existing, 'rollout_row_id') === rolloutRowId
    && rowField(existing, 'rollout_identity') === input.rolloutIdentity
    && rowField(existing, 'root_session_id') === input.rootSessionId
    && rowField(existing, 'host_turn_id') === input.hostTurnId
    && existingRecordKey === null && input.transcriptRecordKey !== undefined
    && typeof existingText === 'string' && typeof input.visibleText === 'string'
    && matchesUserText
    && typeof nativeTime === 'string' && nativeTime === input.observedAt
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(nativeTime)
    && Number.isFinite(nativeMs)
    && new Date(nativeMs).toISOString().slice(0, 19) === nativeTime.slice(0, 19)
    && nativeTime !== rowField(existing, 'observed_at')) {
    updates.push('observed_at = ?');
    values.push(nativeTime);
  }
  const incomingFacts = input.toolFacts !== undefined ? safeJson({ facts: sanitizeValue(input.toolFacts, 0, { workspaceDir, preview: 'toolFacts' }) }) : null;
  // Cross-window tool completion (P1): the call row is partial and the result
  // arrives under the same logical key from a later decode window. Merge the
  // result facts instead of dropping them through `fill`'s null-only rule.
  const crossWindowToolCompletion = input.kind === 'tool_call'
    && input.completeness === 'complete'
    && rowField(existing, 'completeness') === 'partial';
  // A live Codex hook can deliver only text. Its matching transcript
  // CommandExecution carries the authoritative exit code. Never join on
  // session or command alone, or resurrect revoked observations.
  const codexCompletion = input.hostKind === 'codex' && input.kind === 'tool_call'
    && input.source === 'transcript' && input.completeness === 'complete'
    && rowField(existing, 'source') === 'live_hook'
    && rowField(existing, 'host_turn_id') === input.hostTurnId
    && rowField(existing, 'rollout_row_id') === rolloutRowId
    && input.toolUseId !== undefined && rowField(existing, 'tool_use_id') === input.toolUseId;
  if (replayRowActive && (crossWindowToolCompletion || codexCompletion)) {
    const existingFactsJson = rowField(existing, 'sanitized_tool_facts_json');
    const mergedFacts = mergeToolFactsJson(existingFactsJson, incomingFacts);
    // Fall back to the incoming facts ONLY when the row has none AND is still
    // active. An existing but unmergeable value is a bounded truncation
    // preview that is still committed evidence; replacing it would destroy
    // what the advanced checkpoint can no longer recover. A terminal retention
    // class (expired / quarantined) must not regain a body either (P2 review).
    const hasExistingFacts = typeof existingFactsJson === 'string' && existingFactsJson.length > 0;
    const retentionClass = rowField(existing, 'retention_class');
    const activeRow = retentionClass === 'operational' || retentionClass === 'promoted';
    const nextFacts = mergedFacts ?? (hasExistingFacts || !activeRow ? null : incomingFacts);
    if (nextFacts !== null && nextFacts !== rowField(existing, 'sanitized_tool_facts_json')) {
      updates.push('sanitized_tool_facts_json = ?');
      values.push(nextFacts);
    }
  } else if (replayRowActive) {
    fill('sanitized_tool_facts_json', incomingFacts);
  }
  const existingCompleteness = rowField(existing, 'completeness');
  // A terminal row (expired / quarantined / rolled back) stays exactly as its
  // retention decision left it: a replay must not make it look complete again
  // nor re-stamp its source (PRI-1377).
  if (replayRowActive && existingCompleteness === 'partial' && input.completeness === 'complete') {
    updates.push('completeness = ?');
    values.push('complete');
  }
  if (updates.length === 0) return { disposition: 'duplicate' };
  if (replayRowActive) {
    updates.push('source = ?');
    values.push(input.source);
  }
  values.push(existingId);
  db.prepare(`UPDATE governance_observations SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  return { disposition: 'enriched' };
}

function expireRows(db: Database.Database, ids: readonly number[], expiry: { now: string; klass: 'expired' | 'rolled_back' }): void {
  const { now, klass } = expiry;
  if (ids.length === 0) return;
  const chunks: number[][] = [];
  for (let index = 0; index < ids.length; index += 200) chunks.push(ids.slice(index, index + 200));
  for (const chunk of chunks) {
    const placeholders = chunk.map(() => '?').join(',');
    db.prepare(`UPDATE governance_observations SET visible_text = NULL, sanitized_tool_facts_json = NULL, retention_class = ?, expired_at = ? WHERE id IN (${placeholders}) AND retention_class = 'operational'`)
      .run(klass, now, ...chunk);
  }
}

/**
 * Canonical turn order for one rollout, oldest → newest:
 *   1. turns with transcript source order, ascending by MIN(source_order)
 *      (byte offsets are append-only within a rollout — G1 §4/§6);
 *   2. then live-only turns (no transcript evidence yet — the hook observed
 *      them but the Stop replay has not converged them), in observation
 *      arrival order. Insertion id is used ONLY as the tiebreak among rows
 *      that have no transcript order; it is never a transcript order.
 *
 * Every before/after/last-N/next-assistant decision MUST go through this
 * ordering: a live hook row is INSERTED before the older history a later
 * catch-up ingests, so insertion id alone misorders the rollout.
 */
interface TurnOrderRow { hostTurnId: string; turnOrder: number | null }

function listTurnsInSourceOrder(db: Database.Database, rolloutRowId: number): TurnOrderRow[] {
  const rows = db.prepare(`SELECT host_turn_id, MIN(source_order) AS turn_order, MIN(id) AS arrival
    FROM governance_observations
    WHERE rollout_row_id = ? AND retention_class = 'operational'
    GROUP BY host_turn_id
    ORDER BY (MIN(source_order) IS NULL) ASC, MIN(source_order) ASC, MIN(id) ASC`).all(rolloutRowId);
  return rows.map((row) => ({
    hostTurnId: String(rowField(row, 'host_turn_id')),
    turnOrder: typeof rowField(row, 'turn_order') === 'number' ? (rowField(row, 'turn_order') as number) : null,
  }));
}

function turnObservationIds(db: Database.Database, rolloutRowId: number, hostTurnId: string): number[] {
  const rows = db.prepare("SELECT id FROM governance_observations WHERE rollout_row_id = ? AND host_turn_id = ? AND retention_class = 'operational'")
    .all(rolloutRowId, hostTurnId);
  return rows.map((row) => Number(rowField(row, 'id'))).filter((id) => Number.isInteger(id));
}

function pruneRetention(db: Database.Database, rolloutRowId: number | null, now: Date): void {
  const nowIso = now.toISOString();
  // Age bound: global, bounded single statements over the retention index.
  db.prepare(`UPDATE governance_observations SET visible_text = NULL, sanitized_tool_facts_json = NULL, retention_class = 'expired', expired_at = ?
    WHERE retention_class = 'operational' AND observed_at < ?`)
    .run(nowIso, new Date(now.getTime() - GOVERNANCE_RETENTION_MAX_AGE_MS).toISOString());
  // Turn bound: per ingested rollout, keep the latest N conversational turns
  // in canonical source order (live-only turns count as newest).
  if (rolloutRowId === null) return;
  const turns = listTurnsInSourceOrder(db, rolloutRowId);
  if (turns.length <= GOVERNANCE_RETENTION_MAX_TURNS) return;
  // WorkBuddy message ids identify individual reasoning/tool records. A
  // single user request can yield hundreds of them. Retain the ordered
  // conversation starting at the oldest of the last 32 user boundaries.
  // Keep the ordinary bound for orphan records before any user message.
  const boundaries = db.prepare(`SELECT host_turn_id FROM governance_observations
    WHERE rollout_row_id = ? AND host_kind = 'workbuddy' AND kind = 'user_turn'
      AND retention_class = 'operational'`).all(rolloutRowId);
  const users = new Set(boundaries.map(row => rowField(row, 'host_turn_id')));
  let expireBefore = turns.length - GOVERNANCE_RETENTION_MAX_TURNS;
  if (users.size) {
    const starts = turns.flatMap((turn, index) => users.has(turn.hostTurnId) ? [index] : []);
    const firstKept = starts[Math.max(0, starts.length - GOVERNANCE_RETENTION_MAX_TURNS)];
    if (firstKept === undefined) throw new Error('workbuddy_retention_boundary_missing');
    expireBefore = starts.length > GOVERNANCE_RETENTION_MAX_TURNS ? firstKept : Math.min(firstKept, expireBefore);
  }
  const expiredIds: number[] = [];
  for (const turn of turns.slice(0, expireBefore)) {
    expiredIds.push(...turnObservationIds(db, rolloutRowId, turn.hostTurnId));
  }
  expireRows(db, expiredIds, { now: nowIso, klass: 'expired' });
}

function completePendingTails(db: Database.Database, rolloutRowId: number, now: string): number {
  const pending = db.prepare("SELECT * FROM governance_pending_promotion_tails WHERE rollout_row_id = ? AND state = 'pending'").all(rolloutRowId);
  let completed = 0;
  for (const tail of pending) {
    const triggerKey = rowField(tail, 'trigger_logical_key');
    if (typeof triggerKey !== 'string') continue;
    const triggerRow = db.prepare('SELECT * FROM governance_observations WHERE logical_key = ?').get(triggerKey);
    if (!isRecord(triggerRow)) continue;
    const triggerOrder = rowField(triggerRow, 'source_order');
    if (typeof triggerOrder !== 'number') continue; // not yet positioned by the transcript replay
    // The next completed assistant turn: the earliest final-answer assistant
    // observation AFTER the trigger in transcript source order.
    const next = db.prepare(`SELECT id FROM governance_observations
      WHERE rollout_row_id = ? AND kind = 'assistant_turn' AND phase = 'final_answer' AND completeness = 'complete' AND source_order > ?
      ORDER BY source_order LIMIT 1`).get(rolloutRowId, triggerOrder);
    const nextId = rowField(next, 'id');
    if (typeof nextId !== 'number') continue;
    db.prepare("UPDATE governance_observations SET retention_class = 'promoted', promoted_at = ?, promotion_ref = COALESCE(promotion_ref, ?) WHERE id = ? AND retention_class != 'promoted'")
      .run(now, rowField(tail, 'pain_ref'), nextId);
    db.prepare("UPDATE governance_pending_promotion_tails SET state = 'completed', completed_at = ? WHERE id = ?").run(now, rowField(tail, 'id'));
    completed += 1;
  }
  return completed;
}

function expireStalePendingTails(db: Database.Database, now: Date): void {
  db.prepare("UPDATE governance_pending_promotion_tails SET state = 'stale', stale_at = ? WHERE state = 'pending' AND created_at < ?")
    .run(now.toISOString(), new Date(now.getTime() - GOVERNANCE_PENDING_TAIL_STALE_MS).toISOString());
}

export interface GovernanceRolloutDescriptor {
  readonly hostKind: GovernanceObservationHostKind;
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly parentRolloutIdentity?: string;
  readonly agentIdentity?: string;
  readonly agentDepth?: number;
}

export interface GovernanceRollbackMarker {
  readonly numTurns: number;
  readonly recordByteStart: number;
}

export interface IngestGovernanceObservationsInput {
  readonly workspaceDir: string;
  /** Rollout lineage, established even when a delta contains no projected observations (markers/skips only). */
  readonly rollout?: GovernanceRolloutDescriptor;
  readonly observations: readonly GovernanceObservationInput[];
  readonly checkpoint?: GovernanceCheckpointInput;
  readonly degradations?: readonly GovernanceIngestDegradation[];
  readonly compactionTimestamp?: string;
  /** Sequential rollback markers (num_turns each) decoded from the transcript delta. */
  readonly rollbackTurns?: readonly number[];
  /** When present, supersedes the legacy unpositioned counts. */
  readonly rollbackMarkers?: readonly GovernanceRollbackMarker[];
  /**
   * PRI-1179: content bound for every stored `visible_text`, forwarded from the
   * conversation-ingestion text policy (bounded 200 / full 20,000). Absent =
   * the generic evidence bound, i.e. the pre-existing behavior.
   */
  readonly maxVisibleTextChars?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

/**
 * Persist one decoded delta (observations + rollout lineage + checkpoint) in a
 * single IMMEDIATE transaction.
 *
 * The up-front write lock is required: with a deferred BEGIN two concurrent
 * hooks both read and then race the upgrade, and SQLite fails that upgrade
 * with SQLITE_BUSY. A failure rolls everything back (checkpoint not advanced)
 * and returns a structured reason/nextAction; warnings stay observable.
 */
/** Warning prefix for governance-admission degradations that ride the ingestion result. */
export const GOVERNANCE_ADMISSION_DEGRADATION_WARNING = 'admission_degradation:';

/**
 * Operator pointer for a lineage conflict: the exact kept row and the ready-to-run
 * audited command. Only the rollout uuid and numeric ids are interpolated —
 * never transcript text (PRI-1377: the Operator had to diff the database by
 * hand to learn which record to quarantine).
 */
function conflictNextAction(rolloutIdentity: string | undefined, conflict: GovernanceIngestConflict | undefined): string {
  const kept = 'the first committed content was preserved and the observation is marked partial';
  const recordId = conflict?.existingRecordId;
  if (rolloutIdentity === undefined || recordId === undefined || recordId === null) {
    return `${kept}; run \`pd codex ingest quarantine --workspace <path> --rollout <id> --record <id> --reason "<why>"\` (audited, dry-run default) or re-ingest from a fresh rollout`;
  }
  return `${kept}; the checkpoint is held at transcript record ${conflict?.ordinal ?? '?'} of rollout ${rolloutIdentity}. Verify record ${recordId}, then run \`pd codex ingest quarantine --workspace <path> --rollout ${rolloutIdentity} --record ${recordId} --reason "<why>"\` (audited, dry-run default) or re-ingest from a fresh rollout`;
}

export function ingestGovernanceObservations(
  input: IngestGovernanceObservationsInput,
  assessWithinTransaction?: (args: {
    readonly db: Database.Database;
    readonly afterCommit: (work: () => void) => void;
    /** Exact input objects whose retained row first landed or was enriched this transaction. */
    readonly changed: ReadonlySet<GovernanceObservationInput>;
    readonly onDegradation: (reason: string) => void;
  }) => void,
): IngestGovernanceObservationsResult {
  const opened = openStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return { ok: false, reason: opened.reason, nextAction: opened.nextAction, inserted: 0, enriched: 0, duplicates: 0, checkpointCommitted: false, warnings: [] };
  const { db, close } = opened;
  const now = (input.now ?? new Date()).toISOString();
  const warnings: string[] = [...opened.warnings];

  try {
    let inserted = 0;
    let enriched = 0;
    let duplicates = 0;
    let conflictStop: number | undefined;
    let conflictKey = '';
    let conflict: GovernanceIngestConflict | undefined;
    let conflictRolloutIdentity: string | undefined;
    const additionalUserMessageOrdinals: string[] = [];
    const afterCommit: (() => void)[] = [];
    const changed = new Set<GovernanceObservationInput>();

    // `.immediate()` takes the write lock up front. With the default deferred
    // BEGIN, two concurrent Stop hooks for the same session both read first
    // and then try to upgrade; SQLite fails that upgrade with SQLITE_BUSY
    // immediately (busy_timeout does not cover upgrade deadlocks), which the
    // hook surfaces as `governance_write_failed:database is locked`.
    const result = db.transaction(() => {
      let rolloutRowId: number | null = null;
      if (input.rollout !== undefined) {
        rolloutRowId = upsertRollout(db, input.rollout, now);
      }
      for (const observation of input.observations) {
        rolloutRowId = upsertRollout(db, observation, now);
        const outcome = applyObservation({
          db,
          rolloutRowId,
          input: observation,
          workspaceDir: input.workspaceDir,
          ...(input.maxVisibleTextChars !== undefined ? { maxVisibleTextChars: input.maxVisibleTextChars } : {}),
        });
        if (outcome.disposition === 'inserted' || outcome.disposition === 'enriched') changed.add(observation);
        if (outcome.disposition === 'inserted') {
          inserted += 1;
          if (outcome.additionalUserMessage === true) additionalUserMessageOrdinals.push(String(observation.recordOrdinal ?? 'unknown'));
        }
        else if (outcome.disposition === 'enriched') enriched += 1;
        else if (outcome.disposition === 'duplicate') duplicates += 1;
        else if (outcome.disposition === 'conflict') {
          conflictStop = outcome.stopByteStart;
          conflictKey = observation.logicalObservationKey;
          conflict = {
            logicalKey: conflictKey,
            existingRecordId: outcome.existingRecordId ?? null,
            ordinal: observation.recordOrdinal ?? null,
            recordByteStart: outcome.stopByteStart ?? null,
          };
          conflictRolloutIdentity = observation.rolloutIdentity;
          return 'conflict';
        }
      }
      // Normal, expected shape of a Codex Desktop turn: the user sent more
      // than one message while it ran. Reported once, when the row is created.
      for (const ordinal of additionalUserMessageOrdinals) warnings.push(`user_turn_additional_message:${ordinal}`);

      // Read under the same IMMEDIATE lock and before the watermark advances.
      // A stale catch-up can overlap a newer commit without replaying its markers.
      const priorByteOffset = input.rollbackMarkers?.length && input.checkpoint
        ? rowField(db.prepare('SELECT byte_offset FROM governance_transcript_checkpoints WHERE host_kind = ? AND rollout_identity = ?')
          .get(input.checkpoint.hostKind, input.checkpoint.rolloutIdentity), 'byte_offset')
        : undefined;

      // Durable checkpoint: advances only in the transaction that commits its
      // decoded observations (SPEC §8) — including deltas that contained only
      // skipped or unknown records. A conflict or malformed record stops the
      // advance at the offending record so it is re-examined, never skipped.
      if (input.checkpoint !== undefined) {
        const degradations = input.degradations ?? [];
        const [firstDegradation] = degradations;
        const stopOffset = conflictStop;
        const byteOffset = stopOffset !== undefined && stopOffset < input.checkpoint.byteOffset ? stopOffset : input.checkpoint.byteOffset;
        const lastDegradation = conflictKey
          ? { reason: 'logical_key_content_conflict', ordinal: null as number | null }
          : firstDegradation
            ? { reason: firstDegradation.reason, ordinal: firstDegradation.ordinal ?? null }
            : null;
        // Monotonic checkpoint (PRI-1171 review): a stale concurrent writer
        // (Stop × worker catch-up) can neither drag the water mark back NOR
        // refresh its companion fields — root_session_id, incomplete_tail,
        // degradation bookkeeping, and updated_at advance only with a
        // non-regressing byte_offset, so health-page state stays consistent
        // with the committed mark.
        db.prepare(`INSERT INTO governance_transcript_checkpoints
            (host_kind, rollout_identity, byte_offset, last_ordinal, cli_version, root_session_id, incomplete_tail, last_degradation_reason, last_degradation_ordinal, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(host_kind, rollout_identity) DO UPDATE SET
              byte_offset = MAX(governance_transcript_checkpoints.byte_offset, excluded.byte_offset),
              last_ordinal = MAX(governance_transcript_checkpoints.last_ordinal, excluded.last_ordinal),
              cli_version = COALESCE(excluded.cli_version, cli_version),
              root_session_id = CASE WHEN excluded.byte_offset >= governance_transcript_checkpoints.byte_offset THEN excluded.root_session_id ELSE governance_transcript_checkpoints.root_session_id END,
              incomplete_tail = CASE WHEN excluded.byte_offset >= governance_transcript_checkpoints.byte_offset THEN excluded.incomplete_tail ELSE governance_transcript_checkpoints.incomplete_tail END,
              last_degradation_reason = CASE WHEN excluded.byte_offset >= governance_transcript_checkpoints.byte_offset THEN excluded.last_degradation_reason ELSE governance_transcript_checkpoints.last_degradation_reason END,
              last_degradation_ordinal = CASE WHEN excluded.byte_offset >= governance_transcript_checkpoints.byte_offset THEN excluded.last_degradation_ordinal ELSE governance_transcript_checkpoints.last_degradation_ordinal END,
              updated_at = CASE WHEN excluded.byte_offset >= governance_transcript_checkpoints.byte_offset THEN excluded.updated_at ELSE governance_transcript_checkpoints.updated_at END`)
          .run(input.checkpoint.hostKind, input.checkpoint.rolloutIdentity, byteOffset, input.checkpoint.lastOrdinal,
            input.checkpoint.cliVersion ?? null, input.checkpoint.rootSessionId, input.checkpoint.incompleteTail ? 1 : 0,
            lastDegradation?.reason ?? null, lastDegradation?.ordinal ?? null, now);
      }

      // Marker semantics: compaction replaces logical history (tombstone every
      // unpromoted observation recorded before the marker); rollback truncates
      // the last N logical turns. Physical records remain; bodies must not.
      if (input.compactionTimestamp && rolloutRowId !== null) {
        const stale = db.prepare(`SELECT id FROM governance_observations WHERE rollout_row_id = ? AND retention_class = 'operational' AND observed_at <= ?`)
          .all(rolloutRowId, input.compactionTimestamp);
        expireRows(db, stale.map((row) => Number(rowField(row, 'id'))).filter((id) => Number.isInteger(id)), { now, klass: 'rolled_back' });
        warnings.push('compaction_marker_applied');
      }
      const markers = input.rollbackMarkers ?? input.rollbackTurns;
      if (markers?.length && rolloutRowId !== null) {
        let rolledBackTurns = 0;
        for (const marker of markers) {
          const markerTurns = typeof marker === 'number' ? marker : marker.numTurns;
          const boundary = typeof marker === 'number' ? undefined : marker.recordByteStart;
          if (boundary !== undefined && typeof priorByteOffset === 'number' && boundary < priorByteOffset) continue;
          if (typeof markerTurns !== 'number' || markerTurns <= 0) continue;
          // A positioned marker can retract only turns known to precede it.
          // A live-only turn may be the replacement following this marker;
          // the legacy count-only API retains its original live-last order.
          const turns = listTurnsInSourceOrder(db, rolloutRowId)
            .filter(turn => boundary === undefined || (turn.turnOrder !== null && turn.turnOrder < boundary))
            .slice(-markerTurns);
          const ids: number[] = [];
          for (const turn of turns) {
            ids.push(...turnObservationIds(db, rolloutRowId, turn.hostTurnId));
          }
          expireRows(db, ids, { now, klass: 'rolled_back' });
          rolledBackTurns += markerTurns;
        }
        if (rolledBackTurns > 0) warnings.push(`rollback_marker_applied:${rolledBackTurns}`);
      }

      if (rolloutRowId !== null) completePendingTails(db, rolloutRowId, now);
      expireStalePendingTails(db, new Date(now));
      pruneRetention(db, rolloutRowId, new Date(now));
      assessWithinTransaction?.({
        db, changed,
        afterCommit: work => { afterCommit.push(work); },
        onDegradation: reason => { warnings.push(`${GOVERNANCE_ADMISSION_DEGRADATION_WARNING}${reason}`); },
      });
      return 'committed';
    }).immediate();

    if (result === 'conflict') {
      return {
        ok: false, reason: 'logical_key_content_conflict', nextAction: conflictNextAction(conflictRolloutIdentity, conflict),
        inserted, enriched, duplicates, checkpointCommitted: false, warnings: [`conflict:${conflictKey}`],
        ...(conflict !== undefined ? { conflict } : {}),
      };
    }
    for (const work of afterCommit) {
      try { work(); }
      catch { warnings.push(`${GOVERNANCE_ADMISSION_DEGRADATION_WARNING}correction_cue_projection_failed`); }
    }
    return { ok: true, inserted, enriched, duplicates, checkpointCommitted: input.checkpoint !== undefined, warnings };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `governance_write_failed:${detail}`, nextAction: 'inspect the workspace trajectory database and retry; nothing was partially committed', inserted: 0, enriched: 0, duplicates: 0, checkpointCommitted: false, warnings: [] };
  } finally {
    close();
  }
}

export interface ReadGovernanceCheckpointArgs {
  readonly readonly?: boolean;
  readonly workspaceDir: string;
  readonly hostKind: GovernanceObservationHostKind;
  readonly rolloutIdentity: string;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export function readGovernanceCheckpoint(args: ReadGovernanceCheckpointArgs): GovernanceCheckpointRecord | null | Degradation {
  const { workspaceDir, hostKind, rolloutIdentity, databaseFactory } = args;
  const opened = openStore(workspaceDir, databaseFactory, args.readonly);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const row = db.prepare('SELECT * FROM governance_transcript_checkpoints WHERE host_kind = ? AND rollout_identity = ?').get(hostKind, rolloutIdentity);
    if (!isRecord(row)) return null;
    return {
      hostKind: String(rowField(row, 'host_kind')),
      rolloutIdentity: String(rowField(row, 'rollout_identity')),
      byteOffset: Number(rowField(row, 'byte_offset')),
      lastOrdinal: Number(rowField(row, 'last_ordinal')),
      cliVersion: typeof rowField(row, 'cli_version') === 'string' ? (rowField(row, 'cli_version') as string) : null,
      rootSessionId: String(rowField(row, 'root_session_id')),
      incompleteTail: rowField(row, 'incomplete_tail') === 1,
      lastDegradationReason: typeof rowField(row, 'last_degradation_reason') === 'string' ? (rowField(row, 'last_degradation_reason') as string) : null,
      lastDegradationOrdinal: typeof rowField(row, 'last_degradation_ordinal') === 'number' ? (rowField(row, 'last_degradation_ordinal') as number) : null,
      updatedAt: String(rowField(row, 'updated_at')),
    };
  } finally {
    close();
  }
}

export interface DeferGovernanceCheckpointArgs {
  readonly workspaceDir: string;
  readonly hostKind: GovernanceObservationHostKind;
  readonly rolloutIdentity: string;
  readonly reason: string | null;
  readonly now: string;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

/**
 * Move a checkpoint to the BACK of the oldest-first retry queue without
 * touching its water mark (P2 review).
 *
 * `listGovernanceCheckpoints` returns the oldest-updated rows first and the
 * catch-up worker processes a bounded prefix. A rollout whose transcript is
 * missing/unreadable never advances its checkpoint, so it would occupy the
 * prefix forever and starve every rollout behind it. Bumping ONLY
 * `updated_at` + the degradation reason lets the failed session yield its slot
 * on the next cycle while keeping its byte offset, ordinal and retryability
 * exactly as they were.
 */
export function deferGovernanceCheckpoint(args: DeferGovernanceCheckpointArgs): { ok: true } | Degradation {
  const { workspaceDir, hostKind, rolloutIdentity, reason, now, databaseFactory } = args;
  const opened = openStore(workspaceDir, databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    db.prepare(`UPDATE governance_transcript_checkpoints
        SET updated_at = ?, last_degradation_reason = ?
        WHERE host_kind = ? AND rollout_identity = ?`)
      .run(now, reason === null ? null : reason.slice(0, 200), hostKind, rolloutIdentity);
    return { ok: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `governance_write_failed:${detail}`, nextAction: 'inspect the workspace trajectory database and retry; nothing was partially committed' };
  } finally {
    close();
  }
}

export interface ListGovernanceCheckpointsArgs {
  readonly workspaceDir: string;
  readonly hostKind: GovernanceObservationHostKind;
  readonly databaseFactory?: ObservationDatabaseFactory;
  /** Status readers may only inspect the existing schema, never converge it. */
  readonly readonly?: true;
}

export interface GovernanceUncheckpointedSession {
  readonly rolloutIdentity: string;
  /** MAX(observed_at) across this session's observations (TD §9 live_only stamp). */
  readonly lastObservedAt: string;
  readonly observationCount: number;
}

export interface ListGovernanceUncheckpointedSessionsArgs {
  /** Only active root prompts supplied by the Codex live hook can start catch-up. */
  readonly codexLiveRootsOnly?: true;
  /** Cursor scans use an immutable unique key, not the mutable newest-observation timestamp. */
  readonly afterRolloutIdentity?: string;
  readonly workspaceDir: string;
  readonly hostKind: GovernanceObservationHostKind;
  /** Bounded result size (default 50, hard cap 200); `truncated` reports overflow. */
  readonly limit?: number;
  readonly databaseFactory?: ObservationDatabaseFactory;
  /** Status readers may only inspect the existing schema, never converge it. */
  readonly readonly?: true;
}

export type ListGovernanceUncheckpointedSessionsResult =
  | { ok: true; sessions: readonly GovernanceUncheckpointedSession[]; truncated: boolean }
  | Degradation;

export type ListGovernanceCheckpointsResult =
  | { ok: true; checkpoints: readonly GovernanceCheckpointRecord[] }
  | Degradation;

/**
 * List every checkpoint for a host kind, oldest-updated first (PRI-624).
 * The Slice C worker/CLI catch-up uses this to find rollouts with pending
 * transcript lag — the checkpoint set is exactly the set of rollouts the
 * authenticated hook previously delivered, so this is never session
 * discovery (SPEC §13 / ADR-0020 §11.2).
 */
export function listGovernanceCheckpoints(args: ListGovernanceCheckpointsArgs): ListGovernanceCheckpointsResult {
  const { workspaceDir, hostKind, databaseFactory } = args;
  const opened = openStore(workspaceDir, databaseFactory, args.readonly === true);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const rows = db.prepare('SELECT * FROM governance_transcript_checkpoints WHERE host_kind = ? ORDER BY updated_at ASC').all(hostKind);
    const checkpoints: GovernanceCheckpointRecord[] = [];
    for (const raw of rows) {
      if (!isRecord(raw)) continue;
      checkpoints.push({
        hostKind: String(rowField(raw, 'host_kind')),
        rolloutIdentity: String(rowField(raw, 'rollout_identity')),
        byteOffset: Number(rowField(raw, 'byte_offset')),
        lastOrdinal: Number(rowField(raw, 'last_ordinal')),
        cliVersion: typeof rowField(raw, 'cli_version') === 'string' ? (rowField(raw, 'cli_version') as string) : null,
        rootSessionId: String(rowField(raw, 'root_session_id')),
        incompleteTail: rowField(raw, 'incomplete_tail') === 1,
        lastDegradationReason: typeof rowField(raw, 'last_degradation_reason') === 'string' ? (rowField(raw, 'last_degradation_reason') as string) : null,
        lastDegradationOrdinal: typeof rowField(raw, 'last_degradation_ordinal') === 'number' ? (rowField(raw, 'last_degradation_ordinal') as number) : null,
        updatedAt: String(rowField(raw, 'updated_at')),
      });
    }
    return { ok: true, checkpoints };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 160) : String(error);
    return { ok: false, reason: `governance_checkpoints_failed:${detail}`, nextAction: 'Inspect the workspace trajectory.db; the health surface degraded without mutating anything.' };
  } finally {
    close();
  }
}

/**
 * Sessions that have observations but NO checkpoint row for this host kind
 * (PRI-1171 ticket ⑦, TD §9). The live hook path never writes a checkpoint,
 * so "no checkpoint" must never render as a lag anomaly: the health surface
 * reports these as an explicit `live_only` state stamped with
 * MAX(observed_at) instead of inventing a byte offset. Ordered by
 * lastObservedAt descending; result bounded by `limit` with a `truncated`
 * flag so large live-only sets stay visible without unbounded output.
 */
export function listGovernanceUncheckpointedSessions(args: ListGovernanceUncheckpointedSessionsArgs): ListGovernanceUncheckpointedSessionsResult {
  const { workspaceDir, hostKind, databaseFactory } = args;
  const opened = openStore(workspaceDir, databaseFactory, args.readonly === true);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    const byIdentity = args.codexLiveRootsOnly && args.afterRolloutIdentity !== undefined;
    const rows = db.prepare(`SELECT o.rollout_identity AS rollout_identity,
          MAX(o.observed_at) AS last_observed_at,
          COUNT(*) AS observation_count
        FROM governance_observations o
        WHERE o.host_kind = ?
          ${args.codexLiveRootsOnly ? `AND o.host_kind='codex' AND o.source='live_hook'
            AND o.kind='user_turn' AND o.completeness='complete'
            AND o.retention_class IN ('operational','promoted')
            AND o.root_session_id=o.rollout_identity
            AND o.logical_key=('codex|' || o.rollout_identity || '|' || o.host_turn_id || '|user')` : ''}
          AND o.rollout_identity NOT IN (
            SELECT c.rollout_identity FROM governance_transcript_checkpoints c WHERE c.host_kind = ?
          )
          ${byIdentity ? 'AND o.rollout_identity > ?' : ''}
        GROUP BY o.rollout_identity
        ORDER BY ${byIdentity ? 'o.rollout_identity ASC' : 'last_observed_at DESC, o.rollout_identity ASC'}
        LIMIT ?`).all(hostKind, hostKind, ...(byIdentity ? [args.afterRolloutIdentity] : []), limit + 1);
    const sessions: GovernanceUncheckpointedSession[] = [];
    for (const raw of rows.slice(0, limit)) {
      if (!isRecord(raw)) continue;
      sessions.push({
        rolloutIdentity: String(rowField(raw, 'rollout_identity')),
        lastObservedAt: String(rowField(raw, 'last_observed_at')),
        observationCount: Number(rowField(raw, 'observation_count')),
      });
    }
    return { ok: true, sessions, truncated: rows.length > limit };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 160) : String(error);
    return { ok: false, reason: `governance_live_sessions_failed:${detail}`, nextAction: 'Inspect the workspace trajectory.db; the health surface degraded without mutating anything.' };
  } finally {
    close();
  }
}

export interface ListGovernanceObservationsInput {
  readonly workspaceDir: string;
  readonly rolloutIdentity?: string;
  readonly hostKind?: GovernanceObservationInput['hostKind'];
  readonly hostTurnId?: string;
  readonly retentionClass?: GovernanceRetentionClass;
  readonly limit?: number;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

// ── PRI-1265: session turn texts for the trajectory-turn reader ───────────────

/** A retained turn text row (visible_text NOT NULL — expired rows are out). */
export interface GovernanceTurnTextRow {
  readonly id: number;
  readonly sourceOrdinal: number;
  readonly visibleText: string;
  readonly observedAt: string;
}

export interface ListGovernanceTurnTextsInput {
  readonly workspaceDir: string;
  readonly kind: 'user_turn' | 'assistant_turn';
  /**
   * Matches the session's OWN rollout rows first; rows that merely carry the
   * id as `root_session_id` (parent-of-subagent lineage, historical alias)
   * are consulted only when no exact rollout row exists.
   */
  readonly sessionId: string;
  /** Restrict to ONE host's observations — session ids are only unique per `(host_kind, rollout_identity)`. */
  readonly hostKind?: 'codex' | 'openclaw' | 'workbuddy';
  /**
   * PRI-1283 R2: restrict to this SET of hosts' observations (empty = no
   * rows). Mutually exclusive with `hostKind`; used by the turn-reader gate to
   * exclude hosts whose conversation-ingestion consent is no longer granted
   * AT THE QUERY BOUNDARY.
   */
  readonly authorizedHostKinds?: readonly ('codex' | 'openclaw' | 'workbuddy')[];
  readonly limit?: number;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type ListGovernanceTurnTextsResult =
  | { ok: true; turns: readonly GovernanceTurnTextRow[] }
  | Degradation;

/**
 * PRI-1265: retained turn texts for ONE session, oldest-first — the read side
 * behind the shared TrajectoryTurnReader adapter (CLI diagnose/pain retry,
 * Codex/WorkBuddy workers, host-runtime auto-run). Review-round hardening
 * (2026-11-18):
 *   - ONLY `retention_class IN ('operational','promoted')` rows are served —
 *     a replay can refill an expired row's body through the enrichment path,
 *     so `visible_text IS NOT NULL` alone is not a retention verdict;
 *   - the NEWEST `limit` turns are returned (the reported/last turn must not
 *     fall off a long session's window just because it is recent);
 *   - exact `rollout_identity` rows win over `root_session_id` rows, so a
 *     subagent rollout (whose root_session_id points at its parent thread)
 *     is never mixed into the parent's own conversation;
 *   - an optional `hostKind` keeps verification per-host (session ids are
 *     unique per `(host_kind, rollout_identity)`, not globally).
 */
export function listGovernanceTurnTexts(input: ListGovernanceTurnTextsInput): ListGovernanceTurnTextsResult {
  if (input.sessionId.trim().length === 0) return { ok: true, turns: [] };
  const opened = openStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const limit = Math.min(Math.max(input.limit ?? 200, 1), 2000);
    // PRI-1283 R2: host predicate — one host (hostKind) or an authorized SET
    // (authorizedHostKinds; an explicitly EMPTY set matches nothing, which is
    // the correct "every host revoked" outcome, not invalid SQL).
    if (input.hostKind !== undefined && input.authorizedHostKinds !== undefined) {
      return { ok: false, reason: 'governance_turn_texts_invalid_input:host_kind_and_authorized_host_kinds_exclusive', nextAction: 'Pass exactly one of hostKind / authorizedHostKinds.' };
    }
    const hostPredicate = input.hostKind !== undefined
      ? { sql: ' AND host_kind = ?', params: [input.hostKind] as unknown[] }
      : input.authorizedHostKinds !== undefined
        ? input.authorizedHostKinds.length === 0
          ? { sql: ' AND 1 = 0', params: [] as unknown[] }
          : { sql: ` AND host_kind IN (${input.authorizedHostKinds.map(() => '?').join(',')})`, params: [...input.authorizedHostKinds] as unknown[] }
        : { sql: '', params: [] as unknown[] };
    const newestThenAsc = (identityColumn: 'rollout_identity' | 'root_session_id'): readonly unknown[] =>
      db.prepare(
        'SELECT id, source_ordinal, visible_text, observed_at FROM ('
        + `SELECT id, source_ordinal, visible_text, observed_at, source_order FROM governance_observations `
        + `WHERE kind = ? AND ${identityColumn} = ? AND visible_text IS NOT NULL `
        + `AND retention_class IN ('operational', 'promoted')`
        + `${hostPredicate.sql} `
        + 'ORDER BY observed_at DESC, source_order DESC, id DESC LIMIT ?'
        + ') ORDER BY observed_at ASC, source_order ASC, id ASC',
      ).all(input.kind, input.sessionId, ...hostPredicate.params, limit);
    // Exact session rows first; the root_session_id fallback keeps historical
    // (pre-rollout-identity) rows readable but can no longer drag another
    // rollout's turns (e.g. a subagent's) into this session's context.
    let rows = newestThenAsc('rollout_identity');
    if (rows.length === 0) rows = newestThenAsc('root_session_id');
    const turns: GovernanceTurnTextRow[] = [];
    for (const row of rows) {
      const id = Number(rowField(row, 'id'));
      const visibleText = rowField(row, 'visible_text');
      const observedAt = rowField(row, 'observed_at');
      if (!Number.isFinite(id) || typeof visibleText !== 'string' || typeof observedAt !== 'string') continue;
      const sourceOrdinal = rowField(row, 'source_ordinal');
      turns.push({
        id,
        sourceOrdinal: typeof sourceOrdinal === 'number' ? sourceOrdinal : turns.length,
        visibleText,
        observedAt,
      });
    }
    return { ok: true, turns };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `governance_turn_texts_failed:${detail}`, nextAction: 'Inspect the workspace trajectory.db; the diagnosis context window degraded to no trajectory fallback.' };
  } finally {
    close();
  }
}

export type ListGovernanceObservationsResult =
  | { ok: true; observations: readonly GovernanceObservationRecord[] }
  | Degradation;

export function listGovernanceObservations(input: ListGovernanceObservationsInput): ListGovernanceObservationsResult {
  const opened = openStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (input.rolloutIdentity !== undefined) { conditions.push('rollout_identity = ?'); values.push(input.rolloutIdentity); }
    if (input.hostKind !== undefined) { conditions.push('host_kind = ?'); values.push(input.hostKind); }
    if (input.hostTurnId !== undefined) { conditions.push('host_turn_id = ?'); values.push(input.hostTurnId); }
    if (input.retentionClass !== undefined) { conditions.push('retention_class = ?'); values.push(input.retentionClass); }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(input.limit ?? 500, 1), 2000);
    const rows = db.prepare(`SELECT * FROM governance_observations${where} ORDER BY id LIMIT ?`).all(...values, limit);
    return { ok: true, observations: rows.map((row) => mapObservationRow(row)) };
  } finally {
    close();
  }
}

class PromotionMissingError extends Error {
  constructor(readonly reason: string, readonly nextAction: string) {
    super(reason);
    this.name = 'PromotionMissingError';
  }
}

// ── PRI-1273 (A2, devin BUG_0002): exact-turn CONVERSATIONAL texts ───────────

/** A retained conversational row for an exact (host, rollout, turn). */
export interface GovernanceConversationTextRow {
  readonly id: number;
  readonly kind: 'user_turn' | 'assistant_turn';
  readonly logicalKey: string;
  readonly visibleText: string;
  readonly observedAt: string;
}

export interface ListGovernanceConversationTextsInput {
  readonly workspaceDir: string;
  readonly hostKind: GovernanceObservationInput['hostKind'];
  readonly rolloutIdentity: string;
  readonly hostTurnId: string;
  /**
   * The turn's LAST N readable conversational rows (a long turn whose final
   * answer sits behind dozens of tool/reasoning observations must still
   * surface it — the generic list's `ORDER BY id LIMIT` window would cut it).
   */
  readonly limit?: number;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type ListGovernanceConversationTextsResult =
  | { readonly ok: true; readonly rows: readonly GovernanceConversationTextRow[] }
  | { readonly ok: false; readonly reason: string; readonly nextAction: string };

/**
 * The ONE selection rule for an exact target turn's readable text, shared by
 * the worker's evidence backfill, the diagnosis-time exact-turn reader and
 * the submit path's opportunistic enrichment (devin BUG_0002): filter
 * host/session/turn + conversational kind + retained readable text INSIDE
 * the SQL, then take the LAST N by id (reversed back to capture order) —
 * never a generic early window over all observation kinds.
 */
export function listGovernanceConversationTextsForHostTurn(
  input: ListGovernanceConversationTextsInput,
): ListGovernanceConversationTextsResult {
  const opened = openStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const limit = Math.min(Math.max(input.limit ?? 12, 1), 64);
    const rows = db.prepare([
      'SELECT id, kind, logical_key, visible_text, observed_at FROM governance_observations',
      'WHERE host_kind = ? AND rollout_identity = ? AND host_turn_id = ?',
      "AND kind IN ('user_turn','assistant_turn')",
      "AND completeness = 'complete'",
      "AND retention_class IN ('operational','promoted')",
      "AND visible_text IS NOT NULL AND TRIM(visible_text) <> ''",
      'ORDER BY id DESC LIMIT ?',
    ].join(' ')).all(input.hostKind, input.rolloutIdentity, input.hostTurnId, limit);
    const mapped = rows.map((row) => {
      const kind = rowField(row, 'kind');
      return {
        id: Number(rowField(row, 'id')),
        kind: kind === 'assistant_turn' ? 'assistant_turn' as const : 'user_turn' as const,
        logicalKey: String(rowField(row, 'logical_key')),
        visibleText: String(rowField(row, 'visible_text')),
        observedAt: String(rowField(row, 'observed_at')),
      };
    });
    mapped.reverse();
    return { ok: true, rows: mapped };
  } finally {
    close();
  }
}

export function promoteGovernanceEvidence(input: PromoteGovernanceEvidenceInput): PromoteGovernanceEvidenceResult {
  const opened = openStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return { ok: false, reason: opened.reason, nextAction: opened.nextAction };
  const { db, close } = opened;
  const now = (input.now ?? new Date()).toISOString();
  const warnings: string[] = [];

  try {
    let promoted = 0;
    let tailState: 'completed' | 'pending' = 'pending';

    db.transaction(() => {
      const rollout = db.prepare('SELECT id FROM governance_rollouts WHERE host_kind = ? AND rollout_identity = ?').get(input.hostKind, input.rolloutIdentity);
      const rolloutRowId = rowField(rollout, 'id');
      if (typeof rolloutRowId !== 'number') throw new PromotionMissingError('rollout_not_found', 'ingest the rollout before promoting evidence around it');

      // Idempotency: a completed or still-pending tail for the same trigger +
      // pain reference is a no-op replay (crash, restart, duplicate delivery).
      const existingTail = db.prepare('SELECT * FROM governance_pending_promotion_tails WHERE rollout_row_id = ? AND trigger_logical_key = ? AND pain_ref = ?')
        .get(rolloutRowId, input.triggerLogicalKey, input.painRef);
      if (isRecord(existingTail)) {
        const state = rowField(existingTail, 'state');
        if (state === 'completed') { tailState = 'completed'; return; }
        if (state === 'pending') {
          // Recovery invariant: the tail may already be satisfiable now.
          const completedNow = completePendingTails(db, rolloutRowId, now);
          if (completedNow > 0) tailState = 'completed';
          return;
        }
        // state === 'stale': a diagnosable terminal state — do not silently
        // re-arm; the caller must start a new promotion with a new reference.
        throw new PromotionMissingError('promotion_tail_stale', 'the pending promotion tail expired; create a new promotion with a new pain reference');
      }

      const triggerRow = db.prepare('SELECT * FROM governance_observations WHERE logical_key = ? AND rollout_row_id = ?').get(input.triggerLogicalKey, rolloutRowId);
      if (!isRecord(triggerRow)) throw new PromotionMissingError('trigger_not_found', 'the triggering observation must be ingested before promotion');
      const triggerId = rowField(triggerRow, 'id');
      const triggerOrder = typeof rowField(triggerRow, 'source_order') === 'number' ? (rowField(triggerRow, 'source_order') as number) : null;

      const promoteIds = (ids: readonly number[]) => {
        for (const id of ids) {
          db.prepare("UPDATE governance_observations SET retention_class = 'promoted', promoted_at = ?, promotion_ref = COALESCE(promotion_ref, ?) WHERE id = ? AND retention_class != 'promoted'")
            .run(now, input.painRef, id);
          promoted += 1;
        }
      };

      // ≤12 preceding visible turns: the turns immediately BEFORE the
      // trigger's own turn in canonical source order (transcript byte order;
      // a live trigger not yet replayed positions after everything observed
      // so far, which is exactly its real position — nothing newer exists).
      const turns = listTurnsInSourceOrder(db, rolloutRowId);
      const triggerTurnIndex = turns.findIndex((turn) => {
        const ids = db.prepare('SELECT id FROM governance_observations WHERE rollout_row_id = ? AND host_turn_id = ? AND logical_key = ?')
          .all(rolloutRowId, turn.hostTurnId, input.triggerLogicalKey);
        return ids.length > 0;
      });
      const precedingStart = triggerTurnIndex > 0 ? Math.max(0, triggerTurnIndex - GOVERNANCE_PROMOTION_PRECEDING_TURNS) : -1;
      const preceding = triggerTurnIndex > 0 ? turns.slice(precedingStart, triggerTurnIndex) : [];
      for (const turn of preceding) {
        promoteIds(turnObservationIds(db, rolloutRowId, turn.hostTurnId));
      }
      promoteIds([Number(triggerId)]);

      if (triggerOrder !== null) {
        // Next completed assistant turn: the earliest final-answer assistant
        // AFTER the trigger in transcript source order. When the trigger has
        // no transcript position yet, the durable pending tail below resolves
        // once the replay enriches it (completePendingTails re-checks).
        const next = db.prepare(`SELECT id FROM governance_observations
          WHERE rollout_row_id = ? AND kind = 'assistant_turn' AND phase = 'final_answer' AND completeness = 'complete' AND source_order > ?
          ORDER BY source_order LIMIT 1`).get(rolloutRowId, triggerOrder);
        const nextId = rowField(next, 'id');
        if (typeof nextId === 'number') {
          promoteIds([nextId]);
          tailState = 'completed';
        }
      }
      if (tailState !== 'completed') {
        db.prepare(`INSERT INTO governance_pending_promotion_tails (rollout_row_id, host_kind, rollout_identity, trigger_logical_key, pain_ref, state, created_at)
          VALUES (?, ?, ?, ?, ?, 'pending', ?)`)
          .run(rolloutRowId, input.hostKind, input.rolloutIdentity, input.triggerLogicalKey, input.painRef, now);
        tailState = 'pending';
        warnings.push('pending_next_assistant_tail');
      }
    })();

    return { ok: true, promoted, tailState, warnings };
  } catch (error) {
    if (error instanceof PromotionMissingError) return { ok: false, reason: error.reason, nextAction: error.nextAction };
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `governance_write_failed:${detail}`, nextAction: 'inspect the workspace trajectory database and retry; nothing was partially committed' };
  } finally {
    close();
  }
}

// ─── Quarantine (Slice D, SPEC rev 2 §15) ────────────────────────────────────

export interface QuarantineGovernanceObservationArgs {
  readonly workspaceDir: string;
  readonly hostKind: GovernanceObservationHostKind;
  readonly rolloutIdentity: string;
  /** governance_observations.id — `pd codex ingest quarantine --record <id>`. */
  readonly recordId: number;
  /** Why this record is permanently invalid (bounded, stored verbatim). */
  readonly reason: string;
  /** Who ran the quarantine (operator identity string, bounded). */
  readonly operator: string;
  /** false = dry run (default contract): report, never mutate. */
  readonly confirm?: boolean;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export interface QuarantinedRecordSummary {
  readonly id: number;
  readonly kind: string;
  readonly logicalKey: string;
  readonly observedAt: string;
  readonly retentionClass: GovernanceRetentionClass;
  /** SHA-256 over the row's stored content (hex) — computed the same way for dry runs. */
  readonly digest: string;
  /** Bounded neighbor description: `prev=<order|none>;next=<order|none>;record=<order|null>`. */
  readonly gap: string;
}

export type QuarantineGovernanceObservationResult =
  | {
    ok: true;
    dryRun: boolean;
    alreadyQuarantined: boolean;
    record: QuarantinedRecordSummary;
  }
  | { ok: false; reason: string; nextAction: string };

const QUARANTINE_REASON_MAX = 200;
const QUARANTINE_OPERATOR_MAX = 80;

function observationDigest(row: Record<string, unknown>): string {
  // Digest the row's stored content exactly as persisted (rc-8: hashing
  // string columns only — never JSON.stringify of untrusted unknowns). The
  // digest lets a future audit recognize the same record if it reappears.
  const hash = createHash('sha256');
  for (const column of ['rollout_identity', 'logical_key', 'transcript_record_key', 'kind', 'source', 'completeness', 'visible_text', 'sanitized_tool_facts_json', 'observed_at']) {
    const value = row[column];
    hash.update(`${column}=`);
    hash.update(value === null || value === undefined ? '<null>' : String(value));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * Audited quarantine for a permanently invalid governance observation
 * (SPEC §15). Dry run is the contract default: without `confirm` the store
 * reports what WOULD happen and mutates nothing. With `confirm`:
 *  - bodies (visible_text / sanitized_tool_facts_json) are dropped;
 *  - retention_class becomes `quarantined` (terminal class — never pruned,
 *    never promoted);
 *  - digest, reason, operator, timestamp, and the neighbor gap are recorded;
 *  - the Codex transcript is never read or touched (this function opens only
 *    the workspace trajectory.db).
 * Promoted evidence is refused: Owner-decided evidence leaves only through
 * the Owner governance cleanup commands.
 */
export function quarantineGovernanceObservation(args: QuarantineGovernanceObservationArgs): QuarantineGovernanceObservationResult {
  const { workspaceDir, hostKind, rolloutIdentity, recordId, reason, operator, confirm = false } = args;
  if (!Number.isInteger(recordId) || recordId <= 0) {
    return { ok: false, reason: 'record_id_invalid', nextAction: 'Pass the numeric governance_observations.id (--record <id>); run `pd codex ingest catch-up --json` output or inspect trajectory.db to find it.' };
  }
  if (typeof reason !== 'string' || reason.trim().length === 0 || reason.length > QUARANTINE_REASON_MAX) {
    return { ok: false, reason: 'reason_required', nextAction: `Provide a non-empty reason (≤ ${QUARANTINE_REASON_MAX} chars) describing why the record is permanently invalid.` };
  }
  if (typeof operator !== 'string' || operator.trim().length === 0 || operator.length > QUARANTINE_OPERATOR_MAX) {
    return { ok: false, reason: 'operator_required', nextAction: `Provide the operator identity (≤ ${QUARANTINE_OPERATOR_MAX} chars).` };
  }
  const opened = openStore(workspaceDir, args.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const outcome = db.transaction(() => {
      const rolloutRow = db.prepare('SELECT id FROM governance_rollouts WHERE host_kind = ? AND rollout_identity = ?').get(hostKind, rolloutIdentity);
      if (!isRecord(rolloutRow)) {
        return { ok: false, reason: 'rollout_not_found', nextAction: `No governed rollout '${rolloutIdentity}' for host '${hostKind}' in this workspace; check the identity (see \`pd codex ingest catch-up\` output).` };
      }
      const rolloutRowId = rowField(rolloutRow, 'id');
      const row = db.prepare('SELECT * FROM governance_observations WHERE id = ? AND rollout_row_id = ?').get(recordId, rolloutRowId);
      if (!isRecord(row)) {
        return { ok: false, reason: 'record_not_found', nextAction: `Record ${recordId} does not exist in rollout '${rolloutIdentity}' of this workspace; verify the id.` };
      }
      const retentionClassRaw = String(rowField(row, 'retention_class'));
      // rc-2: the DB column is untrusted — only known classes enter the typed
      // summary; anything else reads as 'expired' semantics for reporting but
      // still fails the quarantinable check below.
      const retentionClass: GovernanceRetentionClass = retentionClassRaw === 'operational' || retentionClassRaw === 'promoted'
        || retentionClassRaw === 'quarantined' || retentionClassRaw === 'rolled_back'
        ? retentionClassRaw
        : 'expired';
      const quarantinedAt = rowField(row, 'quarantined_at');
      const sourceOrder = typeof rowField(row, 'source_order') === 'number' ? (rowField(row, 'source_order') as number) : null;

      const neighborQuery = (direction: 'prev' | 'next'): number | 'none' => {
        if (sourceOrder === null) return 'none';
        const comparison = direction === 'prev' ? '<' : '>';
        const ordering = direction === 'prev' ? 'DESC' : 'ASC';
        const neighbor = db.prepare(`SELECT source_order FROM governance_observations
          WHERE rollout_row_id = ? AND source_order IS NOT NULL AND source_order ${comparison} ?
          ORDER BY source_order ${ordering} LIMIT 1`).get(rolloutRowId, sourceOrder);
        const value = isRecord(neighbor) ? rowField(neighbor, 'source_order') : undefined;
        return typeof value === 'number' ? value : 'none';
      };

      const summary: QuarantinedRecordSummary = {
        id: recordId,
        kind: String(rowField(row, 'kind')),
        logicalKey: String(rowField(row, 'logical_key')),
        observedAt: String(rowField(row, 'observed_at')),
        retentionClass,
        digest: observationDigest(row),
        gap: `prev=${neighborQuery('prev')};next=${neighborQuery('next')};record=${sourceOrder === null ? 'null' : sourceOrder}`,
      };

      if (typeof quarantinedAt === 'string' && quarantinedAt.length > 0) {
        // Already terminal: report the RECORDED audit digest/gap, not a
        // re-hash of the row (bodies were dropped at quarantine time, so a
        // fresh hash would silently differ from the audited one). dryRun
        // reflects THIS invocation's intent — a dry-run call reports
        // dryRun:true even on an already-quarantined row (review round 3).
        const recordedDigest = rowField(row, 'quarantine_digest');
        const recordedGap = rowField(row, 'quarantine_gap');
        return {
          ok: true, dryRun: !confirm, alreadyQuarantined: true,
          record: {
            ...summary,
            digest: typeof recordedDigest === 'string' && recordedDigest.length > 0 ? recordedDigest : summary.digest,
            gap: typeof recordedGap === 'string' && recordedGap.length > 0 ? recordedGap : summary.gap,
          },
        };
      }
      if (retentionClass === 'promoted') {
        return { ok: false, reason: 'record_is_promoted_evidence', nextAction: 'Promoted evidence is Owner-decided governance evidence; quarantine never touches it. Use the existing Owner governance cleanup commands if the evidence must be removed.' };
      }
      if (retentionClass !== 'operational') {
        return { ok: false, reason: `record_not_quarantinable:${retentionClass}`, nextAction: 'Only operational records can be quarantined; expired and rolled-back rows are already terminal.' };
      }
      if (!confirm) {
        return { ok: true, dryRun: true, alreadyQuarantined: false, record: summary };
      }
      const now = new Date().toISOString();
      db.prepare(`UPDATE governance_observations
        SET visible_text = NULL, sanitized_tool_facts_json = NULL, retention_class = 'quarantined',
            quarantined_at = ?, quarantine_reason = ?, quarantine_digest = ?, quarantine_operator = ?, quarantine_gap = ?
        WHERE id = ? AND retention_class = 'operational'`)
        .run(now, reason, summary.digest, operator, summary.gap, recordId);
      return { ok: true, dryRun: false, alreadyQuarantined: false, record: summary };
    })();
    return outcome as QuarantineGovernanceObservationResult;
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `governance_quarantine_failed:${detail}`, nextAction: 'inspect the workspace trajectory database and retry; the transaction rolled back, nothing was partially mutated' };
  } finally {
    close();
  }
}

// ─── Read-only surface stats (Slice D, SPEC rev 2 §15 health) ───────────────

export interface GovernanceObservationStats {
  readonly operational: number;
  readonly promoted: number;
  readonly quarantined: number;
  readonly terminalOther: number;
  /** Oldest operational observed_at + retention window — when the next row ages out. */
  readonly nextExpiryAt: string | null;
  readonly lastObservationAt: string | null;
}

export type ReadGovernanceObservationStatsResult =
  | { ok: true; stats: GovernanceObservationStats }
  | { ok: false; reason: string; nextAction: string };

/**
 * Bounded read-only counts for the §15 health surface. Unknown is reported
 * as a structured degradation — never silently as zero (§15: unknown is not
 * reported as healthy).
 */
export function readGovernanceObservationStats(args: { workspaceDir: string; databaseFactory?: ObservationDatabaseFactory }): ReadGovernanceObservationStatsResult {
  const opened = openStore(args.workspaceDir, args.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const counts = db.prepare(`SELECT
        SUM(CASE WHEN retention_class = 'operational' THEN 1 ELSE 0 END) AS operational,
        SUM(CASE WHEN retention_class = 'promoted' THEN 1 ELSE 0 END) AS promoted,
        SUM(CASE WHEN retention_class = 'quarantined' THEN 1 ELSE 0 END) AS quarantined,
        SUM(CASE WHEN retention_class IN ('expired', 'rolled_back') THEN 1 ELSE 0 END) AS terminal_other,
        MIN(CASE WHEN retention_class = 'operational' THEN observed_at END) AS oldest_operational,
        MAX(observed_at) AS last_observation
      FROM governance_observations`).get();
    if (!isRecord(counts)) {
      return { ok: false, reason: 'governance_stats_unavailable', nextAction: 'Inspect the workspace trajectory.db governance_observations table.' };
    }
    const numberOr = (value: unknown): number => (typeof value === 'number' ? value : 0);
    const stringOr = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
    const oldest = stringOr(own(counts, 'oldest_operational'));
    const nextExpiry = oldest !== null && !Number.isNaN(Date.parse(oldest))
      ? new Date(Date.parse(oldest) + GOVERNANCE_RETENTION_MAX_AGE_MS).toISOString()
      : null;
    return {
      ok: true,
      stats: {
        operational: numberOr(own(counts, 'operational')),
        promoted: numberOr(own(counts, 'promoted')),
        quarantined: numberOr(own(counts, 'quarantined')),
        terminalOther: numberOr(own(counts, 'terminal_other')),
        nextExpiryAt: nextExpiry,
        lastObservationAt: stringOr(own(counts, 'last_observation')),
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 160) : String(error);
    return { ok: false, reason: `governance_stats_failed:${detail}`, nextAction: 'Inspect the workspace trajectory.db; the health surface degraded without mutating anything.' };
  } finally {
    close();
  }
}

