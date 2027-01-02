/**
 * Cue Feedback — the ONE shared write path of the "feedback" operation
 * (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.2, §4.1, §5.1).
 *
 * A contribution is keyed by workspace (its trajectory.db) + domain + target +
 * the ORIGINAL detection identity. One observation contributes once per
 * target: a redelivery of the same verdict changes nothing, a corrected
 * verdict from the same record replaces the earlier one, and a conflict is
 * computed from the CURRENT verdicts of every independent classifier record
 * (never from a stale flag). An explicit, relatable Owner semantic answer
 * prevails over classifier verdicts. Revoking a record removes only that
 * record's support; the contribution survives while another valid source
 * remains.
 *
 * Per-cue statistics are DERIVED from the active contributions when they are
 * read. Nothing here mutates a keyword store, an admission decision or a Pain,
 * and a learning write can never block an Owner action: every failure is a
 * structured result, never a throw. Every database row is validated before it
 * is narrowed to a domain type (rc-1 / ERR-001 / ERR-005).
 *
 * What is stored: identifiers, verdicts, counts and offsets only — never the
 * original conversation text, model reasons, context copies or matched
 * fragments (§5.3).
 *
 * This file deliberately has no runtime-relative imports, so a child process
 * can load it directly (Node type stripping) for cross-process tests.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isCorrectionDiscoverySample } from './correction-discovery-sampling.js';
import { CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID } from './shared-correction-keyword-store.js';
import type Database from 'better-sqlite3';
import { openSqliteDatabase, safeCloseSqliteDatabase } from './workspace-database.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import type { ObservationDatabaseFactory } from './governance-observation-store.js';
import { createConsentLedgerSourceMaterialAuthorization, type SourceMaterialAuthorizationPort, type SourceMaterialHostKind } from './source-material-authorization.js';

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
  /** Bounded references of the verdicts that support confirmed MISS contributions (newest first). */
  readonly missRefs: readonly string[];
}

export type ReadCueFeedbackStatsResult = { readonly ok: true; readonly stats: CueFeedbackStats } | CueDegradation;

const MAX_ATTRIBUTION_MATCHES = 32;
const MAX_CUE_ID_LENGTH = 128;
const MAX_IDENTITY_LENGTH = 512;
const MAX_MISS_REFS = 50;
const MAX_REVOCATION_SCAN_ROWS = 5000;

const OUTCOMES: readonly CueFeedbackOutcome[] = ['tp', 'fp', 'miss', 'tn', 'unknown', 'excluded'];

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
    classifier_sources_json TEXT NOT NULL DEFAULT '{}',
    sample_consent_generation TEXT,
    observer_consumed_at TEXT,
    outcome TEXT NOT NULL,
    exclusion_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_governance_cue_feedback_target
     ON governance_cue_feedback(domain, target_id, outcome)`,
  `CREATE INDEX IF NOT EXISTS idx_governance_cue_feedback_host
     ON governance_cue_feedback(host_kind)`,
];

/** A stored value is treated as a record only after this check (rc-1). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}


function ensureCueFeedbackSchema(db: Database.Database): void {
  db.transaction(() => {
    for (const statement of FEEDBACK_CREATE_STATEMENTS) db.exec(statement);
    const columns = db.prepare('PRAGMA table_info(governance_cue_feedback)').all();
    if (!columns.some(column => isRecord(column) && column.name === 'sample_consent_generation')) {
      db.exec('ALTER TABLE governance_cue_feedback ADD COLUMN sample_consent_generation TEXT');
    }
    if (!columns.some(column => isRecord(column) && column.name === 'observer_consumed_at')) {
      db.exec('ALTER TABLE governance_cue_feedback ADD COLUMN observer_consumed_at TEXT');
    }
    // Earlier revisions of this (unreleased) table had a conflict_json column;
    // SQLite keeps unknown columns harmlessly, nothing reads it any more.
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
  try {
    const opened = openSqliteDatabase(dbPath, {
      ...(factory ? { factory } : {}),
      convergeTrajectorySchema: true,
      onOpen: ensureCueFeedbackSchema,
    });
    return { ok: true, db: opened, close: () => safeCloseSqliteDatabase(opened) };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `trajectory_database_unavailable:${detail}`, nextAction: 'inspect or repair the selected PD trajectory database; no feedback was recorded' };
  }
}

function isValidVerdict(verdict: CueVerdict | null | undefined): verdict is 'positive' | 'negative' {
  return verdict === 'positive' || verdict === 'negative';
}

function isCueVerdict(value: unknown): value is CueVerdict {
  return value === 'positive' || value === 'negative' || value === 'unknown';
}

function isCueFeedbackOutcome(value: unknown): value is CueFeedbackOutcome {
  return typeof value === 'string' && OUTCOMES.includes(value as CueFeedbackOutcome);
}

function isBoundedIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_IDENTITY_LENGTH;
}

function nullableText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}


function contributionKey(domain: string, targetId: string, detectionKey: string | null): string {
  return JSON.stringify([domain, targetId, detectionKey]);
}

/**
 * A detection with more attributed hits than the store keeps is REFUSED with
 * its own reason: silently keeping a prefix would hide the exposure of the
 * later cues and make two different detections look identical.
 */
function isValidCueAttributedMatch(value: unknown): value is CueAttributedMatch {
  return isRecord(value) && typeof value.cueId === 'string' && value.cueId.length > 0 && value.cueId.length <= MAX_CUE_ID_LENGTH
    && typeof value.start === 'number' && typeof value.end === 'number'
    && Number.isSafeInteger(value.start) && Number.isSafeInteger(value.end) && value.start >= 0 && value.end > value.start;
}

function detectionFactsProblem(detection: CueDetectionFacts): string | null {
  if (!isBoundedIdentity(detection.detectionKey) || !isBoundedIdentity(detection.hostKind)) return 'cue_feedback_detection_facts_invalid';
  if (!Number.isSafeInteger(detection.storeRevision) || detection.storeRevision < 0) return 'cue_feedback_detection_facts_invalid';
  if (!Array.isArray(detection.attribution) || detection.recalled !== (detection.attribution.length > 0)) return 'cue_feedback_detection_facts_invalid';
  if (detection.attribution.length > MAX_ATTRIBUTION_MATCHES) return 'cue_feedback_attribution_overflow';
  for (const match of detection.attribution) {
    if (!isValidCueAttributedMatch(match)) return 'cue_feedback_detection_facts_invalid';
  }
  return null;
}

/** What the store currently holds for one contribution, split by source class. */
interface ContributionState {
  ownerVerdict: CueVerdict | null;
  ownerRef: string | null;
  /** Current verdict of EVERY independent classifier record, keyed by evidence ref (insertion order kept). */
  classifierSources: Readonly<Record<string, CueVerdict>>;
}

interface EffectiveClassifier {
  verdict: 'positive' | 'negative' | null;
  ref: string | null;
  /** Refs of the disagreeing records when the current classifier verdicts conflict. */
  conflictRefs: readonly string[] | null;
}

/**
 * Fold the current verdicts of all classifier records: they count only when
 * they agree. Disagreement cannot be resolved here — the sample is excluded
 * and the disagreeing refs are kept. A record that became `unknown` no longer
 * supports anything and no longer conflicts.
 */
function effectiveClassifier(sources: Readonly<Record<string, CueVerdict>>): EffectiveClassifier {
  const valid: { ref: string; verdict: 'positive' | 'negative' }[] = [];
  for (const [ref, verdict] of Object.entries(sources)) {
    if (isValidVerdict(verdict)) valid.push({ ref, verdict });
  }
  const [first] = valid;
  if (first === undefined) return { verdict: null, ref: null, conflictRefs: null };
  if (valid.every((entry) => entry.verdict === first.verdict)) {
    const latest = valid[valid.length - 1];
    return { verdict: first.verdict, ref: latest?.ref ?? first.ref, conflictRefs: null };
  }
  return { verdict: null, ref: null, conflictRefs: valid.map((entry) => entry.ref) };
}

interface FeedbackDelivery {
  readonly source: { readonly kind: CueVerdictSourceKind; readonly evidenceRef: string };
  readonly verdict: CueVerdict;
}

/**
 * Fold one delivery into the stored state (§4.1). An `unknown` delivery from
 * the Owner class never erases a valid Owner verdict. Every classifier record
 * keeps its OWN current verdict, so a corrected record replaces its earlier
 * one and conflicts are always recomputed from the current set.
 */
function applyDelivery(state: ContributionState, delivery: FeedbackDelivery): { state: ContributionState; changed: boolean } {
  const { source, verdict } = delivery;
  if (source.kind === 'owner_semantic') {
    if (verdict === 'unknown' && isValidVerdict(state.ownerVerdict)) return { state, changed: false };
    if (state.ownerVerdict === verdict && state.ownerRef === source.evidenceRef) return { state, changed: false };
    return { state: { ...state, ownerVerdict: verdict, ownerRef: source.evidenceRef }, changed: true };
  }
  if (state.classifierSources[source.evidenceRef] === verdict) return { state, changed: false };
  return { state: { ...state, classifierSources: { ...state.classifierSources, [source.evidenceRef]: verdict } }, changed: true };
}

/**
 * §3.2 outcome table, with the evidence that supports it. Without the original
 * detection record the sample is UNKNOWN: today's lexicon is never re-run over
 * history to manufacture a MISS.
 */
function resolveOutcome(recalled: boolean | null, state: ContributionState): {
  outcome: CueFeedbackOutcome;
  reason: string | null;
  supportingRef: string | null;
  effective: EffectiveClassifier;
} {
  const effective = effectiveClassifier(state.classifierSources);
  if (recalled === null) return { outcome: 'unknown', reason: 'no_original_detection', supportingRef: null, effective };
  if (isValidVerdict(state.ownerVerdict)) {
    return { outcome: recalled ? (state.ownerVerdict === 'positive' ? 'tp' : 'fp') : (state.ownerVerdict === 'positive' ? 'miss' : 'tn'), reason: null, supportingRef: state.ownerRef, effective };
  }
  if (effective.conflictRefs !== null) return { outcome: 'excluded', reason: 'conflicting_classifier_verdicts', supportingRef: null, effective };
  if (effective.verdict === null) return { outcome: 'unknown', reason: 'no_valid_verdict', supportingRef: null, effective };
  return {
    outcome: recalled ? (effective.verdict === 'positive' ? 'tp' : 'fp') : (effective.verdict === 'positive' ? 'miss' : 'tn'),
    reason: null,
    supportingRef: effective.ref,
    effective,
  };
}

/** Validate a stored sources map: refs are identities and values are verdicts. */
function parseClassifierSources(raw: unknown): Record<string, CueVerdict> | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const sources: Record<string, CueVerdict> = {};
  for (const [ref, verdict] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isBoundedIdentity(ref) || !isCueVerdict(verdict)) return null;
    sources[ref] = verdict;
  }
  return sources;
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

/**
 * Read one contribution, validating every stored field before it is narrowed
 * (rc-1). A structurally invalid row yields `null`: the caller then reports a
 * structured problem instead of acting on untrusted data.
 */
function readContribution(db: Database.Database, key: string): ContributionRow | null {
  const raw: unknown = db.prepare('SELECT * FROM governance_cue_feedback WHERE contribution_key = ?').get(key);
  if (!isRecord(raw)) return null;
  const row = raw;
  const { owner_verdict: ownerVerdictStored } = row;
  const ownerVerdict = ownerVerdictStored === null || ownerVerdictStored === undefined ? null : ownerVerdictStored;
  if (ownerVerdict !== null && !isCueVerdict(ownerVerdict)) return null;
  const classifierSources = parseClassifierSources(row.classifier_sources_json);
  if (classifierSources === null) return null;
  if (!isCueFeedbackOutcome(row.outcome)) return null;
  const { recalled: recalledRaw, store_revision: revisionRaw } = row;
  const recalled = recalledRaw === null || recalledRaw === undefined ? null : recalledRaw;
  if (recalled !== null && typeof recalled !== 'number') return null;
  const storeRevision = revisionRaw === null || revisionRaw === undefined ? null : revisionRaw;
  if (storeRevision !== null && typeof storeRevision !== 'number') return null;
  if (typeof row.attribution_json !== 'string') return null;
  return {
    ownerVerdict,
    ownerRef: nullableText(row.owner_evidence_ref),
    classifierSources,
    detectionKey: nullableText(row.detection_key),
    hostKind: nullableText(row.host_kind),
    recalled,
    storeRevision,
    attributionJson: row.attribution_json,
    outcome: row.outcome,
    exclusionReason: nullableText(row.exclusion_reason),
  };
}

interface WriteContributionArgs {
  key: string;
  domain: string;
  targetId: string;
  detectionKey: string | null;
  hostKind: string | null;
  recalled: number | null;
  storeRevision: number | null;
  attributionJson: string;
  state: ContributionState;
  outcome: CueFeedbackOutcome;
  reason: string | null;
  nowIso: string;
  createdAt: string;
}

function writeContribution(db: Database.Database, args: WriteContributionArgs): void {
  const effective = effectiveClassifier(args.state.classifierSources);
  db.prepare(`INSERT INTO governance_cue_feedback (
      contribution_key, domain, target_id, detection_key, host_kind, recalled, store_revision, attribution_json,
      owner_verdict, owner_evidence_ref, classifier_verdict, classifier_evidence_ref, classifier_sources_json,
      outcome, exclusion_reason, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(contribution_key) DO UPDATE SET
      owner_verdict = excluded.owner_verdict,
      owner_evidence_ref = excluded.owner_evidence_ref,
      classifier_verdict = excluded.classifier_verdict,
      classifier_evidence_ref = excluded.classifier_evidence_ref,
      classifier_sources_json = excluded.classifier_sources_json,
      observer_consumed_at = CASE WHEN governance_cue_feedback.outcome IS excluded.outcome
        AND governance_cue_feedback.owner_verdict IS excluded.owner_verdict
        AND governance_cue_feedback.owner_evidence_ref IS excluded.owner_evidence_ref
        AND governance_cue_feedback.classifier_verdict IS excluded.classifier_verdict
        AND governance_cue_feedback.classifier_evidence_ref IS excluded.classifier_evidence_ref
        THEN governance_cue_feedback.observer_consumed_at ELSE NULL END,
      outcome = excluded.outcome,
      exclusion_reason = excluded.exclusion_reason,
      updated_at = excluded.updated_at`)
    .run(
      args.key, args.domain, args.targetId, args.detectionKey, args.hostKind, args.recalled, args.storeRevision, args.attributionJson,
      args.state.ownerVerdict, args.state.ownerRef, effective.verdict, effective.ref, JSON.stringify(args.state.classifierSources),
      args.outcome, args.reason, args.createdAt, args.nowIso,
    );
}

function writeResolved(db: Database.Database, args: { key: string; row: ContributionRow; state: ContributionState; nowIso: string }): CueFeedbackOutcome {
  const { key, row, state, nowIso } = args;
  const resolved = resolveOutcome(row.recalled === null ? null : row.recalled === 1, state);
  writeContribution(db, {
    key, domain: '', targetId: '',
    detectionKey: row.detectionKey, hostKind: row.hostKind, recalled: row.recalled, storeRevision: row.storeRevision, attributionJson: row.attributionJson,
    state, outcome: resolved.outcome, reason: resolved.reason, nowIso, createdAt: nowIso,
  });
  return resolved.outcome;
}

const EMPTY_STATE: ContributionState = { ownerVerdict: null, ownerRef: null, classifierSources: {} };

/** Capture only sampled, original zero-hit facts in the caller's observation
 * transaction. Authorization, sampling and ownership are the caller's job.
 * Never create a semantic verdict or reconstruct historic detection. */
export function recordSampledCorrectionMissCandidate(db: Database.Database, input: {
  hostKind: 'codex' | 'workbuddy'; detectionKey: string; storeRevision: number; nowIso: string; consentGeneration: string;
}): void {
  const problem = detectionFactsProblem({ ...input, recalled: false, attribution: [] });
  if (problem !== null || !isBoundedIdentity(input.consentGeneration)) throw new Error(problem ?? 'cue_feedback_sample_generation_invalid');
  ensureCueFeedbackSchema(db);
  const key = contributionKey(CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID, input.detectionKey);
  if (db.prepare('SELECT 1 FROM governance_cue_feedback WHERE contribution_key = ?').get(key)) return;
  writeContribution(db, {
    key, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID,
    detectionKey: input.detectionKey, hostKind: input.hostKind, recalled: 0,
    storeRevision: input.storeRevision, attributionJson: '[]', state: EMPTY_STATE,
    outcome: 'unknown', reason: 'no_valid_verdict', nowIso: input.nowIso, createdAt: input.nowIso,
  });
  db.prepare('UPDATE governance_cue_feedback SET sample_consent_generation = ? WHERE contribution_key = ?').run(input.consentGeneration,key);
}

/** Confirm only actual, bounded MISS contributions passed to the observer.
 * The caller holds the original consent generation fence. */
export function consumeObservedCorrectionMisses<T extends {failed:number}>(input: {
  workspaceDir:string; hostKind:SourceMaterialHostKind; generation:string;
  samples:readonly {evidenceKey:string;feedbackVersion:string;excerpt:string}[]; nowIso:string;
  apply: () => T | null;
}): {status:'applied';result:T} | {status:'stale'} | {status:'failed'} {
  if (input.samples.length === 0 || input.samples.length > 12) return {status:'stale'};
  const opened = openFeedbackStore(input.workspaceDir);
  if (!opened.ok) return {status:'failed'};
  const stale = new Error('miss_feedback_changed');
  try {
    return opened.db.transaction(() => {
      // The existing source identity and text must still agree while holding
      // the same short SQLite writer lock as the verdict consumption. No
      // model or network work runs here.
      const source = input.hostKind==='openclaw'
        ? `SELECT 1 FROM user_turns t WHERE governance_cue_feedback.detection_key =
            'openclaw|' || t.session_id || '|user_turn:' || t.rowid AND t.raw_excerpt=?`
        : `SELECT 1 FROM governance_observations o WHERE o.logical_key=governance_cue_feedback.detection_key
            AND o.host_kind=governance_cue_feedback.host_kind AND o.kind='user_turn' AND o.completeness='complete'
            AND o.retention_class IN ('operational','promoted') AND o.transcript_record_key IS NOT NULL
            AND o.host_turn_id IS NOT NULL AND o.visible_text=?`;
      const consume = opened.db.prepare(`UPDATE governance_cue_feedback SET observer_consumed_at=?
        WHERE domain=? AND target_id=? AND host_kind=? AND contribution_key=? AND outcome='miss'
        AND observer_consumed_at IS NULL AND (sample_consent_generation IS NULL OR sample_consent_generation=?)
        AND json_array(updated_at,owner_verdict,owner_evidence_ref,classifier_verdict,classifier_evidence_ref)=?
        AND EXISTS (${source})`);
      for (const sample of input.samples) {
        if (consume.run(input.nowIso,CORRECTION_CUE_DOMAIN_ID,CORRECTION_CUE_TARGET_ID,input.hostKind,
          sample.evidenceKey,input.generation,sample.feedbackVersion,sample.excerpt).changes !== 1) throw stale;
      }
      // Reserve the selected current versions BEFORE the synchronous local
      // writes. A stale holdout (null) or any write failure rolls the SQL
      // receipt back. A file already committed before failure stays valid;
      // retrying the idempotent ADD will see it as present.
      const result = input.apply();
      if (result === null) throw stale;
      if (result.failed > 0) throw new Error('keyword_store_write_failed');
      return {status:'applied' as const,result};
    }).immediate();
  } catch (error) { return {status:error === stale ? 'stale' : 'failed'}; }
  finally { opened.close(); }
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
  const problem = detectionFactsProblem(input.detection);
  if (problem !== null) {
    return { ok: false, reason: problem, nextAction: 'Provide the detection facts exactly as recorded at detection time (recalled must agree with the attributed hits; at most ' + String(MAX_ATTRIBUTION_MATCHES) + ' hits are kept).' };
  }

  const opened = openFeedbackStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  const nowIso = (input.now ?? new Date()).toISOString();
  const facts = input.detection;
  const attributionJson = JSON.stringify(facts.attribution);
  const key = contributionKey(input.domain, input.target.id, facts.detectionKey);
  try {
    return db.transaction((): RecordCueFeedbackResult => {
      const existing = readContribution(db, key);
      if (existing !== null) {
        // Detection facts are immutable per detection key: a different recap of the
        // same detection is an identity problem, never something to merge silently.
        const sameFacts = existing.detectionKey === facts.detectionKey
          && existing.hostKind === facts.hostKind
          && existing.recalled === (facts.recalled ? 1 : 0)
          && existing.storeRevision === facts.storeRevision
          && existing.attributionJson === attributionJson;
        if (!sameFacts) {
          return { ok: false, reason: 'cue_feedback_detection_facts_mismatch', nextAction: 'The same detection key was delivered with different detection facts; inspect the producing host path. Nothing was written.' };
        }
      }
      const before = existing === null ? EMPTY_STATE : existing;
      const applied = applyDelivery(before, { source: input.source, verdict: input.verdict });
      const resolved = resolveOutcome(facts.recalled, applied.state);
      if (applied.changed || existing === null) {
        writeContribution(db, {
          key,
          domain: input.domain,
          targetId: input.target.id,
          detectionKey: facts.detectionKey,
          hostKind: facts.hostKind,
          recalled: facts.recalled ? 1 : 0,
          storeRevision: facts.storeRevision,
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

type MutableCounts = { -readonly [K in keyof CueFeedbackStats['counts']]: CueFeedbackStats['counts'][K] };

function emptyCounts(): MutableCounts {
  return { tp: 0, fp: 0, miss: 0, tn: 0, unknown: 0, excluded: 0 };
}

/** Shared read-only reduction; eligibility is selected by the caller's query. */
function deriveCueFeedbackStats(rows: readonly unknown[], strict = false): CueFeedbackStats {
  const counts = emptyCounts();
  const cues: Record<string, { tp: number; fp: number; exposure: number }> = Object.create(null);
  const missRefs: string[] = [];
  for (const raw of rows) {
    if (!isRecord(raw)) { if (strict) throw new Error('invalid feedback row'); continue; }
    const row = raw;
    // Every stored field is validated before it decides anything (rc-1).
    if (!isCueFeedbackOutcome(row.outcome)) { if (strict) throw new Error('invalid feedback outcome'); continue; }
    const { outcome } = row;
    if (Object.hasOwn(counts, outcome)) counts[outcome] += 1;
    if (outcome === 'miss' && missRefs.length < MAX_MISS_REFS) {
      // The reference must belong to the verdict that actually supports the MISS:
      // the Owner answer when it is valid, otherwise the effective classifier record.
      const supporting = isCueVerdict(row.owner_verdict) && row.owner_verdict !== 'unknown'
        ? row.owner_evidence_ref
        : row.classifier_evidence_ref;
      if (typeof supporting === 'string' && supporting.length > 0) missRefs.push(supporting);
    }
    if (outcome !== 'tp' && outcome !== 'fp') continue;
    let matches: unknown = [];
    if (typeof row.attribution_json === 'string') {
      try { matches = JSON.parse(row.attribution_json); } catch { if (strict) throw new Error('invalid feedback attribution'); matches = []; }
    }
    if (!Array.isArray(matches)) { if (strict) throw new Error('invalid feedback attribution'); continue; }
    if (strict && (matches.length === 0 || matches.length > MAX_ATTRIBUTION_MATCHES || !matches.every(isValidCueAttributedMatch))) {
      throw new Error('invalid recalled feedback attribution');
    }
    const cueIds: string[] = [];
    for (const match of matches) {
      const cueId = isRecord(match) ? match.cueId : undefined;
      if (typeof cueId === 'string') cueIds.push(cueId);
    }
    if (matches.length === 1 && cueIds.length === 1) {
      const cueId = cueIds[0] as string;
      const slot = cues[cueId] ?? { tp: 0, fp: 0, exposure: 0 };
      slot[outcome] += 1;
      slot.exposure += 1;
      cues[cueId] = slot;
      continue;
    }
    // Several attributed hits: a sentence-level verdict is no per-word evidence (§4.1).
    for (const cueId of strict ? new Set(cueIds) : cueIds) {
      const slot = cues[cueId] ?? { tp: 0, fp: 0, exposure: 0 };
      slot.exposure += 1;
      cues[cueId] = slot;
    }
  }
  return { counts, cues, missRefs };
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
    const rows = db.prepare('SELECT outcome, attribution_json, owner_evidence_ref, owner_verdict, classifier_evidence_ref, classifier_verdict FROM governance_cue_feedback WHERE domain = ? AND target_id = ? ORDER BY created_at DESC, contribution_key ASC')
      .all(input.domain, input.targetId);
    return { ok: true, stats: deriveCueFeedbackStats(rows) };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `cue_feedback_stats_unavailable:${detail}`, nextAction: 'inspect the selected PD trajectory database; learning must not proceed on unreadable feedback' };
  } finally {
    close();
  }
}

/** A human Inbox disposition is governance, not a semantic correction verdict.
 * The resolution itself is NOT proof: classifier reasons are arbitrary text.
 * The Inbox transition captures its actual mid-confidence verdict in the
 * original queue snapshot. Approval also leaves a dedicated GSA bridge.
 * Never infer a human disposition from a matching string alone.
 */
function openClawInboxProofSql(db: Database.Database): string {
  const snapshot = "CASE WHEN json_valid(c.recent_assistant_turns_json) THEN c.recent_assistant_turns_json ELSE '{}' END";
  const bridge = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'governance_signal_admissions'").get()
    ? ` OR (c.resolution = 'inbox_approved' AND EXISTS (
        SELECT 1 FROM governance_signal_admissions a
        WHERE a.logical_observation_key = 'openclaw:confirmation:' || c.id
          AND a.host_kind = 'openclaw' AND a.signal_kind = 'user_correction'
          AND a.decision = 'inbox_approved' AND a.rule_version = 'pain_inbox_v1'
          AND a.root_session_id = c.session_id AND a.rollout_identity = c.session_id
      ))`
    : '';
  return `COALESCE((
    ((c.status = 'confirmed' AND c.resolution = 'inbox_approved')
      OR (c.status = 'rejected' AND c.resolution IN ('acknowledged_observation', 'inbox_dismissed')))
    AND ((json_type(${snapshot}, '$.verdict') = 'object'
      AND json_type(${snapshot}, '$.verdict.confidence') IN ('real', 'integer')
      AND json_extract(${snapshot}, '$.verdict.confidence') BETWEEN 0 AND 1
      AND json_type(${snapshot}, '$.verdict.reason') = 'text')${bridge})
  ), 0)`;
}

// Keep the read guard and replay selector on exactly the same proof and scope.
const OPENCLAW_SETTLED_FEEDBACK_SCOPE_SQL = `FROM governance_cue_feedback f
  JOIN signal_confirmations c
    ON f.detection_key = 'openclaw|' || c.session_id || '|user_turn:' || c.user_turn_rowid
  WHERE f.domain = ? AND f.target_id = ? AND f.host_kind = 'openclaw'
    AND c.status IN ('confirmed', 'rejected') AND c.occurrence_id NOT LIKE 'legacy:%'`;

function hasSignalConfirmationTable(db: Database.Database): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'signal_confirmations'").get() !== undefined;
}

function openClawInboxDirtySourcesSql(inboxProof: string): string {
  return `(${inboxProof} AND EXISTS (
    SELECT 1 FROM json_each(CASE WHEN json_valid(f.classifier_sources_json)
      THEN f.classifier_sources_json ELSE '{}' END)
    WHERE value IN ('positive', 'negative')
      AND key IN ('openclaw-batch:' || f.detection_key, 'openclaw-batch:' || c.occurrence_id)
  ))`;
}

export type ReadActiveCueFeedbackStatsResult =
  | { readonly ok: true; readonly counts: CueFeedbackStats['counts']; readonly activeCueIds: Readonly<Record<string, string>>; readonly cues: CueFeedbackStats['cues']; readonly verdictDigest: string; readonly independentCohortCounts?: CueFeedbackStats['counts'] }
  | CueDegradation;

/**
 * §5.1 read model for a single authorized host. No schema initialization,
 * identity assignment, legacy JSON, or cross-host evidence leaves this read.
 * Counts describe the host's event verdicts; per-cue statistics refer only to
 * active UUIDs, never a retired instance of the same text.
 */
export function readActiveCueFeedbackStats(input: {
  readonly workspaceDir: string;
  readonly domain: string;
  readonly targetId: string;
  readonly hostKind: SourceMaterialHostKind;
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
}): ReadActiveCueFeedbackStatsResult {
  const unavailable = (reason: string): CueDegradation => ({ ok: false, reason, nextAction: 'inspect the selected workspace and source authorization; do not learn from unavailable feedback' });
  if (!isBoundedIdentity(input.domain) || !isBoundedIdentity(input.targetId)
    || !['openclaw', 'codex', 'workbuddy'].includes(input.hostKind)) {
    return unavailable('cue_feedback_scope_invalid');
  }
  const auth = input.sourceMaterialAuthorization ?? createConsentLedgerSourceMaterialAuthorization(input.workspaceDir);
  const authorized = () => auth.isHostSourceMaterialAuthorized(input.hostKind).authorized;
  let db: Database.Database | undefined;
  try {
    if (!authorized()) return unavailable('cue_feedback_source_unauthorized');
    const opened = openSqliteDatabase(resolveTrajectoryDbPath(input.workspaceDir), { readonly: true });
    db = opened;
    if (!authorized()) return unavailable('cue_feedback_source_unauthorized');
    // Capture the same canonical grant generation used at the original
    // sample. Legacy feedback remains governed by the existing revocation sweep.
    const generation = auth.withCurrentDraftConsent?.([input.hostKind], value => value) ?? null;
    if (auth.withCurrentDraftConsent !== undefined && generation === null) return unavailable('cue_feedback_source_unauthorized');
    const result = opened.transaction((): ReadActiveCueFeedbackStatsResult => {
      // A bounded repair can leave attested Inbox labels in the ledger.
      // Until the current scope drains, do not present contaminated counts.
      if (input.hostKind === 'openclaw' && hasSignalConfirmationTable(opened)) {
        const dirty = opened.prepare(`SELECT 1 ${OPENCLAW_SETTLED_FEEDBACK_SCOPE_SQL}
          AND ${openClawInboxDirtySourcesSql(openClawInboxProofSql(opened))} LIMIT 1`)
          .get(input.domain, input.targetId);
        if (dirty !== undefined) return unavailable('cue_feedback_recovery_pending');
      }
      const activeCueIds: Record<string, string> = Object.create(null);
      const activeRows = opened.prepare('SELECT term, cue_id FROM governance_cue_state WHERE domain = ? AND target_id = ? AND retired_at IS NULL')
        .all(input.domain, input.targetId);
      for (const row of activeRows) {
        if (!isRecord(row) || !isBoundedIdentity(row.term) || !isBoundedIdentity(row.cue_id)) {
          return unavailable('cue_feedback_active_identity_invalid');
        }
        activeCueIds[row.term] = row.cue_id;
      }
      const feedbackColumns = opened.prepare('PRAGMA table_info(governance_cue_feedback)').all();
      const hasGeneration = feedbackColumns.some(column => isRecord(column) && column.name === 'sample_consent_generation');
      const rows = opened.prepare(`SELECT contribution_key, detection_key, outcome, attribution_json, owner_evidence_ref, owner_verdict, classifier_evidence_ref, classifier_verdict
        FROM governance_cue_feedback WHERE domain = ? AND target_id = ? AND host_kind = ?
        ${hasGeneration ? 'AND (sample_consent_generation IS NULL OR sample_consent_generation = ?)' : ''}
        ORDER BY contribution_key ASC`)
        .all(input.domain, input.targetId, input.hostKind, ...(hasGeneration ? [generation] : []));
      const stats = deriveCueFeedbackStats(rows, true);
      // Observed sample counts only, never population coverage/recall.
      const independentCohortCounts = deriveCueFeedbackStats(rows.filter(row =>
        isRecord(row) && typeof row.detection_key === 'string'
          && isCorrectionDiscoverySample(input.hostKind,row.detection_key)),true).counts;
      const cues: Record<string, { tp: number; fp: number; exposure: number }> = Object.create(null);
      for (const cueId of Object.values(activeCueIds)) {
        cues[cueId] = stats.cues[cueId] ?? { tp: 0, fp: 0, exposure: 0 };
      }
      // Only effective, event-bound semantic evidence opens learning work.
      // Neither creation of unknown samples nor publishing a new cue wakes the learner.
      const digest = createHash('sha256');
      for (const row of rows) {
        if (isRecord(row) && ['tp', 'fp', 'miss', 'tn'].includes(String(row.outcome))) {
          digest.update(JSON.stringify([row.contribution_key, row.outcome, row.attribution_json,
            row.owner_verdict, row.owner_evidence_ref, row.classifier_verdict, row.classifier_evidence_ref]));
        }
      }
      return { ok: true, counts: stats.counts, activeCueIds, cues, verdictDigest: digest.digest('hex'), independentCohortCounts };
    })();
    if (!authorized()) return unavailable('cue_feedback_source_unauthorized');
    if (generation !== null && auth.withCurrentDraftConsent?.([input.hostKind], value => value) !== generation) {
      return unavailable('cue_feedback_source_unauthorized');
    }
    return result;
  } catch {
    return unavailable('cue_feedback_stats_unavailable');
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

/** Both the immediate batch callback and recovery name the same stored verdict. */
export function openClawBatchCueEvidenceRef(detectionKey: string): string {
  return 'openclaw-batch:' + detectionKey;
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
  let before: ContributionState = existing;
  let inboxOperation = false;
  // Legacy immediate callbacks used occurrenceId instead of the original
  // detectionKey. Only the exact durable batch row can prove these are aliases.
  if (existing.hostKind === 'openclaw' && input.source.kind === 'classifier'
    && input.source.evidenceRef === openClawBatchCueEvidenceRef(input.detectionKey)
    && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'signal_confirmations'").get()) {
    const batch = db.prepare(`SELECT c.occurrence_id, ${openClawInboxProofSql(db)} AS inbox_operation
      FROM signal_confirmations c
      WHERE 'openclaw|' || c.session_id || '|user_turn:' || c.user_turn_rowid = ?
      AND c.status IN ('confirmed', 'rejected')`).get(input.detectionKey);
    if (isRecord(batch) && isBoundedIdentity(batch.occurrence_id) && !batch.occurrence_id.startsWith('legacy:')) {
      inboxOperation = batch.inbox_operation === 1;
      const alias = 'openclaw-batch:' + batch.occurrence_id;
      if (alias !== input.source.evidenceRef && Object.hasOwn(existing.classifierSources, alias)) {
        const classifierSources = { ...existing.classifierSources };
        delete classifierSources[alias];
        before = { ...existing, classifierSources };
      }
    }
  }
  // A proven Inbox action never supplies a classifier verdict. Retract only
  // the exact canonical source (and the attested old alias handled above);
  // independent classifier and explicit Owner semantic sources stay intact.
  const applied = inboxOperation && !Object.hasOwn(before.classifierSources, input.source.evidenceRef)
    ? { state: before, changed: false }
    : applyDelivery(before, { source: input.source, verdict: inboxOperation ? 'unknown' : input.verdict });
  const resolved = resolveOutcome(existing.recalled === null ? null : existing.recalled === 1, applied.state);
  const changed = before !== existing || applied.changed;
  if (changed) {
    writeResolved(db, { key, row: existing, state: applied.state, nowIso: input.nowIso });
  }
  return { ok: true, changed, outcome: resolved.outcome, reason: resolved.reason };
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
 * application did not happen is re-applied from the ORIGINAL record. Covered
 * records: a settled admission marker (`admitted` from Stage 2 or
 * `resolved_none`) and a settled OpenClaw batch confirmation
 * (`signal_confirmations` confirmed / rejected). Replay changes nothing.
 */
export function projectSettledVerdictsToCueFeedback(input: {
  readonly workspaceDir: string;
  readonly domain: string;
  readonly targetId: string;
  readonly limit?: number;
  /** An authorized OpenClaw host cycle must not recover other host records. */
  readonly openClawOnly?: true;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): ProjectSettledVerdictsResult {
  const opened = openFeedbackStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  const limit = Math.max(1, Math.min(input.limit ?? 50, 500));
  const nowIso = (input.now ?? new Date()).toISOString();
  try {
    const hasTable = (name: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const pending: { detectionKey: string; verdict: CueVerdict; ref: string }[] = [];
    if (!input.openClawOnly && hasTable('governance_signal_admissions')) {
      const markers = db.prepare(`SELECT f.detection_key AS detection_key, a.decision AS decision
        FROM governance_cue_feedback f
        JOIN governance_signal_admissions a ON a.logical_observation_key = f.detection_key
        WHERE f.domain = ? AND f.target_id = ? AND f.outcome = 'unknown'
          AND a.decision IN ('admitted', 'resolved_none')
        ORDER BY a.updated_at ASC LIMIT ?`).all(input.domain, input.targetId, limit);
      for (const raw of markers) {
        if (!isRecord(raw)) continue;
        const row = raw;
        if (!isBoundedIdentity(row.detection_key)) continue;
        if (row.decision !== 'admitted' && row.decision !== 'resolved_none') continue;
        pending.push({ detectionKey: row.detection_key, verdict: row.decision === 'admitted' ? 'positive' : 'negative', ref: 'stage2:' + row.detection_key });
      }
    }
    if (hasSignalConfirmationTable(db)) {
      const inboxProof = openClawInboxProofSql(db);
      const settled = db.prepare(`SELECT f.detection_key AS detection_key, c.status AS decision, ${inboxProof} AS inbox_operation
        ${OPENCLAW_SETTLED_FEEDBACK_SCOPE_SQL}
        AND (${openClawInboxDirtySourcesSql(inboxProof)} OR (NOT ${inboxProof} AND (f.outcome = 'unknown' OR (
            c.occurrence_id <> f.detection_key AND EXISTS (
              SELECT 1 FROM json_each(CASE WHEN json_valid(f.classifier_sources_json)
                THEN f.classifier_sources_json ELSE '{}' END)
              WHERE key = 'openclaw-batch:' || c.occurrence_id
            )
          ))))
        ORDER BY c.resolved_at ASC LIMIT ?`).all(input.domain, input.targetId, limit);
      for (const raw of settled) {
        if (!isRecord(raw)) continue;
        const row = raw;
        if (!isBoundedIdentity(row.detection_key)) continue;
        if (row.decision !== 'confirmed' && row.decision !== 'rejected') continue;
        pending.push({ detectionKey: row.detection_key, verdict: row.inbox_operation === 1 ? 'unknown' : row.decision === 'confirmed' ? 'positive' : 'negative', ref: openClawBatchCueEvidenceRef(row.detection_key) });
      }
    }
    let projected = 0;
    for (const item of pending) {
      const applied = db.transaction(() => applyVerdictOnConnection(db, {
        domain: input.domain,
        targetId: input.targetId,
        detectionKey: item.detectionKey,
        source: { kind: 'classifier', evidenceRef: item.ref },
        verdict: item.verdict,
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

type RemoveCueFeedbackResult = { readonly ok: true; readonly removed: number } | CueDegradation;

/**
 * Remove the support a revoked / corrected / expired record gave (§4.1, §5.3).
 * Only THAT record's verdict is withdrawn; a contribution keeps whatever other
 * valid support remains (an Owner answer, another classifier record) and its
 * outcome is recomputed. The whole contribution is deleted only when no valid
 * support is left. Derived statistics change on the next read.
 */
export function removeCueFeedbackByEvidence(input: {
  readonly workspaceDir: string;
  readonly evidenceRefs: readonly string[];
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}): RemoveCueFeedbackResult {
  const refs = [...new Set(input.evidenceRefs.filter(isBoundedIdentity))];
  if (refs.length === 0) return { ok: true, removed: 0 };
  const opened = openFeedbackStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  const nowIso = (input.now ?? new Date()).toISOString();
  try {
    const removed = db.transaction((): number => {
      const refSet = new Set(refs);
      const rows = db.prepare('SELECT contribution_key FROM governance_cue_feedback ORDER BY created_at DESC LIMIT ?').all(MAX_REVOCATION_SCAN_ROWS);
      let deleted = 0;
      for (const raw of rows) {
        const key = isRecord(raw) ? raw.contribution_key : undefined;
        if (typeof key !== 'string') continue;
        const row = readContribution(db, key);
        if (row === null) continue;
        const ownerHit = row.ownerRef !== null && refSet.has(row.ownerRef);
        const classifierHits = Object.keys(row.classifierSources).filter((ref) => refSet.has(ref));
        if (!ownerHit && classifierHits.length === 0) continue;
        const remainingSources: Record<string, CueVerdict> = {};
        for (const [ref, verdict] of Object.entries(row.classifierSources)) {
          if (!refSet.has(ref)) remainingSources[ref] = verdict;
        }
        const state: ContributionState = ownerHit ? { ownerVerdict: null, ownerRef: null, classifierSources: remainingSources } : { ...row, classifierSources: remainingSources };
        if (!isValidVerdict(state.ownerVerdict) && Object.keys(remainingSources).length === 0) {
          if (db.prepare('DELETE FROM governance_cue_feedback WHERE contribution_key = ?').run(key).changes === 1) deleted += 1;
          continue;
        }
        writeResolved(db, { key, row, state, nowIso });
      }
      return deleted;
    }).immediate();
    return { ok: true, removed };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `cue_feedback_revocation_failed:${detail}`, nextAction: 'retry the revocation; contributions of the revoked record must not feed learning meanwhile' };
  } finally {
    close();
  }
}

/**
 * Remove every contribution of the given hosts (used by the self-healing pass
 * that follows a source revocation, so a detection-fact write that raced the
 * sweep cannot outlive it by more than one cycle).
 */
export function removeCueFeedbackByHosts(input: {
  readonly workspaceDir: string;
  readonly hostKinds: readonly string[];
  readonly databaseFactory?: ObservationDatabaseFactory;
}): RemoveCueFeedbackResult {
  const hosts = [...new Set(input.hostKinds.filter(isBoundedIdentity))];
  if (hosts.length === 0) return { ok: true, removed: 0 };
  const opened = openFeedbackStore(input.workspaceDir, input.databaseFactory);
  if (!opened.ok) return opened;
  const { db, close } = opened;
  try {
    const placeholders = hosts.map(() => '?').join(', ');
    const removed = db.transaction(() => Number(db.prepare(`DELETE FROM governance_cue_feedback WHERE host_kind IN (${placeholders})`).run(...hosts).changes)).immediate();
    return { ok: true, removed };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `cue_feedback_revocation_failed:${detail}`, nextAction: 'retry the revocation; contributions of revoked hosts must not feed learning meanwhile' };
  } finally {
    close();
  }
}
