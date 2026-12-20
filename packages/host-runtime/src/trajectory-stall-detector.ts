/**
 * Trajectory Stall Detector — SPEC-PD-PAIN-DETECTION-UPGRADE-001 R4 (W5).
 *
 * Detects repeated tool-failure loops ("spinning in place") and routes them
 * strictly to the Owner-confirmable Pain Inbox (`governance_signal_admissions`
 * with `signal_kind = 'trajectory_stall'`, `decision = 'inbox_candidate'`).
 * Never writes directly to `pain_events`.
 *
 * Architectural invariants (TD-PD-PAIN-DETECTION-UPGRADE-001 §2.5 / W5):
 * 1. Cross-table deterministic ordering for Codex & WorkBuddy:
 *    `tool_calls` is joined to `governance_observations` via
 *    `(host_kind, root_session_id = session_id, tool_use_id)` with
 *    `kind = 'tool_call'` and `retention_class IN ('operational', 'promoted')`.
 *    If ANY tool call in the candidate window matches 0 or >1 observation rows,
 *    lacks `tool_use_id`, or has `source_order IS NULL`, returns
 *    `status: 'unknown_incomplete'` and skips — NEVER falls back to
 *    `tool_calls.created_at`.
 *    OpenClaw real-time in-process detection may use `orderMode: 'openclaw_realtime'`
 *    which orders directly by monotonic `tc.id DESC` (+ `tc.turn_id`).
 * 2. Structured infrastructure failure classification & null-error degradation:
 *    `classifyToolFailureOrigin()` distinguishes `'infrastructure'`,
 *    `'actionable_failure'`, and `'unknown'`. Backfilled rows whose
 *    `error_type` and `error_message` are both NULL and whose structured
 *    facts / preview do not prove a non-infrastructure failure degrade to
 *    `'unknown'` and break the streak.
 * 3. Isolation & target path requirement:
 *    Strictly isolated by `(host_kind, session_id)`. Both `'success'` and
 *    `'unknown'` outcomes, `'infrastructure'` / `'unknown'` failure origins,
 *    and missing `normalizedTargetPath` break the consecutive streak.
 *    Requires `>= 3` consecutive actionable failures with the same
 *    `(toolName, normalizedTargetPath)` fingerprint.
 */

import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { readSourceMaterialAuthorization } from './source-material-authorization.js';
import type { ObservationDatabaseFactory } from './governance-observation-store.js';

export const DEFAULT_STALL_WINDOW_SIZE = 8;
export const DEFAULT_STALL_MIN_CONSECUTIVE = 3;
export const MAX_STALL_INBOX_PER_SESSION = 2;

export type StallHostKind = 'codex' | 'workbuddy' | 'openclaw';
export type ToolFailureOrigin = 'infrastructure' | 'actionable_failure' | 'unknown';

export interface ClassifyToolFailureOriginInput {
  readonly outcome?: string | null;
  readonly errorType?: string | null;
  readonly errorMessage?: string | null;
  readonly resultPreview?: string | null;
  readonly sanitizedToolFactsJson?: string | null;
}

export interface DetectTrajectoryStallInput {
  readonly workspaceDir: string;
  readonly hostKind: StallHostKind;
  readonly sessionId: string;
  /**
   * 'cross_table' (default for Codex/WorkBuddy): requires unique join to
   * `governance_observations` with non-null `source_order`.
   * 'openclaw_realtime': uses monotonic `tool_calls.id DESC` for OpenClaw.
   */
  readonly orderMode?: 'cross_table' | 'openclaw_realtime';
  readonly minConsecutive?: number;
  readonly windowSize?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type DetectTrajectoryStallResult =
  | {
      readonly status: 'stall_detected';
      readonly hostKind: StallHostKind;
      readonly sessionId: string;
      readonly fingerprint: string;
      readonly toolName: string;
      readonly targetPath: string;
      readonly consecutiveFailures: number;
      readonly toolCallIds: readonly number[];
      readonly latestToolCallId: number;
      readonly rolloutIdentity: string;
    }
  | {
      readonly status: 'no_stall';
      readonly reason: string;
    }
  | {
      readonly status: 'unknown_incomplete';
      readonly reason: string;
    };

export interface AdmitTrajectoryStallResult {
  readonly ok: boolean;
  readonly disposition:
    | 'inbox_candidate'
    | 'already_exists'
    | 'session_cap_reached'
    | 'no_stall'
    | 'unknown_incomplete'
    | 'unauthorized'
    | 'db_unavailable';
  readonly logicalObservationKey?: string;
  readonly reason?: string;
}

export interface ScanWorkspaceStallsInput {
  readonly workspaceDir: string;
  readonly maxSessionsPerHost?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export interface ScanWorkspaceStallsReport {
  readonly scannedSessions: number;
  readonly admittedInboxCandidates: number;
  readonly skippedUnknownIncomplete: number;
  readonly skippedUnauthorized: number;
  readonly scanError?: string;
}

interface RawToolCallRow {
  readonly id: number;
  readonly tool_name: string;
  readonly outcome: string;
  readonly error_type: string | null;
  readonly error_message: string | null;
  readonly params_json: string;
  readonly result_preview: string | null;
  readonly tool_use_id: string | null;
  readonly turn_id: string | null;
}

interface RawObsMatchRow {
  readonly rollout_identity: string;
  readonly source_order: number | null;
  readonly source_ordinal: number | null;
  readonly sanitized_tool_facts_json: string | null;
}

interface OrderedToolCall {
  readonly id: number;
  readonly toolName: string;
  readonly outcome: string;
  readonly errorType: string | null;
  readonly errorMessage: string | null;
  readonly paramsJson: string;
  readonly resultPreview: string | null;
  readonly sanitizedToolFactsJson: string | null;
  readonly sourceOrder: number;
  readonly sourceOrdinal: number;
  readonly rolloutIdentity: string;
}

const INFRASTRUCTURE_ERROR_PATTERNS: readonly RegExp[] = [
  /\bprovider_failure\b/i,
  /\brate_limit\b/i,
  /\brate[\s_-]?limit(ed|ing)?\b/i,
  /\btoo many requests\b/i,
  /\bhttp\s*429\b|\bstatus[:=\s]+429\b|\b429\b/i,
  /\bnetwork_timeout\b/i,
  /\betimedout\b/i,
  /\beconnreset\b/i,
  /\beconnrefused\b/i,
  /\benotfound\b/i,
  /\bsocket hang up\b/i,
  /\bupstream_timeout\b/i,
  /\bgateway timeout\b/i,
  /\bservice unavailable\b/i,
  /\boverloaded_error\b/i,
  /\bquota_exceeded\b|\binsufficient_quota\b/i,
  /\bauth_error\b|\bunauthorized\b|\bhttp\s*401\b|\bhttp\s*403\b/i,
  /\bhttp\s*(502|503|504)\b|\bstatus[:=\s]+(502|503|504)\b/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(name) !== undefined
  );
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function matchesInfrastructurePattern(text: string): boolean {
  return INFRASTRUCTURE_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

function extractStructuredToolFacts(rawJson: string | null | undefined): {
  readonly texts: string[];
  readonly hasActionableFailureSignal: boolean;
} {
  if (!rawJson) return { texts: [], hasActionableFailureSignal: false };
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed)) return { texts: [], hasActionableFailureSignal: false };
    const facts = isRecord(parsed.facts) ? parsed.facts : parsed;
    const texts: string[] = [];
    for (const key of ['errorType', 'error_type', 'errorMessage', 'error_message', 'error', 'stderr', 'message', 'summary', 'reason']) {
      const val = nonEmptyString(facts[key]);
      if (val !== null) texts.push(val);
    }
    const exitCode =
      typeof facts.exitCode === 'number'
        ? facts.exitCode
        : typeof facts.exit_code === 'number'
          ? facts.exit_code
          : null;
    const hasNonZeroExit = exitCode !== null && exitCode !== 0;
    return {
      texts,
      hasActionableFailureSignal: hasNonZeroExit || texts.length > 0,
    };
  } catch {
    return { texts: [], hasActionableFailureSignal: false };
  }
}

/**
 * Pure failure origin classifier (TD §2.5 / W5).
 *
 * - Infrastructure/network/provider/rate-limit/auth errors -> 'infrastructure'
 * - Backfilled rows with NULL errorType & errorMessage and no concrete failure
 *   evidence in sanitizedToolFactsJson or resultPreview -> 'unknown'
 * - Concrete non-infrastructure failure evidence -> 'actionable_failure'
 */
export function classifyToolFailureOrigin(input: ClassifyToolFailureOriginInput): ToolFailureOrigin {
  if (input.outcome !== undefined && input.outcome !== null && input.outcome !== 'failure') {
    return 'unknown';
  }

  const errorType = nonEmptyString(input.errorType);
  const errorMessage = nonEmptyString(input.errorMessage);
  const resultPreview = nonEmptyString(input.resultPreview);
  const structured = extractStructuredToolFacts(input.sanitizedToolFactsJson);

  const allTexts: string[] = [];
  if (errorType !== null) allTexts.push(errorType);
  if (errorMessage !== null) allTexts.push(errorMessage);
  allTexts.push(...structured.texts);
  if (resultPreview !== null) allTexts.push(resultPreview);

  for (const text of allTexts) {
    if (matchesInfrastructurePattern(text)) {
      return 'infrastructure';
    }
  }

  if (errorType === null && errorMessage === null) {
    // W5 null-error degradation: only treat as actionable if structured facts
    // or result preview explicitly show a concrete failure signal.
    if (structured.hasActionableFailureSignal) {
      return 'actionable_failure';
    }
    if (resultPreview !== null && /\b(failed|exception|enoent|syntaxerror|typeerror|exit code [1-9]\d*|traceback)\b|\berror\s*:/i.test(resultPreview)) {
      return 'actionable_failure';
    }
    return 'unknown';
  }

  return 'actionable_failure';
}

export function extractNormalizedTargetPath(paramsJson: string): string | null {
  if (!paramsJson) return null;
  try {
    const parsed: unknown = JSON.parse(paramsJson);
    if (!isRecord(parsed)) return null;
    const candidates = [
      parsed.file_path,
      parsed.filePath,
      parsed.path,
      parsed.target_path,
      parsed.targetPath,
      parsed.filename,
      parsed.file,
      parsed.target,
    ];
    for (const candidate of candidates) {
      const val = nonEmptyString(candidate);
      if (val !== null) {
        return val.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
      }
    }
  } catch {
    return null;
  }
  return null;
}

function isRawToolCallRow(value: unknown): value is RawToolCallRow {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'number' &&
    typeof value.tool_name === 'string' &&
    typeof value.outcome === 'string' &&
    (value.error_type === null || typeof value.error_type === 'string') &&
    (value.error_message === null || typeof value.error_message === 'string') &&
    typeof value.params_json === 'string' &&
    (value.result_preview === null || typeof value.result_preview === 'string') &&
    (value.tool_use_id === null || typeof value.tool_use_id === 'string') &&
    (value.turn_id === null || typeof value.turn_id === 'string')
  );
}

function isRawObsMatchRow(value: unknown): value is RawObsMatchRow {
  if (!isRecord(value)) return false;
  return (
    typeof value.rollout_identity === 'string' &&
    (value.source_order === null || typeof value.source_order === 'number') &&
    (value.source_ordinal === null || typeof value.source_ordinal === 'number') &&
    (value.sanitized_tool_facts_json === null || typeof value.sanitized_tool_facts_json === 'string')
  );
}

function evaluateOrderedWindow(params: {
  readonly orderedDesc: readonly OrderedToolCall[];
  readonly hostKind: StallHostKind;
  readonly sessionId: string;
  readonly minConsecutive: number;
}): DetectTrajectoryStallResult {
  const { orderedDesc, hostKind, sessionId, minConsecutive } = params;
  if (orderedDesc.length < minConsecutive) {
    return { status: 'no_stall', reason: 'insufficient_tool_calls' };
  }

  let activeFingerprint: string | null = null;
  let activeToolName = '';
  let activeTargetPath = '';
  let rolloutIdentity = '';
  const streakIds: number[] = [];

  for (const call of orderedDesc) {
    // Both 'success' and 'unknown' (or any non-'failure') break the streak.
    if (call.outcome !== 'failure') {
      break;
    }

    const origin = classifyToolFailureOrigin({
      outcome: call.outcome,
      errorType: call.errorType,
      errorMessage: call.errorMessage,
      resultPreview: call.resultPreview,
      sanitizedToolFactsJson: call.sanitizedToolFactsJson,
    });
    if (origin !== 'actionable_failure') {
      break;
    }

    const targetPath = extractNormalizedTargetPath(call.paramsJson);
    if (targetPath === null) {
      break;
    }

    const toolName = call.toolName.trim().toLowerCase();
    const fingerprint = `${toolName}::${targetPath}`;

    if (activeFingerprint === null) {
      activeFingerprint = fingerprint;
      activeToolName = call.toolName.trim();
      activeTargetPath = targetPath;
      ({ rolloutIdentity } = call);
      streakIds.push(call.id);
    } else if (activeFingerprint === fingerprint) {
      streakIds.push(call.id);
    } else {
      break;
    }
  }

  if (activeFingerprint !== null && streakIds.length >= minConsecutive) {
    const [latestToolCallId] = streakIds;
    if (latestToolCallId !== undefined) {
      return {
        status: 'stall_detected',
        hostKind,
        sessionId,
        fingerprint: activeFingerprint,
        toolName: activeToolName,
        targetPath: activeTargetPath,
        consecutiveFailures: streakIds.length,
        toolCallIds: streakIds,
        latestToolCallId,
        rolloutIdentity: rolloutIdentity || `${hostKind}:${sessionId}`,
      };
    }
  }

  return { status: 'no_stall', reason: 'streak_below_threshold' };
}

/**
 * Evaluate whether `(hostKind, sessionId)` is currently in a repeated-failure
 * trajectory stall. Pure read; never mutates the DB.
 */
export function detectTrajectoryStallForSession(
  input: DetectTrajectoryStallInput,
): DetectTrajectoryStallResult {
  const minConsecutive = Math.max(2, input.minConsecutive ?? DEFAULT_STALL_MIN_CONSECUTIVE);
  const windowSize = Math.max(minConsecutive, input.windowSize ?? DEFAULT_STALL_WINDOW_SIZE);
  const orderMode =
    input.orderMode ?? (input.hostKind === 'openclaw' ? 'openclaw_realtime' : 'cross_table');

  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);
  if (!input.databaseFactory && !fs.existsSync(dbPath)) {
    return { status: 'no_stall', reason: 'trajectory_db_absent' };
  }

  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, {
      readonly: true,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });

    if (!tableExists(db, 'tool_calls')) {
      return { status: 'no_stall', reason: 'tool_calls_table_absent' };
    }

    if (orderMode === 'openclaw_realtime') {
      const rawRows: unknown = db
        .prepare(
          `SELECT id, tool_name, outcome, error_type, error_message,
                  params_json, result_preview, tool_use_id, turn_id
           FROM tool_calls
           WHERE host_kind = ? AND session_id = ?
           ORDER BY id DESC
           LIMIT ?`,
        )
        .all(input.hostKind, input.sessionId, windowSize);
      const rows = Array.isArray(rawRows) ? rawRows.filter(isRawToolCallRow) : [];
      const ordered: OrderedToolCall[] = rows.map((r) => ({
        id: r.id,
        toolName: r.tool_name,
        outcome: r.outcome,
        errorType: r.error_type,
        errorMessage: r.error_message,
        paramsJson: r.params_json,
        resultPreview: r.result_preview,
        sanitizedToolFactsJson: null,
        sourceOrder: r.id,
        sourceOrdinal: r.id,
        rolloutIdentity: `${input.hostKind}:${input.sessionId}`,
      }));
      return evaluateOrderedWindow({ orderedDesc: ordered, hostKind: input.hostKind, sessionId: input.sessionId, minConsecutive });
    }

    // Cross-table deterministic ordering (W5): requires `governance_observations`
    if (!tableExists(db, 'governance_observations')) {
      return { status: 'unknown_incomplete', reason: 'governance_observations_absent' };
    }

    const rawToolCalls: unknown = db
      .prepare(
        `SELECT id, tool_name, outcome, error_type, error_message,
                params_json, result_preview, tool_use_id, turn_id
         FROM tool_calls
         WHERE host_kind = ? AND session_id = ?`,
      )
      .all(input.hostKind, input.sessionId);
    const toolCalls = Array.isArray(rawToolCalls) ? rawToolCalls.filter(isRawToolCallRow) : [];
    if (toolCalls.length === 0) {
      return { status: 'no_stall', reason: 'no_tool_calls' };
    }

    const obsStmt = db.prepare(
      `SELECT rollout_identity, source_order, source_ordinal, sanitized_tool_facts_json
       FROM governance_observations
       WHERE host_kind = ?
         AND root_session_id = ?
         AND tool_use_id = ?
         AND kind = 'tool_call'
         AND retention_class IN ('operational', 'promoted')`,
    );

    const joined: OrderedToolCall[] = [];
    for (const tc of toolCalls) {
      const toolUseId = nonEmptyString(tc.tool_use_id);
      if (toolUseId === null) {
        return { status: 'unknown_incomplete', reason: 'missing_tool_use_id' };
      }
      const rawMatches: unknown = obsStmt.all(input.hostKind, input.sessionId, toolUseId);
      const matches = Array.isArray(rawMatches) ? rawMatches.filter(isRawObsMatchRow) : [];
      if (matches.length !== 1) {
        return {
          status: 'unknown_incomplete',
          reason: matches.length === 0 ? 'observation_join_missing' : 'observation_join_ambiguous',
        };
      }
      const [match] = matches;
      if (!match || match.source_order === null) {
        return { status: 'unknown_incomplete', reason: 'missing_source_order' };
      }
      joined.push({
        id: tc.id,
        toolName: tc.tool_name,
        outcome: tc.outcome,
        errorType: tc.error_type,
        errorMessage: tc.error_message,
        paramsJson: tc.params_json,
        resultPreview: tc.result_preview,
        sanitizedToolFactsJson: match.sanitized_tool_facts_json,
        sourceOrder: match.source_order,
        sourceOrdinal: match.source_ordinal ?? tc.id,
        rolloutIdentity: match.rollout_identity,
      });
    }

    // Sort by true execution order DESC (source_order DESC, COALESCE(source_ordinal, tc.id) DESC)
    joined.sort((a, b) => {
      if (b.sourceOrder !== a.sourceOrder) return b.sourceOrder - a.sourceOrder;
      if (b.sourceOrdinal !== a.sourceOrdinal) return b.sourceOrdinal - a.sourceOrdinal;
      return b.id - a.id;
    });

    const latestWindow = joined.slice(0, windowSize);
    return evaluateOrderedWindow({ orderedDesc: latestWindow, hostKind: input.hostKind, sessionId: input.sessionId, minConsecutive });
  } catch {
    return { status: 'unknown_incomplete', reason: 'trajectory_read_error' };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Detect a trajectory stall for `(hostKind, sessionId)` and, if confirmed and
 * authorized, write an Inbox-only candidate (`decision = 'inbox_candidate'`)
 * into `governance_signal_admissions`.
 */
export function detectAndAdmitTrajectoryStall(
  input: DetectTrajectoryStallInput,
): AdmitTrajectoryStallResult {
  const authz = readSourceMaterialAuthorization({
    workspaceDir: input.workspaceDir,
    hostKind: input.hostKind,
  });
  if (authz.status !== 'authorized') {
    return { ok: true, disposition: 'unauthorized', reason: authz.reason };
  }

  const detection = detectTrajectoryStallForSession(input);
  if (detection.status === 'no_stall') {
    return { ok: true, disposition: 'no_stall', reason: detection.reason };
  }
  if (detection.status === 'unknown_incomplete') {
    return { ok: true, disposition: 'unknown_incomplete', reason: detection.reason };
  }

  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);
  if (!input.databaseFactory && !fs.existsSync(dbPath)) {
    return { ok: false, disposition: 'db_unavailable', reason: 'trajectory_db_absent' };
  }

  const nowIso = (input.now ?? new Date()).toISOString();
  const logicalObservationKey = `stall:${detection.hostKind}:${detection.sessionId}:${detection.fingerprint}:${detection.latestToolCallId}`;

  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, {
      wal: false,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });

    if (!tableExists(db, 'governance_signal_admissions')) {
      return { ok: false, disposition: 'db_unavailable', reason: 'gsa_table_absent' };
    }

    const existing: unknown = db
      .prepare('SELECT 1 FROM governance_signal_admissions WHERE logical_observation_key = ? LIMIT 1')
      .get(logicalObservationKey);
    if (existing !== undefined) {
      return { ok: true, disposition: 'already_exists', logicalObservationKey };
    }

    const activeCountRow: unknown = db
      .prepare(
        `SELECT COUNT(*) AS n
         FROM governance_signal_admissions
         WHERE host_kind = ?
           AND root_session_id = ?
           AND signal_kind = 'trajectory_stall'
           AND decision IN ('inbox_candidate', 'inbox_approving')`,
      )
      .get(detection.hostKind, detection.sessionId);
    const activeCount =
      isRecord(activeCountRow) && typeof activeCountRow.n === 'number' ? activeCountRow.n : 0;
    if (activeCount >= MAX_STALL_INBOX_PER_SESSION) {
      return { ok: true, disposition: 'session_cap_reached', logicalObservationKey };
    }

    const excerpt = `${detection.toolName} failed ${detection.consecutiveFailures} consecutive times on ${detection.targetPath}`;
    const payload = {
      signalKind: 'trajectory_stall',
      excerpt,
      confidence: 0.72,
      reasoning: `Detected ${detection.consecutiveFailures} consecutive actionable failures on ${detection.targetPath} using ${detection.toolName}.`,
      fingerprint: detection.fingerprint,
      toolName: detection.toolName,
      targetPath: detection.targetPath,
      consecutiveFailures: detection.consecutiveFailures,
      toolCallIds: detection.toolCallIds,
      detectedAt: nowIso,
    };

    db.prepare(
      `INSERT OR IGNORE INTO governance_signal_admissions (
         host_kind,
         logical_observation_key,
         rollout_identity,
         root_session_id,
         signal_kind,
         decision,
         canonical_pain_id,
         diagnostician_task_id,
         rule_version,
         reason,
         task_payload_json,
         created_at,
         updated_at
       ) VALUES (?, ?, ?, ?, 'trajectory_stall', 'inbox_candidate', NULL, NULL, NULL, 'trajectory_stall_repeated_failure', ?, ?, ?)`,
    ).run(
      detection.hostKind,
      logicalObservationKey,
      detection.rolloutIdentity,
      detection.sessionId,
      JSON.stringify(payload),
      nowIso,
      nowIso,
    );

    return { ok: true, disposition: 'inbox_candidate', logicalObservationKey };
  } catch (err) {
    return {
      ok: false,
      disposition: 'db_unavailable',
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

interface SessionKeyRow {
  readonly host_kind: string;
  readonly session_id: string;
}

function isSessionKeyRow(value: unknown): value is SessionKeyRow {
  if (!isRecord(value)) return false;
  return typeof value.host_kind === 'string' && typeof value.session_id === 'string';
}

function isStallHostKind(value: string): value is StallHostKind {
  return value === 'codex' || value === 'workbuddy' || value === 'openclaw';
}

/**
 * Bounded workspace-wide scan intended to run inside the existing worker cycle
 * (zero new background services). Scans recent `(host_kind, session_id)` pairs
 * with failures in `tool_calls` and admits confirmed stalls into Pain Inbox.
 */
export function scanWorkspaceTrajectoryStalls(
  input: ScanWorkspaceStallsInput,
): ScanWorkspaceStallsReport {
  const maxPerHost = Math.max(1, input.maxSessionsPerHost ?? 10);
  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);
  if (!input.databaseFactory && !fs.existsSync(dbPath)) {
    return {
      scannedSessions: 0,
      admittedInboxCandidates: 0,
      skippedUnknownIncomplete: 0,
      skippedUnauthorized: 0,
    };
  }

  let candidateSessions: { hostKind: StallHostKind; sessionId: string }[];
  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, {
      readonly: true,
      ...(input.databaseFactory ? { factory: input.databaseFactory } : {}),
    });

    if (!tableExists(db, 'tool_calls')) {
      return {
        scannedSessions: 0,
        admittedInboxCandidates: 0,
        skippedUnknownIncomplete: 0,
        skippedUnauthorized: 0,
      };
    }

    candidateSessions = [];
    for (const hostKind of ['codex', 'workbuddy', 'openclaw'] as const) {
      const rawRows: unknown = db
        .prepare(
          `SELECT host_kind, session_id
           FROM tool_calls
           WHERE outcome = 'failure'
             AND host_kind = ?
           GROUP BY host_kind, session_id
           HAVING COUNT(*) >= ?
           ORDER BY MAX(id) DESC
           LIMIT ?`,
        )
        .all(hostKind, DEFAULT_STALL_MIN_CONSECUTIVE, maxPerHost);
      const rows = Array.isArray(rawRows) ? rawRows.filter(isSessionKeyRow) : [];
      candidateSessions.push(...rows
        .filter((r): r is SessionKeyRow & { host_kind: StallHostKind } => isStallHostKind(r.host_kind))
        .map((r) => ({ hostKind: r.host_kind, sessionId: r.session_id })));
    }
  } catch (error) {
    return {
      scannedSessions: 0,
      admittedInboxCandidates: 0,
      skippedUnknownIncomplete: 0,
      skippedUnauthorized: 0,
      scanError: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
    };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }

  let admittedInboxCandidates = 0;
  let skippedUnknownIncomplete = 0;
  let skippedUnauthorized = 0;

  for (const session of candidateSessions) {
    const res = detectAndAdmitTrajectoryStall({
      workspaceDir: input.workspaceDir,
      hostKind: session.hostKind,
      sessionId: session.sessionId,
      ...(input.now ? { now: input.now } : {}),
      ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
    });
    if (res.disposition === 'inbox_candidate') admittedInboxCandidates += 1;
    else if (res.disposition === 'unknown_incomplete') skippedUnknownIncomplete += 1;
    else if (res.disposition === 'unauthorized') skippedUnauthorized += 1;
  }

  return {
    scannedSessions: candidateSessions.length,
    admittedInboxCandidates,
    skippedUnknownIncomplete,
    skippedUnauthorized,
  };
}
