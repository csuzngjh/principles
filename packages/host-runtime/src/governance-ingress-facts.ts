/**
 * Governance Ingress Facts — PainIngress report construction and persisted
 * behavior-trace evidence lookup for automatic, explicit-owner, and
 * agent-assisted correction admissions.
 *
 * Extracted from governance-signal-admission.ts (PRI-1359).
 */
import type Database from 'better-sqlite3';
import {
  evaluatePainIngress,
  sanitizeString,
  type GovernanceHostKind,
  type IngressEvidenceEntry,
  type PainIngressReport,
  type PainIngressV1Payload,
} from '@principles/core/runtime';
import { isRecord, rowField } from './governance-admission-storage.js';
import { GOVERNANCE_STRONG_PAIN_SCORE } from './shared-correction-keyword-store.js';

export interface GovernanceTaskSubmissionPayload {
  readonly painType: 'user_frustration' | 'tool_failure' | 'principle_deviation';
  readonly source: string;
  readonly reason: string;
  readonly score: number;
  readonly sessionId: string;
  /** The admitting host — part of the payload so the Diagnostician sees the real origin. */
  readonly hostKind: GovernanceHostKind;
  readonly evidence: readonly { sourceRef: string; note: string }[];
  /** Validated rev-2 ingress facts when admission came through evaluatePainIngress. */
  readonly painIngress?: PainIngressV1Payload;
  /**
   * SPEC-CODEX-PAIN-CLOSURE-001 CR-02: the explicit Owner statement rides as
   * correction evidence (verbatim, classified) — never inside evidence[]
   * pseudo-trace entries and never summarized by an AI.
   */
  readonly correctionEvidence?: {
    text: string;
    /**
     * Absent for Agent-derived submissions (PRI-1283 round 3): an
     * unverified `codex_explicit_agent` statement keeps channel disclosure
     * but must NOT carry the owner_statement classification.
     */
    classification?: 'owner_statement';
    channel: 'codex_explicit_prefix' | 'codex_explicit_agent' | 'workbuddy_explicit_prefix';
    /** Bound Owner confirmation — registration-written only, never payload-supplied. */
    ownerConfirmation?: { kind: 'owner_verbatim_turn_match'; statementFingerprint: string };
  };
}

/**
 * P1 (review round 3): a `behavior_trace` may only name a row that EXISTS in
 * trajectory.db with the SAME lineage tuple. WorkBuddy currently has no
 * observation writer, so an automatic WorkBuddy correction usually has no
 * persisted behavior evidence and evaluates to `observation_only`. Never
 * synthesize a trace from the Pain id, prompt text, session id, or logical key.
 */
export function persistedBehaviorTraceEvidence(args: {
  db: Database.Database;
  hostKind: GovernanceHostKind;
  logicalObservationKey: string;
  rolloutIdentity: string;
  rootSessionId: string;
  hostTurnId: string;
  text: string;
  workspaceDir: string;
}): IngressEvidenceEntry[] {
  const row = args.db.prepare(`SELECT visible_text FROM governance_observations
    WHERE logical_key = ? AND host_kind = ? AND rollout_identity = ? AND root_session_id = ? AND host_turn_id = ?`)
    .get(args.logicalObservationKey, args.hostKind, args.rolloutIdentity, args.rootSessionId, args.hostTurnId);
  if (!isRecord(row)) return [];
  // The durable observation is the authority for the note: it was sanitized at
  // ingestion. Only when it carries no text do we sanitize the caller's copy.
  const storedText = rowField(row, 'visible_text');
  return [{
    kind: 'behavior_trace',
    sourceRef: `governance_observation:${args.logicalObservationKey}`,
    note: typeof storedText === 'string' ? storedText : sanitizeString(args.text, args.workspaceDir),
  }];
}

// ─── PainIngress facts for automatic corrections (SPEC v0.3 §5) ─────────────

export interface CorrectionIngressFacts {
  readonly hostKind: 'codex' | 'workbuddy';
  readonly logicalObservationKey: string;
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly hostTurnId: string;
  readonly painId: string;
  readonly reason: string;
  readonly evidence: readonly IngressEvidenceEntry[];
}

/**
 * Build the ONE PainIngressReport for an automatic keyword/Stage-2 correction.
 * Evidence is always present (the trigger text), so a bound automatic signal
 * evaluates to `submit` — the mapping must never degrade it to
 * observation_only (SPEC §5 hard requirement).
 */
export function buildCorrectionIngressReport(facts: CorrectionIngressFacts): PainIngressReport {
  const [first, ...rest] = facts.evidence;
  const bundle: PainIngressReport['evidence'] = first === undefined
    ? { status: 'unavailable', reason: 'evidence_invalid' }
    : { status: 'available', entries: [first, ...rest] };
  const correlation: PainIngressReport['correlation'] = facts.hostKind === 'codex'
    ? {
      status: 'bound',
      hostKind: 'codex',
      rootSessionId: facts.rootSessionId,
      rolloutIdentity: facts.rolloutIdentity,
      logicalObservationKey: facts.logicalObservationKey,
      hostTurnId: facts.hostTurnId,
    }
    : {
      status: 'bound',
      hostKind: 'workbuddy',
      sessionId: facts.rootSessionId,
      logicalObservationKey: facts.logicalObservationKey,
    };
  return {
    identity: { kind: 'host_observation', observationId: facts.painId },
    painType: 'user_frustration',
    source: 'user_correction',
    reason: facts.reason,
    score: GOVERNANCE_STRONG_PAIN_SCORE,
    origin: {
      kind: 'automatic_hook',
      source: facts.hostKind === 'codex' ? 'codex:user_prompt' : 'workbuddy:user_prompt_submit',
    },
    correlation,
    evidence: bundle,
  };
}

export interface OwnerCorrectionIngressFacts {
  readonly hostKind: 'codex' | 'workbuddy';
  readonly channel: 'codex_explicit_prefix' | 'codex_explicit_agent' | 'workbuddy_explicit_prefix';
  readonly logicalObservationKey: string;
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly hostTurnId: string;
  readonly painId: string;
  readonly reason: string;
  readonly evidence: readonly IngressEvidenceEntry[];
}

/**
 * SPEC v0.3 §5: an explicit Owner statement is `owner_manual`, keeps its
 * correctionEvidence channel, and uses `manual_pain_id` identity — it must
 * never be rebuilt as an automatic hook. Bound owner reports with no transcript
 * evidence legitimately evaluate to `degrade`, never `observation_only`.
 */
export function buildOwnerCorrectionIngressReport(facts: OwnerCorrectionIngressFacts): PainIngressReport {
  const [first, ...rest] = facts.evidence;
  const bundle: PainIngressReport['evidence'] = first === undefined
    ? { status: 'unavailable', reason: 'trajectory_unavailable' }
    : { status: 'available', entries: [first, ...rest] };
  const correlation: PainIngressReport['correlation'] = facts.hostKind === 'codex'
    ? {
      status: 'bound',
      hostKind: 'codex',
      rootSessionId: facts.rootSessionId,
      rolloutIdentity: facts.rolloutIdentity,
      logicalObservationKey: facts.logicalObservationKey,
      hostTurnId: facts.hostTurnId,
    }
    : {
      status: 'bound',
      hostKind: 'workbuddy',
      sessionId: facts.rootSessionId,
      logicalObservationKey: facts.logicalObservationKey,
    };
  return {
    identity: { kind: 'manual_pain_id', painId: facts.painId },
    painType: 'user_frustration',
    source: 'user_correction',
    reason: facts.reason,
    score: GOVERNANCE_STRONG_PAIN_SCORE,
    origin: { kind: 'owner_manual', channel: facts.channel },
    correlation,
    evidence: bundle,
  };
}

export function buildAgentAssistedCorrectionIngressReport(facts: {
  readonly logicalObservationKey: string;
  readonly rolloutIdentity: string;
  readonly rootSessionId: string;
  readonly hostTurnId: string;
  readonly painId: string;
  readonly reason: string;
  readonly evidence: readonly IngressEvidenceEntry[];
}): PainIngressReport {
  const [first, ...rest] = facts.evidence;
  const bundle: PainIngressReport['evidence'] = first === undefined
    ? { status: 'unavailable', reason: 'trajectory_unavailable' }
    : { status: 'available', entries: [first, ...rest] };
  return {
    identity: { kind: 'manual_pain_id', painId: facts.painId },
    painType: 'user_frustration',
    source: 'user_correction',
    reason: facts.reason,
    score: GOVERNANCE_STRONG_PAIN_SCORE,
    origin: { kind: 'agent_assisted', channel: 'codex_explicit_agent' },
    correlation: {
      status: 'bound',
      hostKind: 'codex',
      rootSessionId: facts.rootSessionId,
      rolloutIdentity: facts.rolloutIdentity,
      logicalObservationKey: facts.logicalObservationKey,
      hostTurnId: facts.hostTurnId,
    },
    evidence: bundle,
  };
}

export function correctionIngressEvidence(args: {
  db: Database.Database;
  hostKind: 'codex' | 'workbuddy';
  logicalObservationKey: string;
  rolloutIdentity: string;
  rootSessionId: string;
  hostTurnId: string;
  text: string;
  workspaceDir: string;
}): IngressEvidenceEntry[] {
  // Real persisted behavior evidence only (P1 review round 3). No Pain-id /
  // logical-key / session-id pseudo-traces — WorkBuddy yields no evidence here.
  return persistedBehaviorTraceEvidence(args);
}

/**
 * Run the shared ingress semantics BEFORE any Pain/limit/marker side effect
 * (v0.3.1 §1.2). A refusal/observation-only signal becomes a terminal
 * `abandoned(reasonCode)` marker with zero Pain, zero quota.
 */
export function ingressTerminalReason(facts: CorrectionIngressFacts): string | null {
  const decision = evaluatePainIngress(buildCorrectionIngressReport(facts));
  if (decision.action === 'refuse' || decision.action === 'observation_only') {
    return decision.reasonCode;
  }
  return null;
}
