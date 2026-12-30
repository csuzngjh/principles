/**
 * SQLite-backed cross-process persistence for session-level principle
 * selection caches.
 *
 * Why this exists:
 *   - OpenClaw runs a long-lived host process, so an in-memory Map survives
 *     across turns until restart.
 *   - Codex and WorkBuddy invoke PD hooks in short-lived subprocesses per turn,
 *     so an in-memory-only cache would suffer `cold_start` on every turn.
 *
 * Storage boundary:
 *   - Lives at `<workspaceDir>/.state/session-selection-cache.db` (separate
 *     from `.pd/state.db` Clean-Slate governance baseline and separate from
 *     `.state/trajectory.db`).
 *   - Uses `@principles/host-runtime`'s canonical `openSqliteDatabase` factory
 *     with WAL mode and bounded `busy_timeout` so hot-path reads never stall
 *     `before_prompt_build`.
 *   - Stores only structured score maps and opaque instruction digests (plus
 *     bounded anchor text for expiry/retry continuity) — never credentials.
 */
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqliteDatabase, safeCloseSqliteDatabase } from './workspace-database.js';

export const SESSION_SELECTION_CACHE_DB_FILENAME = 'session-selection-cache.db';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_selection_cache (
  session_id TEXT PRIMARY KEY,
  corpus_fingerprint TEXT NOT NULL,
  anchor_instruction_digest TEXT NOT NULL,
  anchor_turn_id TEXT NOT NULL,
  scores_json TEXT NOT NULL,
  attempted_ids_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  partial_since INTEGER,
  turns_served INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('ok', 'partial')),
  anchor_instruction TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_selection_cache_updated_at
  ON session_selection_cache(updated_at DESC);
`;

export interface PersistedSessionSelectionRecord {
  readonly corpusFingerprint: string;
  readonly anchorInstructionDigest: string;
  readonly anchorTurnId: string;
  readonly scores: ReadonlyMap<string, number>;
  readonly attemptedIds: ReadonlySet<string>;
  readonly updatedAt: number;
  readonly partialSince?: number;
  readonly turnsServed: number;
  readonly status: 'ok' | 'partial';
  readonly anchorInstruction?: string;
}

export interface SessionSelectionCacheWriteInput {
  readonly workspaceDir: string;
  readonly sessionId: string;
  readonly record: PersistedSessionSelectionRecord;
  readonly maxSessions: number;
  /** A deadline-bound subprocess can request a nonblocking cache write. */
  readonly busyTimeoutMs?: number;
}

export interface SessionSelectionCacheStore {
  read(workspaceDir: string, sessionId: string): PersistedSessionSelectionRecord | undefined;
  write(input: SessionSelectionCacheWriteInput): void;
  incrementTurnsServed(workspaceDir: string, sessionId: string): void;
  delete(workspaceDir: string, sessionId: string): void;
}

export function resolveSessionSelectionCacheDbPath(workspaceDir: string): string {
  return path.join(workspaceDir, '.state', SESSION_SELECTION_CACHE_DB_FILENAME);
}

interface CacheRow {
  corpus_fingerprint: string;
  anchor_instruction_digest: string;
  anchor_turn_id: string;
  scores_json: string;
  attempted_ids_json: string;
  updated_at: number;
  partial_since: number | null;
  turns_served: number;
  status: string;
  anchor_instruction: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseScoresJson(raw: string): Map<string, number> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const map = new Map<string, number>();
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) {
        map.set(key, value);
      }
    }
    return map;
  } catch {
    return null;
  }
}

function parseCacheRow(raw: unknown): CacheRow | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.corpus_fingerprint !== 'string'
    || typeof raw.anchor_instruction_digest !== 'string'
    || typeof raw.anchor_turn_id !== 'string'
    || typeof raw.scores_json !== 'string'
    || typeof raw.attempted_ids_json !== 'string'
    || typeof raw.updated_at !== 'number'
    || typeof raw.turns_served !== 'number'
    || typeof raw.status !== 'string'
  ) {
    return undefined;
  }
  const partialSince = typeof raw.partial_since === 'number' ? raw.partial_since : null;
  const anchorInstruction = typeof raw.anchor_instruction === 'string' ? raw.anchor_instruction : null;
  return {
    corpus_fingerprint: raw.corpus_fingerprint,
    anchor_instruction_digest: raw.anchor_instruction_digest,
    anchor_turn_id: raw.anchor_turn_id,
    scores_json: raw.scores_json,
    attempted_ids_json: raw.attempted_ids_json,
    updated_at: raw.updated_at,
    partial_since: partialSince,
    turns_served: raw.turns_served,
    status: raw.status,
    anchor_instruction: anchorInstruction,
  };
}

function parseAttemptedIdsJson(raw: string): Set<string> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const set = new Set<string>();
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0) set.add(item);
    }
    return set;
  } catch {
    return null;
  }
}

function ensureSchema(db: Database.Database): void {
  db.exec(SCHEMA_SQL);
}

export interface SqliteSessionSelectionCacheStoreOptions {
  /** Short read timeout so hot-path lookups never stall `before_prompt_build`. */
  readonly readBusyTimeoutMs?: number;
  /** Bounded write timeout for background cache commits. */
  readonly writeBusyTimeoutMs?: number;
  /** Optional observer for persistence errors (never thrown on hot path). */
  readonly onError?: (operation: 'read' | 'write' | 'increment' | 'delete', error: unknown) => void;
}

export function createSqliteSessionSelectionCacheStore(
  options: SqliteSessionSelectionCacheStoreOptions = {},
): SessionSelectionCacheStore {
  const readBusyTimeoutMs = options.readBusyTimeoutMs ?? 50;
  const writeBusyTimeoutMs = options.writeBusyTimeoutMs ?? 1000;

  return {
    read(workspaceDir: string, sessionId: string): PersistedSessionSelectionRecord | undefined {
      const dbPath = resolveSessionSelectionCacheDbPath(workspaceDir);
      if (!fs.existsSync(dbPath)) return undefined;
      let db: Database.Database | undefined;
      try {
        db = openSqliteDatabase(dbPath, {
          readonly: true,
          fileMustExist: true,
          busyTimeoutMs: readBusyTimeoutMs,
        });
        const rawRow: unknown = db
          .prepare(
            `SELECT corpus_fingerprint, anchor_instruction_digest, anchor_turn_id,
                    scores_json, attempted_ids_json, updated_at, partial_since,
                    turns_served, status, anchor_instruction
               FROM session_selection_cache
              WHERE session_id = ?`,
          )
          .get(sessionId);
        const row = parseCacheRow(rawRow);
        if (!row) return undefined;
        if (row.status !== 'ok' && row.status !== 'partial') return undefined;
        const scores = parseScoresJson(row.scores_json);
        const attemptedIds = parseAttemptedIdsJson(row.attempted_ids_json);
        if (!scores || !attemptedIds) return undefined;
        return {
          corpusFingerprint: row.corpus_fingerprint,
          anchorInstructionDigest: row.anchor_instruction_digest,
          anchorTurnId: row.anchor_turn_id,
          scores,
          attemptedIds,
          updatedAt: row.updated_at,
          ...(typeof row.partial_since === 'number' ? { partialSince: row.partial_since } : {}),
          turnsServed: Number.isInteger(row.turns_served) && row.turns_served >= 0 ? row.turns_served : 0,
          status: row.status,
          ...(typeof row.anchor_instruction === 'string' && row.anchor_instruction.length > 0
            ? { anchorInstruction: row.anchor_instruction }
            : {}),
        };
      } catch (error) {
        options.onError?.('read', error);
        return undefined;
      } finally {
        safeCloseSqliteDatabase(db);
      }
    },

    write(input: SessionSelectionCacheWriteInput): void {
      const { workspaceDir, sessionId, record, maxSessions } = input;
      const dbPath = resolveSessionSelectionCacheDbPath(workspaceDir);
      let db: Database.Database | undefined;
      try {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        const openedDb = openSqliteDatabase(dbPath, {
          readonly: false,
          busyTimeoutMs: input.busyTimeoutMs ?? writeBusyTimeoutMs,
          onOpen: ensureSchema,
        });
        db = openedDb;
        const scoresObj: Record<string, number> = {};
        for (const [k, v] of record.scores.entries()) {
          scoresObj[k] = v;
        }
        const safeMax = Math.max(1, Math.trunc(maxSessions));
        const tx = openedDb.transaction(() => {
          openedDb.prepare(
            `INSERT INTO session_selection_cache (
               session_id, corpus_fingerprint, anchor_instruction_digest, anchor_turn_id,
               scores_json, attempted_ids_json, updated_at, partial_since,
               turns_served, status, anchor_instruction
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET
               corpus_fingerprint = excluded.corpus_fingerprint,
               anchor_instruction_digest = excluded.anchor_instruction_digest,
               anchor_turn_id = excluded.anchor_turn_id,
               scores_json = excluded.scores_json,
               attempted_ids_json = excluded.attempted_ids_json,
               updated_at = excluded.updated_at,
               partial_since = excluded.partial_since,
               turns_served = excluded.turns_served,
               status = excluded.status,
               anchor_instruction = excluded.anchor_instruction`,
          ).run(
            sessionId,
            record.corpusFingerprint,
            record.anchorInstructionDigest,
            record.anchorTurnId,
            JSON.stringify(scoresObj),
            JSON.stringify([...record.attemptedIds]),
            record.updatedAt,
            record.partialSince ?? null,
            record.turnsServed,
            record.status,
            record.anchorInstruction ?? null,
          );

          openedDb.prepare(
            `DELETE FROM session_selection_cache
              WHERE session_id NOT IN (
                SELECT session_id FROM session_selection_cache
                 ORDER BY updated_at DESC
                 LIMIT ?
              )`,
          ).run(safeMax);
        });
        tx();
      } catch (error) {
        options.onError?.('write', error);
      } finally {
        safeCloseSqliteDatabase(db);
      }
    },

    incrementTurnsServed(workspaceDir: string, sessionId: string): void {
      const dbPath = resolveSessionSelectionCacheDbPath(workspaceDir);
      if (!fs.existsSync(dbPath)) return;
      let db: Database.Database | undefined;
      try {
        db = openSqliteDatabase(dbPath, {
          readonly: false,
          fileMustExist: true,
          busyTimeoutMs: readBusyTimeoutMs,
        });
        db.prepare(
          `UPDATE session_selection_cache
              SET turns_served = turns_served + 1
            WHERE session_id = ?`,
        ).run(sessionId);
      } catch (error) {
        options.onError?.('increment', error);
      } finally {
        safeCloseSqliteDatabase(db);
      }
    },

    delete(workspaceDir: string, sessionId: string): void {
      const dbPath = resolveSessionSelectionCacheDbPath(workspaceDir);
      if (!fs.existsSync(dbPath)) return;
      let db: Database.Database | undefined;
      try {
        db = openSqliteDatabase(dbPath, {
          readonly: false,
          fileMustExist: true,
          busyTimeoutMs: readBusyTimeoutMs,
        });
        db.prepare(`DELETE FROM session_selection_cache WHERE session_id = ?`).run(sessionId);
      } catch (error) {
        options.onError?.('delete', error);
      } finally {
        safeCloseSqliteDatabase(db);
      }
    },
  };
}

/** Disposable per-host continuity: only selected IDs/depth, no prompt or transcript. */
export interface LexicalSelectionKey {
  readonly workspaceDir: string;
  readonly hostKind: string;
  readonly sessionId: string;
  readonly runId: string;
}

export interface LexicalSelectionWriteInput extends LexicalSelectionKey {
  readonly ids: readonly string[];
  readonly depth: number;
  readonly maxSessions: number;
}

export function readLexicalSelection({ workspaceDir, hostKind, sessionId, runId }: LexicalSelectionKey) {
  const dbPath = resolveSessionSelectionCacheDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return undefined;
  let db: Database.Database | undefined;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true, fileMustExist: true, busyTimeoutMs: 0 });
    const row = db.prepare(`SELECT run, ids, depth, previous_ids, previous_depth
      FROM lexical_continuation WHERE host=? AND session=?`).get(hostKind, sessionId);
    if (!isRecord(row) || typeof row.run !== 'string') return undefined;
    const replay = row.run === runId;
    const ids = replay ? row.previous_ids : row.ids;
    const depth = replay ? row.previous_depth : row.depth;
    const list = typeof ids === 'string' ? parseAttemptedIdsJson(ids) : null;
    if (!list || typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 0) return undefined;
    return { lastDynamicIds: [...list], continuationDepth: depth, lastRunId: row.run };
  } catch { return undefined; } finally { safeCloseSqliteDatabase(db); }
}

export function writeLexicalSelection({
  workspaceDir, hostKind, sessionId, runId, ids, depth, maxSessions,
}: LexicalSelectionWriteInput): void {
  const dbPath = resolveSessionSelectionCacheDbPath(workspaceDir);
  let db: Database.Database | undefined;
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const conn = openSqliteDatabase(dbPath, { readonly: false, busyTimeoutMs: 0 });
    db = conn;
    conn.transaction(() => {
      conn.exec(`CREATE TABLE IF NOT EXISTS lexical_continuation (
        host TEXT NOT NULL, session TEXT NOT NULL, run TEXT NOT NULL, ids TEXT NOT NULL,
        depth INTEGER NOT NULL, previous_ids TEXT NOT NULL, previous_depth INTEGER NOT NULL,
        updated INTEGER NOT NULL, PRIMARY KEY (host,session))`);
      conn.prepare(`INSERT INTO lexical_continuation(host,session,run,ids,depth,previous_ids,previous_depth,updated)
        VALUES(?,?,?,?,?,'[]',0,?)
        ON CONFLICT(host,session) DO UPDATE SET run=excluded.run, ids=excluded.ids,
          depth=CASE WHEN lexical_continuation.run=excluded.run
            THEN MIN(excluded.depth, lexical_continuation.previous_depth+1) ELSE excluded.depth END,
          previous_ids=CASE WHEN lexical_continuation.run=excluded.run
            THEN lexical_continuation.previous_ids ELSE lexical_continuation.ids END,
          previous_depth=CASE WHEN lexical_continuation.run=excluded.run
            THEN lexical_continuation.previous_depth ELSE lexical_continuation.depth END,
          updated=excluded.updated`).run(hostKind, sessionId, runId, JSON.stringify(ids), depth, Date.now());
      conn.prepare(`DELETE FROM lexical_continuation WHERE rowid IN
        (SELECT rowid FROM lexical_continuation ORDER BY updated DESC,rowid DESC LIMIT -1 OFFSET ?)`).run(maxSessions);
    })();
  } catch { /* Contention or missing storage never blocks prompt construction. */ }
  finally { safeCloseSqliteDatabase(db); }
}
