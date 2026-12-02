/**
 * Intent tension, intent decision records and follow-up action responses.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import { isBoolean, isNumber, isObject, isString, validateArray } from './primitives.js';

// ── Intent Tension (PRI-469, SPEC §16) ───────────────────────────────────────
//
// Frontend mirror of the core IntentTension type. `confidence` is forbidden
// (SPEC §16.3) — validateIntentTension rejects any object carrying it.
// This validator is the Console's trust boundary: untrusted JSON from the API
// is narrowed here before any UI code touches it (ERR-001).

const VALID_INTENT_TENSION_SOURCES = ['none', 'action_drift', 'intent_suspect', 'healthy_tension'] as const;
const VALID_EVIDENCE_STRENGTHS = ['weak', 'moderate', 'strong'] as const;
const VALID_INTENT_RELATED_FIELDS = [
  'why',
  'desired_outcome',
  'non_negotiables',
  'stop_escalation',
  'current_strategic_focus',
] as const;
const VALID_SUGGESTED_OWNER_ACTIONS = [
  'confirm_drift',
  'revise_intent',
  'observe',
  'dismiss',
  'promote_to_principle',
  'promote_to_rulehost',
] as const;

export interface IntentTensionData {
  source: string;
  evidenceStrength: string;
  relatedIntentFields: string[];
  evidence: string[];
  explanation: string;
  suggestedOwnerAction: string;
  intentDocHash?: string;
}

/**
 * Validate an untrusted `intentTension` object from the EvidenceChain API
 * response. Returns `null` when malformed; the caller (validateEvidenceChainRecord)
 * treats a `null` intentTension as "not present" so the record is still usable.
 *
 * SPEC §16.3: `confidence` is forbidden — explicitly rejected here.
 * SPEC §16.4: evidence is capped at 3 items; we accept up to 3 and reject
 * arrays with non-string elements (ERR-005/007).
 */
export function validateIntentTension(v: unknown): IntentTensionData | null {
  if (!isObject(v)) return null;
  // SPEC §16.3: confidence is forbidden on intentTension.
  if (Object.hasOwn(v, 'confidence')) return null;

  // Required fields (ERR-009: fail loud when missing or wrong type)
  if (!Object.hasOwn(v, 'source') || !isString(v.source)) return null;
  if (!(VALID_INTENT_TENSION_SOURCES as readonly string[]).includes(v.source)) return null;

  if (!Object.hasOwn(v, 'evidenceStrength') || !isString(v.evidenceStrength)) return null;
  if (!(VALID_EVIDENCE_STRENGTHS as readonly string[]).includes(v.evidenceStrength)) return null;

  if (!Object.hasOwn(v, 'relatedIntentFields') || !Array.isArray(v.relatedIntentFields)) return null;
  const relatedIntentFields: string[] = [];
  for (const f of v.relatedIntentFields) {
    if (typeof f !== 'string') return null;
    if (!(VALID_INTENT_RELATED_FIELDS as readonly string[]).includes(f)) return null;
    relatedIntentFields.push(f);
  }

  if (!Object.hasOwn(v, 'evidence') || !Array.isArray(v.evidence)) return null;
  const evidence: string[] = [];
  for (const e of v.evidence) {
    if (typeof e !== 'string') return null;
    evidence.push(e);
  }
  // SPEC §16.4: cap at 3. Server-side already truncates, but the frontend
  // must not trust that — enforce the cap here too (defense in depth).
  const truncatedEvidence = evidence.slice(0, 3);

  if (!Object.hasOwn(v, 'explanation') || !isString(v.explanation)) return null;
  if (v.explanation.length === 0) return null;

  if (!Object.hasOwn(v, 'suggestedOwnerAction') || !isString(v.suggestedOwnerAction)) return null;
  if (!(VALID_SUGGESTED_OWNER_ACTIONS as readonly string[]).includes(v.suggestedOwnerAction)) return null;

  const result: IntentTensionData = {
    source: v.source,
    evidenceStrength: v.evidenceStrength,
    relatedIntentFields,
    evidence: truncatedEvidence,
    explanation: v.explanation,
    suggestedOwnerAction: v.suggestedOwnerAction,
  };

  // Optional: intentDocHash
  if (Object.hasOwn(v, 'intentDocHash')) {
    if (!isString(v.intentDocHash)) return null;
    result.intentDocHash = v.intentDocHash;
  }

  return result;
}

// ── Intent Decision Record (PRI-470) ─────────────────────────────────────────
//
// Frontend mirror of the core IntentDecisionRecord type. Used by the Owner
// Decision panel in PainPage and the Decision Summary section in IntentPage.
// Validates untrusted JSON from the API before any UI code touches it (ERR-001).

export interface IntentDecisionRecordData {
  id: string;
  painId?: string;
  taskId?: string;
  runId?: string;
  intentDocHash?: string;
  source: string;
  evidenceStrength: string;
  relatedIntentFields: string[];
  ownerAction: string;
  evidenceRefs: string[];
  resultingCandidateId?: string;
  resultingRuleCandidateId?: string;
  patchProposalId?: string;
  createdAt: string;
}

/**
 * Validate an untrusted IntentDecisionRecord object from the API.
 * Returns null when malformed (Rule 3: fail loud on missing/wrong-type fields).
 *
 * Enum fields (source, evidenceStrength, ownerAction) are validated against
 * the same sets used by validateIntentTension. relatedIntentFields elements
 * are validated against VALID_INTENT_RELATED_FIELDS.
 */
export function validateIntentDecisionRecord(v: unknown): IntentDecisionRecordData | null {
  if (!isObject(v)) return null;

  // Required fields (ERR-009: fail loud when missing or wrong type)
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'source') || !isString(v.source)) return null;
  if (!(VALID_INTENT_TENSION_SOURCES as readonly string[]).includes(v.source)) return null;

  if (!Object.hasOwn(v, 'evidenceStrength') || !isString(v.evidenceStrength)) return null;
  if (!(VALID_EVIDENCE_STRENGTHS as readonly string[]).includes(v.evidenceStrength)) return null;

  if (!Object.hasOwn(v, 'relatedIntentFields') || !Array.isArray(v.relatedIntentFields)) return null;
  const relatedIntentFields: string[] = [];
  for (const f of v.relatedIntentFields) {
    if (typeof f !== 'string') return null;
    if (!(VALID_INTENT_RELATED_FIELDS as readonly string[]).includes(f)) return null;
    relatedIntentFields.push(f);
  }

  if (!Object.hasOwn(v, 'ownerAction') || !isString(v.ownerAction)) return null;
  if (!(VALID_SUGGESTED_OWNER_ACTIONS as readonly string[]).includes(v.ownerAction)) return null;

  if (!Object.hasOwn(v, 'evidenceRefs') || !Array.isArray(v.evidenceRefs)) return null;
  const evidenceRefs: string[] = [];
  for (const e of v.evidenceRefs) {
    if (typeof e !== 'string') return null;
    evidenceRefs.push(e);
  }

  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;

  const result: IntentDecisionRecordData = {
    id: v.id,
    source: v.source,
    evidenceStrength: v.evidenceStrength,
    relatedIntentFields,
    ownerAction: v.ownerAction,
    evidenceRefs,
    createdAt: v.createdAt,
  };

  // Optional fields — fail loud when present but wrong type (ERR-009)
  if (Object.hasOwn(v, 'painId')) {
    if (!isString(v.painId)) return null;
    result.painId = v.painId;
  }
  if (Object.hasOwn(v, 'taskId')) {
    if (!isString(v.taskId)) return null;
    result.taskId = v.taskId;
  }
  if (Object.hasOwn(v, 'runId')) {
    if (!isString(v.runId)) return null;
    result.runId = v.runId;
  }
  if (Object.hasOwn(v, 'intentDocHash')) {
    if (!isString(v.intentDocHash)) return null;
    result.intentDocHash = v.intentDocHash;
  }
  if (Object.hasOwn(v, 'resultingCandidateId')) {
    if (!isString(v.resultingCandidateId)) return null;
    result.resultingCandidateId = v.resultingCandidateId;
  }
  if (Object.hasOwn(v, 'resultingRuleCandidateId')) {
    if (!isString(v.resultingRuleCandidateId)) return null;
    result.resultingRuleCandidateId = v.resultingRuleCandidateId;
  }
  if (Object.hasOwn(v, 'patchProposalId')) {
    if (!isString(v.patchProposalId)) return null;
    result.patchProposalId = v.patchProposalId;
  }

  return result;
}

/**
 * Validate a list of IntentDecisionRecord objects. Returns null if any
 * element is malformed (ERR-005/007: validate array element types).
 */
export function validateIntentDecisionList(v: unknown): IntentDecisionRecordData[] | null {
  return validateArray(v, validateIntentDecisionRecord);
}

export interface IntentDecisionResultData {
  record: IntentDecisionRecordData;
  created: boolean;
}

/**
 * Validate the POST /api/intent-decisions response envelope.
 * Shape: { record: IntentDecisionRecord, created: boolean }
 */
export function validateIntentDecisionResult(v: unknown): IntentDecisionResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'record')) return null;
  const record = validateIntentDecisionRecord(v.record);
  if (record === null) return null;
  if (!Object.hasOwn(v, 'created') || !isBoolean(v.created)) return null;
  return { record, created: v.created };
}

export interface IntentDecisionSummaryData {
  counts: {
    confirm_drift: number;
    revise_intent: number;
    observe: number;
    dismiss: number;
    promote_to_principle: number;
    promote_to_rulehost: number;
  };
  lastDecisionAt: string | null;
}

/**
 * Validate the GET /api/intent-decisions/summary response.
 * All 6 count keys must be present with non-negative finite numbers.
 * lastDecisionAt: null is valid, string is valid, anything else returns null.
 */
export function validateIntentDecisionSummary(v: unknown): IntentDecisionSummaryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'counts') || !isObject(v.counts)) return null;
  const { counts } = v;
  // Explicit per-key checks so isNumber type guards narrow each property.
  if (!Object.hasOwn(counts, 'confirm_drift') || !isNumber(counts.confirm_drift) || counts.confirm_drift < 0) return null;
  if (!Object.hasOwn(counts, 'revise_intent') || !isNumber(counts.revise_intent) || counts.revise_intent < 0) return null;
  if (!Object.hasOwn(counts, 'observe') || !isNumber(counts.observe) || counts.observe < 0) return null;
  if (!Object.hasOwn(counts, 'dismiss') || !isNumber(counts.dismiss) || counts.dismiss < 0) return null;
  if (!Object.hasOwn(counts, 'promote_to_principle') || !isNumber(counts.promote_to_principle) || counts.promote_to_principle < 0) return null;
  if (!Object.hasOwn(counts, 'promote_to_rulehost') || !isNumber(counts.promote_to_rulehost) || counts.promote_to_rulehost < 0) return null;

  // lastDecisionAt: null or string
  if (!Object.hasOwn(v, 'lastDecisionAt')) return null;
  const { lastDecisionAt } = v;
  if (lastDecisionAt !== null && !isString(lastDecisionAt)) return null;

  return {
    counts: {
      confirm_drift: counts.confirm_drift,
      revise_intent: counts.revise_intent,
      observe: counts.observe,
      dismiss: counts.dismiss,
      promote_to_principle: counts.promote_to_principle,
      promote_to_rulehost: counts.promote_to_rulehost,
    },
    lastDecisionAt,
  };
}

// ── PRI-471: Follow-up action response validators (SPEC §22.1.4) ──────────────

export type FollowUpResponseType = 'link_candidate' | 'guide_rulehost' | 'generate_patch_proposal';

const FOLLOW_UP_RESPONSE_TYPES: ReadonlySet<FollowUpResponseType> = new Set([
  'link_candidate',
  'guide_rulehost',
  'generate_patch_proposal',
]);

/**
 * Response for `link_candidate` follow-up.
 * - `record` is the updated IntentDecisionRecord with `resultingCandidateId` set.
 * - `linkedCandidateId` echoes the candidate id that was linked.
 */
export interface LinkCandidateFollowUpData {
  type: 'link_candidate';
  decisionId: string;
  record: IntentDecisionRecordData;
  linkedCandidateId: string;
}

/**
 * Response for `guide_rulehost` follow-up.
 * - `cliCommand` is the command the Owner should run in their terminal.
 * - `note` explains what happens next (RuleHost approval will be created).
 *
 * No DB write occurs for this follow-up type — the response is pure guidance.
 */
export interface GuideRulehostFollowUpData {
  type: 'guide_rulehost';
  decisionId: string;
  cliCommand: string;
  note: string;
}

/**
 * Response for `generate_patch_proposal` follow-up.
 * - `record` is the updated IntentDecisionRecord with `patchProposalId` set.
 * - `patchProposal.markdown` is the SPEC §10 formatted proposal text.
 *
 * The proposal is read-only — PD never auto-applies it to `.principles/INTENT.md`.
 */
export interface GeneratePatchProposalFollowUpData {
  type: 'generate_patch_proposal';
  decisionId: string;
  record: IntentDecisionRecordData;
  patchProposal: { id: string; markdown: string };
}

export type FollowUpResponseData =
  | LinkCandidateFollowUpData
  | GuideRulehostFollowUpData
  | GeneratePatchProposalFollowUpData;

/**
 * Validate the POST /api/intent-decisions/:id/follow-up response.
 *
 * The response is a discriminated union on the `type` field. Each branch has
 * its own required fields (Rule 3: fail loud on missing required fields).
 *
 * Common required fields: `type`, `decisionId`.
 * - link_candidate: + `record` (IntentDecisionRecordData), `linkedCandidateId`
 * - guide_rulehost: + `cliCommand`, `note`
 * - generate_patch_proposal: + `record`, `patchProposal: { id, markdown }`
 */
export function validateFollowUpResponse(v: unknown): FollowUpResponseData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'type') || !isString(v.type)) return null;
  if (!FOLLOW_UP_RESPONSE_TYPES.has(v.type as FollowUpResponseType)) return null;
  if (!Object.hasOwn(v, 'decisionId') || !isString(v.decisionId)) return null;

  const typedType = v.type as FollowUpResponseType;
  const { decisionId } = v;

  if (typedType === 'link_candidate') {
    if (!Object.hasOwn(v, 'record')) return null;
    const record = validateIntentDecisionRecord(v.record);
    if (record === null) return null;
    if (!Object.hasOwn(v, 'linkedCandidateId') || !isString(v.linkedCandidateId)) return null;
    return { type: 'link_candidate', decisionId, record, linkedCandidateId: v.linkedCandidateId };
  }

  if (typedType === 'guide_rulehost') {
    if (!Object.hasOwn(v, 'cliCommand') || !isString(v.cliCommand)) return null;
    if (!Object.hasOwn(v, 'note') || !isString(v.note)) return null;
    return { type: 'guide_rulehost', decisionId, cliCommand: v.cliCommand, note: v.note };
  }

  // generate_patch_proposal
  if (!Object.hasOwn(v, 'record')) return null;
  const record = validateIntentDecisionRecord(v.record);
  if (record === null) return null;
  if (!Object.hasOwn(v, 'patchProposal') || !isObject(v.patchProposal)) return null;
  const pp = v.patchProposal;
  if (!Object.hasOwn(pp, 'id') || !isString(pp.id)) return null;
  if (!Object.hasOwn(pp, 'markdown') || !isString(pp.markdown)) return null;
  return {
    type: 'generate_patch_proposal',
    decisionId,
    record,
    patchProposal: { id: pp.id, markdown: pp.markdown },
  };
}
