/** Read-only adapter over the canonical trajectory store; never creates/migrates it. */
import { readSourceMaterialAuthorization } from './source-material-authorization.js';
import { classifiedCommandHints } from './fact-assembler.js';
import path from 'node:path';
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openSqliteDatabase, openWorkspaceTrajectoryDatabase } from './workspace-database.js';
import { SqliteConnection, sanitizeToolParams } from '@principles/core/runtime';
import { createOwnerEvidenceScopeError } from '@principles/core/runtime/internalization/evidence-readiness';
import type { BehaviorEvidencePort, ToolSemanticRegistry } from '@principles/core/runtime';
import type { RuleHostEvidenceRow, RuleHostContextRow } from '@principles/core/trajectory-types';
import { BehaviorExamplePackAssembler, type BehaviorExampleDataSource } from './behavior-example-pack-assembler.js';
import { resolveWorkspaceHostToolSemantics } from './host-tool-semantic-resolver.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function contextRow(value: unknown): RuleHostContextRow {
  if (!record(value) || typeof value.id !== 'number' || !Number.isSafeInteger(value.id)
    || typeof value.tool_name !== 'string' || typeof value.outcome !== 'string' || typeof value.params_json !== 'string') {
    throw new Error('Malformed trajectory context row');
  }
  const params: unknown = JSON.parse(value.params_json);
  if (!record(params)) throw new Error('Malformed trajectory params object');
  if (Object.keys(params).some((key) => key === '__proto__' || key === 'constructor' || key === 'prototype')) {
    throw new Error('Unsafe keys in persisted trajectory params');
  }
  const toolUseId = typeof value.tool_use_id === 'string' && value.tool_use_id.length > 0 ? value.tool_use_id : undefined;
  return {
    id: value.id,
    toolName: value.tool_name,
    outcome: value.outcome,
    paramsJson: value.params_json,
    ...(toolUseId !== undefined ? { toolUseId } : {}),
  };
}

export function projectScopeAt(scope: {
  db: Database.Database;
  host: string;
  session: string;
  cutoff: string;
}) {
  const { db, host, session, cutoff } = scope;
  if (!session.trim() || !Number.isFinite(Date.parse(cutoff))) throw new Error('invalid_evidence_boundary');
  // User-level PD stores receive many projects. Resolve only from the event's
  // own pre-cutoff host/session, never from the governance workspace path.
  // Ignore unscoped NULL-project backfill rows (e.g. verified outcome ingestion)
  // so they do not poison a session with a single proven project_dir; selected
  // rows and context queries still enforce project_dir = scope.project.
  const projects: unknown[] = db.prepare(`
    SELECT DISTINCT project_dir FROM tool_calls WHERE host_kind = ? AND session_id = ?
    AND project_dir IS NOT NULL AND julianday(created_at) <= julianday(?) LIMIT 2
  `).all(host, session, cutoff);
  const [project] = projects;
  if (projects.length !== 1 || !record(project) || typeof project.project_dir !== 'string' || !path.isAbsolute(project.project_dir)) {
    throw createOwnerEvidenceScopeError('session_mismatch', 'tool_scope_or_cutoff_mismatch');
  }
  return { host, session, cutoff, project: project.project_dir };
}

function evidenceScope(db: Database.Database, workspaceDir: string, painId: string) {
  const rows: unknown[] = db.prepare('SELECT session_id, host_kind, created_at FROM pain_events WHERE canonical_pain_id = ? LIMIT 2').all(painId);
  const [pain] = rows;
  if (!pain) throw createOwnerEvidenceScopeError('pain_not_found', 'pain_not_found');
  if (rows.length !== 1 || !record(pain) || typeof pain.session_id !== 'string' || !pain.session_id.trim()
    || typeof pain.created_at !== 'string' || !Number.isFinite(Date.parse(pain.created_at))
    || (pain.host_kind !== 'openclaw' && pain.host_kind !== 'codex' && pain.host_kind !== 'workbuddy')) {
    throw createOwnerEvidenceScopeError('evidence_source_error', 'pain_scope_unproven');
  }
  const authorization = readSourceMaterialAuthorization({ workspaceDir, hostKind: pain.host_kind });
  if (authorization.status !== 'authorized') throw createOwnerEvidenceScopeError('evidence_source_error', authorization.reason);
  return projectScopeAt({ db, host: pain.host_kind, session: pain.session_id, cutoff: pain.created_at });
}

/** Bounded unlabelled suggestions. No raw parameters, tool output or inferred Owner judgments. */
function commandHints(paramsJson: unknown) {
  if (typeof paramsJson !== 'string' || paramsJson.length > 16384) return [];
  const params: unknown = JSON.parse(paramsJson);
  if (!record(params)) return [];
  return classifiedCommandHints(params);
}

export function listWorkspaceBehaviorExamples(workspaceDir: string, painId: string) {
  const db = openWorkspaceTrajectoryDatabase(workspaceDir, { readonly: true });
  try {
    return db.transaction(() => {
      const scope = evidenceScope(db, workspaceDir, painId);
      const rows: unknown[] = db.prepare(`
        SELECT id, tool_name, created_at, outcome, params_json FROM tool_calls
        WHERE session_id = ? AND host_kind = ? AND project_dir = ?
          AND julianday(created_at) <= julianday(?) ORDER BY julianday(created_at) DESC, id DESC LIMIT 12
      `).all(scope.session, scope.host, scope.project, scope.cutoff);
      return rows.map(row => {
        if (!record(row) || typeof row.id !== 'number' || !Number.isSafeInteger(row.id)
          || typeof row.tool_name !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(row.tool_name)
          || typeof row.created_at !== 'string' || !Number.isFinite(Date.parse(row.created_at))) throw new Error('invalid_evidence_row');
        return { id: row.id, classes: commandHints(row.params_json), tool: row.tool_name, at: row.created_at, result: row.outcome === 'success' ? 'success' : 'other' };
      });
    })();
  } finally { db.close(); }
}

const MAX_DETAIL_PREVIEW_CHARS = 512;

export interface WorkspaceBehaviorExampleDetailItem {
  readonly id: number;
  readonly tool: string;
  readonly at: string;
  readonly result: 'success' | 'other';
  readonly classes: readonly string[];
  readonly paramsPreview: string;
}

export interface WorkspaceBehaviorExampleDetail extends WorkspaceBehaviorExampleDetailItem {
  readonly priorContext: readonly WorkspaceBehaviorExampleDetailItem[];
}

function redactedParamsPreview(paramsJson: unknown, projectDir: string): string {
  if (typeof paramsJson !== 'string' || paramsJson.length === 0) return '{}';
  if (paramsJson.length > 65536) return '[truncated]';
  const parsed: unknown = JSON.parse(paramsJson);
  if (!record(parsed)) throw new Error('invalid_evidence_row');
  if (Object.keys(parsed).some((key) => key === '__proto__' || key === 'constructor' || key === 'prototype')) {
    throw new Error('invalid_evidence_row');
  }
  const sanitized = sanitizeToolParams(parsed, projectDir);
  const serialized = JSON.stringify(sanitized);
  return serialized.length > MAX_DETAIL_PREVIEW_CHARS
    ? `${serialized.slice(0, MAX_DETAIL_PREVIEW_CHARS - 1)}…`
    : serialized;
}

function formatDetailItem(row: unknown, projectDir: string): WorkspaceBehaviorExampleDetailItem {
  if (!record(row) || typeof row.id !== 'number' || !Number.isSafeInteger(row.id)
    || typeof row.tool_name !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(row.tool_name)
    || typeof row.created_at !== 'string' || !Number.isFinite(Date.parse(row.created_at))) {
    throw new Error('invalid_evidence_row');
  }
  return {
    id: row.id,
    tool: row.tool_name,
    at: row.created_at,
    result: row.outcome === 'success' ? 'success' : 'other',
    classes: commandHints(row.params_json),
    paramsPreview: redactedParamsPreview(row.params_json, projectDir),
  };
}

/**
 * Authorized, redacted on-demand detail for a single candidate tool call and its
 * immediate preceding context in the Pain's proven host/project/session scope.
 */
export function readWorkspaceBehaviorExampleDetail(
  workspaceDir: string,
  painId: string,
  toolCallId: number,
): WorkspaceBehaviorExampleDetail {
  if (!Number.isSafeInteger(toolCallId) || toolCallId <= 0) {
    throw createOwnerEvidenceScopeError('session_mismatch', 'tool_scope_or_cutoff_mismatch');
  }
  const db = openWorkspaceTrajectoryDatabase(workspaceDir, { readonly: true });
  try {
    return db.transaction(() => {
      const scope = evidenceScope(db, workspaceDir, painId);
      const row: unknown = db.prepare(`
        SELECT id, session_id, host_kind, project_dir, tool_name, created_at, outcome, params_json
        FROM tool_calls WHERE id = ? LIMIT 1
      `).get(toolCallId);
      if (!record(row) || row.session_id !== scope.session || row.host_kind !== scope.host
        || row.project_dir !== scope.project || typeof row.created_at !== 'string'
        || !Number.isFinite(Date.parse(row.created_at)) || Date.parse(row.created_at) > Date.parse(scope.cutoff)) {
        throw createOwnerEvidenceScopeError('session_mismatch', 'tool_scope_or_cutoff_mismatch');
      }
      const priorRows: unknown[] = db.prepare(`
        SELECT id, tool_name, created_at, outcome, params_json FROM tool_calls
        WHERE session_id = ? AND host_kind = ? AND project_dir = ? AND id < ?
          AND julianday(created_at) <= julianday(?)
        ORDER BY julianday(created_at) DESC, id DESC LIMIT 5
      `).all(scope.session, scope.host, scope.project, toolCallId, row.created_at);
      return {
        ...formatDetailItem(row, scope.project),
        priorContext: priorRows.reverse().map((item) => formatDetailItem(item, scope.project)),
      };
    })();
  } finally { db.close(); }
}

function source(db: Database.Database, scope: ReturnType<typeof evidenceScope>): BehaviorExampleDataSource {
  return {
    getPainEventByCanonicalId(id) {
      const row: unknown = db.prepare('SELECT id, session_id FROM pain_events WHERE canonical_pain_id = ? LIMIT 1').get(id);
      if (row === undefined) return null;
      if (!record(row) || typeof row.id !== 'number' || typeof row.session_id !== 'string') throw new Error('Malformed pain lineage row');
      return { id: row.id, sessionId: row.session_id };
    },
    getRuleHostEvidenceRow(id): RuleHostEvidenceRow | null {
      const row: unknown = db.prepare('SELECT id, session_id, tool_name, outcome, params_json, host_kind, project_dir, created_at FROM tool_calls WHERE id = ? LIMIT 1').get(id);
      if (row === undefined) return null;
      if (!record(row) || typeof row.session_id !== 'string') throw new Error('Malformed trajectory evidence row');
      if (row.host_kind !== scope.host || row.project_dir !== scope.project || typeof row.created_at !== 'string'
        || !Number.isFinite(Date.parse(row.created_at)) || Date.parse(row.created_at) > Date.parse(scope.cutoff)) {
        throw createOwnerEvidenceScopeError('session_mismatch', 'tool_scope_or_cutoff_mismatch');
      }
      return { ...contextRow(row), sessionId: row.session_id };
    },
    getRuleHostContextRowsBefore(sessionId, beforeId, limit) {
      const rows: unknown[] = db.prepare('SELECT id, tool_name, outcome, params_json FROM tool_calls WHERE session_id = ? AND host_kind = ? AND project_dir = ? AND id < ? AND julianday(created_at) <= (SELECT julianday(created_at) FROM tool_calls WHERE id = ?) ORDER BY id DESC LIMIT ?').all(sessionId, scope.host, scope.project, beforeId, beforeId, limit + 1);
      return { rows: rows.slice(0, limit).reverse().map(contextRow), truncated: rows.length > limit };
    },
  };
}

/** Lazy storage access: missing labels need no DB, and a failed open remains observable. */
export function createWorkspaceBehaviorEvidencePort(workspaceDir: string, toolSemantics?: ToolSemanticRegistry): BehaviorEvidencePort {
  return {
    assemble(selection) {
      const resolved = toolSemantics === undefined ? resolveWorkspaceHostToolSemantics(workspaceDir) : null;
      if (resolved !== null && !resolved.ok) throw createOwnerEvidenceScopeError('evidence_source_error', resolved.reason);
      const semantics = toolSemantics ?? (resolved !== null && resolved.ok ? resolved.registry : undefined);
      if (semantics === undefined) throw createOwnerEvidenceScopeError('evidence_source_error', 'Host tool semantics unavailable');
      let db: Database.Database;
      try {
        db = openWorkspaceTrajectoryDatabase(workspaceDir, { readonly: true });
      } catch (error) {
        throw createOwnerEvidenceScopeError('evidence_source_error', `Trajectory evidence unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        // One read snapshot prevents a pack combining different trajectory revisions.
        return db.transaction(() => {
          const scope = evidenceScope(db, workspaceDir, selection.sourcePainId);
          return new BehaviorExamplePackAssembler({ source: source(db, scope), toolSemantics: semantics })
            .assemble({ ...selection, projectDir: scope.project });
        })();
      } catch (error) {
        if (record(error) && typeof error.ownerEvidenceScopeKind === 'string') throw error;
        throw createOwnerEvidenceScopeError('evidence_source_error', 'Trajectory evidence read failed');
      } finally {
        db.close();
      }
    },
  };
}

/**
 * Read one bounded, same-session history window from the canonical trajectory
 * database. The timestamp is the caller's pre-event cutoff; rows at or after
 * it are excluded so replayed/future calls cannot enter a live RuleContext.
 * This is read-only and never creates or migrates trajectory state.
 *
 * Review R2 (SPEC-RULECODE-HOST-PROMOTION-001): when `hostKind` is supplied,
 * the reader partitions the window by PROVEN producer attribution
 * (`tool_calls.host_kind`, stamped by each host's writer) instead of handing
 * back every row: `rows` carries only rows stamped with that host,
 * `otherHostRows` counts rows stamped with a different host (a cross-host
 * session-id collision), and `unattributedRows` counts legacy rows with no
 * stamp (written before the column existed — attribution is unprovable, not
 * assumed). A database whose tool_calls predates the column entirely counts
 * every row in the unattributed bucket. The caller decides the failure
 * policy; this reader never guesses an attribution.
 */
export interface WorkspaceRuleContextRowsResult {
  rows: readonly RuleHostContextRow[];
  truncated: boolean;
  unscopedPriorRows: boolean;
  /** Present only for attribution-aware reads: rows stamped with ANOTHER host (never zero-checked when hostKind is absent). */
  otherHostRows?: number;
  /** Present only for attribution-aware reads: legacy rows with no host stamp. */
  unattributedRows?: number;
}

export function readWorkspaceRuleContextRowsBefore(
  workspaceDir: string,
  input: { sessionId: string; projectDir: string; beforeCreatedAt: string; excludeToolUseId: string; limit: number; hostKind?: string },
): WorkspaceRuleContextRowsResult {
  const { sessionId, projectDir, beforeCreatedAt, excludeToolUseId, limit } = input;
  if (sessionId.trim().length === 0) throw new Error('history_session_id_invalid');
  if (!path.isAbsolute(projectDir)) throw new Error('history_project_dir_invalid');
  if (excludeToolUseId.trim().length === 0) throw new Error('history_tool_use_id_invalid');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('history_limit_invalid');
  if (!Number.isFinite(Date.parse(beforeCreatedAt))) throw new Error('history_cutoff_invalid');

  const db = openWorkspaceTrajectoryDatabase(workspaceDir, { readonly: true, busyTimeoutMs: 100 });
  try {
    const attributionAware = input.hostKind !== undefined;
    // Select host_kind ONLY for attribution-aware reads on schemas that carry
    // the column. A plain read (or a legacy schema without the column) keeps
    // the historical column list — never a failing query.
    const includeHostKind = attributionAware && (() => {
      const columns: unknown = db.prepare('PRAGMA table_info(tool_calls)').all();
      return Array.isArray(columns)
        && columns.some((column) => record(column) && typeof column.name === 'string' && column.name === 'host_kind');
    })();
    return db.transaction(() => {
      // Attribution-aware read: fetch one extra slot beyond the limit so the
      // partition counts stay truthful about a truncated window's tail.
      const selectColumns = includeHostKind ? 'id, tool_name, outcome, params_json, host_kind, tool_use_id' : 'id, tool_name, outcome, params_json, tool_use_id';
      const fetched = db.prepare(`
        SELECT ${selectColumns}
        FROM tool_calls
        WHERE session_id = ? AND project_dir = ? AND created_at < ? AND (tool_use_id IS NULL OR tool_use_id <> ?)
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(sessionId, projectDir, beforeCreatedAt, excludeToolUseId, limit + 1);
      const unscoped: unknown = db.prepare(`
        SELECT 1 AS found FROM tool_calls
        WHERE session_id = ? AND project_dir IS NULL AND created_at < ?
          AND (tool_use_id IS NULL OR tool_use_id <> ?) LIMIT 1
      `).get(sessionId, beforeCreatedAt, excludeToolUseId);
      if (!Array.isArray(fetched)) throw new Error('history_query_invalid');
      if (!attributionAware) {
        return {
          rows: fetched.slice(0, limit).reverse().map(contextRow),
          truncated: fetched.length > limit,
          unscopedPriorRows: unscoped !== undefined,
        };
      }
      let otherHostRows = 0;
      let unattributedRows = 0;
      const matching: unknown[] = [];
      for (const row of fetched) {
        if (!record(row) || !Object.hasOwn(row, 'host_kind') || row.host_kind === null || row.host_kind === undefined) {
          // No stamp (or no column): unprovable — never guessed into the host.
          unattributedRows += 1;
          continue;
        }
        if (row.host_kind !== input.hostKind) {
          otherHostRows += 1;
          continue;
        }
        matching.push(row);
      }
      return {
        rows: matching.slice(0, limit).reverse().map(contextRow),
        truncated: fetched.length > limit,
        unscopedPriorRows: unscoped !== undefined,
        otherHostRows,
        unattributedRows,
      };
    })();
  } finally {
    db.close();
  }
}

/**
 * Session-wide (no window, no LIMIT) write-tool rows before a pre-event cutoff.
 *
 * Unlike `readWorkspaceRuleContextRowsBefore` this never truncates: the caller
 * counts distinct write targets over the whole session. Scope is the same
 * proven scope as the window reader plus a mandatory host stamp: rows must
 * carry `project_dir = projectDir` and `host_kind = hostKind`. Unscoped or
 * unattributed rows are excluded, which can only lower a lower bound.
 * Uses `idx_tool_calls_session_id`; the tool-name list is derived from the
 * session's own distinct names, so no write-tool name table is duplicated here.
 * Read-only; never creates or migrates trajectory state.
 */
export interface WorkspaceSessionWriteRowsInput {
  sessionId: string;
  projectDir: string;
  hostKind: string;
  beforeCreatedAt: string;
  excludeToolUseId: string;
  isWriteTool: (toolName: string) => boolean;
}

export function readWorkspaceSessionWriteRowsBefore(
  workspaceDir: string,
  input: WorkspaceSessionWriteRowsInput,
): readonly { id: number; toolName: string; outcome: string; paramsJson: string }[] {
  const { sessionId, projectDir, hostKind, beforeCreatedAt, excludeToolUseId } = input;
  if (sessionId.trim().length === 0) throw new Error('history_session_id_invalid');
  if (!path.isAbsolute(projectDir)) throw new Error('history_project_dir_invalid');
  if (hostKind.trim().length === 0) throw new Error('history_host_kind_invalid');
  if (excludeToolUseId.trim().length === 0) throw new Error('history_tool_use_id_invalid');
  if (!Number.isFinite(Date.parse(beforeCreatedAt))) throw new Error('history_cutoff_invalid');

  const db = openWorkspaceTrajectoryDatabase(workspaceDir, { readonly: true, busyTimeoutMs: 100 });
  try {
    return db.transaction(() => {
      const scope = `session_id = ? AND project_dir = ? AND host_kind = ? AND created_at < ?
        AND (tool_use_id IS NULL OR tool_use_id <> ?)`;
      const scopeArgs = [sessionId, projectDir, hostKind, beforeCreatedAt, excludeToolUseId];
      const nameRows: unknown = db.prepare(`SELECT DISTINCT tool_name FROM tool_calls WHERE ${scope}`).all(...scopeArgs);
      if (!Array.isArray(nameRows)) throw new Error('session_write_query_invalid');
      const writeNames: string[] = [];
      for (const row of nameRows) {
        if (!record(row) || typeof row.tool_name !== 'string') throw new Error('Malformed trajectory tool name row');
        if (input.isWriteTool(row.tool_name)) writeNames.push(row.tool_name);
      }
      if (writeNames.length === 0) return [];
      const placeholders = writeNames.map(() => '?').join(', ');
      const rows: unknown = db.prepare(`
        SELECT id, tool_name, outcome, params_json FROM tool_calls
        WHERE ${scope} AND tool_name IN (${placeholders})
        ORDER BY created_at ASC, id ASC
      `).all(...scopeArgs, ...writeNames);
      if (!Array.isArray(rows)) throw new Error('session_write_query_invalid');
      return rows.map(contextRow).map(({ id, toolName, outcome, paramsJson }) => ({ id, toolName, outcome, paramsJson }));
    })();
  } finally {
    db.close();
  }
}

export interface WorkspaceSessionActivityRowsInput {
  sessionId: string;
  projectDir: string;
  hostKind: string;
  beforeCreatedAt: string;
  excludeToolUseId: string;
  /** Maximum rows returned; the reader fetches one more to learn whether the scan was cut. */
  limit: number;
}

export interface WorkspaceSessionActivityRows {
  /** Newest first (`created_at DESC, id DESC`). */
  rows: readonly { id: number; toolName: string; outcome: string; paramsJson: string; createdAt: string }[];
  /** True when older rows exist beyond `limit`. */
  truncated: boolean;
}

/**
 * Session activity rows (every tool kind) before a pre-event cutoff, newest
 * first, at most `limit`. Same proven scope as the write-row reader:
 * `project_dir`, mandatory `host_kind`, the cutoff and the current tool_use_id;
 * unscoped or unattributed rows are excluded. Uses `idx_tool_calls_session_id`.
 * Read-only; never creates or migrates trajectory state.
 */
export function readWorkspaceSessionActivityRowsBefore(
  workspaceDir: string,
  input: WorkspaceSessionActivityRowsInput,
): WorkspaceSessionActivityRows {
  const { sessionId, projectDir, hostKind, beforeCreatedAt, excludeToolUseId, limit } = input;
  if (sessionId.trim().length === 0) throw new Error('history_session_id_invalid');
  if (!path.isAbsolute(projectDir)) throw new Error('history_project_dir_invalid');
  if (hostKind.trim().length === 0) throw new Error('history_host_kind_invalid');
  if (excludeToolUseId.trim().length === 0) throw new Error('history_tool_use_id_invalid');
  if (!Number.isFinite(Date.parse(beforeCreatedAt))) throw new Error('history_cutoff_invalid');
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('history_limit_invalid');

  const db = openWorkspaceTrajectoryDatabase(workspaceDir, { readonly: true, busyTimeoutMs: 100 });
  try {
    const fetched: unknown = db.prepare(`
      SELECT id, tool_name, outcome, params_json, created_at FROM tool_calls
      WHERE session_id = ? AND project_dir = ? AND host_kind = ? AND created_at < ?
        AND (tool_use_id IS NULL OR tool_use_id <> ?)
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(sessionId, projectDir, hostKind, beforeCreatedAt, excludeToolUseId, limit + 1);
    if (!Array.isArray(fetched)) throw new Error('session_activity_query_invalid');
    const rows = fetched.slice(0, limit).map((value: unknown) => {
      if (!record(value) || typeof value.id !== 'number' || typeof value.tool_name !== 'string'
        || typeof value.outcome !== 'string' || typeof value.params_json !== 'string'
        || typeof value.created_at !== 'string') {
        throw new Error('Malformed trajectory activity row');
      }
      return { id: value.id, toolName: value.tool_name, outcome: value.outcome, paramsJson: value.params_json, createdAt: value.created_at };
    });
    return { rows, truncated: fetched.length > limit };
  } finally {
    db.close();
  }
}

/**
 * List only Codex sessions proven by normalized host evidence and a matching
 * project-scoped trajectory row. The trajectory schema has no host_kind on
 * tool_calls, so that table alone is never used to infer the host.
 */
export function listObservedDesignGateSessions(
  workspaceDir: string,
): { projectWorkspacePath: string; hostSessionId: string }[] {
  const connection = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  let evidenceRefs: { hostSessionId: string; lastObservedAt: string }[];
  try {
    const db = connection.getDb();
    const exists: unknown = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'intervention_evidence_records'").get();
    if (exists === undefined) return [];
    const rawRows: unknown[] = db.prepare(`
      SELECT native_refs_json, recorded_at
      FROM intervention_evidence_records
      ORDER BY recorded_at DESC
      LIMIT 1000
    `).all();
    const found = new Map<string, string>();
    for (const raw of rawRows) {
      if (!record(raw) || typeof raw.native_refs_json !== 'string' || typeof raw.recorded_at !== 'string') continue;
      let refs: unknown;
      try { refs = JSON.parse(raw.native_refs_json); } catch { continue; }
      if (!record(refs) || refs.hostKind !== 'codex' || typeof refs.sessionId !== 'string' || refs.sessionId.trim().length === 0) continue;
      if (!found.has(refs.sessionId)) found.set(refs.sessionId, raw.recorded_at);
    }
    evidenceRefs = [...found].map(([hostSessionId, lastObservedAt]) => ({ hostSessionId, lastObservedAt }));
  } finally {
    connection.close();
  }

  const trajectoryPath = resolveTrajectoryDbPath(workspaceDir);
  const trajectory = openSqliteDatabase(trajectoryPath, { readonly: true });
  try {
    const selectProject = trajectory.prepare(`
      SELECT project_dir, MAX(created_at) AS last_seen
      FROM tool_calls
      WHERE session_id = ? AND project_dir IS NOT NULL
      GROUP BY project_dir
      ORDER BY last_seen DESC
    `);
    const candidates: { projectWorkspacePath: string; hostSessionId: string; seenAt: string }[] = [];
    for (const evidence of evidenceRefs) {
      const rows: unknown[] = selectProject.all(evidence.hostSessionId);
      for (const raw of rows) {
        if (!record(raw) || typeof raw.project_dir !== 'string' || !path.isAbsolute(raw.project_dir)
          || typeof raw.last_seen !== 'string') continue;
        try {
          candidates.push({
            projectWorkspacePath: fs.realpathSync.native(raw.project_dir),
            hostSessionId: evidence.hostSessionId,
            seenAt: raw.last_seen > evidence.lastObservedAt ? raw.last_seen : evidence.lastObservedAt,
          });
        } catch { /* stale project paths are not offered as selectable sessions */ }
      }
    }
    const unique = new Map<string, { projectWorkspacePath: string; hostSessionId: string; seenAt: string }>();
    for (const candidate of candidates) {
      const key = `${candidate.projectWorkspacePath}\0${candidate.hostSessionId}`;
      const current = unique.get(key);
      if (!current || candidate.seenAt > current.seenAt) unique.set(key, candidate);
    }
    return [...unique.values()]
      .sort((left, right) => right.seenAt.localeCompare(left.seenAt))
      .slice(0, 100)
      .map(({ projectWorkspacePath, hostSessionId }) => ({ projectWorkspacePath, hostSessionId }));
  } finally {
    trajectory.close();
  }
}
