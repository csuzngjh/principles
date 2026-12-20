import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  createConsentLedgerSourceMaterialAuthorization,
  type SourceMaterialAuthorizationPort,
} from './source-material-authorization.js';
import { openTrajectoryDbReadonly } from '@principles/core/trajectory-store';

export interface CorrectionTrajectoryReader {
  /** Governance turn rows do not carry attested OpenClaw correction hits. */
  sourceKind?: 'governance-observations';
  listRecentSessions(options: { limit: number }): readonly { sessionId: string; updatedAt: string }[];
  listUserTurnsForSession(sessionId: string): readonly {
    rawExcerpt: string;
    correctionDetected: boolean;
    correctionCue: string | null;
    createdAt: string;
  }[];
  /** Optional live authorization gate; the cycle also checks it on both sides of dispatch. */
  isSourceAuthorized?(): boolean;
  /** Omit for a connection owned by the calling host. */
  close?(): void;
}

/**
 * Default observer source for the canonical shared trajectory.db. Keep the
 * existing excerpts and correction flags (not full text or blobs). Read-only:
 * opening a missing database is an error, never an initialization or migration.
 */
export function openCorrectionTrajectory(workspaceDir: string): CorrectionTrajectoryReader {
  const db = openTrajectoryDbReadonly(workspaceDir);
  return {
    listRecentSessions({ limit }) {
      return db.prepare(`
        SELECT session_id, updated_at FROM sessions ORDER BY updated_at DESC LIMIT ?
      `).all(limit).map((value) => {
        const row = value as Record<string, unknown>;
        return { sessionId: String(row.session_id), updatedAt: String(row.updated_at) };
      });
    },
    listUserTurnsForSession(sessionId) {
      // Event order, not insertion order: a turn the evidence backfill recovers
      // from the middle of a session is inserted with the next free turn_index
      // but carries its ORIGINAL created_at. Ordering by turn_index would read
      // the Owner's earlier message after a later one, and the observer's tail
      // window is cut from this sequence.
      return db.prepare(`
        SELECT raw_excerpt, correction_detected, correction_cue, created_at FROM user_turns
        WHERE session_id = ? ORDER BY created_at ASC, turn_index ASC
      `).all(sessionId).map((value) => {
        const row = value as Record<string, unknown>;
        return {
          rawExcerpt: String(row.raw_excerpt ?? ''),
          correctionDetected: Boolean(row.correction_detected),
          correctionCue: row.correction_cue ? String(row.correction_cue) : null,
          createdAt: String(row.created_at),
        };
      });
    },
    close: () => { db.close(); },
  };
}

export interface GovernanceCorrectionTrajectoryInput {
  workspaceDir: string;
  hostKind: 'codex' | 'workbuddy';
  sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
}

const ELIGIBLE_GOVERNANCE_TURNS = `
  host_kind = ?
  AND kind = 'user_turn'
  AND completeness = 'complete'
  AND retention_class IN ('operational', 'promoted')
  AND visible_text IS NOT NULL AND TRIM(visible_text) <> ''
`;

const MAX_GOVERNANCE_SESSIONS = 20;
const MAX_GOVERNANCE_TURNS_PER_SESSION = 40;
const MAX_GOVERNANCE_EXCERPT_CHARS = 401;
const READER_BUSY_TIMEOUT_MS = 250;

/** Exact-host, exact-rollout reads. Every call checks current consent BEFORE
 * opening SQLite; no fallback to the plugin tables or a parent rollout. */
export function openGovernanceCorrectionTrajectory(input: GovernanceCorrectionTrajectoryInput): CorrectionTrajectoryReader {
  const { workspaceDir, hostKind } = input;
  const auth = input.sourceMaterialAuthorization ?? createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  const isSourceAuthorized = () => auth.isHostSourceMaterialAuthorized(hostKind).authorized;

  function readRows<T>(query: (db: Database.Database) => readonly T[]): readonly T[] {
    if (!isSourceAuthorized()) return [];
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    if (!fs.existsSync(dbPath)) return [];
    let db: Database.Database | undefined;
    try {
      db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: READER_BUSY_TIMEOUT_MS });
      // A separate process could have withdrawn consent during open/lock wait.
      return isSourceAuthorized() ? query(db) : [];
    } catch (error) {
      if ((!db && !fs.existsSync(dbPath))
        || (error instanceof Error && /no such table: (?:main\.)?governance_observations\b/.test(error.message))) {
        return [];
      }
      throw error;
    } finally {
      db?.close();
    }
  }

  return {
    sourceKind: 'governance-observations',
    isSourceAuthorized,
    listRecentSessions({ limit }) {
      if (!Number.isFinite(limit) || limit < 1) return [];
      return readRows((db) => db.prepare(`
        SELECT rollout_identity, MAX(observed_at) AS updated_at
        FROM governance_observations WHERE ${ELIGIBLE_GOVERNANCE_TURNS}
        GROUP BY rollout_identity ORDER BY updated_at DESC, rollout_identity ASC LIMIT ?
      `).all(hostKind, Math.min(Math.trunc(limit), MAX_GOVERNANCE_SESSIONS)).flatMap((value) => {
        const row = value as Record<string, unknown>;
        return typeof row.rollout_identity === 'string' && typeof row.updated_at === 'string'
          ? [{ sessionId: row.rollout_identity, updatedAt: row.updated_at }]
          : [];
      }));
    },
    listUserTurnsForSession(sessionId) {
      return readRows((db) => db.prepare(`
        SELECT excerpt, observed_at FROM (
          SELECT substr(visible_text, 1, ?) AS excerpt, observed_at, source_order, id
          FROM governance_observations WHERE ${ELIGIBLE_GOVERNANCE_TURNS} AND rollout_identity = ?
          ORDER BY source_order DESC, id DESC LIMIT ?
        ) ORDER BY source_order ASC, id ASC
      `).all(MAX_GOVERNANCE_EXCERPT_CHARS, hostKind, sessionId, MAX_GOVERNANCE_TURNS_PER_SESSION).flatMap((value) => {
        const row = value as Record<string, unknown>;
        // Ingestion does not attest a plugin-style correction hit. Never
        // give the model a fabricated hit, cue or FP evidence to learn from.
        return typeof row.excerpt === 'string' && typeof row.observed_at === 'string'
          ? [{ rawExcerpt: row.excerpt, createdAt: row.observed_at, correctionDetected: false, correctionCue: null }]
          : [];
      }));
    },
  };
}
