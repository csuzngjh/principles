/**
 * Conversational Intent Proposal Capture & 4 Anti-Whiplash Guardrails —
 * SPEC-PD-INTENT-ACTIVATION-V2-001 §5.2.
 *
 * Dual-channel capture:
 * 1. Explicit Command Channel: deterministic prefixes on verified Owner
 *    user-turn prompt text ONLY (never assistant output, tool output, or web
 *    content). Persists directly into `trajectory.db::intent_proposals`
 *    (`trigger_kind = 'explicit_command'`, `status = 'pending'`).
 * 2. Implicit Observation Channel (R5 Idle Audit): inserts into
 *    `trajectory.db::intent_proposal_observations` with 30-day TTL and 500-row
 *    FIFO cap; promotes idempotently to `intent_proposals` ONLY when
 *    `COUNT(DISTINCT session_id) >= 2` for `(section_key, fingerprint)`.
 *
 * Neither channel ever mutates `.principles/INTENT.<lang>.md` on disk.
 * All durable state lives in `trajectory.db` (never touches `state.db`).
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  analyzeIntentDocSections,
  parseIntentDocSections,
  type IntentDocSections,
  type IntentLang,
} from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { createHostIntentDocReader, resolveHostIntentLang } from './intent-doc-reader.js';
import { openSqliteDatabase, safeCloseSqliteDatabase } from './workspace-database.js';

export type IntentProposalLayer = 'slow_charter' | 'fast_tactical';
export type IntentProposalTriggerKind = 'explicit_command' | 'repeated_sessions';
export type IntentProposalStatus = 'pending' | 'applied' | 'dismissed_one_off' | 'expired';
export type IntentProposalHostKind = 'openclaw' | 'codex' | 'workbuddy';

export const SLOW_CHARTER_SECTIONS: readonly (keyof IntentDocSections)[] = [
  'why',
  'desiredOutcome',
  'nonNegotiables',
];
export const FAST_TACTICAL_SECTIONS: readonly (keyof IntentDocSections)[] = [
  'currentStrategicFocus',
  'stopEscalation',
];
export const ALL_INTENT_SECTION_KEYS: readonly (keyof IntentDocSections)[] = [
  'why',
  'desiredOutcome',
  'nonNegotiables',
  'stopEscalation',
  'currentStrategicFocus',
];

const SLOW_CHARTER_SET = new Set<string>(SLOW_CHARTER_SECTIONS);
const VALID_SECTION_SET = new Set<string>(ALL_INTENT_SECTION_KEYS);

export const MAX_EXPLICIT_INTENT_COMMAND_CHARS = 500;
export const MAX_IMPLICIT_INTENT_STATEMENT_CHARS = 300;
export const MAX_EXISTING_EXCERPT_CHARS = 400;
export const INTENT_OBSERVATION_TTL_DAYS = 30;
export const INTENT_OBSERVATION_FIFO_CAP = 500;
const PROMOTION_MIN_DISTINCT_SESSIONS = 2;

export const INTENT_PROPOSAL_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS intent_proposal_observations (
    observation_id TEXT PRIMARY KEY,
    host_kind TEXT NOT NULL CHECK (host_kind IN ('openclaw', 'codex', 'workbuddy')),
    session_id TEXT NOT NULL,
    section_key TEXT NOT NULL CHECK (section_key IN ('why', 'desiredOutcome', 'nonNegotiables', 'stopEscalation', 'currentStrategicFocus')),
    fingerprint TEXT NOT NULL,
    statement TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE (session_id, section_key, fingerprint)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ipo_section_fp
    ON intent_proposal_observations (section_key, fingerprint, expires_at)`,
  `CREATE TABLE IF NOT EXISTS intent_proposals (
    proposal_id TEXT PRIMARY KEY,
    layer TEXT NOT NULL CHECK (layer IN ('slow_charter', 'fast_tactical')),
    section_key TEXT NOT NULL CHECK (section_key IN ('why', 'desiredOutcome', 'nonNegotiables', 'stopEscalation', 'currentStrategicFocus')),
    trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('explicit_command', 'repeated_sessions')),
    fingerprint TEXT NOT NULL,
    proposed_text TEXT NOT NULL,
    distinct_session_count INTEGER NOT NULL CHECK (distinct_session_count >= 1),
    conflicts_with_existing INTEGER NOT NULL DEFAULT 0,
    existing_excerpt TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'dismissed_one_off', 'expired')),
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    applied_version_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_intent_proposals_status
    ON intent_proposals (status, created_at DESC)`,
];

export function ensureIntentProposalSchema(db: Database.Database): void {
  for (const stmt of INTENT_PROPOSAL_SCHEMA_STATEMENTS) {
    db.exec(stmt);
  }
}

export function isValidIntentSectionKey(value: unknown): value is keyof IntentDocSections {
  return typeof value === 'string' && VALID_SECTION_SET.has(value);
}

export function classifyIntentSectionLayer(sectionKey: keyof IntentDocSections): IntentProposalLayer {
  return SLOW_CHARTER_SET.has(sectionKey) ? 'slow_charter' : 'fast_tactical';
}

export function normalizeIntentStatementForComparison(text: string): string {
  return text
    .toLowerCase()
    // Strip ASCII and common CJK punctuation, collapse whitespace
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function computeIntentProposalFingerprint(
  sectionKey: keyof IntentDocSections,
  text: string,
): string {
  const normalized = normalizeIntentStatementForComparison(text);
  return createHash('sha256').update(`${sectionKey}:${normalized}`).digest('hex');
}

export type ExplicitIntentCommandParse =
  | { readonly matched: false }
  | {
      readonly matched: true;
      readonly sectionKey: keyof IntentDocSections;
      readonly layer: IntentProposalLayer;
      readonly text: string | null;
      readonly reason?: 'statement_empty' | 'statement_too_long';
    };

const EXPLICIT_PREFIX_SPECS: readonly {
  readonly pattern: RegExp;
  readonly sectionKey: keyof IntentDocSections;
}[] = [
  { pattern: /^PD\s*记录意图\s*[:：]/iu, sectionKey: 'currentStrategicFocus' },
  { pattern: /^PD\s+intent\s*[:：]/iu, sectionKey: 'currentStrategicFocus' },
  { pattern: /^PD\s*记录红线\s*[:：]/iu, sectionKey: 'nonNegotiables' },
  { pattern: /^PD\s+redline\s*[:：]/iu, sectionKey: 'nonNegotiables' },
  { pattern: /^PD\s*记录叫停\s*[:：]/iu, sectionKey: 'stopEscalation' },
  { pattern: /^PD\s+stop\s*[:：]/iu, sectionKey: 'stopEscalation' },
];

/**
 * Deterministic prefix parser for verified Owner user-turn prompts ONLY.
 * Mirrors `explicit-owner-statement-prefix.ts`.
 * Accepts both full-width (`：`) and half-width (`:`) colons with optional whitespace.
 */
export function parseExplicitIntentCommand(prompt: unknown): ExplicitIntentCommandParse {
  if (typeof prompt !== 'string') return { matched: false };
  const trimmedStart = prompt.trimStart();
  for (const spec of EXPLICIT_PREFIX_SPECS) {
    const match = spec.pattern.exec(trimmedStart);
    if (!match) continue;
    const remainder = trimmedStart.slice(match[0].length).trim();
    const layer = classifyIntentSectionLayer(spec.sectionKey);
    if (remainder.length === 0) {
      return { matched: true, sectionKey: spec.sectionKey, layer, text: null, reason: 'statement_empty' };
    }
    if (Array.from(remainder).length > MAX_EXPLICIT_INTENT_COMMAND_CHARS) {
      return { matched: true, sectionKey: spec.sectionKey, layer, text: null, reason: 'statement_too_long' };
    }
    return { matched: true, sectionKey: spec.sectionKey, layer, text: remainder };
  }
  return { matched: false };
}

export interface IntentConflictDetection {
  readonly conflictsWithExisting: boolean;
  readonly existingExcerpt: string | null;
}

interface ParsedIntentConflictSnapshot {
  readonly parsed: IntentDocSections;
  readonly authoredKeys: ReadonlySet<keyof IntentDocSections>;
}

function loadParsedIntentSnapshot(
  workspaceDir: string,
  explicitLang?: IntentLang,
): ParsedIntentConflictSnapshot | null {
  try {
    const lang = explicitLang ?? resolveHostIntentLang(workspaceDir);
    const read = createHostIntentDocReader({ workspaceDir, lang }).readIntentDoc();
    if (!read.ok || !read.doc) return null;
    const parsed = parseIntentDocSections(read.doc.raw);
    const analyses = analyzeIntentDocSections(parsed, lang);
    const authoredKeys = new Set<keyof IntentDocSections>();
    for (const analysis of analyses) {
      if (analysis.state === 'authored') authoredKeys.add(analysis.key);
    }
    return { parsed, authoredKeys };
  } catch (err) {
    console.warn(`[PD:IntentProposal] conflict detection failed: ${String(err).slice(0, 200)}`);
    return null;
  }
}

function detectIntentConflictFromSnapshot(
  snapshot: ParsedIntentConflictSnapshot | null,
  sectionKey: keyof IntentDocSections,
  proposedText: string,
): IntentConflictDetection {
  if (!snapshot || !snapshot.authoredKeys.has(sectionKey)) {
    return { conflictsWithExisting: false, existingExcerpt: null };
  }
  const existingRaw = (snapshot.parsed[sectionKey] ?? '').trim();
  if (existingRaw.length === 0) {
    return { conflictsWithExisting: false, existingExcerpt: null };
  }
  const normExisting = normalizeIntentStatementForComparison(existingRaw);
  const normProposed = normalizeIntentStatementForComparison(proposedText);
  if (normExisting === normProposed) {
    return { conflictsWithExisting: false, existingExcerpt: null };
  }
  const codePoints = Array.from(existingRaw);
  const excerpt = codePoints.length > MAX_EXISTING_EXCERPT_CHARS
    ? `${codePoints.slice(0, MAX_EXISTING_EXCERPT_CHARS - 1).join('')}…`
    : existingRaw;
  return { conflictsWithExisting: true, existingExcerpt: excerpt };
}

export function detectIntentConflict(args: {
  readonly workspaceDir: string;
  readonly sectionKey: keyof IntentDocSections;
  readonly proposedText: string;
  readonly lang?: IntentLang;
}): IntentConflictDetection {
  const snapshot = loadParsedIntentSnapshot(args.workspaceDir, args.lang);
  return detectIntentConflictFromSnapshot(snapshot, args.sectionKey, args.proposedText);
}

export interface IntentProposalRecord {
  readonly proposalId: string;
  readonly layer: IntentProposalLayer;
  readonly sectionKey: keyof IntentDocSections;
  readonly triggerKind: IntentProposalTriggerKind;
  readonly fingerprint: string;
  readonly proposedText: string;
  readonly distinctSessionCount: number;
  readonly conflictsWithExisting: boolean;
  readonly existingExcerpt: string | null;
  readonly status: IntentProposalStatus;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly appliedVersionId: string | null;
}

function mapProposalRow(raw: unknown): IntentProposalRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.proposal_id !== 'string') return null;
  if (row.layer !== 'slow_charter' && row.layer !== 'fast_tactical') return null;
  if (!isValidIntentSectionKey(row.section_key)) return null;
  if (row.trigger_kind !== 'explicit_command' && row.trigger_kind !== 'repeated_sessions') return null;
  if (typeof row.fingerprint !== 'string') return null;
  if (typeof row.proposed_text !== 'string') return null;
  if (typeof row.distinct_session_count !== 'number') return null;
  if (
    row.status !== 'pending'
    && row.status !== 'applied'
    && row.status !== 'dismissed_one_off'
    && row.status !== 'expired'
  ) {
    return null;
  }
  if (typeof row.created_at !== 'string') return null;
  return {
    proposalId: row.proposal_id,
    layer: row.layer,
    sectionKey: row.section_key,
    triggerKind: row.trigger_kind,
    fingerprint: row.fingerprint,
    proposedText: row.proposed_text,
    distinctSessionCount: row.distinct_session_count,
    conflictsWithExisting: row.conflicts_with_existing === 1,
    existingExcerpt: typeof row.existing_excerpt === 'string' ? row.existing_excerpt : null,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: typeof row.resolved_at === 'string' ? row.resolved_at : null,
    appliedVersionId: typeof row.applied_version_id === 'string' ? row.applied_version_id : null,
  };
}

export interface CaptureExplicitIntentProposalResult {
  readonly captured: boolean;
  readonly matched: boolean;
  readonly proposalId?: string;
  readonly reason?: string;
}

/**
 * Channel 1: Explicit Owner command capture.
 * MUST be invoked strictly on verified Owner user-turn prompt text.
 */
export function captureExplicitOwnerIntentProposal(input: {
  readonly workspaceDir: string;
  readonly hostKind: IntentProposalHostKind;
  readonly sessionId: string;
  readonly userPrompt: unknown;
  readonly now?: Date;
}): CaptureExplicitIntentProposalResult {
  const parsed = parseExplicitIntentCommand(input.userPrompt);
  if (!parsed.matched) return { captured: false, matched: false };
  if (parsed.text === null) {
    return { captured: false, matched: true, reason: parsed.reason ?? 'statement_empty' };
  }

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const fingerprint = computeIntentProposalFingerprint(parsed.sectionKey, parsed.text);
  const conflict = detectIntentConflict({
    workspaceDir: input.workspaceDir,
    sectionKey: parsed.sectionKey,
    proposedText: parsed.text,
  });

  const dbPath = resolveTrajectoryDbPath(input.workspaceDir);
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = openSqliteDatabase(dbPath, { readonly: false, busyTimeoutMs: 250 });
    ensureIntentProposalSchema(db);

    const conn = db;
    const txResult = conn.transaction((): CaptureExplicitIntentProposalResult => {
      const existing = conn
        .prepare(
          `SELECT proposal_id FROM intent_proposals
           WHERE status = 'pending' AND section_key = ? AND fingerprint = ?
           LIMIT 1`,
        )
        .get(parsed.sectionKey, fingerprint) as { proposal_id?: unknown } | undefined;
      if (existing && typeof existing.proposal_id === 'string') {
        conn.prepare(
          `UPDATE intent_proposals
           SET trigger_kind = 'explicit_command', proposed_text = ?, conflicts_with_existing = ?, existing_excerpt = ?
           WHERE proposal_id = ?`,
        ).run(
          parsed.text,
          conflict.conflictsWithExisting ? 1 : 0,
          conflict.existingExcerpt,
          existing.proposal_id,
        );
        return { captured: true, matched: true, proposalId: existing.proposal_id, reason: 'updated_existing' };
      }

      const proposalId = `ip_${randomUUID()}`;
      conn.prepare(
        `INSERT INTO intent_proposals (
           proposal_id, layer, section_key, trigger_kind, fingerprint,
           proposed_text, distinct_session_count, conflicts_with_existing,
           existing_excerpt, status, created_at, resolved_at, applied_version_id
         ) VALUES (?, ?, ?, 'explicit_command', ?, ?, 1, ?, ?, 'pending', ?, NULL, NULL)`,
      ).run(
        proposalId,
        parsed.layer,
        parsed.sectionKey,
        fingerprint,
        parsed.text,
        conflict.conflictsWithExisting ? 1 : 0,
        conflict.existingExcerpt,
        nowIso,
      );
      return { captured: true, matched: true, proposalId };
    })();
    return txResult;
  } catch (err) {
    console.warn(`[PD:IntentProposal] explicit capture failed: ${String(err).slice(0, 200)}`);
    return { captured: false, matched: true, reason: 'storage_error' };
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

export interface RecordImplicitObservationResult {
  readonly recorded: boolean;
  readonly promoted: boolean;
  readonly distinctSessionCount: number;
  readonly proposalId?: string;
}

/**
 * Channel 2: Implicit observation recording inside an existing trajectory.db
 * transaction (R5 idle turn audit). Enforces 30-day TTL, 500-row FIFO cap, and
 * the >= 2 distinct sessions promotion gate (Guardrail 2).
 */
export function recordImplicitIntentObservation(input: {
  readonly db: Database.Database;
  readonly workspaceDir: string;
  readonly hostKind: IntentProposalHostKind;
  readonly sessionId: string;
  readonly sectionKey: keyof IntentDocSections;
  readonly normalizedStatement: string;
  readonly now?: Date;
  /** Optional pre-computed conflict check (avoids disk I/O inside an outer SQLite write lock). */
  readonly conflict?: IntentConflictDetection;
  /** Set true when the caller already ensured schema outside the write transaction. */
  readonly skipSchemaEnsure?: boolean;
}): RecordImplicitObservationResult {
  const trimmed = input.normalizedStatement.trim();
  if (trimmed.length === 0) {
    return { recorded: false, promoted: false, distinctSessionCount: 0 };
  }
  const boundedText = Array.from(trimmed).slice(0, MAX_IMPLICIT_INTENT_STATEMENT_CHARS).join('');
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(now.getTime() + INTENT_OBSERVATION_TTL_DAYS * 86_400_000).toISOString();
  const fingerprint = computeIntentProposalFingerprint(input.sectionKey, boundedText);

  if (input.skipSchemaEnsure !== true) {
    ensureIntentProposalSchema(input.db);
  }

  // 1. Purge expired observations (> 30 days)
  input.db.prepare('DELETE FROM intent_proposal_observations WHERE expires_at <= ?').run(nowIso);

  // 2. Insert idempotently for (session_id, section_key, fingerprint)
  const insertRes = input.db
    .prepare(
      `INSERT OR IGNORE INTO intent_proposal_observations (
         observation_id, host_kind, session_id, section_key,
         fingerprint, statement, observed_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `ipo_${randomUUID()}`,
      input.hostKind,
      input.sessionId,
      input.sectionKey,
      fingerprint,
      boundedText,
      nowIso,
      expiresAtIso,
    );

  // 3. Enforce 500-row FIFO cap per workspace
  const countRow = input.db
    .prepare('SELECT COUNT(*) AS cnt FROM intent_proposal_observations')
    .get() as { cnt?: unknown } | undefined;
  const totalRows = typeof countRow?.cnt === 'number' ? countRow.cnt : 0;
  if (totalRows > INTENT_OBSERVATION_FIFO_CAP) {
    const excess = totalRows - INTENT_OBSERVATION_FIFO_CAP;
    input.db
      .prepare(
        `DELETE FROM intent_proposal_observations
         WHERE observation_id IN (
           SELECT observation_id FROM intent_proposal_observations
           ORDER BY observed_at ASC, observation_id ASC
           LIMIT ?
         )`,
      )
      .run(excess);
  }

  // 4. Check distinct unexpired session count (Guardrail 2)
  const distinctRow = input.db
    .prepare(
      `SELECT COUNT(DISTINCT session_id) AS cnt
       FROM intent_proposal_observations
       WHERE section_key = ? AND fingerprint = ? AND expires_at > ?`,
    )
    .get(input.sectionKey, fingerprint, nowIso) as { cnt?: unknown } | undefined;
  const distinctSessionCount = typeof distinctRow?.cnt === 'number' ? distinctRow.cnt : 0;

  if (distinctSessionCount < PROMOTION_MIN_DISTINCT_SESSIONS) {
    return {
      recorded: insertRes.changes > 0,
      promoted: false,
      distinctSessionCount,
    };
  }

  const conflict = input.conflict ?? detectIntentConflict({
    workspaceDir: input.workspaceDir,
    sectionKey: input.sectionKey,
    proposedText: boundedText,
  });
  const existing = input.db
    .prepare(
      `SELECT proposal_id FROM intent_proposals
       WHERE status = 'pending' AND section_key = ? AND fingerprint = ?
       LIMIT 1`,
    )
    .get(input.sectionKey, fingerprint) as { proposal_id?: unknown } | undefined;
  if (existing && typeof existing.proposal_id === 'string') {
    input.db
      .prepare(
        `UPDATE intent_proposals
         SET distinct_session_count = ?, conflicts_with_existing = ?, existing_excerpt = ?
         WHERE proposal_id = ?`,
      )
      .run(
        distinctSessionCount,
        conflict.conflictsWithExisting ? 1 : 0,
        conflict.existingExcerpt,
        existing.proposal_id,
      );
    return {
      recorded: insertRes.changes > 0,
      promoted: false,
      distinctSessionCount,
      proposalId: existing.proposal_id,
    };
  }

  const proposalId = `ip_${randomUUID()}`;
  input.db
    .prepare(
      `INSERT INTO intent_proposals (
         proposal_id, layer, section_key, trigger_kind, fingerprint,
         proposed_text, distinct_session_count, conflicts_with_existing,
         existing_excerpt, status, created_at, resolved_at, applied_version_id
       ) VALUES (?, ?, ?, 'repeated_sessions', ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
    )
    .run(
      proposalId,
      classifyIntentSectionLayer(input.sectionKey),
      input.sectionKey,
      fingerprint,
      boundedText,
      distinctSessionCount,
      conflict.conflictsWithExisting ? 1 : 0,
      conflict.existingExcerpt,
      nowIso,
    );
  return {
    recorded: insertRes.changes > 0,
    promoted: true,
    distinctSessionCount,
    proposalId,
  };
}

/** List pending proposals refreshed against current disk conflict state. */
export function listPendingIntentProposals(
  workspaceDir: string,
  lang?: IntentLang,
): IntentProposalRecord[] {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return [];
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: 100 });
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'intent_proposals'")
      .get();
    if (!exists) return [];
    const rows: unknown[] = db
      .prepare("SELECT * FROM intent_proposals WHERE status = 'pending' ORDER BY created_at DESC")
      .all();
    const snapshot = rows.length > 0 ? loadParsedIntentSnapshot(workspaceDir, lang) : null;
    const out: IntentProposalRecord[] = [];
    for (const raw of rows) {
      const mapped = mapProposalRow(raw);
      if (!mapped) continue;
      const conflict = detectIntentConflictFromSnapshot(
        snapshot,
        mapped.sectionKey,
        mapped.proposedText,
      );
      out.push({
        ...mapped,
        conflictsWithExisting: conflict.conflictsWithExisting,
        existingExcerpt: conflict.existingExcerpt,
      });
    }
    return out;
  } catch (err) {
    console.warn(`[PD:IntentProposal] list pending failed: ${String(err).slice(0, 200)}`);
    return [];
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

export type IntentProposalLookupResult =
  | { readonly ok: true; readonly proposal: IntentProposalRecord | null }
  | { readonly ok: false; readonly reason: 'storage_error'; readonly error: string };

export function lookupIntentProposalById(
  workspaceDir: string,
  proposalId: string,
): IntentProposalLookupResult {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return { ok: true, proposal: null };
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true, busyTimeoutMs: 100 });
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'intent_proposals'")
      .get();
    if (!exists) return { ok: true, proposal: null };
    const raw = db
      .prepare('SELECT * FROM intent_proposals WHERE proposal_id = ? LIMIT 1')
      .get(proposalId);
    return { ok: true, proposal: mapProposalRow(raw) };
  } catch (err) {
    const error = String(err).slice(0, 200);
    console.warn(`[PD:IntentProposal] lookup failed: ${error}`);
    return { ok: false, reason: 'storage_error', error };
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

export function getIntentProposalById(
  workspaceDir: string,
  proposalId: string,
): IntentProposalRecord | null {
  const looked = lookupIntentProposalById(workspaceDir, proposalId);
  return looked.ok ? looked.proposal : null;
}

export function markIntentProposalDismissed(
  workspaceDir: string,
  proposalId: string,
  now: Date = new Date(),
): boolean {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return false;
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(dbPath, { readonly: false, busyTimeoutMs: 250 });
    ensureIntentProposalSchema(db);
    const res = db
      .prepare(
        `UPDATE intent_proposals
         SET status = 'dismissed_one_off', resolved_at = ?
         WHERE proposal_id = ? AND status = 'pending'`,
      )
      .run(now.toISOString(), proposalId);
    return res.changes === 1;
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

export function markIntentProposalApplied(args: {
  readonly workspaceDir: string;
  readonly proposalId: string;
  readonly appliedVersionId: string;
  readonly now?: Date;
}): boolean {
  const { workspaceDir, proposalId, appliedVersionId, now = new Date() } = args;
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return false;
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(dbPath, { readonly: false, busyTimeoutMs: 250 });
    ensureIntentProposalSchema(db);
    const res = db
      .prepare(
        `UPDATE intent_proposals
         SET status = 'applied', resolved_at = ?, applied_version_id = ?
         WHERE proposal_id = ? AND status = 'pending'`,
      )
      .run(now.toISOString(), appliedVersionId, proposalId);
    return res.changes === 1;
  } finally {
    safeCloseSqliteDatabase(db);
  }
}
