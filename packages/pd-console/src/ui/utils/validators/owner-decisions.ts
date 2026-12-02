/**
 * Unified Owner Decision inbox (owner-decisions API) and resolution result.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import { isBoolean, isNumber, isObject, isString, readNullableString } from './primitives.js';

// ── PRI-629: unified Owner Decision inbox (owner-decisions API) ──────────────

const OWNER_DECISION_KINDS = new Set(['evaluator_review', 'rollout_review', 'activation_approval', 'rulecode_decision']);
const OWNER_DECISION_ACTIONS = new Set(['accept_current', 'revise_once', 'reject_current', 'approve', 'reject', 'promote', 'reject_after_shadow']);

export interface OwnerDecisionItemData {
  reviewKey: string;
  kind: string;
  taskId: string;
  title: string;
  summary: string;
  reasonCode: string;
  legacy: boolean;
  allowedActions: string[];
  expectedRevisionEpoch: number;
  expectedSourceRunId: string;
  expectedSourceArtifactId: string;
  expectedSourceArtifactHash: string;
  expectedEvidenceDigest?: string;
  review?: OwnerDecisionReviewData;
  evidenceUnavailableReason?: string;
  createdAt: string;
  machineRecommendation?: string;
  score?: number;
  principleId?: string;
}

export interface OwnerDecisionReviewData {
  brief: {
    kind: 'evaluator' | 'rollout';
    principle?: { title?: string; statement?: string; rationale?: string; scope: string[] };
    implementation?: { summary?: string; affectedTools: string[]; risks: string[] };
    summary?: string;
    strengths?: string[];
    concerns?: string[];
    requiredChanges: string[];
    risks?: string[];
    score?: number;
    /** PRI-704 / PRI-703 Phase 4: 5-item deterministic quality checklist (evaluator briefs only). */
    qualityChecklist?: {
      schemaVersion: number;
      items: { id: string; pass: boolean; note: string }[];
    };
    /**
     * PRI-858: bounded formation evidence behind this decision — OBSERVATION
     * only. Nothing in here may be used to derive an action or a gate: the
     * authority stays in `capability` / `evidence.deterministicChecks`.
     */
    formationEvidence?: OwnerFormationEvidenceData;
  };
  evidence: {
    completeness: 'complete' | 'partial' | 'insufficient';
    deterministicChecks: { check: string; status: 'passed' | 'failed' | 'not_run' | 'unavailable' }[];
    items: { evidenceClass: string; label: string; value: string }[];
    digest: string;
  };
  capability: {
    acceptRequirement: { kind: 'none' | 'acknowledge_partial_evidence' | 'forbidden'; reasonCode?: string };
  };
}

/** PRI-858: bounded diagnosis projection carried by the formation evidence. */
export interface OwnerFormationDiagnosisData {
  rootCause: string | null;
  summary: string | null;
  evidence: { sourceRef: string; note: string }[];
}

/** PRI-858: formation evidence projected onto one Owner decision (display only). */
export interface OwnerFormationEvidenceData {
  version: string;
  sourcePainId: string | null;
  diagnosis?: OwnerFormationDiagnosisData;
  provenance: {
    sourceDreamerArtifactId: string;
    sourceDiagnosisArtifactId: string | null;
    sourceDiagnosisTaskId: string | null;
  };
  notes: string[];
}

/**
 * PRI-858: strict shape check for the formation evidence block. Anything
 * malformed → the caller omits the whole block (an evidence projection is a
 * review aid; a partial one would misrepresent what the machine actually
 * saw). Deliberately does NOT carry raw artifact payloads or full lineage
 * arrays — only the bounded projection the Owner reads.
 */
function validateOwnerFormationEvidence(value: unknown): OwnerFormationEvidenceData | null {
  if (!isObject(value)) return null;
  const { provenance } = value;
  if (!isString(value.version)) return null;
  const sourcePainId = readNullableString(value, 'sourcePainId');
  if (!sourcePainId.valid) return null;
  if (!Array.isArray(value.notes)) return null;
  const notes: string[] = [];
  for (const note of value.notes) {
    if (!isString(note)) return null;
    notes.push(note);
  }
  if (!isObject(provenance)) return null;
  const dreamerId = readNullableString(provenance, 'sourceDreamerArtifactId');
  if (!dreamerId.valid || dreamerId.value === null) return null;
  const diagnosisArtifactId = readNullableString(provenance, 'sourceDiagnosisArtifactId');
  const diagnosisTaskId = readNullableString(provenance, 'sourceDiagnosisTaskId');
  if (!diagnosisArtifactId.valid || !diagnosisTaskId.valid) return null;

  const parsed: OwnerFormationEvidenceData = {
    version: value.version,
    sourcePainId: sourcePainId.value,
    provenance: {
      sourceDreamerArtifactId: dreamerId.value,
      sourceDiagnosisArtifactId: diagnosisArtifactId.value,
      sourceDiagnosisTaskId: diagnosisTaskId.value,
    },
    notes,
  };

  if (value.diagnosis !== undefined) {
    if (!isObject(value.diagnosis)) return null;
    const { diagnosis } = value;
    const rootCause = readNullableString(diagnosis, 'rootCause');
    const summary = readNullableString(diagnosis, 'summary');
    if (!rootCause.valid || !summary.valid) return null;
    if (!Array.isArray(diagnosis.evidence)) return null;
    const evidenceRows: OwnerFormationDiagnosisData['evidence'] = [];
    for (const entry of diagnosis.evidence) {
      if (!isObject(entry)) return null;
      const sourceRef = readNullableString(entry, 'sourceRef');
      const note = readNullableString(entry, 'note');
      if (!sourceRef.valid || sourceRef.value === null || !note.valid || note.value === null) return null;
      evidenceRows.push({ sourceRef: sourceRef.value, note: note.value });
    }
    parsed.diagnosis = { rootCause: rootCause.value, summary: summary.value, evidence: evidenceRows };
  }
  return parsed;
}

function readOwnerStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) return null;
  return value;
}

function validateOwnerDecisionReview(value: unknown): OwnerDecisionReviewData | null {
  if (!isObject(value) || !isObject(value.brief) || !isObject(value.evidence) || !isObject(value.capability)) return null;
  const { brief, evidence, capability } = value;
  if (brief.kind !== 'evaluator' && brief.kind !== 'rollout') return null;
  const requiredChanges = readOwnerStringArray(brief.requiredChanges);
  if (requiredChanges === null) return null;
  const parsedBrief: OwnerDecisionReviewData['brief'] = { kind: brief.kind, requiredChanges };
  if (brief.kind === 'evaluator') {
    if (!isObject(brief.principle) || !isObject(brief.implementation)) return null;
    const scope = readOwnerStringArray(brief.principle.scope);
    const affectedTools = readOwnerStringArray(brief.implementation.affectedTools);
    const risks = readOwnerStringArray(brief.implementation.risks);
    const strengths = readOwnerStringArray(brief.strengths);
    const concerns = readOwnerStringArray(brief.concerns);
    if (scope === null || affectedTools === null || risks === null || strengths === null || concerns === null) return null;
    parsedBrief.principle = { scope };
    for (const key of ['title', 'statement', 'rationale'] as const) {
      const candidate = brief.principle[key];
      if (candidate !== undefined && !isString(candidate)) return null;
      if (isString(candidate)) parsedBrief.principle[key] = candidate;
    }
    parsedBrief.implementation = { affectedTools, risks };
    if (brief.implementation.summary !== undefined && !isString(brief.implementation.summary)) return null;
    if (isString(brief.implementation.summary)) parsedBrief.implementation.summary = brief.implementation.summary;
    parsedBrief.strengths = strengths;
    parsedBrief.concerns = concerns;
    if (brief.score !== undefined && !isNumber(brief.score)) return null;
    if (isNumber(brief.score)) parsedBrief.score = brief.score;
    // PRI-704 / PRI-703 Phase 4 (评审修正): optional quality checklist —
    // strict five-item contract: schemaVersion must be exactly 1 and the five
    // known item ids must each appear EXACTLY once (the UI builds i18n keys
    // from the id; an unknown id would render an untranslated label, a
    // missing id an incomplete checklist). Anything else → omit the whole
    // checklist (older snapshots legitimately lack it; a partial one must
    // not masquerade as a review aid).
    if (brief.qualityChecklist !== undefined) {
      const KNOWN_IDS = ['understandability', 'evidence', 'actionability', 'generalization', 'boundary'] as const;
      const qc = brief.qualityChecklist;
      if (isObject(qc) && qc.schemaVersion === 1 && Array.isArray(qc.items)) {
        const validItems: { id: string; pass: boolean; note: string }[] = [];
        let shapeValid = true;
        const seen = new Set<string>();
        for (const entry of qc.items) {
          if (!isObject(entry) || !isString(entry.id)
            || typeof entry.pass !== 'boolean' || !isString(entry.note)) {
            shapeValid = false;
            break;
          }
          seen.add(entry.id);
          validItems.push({ id: entry.id, pass: entry.pass, note: entry.note });
        }
        const allKnownOnce = shapeValid
          && validItems.length === KNOWN_IDS.length
          && KNOWN_IDS.every((id) => seen.has(id));
        if (allKnownOnce) {
          parsedBrief.qualityChecklist = { schemaVersion: 1, items: validItems };
        }
      }
    }
    // PRI-858: formation evidence projection (optional, display-only). Absent
    // on legacy snapshots; malformed → omitted rather than half-rendered.
    if (brief.formationEvidence !== undefined) {
      const formationEvidence = validateOwnerFormationEvidence(brief.formationEvidence);
      if (formationEvidence !== null) parsedBrief.formationEvidence = formationEvidence;
    }
  } else {
    const risks = readOwnerStringArray(brief.risks);
    if (risks === null) return null;
    if (brief.summary !== undefined && !isString(brief.summary)) return null;
    if (isString(brief.summary)) parsedBrief.summary = brief.summary;
    parsedBrief.risks = risks;
  }
  if (evidence.completeness !== 'complete' && evidence.completeness !== 'partial' && evidence.completeness !== 'insufficient') return null;
  if (!isString(evidence.digest) || !Array.isArray(evidence.deterministicChecks) || !Array.isArray(evidence.items)) return null;
  const deterministicChecks: OwnerDecisionReviewData['evidence']['deterministicChecks'] = [];
  for (const entry of evidence.deterministicChecks) {
    if (!isObject(entry) || !isString(entry.check)
      || (entry.status !== 'passed' && entry.status !== 'failed' && entry.status !== 'not_run' && entry.status !== 'unavailable')) return null;
    deterministicChecks.push({ check: entry.check, status: entry.status });
  }
  const items: OwnerDecisionReviewData['evidence']['items'] = [];
  for (const entry of evidence.items) {
    if (!isObject(entry) || !isString(entry.evidenceClass) || !isString(entry.label) || !isString(entry.value)) return null;
    items.push({ evidenceClass: entry.evidenceClass, label: entry.label, value: entry.value });
  }
  if (!isObject(capability.acceptRequirement)) return null;
  const requirement = capability.acceptRequirement;
  if (requirement.kind !== 'none' && requirement.kind !== 'acknowledge_partial_evidence' && requirement.kind !== 'forbidden') return null;
  if (requirement.reasonCode !== undefined && !isString(requirement.reasonCode)) return null;
  return {
    brief: parsedBrief,
    evidence: { completeness: evidence.completeness, deterministicChecks, items, digest: evidence.digest },
    capability: { acceptRequirement: { kind: requirement.kind, ...(isString(requirement.reasonCode) ? { reasonCode: requirement.reasonCode } : {}) } },
  };
}

/**
 * 5B-E: rows the owner-decision list could not read. The server has produced
 * this since PR #2480 (`OwnerDecisionReadIssue`), but the browser parser
 * rebuilt the payload without it, so "nothing to decide" and "could not read"
 * stayed indistinguishable on the page.
 */
export interface OwnerDecisionReadIssueData {
  scope: 'rulecode_shadow';
  reason: 'owner_review_read_failed' | 'readiness_not_actionable' | 'shadow_scan_unavailable';
  count: number;
  sampleActivationIds: string[];
  detail?: string;
}

export interface OwnerDecisionsData {
  items: OwnerDecisionItemData[];
  total: number;
  generatedAt: string;
  /** rc-9: empty = no decision row was silently dropped by the server. */
  readIssues: OwnerDecisionReadIssueData[];
}

const OWNER_DECISION_READ_ISSUE_REASONS = new Set<string>([
  'owner_review_read_failed',
  'readiness_not_actionable',
  'shadow_scan_unavailable',
]);

function validateOwnerDecisionReadIssue(v: unknown): OwnerDecisionReadIssueData | null {
  if (!isObject(v)) return null;
  if (v.scope !== 'rulecode_shadow') return null;
  const { reason } = v;
  const { count } = v;
  if (!isString(reason) || !OWNER_DECISION_READ_ISSUE_REASONS.has(reason)) return null;
  if (!isNumber(count) || !Number.isInteger(count) || count <= 0) return null;
  if (!Object.hasOwn(v, 'sampleActivationIds') || !Array.isArray(v.sampleActivationIds)) return null;
  if (!v.sampleActivationIds.every((id) => typeof id === 'string')) return null;
  const issue: OwnerDecisionReadIssueData = {
    scope: 'rulecode_shadow',
    reason: reason as OwnerDecisionReadIssueData['reason'],
    count,
    sampleActivationIds: [...v.sampleActivationIds] as string[],
  };
  if (Object.hasOwn(v, 'detail')) {
    if (!isString(v.detail)) return null;
    issue.detail = v.detail;
  }
  return issue;
}

export function validateOwnerDecisionItem(v: unknown): OwnerDecisionItemData | null {
  if (!isObject(v)) return null;
  const {reviewKey} = v;
  const {kind} = v;
  const {taskId} = v;
  const {title} = v;
  const {summary} = v;
  const {reasonCode} = v;
  const {createdAt} = v;
  if (!isString(reviewKey) || !isString(kind) || !isString(taskId) || !isString(title)
    || !isString(summary) || !isString(reasonCode) || !isString(createdAt)) return null;
  if (!OWNER_DECISION_KINDS.has(kind)) return null;
  if (!Object.hasOwn(v, 'legacy') || !isBoolean(v.legacy)) return null;
  if (!Object.hasOwn(v, 'allowedActions') || !Array.isArray(v.allowedActions)) return null;
  for (const action of v.allowedActions) {
    if (typeof action !== 'string' || !OWNER_DECISION_ACTIONS.has(action)) return null;
  }
  if (!Object.hasOwn(v, 'expectedRevisionEpoch') || !isNumber(v.expectedRevisionEpoch)) return null;
  const { expectedRevisionEpoch } = v;
  const { expectedSourceRunId } = v;
  const { expectedSourceArtifactId } = v;
  const { expectedSourceArtifactHash } = v;
  if (!isString(expectedSourceRunId) || !isString(expectedSourceArtifactId) || !isString(expectedSourceArtifactHash)) return null;
  const item: OwnerDecisionItemData = {
    reviewKey,
    kind,
    taskId,
    title,
    summary,
    reasonCode,
    legacy: v.legacy,
    allowedActions: v.allowedActions,
    expectedRevisionEpoch,
    expectedSourceRunId,
    expectedSourceArtifactId,
    expectedSourceArtifactHash,
    createdAt,
  };
  if (Object.hasOwn(v, 'expectedEvidenceDigest')) {
    if (!isString(v.expectedEvidenceDigest)) return null;
    item.expectedEvidenceDigest = v.expectedEvidenceDigest;
  }
  if (Object.hasOwn(v, 'review')) {
    const review = validateOwnerDecisionReview(v.review);
    if (review === null) return null;
    if (item.expectedEvidenceDigest !== undefined && item.expectedEvidenceDigest !== review.evidence.digest) return null;
    item.review = review;
  }
  if (Object.hasOwn(v, 'evidenceUnavailableReason')) {
    if (!isString(v.evidenceUnavailableReason) || v.evidenceUnavailableReason.trim() === '') return null;
    item.evidenceUnavailableReason = v.evidenceUnavailableReason;
  }
  if ((kind === 'evaluator_review' || kind === 'rollout_review')
    && item.evidenceUnavailableReason === undefined
    && (item.expectedEvidenceDigest === undefined || item.review === undefined)) return null;
  if (Object.hasOwn(v, 'machineRecommendation')) {
    if (!isString(v.machineRecommendation)) return null;
    item.machineRecommendation = v.machineRecommendation;
  }
  if (Object.hasOwn(v, 'score')) {
    if (!isNumber(v.score)) return null;
    item.score = v.score;
  }
  if (Object.hasOwn(v, 'principleId')) {
    if (!isString(v.principleId)) return null;
    item.principleId = v.principleId;
  }
  return item;
}

export function validateOwnerDecisionsData(v: unknown): OwnerDecisionsData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'items') || !Array.isArray(v.items)) return null;
  const items: OwnerDecisionItemData[] = [];
  for (const entry of v.items) {
    const item = validateOwnerDecisionItem(entry);
    if (item === null) return null;
    items.push(item);
  }
  if (!Object.hasOwn(v, 'total') || !isNumber(v.total)) return null;
  if (!Object.hasOwn(v, 'generatedAt') || !isString(v.generatedAt)) return null;
  // 5B-E: absent → [] (older server); present-but-malformed → reject the whole
  // payload rather than render a partial list that looks complete.
  const readIssues: OwnerDecisionReadIssueData[] = [];
  if (Object.hasOwn(v, 'readIssues')) {
    if (!Array.isArray(v.readIssues)) return null;
    for (const entry of v.readIssues) {
      const issue = validateOwnerDecisionReadIssue(entry);
      if (issue === null) return null;
      readIssues.push(issue);
    }
  }
  return { items, total: v.total, generatedAt: v.generatedAt, readIssues };
}

export interface OwnerResolutionResultData {
  status: 'resolved';
  resolutionId: string;
  reviewKey: string;
  action: string;
  applied: boolean;
  runnerWillApply: boolean;
  effectiveDecision?: string;
  targetTaskId?: string;
  nextAction?: string;
}

export function validateOwnerResolutionResult(v: unknown): OwnerResolutionResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'status') || v.status !== 'resolved') return null;
  const { resolutionId } = v;
  const { reviewKey } = v;
  const { action } = v;
  if (!isString(resolutionId) || !isString(reviewKey) || !isString(action)) return null;
  if (!Object.hasOwn(v, 'applied') || !isBoolean(v.applied)) return null;
  if (!Object.hasOwn(v, 'runnerWillApply') || !isBoolean(v.runnerWillApply)) return null;
  const result: OwnerResolutionResultData = {
    status: 'resolved',
    resolutionId,
    reviewKey,
    action,
    applied: v.applied,
    runnerWillApply: v.runnerWillApply,
  };
  if (Object.hasOwn(v, 'effectiveDecision')) {
    if (!isString(v.effectiveDecision)) return null;
    result.effectiveDecision = v.effectiveDecision;
  }
  if (Object.hasOwn(v, 'targetTaskId')) {
    if (!isString(v.targetTaskId)) return null;
    result.targetTaskId = v.targetTaskId;
  }
  if (Object.hasOwn(v, 'nextAction')) {
    if (!isString(v.nextAction)) return null;
    result.nextAction = v.nextAction;
  }
  return result;
}
