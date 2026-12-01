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
 *   `convergeTrajectorySchemaVersion`, called by convergeTrajectorySchemaVersion and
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
export const TRAJECTORY_SCHEMA_VERSION = 3;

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


const TRAJECTORY_BASELINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS assistant_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, raw_text TEXT, sanitized_text TEXT NOT NULL, usage_json TEXT NOT NULL, empathy_signal_json TEXT NOT NULL, blob_ref TEXT, raw_excerpt TEXT, stop_reason TEXT, thinking_blocks_count INTEGER, created_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS correction_samples (sample_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, bad_assistant_turn_id INTEGER NOT NULL, user_correction_turn_id INTEGER NOT NULL, recovery_tool_span_json TEXT NOT NULL, diff_excerpt TEXT NOT NULL, principle_ids_json TEXT NOT NULL, quality_score REAL NOT NULL, review_status TEXT NOT NULL, export_mode TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS environment_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, capture_kind TEXT NOT NULL, host_kind TEXT, host_version TEXT, runtime_version TEXT, agent_config_digest TEXT, model_config_digest TEXT, repo_commit TEXT, workspace_state_digest TEXT, feature_flags_digest TEXT, capture_schema_version TEXT NOT NULL, captured_at TEXT NOT NULL, payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS exports_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, export_kind TEXT NOT NULL, mode TEXT NOT NULL, approved_only INTEGER NOT NULL, file_path TEXT NOT NULL, row_count INTEGER NOT NULL, created_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS gate_blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, tool_name TEXT NOT NULL, file_path TEXT, reason TEXT NOT NULL, created_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS ingest_checkpoint (source_key TEXT PRIMARY KEY, imported_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS pain_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT, severity TEXT, origin TEXT, confidence REAL, text TEXT, canonical_pain_id TEXT, runtime_task_id TEXT, host_kind TEXT, created_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS principle_events (id INTEGER PRIMARY KEY AUTOINCREMENT, principle_id TEXT, event_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS sample_reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, sample_id TEXT NOT NULL, review_status TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);\n\nCREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS signal_confirmations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_turn_rowid INTEGER NOT NULL UNIQUE, occurrence_id TEXT NOT NULL, excerpt TEXT NOT NULL, terms_json TEXT NOT NULL, suggested_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','rejected','abandoned')), attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, resolved_at TEXT, resolution TEXT, references_assistant_turn_id INTEGER, prior_assistant_turn_count INTEGER, assistant_turn_count_known INTEGER, recent_assistant_turns_json TEXT, snapshot_captured_at TEXT, context_version TEXT);\n\nCREATE TABLE IF NOT EXISTS task_outcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, task_id TEXT, outcome TEXT NOT NULL, summary TEXT, principle_ids_json TEXT NOT NULL, created_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS tool_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, error_message TEXT, params_json TEXT NOT NULL, result_preview TEXT, created_at TEXT NOT NULL, project_dir TEXT, host_kind TEXT, tool_use_id TEXT, turn_id TEXT);\n\nCREATE TABLE IF NOT EXISTS trust_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, previous_score REAL NOT NULL, new_score REAL NOT NULL, delta REAL NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL);\n\nCREATE TABLE IF NOT EXISTS user_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER NOT NULL DEFAULT 0, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL);\n\nCREATE INDEX IF NOT EXISTS idx_assistant_turns_created_at ON assistant_turns(created_at);\n\nCREATE INDEX IF NOT EXISTS idx_assistant_turns_provider_model ON assistant_turns(provider, model);\n\nCREATE INDEX IF NOT EXISTS idx_assistant_turns_session_id ON assistant_turns(session_id);\n\nCREATE INDEX IF NOT EXISTS idx_correction_samples_review_status ON correction_samples(review_status);\n\nCREATE UNIQUE INDEX IF NOT EXISTS idx_environment_snapshots_capture_identity ON environment_snapshots(session_id, host_kind, capture_kind);\n\nCREATE INDEX IF NOT EXISTS idx_environment_snapshots_session ON environment_snapshots(session_id);\n\nCREATE UNIQUE INDEX IF NOT EXISTS idx_pain_events_canonical_pain_id ON pain_events(canonical_pain_id) WHERE canonical_pain_id IS NOT NULL;\n\nCREATE INDEX IF NOT EXISTS idx_pain_events_session_id ON pain_events(session_id);\n\nCREATE INDEX IF NOT EXISTS idx_signal_confirmations_status ON signal_confirmations(status, attempts);\n\nCREATE INDEX IF NOT EXISTS idx_tool_calls_created_at ON tool_calls(created_at);\n\nCREATE INDEX IF NOT EXISTS idx_tool_calls_session_id ON tool_calls(session_id);\n\nCREATE INDEX IF NOT EXISTS idx_tool_calls_session_tool_use_id ON tool_calls(session_id, tool_use_id);\n\nCREATE INDEX IF NOT EXISTS idx_tool_calls_session_turn_id ON tool_calls(session_id, turn_id);\n\nCREATE INDEX IF NOT EXISTS idx_user_turns_session_id ON user_turns(session_id);
`;

const TRAJECTORY_BASELINE_VIEWS_SQL = `
CREATE VIEW IF NOT EXISTS v_error_clusters AS SELECT tool_name, COALESCE(error_type, 'unknown') AS error_type, COUNT(*) AS occurrences FROM tool_calls WHERE outcome = 'failure' GROUP BY tool_name, COALESCE(error_type, 'unknown') ORDER BY occurrences DESC;\n\nCREATE VIEW IF NOT EXISTS v_principle_effectiveness AS SELECT event_type, COUNT(*) AS total FROM principle_events GROUP BY event_type ORDER BY total DESC;\n\nCREATE VIEW IF NOT EXISTS v_sample_queue AS SELECT review_status, COUNT(*) AS total FROM correction_samples GROUP BY review_status;
`;

function tableExists(db: Database, name: string): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function normalizeSchemaSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').replace(/ IF NOT EXISTS/g, '').trim();
}

let expectedTrajectoryBaselineSql: Map<string, string> | null = null;
let expectedTrajectoryBaselineViewSql: Map<string, string> | null = null;

function parseBaselineObjects(sqlText: string): Map<string, string> {
  const objects = new Map<string, string>();
  for (const chunk of sqlText.split(/(?=^CREATE )/m)) {
    const statement = chunk.trim().replace(/;\s*$/, '');
    const match = /^CREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX|TRIGGER|VIEW)\s+IF NOT EXISTS\s+([A-Za-z0-9_]+)/i.exec(statement);
    if (!match) continue;
    const [, objectTypeRaw, objectName] = match;
    const objectType = objectTypeRaw?.toLowerCase();
    if (!objectType || !objectName) continue;
    objects.set(`${objectType}:${objectName}`, normalizeSchemaSql(statement));
  }
  return objects;
}

function getExpectedTrajectoryBaselineSql(): Map<string, string> {
  if (expectedTrajectoryBaselineSql) return expectedTrajectoryBaselineSql;
  expectedTrajectoryBaselineSql = parseBaselineObjects(TRAJECTORY_BASELINE_SCHEMA_SQL);
  return expectedTrajectoryBaselineSql;
}

function getExpectedTrajectoryBaselineViewSql(): Map<string, string> {
  if (expectedTrajectoryBaselineViewSql) return expectedTrajectoryBaselineViewSql;
  expectedTrajectoryBaselineViewSql = parseBaselineObjects(TRAJECTORY_BASELINE_VIEWS_SQL);
  return expectedTrajectoryBaselineViewSql;
}

function validateExpectedSchemaObjects(
  db: Database,
  expectedObjects: Map<string, string>,
  opts: { missingAllowed?: boolean } = {},
): string | null {
  const rows = db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
    .all() as { type: string; name: string; sql: string }[];
  const actual = new Map(rows.map((row) => [`${row.type}:${row.name}`, normalizeSchemaSql(row.sql)]));
  for (const [key, expectedSql] of expectedObjects) {
    const actualSql = actual.get(key);
    if (actualSql === undefined) {
      if (opts.missingAllowed === true) continue;
      return `${key} missing from baseline DDL`;
    }
    if (actualSql !== expectedSql) return `${key} drifted from baseline DDL`;
  }
  return null;
}

function validateTrajectoryBaselineObjects(db: Database): string | null {
  return validateExpectedSchemaObjects(db, getExpectedTrajectoryBaselineSql());
}

function validateTrajectoryBaselineViews(db: Database, opts: { missingAllowed?: boolean } = {}): string | null {
  return validateExpectedSchemaObjects(db, getExpectedTrajectoryBaselineViewSql(), opts);
}

function trajectorySchemaVersionError(version: unknown): Error {
  return new Error(
    `trajectory schema baseline incompatible: reason=schema_version_incompatible found=${String(version ?? 'unversioned')} required=${TRAJECTORY_SCHEMA_VERSION}; nextAction=prefer initializing another workspace. If in-place rebuild is unavoidable, stop every host and database writer, create and verify a consistent backup, archive trajectory.db together with trajectory.db-wal and trajectory.db-shm when present, then run pd runtime init --confirm --workspace <dir>; init refuses to overwrite or repair an incompatible existing database`,
  );
}

function readTrajectorySchemaVersion(db: Database): unknown {
  if (!tableExists(db, 'schema_version')) return null;
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: unknown } | undefined;
  return row?.version ?? null;
}

/** Validate or establish the single Clean-Slate trajectory baseline. Old versioned databases fail closed. */
export function convergeTrajectorySchemaVersion(db: Database): void {
  if (!tableExists(db, 'schema_version')) {
    throw trajectorySchemaVersionError(null);
  }
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: unknown } | undefined;
  if (row === undefined) {
    throw trajectorySchemaVersionError('schema_version row missing');
  }
  if (row.version !== TRAJECTORY_SCHEMA_VERSION) {
    throw trajectorySchemaVersionError(row.version);
  }
  const driftedObject = validateTrajectoryBaselineObjects(db);
  if (driftedObject !== null) {
    throw trajectorySchemaVersionError(`${row.version} (drifted object: ${driftedObject})`);
  }
}

export function applyTrajectorySchemaBase(
  db: Database,
  opts: { views?: boolean } = {},
): { tables: string[]; warnings: string[] } {
  const hasVersionTable = tableExists(db, 'schema_version');
  if (hasVersionTable) {
    const version = readTrajectorySchemaVersion(db);
    if (version !== null && version !== TRAJECTORY_SCHEMA_VERSION) throw trajectorySchemaVersionError(version);
  } else {
    const userTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
    if (userTable !== undefined) throw trajectorySchemaVersionError(null);
  }
  if (hasVersionTable) {
    // Existing databases are never repaired or completed implicitly. Validate
    // the complete baseline before any DDL can run; a same-version drifted DB
    // must remain byte-for-byte untouched when it is rejected.
    convergeTrajectorySchemaVersion(db);
    if (opts.views === true) {
      // Profile B is an explicit initialization profile. Missing additive
      // analytics views may be installed only after the authoritative base
      // schema has been proven intact; a mismatched existing view is drift and
      // is never overwritten or silently left behind.
      const existingViewDrift = validateTrajectoryBaselineViews(db, { missingAllowed: true });
      if (existingViewDrift !== null) throw trajectorySchemaVersionError(`${TRAJECTORY_SCHEMA_VERSION} (drifted object: ${existingViewDrift})`);
      db.exec(TRAJECTORY_BASELINE_VIEWS_SQL);
      const viewError = validateTrajectoryBaselineViews(db);
      if (viewError !== null) throw trajectorySchemaVersionError(`${TRAJECTORY_SCHEMA_VERSION} (drifted object: ${viewError})`);
    }
    return { tables: [...TRAJECTORY_TABLES], warnings: [] };
  }
  // Only an otherwise empty database may be initialized through this explicit
  // schema-application path. Runtime readers/writers must not reach this branch
  // for a pre-existing partial or drifted database.
  db.exec(TRAJECTORY_BASELINE_SCHEMA_SQL);
  if (opts.views === true) db.exec(TRAJECTORY_BASELINE_VIEWS_SQL);
  db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(TRAJECTORY_SCHEMA_VERSION);
  convergeTrajectorySchemaVersion(db);
  if (opts.views === true) {
    const viewError = validateTrajectoryBaselineViews(db);
    if (viewError !== null) throw trajectorySchemaVersionError(`${TRAJECTORY_SCHEMA_VERSION} (drifted object: ${viewError})`);
  }
  return { tables: [...TRAJECTORY_TABLES], warnings: [] };
}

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
