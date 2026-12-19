/**
 * Cue Feedback — the ONE shared write path of the "feedback" operation
 * (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.2, §4.1, §5.1).
 *
 * A contribution is keyed by workspace (its trajectory.db) + domain + target +
 * the ORIGINAL detection identity. One observation contributes once per
 * target: a redelivery of the same verdict changes nothing, a corrected
 * verdict from the same source replaces the earlier one, and an unresolved
 * conflict between independent classifier verdicts excludes the sample with a
 * recorded reason (no arbitration service, no verdict ledger). An explicit,
 * relatable Owner semantic answer prevails over a classifier verdict.
 *
 * Per-cue statistics are DERIVED from the active contributions when they are
 * read. Nothing here mutates a keyword store, an admission decision or a Pain,
 * and a learning write can never block an Owner action: every failure is a
 * structured result, never a throw.
 *
 * What is stored: identifiers, verdicts, counts and offsets only — never the
 * original conversation text, model reasons, context copies or matched
 * fragments (§5.3).
 *
 * This file deliberately has no runtime-relative imports, so a child process
 * can load it directly (Node type stripping) for cross-process tests.
 */
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { convergeTrajectorySchemaVersion } from '@principles/core/runtime/trajectory-schema';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import type { ObservationDatabaseFactory } from './governance-observation-store.js';

export type CueVerdict = 'positive' | 'negative' | 'unknown';
export type CueVerdictSourceKind = 'owner_semantic' | 'classifier';
export type CueFeedbackOutcome = 'tp' | 'fp' | 'miss' | 'tn' | 'unknown' | 'excluded';

export interface CueDegradation {
  readonly ok: false;
  readonly reason: string;
  readonly nextAction: string;
}

/** One attributed valid hit as it was produced by the detection (never raw text). */
export interface CueAttributedMatch {
  readonly cueId: string;
  readonly start: number;
  readonly end: number;
}

/**
 * The detection facts of ONE real input, as recorded when the detection ran.
 * `recalled` must agree with `attribution` (a target is recalled exactly when at
 * least one valid hit was attributed).
 */
export interface CueDetectionFacts {
  /** Stable identity of the real input in its host (observation key / turn row). */
  readonly detectionKey: string;
  readonly hostKind: string;
  readonly recalled: boolean;
  /** Keyword-store snapshot revision at detection. Trace and attribution only. */
  readonly storeRevision: number;
  readonly attribution: readonly CueAttributedMatch[];
}

export interface RecordCueFeedbackInput {
  readonly workspaceDir: string;
  readonly domain: string;
  /** The target as it is NOW: a target that is no longer active cannot be revived by late feedback. */
  readonly target: { readonly id: string; readonly active: boolean };
  readonly source: { readonly kind: CueVerdictSourceKind; readonly evidenceRef: string };
  readonly verdict: CueVerdict;
  /** `null` when no original detection record exists: the sample is unknown, never a MISS. */
  readonly detection: CueDetectionFacts | null;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type RecordCueFeedbackResult =
  | { readonly ok: true; readonly changed: boolean; readonly outcome: CueFeedbackOutcome; readonly reason: string | null }
  | CueDegradation;

export interface CueFeedbackStats {
  readonly counts: { readonly tp: number; readonly fp: number; readonly miss: number; readonly tn: number; readonly unknown: number; readonly excluded: number };
  /**
   * Per-cue counts. A cue is credited with a TP / FP only when the detection
   * attributed exactly one valid hit (or per-cue evidence exists); with several
   * attributed hits a sentence-level verdict proves nothing about each word, so
   * those rows only count as exposure.
   */
  readonly cues: Readonly<Record<string, { readonly tp: number; readonly fp: number; readonly exposure: number }>>;
  /** Bounded references of confirmed MISS contributions (evidence refs, newest first). */
  readonly missRefs: readonly string[];
}

export type ReadCueFeedbackStatsResult = { readonly ok: true; readonly stats: CueFeedbackStats } | CueDegradation;

export type RemoveCueFeedbackResult = { readonly ok: true; readonly removed: number } | CueDegradation;

const MAX_ATTRIBUTION_MATCHES = 32;
const MAX_CUE_ID_LENGTH = 128;
const MAX_IDENTITY_LENGTH = 512;
const MAX_MISS_REFS = 50;

const FEEDBACK_CREATE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS governance_cue_feedback (
    contribution_key TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    target_id TEXT NOT NULL,
    detection_key TEXT NOT NULL,
    host_kind TEXT NOT NULL,
    recalled INTEGER,
    store_revision INTEGER,
    attribution_json TEXT NOT NULL,
    owner_verdict TEXT,
    owner_evidence_ref TEXT,
    classifier_verdict TEXT,
    classifier_evidence_ref TEXT,
    conflict_json TEXT,
    outcome TEXT NOT NULL,
    exclusion_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_governance_cue_feedback_target
     ON governance_cue_feedback(domain, target_id, outcome)`,
  `CREATE INDEX IF NOT EXISTS idx_governance_cue_feedback_evidence
     ON governance_cue_feedback(classifier_evidence_ref, owner_evidence_ref)`,
];

function ensureCueFeedbackSchema(db: Database.Database): void {
  db.transaction(() => {
    for (const statement of FEEDBACK_CREATE_STATEMENTS) db.exec(statement);
  })();
}

interface OpenFeedbackStoreResult {
  readonly ok: true;
  db: Database.Database;
  close(): void;
}

function openFeedbackStore(workspaceDir: string, factory?: ObservationDatabaseFactory): OpenFeedbackStoreResult | CueDegradation {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'trajectory_db_not_found', nextAction: 'initialize the selected PD workspace (pd runtime init) before recording cue feedback' };
  }
  let db: Database.Database | undefined;
  try {
    db = factory ? factory(dbPath) : new Database(dbPath);
    // Same discipline as governance admission: prove the baseline before DDL can mutate the file.
    convergeTrajectorySchemaVersion(db);
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    ensureCueFeedbackSchema(db);
    const opened = db;
    return { ok: true, db: opened, close: () => { try { opened.close(); } catch { /* write result already determined */ } } };
  } catch (error) {
    try { db?.close(); } catch { /* best-effort cleanup of an unusable handle */ }
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `trajectory_database_unavailable:${detail}`, nextAction: 'inspect or repair the selected PD trajectory database; no feedback was recorded' };
  }
}

function isValidVerdict(verdict: CueVerdict | null): verdict is 'positive' | 'negative' {
  return verdict === 'positive' || verdict === 'negative';
}

function isBoundedIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_IDENTITY_LENGTH;
}

function contributionKey(domain: string, targetId: string, detectionKey: string | null): string {
  return JSON.stringify([domain, targetId, detectionKey]);
}

function validateDetectionFacts(detection: CueDetectionFacts): boolean {
  if (!isBoundedIdentity(detection.detectionKey) || !isBoundedIdentity(detection.hostKind)) return false;
  if (!Number.isSafeInteger(detection.storeRevision) || detection.storeRevision < 0) return false;
  if (!Array.isArray(detection.attribution) || detection.recalled !== (detection.attribution.length > 0)) return false;
  for (const match of detection.attribution) {
    if (typeof match.cueId !== 'string' || match.cueId.length === 0 || match.cueId.length > MAX_CUE_ID_LENGTH) return false;
    if (!Number.isSafeInteger(match.start) || !Number.isSafeInteger(match.end) || match.start < 0 || match.end <= match.start) return false;
  }
  return true;
}

/** What the store currently holds for one contribution, split by source class. */
interface ContributionState {
  ownerVerdict: CueVerdict | null;
  ownerRef: string | null;
  classifierVerdict: CueVerdict | null;
  classifierRef: string | null;
  /** Set when two independent classifier records disagreed; cleared only by removal. */
  conflictRefs: readonly string[] | null;
}

interface ContributionRow extends ContributionState {
  detectionKey: string | null;
  hostKind: string | null;
  recalled: number | null;
  storeRevision: number | null;
  attributionJson: string;
  outcome: CueFeedbackOutcome;
  exclusionReason: string | null;
}

interface FeedbackDelivery {
  readonly source: { readonly kind: CueVerdictSourceKind; readonly evidenceRef: string };
  readonly verdict: CueVerdict;
}

/**
 * Fold one delivery into the stored state (§4.1). An `unknown` delivery never
 * erases a valid verdict of the same class — a later failed attempt must not
 * turn an earlier valid verdict into "no verdict". Two classifier records that
 * disagree cannot be resolved here: the sample is excluded and both refs kept.
 */
function applyDelivery(state: ContributionState, delivery: FeedbackDelivery): { state: ContributionState; changed: boolean } {
  const { source, verdict } = delivery;
  if (source.kind === 'owner_semantic') {
    if (verdict === 'unknown' && isValidVerdict(state.ownerVerdict)) return { state, changed: false };
    if (state.ownerVerdict === verdict && state.ownerRef === source.evidenceRef) return { state, changed: false };
    return { state: { ...state, ownerVerdict: verdict, ownerRef: source.evidenceRef }, changed: true };
  }
  if (verdict === 'unknown' && isValidVerdict(state.classifierVerdict)) return { state, changed: false };
  if (state.classifierVerdict === verdict && state.classifierRef === source.evidenceRef) return { state, changed: false };
  const disagrees = isValidVerdict(state.classifierVerdict) && isValidVerdict(verdict)
    && state.classifierVerdict !== verdict && state.classifierRef !== source.evidenceRef;
  return {
    state: {
      ...state,
      classifierVerdict: verdict,
      classifierRef: source.evidenceRef,
      conflictRefs: disagrees ? [state.classifierRef as string, source.evidenceRef] : state.conflictRefs,
    },
    changed: true,
  };
}

/**
 * §3.2 outcome table. Without the original detection record the sample is
 * UNKNOWN: today's lexicon is never re-run over history to manufacture a MISS.
 */
function resolveOutcome(recalled: boolean | null, state: ContributionState): { outcome: CueFeedbackOutcome; reason: string | null } {
  if (recalled === null) return { outcome: 'unknown', reason: 'no_original_detection' };
  let verdict: 'positive' | 'negative' | null = null;
  if (isValidVerdict(state.ownerVerdict)) {
    verdict = state.ownerVerdict;
  } else if (state.conflictRefs !== null) {
    return { outcome: 'excluded', reason: 'conflicting_classifier_verdicts' };
  } else if (isValidVerdict(state.classifierVerdict)) {
    verdict = state.classifierVerdict;
  }
  if (verdict === null) return { outcome: 'unknown', reason: 'no_valid_verdict' };
  if (recalled) return { outcome: verdict === 'positive' ? 'tp' : 'fp', reason: null };
  return { outcome: verdict === 'positive' ? 'miss' : 'tn', reason: null };
}

function readContribution(db: Database.Database, key: string): ContributionRow | null {
  const row = db.prepare('SELECT * FROM governance_cue_feedback WHERE contribution_key = ?').get(key) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  const verdict = (value: unknown): CueVerdict | null =>
    value === 'positive' || value === 'negative' || value === 'unknown' ? value : null;
  let conflictRefs: readonly string[] | null = null;
  const conflictRaw = row.conflict_json;
  if (typeof conflictRaw === 'string') {
    try {
      const parsed: unknown = JSON.parse(conflictRaw);
      conflictRefs = Array.isArray(parsed) ? parsed.filter((r): r is string => typeof r === 'string') : [];
    } catch {
      conflictRefs = [];
    }
  }
  return {
    ownerVerdict: verdict(row.owner_verdict),
    ownerRef: text(row.owner_evidence_ref),
    classifierVerdict: verdict(row.classifier_verdict),
    classifierRef: text(row.classifier_evidence_ref),
    conflictRefs,
    detectionKey: text(row.detection_key),
    hostKind: text(row.host_kind),
    recalled: typeof row.recalled === 'number' ? row.recalled : null,
    storeRevision: typeof row.store_revision === 'number' ? row.store_revision : null,
    attributionJson: typeof row.attribution_json === 'string' ? row.attribution_json : '[]',
    outcome: text(row.outcome) as CueFeedbackOutcome,
    exclusionReason: text(row.exclusion_reason),
  };
}

function writeContribution(db: Database.Database, args: {
  key: string; domain: string; targetId: string;
  detectionKey: string | null; hostKind: string | null; recalled: number | null; storeRevision: number | null; attributionJson: string;
  state: ContributionState; outcome: CueFeedbackOutcome; reason: string | null; nowIso: string; createdAt: string;
}): void {
  db.prepare(`INSERT INTO governance_cue_feedback (
      contribution_key, domain, target_id, detection_key, host_kind, recalled, store_revision, attribution_json,
      owner_verdict, owner_evidence_ref, classifier_verdict, classifier_evidence_ref, conflict_json,
      outcome, exclusion_reason, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(contribution_key) DO UPDATE SET
      owner_verdict = excluded.owner_verdict,
      owner_evidence_ref = excluded.owner_evidence_ref,
      classifier_verdict = excluded.classifier_verdict,
      classifier_evidence_ref = excluded.classifier_evidence_ref,
      conflict_json = excluded.conflict_json,
      outcome = excluded.outcome,
      exclusion_reason = excluded.exclusion_reason,
      updated_at = excluded.updated_at`)
    .run(
      args.key, args.domain, args.targetId, args.detectionKey, args.hostKind, args.recalled, args.storeRevision, args.attributionJson,
      args.state.ownerVerdict, args.state.ownerRef, args.state.classifierVerdict, args.state.classifierRef,
      args.state.conflictRefs === null ? null : JSON.stringify(args.state.conflictRefs),
      args.outcome, args.reason, args.createdAt, args.nowIso,
    );
}

/**
 * Record (or re-deliver) one verdict for one target of one detection.
 * Idempotent: only the current valid contribution is kept per key.
 */
export function recordCueFeedback(input: RecordCueFeedbackInput): RecordCueFeedbackResult {
  if (!isBoundedIdentity(input.domain) || !isBoundedIdentity(input.target.id)) {
    return { ok: false, reason: 'cue_feedback_identity_invalid', nextAction: 'Provide non-empty domain and target identifiers.' };
  }
  if ((input.source.kind !== 'owner_semantic' && input.source.kind !== 'classifier') || !isBoundedIdentity(input.source.evidenceRef)) {
    return { ok: false, reason: 'cue_feedback_source_invalid', nextAction: 'Provide the verdict source class and a checkable original record reference.' };
  }
  if (input.verdict !== 'positive' && input.verdict !== 'negative' && input.verdict !== 'unknown') {
    return { ok: false, reason: 'cue_feedback_verdict_invalid', nextAction: 'Provide positive, negative or unknown.' };
  }
  if (input.target.active !== true) {
    // A retired / invalidated target is never revived by late feedback (§3.3).
    return { ok: true, changed: false, outcome: 'excluded', reason: 'target_inactive' };
  }
  if (input.detection === null) {
    // No original detection record: nothing to bind the verdict to, so nothing is
    // written. The sample is unknown — never re-derived from today's lexicon.
    return { ok: true, changed: false, outcome: 'unknown', reason: 'no_original_detection' };
  }
  if (!validateDetectionFacts(input.detection)) {
    return { ok: false, reason: 'cue_feedback_detection_facts_invalid', nextAction: 'Provide the detection facts as recorded at detection time (recalled must agree with the attributed hits).' };
  }

  const opened = openFeedbackStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  const nowIso = (input.now ?? new Date()).toISOString();
  const {detection} = input;
  const attributionJson = JSON.stringify(detection.attribution.slice(0, MAX_ATTRIBUTION_MATCHES));
  const key = contributionKey(input.domain, input.target.id, detection.detectionKey);
  try {
    return db.transaction((): RecordCueFeedbackResult => {
      const existing = readContribution(db, key);
      if (existing !== null) {
        // Detection facts are immutable per detection key: a different recap of the
        // same detection is an identity problem, never something to merge silently.
        const sameFacts = existing.detectionKey === detection.detectionKey
          && existing.hostKind === detection.hostKind
          && existing.recalled === (detection.recalled ? 1 : 0)
          && existing.storeRevision === detection.storeRevision
          && existing.attributionJson === attributionJson;
        if (!sameFacts) {
          return { ok: false, reason: 'cue_feedback_detection_facts_mismatch', nextAction: 'The same detection key was delivered with different detection facts; inspect the producing host path. Nothing was written.' };
        }
      }
      const before: ContributionState = existing === null
        ? { ownerVerdict: null, ownerRef: null, classifierVerdict: null, classifierRef: null, conflictRefs: null }
        : existing;
      const applied = applyDelivery(before, { source: input.source, verdict: input.verdict });
      const resolved = resolveOutcome(existing === null ? detection.recalled : existing.recalled === 1, applied.state);
      if (applied.changed) {
        writeContribution(db, {
          key,
          domain: input.domain,
          targetId: input.target.id,
          detectionKey: detection.detectionKey,
          hostKind: detection.hostKind,
          recalled: detection.recalled ? 1 : 0,
          storeRevision: detection.storeRevision,
          attributionJson,
          state: applied.state,
          outcome: resolved.outcome,
          reason: resolved.reason,
          nowIso,
          createdAt: nowIso,
        });
      }
      return { ok: true, changed: applied.changed, outcome: resolved.outcome, reason: resolved.reason };
    }).immediate();
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `cue_feedback_store_unavailable:${detail}`, nextAction: 'retry later from the saved verdict; no partial contribution was written' };
  } finally {
    close();
  }
}

export type ApplyCueVerdictResult =
  | { readonly ok: true; readonly changed: boolean; readonly outcome: CueFeedbackOutcome; readonly reason: string | null }
  | CueDegradation;

interface VerdictApplicationInput {
  readonly domain: string;
  readonly targetId: string;
  readonly detectionKey: string;
  readonly source: { readonly kind: CueVerdictSourceKind; readonly evidenceRef: string };
  readonly verdict: CueVerdict;
  readonly nowIso: string;
}

/**
 * Apply a verdict to a detection whose facts were recorded earlier (phase 2B
 * wiring). Without a recorded detection the verdict has nothing to bind to: the
 * sample is skipped as `source_unlinked` and nothing is written — the facts are
 * never re-derived from the current lexicon or from history.
 */
function applyVerdictOnConnection(db: Database.Database, input: VerdictApplicationInput): ApplyCueVerdictResult {
  const key = contributionKey(input.domain, input.targetId, input.detectionKey);
  const existing = readContribution(db, key);
  if (existing === null) return { ok: true, changed: false, outcome: 'unknown', reason: 'source_unlinked' };
  const applied = applyDelivery(existing, { source: input.source, verdict: input.verdict });
  const resolved = resolveOutcome(existing.recalled === null ? null : existing.recalled === 1, applied.state);
  if (applied.changed) {
    writeContribution(db, {
      key,
      domain: input.domain,
      targetId: input.targetId,
      detectionKey: existing.detectionKey,
      hostKind: existing.hostKind,
      recalled: existing.recalled,
      storeRevision: existing.storeRevision,
      attributionJson: existing.attributionJson,
      state: applied.state,
      outcome: resolved.outcome,
      reason: resolved.reason,
      nowIso: input.nowIso,
      createdAt: input.nowIso,
    });
  }
  return { ok: true, changed: applied.changed, outcome: resolved.outcome, reason: resolved.reason };
}

function validateVerdictDelivery(input: {
  readonly domain: string;
  readonly targetId: string;
  readonly detectionKey: string;
  readonly source: VerdictApplicationInput['source'];
  readonly verdict: CueVerdict;
}): CueDegradation | null {
  const { domain, targetId, detectionKey, source, verdict } = input;
  if (!isBoundedIdentity(domain) || !isBoundedIdentity(targetId) || !isBoundedIdentity(detectionKey)) {
    return { ok: false, reason: 'cue_feedback_identity_invalid', nextAction: 'Provide non-empty domain, target and detection identifiers.' };
  }
  if ((source.kind !== 'owner_semantic' && source.kind !== 'classifier') || !isBoundedIdentity(source.evidenceRef)) {
    return { ok: false, reason: 'cue_feedback_source_invalid', nextAction: 'Provide the verdict source class and a checkable original record reference.' };
  }
  if (verdict !== 'positive' && verdict !== 'negative' && verdict !== 'unknown') {
    return { ok: false, reason: 'cue_feedback_verdict_invalid', nextAction: 'Provide positive, negative or unknown.' };
  }
  return null;
}

/** Apply a verdict to an already recorded detection (see applyVerdictOnConnection). */
export function applyCueVerdictToRecordedDetection(input: {
  readonly workspaceDir: string;
  readonly domain: string;
  readonly targetId: string;
  readonly detectionKey: string;
  readonly source: { readonly kind: CueVerdictSourceKind; readonly evidenceRef: string };
  readonly verdict: CueVerdict;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): ApplyCueVerdictResult {
  const invalid = validateVerdictDelivery(input);
  if (invalid !== null) return invalid;
  const opened = openFeedbackStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  const nowIso = (input.now ?? new Date()).toISOString();
  try {
    return db.transaction(() => applyVerdictOnConnection(db, {
      domain: input.domain, targetId: input.targetId, detectionKey: input.detectionKey,
      source: input.source, verdict: input.verdict, nowIso,
    })).immediate();
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `cue_feedback_store_unavailable:${detail}`, nextAction: 'retry later from the saved verdict; no partial contribution was written' };
  } finally {
    close();
  }
}

export type ProjectSettledVerdictsResult = { readonly ok: true; readonly projected: number } | CueDegradation;

/**
 * Crash recovery (§4.1): a verdict that became durable while its feedback
 * application did not happen is re-applied from the ORIGINAL record. A settled
 * marker (`admitted` from Stage 2 or `resolved_none`) that still has a recorded
 * detection without a valid verdict is completed here; replay changes nothing.
 */
export function projectSettledVerdictsToCueFeedback(input: {
  readonly workspaceDir: string;
  readonly domain: string;
  readonly targetId: string;
  readonly limit?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): ProjectSettledVerdictsResult {
  const opened = openFeedbackStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  const limit = Math.max(1, Math.min(input.limit ?? 50, 500));
  const nowIso = (input.now ?? new Date()).toISOString();
  try {
    const hasAdmissions = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'governance_signal_admissions'").get() !== undefined;
    if (!hasAdmissions) return { ok: true, projected: 0 };
    const rows = db.prepare(`SELECT f.detection_key AS detection_key, a.decision AS decision
      FROM governance_cue_feedback f
      JOIN governance_signal_admissions a ON a.logical_observation_key = f.detection_key
      WHERE f.domain = ? AND f.target_id = ? AND f.outcome = 'unknown'
        AND a.decision IN ('admitted', 'resolved_none')
      ORDER BY a.updated_at ASC LIMIT ?`).all(input.domain, input.targetId, limit) as { detection_key: string; decision: string }[];
    let projected = 0;
    for (const row of rows) {
      const applied = db.transaction(() => applyVerdictOnConnection(db, {
        domain: input.domain,
        targetId: input.targetId,
        detectionKey: row.detection_key,
        source: { kind: 'classifier', evidenceRef: 'stage2:' + row.detection_key },
        verdict: row.decision === 'admitted' ? 'positive' : 'negative',
        nowIso,
      })).immediate();
      if (applied.ok && applied.changed) projected += 1;
    }
    return { ok: true, projected };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `cue_feedback_projection_failed:${detail}`, nextAction: 'retry the projection in the next worker cycle; settled verdicts stay durable' };
  } finally {
    close();
  }
}

type MutableCounts = { -readonly [K in keyof CueFeedbackStats['counts']]: CueFeedbackStats['counts'][K] };

function emptyCounts(): MutableCounts {
  return { tp: 0, fp: 0, miss: 0, tn: 0, unknown: 0, excluded: 0 };
}

/** Derived statistics for one target. A read model: never a write authority. */
export function readCueFeedbackStats(input: {
  readonly workspaceDir: string;
  readonly domain: string;
  readonly targetId: string;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): ReadCueFeedbackStatsResult {
  const opened = openFeedbackStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  try {
    const counts = emptyCounts();
    const cues: Record<string, { tp: number; fp: number; exposure: number }> = {};
    const missRefs: string[] = [];
    const rows = db.prepare('SELECT outcome, attribution_json, classifier_evidence_ref, owner_evidence_ref FROM governance_cue_feedback WHERE domain = ? AND target_id = ? ORDER BY created_at DESC, contribution_key ASC')
      .all(input.domain, input.targetId) as Record<string, unknown>[];
    for (const row of rows) {
      const outcome = row.outcome as CueFeedbackOutcome;
      if (Object.hasOwn(counts, outcome)) counts[outcome] += 1;
      if (outcome !== 'tp' && outcome !== 'fp') {
        if (outcome === 'miss' && missRefs.length < MAX_MISS_REFS) {
          const ref = typeof row.owner_evidence_ref === 'string' ? row.owner_evidence_ref : row.classifier_evidence_ref;
          if (typeof ref === 'string') missRefs.push(ref);
        }
        continue;
      }
      let matches: unknown = [];
      try { matches = JSON.parse(String(row.attribution_json)); } catch { matches = []; }
      if (!Array.isArray(matches)) continue;
      if (matches.length === 1) {
        const {cueId} = (matches[0] as { cueId?: unknown });
        if (typeof cueId !== 'string') continue;
        const slot = cues[cueId] ?? { tp: 0, fp: 0, exposure: 0 };
        slot[outcome] += 1;
        slot.exposure += 1;
        cues[cueId] = slot;
        continue;
      }
      // Several attributed hits: a sentence-level verdict is no per-word evidence (§4.1).
      for (const match of matches) {
        const {cueId} = (match as { cueId?: unknown });
        if (typeof cueId !== 'string') continue;
        const slot = cues[cueId] ?? { tp: 0, fp: 0, exposure: 0 };
        slot.exposure += 1;
        cues[cueId] = slot;
      }
    }
    return { ok: true, stats: { counts, cues, missRefs } };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `cue_feedback_stats_unavailable:${detail}`, nextAction: 'inspect the selected PD trajectory database; learning must not proceed on unreadable feedback' };
  } finally {
    close();
  }
}

/**
 * Remove the contributions a revoked / expired / corrected source supported
 * (§4.1, §5.3). Derived statistics change on the next read; nothing is cached.
 */
export function removeCueFeedbackByEvidence(input: {
  readonly workspaceDir: string;
  readonly evidenceRefs: readonly string[];
  readonly databaseFactory?: ObservationDatabaseFactory;
}): RemoveCueFeedbackResult {
  const refs = [...new Set(input.evidenceRefs.filter(isBoundedIdentity))];
  if (refs.length === 0) return { ok: true, removed: 0 };
  const opened = openFeedbackStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  try {
    const placeholders = refs.map(() => '?').join(', ');
    const removed = db.transaction(() => {
      const result = db.prepare(`DELETE FROM governance_cue_feedback
        WHERE classifier_evidence_ref IN (${placeholders}) OR owner_evidence_ref IN (${placeholders})`).run(...refs, ...refs);
      return Number(result.changes);
    }).immediate();
    return { ok: true, removed };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `cue_feedback_revocation_failed:${detail}`, nextAction: 'retry the revocation sweep; contributions of the revoked source must not feed learning meanwhile' };
  } finally {
    close();
  }
}
