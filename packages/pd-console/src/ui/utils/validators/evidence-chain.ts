/**
 * Evidence chain records and data.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import { isObject, isString, validateArray } from './primitives.js';
import { validateIntentTension } from './intent-decisions.js';
import type { IntentTensionData } from './intent-decisions.js';
import type { ItemSource } from '../console-target.js';

// ── Evidence Chain (PRI-331) ──────────────────────────────────────────────────

const VALID_EVIDENCE_CHAIN_STATES: ReadonlySet<string> = new Set([
  'recorded-only',
  'evidence-only',
  'diagnosis-queued',
  'diagnosis-running',
  'diagnosis-succeeded',
  'diagnosis-failed',
  'diagnosis-retry-wait',
  'candidate-generated',
  'internalization-missing',
  'internalization-pending',
  'internalization-running',
  'internalization-failed',
  'internalization-succeeded',
  'owner-reviewable',
  'malformed',
  'degraded',
]);

export type EvidenceChainStateData =
  | 'recorded-only'
  | 'evidence-only'
  | 'diagnosis-queued'
  | 'diagnosis-running'
  | 'diagnosis-succeeded'
  | 'diagnosis-failed'
  | 'diagnosis-retry-wait'
  | 'candidate-generated'
  | 'internalization-missing'
  | 'internalization-pending'
  | 'internalization-running'
  | 'internalization-failed'
  | 'internalization-succeeded'
  | 'owner-reviewable'
  | 'malformed'
  | 'degraded';

export interface EvidenceChainRecordData {
  id: string;
  /**
   * The workspace this record is a record of — stamped by the all-hosts read
   * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.2), so the card and every
   * request made from it name that workspace. Absent from what one workspace
   * answers on its own.
   */
  workspace?: ItemSource | null;
  sourceKind: string;
  observedAt: string;
  state: EvidenceChainStateData;
  summary: string;
  admissionDecision?: string;
  canonicalPainId?: string;
  runtimeTaskId?: string;
  linkMode?: 'canonical' | 'legacy';
  linkedPainId?: string;
  linkedTaskId?: string;
  linkedTaskStatus?: string;
  linkedCandidateId?: string;
  linkedPrincipleId?: string;
  failureReason?: string;
  degradedReason?: string;
  nextAction?: string;
  /** PRI-340: human-readable evidence fields */
  candidateTitle?: string;
  candidateSummary?: string;
  rootCauseSummary?: string;
  confidence?: number;
  recommendationKind?: string;
  hardRuleAssessment?: 'not_recommended' | 'insufficient_mechanical_evidence' | 'rule_recommended';
  /** PRI-380: internalization task linkage */
  internalizationTaskId?: string;
  dreamerTaskStatus?: string;
  /** PRI-469: optional intent tension from diagnostician artifact (SPEC §16). */
  intentTension?: IntentTensionData;
  /** PRI-625 Slice D: evidence host attribution — openclaw | codex | workbuddy | unknown. */
  hostKind?: EvidenceChainHostKindData;
  /**
   * SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §6.6.4: how the pain was observed.
   * Internal value only — the UI must translate it into neutral wording and
   * must never render this literal to the Owner.
   */
  provenance?: EvidenceChainProvenanceData;
  /**
   * P1-1: original correction evidence persisted with the diagnostician task.
   * Absent means "original evidence unavailable" — the UI must say so instead
   * of inventing a summary.
   */
  correctionEvidence?: CorrectionEvidenceData;
}

export interface CorrectionEvidenceData {
  /** Verbatim Owner correction text. Rendered as plain text, never as markdown. */
  text: string;
  ownerManual?: boolean;
  sessionId?: string;
  turnIndex?: number;
  /** Assistant turn whose raw output can be shown side by side. */
  referencesAssistantTurnId?: number;
  occurredAt?: string;
}

function validateCorrectionEvidence(v: unknown): CorrectionEvidenceData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'text') || !isString(v.text) || v.text.trim() === '') return null;
  const result: CorrectionEvidenceData = { text: v.text };
  if (Object.hasOwn(v, 'ownerManual') && typeof v.ownerManual === 'boolean') result.ownerManual = v.ownerManual;
  if (Object.hasOwn(v, 'sessionId') && isString(v.sessionId)) result.sessionId = v.sessionId;
  if (Object.hasOwn(v, 'turnIndex') && typeof v.turnIndex === 'number') result.turnIndex = v.turnIndex;
  if (Object.hasOwn(v, 'referencesAssistantTurnId') && typeof v.referencesAssistantTurnId === 'number') {
    result.referencesAssistantTurnId = v.referencesAssistantTurnId;
  }
  if (Object.hasOwn(v, 'occurredAt') && isString(v.occurredAt)) result.occurredAt = v.occurredAt;
  return result;
}

/** P1-2: verbatim assistant turn referenced by correction evidence. */
export interface AssistantTurnData {
  id: number;
  sessionId: string;
  text: string;
  textSource: 'raw' | 'sanitized';
  createdAt: string;
}

export function validateAssistantTurn(v: unknown): AssistantTurnData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || typeof v.id !== 'number' || !Number.isInteger(v.id) || v.id <= 0) return null;
  if (!Object.hasOwn(v, 'sessionId') || !isString(v.sessionId)) return null;
  if (!Object.hasOwn(v, 'text') || !isString(v.text)) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  if (!Object.hasOwn(v, 'textSource') || (v.textSource !== 'raw' && v.textSource !== 'sanitized')) return null;
  return {
    id: v.id,
    sessionId: v.sessionId,
    text: v.text,
    textSource: v.textSource,
    createdAt: v.createdAt,
  };
}

/**
 * PRI-625: hosts that may attribute evidence. Single console-side source for
 * BOTH the structural type and the runtime validator, so a new host cannot be
 * accepted by one and rejected by the other. Must stay in sync with the Core
 * evidence-chain contract (`EvidenceChainRecord.hostKind`); `workbuddy` was
 * missing from the validator and rejected whole API responses (SPEC §6.6.4).
 */
export const EVIDENCE_CHAIN_HOST_KINDS = ['openclaw', 'codex', 'workbuddy', 'unknown'] as const;
export type EvidenceChainHostKindData = (typeof EVIDENCE_CHAIN_HOST_KINDS)[number];
const EVIDENCE_CHAIN_HOST_KIND_SET: ReadonlySet<string> = new Set(EVIDENCE_CHAIN_HOST_KINDS);

function isEvidenceChainHostKind(value: unknown): value is EvidenceChainHostKindData {
  return typeof value === 'string' && EVIDENCE_CHAIN_HOST_KIND_SET.has(value);
}

export type EvidenceChainProvenanceData =
  | 'host_context_bound'
  | 'owner_reported_no_host_trace'
  | 'automatic_hook'
  | 'agent_reported_owner_approved';

const EVIDENCE_CHAIN_PROVENANCE_VALUES: ReadonlySet<string> = new Set<EvidenceChainProvenanceData>([
  'host_context_bound',
  'owner_reported_no_host_trace',
  'automatic_hook',
  'agent_reported_owner_approved',
]);

function isEvidenceChainProvenance(value: unknown): value is EvidenceChainProvenanceData {
  return typeof value === 'string' && EVIDENCE_CHAIN_PROVENANCE_VALUES.has(value);
}

/** One evidence record — also the per-row validator of the all-hosts evidence read. */
export function validateEvidenceChainRecord(v: unknown): EvidenceChainRecordData | null {
  if (!isObject(v)) return null;
  // Required fields (ERR-009: fail loud when missing)
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'sourceKind') || !isString(v.sourceKind)) return null;
  if (!Object.hasOwn(v, 'observedAt') || !isString(v.observedAt)) return null;
  if (!Object.hasOwn(v, 'state') || !isString(v.state)) return null;
  if (!VALID_EVIDENCE_CHAIN_STATES.has(v.state)) return null;
  if (!Object.hasOwn(v, 'summary') || !isString(v.summary)) return null;

  const result: EvidenceChainRecordData = {
    id: v.id,
    sourceKind: v.sourceKind,
    observedAt: v.observedAt,
    state: v.state as EvidenceChainStateData,
    summary: v.summary,
  };

  // Optional fields — fail loud when present but wrong type (ERR-009)
  if (Object.hasOwn(v, 'hostKind')) {
    if (!isEvidenceChainHostKind(v.hostKind)) return null;
    result.hostKind = v.hostKind;
  }
  // SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §6.6.4: provenance is an internal,
  // display-only discriminator. Core already normalizes unknown values to
  // `undefined`; if a malformed one still arrives we DROP it instead of
  // rejecting the record. Rejecting here would let one optional field null out
  // the whole response (the same failure class as the missing `workbuddy`
  // hostKind), and the card then degrades to "authorization unverified".
  if (Object.hasOwn(v, 'provenance') && isEvidenceChainProvenance(v.provenance)) {
    result.provenance = v.provenance;
  }
  if (Object.hasOwn(v, 'admissionDecision')) {
    if (!isString(v.admissionDecision)) return null;
    result.admissionDecision = v.admissionDecision;
  }
  if (Object.hasOwn(v, 'canonicalPainId') && isString(v.canonicalPainId)) result.canonicalPainId = v.canonicalPainId;
  if (Object.hasOwn(v, 'runtimeTaskId') && isString(v.runtimeTaskId)) result.runtimeTaskId = v.runtimeTaskId;
  if (Object.hasOwn(v, 'linkMode') && (v.linkMode === 'canonical' || v.linkMode === 'legacy')) result.linkMode = v.linkMode;
  if (Object.hasOwn(v, 'linkedPainId')) {
    if (!isString(v.linkedPainId)) return null;
    result.linkedPainId = v.linkedPainId;
  }
  if (Object.hasOwn(v, 'linkedTaskId')) {
    if (!isString(v.linkedTaskId)) return null;
    result.linkedTaskId = v.linkedTaskId;
  }
  if (Object.hasOwn(v, 'linkedTaskStatus')) {
    if (!isString(v.linkedTaskStatus)) return null;
    result.linkedTaskStatus = v.linkedTaskStatus;
  }
  if (Object.hasOwn(v, 'linkedCandidateId')) {
    if (!isString(v.linkedCandidateId)) return null;
    result.linkedCandidateId = v.linkedCandidateId;
  }
  if (Object.hasOwn(v, 'linkedPrincipleId')) {
    if (!isString(v.linkedPrincipleId)) return null;
    result.linkedPrincipleId = v.linkedPrincipleId;
  }
  if (Object.hasOwn(v, 'failureReason')) {
    if (!isString(v.failureReason)) return null;
    result.failureReason = v.failureReason;
  }
  if (Object.hasOwn(v, 'degradedReason')) {
    if (!isString(v.degradedReason)) return null;
    result.degradedReason = v.degradedReason;
  }
  if (Object.hasOwn(v, 'nextAction')) {
    if (!isString(v.nextAction)) return null;
    result.nextAction = v.nextAction;
  }

  // PRI-340: human-readable evidence fields (all optional)
  if (Object.hasOwn(v, 'candidateTitle')) {
    if (!isString(v.candidateTitle)) return null;
    result.candidateTitle = v.candidateTitle;
  }
  if (Object.hasOwn(v, 'candidateSummary')) {
    if (!isString(v.candidateSummary)) return null;
    result.candidateSummary = v.candidateSummary;
  }
  if (Object.hasOwn(v, 'rootCauseSummary')) {
    if (!isString(v.rootCauseSummary)) return null;
    result.rootCauseSummary = v.rootCauseSummary;
  }
  if (Object.hasOwn(v, 'confidence')) {
    if (typeof v.confidence !== 'number' || !Number.isFinite(v.confidence)) return null;
    result.confidence = v.confidence;
  }
  if (Object.hasOwn(v, 'recommendationKind')) {
    if (!isString(v.recommendationKind)) return null;
    result.recommendationKind = v.recommendationKind;
  }
  if (Object.hasOwn(v, 'hardRuleAssessment')) {
    if (v.hardRuleAssessment !== 'not_recommended' && v.hardRuleAssessment !== 'insufficient_mechanical_evidence'
      && v.hardRuleAssessment !== 'rule_recommended') return null;
    result.hardRuleAssessment = v.hardRuleAssessment;
  }

  // PRI-380: internalization task linkage (all optional)
  if (Object.hasOwn(v, 'internalizationTaskId')) {
    if (!isString(v.internalizationTaskId)) return null;
    result.internalizationTaskId = v.internalizationTaskId;
  }
  if (Object.hasOwn(v, 'dreamerTaskStatus')) {
    if (!isString(v.dreamerTaskStatus)) return null;
    result.dreamerTaskStatus = v.dreamerTaskStatus;
  }

  // PRI-469: intentTension (optional). When present but malformed, we DROP
  // the intentTension field but keep the rest of the record (the Owner still
  // sees the pain evidence). This matches the core's graceful-degradation
  // behavior where a malformed intentTension is omitted rather than failing
  // the entire record. The degradedReason on the record (if any) explains
  // what happened.
  if (Object.hasOwn(v, 'intentTension')) {
    const tension = validateIntentTension(v.intentTension);
    if (tension !== null) {
      result.intentTension = tension;
    }
    // If tension === null, we intentionally do NOT return null here — the
    // record is still valid, just without intentTension.
  }

  // P1-1: correctionEvidence (optional). A malformed payload is dropped, not
  // treated as a rejection of the whole record — the UI then shows
  // "original correction evidence unavailable" rather than losing the card.
  if (Object.hasOwn(v, 'correctionEvidence')) {
    const evidence = validateCorrectionEvidence(v.correctionEvidence);
    if (evidence !== null) {
      result.correctionEvidence = evidence;
    }
  }

  return result;
}

export interface EvidenceChainData {
  records: EvidenceChainRecordData[];
  generatedAt: string;
  degradedReason?: string;
  nextAction?: string;
  note?: string;
}

export function validateEvidenceChain(v: unknown): EvidenceChainData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'records') || !Array.isArray(v.records)) return null;
  if (!Object.hasOwn(v, 'generatedAt') || !isString(v.generatedAt)) return null;

  const records = validateArray(v.records, validateEvidenceChainRecord);
  if (records === null) return null;

  const result: EvidenceChainData = {
    records,
    generatedAt: v.generatedAt,
  };

  if (Object.hasOwn(v, 'degradedReason')) {
    if (!isString(v.degradedReason)) return null;
    result.degradedReason = v.degradedReason;
  }
  if (Object.hasOwn(v, 'nextAction')) {
    if (!isString(v.nextAction)) return null;
    result.nextAction = v.nextAction;
  }
  if (Object.hasOwn(v, 'note')) {
    if (!isString(v.note)) return null;
    result.note = v.note;
  }

  return result;
}
