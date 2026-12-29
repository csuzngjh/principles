/**
 * Activations, enforcement status, RuleCode owner review/mutation and lifecycle metrics.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import type { GlobalPauseControl } from '../../../shared/global-pause-contract.js';
import type {
  PromptActivationInjectionStatusWire,
  PromptInjectionRouteSummaryWire,
} from '../../../shared/prompt-injection-contract.js';
import {
  isBoolean,
  isNumber,
  isObject,
  isString,
  readNullableNumber,
  readNullableString,
  validateArray,
} from './primitives.js';
import {
  isPromptBudgetCapacitySource,
  isPromptBudgetCapacityStatus,
  isPromptBudgetFallbackReason,
  isPromptProductionRotation,
} from './prompt-injection.js';

export type ActivationEvaluabilityData =
  | { evaluable: true }
  | { evaluable: false; reasonCode: string }
  | { evaluable: 'unknown' };

/**
 * A present-but-malformed value must never read as "running": it degrades to
 * `unknown` ("cannot confirm"). Only an absent field means "not applicable".
 */
function validateEvaluability(v: unknown): ActivationEvaluabilityData {
  if (isObject(v) && Object.hasOwn(v, 'evaluable')) {
    if (v.evaluable === true) return { evaluable: true };
    if (v.evaluable === 'unknown') return { evaluable: 'unknown' };
    if (v.evaluable === false && Object.hasOwn(v, 'reasonCode') && isString(v.reasonCode) && v.reasonCode.length > 0) {
      return { evaluable: false, reasonCode: v.reasonCode };
    }
  }
  return { evaluable: 'unknown' };
}

export interface ActivationRecordData {
  reviewedPromptPreview?: string;
  activationId: string;
  artifactId: string;
  principleId: string;
  channel: string;
  action: string;
  targetRef: string;
  activatedAt: string | null;
  status: string;
  enforcement?: 'eligible' | 'safety_isolated';
  /** Gate verdict for active RulePolicy rules; absent for other activations. */
  evaluability?: ActivationEvaluabilityData;
  legacyDecisionUnknown?: boolean;
  ownerReviewDueAt?: string;
  /** PD_PROMPT_CAPACITY_V1 R-A3: injection status for live prompt activations. */
  promptInjection?: PromptActivationInjectionStatusWire;
  /**
   * 5B-D: server-side per-row degradation (e.g. the artifact behind this
   * activation no longer exists). The server has always produced this; the
   * browser whitelist dropped it, so a broken row looked healthy.
   */
  warning?: string;
}

const PROMPT_INJECTION_STATUS_KINDS: ReadonlySet<string> = new Set([
  'injectable', 'oversized', 'model_dependent', 'window_excluded', 'resolution_failed', 'route_unconfirmed',
]);

/** rc-1..rc-4: validate the per-activation injection status as untrusted input. */
function validatePromptActivationInjectionStatus(v: unknown): PromptActivationInjectionStatusWire | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'activationId') || !isString(v.activationId)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status) || !PROMPT_INJECTION_STATUS_KINDS.has(v.status)) return null;
  const result: PromptActivationInjectionStatusWire = { activationId: v.activationId, status: v.status as PromptActivationInjectionStatusWire['status'] };
  if (Object.hasOwn(v, 'inCurrentWindow') && typeof v.inCurrentWindow === 'boolean') result.inCurrentWindow = v.inCurrentWindow;
  if (Object.hasOwn(v, 'costChars') && typeof v.costChars === 'number' && Number.isInteger(v.costChars) && v.costChars >= 0) result.costChars = v.costChars;
  if (Object.hasOwn(v, 'budget') && typeof v.budget === 'number' && Number.isInteger(v.budget) && v.budget > 0) result.budget = v.budget;
  if (Object.hasOwn(v, 'budgetScope') && (v.budgetScope === 'selected_lines' || v.budgetScope === 'full_directive_context')) result.budgetScope = v.budgetScope;
  if (Object.hasOwn(v, 'route') && (v.route === 'legacy_trim' || v.route === 'shared_render')) result.route = v.route;
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) result.reason = v.reason;
  if (Object.hasOwn(v, 'perHostFits') && Array.isArray(v.perHostFits)) {
    const perHostFits: PromptActivationInjectionStatusWire['perHostFits'] = [];
    for (const entry of v.perHostFits) {
      if (!isObject(entry)) return null;
      if (
        (entry.hostKind !== 'openclaw' && entry.hostKind !== 'codex' && entry.hostKind !== 'workbuddy')
        || (entry.tierFit !== 'fits_all_tiers' && entry.tierFit !== 'model_dependent' && entry.tierFit !== 'exceeds_max_tier')
      ) return null;
      perHostFits.push({ hostKind: entry.hostKind, tierFit: entry.tierFit });
    }
    result.perHostFits = perHostFits;
  }
  return result;
}

/** One activation record — also the per-row validator of the all-hosts activations read. */
export function validateActivationRecord(v: unknown): ActivationRecordData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'activationId') || !isString(v.activationId)) return null;
  if (!Object.hasOwn(v, 'artifactId') || !isString(v.artifactId)) return null;
  if (!Object.hasOwn(v, 'principleId') || !isString(v.principleId)) return null;
  if (!Object.hasOwn(v, 'channel') || !isString(v.channel)) return null;
  if (!Object.hasOwn(v, 'action') || !isString(v.action)) return null;
  if (!Object.hasOwn(v, 'targetRef') || !isString(v.targetRef)) return null;
  const activatedAt = readNullableString(v, 'activatedAt');
  if (!activatedAt.valid) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  const enforcement = Object.hasOwn(v, 'enforcement') && (v.enforcement === 'eligible' || v.enforcement === 'safety_isolated')
    ? v.enforcement
    : undefined;
  return {
    activationId: v.activationId, artifactId: v.artifactId, principleId: v.principleId,
    channel: v.channel, action: v.action, targetRef: v.targetRef,
    activatedAt: activatedAt.value,
    ...(v.channel === 'prompt' && v.action === 'prompt_activate' && activatedAt.value
      && Object.hasOwn(v, 'reviewedPromptPreview') && isString(v.reviewedPromptPreview)
      && v.reviewedPromptPreview.trim() && v.reviewedPromptPreview.length <= 240
      && Array.from(v.reviewedPromptPreview).length <= 120
        ? { reviewedPromptPreview: v.reviewedPromptPreview.trim() } : {}),
    status: v.status,
    ...(enforcement ? { enforcement } : {}),
    ...(Object.hasOwn(v, 'evaluability') ? { evaluability: validateEvaluability(v.evaluability) } : {}),
    ...(Object.hasOwn(v, 'legacyDecisionUnknown') && v.legacyDecisionUnknown === true ? { legacyDecisionUnknown: true } : {}),
    ...(Object.hasOwn(v, 'ownerReviewDueAt') && isString(v.ownerReviewDueAt) ? { ownerReviewDueAt: v.ownerReviewDueAt } : {}),
    ...(Object.hasOwn(v, 'promptInjection')
      ? (() => { const s = validatePromptActivationInjectionStatus(v.promptInjection); return s !== null ? { promptInjection: s } : {}; })()
      : {}),
    // 5B-D: optional, but if the server sent a warning it must be a non-empty
    // string — a malformed value is dropped rather than rendered as "[object]".
    ...(Object.hasOwn(v, 'warning') && isString(v.warning) && v.warning.length > 0 ? { warning: v.warning } : {}),
  };
}

/**
 * PRI-1210: durable degraded-enforcement state for the workspace. `unknown`
 * means the marker could not be read — it is rendered as UNKNOWN, never as
 * healthy and never as zero.
 */
export interface EnforcementStatusData {
  state: 'healthy' | 'degraded' | 'unknown';
  markerPath?: string;
  reason?: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  occurrences?: number;
  unreadableReason?: string;
  nextAction?: string;
}

function validateEnforcementStatus(value: unknown): EnforcementStatusData | null {
  if (!isObject(value)) return null;
  const { state } = value;
  if (state !== 'healthy' && state !== 'degraded' && state !== 'unknown') return null;
  const result: EnforcementStatusData = { state };
  if (isString(value.markerPath) && value.markerPath.length > 0) result.markerPath = value.markerPath;
  if (isString(value.reason) && value.reason.length > 0) result.reason = value.reason;
  if (isString(value.firstSeenAt) && value.firstSeenAt.length > 0) result.firstSeenAt = value.firstSeenAt;
  if (isString(value.lastSeenAt) && value.lastSeenAt.length > 0) result.lastSeenAt = value.lastSeenAt;
  if (typeof value.occurrences === 'number' && Number.isSafeInteger(value.occurrences) && value.occurrences >= 0) result.occurrences = value.occurrences;
  if (isString(value.unreadableReason) && value.unreadableReason.length > 0) result.unreadableReason = value.unreadableReason;
  if (isString(value.nextAction) && value.nextAction.length > 0) result.nextAction = value.nextAction;
  // A state that claims degraded/unknown must carry its explanation; a
  // malformed payload is dropped by the caller rather than rendered as healthy.
  if (state === 'degraded' && result.reason === undefined) return null;
  if (state === 'unknown' && result.unreadableReason === undefined) return null;
  return result;
}

export interface ActivationsData {
  activations: ActivationRecordData[];
  status: string;
  reason?: string;
  nextAction?: string;
  promptInjectionRoute?: PromptInjectionRouteSummaryWire;
  enforcement?: EnforcementStatusData;
  globalPause?: GlobalPauseControl;
}

function validateGlobalPause(raw: unknown): GlobalPauseControl {
  const unknown: GlobalPauseControl = { status: 'unknown', canPause: false };
  if (!isObject(raw) || !Object.hasOwn(raw, 'status')) return unknown;
  if (raw.status === 'clear' || raw.status === 'unknown') {
    if (!Object.hasOwn(raw, 'canPause') || !isBoolean(raw.canPause)) return unknown;
    return { status: raw.status, canPause: raw.canPause };
  }
  if (raw.status !== 'paused' || !Object.hasOwn(raw, 'release')) return unknown;
  const { release: binding } = raw;
  if (binding === null) return { status: 'paused', release: null };
  if (!isObject(binding) || !Object.hasOwn(binding, 'pauseId') || !Object.hasOwn(binding, 'version')
    || !isString(binding.pauseId) || !binding.pauseId.trim() || !isNumber(binding.version)
    || !Number.isSafeInteger(binding.version) || binding.version < 1) return unknown;
  return { status: 'paused', release: { pauseId: binding.pauseId, version: binding.version } };
}

export function validateActivations(v: unknown): ActivationsData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'activations') || !Array.isArray(v.activations)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  const activations = validateArray(v.activations, validateActivationRecord);
  if (activations === null) return null;
  const result: ActivationsData = { activations, status: v.status };
  if (Object.hasOwn(v, 'globalPause')) result.globalPause = validateGlobalPause(v.globalPause);
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) result.reason = v.reason;
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) result.nextAction = v.nextAction;
  // PRI-1210: drop-on-invalid like the other optional facts. A missing field
  // (older server) renders as "unknown" in the UI, never as healthy.
  if (Object.hasOwn(v, 'enforcement')) {
    const enforcement = validateEnforcementStatus(v.enforcement);
    if (enforcement !== null) result.enforcement = enforcement;
  }
  if (Object.hasOwn(v, 'promptInjectionRoute') && isObject(v.promptInjectionRoute)) {
    const route = v.promptInjectionRoute;
    if (route.status === 'confirmed' || route.status === 'unconfirmed') {
      // PRI-1137: `flagEnabled` is retired from the route contract — no flag
      // selects a prompt-injection route any more.
      const summary: PromptInjectionRouteSummaryWire = { status: route.status };
      if (Object.hasOwn(route, 'hostKind') && (route.hostKind === 'openclaw' || route.hostKind === 'codex' || route.hostKind === 'workbuddy')) summary.hostKind = route.hostKind;
      if (Object.hasOwn(route, 'route') && (route.route === 'legacy_trim' || route.route === 'shared_render')) summary.route = route.route;
      if (Object.hasOwn(route, 'unconfirmedReason') && isString(route.unconfirmedReason)) summary.unconfirmedReason = route.unconfirmedReason;
      if (Object.hasOwn(route, 'nextAction') && isString(route.nextAction)) summary.nextAction = route.nextAction;
      if (Object.hasOwn(route, 'globalReason') && isString(route.globalReason)) summary.globalReason = route.globalReason;
      // PRI-1017: runtime budget observation timestamp the per-row budget
      // figures were computed under (additive, drop-on-invalid).
      if (Object.hasOwn(route, 'budgetObservedAt') && isString(route.budgetObservedAt) && route.budgetObservedAt.length > 0 && Number.isFinite(Date.parse(route.budgetObservedAt))) {
        summary.budgetObservedAt = route.budgetObservedAt;
      }
      if (Object.hasOwn(route, 'budgetCapacitySource') && isPromptBudgetCapacitySource(route.budgetCapacitySource)) {
        summary.budgetCapacitySource = route.budgetCapacitySource;
      }
      if (Object.hasOwn(route, 'budgetCapacityStatus') && isPromptBudgetCapacityStatus(route.budgetCapacityStatus)) {
        summary.budgetCapacityStatus = route.budgetCapacityStatus;
      }
      if (Object.hasOwn(route, 'budgetContextWindowTokens') && typeof route.budgetContextWindowTokens === 'number'
        && Number.isInteger(route.budgetContextWindowTokens) && route.budgetContextWindowTokens > 0) {
        summary.budgetContextWindowTokens = route.budgetContextWindowTokens;
      }
      if (Object.hasOwn(route, 'budgetFallbackReason') && isPromptBudgetFallbackReason(route.budgetFallbackReason)) {
        summary.budgetFallbackReason = route.budgetFallbackReason;
      }
      // PRI-1137: rotation truth of the ONE shared route. Final review P1-1:
      // three-state string ('rotates'|'does_not_rotate'|'unknown'); absent
      // behaves as 'unknown' (the pre-fix boolean payloads degrade to the
      // no-single-conclusion copy, never to FIFO).
      if (Object.hasOwn(route, 'productionRotation') && isPromptProductionRotation(route.productionRotation)) {
        summary.productionRotation = route.productionRotation;
      }
      result.promptInjectionRoute = summary;
    }
  }
  return result;
}

export interface DisableActivationData {
  activationId: string;
  status: string;
}

export interface RuleCodePromotionCriterionData {
  criterionId: string;
  kind: 'hard_check' | 'evidence';
  status: 'passed' | 'failed' | 'not_evaluated';
  reasonCode?: string;
  current?: number | null;
  threshold?: number;
  shortfall?: number;
}

export interface RuleCodeOwnerReviewData {
  activation: { activationId: string; artifactId: string; action: string };
  artifact: { artifactId: string; digest: string; content: Record<string, unknown> | null };
  readiness: { status: 'ready' | 'evidence_insufficient' | 'blocked' | 'unavailable'; evaluationId: string; failedChecks: { checkId: string; reasonCode: string }[]; criteria?: RuleCodePromotionCriterionData[]; evidenceSnapshot: { snapshotDigest: string; shadowSummary: RuleCodeShadowSummaryData; safetyGateResults: { checkId: string; status: 'passed' | 'failed'; reasonCode?: string }[] } };
  controlState: { enforcement: 'eligible' | 'safety_isolated'; version: number } | null;
  globalPause: { pauseId: string; status: 'paused' | 'released'; version: number } | null;
  decisions: RuleCodeOwnerDecisionData[];
  ownerDecisionEnabled: boolean;
  runtimeCapability: { hostRuntimeVersion: string; shadowEvidence: boolean };
  liveMetrics: { last24Hours: RuleCodeTelemetryWindowData; last7Days: RuleCodeTelemetryWindowData; representativeSamples: { toolName: string; decision: string; pathCategory: string }[] };
  behaviorDrift: { approvedBlockRate: number | null; liveBlockRate: number | null; delta: number | null };
  /**
   * SPEC-PD-RULE-POLICY-IMPACT-001 R1. `policyEnforcement` is the level the gate
   * loads for this rule (null when none is). `policyEnforcementOptions` is what
   * the server accepts, passed through unparsed: the page parses it with
   * `parsePolicyEnforcementOptions`, so an unreadable judgement is never a default.
   */
  policyEnforcement: RuleCodePolicyEnforcementData | null;
  repairHost?: string;
  policyEnforcementOptions?: unknown;
}

export interface RuleCodePolicyEnforcementData {
  start: 'observe' | 'remind' | 'block' | 'pushback';
  escalateAfterReminders: number | null;
  waiverQuota: number;
}

/** The same shape rule-policy-gate validates, read without importing a page module. */
function validatePolicyEnforcementValue(v: unknown): RuleCodePolicyEnforcementData | null {
  if (!isObject(v)) return null;
  if (v.start !== 'observe' && v.start !== 'remind' && v.start !== 'block' && v.start !== 'pushback') return null;
  if (!isNumber(v.waiverQuota) || !Number.isInteger(v.waiverQuota) || v.waiverQuota < 0 || v.waiverQuota > 3) return null;
  if (v.escalateAfterReminders !== null && (!isNumber(v.escalateAfterReminders) || !Number.isInteger(v.escalateAfterReminders) || v.escalateAfterReminders < 1 || v.escalateAfterReminders > 5)) return null;
  if (v.start !== 'remind' && v.escalateAfterReminders !== null) return null;
  return { start: v.start, escalateAfterReminders: v.escalateAfterReminders, waiverQuota: v.waiverQuota };
}

interface RuleCodeOwnerDecisionData {
  decisionId: string;
  decision: string;
  principalKind: string;
  actorId: string;
  authenticationMethod: string;
  reasonCode: string;
  note: string | null;
  decidedAt: string;
}

interface RuleCodeShadowSummaryData {
  observed: number | null;
  matched: number | null;
  wouldBlock: number | null;
  wouldAllow: number | null;
  requireApproval: number | null;
  autoCorrect: number | null;
  errors: number | null;
  neutralControl: number | null;
  firstObservedAt: string | null;
  lastObservedAt: string | null;
  unavailableReason?: string;
}

interface RuleCodeTelemetryWindowData {
  eligible: number | null;
  matched: number | null;
  blocked: number | null;
  /** PRI-1211 secondary figure: raw unhealthy event rows. */
  unhealthy: number | null;
  /** PRI-1211 primary figure: distinct fault signatures (null = not derivable). */
  unhealthySignatures: number | null;
  unhealthySignatureStatus: 'ok' | 'undedupable' | 'unknown';
  circuitTrips: number;
  toolDistribution: Record<string, number> | null;
}

function validateTelemetryWindow(value: unknown): RuleCodeTelemetryWindowData | null {
  if (!isObject(value)) return null;
  const keys = ['eligible', 'matched', 'blocked', 'unhealthy'] as const;
  if (!keys.every(key => value[key] === null || isNumber(value[key])) || !isNumber(value.circuitTrips)) return null;
  if (value.toolDistribution !== null && (!isObject(value.toolDistribution) || !Object.values(value.toolDistribution).every(isNumber))) return null;
  // PRI-1211: the signature figure is additive. An older payload (or a
  // contradictory one) degrades to `unknown`/null — it is NEVER coerced to 0
  // and never filled with the raw row count.
  const rawStatus = value.unhealthySignatureStatus;
  const status: RuleCodeTelemetryWindowData['unhealthySignatureStatus'] =
    rawStatus === 'ok' || rawStatus === 'undedupable' || rawStatus === 'unknown' ? rawStatus : 'unknown';
  const signatures = typeof value.unhealthySignatures === 'number' && Number.isInteger(value.unhealthySignatures) && value.unhealthySignatures >= 0 && status !== 'unknown'
    ? value.unhealthySignatures
    : null;
  return {
    eligible: typeof value.eligible === 'number' ? value.eligible : null,
    matched: typeof value.matched === 'number' ? value.matched : null,
    blocked: typeof value.blocked === 'number' ? value.blocked : null,
    unhealthy: typeof value.unhealthy === 'number' ? value.unhealthy : null,
    unhealthySignatures: signatures,
    unhealthySignatureStatus: status,
    circuitTrips: value.circuitTrips,
    toolDistribution: isObject(value.toolDistribution) ? Object.fromEntries(Object.entries(value.toolDistribution).filter((entry): entry is [string, number] => typeof entry[1] === 'number')) : null,
  };
}

function validateRuleCodeDecision(value: unknown): RuleCodeOwnerDecisionData | null {
  if (!isObject(value) || !isString(value.decisionId) || !isString(value.decision)
    || !isObject(value.principal) || !isString(value.principal.kind)
    || !isObject(value.authentication) || !isString(value.authentication.method)
    || !isString(value.reasonCode) || (value.note !== null && !isString(value.note))
    || !isString(value.decidedAt)) return null;
  const actorId = typeof value.principal.ownerId === 'string'
    ? value.principal.ownerId
    : typeof value.principal.policyVersion === 'string'
      ? value.principal.policyVersion
      : typeof value.principal.reason === 'string' ? value.principal.reason : value.principal.kind;
  return {
    decisionId: value.decisionId,
    decision: value.decision,
    principalKind: value.principal.kind,
    actorId,
    authenticationMethod: value.authentication.method,
    reasonCode: value.reasonCode,
    note: typeof value.note === 'string' ? value.note : null,
    decidedAt: value.decidedAt,
  };
}

function validatePromotionCriterion(value: unknown): RuleCodePromotionCriterionData | null {
  if (!isObject(value) || !isString(value.criterionId)) return null;
  if (value.kind !== 'hard_check' && value.kind !== 'evidence') return null;
  if (value.status !== 'passed' && value.status !== 'failed' && value.status !== 'not_evaluated') return null;
  if (Object.hasOwn(value, 'reasonCode') && !isString(value.reasonCode)) return null;
  if (Object.hasOwn(value, 'current') && value.current !== null && !isNumber(value.current)) return null;
  if (Object.hasOwn(value, 'threshold') && !isNumber(value.threshold)) return null;
  if (Object.hasOwn(value, 'shortfall') && !isNumber(value.shortfall)) return null;
  return {
    criterionId: value.criterionId,
    kind: value.kind,
    status: value.status,
    ...(isString(value.reasonCode) ? { reasonCode: value.reasonCode } : {}),
    ...(Object.hasOwn(value, 'current') ? { current: typeof value.current === 'number' ? value.current : null } : {}),
    ...(isNumber(value.threshold) ? { threshold: value.threshold } : {}),
    ...(isNumber(value.shortfall) ? { shortfall: value.shortfall } : {}),
  };
}

export function validateRuleCodeOwnerReview(v: unknown): RuleCodeOwnerReviewData | null {
  if (!isObject(v) || !isObject(v.activation) || !isObject(v.artifact) || !isObject(v.readiness)) return null;
  const { activation, artifact, readiness } = v;
  if (!isString(activation.activationId) || !isString(activation.artifactId) || !isString(activation.action)
    || !isString(artifact.artifactId) || !isString(artifact.digest)
    || (artifact.content !== null && !isObject(artifact.content))
    || !isString(readiness.status) || !['ready', 'evidence_insufficient', 'blocked', 'unavailable'].includes(readiness.status)
    || !isString(readiness.evaluationId) || !Array.isArray(readiness.failedChecks)
    || !readiness.failedChecks.every(item => isObject(item) && isString(item.checkId) && isString(item.reasonCode))
    || !isObject(readiness.evidenceSnapshot) || !isString(readiness.evidenceSnapshot.snapshotDigest)
    || !isObject(readiness.evidenceSnapshot.shadowSummary) || !Array.isArray(readiness.evidenceSnapshot.safetyGateResults)
    || !readiness.evidenceSnapshot.safetyGateResults.every(item => isObject(item) && isString(item.checkId) && (item.status === 'passed' || item.status === 'failed') && (!Object.hasOwn(item, 'reasonCode') || isString(item.reasonCode)))) return null;
  const summary = readiness.evidenceSnapshot.shadowSummary;
  const summaryCounts = ['observed', 'matched', 'wouldBlock', 'wouldAllow', 'requireApproval', 'autoCorrect', 'errors', 'neutralControl'] as const;
  if (!summaryCounts.every(key => summary[key] === null || isNumber(summary[key]))) return null;
  if (![summary.firstObservedAt, summary.lastObservedAt].every(value => value === null || isString(value))) return null;
  if (Object.hasOwn(summary, 'unavailableReason') && !isString(summary.unavailableReason)) return null;
  let controlState: RuleCodeOwnerReviewData['controlState'] = null;
  if (v.controlState !== null) { if (!isObject(v.controlState) || (v.controlState.enforcement !== 'eligible' && v.controlState.enforcement !== 'safety_isolated') || !isNumber(v.controlState.version)) return null; controlState = { enforcement: v.controlState.enforcement, version: v.controlState.version }; }
  let globalPause: RuleCodeOwnerReviewData['globalPause'] = null;
  if (v.globalPause !== null) { if (!isObject(v.globalPause) || !isString(v.globalPause.pauseId) || (v.globalPause.status !== 'paused' && v.globalPause.status !== 'released') || !isNumber(v.globalPause.version)) return null; globalPause = { pauseId: v.globalPause.pauseId, status: v.globalPause.status, version: v.globalPause.version }; }
  if (!isBoolean(v.ownerDecisionEnabled)) return null;
  if (!Array.isArray(v.decisions) || !isObject(v.runtimeCapability) || !isString(v.runtimeCapability.hostRuntimeVersion) || !isBoolean(v.runtimeCapability.shadowEvidence) || !isObject(v.liveMetrics) || !Array.isArray(v.liveMetrics.representativeSamples) || !v.liveMetrics.representativeSamples.every(sample => isObject(sample) && isString(sample.toolName) && isString(sample.decision) && isString(sample.pathCategory)) || !isObject(v.behaviorDrift)) return null;
  const {behaviorDrift} = v;
  const decisions = v.decisions.map(validateRuleCodeDecision); if (decisions.some(decision => decision === null)) return null;
  const driftKeys = ['approvedBlockRate', 'liveBlockRate', 'delta'] as const;
  if (!driftKeys.every(key => behaviorDrift[key] === null || isNumber(behaviorDrift[key]))) return null;
  const last24Hours = validateTelemetryWindow(v.liveMetrics.last24Hours); const last7Days = validateTelemetryWindow(v.liveMetrics.last7Days); if (!last24Hours || !last7Days) return null;
  const readinessStatus = readiness.status === 'ready' || readiness.status === 'evidence_insufficient' || readiness.status === 'blocked' || readiness.status === 'unavailable' ? readiness.status : null;
  const shadowSummary: RuleCodeShadowSummaryData = {
    observed: typeof summary.observed === 'number' ? summary.observed : null,
    matched: typeof summary.matched === 'number' ? summary.matched : null,
    wouldBlock: typeof summary.wouldBlock === 'number' ? summary.wouldBlock : null,
    wouldAllow: typeof summary.wouldAllow === 'number' ? summary.wouldAllow : null,
    requireApproval: typeof summary.requireApproval === 'number' ? summary.requireApproval : null,
    autoCorrect: typeof summary.autoCorrect === 'number' ? summary.autoCorrect : null,
    errors: typeof summary.errors === 'number' ? summary.errors : null,
    neutralControl: typeof summary.neutralControl === 'number' ? summary.neutralControl : null,
    firstObservedAt: typeof summary.firstObservedAt === 'string' ? summary.firstObservedAt : null,
    lastObservedAt: typeof summary.lastObservedAt === 'string' ? summary.lastObservedAt : null,
    ...(typeof summary.unavailableReason === 'string' ? { unavailableReason: summary.unavailableReason } : {}),
  };
  if (readinessStatus === null) return null;
  // Criteria stay optional: an older server payload (or a readiness result the
  // core did not project) must remain valid; when present, every entry is
  // validated so a malformed projection is rejected rather than half-rendered.
  const criteria = readiness.criteria === undefined
    ? undefined
    : Array.isArray(readiness.criteria)
      ? readiness.criteria.map(validatePromotionCriterion)
      : null;
  if (criteria === null || (criteria !== undefined && criteria.some(item => item === null))) return null;
  // SPEC-PD-RULE-POLICY-IMPACT-001 R1: an older server sends neither field; a server that sends
  // the level must send a whole one, and the options must at least be an object.
  if (v.policyEnforcementOptions !== undefined && !isObject(v.policyEnforcementOptions)) return null;
  let policyEnforcement: RuleCodePolicyEnforcementData | null = null;
  if (v.policyEnforcement !== undefined && v.policyEnforcement !== null) {
    policyEnforcement = validatePolicyEnforcementValue(v.policyEnforcement);
    if (policyEnforcement === null) return null;
  }
  return {
    activation: { activationId: activation.activationId, artifactId: activation.artifactId, action: activation.action },
    artifact: { artifactId: artifact.artifactId, digest: artifact.digest, content: artifact.content },
    readiness: { status: readinessStatus, evaluationId: readiness.evaluationId, failedChecks: readiness.failedChecks.map(item => ({ checkId: item.checkId, reasonCode: item.reasonCode })), ...(criteria !== undefined ? { criteria: criteria.filter((item): item is RuleCodePromotionCriterionData => item !== null) } : {}), evidenceSnapshot: { snapshotDigest: readiness.evidenceSnapshot.snapshotDigest, shadowSummary, safetyGateResults: readiness.evidenceSnapshot.safetyGateResults.map(item => ({ checkId: item.checkId, status: item.status, ...(typeof item.reasonCode === 'string' ? { reasonCode: item.reasonCode } : {}) })) } },
    controlState, globalPause, decisions: decisions.filter((decision): decision is RuleCodeOwnerDecisionData => decision !== null), ownerDecisionEnabled: v.ownerDecisionEnabled,
    runtimeCapability: { hostRuntimeVersion: v.runtimeCapability.hostRuntimeVersion, shadowEvidence: v.runtimeCapability.shadowEvidence },
    liveMetrics: { last24Hours, last7Days, representativeSamples: v.liveMetrics.representativeSamples.map(sample => ({ toolName: sample.toolName, decision: sample.decision, pathCategory: sample.pathCategory })) },
    behaviorDrift: {
      approvedBlockRate: typeof behaviorDrift.approvedBlockRate === 'number' ? behaviorDrift.approvedBlockRate : null,
      liveBlockRate: typeof behaviorDrift.liveBlockRate === 'number' ? behaviorDrift.liveBlockRate : null,
      delta: typeof behaviorDrift.delta === 'number' ? behaviorDrift.delta : null,
    },
    policyEnforcement,
    ...(typeof v.repairHost === 'string' ? { repairHost: v.repairHost } : {}),
    ...(v.policyEnforcementOptions === undefined ? {} : { policyEnforcementOptions: v.policyEnforcementOptions }),
  };
}

export interface RuleCodeMutationData { shadowActivationId?: string; sourceActivationId?: string; decisionId?: string; activationId?: string; status?: string; pauseId?: string; version?: number }
export function validateRuleCodeMutation(v: unknown): RuleCodeMutationData | null {
  if (!isObject(v)) return null; const result: RuleCodeMutationData = {};
  for (const key of ['decisionId', 'activationId', 'status', 'pauseId', 'shadowActivationId', 'sourceActivationId'] as const) { if (Object.hasOwn(v, key)) { if (!isString(v[key])) return null; result[key] = v[key]; } }
  if (Object.hasOwn(v, 'version')) { if (!isNumber(v.version)) return null; result.version = v.version; }
  return result;
}

export function validateDisableActivation(v: unknown): DisableActivationData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'activationId') || !isString(v.activationId)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  return { activationId: v.activationId, status: v.status };
}

export interface LifecycleAdherenceData {
  insufficientData: boolean;
  rate: number | null;
  note: string;
}

function validateLifecycleAdherence(v: unknown): LifecycleAdherenceData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'insufficientData') || !isBoolean(v.insufficientData)) return null;
  const rate = readNullableNumber(v, 'rate');
  if (!rate.valid) return null;
  if (!Object.hasOwn(v, 'note') || !isString(v.note)) return null;
  return {
    insufficientData: v.insufficientData,
    rate: rate.value,
    note: v.note,
  };
}

export interface LifecycleRuleMetricData {
  ruleId: string;
  triggered: number;
  lastTriggeredAt: string | null;
}

function validateLifecycleRuleMetric(v: unknown): LifecycleRuleMetricData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ruleId') || !isString(v.ruleId)) return null;
  if (!Object.hasOwn(v, 'triggered') || !isNumber(v.triggered)) return null;
  const lastTriggeredAt = readNullableString(v, 'lastTriggeredAt');
  if (!lastTriggeredAt.valid) return null;
  return {
    ruleId: v.ruleId, triggered: v.triggered,
    lastTriggeredAt: lastTriggeredAt.value,
  };
}

export interface LifecycleMetricsData {
  principleId: string;
  adherence: LifecycleAdherenceData;
  ruleMetrics: LifecycleRuleMetricData[];
}

export function validateLifecycleMetrics(v: unknown): LifecycleMetricsData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principleId') || !isString(v.principleId)) return null;
  if (!Object.hasOwn(v, 'adherence')) return null;
  const adherence = validateLifecycleAdherence(v.adherence);
  if (adherence === null) return null;
  if (!Object.hasOwn(v, 'ruleMetrics') || !Array.isArray(v.ruleMetrics)) return null;
  const ruleMetrics = validateArray(v.ruleMetrics, validateLifecycleRuleMetric);
  if (ruleMetrics === null) return null;
  return { principleId: v.principleId, adherence, ruleMetrics };
}
