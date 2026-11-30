/**
 * Canonical trajectory.db schema definition (PRI-774; SPEC:
 * docs/archive/specs/trajectory-data-plane-single-truth.md).
 *
 * Single source of truth for the schema applied by BOTH build paths:
 * - openclaw-plugin applyTrajectorySchema() → Profile B/C (views: true)
 * - principles-core ensureTrajectorySchema() → Profile A (views: false,
 *   pain-record path)
 *
 * Ownership:
 * - owns: CREATE TABLE/INDEX/VIEW statements, column-migration blocks, the
 *   evolution_tasks column backfill, TRAJECTORY_SCHEMA_VERSION and
 *   TRAJECTORY_TABLES declarations.
 * - owns (PRI-1135): the single version-row writer
 *   `convergeTrajectorySchemaVersion`, called by migrateLegacyGfiSchema and
 *   directly by both plugin lifecycle entry points. The plugin no longer
 *   duplicates the INSERT/UPDATE logic.
 * - owns: TRAJECTORY_REQUIRED_COLUMNS, the one declaration of the columns a
 *   raw host-runtime open path requires before writing.
 * - does NOT own: path resolution, directory creation, connection lifecycle,
 *   WAL/pragmas, v_daily_metrics (plugin migrateSchema), governance_* tables
 *   (host-runtime stores).
 *
 * Zero pathways are abolished: both paths keep their exact pre-PRI-774
 * behavior; only the definition-text copies converge (SPEC v3, Owner-approved).
 */
import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';

export interface TrajectorySchemaApplyOptions {
  /**
   * Profile B (runtime-init): also create the three analytics views.
   * Default false (Profile A, core pain-record path — views are
   * plugin-read conveniences).
   */
  views?: boolean;
}

export interface TrajectorySchemaApplyResult {
  tables: string[];
  warnings: string[];
}

/** trajectory.db schema version. Row writes stay with the two existing owner entry points. */
export const TRAJECTORY_SCHEMA_VERSION = 2;

/** Fresh-schema table list, in creation order (single derived source). */
export const TRAJECTORY_TABLES = [
  'schema_version',
  'ingest_checkpoint',
  'sessions',
  'assistant_turns',
  'user_turns',
  'tool_calls',
  'pain_events',
  'gate_blocks',
  'trust_changes',
  'principle_events',
  'task_outcomes',
  'correction_samples',
  'sample_reviews',
  'signal_confirmations',
  'environment_snapshots',
  'exports_audit',
] as const;

/**
 * PRI-1104 / PRI-1135: the ONE canonical declaration of the columns a
 * trajectory.db must carry before the raw host-runtime open paths treat it as
 * writable. This used to be a hand-maintained second copy named
 * REQUIRED_COLUMNS in host-runtime/production-pain-evidence.ts.
 *
 * It lives with the DDL owner so the next schema evolution changes one place.
 * trajectory-schema.test.ts derives the actual columns from a real database
 * via PRAGMA and asserts every column listed here still exists with the listed
 * type. The assertion is intentionally list ⊆ DDL, not equality: a stricter
 * bidirectional check would have to whitelist columns the gate deliberately
 * does not model (e.g. tool_calls.host_kind). The fail-closed direction — a
 * column that disappears from the DDL — is covered by the prepared-statement
 * probe in host-runtime `hasProductionPainSchema`, which throws on any missing
 * column, so shrinking this list can only lose type checking, never silently
 * open the gate.
 *
 * Frozen at runtime: consumers import the same object from another package, so
 * a mutation here would rewrite the gate's "single truth" in place.
 */
export const TRAJECTORY_REQUIRED_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  sessions: { session_id: 'TEXT', started_at: 'TEXT', updated_at: 'TEXT' },
  tool_calls: { session_id: 'TEXT', tool_name: 'TEXT', outcome: 'TEXT', duration_ms: 'INTEGER', exit_code: 'INTEGER', error_type: 'TEXT', error_message: 'TEXT', params_json: 'TEXT', result_preview: 'TEXT', created_at: 'TEXT', project_dir: 'TEXT' },
  pain_events: { session_id: 'TEXT', source: 'TEXT', score: 'REAL', reason: 'TEXT', severity: 'TEXT', origin: 'TEXT', confidence: 'REAL', text: 'TEXT', canonical_pain_id: 'TEXT', runtime_task_id: 'TEXT', host_kind: 'TEXT', created_at: 'TEXT' },
};
for (const table of Object.values(TRAJECTORY_REQUIRED_COLUMNS)) Object.freeze(table);
Object.freeze(TRAJECTORY_REQUIRED_COLUMNS);

/**
 * SQLite's only signal for "column already exists" is the error message text
 * (there is no IF NOT EXISTS for ADD COLUMN); unexpected errors must rethrow.
 */
function isDuplicateColumnError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes('duplicate column name') || message.includes('no column named')
  );
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name);
  return row !== undefined;
}

/**
 * Bring an existing schema_version row up to TRAJECTORY_SCHEMA_VERSION.
 * No-op on a v2 database (version already current) and on databases that do
 * not have the table yet. A v1 row is upgraded in place.
 */
export function convergeTrajectorySchemaVersion(db: Database): void {
  if (!tableExists(db, 'schema_version')) return;
  const row = db
    .prepare('SELECT version FROM schema_version LIMIT 1')
    .get() as { version?: unknown } | undefined;
  if (row === undefined) {
    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(
      TRAJECTORY_SCHEMA_VERSION,
    );
    return;
  }
  if (row.version !== TRAJECTORY_SCHEMA_VERSION) {
    db.prepare('UPDATE schema_version SET version = ?').run(TRAJECTORY_SCHEMA_VERSION);
  }
}

/**
 * GFI-COMPLETE-REMOVAL-001: drop the retired GFI columns, terminalize the
 * pending empathy confirmations that the retired correction collector created,
 * and converge the schema_version row.
 *
 * Idempotent; safe on fresh databases. Called from applyTrajectorySchemaBase
 * and explicitly by the host-runtime raw-DB open chains
 * (production-pain-evidence.ts, governance-signal-admission.ts), which
 * historically opened trajectory.db without applying the base schema.
 *
 * The version-row convergence belongs here because those raw open chains never
 * go through TrajectoryDatabase.initSchema / initTrajectorySchema, so without
 * it a migrated v1 database would keep claiming version 1 while its physical
 * schema is v2 (the review finding "migration does not sync schema_version").
 * It only touches an existing schema_version table; creating that table stays
 * with the normal entry points.
 */
export function migrateLegacyGfiSchema(db: Database): void {
  if (tableExists(db, 'tool_calls')) {
    for (const column of ['gfi_before', 'gfi_after'] as const) {
      const exists = db
        .prepare("SELECT name FROM pragma_table_info('tool_calls') WHERE name = ?")
        .get(column);
      if (exists !== undefined) {
        db.exec(`ALTER TABLE tool_calls DROP COLUMN ${column}`);
      }
    }
  }

  if (tableExists(db, 'signal_confirmations')) {
    db
      .prepare(
        "UPDATE signal_confirmations SET status = 'abandoned', resolved_at = ?, resolution = ? WHERE status = 'pending' AND suggested_type = 'empathy'",
      )
      .run(new Date().toISOString(), 'gfi_removal');
  }

  convergeTrajectorySchemaVersion(db);
}

export function applyTrajectorySchemaBase(
  db: Database,
  opts: { views?: boolean } = {},
): { tables: string[]; warnings: string[] } {
  const warnings: string[] = [];
  const tables = [...TRAJECTORY_TABLES];

  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS ingest_checkpoint (source_key TEXT PRIMARY KEY, imported_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS assistant_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, raw_text TEXT, sanitized_text TEXT NOT NULL, usage_json TEXT NOT NULL, empathy_signal_json TEXT NOT NULL, blob_ref TEXT, raw_excerpt TEXT, stop_reason TEXT, thinking_blocks_count INTEGER, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS user_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER NOT NULL DEFAULT 0, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, error_message TEXT, params_json TEXT NOT NULL, result_preview TEXT, created_at TEXT NOT NULL, project_dir TEXT, host_kind TEXT)');
  db.exec('CREATE TABLE IF NOT EXISTS pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT, severity TEXT, origin TEXT, confidence REAL, text TEXT, canonical_pain_id TEXT, runtime_task_id TEXT, host_kind TEXT, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS gate_blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, tool_name TEXT NOT NULL, file_path TEXT, reason TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS trust_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, previous_score REAL NOT NULL, new_score REAL NOT NULL, delta REAL NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS principle_events (id INTEGER PRIMARY KEY AUTOINCREMENT, principle_id TEXT, event_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS task_outcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, task_id TEXT, outcome TEXT NOT NULL, summary TEXT, principle_ids_json TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS correction_samples (sample_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, bad_assistant_turn_id INTEGER NOT NULL, user_correction_turn_id INTEGER NOT NULL, recovery_tool_span_json TEXT NOT NULL, diff_excerpt TEXT NOT NULL, principle_ids_json TEXT NOT NULL, quality_score REAL NOT NULL, review_status TEXT NOT NULL, export_mode TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS sample_reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, sample_id TEXT NOT NULL, review_status TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS signal_confirmations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_turn_rowid INTEGER NOT NULL UNIQUE, occurrence_id TEXT NOT NULL, excerpt TEXT NOT NULL, terms_json TEXT NOT NULL, suggested_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'pending\' CHECK (status IN (\'pending\',\'confirmed\',\'rejected\',\'abandoned\')), attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, resolved_at TEXT, resolution TEXT, references_assistant_turn_id INTEGER, prior_assistant_turn_count INTEGER, assistant_turn_count_known INTEGER, recent_assistant_turns_json TEXT, snapshot_captured_at TEXT, context_version TEXT)');
  db.exec('CREATE TABLE IF NOT EXISTS exports_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, export_kind TEXT NOT NULL, mode TEXT NOT NULL, approved_only INTEGER NOT NULL, file_path TEXT NOT NULL, row_count INTEGER NOT NULL, created_at TEXT NOT NULL)');

  // Migration: Add text column to pain_events if it doesn't exist (MEM-01).
  try {
    db.exec('ALTER TABLE pain_events ADD COLUMN text TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }

  // PRI-406: canonical_pain_id + runtime_task_id columns.
  try {
    db.exec('ALTER TABLE pain_events ADD COLUMN canonical_pain_id TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }
  try {
    db.exec('ALTER TABLE pain_events ADD COLUMN runtime_task_id TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }

  // PRI-640: host attribution — observability metadata only, orthogonal to
  // `origin` (evidence semantics) and excluded from canonical pain identity.
  try {
    db.exec('ALTER TABLE pain_events ADD COLUMN host_kind TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }

  // Trajectory enhancement: stop_reason / thinking_blocks_count / result_preview.
  try {
    db.exec('ALTER TABLE assistant_turns ADD COLUMN stop_reason TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }
  try {
    db.exec('ALTER TABLE assistant_turns ADD COLUMN thinking_blocks_count INTEGER');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }
  try {
    db.exec('ALTER TABLE tool_calls ADD COLUMN result_preview TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }

  // SPEC-CODEX-PAIN-CLOSURE-001 CR-01: host tool-call id — the join key the
  // consent-gated transcript-facts upgrade uses to give text-only live
  // PostToolUse observations their verified final outcome.
  try {
    db.exec('ALTER TABLE tool_calls ADD COLUMN tool_use_id TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tool_calls_session_tool_use_id ON tool_calls(session_id, tool_use_id)');

  // PRI-1015: project identity for Codex V2 history. Historical rows remain
  // NULL and are never assigned a cwd retroactively.
  try {
    db.exec('ALTER TABLE tool_calls ADD COLUMN project_dir TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }

  // SPEC-RULECODE-HOST-PROMOTION-001 R2: producer host attribution. Every
  // host's tool_calls writer stamps its host_kind; readers that need proven
  // attribution (the WorkBuddy rule-context provider) refuse unstamped legacy
  // rows instead of guessing. Historical rows stay NULL by construction.
  try {
    db.exec('ALTER TABLE tool_calls ADD COLUMN host_kind TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }

  // PD Phase 1.5 (SPEC §R9): host-assigned turn identity for tool calls. The
  // value is the host's own turn identifier — the SAME value the host writes
  // into assistant_turns.run_id — so Turn→ToolCall becomes an exact join
  // instead of a timestamp-window approximation. Written only when the host
  // adapter actually provides one (decoders never synthesize one); historical
  // rows stay NULL and are NEVER backfilled by proximity guessing.
  try {
    db.exec('ALTER TABLE tool_calls ADD COLUMN turn_id TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tool_calls_session_turn_id ON tool_calls(session_id, turn_id)');

  // SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §6.3: immutable detection
  // snapshot for the Stage-2 batch confirmation path. Legacy rows stay NULL
  // (UNKNOWN, never 0) so consumers degrade conservatively.
  for (const column of [
    'references_assistant_turn_id INTEGER',
    'prior_assistant_turn_count INTEGER',
    'assistant_turn_count_known INTEGER',
    'recent_assistant_turns_json TEXT',
    'snapshot_captured_at TEXT',
    'context_version TEXT',
  ]) {
    try {
      db.exec(`ALTER TABLE signal_confirmations ADD COLUMN ${column}`);
    } catch (err: unknown) {
      if (!isDuplicateColumnError(err)) throw err;
    }
  }

  // PRI-406: Partial unique index on canonical_pain_id (non-null only) for dedup.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_pain_events_canonical_pain_id ON pain_events(canonical_pain_id) WHERE canonical_pain_id IS NOT NULL');

  // PRI-770/773: evolution_tasks historical column backfill — only when the
  // legacy table exists (old workspaces); fresh workspaces never create it.
  if (tableExists(db, 'evolution_tasks')) {
    try {
      db.exec('ALTER TABLE evolution_tasks ADD COLUMN task_kind TEXT');
    } catch (err: unknown) {
      if (!isDuplicateColumnError(err)) throw err;
    }
    try {
      db.exec('ALTER TABLE evolution_tasks ADD COLUMN priority TEXT');
    } catch (err: unknown) {
      if (!isDuplicateColumnError(err)) throw err;
    }
    try {
      db.exec('ALTER TABLE evolution_tasks ADD COLUMN retry_count INTEGER');
    } catch (err: unknown) {
      if (!isDuplicateColumnError(err)) throw err;
    }
    try {
      db.exec('ALTER TABLE evolution_tasks ADD COLUMN max_retries INTEGER');
    } catch (err: unknown) {
      if (!isDuplicateColumnError(err)) throw err;
    }
    try {
      db.exec('ALTER TABLE evolution_tasks ADD COLUMN last_error TEXT');
    } catch (err: unknown) {
      if (!isDuplicateColumnError(err)) throw err;
    }
    try {
      db.exec('ALTER TABLE evolution_tasks ADD COLUMN result_ref TEXT');
    } catch (err: unknown) {
      if (!isDuplicateColumnError(err)) throw err;
    }
  }

  // GFI-COMPLETE-REMOVAL-001: retire legacy GFI columns/rows (idempotent).
  migrateLegacyGfiSchema(db);

  // PD Phase 1.5 (SPEC §R10): forward environment evidence for future
  // BEHAVIOR_BRANCH research. One immutable row per capture, keyed to the
  // session, carrying the minimal non-secret environment facts (host/runtime
  // versions, config digests, repo commit) — attached to the trajectory store
  // the research paths already read, never a second evidence system.
  // Producers write only allow-listed fields; secrets are excluded at capture
  // time, not redacted after the fact.
  db.exec('CREATE TABLE IF NOT EXISTS environment_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, capture_kind TEXT NOT NULL, host_kind TEXT, host_version TEXT, runtime_version TEXT, agent_config_digest TEXT, model_config_digest TEXT, repo_commit TEXT, workspace_state_digest TEXT, feature_flags_digest TEXT, capture_schema_version TEXT NOT NULL, captured_at TEXT NOT NULL, payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_environment_snapshots_session ON environment_snapshots(session_id)');
  // PD Phase 1.5 (review round 2): DB-enforced capture idempotency. Each host
  // hook dispatch constructs a FRESH handler process, so an in-process
  // dedup set cannot see across dispatches — the DATABASE must guarantee
  // one capture per (session, host, capture kind). NULL session rows never
  // collide (SQLite NULL≠NULL in unique indexes), which is acceptable: an
  // unbound capture has no session to be duplicated against.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_environment_snapshots_capture_identity ON environment_snapshots(session_id, host_kind, capture_kind)');

  // Secondary indexes (creation order preserved from the pre-convergence copy).
  db.exec('CREATE INDEX IF NOT EXISTS idx_assistant_turns_session_id ON assistant_turns(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_assistant_turns_created_at ON assistant_turns(created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_assistant_turns_provider_model ON assistant_turns(provider, model)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_user_turns_session_id ON user_turns(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tool_calls_session_id ON tool_calls(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tool_calls_created_at ON tool_calls(created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_pain_events_session_id ON pain_events(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_correction_samples_review_status ON correction_samples(review_status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_signal_confirmations_status ON signal_confirmations(status, attempts)');

  // Profile B views (runtime-init only; intentional asymmetry vs Profile A).
  if (opts.views === true) {
    db.exec("CREATE VIEW IF NOT EXISTS v_error_clusters AS SELECT tool_name, COALESCE(error_type, 'unknown') AS error_type, COUNT(*) AS occurrences FROM tool_calls WHERE outcome = 'failure' GROUP BY tool_name, COALESCE(error_type, 'unknown') ORDER BY occurrences DESC");
    db.exec('CREATE VIEW IF NOT EXISTS v_principle_effectiveness AS SELECT event_type, COUNT(*) AS total FROM principle_events GROUP BY event_type ORDER BY total DESC');
    db.exec('CREATE VIEW IF NOT EXISTS v_sample_queue AS SELECT review_status, COUNT(*) AS total FROM correction_samples GROUP BY review_status');
  }

  return { tables, warnings };
}

/**
 * PD Phase 1.5 (SPEC §R10): forward environment evidence. One immutable row
 * per capture bound to the trajectory session it describes. The payload is
 * an ALLOW-LISTED flat map of string|null facts — secrets are excluded by
 * construction (the writer refuses non-allow-listed keys), not redacted
 * after the fact (SPEC §R10: "敏感值应排除或脱敏，而不是先采集后依赖报告脱敏").
 *
 * `captureSchemaVersion` pins the field vocabulary so a future reader knows
 * which contract a row was written under; `payloadSha256` binds the row to
 * its exact content (integrity, like every other evidence artifact).
 *
 * Deliberately module-internal (export-surface admission discipline): the
 * only cross-package consumer (host-runtime) names it structurally via
 * `typeof recordEnvironmentSnapshot`; exporting an unused named type would
 * widen the surface for nothing.
 */
interface TrajectoryEnvironmentSnapshotInput {
  sessionId: string | null;
  captureKind: string;
  hostKind?: string | null;
  hostVersion?: string | null;
  runtimeVersion?: string | null;
  agentConfigDigest?: string | null;
  modelConfigDigest?: string | null;
  repoCommit?: string | null;
  workspaceStateDigest?: string | null;
  featureFlagsDigest?: string | null;
  captureSchemaVersion: string;
  capturedAt: string;
  payload: Record<string, string | null>;
}

const ENVIRONMENT_SNAPSHOT_PAYLOAD_KEYS = [
  'hostKind',
  'hostVersion',
  'runtimeVersion',
  'agentConfigDigest',
  'modelConfigDigest',
  'repoCommit',
  'workspaceStateDigest',
  'featureFlagsDigest',
] as const;

export function recordEnvironmentSnapshot(db: Database, input: TrajectoryEnvironmentSnapshotInput): number {
  if (typeof input.captureKind !== 'string' || input.captureKind.trim().length === 0) {
    throw new Error('recordEnvironmentSnapshot: captureKind must be a non-empty string');
  }
  if (typeof input.captureSchemaVersion !== 'string' || input.captureSchemaVersion.trim().length === 0) {
    throw new Error('recordEnvironmentSnapshot: captureSchemaVersion must be a non-empty string');
  }
  if (typeof input.capturedAt !== 'string' || Number.isNaN(Date.parse(input.capturedAt))) {
    throw new Error('recordEnvironmentSnapshot: capturedAt must be an ISO timestamp');
  }
  // The payload is flattened from the allow-listed top-level fields — a
  // caller cannot smuggle arbitrary (potentially secret-bearing) keys past
  // the allow-list because only these keys are serialized. The allow-list
  // keys are exactly the optional top-level interface fields, so the lookup
  // is a guarded property read (rc-2: no `as` re-typing).
  // Review round 2 (rc-9): ONLY undefined/null mean "unknown" — any other
  // non-string value (a number where a digest belongs) is a capture CONTRACT
  // violation and fails loud here, so the caller's degradation warning
  // reports a real capture failure instead of silently recording NULL.
  const payload: Record<string, string | null> = {};
  for (const key of ENVIRONMENT_SNAPSHOT_PAYLOAD_KEYS) {
    const fromPayload = input.payload[key];
    if (fromPayload !== undefined) {
      payload[key] = fromPayload;
      continue;
    }
    const fromInput: unknown = Object.hasOwn(input, key) ? Object.getOwnPropertyDescriptor(input, key)?.value : undefined;
    if (fromInput !== undefined && fromInput !== null && typeof fromInput !== 'string') {
      throw new Error(`recordEnvironmentSnapshot: payload.${key} must be a string or null`);
    }
    payload[key] = fromInput ?? null;
  }
  for (const [key, value] of Object.entries(payload)) {
    if (value !== null && typeof value !== 'string') {
      throw new Error(`recordEnvironmentSnapshot: payload.${key} must be a string or null`);
    }
  }
  const payloadJson = JSON.stringify(payload);
  const payloadSha256 = createHash('sha256').update(payloadJson, 'utf8').digest('hex');
  // Review round 2: capture idempotency is enforced by the DATABASE (the
  // unique capture-identity index above) plus this same-transaction probe —
  // a second handler process for the same session/host/kind sees the first
  // capture's row here and skips instead of duplicating. Returns 0 when the
  // capture already exists (a valid idempotent no-op, never an error).
  const existing = db.prepare(
    'SELECT id FROM environment_snapshots WHERE session_id IS ? AND host_kind IS ? AND capture_kind = ?',
  ).get(input.sessionId, payload.hostKind, input.captureKind);
  if (existing !== undefined) {
    return 0;
  }
  const result = db.prepare(
    'INSERT INTO environment_snapshots (session_id, capture_kind, host_kind, host_version, runtime_version, agent_config_digest, model_config_digest, repo_commit, workspace_state_digest, feature_flags_digest, capture_schema_version, captured_at, payload_json, payload_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    input.sessionId,
    input.captureKind,
    payload.hostKind,
    payload.hostVersion,
    payload.runtimeVersion,
    payload.agentConfigDigest,
    payload.modelConfigDigest,
    payload.repoCommit,
    payload.workspaceStateDigest,
    payload.featureFlagsDigest,
    input.captureSchemaVersion,
    input.capturedAt,
    payloadJson,
    payloadSha256,
  );
  return Number(result.changes);
}

/**
 * PD Phase 1.5 (review round 2 — single migration authority): the ONE
 * forward-evidence schema ensure, owned here with the DDL itself. Raw
 * trajectory.db open paths that do not run applyTrajectorySchemaBase call
 * this instead of re-declaring the migrations locally (the previous
 * three-copy shape: host-runtime ensures ×2 + a plugin writer guard). All
 * statements are additive and idempotent; legacy rows keep NULL turn_id and
 * are never backfilled.
 */
export function ensureForwardEvidenceSchema(db: Database): void {
  try {
    db.exec('ALTER TABLE tool_calls ADD COLUMN turn_id TEXT');
  } catch (err: unknown) {
    if (!isDuplicateColumnError(err)) throw err;
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tool_calls_session_turn_id ON tool_calls(session_id, turn_id)');
  db.exec('CREATE TABLE IF NOT EXISTS environment_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, capture_kind TEXT NOT NULL, host_kind TEXT, host_version TEXT, runtime_version TEXT, agent_config_digest TEXT, model_config_digest TEXT, repo_commit TEXT, workspace_state_digest TEXT, feature_flags_digest TEXT, capture_schema_version TEXT NOT NULL, captured_at TEXT NOT NULL, payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_environment_snapshots_session ON environment_snapshots(session_id)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_environment_snapshots_capture_identity ON environment_snapshots(session_id, host_kind, capture_kind)');
}
