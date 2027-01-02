/**
 * Governance Signal Admission — Codex Governance Closure Slice B (PRI-623).
 *
 * The learning entrypoint above Slice A's observations, per Codex Governance
 * Closure SPEC rev 2 §12/§13 and ADR-0020 §11.3/§11.4:
 *
 *   Governance Observation → detection → admission → ONE canonical Pain
 *     → bounded evidence promotion → ONE pending Diagnostician task
 *
 * Ownership (SPEC §7):
 * - shared synchronous correction-detector semantics (keyword store, rule
 *   version, STRONG classification) extracted from the OpenClaw-only wrapper —
 *   OpenClaw and Codex consume the SAME store file and the SAME core scan;
 * - canonical pain admission through the ONE existing authority
 *   (`production-pain-evidence.ts` derivations + the unique
 *   `pain_events.canonical_pain_id` index) — never a second pain identity;
 * - the transactional STRONG-correction rate-limit bucket persisted in
 *   trajectory.db (ADR-0020 §11.3: Codex fresh-subprocess hooks make
 *   process-local state dead state; OpenClaw's in-memory bucket and the
 *   tool-pain cooldown keep their existing behavior);
 * - one admitted pain → exactly one pending Diagnostician task via
 *   PainToPrincipleService async mode (Runtime task authority), with the
 *   task link persisted on the admission marker;
 * - one narrow, idempotent reconciliation pass for the cross-store crash gaps
 *   (trajectory.db ↔ .pd/state.db cannot share a transaction).
 *
 * Exactly-once reasoning: admission marker + pain insert + rate-limit
 * consumption commit in ONE trajectory.db transaction; canonical pain ids are
 * content-derived, so duplicate delivery (live + transcript replay, retries,
 * fresh subprocesses) either finds the marker, finds the pain row, or
 * re-derives the identical id — never a second pain. Ordinary conversation and
 * non-signals write NOTHING here (SPEC §18 scenario 6).
 */
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isCorrectionDiscoverySample } from './correction-discovery-sampling.js';
import type Database from 'better-sqlite3';
import {
  collectSync,
  correctionCueDetectionFacts,
  computeFeatureFlagsFromConfig,
  sanitizeString,
  MAX_EVIDENCE_VALUE_CHARS,
  boundCorrectionEvidenceText,
  fingerprintStatement,
  evaluateStage2ConfidenceGate,
  evaluatePainIngress,
  STAGE2_MAX_ATTEMPTS,
  PENDING_CANDIDATE_TTL_MS,
  type GovernanceHostKind,
  type LlmClassificationResult,
  type SignalCollectorOutput,
  type Stage2GateVerdict,
  type UnifiedKeywordStore,
  SqliteConnection,
  SqliteReconciliationCursorStore,
} from '@principles/core/runtime';
import { claimFirstWriterProvenance, invalidateSessionNoPainLabelsAfterPain } from '@principles/core/runtime/forward-evidence';
import { forwardObservationScopeAuthorized } from '@principles/core/runtime/forward-observation-scope';
import {
  deriveProductionCorrectionPainIdentity,
  hasProductionPainSchema,
} from './production-pain-evidence.js';
import type { GovernanceObservationInput, ingestGovernanceObservations } from './governance-observation-store.js';
import { buildWorkbuddyNativeTriggerKey, findGovernanceObservationsByNativeTrigger, parseWorkbuddyNativeTriggerKey, type ObservationDatabaseFactory } from './governance-observation-store.js';
import {
  applyCueVerdictToRecordedDetection,
  recordCueFeedback,
  recordSampledCorrectionMissCandidate,
  type CueDetectionFacts,
  type CueFeedbackOutcome,
} from './cue-feedback.js';
import { readConversationIngestionConsent, withCurrentConversationConsentGeneration } from './conversation-ingestion/consent.js';
import { loadPdConfigForPlugin } from './pd-config.js';
import {
  EXPLICIT_OWNER_STATEMENT_RULE_VERSION,
  MAX_REASON_BOUND,
  isRecord,
  own,
  rowField,
  openAdmissionStore,
  ensureGovernanceAdmissionSchema,
  isTrajectoryDbMissing,
  readGovernanceAdmissionCounts,
  type Degradation,
  type GovernanceSignalKind,
  type GovernanceAdmissionCounts,
  type ReadGovernanceAdmissionCountsResult,
} from './governance-admission-storage.js';
import {
  GOVERNANCE_STRONG_PAIN_SCORE,
  GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
  GOVERNANCE_RATE_LIMIT_WINDOW_MS,
  SHARED_CORRECTION_RULE_VERSION,
  CORRECTION_CUE_DOMAIN_ID,
  CORRECTION_CUE_TARGET_ID,
  SYNC_DETECTION_CONFIG,
  HIGH_PRECISION_LEARNED_WEIGHT,
  HIGH_PRECISION_CORRECTION_OVERLAY,
  AMBIGUOUS_CORRECTION_OVERLAY,
  buildSharedSeedKeywordStore,
  createSharedCorrectionKeywordStore,
  evaluateCorrectionSignal,
  resolveSharedCorrectionKeywordStoreForDetection,
  type SharedCorrectionKeywordStore,
  type SharedKeywordStoreOptions,
  type CorrectionDetectionResult,
} from './shared-correction-keyword-store.js';
import {
  persistedBehaviorTraceEvidence,
  buildCorrectionIngressReport,
  buildOwnerCorrectionIngressReport,
  buildAgentAssistedCorrectionIngressReport,
  correctionIngressEvidence,
  ingressTerminalReason,
  type CorrectionIngressFacts,
  type GovernanceTaskSubmissionPayload,
} from './governance-ingress-facts.js';
import {
  isGovernanceTaskPayload,
  ensureGovernanceDiagnosticianTask,
  promoteAdmittedGovernanceEvidence,
  ensureGovernanceContinuation,
  reconcileGovernanceContinuation,
  type EnsureGovernanceTaskInput,
  type EnsureGovernanceTaskResult,
  type PromoteAdmittedEvidenceResult,
  type EnsureGovernanceContinuationInput,
  type EnsureGovernanceContinuationResult,
  type ReconcileGovernanceContinuationInput,
  type ReconcileGovernanceContinuationResult,
} from './governance-continuation.js';

// Verbatim public re-exports preserving the exact package export surface (PRI-1359).
export {
  GOVERNANCE_STRONG_PAIN_SCORE,
  GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
  GOVERNANCE_RATE_LIMIT_WINDOW_MS,
  SHARED_CORRECTION_RULE_VERSION,
  CORRECTION_CUE_DOMAIN_ID,
  CORRECTION_CUE_TARGET_ID,
  HIGH_PRECISION_LEARNED_WEIGHT,
  HIGH_PRECISION_CORRECTION_OVERLAY,
  AMBIGUOUS_CORRECTION_OVERLAY,
  buildSharedSeedKeywordStore,
  createSharedCorrectionKeywordStore,
  evaluateCorrectionSignal,
  resolveSharedCorrectionKeywordStoreForDetection,
  ensureGovernanceDiagnosticianTask,
  promoteAdmittedGovernanceEvidence,
  ensureGovernanceContinuation,
  reconcileGovernanceContinuation,
  readGovernanceAdmissionCounts,
};
export type {
  SharedCorrectionKeywordStore,
  SharedKeywordStoreOptions,
  CorrectionDetectionResult,
  GovernanceSignalKind,
  EnsureGovernanceTaskInput,
  EnsureGovernanceTaskResult,
  PromoteAdmittedEvidenceResult,
  EnsureGovernanceContinuationInput,
  EnsureGovernanceContinuationResult,
  ReconcileGovernanceContinuationInput,
  ReconcileGovernanceContinuationResult,
  GovernanceAdmissionCounts,
  ReadGovernanceAdmissionCountsResult,
};

// ─── Candidates and outcomes ────────────────────────────────────────────────

export interface GovernanceCorrectionCandidate {
  readonly kind: 'user_correction';
  readonly hostKind: 'codex' | 'workbuddy';
  readonly logicalObservationKey: string;
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly hostTurnId: string;
  readonly text: string;
  readonly observedAt: string;
  /**
   * SPEC-CODEX-PAIN-CLOSURE-001 CR-02/CR-07: the text is an EXPLICIT Owner
   * statement (native current-user `PD记录痛苦：` prefix). Explicit submissions bypass the
   * STRONG+high-precision keyword gate — the Owner's explicit request is the
   * signal; nothing is inferred. Rate limiting and the unique observation-key
   * dedup still apply unchanged.
   */
  readonly explicitOwnerStatement?: boolean;
  /**
   * Provenance distinction for explicit Codex statements: the native
   * `PD记录痛苦：` prefix (hook-read Owner text, the default) vs the
   * agent-assisted no-prefix entry (`pd pain explicit`, model-transcribed
   * Owner words bound to the host-written live turn context). Audit-only:
   * admission, rate limit and idempotency are identical either way.
   */
  readonly explicitChannel?: 'codex_explicit_prefix' | 'codex_explicit_agent' | 'workbuddy_explicit_prefix';
  /**
   * PRI-1283 round 3 (owner_manual ruling): set ONLY by the registration
   * path after the submitted statement was verified VERBATIM against the
   * current turn's host transcript — the trusted Owner interaction record.
   * Never accepted from a submission payload: an agent cannot self-declare
   * Owner confirmation (a payload claim is not a confirmation record).
   * Agent-assisted statements without this flag persist as Agent-derived
   * (no `owner_statement` classification, no ownerConfirmation block).
   */
  readonly ownerVerbatimConfirmed?: boolean;
  /**
   * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1 / §5.3 (WB-1): the
   * host-native LIVE trigger identity (see `buildWorkbuddyNativeTriggerKey`).
   * Set ONLY by a trusted native-event entry after it proved the event is a
   * real current-user turn. It never proves evidence by itself.
   */
  readonly nativeTriggerKey?: string;
  /**
   * §5.1.1: the caller proved the native identity but the matching observation
   * row is not committed yet. With this flag an `observation_only` ingress
   * result becomes a RECOVERABLE wait (`awaiting_evidence`) instead of the
   * permanent `abandoned`. Never accepted from a payload: only the trusted
   * live entry sets it, after validating the native event.
   */
  readonly awaitEvidence?: boolean;
}

export type GovernanceSignalCandidate = GovernanceCorrectionCandidate;

export type GovernanceAdmissionOutcome =
  | { disposition: 'admitted'; kind: GovernanceSignalKind; logicalObservationKey: string; canonicalPainId: string; duplicate: boolean; ruleVersion: number | null }
  | { disposition: 'already_admitted'; kind: GovernanceSignalKind; logicalObservationKey: string; canonicalPainId: string; diagnosticianTaskId: string | null }
  | { disposition: 'not_a_signal'; kind: 'user_correction'; logicalObservationKey: string }
  | { disposition: 'rate_limited'; kind: 'user_correction'; logicalObservationKey: string }
  /** Ambiguous Stage-1 candidate persisted for Stage 2 review (SPEC §4.4.8). */
  | { disposition: 'pending_llm_review'; kind: 'user_correction'; logicalObservationKey: string; duplicate: boolean }
  /** Redelivery of a candidate that already reached a non-admitted terminal state. */
  | { disposition: 'resolved_none' | 'abandoned'; kind: 'user_correction'; logicalObservationKey: string; reason: string | null }
  /**
   * §5.1.1 recoverable wait: the native trigger identity is proven but its
   * behaviour evidence is not committed yet. No Pain, no task, no quota; the
   * marker is re-evaluated when the evidence lands (`resumeAwaitingEvidenceAdmissions`).
   */
  | { disposition: 'awaiting_evidence'; kind: 'user_correction'; logicalObservationKey: string; duplicate: boolean; reason: string | null }
  | Degradation;

/**
 * §5.1.1: a wait is bounded by the EARLIEST of the source retention window,
 * the scope validity and 24 hours after first observation. The observation
 * retention (7 days) is longer, so 24 hours is the binding deadline here.
 */
export const AWAITING_EVIDENCE_DEADLINE_MS = 24 * 60 * 60 * 1000;
/** Bounded re-check cadence for waits that no event woke up (worker scan). */
export const AWAITING_EVIDENCE_RECHECK_MS = 5 * 60 * 1000;
export const AWAITING_EVIDENCE_REASON = 'evidence_not_persisted';
export const AWAITING_EVIDENCE_EXPIRED_REASON = 'evidence_wait_expired';
export const AWAITING_EVIDENCE_AMBIGUOUS_REASON = 'identity_mapping_ambiguous';

/** Internal control-flow signals thrown inside the admission transaction. */
class RateLimitedSignal extends Error {
  constructor() {
    super('rate_limited');
    this.name = 'RateLimitedSignal';
  }
}

// ─── Rate-limit bucket (transactional, SPEC §12 / ADR-0020 §11.3) ───────────

interface RateLimitArgs {
  db: Database.Database;
  rootSessionId: string;
  ruleVersion: number;
  now: Date;
}

/**
 * Fixed-window bucket counted INSIDE the admission transaction. Only admitted
 * corrections consume quota; duplicates short-circuit before the bucket check;
 * a rolled-back transaction rolls the consumption back with it.
 */
function tryConsumeRateLimit({ db, rootSessionId, ruleVersion, now }: RateLimitArgs): boolean {
  const nowMs = now.getTime();
  const row = db.prepare('SELECT * FROM governance_correction_rate_limits WHERE root_session_id = ? AND rule_version = ?').get(rootSessionId, ruleVersion);
  let windowStartMs: number;
  let count: number;
  if (isRecord(row)) {
    const start = rowField(row, 'window_start');
    windowStartMs = typeof start === 'string' ? Date.parse(start) : Number.NaN;
    count = typeof rowField(row, 'count') === 'number' ? (rowField(row, 'count') as number) : 0;
    if (!Number.isFinite(windowStartMs) || nowMs - windowStartMs >= GOVERNANCE_RATE_LIMIT_WINDOW_MS) {
      windowStartMs = nowMs;
      count = 0;
    }
  } else {
    windowStartMs = nowMs;
    count = 0;
  }
  if (count >= GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR) return false;
  db.prepare(`INSERT INTO governance_correction_rate_limits (root_session_id, rule_version, window_start, count, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(root_session_id, rule_version) DO UPDATE SET window_start = excluded.window_start, count = excluded.count, updated_at = excluded.updated_at`)
    .run(rootSessionId, ruleVersion, new Date(windowStartMs).toISOString(), count + 1, now.toISOString());
  return true;
}

// ─── Pain row writers (mirroring the production handler) ────────────────────

interface CorrectionPainArgs {
  db: Database.Database;
  candidate: GovernanceCorrectionCandidate;
  workspaceDir: string;
  painId: string;
  reason: string;
  nowIso: string;
}

/** ONE reason builder for inline admission and the pending→admitted transition. */
function correctionReason(candidate: GovernanceCorrectionCandidate, matchedTerms: readonly string[]): string {
  if (candidate.explicitOwnerStatement === true) {
    if (candidate.explicitChannel === 'codex_explicit_agent') {
      // PRI-1283 round 3: only a transcript-verified agent submission may
      // carry the owner-explicit reason marker; an unverified one is
      // Agent-derived and must NOT match `isOwnerExplicitStatementReason`.
      return candidate.ownerVerbatimConfirmed === true
        ? 'Codex explicit owner statement (agent-assisted, owner confirmed)'
        : 'Codex agent-reported pain statement (owner confirmation unverified)';
    }
    return `${candidate.hostKind === 'workbuddy' ? 'WorkBuddy' : 'Codex'} explicit owner statement (PD记录痛苦 prefix)`;
  }
  return matchedTerms.length > 0
    ? `User correction detected: ${matchedTerms.join(', ')}`
    : 'User correction detected';
}

function insertCorrectionPain({ db, candidate, workspaceDir, painId, reason, nowIso }: CorrectionPainArgs): string {
  // P1-1 privacy (review round 2): the FULL raw text must pass through the
  // sanitizer BEFORE any truncation — sanitizeString's own contract is
  // redact → path-replace → bound. Slicing first would split a token that
  // crosses the 200-char boundary into a fragment that no longer matches the
  // token regex and would be persisted verbatim. `detection.evidence.excerpt`
  // is NOT used here: buildEvidence already truncated it upstream, so a token
  // straddling that cut would survive sanitization the same way.
  const excerpt = sanitizeString(candidate.text, workspaceDir);
  db.transaction(() => {
    const result = db.prepare(`INSERT INTO pain_events (session_id, source, score, reason, severity, origin, confidence, text, canonical_pain_id, runtime_task_id, host_kind, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(candidate.rootSessionId, 'user_correction', GOVERNANCE_STRONG_PAIN_SCORE, reason.slice(0, MAX_REASON_BOUND), 'severe', 'system_infer', null, excerpt, painId, null, candidate.hostKind, nowIso);
    if (forwardObservationScopeAuthorized(workspaceDir, candidate.hostKind)) {
      claimFirstWriterProvenance(db, {
        hostKind: candidate.hostKind,
          sessionId: candidate.rootSessionId,
        writerKind: 'correction_pain_writer',
        evidenceTable: 'pain_events',
        evidenceRowid: Number(result.lastInsertRowid),
        sourceEventIdentity: {
        sessionId: candidate.rootSessionId,
          hostTurnId: candidate.hostTurnId,
          canonicalPainId: painId,
        },
        writeTime: nowIso,
      });
      invalidateSessionNoPainLabelsAfterPain(db, {
        hostKind: candidate.hostKind,
        sessionId: candidate.rootSessionId,
        observedAt: nowIso,
      });
    }
  })();
  return reason;
}


function buildTaskSubmissionPayload(candidate: GovernanceCorrectionCandidate, workspaceDir: string, details: { reason: string; db: Database.Database }): GovernanceTaskSubmissionPayload {
  const {reason,db} = details;
  // P1-1 privacy (review round 2): sanitize the FULL text before any
  // truncation — a token crossing the 200-char boundary must be redacted, not
  // split into a fragment that survives verbatim. sanitizeString bounds itself.
  const payload: GovernanceTaskSubmissionPayload = {
    painType: 'user_frustration',
    source: 'user_correction',
    reason: reason || 'User correction detected',
    score: GOVERNANCE_STRONG_PAIN_SCORE,
    sessionId: candidate.rootSessionId,
    hostKind: candidate.hostKind,
    evidence: persistedBehaviorTraceEvidence({
      db,
      hostKind: candidate.hostKind,
      logicalObservationKey: candidate.logicalObservationKey,
      rolloutIdentity: candidate.rolloutIdentity,
      rootSessionId: candidate.rootSessionId,
      hostTurnId: candidate.hostTurnId,
      text: candidate.text,
      workspaceDir,
    }),
    // SPEC-CODEX-PAIN-CLOSURE-001 CR-02 (merged from main): an explicit
    // Owner statement rides as classified correction evidence — never
    // summarized by an AI, never inside evidence[] pseudo-trace entries.
    ...(candidate.explicitOwnerStatement === true
      ? { correctionEvidence: candidate.hostKind === 'workbuddy'
        ? { text: boundCorrectionEvidenceText({ text: candidate.text, classification: 'owner_statement', channel: 'workbuddy_explicit_prefix' }, workspaceDir).text, classification: 'owner_statement' as const, channel: 'workbuddy_explicit_prefix' as const }
        : candidate.explicitChannel === 'codex_explicit_agent'
          ? (candidate.ownerVerbatimConfirmed === true
            ? (() => {
              // PRI-1283 round 3: the bound confirmation fingerprint covers
              // the PERSISTED (sanitized) text — the final submitted content.
              const text = sanitizeString(candidate.text, workspaceDir);
              return {
                text,
                classification: 'owner_statement' as const,
                channel: 'codex_explicit_agent' as const,
                ownerConfirmation: { kind: 'owner_verbatim_turn_match' as const, statementFingerprint: fingerprintStatement(text) },
              };
            })()
            : { text: sanitizeString(candidate.text, workspaceDir), channel: 'codex_explicit_agent' as const })
          : { text: sanitizeString(candidate.text, workspaceDir), classification: 'owner_statement' as const, channel: 'codex_explicit_prefix' as const } }
      : {}),
  };
  return payload;
}

function taskSubmissionPayload(candidate: GovernanceSignalCandidate, workspaceDir: string, details: { reason: string; db: Database.Database }): string {
  return JSON.stringify(buildTaskSubmissionPayload(candidate, workspaceDir, details));
}

/** The marker identity columns both admission paths (inline candidate and bare-pain sweep) share. */
interface AdmissionMarkerIdentity {
  readonly hostKind: GovernanceHostKind;
  readonly logicalObservationKey: string;
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly signalKind: GovernanceSignalKind;
}

interface AdmissionMarkerArgs {
  db: Database.Database;
  identity: AdmissionMarkerIdentity;
  canonicalPainId: string;
  ruleVersion: number | null;
  reason: string;
  payloadJson: string;
  nowIso: string;
}

function insertAdmissionMarker({ db, identity, canonicalPainId, ruleVersion, reason, payloadJson, nowIso }: AdmissionMarkerArgs): void {
  db.prepare(`INSERT INTO governance_signal_admissions
    (host_kind, logical_observation_key, rollout_identity, root_session_id, signal_kind, decision, canonical_pain_id, diagnostician_task_id, rule_version, reason, task_payload_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'admitted', ?, NULL, ?, ?, ?, ?, ?)`)
    .run(identity.hostKind, identity.logicalObservationKey, identity.rolloutIdentity, identity.rootSessionId, identity.signalKind, canonicalPainId,
      ruleVersion, reason.slice(0, MAX_REASON_BOUND) || null, payloadJson, nowIso, nowIso);
}

// ─── Pending LLM review state machine (SPEC v0.3 §4.4 / §4.4.8) ─────────────
//
// Ambiguous Stage-1 candidates are no longer silently dropped: they get a
// `pending_llm_review` marker in the SAME table (zero DDL). The marker's
// `task_payload_json` carries two lifecycle shapes:
//  - pending:   { kind:'pending_llm_review', task_payload, review, trigger }
//  - terminal:  { kind:'pending_review_terminal', decision, reason, ... }
// `isGovernanceTaskPayload` rejects both shapes, so a pending/terminal row can
// never be mistaken for an admitted task payload (fail-loud at ensure time).

/** A claim older than this may be re-claimed (worker crashed mid-review). */
const PENDING_REVIEW_CLAIM_TTL_MS = 10 * 60 * 1000;

interface Stage2ReviewRecord {
  readonly verdict: Stage2GateVerdict;
  readonly confidence: number | null;
  readonly reason: string;
}

interface PendingContextDeferral {
  /** How many cycles this candidate was deferred WITHOUT calling the model. */
  deferrals: number;
  firstDeferredAt: string;
  lastDeferredAt: string;
  lastReason: string;
  nextRetryAt: string;
}

interface PendingReviewMeta {
  attempts: number;
  ruleVersion: number | null;
  claimedAt?: string;
  /**
   * Fencing token for the claim (`claimedAt` stays the TTL clock only).
   * Every write that depends on current claim ownership must present the
   * identical token; a worker whose claim was taken over is rejected instead
   * of overwriting the new owner's state.
   */
  claimToken?: string;
  lastAttemptAt?: string;
  lastReason?: string;
  reviewResult?: Stage2ReviewRecord;
  /**
   * Transient context-unavailable wait state (SPEC §6.2.5 follow-up). While a
   * candidate is waiting for host context hydration/backfill the model is NOT
   * called and `attempts` is NOT incremented; `attempts` counts model verdict
   * attempts only.
   */
  contextDeferral?: PendingContextDeferral;
}

interface PendingReviewPayload {
  readonly kind: 'pending_llm_review';
  /**
   * Canonical pain id derived from host identity facts BEFORE review. Persisted
   * so admission at settle time uses the identical id even though
   * `trigger.text` may have been sanitized/bounded (rc-6).
   */
  readonly pain_id: string;
  readonly task_payload: GovernanceTaskSubmissionPayload;
  readonly review: PendingReviewMeta;
  readonly trigger: {
    readonly discovery?: true;
    readonly text: string;
    readonly matchedTerms: readonly string[];
    readonly hostTurnId: string;
  };
}

/** Internal control-flow signal for a lost pending CAS race. */
class PendingCasLost extends Error {
  constructor() {
    super('pending_cas_lost');
    this.name = 'PendingCasLost';
  }
}

export interface PendingCorrectionCandidate {
  readonly discovery?: true;
  readonly logicalObservationKey: string;
  readonly hostKind: 'codex' | 'workbuddy';
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly hostTurnId: string;
  readonly text: string;
  readonly matchedTerms: readonly string[];
  readonly attempts: number;
  readonly claimedAt: string | null;
  readonly claimToken: string | null;
  readonly reviewResult: Stage2ReviewRecord | null;
  readonly contextDeferral?: PendingContextDeferral;
  readonly createdAt: string;
}

function parsePendingReviewMeta(value: unknown): PendingReviewMeta | null {
  if (!isRecord(value)) return null;
  const attempts = own(value, 'attempts');
  if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 0) return null;
  const ruleVersion = own(value, 'ruleVersion');
  if (ruleVersion !== null && ruleVersion !== undefined && (typeof ruleVersion !== 'number' || !Number.isSafeInteger(ruleVersion))) return null;
  const claimedAt = own(value, 'claimedAt');
  if (claimedAt !== undefined && typeof claimedAt !== 'string') return null;
  const claimToken = own(value, 'claimToken');
  if (claimToken !== undefined && typeof claimToken !== 'string') return null;
  const lastAttemptAt = own(value, 'lastAttemptAt');
  if (lastAttemptAt !== undefined && typeof lastAttemptAt !== 'string') return null;
  const lastReason = own(value, 'lastReason');
  if (lastReason !== undefined && typeof lastReason !== 'string') return null;

  const reviewRaw = own(value, 'reviewResult');
  let reviewResult: Stage2ReviewRecord | undefined;
  if (reviewRaw !== undefined) {
    if (!isRecord(reviewRaw)) return null;
    const verdict = own(reviewRaw, 'verdict');
    if (verdict !== 'correction' && verdict !== 'none'
      && verdict !== 'inbox_candidate' && verdict !== 'pending_low_confidence' && verdict !== 'pending_llm_error') return null;
    const confidence = own(reviewRaw, 'confidence');
    if (confidence !== null && (typeof confidence !== 'number' || !Number.isFinite(confidence))) return null;
    const normalizedConfidence: number | null = typeof confidence === 'number' ? confidence : null;
    const reason = own(reviewRaw, 'reason');
    if (typeof reason !== 'string') return null;
    reviewResult = { verdict, confidence: normalizedConfidence, reason };
  }

  const deferralRaw = own(value, 'contextDeferral');
  let contextDeferral: PendingContextDeferral | undefined;
  if (deferralRaw !== undefined) {
    if (!isRecord(deferralRaw)) return null;
    const deferrals = own(deferralRaw, 'deferrals');
    const firstDeferredAt = own(deferralRaw, 'firstDeferredAt');
    const lastDeferredAt = own(deferralRaw, 'lastDeferredAt');
    const deferralReason = own(deferralRaw, 'lastReason');
    const nextRetryAt = own(deferralRaw, 'nextRetryAt');
    if (typeof deferrals !== 'number' || !Number.isSafeInteger(deferrals) || deferrals < 0 || deferrals > 100) return null;
    if (typeof firstDeferredAt !== 'string' || !Number.isFinite(Date.parse(firstDeferredAt))) return null;
    if (typeof lastDeferredAt !== 'string' || !Number.isFinite(Date.parse(lastDeferredAt))) return null;
    if (typeof deferralReason !== 'string' || deferralReason.length === 0 || deferralReason.length > 64) return null;
    if (typeof nextRetryAt !== 'string' || !Number.isFinite(Date.parse(nextRetryAt))) return null;
    contextDeferral = { deferrals, firstDeferredAt, lastDeferredAt, lastReason: deferralReason, nextRetryAt };
  }

  return {
    attempts,
    ruleVersion: typeof ruleVersion === 'number' ? ruleVersion : null,
    ...(typeof claimedAt === 'string' ? { claimedAt } : {}),
    ...(typeof claimToken === 'string' ? { claimToken } : {}),
    ...(typeof lastAttemptAt === 'string' ? { lastAttemptAt } : {}),
    ...(typeof lastReason === 'string' ? { lastReason } : {}),
    ...(reviewResult !== undefined ? { reviewResult } : {}),
    ...(contextDeferral !== undefined ? { contextDeferral } : {}),
  };
}

function parsePendingReviewPayload(raw: unknown): PendingReviewPayload | null {
  if (!isRecord(raw)) return null;
  if (own(raw, 'kind') !== 'pending_llm_review') return null;
  const painId = own(raw, 'pain_id');
  if (typeof painId !== 'string' || painId.length === 0) return null;
  const taskPayload = own(raw, 'task_payload');
  // Declared later in this module (function declaration, hoisted); the shape
  // guard is the single validator shared with ensureGovernanceDiagnosticianTask.
  if (!isGovernanceTaskPayload(taskPayload)) return null;
  const review = parsePendingReviewMeta(own(raw, 'review'));
  if (review === null) return null;
  const trigger = own(raw, 'trigger');
  if (!isRecord(trigger)) return null;
  const text = own(trigger, 'text');
  const hostTurnId = own(trigger, 'hostTurnId');
  const matchedTerms = own(trigger, 'matchedTerms');
  if (typeof text !== 'string' || typeof hostTurnId !== 'string' || !Array.isArray(matchedTerms)) return null;
  const normalizedTerms: string[] = [];
  for (const term of matchedTerms) {
    if (typeof term !== 'string') return null;
    normalizedTerms.push(term);
  }
  return {
    kind: 'pending_llm_review',
    pain_id: painId,
    task_payload: taskPayload,
    review,
    trigger: { text, matchedTerms: normalizedTerms, hostTurnId, ...(own(trigger, 'discovery') === true ? {discovery:true} : {}) },
  };
}

const TRIGGER_QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['`', '`'],
  ['"', '"'],
];

interface TriggerQuotedRange {
  readonly start: number;
  readonly end: number;
}

function findTriggerQuotedRanges(text: string): TriggerQuotedRange[] {
  const ranges: TriggerQuotedRange[] = [];
  for (const [open, close] of TRIGGER_QUOTE_PAIRS) {
    let from = 0;
    while (from < text.length) {
      const openIndex = text.indexOf(open, from);
      if (openIndex < 0) break;
      const closeIndex = text.indexOf(close, openIndex + open.length);
      if (closeIndex < 0) break;
      ranges.push({ start: openIndex + open.length, end: closeIndex });
      from = closeIndex + close.length;
    }
  }
  return ranges;
}

function isInsideTriggerQuotes(start: number, end: number, ranges: readonly TriggerQuotedRange[]): boolean {
  return ranges.some((range) => start >= range.start && end <= range.end);
}

interface TriggerHit {
  readonly index: number;
  readonly length: number;
}

function earliestTriggerHit(current: TriggerHit | null, hit: TriggerHit): TriggerHit {
  return current === null || hit.index < current.index ? hit : current;
}

/**
 * Locate matched-term occurrences by VALID position: a hit inside paired
 * quotes is not the Owner speaking, so it never anchors the trigger window
 * while an unquoted hit exists (a quoted mention in the head must not hide a
 * real correction later in the message). Sanitization can remove a term
 * (token/path redaction), so a quoted/any occurrence is only a last-resort
 * fallback.
 */
function locatePendingTriggerHits(
  sanitized: string,
  matchedTerms: readonly string[],
): { validInHead: TriggerHit | null; validOutsideHead: TriggerHit | null; fallback: TriggerHit | null } {
  const lower = sanitized.toLowerCase();
  const ranges = findTriggerQuotedRanges(sanitized);
  let validInHead: TriggerHit | null = null;
  let validOutsideHead: TriggerHit | null = null;
  let fallback: TriggerHit | null = null;
  for (const term of matchedTerms) {
    if (!term) continue;
    const needle = term.toLowerCase();
    let from = 0;
    while (needle.length > 0 && from <= lower.length - needle.length) {
      const index = lower.indexOf(needle, from);
      if (index < 0) break;
      const hit: TriggerHit = { index, length: needle.length };
      fallback = earliestTriggerHit(fallback, hit);
      if (!isInsideTriggerQuotes(index, index + needle.length, ranges)) {
        if (index + needle.length <= MAX_EVIDENCE_VALUE_CHARS) {
          validInHead = earliestTriggerHit(validInHead, hit);
        } else {
          validOutsideHead = earliestTriggerHit(validOutsideHead, hit);
        }
        break; // earliest valid occurrence of this term
      }
      from = index + 1;
    }
  }
  return { validInHead, validOutsideHead, fallback };
}

/**
 * Sanitize trigger text for Stage-2 pending review while preserving the actual
 * matched correction phrase when it occurs past the default 200-char prefix
 * (PR #3165 review): the FULL text is sanitized first (no 4000-char cut before
 * locating hits), short inputs keep exact head-only behavior, and tail hits
 * keep a bounded window around the earliest VALID (unquoted) matched term.
 */
function sanitizePendingTriggerText(
  text: string,
  matchedTerms: readonly string[],
  workspaceDir: string,
): string {
  const sanitized = sanitizeString(text, workspaceDir, Number.MAX_SAFE_INTEGER);
  if (sanitized.length <= MAX_EVIDENCE_VALUE_CHARS) return sanitized;
  const head = sanitized.slice(0, MAX_EVIDENCE_VALUE_CHARS);
  const { validInHead, validOutsideHead, fallback } = locatePendingTriggerHits(sanitized, matchedTerms);
  const anchor = validOutsideHead ?? fallback;
  if (validOutsideHead === null
    && (validInHead !== null || anchor === null || anchor.index + anchor.length <= MAX_EVIDENCE_VALUE_CHARS)) {
    return (head + '___TRUNCATED___').trim();
  }
  if (anchor === null) return (head + '___TRUNCATED___').trim();
  const windowStart = Math.max(0, Math.min(anchor.index - 40, sanitized.length - MAX_EVIDENCE_VALUE_CHARS));
  const windowEnd = Math.min(sanitized.length, windowStart + MAX_EVIDENCE_VALUE_CHARS);
  const prefix = windowStart > 0 ? '___TRUNCATED___' : '';
  const suffix = windowEnd < sanitized.length ? '___TRUNCATED___' : '';
  return `${prefix}${sanitized.slice(windowStart, windowEnd)}${suffix}`.trim();
}

function buildPendingReviewPayload(args: {
  discovery?: boolean;
  candidate: GovernanceCorrectionCandidate;
  workspaceDir: string;
  db: Database.Database;
  painId: string;
  matchedTerms: readonly string[];
  ruleVersion: number | null;
}): PendingReviewPayload {
  const {candidate,workspaceDir,db,painId,matchedTerms,ruleVersion} = args;
  const reason = correctionReason(candidate, matchedTerms);
  return {
    kind: 'pending_llm_review',
    pain_id: painId,
    task_payload: buildTaskSubmissionPayload(candidate, workspaceDir, { reason, db }),
    review: { attempts: 0, ruleVersion, lastReason: args.discovery ? 'zero_hit_discovery' : 'ambiguous_candidate' },
    trigger: {
      ...(args.discovery ? {discovery:true} : {}),
      text: sanitizePendingTriggerText(candidate.text, matchedTerms, workspaceDir),
      matchedTerms: [...matchedTerms],
      hostTurnId: candidate.hostTurnId,
    },
  };
}

/**
 * @deprecated SPEC v0.3 §3.2.3 (D5) retired earned precision: learned keywords
 * are Stage-2 candidates only. This constant is retained ONLY for public API
 * compatibility; no admission code consults it.
 */
export const EARNED_PRECISION_MIN_TP = 3;

function pendingTerminalPayload(args: {
  decision: 'resolved_none' | 'abandoned';
  reason: string;
  attempts: number;
  confidence: number | null;
  nowIso: string;
}): string {
  // D6: the Owner-approved minimal terminal field set. No trigger text,
  // matchedTerms, reviewResult, or other classification detail survives.
  return JSON.stringify({
    decision: args.decision,
    reason: args.reason,
    confidence: args.confidence,
    attempts: args.attempts,
    settledAt: args.nowIso,
  });
}


function ownerExplicitChannel(candidate: GovernanceCorrectionCandidate): 'codex_explicit_prefix' | 'codex_explicit_agent' | 'workbuddy_explicit_prefix' {
  if (candidate.explicitChannel !== undefined) return candidate.explicitChannel;
  return candidate.hostKind === 'workbuddy' ? 'workbuddy_explicit_prefix' : 'codex_explicit_prefix';
}


/**
 * §5.1.1: a marker written while resolving an `awaiting_evidence` wait UPDATES
 * that durable row in place (same id, same created_at — the wait history stays
 * auditable) instead of inserting a second marker for one correction.
 */
type MarkerWriteMode = 'insert' | 'convert-awaiting';

function writeCorrectionMarker(args: {
  db: Database.Database;
  mode: MarkerWriteMode;
  insert: { sql: string; values: unknown[] };
  update: { sql: string; values: unknown[] };
}): void {
  if (args.mode === 'insert') {
    args.db.prepare(args.insert.sql).run(...args.insert.values);
    return;
  }
  const { changes } = args.db.prepare(args.update.sql).run(...args.update.values);
  // The awaiting row was converted or terminated concurrently; the caller's
  // convergence probe reports the durable state (rc-7 fresh re-read).
  if (changes !== 1) throw new Error('awaiting_marker_cas_lost');
}

const MARKER_IDENTITY_COLUMNS = 'host_kind, logical_observation_key, rollout_identity, root_session_id, native_trigger_key';

function insertTerminalCorrectionMarker(args: {
  db: Database.Database;
  candidate: GovernanceCorrectionCandidate;
  decision: 'abandoned';
  reason: string;
  ruleVersion: number | null;
  nowIso: string;
  mode?: MarkerWriteMode;
}): void {
  writeCorrectionMarker({
    db: args.db,
    mode: args.mode ?? 'insert',
    insert: {
      sql: `INSERT INTO governance_signal_admissions
        (${MARKER_IDENTITY_COLUMNS}, signal_kind, decision, canonical_pain_id, diagnostician_task_id, rule_version, reason, task_payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'user_correction', 'abandoned', NULL, NULL, ?, ?, ?, ?, ?)`,
      values: [args.candidate.hostKind, args.candidate.logicalObservationKey, args.candidate.rolloutIdentity, args.candidate.rootSessionId,
        args.candidate.nativeTriggerKey ?? null,
        args.ruleVersion, args.reason.slice(0, MAX_REASON_BOUND),
        pendingTerminalPayload({ decision: 'abandoned', reason: args.reason, attempts: 0, confidence: null, nowIso: args.nowIso }), args.nowIso, args.nowIso],
    },
    update: {
      sql: `UPDATE governance_signal_admissions
        SET decision = 'abandoned', canonical_pain_id = NULL, diagnostician_task_id = NULL, rule_version = ?, reason = ?, task_payload_json = ?, updated_at = ?
        WHERE logical_observation_key = ? AND decision = 'awaiting_evidence'`,
      values: [args.ruleVersion, args.reason.slice(0, MAX_REASON_BOUND),
        pendingTerminalPayload({ decision: 'abandoned', reason: args.reason, attempts: 0, confidence: null, nowIso: args.nowIso }), args.nowIso, args.candidate.logicalObservationKey],
    },
  });
}

// The text of an observation is only a bounded preview, not a second copy of
// the live input. Save the original keyword identities and offsets, NEVER the
// collector's evidence/excerpt. A wait is not a semantic verdict.
type AdmissionDetection = Pick<CorrectionDetectionResult, 'ruleVersion' | 'storeRevision'> & {
  output: Pick<SignalCollectorOutput, 'matchedPrecision' | 'matchedTerms' | 'candidates'>;
};

// Some seed-only stores use the literal term as an identity. Even there the
// wait row holds only an opaque key, never a second copy of the user's words.
function waitingCueKey(id: string): string {
  return createHash('sha256').update(id).digest('hex');
}

function activeWaitingCueIndex(store: UnifiedKeywordStore) {
  return new Map(Object.entries(store.terms).map(([term, kw]) => {
    const id = kw.cueId ?? term;
    return [waitingCueKey(id), { term, id }] as const;
  }));
}

function waitingCueFacts(detection: AdmissionDetection, store: UnifiedKeywordStore) {
  return {
    storeRevision: detection.storeRevision,
    cueIds: detection.output.matchedTerms.map(term => waitingCueKey(store.terms[term]?.cueId ?? term)),
    matches: detection.output.candidates?.find(c => c.targetId === CORRECTION_CUE_TARGET_ID)?.matches
      .map(({ cueId, start, end }) => ({ cueId: waitingCueKey(cueId), start, end })) ?? [],
  };
}

// Never transfer a hit to a new cue with the same spelling. An unrelated
// dictionary revision does not invalidate the original scan or its attribution.
function readWaitingDetection(row: Record<string, unknown>, active: ReturnType<typeof activeWaitingCueIndex>): AdmissionDetection | undefined {
  const payload: unknown = JSON.parse(String(rowField(row, 'task_payload_json')));
  if (!isRecord(payload) || !Object.hasOwn(payload, 'cues')) return undefined; // existing wait without a scan
  const { cues } = payload;
  const ruleVersion = rowField(row, 'rule_version');
  if (!isRecord(cues) || typeof ruleVersion !== 'number' || !Number.isSafeInteger(ruleVersion)
      || typeof cues.storeRevision !== 'number' || !Number.isSafeInteger(cues.storeRevision)
      || !Array.isArray(cues.cueIds) || !cues.cueIds.every((id: unknown) => typeof id === 'string')
      || !Array.isArray(cues.matches)) throw new Error('invalid_waiting_cue_facts');
  const matchedTerms = cues.cueIds.flatMap((id: string) => {
    const cue = active.get(id);
    return cue ? [cue.term] : [];
  });
  const ids = new Set<string>(cues.cueIds);
  const matches = cues.matches.flatMap((m: unknown) => {
    if (!isRecord(m) || typeof m.cueId !== 'string' || !ids.has(m.cueId)
        || typeof m.start !== 'number' || !Number.isSafeInteger(m.start) || m.start < 0
        || typeof m.end !== 'number' || !Number.isSafeInteger(m.end) || m.end <= m.start)
      throw new Error('invalid_waiting_cue_match');
    const cue = active.get(m.cueId);
    return cue ? [{ cueId: cue.id, start: m.start, end: m.end }] : [];
  });
  return { ruleVersion, storeRevision: cues.storeRevision, output: {
    matchedPrecision: matchedTerms.length ? 'ambiguous' : null, matchedTerms,
    candidates: [{ targetId: CORRECTION_CUE_TARGET_ID, matches }],
  } };
}

function insertAwaitingEvidenceMarker(args: {
  db: Database.Database;
  candidate: GovernanceCorrectionCandidate;
  ruleVersion: number | null;
  cues?: ReturnType<typeof waitingCueFacts>;
  nowIso: string;
}): void {
  const {nativeTriggerKey} = args.candidate;
  if (nativeTriggerKey === undefined) throw new Error('awaiting_evidence_requires_native_trigger');
  args.db.prepare(`INSERT INTO governance_signal_admissions
    (${MARKER_IDENTITY_COLUMNS}, signal_kind, decision, canonical_pain_id, diagnostician_task_id, rule_version, reason, task_payload_json, created_at, updated_at,
      wait_first_observed_at, wait_attempts, wait_next_check_at, wait_deadline_at)
    VALUES (?, ?, ?, ?, ?, 'user_correction', 'awaiting_evidence', NULL, NULL, ?, ?, ?, ?, ?,
      ?, 0, ?, ?)`)
    .run(args.candidate.hostKind, args.candidate.logicalObservationKey, args.candidate.rolloutIdentity, args.candidate.rootSessionId,
      nativeTriggerKey,
      args.ruleVersion, AWAITING_EVIDENCE_REASON,
      JSON.stringify({ kind: 'awaiting_evidence', reason: AWAITING_EVIDENCE_REASON, cues: args.cues }),
      args.nowIso, args.nowIso,
      args.nowIso,
      new Date(Date.parse(args.nowIso) + AWAITING_EVIDENCE_RECHECK_MS).toISOString(),
      new Date(Date.parse(args.nowIso) + AWAITING_EVIDENCE_DEADLINE_MS).toISOString());
}

/**
 * §5.1.1: the trigger's user record IS committed, but the corrected behaviour
 * is not (a mid-turn read of the transcript). The wait keeps its row — now on
 * the canonical observation identity — and its bounded re-check; only the
 * deadline or a recorded terminal reason may end it. Never a Pain, never a
 * fabricated observation.
 */
function keepAwaitingEvidenceMarker(args: {
  db: Database.Database;
  candidate: GovernanceCorrectionCandidate;
  nowIso: string;
}): void {
  const { changes } = args.db.prepare(`UPDATE governance_signal_admissions
    SET reason = ?, wait_attempts = wait_attempts + 1, wait_next_check_at = ?, updated_at = ?
    WHERE logical_observation_key = ? AND decision = 'awaiting_evidence'`)
    .run(AWAITING_EVIDENCE_REASON,
      new Date(Date.parse(args.nowIso) + AWAITING_EVIDENCE_RECHECK_MS).toISOString(),
      args.nowIso, args.candidate.logicalObservationKey);
  if (changes !== 1) throw new Error('awaiting_marker_cas_lost');
}

/** Insert the pending marker. UNIQUE-violation races are resolved by the caller. */
function insertPendingCorrectionMarker(args: {
  discovery?: boolean;
  db: Database.Database;
  candidate: GovernanceCorrectionCandidate;
  ruleVersion: number | null;
  payloadJson: string;
  nowIso: string;
  mode?: MarkerWriteMode;
}): void {
  writeCorrectionMarker({
    db: args.db,
    mode: args.mode ?? 'insert',
    insert: {
      sql: `INSERT INTO governance_signal_admissions
        (${MARKER_IDENTITY_COLUMNS}, signal_kind, decision, canonical_pain_id, diagnostician_task_id, rule_version, reason, task_payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'user_correction', 'pending_llm_review', NULL, NULL, ?, ?, ?, ?, ?)`,
      values: [args.candidate.hostKind, args.candidate.logicalObservationKey, args.candidate.rolloutIdentity, args.candidate.rootSessionId,
        args.candidate.nativeTriggerKey ?? null,
        args.ruleVersion, args.discovery ? 'sampled original zero-hit awaiting Stage 2 review' : 'ambiguous correction candidate awaiting Stage 2 review', args.payloadJson, args.nowIso, args.nowIso],
    },
    update: {
      sql: `UPDATE governance_signal_admissions
        SET decision = 'pending_llm_review', rule_version = ?, reason = ?, task_payload_json = ?, updated_at = ?
        WHERE logical_observation_key = ? AND decision = 'awaiting_evidence'`,
      values: [args.ruleVersion, args.discovery ? 'sampled original zero-hit awaiting Stage 2 review' : 'ambiguous correction candidate awaiting Stage 2 review', args.payloadJson, args.nowIso, args.candidate.logicalObservationKey],
    },
  });
}

/**
 * Convergence probe for the concurrent-redelivery race: two admission
 * processes passed the pre-transaction marker probe before either committed,
 * so the loser's marker INSERT hits the store UNIQUE constraint and its whole
 * transaction rolls back. A marker AND its canonical pain now existing means
 * the idempotency contract already WON — converge on the winner's state (the
 * same semantics as the task-ensure race in ensureGovernanceDiagnosticianTask)
 * instead of surfacing a governance_admission_failed that contradicts the
 * durable state. The probe re-reads the store fresh (rc-7); when the durable
 * facts do NOT exist it returns null and the original error propagates.
 */
function convergeOnAdmittedMarker(args: { db: Database.Database; logicalObservationKey: string; kind: GovernanceSignalKind }): GovernanceAdmissionOutcome | null {
  const marker = args.db.prepare('SELECT * FROM governance_signal_admissions WHERE logical_observation_key = ?').get(args.logicalObservationKey);
  if (!isRecord(marker)) return null;
  const canonicalPainId = rowField(marker, 'canonical_pain_id');
  const taskId = rowField(marker, 'diagnostician_task_id');
  if (typeof canonicalPainId !== 'string') return null;
  if (args.db.prepare('SELECT 1 FROM pain_events WHERE canonical_pain_id = ?').get(canonicalPainId) === undefined) return null;
  return {
    disposition: 'already_admitted',
    kind: args.kind,
    logicalObservationKey: args.logicalObservationKey,
    canonicalPainId,
    diagnosticianTaskId: typeof taskId === 'string' ? taskId : null,
  };
}

// ─── Per-kind admission (inside one transaction each) ───────────────────────

// ─── SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1 / §6.1 · cue feedback binding ──────

/** What became of the cue feedback for a settled verdict (additive, never gates admission). */
export type CueFeedbackNote =
  | { readonly outcome: CueFeedbackOutcome; readonly reason: string | null }
  | { readonly skipped: string };

/** The detection facts of the fixed correction target, exactly as this scan produced them. */
function cueDetectionFactsFor(
  candidate: GovernanceCorrectionCandidate,
  detection: AdmissionDetection,
): CueDetectionFacts | null {
  const facts = correctionCueDetectionFacts({ ...detection.output, storeRevision: detection.storeRevision });
  if (facts === null) return null;
  return {
    detectionKey: candidate.logicalObservationKey,
    hostKind: candidate.hostKind,
    ...facts,
  };
}

/**
 * Record the detection facts BEFORE the marker can reach a terminal state that
 * clears its trigger details (§4.1). No verdict yet: the contribution waits for
 * one. A failure here never changes the admission outcome — it only means the
 * later verdict finds nothing to bind to and is skipped as `source_unlinked`.
 */
function recordCueDetectionAtPending(args: {
  workspaceDir: string;
  candidate: GovernanceCorrectionCandidate;
  detection: AdmissionDetection;
  nowIso: string;
  onDegradation?: (code: string, message: string) => void;
}): void {
  const facts = cueDetectionFactsFor(args.candidate, args.detection);
  if (facts === null) return;
  const recorded = recordCueFeedback({
    workspaceDir: args.workspaceDir,
    domain: CORRECTION_CUE_DOMAIN_ID,
    target: { id: CORRECTION_CUE_TARGET_ID, active: true },
    source: { kind: 'classifier', evidenceRef: 'pending:' + args.candidate.logicalObservationKey },
    verdict: 'unknown',
    detection: facts,
    now: new Date(args.nowIso),
  });
  if (!recorded.ok) args.onDegradation?.('CUE_DETECTION_NOT_RECORDED', recorded.reason);
}

/** Apply a durable Stage-2 verdict to the recorded detection. Additive: reported, never thrown. */
function applyStage2Verdict(args: {
  workspaceDir: string;
  logicalObservationKey: string;
  verdict: 'positive' | 'negative';
  nowIso: string;
}): CueFeedbackNote {
  const applied = applyCueVerdictToRecordedDetection({
    workspaceDir: args.workspaceDir,
    domain: CORRECTION_CUE_DOMAIN_ID,
    targetId: CORRECTION_CUE_TARGET_ID,
    detectionKey: args.logicalObservationKey,
    source: { kind: 'classifier', evidenceRef: 'stage2:' + args.logicalObservationKey },
    verdict: args.verdict,
    now: new Date(args.nowIso),
  });
  if (!applied.ok) return { skipped: applied.reason };
  if (applied.reason === 'source_unlinked') return { skipped: 'source_unlinked' };
  return { outcome: applied.outcome, reason: applied.reason };
}

interface AdmitCorrectionArgs {
  db: Database.Database;
  afterCommit?: (work: () => void) => void;
  candidate: GovernanceCorrectionCandidate;
  workspaceDir: string;
  now: Date;
  nowIso: string;
  keywordStore?: UnifiedKeywordStore;
  /**
   * A detection the trusted caller already computed for THIS input after
   * validating the native event (§6.1). Internal only: the public admission API
   * never accepts detection results from a payload.
   */
  presetDetection?: AdmissionDetection;
  /** Only the internal spare-budget worker may supply a frozen sampled fact. */
  sampledZeroHit?: boolean;
  onDegradation?: (code: string, message: string) => void;
  /** Set only by `resumeAwaitingEvidenceAdmissions`: convert the durable wait row in place. */
  markerMode?: MarkerWriteMode;
}

function admitCorrection({ db, candidate, workspaceDir, now, nowIso, keywordStore, presetDetection, onDegradation, afterCommit, markerMode, sampledZeroHit }: AdmitCorrectionArgs): GovernanceAdmissionOutcome {
  // SPEC-CODEX-PAIN-CLOSURE-001 CR-07: an EXPLICIT Owner statement
  // (`PD记录痛苦：<text>` in the current Codex message) does not pass through
  // keyword detection at all — the explicit request IS the signal. Ordinary
  // conversation keeps the STRONG+high-precision gate unchanged.
  const isExplicit = candidate.explicitOwnerStatement === true;
  // Detection runs OUTSIDE the write transaction (pure scan of the shared
  // keyword store); its outcome feeds the transaction below. An EXPLICIT
  // statement skips detection entirely — the Owner's explicit request is the
  // signal (CR-07), so there is no detection result and no rule version.
  const detection = isExplicit || sampledZeroHit === true
    ? undefined
    : (presetDetection ?? evaluateCorrectionSignal({
      workspaceDir,
      text: candidate.text,
      sessionId: candidate.rootSessionId,
      detectedAt: nowIso,
      ...(keywordStore ? { store: keywordStore } : {}),
      ...(onDegradation ? { onDegradation } : {}),
    }));
  // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 切换：Stage-1 检测不再产生直达
  // STRONG（每个命中都是候选），唯一保留的内联准入路径是显式 Owner 陈述
  // （CR-07）。检测仍照常计算——其候选/matchedTerms 喂给 pending 路径与
  // cue-feedback 绑定。
  const isStrongHighPrecision = isExplicit;

  // Ordinary conversation / zero-hit discovery is decided BEFORE the ingress
  // gate: it has no Pain, no task, no quota, and no marker (SPEC §18 scenario
  // 6). Ingress evidence only governs actual signals — running it first would
  // turn silence into an audit row and mask `not_a_signal`.
  const ambiguousTerms = detection?.output.matchedTerms ?? [];
  const isAmbiguousCandidate = detection !== undefined
    && detection.output.matchedPrecision === 'ambiguous'
    && ambiguousTerms.length > 0;
  if (!isStrongHighPrecision && !isAmbiguousCandidate && sampledZeroHit !== true) {
    if (markerMode !== undefined) {
      // Resolving a wait found the shared lexicon no longer matches: the
      // durable wait row must not linger until its deadline — terminate it
      // observably (no Pain, no task, no quota).
      insertTerminalCorrectionMarker({ db, candidate, decision: 'abandoned', reason: 'not_a_signal', ruleVersion: null, nowIso, mode: markerMode });
    }
    return { disposition: 'not_a_signal', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey };
  }

  // v0.3.1 §1.2: shared ingress semantics run BEFORE any Pain/limit/marker
  // side effect — for explicit Owner statements AND automatic hooks. The
  // origin/channel are derived from the signal's real source.
  {
    const { painId } = deriveProductionCorrectionPainIdentity({
      workspaceDir,
      sessionId: candidate.rootSessionId,
      occurrenceId: candidate.hostTurnId,
      text: candidate.text,
    });
    const ingressReasonValue = correctionReason(candidate, detection?.output.matchedTerms ?? []);
    const ingressEvidence = correctionIngressEvidence({
      db,
      hostKind: candidate.hostKind,
      logicalObservationKey: candidate.logicalObservationKey,
      rolloutIdentity: candidate.rolloutIdentity,
      rootSessionId: candidate.rootSessionId,
      hostTurnId: candidate.hostTurnId,
      text: candidate.text,
      workspaceDir,
    });
    const correctionFacts: CorrectionIngressFacts = {
      hostKind: candidate.hostKind,
      logicalObservationKey: candidate.logicalObservationKey,
      rolloutIdentity: candidate.rolloutIdentity,
      rootSessionId: candidate.rootSessionId,
      hostTurnId: candidate.hostTurnId,
      painId,
      reason: ingressReasonValue,
      evidence: ingressEvidence,
    };
    const agentAssistedExplicit = isExplicit
      && candidate.hostKind === 'codex'
      && candidate.explicitChannel === 'codex_explicit_agent'
      && candidate.ownerVerbatimConfirmed !== true;
    const ingressDecision = agentAssistedExplicit
      ? evaluatePainIngress(buildAgentAssistedCorrectionIngressReport({
        logicalObservationKey: correctionFacts.logicalObservationKey,
        rolloutIdentity: correctionFacts.rolloutIdentity,
        rootSessionId: correctionFacts.rootSessionId,
        hostTurnId: correctionFacts.hostTurnId,
        painId: correctionFacts.painId,
        reason: correctionFacts.reason,
        evidence: correctionFacts.evidence,
      }))
      : isExplicit
        ? evaluatePainIngress(buildOwnerCorrectionIngressReport({
          ...correctionFacts,
          channel: ownerExplicitChannel(candidate),
        }))
        : evaluatePainIngress(buildCorrectionIngressReport(correctionFacts));
    const ingressReason = ingressDecision.action === 'refuse' || ingressDecision.action === 'observation_only'
      ? ingressDecision.reasonCode
      : null;
    if (ingressReason !== null) {
      // §5.1.1: a PROVEN native identity whose matching behaviour is simply
      // not committed yet is a recoverable wait, not a terminal refusal. Only
      // the trusted live entry may say so (`awaitEvidence`), and only an EMPTY
      // evidence set qualifies — a contradictory or invalid identity still
      // terminates here, and nothing is retried automatically forever (deadline).
      // A live trigger waits through a fresh marker; a wait being resolved
      // (its user record landed, the corrected behaviour did not) keeps its row.
      if (candidate.awaitEvidence === true && candidate.nativeTriggerKey !== undefined
          && ingressDecision.action === 'observation_only' && ingressEvidence.length === 0) {
        if (markerMode === undefined) insertAwaitingEvidenceMarker({ db, candidate, ruleVersion: detection?.ruleVersion ?? null, nowIso,
          ...(presetDetection && keywordStore ? { cues: waitingCueFacts(presetDetection, keywordStore) } : {}) });
        else keepAwaitingEvidenceMarker({ db, candidate, nowIso });
        return {
          disposition: 'awaiting_evidence', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey,
          duplicate: markerMode !== undefined, reason: AWAITING_EVIDENCE_REASON,
        };
      }
      try {
        insertTerminalCorrectionMarker({
          db,
          candidate,
          decision: 'abandoned',
          reason: ingressReason,
          ruleVersion: detection?.ruleVersion ?? null,
          nowIso,
          ...(markerMode !== undefined ? { mode: markerMode } : {}),
        });
      } catch (error) {
        const existing = db.prepare('SELECT * FROM governance_signal_admissions WHERE logical_observation_key = ?').get(candidate.logicalObservationKey);
        if (isRecord(existing)) {
          const existingReason = rowField(existing, 'reason');
          return {
            disposition: 'abandoned',
            kind: 'user_correction',
            logicalObservationKey: candidate.logicalObservationKey,
            reason: typeof existingReason === 'string' ? existingReason : ingressReason,
          };
        }
        throw error;
      }
      return { disposition: 'abandoned', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey, reason: ingressReason };
    }
  }

  if (!isStrongHighPrecision) {
    // SPEC §4.4.8: ambiguous candidates become auditable pending rows (the
    // explicit change from the old "silence" contract). The canonical id is
    // derived from host identity facts — identical before and after review.
    const { painId } = deriveProductionCorrectionPainIdentity({
      workspaceDir,
      sessionId: candidate.rootSessionId,
      occurrenceId: candidate.hostTurnId,
      text: candidate.text,
    });
    const ruleVersion = detection?.ruleVersion ?? (sampledZeroHit === true ? SHARED_CORRECTION_RULE_VERSION : null);
    try {
      insertPendingCorrectionMarker({
        discovery:sampledZeroHit, db,
        candidate,
        ruleVersion,
        payloadJson: JSON.stringify(buildPendingReviewPayload({
          discovery:sampledZeroHit, candidate,
          workspaceDir,
          db,
          painId,
          matchedTerms: ambiguousTerms,
          ruleVersion,
        })),
        nowIso,
        ...(markerMode !== undefined ? { mode: markerMode } : {}),
      });
    } catch (error) {
      // Concurrent redelivery hit UNIQUE: converge on the durable row instead
      // of surfacing a governance failure (rc-7 fresh re-read).
      const existing = db.prepare('SELECT * FROM governance_signal_admissions WHERE logical_observation_key = ?').get(candidate.logicalObservationKey);
      if (isRecord(existing)) {
        const decision = rowField(existing, 'decision');
        if (decision === 'pending_llm_review') {
          return { disposition: 'pending_llm_review', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey, duplicate: true };
        }
        if (decision === 'resolved_none' || decision === 'abandoned') {
          const reason = rowField(existing, 'reason');
          return { disposition: decision, kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey, reason: typeof reason === 'string' ? reason : null };
        }
        if (decision === 'admitted') {
          const canonicalPainId = rowField(existing, 'canonical_pain_id');
          const taskId = rowField(existing, 'diagnostician_task_id');
          if (typeof canonicalPainId === 'string') {
            return { disposition: 'already_admitted', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey, canonicalPainId, diagnosticianTaskId: typeof taskId === 'string' ? taskId : null };
          }
        }
      }
      throw error;
    }
    if (detection !== undefined) {
      const recordCue = () => recordCueDetectionAtPending({ workspaceDir, candidate, detection, nowIso, ...(onDegradation ? { onDegradation } : {}) });
      if (afterCommit === undefined) recordCue();
      else afterCommit(recordCue);
    }
    return { disposition: 'pending_llm_review', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey, duplicate: false };
  }

  const { painId } = deriveProductionCorrectionPainIdentity({
    workspaceDir,
    sessionId: candidate.rootSessionId,
    // Codex occurrence identity = the stable host turn id (SPEC §10): retry of
    // the same real occurrence → same pain; same text in a later real turn →
    // a NEW pain occurrence.
    occurrenceId: candidate.hostTurnId,
    text: candidate.text,
  });

  let reason = '';
  let duplicate = false;
  try {
    db.transaction(() => {
      if (db.prepare('SELECT 1 FROM pain_events WHERE canonical_pain_id = ?').get(painId) !== undefined) {
        // Live + transcript duplicate or a crash-replay: the canonical pain
        // already exists — no second row, no second quota consumption.
        duplicate = true;
        // PRI-640 §17: enrich unknown → codex from proven governance lineage;
        // the IS NULL guard keeps any durable attribution (never overwrites).
        db.prepare('UPDATE pain_events SET host_kind = ? WHERE canonical_pain_id = ? AND host_kind IS NULL').run(candidate.hostKind, painId);
      } else {
        // CR-07: explicit submissions carry their own rate-limit bucket
        // (detection never ran — no keyword rule version exists for them).
        const rateLimitRuleVersion = isExplicit ? EXPLICIT_OWNER_STATEMENT_RULE_VERSION : (detection?.ruleVersion ?? EXPLICIT_OWNER_STATEMENT_RULE_VERSION);
        if (!tryConsumeRateLimit({ db, rootSessionId: candidate.rootSessionId, ruleVersion: rateLimitRuleVersion, now })) {
          throw new RateLimitedSignal();
        }
        reason = insertCorrectionPain({ db, candidate, workspaceDir, painId, reason: correctionReason(candidate, detection?.output.matchedTerms ?? []), nowIso });
      }
      insertAdmissionMarker({
        db,
        identity: { hostKind: candidate.hostKind, logicalObservationKey: candidate.logicalObservationKey, rolloutIdentity: candidate.rolloutIdentity, rootSessionId: candidate.rootSessionId, signalKind: candidate.kind },
        canonicalPainId: painId,
        // Merged from main (CR-07): explicit owner statements never ran keyword
        // detection, so `detection` is optional — no ruleVersion exists for them.
        ruleVersion: detection?.ruleVersion ?? null,
        reason,
        payloadJson: taskSubmissionPayload(candidate, workspaceDir, { reason, db }),
        nowIso,
      });
    })();
  } catch (error) {
    if (error instanceof RateLimitedSignal) {
      return { disposition: 'rate_limited', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey };
    }
    throw error;
  }
  return { disposition: 'admitted', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey, canonicalPainId: painId, duplicate, ruleVersion: detection?.ruleVersion ?? null };
}

interface AdmitOneArgs {
  db: Database.Database;
  afterCommit?: (work: () => void) => void;
  candidate: GovernanceSignalCandidate;
  workspaceDir: string;
  now: Date;
  nowIso: string;
  keywordStore?: UnifiedKeywordStore;
  onDegradation?: (code: string, message: string) => void;
  trustedWorkbuddyLive?: boolean;
  presetDetection?: AdmissionDetection;
  markerMode?: MarkerWriteMode;
}

function admitOne({ db, candidate, workspaceDir, now, nowIso, keywordStore, onDegradation, trustedWorkbuddyLive, presetDetection, afterCommit, markerMode }: AdmitOneArgs): GovernanceAdmissionOutcome {
  if (candidate.hostKind !== 'codex' && !(candidate.hostKind === 'workbuddy' && candidate.kind === 'user_correction' && (candidate.explicitOwnerStatement === true || trustedWorkbuddyLive === true))) {
    return { ok: false, reason: 'unsupported_host_kind', nextAction: 'governance signal admission accepts Codex observations or explicit WorkBuddy Owner statements' };
  }

  let marker = db.prepare('SELECT * FROM governance_signal_admissions WHERE logical_observation_key = ?').get(candidate.logicalObservationKey);
  // WB-1 replay convergence: a live event re-delivered after its wait was
  // resolved carries the LIVE key while the durable row now carries the
  // canonical observation key. The native trigger identity is the only
  // accepted bridge back to that row — never text, adjacency or time.
  if (!isRecord(marker) && markerMode === undefined && candidate.nativeTriggerKey !== undefined) {
    marker = db.prepare('SELECT * FROM governance_signal_admissions WHERE native_trigger_key = ? ORDER BY id LIMIT 2').all(candidate.nativeTriggerKey);
    if (Array.isArray(marker) && marker.length > 1) {
      return { ok: false, reason: 'native_trigger_marker_ambiguous', nextAction: 'More than one admission marker claims this native trigger identity; inspect governance_signal_admissions. Nothing was admitted or retried.' };
    }
    marker = Array.isArray(marker) && marker.length === 1 ? marker[0] : undefined;
  }
  // Convert mode: the caller already re-keyed the durable wait row onto this
  // candidate's identity; the marker writers below convert it in place, so the
  // state short-circuit must not fire on the still-waiting row.
  if (isRecord(marker) && markerMode === undefined) {
    // SPEC v0.3 §4.4.3 pending guard: a redelivered candidate whose marker is
    // pending/terminal must return that semantic — never a bogus
    // `already_admitted` with an empty canonical id.
    const decision = rowField(marker, 'decision');
    if (decision === 'pending_llm_review') {
      return { disposition: 'pending_llm_review', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey, duplicate: true };
    }
    if (decision === 'awaiting_evidence') {
      const reason = rowField(marker, 'reason');
      return { disposition: 'awaiting_evidence', kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey, duplicate: true, reason: typeof reason === 'string' ? reason : AWAITING_EVIDENCE_REASON };
    }
    if (decision === 'resolved_none' || decision === 'abandoned') {
      const reason = rowField(marker, 'reason');
      return { disposition: decision, kind: 'user_correction', logicalObservationKey: candidate.logicalObservationKey, reason: typeof reason === 'string' ? reason : null };
    }
    const canonicalPainId = rowField(marker, 'canonical_pain_id');
    const taskId = rowField(marker, 'diagnostician_task_id');
    if (typeof canonicalPainId !== 'string' || canonicalPainId.length === 0) {
      return { ok: false, reason: 'admission_marker_corrupt', nextAction: 'Inspect governance_signal_admissions for an admitted row with a missing canonical_pain_id; do not re-admit into a corrupt marker.' };
    }
    return {
      disposition: 'already_admitted',
      kind: candidate.kind,
      logicalObservationKey: candidate.logicalObservationKey,
      canonicalPainId,
      diagnosticianTaskId: typeof taskId === 'string' ? taskId : null,
    };
  }

  try {
    return admitCorrection({ db, candidate, workspaceDir, now, nowIso, ...(keywordStore ? { keywordStore } : {}), ...(presetDetection ? { presetDetection } : {}), ...(onDegradation ? { onDegradation } : {}), ...(afterCommit ? { afterCommit } : {}), ...(markerMode !== undefined ? { markerMode } : {}) });
  } catch (error) {
    // RateLimitedSignal never reaches here — admitCorrection converts it to a
    // rate_limited outcome internally. A store-level failure (e.g. the loser
    // of a concurrent redelivery hitting the marker UNIQUE constraint) first
    // gets a fresh convergence probe; only a failure with NO durable
    // idempotency facts propagates as governance_admission_failed.
    const converged = convergeOnAdmittedMarker({ db, logicalObservationKey: candidate.logicalObservationKey, kind: candidate.kind });
    if (converged !== null) return converged;
    throw error;
  }
}

/** Prepare the shared lexicon outside the trajectory writer; publishing it can write cue identities. */
export function prepareCodexTranscriptCorrectionAssessment(input: {
  readonly workspaceDir: string;
  readonly observations: readonly GovernanceObservationInput[];
  readonly now: Date;
}): Parameters<typeof ingestGovernanceObservations>[1] {
  return prepareTranscriptCorrectionAssessment(input, 'codex');
}

export function prepareTranscriptCorrectionAssessment(input: {
  readonly workspaceDir: string; readonly observations: readonly GovernanceObservationInput[]; readonly now: Date;
}, host: 'codex' | 'workbuddy', consentGeneration?: string): Parameters<typeof ingestGovernanceObservations>[1] {
  const { workspaceDir, now } = input;
  if (host === 'workbuddy') {
    const config = loadPdConfigForPlugin(workspaceDir);
    if (!config.ok || !isWorkbuddyLiveKeywordPainActive(computeFeatureFlagsFromConfig(config.effective).flags)) return undefined;
  }
  const candidates = input.observations.filter(item => item.hostKind === host && item.source === 'transcript'
    && (host !== 'workbuddy' || (item.nativeTriggerKey !== undefined && parseWorkbuddyNativeTriggerKey(item.nativeTriggerKey) !== null))
    && item.kind === 'user_turn' && item.completeness === 'complete' && item.visibleText !== undefined);
  if (candidates.length === 0) return undefined;
  const keywordStore = resolveSharedCorrectionKeywordStoreForDetection(workspaceDir);
  const nowIso = now.toISOString();
  // Stage 1 reuses the existing marker in the observation/checkpoint transaction.
  // Cue feedback and runtime work are not part of that write transaction.
  return ({ db, afterCommit, onDegradation, changed }) => {
    if (!db.inTransaction) throw new Error('codex_correction_assessment_requires_open_transaction');
    if (!hasProductionPainSchema(db)) throw new Error('trajectory_schema_invalid_for_correction_assessment');
    ensureGovernanceAdmissionSchema(db);
    const retained = db.prepare(`SELECT logical_key, visible_text FROM governance_observations
      WHERE host_kind = ? AND rollout_identity = ? AND root_session_id = ? AND host_turn_id = ?
        AND transcript_record_key = ? AND kind = 'user_turn' AND completeness = 'complete'
        AND retention_class IN ('operational', 'promoted') AND visible_text IS NOT NULL
        AND (logical_key = ? OR logical_key LIKE ? || '|%')
      ORDER BY CASE WHEN logical_key = ? THEN 0 ELSE 1 END, id ASC
      LIMIT 1`);
    for (const item of candidates) {
      if (item.visibleText === undefined || item.transcriptRecordKey === undefined) continue;
      const row = retained.get(
        host, item.rolloutIdentity, item.rootSessionId, item.hostTurnId, item.transcriptRecordKey,
        item.logicalObservationKey, item.logicalObservationKey, item.logicalObservationKey,
      ) as { logical_key?: unknown; visible_text?: unknown } | undefined;
      if (!row || typeof row.logical_key !== 'string' || typeof row.visible_text !== 'string') continue;
      // This is the first canonical, retained observation rather than a replay of
      // today's lexicon against old messages. Never dispatch or copy raw chat here.
      if (consentGeneration !== undefined && changed?.has(item) && row.visible_text === item.visibleText && row.visible_text.trim()
          && !row.visible_text.trimStart().startsWith('PD记录痛苦')
          && isCorrectionDiscoverySample(host, row.logical_key)) {
        const detection = evaluateCorrectionSignal({ workspaceDir, text: row.visible_text, sessionId: item.rootSessionId, detectedAt: nowIso, store: keywordStore });
        const facts = correctionCueDetectionFacts({ ...detection.output, storeRevision: detection.storeRevision });
        if (facts?.recalled === false) {
          recordSampledCorrectionMissCandidate(db, { hostKind: host, detectionKey: row.logical_key, storeRevision: facts.storeRevision, nowIso, consentGeneration });
        }
      }
      // WorkBuddy's existing live match/explicit paths retain their native gates.
      if (host !== 'codex') continue;
      const outcome = admitOne({
        db, workspaceDir, now, nowIso, keywordStore, afterCommit, onDegradation,
        candidate: {
          hostKind: 'codex', kind: 'user_correction', logicalObservationKey: row.logical_key,
          rolloutIdentity: item.rolloutIdentity, rootSessionId: item.rootSessionId, hostTurnId: item.hostTurnId,
          text: item.visibleText, observedAt: item.observedAt,
        },
      });
      if (!('disposition' in outcome)) throw new Error(outcome.reason);
    }
  };
}

// ─── Admission entrypoint ───────────────────────────────────────────────────

export interface AdmitGovernanceSignalsInput {
  readonly workspaceDir: string;
  readonly candidates: readonly GovernanceSignalCandidate[];
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
  readonly keywordStore?: UnifiedKeywordStore;
  readonly onDegradation?: (code: string, message: string) => void;
}

export type AdmitGovernanceSignalsResult =
  | { ok: true; outcomes: readonly GovernanceAdmissionOutcome[] }
  | Degradation;

/**
 * Admit governance signal candidates. Each candidate commits in its own
 * trajectory.db transaction (marker + pain row + quota together), so one
 * failing candidate never rolls back another's admission.
 */
function admitGovernanceSignalsInternal(
  input: AdmitGovernanceSignalsInput,
  trustedWorkbuddyLive = false,
  presetDetection?: AdmissionDetection,
): AdmitGovernanceSignalsResult {
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  if (!hasProductionPainSchema(db)) {
    close();
    return { ok: false, reason: 'trajectory_schema_invalid', nextAction: 'run the supported PD workspace migration before enabling conversation ingestion' };
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const workspaceDir = path.resolve(input.workspaceDir);

  const outcomes: GovernanceAdmissionOutcome[] = [];
  try {
    for (const candidate of input.candidates) {
      outcomes.push(admitOne({ db, candidate, workspaceDir, now, nowIso, ...(input.keywordStore ? { keywordStore: input.keywordStore } : {}), ...(input.onDegradation ? { onDegradation: input.onDegradation } : {}), trustedWorkbuddyLive, ...(presetDetection ? { presetDetection } : {}) }));
    }
    return { ok: true, outcomes };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `governance_admission_failed:${detail}`, nextAction: 'inspect the workspace trajectory database and retry; committed candidates remain durable' };
  } finally {
    close();
  }
}


/** Public generic intake stays Codex + explicit WorkBuddy only. */
export function admitGovernanceSignals(input: AdmitGovernanceSignalsInput): AdmitGovernanceSignalsResult {
  return admitGovernanceSignalsInternal(input);
}

// ─── Pending Stage-2 review lifecycle (worker-facing) ───────────────────────

export interface PendingReviewResult {
  readonly ok: true;
  readonly disposition: 'admitted' | 'inbox_candidate' | 'resolved_none' | 'pending' | 'abandoned' | 'concurrent_loss' | 'not_pending';
  readonly logicalObservationKey: string;
  readonly canonicalPainId?: string;
  readonly taskId?: string;
  readonly attempts: number;
  readonly reason: string | null;
  /** SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1: what became of the cue feedback for a settled verdict. */
  readonly cueFeedback?: CueFeedbackNote;
}

export type PendingReviewCallResult = PendingReviewResult | Degradation;

export interface ClaimPendingCandidatesInput {
  readonly workspaceDir: string;
  readonly limit?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type ClaimPendingCandidatesResult =
  | { ok: true; candidates: readonly PendingCorrectionCandidate[]; expired: number; revoked: number }
  | Degradation;


function pendingReviewMarkerRow(db: Database.Database, key: string): Record<string, unknown> | null {
  const row = db.prepare('SELECT * FROM governance_signal_admissions WHERE logical_observation_key = ?').get(key);
  return isRecord(row) ? row : null;
}

function parsePendingRow(row: Record<string, unknown>): { payloadText: string; payload: PendingReviewPayload; createdAt: string; hostKind: string; rolloutIdentity: string; rootSessionId: string } | null {
  const payloadText = rowField(row, 'task_payload_json');
  const createdAt = rowField(row, 'created_at');
  const hostKind = rowField(row, 'host_kind');
  const rolloutIdentity = rowField(row, 'rollout_identity');
  const rootSessionId = rowField(row, 'root_session_id');
  if (typeof payloadText !== 'string' || typeof createdAt !== 'string' || typeof hostKind !== 'string'
    || typeof rolloutIdentity !== 'string' || typeof rootSessionId !== 'string') return null;
  if (hostKind !== 'codex' && hostKind !== 'workbuddy') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return null;
  }
  const payload = parsePendingReviewPayload(parsed);
  if (payload === null) return null;
  return { payloadText, payload, createdAt, hostKind, rolloutIdentity, rootSessionId };
}

/**
 * Claim bounded pending candidates with an optimistic CAS on the exact payload
 * text. Rows whose claim is younger than PENDING_REVIEW_CLAIM_TTL_MS are
 * skipped (another worker is reviewing them); TTL-expired rows become
 * `abandoned(ttl_expired)` here, before any LLM work.
 *
 * PRI-1283 review round 2 (directive A4): every claim re-reads the LATEST
 * conversation-ingestion consent for the row's host. A host whose consent is
 * no longer granted never yields a claimable candidate — the pending row is
 * terminated as `abandoned('source_revoked')` right here (CAS on the exact
 * payload text; the D6 terminal field set drops trigger.text /
 * trigger.matchedTerms / hostTurnId / task_payload), so the revoked excerpt
 * can neither be claimed nor keep living in the payload. Revocation is the
 * linearization point: claims after it see the terminal row, and an
 * in-flight claim is fenced by `recordPendingCorrectionReview` /
 * `settlePendingCorrection` (both CAS on `decision='pending_llm_review'`).
 */
export function claimPendingCorrectionCandidates(input: ClaimPendingCandidatesInput): ClaimPendingCandidatesResult {
  return claimCorrectionRows(input);
}

/** A spare slot uses a measured original detection and ONLY the still-retained
 * native user event. No history-wide body scan, no duplicate ordinary queue,
 * no recomputation with a newer lexicon. The ordinary ingress gate and the
 * subsequent Stage-2 claim, verdict and settlement remain the sole authority. */
export function claimSpareCorrectionDiscovery(input: ClaimPendingCandidatesInput & { readonly host: 'codex' | 'workbuddy'; readonly reserved?: boolean }): ClaimPendingCandidatesResult {
  const empty = { ok: true as const, candidates: [], expired: 0, revoked: 0 };
  const {workspaceDir, host} = input;
  const now = input.now ?? new Date();
  const opened = openAdmissionStore(workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const {db, close} = opened;
  try {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('governance_cue_feedback') WHERE name='sample_consent_generation'").get()) return empty;
    const key = withCurrentConversationConsentGeneration(workspaceDir, [host], generation => {
      if (host === 'workbuddy') {
        const cfg = loadPdConfigForPlugin(workspaceDir);
        if (!cfg.ok || !isWorkbuddyLiveKeywordPainActive(computeFeatureFlagsFromConfig(cfg.effective).flags)) return null;
      }
      return db.transaction(() => {
        // Under continuous cue-hit load give an old discovery at most one
        // reserved slot per host per fifteen minutes. The admission marker is
        // the durable cadence (survives restart); no new scheduler or cursor.
        const interval = 15 * 60_000;
        const threshold = new Date(now.getTime() - interval).toISOString();
        if (input.reserved && db.prepare(`SELECT 1 FROM governance_signal_admissions a
          JOIN governance_cue_feedback f ON a.logical_observation_key=f.detection_key AND a.host_kind=f.host_kind
          WHERE f.domain=? AND f.target_id=? AND f.host_kind=? AND f.sample_consent_generation=? AND (
            (f.outcome IN ('tp','fp','miss','tn') AND f.updated_at>?)
            OR (a.decision='pending_llm_review' AND json_valid(a.task_payload_json)
              AND json_extract(a.task_payload_json,'$.review.lastAttemptAt')>?)
          ) LIMIT 1`)
          .get(CORRECTION_CUE_DOMAIN_ID,CORRECTION_CUE_TARGET_ID,host,generation,threshold,threshold)) return null;
        const row = db.prepare(`SELECT o.logical_key,o.rollout_identity,o.root_session_id,o.host_turn_id,o.observed_at,o.visible_text,o.native_trigger_key, prior.id AS pending_id
          FROM governance_cue_feedback f JOIN governance_observations o ON o.logical_key=f.detection_key AND o.host_kind=f.host_kind
          LEFT JOIN governance_signal_admissions prior ON prior.logical_observation_key=o.logical_key
          WHERE f.domain=? AND f.target_id=? AND f.host_kind=? AND f.recalled=0 AND f.outcome='unknown'
            AND f.sample_consent_generation=? AND f.created_at<=? AND f.created_at>=? AND o.observed_at>=? AND o.observed_at<=?
            AND o.kind='user_turn' AND o.completeness='complete' AND o.retention_class IN ('operational','promoted')
            AND o.visible_text IS NOT NULL AND o.source_order IS NOT NULL
            AND (o.host_kind='codex' OR (o.native_trigger_key IS NOT NULL AND
              (SELECT COUNT(*) FROM governance_observations n WHERE n.host_kind=o.host_kind AND n.kind='user_turn'
                AND n.native_trigger_key=o.native_trigger_key AND n.retention_class IN ('operational','promoted'))=1))
            AND (prior.id IS NULL OR (prior.decision='pending_llm_review' AND json_valid(prior.task_payload_json)
              AND json_extract(prior.task_payload_json,'$.trigger.discovery')=1
              AND COALESCE(json_extract(prior.task_payload_json,'$.review.claimedAt'),'')<=?
              AND COALESCE(json_extract(prior.task_payload_json,'$.review.contextDeferral.nextRetryAt'),'')<=?))
            AND NOT EXISTS (SELECT 1 FROM governance_signal_admissions a WHERE o.native_trigger_key IS NOT NULL
              AND a.native_trigger_key=o.native_trigger_key AND a.logical_observation_key!=o.logical_key)
          ORDER BY f.created_at ASC,f.contribution_key ASC LIMIT 1`)
          .get(CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID, host, generation, input.reserved ? threshold : now.toISOString(), new Date(now.getTime()-PENDING_CANDIDATE_TTL_MS).toISOString(),
            new Date(now.getTime()-PENDING_CANDIDATE_TTL_MS).toISOString(), now.toISOString(),
            new Date(now.getTime()-PENDING_REVIEW_CLAIM_TTL_MS).toISOString(),now.toISOString()) as {
              logical_key:string; rollout_identity:string; root_session_id:string; host_turn_id:string;
              observed_at:string; visible_text:string; native_trigger_key:string|null; pending_id:number|null
            } | undefined;
        if (!row) return null;
        if (row.pending_id !== null) return row.logical_key;
        const outcome = admitCorrection({ db, workspaceDir, now, nowIso: now.toISOString(), sampledZeroHit: true,
          candidate: {kind:'user_correction',hostKind:host,logicalObservationKey:row.logical_key,rolloutIdentity:row.rollout_identity,
            rootSessionId:row.root_session_id,hostTurnId:row.host_turn_id,observedAt:row.observed_at,text:row.visible_text,
            ...(row.native_trigger_key !== null ? {nativeTriggerKey:row.native_trigger_key} : {})} });
        return 'disposition' in outcome && outcome.disposition === 'pending_llm_review' ? row.logical_key : null;
      }).immediate();
    });
    return key === null ? empty : claimCorrectionRows({...input,limit:1},key);
  } catch (error) {
    return { ok:false, reason:'discovery_scan_failed', nextAction:'Inspect the sampled detection and canonical retained observation. No classifier verdict was inferred.' };
  } finally {close();}
}

/** Before each use of persisted discovery text, require its ORIGINAL grant and
 * surviving canonical source. A revoke/regrant is not historical consent. */
function sampledSourceStillCurrent(db: Database.Database, workspaceDir:string, key:string, parsed: NonNullable<ReturnType<typeof parsePendingRow>>): boolean {
  if (parsed.payload.trigger.discovery !== true) return true;
  const host = parsed.hostKind === 'workbuddy' ? 'workbuddy' : 'codex';
  if (host === 'workbuddy') {
    const cfg = loadPdConfigForPlugin(workspaceDir);
    if (!cfg.ok || !isWorkbuddyLiveKeywordPainActive(computeFeatureFlagsFromConfig(cfg.effective).flags)) return false;
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('governance_cue_feedback') WHERE name='sample_consent_generation'").get()) return false;
  return withCurrentConversationConsentGeneration(workspaceDir, [host], generation => Boolean(db.prepare(`SELECT 1 FROM governance_cue_feedback f
    JOIN governance_observations o ON o.logical_key=f.detection_key AND o.host_kind=f.host_kind
    WHERE f.domain=? AND f.target_id=? AND f.host_kind=? AND f.detection_key=? AND f.recalled=0 AND f.sample_consent_generation=?
    AND o.rollout_identity=? AND o.root_session_id=? AND o.host_turn_id=? AND o.kind='user_turn' AND o.completeness='complete'
    AND o.retention_class IN ('operational','promoted') AND o.visible_text IS NOT NULL`)
    .get(CORRECTION_CUE_DOMAIN_ID,CORRECTION_CUE_TARGET_ID,host,key,generation,parsed.rolloutIdentity,parsed.rootSessionId,parsed.payload.trigger.hostTurnId))) === true;
}

function claimCorrectionRows(input: ClaimPendingCandidatesInput, onlyKey?: string): ClaimPendingCandidatesResult {
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const limit = Math.min(Math.max(input.limit ?? 2, 1), 8);
  const candidates: PendingCorrectionCandidate[] = [];
  let expired = 0;
  let revoked = 0;
  try {
    // Scan beyond the bare claim limit so rows waiting out their context
    // retry backoff (`nextRetryAt > now`) cannot starve the next eligible
    // candidate; the scan stays bounded.
    const rows = onlyKey !== undefined
      ? db.prepare("SELECT * FROM governance_signal_admissions WHERE logical_observation_key=? AND decision='pending_llm_review'").all(onlyKey)
      : db.prepare(`SELECT * FROM governance_signal_admissions
      WHERE decision = 'pending_llm_review' ORDER BY id LIMIT ?`).all(Math.min(200, limit * 20));
    for (const row of rows) {
      if (candidates.length >= limit) break;
      if (!isRecord(row)) continue;
      const key = rowField(row, 'logical_observation_key');
      if (typeof key !== 'string') continue;
      const parsed = parsePendingRow(row);
      if (parsed === null) {
        // Corrupt pending payload: fail loud into a terminal row so it cannot
        // poison every future batch (rc-3), with no Pain and no task.
        db.prepare(`UPDATE governance_signal_admissions
          SET decision = 'abandoned', reason = ?, task_payload_json = ?, updated_at = ?
          WHERE logical_observation_key = ? AND decision = 'pending_llm_review'`)
          .run('invalid_pending_payload', pendingTerminalPayload({ decision: 'abandoned', reason: 'invalid_pending_payload', attempts: 0, confidence: null, nowIso }), nowIso, key);
        expired += 1;
        continue;
      }
      // Directive A4: latest-consent re-validation at claim time. The row's
      // own host attribution (host_kind column) is the authority — never the
      // caller's assumption. The three ledger states mirror the R3 sweep
      // EXACTLY (one authorization judgment, directive B2):
      //   - a RECORDED non-granted decision (revoked/pending/failed) is a
      //     revocation: the pending row is TERMINATED here (CAS on the exact
      //     payload) instead of yielding a candidate whose text would flow
      //     into a model call;
      //   - a MISSING record is NOT a revocation (the sweep skips it too) —
      //     the lifecycle proceeds; pending rows on ledger-less workspaces
      //     are historical admission-chain output, not revoked material;
      //   - an UNREADABLE ledger fails closed: no claim, no termination.
      const consentRead = readConversationIngestionConsent(path.resolve(input.workspaceDir), parsed.hostKind === 'workbuddy' ? 'workbuddy' : 'codex');
      if (!consentRead.ok) {
        return { ok: false, reason: `pending_claim_consent_unreadable:${consentRead.reason}`, nextAction: `${consentRead.nextAction} — pending rows stay durable and unclaimed until the ledger is readable.` };
      }
      if (consentRead.record !== null && consentRead.record.decision !== 'granted') {
        const { changes } = db.prepare(`UPDATE governance_signal_admissions
          SET decision = 'abandoned', reason = 'source_revoked', task_payload_json = ?, updated_at = ?
          WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
          .run(pendingTerminalPayload({ decision: 'abandoned', reason: 'source_revoked', attempts: parsed.payload.review.attempts, confidence: null, nowIso }), nowIso, key, parsed.payloadText);
        if (changes === 1) revoked += 1;
        continue;
      }
      const ageMs = Date.parse(parsed.createdAt);
      if (!Number.isFinite(ageMs) || now.getTime() - ageMs >= PENDING_CANDIDATE_TTL_MS) {
        db.prepare(`UPDATE governance_signal_admissions
          SET decision = 'abandoned', reason = ?, task_payload_json = ?, updated_at = ?
          WHERE logical_observation_key = ? AND decision = 'pending_llm_review'`)
          .run('ttl_expired', pendingTerminalPayload({ decision: 'abandoned', reason: 'ttl_expired', attempts: parsed.payload.review.attempts, confidence: null, nowIso }), nowIso, key);
        expired += 1;
        continue;
      }
      const { claimedAt, contextDeferral } = parsed.payload.review;
      const hasReviewResult = parsed.payload.review.reviewResult !== undefined;
      if (!hasReviewResult && contextDeferral !== undefined) {
        const nextRetryMs = Date.parse(contextDeferral.nextRetryAt);
        if (Number.isFinite(nextRetryMs) && nextRetryMs > now.getTime()) continue;
      }
      if (!hasReviewResult && typeof claimedAt === 'string') {
        const claimedMs = Date.parse(claimedAt);
        if (Number.isFinite(claimedMs) && now.getTime() - claimedMs < PENDING_REVIEW_CLAIM_TTL_MS) continue;
      }
      let claimToken: string | null = null;
      if (!hasReviewResult) {
        // `claimedAt` is the TTL clock; the random token is the fencing identity.
        claimToken = randomUUID();
        const nextPayload: PendingReviewPayload = { ...parsed.payload, review: { ...parsed.payload.review, claimedAt: nowIso, claimToken } };
        const {changes} = db.prepare(`UPDATE governance_signal_admissions SET task_payload_json = ?, updated_at = ?
          WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
          .run(JSON.stringify(nextPayload), nowIso, key, parsed.payloadText);
        if (changes !== 1) continue; // another worker won the claim
      }
      candidates.push({
        logicalObservationKey: key,
        hostKind: parsed.hostKind === 'workbuddy' ? 'workbuddy' : 'codex',
        rolloutIdentity: parsed.rolloutIdentity,
        rootSessionId: parsed.rootSessionId,
        hostTurnId: parsed.payload.trigger.hostTurnId,
        text: parsed.payload.trigger.text,
        ...(parsed.payload.trigger.discovery === true ? { discovery:true } : {}),
        matchedTerms: parsed.payload.trigger.matchedTerms,
        attempts: parsed.payload.review.attempts,
        claimedAt: hasReviewResult ? null : nowIso,
        claimToken,
        reviewResult: parsed.payload.review.reviewResult ?? null,
        ...(contextDeferral !== undefined ? { contextDeferral } : {}),
        createdAt: parsed.createdAt,
      });
    }
    return { ok: true, candidates, expired, revoked };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `pending_claim_failed:${detail}`, nextAction: 'inspect the workspace trajectory database; pending rows remain durable' };
  } finally {
    close();
  }
}

// ─── Pre-classification claim verification (directive A5) ───────────────────

export interface VerifyPendingClaimInput {
  readonly workspaceDir: string;
  readonly logicalObservationKey: string;
  /** The fencing token this worker received from the claim. */
  readonly claimToken: string;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type VerifyPendingClaimResult =
  | { ok: true; allowed: true }
  | { ok: true; allowed: false; reason: 'source_revoked' | 'consent_not_granted' | 'claim_not_owned' | 'not_pending' | 'payload_invalid' }
  | Degradation;

/**
 * PRI-1283 review round 2 (directive A5): the LAST authorization gate before
 * `classifier(candidate.text, …)` starts a model request. Verifies, in one
 * fresh read, that (a) the row is STILL `pending_llm_review`, (b) this
 * worker's fencing token still owns the claim, and (c) the row's host still
 * has granted consent. This is the revocation linearization boundary for NEW
 * model requests: after a revocation completes (ledger decision or sweep
 * termination), no fresh classifier call may start on the old source's text.
 * A request already in flight cannot be recalled — its RESULT is fenced
 * instead by `recordPendingCorrectionReview` (decision + claimToken CAS).
 */
export function verifyPendingClaimForClassification(input: VerifyPendingClaimInput): VerifyPendingClaimResult {
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const row = pendingReviewMarkerRow(db, input.logicalObservationKey);
    if (row === null || rowField(row, 'decision') !== 'pending_llm_review') {
      return { ok: true, allowed: false, reason: 'not_pending' };
    }
    const parsed = parsePendingRow(row);
    if (parsed === null) return { ok: true, allowed: false, reason: 'payload_invalid' };
    const currentClaimToken = parsed.payload.review.claimToken;
    if (currentClaimToken === undefined || currentClaimToken !== input.claimToken) {
      return { ok: true, allowed: false, reason: 'claim_not_owned' };
    }
    // Same three-state ledger semantics as the claim path and the R3 sweep
    // (one authorization judgment): a RECORDED non-granted decision blocks
    // the model request; a MISSING record is not a revocation (the claim
    // path let it through, and so must the pre-classifier gate); an
    // UNREADABLE ledger fails closed.
    if (!sampledSourceStillCurrent(db, input.workspaceDir, input.logicalObservationKey, parsed)) return {ok:true, allowed:false, reason:'consent_not_granted'};
    const consentRead = readConversationIngestionConsent(path.resolve(input.workspaceDir), parsed.hostKind === 'workbuddy' ? 'workbuddy' : 'codex');
    if (!consentRead.ok) {
      return { ok: false, reason: `pending_claim_consent_unreadable:${consentRead.reason}`, nextAction: consentRead.nextAction };
    }
    if (consentRead.record !== null && consentRead.record.decision !== 'granted') {
      return { ok: true, allowed: false, reason: consentRead.record.decision === 'revoked' ? 'source_revoked' : 'consent_not_granted' };
    }
    return { ok: true, allowed: true };
  } finally {
    close();
  }
}

export interface ReleasePendingClaimInput {
  readonly workspaceDir: string;
  readonly logicalObservationKey: string;
  /** The fencing token returned by `claimPendingCorrectionCandidates`. */
  readonly claimToken: string;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type ReleasePendingClaimResult =
  | { ok: true; released: boolean; reason: 'released' | 'not_pending' | 'review_already_persisted' | 'claim_not_owned' | 'claim_changed' | 'claim_absent' }
  | Degradation;

/**
 * Release THIS worker's claim when no classification started (budget exhausted
 * or classifier unavailable), so the next cycle can re-claim immediately.
 *
 * Guard rails:
 * - only `pending_llm_review` rows;
 * - never when a durable reviewResult exists (that outcome must be consumed by
 *   settle, not thrown away);
 * - the persisted claim token must still be the one this worker took;
 * - CAS on the exact payload text, so a concurrent worker's state is untouched.
 */
export function releasePendingCorrectionClaim(input: ReleasePendingClaimInput): ReleasePendingClaimResult {
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  try {
    const row = pendingReviewMarkerRow(db, input.logicalObservationKey);
    if (row === null) return { ok: true, released: false, reason: 'not_pending' };
    if (rowField(row, 'decision') !== 'pending_llm_review') {
      return { ok: true, released: false, reason: 'not_pending' };
    }
    const parsed = parsePendingRow(row);
    if (parsed === null) return { ok: true, released: false, reason: 'claim_changed' };
    if (parsed.payload.review.reviewResult !== undefined) {
      return { ok: true, released: false, reason: 'review_already_persisted' };
    }
    const currentClaim = parsed.payload.review.claimToken;
    if (currentClaim === undefined) return { ok: true, released: false, reason: 'claim_absent' };
    if (currentClaim !== input.claimToken) return { ok: true, released: false, reason: 'claim_not_owned' };
    const { claimedAt: _consumedClaim, claimToken: _consumedToken, ...reviewWithoutClaim } = parsed.payload.review;
    void _consumedClaim;
    void _consumedToken;
    const nextPayload: PendingReviewPayload = { ...parsed.payload, review: reviewWithoutClaim };
    const { changes } = db.prepare(`UPDATE governance_signal_admissions SET task_payload_json = ?, updated_at = ?
      WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
      .run(JSON.stringify(nextPayload), new Date().toISOString(), input.logicalObservationKey, parsed.payloadText);
    if (changes !== 1) return { ok: true, released: false, reason: 'claim_changed' };
    return { ok: true, released: true, reason: 'released' };
  } finally {
    close();
  }
}

export interface DeferPendingContextInput {
  readonly workspaceDir: string;
  readonly logicalObservationKey: string;
  /** Fencing token from `claimPendingCorrectionCandidates`; required. */
  readonly claimToken: string;
  readonly reason: string;
  readonly nextRetryAt: string;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

export type DeferPendingContextResult =
  | {
    readonly ok: true;
    readonly disposition: 'deferred';
    readonly logicalObservationKey: string;
    readonly deferrals: number;
    readonly nextRetryAt: string;
    readonly reason: string;
  }
  | {
    readonly ok: true;
    readonly disposition: 'not_deferred';
    readonly logicalObservationKey: string;
    readonly reason: 'not_pending' | 'review_already_persisted' | 'claim_absent' | 'claim_not_owned' | 'claim_changed' | 'max_deferrals_exceeded';
  }
  | Degradation;

/**
 * Defer classification while host-owned conversation context is temporarily
 * unavailable. This is NOT a model attempt: `attempts` stays unchanged and the
 * claim is released so a later worker cycle can re-claim the row after
 * `nextRetryAt`. The CAS/fencing rules mirror `releasePendingCorrectionClaim`.
 */
export function deferPendingCorrectionForContext(input: DeferPendingContextInput): DeferPendingContextResult {
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  try {
    if (!Number.isFinite(Date.parse(input.nextRetryAt))) {
      return { ok: false, reason: 'context_deferral_invalid', nextAction: 'pass an ISO timestamp for nextRetryAt' };
    }
    const reason = input.reason.trim().slice(0, 64);
    if (reason.length === 0) {
      return { ok: false, reason: 'context_deferral_reason_missing', nextAction: 'pass a non-empty context-unavailable reason' };
    }
    const row = pendingReviewMarkerRow(db, input.logicalObservationKey);
    if (row === null || rowField(row, 'decision') !== 'pending_llm_review') {
      return { ok: true, disposition: 'not_deferred', logicalObservationKey: input.logicalObservationKey, reason: 'not_pending' };
    }
    const parsed = parsePendingRow(row);
    if (parsed === null) {
      return { ok: true, disposition: 'not_deferred', logicalObservationKey: input.logicalObservationKey, reason: 'claim_changed' };
    }
    if (parsed.payload.review.reviewResult !== undefined) {
      return { ok: true, disposition: 'not_deferred', logicalObservationKey: input.logicalObservationKey, reason: 'review_already_persisted' };
    }
    const currentClaim = parsed.payload.review.claimToken;
    if (currentClaim === undefined) {
      return { ok: true, disposition: 'not_deferred', logicalObservationKey: input.logicalObservationKey, reason: 'claim_absent' };
    }
    if (currentClaim !== input.claimToken) {
      return { ok: true, disposition: 'not_deferred', logicalObservationKey: input.logicalObservationKey, reason: 'claim_not_owned' };
    }
    const previous = parsed.payload.review.contextDeferral;
    const priorDeferrals = previous?.deferrals ?? 0;
    if (priorDeferrals >= 100) {
      return { ok: true, disposition: 'not_deferred', logicalObservationKey: input.logicalObservationKey, reason: 'max_deferrals_exceeded' };
    }
    const deferrals = priorDeferrals + 1;
    const contextDeferral: PendingContextDeferral = {
      deferrals,
      firstDeferredAt: previous?.firstDeferredAt ?? nowIso,
      lastDeferredAt: nowIso,
      lastReason: reason,
      nextRetryAt: input.nextRetryAt,
    };
    const { claimedAt: _consumedClaim, claimToken: _consumedToken, ...reviewWithoutClaim } = parsed.payload.review;
    void _consumedClaim;
    void _consumedToken;
    const nextPayload: PendingReviewPayload = {
      ...parsed.payload,
      review: { ...reviewWithoutClaim, contextDeferral },
    };
    const { changes } = db.prepare(`UPDATE governance_signal_admissions SET task_payload_json = ?, updated_at = ?
      WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
      .run(JSON.stringify(nextPayload), nowIso, input.logicalObservationKey, parsed.payloadText);
    if (changes !== 1) {
      return { ok: true, disposition: 'not_deferred', logicalObservationKey: input.logicalObservationKey, reason: 'claim_changed' };
    }
    return {
      ok: true,
      disposition: 'deferred',
      logicalObservationKey: input.logicalObservationKey,
      deferrals,
      nextRetryAt: input.nextRetryAt,
      reason,
    };
  } finally {
    close();
  }
}

export interface CompletePendingReviewInput {
  readonly workspaceDir: string;
  readonly logicalObservationKey: string;
  /** Fencing token from `claimPendingCorrectionCandidates`; required. */
  readonly claimToken: string;
  /** `null` = the classifier produced no usable verdict (timeout/exception). */
  readonly llmResult: LlmClassificationResult | null;
  /**
   * SPEC-PD-PAIN-DETECTION-UPGRADE-001 R1-2 (Gate 3): host-hydrated count of
   * prior assistant turns in this rollout (`null` = unknown, `0` = proven none).
   */
  readonly priorAssistantTurnCount?: number | null;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

/**
 * Durable Phase 1: persist the Stage-2 verdict + attempts into the pending
 * payload (CAS on the payload text). A crash after this commit loses no LLM
 * result; `settlePendingCorrection` finishes the transition without re-calling.
 */
export function recordPendingCorrectionReview(input: CompletePendingReviewInput): PendingReviewCallResult {
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  try {
    const row = pendingReviewMarkerRow(db, input.logicalObservationKey);
    if (row === null) return { ok: true, disposition: 'not_pending', logicalObservationKey: input.logicalObservationKey, attempts: 0, reason: 'marker_missing' };
    if (rowField(row, 'decision') !== 'pending_llm_review') {
      return { ok: true, disposition: 'not_pending', logicalObservationKey: input.logicalObservationKey, attempts: 0, reason: 'marker_not_pending' };
    }
    const parsed = parsePendingRow(row);
    if (parsed === null) {
      return { ok: false, reason: 'pending_payload_invalid', nextAction: 'inspect the pending marker payload; the row stays pending until repaired' };
    }
    // Fencing: if another worker re-claimed this row (our claim exceeded the
    // 10-minute TTL and was taken over), our verdict must NOT overwrite the
    // new owner's state. Compare the fencing token, not only the payload text.
    const currentClaimToken = parsed.payload.review.claimToken;
    if (currentClaimToken === undefined || currentClaimToken !== input.claimToken) {
      return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: parsed.payload.review.attempts, reason: 'claim_not_owned' };
    }
    if (!sampledSourceStillCurrent(db, input.workspaceDir, input.logicalObservationKey, parsed)) return {
      ok:true, disposition:'concurrent_loss', logicalObservationKey:input.logicalObservationKey, attempts:parsed.payload.review.attempts, reason:'discovery_source_no_longer_authorized'
    };
    const gate = evaluateStage2ConfidenceGate(
      input.llmResult,
      undefined,
      input.priorAssistantTurnCount !== undefined
        ? { priorAssistantTurnCount: input.priorAssistantTurnCount }
        : undefined,
    );
    const attempts = parsed.payload.review.attempts + 1;
    const reviewResult: Stage2ReviewRecord = { verdict: gate.verdict, confidence: gate.confidence, reason: gate.reason };
    // Keep any accumulated context-deferral budget: retries must share ONE
    // bounded wait per candidate (not restart 10 minutes after every attempt).
    const nextPayload: PendingReviewPayload = {
      ...parsed.payload,
      review: {
        ...parsed.payload.review,
        attempts,
        reviewResult,
        lastAttemptAt: nowIso,
        lastReason: gate.verdict,
        // Keep the SAME claim stamp/token so a parallel worker skips this row;
        // a crash after this commit is handled by the reviewResult-present path.
      },
    };
    const {changes} = db.prepare(`UPDATE governance_signal_admissions SET task_payload_json = ?, updated_at = ?
      WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
      .run(JSON.stringify(nextPayload), nowIso, input.logicalObservationKey, parsed.payloadText);
    if (changes !== 1) {
      return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: parsed.payload.review.attempts, reason: 'payload_changed' };
    }
    return {
      ok: true,
      disposition: 'pending',
      logicalObservationKey: input.logicalObservationKey,
      attempts,
      reason: gate.reason,
    };
  } finally {
    close();
  }
}

export interface SettlePendingReviewInput {
  readonly workspaceDir: string;
  readonly logicalObservationKey: string;
  /**
   * Fencing token when this worker recorded the verdict in the current cycle.
   * Omitted only for crash recovery of an ALREADY persisted reviewResult.
   */
  readonly claimToken?: string;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
}

/**
 * Durable Phase 2: apply the persisted verdict. Correction → admitted (CAS,
 * pain dedup, rate limit, marker swap); confident none → resolved_none;
 * low-confidence/error/empathy → pending until MAX_ATTEMPTS or TTL; rate
 * limiting rolls the transaction back and leaves the row pending without
 * consuming another attempt (no LLM happened here).
 */
export async function settlePendingCorrection(input: SettlePendingReviewInput): Promise<PendingReviewCallResult> {
  const workspaceDir = path.resolve(input.workspaceDir);
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) return opened;
  const { db, close } = opened;
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  try {
    const row = pendingReviewMarkerRow(db, input.logicalObservationKey);
    if (row === null) return { ok: true, disposition: 'not_pending', logicalObservationKey: input.logicalObservationKey, attempts: 0, reason: 'marker_missing' };
    const decision = rowField(row, 'decision');
    if (decision === 'admitted') {
      const canonicalPainId = rowField(row, 'canonical_pain_id');
      const taskId = rowField(row, 'diagnostician_task_id');
      return { ok: true, disposition: 'admitted', logicalObservationKey: input.logicalObservationKey, ...(typeof canonicalPainId === 'string' ? { canonicalPainId } : {}), ...(typeof taskId === 'string' ? { taskId } : {}), attempts: 0, reason: null };
    }
    if (decision !== 'pending_llm_review') {
      const reason = rowField(row, 'reason');
      return { ok: true, disposition: 'not_pending', logicalObservationKey: input.logicalObservationKey, attempts: 0, reason: typeof reason === 'string' ? reason : null };
    }
    const parsed = parsePendingRow(row);
    if (parsed === null) {
      return { ok: false, reason: 'pending_payload_invalid', nextAction: 'inspect the pending marker payload; the row stays pending until repaired' };
    }
    if (!sampledSourceStillCurrent(db, input.workspaceDir, input.logicalObservationKey, parsed)) return {
      ok:true, disposition:'concurrent_loss', logicalObservationKey:input.logicalObservationKey, attempts:parsed.payload.review.attempts, reason:'discovery_source_no_longer_authorized'
    };
    const { payload, payloadText, createdAt, rootSessionId, rolloutIdentity, hostKind } = parsed;
    // Fencing: a settlement that depends on this worker's claim must still hold
    // that claim. Omitted token = crash recovery of an already durable result,
    // which any successor may finish (reviewResult is the durable evidence).
    if (input.claimToken !== undefined) {
      const currentClaimToken = payload.review.claimToken;
      if (currentClaimToken === undefined || currentClaimToken !== input.claimToken) {
        return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'claim_not_owned' };
      }
    }
    const review = payload.review.reviewResult;
    if (review === undefined) {
      return { ok: true, disposition: 'pending', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'review_not_recorded' };
    }
    const ageMs = Date.parse(createdAt);
    const ttlExpired = Number.isFinite(ageMs) && now.getTime() - ageMs >= PENDING_CANDIDATE_TTL_MS;

    // TTL bounds EVERY pending verdict, including a late correction: a candidate
    // that sat past the window is no longer trustworthy evidence.
    if (ttlExpired) {
      const { changes } = db.prepare(`UPDATE governance_signal_admissions SET decision = 'abandoned', reason = ?, task_payload_json = ?, updated_at = ?
        WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
        .run('ttl_expired', pendingTerminalPayload({ decision: 'abandoned', reason: 'ttl_expired', attempts: payload.review.attempts, confidence: review.confidence, nowIso }), nowIso, input.logicalObservationKey, payloadText);
      if (changes !== 1) {
        return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'cas_lost' };
      }
      return { ok: true, disposition: 'abandoned', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'ttl_expired' };
    }

    if (review.verdict === 'inbox_candidate') {
      const capRow = db.prepare(`
        SELECT COUNT(*) AS n
        FROM governance_signal_admissions
        WHERE host_kind = ?
          AND root_session_id = ?
          AND signal_kind = 'user_correction'
          AND decision IN ('inbox_candidate', 'inbox_approving')
      `).get(hostKind, rootSessionId) as { n: number } | undefined;
      if ((capRow?.n ?? 0) >= 2) {
        const { changes } = db.prepare(`UPDATE governance_signal_admissions SET decision = 'abandoned', reason = ?, task_payload_json = ?, updated_at = ?
          WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
          .run('inbox_cap_reached', pendingTerminalPayload({ decision: 'abandoned', reason: 'inbox_cap_reached', attempts: payload.review.attempts, confidence: review.confidence, nowIso }), nowIso, input.logicalObservationKey, payloadText);
        if (changes !== 1) {
          return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'cas_lost' };
        }
        return { ok: true, disposition: 'abandoned', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'inbox_cap_reached' };
      }
      const inboxPayload = {
        ...payload,
        inbox: {
          signalKind: 'mid_confidence_correction',
          confidence: review.confidence,
          reason: review.reason.slice(0, MAX_REASON_BOUND),
          routedAt: nowIso,
        },
      };
      const { changes } = db.prepare(`UPDATE governance_signal_admissions SET decision = 'inbox_candidate', reason = ?, task_payload_json = ?, updated_at = ?
        WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
        .run(review.reason.slice(0, MAX_REASON_BOUND) || 'stage2_inbox_candidate', JSON.stringify(inboxPayload), nowIso, input.logicalObservationKey, payloadText);
      if (changes !== 1) {
        return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'cas_lost' };
      }
      return { ok: true, disposition: 'inbox_candidate', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: review.reason };
    }

    if (review.verdict !== 'correction' && review.verdict !== 'none') {
      if (payload.review.attempts >= STAGE2_MAX_ATTEMPTS) {
        const reason = review.verdict === 'pending_llm_error' ? 'llm_error' : 'low_confidence';
        const { changes } = db.prepare(`UPDATE governance_signal_admissions SET decision = 'abandoned', reason = ?, task_payload_json = ?, updated_at = ?
          WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
          .run(reason, pendingTerminalPayload({ decision: 'abandoned', reason, attempts: payload.review.attempts, confidence: review.confidence, nowIso }), nowIso, input.logicalObservationKey, payloadText);
        if (changes !== 1) {
          return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'cas_lost' };
        }
        return { ok: true, disposition: 'abandoned', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason };
      }
      // Retryable verdict: consume the review result and release the claim so
      // the next worker cycle re-claims and calls the LLM again. Both claim
      // properties must be ABSENT (claim logic tests `reviewResult !==
      // undefined` / `claimToken`), and the CAS must use the exact payload we
      // read (concurrent-settle guard).
      const { reviewResult: _consumedReview, claimedAt: _consumedClaim, claimToken: _consumedToken, ...retainedReview } = payload.review;
      void _consumedReview;
      void _consumedClaim;
      void _consumedToken;
      const nextPayload: PendingReviewPayload = {
        ...payload,
        review: { ...retainedReview, lastAttemptAt: nowIso, lastReason: review.verdict },
      };
      const { changes } = db.prepare(`UPDATE governance_signal_admissions SET task_payload_json = ?, updated_at = ?
        WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
        .run(JSON.stringify(nextPayload), nowIso, input.logicalObservationKey, payloadText);
      if (changes !== 1) {
        return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'cas_lost' };
      }
      return { ok: true, disposition: 'pending', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: review.verdict };
    }

    if (review.verdict === 'none') {
      const { changes } = db.prepare(`UPDATE governance_signal_admissions SET decision = 'resolved_none', reason = ?, task_payload_json = ?, updated_at = ?
        WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
        .run(review.reason.slice(0, MAX_REASON_BOUND) || 'stage2_none', pendingTerminalPayload({ decision: 'resolved_none', reason: review.reason, attempts: payload.review.attempts, confidence: review.confidence, nowIso }), nowIso, input.logicalObservationKey, payloadText);
      if (changes !== 1) {
        return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'cas_lost' };
      }
      return {
        ok: true,
        disposition: 'resolved_none',
        logicalObservationKey: input.logicalObservationKey,
        attempts: payload.review.attempts,
        reason: review.reason,
        cueFeedback: applyStage2Verdict({ workspaceDir, logicalObservationKey: input.logicalObservationKey, verdict: 'negative', nowIso }),
      };
    }

    // Correction → Pain Admission. The canonical id was derived pre-review from
    // host identity facts; recompute it here from the same facts so the two
    // stages cannot drift (rc-6).
    const candidate: GovernanceCorrectionCandidate = {
      kind: 'user_correction',
      hostKind: hostKind === 'workbuddy' ? 'workbuddy' : 'codex',
      logicalObservationKey: input.logicalObservationKey,
      rolloutIdentity,
      rootSessionId,
      hostTurnId: payload.trigger.hostTurnId,
      text: payload.trigger.text,
      observedAt: createdAt,
    };
    // rc-6: reuse the id derived BEFORE review (the persisted trigger text may
    // be sanitized/truncated, so re-deriving from it would change the hash).
    const painId = payload.pain_id;
    const reason = correctionReason(candidate, payload.trigger.matchedTerms);
    // v0.3.1 §1.2: the shared ingress decision precedes the admitted CAS.
    // P1 review round 3: re-derive evidence from trajectory.db instead of
    // trusting whatever the pending payload recorded. A pending candidate with
    // no real persisted observation (e.g. WorkBuddy automatic) cannot be
    // admitted — it settles as observation_only with zero Pain/quota.
    const ingressReason = ingressTerminalReason({
      hostKind: candidate.hostKind,
      logicalObservationKey: input.logicalObservationKey,
      rolloutIdentity,
      rootSessionId,
      hostTurnId: candidate.hostTurnId,
      painId,
      reason,
      evidence: correctionIngressEvidence({
        db,
        hostKind: candidate.hostKind,
        logicalObservationKey: input.logicalObservationKey,
        rolloutIdentity,
        rootSessionId,
        hostTurnId: candidate.hostTurnId,
        text: payload.trigger.text,
        workspaceDir,
      }),
    });
    if (ingressReason !== null) {
      const { changes } = db.prepare(`UPDATE governance_signal_admissions SET decision = 'abandoned', reason = ?, task_payload_json = ?, updated_at = ?
        WHERE logical_observation_key = ? AND decision = 'pending_llm_review' AND task_payload_json = ?`)
        .run(ingressReason, pendingTerminalPayload({ decision: 'abandoned', reason: ingressReason, attempts: payload.review.attempts, confidence: review.confidence, nowIso }), nowIso, input.logicalObservationKey, payloadText);
      if (changes !== 1) {
        return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'cas_lost' };
      }
      return { ok: true, disposition: 'abandoned', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: ingressReason };
    }
    let duplicate = false;
    try {
      db.transaction(() => {
        const {changes} = db.prepare(`UPDATE governance_signal_admissions
          SET decision = 'admitted', canonical_pain_id = ?, rule_version = ?, reason = ?, task_payload_json = ?, updated_at = ?
          WHERE logical_observation_key = ? AND decision = 'pending_llm_review'`)
          .run(painId, payload.review.ruleVersion, reason.slice(0, MAX_REASON_BOUND),
            JSON.stringify(payload.task_payload), nowIso, input.logicalObservationKey);
        if (changes !== 1) throw new PendingCasLost();
        if (db.prepare('SELECT 1 FROM pain_events WHERE canonical_pain_id = ?').get(painId) !== undefined) {
          duplicate = true;
          db.prepare('UPDATE pain_events SET host_kind = ? WHERE canonical_pain_id = ? AND host_kind IS NULL').run(candidate.hostKind, painId);
        } else {
          const ruleVersion = payload.review.ruleVersion ?? EXPLICIT_OWNER_STATEMENT_RULE_VERSION;
          if (!tryConsumeRateLimit({ db, rootSessionId: candidate.rootSessionId, ruleVersion, now })) throw new RateLimitedSignal();
          insertCorrectionPain({ db, candidate, workspaceDir, painId, reason, nowIso });
        }
      })();
    } catch (error) {
      if (error instanceof PendingCasLost) {
        return { ok: true, disposition: 'concurrent_loss', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'cas_lost' };
      }
      if (error instanceof RateLimitedSignal) {
        // Non-LLM failure: the row stays pending with its attempts unchanged
        // (the review result is already durable). TTL eventually bounds it.
        return { ok: true, disposition: 'pending', logicalObservationKey: input.logicalObservationKey, attempts: payload.review.attempts, reason: 'rate_limited' };
      }
      throw error;
    }
    // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1: the verdict is durable — apply it to the
    // recorded detection before anything else can fail. Additive: never blocks admission.
    const cueFeedback = applyStage2Verdict({ workspaceDir, logicalObservationKey: input.logicalObservationKey, verdict: 'positive', nowIso });
    const ensured = await ensureGovernanceDiagnosticianTask({
      workspaceDir,
      logicalObservationKey: input.logicalObservationKey,
      canonicalPainId: painId,
      ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
    });
    return {
      ok: true,
      disposition: 'admitted',
      logicalObservationKey: input.logicalObservationKey,
      canonicalPainId: painId,
      attempts: payload.review.attempts,
      reason: duplicate ? 'duplicate_pain' : reason,
      cueFeedback,
      ...(ensured.ok ? { taskId: ensured.taskId } : {}),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ok: false, reason: `pending_settle_failed:${detail}`, nextAction: 'inspect the workspace trajectory database; admitted rows are durably recoverable via reconcile' };
  } finally {
    close();
  }
}


/** P0: a four-term projection of existing canonical high-precision correction seeds. */
const WORKBUDDY_AUTO_TERMS = new Set(['这是错的', '不要自作主张', '不应该这么做', '又搞错']);
const WORKBUDDY_MAX_PROMPT_BYTES = 16 * 1024;
function workbuddyP0KeywordStore(): UnifiedKeywordStore {
  const seed = buildSharedSeedKeywordStore();
  const terms: UnifiedKeywordStore['terms'] = {};
  for (const [term, def] of Object.entries(seed.terms)) {
    // The shared seed store only contains correction phrases (the empathy
    // keyword store was retired with GFI-COMPLETE-REMOVAL-001), so the term
    // membership + high precision is the whole filter.
    if (WORKBUDDY_AUTO_TERMS.has(term) && def.precision === 'high') {
      terms[term] = def;
    }
  }
  return { version: seed.version, terms };
}


/**
 * Pure check: no DB, no classifier, no historical transcript. The optional
 * store parameter is how the shared live vocabulary enters (AUDIT-P3-01);
 * omitted, the check keeps the P0 four-term projection (backward compatible).
 */
export type WorkbuddyCorrectionCandidateKind = 'ambiguous' | 'none';

/**
 * 共享 WorkBuddy Stage-1 评估。§6.2.2 切换：内联 `strong` 准入已消失——每个
 * 命中都是 `ambiguous` 候选，交给 worker 的有界 Stage-2 步骤（hook 内零 LLM）；
 * `none` 什么都不写。位置安全：引号保护仍在共享匹配器里；第三人称/否定/假设
 * 语法特判已移除（这些语境现在由裁判、而非匹配器判定）。
 */
/** The pre-check verdict derived from ONE detection output (shared with the trusted live entry). */
function workbuddyCandidateKindOf(output: SignalCollectorOutput): {
  kind: WorkbuddyCorrectionCandidateKind;
  reason: 'matched' | 'not_a_signal' | 'prompt_too_large';
} {
  // §6.2.2 切换：Stage-1 不再产生直达 STRONG；每个命中都是歧义候选。
  if (output.matchedPrecision === 'ambiguous' && output.matchedTerms.length > 0) {
    return { kind: 'ambiguous', reason: 'matched' };
  }
  return { kind: 'none', reason: 'not_a_signal' };
}

export function assessWorkbuddyCorrectionCandidate(
  text: string,
  sessionId: string,
  store?: UnifiedKeywordStore,
): {
  kind: WorkbuddyCorrectionCandidateKind;
  reason: 'matched' | 'not_a_signal' | 'prompt_too_large';
} {
  if (Buffer.byteLength(text, 'utf8') > WORKBUDDY_MAX_PROMPT_BYTES) {
    return { kind: 'none', reason: 'prompt_too_large' };
  }
  const resolved = store ?? workbuddyP0KeywordStore();
  const out = collectSync(text, sessionId, resolved, SYNC_DETECTION_CONFIG, new Date().toISOString());
  return workbuddyCandidateKindOf(out);
}

// ─── §5.1.1 recoverable wait: native identity resolution ────────────────────

type CanonicalResolution =
  | { ok: true; candidate: GovernanceCorrectionCandidate | null; ambiguous: boolean }
  | Degradation;

/**
 * Map a native trigger identity to the ONE durable user-turn observation the
 * host recorded for it. Returns `candidate: null` while nothing is committed
 * yet (keep waiting) and `ambiguous: true` when more than one record claims
 * the trigger (two records, one live event — the caller must refuse to map).
 * Text, adjacency and timestamps never take part: only the trigger column.
 */
function resolveCanonicalCandidate(input: {
  workspaceDir: string;
  nativeTriggerKey: string;
  databaseFactory?: ObservationDatabaseFactory;
}): CanonicalResolution {
  const found = findGovernanceObservationsByNativeTrigger({
    workspaceDir: input.workspaceDir,
    hostKind: 'workbuddy',
    nativeTriggerKey: input.nativeTriggerKey,
    ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
  });
  if (!found.ok) return found;
  if (found.matches.length > 1) return { ok: true, candidate: null, ambiguous: true };
  const [match] = found.matches;
  if (match === undefined) return { ok: true, candidate: null, ambiguous: false };
  if (match.completeness !== 'complete' || match.visibleText === null) {
    // The record is committed in its final shape without a provable Owner
    // utterance: nothing later can enrich it (replay is a duplicate).
    return { ok: true, candidate: null, ambiguous: false };
  }
  return {
    ok: true,
    ambiguous: false,
    candidate: {
      kind: 'user_correction',
      hostKind: 'workbuddy',
      logicalObservationKey: match.logicalKey,
      rolloutIdentity: match.rolloutIdentity,
      rootSessionId: match.rootSessionId,
      hostTurnId: match.hostTurnId,
      text: match.visibleText,
      observedAt: match.observedAt,
      nativeTriggerKey: input.nativeTriggerKey,
      // The user record proves the identity, not the corrected behaviour: the
      // ordinary admission path must still be able to WAIT for that evidence.
      awaitEvidence: true,
    },
  };
}

/**
 * Whether WorkBuddy's live keyword Pain path is ACTIVE under resolved flags —
 * the ONE predicate both the hook's pre-check and the admission gate read
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 M1 实际开关: the two sides may
 * not drift apart in polarity; before this, the pre-check ran on
 * `!== false` while admission required `=== true`, so an unresolved flag
 * would run detection the gate then refuses).
 */
export function isWorkbuddyLiveKeywordPainActive(flags: Record<string, { enabled: boolean } | undefined>): boolean {
  return flags['host.workbuddy']?.enabled === true && flags.workbuddy_live_keyword_pain?.enabled === true;
}

/**
 * Narrow native event gateway: validate true current user origin and flags.
 * The ordinary generic admission API cannot bypass this WorkBuddy gate.
 */
export function admitTrustedWorkbuddyLiveCorrection(input: {
  workspaceDir: string;
  rawEvent: unknown;
  now?: Date;
  databaseFactory?: ObservationDatabaseFactory;
}): AdmitGovernanceSignalsResult {
  const raw = input.rawEvent;
  if (!isRecord(raw) || own(raw, 'hook_event_name') !== 'UserPromptSubmit' ||
      own(raw, 'is_internal_continuation') !== false) {
    return { ok: false, reason: 'native_current_user_unverified', nextAction: 'Require a real current WorkBuddy UserPromptSubmit event.' };
  }
  const sessionId = own(raw, 'session_id');
  const generationId = own(raw, 'generation_id');
  const prompt = own(raw, 'prompt');
  if (typeof sessionId !== 'string' || !sessionId.trim() ||
      typeof generationId !== 'string' || !generationId.trim() ||
      typeof prompt !== 'string') {
    return { ok: false, reason: 'native_identity_invalid', nextAction: 'Require nonblank native session_id/generation_id and prompt.' };
  }
  const config = loadPdConfigForPlugin(input.workspaceDir);
  if (!config.ok) return { ok: false, reason: 'workbuddy_config_invalid', nextAction: 'Repair WorkBuddy governance workspace config.' };
  const {flags} = computeFeatureFlagsFromConfig(config.effective);
  if (!isWorkbuddyLiveKeywordPainActive(flags)) {
    return { ok: false, reason: 'workbuddy_auto_disabled', nextAction: 'Explicitly enable both WorkBuddy host and live keyword Pain.' };
  }
  if (prompt.trimStart().startsWith('PD记录痛苦')) {
    return { ok: false, reason: 'explicit_owner_statement_reserved', nextAction: 'Use original Owner intake; no keyword fallback.' };
  }
  // AUDIT-P3-01: 预检与准入共用同一份共享 live 词库（单一真理源）——预检命中
  // 词与 admitOne 的检测判定不会漂移。自动 Pain 仍只允许 high 精度 correction
  // 词（两道门各自强制），无 LLM、无 transcript 读取。
  if (Buffer.byteLength(prompt, 'utf8') > WORKBUDDY_MAX_PROMPT_BYTES) {
    return { ok: true, outcomes: [] };
  }
  // §6.1: ONE detection serves both the pre-check and the admission. The trusted
  // entry computes it after validating the native event, so a host payload can
  // never report its own hits, scores or revisions, and a lexicon refresh between
  // the two steps cannot re-judge the same input.
  const sharedStore = resolveSharedCorrectionKeywordStoreForDetection(input.workspaceDir);
  const now = input.now ?? new Date();
  const detection = evaluateCorrectionSignal({
    workspaceDir: input.workspaceDir,
    text: prompt,
    sessionId,
    detectedAt: now.toISOString(),
    store: sharedStore,
  });
  const assessment = workbuddyCandidateKindOf(detection.output);
  if (assessment.kind === 'none') {
    return { ok: true, outcomes: [] };
  }
  // WB-1: the live identity is the NATIVE TRIGGER reference. When the host's
  // transcript already carries the user record for this very trigger, the
  // correction reuses that durable observation identity directly; otherwise it
  // waits (§5.1.1) until the Stop/worker ingestion proves the mapping.
  const nativeTriggerKey = buildWorkbuddyNativeTriggerKey(sessionId, generationId);
  // WB-1: the canonical lookup reads a STORED conversation body, so it is
  // authorized by the same three-state judgment as the claim path and the
  // wait resume (one authorization judgment). An UNREADABLE ledger or a
  // RECORDED non-granted decision reads nothing: the correction keeps its
  // recoverable wait — the trigger key only, no text — for a later
  // consent-checked pass. A MISSING record is not a revocation.
  const consentRead = readConversationIngestionConsent(path.resolve(input.workspaceDir), 'workbuddy');
  const mayReadHistory = consentRead.ok && (consentRead.record === null || consentRead.record.decision === 'granted');
  const direct: CanonicalResolution = mayReadHistory
    ? resolveCanonicalCandidate({
      workspaceDir: input.workspaceDir,
      nativeTriggerKey,
      ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
    })
    : { ok: true, candidate: null, ambiguous: false };
  if (!direct.ok) return direct;
  const nativeIdentity = JSON.stringify(['workbuddy', sessionId, generationId]);
  if (direct.candidate !== null) {
    return admitGovernanceSignalsInternal({
      workspaceDir: input.workspaceDir,
      candidates: [direct.candidate],
      keywordStore: sharedStore,
      ...(input.now ? { now: input.now } : {}),
      ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
    }, true, detection);
  }
  return admitGovernanceSignalsInternal({
    workspaceDir: input.workspaceDir,
    candidates: [{
      kind: 'user_correction',
      hostKind: 'workbuddy',
      logicalObservationKey: nativeIdentity + '|user',
      rolloutIdentity: JSON.stringify(['workbuddy', sessionId]),
      rootSessionId: sessionId,
      hostTurnId: nativeIdentity,
      text: prompt,
      observedAt: now.toISOString(),
      nativeTriggerKey,
      awaitEvidence: true,
    }],
    keywordStore: sharedStore,
    ...(input.now ? { now: input.now } : {}),
    ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}),
  }, true, detection);
}

function waitTerminalPayload(args: { reason: string; row: Record<string, unknown>; nowIso: string; missing: string }): string {
  return JSON.stringify({
    decision: 'abandoned',
    reason: args.reason,
    confidence: null,
    attempts: 0,
    settledAt: args.nowIso,
    wait: {
      firstObservedAt: rowField(args.row, 'wait_first_observed_at') ?? null,
      attempts: rowField(args.row, 'wait_attempts') ?? 0,
      lastCheckedAt: args.nowIso,
      missing: args.missing,
    },
  });
}

/** A concurrent resolver converted or terminated the wait first (the scan reports it). */
class WaitCasLost extends Error {
  constructor() {
    super('awaiting_marker_cas_lost');
    this.name = 'WaitCasLost';
  }
}

export interface ResumeAwaitingEvidenceInput {
  readonly workspaceDir: string;
  /**
   * Only this host's waits are examined. Evidence waits exist for WorkBuddy
   * alone: the live→transcript identity bridge and the consent re-validation
   * below are WorkBuddy's, so no other host can be named here.
   */
  readonly hostKind: 'workbuddy';
  /** Stop-hook fast path: only waits whose trigger belongs to one native session prefix. */
  readonly nativeTriggerPrefix?: string;
  /**
   * The caller has JUST committed observations for this host (the worker's
   * catch-up ingested records): treat it as event arrival — every wait is
   * examined now, regardless of the periodic re-check backoff.
   */
  readonly evidenceArrived?: boolean;
  readonly limit?: number;
  readonly now?: Date;
  readonly databaseFactory?: ObservationDatabaseFactory;
  readonly keywordStore?: UnifiedKeywordStore;
  readonly onDegradation?: (code: string, message: string) => void;
}

export interface ResumeAwaitingEvidenceResult {
  readonly ok: boolean;
  readonly examined: number;
  /** Waits whose evidence landed and now continue as ordinary pending candidates. */
  readonly converted: number;
  readonly expired: number;
  /** Waits that terminated for a recorded reason (ambiguous, revoked, refused, unusable). */
  readonly terminated: number;
  readonly stillWaiting: number;
  readonly reasons: Readonly<Record<string, number>>;
  /**
   * The admission store could not be opened (no trajectory database, or a
   * schema this runtime refuses). Nothing can be waiting there, so the result
   * is a successful no-op — the store condition itself is reported by the
   * paths that own it (live admission, worker liveness), never doubled here.
   */
  readonly unavailable?: string;
  readonly reason?: string;
  readonly nextAction?: string;
}

type ResumeAccumulator = { -readonly [K in keyof ResumeAwaitingEvidenceResult]: ResumeAwaitingEvidenceResult[K] };

/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1 — re-evaluate waits whose
 * behaviour evidence may have landed.
 *
 * For each due `awaiting_evidence` marker: re-read the durable observation by
 * NATIVE TRIGGER identity (never text), and when exactly one usable record
 * maps, convert the SAME row in place onto the canonical observation identity
 * and run the ordinary admission path (ingress → Stage-2 pending). Zero
 * matches keeps waiting; several matches, a revoked source, an unusable
 * record or the deadline terminates the wait with a recorded reason. Already
 * terminal rows (abandoned / resolved_none / dismissed / revoked) are never
 * reopened — the scan only reads `awaiting_evidence` (ERR-230: the transition
 * is a conditional write out of the waiting state only).
 */
export function resumeAwaitingEvidenceAdmissions(input: ResumeAwaitingEvidenceInput): ResumeAwaitingEvidenceResult {
  const empty = (): ResumeAwaitingEvidenceResult => ({ ok: true, examined: 0, converted: 0, expired: 0, terminated: 0, stillWaiting: 0, reasons: {} });
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  // A workspace without a trajectory database holds nothing that waits: a
  // no-op for this wake-up (reported through `unavailable`). A store that
  // exists but cannot be opened is a failure of THIS scan — waits may be due
  // right now — and is reported as one, never as "nothing is waiting".
  if (!('db' in opened)) {
    return isTrajectoryDbMissing(opened)
      ? { ...empty(), unavailable: opened.reason }
      : { ...empty(), ok: false, reason: opened.reason, nextAction: opened.nextAction };
  }
  const { db, close } = opened;
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const workspaceDir = path.resolve(input.workspaceDir);
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  const reasonCounts: Record<string, number> = {};
  const result: ResumeAccumulator = { ok: true, examined: 0, converted: 0, expired: 0, terminated: 0, stillWaiting: 0, reasons: reasonCounts };
  const countReason = (reason: string): void => { reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1; };
  const keywordStore = input.keywordStore ?? resolveSharedCorrectionKeywordStoreForDetection(workspaceDir);
  let activeCues: ReturnType<typeof activeWaitingCueIndex> | undefined;
  try {
    const rows = input.nativeTriggerPrefix === undefined
      ? db.prepare(`SELECT * FROM governance_signal_admissions WHERE decision = 'awaiting_evidence' AND host_kind = ? ORDER BY wait_next_check_at, id LIMIT ?`).all(input.hostKind, limit * 4)
      : db.prepare(`SELECT * FROM governance_signal_admissions WHERE decision = 'awaiting_evidence' AND host_kind = ? AND native_trigger_key LIKE ? ESCAPE '\\' ORDER BY wait_next_check_at, id LIMIT ?`).all(input.hostKind, `${input.nativeTriggerPrefix.replace(/[\\%_]/g, '\\$&')}%`, limit * 4);
    // Nothing waits: a no-op for every caller, whatever else the store lacks.
    if (rows.length === 0) return result;
    if (!hasProductionPainSchema(db)) {
      return { ...result, ok: false, reason: 'trajectory_schema_invalid', nextAction: 'run the supported PD workspace migration before enabling conversation ingestion' };
    }
    for (const raw of rows) {
      if (!isRecord(raw)) continue;
      const key = rowField(raw, 'logical_observation_key');
      const nativeTriggerKey = rowField(raw, 'native_trigger_key');
      if (typeof key !== 'string' || typeof nativeTriggerKey !== 'string') continue;
      if (result.examined >= limit) break;
      const nextCheck = Date.parse(String(rowField(raw, 'wait_next_check_at') ?? ''));
      const deadline = Date.parse(String(rowField(raw, 'wait_deadline_at') ?? ''));
      // Event arrival goes first (§5.1.1): the session-scoped Stop-hook wake-up
      // and a catch-up that just ingested records examine their waits
      // regardless of the re-check backoff. Only the worker's idle general
      // scan is bounded by `wait_next_check_at`.
      const due = input.nativeTriggerPrefix !== undefined || input.evidenceArrived === true || !Number.isFinite(nextCheck) || nextCheck <= now.getTime();
      const expired = Number.isFinite(deadline) && deadline <= now.getTime();
      if (!due && !expired) continue;
      result.examined += 1;
      const attempts = typeof rowField(raw, 'wait_attempts') === 'number' ? (rowField(raw, 'wait_attempts') as number) : 0;
      const terminate = (reason: string, missing: string, bucket: 'expired' | 'terminated' = 'terminated'): void => {
        db.prepare(`UPDATE governance_signal_admissions SET decision = 'abandoned', reason = ?, task_payload_json = ?, wait_attempts = ?, wait_next_check_at = NULL, updated_at = ?
          WHERE logical_observation_key = ? AND decision = 'awaiting_evidence'`)
          .run(reason, waitTerminalPayload({ reason, row: raw, nowIso, missing }), attempts + 1, nowIso, key);
        result[bucket] += 1;
        countReason(reason);
      };
      // Deadline bounds every wait, including a late correction (§5.1.1).
      if (expired) {
        terminate(AWAITING_EVIDENCE_EXPIRED_REASON, 'observation_not_committed_before_deadline', 'expired');
        continue;
      }
      // Latest-consent re-validation mirrors the claim path (one authorization
      // judgment): a RECORDED non-granted decision is a revocation; an
      // UNREADABLE ledger fails closed (no conversion, no termination).
      const consentRead = readConversationIngestionConsent(workspaceDir, 'workbuddy');
      if (!consentRead.ok) {
        countReason(`consent_unreadable:${consentRead.reason}`);
        continue;
      }
      if (consentRead.record !== null && consentRead.record.decision !== 'granted') {
        terminate('source_revoked', 'source_consent_revoked');
        continue;
      }
      const resolved = resolveCanonicalCandidate({ workspaceDir, nativeTriggerKey, ...(input.databaseFactory ? { databaseFactory: input.databaseFactory } : {}) });
      if (!resolved.ok) {
        countReason(`resolution_failed:${resolved.reason}`);
        continue;
      }
      if (resolved.ambiguous) {
        terminate(AWAITING_EVIDENCE_AMBIGUOUS_REASON, 'unique_native_observation');
        continue;
      }
      if (resolved.candidate === null) {
        // Not committed yet (or committed without a provable Owner utterance
        // — indistinguishable here from "not yet", so the deadline decides).
        db.prepare(`UPDATE governance_signal_admissions SET wait_attempts = ?, wait_next_check_at = ?, updated_at = ?
          WHERE logical_observation_key = ? AND decision = 'awaiting_evidence'`)
          .run(attempts + 1, new Date(now.getTime() + AWAITING_EVIDENCE_RECHECK_MS).toISOString(), nowIso, key);
        result.stillWaiting += 1;
        continue;
      }
      const canonical = resolved.candidate;
      let converted = false;
      let keptWaiting = false;
      // Cue feedback opens a SECOND connection and takes its own write lock:
      // it can only run once this transaction has committed, never inside it
      // (the same contract as the Codex transcript assessment path).
      const afterCommitWork: (() => void)[] = [];
      try {
        db.transaction(() => {
          // ERR-230: the transition is a conditional write out of the waiting
          // state only; a concurrent resolver wins and this pass reports it.
          // A row that already carries the canonical key (an earlier pass found
          // the user record and kept waiting for the behaviour) needs no re-key.
          if (key !== canonical.logicalObservationKey) {
            const { changes } = db.prepare(`UPDATE governance_signal_admissions
              SET logical_observation_key = ?, rollout_identity = ?, root_session_id = ?, canonical_observation_key = ?, updated_at = ?
              WHERE logical_observation_key = ? AND decision = 'awaiting_evidence'`)
              .run(canonical.logicalObservationKey, canonical.rolloutIdentity, canonical.rootSessionId, canonical.logicalObservationKey, nowIso, key);
            if (changes !== 1) throw new WaitCasLost();
          }
          const originalDetection = readWaitingDetection(raw, activeCues ??= activeWaitingCueIndex(keywordStore));
          const outcome = admitOne({
            db, workspaceDir, now, nowIso, keywordStore, trustedWorkbuddyLive: true, markerMode: 'convert-awaiting',
            ...(originalDetection ? { presetDetection: originalDetection } : {}),
            ...(input.onDegradation ? { onDegradation: input.onDegradation } : {}),
            afterCommit: (work) => { afterCommitWork.push(work); },
            candidate: canonical,
          });
          if (!('disposition' in outcome)) throw new Error(outcome.reason);
          if (outcome.disposition === 'pending_llm_review') converted = true;
          else if (outcome.disposition === 'awaiting_evidence') keptWaiting = true;
          else if (outcome.disposition === 'abandoned') countReason(outcome.reason ?? outcome.disposition);
          else if (outcome.disposition === 'not_a_signal') countReason('not_a_signal');
          else throw new Error(`unexpected_wait_resolution:${outcome.disposition}`);
        }).immediate();
      } catch (error) {
        if (error instanceof WaitCasLost) {
          countReason('concurrent_resolution');
          continue;
        }
        // A canonical marker already tracks this very correction (the UNIQUE
        // key is the observation identity): the wait is redundant, not wrong.
        if (db.prepare('SELECT 1 FROM governance_signal_admissions WHERE logical_observation_key = ?').get(canonical.logicalObservationKey) !== undefined) {
          terminate('converged_on_canonical_marker', 'none');
          continue;
        }
        const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
        countReason(`resolution_failed:${detail}`);
        continue;
      }
      for (const work of afterCommitWork) work();
      if (converted) result.converted += 1;
      else if (keptWaiting) result.stillWaiting += 1;
      else result.terminated += 1;
    }
    return result;
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return { ...result, ok: false, reason: `awaiting_evidence_resume_failed:${detail}`, nextAction: 'inspect the workspace trajectory database; awaiting markers remain durable and are re-examined on the next cycle.' };
  } finally {
    close();
  }
}

/**
 * The two durable positions of the WorkBuddy catch-up's wait bridge, kept in
 * the workspace state.db `reconciliation_cursor` table — the scoped cursor the
 * diagnostician fair-share and the succeeded-transition reconciliation already
 * use. The WorkBuddy worker runs as a bounded `--once` process, so a position
 * held in process memory is lost every cycle: it has to live on disk.
 */
export const WORKBUDDY_CATCH_UP_WAITING_SCAN_SCOPE = 'workbuddy-catch-up-waiting-scan';
export const WORKBUDDY_CATCH_UP_FAIR_SHARE_SCOPE = 'workbuddy-catch-up-fair-share';

/** Waiting trigger keys one cycle may read while looking for sessions it can work. */
const WORKBUDDY_CATCH_UP_SCAN_KEY_LIMIT = 128;
/** Keys per page (the store's own hard bound). */
const WORKBUDDY_CATCH_UP_SCAN_PAGE = 32;
const WORKBUDDY_CATCH_UP_MAX_LIMIT = 32;

export interface WorkbuddyCatchUpPlan {
  /** Waiting sessions to read this cycle, in scan order, one per session. */
  readonly waitingSessions: readonly string[];
  /** The share of the cycle's budget the waiting queue was given. */
  readonly waitingBudget: number;
  /** Trigger keys read this cycle across pages — the cycle's scan cost. */
  readonly scannedKeys: number;
}

interface WaitingScanOutcome {
  readonly sessions: string[];
  /** The last trigger key of the session served last, or of the last key read when nothing was served. */
  readonly lastKey: string | null;
  /** Every key up to the end of the key order was examined: the next pass starts over. */
  readonly wrap: boolean;
  readonly scannedKeys: number;
  /** The position the scan resumed from, exactly as stored. */
  readonly resumedFrom: string | null;
}

/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1 — the waiting sessions the
 * WorkBuddy catch-up may read THIS cycle, chosen so that no waiting correction
 * can be starved by the ones in front of it.
 *
 * Waits are paged in native trigger key order after a durable position, so
 * the window MOVES across cycles instead of always showing the same first
 * keys: a session behind a page of unworkable keys is reached within
 * `ceil(keys / 128)` cycles, not never. Narrowing happens before anything is
 * selected — a session the checkpoint queue already walks, one whose
 * transcript cannot be located now (`isWorkable`), and later generations of a
 * session already served are passed without spending budget. The position
 * lands after the LAST generation of the session served last, so that session
 * is not offered again before the sessions behind it. One cycle reads at most
 * 128 keys.
 *
 * The budget split keeps the ordinary queue fed: with both kinds of work the
 * waits take at most half the cycle (all of it when nothing is checkpointed).
 * A single shared slot cannot be split, so it alternates between the two
 * queues by a RECORDED turn — never by the clock: the worker interval is
 * configurable and a time-derived parity can land on one side forever.
 *
 * Store conditions follow the same contract as every waiting read: no
 * trajectory database holds nothing that waits (a no-op); an unopenable one,
 * or a scan position that cannot be read, is reported — the ordinary queue is
 * served either way.
 */
export function planWorkbuddyCatchUpCycle(input: {
  readonly workspaceDir: string;
  /** The cycle's session budget, 1..32. */
  readonly limit: number;
  /** Sessions the ordinary checkpoint queue walks this cycle; they are never wait targets. */
  readonly checkpointSessions: readonly string[];
  /**
   * Whether a waiting session's transcript can be located now. A session that
   * cannot be worked is passed without spending budget.
   */
  readonly isWorkable: (sessionId: string) => boolean;
  readonly databaseFactory?: ObservationDatabaseFactory;
  readonly now?: Date;
}): { ok: true; plan: WorkbuddyCatchUpPlan } | Degradation {
  const noWait: WorkbuddyCatchUpPlan = { waitingSessions: [], waitingBudget: 0, scannedKeys: 0 };
  const limit = Math.min(Math.max(Math.trunc(input.limit) || 1, 1), WORKBUDDY_CATCH_UP_MAX_LIMIT);
  const checkpointed = new Set(input.checkpointSessions);
  const nowIso = (input.now ?? new Date()).toISOString();
  const opened = openAdmissionStore(input.workspaceDir, input.databaseFactory);
  if (!('db' in opened)) {
    return isTrajectoryDbMissing(opened)
      ? { ok: true, plan: noWait }
      : { ok: false, reason: opened.reason, nextAction: opened.nextAction };
  }
  const { db, close } = opened;
  const pageFromStart = db.prepare(`SELECT DISTINCT native_trigger_key FROM governance_signal_admissions
    WHERE decision = 'awaiting_evidence' AND host_kind = 'workbuddy' AND native_trigger_key IS NOT NULL
    ORDER BY native_trigger_key LIMIT ?`);
  const pageAfter = db.prepare(`SELECT DISTINCT native_trigger_key FROM governance_signal_admissions
    WHERE decision = 'awaiting_evidence' AND host_kind = 'workbuddy' AND native_trigger_key IS NOT NULL AND native_trigger_key > ?
    ORDER BY native_trigger_key LIMIT ?`);
  const readPage = (afterKey: string | undefined, size: number = WORKBUDDY_CATCH_UP_SCAN_PAGE): string[] => {
    const rows = afterKey === undefined ? pageFromStart.all(size) : pageAfter.all(afterKey, size);
    const keys: string[] = [];
    for (const row of rows) {
      if (isRecord(row) && typeof row.native_trigger_key === 'string') keys.push(row.native_trigger_key);
    }
    return keys;
  };
  let state: SqliteConnection | undefined;
  // Opened only once something waits: a cycle with no waiting correction never
  // touches the worker state at all.
  const cursors = (): SqliteReconciliationCursorStore => {
    state ??= new SqliteConnection({ workspaceDir: input.workspaceDir, bootstrapIfMissing: false });
    return new SqliteReconciliationCursorStore(state);
  };
  const scan = (budget: number): WaitingScanOutcome => {
    const served: { session: string | null; key: string } = { session: null, key: '' };
    const resumedFrom = cursors().get(WORKBUDDY_CATCH_UP_WAITING_SCAN_SCOPE)?.lastTaskId || null;
    let page = readPage(resumedFrom ?? undefined);
    // The position sat at the end of the key order: resume from the start in
    // this same cycle rather than spending it on an empty page.
    if (page.length === 0 && resumedFrom !== null) page = readPage(undefined);
    const sessions: string[] = [];
    let scannedKeys = 0;
    let lastKeyRead: string | null = resumedFrom;
    // The page ran to the end of the key order with every key examined: the
    // next pass wraps to the start. A page the budget cut short still has
    // unexamined keys behind the served session — the position stays there.
    let wrap = true;
    while (page.length > 0) {
      scannedKeys += page.length;
      lastKeyRead = page[page.length - 1] ?? lastKeyRead;
      const tailReached = page.length < WORKBUDDY_CATCH_UP_SCAN_PAGE;
      wrap = tailReached;
      let stoppedByBudget = false;
      for (const key of page) {
        const parsed = parseWorkbuddyNativeTriggerKey(key);
        if (parsed === null) continue;
        // A later generation of the session served last: the position must
        // pass it too, or the same transcript is offered again next cycle.
        if (served.session === parsed.sessionId) { served.key = key; continue; }
        if (sessions.length >= budget) { stoppedByBudget = true; break; }
        if (checkpointed.has(parsed.sessionId) || !input.isWorkable(parsed.sessionId)) continue;
        sessions.push(parsed.sessionId);
        served.session = parsed.sessionId;
        served.key = key;
      }
      if (stoppedByBudget) { wrap = false; break; }
      if (wrap || scannedKeys >= WORKBUDDY_CATCH_UP_SCAN_KEY_LIMIT) break;
      page = readPage(lastKeyRead ?? undefined);
    }
    // A served session's generations may continue past the page it was served
    // on; follow them so the position clears the whole session.
    if (!wrap && served.session !== null && served.key === lastKeyRead) {
      let following = readPage(served.key);
      while (following.length > 0 && scannedKeys < WORKBUDDY_CATCH_UP_SCAN_KEY_LIMIT) {
        scannedKeys += following.length;
        let sameSession = true;
        for (const key of following) {
          const parsed = parseWorkbuddyNativeTriggerKey(key);
          if (parsed === null || parsed.sessionId !== served.session) { sameSession = false; break; }
          served.key = key;
        }
        if (!sameSession || following.length < WORKBUDDY_CATCH_UP_SCAN_PAGE) break;
        following = readPage(served.key);
      }
    }
    return { sessions, lastKey: served.session !== null ? served.key : lastKeyRead, wrap, scannedKeys, resumedFrom };
  };
  try {
    // Is anything waiting at all? One indexed row; the common "nothing waits"
    // cycle ends here without opening the worker state.
    if (readPage(undefined, 1).length === 0) return { ok: true, plan: noWait };
    // The wait bridge never starves the ordinary queue. A single shared slot
    // goes to the queue whose turn it is.
    let turn: string | null = null;
    let sharedSingleSlot = false;
    let waitingBudget: number;
    if (checkpointed.size === 0) waitingBudget = limit;
    else if (limit > 1) waitingBudget = Math.max(1, Math.floor(limit / 2));
    else {
      sharedSingleSlot = true;
      turn = cursors().get(WORKBUDDY_CATCH_UP_FAIR_SHARE_SCOPE)?.lastTaskId ?? null;
      waitingBudget = turn === 'checkpoint' ? 0 : 1;
    }
    const outcome = waitingBudget > 0 ? scan(waitingBudget) : null;
    if (outcome !== null) {
      const position = outcome.wrap ? null : outcome.lastKey;
      if (position === null) {
        if (outcome.resumedFrom !== null) cursors().clear(WORKBUDDY_CATCH_UP_WAITING_SCAN_SCOPE);
      } else if (position !== outcome.resumedFrom) {
        cursors().set(WORKBUDDY_CATCH_UP_WAITING_SCAN_SCOPE, { lastUpdatedAt: nowIso, lastTaskId: position });
      }
    }
    if (sharedSingleSlot) {
      // The slot was shared this cycle: record which queue owes the next one.
      const nextTurn = outcome !== null && outcome.sessions.length > 0 ? 'checkpoint' : 'waiting';
      if (nextTurn !== turn) cursors().set(WORKBUDDY_CATCH_UP_FAIR_SHARE_SCOPE, { lastUpdatedAt: nowIso, lastTaskId: nextTurn });
    }
    return {
      ok: true,
      plan: {
        waitingSessions: outcome?.sessions ?? [],
        waitingBudget,
        scannedKeys: outcome?.scannedKeys ?? 0,
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    return {
      ok: false,
      reason: `waiting_scan_unavailable:${detail}`,
      nextAction: 'inspect the workspace trajectory database and state.db; waiting corrections stay durable and the scan resumes once its position can be read.',
    };
  } finally {
    close();
    try { state?.close(); } catch { /* best-effort */ }
  }
}
