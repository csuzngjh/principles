import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  createConsentLedgerSourceMaterialAuthorization,
  type SourceMaterialAuthorizationPort,
} from './source-material-authorization.js';
import { openTrajectoryDbReadonly } from '@principles/core/trajectory-store';
import { CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID } from './shared-correction-keyword-store.js';

/** SQLite LENGTH stops at NUL. Validate the original, untrimmed string
 * (including supplementary Unicode characters) before using or dispatching it. */
export function isBoundedCorrectionExcerpt(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 800 && !value.includes('\0')
    && Array.from(value).length <= 400 && value.trim().length > 0;
}
function isMissExcerptRow(value: unknown): value is { excerpt:string; evidenceKey:string; feedbackVersion:string } {
  if (value === null || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return isBoundedCorrectionExcerpt(row.excerpt) && typeof row.evidenceKey === 'string'
    && row.evidenceKey.length > 0 && typeof row.feedbackVersion === 'string';
}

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
  /** Bounded, exact retained original text of independently settled misses. */
  listConfirmedMissExcerpts?(): readonly { excerpt: string; evidenceKey: string; feedbackVersion?: string }[];
  /** Optional live authorization gate; the cycle also checks it on both sides of dispatch. */
  isSourceAuthorized?(): boolean;
  /** Optional short consent-locked generation fence; never used across model await. */
  withConsentGeneration?<T>(use: (generation: string) => T): T | null;
  /** Legacy native text has its existing permission; additional ledger-derived
   * MISS material and feedback alone require this separate consent fence. */
  withFeedbackConsentGeneration?<T>(use: (generation: string) => T): T | null;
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
  const auth = createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  const withFeedbackConsentGeneration = <T>(use: (generation:string) => T): T | null =>
    auth.withCurrentDraftConsent?.(['openclaw'],use) ?? null;
  return {
    withFeedbackConsentGeneration,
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
    listConfirmedMissExcerpts() {
      return withFeedbackConsentGeneration(() => {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='governance_cue_feedback'").get()) return [];
        const columns = db.prepare('PRAGMA table_info(governance_cue_feedback)').all() as {name:string}[];
        const unconsumed = columns.some(column => column.name === 'observer_consumed_at') ? 'AND f.observer_consumed_at IS NULL' : '';
        return db.prepare(`
          SELECT f.contribution_key AS evidenceKey, t.raw_excerpt AS excerpt,
            json_array(f.updated_at,f.owner_verdict,f.owner_evidence_ref,f.classifier_verdict,f.classifier_evidence_ref) AS feedbackVersion
          FROM governance_cue_feedback f JOIN user_turns t
            ON f.detection_key = 'openclaw|' || t.session_id || '|user_turn:' || t.rowid
          WHERE f.domain = ? AND f.target_id = ? AND f.host_kind = 'openclaw'
            AND f.owner_verdict IS NULL AND f.outcome = 'miss' AND typeof(t.raw_excerpt)='text' AND length(t.raw_excerpt) BETWEEN 1 AND 400
            AND instr(t.raw_excerpt,char(0))=0 AND length(trim(t.raw_excerpt))>0
            AND typeof(t.created_at)='text' AND julianday(t.created_at) IS NOT NULL
          ${unconsumed}
          ORDER BY julianday(t.created_at) ASC, f.contribution_key ASC LIMIT 12
        `).all(CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID).filter(isMissExcerptRow);
      }) ?? [];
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
    ...(auth.withCurrentDraftConsent === undefined ? {} : {
      withConsentGeneration: <T>(use: (generation: string) => T): T | null =>
        auth.withCurrentDraftConsent?.([hostKind], use) ?? null,
    }),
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
    listConfirmedMissExcerpts() {
      // Keep the originating sampling grant; a mere regrant does not revive
      // stale sampled material. Hold the existing consent lock only for this
      // bounded read, never for dispatch.
      return auth.withCurrentDraftConsent?.([hostKind], generation => readRows(db => {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='governance_cue_feedback'").get()) return [];
        const columns = db.prepare('PRAGMA table_info(governance_cue_feedback)').all() as {name:string}[];
        const generationPredicate = columns.some(column => column.name === 'sample_consent_generation')
          ? 'AND (f.sample_consent_generation IS NULL OR f.sample_consent_generation = ?)' : '';
        const unconsumed = columns.some(column => column.name === 'observer_consumed_at') ? 'AND f.observer_consumed_at IS NULL' : '';
        const args = generationPredicate ? [CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID, hostKind, generation] : [CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID, hostKind];
        return db.prepare(`
          SELECT f.contribution_key AS evidenceKey, o.visible_text AS excerpt,
            json_array(f.updated_at,f.owner_verdict,f.owner_evidence_ref,f.classifier_verdict,f.classifier_evidence_ref) AS feedbackVersion
          FROM governance_cue_feedback f JOIN governance_observations o
            ON f.detection_key = o.logical_key AND f.host_kind = o.host_kind
          WHERE f.domain = ? AND f.target_id = ? AND f.host_kind = ?
            AND f.owner_verdict IS NULL AND f.outcome = 'miss' AND o.kind = 'user_turn' AND o.completeness = 'complete'
            AND o.retention_class IN ('operational','promoted')
            AND o.transcript_record_key IS NOT NULL AND TRIM(o.transcript_record_key) <> ''
            AND o.host_turn_id IS NOT NULL AND TRIM(o.host_turn_id) <> ''
            AND typeof(o.visible_text)='text' AND length(o.visible_text) BETWEEN 1 AND 400
            AND instr(o.visible_text,char(0))=0 AND length(trim(o.visible_text))>0
            AND typeof(o.observed_at)='text' AND julianday(o.observed_at) IS NOT NULL
            ${generationPredicate} ${unconsumed}
          ORDER BY julianday(o.observed_at) ASC, f.contribution_key ASC LIMIT 12
        `).all(...args).filter(isMissExcerptRow);
      })) ?? [];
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
