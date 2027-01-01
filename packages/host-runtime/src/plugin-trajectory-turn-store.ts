/**
 * PRI-1319 / PD Evidence Integrity SPEC v1.1 §7.2 — read-only access to the
 * OpenClaw plugin's own trajectory tables (`user_turns` / `assistant_turns`)
 * for CLI/worker diagnosis paths.
 *
 * Audit B-2 fact: the plugin records verbatim Owner turns in its OWN tables
 * inside the SAME workspace trajectory.db the governance reader already
 * queries (`<workspace>/.pd/state/trajectory.db`, canonical schema owned by
 * @principles/core trajectory-schema). The CLI-side governance reader only
 * queried `governance_observations`, so a bound OpenClaw session with stored
 * turns still produced an empty diagnosis window. This module closes that
 * gap WITHOUT a second database, a copy pipeline or an IPC layer: it reads
 * the same canonical store read-only (the precedent is
 * `openTrajectoryDbReadonly` in @principles/core and pd-console's direct
 * assistant_turns reads). WAL + busy_timeout make cross-process reads safe.
 *
 * Semantics (SPEC §7.2 / rc-9):
 *   - `session_id = ?` EXACT match only — no root-session fallback, so no
 *     other session's turns can leak into this window.
 *   - Inline text only (`raw_text`/`sanitized_text`), with the bounded
 *     `raw_excerpt` fallback when a large body was offloaded to a blob.
 *     Blob FILES are intentionally NOT read here (bounded inline surface,
 *     no second snapshot store); when a turn carries only an excerpt, the
 *     row says so (`textSource: 'excerpt'`) — never silently re-derives.
 *   - Plugin-table retention DELETES expired rows outright (the core
 *     retention engine's DELETE FROM; the visible_text-NULLing discipline
 *     is a governance_observations mechanism), so nothing extra to filter.
 *   - Every distinct failure shape has its own reason: `source_missing` vs
 *     `query_failed` vs success-with-zero-rows — a query failure is NEVER
 *     served as a successful empty result (SPEC AC-05).
 */
import type { TrajectoryUserTurn, TrajectoryAssistantTurn } from '@principles/core/runtime';
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

/** Bound on turns per list call — the assembler bounds the window again. */
const MAX_TURNS_PER_SESSION = 200;

export interface PluginTurnTextRow {
  readonly id: number;
  readonly kind: 'user_turn' | 'assistant_turn';
  readonly text: string;
  /** 'inline' = full stored text; 'excerpt' = bounded excerpt of a blob-offloaded body. */
  readonly textSource: 'inline' | 'excerpt';
  readonly observedAt: string;
  readonly correctionDetected: boolean;
}

export type PluginTurnTextResult =
  | { readonly ok: true; readonly turns: readonly PluginTurnTextRow[] }
  | { readonly ok: false; readonly reason: string; readonly nextAction: string };

export type PluginTurnsPresentResult =
  | { readonly ok: true; readonly present: boolean }
  | { readonly ok: false; readonly reason: string; readonly nextAction: string };

export interface ObservationDatabaseFactoryLike {
  (dbPath: string): unknown;
}

function openReadonly(
  workspaceDir: string,
  factory?: ObservationDatabaseFactoryLike,
): { ok: true; db: Database.Database } | { ok: false; reason: string; nextAction: string } {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return {
      ok: false,
      reason: 'source_missing:trajectory_db_not_found',
      nextAction: 'initialize the selected PD workspace (pd runtime init) before diagnosing OpenClaw pains',
    };
  }
  try {
    const db = openSqliteDatabase(dbPath, { readonly: true, ...(factory ? { factory: factory as (p: string) => Database.Database } : {}) });
    return { ok: true, db };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `query_failed:${detail.slice(0, 120)}`,
      nextAction: 'check the trajectory.db file permissions; the read is retried on the next diagnosis',
    };
  }
}

/** rc-2: better-sqlite3's `.all()` returns unknown[] — narrow per-field with
 * type guards (no `as` on the row shape; ERR-001). */
function readRows(input: {
  readonly db: Database.Database;
  readonly sql: string;
  readonly through?: number;
  readonly sessionId: string;
  readonly limit: number;
}): readonly Record<string, unknown>[] {
  const boundedLimit = Math.min(Math.max(input.limit, 1), MAX_TURNS_PER_SESSION);
  const statement = input.db.prepare(input.sql);
  statement.raw(true);
  const columns = statement.columns().map((column) => column.name);
  const rows: unknown[] = statement.all(input.sessionId, ...(input.through === undefined ? [] : [input.through]), boundedLimit);
  return rows.map((row) => {
    const record: Record<string, unknown> = {};
    if (Array.isArray(row)) {
      for (let i = 0; i < columns.length; i++) {
        const column = columns[i];
        if (typeof column === 'string') record[column] = row[i];
      }
    }
    return record;
  });
}

// Native correction identities belong to the plugin tables. Query backwards
// from both keys in one snapshot, even after the first 200 rows have expired.
const MAX_TURN_TOOL_CANDIDATES = 50;

export function readPluginCorrection(
  workspaceDir: string,
  keys: {
    sessionId: string;
    turnIndex: number;
    replyId: number;
    /** Optional live consent check; governed host refs are NEVER emitted without it. */
    openclawSourceAuthorized?: boolean;
  },
) {
  const { sessionId, turnIndex, replyId } = keys;
  const opened = openReadonly(workspaceDir);
  if (!opened.ok) return { userTurns: [], assistantTurns: [] };
  const { db } = opened;
  try {
    return db.transaction(() => {
      const userTurns: TrajectoryUserTurn[] = [];
      const assistantTurns: TrajectoryAssistantTurn[] = [];
      for (const row of readRows({ db, sessionId, through: turnIndex, limit: MAX_TURNS_PER_SESSION,
        sql: `SELECT id, turn_index, references_assistant_turn_id, created_at, raw_text, raw_excerpt, correction_detected
          FROM user_turns WHERE session_id = ? AND turn_index <= ? ORDER BY turn_index DESC LIMIT ?` })) {
        if (typeof row.id !== 'number' || typeof row.turn_index !== 'number' || typeof row.created_at !== 'string') continue;
        userTurns.push({ id: row.id, turnIndex: row.turn_index, createdAt: row.created_at,
          referencesAssistantTurnId: typeof row.references_assistant_turn_id === 'number' ? row.references_assistant_turn_id : null,
          rawExcerpt: typeof row.raw_text === 'string' && row.raw_text ? row.raw_text : typeof row.raw_excerpt === 'string' ? row.raw_excerpt : '',
          correctionDetected: row.correction_detected === 1, correctionCue: null });
      }
      for (const row of readRows({ db, sessionId, through: replyId, limit: MAX_TURNS_PER_SESSION,
        sql: `SELECT id, run_id, created_at, sanitized_text FROM assistant_turns
          WHERE session_id = ? AND id <= ? ORDER BY id DESC LIMIT ?` })) {
        if (typeof row.id !== 'number' || typeof row.created_at !== 'string' || typeof row.sanitized_text !== 'string') continue;
        const runId = typeof row.run_id === 'string' && row.run_id !== 'unknown' ? row.run_id.trim() : '';
        assistantTurns.push({ id: row.id, createdAt: row.created_at, sanitizedText: row.sanitized_text,
          sessionId, runId, provider: '', model: '' });
      }
      // SPEC-PD-EVIDENCE-RECOVERY-001 FR-01.2 / FR-01.4 / FR-01.5:
      // Recover bounded native tool calls belonging strictly to the cited
      // assistant turn's exact (host_kind='openclaw', session_id, turn_id=run_id).
      const targetUser = userTurns.find((u) => u.turnIndex === turnIndex);
      const targetReply = assistantTurns.find((a) => a.id === replyId && a.sessionId === sessionId);
      const turnToolCalls: {
        id: number;
        toolName: string;
        toolUseId: string | null;
        outcome: string | null;
        errorMessage: string | null;
        paramsSummary: string | null;
        createdAt: string;
        uniqueIdentity: boolean;
        excludedReason?: string;
      }[] = [];
      let toolCallsTruncated = false;
      let totalTurnToolCalls = 0;
      let toolCallsReadError: string | undefined;

      if (targetReply && targetReply.runId.length > 0 && targetUser) {
        const correctedAtMs = Date.parse(targetUser.createdAt);
        const replyAtMs = Date.parse(targetReply.createdAt);
        try {
          const hasObservationOpportunities = db.prepare(
            `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observation_opportunities' LIMIT 1`,
          ).get() !== undefined;
          let hasOpportunityIdentityCols = false;
          if (hasObservationOpportunities) {
            const cols = db.prepare(`PRAGMA table_info(observation_opportunities)`).all() as { name?: string }[];
            const colNames = new Set(cols.map((c) => c.name));
            hasOpportunityIdentityCols = colNames.has('host_kind')
              && colNames.has('host_session_id')
              && colNames.has('turn_id')
              && colNames.has('native_tool_call_id');
          }
          const oppJoinPredicate = hasOpportunityIdentityCols
            ? `(oo.tool_call_rowid = tc.id OR (tc.tool_use_id IS NOT NULL AND oo.host_kind = 'openclaw' AND oo.host_session_id = tc.session_id AND oo.turn_id = tc.turn_id AND oo.native_tool_call_id = tc.tool_use_id))`
            : `oo.tool_call_rowid = tc.id`;
          const toolRows = hasObservationOpportunities
            ? db.prepare(`
                SELECT tc.id, tc.tool_name, tc.tool_use_id, tc.outcome, tc.error_message,
                       tc.params_json, tc.created_at,
                       (SELECT COUNT(*) FROM tool_calls dup
                        WHERE dup.host_kind = 'openclaw'
                          AND dup.session_id = tc.session_id
                          AND dup.tool_use_id IS NOT NULL
                          AND dup.tool_use_id = tc.tool_use_id) AS id_copies,
                       EXISTS(
                         SELECT 1 FROM observation_opportunities oo
                         WHERE ${oppJoinPredicate}
                           AND (COALESCE(oo.conflict_count, 0) != 0
                                OR (oo.invalid_reason IS NOT NULL AND oo.invalid_reason != '')
                                OR oo.correlation_status IN ('ambiguous', 'evidence_withdrawn'))
                       ) AS opp_quarantined
                FROM tool_calls tc
                WHERE tc.host_kind = 'openclaw' AND tc.session_id = ? AND tc.turn_id = ?
                ORDER BY tc.created_at ASC, tc.id ASC
                LIMIT ?
              `).all(sessionId, targetReply.runId, MAX_TURN_TOOL_CANDIDATES + 1)
            : db.prepare(`
                SELECT tc.id, tc.tool_name, tc.tool_use_id, tc.outcome, tc.error_message,
                       tc.params_json, tc.created_at,
                       (SELECT COUNT(*) FROM tool_calls dup
                        WHERE dup.host_kind = 'openclaw'
                          AND dup.session_id = tc.session_id
                          AND dup.tool_use_id IS NOT NULL
                          AND dup.tool_use_id = tc.tool_use_id) AS id_copies,
                       0 AS opp_quarantined
                FROM tool_calls tc
                WHERE tc.host_kind = 'openclaw' AND tc.session_id = ? AND tc.turn_id = ?
                ORDER BY tc.created_at ASC, tc.id ASC
                LIMIT ?
              `).all(sessionId, targetReply.runId, MAX_TURN_TOOL_CANDIDATES + 1);

          toolCallsTruncated = toolRows.length > MAX_TURN_TOOL_CANDIDATES;
          const boundedRows = toolCallsTruncated ? toolRows.slice(0, MAX_TURN_TOOL_CANDIDATES) : toolRows;
          totalTurnToolCalls = boundedRows.length;

          for (const raw of boundedRows) {
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
            const r = raw as Record<string, unknown>;
            if (typeof r.id !== 'number' || typeof r.tool_name !== 'string' || typeof r.created_at !== 'string') continue;
            const callMs = Date.parse(r.created_at);
            if (!Number.isFinite(callMs)) continue;
            // Temporal boundary: never leak post-reply or post-correction calls into pre-decision input.
            if (Number.isFinite(correctedAtMs) && callMs > correctedAtMs) continue;
            if (Number.isFinite(replyAtMs) && callMs > replyAtMs) continue;
            if (r.opp_quarantined === 1 || r.opp_quarantined === true) {
              continue;
            }
            const toolUseId = typeof r.tool_use_id === 'string' && r.tool_use_id.trim().length > 0
              ? r.tool_use_id.trim()
              : null;
            const idCopies = typeof r.id_copies === 'number' ? r.id_copies : 0;
            // SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 #6: a truncated turn tool-call
            // set can NEVER claim uniqueIdentity for any remaining element (cropping
            // a 51+ call turn down to 1 surviving row must not impersonate uniqueness).
            const uniqueIdentity = !toolCallsTruncated && toolUseId !== null && idCopies === 1;
            const rawParams = typeof r.params_json === 'string' ? r.params_json.slice(0, 240) : null;
            turnToolCalls.push({
              id: r.id,
              toolName: r.tool_name,
              toolUseId,
              outcome: typeof r.outcome === 'string' ? r.outcome : null,
              errorMessage: typeof r.error_message === 'string' ? r.error_message.slice(0, 200) : null,
              paramsSummary: rawParams,
              createdAt: r.created_at,
              uniqueIdentity,
              ...(!uniqueIdentity
                ? {
                  excludedReason: toolCallsTruncated
                    ? 'turn_tool_calls_truncated_uniqueness_unproven'
                    : toolUseId === null
                      ? 'tool_use_id_missing'
                      : 'ambiguous_duplicate_tool_use_id',
                }
                : {}),
            });
          }
        } catch (error) {
          // Missing observation_opportunities column/table or read error: surface
          // explicitly via toolCallsReadError (EP-03 / rc-9) rather than
          // crashing the entire text correction read or failing silently.
          toolCallsReadError = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 200);
        }
      }

      const governedHostSourceRef = targetReply && keys.openclawSourceAuthorized === true
        ? `plugin_trajectory:openclaw|${sessionId}|assistant-turn-row:${targetReply.id}|assistant`
        : undefined;
      const sourceProvenanceReason = targetReply && keys.openclawSourceAuthorized === false
        ? 'source_provenance_unavailable'
        : undefined;

      return {
        userTurns,
        assistantTurns,
        ...(turnToolCalls.length > 0 ? { turnToolCalls } : {}),
        ...(toolCallsTruncated ? { toolCallsTruncated } : {}),
        ...(toolCallsReadError !== undefined ? { toolCallsReadError } : {}),
        totalTurnToolCalls,
        ...(governedHostSourceRef ? { governedHostSourceRef } : {}),
        ...(sourceProvenanceReason ? { sourceProvenanceReason } : {}),
      };
    })();
  } catch {
    return { userTurns: [], assistantTurns: [] };
  } finally {
    db.close();
  }
}

function readUserTurnRows(db: Database.Database, sessionId: string, limit: number): readonly PluginTurnTextRow[] {
  const rows = readRows({
    db,
    sql: 'SELECT id, raw_text, blob_ref, raw_excerpt, correction_detected, created_at FROM user_turns WHERE session_id = ? ORDER BY id ASC LIMIT ?',
    sessionId,
    limit,
  });
  const turns: PluginTurnTextRow[] = [];
  for (const row of rows) {
    const rawText = typeof row.raw_text === 'string' ? row.raw_text : '';
    const excerpt = typeof row.raw_excerpt === 'string' ? row.raw_excerpt : '';
    const text = rawText.length > 0 ? rawText : excerpt;
    if (text.length === 0) continue;
    turns.push({
      id: Number(row.id),
      kind: 'user_turn',
      text,
      textSource: rawText.length > 0 ? 'inline' : 'excerpt',
      observedAt: typeof row.created_at === 'string' ? row.created_at : '',
      correctionDetected: row.correction_detected === 1,
    });
  }
  return turns;
}

function readAssistantTurnRows(db: Database.Database, sessionId: string, limit: number): readonly PluginTurnTextRow[] {
  const rows = readRows({
    db,
    sql: 'SELECT id, raw_text, sanitized_text, blob_ref, raw_excerpt, created_at FROM assistant_turns WHERE session_id = ? ORDER BY id ASC LIMIT ?',
    sessionId,
    limit,
  });
  const turns: PluginTurnTextRow[] = [];
  for (const row of rows) {
    const rawText = typeof row.raw_text === 'string' ? row.raw_text : '';
    const sanitized = typeof row.sanitized_text === 'string' ? row.sanitized_text : '';
    const excerpt = typeof row.raw_excerpt === 'string' ? row.raw_excerpt : '';
    const text = rawText.length > 0 ? rawText : (sanitized.length > 0 ? sanitized : excerpt);
    if (text.length === 0) continue;
    turns.push({
      id: Number(row.id),
      kind: 'assistant_turn',
      text,
      textSource: rawText.length > 0 ? 'inline' : 'excerpt',
      observedAt: typeof row.created_at === 'string' ? row.created_at : '',
      correctionDetected: false,
    });
  }
  return turns;
}

export function listPluginTurnTexts(input: {
  readonly workspaceDir: string;
  readonly kind: 'user_turn' | 'assistant_turn';
  readonly sessionId: string;
  readonly limit?: number;
  readonly databaseFactory?: ObservationDatabaseFactoryLike;
}): PluginTurnTextResult {
  if (input.sessionId.trim().length === 0) return { ok: true, turns: [] };
  const opened = openReadonly(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db } = opened;
  try {
    const turns = input.kind === 'user_turn'
      ? readUserTurnRows(db, input.sessionId, input.limit ?? MAX_TURNS_PER_SESSION)
      : readAssistantTurnRows(db, input.sessionId, input.limit ?? MAX_TURNS_PER_SESSION);
    return { ok: true, turns };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `query_failed:${detail.slice(0, 120)}`,
      nextAction: 'check the trajectory.db schema; the read is retried on the next diagnosis',
    };
  } finally {
    try {
      db.close();
    } catch {
      // A close failure must not mask the already-determined read result.
    }
  }
}

export function hasPluginUserTurns(input: {
  readonly workspaceDir: string;
  readonly sessionId: string;
  readonly databaseFactory?: ObservationDatabaseFactoryLike;
}): PluginTurnsPresentResult {
  if (input.sessionId.trim().length === 0) return { ok: true, present: false };
  const opened = openReadonly(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db } = opened;
  try {
    const row = db.prepare('SELECT 1 FROM user_turns WHERE session_id = ? LIMIT 1').get(input.sessionId);
    return { ok: true, present: row !== undefined };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `query_failed:${detail.slice(0, 120)}`,
      nextAction: 'check the trajectory.db schema; the read is retried on the next submission',
    };
  } finally {
    try {
      db.close();
    } catch {
      // Close failure must not mask the result.
    }
  }
}
