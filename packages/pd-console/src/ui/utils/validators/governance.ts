/**
 * Owner governance view, owner-decision inbox/library and governance experience snapshot.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import type {
  GovernanceExperienceSnapshot,
  OwnerGovernanceView,
  OwnerDecisionViewCore,
} from '@principles/core/runtime';
import { hasOwnFields, isObject, isString, isStringEnum } from './primitives.js';

/**
 * PRI-1139 read-side whitelist for governance/owner-decision `schemaVersion`
 * values. Servers mint 'current'; responses minted before the cutover carry
 * the legacy '1' and stay valid reads. Kept local (not a core value import)
 * because this module ships in the browser bundle.
 */
const RUNTIME_CONTRACT_SCHEMA_VERSIONS: ReadonlySet<string> = new Set(['current', '1']);
function isRuntimeContractSchemaVersion(value: unknown): boolean {
  return typeof value === 'string' && RUNTIME_CONTRACT_SCHEMA_VERSIONS.has(value);
}

/** Browser-local structural type for the compact inbox response (SPEC §11.1). */
export interface OwnerDecisionInboxData {
  schemaVersion: 'current' | '1';
  generatedAt: string;
  totalPrinciples: number;
  groups: {
    decision: { principleId: string; decisionState: string; learnedPrinciple: { status: 'known'; text: string } | { status: 'unknown'; reasonText: string }; inbox: { group: string; attention: string }; blockerCodes: string[]; nextAction: { ownerText: string } }[];
    blocked: { principleId: string; decisionState: string; learnedPrinciple: { status: 'known'; text: string } | { status: 'unknown'; reasonText: string }; inbox: { group: string; attention: string }; blockerCodes: string[]; nextAction: { ownerText: string } }[];
    recovery: { principleId: string; decisionState: string; learnedPrinciple: { status: 'known'; text: string } | { status: 'unknown'; reasonText: string }; inbox: { group: string; attention: string }; blockerCodes: string[]; nextAction: { ownerText: string } }[];
  };
  historicalUnknown: { count: number; reasonText: string };
  degraded?: { reason: string; nextAction: string };
}

const governanceSourceTypes = new Set(['principle', 'artifact', 'task', 'run', 'approval', 'activation', 'trajectory']);
const governanceChannels = new Set(['prompt', 'code_tool_hook', 'defer_archive']);
const governanceHeadlineCodes = new Set(['governance.headline.owner_decision', 'governance.headline.recovery', 'governance.headline.revision', 'governance.headline.processing', 'governance.headline.active', 'governance.headline.unavailable', 'governance.headline.recorded']);
const governanceReasonCodes = new Set(['governance.reason.approval_pending', 'governance.reason.recovery_required', 'governance.reason.automatic_revision', 'governance.reason.processing', 'governance.reason.activation_active', 'governance.reason.data_incomplete', 'governance.reason.no_current_process']);
const governanceNextActionCodes = new Set(['governance.next.review', 'governance.next.inspect_recovery', 'governance.next.wait', 'governance.next.monitor', 'governance.next.inspect_data', 'governance.next.none']);
const lineageConfidences = new Set(['strong', 'weak', 'unknown']);
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function isGovernanceTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !timestampPattern.test(value)) return false;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return false;
  return parsed.toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'));
}

function isGovernanceSourceRef(value: unknown): boolean {
  return isObject(value) && hasOwnFields(value, ['type', 'id'])
    && isStringEnum(value.type, governanceSourceTypes) && typeof value.id === 'string' && value.id.length > 0;
}

function isGovernanceSourceRefs(value: unknown): boolean {
  return Array.isArray(value) && value.every(isGovernanceSourceRef);
}

function isDataQualityIssue(value: unknown): boolean {
  return isObject(value) && hasOwnFields(value, ['source', 'reasonCode', 'nextActionCode'])
    && isStringEnum(value.source, new Set(['ledger', 'artifact', 'task', 'approval', 'activation', 'trajectory', 'lineage']))
    && typeof value.reasonCode === 'string' && value.reasonCode.length > 0
    && typeof value.nextActionCode === 'string' && value.nextActionCode.length > 0
    && (!Object.hasOwn(value, 'sourceRef') || isGovernanceSourceRef(value.sourceRef));
}

function isTimelineEvent(value: unknown): boolean {
  return isObject(value) && hasOwnFields(value, ['code', 'recordedAt', 'summaryCode', 'sourceRef', 'lineageConfidence'])
    && isStringEnum(value.code, new Set(['pain_created', 'candidate_generated', 'review_started', 'revision_requested', 'revision_reopened', 'approved', 'rejected', 'activated', 'deactivated', 'failed', 'human_review']))
    && isGovernanceTimestamp(value.recordedAt)
    && (!Object.hasOwn(value, 'occurredAt') || isGovernanceTimestamp(value.occurredAt))
    && typeof value.summaryCode === 'string' && value.summaryCode.length > 0
    && isGovernanceSourceRef(value.sourceRef) && isStringEnum(value.lineageConfidence, lineageConfidences);
}

function isOwnerGovernanceView(value: unknown): value is OwnerGovernanceView {
  if (!isObject(value) || !hasOwnFields(value, ['schemaVersion', 'principleId', 'asOf', 'summary', 'principleState', 'process', 'automation', 'attention', 'activationSummary', 'timeline', 'sourceRefs', 'dataQuality'])) return false;
  if (!isRuntimeContractSchemaVersion(value.schemaVersion) || typeof value.principleId !== 'string' || value.principleId.length === 0 || !isGovernanceTimestamp(value.asOf)) return false;
  const {
    summary, principleState: principle, process, automation, attention,
    activationSummary: activation, dataQuality: quality,
  } = value;
  if (!isObject(summary) || !hasOwnFields(summary, ['headlineCode', 'reasonCode', 'nextActionCode', 'ownerActionRequired', 'sourceRefs'])
    || !isStringEnum(summary.headlineCode, governanceHeadlineCodes) || !isStringEnum(summary.reasonCode, governanceReasonCodes) || !isStringEnum(summary.nextActionCode, governanceNextActionCodes)
    || typeof summary.ownerActionRequired !== 'boolean' || !isGovernanceSourceRefs(summary.sourceRefs)
    || (Object.hasOwn(summary, 'safeReasonSummary') && (typeof summary.safeReasonSummary !== 'string' || summary.safeReasonSummary.length === 0))) return false;
  if (!isObject(principle) || !hasOwnFields(principle, ['value', 'sourceRefs'])
    || !isStringEnum(principle.value, new Set(['candidate', 'active', 'archived', 'deprecated', 'probation'])) || !isGovernanceSourceRefs(principle.sourceRefs)) return false;
  if (!isObject(process) || !hasOwnFields(process, ['sourceRefs']) || !isGovernanceSourceRefs(process.sourceRefs)
    || (Object.hasOwn(process, 'stage') && !isStringEnum(process.stage, new Set(['generating', 'reviewing', 'revising', 'approval', 'activation'])))
    || (Object.hasOwn(process, 'currentTaskKind') && !isStringEnum(process.currentTaskKind, new Set(['dreamer', 'philosopher', 'scribe', 'artificer', 'evaluator', 'rollout_reviewer'])))) return false;
  if (!isObject(automation) || !hasOwnFields(automation, ['state', 'sourceRefs'])
    || !isStringEnum(automation.state, new Set(['idle', 'queued', 'running', 'retry_scheduled', 'stalled'])) || !isGovernanceSourceRefs(automation.sourceRefs)) return false;
  if (!isObject(attention) || !hasOwnFields(attention, ['primary', 'items'])
    || !isStringEnum(attention.primary, new Set(['none', 'owner_required', 'recovery_required'])) || !Array.isArray(attention.items)
    || !attention.items.every(item => isObject(item) && hasOwnFields(item, ['kind', 'reasonCode', 'sourceRef'])
      && isStringEnum(item.kind, new Set(['owner_decision', 'recovery'])) && typeof item.reasonCode === 'string' && item.reasonCode.length > 0 && isGovernanceSourceRef(item.sourceRef))) return false;
  if (!isObject(activation) || !hasOwnFields(activation, ['state', 'channels', 'observedChannels', 'sourceRefs'])
    || !isStringEnum(activation.state, new Set(['none', 'active', 'partially_active', 'deactivated']))
    || !Array.isArray(activation.channels) || !activation.channels.every(channel => isStringEnum(channel, governanceChannels))
    || !Array.isArray(activation.observedChannels) || !activation.observedChannels.every(channel => isStringEnum(channel, governanceChannels))
    || !isGovernanceSourceRefs(activation.sourceRefs)) return false;
  return Array.isArray(value.timeline) && value.timeline.every(isTimelineEvent) && isGovernanceSourceRefs(value.sourceRefs)
    && isObject(quality) && hasOwnFields(quality, ['degraded', 'issues']) && typeof quality.degraded === 'boolean'
    && Array.isArray(quality.issues) && quality.issues.every(isDataQualityIssue);
}

export function validateOwnerGovernanceView(value: unknown): OwnerGovernanceView | null {
  return isOwnerGovernanceView(value) ? value : null;
}

// ── Owner Decision Experience v1 — browser-local structural validator ───────
//
// Mirrors the authoritative TypeBox contract in principles-core
// (owner-decision-view-contract.ts). Type-only import keeps the browser bundle
// free of the Node-oriented core barrel (same reason as the governance
// validator above, ERR-100).

const ownerDecisionStates = new Set(['needs_owner_decision', 'processing', 'blocked', 'recovery_needed', 'decided', 'no_action']);
const ownerInboxGroups = new Set(['decision', 'blocked', 'recovery', 'none']);
const ownerInboxAttention = new Set(['individual', 'aggregate', 'none']);

function isOwnerInboxItem(value: unknown): boolean {
  // Codex review P2 fix: the page dereferences item.inbox.attention,
  // item.principleId and item.nextAction.ownerText on every entry — a
  // malformed entry (e.g. `[null]` from a version-skewed server) must be
  // rejected here instead of crashing the render.
  if (!isObject(value) || !hasOwnFields(value, ['principleId', 'decisionState', 'learnedPrinciple', 'inbox', 'blockerCodes', 'nextAction'])) return false;
  if (!isString(value.principleId) || value.principleId.length === 0) return false;
  if (!isString(value.decisionState) || !ownerDecisionStates.has(value.decisionState)) return false;
  const principle = value.learnedPrinciple;
  if (!isObject(principle)) return false;
  if (principle.status === 'known') {
    if (!hasOwnFields(principle, ['text', 'sourceTier'])
      || !isString(principle.text) || principle.text.length === 0
      || !isString(principle.sourceTier)) return false;
  } else if (principle.status === 'unknown') {
    if (!hasOwnFields(principle, ['reasonText']) || !isString(principle.reasonText)) return false;
  } else return false;
  if (!isObject(value.inbox) || !hasOwnFields(value.inbox, ['group', 'attention'])
    || !isStringEnum(value.inbox.group, ownerInboxGroups)
    || !isStringEnum(value.inbox.attention, ownerInboxAttention)) return false;
  if (!Array.isArray(value.blockerCodes) || !value.blockerCodes.every(isString)) return false;
  return isObject(value.nextAction) && hasOwnFields(value.nextAction, ['ownerText'])
    && isString(value.nextAction.ownerText);
}

function isOwnerReason(value: unknown): boolean {
  if (!isObject(value) || !hasOwnFields(value, ['code', 'ownerText', 'sourceRefs'])) return false;
  if (!isString(value.code) || value.code.length === 0) return false;
  if (!isString(value.ownerText) || value.ownerText.length === 0) return false;
  if (!Array.isArray(value.sourceRefs)) return false;
  // PRI-875 (CodeRabbit P2): `count` is optional, but when present it must be
  // an integer ≥ 1 — a malformed value from a version-skewed server would
  // otherwise reach the UI and be interpolated into the `{{n}}` template.
  if (!hasOwnFields(value, ['count'])) return true;
  return typeof value.count === 'number' && Number.isInteger(value.count) && value.count >= 1;
}

function isOwnerAction(value: unknown): boolean {
  return isObject(value) && hasOwnFields(value, ['key', 'semantic', 'label', 'channel', 'confirmation', 'expectedConsequence'])
    && isString(value.key) && value.key.length > 0
    && isString(value.semantic) && value.semantic.length > 0
    && isString(value.label)
    && isObject(value.confirmation) && typeof value.confirmation.required === 'boolean' && isString(value.confirmation.text);
}

export function isOwnerDecisionViewCore(value: unknown): value is OwnerDecisionViewCore {
  if (!isObject(value) || !hasOwnFields(value, ['schemaVersion', 'principleId', 'asOf', 'sourceReadStatus', 'sourceReads',
    'incidentSummary', 'learnedPrinciple', 'rationale', 'applicability', 'nonApplicabilityOrUnknown', 'expectedBehavior',
    'currentEnforcement', 'evidenceSummary', 'uncertainty', 'risk', 'rollback', 'decisionState', 'decisionSubjects',
    'availableActions', 'blockers', 'nextAction', 'inbox', 'technicalDetails'])) return false;
  if (!isRuntimeContractSchemaVersion(value.schemaVersion) || !isString(value.principleId) || !isString(value.asOf)) return false;
  if (value.sourceReadStatus !== 'complete' && value.sourceReadStatus !== 'partial') return false;
  if (!isStringEnum(value.decisionState, ownerDecisionStates)) return false;
  if (!Array.isArray(value.availableActions) || !value.availableActions.every(isOwnerAction)) return false;
  if (!Array.isArray(value.blockers) || !value.blockers.every(item =>
    isObject(item) && hasOwnFields(item, ['subjectKey', 'kind', 'reason']) && isOwnerReason(item.reason))) return false;
  return isObject(value.nextAction) && hasOwnFields(value.nextAction, ['code', 'ownerText'])
    && isString(value.nextAction.ownerText)
    && isObject(value.inbox) && hasOwnFields(value.inbox, ['group', 'attention', 'reason']) && isOwnerReason(value.inbox.reason);
}

export function validateOwnerDecisionViewCore(value: unknown): OwnerDecisionViewCore | null {
  return isOwnerDecisionViewCore(value) ? value : null;
}

export function isOwnerDecisionInbox(value: unknown): value is OwnerDecisionInboxData {
  return isObject(value)
    && hasOwnFields(value, ['schemaVersion', 'generatedAt', 'totalPrinciples', 'groups', 'historicalUnknown'])
    && isRuntimeContractSchemaVersion(value.schemaVersion)
    && isString(value.generatedAt)
    && typeof value.totalPrinciples === 'number'
    && isObject(value.groups) && hasOwnFields(value.groups, ['decision', 'blocked', 'recovery'])
    && ['decision', 'blocked', 'recovery'].every((key) => {
      const group = (value.groups as Record<string, unknown>)[key];
      return Array.isArray(group) && group.every(isOwnerInboxItem);
    })
    && isObject(value.historicalUnknown) && typeof (value.historicalUnknown).count === 'number';
}

export function validateOwnerDecisionInbox(value: unknown): OwnerDecisionInboxData | null {
  return isOwnerDecisionInbox(value) ? value : null;
}

/** Browser-local structural type for the compact library projection (SPEC §11.2). */
export interface OwnerDecisionLibraryData {
  schemaVersion: 'current' | '1';
  generatedAt: string;
  entries: Record<string, {
    decisionState: string;
    learnedPrinciple: { status: 'known'; text: string; sourceTier: string } | { status: 'unknown'; reasonText: string };
  }>;
  degraded?: { reason: string };
}

function isOwnerDecisionLibraryEntry(value: unknown): boolean {
  return isObject(value) && hasOwnFields(value, ['decisionState', 'learnedPrinciple'])
    && isString(value.decisionState)
    && isObject(value.learnedPrinciple)
    && (value.learnedPrinciple.status === 'known'
      ? isString(value.learnedPrinciple.text) && isString(value.learnedPrinciple.sourceTier)
      : value.learnedPrinciple.status === 'unknown' && isString(value.learnedPrinciple.reasonText));
}

export function isOwnerDecisionLibrary(value: unknown): value is OwnerDecisionLibraryData {
  return isObject(value)
    && hasOwnFields(value, ['schemaVersion', 'generatedAt', 'entries'])
    && isRuntimeContractSchemaVersion(value.schemaVersion)
    && isString(value.generatedAt)
    && isObject(value.entries)
    && Object.values(value.entries).every(isOwnerDecisionLibraryEntry);
}

export function validateOwnerDecisionLibrary(value: unknown): OwnerDecisionLibraryData | null {
  return isOwnerDecisionLibrary(value) ? value : null;
}

// ── PRI-586: Governance Experience Snapshot v1.5.1 (browser-local validator) ──
// Mirrors the authoritative TypeBox contract in principles-core
// (governance-experience-contract.ts). Type-only import above keeps the client
// bundle free of the Node-oriented core barrel (ERR-100).

const governancePrimaryAttentions = new Set(['setup_required', 'owner_decision_required', 'recovery_required', 'degraded', 'background_processing', 'all_clear']);
const governanceExperienceReasonCodes = new Set([
  'governance.exp.reason.owner_identity_missing', 'governance.exp.reason.owner_identity_invalid',
  'governance.exp.reason.approval_pending',
  'governance.exp.reason.rulecode_owner_decision', 'governance.exp.reason.no_pending_decision',
  'governance.exp.reason.owner_decision_available', 'governance.exp.reason.break_glass_entry',
  'governance.exp.reason.recovery_required', 'governance.exp.reason.source_unavailable',
  'governance.exp.reason.config_invalid', 'governance.exp.reason.processing',
  'governance.exp.reason.workspace_clear', 'governance.exp.reason.workspace_empty',
]);
const governanceExperienceNextActionCodes = new Set([
  'governance.exp.next.configure_owner', 'governance.exp.next.review_approvals',
  'governance.exp.next.inspect_recovery', 'governance.exp.next.inspect_sources',
  'governance.exp.next.fix_config', 'governance.exp.next.monitor', 'governance.exp.next.none',
]);
const governanceObservedAuthorities = new Set(['operator_legacy', 'configured_owner', 'break_glass']);
const governanceActionKinds = new Set(['principle_approval', 'rulecode_owner_decision', 'emergency_pause']);
const governanceActivityCategories = new Set(['blocked', 'needs_recovery', 'needs_decision', 'processing']);
const governanceEnvironmentValues = new Set(['production', 'development', 'demo', 'test', 'unknown']);
const governanceEnvironmentSources = new Set(['workspace_config', 'missing']);
const governanceIssueGroupSources = new Set(['ledger', 'artifact', 'task', 'approval', 'activation', 'trajectory', 'lineage', 'workspace']);

function isGovernanceActivityItem(value: unknown): boolean {
  return isObject(value) && hasOwnFields(value, ['category', 'reasonCode', 'sourceRefs'])
    && isStringEnum(value.category, governanceActivityCategories)
    && typeof value.reasonCode === 'string' && value.reasonCode.length > 0
    && isGovernanceSourceRefs(value.sourceRefs)
    && (!Object.hasOwn(value, 'principleId') || (typeof value.principleId === 'string' && value.principleId.length > 0));
}

function isGovernanceActionReadiness(value: unknown): boolean {
  return isObject(value) && hasOwnFields(value, ['kind', 'observedAuthority', 'status', 'reasonCode', 'nextActionCode'])
    && isStringEnum(value.kind, governanceActionKinds)
    && isStringEnum(value.observedAuthority, governanceObservedAuthorities)
    && isStringEnum(value.status, new Set(['entry_conditions_met', 'blocked']))
    && isStringEnum(value.reasonCode, governanceExperienceReasonCodes)
    && isStringEnum(value.nextActionCode, governanceExperienceNextActionCodes);
}

function isEnvironmentContext(value: unknown): boolean {
  return isObject(value) && hasOwnFields(value, ['environment', 'source'])
    && isStringEnum(value.environment, governanceEnvironmentValues)
    && isStringEnum(value.source, governanceEnvironmentSources)
    && (!Object.hasOwn(value, 'configIssue') || (typeof value.configIssue === 'string' && value.configIssue.length > 0));
}

function isGovernanceExperienceSnapshot(value: unknown): value is GovernanceExperienceSnapshot {
  if (!isObject(value) || !hasOwnFields(value, ['schemaVersion', 'snapshotId', 'asOf', 'summary', 'readiness', 'activity', 'trustContext', 'dataQuality'])) return false;
  if (!isRuntimeContractSchemaVersion(value.schemaVersion) || typeof value.snapshotId !== 'string' || value.snapshotId.length === 0 || !isGovernanceTimestamp(value.asOf)) return false;
  const { summary, readiness, activity, trustContext, dataQuality } = value;
  if (!isObject(summary) || !hasOwnFields(summary, ['primaryAttention', 'headlineCode', 'reasonCode', 'nextActionCode'])
    || !isStringEnum(summary.primaryAttention, governancePrimaryAttentions)
    || typeof summary.headlineCode !== 'string' || summary.headlineCode.length === 0
    || !isStringEnum(summary.reasonCode, governanceExperienceReasonCodes)
    || !isStringEnum(summary.nextActionCode, governanceExperienceNextActionCodes)) return false;
  if (!isObject(readiness) || !hasOwnFields(readiness, ['authenticationMode', 'ownerIdentityConfiguration', 'governanceActions'])
    || !isStringEnum(readiness.authenticationMode, new Set(['authenticated', 'no_auth']))
    || !isStringEnum(readiness.ownerIdentityConfiguration, new Set(['configured', 'missing', 'invalid']))
    || !Array.isArray(readiness.governanceActions) || readiness.governanceActions.length !== 3
    || !readiness.governanceActions.every(isGovernanceActionReadiness)) return false;
  if (!isObject(activity) || !hasOwnFields(activity, ['primaryAttention', 'categories'])
    || !isStringEnum(activity.primaryAttention, governancePrimaryAttentions)
    || !Array.isArray(activity.categories)
    || !activity.categories.every((category: unknown) => isObject(category)
      && hasOwnFields(category, ['category', 'count', 'items', 'hasMore'])
      && isStringEnum(category.category, governanceActivityCategories)
      && typeof category.count === 'number' && Number.isInteger(category.count) && category.count >= 0
      && Array.isArray(category.items) && category.items.length <= 10 && category.items.every(isGovernanceActivityItem)
      && typeof category.hasMore === 'boolean')) return false;
  if (!isObject(trustContext) || !hasOwnFields(trustContext, ['environmentContext', 'lineageTransparency'])
    || !isEnvironmentContext(trustContext.environmentContext)
    || !isObject(trustContext.lineageTransparency)
    || !hasOwnFields(trustContext.lineageTransparency, ['confidence', 'strongViewCount', 'weakViewCount', 'unknownViewCount'])
    || !isStringEnum(trustContext.lineageTransparency.confidence, lineageConfidences)
    || [trustContext.lineageTransparency.strongViewCount, trustContext.lineageTransparency.weakViewCount, trustContext.lineageTransparency.unknownViewCount]
      .some(count => typeof count !== 'number' || !Number.isInteger(count) || count < 0)) return false;
  return isObject(dataQuality) && hasOwnFields(dataQuality, ['degraded', 'issueGroups', 'hasMore'])
    && typeof dataQuality.degraded === 'boolean' && typeof dataQuality.hasMore === 'boolean'
    && Array.isArray(dataQuality.issueGroups) && dataQuality.issueGroups.length <= 10
    && dataQuality.issueGroups.every((group: unknown) => isObject(group)
      && hasOwnFields(group, ['source', 'reasonCode', 'nextActionCode', 'count', 'sampleRefs'])
      && isStringEnum(group.source, governanceIssueGroupSources)
      && typeof group.reasonCode === 'string' && group.reasonCode.length > 0
      && typeof group.nextActionCode === 'string' && group.nextActionCode.length > 0
      && typeof group.count === 'number' && Number.isInteger(group.count) && group.count >= 1
      && isGovernanceSourceRefs(group.sampleRefs));
}

export function validateGovernanceExperienceSnapshot(value: unknown): GovernanceExperienceSnapshot | null {
  return isGovernanceExperienceSnapshot(value) ? value : null;
}
