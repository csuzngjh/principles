import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import {
  applyTrajectorySchemaBase,
  sanitizeToolParams,
  sanitizeValue,
} from '@principles/core/runtime';
import { claimFirstWriterProvenance, jsonEvidenceTextEquivalent, linkToolCallToOpportunity, recordCoverageDiagnostic } from '@principles/core/runtime/forward-evidence';
import { forwardObservationScopeAuthorized, inspectForwardObservationAuthorization } from '@principles/core/runtime/forward-observation-scope';
// PRI-1135: the canonical column declaration lives with the DDL owner. Import
// the subpath directly so the public runtime barrel surface stays unchanged.
import { TRAJECTORY_REQUIRED_COLUMNS, convergeTrajectorySchemaVersion, recordEnvironmentSnapshot } from '@principles/core/runtime/trajectory-schema';
import { currentSourceRuleForwardScope, sourceRuleForwardScopeForGrant, SOURCE_RULE_QUALITY_POST_CAPTURE_KIND } from './workspace-source-rule-forward-scope.js';
import type { GovernanceHostKind } from '@principles/core/runtime';
import type { HostEvent, HostEventEmitter, HostEventResult } from '@principles/core/host';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

const MAX_PREVIEW = 500;

export interface ProductionPainEnrichment {
  /** Stable host-supplied occurrence identity for the tool call. */
  eventId?: string;
}

export type PainEnrichmentProvider = (event: HostEvent) => unknown | Promise<unknown>;
export type PainDatabaseFactory = (databasePath: string) => Database.Database;

/** SPEC-CODEX-PAIN-CLOSURE-001 CR-01: a tool result is success, failure or unknown. */
export type ToolOutcomeClassification = 'success' | 'failure' | 'unknown';

interface NormalizedOutcome {
  outcome: ToolOutcomeClassification;
  failure: boolean;
  exitCode: number | null;
  /** Bounded structured reason present when the outcome is unknown (rc-9). */
  unknownReason?: string;
  error?: string;
  durationMs?: number;
  params: unknown;
  result: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  if (!isRecord(value) || !Object.hasOwn(value, key)) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

/**
 * SPEC-CODEX-PAIN-CLOSURE-001 CR-01 (PRI-960): classify a tool result as
 * success / failure / unknown from structured facts only — a missing exit
 * code must never become a fabricated 0, and text-only responses must never
 * be guessed into success or failure by keyword scanning.
 *
 * Verified Codex facts (codex-rs core/src/tools/context.rs): PostToolUse
 * `tool_response` for the shell tool is a plain string (the truncated output
 * text); the exit code is only published to the transcript CommandExecution
 * record. Plain-text responses therefore classify as unknown here and are
 * upgraded later by the consent-gated transcript path (recordVerifiedToolOutcomes).
 *
 * Structured read tools (object/array results without an error field) are a
 * legitimate completion of the tool contract and stay success (SPEC §5.1).
 */
function normalizeOutcome(event: Pick<HostEvent, 'context'>): NormalizedOutcome {
  const { context } = event;
  const envelope = context.toolOutput;
  const result = field(envelope, 'result') ?? envelope;
  const errorValue = field(envelope, 'error') ?? field(result, 'error');
  const error = errorValue === undefined || errorValue === null || errorValue === '' ? undefined : String(errorValue);
  // Exit-code candidates: camelCase AND snake_case at the envelope, result,
  // details and metadata levels (Codex transcript facts arrive snake_case).
  const exitCandidates: unknown[] = [
    field(envelope, 'exitCode'), field(envelope, 'exit_code'),
    field(result, 'exitCode'), field(result, 'exit_code'),
    field(field(result, 'details'), 'exitCode'), field(field(result, 'details'), 'exit_code'),
    field(field(result, 'metadata'), 'exitCode'), field(field(result, 'metadata'), 'exit_code'),
  ];
  const exitCandidate = exitCandidates.find((value) => typeof value === 'number' && Number.isInteger(value));
  const exitCode = typeof exitCandidate === 'number' ? exitCandidate : null;
  const durationValue = field(envelope, 'durationMs');

  let outcome: ToolOutcomeClassification;
  let unknownReason: string | undefined;
  if (error !== undefined) {
    outcome = 'failure';
  } else if (exitCode !== null) {
    outcome = exitCode === 0 ? 'success' : 'failure';
  } else if (typeof envelope === 'string' || typeof result === 'string') {
    outcome = 'unknown';
    unknownReason = 'text_only_response';
  } else if (isRecord(envelope) || Array.isArray(envelope)) {
    outcome = 'success';
  } else {
    outcome = 'unknown';
    unknownReason = 'unconfirmed_result_shape';
  }
  return {
    outcome,
    failure: outcome === 'failure',
    exitCode,
    ...(unknownReason !== undefined ? { unknownReason } : {}),
    ...(error ? { error: error.slice(0, MAX_PREVIEW) } : {}),
    ...(typeof durationValue === 'number' && Number.isFinite(durationValue) && durationValue >= 0 ? { durationMs: durationValue } : {}),
    params: context.toolInput ?? {},
    result,
  };
}

function parseEnrichment(value: unknown): ProductionPainEnrichment | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const eventId = field(value, 'eventId');
  if (eventId !== undefined && (typeof eventId !== 'string' || eventId.trim().length === 0 || eventId.length > 500)) return null;
  return typeof eventId === 'string' ? { eventId } : {};
}

function stable(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') {
      if (value.length <= 2_000) return JSON.stringify(value);
      return JSON.stringify(`${value.slice(0, 700)} ... ${value.slice(-1_295)}`);
    }
    if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
    return JSON.stringify(String(value));
  }
  if (seen.has(value)) return '"[circular]"';
  seen.add(value);
  if (Array.isArray(value)) return `[${value.slice(0, 50).map((item) => stable(item, seen)).join(',')}]`;
  const keys = Object.keys(value).sort().slice(0, 50);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(field(value, key), seen)}`).join(',')}}`;
}

function preview(value: unknown): string | null {
  try {
    const text = stable(value);
    if (text.length <= MAX_PREVIEW) return text;
    // Preserve both head context and tail summary (where test/build outcomes live).
    const marker = ' ... ';
    const avail = MAX_PREVIEW - marker.length;
    const headLen = Math.floor(avail * 0.35);
    const tailLen = avail - headLen;
    return `${text.slice(0, headLen)}${marker}${text.slice(-tailLen)}`;
  } catch {
    return '[result_preview_unavailable]';
  }
}

interface IdentityInput {
  workspaceDir: string;
  sessionId: string;
  turnId?: string;
  toolName?: string;
  source: string;
  canonicalEventId?: string;
  /** Host per-call identity — present only when the host supplies one (see ProductionToolEventFields.toolCallId). */
  toolCallId?: string;
  outcome: NormalizedOutcome;
  sanitizedParams: Record<string, unknown>;
}

function ids(input: IdentityInput): { eventId: string } {
  const { outcome, sanitizedParams, canonicalEventId } = input;
  // The toolCallId key is included ONLY when the host supplied one, so the
  // canonical string of a no-call-id host is byte-identical to the historical
  // derivation (persisted rows stay replay-stable across the upgrade).
  const canonical = stable({
    workspaceDir: path.resolve(input.workspaceDir),
    sessionId: input.sessionId,
    turnId: input.turnId ?? null,
    toolName: input.toolName,
    source: input.source,
    suppliedEventId: canonicalEventId ?? null,
    ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
    params: sanitizedParams,
    result: sanitizeValue(outcome.result, 0, input.workspaceDir),
    error: outcome.error ?? null,
    exitCode: outcome.exitCode,
    failure: outcome.failure,
  });
  const digest = createHash('sha256').update(canonical).digest('hex');
  return { eventId: `host_${digest}` };
}

/**
 * The canonical correction-pain identity derivation (SPEC §10/§12): deterministic,
 * content-derived, retry-safe — replacing the legacy random `correction_<traceId>`
 * ids. The identity is scoped by a stable OCCURRENCE identity supplied by the
 * host (Codex hostTurnId / OpenClaw per-session turn index), so:
 *   - a retry / live+transcript replay of the SAME real occurrence → same pain;
 *   - the same correction text in a LATER real turn → a NEW pain occurrence.
 * The raw text participates only in the in-memory hash — it is never persisted
 * (the persistence boundary sanitizes it; see governance-signal-admission).
 */
export function deriveProductionCorrectionPainIdentity(fields: {
  workspaceDir: string;
  sessionId: string;
  /** Stable occurrence identity of the real correction event (host turn id / per-session turn index). */
  occurrenceId: string;
  text: string;
}): { eventId: string; painId: string } {
  const canonical = stable({
    workspaceDir: path.resolve(fields.workspaceDir),
    sessionId: fields.sessionId,
    occurrenceId: fields.occurrenceId,
    source: 'user_correction',
    text: fields.text,
  });
  const digest = createHash('sha256').update(canonical).digest('hex');
  return { eventId: `host_${digest}`, painId: `pain_host_${digest}` };
}


// PRI-1135: the canonical required-column declaration now lives in core
// (TRAJECTORY_REQUIRED_COLUMNS); this module keeps no second copy.

function pragmaField(row: unknown, key: string): unknown {
  return isRecord(row) && Object.hasOwn(row, key) ? Object.getOwnPropertyDescriptor(row, key)?.value : undefined;
}

function hasCanonicalIndexPredicate(db: Database.Database): boolean {
  const row: unknown = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get('idx_pain_events_canonical_pain_id');
  const sql = pragmaField(row, 'sql');
  if (typeof sql !== 'string' || sql.length === 0 || sql.length > 2_000) return false;
  const normalized = sql
    .replace(/["'`]/g, '')
    .replace(/\[|\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/;$/, '')
    .toUpperCase();
  const whereIndex = normalized.indexOf(' WHERE ');
  return whereIndex >= 0 && normalized.slice(whereIndex + 7) === 'CANONICAL_PAIN_ID IS NOT NULL';
}

function hasCanonicalSchema(db: Database.Database): boolean {
  for (const [table, required] of Object.entries(TRAJECTORY_REQUIRED_COLUMNS)) {
    const rows: unknown[] = db.prepare(`PRAGMA table_info(${table})`).all();
    const actual = new Map<string, string>();
    for (const row of rows) {
      const name = pragmaField(row, 'name');
      const type = pragmaField(row, 'type');
      if (typeof name !== 'string' || typeof type !== 'string') return false;
      actual.set(name, type.toUpperCase());
    }
    for (const [name, type] of Object.entries(required)) {
      if (actual.get(name) !== type) return false;
    }
    // GFI-COMPLETE-REMOVAL-001: a v1 database still carrying the retired GFI
    // columns is NOT canonical, even though every required column is present.
    // Without this check the raw open path judged v1 as canonical and the
    // physical schema stayed at v1 forever.
    if (table === 'tool_calls' && (actual.has('gfi_before') || actual.has('gfi_after'))) return false;
  }
  const indexes: unknown[] = db.prepare('PRAGMA index_list(pain_events)').all();
  const canonical = indexes.find((row) => pragmaField(row, 'name') === 'idx_pain_events_canonical_pain_id');
  if (pragmaField(canonical, 'unique') !== 1 || pragmaField(canonical, 'partial') !== 1) return false;
  if (!hasCanonicalIndexPredicate(db)) return false;
  const indexColumns: unknown[] = db.prepare('PRAGMA index_info(idx_pain_events_canonical_pain_id)').all();
  if (indexColumns.length !== 1 || pragmaField(indexColumns[0], 'name') !== 'canonical_pain_id') return false;
  // Preparing the exact production statements proves syntax/column readiness
  // without executing mutation or invoking host enrichment side effects.
  db.prepare('SELECT 1 FROM tool_calls WHERE session_id = ? AND tool_use_id = ?');
  db.prepare('SELECT 1 FROM tool_calls WHERE session_id = ? AND tool_name = ? AND params_json = ? AND outcome = ? AND exit_code IS ? AND error_message IS ? AND result_preview IS ?');
  db.prepare('SELECT 1 FROM pain_events WHERE canonical_pain_id = ?');
  db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at');
  db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, duration_ms, exit_code, error_type, error_message, params_json, result_preview, created_at, tool_use_id, project_dir) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  db.prepare('INSERT INTO pain_events (session_id, source, score, reason, severity, origin, confidence, text, canonical_pain_id, runtime_task_id, host_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  // PD Phase 1.5: the forward-evidence statements this module WRITES. The
  // probes are enforced on WRITABLE opens only: read-only opens (historical
  // snapshot analysis, golden fixtures) legitimately read pre-Phase-1.5
  // databases whose rows carry NULL turn_id, and demanding the new columns
  // there would degrade every honest read-only analysis path. Writable opens
  // converge the schema first (convergeTrajectorySchemaVersion), so a failure
  // here still means the column is truly absent.
  if (!db.readonly) {
    db.prepare('SELECT 1 FROM tool_calls WHERE session_id = ? AND turn_id = ?');
    db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, duration_ms, exit_code, error_type, error_message, params_json, result_preview, created_at, tool_use_id, project_dir, host_kind, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    db.prepare('INSERT INTO environment_snapshots (session_id, capture_kind, host_kind, host_version, runtime_version, agent_config_digest, model_config_digest, repo_commit, workspace_state_digest, feature_flags_digest, capture_schema_version, captured_at, payload_json, payload_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  }
  return true;
}

/** One host-verified tool outcome (SPEC-CODEX-PAIN-CLOSURE-001 CR-01). */
export interface VerifiedToolOutcomeInput {
  /** Host tool-call id — the join key written by the live PostToolUse path. */
  readonly toolUseId: string;
  /** Host turn/run identity required for exact v4 correlation; absent stays unlinked. */
  readonly hostTurnId?: string;
  readonly toolName: string;
  readonly params?: unknown;
  /** Verified process exit code from the host's authoritative tool-fact record. */
  readonly exitCode: number;
  readonly outputPreview?: string;
  /**
   * PRI-1378: the transcript record's OWN timestamp that proved this outcome
   * (ISO-8601 UTC; the writer validates before use). When present, an
   * INSERTed row is stamped with the recorded event time instead of the
   * replay/write time, so a from-zero re-read never passes replay time off
   * as event time. Absent/untrustworthy → the row keeps the write-time stamp.
   */
  readonly nativeRecordedAt?: string;
}

export type VerifiedToolOutcomeStatus =
  | { status: 'updated'; id: number }
  | { status: 'inserted'; id: number }
  | { status: 'skipped_final'; id: number; reason: 'outcome_already_final' }
  | { status: 'unavailable'; reason: 'trajectory_db_not_found' | 'trajectory_write_failed' | `trajectory_write_failed:${string}` | `trajectory_migration_failed:${string}` };

/**
 * PRI-1378: validated transcript-record timestamp for evidence-row stamping.
 * Accepts only the exact ISO-8601 UTC shape the decoder reads from records
 * (same strictness as the store's nativeUserMessageTime gate); anything else
 * yields null and the caller keeps the write-time stamp — a replayed row never
 * invents a time it cannot prove.
 */
const NATIVE_RECORDED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
function validatedNativeRecordTime(value: string | undefined, writeAt: string): string | null {
  if (typeof value !== 'string' || !NATIVE_RECORDED_AT_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  // The record has already occurred when the verified outcome is written.
  // Never let a future source clock extend retention or appear as new work.
  if (!Number.isFinite(ms) || ms > Date.parse(writeAt)) return null;
  const canonical = new Date(ms).toISOString();
  // All trajectory range queries compare ISO UTC TEXT at millisecond resolution.
  return canonical.slice(0, 19) === value.slice(0, 19) ? canonical : null;
}

/**
 * SPEC-CODEX-PAIN-CLOSURE-001 CR-01: upgrade the live-hook observation of a
 * tool call with the host-verified final result (exit code) read through the
 * existing authorized transcript-facts path. Only rows still recorded as
 * `unknown` (text-only live response) are upgraded — a structured live fact
 * is never overwritten. Missing live rows are inserted so the verified fact
 * is durable even when the live hook never fired.
 */
export function recordVerifiedToolOutcomes(args: {
  workspaceDir: string;
  sessionId: string;
  outcomes: readonly VerifiedToolOutcomeInput[];
  painDatabaseFactory?: PainDatabaseFactory;
  /** SPEC R2: producer host attribution stamped onto inserted rows (upgraded rows keep their original stamp). */
  hostKind?: string;
}): VerifiedToolOutcomeStatus[] {
  const results: VerifiedToolOutcomeStatus[] = [];
  if (args.outcomes.length === 0) return results;
  const dbPath = resolveTrajectoryDbPath(args.workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return args.outcomes.map(() => ({ status: 'unavailable', reason: 'trajectory_db_not_found' }));
  }
  let db: Database.Database | undefined;
  try {
    db = openSqliteDatabase(dbPath, { wal: false, ...(args.painDatabaseFactory ? { factory: args.painDatabaseFactory } : {}) });
    // Workspaces whose trajectory.db only ever carried the governance tables
    // (no live PostToolUse writer ran yet) lack tool_calls: apply the one
    // canonical base schema before upgrading (idempotent, DDL authority stays
    // with core's trajectory-schema).
    const hasToolCalls = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tool_calls'").get() !== undefined);
    if (!hasToolCalls) applyTrajectorySchemaBase(db);
    // GFI-COMPLETE-REMOVAL-001: the raw open path never applied the canonical
    // migration for a pre-existing (v1) tool_calls table. Fail LOUDLY here:
    // returning statuses that look successful while the legacy GFI columns
    // survive would hide the bug (rc-9).
    try {
      convergeTrajectorySchemaVersion(db);
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
      const reason: `trajectory_migration_failed:${string}` = `trajectory_migration_failed:${detail}`;
      return args.outcomes.map(() => ({ status: 'unavailable', reason }));
    }
    // Review R3/P2: a KNOWN host's call identity includes its attribution.
    // The lookup matches ONLY rows of the same host — a colliding row from
    // another host (or an unattributed legacy row) is a DIFFERENT record: the
    // caller inserts its own row instead of swallowing or claiming it.
    // Callers without a hostKind keep the historical match-any semantics
    // (explicit compat contract, asserted by tests).
    const findByToolUseId = args.hostKind !== undefined
      ? db.prepare('SELECT id, outcome, turn_id, tool_name, params_json FROM tool_calls WHERE session_id = ? AND tool_use_id = ? AND host_kind = ? ORDER BY id LIMIT 1')
      : db.prepare('SELECT id, outcome, turn_id, tool_name, params_json FROM tool_calls WHERE session_id = ? AND tool_use_id = ? ORDER BY id LIMIT 1');
    const findFullKeyCandidates = args.hostKind !== undefined
      ? db.prepare(`SELECT id, outcome, turn_id, tool_name, params_json FROM tool_calls
        WHERE session_id = ? AND tool_use_id = ? AND host_kind = ?
        ORDER BY CASE WHEN turn_id = ? THEN 0 WHEN turn_id IS NULL THEN 1 ELSE 2 END, id LIMIT 4`)
      : null;
    const upgradeUnknown = db.prepare("UPDATE tool_calls SET outcome = ?, exit_code = ?, result_preview = COALESCE(?, result_preview), turn_id = COALESCE(turn_id, ?) WHERE id = ? AND outcome = 'unknown'");
    const insertVerified = db.prepare('INSERT INTO tool_calls (session_id, tool_name, outcome, duration_ms, exit_code, error_type, error_message, params_json, result_preview, created_at, tool_use_id, host_kind, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const upsertSession = db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at');
    const createdAt = new Date().toISOString();
    const database = db;
    database.transaction(() => {
      // Authorization is part of the durable write boundary. Checking it only
      // before schema convergence would leave a revocation/expiry window while
      // the database is opened and migrated.
      const forwardAuthorizedAtWrite = forwardObservationScopeAuthorized(args.workspaceDir, args.hostKind);
      for (const input of args.outcomes) {
        if (typeof input.exitCode !== 'number' || !Number.isInteger(input.exitCode)) continue;
        const finalOutcome = input.exitCode === 0 ? 'success' : 'failure';
        const sanitizedParams = sanitizeToolParams(input.params ?? {}, args.workspaceDir);
        const inputParamsJson = stable(sanitizedParams);
        let candidate: { id: number; outcome: string; turn_id: string | null; tool_name?: unknown; params_json?: unknown } | undefined;
        if (args.hostKind !== undefined && input.hostTurnId !== undefined && findFullKeyCandidates !== null) {
          const candidates = findFullKeyCandidates.all(args.sessionId, input.toolUseId, args.hostKind, input.hostTurnId) as { id: number; outcome: string; turn_id: string | null; tool_name?: unknown; params_json?: unknown }[];
          const exactRow = candidates.find((row) => row.turn_id === input.hostTurnId);
          // The host-native exact tuple (session+turn+call id) is the
          // identity authority. Params are evidence content and may serialize
          // differently between live hooks and transcript replay; canonical
          // JSON equivalence therefore decides compatibility. When content is
          // actually contradictory and a forward opportunity can consume the row,
          // verified evidence is preserved separately so the linker quarantines
          // the ambiguity instead of borrowing either projection. Tool-name mismatch remains
          // incompatible.
          const forwardOpportunityAtRisk = forwardAuthorizedAtWrite
            ? database.prepare('SELECT 1 AS ok FROM observation_opportunities WHERE host_kind = ? AND host_session_id = ? AND turn_id = ? AND native_tool_call_id = ? LIMIT 1').get(args.hostKind, args.sessionId, input.hostTurnId, input.toolUseId) !== undefined
            : false;
          const evidenceParamsCompatible = (storedParams: unknown): boolean => {
            // Outside a forward opportunity this preserves the legacy verified-outcome
            // reconciliation contract. Once an exact forward opportunity can consume
            // the row, contradictory partial evidence must not be silently merged.
            if (!forwardOpportunityAtRisk) return true;
            if (storedParams === null || storedParams === undefined) return true;
            return typeof storedParams === 'string' && jsonEvidenceTextEquivalent(storedParams, inputParamsJson);
          };
          const exact = exactRow !== undefined && exactRow.tool_name === input.toolName && evidenceParamsCompatible(exactRow.params_json) ? exactRow : undefined;
          const hasDifferentKnownTurn = candidates.some((row) => row.turn_id !== null && row.turn_id !== input.hostTurnId);
          const nullTurnCandidates = candidates.filter((row) => row.turn_id === null);
          // Exact full identity wins. A SINGLE NULL-turn partial may be
          // upgraded only when no same-call-id reuse evidence exists in another
          // known turn; otherwise the partial row is ambiguous and the verified
          // full key must remain a separate write.
          const solePartial = !hasDifferentKnownTurn && nullTurnCandidates.length === 1 && candidates.length === 1 ? nullTurnCandidates[0] : undefined;
          candidate = exact ?? (solePartial !== undefined && solePartial.tool_name === input.toolName && evidenceParamsCompatible(solePartial.params_json) ? solePartial : undefined);
        } else {
          candidate = (args.hostKind !== undefined
            ? findByToolUseId.get(args.sessionId, input.toolUseId, args.hostKind)
            : findByToolUseId.get(args.sessionId, input.toolUseId)) as { id: number; outcome: string; turn_id: string | null; tool_name?: unknown; params_json?: unknown } | undefined;
        }
        // A verified full key must not consume a row from a reused call id in
        // another known turn. Such rows stay unlinked evidence.
        const existing = input.hostTurnId !== undefined && candidate !== undefined && candidate.turn_id !== null && candidate.turn_id !== input.hostTurnId
          ? undefined
          : candidate;
        const boundedPreview = typeof input.outputPreview === 'string' && input.outputPreview.length > 0
          ? sanitizeValue(input.outputPreview, 0, { workspaceDir: args.workspaceDir, preview: 'output' })
          : null;
        if (existing !== undefined) {
          if (existing.outcome === 'unknown') {
            upgradeUnknown.run(finalOutcome, input.exitCode, boundedPreview, input.hostTurnId ?? null, existing.id);
            if (args.hostKind !== undefined && forwardAuthorizedAtWrite) {
              linkToolCallToOpportunity(database, {
                hostKind: args.hostKind,
                sessionId: args.sessionId,
                turnId: input.hostTurnId ?? null,
                toolCallId: input.toolUseId,
                toolCallRowid: existing.id,
                outcome: finalOutcome,
                toolName: input.toolName,
                paramsJson: typeof existing.params_json === 'string' ? existing.params_json : inputParamsJson,
                evidenceAt: createdAt,
              });
            }
            results.push({ status: 'updated', id: existing.id });
          } else {
            if (args.hostKind !== undefined && forwardAuthorizedAtWrite) {
              // A verified final outcome that contradicts an already-final
              // same-key row must invalidate any derived exact link. Calling
              // the linker lets it compare the durable row with the claimed
              // verified outcome; identical redelivery remains idempotent.
              linkToolCallToOpportunity(database, {
                hostKind: args.hostKind,
                sessionId: args.sessionId,
                turnId: input.hostTurnId ?? null,
                toolCallId: input.toolUseId,
                toolCallRowid: existing.id,
                outcome: finalOutcome,
                toolName: input.toolName,
                paramsJson: typeof existing.params_json === 'string' ? existing.params_json : inputParamsJson,
                evidenceAt: createdAt,
              });
            }
            results.push({ status: 'skipped_final', id: existing.id, reason: 'outcome_already_final' });
          }
          continue;
        }
        upsertSession.run(args.sessionId, createdAt, createdAt);
        // PRI-1378: an INSERTed replay row carries the recorded EVENT time when
        // the transcript record proved one — the replay/write time must not
        // pass itself off as the event time. Provenance and opportunity-link
        // timestamps keep `createdAt`: they describe when PD wrote, not when
        // the action happened. Live-row upgrades are untouched (frozen contract:
        // an UPDATE never rewrites the row's original write time).
        const rowCreatedAt = validatedNativeRecordTime(input.nativeRecordedAt, createdAt) ?? createdAt;
        // GFI-COMPLETE-REMOVAL-001 follow-up: commit 62e2cab15 dropped the two
        // retired GFI columns from this INSERT but left their placeholder
        // arguments behind, so every verified-outcome write threw
        // "Too many parameter values were provided". Keep the values aligned
        // with the 12 remaining columns.
        const info = insertVerified.run(args.sessionId, input.toolName, finalOutcome, null, input.exitCode, null, null, stable(sanitizedParams), boundedPreview, rowCreatedAt, input.toolUseId, args.hostKind ?? null, input.hostTurnId ?? null);
        const rowid = Number(info.lastInsertRowid);
        if (args.hostKind !== undefined && forwardAuthorizedAtWrite) {
          claimFirstWriterProvenance(database, {
            hostKind: args.hostKind,
            sessionId: args.sessionId,
            writerKind: 'verified_outcome_ingestion',
            evidenceTable: 'tool_calls',
            evidenceRowid: rowid,
            sourceEventIdentity: { sessionId: args.sessionId, turnId: input.hostTurnId ?? null, toolCallId: input.toolUseId },
            inceptionStatus: 'UNKNOWN',
            identityCompleteness: input.hostTurnId !== undefined ? 'complete' : 'incomplete',
            writeTime: createdAt,
          });
          linkToolCallToOpportunity(database, {
            hostKind: args.hostKind,
            sessionId: args.sessionId,
            turnId: input.hostTurnId ?? null,
            toolCallId: input.toolUseId,
            toolCallRowid: rowid,
            outcome: finalOutcome,
            toolName: input.toolName,
            paramsJson: inputParamsJson,
            evidenceAt: createdAt,
          });
        }
        results.push({ status: 'inserted', id: rowid });
      }
    }).immediate();
  } catch (error) {
    const reason: `trajectory_write_failed:${string}` = `trajectory_write_failed:${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`;
    // The transaction is all-or-nothing. Entries pushed inside the transaction
    // are not durable once it throws, so retaining them would report rolled-back
    // writes as verified successes.
    results.length = 0;
    for (let i = 0; i < args.outcomes.length; i += 1) results.push({ status: 'unavailable', reason });
  } finally {
    try { db?.close(); } catch { /* write result already determined; cleanup is best-effort */ }
  }
  return results;
}

/**
 * Shared production tool-call evidence handler.
 *
 * Records the real host tool call in `trajectory.db` (tool_calls) and emits the
 * receipt event. Phase A retired the legacy automatic Pain admission that used
 * to ride on this path: a technical tool failure is trajectory + health
 * evidence, never an Owner-pain by itself.
 *
 * PRI-640: host attribution is supplied by the host adapter that constructs
 * this shared handler (OpenClaw / Codex adapters) — never guessed inside the
 * writer. Omitted -> NULL (unknown).
 */
/**
 * K9: the single project-root authority for evidence writes. Shared by the
 * after-tool row writer (`project_dir` + `params_json` convergence) and the
 * pre-gate opportunity writer so both sanitize against the same root; a
 * mismatch would make Pre/Post evidence look contradictory. An empty
 * projectDir counts as absent (`path.resolve('')` would silently pick the hook
 * process cwd).
 */
export function resolveEvidenceProjectRoot(projectDir: string | undefined, workspaceDir: string): string {
  return path.resolve(projectDir !== undefined && projectDir.trim().length > 0 ? projectDir : workspaceDir);
}

export function createProductionPainEvidenceHandler(options: { painEnrichmentProvider?: PainEnrichmentProvider; painDatabaseFactory?: PainDatabaseFactory; hostKind?: GovernanceHostKind; projectDir?: string; events?: HostEventEmitter } = {}) {
  return async (event: HostEvent): Promise<HostEventResult> => {
    // PRI-750: shared-path tool event with the host's natural turn/tool ids
    // (Codex turn_id → runId, tool_use_id → toolCallId) so receipt events
    // carry a turn-level anchor in the same events_*.jsonl format as the
    // OpenClaw path. Emitted BEFORE the trajectory-db availability gate so
    // the receipt chain stays observable even when the trajectory store is
    // unavailable. Emission failure must not block the tool result — it
    // degrades to an observable warning (rc-9). Optional port: absent means
    // no-op (the OpenClaw plugin path emits its own tool events).
    let emissionWarning: string | undefined;
    try {
      const earlyOutcome = normalizeOutcome(event);
      options.events?.recordToolCall(event.context.sessionId, {
        toolName: event.context.toolName ?? '',
        ...(earlyOutcome.error ? { error: earlyOutcome.error } : {}),
        ...(earlyOutcome.exitCode !== null && earlyOutcome.exitCode !== 0 ? { exitCode: earlyOutcome.exitCode } : {}),
        ...(event.context.turnId !== undefined ? { runId: event.context.turnId } : {}),
        ...(event.context.toolCallId !== undefined ? { toolCallId: event.context.toolCallId } : {}),
      });
    } catch (err) {
      emissionWarning = `receipt_event_write_failed:${err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200)}`;
    }

    const dbPath = resolveTrajectoryDbPath(event.context.workspaceDir);
    if (!fs.existsSync(dbPath)) {
      return { decision: 'observe', source: event.source, warnings: [...(emissionWarning ? [emissionWarning] : []), 'trajectory_db_not_found'], metadata: { outcome: 'unavailable', duplicate: false, nextAction: 'initialize the selected PD workspace before retrying the hook' } };
    }

    let db: Database.Database | undefined;
    try {
      db = openSqliteDatabase(dbPath, { wal: false, ...(options.painDatabaseFactory ? { factory: options.painDatabaseFactory } : {}) });
      // Clean-Slate: pre-baseline databases fail closed before any write.
      // Corruption remains a database-availability failure rather than a
      // schema-version refusal.
      try {
        convergeTrajectorySchemaVersion(db);
      } catch (error) {
        const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
        db.close();
        db = undefined;
        if (!detail.includes('schema_version_incompatible')) {
          return { decision: 'observe', source: event.source, warnings: [...(emissionWarning ? [emissionWarning] : []), `trajectory_database_unavailable:${detail}`], metadata: { outcome: 'unavailable', duplicate: false, nextAction: 'inspect or repair the selected PD trajectory database' } };
        }
        return { decision: 'observe', source: event.source, warnings: [...(emissionWarning ? [emissionWarning] : []), `trajectory_schema_incompatible:${detail}`], metadata: { outcome: 'unavailable', duplicate: false, nextAction: 'back up the workspace if needed, then run pd runtime init --confirm to initialize a new baseline database' } };
      }
      if (!hasCanonicalSchema(db)) {
        db.close();
        db = undefined;
        return { decision: 'observe', source: event.source, warnings: [...(emissionWarning ? [emissionWarning] : []), 'trajectory_schema_invalid'], metadata: { outcome: 'unavailable', duplicate: false, nextAction: 'run the supported PD workspace migration' } };
      }
    } catch (error) {
      try { db?.close(); } catch { /* best-effort cleanup of an unusable handle */ }
      return { decision: 'observe', source: event.source, warnings: [...(emissionWarning ? [emissionWarning] : []), `trajectory_database_unavailable:${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`], metadata: { outcome: 'unavailable', duplicate: false, nextAction: 'inspect or repair the selected PD trajectory database' } };
    }

    const warnings: string[] = [];
    let enrichment: ProductionPainEnrichment | null;
    try {
      enrichment = parseEnrichment(await options.painEnrichmentProvider?.(event));
    } catch (error) {
      warnings.push(`pain_enrichment_failed:${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`);
      enrichment = null;
    }
    if (!enrichment) {
      try { db.close(); } catch { /* no business write occurred */ }
      return { decision: 'observe', source: event.source, warnings: [...(emissionWarning ? [emissionWarning] : []), ...(warnings.length > 0 ? warnings : ['pain_enrichment_invalid'])], metadata: { outcome: 'unavailable', duplicate: false, nextAction: 'inspect host tool-call enrichment input' } };
    }

    const outcome = normalizeOutcome(event);
    // K9: params are converged against the PROJECT directory (the value stored
    // in tool_calls.project_dir) so project-internal targets survive as
    // project-relative paths. Hosts whose governance workspace differs from the
    // project (Codex, WorkBuddy) must supply projectDir; without it the root
    // degrades to the governance workspace observably (rc-9), never silently.
    const projectRoot = resolveEvidenceProjectRoot(options.projectDir, event.context.workspaceDir);
    if ((options.hostKind === 'codex' || options.hostKind === 'workbuddy') && (options.projectDir === undefined || options.projectDir.trim().length === 0)) {
      warnings.push('project_dir_unavailable:host adapter supplied no projectDir; project_dir and path convergence fell back to the governance workspace, so project-internal paths are stored as <path:basename>. nextAction: pass the host cwd as projectDir when constructing the host runtime');
    }
    const sanitizedParams = sanitizeToolParams(outcome.params, projectRoot);
    const toolName = event.context.toolName ?? '';
    const { eventId } = ids({
      workspaceDir: event.context.workspaceDir,
      sessionId: event.context.sessionId,
      ...(event.context.turnId !== undefined ? { turnId: event.context.turnId } : {}),
      ...(toolName !== undefined ? { toolName } : {}),
      source: event.source,
      ...(enrichment.eventId ? { canonicalEventId: enrichment.eventId } : {}),
      // I1: the host's real call identity participates when supplied —
      // distinct call ids are distinct events; a same-call-id redelivery
      // derives the same identity and stays idempotent. Absent → historical
      // content-derived identity (no fabricated precision).
      ...(event.context.toolCallId !== undefined ? { toolCallId: event.context.toolCallId } : {}),
      outcome,
      sanitizedParams,
    });
    const createdAt = new Date().toISOString();
    const paramsJson = stable(sanitizedParams);
    const resultPreview = preview({ eventId, result: sanitizeValue(outcome.result, 0, { workspaceDir: event.context.workspaceDir, preview: 'output' }) });
    let duplicate = false;
    let identityConflict = false;

    try {
      db.transaction(() => {
        // Re-read authorization inside the immediate write transaction. The
        // enrichment provider is asynchronous host I/O; a marker valid before
        // that await may have expired, been deleted, or been replaced by the
        // time the durable write begins. Forward evidence must follow the
        // authorization state at the write boundary, not the earlier hook
        // entry point.
        const writeGrant = inspectForwardObservationAuthorization(event.context.workspaceDir, options.hostKind);
        const forwardAuthorizedAtWrite = writeGrant.ok;
        // CR-01: the host tool-call id is the stable join key for the
        // consent-gated transcript upgrade (recordVerifiedToolOutcomes);
        // content-shape probing stays the fallback for hosts without ids.
        // Review R3/P2: for a known host the identity is host-scoped — a
        // colliding row from ANOTHER host (or an unattributed legacy row) is
        // NOT this delivery's duplicate, so both hosts keep independent
        // records instead of the second being swallowed.
        if (event.context.toolCallId !== undefined) {
          // Versioned exact correlation key: session + host-native turn +
          // tool-use id when the host supplied a turn. Partial NULL-turn rows
          // may be upgraded only when they are the SINGLE compatible candidate.
          // Evidence that the host reused the same call id in another turn is
          // ambiguity: never consume the partial row and never exact-link by
          // proximity or content shape.
          let existingRow: unknown;
          let ambiguousIdentity = false;
          if (options.hostKind !== undefined && event.context.turnId !== undefined) {
            const candidates = db.prepare('SELECT id, tool_name, outcome, duration_ms, exit_code, error_message, params_json, result_preview, turn_id FROM tool_calls WHERE session_id = ? AND tool_use_id = ? AND host_kind = ? ORDER BY CASE WHEN turn_id = ? THEN 0 WHEN turn_id IS NULL THEN 1 ELSE 2 END, id LIMIT 5')
              .all(event.context.sessionId, event.context.toolCallId, options.hostKind, event.context.turnId);
            const exact = candidates.find((row) => isRecord(row) && row.turn_id === event.context.turnId);
            if (exact !== undefined) {
              existingRow = exact;
            } else {
              const nullTurn = candidates.filter((row) => isRecord(row) && (row.turn_id ?? null) === null);
              const differentTurn = candidates.filter((row) => isRecord(row) && row.turn_id !== null && row.turn_id !== event.context.turnId);
              const solePartial = differentTurn.length === 0 && nullTurn.length === 1 && candidates.length === 1 ? nullTurn[0] : undefined;
              if (solePartial !== undefined && isRecord(solePartial) && solePartial.tool_name === toolName && jsonEvidenceTextEquivalent(String(solePartial.params_json), paramsJson)) {
                existingRow = solePartial;
              } else if (candidates.length > 0) {
                ambiguousIdentity = true;
              }
            }
          } else if (options.hostKind !== undefined) {
            const candidates = db.prepare('SELECT id, tool_name, outcome, duration_ms, exit_code, error_message, params_json, result_preview, turn_id FROM tool_calls WHERE session_id = ? AND tool_use_id = ? AND host_kind = ? ORDER BY id LIMIT 5')
              .all(event.context.sessionId, event.context.toolCallId, options.hostKind);
            existingRow = candidates.length === 1 ? candidates[0] : undefined;
            ambiguousIdentity = candidates.length > 1;
          } else {
            existingRow = db.prepare('SELECT id, tool_name, outcome, duration_ms, exit_code, error_message, params_json, result_preview, turn_id FROM tool_calls WHERE session_id = ? AND tool_use_id = ?').get(event.context.sessionId, event.context.toolCallId);
          }
          if (ambiguousIdentity && forwardAuthorizedAtWrite) {
            recordCoverageDiagnostic(db, {
              hostKind: options.hostKind ?? null,
              sessionId: event.context.sessionId,
              eventKind: 'after_tool_call',
              diagnosticKind: 'tool_call_identity_ambiguous',
              reason: 'multiple same-call-id candidates exist; incomplete/reused identity is not consumed or exact-linked',
              sourceEventIdentity: { sessionId: event.context.sessionId, turnId: event.context.turnId ?? null, toolCallId: event.context.toolCallId },
            });
            warnings.push('tool_call_identity_ambiguous:multiple same-call-id candidates; evidence preserved without exact reuse');
          }
          const existing = isRecord(existingRow) ? existingRow : undefined;
          if (existing !== undefined) {
            duplicate = true;
            // partial-to-full upgrade: one compatible NULL-turn row receives
            // the host turn key in place. Mutable outcome finalization is
            // upgraded only while the stored outcome is still unknown; a final
            // verified fact is never overwritten by lower-confidence live text.
            if ((existing.turn_id ?? null) === null
              && event.context.turnId !== undefined
              && existing.tool_name === toolName
              && jsonEvidenceTextEquivalent(String(existing.params_json), paramsJson)) {
              if (existing.outcome === 'unknown' && outcome.outcome !== 'unknown') {
                db.prepare('UPDATE tool_calls SET turn_id = ?, outcome = ?, exit_code = ?, error_message = ?, result_preview = ? WHERE id = ?')
                  .run(event.context.turnId, outcome.outcome, outcome.exitCode ?? null, outcome.error ?? null, resultPreview, Number(existing.id));
                existing.outcome = outcome.outcome;
                existing.exit_code = outcome.exitCode ?? null;
                existing.error_message = outcome.error ?? null;
                existing.result_preview = resultPreview;
              } else {
                db.prepare('UPDATE tool_calls SET turn_id = ? WHERE id = ?')
                  .run(event.context.turnId, Number(existing.id));
              }
              existing.turn_id = event.context.turnId;
            }
            // Same physical host-call identity is idempotent only when the
            // evidence content agrees. A same-id/different-content delivery is
            // a conflict: preserve the first evidence and surface the anomaly
            // rather than splitting the call or overwriting history.
            // CR-01 upgrades a live `unknown` row in place when verified
            // transcript evidence arrives. Receiving that same original
            // low-confidence live observation again must not be misclassified
            // as a conflict merely because the durable row is now final. The
            // schema has no separate first-delivery fingerprint, so this
            // direction ignores mutable outcome/exit/preview finalization
            // facts while still comparing immutable call facts below.
            const verifiedUpgradeReplay = outcome.outcome === 'unknown' && existing.outcome !== 'unknown';
            const incompleteTurnEvidence = (existing.turn_id ?? null) === null || (event.context.turnId ?? null) === null;
            identityConflict = existing.tool_name !== toolName
              || ((existing.duration_ms ?? null) !== null && (outcome.durationMs ?? null) !== null && existing.duration_ms !== outcome.durationMs)
              || !jsonEvidenceTextEquivalent(String(existing.params_json), paramsJson)
              || (!incompleteTurnEvidence && existing.turn_id !== event.context.turnId)
              || (!incompleteTurnEvidence && !verifiedUpgradeReplay && (
                existing.outcome !== outcome.outcome
                || (existing.exit_code ?? null) !== (outcome.exitCode ?? null)
                || (existing.error_message ?? null) !== (outcome.error ?? null)
                || existing.result_preview !== resultPreview
              ));
            if (identityConflict) {
              warnings.push('tool_call_identity_conflict:same host toolCallId delivered with different evidence content; original row preserved');
              if (options.hostKind !== undefined && forwardAuthorizedAtWrite) {
                linkToolCallToOpportunity(db, {
                  hostKind: options.hostKind,
                  sessionId: event.context.sessionId,
                  turnId: event.context.turnId ?? null,
                  toolCallId: event.context.toolCallId ?? null,
                  toolCallRowid: Number(existing.id),
                  outcome: outcome.outcome,
                  toolName,
                  paramsJson,
                  evidenceAt: createdAt,
                });
              }
            } else if (options.hostKind !== undefined && forwardAuthorizedAtWrite) {
              linkToolCallToOpportunity(db, {
                hostKind: options.hostKind,
                sessionId: event.context.sessionId,
                turnId: event.context.turnId ?? null,
                toolCallId: event.context.toolCallId ?? null,
                toolCallRowid: Number(existing.id),
                outcome: String(existing.outcome),
                toolName,
                paramsJson,
                evidenceAt: createdAt,
              });
            }
            return;
          }
        }
        // Review R3/P2: the content-shape fallback dedup is host-scoped the
        // same way — identical content from two hosts is two records. It is
        // only a fallback for hosts WITHOUT a physical call id: once the host
        // supplies toolCallId, a different id is a different physical call even
        // when the bounded content fingerprint happens to match.
        if (event.context.toolCallId === undefined
          && (options.hostKind !== undefined
            ? db.prepare('SELECT 1 FROM tool_calls WHERE session_id = ? AND tool_name = ? AND params_json = ? AND outcome = ? AND exit_code IS ? AND error_message IS ? AND result_preview IS ? AND host_kind = ?').get(event.context.sessionId, toolName, paramsJson, outcome.outcome, outcome.exitCode, outcome.error ?? null, resultPreview, options.hostKind)
            : db.prepare('SELECT 1 FROM tool_calls WHERE session_id = ? AND tool_name = ? AND params_json = ? AND outcome = ? AND exit_code IS ? AND error_message IS ? AND result_preview IS ?').get(event.context.sessionId, toolName, paramsJson, outcome.outcome, outcome.exitCode, outcome.error ?? null, resultPreview)) !== undefined) {
          duplicate = true;
          return;
        }
        db.prepare(`INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at`).run(event.context.sessionId, createdAt, createdAt);
        const insertedToolCall = db.prepare(`INSERT INTO tool_calls (session_id, tool_name, outcome, duration_ms, exit_code, error_type, error_message, params_json, result_preview, created_at, tool_use_id, project_dir, host_kind, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(event.context.sessionId, toolName, outcome.outcome, outcome.durationMs ?? null, outcome.exitCode, outcome.error ? outcome.error.split(/[\s:]/, 1)[0] : null, outcome.error ?? null, paramsJson, resultPreview, createdAt, event.context.toolCallId ?? null, projectRoot, options.hostKind ?? null, event.context.turnId ?? null);
        const toolCallRowid = Number(insertedToolCall.lastInsertRowid);
        if (options.hostKind !== undefined && forwardAuthorizedAtWrite && event.context.sessionId !== 'openclaw:session-unavailable') {
          claimFirstWriterProvenance(db, {
            hostKind: options.hostKind,
            sessionId: event.context.sessionId,
            writerKind: 'live_tool_call',
            evidenceTable: 'tool_calls',
            evidenceRowid: toolCallRowid,
            sourceEventIdentity: { sessionId: event.context.sessionId, turnId: event.context.turnId ?? null, toolCallId: event.context.toolCallId ?? null },
            inceptionStatus: 'UNKNOWN',
            identityCompleteness: event.context.turnId !== undefined && event.context.toolCallId !== undefined ? 'complete' : 'incomplete',
            writeTime: createdAt,
          });
          const correlation = linkToolCallToOpportunity(db, {
            hostKind: options.hostKind,
            sessionId: event.context.sessionId,
            turnId: event.context.turnId ?? null,
            toolCallId: event.context.toolCallId ?? null,
            toolCallRowid,
            outcome: outcome.outcome,
            toolName,
            paramsJson,
            evidenceAt: createdAt,
          });
          // Only a first native, exactly-linked Post written under this
          // purpose can introduce its provenance. Duplicate and transcript
          // backfill branches cannot collect a new generation retroactively.
          if (correlation.status === 'linked' && correlation.opportunityId !== undefined) {
            const grant = sourceRuleForwardScopeForGrant(writeGrant, options.hostKind);
            const time = Date.parse(createdAt);
            if (grant && time >= grant.effectiveAtMs && time < grant.expiresAtMs
              && currentSourceRuleForwardScope(event.context.workspaceDir, options.hostKind)?.generationDigest === grant.generationDigest) {
              // Quality metadata is optional for the tool event itself.
              // Losing it must not roll back the ordinary Post or its pain evidence.
              db.exec('SAVEPOINT source_rule_quality_receipt');
              try {
                recordEnvironmentSnapshot(db, {
                  captureKind: SOURCE_RULE_QUALITY_POST_CAPTURE_KIND,
                  captureSchemaVersion: 'pd-source-rule-quality-tool-completion.v1',
                  capturedAt: createdAt,
                  sessionId: event.context.sessionId,
                  hostKind: options.hostKind,
                  opportunityId: correlation.opportunityId,
                  authorizationGenerationDigest: grant.generationDigest,
                  payload: {},
                });
              } catch {
                db.exec('ROLLBACK TO source_rule_quality_receipt');
                warnings.push('source_rule_quality_receipt_unavailable');
              } finally {
                db.exec('RELEASE source_rule_quality_receipt');
              }
            }
          }
          let quarantinedExactAssociation = false;
          if (event.context.turnId === undefined && event.context.toolCallId !== undefined) {
            // A newly inserted turn-less row cannot be attributed to a host
            // turn. If an exact association for the same host/session/call id
            // already exists, that durable ambiguity affects the old exact
            // link too. Re-run the exact linker inside this same transaction
            // instead of leaving a stale linked_exact cache alive merely
            // because the turn-less evidence arrived after the exact row.
            const exactAssociations = db.prepare(`SELECT opportunity_id, turn_id, tool_call_rowid FROM observation_opportunities
              WHERE host_kind = ? AND host_session_id = ? AND native_tool_call_id = ?
                AND turn_id IS NOT NULL AND tool_call_rowid IS NOT NULL AND correlation_status = 'linked_exact'`)
              .all(options.hostKind, event.context.sessionId, event.context.toolCallId);
            for (const associationRow of exactAssociations) {
              if (!isRecord(associationRow) || typeof associationRow.turn_id !== 'string' || typeof associationRow.tool_call_rowid !== 'number') continue;
              const evidenceRow: unknown = db.prepare('SELECT outcome, tool_name, params_json FROM tool_calls WHERE rowid = ?').get(associationRow.tool_call_rowid);
              if (!isRecord(evidenceRow) || typeof evidenceRow.outcome !== 'string' || typeof evidenceRow.tool_name !== 'string') continue;
              const relink = linkToolCallToOpportunity(db, {
                hostKind: options.hostKind,
                sessionId: event.context.sessionId,
                turnId: associationRow.turn_id,
                toolCallId: event.context.toolCallId,
                toolCallRowid: associationRow.tool_call_rowid,
                outcome: evidenceRow.outcome,
                toolName: evidenceRow.tool_name,
                ...(typeof evidenceRow.params_json === 'string' ? { paramsJson: evidenceRow.params_json } : {}),
                evidenceAt: createdAt,
              });
              quarantinedExactAssociation ||= relink.status === 'conflict';
            }
          }
          // Incomplete/orphan exact correlation is a normal coverage state for
          // hosts whose Pre identity is unavailable and is already persisted in
          // observation_coverage_diagnostics. Do not turn every otherwise
          // successful Post write into a user-visible hook degradation; only a
          // same-key evidence conflict is anomalous enough to surface here.
          if (correlation.status === 'conflict' || quarantinedExactAssociation) warnings.push('forward_post_correlation_conflict');
        }
        // PRI-1333 P0-2 cutover: PostToolUse must not mint legacy session-first
        // research snapshots. Event-scoped before_tool_call captures are owned
        // by forward-observation.ts; historical NULL-linked rows remain read-only.
        // The dedupe probes above must hold the write lock before reading:
        // otherwise two processes can both observe no row and both insert the
        // same physical redelivery. `.immediate()` serializes that check-write
        // critical section without introducing a second writer mechanism.
      }).immediate();
    } catch (error) {
      return { decision: 'observe', source: event.source, warnings: [...(emissionWarning ? [emissionWarning] : []), `trajectory_write_failed:${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`], metadata: { outcome: outcome.outcome, duplicate: false, nextAction: 'inspect the workspace trajectory database and retry' } };
    } finally {
      try { db.close(); } catch { /* write result already determined; cleanup is best-effort */ }
    }

    return {
      decision: 'observe',
      source: event.source,
      ...(emissionWarning || warnings.length > 0 ? { warnings: [...(emissionWarning ? [emissionWarning] : []), ...warnings] } : {}),
      metadata: {
        eventId, outcome: outcome.outcome, ...(outcome.unknownReason !== undefined ? { outcomeReason: outcome.unknownReason } : {}), exitCode: outcome.exitCode, duplicate, ...(identityConflict ? { identityConflict: true } : {}),
      } };
  };
}

export { hasCanonicalSchema as hasProductionPainSchema };
