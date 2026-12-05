 
 
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { withLock } from '../utils/file-lock.js';
import { atomicWriteFileSync } from '../utils/io.js';
import { resolvePdPath } from './paths.js';
import { SampleNotFoundError } from '../config/index.js';
import { applyTrajectorySchemaBase, convergeTrajectorySchemaVersion } from '@principles/core/runtime/trajectory-schema';
import { claimFirstWriterProvenance, invalidateSessionNoPainLabelsAfterPain } from '@principles/core/runtime/forward-evidence';
import { forwardObservationScopeAuthorized } from '@principles/core/runtime/forward-observation-scope';
import { guardWorkspaceLeak } from '@principles/core/runtime/store/workspace-leak-guard';
import type {
  CorrectionSampleReviewStatus,
  CorrectionExportMode,
  SignalConfirmationInput,
  SignalConfirmationRow,
  SignalConfirmationStatus,
  TrajectoryDataStats,
  TrajectoryAssistantTurnInput,
  TrajectoryUserTurnInput,
  TrajectoryToolCallInput,
  TrajectoryPainEventInput,
  TrajectoryGateBlockInput,
  DailyMetricRow,
  TrajectoryTrustChangeInput,
  TrajectoryPrincipleEventInput,
  TrajectoryTaskOutcomeInput,
  TrajectorySessionInput,
  TaskKind,
  TaskPriority,
  AssistantTurnRecord,
  CorrectionSampleRecord,
  TrajectoryExportResult,
  TrajectoryDatabaseOptions,
  RuleHostContextRow,
  RuleHostContextResult,
  RuleHostEvidenceRow,
} from './trajectory-types.js';

export type {
  CorrectionSampleReviewStatus,
  CorrectionExportMode,
  TrajectoryDataStats,
  TrajectoryAssistantTurnInput,
  TrajectoryUserTurnInput,
  TrajectoryToolCallInput,
  TrajectoryPainEventInput,
  TrajectoryGateBlockInput,
  DailyMetricRow,
  TrajectoryTrustChangeInput,
  TrajectoryPrincipleEventInput,
  TrajectoryTaskOutcomeInput,
  TrajectorySessionInput,
  TaskKind,
  TaskPriority,
  EvolutionTaskInput,
  EvolutionEventInput,
  AssistantTurnRecord,
  CorrectionSampleRecord,
  TrajectoryExportResult,
  TrajectoryDatabaseOptions,
  RuleHostContextRow,
  RuleHostContextResult,
  RuleHostEvidenceRow,
} from './trajectory-types.js';

/**
 * Trajectory database stores HISTORICAL and ANALYTICS data.
 *
 * PURPOSE: Track task outcomes, trust changes, and evolution progress over time.
 * USAGE: Insights, trends, and Phase 3 supporting evidence (where explicitly allowed).
 * NOT FOR: Control decisions, Phase 3 eligibility, or real-time operations.
 *
 * Runtime truth comes from: queue state, workspace trust scorecard, active sessions
 */

const DEFAULT_INLINE_THRESHOLD = 16 * 1024;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_ORPHAN_BLOB_GRACE_DAYS = 7;

/** SPEC-PD-TR-001 §5.1(b): orphan-blob pruning is throttled to once per 24 h. */
const ORPHAN_BLOB_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const ORPHAN_BLOB_PRUNE_MARKER = 'trajectory-blob-prune.json';

/**
 * Process-wide: did THIS process ever externalize a turn body into a blob?
 *
 * Pruning is only meaningful after this process produced blob files, and the
 * constructor is the only cheap scheduling point. A per-instance flag would
 * always be false at construction time, making the prune unreachable.
 */
let blobWrittenInProcess = false;

/**
 * Type guard: narrows a raw better-sqlite3 row to a typed pain_event row
 * without `as` casts (rc-2-no-as-bypass, ERR-001).
 *
 * Used by getPainEventByCanonicalId. Validates only the fields we read; the
 * caller still calls String()/Number() on values whose types SQLite may
 * widen (e.g. text → string, real → number).
 */
interface PainEventRow {
  id: number;
  session_id: string;
  source: unknown;
  score: unknown;
  reason: unknown;
  severity: unknown;
  origin: unknown;
  confidence: unknown;
  text: unknown;
  canonical_pain_id: unknown;
  runtime_task_id: unknown;
  created_at: unknown;
}

/**
 * Pure structural narrowing from `unknown` to `Record<string, unknown>` with
 * no `as` cast (ERR-001 / rc-2). The returned type allows indexed access in
 * subsequent code without further casts.
 */
function isStringRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPainEventRow(value: unknown): value is PainEventRow {
  if (!isStringRecord(value)) return false;
  if (typeof value.id !== 'number') return false;
  if (typeof value.session_id !== 'string') return false;
  // The remaining fields are accessed via String()/Number() which tolerate any
  // primitive; presence check only (rc-5: Object.hasOwn over `in`).
  return (
    Object.hasOwn(value, 'source')
    && Object.hasOwn(value, 'score')
    && Object.hasOwn(value, 'reason')
    && Object.hasOwn(value, 'severity')
    && Object.hasOwn(value, 'origin')
    && Object.hasOwn(value, 'confidence')
    && Object.hasOwn(value, 'text')
    && Object.hasOwn(value, 'canonical_pain_id')
    && Object.hasOwn(value, 'runtime_task_id')
    && Object.hasOwn(value, 'created_at')
  );
}

/**
 * Apply the trajectory.db schema to an open Database handle (PRI-774).
 *
 * Delegates to the canonical schema module (`applyTrajectorySchemaBase`,
 * Profile B: base + the three runtime-init views). Profile C extras
 * (v_daily_metrics) are applied by migrateSchema() in
 * TrajectoryDatabase.initSchema. The schema_version row is NOT written here:
 * core `convergeTrajectorySchemaVersion` is its only writer (PRI-1135), reached
 * through convergeTrajectorySchemaVersion inside applyTrajectorySchemaBase.
 *
 * Idempotent: all CREATE statements use IF NOT EXISTS; column migrations
 * swallow duplicate-column errors.
 */
function applyTrajectorySchema(db: Database.Database): { tables: string[]; warnings: string[] } {
  // `tables` mirrors the canonical creation order for runtime-init reporting.
  const result = applyTrajectorySchemaBase(db, { views: true });
  return { tables: result.tables, warnings: result.warnings };
}

/**
 * Initialize trajectory.db schema at the given workspace directory.
 *
 * Opens trajectory.db in write mode, applies the full schema (tables + indexes + views +
 * migrations), then closes the DB. Does NOT run importLegacyArtifacts() or
 * pruneUnreferencedBlobs() — those are runtime side-effects of TrajectoryDatabase
 * construction and are not needed for pure initialization.
 *
 * Idempotent: safe to call on an existing DB; all CREATE statements use IF NOT EXISTS.
 *
 * @returns list of created/verified table names and any warnings
 */
export function initTrajectorySchema(workspaceDir: string): { tables: string[]; warnings: string[] } {
  // Guard against mock-leak workspace paths (e.g. '/mock/workspace') that
  // pollute filesystem root on Windows. See workspace-leak-guard.ts.
  const resolvedDir = guardWorkspaceLeak(path.resolve(workspaceDir));
  const stateDir = resolvePdPath(resolvedDir, 'STATE_DIR');
  const blobDir = resolvePdPath(resolvedDir, 'TRAJECTORY_BLOBS_DIR');
  const exportDir = resolvePdPath(resolvedDir, 'EXPORTS_DIR');
  const dbPath = resolvePdPath(resolvedDir, 'TRAJECTORY_DB');

  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(blobDir, { recursive: true });
  fs.mkdirSync(exportDir, { recursive: true });

  assertExistingTrajectoryBaseline(dbPath);
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    db.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    const result = applyTrajectorySchema(db);
    // PRI-1135: the version-row write has ONE owner. Both plugin entry points
    // delegate to the core convergence function instead of duplicating the
    // INSERT/UPDATE logic (the raw host-runtime open paths reach it through
    // convergeTrajectorySchemaVersion, i.e. already inside applyTrajectorySchema above;
    // this explicit call is idempotent and keeps the contract visible at the
    // entry point).
    convergeTrajectorySchemaVersion(db);
    return result;
  } finally {
    db.close();
  }
}

function assertExistingTrajectoryBaseline(dbPath: string): void {
  if (!fs.existsSync(dbPath)) return;
  const probe = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    convergeTrajectorySchemaVersion(probe);
  } finally {
    try { probe.close(); } catch { /* best-effort */ }
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function safeJson(value: unknown): string {
  return JSON.stringify(value ?? {});
}

function fileSizeIfExists(filePath: string): number {
  try {
    return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  } catch {
    return 0;
  }
}

function summarizeForDiff(text: string): string {
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function redactText(text: string): string {
  return text
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '<WINDOWS_PATH>')
    .replace(/\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g, '<PATH>')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<EMAIL>')
    .replace(/\b(sk|rk|pk)_[A-Za-z0-9]+\b/g, '<TOKEN>');
}

/** Structural mirror of the core Stage-2 turn summary (export-map safe). */
interface Stage2AssistantTurnSummary {
  readonly summary: string;
  readonly referenced: boolean;
}

/**
 * §6.3: parse the bounded assistant-turn snapshot. Anything malformed yields an
 * empty list — the count/`known` flag is the authoritative signal, so a bad
 * summary blob can never fabricate context.
 */
function parseRecentAssistantTurns(raw: unknown): readonly Stage2AssistantTurnSummary[] {
  if (raw === null || raw === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): Stage2AssistantTurnSummary[] => {
      if (typeof entry !== 'object' || entry === null) return [];
      const record = entry as Record<string, unknown>;
      if (typeof record.summary !== 'string') return [];
      return [{ summary: record.summary, referenced: record.referenced === true }];
    });
  } catch {
    return [];
  }
}

/** signal_confirmations 行 → camelCase 投影（terms_json 校验为 unknown，rc-1/2）。 */
function rowToSignalConfirmation(row: Record<string, unknown>): SignalConfirmationRow {
  let terms: string[] = [];
  let termsVerified = false;
  try {
    const parsed: unknown = JSON.parse(String(row.terms_json ?? '[]'));
    if (Array.isArray(parsed)) {
      // Legacy queue row (pre-PRI-2053): only the raw Stage1 hits were stored,
      // never the category each word carried at detection time. The correction-
      // word attribution those hits would drive is therefore unrecoverable →
      // load as UNVERIFIED so consumers degrade conservatively instead of
      // guessing categories from today's store (rc-9, no speculation as fact).
      terms = parsed.filter((t): t is string => typeof t === 'string');
    } else if (parsed !== null && typeof parsed === 'object') {
      // runtime-contract-exempt: ERR-001 narrowed JSON.parse output solely for Object.hasOwn + property read; typeof/null guards precede and field types re-validated via Array.isArray before use (rc-1/2/4/5 held).
      const obj = parsed as Record<string, unknown>;
      if (Object.hasOwn(obj, 'correction')) {
        const correction = obj.correction;
        if (Array.isArray(correction)) {
          terms = correction.filter((t): t is string => typeof t === 'string');
          termsVerified = true;
        }
      }
    }
  } catch {
    terms = [];
    termsVerified = false;
  }
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    userTurnRowid: Number(row.user_turn_rowid),
    occurrenceId: String(row.occurrence_id),
    excerpt: String(row.excerpt),
    terms,
    termsVerified,
    suggestedType: String(row.suggested_type),
    status: String(row.status) as SignalConfirmationStatus,
    attempts: Number(row.attempts ?? 0),
    createdAt: String(row.created_at),
    resolvedAt: row.resolved_at === null || row.resolved_at === undefined ? null : String(row.resolved_at),
    resolution: row.resolution === null || row.resolution === undefined ? null : String(row.resolution),
    // §6.3: legacy rows have NULL here. UNKNOWN stays null — coercing it to 0
    // would fabricate "no assistant turns" and silently change the gate input.
    referencesAssistantTurnId: row.references_assistant_turn_id === null || row.references_assistant_turn_id === undefined
      ? null
      : Number(row.references_assistant_turn_id),
    priorAssistantTurnCount: row.prior_assistant_turn_count === null || row.prior_assistant_turn_count === undefined
      ? null
      : Number(row.prior_assistant_turn_count),
    assistantTurnCountKnown: Number(row.assistant_turn_count_known ?? 0) === 1,
    recentAssistantTurns: parseRecentAssistantTurns(row.recent_assistant_turns_json),
    snapshotCapturedAt: row.snapshot_captured_at === null || row.snapshot_captured_at === undefined
      ? null
      : String(row.snapshot_captured_at),
    contextVersion: row.context_version === null || row.context_version === undefined
      ? null
      : String(row.context_version),
  };
}

export class TrajectoryDatabase {
  private readonly workspaceDir: string;
  private readonly stateDir: string;
  private readonly dbPath: string;
  private readonly blobDir: string;
  private readonly exportDir: string;
  private readonly blobInlineThresholdBytes: number;
  private readonly orphanBlobGraceMs: number;
  private readonly db: Database.Database;

  constructor(opts: TrajectoryDatabaseOptions) {
    // Guard against mock-leak workspace paths (e.g. '/mock/workspace') that
    // pollute filesystem root on Windows. See workspace-leak-guard.ts.
    this.workspaceDir = guardWorkspaceLeak(path.resolve(opts.workspaceDir));
    this.stateDir = resolvePdPath(this.workspaceDir, 'STATE_DIR');
    this.dbPath = resolvePdPath(this.workspaceDir, 'TRAJECTORY_DB');
    this.blobDir = resolvePdPath(this.workspaceDir, 'TRAJECTORY_BLOBS_DIR');
    this.exportDir = resolvePdPath(this.workspaceDir, 'EXPORTS_DIR');
    this.blobInlineThresholdBytes = opts.blobInlineThresholdBytes ?? DEFAULT_INLINE_THRESHOLD;
    this.orphanBlobGraceMs = Math.max(0, (opts.orphanBlobGraceDays ?? DEFAULT_ORPHAN_BLOB_GRACE_DAYS) * 24 * 60 * 60 * 1000);

    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.mkdirSync(this.blobDir, { recursive: true });
    fs.mkdirSync(this.exportDir, { recursive: true });

    if (!fs.existsSync(this.dbPath) && opts.bootstrapIfMissing === false) {
      throw new Error(`trajectory.db does not exist at ${this.dbPath}; this runtime entry point will not create it implicitly; nextAction=run pd runtime init --confirm --workspace <dir>`);
    }
    assertExistingTrajectoryBaseline(this.dbPath);
    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma(`busy_timeout = ${Math.max(0, opts.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS)}`);
    this.initSchema();
    this.importLegacyArtifacts();
    this.maybePruneUnreferencedBlobs();
  }

  dispose(): void {
    this.db.close();
  }

  /**
   * PRI-647: whether the underlying SQLite connection is still open.
   *
   * Plugin service stop() (e.g. OpenClaw config hot-reload) calls
   * TrajectoryRegistry.dispose() which closes this connection without
   * invalidating a leaked WorkspaceContext handle. Cached owners must check
   * this before reuse and reacquire a fresh instance instead of returning a
   * dead connection (previously threw TypeError: The database connection is
   * not open on every prompt build).
   */
  get isOpen(): boolean {
    return this.db.open;
  }

  recordSession(input: TrajectorySessionInput): void {
    const startedAt = input.startedAt ?? nowIso();
    this.withWrite(() => {
      this.upsertSessionUnlocked(input.sessionId, startedAt);
    });
  }

  /**
   * Session upsert WITHOUT taking the file lock. `withWrite` serialises through a
   * lock file (open+write+read+unlink) — ~6ms per acquisition on Windows, and it
   * sits on the before_prompt_build critical path. Callers that already hold the
   * lock (recordUserTurn / recordAssistantTurn) must reuse it instead of paying
   * for a second acquisition.
   */
  private upsertSessionUnlocked(sessionId: string, startedAt: string): void {
    this.db.prepare(`
      INSERT INTO sessions (session_id, started_at, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at
    `).run(sessionId, startedAt, nowIso());
  }

  recordAssistantTurn(input: TrajectoryAssistantTurnInput): number {
    const rawStorage = this.storeRawText('assistant', input.rawText);
    const createdAt = input.createdAt ?? nowIso();

    return this.withWrite(() => {
      this.upsertSessionUnlocked(input.sessionId, input.createdAt ?? createdAt);
      return this.db.transaction(() => {
        const result = this.db.prepare(`
          INSERT INTO assistant_turns (
            session_id, run_id, provider, model, raw_text, sanitized_text, usage_json,
            empathy_signal_json, blob_ref, raw_excerpt, stop_reason, thinking_blocks_count, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.sessionId,
          input.runId,
          input.provider,
          input.model,
          rawStorage.inlineText,
          input.sanitizedText,
          safeJson(input.usageJson),
          safeJson(input.empathySignalJson),
          rawStorage.blobRef,
          rawStorage.excerpt,
          input.stopReason ?? null,
          input.thinkingBlocksCount ?? null,
          createdAt,
        );
        const rowid = Number(result.lastInsertRowid);
        if (this.forwardEvidenceAuthorized()) claimFirstWriterProvenance(this.db, {
          hostKind: 'openclaw',
          sessionId: input.sessionId,
          writerKind: 'assistant_turn_writer',
          evidenceTable: 'assistant_turns',
          evidenceRowid: rowid,
          sourceEventIdentity: { sessionId: input.sessionId, runId: input.runId },
          writeTime: createdAt,
        });
        return rowid;
      })();
    });
  }

  private forwardEvidenceAuthorized(): boolean {
    return forwardObservationScopeAuthorized(this.workspaceDir);
  }

  recordUserTurn(input: TrajectoryUserTurnInput): number {
    const rawStorage = this.storeRawText('user', input.rawText);
    const createdAt = input.createdAt ?? nowIso();
    return this.withWrite(() => {
      this.upsertSessionUnlocked(input.sessionId, input.createdAt ?? createdAt);
      return this.db.transaction(() => {
        const result = this.db.prepare(`
          INSERT INTO user_turns (
            session_id, turn_index, raw_text, blob_ref, raw_excerpt,
            correction_detected, correction_cue, references_assistant_turn_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.sessionId,
          input.turnIndex,
          rawStorage.inlineText,
          rawStorage.blobRef,
          rawStorage.excerpt,
          input.correctionDetected ? 1 : 0,
          input.correctionCue ?? null,
          input.referencesAssistantTurnId ?? null,
          createdAt,
        );
        const rowid = Number(result.lastInsertRowid);
        if (this.forwardEvidenceAuthorized()) claimFirstWriterProvenance(this.db, {
          hostKind: 'openclaw',
          sessionId: input.sessionId,
          writerKind: 'user_turn_writer',
          evidenceTable: 'user_turns',
          evidenceRowid: rowid,
          sourceEventIdentity: { sessionId: input.sessionId, turnIndex: input.turnIndex },
          writeTime: createdAt,
        });
        return rowid;
      })();
    });
  }

  /**
   * PRI-788 G1: Stage2 LLM 确认纠正后的标志位回写。user_turns 的第一个（也是
   * 唯一）更新 API：以 recordUserTurn 返回的 rowid 精确寻址（rc-7，不重扫）。
   *
   * @returns 是否实际更新了行。false = rowid 不存在（轮次已被清理），调用方
   * 应记 SIGNAL_WRITEBACK_MISS 上浮，不得静默。
   */
  markUserTurnCorrection(rowid: number, cue: string | null): boolean {
    const result = this.withWrite(() =>
      this.db.prepare(`
        UPDATE user_turns
        SET correction_detected = 1, correction_cue = ?
        WHERE id = ?
      `).run(cue ?? null, rowid),
    );
    return Number(result.changes) > 0;
  }

  recordToolCall(input: TrajectoryToolCallInput): number {
    this.recordSession({ sessionId: input.sessionId, startedAt: input.createdAt });
    const createdAt = input.createdAt ?? nowIso();
    // PD Phase 1.5: additive turn_id ensure — the plugin's own schema path
    // (applyTrajectorySchema → applyTrajectorySchemaBase) adds the column,
    // but a workspace opened by an older plugin build then written by this
    // one must not fail on the new INSERT. Same guard the raw host-runtime
    // open paths use.
    this.ensureTurnIdColumn();
    const rowId = this.withWrite(() => this.db.transaction(() => {
      const result = this.db.prepare(`
        INSERT INTO tool_calls (
          session_id, tool_name, outcome, duration_ms, exit_code, error_type, error_message,
          params_json, result_preview, created_at, turn_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.sessionId,
        input.toolName,
        input.outcome,
        input.durationMs ?? null,
        input.exitCode ?? null,
        input.errorType ?? null,
        input.errorMessage ?? null,
        safeJson(input.paramsJson),
        input.resultPreview ?? null,
        createdAt,
        input.turnId ?? null,
      );
      const insertedRowId = Number(result.lastInsertRowid);
      if (this.forwardEvidenceAuthorized()) claimFirstWriterProvenance(this.db, {
        hostKind: 'openclaw',
        sessionId: input.sessionId,
        writerKind: 'legacy_plugin_tool_call_writer',
        evidenceTable: 'tool_calls',
        evidenceRowid: insertedRowId,
        sourceEventIdentity: { sessionId: input.sessionId, turnId: input.turnId ?? null, toolName: input.toolName },
        writeTime: createdAt,
      });
      return insertedRowId;
    })());

    if (input.outcome === 'success') {
      this.maybeCreateCorrectionSample(input.sessionId);
    }
    return rowId;
  }

  /**
   * PD Phase 1.5: additive turn_id column guard for the plugin write path
   * (legacy rows stay NULL; never backfilled).
   */
  private ensureTurnIdColumn(): void {
    // PD Phase 1.5 (review round 2 — single migration authority): the local
    // PRAGMA/ALTER copy was removed — the ensure lives with the DDL owner
    // (@principles/core/runtime/trajectory-schema) and covers the turn_id
    // column, its index, and the environment_snapshots table.
    convergeTrajectorySchemaVersion(this.db);
  }

  recordPainEvent(input: TrajectoryPainEventInput): number {
    this.recordSession({ sessionId: input.sessionId, startedAt: input.createdAt });
    let insertedId = -1;
    this.withWrite(() => {
    this.db.transaction(() => {
    // Try INSERT; on UNIQUE constraint violation for canonical_pain_id, do UPDATE instead.
    // SQLite UPSERT (ON CONFLICT) does not support partial unique indexes, so we
    // handle the conflict manually.
    try {
      const runResult = this.db.prepare(`
        INSERT INTO pain_events (
          session_id, source, score, reason, severity, origin, confidence, text, created_at,
          canonical_pain_id, runtime_task_id, host_kind
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.sessionId,
        input.source,
        input.score,
        input.reason ?? null,
        input.severity ?? null,
        input.origin ?? null,
        input.confidence ?? null,
        input.text ?? null,
        input.createdAt ?? nowIso(),
        input.canonicalPainId ?? null,
        input.runtimeTaskId ?? null,
        input.hostKind ?? null,
      );
      insertedId = Number(runResult.lastInsertRowid);
      if (this.forwardEvidenceAuthorized()) {
        claimFirstWriterProvenance(this.db, {
          hostKind: input.hostKind ?? 'openclaw',
          sessionId: input.sessionId,
          writerKind: 'legacy_plugin_pain_writer',
          evidenceTable: 'pain_events',
          evidenceRowid: insertedId,
          sourceEventIdentity: { sessionId: input.sessionId, canonicalPainId: input.canonicalPainId ?? null, runtimeTaskId: input.runtimeTaskId ?? null },
          writeTime: nowIso(),
        });
        invalidateSessionNoPainLabelsAfterPain(this.db, {
          hostKind: input.hostKind ?? 'openclaw',
          sessionId: input.sessionId,
          observedAt: nowIso(),
        });
      }
    } catch (insertErr: unknown) {
      if (
        input.canonicalPainId &&
        insertErr instanceof Error &&
        insertErr.message.includes('UNIQUE constraint failed') &&
        insertErr.message.includes('canonical_pain_id')
      ) {
        // PRI-640: keep the first durable host attribution (COALESCE order);
        // this legacy writer has no warnings channel, and every production
        // caller is host-bound to 'openclaw', so cross-host conflicts here are
        // practically unreachable — the SDK writer (pain-signal-observability)
        // owns conflict evidence emission.
        this.db.prepare(`
          UPDATE pain_events
          SET runtime_task_id = COALESCE(?, runtime_task_id),
              host_kind = COALESCE(host_kind, ?)
          WHERE canonical_pain_id = ?
        `).run(input.runtimeTaskId ?? null, input.hostKind ?? null, input.canonicalPainId);
        const rawRow = this.db.prepare('SELECT id FROM pain_events WHERE canonical_pain_id = ?').get(input.canonicalPainId);
        // Runtime Contract #1/#2: validate DB row instead of `as` cast
        if (rawRow && typeof rawRow === 'object' && Object.hasOwn(rawRow, 'id') && typeof (rawRow as Record<string, unknown>).id === 'number') {
          insertedId = (rawRow as { id: number }).id;
        } else {
          insertedId = -1;
        }
      } else {
        throw insertErr;
      }
    }
    })();
    });
    // FTS5 index write removed (PRI-451 Wave 1): the only reader (searchPainEvents)
    // was dead code removed in Wave 1.1. The pain event row itself is committed
    // above; nothing reads the FTS index anymore.
    return insertedId;
  }

  // searchPainEvents removed (PRI-451 Wave 1): dead code. Its only caller was
  // processDetectionQueue (also removed). The FTS5 index write it read is
  // removed in Wave 1.2.

  recordGateBlock(input: TrajectoryGateBlockInput): void {
    this.withWrite(() => {
      // PRI-286 cleanup: the retired plan-state column is never written. Old
      // databases keep their (nullable) column; no destructive migration.
      this.db.prepare(`
        INSERT INTO gate_blocks (session_id, tool_name, file_path, reason, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        input.sessionId ?? null,
        input.toolName,
        input.filePath ?? null,
        input.reason,
        input.createdAt ?? nowIso(),
      );
    });
  }

  recordTrustChange(input: TrajectoryTrustChangeInput): void {
    this.withWrite(() => {
      this.db.prepare(`
        INSERT INTO trust_changes (session_id, previous_score, new_score, delta, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        input.sessionId ?? null,
        input.previousScore,
        input.newScore,
        input.delta,
        input.reason,
        input.createdAt ?? nowIso(),
      );
    });
  }

  recordPrincipleEvent(input: TrajectoryPrincipleEventInput): void {
    this.withWrite(() => {
      this.db.prepare(`
        INSERT INTO principle_events (principle_id, event_type, payload_json, created_at)
        VALUES (?, ?, ?, ?)
      `).run(
        input.principleId ?? null,
        input.eventType,
        safeJson(input.payload),
        input.createdAt ?? nowIso(),
      );
    });
  }

  recordTaskOutcome(input: TrajectoryTaskOutcomeInput): void {
    this.withWrite(() => {
      this.db.prepare(`
        INSERT INTO task_outcomes (session_id, task_id, outcome, summary, principle_ids_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        input.sessionId,
        input.taskId ?? null,
        input.outcome,
        input.summary ?? null,
        safeJson(input.principleIdsJson),
        input.createdAt ?? nowIso(),
      );
    });
  }

  // recordEvolutionTask / updateEvolutionTask / recordEvolutionEvent removed
  // (PRI-770): the evolution worker that called them was retired in PRI-737
  // and these writers had zero production callers. The evolution tables are no
  // longer created; readers below still serve historical workspaces.

  /**
   * List recent sessions from the trajectory database.
   *
   * Returns: Recent session records ordered by most recently updated.
   *
   * @param options.limit - Maximum number of sessions to return (default: 20)
   * @param options.dateFrom - Only return sessions updated after this date
   * @param options.dateTo - Only return sessions updated before this date
   */
  listRecentSessions(options: { limit?: number; dateFrom?: string; dateTo?: string } = {}): { sessionId: string; startedAt: string; updatedAt: string }[] {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (options.dateFrom) {
      conditions.push('updated_at >= ?');
      values.push(options.dateFrom);
    }
    if (options.dateTo) {
      conditions.push('updated_at <= ?');
      values.push(options.dateTo);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 20;

    const rows = this.db.prepare(`
      SELECT session_id, started_at, updated_at
      FROM sessions
      ${whereClause}
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(...values, limit) as Record<string, unknown>[];

    return rows.map((row) => ({
      sessionId: String(row.session_id),
      startedAt: String(row.started_at),
      updatedAt: String(row.updated_at),
    }));
  }

  /**
   * List assistant turns for a session.
   *
   * Returns: Analytics data aggregated from trajectory database.
   * Not: Runtime truth or real-time queue state.
   */
  listAssistantTurns(sessionId: string): AssistantTurnRecord[] {
    const rows = this.db.prepare(`
      SELECT id, session_id, run_id, provider, model, raw_text, sanitized_text, blob_ref,
             stop_reason, thinking_blocks_count, created_at
      FROM assistant_turns
      WHERE session_id = ?
      ORDER BY id ASC
    `).all(sessionId) as Record<string, unknown>[];

    return rows.map((row) => ({
      id: Number(row.id),
      sessionId: String(row.session_id),
      runId: String(row.run_id),
      provider: String(row.provider),
      model: String(row.model),
      rawText: this.restoreRawText(row.raw_text as string | null, row.blob_ref as string | null),
      sanitizedText: String(row.sanitized_text ?? ''),
      blobRef: row.blob_ref ? String(row.blob_ref) : null,
      stopReason: row.stop_reason != null ? String(row.stop_reason) : null,
      thinkingBlocksCount: row.thinking_blocks_count != null ? Number(row.thinking_blocks_count) : null,
      createdAt: String(row.created_at),
    }));
  }

  /**
   * PD-BEHAVIOR-FIDELITY-001 Gate 3: bounded assistant-turn facts for the
   * signal collector's Stage-2 prompt.
   *
   * `listAssistantTurns` is an analytics reader: it returns every turn,
   * including `raw_text` and blob refs. Stage-2 runs on the synchronous
   * `before_prompt_build` stack, so a full-session read per candidate message
   * does not scale with session length. This method answers only what Stage-2
   * needs — how many prior turns exist, the last N sanitized summaries, and one
   * explicitly referenced turn — over the existing `session_id` index and with
   * a narrowed projection.
   */
  getAssistantTurnContext(
    sessionId: string,
    options: { recentLimit: number; anchorTurnId?: number },
  ): {
    /**
     * `null` = the count row could not be read (UNKNOWN), never 0. 0 is a real
     * fact ("this session has no prior assistant turn"); a failed/shape-broken
     * COUNT must not be downgraded into that fact.
     */
    priorTurnCount: number | null;
    recentTurns: { id: number; sanitizedText: string }[];
    anchorTurn: { id: number; sanitizedText: string } | null;
  } {
    const limit = Math.max(1, Math.floor(options.recentLimit));
    const countRow: unknown = this.db.prepare(
      'SELECT COUNT(*) AS total FROM assistant_turns WHERE session_id = ?',
    ).get(sessionId);
    const priorTurnCount = isStringRecord(countRow) && countRow.total != null
      ? Number(countRow.total)
      : null;
    const rawRows: unknown = this.db.prepare(`
      SELECT id, sanitized_text
      FROM assistant_turns
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(sessionId, limit);
    const rows = Array.isArray(rawRows) ? rawRows.filter(isStringRecord) : [];
    // Oldest → newest, preserving the ordering callers previously got from
    // `listAssistantTurns` (ASC).
    const recentTurns = rows
      .map((row) => ({ id: Number(row.id), sanitizedText: String(row.sanitized_text ?? '') }))
      .reverse();
    let anchorTurn: { id: number; sanitizedText: string } | null = null;
    const anchorId = options.anchorTurnId;
    if (anchorId !== undefined && !recentTurns.some((turn) => turn.id === anchorId)) {
      const anchorRow: unknown = this.db.prepare(
        'SELECT id, sanitized_text FROM assistant_turns WHERE session_id = ? AND id = ?',
      ).get(sessionId, anchorId);
      if (isStringRecord(anchorRow)) {
        anchorTurn = {
          id: Number(anchorRow.id),
          sanitizedText: String(anchorRow.sanitized_text ?? ''),
        };
      }
    }
    return { priorTurnCount, recentTurns, anchorTurn };
  }

  /**
   * List tool calls for a session.
   *
   * Returns: Analytics data aggregated from trajectory database.
   * Not: Runtime truth or real-time queue state.
   */
  listToolCallsForSession(sessionId: string): {
    id: number;
    toolName: string;
    outcome: string;
    filePath: string | null;
    durationMs: number | null;
    exitCode: number | null;
    errorType: string | null;
    errorMessage: string | null;
    resultPreview: string | null;
    createdAt: string;
  }[] {
    const rows = this.db.prepare(`
      SELECT id, tool_name, outcome, params_json, duration_ms, exit_code, error_type, error_message,
             result_preview, created_at
      FROM tool_calls
      WHERE session_id = ?
      ORDER BY id ASC
    `).all(sessionId) as Record<string, unknown>[];
     

    return rows.map((row) => {
      // Extract filePath from params_json if present
      let filePath: string | null = null;
      if (row.params_json && typeof row.params_json === 'string') {
        try {
          const params = JSON.parse(row.params_json);
          if (params && typeof params.filePath === 'string') {
             
             
            filePath = params.filePath;
          }
        } catch {
          // Ignore malformed JSON
        }
      }
      return {
        id: Number(row.id),
        toolName: String(row.tool_name),
        outcome: String(row.outcome),
        filePath,
        durationMs: row.duration_ms != null ? Number(row.duration_ms) : null,
        exitCode: row.exit_code != null ? Number(row.exit_code) : null,
        errorType: row.error_type ? String(row.error_type) : null,
        errorMessage: row.error_message ? String(row.error_message) : null,
        resultPreview: row.result_preview != null ? String(row.result_preview) : null,
        createdAt: String(row.created_at),
      };
    });
  }

  /**
   * PRI-482 Phase 3: Query tool_calls for RuleContext v2 history assembly.
   *
   * Reads limit+1 rows (DESC by id) to compute truncated, then reverses to FIFO.
   * Returns raw rows — the assembler (rule-context-assembler.ts) validates them.
   *
   * Spec: §5.1, §5.2. ERR-026: reuses production schema (no hand-written DDL).
   */
  getRuleHostContextRows(sessionId: string, limit: number = 20): RuleHostContextResult {
    const cappedLimit = Math.max(1, Math.floor(limit));
    const rows = this.db.prepare(`
      SELECT id, tool_name, outcome, params_json
      FROM tool_calls
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(sessionId, cappedLimit + 1) as Record<string, unknown>[];

    const truncated = rows.length > cappedLimit;
    const output = truncated ? rows.slice(0, cappedLimit) : rows;
    output.reverse(); // DESC → FIFO (oldest first)

    return {
      rows: output.map((row) => ({
        id: Number(row.id),
        toolName: String(row.tool_name),
        outcome: String(row.outcome),
        paramsJson: String(row.params_json),
      })),
      truncated,
    };
  }

  /** Resolve one Owner-selected tool call without inferring its desired label. */
  getRuleHostEvidenceRow(id: number): RuleHostEvidenceRow | null {
    const row = this.db.prepare(`
      SELECT id, session_id, tool_name, outcome, params_json
      FROM tool_calls
      WHERE id = ?
      LIMIT 1
    `).get(id);
    if (!isStringRecord(row)) return null;
    if (typeof row.id !== 'number' || typeof row.session_id !== 'string') return null;
    if (typeof row.tool_name !== 'string' || typeof row.outcome !== 'string' || typeof row.params_json !== 'string') return null;
    return {
      id: row.id,
      sessionId: row.session_id,
      toolName: row.tool_name,
      outcome: row.outcome,
      paramsJson: row.params_json,
    };
  }

  /** Return FIFO history strictly before an Owner-selected tool call. */
  getRuleHostContextRowsBefore(sessionId: string, beforeId: number, limit = 20): RuleHostContextResult {
    const cappedLimit = Math.max(1, Math.floor(limit));
    const rows = this.db.prepare(`
      SELECT id, tool_name, outcome, params_json
      FROM tool_calls
      WHERE session_id = ? AND id < ?
      ORDER BY id DESC
      LIMIT ?
    `).all(sessionId, beforeId, cappedLimit + 1) as Record<string, unknown>[];
    const truncated = rows.length > cappedLimit;
    const output = (truncated ? rows.slice(0, cappedLimit) : rows).reverse();
    return {
      rows: output.map((row) => ({
        id: Number(row.id), toolName: String(row.tool_name), outcome: String(row.outcome), paramsJson: String(row.params_json),
      })),
      truncated,
    };
  }

  /**
   * SPEC-PD-RULE-POLICY-001 task 3.8: every write-tool row of one session with
   * `id < beforeId`, oldest first, with NO window limit. Read-only; the caller
   * counts distinct targets over the whole session.
   *
   * The write-tool name list comes from the session's own distinct names
   * filtered by `isWriteTool`, so no write-tool name table is duplicated here.
   * Uses `idx_tool_calls_session_id`. OpenClaw writes a row at after_tool_call,
   * so at PreToolUse the current call is not stored yet and `beforeId` is only
   * an upper bound. `project_dir` is mostly NULL on OpenClaw rows, so no
   * project filter is applied. No connection is exposed to the caller.
   */
  getSessionWriteRowsBefore(
    sessionId: string,
    beforeId: number,
    isWriteTool: (toolName: string) => boolean,
  ): RuleHostContextRow[] {
    const nameRows: unknown = this.db.prepare(
      'SELECT DISTINCT tool_name FROM tool_calls WHERE session_id = ? AND id < ?',
    ).all(sessionId, beforeId);
    if (!Array.isArray(nameRows)) throw new Error('session_write_query_invalid');
    const writeNames: string[] = [];
    for (const row of nameRows) {
      if (!isStringRecord(row) || typeof row.tool_name !== 'string') throw new Error('session_write_tool_name_malformed');
      if (isWriteTool(row.tool_name)) writeNames.push(row.tool_name);
    }
    if (writeNames.length === 0) return [];
    const placeholders = writeNames.map(() => '?').join(', ');
    const rows: unknown = this.db.prepare(`
      SELECT id, tool_name, outcome, params_json
      FROM tool_calls
      WHERE session_id = ? AND id < ? AND tool_name IN (${placeholders})
      ORDER BY id ASC
    `).all(sessionId, beforeId, ...writeNames);
    if (!Array.isArray(rows)) throw new Error('session_write_query_invalid');
    return rows.map((row) => {
      if (!isStringRecord(row)
        || typeof row.id !== 'number'
        || typeof row.tool_name !== 'string'
        || typeof row.outcome !== 'string'
        || typeof row.params_json !== 'string') {
        throw new Error('session_write_row_malformed');
      }
      return { id: row.id, toolName: row.tool_name, outcome: row.outcome, paramsJson: row.params_json };
    });
  }

  /**
   * SPEC-PD-RULE-POLICY-001 task 11.3: session activity rows (every tool kind)
   * with `id < beforeId`, NEWEST first, at most `limit`; `truncated` says older
   * rows exist. Read-only, no connection exposed. Same scope rules as
   * `getSessionWriteRowsBefore` (no project filter: `project_dir` is mostly NULL
   * on OpenClaw rows; `beforeId` is only an upper bound).
   */
  getSessionActivityRowsBefore(
    sessionId: string,
    beforeId: number,
    limit: number,
  ): { rows: { id: number; toolName: string; outcome: string; paramsJson: string; createdAt: string }[]; truncated: boolean } {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('session_activity_limit_invalid');
    const fetched: unknown = this.db.prepare(`
      SELECT id, tool_name, outcome, params_json, created_at
      FROM tool_calls
      WHERE session_id = ? AND id < ?
      ORDER BY id DESC
      LIMIT ?
    `).all(sessionId, beforeId, limit + 1);
    if (!Array.isArray(fetched)) throw new Error('session_activity_query_invalid');
    const rows = fetched.slice(0, limit).map((row: unknown) => {
      if (!isStringRecord(row)
        || typeof row.id !== 'number'
        || typeof row.tool_name !== 'string'
        || typeof row.outcome !== 'string'
        || typeof row.params_json !== 'string'
        || typeof row.created_at !== 'string') {
        throw new Error('session_activity_row_malformed');
      }
      return { id: row.id, toolName: row.tool_name, outcome: row.outcome, paramsJson: row.params_json, createdAt: row.created_at };
    });
    return { rows, truncated: fetched.length > limit };
  }

  /**
   * List pain events for a session.
   *
   * Returns: Analytics data aggregated from trajectory database.
   * Not: Runtime truth or real-time queue state.
   */
  listPainEventsForSession(sessionId: string): {
    id: number;
    source: string;
    score: number;
    reason: string | null;
    severity: string | null;
    origin: string | null;
    confidence: number | null;
    createdAt: string;
  }[] {
    const rows = this.db.prepare(`
      SELECT id, source, score, reason, severity, origin, confidence, created_at
      FROM pain_events
      WHERE session_id = ?
      ORDER BY created_at ASC
    `).all(sessionId) as Record<string, unknown>[];

    return rows.map((row) => ({
      id: Number(row.id),
      source: String(row.source),
      score: Number(row.score),
      reason: row.reason ? String(row.reason) : null,
      severity: row.severity ? String(row.severity) : null,
      origin: row.origin ? String(row.origin) : null,
      confidence: row.confidence != null ? Number(row.confidence) : null,
      createdAt: String(row.created_at),
    }));
  }

  /**
   * PRI-484 Phase 5 — Look up a single pain event by canonical_pain_id.
   *
   * Used by BehaviorExamplePackAssembler to anchor a pain lineage without
   * already knowing the session_id. Returns null when not found.
   *
   * ERR-001 (rc-1, rc-2): row fields validated as unknown — no `as` bypass.
   * Uses a type-guard predicate to narrow the DB row structurally.
   */
  getPainEventByCanonicalId(canonicalPainId: string): {
    id: number;
    sessionId: string;
    source: string;
    score: number;
    reason: string | null;
    severity: string | null;
    origin: string | null;
    confidence: number | null;
    text: string | null;
    canonicalPainId: string;
    runtimeTaskId: string | null;
    createdAt: string;
  } | null {
    const rawRow = this.db.prepare(`
      SELECT id, session_id, source, score, reason, severity, origin, confidence,
             text, canonical_pain_id, runtime_task_id, created_at
      FROM pain_events
      WHERE canonical_pain_id = ?
      LIMIT 1
    `).get(canonicalPainId);

    if (!isPainEventRow(rawRow)) return null;

    return {
      id: rawRow.id,
      sessionId: rawRow.session_id,
      source: String(rawRow.source),
      score: Number(rawRow.score),
      reason: rawRow.reason ? String(rawRow.reason) : null,
      severity: rawRow.severity ? String(rawRow.severity) : null,
      origin: rawRow.origin ? String(rawRow.origin) : null,
      confidence: rawRow.confidence != null ? Number(rawRow.confidence) : null,
      text: rawRow.text ? String(rawRow.text) : null,
      canonicalPainId: String(rawRow.canonical_pain_id),
      runtimeTaskId: rawRow.runtime_task_id ? String(rawRow.runtime_task_id) : null,
      createdAt: String(rawRow.created_at),
    };
  }

  /**
   * List user turns for a session.
   * Returns bounded fields — `rawExcerpt` is the stored ≤200-char excerpt
   * (persisted per user_turn), not the full raw text.
   */
  listUserTurnsForSession(sessionId: string): {
    id: number;
    turnIndex: number;
    rawExcerpt: string;
    correctionDetected: boolean;
    correctionCue: string | null;
    createdAt: string;
  }[] {
    const rows = this.db.prepare(`
      SELECT id, turn_index, raw_excerpt, correction_detected, correction_cue, created_at
      FROM user_turns
      WHERE session_id = ?
      ORDER BY turn_index ASC
    `).all(sessionId) as Record<string, unknown>[];

    return rows.map((row) => ({
      id: Number(row.id),
      turnIndex: Number(row.turn_index),
      rawExcerpt: String(row.raw_excerpt ?? ''),
      correctionDetected: Boolean(row.correction_detected),
      correctionCue: row.correction_cue ? String(row.correction_cue) : null,
      createdAt: String(row.created_at),
    }));
  }

  /**
   * PRI-844: the most recent correction-flagged user turn of a session, with
   * the Owner's verbatim words (full raw_text when it was persisted inline;
   * falls back to the ≤200-char excerpt when the text was offloaded to a
   * blob). Used by pain producers that only hold a session id (e.g. the
   * llm_output hook) to attach first-class correction evidence instead of a
   * trigger excerpt. `maxAgeMs` bounds staleness — a correction from long
   * before the pain must not be attributed to it.
   */
  getLatestCorrectionTurn(
    sessionId: string,
    opts?: { maxAgeMs?: number; nowMs?: number },
  ): { turnIndex: number; text: string; referencesAssistantTurnId: number | null; occurredAt: string } | undefined {
    const row = this.db.prepare(`
      SELECT turn_index, raw_text, blob_ref, raw_excerpt, references_assistant_turn_id, created_at
      FROM user_turns
      WHERE session_id = ? AND correction_detected = 1
      ORDER BY id DESC
      LIMIT 1
    `).get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const createdAt = String(row.created_at ?? '');
    const maxAgeMs = opts?.maxAgeMs ?? 30 * 60 * 1000;
    const occurredMs = Date.parse(createdAt);
    if (Number.isFinite(occurredMs)) {
      const nowMs = opts?.nowMs ?? Date.now();
      if (nowMs - occurredMs > maxAgeMs) return undefined;
    }
    // PRI-844 review fix: raw_text may be offloaded to blob storage — restore
    // the FULL verbatim text before falling back to the ≤200-char excerpt.
    const excerpt = String(row.raw_excerpt ?? '');
    const text = this.restoreRawText(
      typeof row.raw_text === 'string' ? row.raw_text : null,
      row.blob_ref === null || row.blob_ref === undefined ? null : String(row.blob_ref),
    ) || excerpt;
    if (text.length === 0) return undefined;
    return {
      turnIndex: Number(row.turn_index),
      text,
      referencesAssistantTurnId: row.references_assistant_turn_id === null || row.references_assistant_turn_id === undefined
        ? null
        : Number(row.references_assistant_turn_id),
      occurredAt: createdAt,
    };
  }

  /**
   * PRI-844: fetch one user turn by rowid for correction-evidence recovery on
   * the async confirmation path (the persisted queue stores only a 400-char
   * excerpt; the full text stays here). Returns undefined when the row is
   * gone or carries no recoverable text.
   */
  getCorrectionTurnByRowid(
    rowid: number,
  ): { turnIndex: number; text: string; referencesAssistantTurnId: number | null; occurredAt: string } | undefined {
    const row = this.db.prepare(`
      SELECT turn_index, raw_text, blob_ref, raw_excerpt, references_assistant_turn_id, created_at
      FROM user_turns
      WHERE id = ?
    `).get(rowid) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    // PRI-844 review fix: same blob-restore semantics as getLatestCorrectionTurn
    // so the batch-confirmation path recovers the full text identically.
    const excerpt = String(row.raw_excerpt ?? '');
    const text = this.restoreRawText(
      typeof row.raw_text === 'string' ? row.raw_text : null,
      row.blob_ref === null || row.blob_ref === undefined ? null : String(row.blob_ref),
    ) || excerpt;
    if (text.length === 0) return undefined;
    return {
      turnIndex: Number(row.turn_index),
      text,
      referencesAssistantTurnId: row.references_assistant_turn_id === null || row.references_assistant_turn_id === undefined
        ? null
        : Number(row.references_assistant_turn_id),
      occurredAt: String(row.created_at ?? ''),
    };
  }

  /**
   * List correction samples with optional review status filter.
   *
   * Returns: Analytics data aggregated from trajectory database.
   * Not: Runtime truth or real-time queue state.
   */
  listCorrectionSamples(status: CorrectionSampleReviewStatus = 'pending'): CorrectionSampleRecord[] {
    const rows = this.db.prepare(`
      SELECT sample_id, session_id, bad_assistant_turn_id, user_correction_turn_id,
             recovery_tool_span_json, diff_excerpt, principle_ids_json, quality_score,
             review_status, export_mode, created_at, updated_at
      FROM correction_samples
      WHERE review_status = ?
      ORDER BY created_at DESC
    `).all(status) as Record<string, unknown>[];

    return rows.map((row) => ({
      sampleId: String(row.sample_id),
      sessionId: String(row.session_id),
      badAssistantTurnId: Number(row.bad_assistant_turn_id),
      userCorrectionTurnId: Number(row.user_correction_turn_id),
      recoveryToolSpanJson: String(row.recovery_tool_span_json),
      diffExcerpt: String(row.diff_excerpt ?? ''),
      principleIdsJson: String(row.principle_ids_json ?? '[]'),
      qualityScore: Number(row.quality_score),
      reviewStatus: row.review_status as CorrectionSampleReviewStatus,
      exportMode: row.export_mode as CorrectionExportMode,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  /**
   * List correction samples for a specific session.
   * Returns minimal fields for nocturnal use — correction cue only.
   * #268: Wire correction_samples into nocturnal pipeline.
   */
  listCorrectionSamplesForSession(sessionId: string): { correctionCue: string | null }[] {
    const rows = this.db.prepare(`
      SELECT cs.sample_id, ut.correction_cue
      FROM correction_samples cs
      LEFT JOIN user_turns ut ON ut.id = cs.user_correction_turn_id
      WHERE cs.session_id = ?
      ORDER BY cs.created_at DESC
    `).all(sessionId) as Record<string, unknown>[];

    return rows.map((row) => ({
      correctionCue: row.correction_cue ? String(row.correction_cue) : null,
    }));
  }

  reviewCorrectionSample(sampleId: string, status: Exclude<CorrectionSampleReviewStatus, 'pending'>, note?: string): CorrectionSampleRecord {
    const updatedAt = nowIso();
    const updated = this.withWrite(() => {
      const updateResult = this.db.prepare(`
        UPDATE correction_samples
        SET review_status = ?, updated_at = ?
        WHERE sample_id = ?
      `).run(status, updatedAt, sampleId);
      if (updateResult.changes === 0) {
        return false;
      }
      this.db.prepare(`
        INSERT INTO sample_reviews (sample_id, review_status, note, created_at)
        VALUES (?, ?, ?, ?)
      `).run(sampleId, status, note ?? null, updatedAt);
      return true;
    });
    if (!updated) {
      throw new SampleNotFoundError(sampleId);
    }

    const record = this.db.prepare(`
      SELECT sample_id, session_id, bad_assistant_turn_id, user_correction_turn_id,
             recovery_tool_span_json, diff_excerpt, principle_ids_json, quality_score,
             review_status, export_mode, created_at, updated_at
      FROM correction_samples
      WHERE sample_id = ?
    `).get(sampleId) as Record<string, unknown>;
    if (!record) {
      throw new SampleNotFoundError(`${sampleId} (after update)`);
    }

    // Pain Phase 0 (SPEC PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 §6.4):
    // the rejected-correction pain event write was removed — sample rejection
    // is learning-quality feedback, not host Pain (no correction_rejected
    // pain_events rows are produced by any review surface anymore).

    return {
      sampleId: String(record.sample_id),
      sessionId: String(record.session_id),
      badAssistantTurnId: Number(record.bad_assistant_turn_id),
      userCorrectionTurnId: Number(record.user_correction_turn_id),
      recoveryToolSpanJson: String(record.recovery_tool_span_json),
      diffExcerpt: String(record.diff_excerpt ?? ''),
      principleIdsJson: String(record.principle_ids_json ?? '[]'),
      qualityScore: Number(record.quality_score),
      reviewStatus: record.review_status as CorrectionSampleReviewStatus,
      exportMode: record.export_mode as CorrectionExportMode,
      createdAt: String(record.created_at),
      updatedAt: String(record.updated_at),
    };
  }

  // ── PRI-788 G2: Stage2 待确认信号持久队列（signal_confirmations） ────────────

  /**
   * 入队一条待确认信号。幂等：UNIQUE(user_turn_rowid) 兜底，重复入队是 no-op
   * （同一轮消息只会在队列里出现一次）。id 由 (sessionId, rowid) 确定性派生。
   */
  enqueueSignalConfirmation(input: SignalConfirmationInput): string {
    const id = `sq_${crypto.createHash('sha256')
      .update(`${input.sessionId}:${input.userTurnRowid}`)
      .digest('hex')
      .slice(0, 12)}`;
    this.withWrite(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO signal_confirmations (
          id, session_id, user_turn_rowid, occurrence_id, excerpt,
          terms_json, suggested_type, status, attempts, created_at,
          references_assistant_turn_id, prior_assistant_turn_count,
          assistant_turn_count_known, recent_assistant_turns_json,
          snapshot_captured_at, context_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.sessionId,
        input.userTurnRowid,
        input.occurrenceId,
        input.excerpt,
        // PRI-2053: persist the attribution-bearing set ({correction:[...]}), not
        // a bare array. A bare array cannot say which hits were `correction`
        // class at detection time, and the batch path has no Stage1 snapshot to
        // fall back on.
        JSON.stringify({ correction: input.terms }),
        input.suggestedType,
        input.createdAt,
        // §6.3 detection-time snapshot. Absent values persist as NULL (UNKNOWN).
        input.referencesAssistantTurnId ?? null,
        input.priorAssistantTurnCount ?? null,
        input.assistantTurnCountKnown === true ? 1 : 0,
        // Bounded, sanitized summaries only — never the raw conversation.
        input.recentAssistantTurns && input.recentAssistantTurns.length > 0
          ? JSON.stringify(input.recentAssistantTurns)
          : null,
        input.snapshotCapturedAt ?? null,
        input.contextVersion ?? null,
      );
    });
    return id;
  }

  /** 按 attempts ASC, created_at ASC 取待 Stage-2 确认的 pending 队列（排除已分流至 Pain Inbox / source_revoked / acknowledged_observation 的行）。 */
  listPendingSignalConfirmations(limit: number): SignalConfirmationRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM signal_confirmations
      WHERE status = 'pending'
        AND (resolution IS NULL OR (resolution NOT LIKE 'inbox_%' AND resolution NOT IN ('source_revoked', 'acknowledged_observation')))
      ORDER BY attempts ASC, created_at ASC
      LIMIT ?
    `).all(limit) as Record<string, unknown>[];
    return rows.map(rowToSignalConfirmation);
  }

  /** 确认失败一次：attempts++（仍 pending，可重试）。返回累加后的 attempts。 */
  bumpSignalConfirmationAttempt(id: string): number {
    this.withWrite(() => {
      this.db.prepare(`
        UPDATE signal_confirmations SET attempts = attempts + 1
        WHERE id = ? AND status = 'pending'
      `).run(id);
    });
    const row = this.db.prepare(
      'SELECT attempts FROM signal_confirmations WHERE id = ?',
    ).get(id) as { attempts: number } | undefined;
    return row?.attempts ?? 0;
  }

  /**
   * 终态转移（confirmed/rejected/abandoned）。乐观锁守卫：仅当仍为 pending 时
   * 生效（照 principle_candidates 模式）；返回是否实际转移。
   */
  markSignalConfirmationResult(
    id: string,
    status: Exclude<SignalConfirmationStatus, 'pending'>,
    resolution: string,
  ): boolean {
    const result = this.withWrite(() =>
      this.db.prepare(`
        UPDATE signal_confirmations
        SET status = ?, resolved_at = ?, resolution = ?
        WHERE id = ? AND status = 'pending'
      `).run(status, nowIso(), resolution.slice(0, 500), id),
    );
    return Number(result.changes) > 0;
  }

  /** 经济性：待 Stage-2 确认的 pending 总量（排除 Pain Inbox 候选与已撤回行）。 */
  countPendingSignalConfirmations(): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS n FROM signal_confirmations
      WHERE status = 'pending'
        AND (resolution IS NULL OR (resolution NOT LIKE 'inbox_%' AND resolution NOT IN ('source_revoked', 'acknowledged_observation')))
    `).get() as { n: number };
    return row.n;
  }

  /** SPEC-PD-PAIN-DETECTION-UPGRADE-001 R2: Pain Inbox 待 Owner 确认总量。 */
  countInboxSignalConfirmations(): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS n FROM signal_confirmations
      WHERE status = 'pending'
        AND resolution IN ('inbox_candidate', 'inbox_approving')
    `).get() as { n: number };
    return row.n;
  }

  /**
   * SPEC-PD-PAIN-DETECTION-UPGRADE-001 R2: CAS 分流至 Pain Inbox（保留 status='pending'
   * 以兼容现有 CHECK 约束，通过 resolution='inbox_candidate' 隔离）。
   */
  markSignalConfirmationInboxCandidate(id: string): boolean {
    const result = this.withWrite(() =>
      this.db.prepare(`
        UPDATE signal_confirmations
        SET resolution = 'inbox_candidate'
        WHERE id = ?
          AND status = 'pending'
          AND (resolution IS NULL OR resolution = '')
      `).run(id),
    );
    return Number(result.changes) > 0;
  }

  /**
   * Review round 3 (2026-11-29): the model verdict and its write side-effects
   * must land ATOMICALLY behind the pending guard. Previously
   * markSignalConfirmationResult and markUserTurnCorrection were two separate
   * writes: a revocation sweep running between the batch reader's fetch and
   * the model's return abandoned the signal and cleared the turn's correction
   * cue — and the still-in-flight verdict then re-wrote the cue onto the
   * purged turn (only the turn id was checked), resurrecting revoked material
   * while the signal stayed abandoned. This transaction checks the pending
   * guard and commits BOTH the signal terminal state AND the turn cue
   * correction in one commit; when the signal is no longer pending (swept),
   * NOTHING is written — the caller drops the verdict as a fact-only loss
   * (rc-9) and the sweep's cleared state stands.
   */
  confirmSignalAndMarkTurn(input: {
    id: string;
    status: Exclude<SignalConfirmationStatus, 'pending'>;
    resolution: string;
    userTurnRowid?: number;
    cue?: string | null;
  }): { signalCommitted: boolean; turnUpdated: boolean } {
    // Review round 4: withWrite only holds the FILE lock — the sweep writes
    // this database through its own connection and does not take it, so two
    // bare statements here still committed as two separate autocommit
    // transactions and the sweep could slip between them (clearing the turn
    // cue AFTER the signal flip, before the cue write-back). The two SQL
    // statements now form ONE SQLite transaction: if the sweep commits
    // first, the pending guard below fails and nothing is written (the
    // purged state wins); if this transaction commits first, the sweep sees
    // the complete result afterwards and can still purge the cue (later
    // revocation wins). Ordering-independent correctness.
    return this.withWrite(() => this.db.transaction(() => {
      const signal = this.db.prepare(`
        UPDATE signal_confirmations
        SET status = ?, resolved_at = ?, resolution = ?
        WHERE id = ? AND status = 'pending'
      `).run(input.status, nowIso(), input.resolution.slice(0, 500), input.id);
      const signalCommitted = Number(signal.changes) > 0;
      if (!signalCommitted) {
        // The sweep already terminated this signal — do not touch the turn
        // either; the purged state must win.
        return { signalCommitted: false, turnUpdated: false };
      }
      if (input.userTurnRowid === undefined) {
        return { signalCommitted: true, turnUpdated: false };
      }
      const turn = this.db.prepare(`
        UPDATE user_turns
        SET correction_detected = 1, correction_cue = ?
        WHERE id = ?
      `).run(input.cue ?? null, input.userTurnRowid);
      return { signalCommitted: true, turnUpdated: Number(turn.changes) > 0 };
    })());
  }

  /**
   * Export correction samples to JSONL file.
   *
   * Retention contract (SPEC-PD-TR-001 §1/§5): `correction_samples` is never
   * deleted, but `assistant_turns`/`user_turns` older than the retention window
   * are. Such a sample is still exported — with empty text and
   * `metadata.source_turns_purged = true` — so the sample is never silently
   * dropped from the export (review finding 11).
   *
   * Returns: Analytics data aggregated from trajectory database.
   * Not: Runtime truth or real-time queue state.
   */
  exportCorrections(opts: { mode: CorrectionExportMode; approvedOnly: boolean }): TrajectoryExportResult {
    const rows = this.db.prepare(`
      SELECT cs.sample_id, cs.session_id, cs.recovery_tool_span_json, cs.diff_excerpt, cs.quality_score,
             at.id AS assistant_turn_id,
             at.raw_text AS assistant_raw_text, at.blob_ref AS assistant_blob_ref, at.sanitized_text,
             ut.id AS user_turn_id,
             ut.raw_text AS user_raw_text, ut.blob_ref AS user_blob_ref, ut.correction_cue
      FROM correction_samples cs
      -- LEFT JOIN on purpose: trajectory retention deletes turns older than the
      -- window while correction_samples is never deleted. An INNER JOIN would
      -- silently drop those samples from the export (SPEC-PD-TR-001 review 11).
      LEFT JOIN assistant_turns at ON at.id = cs.bad_assistant_turn_id
      LEFT JOIN user_turns ut ON ut.id = cs.user_correction_turn_id
      WHERE (? = 0 OR cs.review_status = 'approved')
      ORDER BY cs.created_at ASC
    `).all(opts.approvedOnly ? 1 : 0) as Record<string, unknown>[];

    const exportPath = path.join(this.exportDir, `corrections-${Date.now()}-${opts.mode}.jsonl`);
    const lines = rows.map((row) => {
      const assistantRaw = this.restoreRawText(row.assistant_raw_text as string | null, row.assistant_blob_ref as string | null);
      const userRaw = this.restoreRawText(row.user_raw_text as string | null, row.user_blob_ref as string | null);
      const assistantText = opts.mode === 'redacted' ? redactText(assistantRaw) : assistantRaw;
      const userText = opts.mode === 'redacted' ? redactText(userRaw) : userRaw;
      // Explicit signal: the sample survived but its source turns were purged,
      // so instruction/input_context are empty by design, not by corruption.
      const sourceTurnsPurged = row.assistant_turn_id === null || row.user_turn_id === null;
      return JSON.stringify({
        sample_id: row.sample_id,
        session_id: row.session_id,
        instruction: userText,
        input_context: assistantText,
        bad_attempt_summary: String(row.diff_excerpt ?? ''),
        preferred_response: userText,
        labels: {
          correction_cue: row.correction_cue,
          quality_score: row.quality_score,
        },
        metadata: {
          mode: opts.mode,
          recovery_tool_span_json: row.recovery_tool_span_json,
          source_turns_purged: sourceTurnsPurged,
        },
      });
    });

    atomicWriteFileSync(exportPath, `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`);
    this.recordExportAudit('corrections', opts.mode, opts.approvedOnly, exportPath, rows.length);
    return { filePath: exportPath, count: rows.length, mode: opts.mode };
  }

  /**
   * Export analytics data to JSON file.
   *
   * Returns: Analytics data aggregated from trajectory database.
   * Not: Runtime truth or real-time queue state.
   */
  exportAnalytics(): TrajectoryExportResult {
    const payload = {
      generatedAt: nowIso(),
      stats: this.getDataStats(),
      dailyMetrics: this.dailyMetrics(),
      errorClusters: this.db.prepare('SELECT * FROM v_error_clusters').all(),
      principleEffectiveness: this.db.prepare('SELECT * FROM v_principle_effectiveness').all(),
      sampleQueue: this.db.prepare('SELECT * FROM v_sample_queue').all(),
    };
    const exportPath = path.join(this.exportDir, `analytics-${Date.now()}.json`);
    atomicWriteFileSync(exportPath, JSON.stringify(payload, null, 2));
    this.recordExportAudit('analytics', 'raw', true, exportPath, Array.isArray(payload.dailyMetrics) ? payload.dailyMetrics.length : 0);
    return { filePath: exportPath, count: Array.isArray(payload.dailyMetrics) ? payload.dailyMetrics.length : 0 };
  }

  /**
   * Get trajectory database statistics.
   *
   * Returns: Analytics data aggregated from trajectory database.
   * Not: Runtime truth or real-time queue state.
   */
  getDataStats(): TrajectoryDataStats {
    const getCount = (table: string, where?: string) => {
      const sql = where ? `SELECT COUNT(*) as count FROM ${table} WHERE ${where}` : `SELECT COUNT(*) as count FROM ${table}`;
      return Number((this.db.prepare(sql).get() as { count: number }).count);
    };
    const lastIngest = this.db.prepare(`
      SELECT MAX(ts) AS ts FROM (
        SELECT MAX(created_at) AS ts FROM assistant_turns
        UNION ALL SELECT MAX(created_at) AS ts FROM user_turns
        UNION ALL SELECT MAX(created_at) AS ts FROM tool_calls
        UNION ALL SELECT MAX(created_at) AS ts FROM pain_events
      )
    `).get() as { ts: string | null };
    return {
      dbPath: this.dbPath,
      dbSizeBytes: fileSizeIfExists(this.dbPath),
      assistantTurns: getCount('assistant_turns'),
      userTurns: getCount('user_turns'),
      toolCalls: getCount('tool_calls'),
      painEvents: getCount('pain_events'),
      pendingSamples: getCount('correction_samples', `review_status = 'pending'`),
      approvedSamples: getCount('correction_samples', `review_status = 'approved'`),
      blobBytes: this.computeBlobBytes(),
      lastIngestAt: lastIngest.ts ?? null,
    };
  }

  cleanupBlobStorage(): { removedFiles: number; reclaimedBytes: number } {
    return this.pruneUnreferencedBlobs();
  }

  private initSchema(): void {
    const result = applyTrajectorySchema(this.db);
    // Best-effort: surface any warnings from schema initialization (rc-9: no silent fallback).
    // Warnings include failed migrations or view creation issues; surfaced via console.info
    // because TrajectoryDatabase does not have a warnings buffer at this layer.
    for (const w of result.warnings) {
      console.info(`[PD:TrajectoryDatabase] schema init warning: ${w}`);
    }
    this.migrateSchema();
    // PRI-1135: single version-row writer — the same core function used by
    // initTrajectorySchema and, indirectly, every raw host-runtime open path.
    // PRI-1139: the schema_version epoch is now fully internal to the DDL
    // owner (trajectory-schema.ts) — this used to be the last external read,
    // and it only fed a migrateSchema parameter the method never used.
    convergeTrajectorySchemaVersion(this.db);
  }

  private importLegacyArtifacts(): void {
    this.importLegacySessions();
    this.importLegacyEvents();
    this.importLegacyEvolution();
  }

   
  private migrateSchema(): void {
    this.db.exec(`
      DROP VIEW IF EXISTS v_daily_metrics;
      CREATE VIEW IF NOT EXISTS v_daily_metrics AS
      WITH tool_daily AS (
        SELECT
          substr(created_at, 1, 10) AS day,
          COUNT(*) AS tool_calls,
          SUM(CASE WHEN outcome = 'failure' THEN 1 ELSE 0 END) AS failures
        FROM tool_calls
        GROUP BY substr(created_at, 1, 10)
      ),
      correction_daily AS (
        SELECT
          substr(created_at, 1, 10) AS day,
          SUM(CASE WHEN correction_detected = 1 THEN 1 ELSE 0 END) AS user_corrections
        FROM user_turns
        GROUP BY substr(created_at, 1, 10)
      )
      SELECT
        tool_daily.day AS day,
        tool_daily.tool_calls AS tool_calls,
        tool_daily.failures AS failures,
        COALESCE(correction_daily.user_corrections, 0) AS user_corrections
      FROM tool_daily
      LEFT JOIN correction_daily ON correction_daily.day = tool_daily.day;
    `);
  }

  /**
   * Get daily metrics for analytics.
   *
   * Returns: Analytics data aggregated from trajectory database.
   * Not: Runtime truth or real-time queue state.
   */
  private dailyMetrics(): DailyMetricRow[] {
    return this.db.prepare('SELECT * FROM v_daily_metrics ORDER BY day ASC').all() as DailyMetricRow[];
  }

  private importLegacySessions(): void {
    const key = 'legacy:sessions';
    if (this.isImported(key)) return;
    const sessionDir = resolvePdPath(this.workspaceDir, 'SESSION_DIR');
    if (!fs.existsSync(sessionDir)) return;
    for (const file of fs.readdirSync(sessionDir).filter((entry) => entry.endsWith('.json'))) {
      try {
        const content = JSON.parse(fs.readFileSync(path.join(sessionDir, file), 'utf8')) as { sessionId?: string; lastActivityAt?: number };
        if (content.sessionId) {
          const startedAt = typeof content.lastActivityAt === 'number'
            ? new Date(content.lastActivityAt).toISOString()
            : nowIso();
          this.recordSession({ sessionId: content.sessionId, startedAt });
        }
      } catch {
        // Ignore malformed legacy sessions.
      }
    }
    this.markImported(key);
  }

  private importLegacyEvents(): void {
    const key = 'legacy:events';
    if (this.isImported(key)) return;
    const eventsPath = path.join(this.stateDir, 'logs', 'events.jsonl');
    if (!fs.existsSync(eventsPath)) return;
    const raw = fs.readFileSync(eventsPath, 'utf8').trim();
    if (!raw) {
      this.markImported(key);
      return;
    }
    for (const line of raw.split('\n')) {
      try {
        const event = JSON.parse(line) as { type?: string; sessionId?: string; data?: Record<string, unknown>; ts?: string };
        if (event.type === 'pain_signal' && event.sessionId) {
          this.recordPainEvent({
            sessionId: event.sessionId,
            source: String(event.data?.source ?? 'legacy'),
            score: Number(event.data?.score ?? 0),
            reason: typeof event.data?.reason === 'string' ? event.data.reason : null,
            severity: typeof event.data?.severity === 'string' ? event.data.severity : null,
            origin: typeof event.data?.origin === 'string' ? event.data.origin : null,
            confidence: typeof event.data?.confidence === 'number' ? event.data.confidence : null,
            createdAt: event.ts,
          });
        }
        if (event.type === 'trust_change') {
          this.recordTrustChange({
            sessionId: event.sessionId,
            previousScore: Number(event.data?.previousScore ?? 0),
            newScore: Number(event.data?.newScore ?? 0),
            delta: Number(event.data?.delta ?? 0),
            reason: String(event.data?.reason ?? 'legacy'),
            createdAt: event.ts,
          });
        }
        if (event.type === 'gate_block') {
          this.recordGateBlock({
            sessionId: event.sessionId,
            toolName: String(event.data?.toolName ?? 'unknown'),
            filePath: typeof event.data?.filePath === 'string' ? event.data.filePath : null,
            reason: String(event.data?.reason ?? 'legacy'),
            createdAt: event.ts,
          });
        }
      } catch {
        // Ignore malformed legacy events.
      }
    }
    this.markImported(key);
  }

  private importLegacyEvolution(): void {
    const key = 'legacy:evolution';
    if (this.isImported(key)) return;
    const evolutionPath = resolvePdPath(this.workspaceDir, 'EVOLUTION_STREAM');
    if (!fs.existsSync(evolutionPath)) return;
    const raw = fs.readFileSync(evolutionPath, 'utf8').trim();
    if (!raw) {
      this.markImported(key);
      return;
    }
    for (const line of raw.split('\n')) {
      try {
        const event = JSON.parse(line) as { type?: string; data?: Record<string, unknown>; ts?: string };
        this.recordPrincipleEvent({
          principleId: typeof event.data?.principleId === 'string' ? event.data.principleId : null,
          eventType: String(event.type ?? 'legacy'),
          payload: event.data ?? {},
          createdAt: event.ts,
        });
      } catch {
        // Ignore malformed legacy evolution events.
      }
    }
    this.markImported(key);
  }

  private markImported(sourceKey: string): void {
    this.withWrite(() => {
      this.db.prepare(`
        INSERT INTO ingest_checkpoint (source_key, imported_at)
        VALUES (?, ?)
        ON CONFLICT(source_key) DO UPDATE SET imported_at = excluded.imported_at
      `).run(sourceKey, nowIso());
    });
  }

  private isImported(sourceKey: string): boolean {
    const row = this.db.prepare('SELECT source_key FROM ingest_checkpoint WHERE source_key = ?').get(sourceKey);
    return Boolean(row);
  }

  private maybeCreateCorrectionSample(sessionId: string): void {
    const pending = this.db.prepare(`
      SELECT sample_id FROM correction_samples
      WHERE session_id = ? AND review_status = 'pending'
      ORDER BY created_at DESC
      LIMIT 1
    `).get(sessionId) as { sample_id?: string } | undefined;
    if (pending?.sample_id) return;

    const correctionTurn = this.db.prepare(`
      SELECT id, references_assistant_turn_id, correction_cue, raw_text, blob_ref
      FROM user_turns
      WHERE session_id = ? AND correction_detected = 1
      ORDER BY id DESC
      LIMIT 1
    `).get(sessionId) as Record<string, unknown> | undefined;
    if (!correctionTurn || !correctionTurn.references_assistant_turn_id) return;

    // #Phase2b-fix: Tool failure is NOT required for correction samples.
    // User corrections are the highest-fidelity signal — they indicate the agent
    // said or did something wrong, regardless of whether tool calls succeeded.
    // Requiring tool failure excluded the most valuable cases: "agent did something
    // that technically worked but violated a principle or was logically wrong."
    const failedCall = this.db.prepare(`
      SELECT id, tool_name, error_type, error_message
      FROM tool_calls
      WHERE session_id = ? AND outcome = 'failure'
      ORDER BY id DESC
      LIMIT 1
    `).get(sessionId) as Record<string, unknown> | undefined;

    const recentCalls = this.db.prepare(`
      SELECT id, tool_name, outcome
      FROM tool_calls
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT 5
    `).all(sessionId) as Record<string, unknown>[];

    const successfulCalls = recentCalls.filter(c => c.outcome === 'success');

    // Generate sample ID from correction turn + first recent call (or correction id if no calls)
    const refForHash = successfulCalls[0]?.id ?? correctionTurn.id;
    const sampleId = `sample_${crypto.createHash('sha256').update(`${sessionId}:${correctionTurn.id}:${refForHash}`).digest('hex').slice(0, 12)}`;
    const userRawText = this.restoreRawText(correctionTurn.raw_text as string | null, correctionTurn.blob_ref as string | null);

    // Quality scoring: correction cue is always valuable
    // Tool failure adds context (20pts), successful calls add context (up to 15pts)
    // Pure conversation corrections still score 55-75 (high enough to review)
    const qualityScore = [
      correctionTurn.references_assistant_turn_id ? 35 : 0,
      correctionTurn.correction_cue ? 20 : 0,
      failedCall ? 20 : 0,
      Math.min(successfulCalls.length, 3) * 5,
    ].reduce((sum, value) => sum + value, 0);

    // Diff excerpt: prefer user correction text, fallback to error info, fallback to cue
    const diffText = userRawText
      || (failedCall ? String(failedCall.error_message ?? failedCall.error_type ?? failedCall.tool_name) : '')
      || String(correctionTurn.correction_cue ?? 'user correction');

    this.withWrite(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO correction_samples (
          sample_id, session_id, bad_assistant_turn_id, user_correction_turn_id,
          recovery_tool_span_json, diff_excerpt, principle_ids_json, quality_score,
          review_status, export_mode, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'raw', ?, ?)
      `).run(
        sampleId,
        sessionId,
        Number(correctionTurn.references_assistant_turn_id),
        Number(correctionTurn.id),
        safeJson(successfulCalls.map((call) => ({ id: call.id, toolName: call.tool_name, outcome: call.outcome }))),
        summarizeForDiff(diffText),
        '[]',
        qualityScore,
        nowIso(),
        nowIso(),
      );
    });
  }

   
   
  private recordExportAudit(
    exportKind: string,
    mode: CorrectionExportMode,
    approvedOnly: boolean,
    filePath: string,
    rowCount: number,
  ): void {
    this.withWrite(() => {
      this.db.prepare(`
        INSERT INTO exports_audit (export_kind, mode, approved_only, file_path, row_count, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(exportKind, mode, approvedOnly ? 1 : 0, filePath, rowCount, nowIso());
    });
  }

  private storeRawText(kind: 'assistant' | 'user', text: string): { inlineText: string | null; blobRef: string | null; excerpt: string } {
    const excerpt = text.length > 200 ? `${text.slice(0, 197)}...` : text;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= this.blobInlineThresholdBytes) {
      return { inlineText: text, blobRef: null, excerpt };
    }
    const hash = crypto.createHash('sha256').update(text).digest('hex');
    const relativePath = `${kind}-${hash}.txt`;
    const fullPath = path.join(this.blobDir, relativePath);
    if (!fs.existsSync(fullPath)) {
      atomicWriteFileSync(fullPath, text);
    }
    // SPEC-PD-TR-001 §5.1: the open path only schedules orphan-blob pruning
    // when this process has actually produced a blob.
    blobWrittenInProcess = true;
    return { inlineText: null, blobRef: relativePath, excerpt };
  }

  private restoreRawText(inlineText: string | null, blobRef: string | null): string {
    if (inlineText) return inlineText;
    if (!blobRef) return '';
    // Containment guard (F4, 2026-11-29 review): a persisted blob_ref is
    // expected to be `<kind>-<sha256>.txt`, but a tampered or migrated value
    // must never be allowed to address a path outside the blobs directory.
    // Same idiom as the sweep's resolveBlobRefWithin and the console evidence
    // model's read-path guard.
    const resolved = path.resolve(this.blobDir, blobRef);
    const rel = path.relative(path.resolve(this.blobDir), resolved);
    if (blobRef.length === 0 || blobRef.includes('\0') || rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return '';
    }
    return fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '';
  }

  private computeBlobBytes(): number {
    if (!fs.existsSync(this.blobDir)) return 0;
    return fs.readdirSync(this.blobDir).reduce((sum, file) => sum + fileSizeIfExists(path.join(this.blobDir, file)), 0);
  }

  /**
   * SPEC-PD-TR-001 §5.1(b): the open path used to run a two-table blob_ref
   * scan on EVERY construction. Now:
   * - no blob produced by this process ⇒ nothing can be orphaned ⇒ return
   *   without touching the filesystem;
   * - at most once per 24 h, tracked by a marker file next to the database.
   */
  private maybePruneUnreferencedBlobs(): void {
    if (!blobWrittenInProcess) return;
    const markerPath = path.join(this.stateDir, ORPHAN_BLOB_PRUNE_MARKER);
    let lastPruneMs = 0;
    try {
      const raw = fs.readFileSync(markerPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (isStringRecord(parsed) && Object.hasOwn(parsed, 'lastPruneAt')) {
        const value = parsed.lastPruneAt;
        if (typeof value === 'string') {
          const parsedMs = Date.parse(value);
          if (Number.isFinite(parsedMs)) lastPruneMs = parsedMs;
        }
      }
    } catch {
      // Missing/corrupt marker: treat as "never pruned" (one extra sweep).
    }
    const now = Date.now();
    if (lastPruneMs > 0 && now - lastPruneMs < ORPHAN_BLOB_PRUNE_INTERVAL_MS) return;
    try {
      this.pruneUnreferencedBlobs();
      atomicWriteFileSync(markerPath, `${JSON.stringify({ lastPruneAt: new Date(now).toISOString() }, null, 2)}\n`);
    } catch {
      // Pruning is best-effort; it must never fail a database open.
    }
  }

  private pruneUnreferencedBlobs(): { removedFiles: number; reclaimedBytes: number } {
    if (!fs.existsSync(this.blobDir)) {
      return { removedFiles: 0, reclaimedBytes: 0 };
    }

    const referenced = new Set<string>();
    const rows = this.db.prepare(`
      SELECT blob_ref FROM assistant_turns WHERE blob_ref IS NOT NULL
      UNION
      SELECT blob_ref FROM user_turns WHERE blob_ref IS NOT NULL
    `).all() as { blob_ref?: string | null }[];
    for (const row of rows) {
      if (row.blob_ref) referenced.add(String(row.blob_ref));
    }

    const now = Date.now();
    let removedFiles = 0;
    let reclaimedBytes = 0;

    for (const entry of fs.readdirSync(this.blobDir)) {
      if (referenced.has(entry)) continue;
      const fullPath = path.join(this.blobDir, entry);
       
       
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      if (this.orphanBlobGraceMs > 0 && now - stat.mtimeMs < this.orphanBlobGraceMs) continue;
      reclaimedBytes += stat.size;
      removedFiles += 1;
      fs.rmSync(fullPath, { force: true });
    }

    return { removedFiles, reclaimedBytes };
  }

  private withWrite<T>(fn: () => T): T {
    return withLock(this.dbPath, fn, { lockSuffix: '.trajectory.lock', lockStaleMs: 30000 });
  }
}

export class TrajectoryRegistry {
  private static readonly instances = new Map<string, TrajectoryDatabase>();

  static get(workspaceDir: string, opts: Omit<TrajectoryDatabaseOptions, 'workspaceDir'> = {}): TrajectoryDatabase {
    const normalized = path.resolve(workspaceDir);
    const existing = this.instances.get(normalized);
    if (existing) return existing;
    const created = new TrajectoryDatabase({ workspaceDir: normalized, ...opts });
    this.instances.set(normalized, created);
    return created;
  }

  static dispose(workspaceDir: string): void {
    const normalized = path.resolve(workspaceDir);
    const instance = this.instances.get(normalized);
    if (instance) {
      instance.dispose();
      this.instances.delete(normalized);
    }
  }

  static clear(): void {
    for (const instance of this.instances.values()) {
      instance.dispose();
    }
    this.instances.clear();
  }

   
  static use<T>(workspaceDir: string, fn: (_db: TrajectoryDatabase) => T, opts: Omit<TrajectoryDatabaseOptions, 'workspaceDir'> = {}): T {
   
    const normalized = path.resolve(workspaceDir);
    const existing = this.instances.get(normalized);
    if (existing) {
      return fn(existing);
    }

    const transient = new TrajectoryDatabase({ workspaceDir: normalized, ...opts });
    try {
      return fn(transient);
    } finally {
      transient.dispose();
    }
  }
}
