/**
 * Runtime validators for untrusted API response data.
 *
 * These validators follow the Runtime Contract Rules (ERR-001/005/009/013):
 * - All input is treated as `unknown` (Rule 1)
 * - No `as` type assertions to bypass validation (Rule 2)
 * - Required fields fail loud when missing (Rule 3)
 * - Uses `Object.hasOwn()` for untrusted object keys (Rule 5)
 * - Graceful degradation includes a reason (Rule 9)
 */
import type { GovernanceExperienceSnapshot, OwnerGovernanceView, OwnerDecisionViewCore } from '@principles/core/runtime';
import type {
  CompatibilityScanEvidenceView,
  CompatibilityScanUnscannableView,
  CompatibilityScanViewData,
} from '../../shared/compatibility-scan-contract.js';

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

// PRI-613: feedback submit-ladder data shapes derive from the canonical shared
// schema contract via `import type` ONLY — a runtime import would bundle
// @sinclair/typebox into the browser (~850KB, measured; SPEC §10.5 stop
// condition). The runtime const FEEDBACK_CHANNEL_IDS lives in a separate
// dependency-free module so browser code can check channel IDs safely.
import { FEEDBACK_CHANNEL_IDS } from '../../shared/feedback-channel-ids.js';
import type { FeedbackChannelId } from '../../shared/feedback-channel-ids.js';
import type {
  FeedbackChannelStatus,
  FeedbackChannelsData,
  FeedbackSubmitResult,
} from '../../shared/feedback-contract.js';

export type { FeedbackChannelId, FeedbackChannelStatus, FeedbackChannelsData, FeedbackSubmitResult };

// PRI-908: the injection-budget forecast shape has one authority in shared/, too.
import type {
  PromptBudgetCapacitySourceWire,
  PromptBudgetCapacityStatusWire,
  PromptBudgetFallbackReasonWire,
  PromptInjectionBudgetStatus,
  PromptInjectionPerHostForecast,
  PromptActivationInjectionStatusWire,
  PromptInjectionRouteSummaryWire,
  PromptProductionRotationName,
} from '../../shared/prompt-injection-contract.js';
export type { PromptInjectionBudgetStatus };

// ── Primitive guards ──────────────────────────────────────────────────────────

function isString(v: unknown): v is string {
  return typeof v === 'string';
}

function isNumber(v: unknown): v is number {
  return typeof v === 'number' && !Number.isNaN(v);
}

function isBoolean(v: unknown): v is boolean {
  return typeof v === 'boolean';
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ── Nullable field readers (no `as` casts) ────────────────────────────────────

/** Result of reading a nullable string field from untrusted data. */
type NullableStringResult =
  | { valid: true; value: string | null }
  | { valid: false };

/** Read a nullable string field from an untrusted object. */
function readNullableString(v: Record<string, unknown>, key: string): NullableStringResult {
  if (!Object.hasOwn(v, key)) return { valid: true, value: null };
  const val = v[key];
  if (val === null || typeof val === 'string') return { valid: true, value: val };
  return { valid: false };
}

/** Result of reading a nullable number field from untrusted data. */
type NullableNumberResult =
  | { valid: true; value: number | null }
  | { valid: false };

/** Read a nullable number field from an untrusted object. */
function readNullableNumber(v: Record<string, unknown>, key: string): NullableNumberResult {
  if (!Object.hasOwn(v, key)) return { valid: true, value: null };
  const val = v[key];
  if (val === null || (typeof val === 'number' && !Number.isNaN(val))) return { valid: true, value: val };
  return { valid: false };
}

// ── Generic array element validator ───────────────────────────────────────────

function validateArray<T>(v: unknown, validateElement: (el: unknown) => T | null): T[] | null {
  if (!Array.isArray(v)) return null;
  const result: T[] = [];
  for (const el of v) {
    const validated = validateElement(el);
    if (validated === null) return null;
    result.push(validated);
  }
  return result;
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

function hasOwnFields(value: Record<string, unknown>, fields: string[]): boolean {
  return fields.every(field => Object.hasOwn(value, field));
}

const PROMPT_BUDGET_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  'host_capacity_absent',
  'host_capacity_source_untrusted',
  'host_capacity_invalid_value',
  'catalog_unavailable',
  'model_identity_absent',
  'catalog_no_exact_match',
  'catalog_no_match_for_model_id',
  'catalog_ambiguous_model_id',
  'catalog_provider_absent',
  'catalog_metadata_invalid',
  // PRI-1017: console-side bounded code — a runtime observation exists but
  // is too old to be presented as the current budget.
  'runtime_budget_observation_stale',
]);

function isPromptBudgetFallbackReason(value: unknown): value is PromptBudgetFallbackReasonWire {
  return isString(value) && PROMPT_BUDGET_FALLBACK_REASONS.has(value);
}

function isPromptBudgetCapacitySource(value: unknown): value is PromptBudgetCapacitySourceWire {
  return value === 'operator_declared' || value === 'host_effective_window' || value === 'pi_catalog_exact' || value === 'pi_catalog_model_id' || value === 'legacy_fallback';
}

function isPromptBudgetCapacityStatus(value: unknown): value is PromptBudgetCapacityStatusWire {
  return value === 'confirmed' || value === 'unknown';
}

// PRI-1137 final review (P1-1): three-state rotation truth — absent behaves
// as 'unknown', never as FIFO.
function isPromptProductionRotation(value: unknown): value is PromptProductionRotationName {
  return value === 'rotates' || value === 'does_not_rotate' || value === 'unknown';
}

function isStringEnum(value: unknown, allowed: Set<string>): value is string {
  return typeof value === 'string' && allowed.has(value);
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

// ── Error response validator (best-effort) ────────────────────────────────────

/**
 * Best-effort error envelope validator.
 *
 * Unlike success-data validators, this does NOT fail on missing fields —
 * error responses are inherently unreliable and the caller only needs
 * whatever fields the server happened to return. Missing/wrong-type fields
 * are silently omitted rather than causing a null return.
 */
export interface ErrorResponse {
  error?: string;
  message?: string;
  reason?: string;
  nextAction?: string;
}

export function validateErrorResponse(v: unknown): ErrorResponse | null {
  if (!isObject(v)) return null;

  const result: ErrorResponse = {};

  if (Object.hasOwn(v, 'message') && isString(v.message)) {
    result.message = v.message;
  }
  if (Object.hasOwn(v, 'error') && isString(v.error)) {
    result.error = v.error;
  }
  // N4 (PR-1083 review): surfacing the machine-readable `reason` field lets
  // the UI branch on structured error codes instead of parsing natural
  // language out of nextAction. Previously `nextAction.includes("32KB")`
  // would silently regress to "saveFailed" the moment the backend phrased
  // the cap differently or returned localized text.
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) {
    result.reason = v.reason;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) {
    result.nextAction = v.nextAction;
  }

  return result;
}

// ── Request headers validator ─────────────────────────────────────────────────

/**
 * Validates that `options.headers` is a plain object with string values.
 * Returns null if the value is not a valid headers object.
 * Used instead of `as Record<string, string>` on untrusted RequestInit.headers.
 */
export function validateHeaders(v: unknown): Record<string, string> | null {
  if (v === undefined || v === null) return null;
  if (!isObject(v)) return null;

  const result: Record<string, string> = {};
  for (const key of Object.keys(v)) {
    const value = v[key];
    if (!isString(value)) return null;
    result[key] = value;
  }
  return result;
}

// ── Feedback validators ───────────────────────────────────────────────────────

export interface FeedbackReportData {
  id: string;
  createdAt: string;
  report: Record<string, unknown>;
}

export function validateFeedbackReport(v: unknown): FeedbackReportData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  if (!Object.hasOwn(v, 'report') || !isObject(v.report)) return null;

  return { id: v.id, createdAt: v.createdAt, report: v.report };
}

export interface FeedbackDraftSummaryData {
  id: string;
  createdAt: string;
  type: string;
  title: string;
}

export function validateFeedbackDraftsList(v: unknown): FeedbackDraftSummaryData[] | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'drafts') || !Array.isArray(v.drafts)) return null;

  return validateArray(v.drafts, (item): FeedbackDraftSummaryData | null => {
    if (!isObject(item)) return null;
    if (!Object.hasOwn(item, 'id') || !isString(item.id)) return null;
    if (!Object.hasOwn(item, 'createdAt') || !isString(item.createdAt)) return null;
    if (!Object.hasOwn(item, 'type') || !isString(item.type)) return null;
    if (!Object.hasOwn(item, 'title') || !isString(item.title)) return null;
    return { id: item.id, createdAt: item.createdAt, type: item.type, title: item.title };
  });
}

export interface FeedbackDraftEnvelopeData {
  report: Record<string, unknown>;
}

export function validateFeedbackDraftEnvelope(v: unknown): FeedbackDraftEnvelopeData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'report') || !isObject(v.report)) return null;
  return { report: v.report };
}

export interface DeleteEnvelopeData {
  deleted: boolean;
}

export function validateDeleteEnvelope(v: unknown): DeleteEnvelopeData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'deleted') || !isBoolean(v.deleted)) return null;
  return { deleted: v.deleted };
}

// ── Feedback submit-ladder validators (Slice 3, spec §8; PRI-613 pilot) ─────
//
// Types come from the shared schema contract (import type above). The field
// checks below are the browser-safe mirror, machine-locked to the schema by
// tests/integration/feedback-contract.test.ts — an accept/reject equivalence
// matrix over the schemas fails CI when either side drifts.

/** Legacy UI alias for the shared contract type. */
export type FeedbackChannelStatusData = FeedbackChannelStatus;
/** Legacy UI alias for the shared contract type. */
export type FeedbackSubmitResultData = FeedbackSubmitResult;

function isValidChannelStatus(item: Record<string, unknown>): FeedbackChannelStatus | null {
  if (!Object.hasOwn(item, 'id') || !isString(item.id) || !(FEEDBACK_CHANNEL_IDS as readonly string[]).includes(item.id)) return null;
  if (!Object.hasOwn(item, 'available') || !isBoolean(item.available)) return null;
  const reason = readNullableString(item, 'reason');
  const nextAction = readNullableString(item, 'nextAction');
  if (!reason.valid || !nextAction.valid) return null;
  const status: FeedbackChannelStatus = { id: item.id as FeedbackChannelId, available: item.available };
  if (reason.value !== null) status.reason = reason.value;
  if (nextAction.value !== null) status.nextAction = nextAction.value;
  return status;
}

export function validateFeedbackChannels(v: unknown): FeedbackChannelsData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'channels') || !Array.isArray(v.channels)) return null;
  // Per-item leniency preserved: invalid channel entries are skipped, the
  // envelope is not rejected (legacy behavior — a bad single probe must not
  // hide the other channels).
  const channels: FeedbackChannelStatus[] = [];
  for (const item of v.channels) {
    if (!isObject(item)) continue;
    const status = isValidChannelStatus(item);
    if (status !== null) channels.push(status);
  }
  return { channels };
}

export function validateFeedbackSubmitResult(v: unknown): FeedbackSubmitResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'alreadySubmitted') || !isBoolean(v.alreadySubmitted)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  const result: FeedbackSubmitResultData = {
    ok: v.ok,
    alreadySubmitted: v.alreadySubmitted,
    status: v.status,
  };
  const submittedVia = readNullableString(v, 'submittedVia');
  const trackingId = readNullableString(v, 'trackingId');
  const externalUrl = readNullableString(v, 'externalUrl');
  const nextAction = readNullableString(v, 'nextAction');
  if (!submittedVia.valid || !trackingId.valid || !externalUrl.valid || !nextAction.valid) return null;
  if (submittedVia.value !== null) result.submittedVia = submittedVia.value;
  if (trackingId.value !== null) result.trackingId = trackingId.value;
  if (externalUrl.value !== null) result.externalUrl = externalUrl.value;
  if (nextAction.value !== null) result.nextAction = nextAction.value;
  if (Object.hasOwn(v, 'writeBackFailed') && !isBoolean(v.writeBackFailed)) return null;
  if (isBoolean(v.writeBackFailed)) result.writeBackFailed = v.writeBackFailed;
  return result;
}

// ── Workspace validators ──────────────────────────────────────────────────────

interface WorkspaceConfigData {
  workspaceName: string;
  enabled: boolean;
  displayName: string | null;
  syncEnabled: boolean;
}

function validateWorkspaceConfig(v: unknown): WorkspaceConfigData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'workspaceName') || !isString(v.workspaceName)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  const displayName = readNullableString(v, 'displayName');
  if (!displayName.valid) return null;
  if (!Object.hasOwn(v, 'syncEnabled') || !isBoolean(v.syncEnabled)) return null;
  return {
    workspaceName: v.workspaceName,
    enabled: v.enabled,
    displayName: displayName.value,
    syncEnabled: v.syncEnabled,
  };
}

export interface WorkspaceEntryData {
  name: string;
  path: string;
  lastSync: string | null;
  config: WorkspaceConfigData | null;
}

export function validateWorkspaceEntry(v: unknown): WorkspaceEntryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'name') || !isString(v.name)) return null;
  if (!Object.hasOwn(v, 'path') || !isString(v.path)) return null;
  const lastSync = readNullableString(v, 'lastSync');
  if (!lastSync.valid) return null;

  let config: WorkspaceConfigData | null = null;
  if (Object.hasOwn(v, 'config') && v.config !== null) {
    config = validateWorkspaceConfig(v.config);
    if (config === null) return null;
  }

  return {
    name: v.name,
    path: v.path,
    lastSync: lastSync.value,
    config,
  };
}

export function validateWorkspaceList(v: unknown): WorkspaceEntryData[] | null {
  return validateArray(v, validateWorkspaceEntry);
}

export interface RemovedEnvelopeData {
  removed: string;
}

export function validateRemovedEnvelope(v: unknown): RemovedEnvelopeData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'removed') || !isString(v.removed)) return null;
  return { removed: v.removed };
}

export interface SyncResultData {
  success: boolean;
  syncedAt: string;
}

export function validateSyncResult(v: unknown): SyncResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'success') || !isBoolean(v.success)) return null;
  if (!Object.hasOwn(v, 'syncedAt') || !isString(v.syncedAt)) return null;
  return { success: v.success, syncedAt: v.syncedAt };
}

// ── Config / Control Center validators ────────────────────────────────────────

export type ReadinessStatus = 'ready' | 'not_ready' | 'needs_setup' | 'disabled' | 'unknown';

function validateReadinessStatus(v: unknown): ReadinessStatus | null {
  switch (v) {
    case 'ready': case 'not_ready': case 'needs_setup': case 'disabled': case 'unknown':
      return v;
    default:
      return null;
  }
}

export interface RedactedRuntimeProfileSummaryData {
  id: string;
  type: string;
  label: string;
  apiKeyEnv?: string;
  provider?: string;
  model?: string;
  /** Custom endpoint override (a URL, never a credential). */
  baseUrl?: string;
  readiness: ReadinessStatus;
}

function validateRuntimeProfileSummary(v: unknown): RedactedRuntimeProfileSummaryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'type') || !isString(v.type)) return null;
  if (!Object.hasOwn(v, 'label') || !isString(v.label)) return null;
  if (Object.hasOwn(v, 'apiKeyEnv') && !isString(v.apiKeyEnv)) return null;
  if (Object.hasOwn(v, 'provider') && !isString(v.provider)) return null;
  if (Object.hasOwn(v, 'model') && !isString(v.model)) return null;
  if (Object.hasOwn(v, 'baseUrl') && !isString(v.baseUrl)) return null;
  if (!Object.hasOwn(v, 'readiness')) return null;
  const readiness = validateReadinessStatus(v.readiness);
  if (readiness === null) return null;
  return {
    id: v.id, type: v.type, label: v.label,
    ...(Object.hasOwn(v, 'apiKeyEnv') && isString(v.apiKeyEnv) ? { apiKeyEnv: v.apiKeyEnv } : {}),
    ...(Object.hasOwn(v, 'provider') && isString(v.provider) ? { provider: v.provider } : {}),
    ...(Object.hasOwn(v, 'model') && isString(v.model) ? { model: v.model } : {}),
    ...(Object.hasOwn(v, 'baseUrl') && isString(v.baseUrl) ? { baseUrl: v.baseUrl } : {}),
    readiness,
  };
}

export interface RedactedFeatureSummaryData {
  id: string;
  category: string;
  enabled: boolean;
}

function validateFeatureSummary(v: unknown): RedactedFeatureSummaryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'category') || !isString(v.category)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  return { id: v.id, category: v.category, enabled: v.enabled };
}

export interface RedactedAgentSummaryData {
  name: string;
  enabled: boolean;
  runtimeProfileId: string;
  runtimeProfileLabel: string;
  readiness: ReadinessStatus;
}

function validateAgentSummary(v: unknown): RedactedAgentSummaryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'name') || !isString(v.name)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  if (!Object.hasOwn(v, 'runtimeProfileId') || !isString(v.runtimeProfileId)) return null;
  if (!Object.hasOwn(v, 'runtimeProfileLabel') || !isString(v.runtimeProfileLabel)) return null;
  if (!Object.hasOwn(v, 'readiness')) return null;
  const readiness = validateReadinessStatus(v.readiness);
  if (readiness === null) return null;
  return { name: v.name, enabled: v.enabled, runtimeProfileId: v.runtimeProfileId, runtimeProfileLabel: v.runtimeProfileLabel, readiness };
}

interface ConfigErrorData {
  path: string;
  reason: string;
  nextAction: string;
}

function validateConfigError(v: unknown): ConfigErrorData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'path') || !isString(v.path)) return null;
  if (!Object.hasOwn(v, 'reason') || !isString(v.reason)) return null;
  if (!Object.hasOwn(v, 'nextAction') || !isString(v.nextAction)) return null;
  return { path: v.path, reason: v.reason, nextAction: v.nextAction };
}

export type ConfigSource = 'defaults' | 'user_config';

function validateConfigSource(v: unknown): ConfigSource | null {
  switch (v) {
    case 'defaults': case 'user_config':
      return v;
    default:
      return null;
  }
}

export interface ConfigSummaryData {
  version: number;
  source: ConfigSource;
  features: RedactedFeatureSummaryData[];
  runtimeProfiles: RedactedRuntimeProfileSummaryData[];
  defaultRuntime: string;
  agents: RedactedAgentSummaryData[];
  ui: { diagnostics: { mode: string } };
  warnings: string[];
  errors?: ConfigErrorData[];
}

export function validateConfigSummary(v: unknown): ConfigSummaryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'version') || !isNumber(v.version)) return null;
  if (!Object.hasOwn(v, 'source')) return null;
  const source = validateConfigSource(v.source);
  if (source === null) return null;
  if (!Object.hasOwn(v, 'features') || !Array.isArray(v.features)) return null;
  if (!Object.hasOwn(v, 'runtimeProfiles') || !Array.isArray(v.runtimeProfiles)) return null;
  if (!Object.hasOwn(v, 'defaultRuntime') || !isString(v.defaultRuntime)) return null;
  if (!Object.hasOwn(v, 'agents') || !Array.isArray(v.agents)) return null;
  if (!Object.hasOwn(v, 'ui') || !isObject(v.ui)) return null;
  if (!Object.hasOwn(v, 'warnings') || !Array.isArray(v.warnings)) return null;

  const features = validateArray(v.features, validateFeatureSummary);
  if (features === null) return null;
  const runtimeProfiles = validateArray(v.runtimeProfiles, validateRuntimeProfileSummary);
  if (runtimeProfiles === null) return null;
  const agents = validateArray(v.agents, validateAgentSummary);
  if (agents === null) return null;
  const warnings = validateArray(v.warnings, (el): string | null => isString(el) ? el : null);
  if (warnings === null) return null;

  // ui.diagnostics.mode
  const { ui } = v;
  if (!Object.hasOwn(ui, 'diagnostics') || !isObject(ui.diagnostics)) return null;
  if (!Object.hasOwn(ui.diagnostics, 'mode') || !isString(ui.diagnostics.mode)) return null;

  let errors: ConfigErrorData[] | undefined;
  if (Object.hasOwn(v, 'errors') && Array.isArray(v.errors)) {
    errors = validateArray(v.errors, validateConfigError) ?? undefined;
  }

  return {
    version: v.version, source, features, runtimeProfiles,
    defaultRuntime: v.defaultRuntime, agents,
    ui: { diagnostics: { mode: ui.diagnostics.mode } },
    warnings, errors,
  };
}

export interface ConfigCatalogData {
  profiles: RedactedRuntimeProfileSummaryData[];
  errors?: ConfigErrorData[];
}

export function validateConfigCatalog(v: unknown): ConfigCatalogData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'profiles') || !Array.isArray(v.profiles)) return null;
  const profiles = validateArray(v.profiles, validateRuntimeProfileSummary);
  if (profiles === null) return null;

  let errors: ConfigErrorData[] | undefined;
  if (Object.hasOwn(v, 'errors') && Array.isArray(v.errors)) {
    errors = validateArray(v.errors, validateConfigError) ?? undefined;
  }

  return { profiles, errors };
}

export interface AgentBindingUpdateData {
  agent: string;
  runtimeProfile: string;
  enabled: boolean;
}

export function validateAgentBindingUpdate(v: unknown): AgentBindingUpdateData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'agent') || !isString(v.agent)) return null;
  if (!Object.hasOwn(v, 'runtimeProfile') || !isString(v.runtimeProfile)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  return { agent: v.agent, runtimeProfile: v.runtimeProfile, enabled: v.enabled };
}

// ── Feature Flag Update (spec 2026-06-27 §13.5) ──────────────────────────────

export interface FeatureFlagUpdateData {
  feature: string;
  enabled: boolean;
}

export function validateFeatureFlagUpdate(v: unknown): FeatureFlagUpdateData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'feature') || !isString(v.feature)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  return { feature: v.feature, enabled: v.enabled };
}

export interface ReadinessCheckData {
  agent: string;
  readiness: ReadinessStatus;
  profileId: string;
  profileLabel: string;
  reason?: string;
  nextAction?: string;
}

export function validateReadinessCheck(v: unknown): ReadinessCheckData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'agent') || !isString(v.agent)) return null;
  if (!Object.hasOwn(v, 'readiness')) return null;
  const readiness = validateReadinessStatus(v.readiness);
  if (readiness === null) return null;
  if (!Object.hasOwn(v, 'profileId') || !isString(v.profileId)) return null;
  if (!Object.hasOwn(v, 'profileLabel') || !isString(v.profileLabel)) return null;

  const result: ReadinessCheckData = { agent: v.agent, readiness, profileId: v.profileId, profileLabel: v.profileLabel };
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) result.reason = v.reason;
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) result.nextAction = v.nextAction;
  return result;
}

export interface DefaultRuntimeUpdateData {
  defaultRuntime: string;
}

export function validateDefaultRuntimeUpdate(v: unknown): DefaultRuntimeUpdateData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'defaultRuntime') || !isString(v.defaultRuntime)) return null;
  return { defaultRuntime: v.defaultRuntime };
}

// ── Runtime Profile mutation (POST/PATCH/DELETE /api/config/profiles) ──────

/**
 * Response shape for create/update/delete runtime profile endpoints.
 *
 * Server returns `{ profileId: string, profile: { type, provider?, model?, ... } }`.
 * We validate the contract fields (profileId + profile.type) loudly and accept
 * the rest of the profile object as a string-indexed record, since the patch
 * surface is open (timeoutMs, maxRetries, baseUrl, source, etc.). The page only
 * needs profileId to confirm the target; it re-fetches the catalog for display.
 *
 * rc-1: input treated as unknown.
 * rc-2: no `as` bypass — uses Object.hasOwn + typeof guards.
 * rc-3: profileId + profile.type are required and fail loud.
 * rc-5: Object.hasOwn for untrusted keys.
 */
export interface RuntimeProfileMutationData {
  profileId: string;
  profile: {
    type: string;
    [key: string]: unknown;
  };
}

export function validateRuntimeProfileMutation(v: unknown): RuntimeProfileMutationData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'profileId') || !isString(v.profileId)) return null;
  if (!Object.hasOwn(v, 'profile') || !isObject(v.profile)) return null;
  const {profile} = v;
  if (!Object.hasOwn(profile, 'type') || !isString(profile.type)) return null;
  // Bind narrowed string to a local so the return literal keeps `type: string`
  // (spreading a Record<string, unknown> alone would widen `type` back to unknown).
  const profileType: string = profile.type;
  return { profileId: v.profileId, profile: { ...profile, type: profileType } };
}

// ── Provider presets / local credentials (PRI-1213) ──────────────────────────

export interface ProviderModelPresetData {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
}

function validateProviderModelPreset(v: unknown): ProviderModelPresetData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'name') || !isString(v.name)) return null;
  if (!Object.hasOwn(v, 'api') || !isString(v.api)) return null;
  if (!Object.hasOwn(v, 'baseUrl') || !isString(v.baseUrl)) return null;
  if (!Object.hasOwn(v, 'contextWindow') || !isNumber(v.contextWindow)) return null;
  if (!Object.hasOwn(v, 'maxTokens') || !isNumber(v.maxTokens)) return null;
  if (!Object.hasOwn(v, 'reasoning') || !isBoolean(v.reasoning)) return null;
  return {
    id: v.id,
    name: v.name,
    api: v.api,
    baseUrl: v.baseUrl,
    contextWindow: v.contextWindow,
    maxTokens: v.maxTokens,
    reasoning: v.reasoning,
  };
}

export interface ProviderPresetData {
  id: string;
  api: string;
  baseUrl: string;
  models: ProviderModelPresetData[];
}

function validateProviderPreset(v: unknown): ProviderPresetData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'api') || !isString(v.api)) return null;
  if (!Object.hasOwn(v, 'baseUrl') || !isString(v.baseUrl)) return null;
  if (!Object.hasOwn(v, 'models') || !Array.isArray(v.models)) return null;
  const models = validateArray(v.models, validateProviderModelPreset);
  if (models === null) return null;
  return { id: v.id, api: v.api, baseUrl: v.baseUrl, models };
}

export interface ProviderCatalogData {
  providers: ProviderPresetData[];
}

export function validateProviderCatalog(v: unknown): ProviderCatalogData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'providers') || !Array.isArray(v.providers)) return null;
  const providers = validateArray(v.providers, validateProviderPreset);
  if (providers === null) return null;
  return { providers };
}

export type CredentialSourceData = 'env' | 'file' | 'none';

export interface CredentialStatusData {
  envName: string;
  configured: boolean;
  source: CredentialSourceData;
  /** Server-computed last four characters. The key itself never reaches the UI. */
  last4?: string;
  error?: string;
  filePermissions?: 'restricted' | 'best_effort';
  /** Malformed entries ignored when the server read the file. */
  skippedMalformedEntries?: number;
  envOverridesFile?: boolean;
  removed?: boolean;
}

function validateCredentialSource(v: unknown): CredentialSourceData | null {
  switch (v) {
    case 'env':
    case 'file':
    case 'none':
      return v;
    default:
      return null;
  }
}

export function validateCredentialStatus(v: unknown): CredentialStatusData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'envName') || !isString(v.envName)) return null;
  if (!Object.hasOwn(v, 'configured') || !isBoolean(v.configured)) return null;
  if (!Object.hasOwn(v, 'source')) return null;
  const source = validateCredentialSource(v.source);
  if (source === null) return null;
  const result: CredentialStatusData = {
    envName: v.envName,
    configured: v.configured,
    source,
  };
  if (Object.hasOwn(v, 'last4') && isString(v.last4)) result.last4 = v.last4;
  if (Object.hasOwn(v, 'error') && isString(v.error)) result.error = v.error;
  if (Object.hasOwn(v, 'envOverridesFile') && isBoolean(v.envOverridesFile)) {
    result.envOverridesFile = v.envOverridesFile;
  }
  if (Object.hasOwn(v, 'removed') && isBoolean(v.removed)) result.removed = v.removed;
  if (v.filePermissions === 'restricted' || v.filePermissions === 'best_effort') {
    result.filePermissions = v.filePermissions;
  }
  if (
    Object.hasOwn(v, 'skippedMalformedEntries') &&
    typeof v.skippedMalformedEntries === 'number' &&
    Number.isInteger(v.skippedMalformedEntries) &&
    v.skippedMalformedEntries >= 0
  ) {
    result.skippedMalformedEntries = v.skippedMalformedEntries;
  }
  return result;
}

export type ConnectionProbeKindData =
  | 'ok'
  | 'missing_credential'
  | 'invalid_target'
  | 'invalid_credential'
  | 'network'
  | 'upstream';

export interface ConnectionProbeData {
  ok: boolean;
  kind: ConnectionProbeKindData;
  stage: 'target' | 'credential' | 'models' | 'chat';
  httpStatus?: number;
  message: string;
  nextAction?: string;
  latencyMs: number;
}

function validateProbeKind(v: unknown): ConnectionProbeKindData | null {
  switch (v) {
    case 'ok':
    case 'missing_credential':
    case 'invalid_target':
    case 'invalid_credential':
    case 'network':
    case 'upstream':
      return v;
    default:
      return null;
  }
}

function validateProbeStage(v: unknown): ConnectionProbeData['stage'] | null {
  switch (v) {
    case 'target':
    case 'credential':
    case 'models':
    case 'chat':
      return v;
    default:
      return null;
  }
}

export function validateConnectionProbe(v: unknown): ConnectionProbeData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'kind')) return null;
  const kind = validateProbeKind(v.kind);
  if (kind === null) return null;
  if (!Object.hasOwn(v, 'stage')) return null;
  const stage = validateProbeStage(v.stage);
  if (stage === null) return null;
  if (!Object.hasOwn(v, 'message') || !isString(v.message)) return null;
  if (!Object.hasOwn(v, 'latencyMs') || !isNumber(v.latencyMs)) return null;
  const result: ConnectionProbeData = {
    ok: v.ok,
    kind,
    stage,
    message: v.message,
    latencyMs: v.latencyMs,
  };
  if (Object.hasOwn(v, 'httpStatus') && isNumber(v.httpStatus)) result.httpStatus = v.httpStatus;
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) result.nextAction = v.nextAction;
  return result;
}

// ── Health check validator ────────────────────────────────────────────────────

interface HealthCheckItemData {
  id: string;
  name: string;
  status: string;
  message: string;
  lastCheck: string;
}

function validateHealthCheckItem(v: unknown): HealthCheckItemData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'name') || !isString(v.name)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  if (!Object.hasOwn(v, 'message') || !isString(v.message)) return null;
  if (!Object.hasOwn(v, 'lastCheck') || !isString(v.lastCheck)) return null;
  return { id: v.id, name: v.name, status: v.status, message: v.message, lastCheck: v.lastCheck };
}

export interface ConfigReadinessData {
  checks: HealthCheckItemData[];
  generatedAt: string;
}

export function validateConfigReadiness(v: unknown): ConfigReadinessData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'checks') || !Array.isArray(v.checks)) return null;
  if (!Object.hasOwn(v, 'generatedAt') || !isString(v.generatedAt)) return null;
  const checks = validateArray(v.checks, validateHealthCheckItem);
  if (checks === null) return null;
  return { checks, generatedAt: v.generatedAt };
}

// ── Governance / Activations validators ───────────────────────────────────────

export interface StagnationSignalData {
  type: string;
  principleId: string;
  daysSince: number;
}

function validateStagnationSignal(v: unknown): StagnationSignalData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'type') || !isString(v.type)) return null;
  if (!Object.hasOwn(v, 'principleId') || !isString(v.principleId)) return null;
  if (!Object.hasOwn(v, 'daysSince') || !isNumber(v.daysSince)) return null;
  return { type: v.type, principleId: v.principleId, daysSince: v.daysSince };
}

const VALID_GOVERNANCE_STATES = new Set(['none', 'in_progress', 'owner_review_ready', 'degraded']);

const VALID_STATE_REASON_CODES = new Set([
  'state_db_missing', 'no_pipeline_activity', 'pending_approvals',
  'tasks_need_human_review',
  'pipeline_active', 'consumed_candidates', 'degraded_state',
]);

const VALID_NEXT_ACTION_CODES = new Set([
  'run_config_doctor', 'wait_for_pipeline', 'review_approvals',
  'review_failed_tasks',
  'check_degraded_signals', 'check_pipeline_status',
]);

const VALID_DEGRADED_REASON_CODES = new Set(['task_retry_wait', 'task_failed', 'approval_table_missing', 'trajectory_db_unavailable']);
const VALID_DEGRADED_NEXT_ACTION_CODES = new Set(['check_task_status', 'fix_and_retry', 'run_integrity_check', 'check_trajectory_db']);

export interface DegradedSignalData {
  reasonCode: string;
  nextActionCode: string;
  reason: string;
  nextAction: string;
  source: string;
}

function validateDegradedSignal(v: unknown): DegradedSignalData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'reasonCode') || !isString(v.reasonCode)) return null;
  if (!VALID_DEGRADED_REASON_CODES.has(v.reasonCode)) return null;
  if (!Object.hasOwn(v, 'nextActionCode') || !isString(v.nextActionCode)) return null;
  if (!VALID_DEGRADED_NEXT_ACTION_CODES.has(v.nextActionCode)) return null;
  if (!Object.hasOwn(v, 'reason') || !isString(v.reason)) return null;
  if (!Object.hasOwn(v, 'nextAction') || !isString(v.nextAction)) return null;
  if (!Object.hasOwn(v, 'source') || !isString(v.source)) return null;
  return {
    reasonCode: v.reasonCode,
    nextActionCode: v.nextActionCode,
    reason: v.reason,
    nextAction: v.nextAction,
    source: v.source,
  };
}

export interface GovernanceQueueData {
  pendingReviewCount: number;
  behaviorDeviationCount: number;
  /** Governance Recovery Actions v1: needs_human_review internalization tasks (owner-attention items) */
  pendingHumanReviewCount?: number;
  stagnationSignals: StagnationSignalData[];
  governanceState: 'none' | 'in_progress' | 'owner_review_ready' | 'degraded';
  stateReasonCode: string;
  nextActionCode: string;
  stateReason: string;
  nextAction: string;
  inProgressSummary?: string;
  degradedSignals?: DegradedSignalData[];
  evidenceInProgressCount?: number;
  gateBlocksToday?: number;
  note?: string;
  generatedAt?: string;
}

// ── Failed task detail (GET /api/failed-tasks/:id) ───────────────────────
// PRI-747 F22 / PRI-749: the server endpoint (task + run history) has existed
// since the failed-task observability spec; this validator + the api.ts
// wrapper connect the UI to it. Server contract: { task: TaskRecord, runs:
// RunRecord[], lastError, pendingAgentDraft } — pendingAgentDraft is always
// null today (not wired server-side) and is intentionally not projected.

/** One execution attempt of a failed task (RunRecord projection). */
export interface FailedTaskDetailRun {
  runId: string;
  /** Owning task id — validated to equal the detail's taskId (rc-6 lineage). */
  taskId: string;
  attemptNumber: number;
  executionStatus: string;
  startedAt: string;
  endedAt: string | null;
  reason: string | null;
  errorCategory: string | null;
}

/** P1-3: one failed stage projected onto a parent task (diagnosticJson.failed_stage). */
export interface FailedStageProjection {
  stageTaskId: string;
  stageTaskKind: string;
  errorCategory: string | null;
  terminalReason: string | null;
  attemptCount: number;
  maxAttempts: number;
  validatorErrors: string[];
}

/**
 * P1-3: failure diagnostics projected server-side from the task's
 * diagnosticJson. Read-only projection of persisted facts (no new truth):
 *   - terminal_reason / terminal error — why execution stopped and the
 *     classified cause, kept separate so `max_attempts_exceeded` never
 *     replaces the real error;
 *   - validator errors of the newest attempt (structured);
 *   - failed_stage — the stage facts projected onto a parent task.
 */
/** P1-4: structured Owner-facing human-review context. */
export interface FailedHumanReviewProjection {
  reasonCode: string | null;
  detail: string | null;
  missingFields: string[];
  nextAction: string | null;
  sourceRunId: string | null;
  sourceArtifactId: string | null;
  createdAt: string | null;
}

/** P1-4: identity preflight outcome recorded by the producer. */
export interface FailedIdentityPreflightProjection {
  status: string | null;
  reasonCode: string | null;
  detail: string | null;
  nextAction: string | null;
  /** P1-3: pre-generation blocks state `stage` + `generated: false`. */
  stage: string | null;
  generated: boolean | null;
}

export interface FailedTaskDiagnostics {
  terminalReason: string | null;
  terminalErrorCategory: string | null;
  validatorErrors: string[];
  failedStage: FailedStageProjection | null;
  humanReview: FailedHumanReviewProjection | null;
  identityPreflight: FailedIdentityPreflightProjection | null;
  evidenceSummary: string[];
}

/** Validated shape of GET /api/failed-tasks/:id. */
export interface FailedTaskDetailData {
  taskId: string;
  taskKind: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  runs: FailedTaskDetailRun[];
  /** Absent when the server could not project any structured failure facts. */
  diagnostics?: FailedTaskDiagnostics;
}

function validateFailedTaskDetailRun(v: unknown): FailedTaskDetailRun | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'runId') || !isString(v.runId)) return null;
  // Required by the RunRecord contract and by the lineage check in
  // validateFailedTaskDetail (rc-6): a run must name the task it belongs to.
  if (!Object.hasOwn(v, 'taskId') || !isString(v.taskId)) return null;
  if (!Object.hasOwn(v, 'attemptNumber') || !isNumber(v.attemptNumber)) return null;
  if (!Object.hasOwn(v, 'executionStatus') || !isString(v.executionStatus)) return null;
  if (!Object.hasOwn(v, 'startedAt') || !isString(v.startedAt)) return null;
  const endedAt = readNullableString(v, 'endedAt');
  if (!endedAt.valid) return null;
  const reason = readNullableString(v, 'reason');
  if (!reason.valid) return null;
  const errorCategory = readNullableString(v, 'errorCategory');
  if (!errorCategory.valid) return null;
  return {
    runId: v.runId,
    taskId: v.taskId,
    attemptNumber: v.attemptNumber,
    executionStatus: v.executionStatus,
    startedAt: v.startedAt,
    endedAt: endedAt.value,
    reason: reason.value,
    errorCategory: errorCategory.value,
  };
}

function readStringArray(v: Record<string, unknown>, key: string): string[] | null {
  if (!Object.hasOwn(v, key)) return [];
  const value = v[key];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (!isString(entry)) return null;
    out.push(entry);
  }
  return out;
}

function validateFailedStageProjection(v: unknown): FailedStageProjection | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'stageTaskId') || !isString(v.stageTaskId)) return null;
  if (!Object.hasOwn(v, 'stageTaskKind') || !isString(v.stageTaskKind)) return null;
  if (!Object.hasOwn(v, 'attemptCount') || !isNumber(v.attemptCount)) return null;
  if (!Object.hasOwn(v, 'maxAttempts') || !isNumber(v.maxAttempts)) return null;
  const validatorErrors = readStringArray(v, 'validatorErrors');
  if (validatorErrors === null) return null;
  const errorCategory = readNullableString(v, 'errorCategory');
  const terminalReason = readNullableString(v, 'terminalReason');
  if (!errorCategory.valid || !terminalReason.valid) return null;
  return {
    stageTaskId: v.stageTaskId,
    stageTaskKind: v.stageTaskKind,
    errorCategory: errorCategory.value,
    terminalReason: terminalReason.value,
    attemptCount: v.attemptCount,
    maxAttempts: v.maxAttempts,
    validatorErrors,
  };
}

function validateFailedHumanReview(v: unknown): FailedHumanReviewProjection | null {
  if (!isObject(v)) return null;
  const reasonCode = readNullableString(v, 'reasonCode');
  const detail = readNullableString(v, 'detail');
  const nextAction = readNullableString(v, 'nextAction');
  const sourceRunId = readNullableString(v, 'sourceRunId');
  const sourceArtifactId = readNullableString(v, 'sourceArtifactId');
  const createdAt = readNullableString(v, 'createdAt');
  if (!reasonCode.valid || !detail.valid || !nextAction.valid || !sourceRunId.valid || !sourceArtifactId.valid || !createdAt.valid) {
    return null;
  }
  const missingFields = Object.hasOwn(v, 'missingFields') && Array.isArray(v.missingFields)
    ? v.missingFields.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return {
    reasonCode: reasonCode.value,
    detail: detail.value,
    missingFields,
    nextAction: nextAction.value,
    sourceRunId: sourceRunId.value,
    sourceArtifactId: sourceArtifactId.value,
    createdAt: createdAt.value,
  };
}

function validateFailedIdentityPreflight(v: unknown): FailedIdentityPreflightProjection | null {
  if (!isObject(v)) return null;
  const status = readNullableString(v, 'status');
  const reasonCode = readNullableString(v, 'reasonCode');
  const detail = readNullableString(v, 'detail');
  const nextAction = readNullableString(v, 'nextAction');
  const stage = readNullableString(v, 'stage');
  if (!status.valid || !reasonCode.valid || !detail.valid || !nextAction.valid || !stage.valid) return null;
  const generatedRaw = Object.hasOwn(v, 'generated') ? v.generated : null;
  if (generatedRaw !== null && typeof generatedRaw !== 'boolean') return null;
  return {
    status: status.value,
    reasonCode: reasonCode.value,
    detail: detail.value,
    nextAction: nextAction.value,
    stage: stage.value,
    generated: typeof generatedRaw === 'boolean' ? generatedRaw : null,
  };
}

function validateFailedTaskDiagnostics(v: unknown): FailedTaskDiagnostics | null {
  if (!isObject(v)) return null;
  const validatorErrors = readStringArray(v, 'validatorErrors');
  if (validatorErrors === null) return null;
  const terminalReason = readNullableString(v, 'terminalReason');
  const terminalErrorCategory = readNullableString(v, 'terminalErrorCategory');
  if (!terminalReason.valid || !terminalErrorCategory.valid) return null;
  const failedStage = Object.hasOwn(v, 'failedStage') ? validateFailedStageProjection(v.failedStage) : null;
  const humanReview = Object.hasOwn(v, 'humanReview') ? validateFailedHumanReview(v.humanReview) : null;
  const identityPreflight = Object.hasOwn(v, 'identityPreflight') ? validateFailedIdentityPreflight(v.identityPreflight) : null;
  const evidenceSummary = Object.hasOwn(v, 'evidenceSummary') && Array.isArray(v.evidenceSummary)
    ? v.evidenceSummary.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return {
    terminalReason: terminalReason.value,
    terminalErrorCategory: terminalErrorCategory.value,
    validatorErrors,
    failedStage,
    humanReview,
    identityPreflight,
    evidenceSummary,
  };
}

export function validateFailedTaskDetail(v: unknown): FailedTaskDetailData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'task') || !isObject(v.task)) return null;
  if (!Object.hasOwn(v, 'runs') || !Array.isArray(v.runs)) return null;
  const t = v.task;
  if (!Object.hasOwn(t, 'taskId') || !isString(t.taskId)) return null;
  if (!Object.hasOwn(t, 'taskKind') || !isString(t.taskKind)) return null;
  if (!Object.hasOwn(t, 'status') || !isString(t.status)) return null;
  if (!Object.hasOwn(t, 'createdAt') || !isString(t.createdAt)) return null;
  // updatedAt is required on the server's TaskRecord (typebox: no .optional())
  // — required here too, so contract drift reaches the validation-error state
  // instead of a silently partial record (rc-3).
  if (!Object.hasOwn(t, 'updatedAt') || !isString(t.updatedAt)) return null;
  if (!Object.hasOwn(t, 'attemptCount') || !isNumber(t.attemptCount)) return null;
  if (!Object.hasOwn(t, 'maxAttempts') || !isNumber(t.maxAttempts)) return null;
  const taskLastError = readNullableString(t, 'lastError');
  if (!taskLastError.valid) return null;
  const topLastError = readNullableString(v, 'lastError');
  if (!topLastError.valid) return null;
  const runs = validateArray(v.runs, validateFailedTaskDetailRun);
  if (runs === null) return null;
  // rc-6-lineage-consistency: every run must belong to THIS task — a detail
  // response mixing another task's runs would display foreign failure reasons.
  for (const run of runs) {
    if (run.taskId !== t.taskId) return null;
  }
  // P1-3: optional structured diagnostics. An invalid block is DROPPED (never
  // fails the whole detail) — the summary falls back to run/task facts, and
  // the page still shows a truthful (if less specific) failure picture.
  let diagnostics: FailedTaskDiagnostics | undefined;
  if (Object.hasOwn(v, 'diagnostics')) {
    diagnostics = validateFailedTaskDiagnostics(v.diagnostics) ?? undefined;
  }
  return {
    taskId: t.taskId,
    taskKind: t.taskKind,
    status: t.status,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    attemptCount: t.attemptCount,
    maxAttempts: t.maxAttempts,
    lastError: topLastError.value ?? taskLastError.value,
    runs,
    ...(diagnostics !== undefined ? { diagnostics } : {}),
  };
}

// ── Recovery result (Governance Recovery Actions v1) ─────────────────────────

export interface RecoveryResultData {
  taskId: string;
  previousStatus: string;
  newStatus: string;
  /** 'recovered' (failed→pending) | 'requeued' (needs_human_review→pending) */
  result: string;
  /** True when the recovery force-reset an exhausted attempt budget */
  forceApplied?: boolean;
  nextAction?: string;
}

export function validateRecoveryResult(v: unknown): RecoveryResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'taskId') || !isString(v.taskId)) return null;
  if (!Object.hasOwn(v, 'previousStatus') || !isString(v.previousStatus)) return null;
  if (!Object.hasOwn(v, 'newStatus') || !isString(v.newStatus)) return null;
  if (!Object.hasOwn(v, 'result') || !isString(v.result)) return null;
  const result: RecoveryResultData = {
    taskId: v.taskId,
    previousStatus: v.previousStatus,
    newStatus: v.newStatus,
    result: v.result,
  };
  if (Object.hasOwn(v, 'forceApplied')) {
    if (!isBoolean(v.forceApplied)) return null;
    result.forceApplied = v.forceApplied;
  }
  if (Object.hasOwn(v, 'nextAction')) {
    if (!isString(v.nextAction)) return null;
    result.nextAction = v.nextAction;
  }
  return result;
}

export function validateGovernanceQueue(v: unknown): GovernanceQueueData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'pendingReviewCount') || !isNumber(v.pendingReviewCount)) return null;
  if (!Object.hasOwn(v, 'behaviorDeviationCount') || !isNumber(v.behaviorDeviationCount)) return null;
  if (!Object.hasOwn(v, 'stagnationSignals') || !Array.isArray(v.stagnationSignals)) return null;
  if (!Object.hasOwn(v, 'governanceState') || !isString(v.governanceState)) return null;
  if (!VALID_GOVERNANCE_STATES.has(v.governanceState)) return null;
  if (!Object.hasOwn(v, 'stateReasonCode') || !isString(v.stateReasonCode)) return null;
  if (!VALID_STATE_REASON_CODES.has(v.stateReasonCode)) return null;
  if (!Object.hasOwn(v, 'nextActionCode') || !isString(v.nextActionCode)) return null;
  if (!VALID_NEXT_ACTION_CODES.has(v.nextActionCode)) return null;
  if (!Object.hasOwn(v, 'stateReason') || !isString(v.stateReason)) return null;
  if (!Object.hasOwn(v, 'nextAction') || !isString(v.nextAction)) return null;

  const signals = validateArray(v.stagnationSignals, validateStagnationSignal);
  if (signals === null) return null;

  const result: GovernanceQueueData = {
    pendingReviewCount: v.pendingReviewCount,
    behaviorDeviationCount: v.behaviorDeviationCount,
    stagnationSignals: signals,
    governanceState: VALID_GOVERNANCE_STATES.has(v.governanceState)
      ? v.governanceState as 'none' | 'in_progress' | 'owner_review_ready' | 'degraded'
      : 'none',
    stateReasonCode: v.stateReasonCode,
    nextActionCode: v.nextActionCode,
    stateReason: v.stateReason,
    nextAction: v.nextAction,
  };

  // Optional fields — fail loud when present but wrong type (ERR-009)
  if (Object.hasOwn(v, 'inProgressSummary')) {
    if (!isString(v.inProgressSummary)) return null;
    result.inProgressSummary = v.inProgressSummary;
  }
  if (Object.hasOwn(v, 'degradedSignals')) {
    if (!Array.isArray(v.degradedSignals)) return null;
    const ds = validateArray(v.degradedSignals, validateDegradedSignal);
    if (ds === null) return null;
    result.degradedSignals = ds;
  }
  if (Object.hasOwn(v, 'note')) {
    if (!isString(v.note)) return null;
    result.note = v.note;
  }
  if (Object.hasOwn(v, 'generatedAt')) {
    if (!isString(v.generatedAt)) return null;
    result.generatedAt = v.generatedAt;
  }
  // PRI-380: evidence in progress count
  if (Object.hasOwn(v, 'evidenceInProgressCount')) {
    if (!isNumber(v.evidenceInProgressCount)) return null;
    result.evidenceInProgressCount = v.evidenceInProgressCount;
  }
  // Governance Recovery Actions v1: needs_human_review task count
  if (Object.hasOwn(v, 'pendingHumanReviewCount')) {
    if (!isNumber(v.pendingHumanReviewCount)) return null;
    result.pendingHumanReviewCount = v.pendingHumanReviewCount;
  }
  // Wave 4: gate blocks today (seconds-level auto-blocks)
  if (Object.hasOwn(v, 'gateBlocksToday')) {
    if (!isNumber(v.gateBlocksToday)) return null;
    result.gateBlocksToday = v.gateBlocksToday;
  }
  return result;
}

export interface ActivationRecordData {
  activationId: string;
  artifactId: string;
  principleId: string;
  channel: string;
  action: string;
  targetRef: string;
  activatedAt: string | null;
  status: string;
  enforcement?: 'eligible' | 'safety_isolated';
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

function validateActivationRecord(v: unknown): ActivationRecordData | null {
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
    status: v.status,
    ...(enforcement ? { enforcement } : {}),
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
}

export function validateActivations(v: unknown): ActivationsData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'activations') || !Array.isArray(v.activations)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  const activations = validateArray(v.activations, validateActivationRecord);
  if (activations === null) return null;
  const result: ActivationsData = { activations, status: v.status };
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
  };
}

export interface RuleCodeMutationData { decisionId?: string; activationId?: string; status?: string; pauseId?: string; version?: number }
export function validateRuleCodeMutation(v: unknown): RuleCodeMutationData | null {
  if (!isObject(v)) return null; const result: RuleCodeMutationData = {};
  for (const key of ['decisionId', 'activationId', 'status', 'pauseId'] as const) { if (Object.hasOwn(v, key)) { if (!isString(v[key])) return null; result[key] = v[key]; } }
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

// ── Update validators ─────────────────────────────────────────────────────────
// Contract aligned with the ReleaseManager check response.

export interface UpdateStatusData {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  /** PRI-848 (SPEC §12.1): explicit state; optional while servers older than the state contract are possible. */
  state?: 'up_to_date' | 'update_available' | 'update_blocked' | 'check_failed';
  error?: string;
  /** Owner-facing explanation carried by blocked checks (policy refusal message). */
  message?: string;
  /** PRI-738 legacy-updater retirement: why a check degraded / what to do next. */
  reason?: string;
  nextAction?: string;
  /** PR-C: present on governed checks — the reported currentVersion comes from the active release identity. */
  versionSource?: 'active-release';
}

const UPDATE_STATES = ['up_to_date', 'update_available', 'update_blocked', 'check_failed'] as const;

export function validateUpdateStatus(v: unknown): UpdateStatusData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'currentVersion') || !isString(v.currentVersion)) return null;
  if (!Object.hasOwn(v, 'latestVersion') || !isString(v.latestVersion)) return null;
  if (!Object.hasOwn(v, 'hasUpdate') || !isBoolean(v.hasUpdate)) return null;
  const result: UpdateStatusData = {
    currentVersion: v.currentVersion,
    latestVersion: v.latestVersion,
    hasUpdate: v.hasUpdate,
  };
  if (Object.hasOwn(v, 'state') && isString(v.state) && (UPDATE_STATES as readonly string[]).includes(v.state)) {
    result.state = v.state as UpdateStatusData['state'];
  }
  if (Object.hasOwn(v, 'error') && isString(v.error)) {
    result.error = v.error;
  }
  if (Object.hasOwn(v, 'message') && isString(v.message)) result.message = v.message;
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) result.reason = v.reason;
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) result.nextAction = v.nextAction;
  if (Object.hasOwn(v, 'versionSource') && v.versionSource === 'active-release') {
    result.versionSource = v.versionSource;
  }
  return result;
}

export interface UpdateHistoryEntryData {
  id: string;
  timestamp: string;
  fromVersion: string;
  toVersion: string;
  success: boolean;
  kind: UpdateHistoryKind;
  backupPath?: string;
  reason?: string;
  nextAction?: string;
}

export const UPDATE_HISTORY_KINDS = [
  'update',
  'reinstall',
  'legacy_migration',
  'rollback',
  'refusal',
  'failure',
  'recovery',
  'unknown',
] as const;

export type UpdateHistoryKind = (typeof UPDATE_HISTORY_KINDS)[number];

function isUpdateHistoryKind(value: unknown): value is UpdateHistoryKind {
  return typeof value === 'string' && (UPDATE_HISTORY_KINDS as readonly string[]).includes(value);
}

export function validateUpdateHistoryEntry(v: unknown): UpdateHistoryEntryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'timestamp') || !isString(v.timestamp)) return null;
  if (!Object.hasOwn(v, 'fromVersion') || !isString(v.fromVersion)) return null;
  if (!Object.hasOwn(v, 'toVersion') || !isString(v.toVersion)) return null;
  if (!Object.hasOwn(v, 'success') || !isBoolean(v.success)) return null;
  if (!Object.hasOwn(v, 'kind') || !isUpdateHistoryKind(v.kind)) return null;
  const entry: UpdateHistoryEntryData = {
    id: v.id,
    timestamp: v.timestamp,
    fromVersion: v.fromVersion,
    toVersion: v.toVersion,
    success: v.success,
    kind: v.kind,
  };
  if (Object.hasOwn(v, 'backupPath') && isString(v.backupPath)) {
    entry.backupPath = v.backupPath;
  }
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) {
    entry.reason = v.reason;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) {
    entry.nextAction = v.nextAction;
  }
  return entry;
}

export interface UpdateHistoryData {
  updates: UpdateHistoryEntryData[];
}

export function validateUpdateHistory(v: unknown): UpdateHistoryData | null {
  // Backend returns a bare array; wrap it into { updates: [...] }.
  if (Array.isArray(v)) {
    const updates = validateArray(v, validateUpdateHistoryEntry);
    if (updates === null) return null;
    return { updates };
  }
  // Also accept { updates: [...] } shape for forward-compat.
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'updates') || !Array.isArray(v.updates)) return null;
  const updates = validateArray(v.updates, validateUpdateHistoryEntry);
  if (updates === null) return null;
  return { updates };
}

export interface UpdateHistoryPruneResultData {
  removed: number;
  remaining: number;
  backupPath?: string;
  prunedTransactionIds: string[];
}

export function validateUpdateHistoryPruneResult(v: unknown): UpdateHistoryPruneResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'removed') || !isNumber(v.removed)) return null;
  if (!Object.hasOwn(v, 'remaining') || !isNumber(v.remaining)) return null;
  // rc-3: the server always sends the ledger ids (even when empty) — a
  // missing or malformed array fails loud instead of degrading silently.
  if (!Object.hasOwn(v, 'prunedTransactionIds') || !Array.isArray(v.prunedTransactionIds)) return null;
  if (!v.prunedTransactionIds.every((id) => isString(id) && id.length > 0)) return null;
  const result: UpdateHistoryPruneResultData = {
    removed: v.removed,
    remaining: v.remaining,
    prunedTransactionIds: v.prunedTransactionIds,
  };
  if (Object.hasOwn(v, 'backupPath') && isString(v.backupPath)) {
    result.backupPath = v.backupPath;
  }
  return result;
}

// ── Approvals validators ──────────────────────────────────────────────────────

export interface ApprovalRecordData {
  approvalId: string;
  artifactId: string;
  channel: string;
  riskLevel: string;
  status: string;
  confidence: number | undefined;
  requestedAt: string;
  decidedAt: string | undefined;
  decidedBy: string | undefined;
  decisionNote: string | undefined;
  rejectionReason: string | undefined;
  summary: string | undefined;
  triggerReason: string | undefined;
  confidenceLabel: string | undefined;
  confidenceExplanation: string | undefined;
  effectDescription: string | undefined;
  rejectionEffect: string | undefined;
  isMvpProven?: boolean;
  /** PRI-890: non-fatal server warnings on the approve response (e.g. prompt
   * injection budget exclusion). Absent means no warning. */
  warning?: string;
}

function validateApprovalRecord(v: unknown): ApprovalRecordData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'approvalId') || !isString(v.approvalId)) return null;
  if (!Object.hasOwn(v, 'artifactId') || !isString(v.artifactId)) return null;
  if (!Object.hasOwn(v, 'channel') || !isString(v.channel)) return null;
  if (!Object.hasOwn(v, 'riskLevel') || !isString(v.riskLevel)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  if (Object.hasOwn(v, 'confidence') && !isNumber(v.confidence)) return null;
  if (!Object.hasOwn(v, 'requestedAt') || !isString(v.requestedAt)) return null;

  const result: ApprovalRecordData = {
    approvalId: v.approvalId, artifactId: v.artifactId, channel: v.channel,
    riskLevel: v.riskLevel, status: v.status,
    confidence: Object.hasOwn(v, 'confidence') && isNumber(v.confidence) ? v.confidence : undefined,
    requestedAt: v.requestedAt,
    decidedAt: Object.hasOwn(v, 'decidedAt') && isString(v.decidedAt) ? v.decidedAt : undefined,
    decidedBy: Object.hasOwn(v, 'decidedBy') && isString(v.decidedBy) ? v.decidedBy : undefined,
    decisionNote: Object.hasOwn(v, 'decisionNote') && isString(v.decisionNote) ? v.decisionNote : undefined,
    rejectionReason: Object.hasOwn(v, 'rejectionReason') && isString(v.rejectionReason) ? v.rejectionReason : undefined,
    summary: Object.hasOwn(v, 'summary') && isString(v.summary) ? v.summary : undefined,
    triggerReason: Object.hasOwn(v, 'triggerReason') && isString(v.triggerReason) ? v.triggerReason : undefined,
    confidenceLabel: Object.hasOwn(v, 'confidenceLabel') && isString(v.confidenceLabel) ? v.confidenceLabel : undefined,
    confidenceExplanation: Object.hasOwn(v, 'confidenceExplanation') && isString(v.confidenceExplanation) ? v.confidenceExplanation : undefined,
    effectDescription: Object.hasOwn(v, 'effectDescription') && isString(v.effectDescription) ? v.effectDescription : undefined,
    rejectionEffect: Object.hasOwn(v, 'rejectionEffect') && isString(v.rejectionEffect) ? v.rejectionEffect : undefined,
  };
  if (Object.hasOwn(v, 'isMvpProven') && isBoolean(v.isMvpProven)) result.isMvpProven = v.isMvpProven;
  if (Object.hasOwn(v, 'warning') && isString(v.warning)) result.warning = v.warning;
  return result;
}

export interface ApprovalListResultData {
  items: ApprovalRecordData[];
  total: number;
  stats: { pending: number; approved: number; rejected: number; cancelled: number };
}

export function validateApprovalListResult(v: unknown): ApprovalListResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'items') || !Array.isArray(v.items)) return null;
  if (!Object.hasOwn(v, 'total') || !isNumber(v.total)) return null;
  if (!Object.hasOwn(v, 'stats') || !isObject(v.stats)) return null;
  const { stats } = v;
  if (!Object.hasOwn(stats, 'pending') || !isNumber(stats.pending)) return null;
  if (!Object.hasOwn(stats, 'approved') || !isNumber(stats.approved)) return null;
  if (!Object.hasOwn(stats, 'rejected') || !isNumber(stats.rejected)) return null;
  if (!Object.hasOwn(stats, 'cancelled') || !isNumber(stats.cancelled)) return null;
  const items = validateArray(v.items, validateApprovalRecord);
  if (items === null) return null;
  return { items, total: v.total, stats: { pending: stats.pending, approved: stats.approved, rejected: stats.rejected, cancelled: stats.cancelled } };
}

// Re-export the private validateApprovalRecord for direct use
export { validateApprovalRecord as validateApprovalRecordDirect };

// ── Principles validators ─────────────────────────────────────────────────────

export interface PrincipleListItemData {
  id: string;
  text: string;
  triggerPattern: string;
  action: string;
  status: string;
  priority: string;
  scope: string;
  domain: string | null;
  evaluability: string;
  valueScore: number;
  adherenceRate: number;
  painPreventedCount: number;
  ruleCount: number;
  conflictsWithCount: number;
  createdAt: string;
  updatedAt: string;
  /** PRI-956 (F15): runtime authority revoked (activations deactivated). */
  runtimeDeactivated?: boolean;
  /** PRI-332: Detected language of the principle text */
  detectedLanguage: string;
  /** PRI-332 P1-5: Structured readability warning code */
  readabilityWarningCode?: 'technical_pattern' | 'diagnostic_residue' | 'title_too_long';
}

const VALID_WARNING_CODES = ['technical_pattern', 'diagnostic_residue', 'title_too_long'] as const;
type ReadabilityWarningCode = typeof VALID_WARNING_CODES[number];

function isReadabilityWarningCode(value: unknown): value is ReadabilityWarningCode {
  return isString(value) && (VALID_WARNING_CODES as readonly string[]).includes(value);
}

function validatePrincipleListItem(v: unknown): PrincipleListItemData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'text') || !isString(v.text)) return null;
  if (!Object.hasOwn(v, 'triggerPattern') || !isString(v.triggerPattern)) return null;
  if (!Object.hasOwn(v, 'action') || !isString(v.action)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  if (!Object.hasOwn(v, 'priority') || !isString(v.priority)) return null;
  if (!Object.hasOwn(v, 'scope') || !isString(v.scope)) return null;
  const domain = readNullableString(v, 'domain');
  if (!domain.valid) return null;
  if (!Object.hasOwn(v, 'evaluability') || !isString(v.evaluability)) return null;
  if (!Object.hasOwn(v, 'valueScore') || !isNumber(v.valueScore)) return null;
  if (!Object.hasOwn(v, 'adherenceRate') || !isNumber(v.adherenceRate)) return null;
  if (!Object.hasOwn(v, 'painPreventedCount') || !isNumber(v.painPreventedCount)) return null;
  if (!Object.hasOwn(v, 'ruleCount') || !isNumber(v.ruleCount)) return null;
  if (!Object.hasOwn(v, 'conflictsWithCount') || !isNumber(v.conflictsWithCount)) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  if (!Object.hasOwn(v, 'updatedAt') || !isString(v.updatedAt)) return null;
  const result: PrincipleListItemData = {
    id: v.id, text: v.text, triggerPattern: v.triggerPattern, action: v.action,
    status: v.status, priority: v.priority, scope: v.scope,
    domain: domain.value,
    evaluability: v.evaluability, valueScore: v.valueScore, adherenceRate: v.adherenceRate,
    painPreventedCount: v.painPreventedCount, ruleCount: v.ruleCount,
    conflictsWithCount: v.conflictsWithCount, createdAt: v.createdAt, updatedAt: v.updatedAt,
    // PRI-332: detectedLanguage — absent defaults to 'unknown'; present but malformed → fail loud (ERR-009)
    detectedLanguage: 'unknown',
  };
  if (Object.hasOwn(v, 'detectedLanguage')) {
    if (!isString(v.detectedLanguage)) return null;
    result.detectedLanguage = v.detectedLanguage;
  }
  // PRI-332 P1-5: readabilityWarningCode is optional — fail loud when present but invalid (ERR-009)
  if (Object.hasOwn(v, 'readabilityWarningCode')) {
    if (!isReadabilityWarningCode(v.readabilityWarningCode)) return null;
    result.readabilityWarningCode = v.readabilityWarningCode;
  }
  // PRI-956 (F15): optional runtime-revocation disclosure — present only when
  // the activations table reports a deactivated prompt activation.
  if (Object.hasOwn(v, 'runtimeDeactivated')) {
    if (v.runtimeDeactivated !== true) return null;
    result.runtimeDeactivated = true;
  }
  return result;
}

export interface PrinciplesListData {
  principles: PrincipleListItemData[];
  summary: { candidate: number; probation: number; active: number; deprecated: number; archived: number; total: number };
  categories?: Record<string, number>;
  /** If the approval cross-check was unavailable, this explains why (ERR-002) */
  approvalCrossCheckUnavailable?: string;
  /** PRI-956 (F15, D3): if the activations-table query was unavailable, this explains why — runtime status cannot be confirmed */
  revocationCheckUnavailable?: string;
}

// ── PD Core Principles (PRI-641) ─────────────────────────────────────────────
// Network-shape validator for GET /api/principles/core. Semantic content lives
// in the canonical server registry only — the browser never re-declares what
// T-01..T-10 must say, it only validates the shape it received.

export type CorePrincipleLayerData = 'foundational' | 'operating';

export interface CorePrincipleData {
  id: string;
  layer: CorePrincipleLayerData;
  name: string;
  nameZh: string;
  statement: string;
  statementZh: string;
}

export interface CorePrinciplesData {
  principles: CorePrincipleData[];
}

function validateCorePrinciple(v: unknown): CorePrincipleData | null {
  if (!isObject(v)) return null;
  if (!isString(v.id) || v.id.length === 0) return null;
  if (v.layer !== 'foundational' && v.layer !== 'operating') return null;
  if (!isString(v.name) || v.name.length === 0) return null;
  if (!isString(v.nameZh) || v.nameZh.length === 0) return null;
  if (!isString(v.statement) || v.statement.length === 0) return null;
  if (!isString(v.statementZh) || v.statementZh.length === 0) return null;
  return {
    id: v.id,
    layer: v.layer,
    name: v.name,
    nameZh: v.nameZh,
    statement: v.statement,
    statementZh: v.statementZh,
  };
}

export function validateCorePrinciples(v: unknown): CorePrinciplesData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principles') || !Array.isArray(v.principles)) return null;
  const principles = validateArray(v.principles, validateCorePrinciple);
  if (principles === null) return null;
  return { principles };
}


export function validatePrinciplesList(v: unknown): PrinciplesListData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principles') || !Array.isArray(v.principles)) return null;
  if (!Object.hasOwn(v, 'summary') || !isObject(v.summary)) return null;
  const s = v.summary;
  const { candidate, probation, active, deprecated, archived, total } = s;
  if (!isNumber(candidate) || !isNumber(probation) || !isNumber(active) || !isNumber(deprecated) || !isNumber(archived) || !isNumber(total)) return null;
  const principles = validateArray(v.principles, validatePrincipleListItem);
  if (principles === null) return null;
  // categories is optional (PRI-330) — EP-01: runtime validate, no `as` bypass
  // When present but invalid, fail loud (ERR-009: required-ish fields fail loud)
  let categories: Record<string, number> | undefined;
  if (Object.hasOwn(v, 'categories')) {
    if (!isObject(v.categories)) return null; // categories exists but is not an object → reject
    const raw = v.categories;
    const validated: Record<string, number> = {};
    for (const [key, val] of Object.entries(raw)) {
      if (!isNumber(val)) return null; // categories value is not a number → reject
      validated[key] = val;
    }
    if (Object.keys(validated).length > 0) {
      categories = validated;
    }
  }
  // approvalCrossCheckUnavailable — optional string, fail loud if wrong type
  // (ERR-009: required-ish fields fail loud; ERR-002: no silent degradation)
  if (Object.hasOwn(v, 'approvalCrossCheckUnavailable') && !isString(v.approvalCrossCheckUnavailable)) {
    return null;
  }
  const approvalCrossCheckUnavailable = isString(v.approvalCrossCheckUnavailable)
    ? v.approvalCrossCheckUnavailable
    : undefined;

  // PRI-956 (F15, D3): revocationCheckUnavailable — optional string
  if (Object.hasOwn(v, 'revocationCheckUnavailable') && !isString(v.revocationCheckUnavailable)) {
    return null;
  }
  const revocationCheckUnavailable = isString(v.revocationCheckUnavailable)
    ? v.revocationCheckUnavailable
    : undefined;

  return {
    principles,
    summary: { candidate, probation, active, deprecated, archived, total },
    ...(categories !== undefined ? { categories } : {}),
    ...(approvalCrossCheckUnavailable !== undefined ? { approvalCrossCheckUnavailable } : {}),
    ...(revocationCheckUnavailable !== undefined ? { revocationCheckUnavailable } : {}),
  };
}

// ── Approval group validators ─────────────────────────────────────────────────

export interface ApprovalApproveBlockData {
  code: 'identity_unresolved' | 'artifact_unavailable' | 'budget_exceeded' | 'route_unconfirmed' | 'authority_unreadable' | 'content_unconfirmed' | 'strategic_conflict_unconfirmed' | 'owner_boundary_conflict' | 'core_principle_conflict';
  reason: string;
  nextAction: string;
}

const APPROVE_BLOCK_CODES: readonly ApprovalApproveBlockData['code'][] = [
  'identity_unresolved',
  'artifact_unavailable',
  'budget_exceeded',
  'route_unconfirmed',
  'authority_unreadable',
  'content_unconfirmed',
  'strategic_conflict_unconfirmed',
  // PRI-1238: the strategic gate refuses boundary (non-negotiables /
  // stop-escalation) and core-principle conflicts with these codes. Dropping
  // them here would hide a REAL server fence and offer a button the server
  // rejects (the P2-1 bug class).
  'owner_boundary_conflict',
  'core_principle_conflict',
];

function validateApproveBlock(value: unknown): ApprovalApproveBlockData | undefined {
  if (!isObject(value)) return undefined;
  const { code } = value;
  if (!isString(code) || !APPROVE_BLOCK_CODES.includes(code as ApprovalApproveBlockData['code'])) return undefined;
  if (!isString(value.reason) || !isString(value.nextAction)) return undefined;
  return { code: code as ApprovalApproveBlockData['code'], reason: value.reason, nextAction: value.nextAction };
}

export interface StrategicConflictData {
  isV2: boolean;
  relevance: string | null;
  conflictStatus: string | null;
  conflicts: { against: string; ref: string; status: string }[];
  resolved: boolean;
  blockCode: string | null;
  reason: string | null;
  nextAction: string | null;
}

/**
 * rc-1/rc-2: the verdict is server data, so every field is re-validated. A
 * malformed verdict is dropped entirely — the card then falls back to its
 * existing readiness rules instead of rendering an unverified claim.
 */
export function validateStrategicConflict(v: unknown): StrategicConflictData | undefined {
  if (!isObject(v)) return undefined;
  if (typeof v.isV2 !== 'boolean' || typeof v.resolved !== 'boolean') return undefined;
  const nullableString = (key: string): string | null | undefined => {
    if (!Object.hasOwn(v, key)) return null;
    const value = v[key];
    return typeof value === 'string' ? value : value === null ? null : undefined;
  };
  const relevance = nullableString('relevance');
  const conflictStatus = nullableString('conflictStatus');
  const blockCode = nullableString('blockCode');
  const reason = nullableString('reason');
  const nextAction = nullableString('nextAction');
  if (relevance === undefined || conflictStatus === undefined || blockCode === undefined || reason === undefined || nextAction === undefined) {
    return undefined;
  }
  const conflicts: StrategicConflictData['conflicts'] = [];
  if (Object.hasOwn(v, 'conflicts')) {
    if (!Array.isArray(v.conflicts)) return undefined;
    for (const entry of v.conflicts) {
      if (!isObject(entry)) return undefined;
      if (typeof entry.against !== 'string' || typeof entry.ref !== 'string' || typeof entry.status !== 'string') return undefined;
      conflicts.push({ against: entry.against, ref: entry.ref, status: entry.status });
    }
  }
  return { isV2: v.isV2, relevance, conflictStatus, conflicts, resolved: v.resolved, blockCode, reason, nextAction };
}

export interface ApprovalGroupRecordData {
  id: string;
  artifactId: string;
  channel: string;
  createdAt: string;
  status: string;
  /** Server-proven reason THIS record cannot be approved right now. */
  approveBlock?: ApprovalApproveBlockData;
  /** This record's own revision review is incomplete; absent = no such defect. */
  revisionReviewUnavailable?: boolean;
  /**
   * SIA v1.2: this record's OWN strategic-conflict verdict. Per-approval, never
   * per-group — sibling records can carry different conflict states.
   */
  strategicConflict?: StrategicConflictData;
}

function validateApprovalGroupRecord(v: unknown): ApprovalGroupRecordData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'artifactId') || !isString(v.artifactId)) return null;
  if (!Object.hasOwn(v, 'channel') || !isString(v.channel)) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  const record: ApprovalGroupRecordData = { id: v.id, artifactId: v.artifactId, channel: v.channel, createdAt: v.createdAt, status: v.status };
  // The fence is per record: a malformed value is dropped (the card then keeps
  // its previous approve-enabled behavior), never trusted via `as` (rc-1/rc-2).
  if (Object.hasOwn(v, 'approveBlock')) {
    const block = validateApproveBlock(v.approveBlock);
    if (block !== undefined) record.approveBlock = block;
  }
  if (Object.hasOwn(v, 'revisionReviewUnavailable')) {
    if (typeof v.revisionReviewUnavailable !== 'boolean') return null;
    record.revisionReviewUnavailable = v.revisionReviewUnavailable;
  }
  if (Object.hasOwn(v, 'strategicConflict')) {
    const conflict = validateStrategicConflict(v.strategicConflict);
    if (conflict !== undefined) record.strategicConflict = conflict;
  }
  return record;
}

export interface ApprovalGroupData {
  principleId: string;
  principleTitle: string;
  /** Wave 7: human-readable principle text from artifact contentJson, if available */
  candidateDescription?: string;
  /**
   * PR-1894: whether this candidate's own serialized prompt entry fits the
   * injection budget alone. Absent = unknown, which the badge treats as
   * "do not promise rotation".
   */
  revisionReviewUnavailable?: boolean;
  revisionReview?: { artifactId?: string; artifactDigest?: string; oldStatement: string; newStatement: string; intentFields: Record<string, string> };
  fitsPromptBudget?: boolean;
  /**
   * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: honest tier classification of the
   * candidate's own entry vs the supported budget range. `model_dependent`
   * qualifies the rotation promise (fits only on larger-context models).
   */
  promptBudgetTierFit?: 'fits_all_tiers' | 'model_dependent' | 'exceeds_max_tier' | 'unconfirmed';
  /**
   * PRI-940: the pinned artifact is missing from the store, so the card has no
   * human-readable payload and `principleTitle` carries the synthesized
   * `unlinked:<artifactId>` machine id, which must never render as a title.
   */
  artifactUnavailable?: boolean;
  status: string;
  records: ApprovalGroupRecordData[];
}

function validateApprovalGroup(v: unknown): ApprovalGroupData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principleId') || !isString(v.principleId)) return null;
  if (!Object.hasOwn(v, 'principleTitle') || !isString(v.principleTitle)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  if (!Object.hasOwn(v, 'records') || !Array.isArray(v.records)) return null;
  const records = validateArray(v.records, validateApprovalGroupRecord);
  if (records === null) return null;
  const result: ApprovalGroupData = { principleId: v.principleId, principleTitle: v.principleTitle, status: v.status, records };
  if (Object.hasOwn(v, 'revisionReviewUnavailable')) {
    if (typeof v.revisionReviewUnavailable !== 'boolean') return null;
    result.revisionReviewUnavailable = v.revisionReviewUnavailable;
  }
  if (Object.hasOwn(v, 'revisionReview')) {
    const review = v.revisionReview;
    if (!isObject(review) || typeof review.oldStatement !== 'string' || typeof review.newStatement !== 'string' || !isObject(review.intentFields)) return null;
    const intentFields: Record<string, string> = {};
    for (const key of ['ownerIntent', 'targetBehavior', 'forbiddenBehavior', 'evidenceSource', 'validationExpectation']) {
      const value = review.intentFields[key];
      if (value !== undefined && typeof value !== 'string') return null;
      if (typeof value === 'string') intentFields[key] = value;
    }
    result.revisionReview = { oldStatement: review.oldStatement, newStatement: review.newStatement, intentFields,
      ...(typeof review.artifactId === 'string' ? { artifactId: review.artifactId } : {}),
      ...(typeof review.artifactDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(review.artifactDigest) ? { artifactDigest: review.artifactDigest } : {}) };
  }
  // Wave 7: optional candidateDescription from artifact contentJson
  if (Object.hasOwn(v, 'candidateDescription') && isString(v.candidateDescription) && v.candidateDescription.length > 0) {
    result.candidateDescription = v.candidateDescription;
  }
  // PR-1894: optional fitsPromptBudget. Only a real boolean is propagated; a
  // present-but-wrong value is dropped (rc-1/rc-2) so the badge falls back to
  // copy that promises nothing rather than rendering an unverified claim.
  if (Object.hasOwn(v, 'fitsPromptBudget') && typeof v.fitsPromptBudget === 'boolean') {
    result.fitsPromptBudget = v.fitsPromptBudget;
  }
  // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: optional tier fit, whitelist +
  // drop-on-invalid (same rule). Absent keeps the boolean-only behavior.
  if (
    Object.hasOwn(v, 'promptBudgetTierFit')
    && (v.promptBudgetTierFit === 'fits_all_tiers' || v.promptBudgetTierFit === 'model_dependent'
      || v.promptBudgetTierFit === 'exceeds_max_tier' || v.promptBudgetTierFit === 'unconfirmed')
  ) {
    result.promptBudgetTierFit = v.promptBudgetTierFit;
  }
  // PRI-940: optional artifactUnavailable. Only a real boolean is propagated; a
  // present-but-wrong value is dropped so the card keeps its plain untitled
  // fallback rather than rendering an unverified claim.
  if (Object.hasOwn(v, 'artifactUnavailable') && typeof v.artifactUnavailable === 'boolean') {
    result.artifactUnavailable = v.artifactUnavailable;
  }
  return result;
}

export interface ApprovalsGroupedData {
  groups: ApprovalGroupData[];
  generatedAt: string;
  note?: string;
  /** PRI-908: prompt-channel injection budget status for the pre-approval forecast. */
  promptInjection?: PromptInjectionBudgetStatus;
}

export function validatePromptInjectionBudgetStatus(v: unknown): PromptInjectionBudgetStatus | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'budget') || !Object.hasOwn(v, 'usedChars') || !Object.hasOwn(v, 'truncated')) return null;
  const { budget, usedChars, truncated } = v;
  if (
    typeof budget !== 'number' || !Number.isInteger(budget) || budget <= 0 ||
    typeof usedChars !== 'number' || !Number.isInteger(usedChars) || usedChars < 0 ||
    typeof truncated !== 'boolean'
  ) {
    return null;
  }
  const result: PromptInjectionBudgetStatus = { budget, usedChars, truncated };
  // PR-1894: these are optional so a pre-PR-1894 server payload still
  // validates (backward compatibility). A present-but-invalid value is
  // DROPPED, never propagated (rc-1/rc-2): the UI then falls back to
  // policy-agnostic copy rather than rendering an unverified policy claim.
  // Final review P1-1: the boolean became a three-state string; absent
  // behaves as 'unknown' (never FIFO).
  if (Object.hasOwn(v, 'productionRotation') && isPromptProductionRotation(v.productionRotation)) {
    result.productionRotation = v.productionRotation;
  }
  if (Object.hasOwn(v, 'eligibleCount') && typeof v.eligibleCount === 'number' && Number.isInteger(v.eligibleCount) && v.eligibleCount >= 0) {
    result.eligibleCount = v.eligibleCount;
  }
  // PD_PROMPT_CAPACITY_V1 (R-A1/R-A2/R-A3): additive optional fields, same
  // drop-on-invalid rule. capacityStatus drives the 未确认 badge; without it
  // the payload behaves as 'confirmed' (pre-SPEC server compat).
  if (Object.hasOwn(v, 'capacityStatus') && (v.capacityStatus === 'confirmed' || v.capacityStatus === 'unconfirmed')) {
    result.capacityStatus = v.capacityStatus;
  }
  if (Object.hasOwn(v, 'hostKind') && (v.hostKind === 'openclaw' || v.hostKind === 'codex' || v.hostKind === 'workbuddy')) {
    result.hostKind = v.hostKind;
  }
  if (Object.hasOwn(v, 'route') && (v.route === 'legacy_trim' || v.route === 'shared_render')) {
    result.route = v.route;
  }
  if (Object.hasOwn(v, 'unit') && v.unit === 'utf16_code_units') {
    result.unit = v.unit;
  }
  if (Object.hasOwn(v, 'budgetScope') && (v.budgetScope === 'selected_lines' || v.budgetScope === 'full_directive_context')) {
    result.budgetScope = v.budgetScope;
  }
  if (Object.hasOwn(v, 'fullRenderChars') && typeof v.fullRenderChars === 'number' && Number.isInteger(v.fullRenderChars) && v.fullRenderChars >= 0) {
    result.fullRenderChars = v.fullRenderChars;
  }
  if (Object.hasOwn(v, 'oversizedActivationIds') && Array.isArray(v.oversizedActivationIds) && v.oversizedActivationIds.every(isString)) {
    result.oversizedActivationIds = v.oversizedActivationIds;
  }
  if (Object.hasOwn(v, 'oversizedDiagnosticTruncated') && typeof v.oversizedDiagnosticTruncated === 'boolean') {
    result.oversizedDiagnosticTruncated = v.oversizedDiagnosticTruncated;
  }
  if (Object.hasOwn(v, 'unconfirmedReason') && isString(v.unconfirmedReason)) {
    result.unconfirmedReason = v.unconfirmedReason;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) {
    result.nextAction = v.nextAction;
  }
  // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §7: budget provenance, additive +
  // drop-on-invalid. Absent behaves as the legacy fixed-budget view
  // (pre-SPEC server compat).
  if (Object.hasOwn(v, 'budgetCapacitySource') && isPromptBudgetCapacitySource(v.budgetCapacitySource)) {
    result.budgetCapacitySource = v.budgetCapacitySource;
  }
  if (Object.hasOwn(v, 'budgetFallbackReason') && isPromptBudgetFallbackReason(v.budgetFallbackReason)) {
    result.budgetFallbackReason = v.budgetFallbackReason;
  }
  if (Object.hasOwn(v, 'budgetCapacityStatus') && isPromptBudgetCapacityStatus(v.budgetCapacityStatus)) {
    result.budgetCapacityStatus = v.budgetCapacityStatus;
  }
  if (Object.hasOwn(v, 'budgetContextWindowTokens') && typeof v.budgetContextWindowTokens === 'number' && Number.isInteger(v.budgetContextWindowTokens) && v.budgetContextWindowTokens > 0) {
    result.budgetContextWindowTokens = v.budgetContextWindowTokens;
  }
  // PRI-1017: observation timestamp — a PAST runtime fact, never a live
  // claim. Present-but-invalid drops (rc-1/rc-2), never propagated.
  if (Object.hasOwn(v, 'budgetObservedAt') && isString(v.budgetObservedAt) && v.budgetObservedAt.length > 0 && Number.isFinite(Date.parse(v.budgetObservedAt))) {
    result.budgetObservedAt = v.budgetObservedAt;
  }
  if (Object.hasOwn(v, 'perHost') && Array.isArray(v.perHost)) {
    // rc-4: validate every element, not just "is array".
    const perHost: PromptInjectionPerHostForecast[] = [];
    for (const entry of v.perHost) {
      if (!isObject(entry)) return null;
      const { hostKind, route, usedChars: hostUsed, truncated: hostTruncated } = entry;
      if ((hostKind !== 'openclaw' && hostKind !== 'codex' && hostKind !== 'workbuddy')
        || (route !== 'legacy_trim' && route !== 'shared_render')
        || typeof hostUsed !== 'number' || !Number.isInteger(hostUsed) || hostUsed < 0
        || typeof hostTruncated !== 'boolean') {
        return null;
      }
      const forecast: PromptInjectionPerHostForecast = { hostKind, route, usedChars: hostUsed, truncated: hostTruncated };
      // PRI-1017: per-host budget basis (additive, drop-on-invalid). Absent
      // behaves as the pre-PRI-1017 payload where the headline budget was
      // shared — the UI must not present one host's window as another's.
      if (Object.hasOwn(entry, 'budget') && typeof entry.budget === 'number' && Number.isInteger(entry.budget) && entry.budget > 0) {
        forecast.budget = entry.budget;
      }
      if (Object.hasOwn(entry, 'budgetCapacitySource') && isPromptBudgetCapacitySource(entry.budgetCapacitySource)) {
        forecast.budgetCapacitySource = entry.budgetCapacitySource;
      }
      if (Object.hasOwn(entry, 'budgetCapacityStatus') && isPromptBudgetCapacityStatus(entry.budgetCapacityStatus)) {
        forecast.budgetCapacityStatus = entry.budgetCapacityStatus;
      }
      if (Object.hasOwn(entry, 'budgetObservedAt') && isString(entry.budgetObservedAt) && entry.budgetObservedAt.length > 0 && Number.isFinite(Date.parse(entry.budgetObservedAt))) {
        forecast.budgetObservedAt = entry.budgetObservedAt;
      }
      if (Object.hasOwn(entry, 'budgetFallbackReason') && isPromptBudgetFallbackReason(entry.budgetFallbackReason)) {
        forecast.budgetFallbackReason = entry.budgetFallbackReason;
      }
      // Final review P1-3: this host's own rotation state (static host
      // capability). Drop-on-invalid — absent behaves as 'unknown'.
      if (Object.hasOwn(entry, 'rotation') && (entry.rotation === 'rotates' || entry.rotation === 'does_not_rotate')) {
        forecast.rotation = entry.rotation;
      }
      perHost.push(forecast);
    }
    result.perHost = perHost;
  }
  return result;
}

export function validateApprovalsGrouped(v: unknown): ApprovalsGroupedData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'groups') || !Array.isArray(v.groups)) return null;
  if (!Object.hasOwn(v, 'generatedAt') || !isString(v.generatedAt)) return null;
  const groups = validateArray(v.groups, validateApprovalGroup);
  if (groups === null) return null;
  const result: ApprovalsGroupedData = { groups, generatedAt: v.generatedAt };
  if (Object.hasOwn(v, 'note') && isString(v.note)) result.note = v.note;
  // PRI-908: additive optional field — malformed/absent forecast degrades to
  // "no badge" (the approve-time warning from PRI-890 remains the fail-loud
  // exclusion report), never to a rejected payload.
  if (Object.hasOwn(v, 'promptInjection')) {
    const promptInjection = validatePromptInjectionBudgetStatus(v.promptInjection);
    if (promptInjection !== null) result.promptInjection = promptInjection;
  }
  return result;
}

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
  sourceKind: string;
  observedAt: string;
  state: EvidenceChainStateData;
  summary: string;
  admissionDecision?: string;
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

function validateEvidenceChainRecord(v: unknown): EvidenceChainRecordData | null {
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

// ── Principles Output Language (PRI-332 P1-1) ──────────────────────────────

export interface OutputLanguageData {
  outputLanguage: string;
  source: string;
}

const VALID_OUTPUT_LANGUAGE_VALUES = ['zh-CN', 'en'] as const;

export function validateOutputLanguage(v: unknown): OutputLanguageData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'outputLanguage') || !isString(v.outputLanguage)) return null;
  if (!(VALID_OUTPUT_LANGUAGE_VALUES as readonly string[]).includes(v.outputLanguage)) return null;
  if (!Object.hasOwn(v, 'source') || !isString(v.source)) return null;
  return { outputLanguage: v.outputLanguage, source: v.source };
}

// ── Adaptive Activation settings (Codex desktop, append-only v1) ─────────────

export type AdaptiveCandidateEmptyStateData =
  | 'ok'
  | 'zero'
  | 'prompt_disabled'
  | 'db_missing'
  | 'read_failed';

const ADAPTIVE_EMPTY_STATES: ReadonlySet<string> = new Set([
  'ok', 'zero', 'prompt_disabled', 'db_missing', 'read_failed',
]);

export type AdaptiveEvidenceStatusData = 'observed' | 'not_observed' | 'unknown';

const ADAPTIVE_EVIDENCE_STATUSES: ReadonlySet<string> = new Set([
  'observed', 'not_observed', 'unknown',
]);

export type AdaptiveEvidenceReasonData =
  | 'observed'
  | 'observed_partial'
  | 'no_adaptive_fact'
  | 'logs_unreadable'
  | 'records_unreadable';

const ADAPTIVE_EVIDENCE_REASONS: ReadonlySet<string> = new Set([
  'observed', 'observed_partial', 'no_adaptive_fact', 'logs_unreadable', 'records_unreadable',
]);

export interface AdaptiveEvidenceData {
  status: AdaptiveEvidenceStatusData;
  reason: AdaptiveEvidenceReasonData;
  parseFailures: number;
  logFilesRead: number;
}

/** Counts: non-negative safe integers only (rejects NaN, ±Infinity, floats, negatives). */
function isNonNegativeSafeInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

export interface AdaptiveInjectionRecordData {
  ts: string | null;
  runId: string | null;
  sessionId: string;
  resultCode: string;
  scored: boolean;
  appendedActivationId: string | null;
  activationIds: string[];
}

export type AdaptiveActivationHostData = 'codex' | 'workbuddy';

export interface AdaptiveActivationViewData {
  workspaceDir: string;
  /**
   * PRI-1127: the selected host's real switch state. OPTIONAL on the wire so
   * an older Console response (Codex-only) still validates; the UI falls back
   * to `codex` when it is absent. Never a second truth.
   */
  host?: {
    kind: AdaptiveActivationHostData;
    integrationEnabled?: boolean;
    flag: string;
    enabled: boolean;
    serviceConfigured: boolean;
    saved: boolean;
  };
  codex: { enabled: boolean; serviceConfigured: boolean; saved: boolean; timing: 'sync' | 'background' };
  service: {
    presetId: string;
    endpoint: string;
    model: string;
    provider: string | null;
    responseModels: string[];
    apiKeyEnv: string;
    credentialSeenInConsoleProcess: boolean;
  };
  replaceableActivationIds: string[];
  appendOnlyEligible: boolean;
  otherHostAaEnabled: ('openclaw' | 'codex' | 'workbuddy')[];
  candidates: {
    validCount: number;
    blockingWarnings: string[];
    aborted: boolean;
    emptyState: AdaptiveCandidateEmptyStateData;
  };
  lastRecord: AdaptiveInjectionRecordData | null;
  /** PRI-1127 result fields; optional for older responses, derived when absent. */
  lastRound?: {
    runId: string | null;
    appendedActivationId: string | null;
    activationIds: string[];
    independentRequestSent: boolean;
    matchedBy: readonly ['workspace', 'host', 'turn'];
  } | null;
  evidence: AdaptiveEvidenceData;
}

function isNullableString(v: unknown): v is string | null {
  return v === null || isString(v);
}

function validateAdaptiveRecord(v: unknown): AdaptiveInjectionRecordData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ts') || !isNullableString(v.ts)) return null;
  if (!Object.hasOwn(v, 'runId') || !isNullableString(v.runId)) return null;
  if (!Object.hasOwn(v, 'sessionId') || !isString(v.sessionId)) return null;
  if (!Object.hasOwn(v, 'resultCode') || !isString(v.resultCode)) return null;
  if (!Object.hasOwn(v, 'scored') || !isBoolean(v.scored)) return null;
  if (!Object.hasOwn(v, 'appendedActivationId') || !isNullableString(v.appendedActivationId)) return null;
  if (!Object.hasOwn(v, 'activationIds') || !Array.isArray(v.activationIds)) return null;
  if (!v.activationIds.every(isString)) return null;
  return {
    ts: v.ts,
    runId: v.runId,
    sessionId: v.sessionId,
    resultCode: v.resultCode,
    scored: v.scored,
    appendedActivationId: v.appendedActivationId,
    activationIds: v.activationIds,
  };
}

function stringArray(v: unknown): string[] | null {
  if (!Array.isArray(v) || !v.every(isString)) return null;
  return v;
}

export function validateAdaptiveActivationView(v: unknown): AdaptiveActivationViewData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'workspaceDir') || !isString(v.workspaceDir)) return null;

  if (!Object.hasOwn(v, 'codex') || !isObject(v.codex)) return null;
  const { codex } = v;
  if (!isBoolean(codex.enabled) || !isBoolean(codex.serviceConfigured) || !isBoolean(codex.saved)) return null;
  if (codex.timing !== 'sync' && codex.timing !== 'background') return null;

  if (!Object.hasOwn(v, 'service') || !isObject(v.service)) return null;
  const {service} = v;
  if (!isString(service.presetId) || !isString(service.endpoint) || !isString(service.model)) return null;
  if (!isNullableString(service.provider) || !isString(service.apiKeyEnv)) return null;
  if (!isBoolean(service.credentialSeenInConsoleProcess)) return null;
  const responseModels = stringArray(service.responseModels);
  if (responseModels === null) return null;

  if (!Object.hasOwn(v, 'replaceableActivationIds')) return null;
  const replaceableActivationIds = stringArray(v.replaceableActivationIds);
  if (replaceableActivationIds === null) return null;
  if (!Object.hasOwn(v, 'appendOnlyEligible') || !isBoolean(v.appendOnlyEligible)) return null;

  if (!Object.hasOwn(v, 'otherHostAaEnabled') || !Array.isArray(v.otherHostAaEnabled)) return null;
  const otherHostAaEnabled: ('openclaw' | 'codex' | 'workbuddy')[] = [];
  for (const entry of v.otherHostAaEnabled) {
    if (entry !== 'openclaw' && entry !== 'codex' && entry !== 'workbuddy') return null;
    otherHostAaEnabled.push(entry);
  }

  if (!Object.hasOwn(v, 'candidates') || !isObject(v.candidates)) return null;
  const {candidates} = v;
  if (!isNonNegativeSafeInteger(candidates.validCount) || !isBoolean(candidates.aborted)) return null;
  if (!Object.hasOwn(candidates, 'blockingWarnings')) return null;
  const blockingWarnings = stringArray(candidates.blockingWarnings);
  if (blockingWarnings === null) return null;
  if (!isString(candidates.emptyState) || !ADAPTIVE_EMPTY_STATES.has(candidates.emptyState)) return null;

  if (!Object.hasOwn(v, 'lastRecord')) return null;
  const lastRecord = v.lastRecord === null ? null : validateAdaptiveRecord(v.lastRecord);
  if (v.lastRecord !== null && lastRecord === null) return null;

  // Evidence tri-state is REQUIRED and closed. A payload that only carries a
  // record (or only its absence) is rejected: UNKNOWN must never be inferred
  // as NOT_OBSERVED by a missing field.
  if (!Object.hasOwn(v, 'evidence') || !isObject(v.evidence)) return null;
  const {evidence} = v;
  if (!isString(evidence.status) || !ADAPTIVE_EVIDENCE_STATUSES.has(evidence.status)) return null;
  if (!isString(evidence.reason) || !ADAPTIVE_EVIDENCE_REASONS.has(evidence.reason)) return null;
  if (!isNonNegativeSafeInteger(evidence.parseFailures)) return null;
  if (!isNonNegativeSafeInteger(evidence.logFilesRead)) return null;

  // PRI-1127: host scope is optional on the wire (older Codex-only responses),
  // but when present it must be a closed, fully typed fact.
  let host: AdaptiveActivationViewData['host'];
  if (Object.hasOwn(v, 'host') && v.host !== null && v.host !== undefined) {
    if (!isObject(v.host)) return null;
    const h = v.host;
    if ((h.kind !== 'codex' && h.kind !== 'workbuddy') || !isString(h.flag)
      || !isBoolean(h.enabled) || !isBoolean(h.serviceConfigured) || !isBoolean(h.saved)) return null;
    if (h.integrationEnabled !== undefined && !isBoolean(h.integrationEnabled)) return null;
    host = {
      kind: h.kind, flag: h.flag, enabled: h.enabled, serviceConfigured: h.serviceConfigured, saved: h.saved,
      ...(h.integrationEnabled !== undefined ? { integrationEnabled: h.integrationEnabled } : {}),
    };
  } else {
    // Derived ONLY from the existing Codex fact — never invented.
    host = {
      kind: 'codex', flag: 'host.codex.adaptive_activation',
      enabled: codex.enabled, serviceConfigured: codex.serviceConfigured, saved: codex.saved,
    };
  }

  // Result fields are always derived from the SAME validated record. An older
  // response without `lastRound` gets the identical derivation; a present one
  // is type-checked but `matchedBy` is a fixed contract, never trusted.
  let lastRound: AdaptiveActivationViewData['lastRound'] = null;
  if (lastRecord !== null) {
    lastRound = {
      runId: lastRecord.runId,
      appendedActivationId: lastRecord.appendedActivationId,
      activationIds: [...lastRecord.activationIds],
      independentRequestSent: lastRecord.scored,
      matchedBy: ['workspace', 'host', 'turn'] as const,
    };
  }
  if (Object.hasOwn(v, 'lastRound') && v.lastRound !== null && v.lastRound !== undefined) {
    // A same-turn result cannot exist without the injection record it was
    // derived from. Accepting it would let a payload claim an append that no
    // record backs (rc-1: derived facts stay derived).
    if (lastRecord === null) return null;
    if (!isObject(v.lastRound)) return null;
    const r = v.lastRound;
    if (!isNullableString(r.runId) || !isNullableString(r.appendedActivationId)
      || !isBoolean(r.independentRequestSent) || !Array.isArray(r.activationIds)
      || !r.activationIds.every(isString)) return null;
    if (r.runId !== lastRecord.runId || r.appendedActivationId !== lastRecord.appendedActivationId
      || r.independentRequestSent !== lastRecord.scored
      || r.activationIds.length !== lastRecord.activationIds.length
      || r.activationIds.some((id, index) => id !== lastRecord.activationIds[index])) return null;
  }

  return {
    workspaceDir: v.workspaceDir,
    host,
    codex: { enabled: codex.enabled, serviceConfigured: codex.serviceConfigured, saved: codex.saved, timing: codex.timing },
    service: {
      presetId: service.presetId,
      endpoint: service.endpoint,
      model: service.model,
      provider: service.provider,
      responseModels,
      apiKeyEnv: service.apiKeyEnv,
      credentialSeenInConsoleProcess: service.credentialSeenInConsoleProcess,
    },
    replaceableActivationIds,
    appendOnlyEligible: v.appendOnlyEligible,
    otherHostAaEnabled,
    candidates: {
      validCount: candidates.validCount,
      blockingWarnings,
      aborted: candidates.aborted,
      emptyState: candidates.emptyState as AdaptiveCandidateEmptyStateData,
    },
    lastRecord,
    lastRound,
    evidence: {
      status: evidence.status as AdaptiveEvidenceStatusData,
      reason: evidence.reason as AdaptiveEvidenceReasonData,
      parseFailures: evidence.parseFailures,
      logFilesRead: evidence.logFilesRead,
    },
  };
}

// ── Apply Update Result ──────────────────────────────────────────────────────

export interface ApplyUpdateResultData {
  success: boolean;
  message: string;
  /** PRI-848 (SPEC §12.1): a policy refusal is a structured non-success, never a success-shaped "no update applied". */
  refusal?: boolean;
  /** PRI-848: explicit result state. `update_in_progress` = the detached
   * executor accepted the transaction; poll the transaction endpoint until it
   * reaches a terminal phase. */
  state?: 'update_blocked' | 'awaiting_restart' | 'update_in_progress';
  /** PRI-848: queryable transaction id of the confirmed update (SPEC §12.1 continuation contract). */
  transactionId?: string;
  updatedFiles?: string[];
  backupPath?: string;
  newVersion?: string;
  /** True when the update only covered the OpenClaw plugin (Codex adapter not updated). */
  partialUpdate?: boolean;
  /** True when a console restart is needed to load the new code (full update). */
  requiresRestart?: boolean;
  /** Structured error reason (e.g. 'file_locked' for EPERM). */
  reason?: string;
  /** Suggested next action when the update fails. */
  nextAction?: string;
  /** Present when the OpenClaw gateway could not be stopped/restarted around the update (PRI-723). */
  gatewayNotice?: string;
  /**
   * The console process that accepted the transaction. The page keeps it as
   * its baseline for the release handover: the first transaction answer it
   * can read may already come from the successor.
   */
  serverPid?: number;
}

/** A process id as this file accepts one: a positive safe integer (the console's `serverPid`). */
export function isProcessId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function validateApplyUpdateResult(v: unknown): ApplyUpdateResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'success') || typeof v.success !== 'boolean') return null;
  if (!Object.hasOwn(v, 'message') || !isString(v.message)) return null;
  const result: ApplyUpdateResultData = {
    success: v.success,
    message: v.message,
  };
  if (Object.hasOwn(v, 'refusal') && typeof v.refusal === 'boolean') {
    result.refusal = v.refusal;
  }
  if (Object.hasOwn(v, 'state') && isString(v.state)
    && (v.state === 'update_blocked' || v.state === 'awaiting_restart' || v.state === 'update_in_progress')) {
    result.state = v.state;
  }
  if (Object.hasOwn(v, 'transactionId') && isString(v.transactionId)) {
    result.transactionId = v.transactionId;
  }
  if (isProcessId(v.serverPid)) {
    result.serverPid = v.serverPid;
  }
  if (Object.hasOwn(v, 'updatedFiles') && Array.isArray(v.updatedFiles)) {
    result.updatedFiles = v.updatedFiles.filter((f: unknown): f is string => typeof f === 'string');
  }
  if (Object.hasOwn(v, 'backupPath') && isString(v.backupPath)) {
    result.backupPath = v.backupPath;
  }
  if (Object.hasOwn(v, 'newVersion') && isString(v.newVersion)) {
    result.newVersion = v.newVersion;
  }
  if (Object.hasOwn(v, 'partialUpdate') && typeof v.partialUpdate === 'boolean') {
    result.partialUpdate = v.partialUpdate;
  }
  if (Object.hasOwn(v, 'requiresRestart') && typeof v.requiresRestart === 'boolean') {
    result.requiresRestart = v.requiresRestart;
  }
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) {
    result.reason = v.reason;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) {
    result.nextAction = v.nextAction;
  }
  if (Object.hasOwn(v, 'gatewayNotice') && isString(v.gatewayNotice)) {
    result.gatewayNotice = v.gatewayNotice;
  }
  return result;
}

// ── Update recovery / transaction validators (PRI-848, SPEC §12.1) ──────────

export interface UpdateRecoveryItem {
  transactionId: string;
  lastState: string | null;
  lastAt: string | null;
  productVersion: string | null;
  tornTailDetected: boolean;
}

export interface UpdateRecoverySuperseded {
  transactionId: string;
  reason: string;
}

export interface UpdateRecoveryData {
  needsRecovery: boolean;
  unfinished: UpdateRecoveryItem[];
  broken: { transactionId: string; reason: string }[];
  /**
   * PRI-896: non-terminal journals the live release has already superseded.
   * Reported separately (rc-9: never a silent drop) but never hold the alarm.
   */
  superseded: UpdateRecoverySuperseded[];
  /**
   * PRI-1069/1070 (G1 P0-4): terminal `failed` transactions whose detail
   * carries a restore-inconsistency marker — the physical install is NOT what
   * the terminal state implies. They stay alarmed until a later completed
   * install records their recovery.
   */
  recoveryRequired: { transactionId: string; reason: string }[];
  /**
   * rc-9 (PRI-896/CR-2): active.json could not be read, so recovery had no
   * live-release evidence and every non-terminal journal is conservatively an
   * alarm. When true the alarm is retained for lack of a readable active
   * record — repair active.json rather than the journals.
   */
  activeRecordUnreadable?: boolean;
  nextAction?: string;
}

export function validateUpdateRecovery(v: unknown): UpdateRecoveryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'needsRecovery') || typeof v.needsRecovery !== 'boolean') return null;
  const unfinished: UpdateRecoveryItem[] = [];
  if (Object.hasOwn(v, 'unfinished') && Array.isArray(v.unfinished)) {
    for (const item of v.unfinished) {
      if (!isObject(item) || !Object.hasOwn(item, 'transactionId') || !isString(item.transactionId)) continue;
      unfinished.push({
        transactionId: item.transactionId,
        lastState: Object.hasOwn(item, 'lastState') && isString(item.lastState) ? item.lastState : null,
        lastAt: Object.hasOwn(item, 'lastAt') && isString(item.lastAt) ? item.lastAt : null,
        productVersion: Object.hasOwn(item, 'productVersion') && isString(item.productVersion) ? item.productVersion : null,
        tornTailDetected: Object.hasOwn(item, 'tornTailDetected') && typeof item.tornTailDetected === 'boolean' ? item.tornTailDetected : false,
      });
    }
  }
  const broken: { transactionId: string; reason: string }[] = [];
  if (Object.hasOwn(v, 'broken') && Array.isArray(v.broken)) {
    for (const item of v.broken) {
      if (!isObject(item) || !Object.hasOwn(item, 'transactionId') || !isString(item.transactionId)) continue;
      if (!Object.hasOwn(item, 'reason') || !isString(item.reason)) continue;
      broken.push({ transactionId: item.transactionId, reason: item.reason });
    }
  }
  const superseded: UpdateRecoverySuperseded[] = [];
  if (Object.hasOwn(v, 'superseded') && Array.isArray(v.superseded)) {
    for (const item of v.superseded) {
      if (!isObject(item) || !Object.hasOwn(item, 'transactionId') || !isString(item.transactionId)) continue;
      if (!Object.hasOwn(item, 'reason') || !isString(item.reason)) continue;
      superseded.push({ transactionId: item.transactionId, reason: item.reason });
    }
  }
  const recoveryRequired: { transactionId: string; reason: string }[] = [];
  if (Object.hasOwn(v, 'recoveryRequired') && Array.isArray(v.recoveryRequired)) {
    for (const item of v.recoveryRequired) {
      if (!isObject(item) || !Object.hasOwn(item, 'transactionId') || !isString(item.transactionId)) continue;
      if (!Object.hasOwn(item, 'reason') || !isString(item.reason)) continue;
      recoveryRequired.push({ transactionId: item.transactionId, reason: item.reason });
    }
  }
  const result: UpdateRecoveryData = { needsRecovery: v.needsRecovery, unfinished, broken, superseded, recoveryRequired };
  if (Object.hasOwn(v, 'activeRecordUnreadable') && typeof v.activeRecordUnreadable === 'boolean') {
    result.activeRecordUnreadable = v.activeRecordUnreadable;
  }
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) result.nextAction = v.nextAction;
  return result;
}

// ── Update transaction validators (PRI-848/853, SPEC §12.1) ─────────────────

/** How far along its current stage an update is. Observational: absent whenever it is unknown. */
export interface UpdateTransactionProgress {
  /** When the installer last reported (ISO-8601). */
  at: string;
  /** What the installer is doing, in its own words. */
  step?: string;
  /** The installer's weighted completion, 0–100. */
  percent?: number;
  bytesReceived?: number;
  bytesTotal?: number;
}

/**
 * Who switches the answering console to the new release once an update has
 * activated it: the console itself, the Companion that launched it, or nobody
 * (a restart by hand). Mirrors the server's `ReleaseHandoverOwner`.
 */
export type UpdateHandoverOwner = 'console' | 'companion' | 'manual';

function isUpdateHandoverOwner(value: unknown): value is UpdateHandoverOwner {
  return value === 'console' || value === 'companion' || value === 'manual';
}

export interface UpdateTransactionData {
  transactionId: string;
  exists: boolean;
  lastState: string | null;
  terminal: boolean;
  tornTailDetected?: boolean;
  startedAt?: string | null;
  lastAt?: string | null;
  productVersion?: string | null;
  reason?: string;
  /**
   * The Console process that answered. It changes when a release handover
   * replaces the process under the page — how the page tells that the new
   * version is the one now serving.
   */
  serverPid?: number;
  /** Absent from an older server; the page then assumes nothing switches on its own. */
  handover?: UpdateHandoverOwner;
  /** Null when nothing is known (an older executor, or a finished transaction). */
  progress?: UpdateTransactionProgress | null;
}

function validateUpdateTransactionProgress(v: unknown): UpdateTransactionProgress | null {
  if (!isObject(v) || !isString(v.at)) return null;
  const progress: UpdateTransactionProgress = { at: v.at };
  if (isString(v.step) && v.step.length > 0) progress.step = v.step;
  if (typeof v.percent === 'number' && Number.isFinite(v.percent) && v.percent >= 0 && v.percent <= 100) {
    progress.percent = v.percent;
  }
  // Bytes only mean something as a pair that adds up (rc-4); anything else is "unknown".
  if (isNonNegativeSafeInteger(v.bytesReceived) && isNonNegativeSafeInteger(v.bytesTotal)
    && v.bytesTotal > 0 && v.bytesReceived <= v.bytesTotal) {
    progress.bytesReceived = v.bytesReceived;
    progress.bytesTotal = v.bytesTotal;
  }
  return progress;
}

export function validateUpdateTransaction(v: unknown): UpdateTransactionData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'transactionId') || !isString(v.transactionId)) return null;
  if (!Object.hasOwn(v, 'exists') || typeof v.exists !== 'boolean') return null;
  const result: UpdateTransactionData = {
    transactionId: v.transactionId,
    exists: v.exists,
    lastState: Object.hasOwn(v, 'lastState') && isString(v.lastState) ? v.lastState : null,
    terminal: Object.hasOwn(v, 'terminal') && typeof v.terminal === 'boolean' ? v.terminal : false,
    tornTailDetected: Object.hasOwn(v, 'tornTailDetected') && typeof v.tornTailDetected === 'boolean' ? v.tornTailDetected : false,
    startedAt: Object.hasOwn(v, 'startedAt') && isString(v.startedAt) ? v.startedAt : null,
    lastAt: Object.hasOwn(v, 'lastAt') && isString(v.lastAt) ? v.lastAt : null,
    productVersion: Object.hasOwn(v, 'productVersion') && isString(v.productVersion) ? v.productVersion : null,
    reason: Object.hasOwn(v, 'reason') && isString(v.reason) ? v.reason : undefined,
    serverPid: isProcessId(v.serverPid) ? v.serverPid : undefined,
    // An unknown value is "not said" — never a mode the page would wait on.
    handover: isUpdateHandoverOwner(v.handover) ? v.handover : undefined,
    progress: Object.hasOwn(v, 'progress') && v.progress !== null ? validateUpdateTransactionProgress(v.progress) : null,
  };
  return result;
}

// ── Principle Trajectory validators ─────────────────────────────────────────

const VALID_STAGE_KEYS = ['evidence', 'diagnosis', 'proposal', 'review', 'deploy', 'behavior'] as const;
type StageKey = typeof VALID_STAGE_KEYS[number];

const VALID_STAGE_STATUSES = ['available', 'unavailable', 'not_applicable'] as const;
type StageStatus = typeof VALID_STAGE_STATUSES[number];

export interface TrajectoryStageData {
  key: StageKey;
  status: StageStatus;
  summary: string;
  detail?: string;
  timestamp?: string;
  unavailableReason?: string;
  nextAction?: string;
  meta?: Record<string, unknown>;
}

export interface TrajectoryData {
  principleId: string;
  stages: TrajectoryStageData[];
  degraded?: { reason: string; nextAction: string };
}

function isStageKey(v: unknown): v is StageKey {
  return isString(v) && (VALID_STAGE_KEYS as readonly string[]).includes(v);
}

function isStageStatus(v: unknown): v is StageStatus {
  return isString(v) && (VALID_STAGE_STATUSES as readonly string[]).includes(v);
}

function validateTrajectoryStage(v: unknown): TrajectoryStageData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'key') || !isStageKey(v.key)) return null;
  if (!Object.hasOwn(v, 'status') || !isStageStatus(v.status)) return null;
  if (!Object.hasOwn(v, 'summary') || !isString(v.summary)) return null;

  const result: TrajectoryStageData = {
    key: v.key,
    status: v.status,
    summary: v.summary,
  };

  if (Object.hasOwn(v, 'detail')) {
    if (!isString(v.detail)) return null;
    result.detail = v.detail;
  }
  if (Object.hasOwn(v, 'timestamp')) {
    if (!isString(v.timestamp)) return null;
    result.timestamp = v.timestamp;
  }
  if (Object.hasOwn(v, 'unavailableReason')) {
    if (!isString(v.unavailableReason)) return null;
    result.unavailableReason = v.unavailableReason;
  }
  if (Object.hasOwn(v, 'nextAction')) {
    if (!isString(v.nextAction)) return null;
    result.nextAction = v.nextAction;
  }
  // meta is Record<string, unknown> — accept any object (ERR-008: bounded preview)
  if (Object.hasOwn(v, 'meta')) {
    if (!isObject(v.meta)) return null;
    result.meta = v.meta;
  }

  return result;
}

export function validateTrajectoryData(v: unknown): TrajectoryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principleId') || !isString(v.principleId)) return null;
  if (!Object.hasOwn(v, 'stages') || !Array.isArray(v.stages)) return null;
  const stages = validateArray(v.stages, validateTrajectoryStage);
  if (stages === null) return null;

  const result: TrajectoryData = {
    principleId: v.principleId,
    stages,
  };

  if (Object.hasOwn(v, 'degraded')) {
    if (!isObject(v.degraded)) return null;
    const d = v.degraded;
    if (!Object.hasOwn(d, 'reason') || !isString(d.reason)) return null;
    if (!Object.hasOwn(d, 'nextAction') || !isString(d.nextAction)) return null;
    result.degraded = { reason: d.reason, nextAction: d.nextAction };
  }

  return result;
}

// ── Intent Page (PRI-466) ────────────────────────────────────────────────────

const VALID_INTENT_REASONS = ['flag_disabled', 'not_found', 'read_error', 'parse_error', 'oversized'] as const;
const VALID_INTENT_WARNING_CODES = ['missing_section', 'empty_section', 'too_vague', 'oversized', 'parse_failed'] as const;
const VALID_INTENT_SECTION_KEYS = ['why', 'desiredOutcome', 'nonNegotiables', 'stopEscalation', 'currentStrategicFocus'] as const;
const VALID_INTENT_CONTENT_READINESS = ['template_only', 'incomplete', 'configured'] as const;
const VALID_INTENT_SECTION_STATES = ['authored', 'placeholder', 'missing'] as const;

export interface IntentDocWarningData {
  code: string;
  section?: string;
  message: string;
}

export interface IntentSectionsData {
  why?: string;
  desiredOutcome?: string;
  nonNegotiables?: string;
  stopEscalation?: string;
  currentStrategicFocus?: string;
}

/** PRI-1234 / SPEC §12.2 — server-projected per-section classification. */
export type IntentSectionStateData = 'authored' | 'placeholder' | 'missing';

export interface IntentSummaryData {
  ok: boolean;
  found: boolean;
  flagEnabled: boolean;
  contentReadiness: (typeof VALID_INTENT_CONTENT_READINESS)[number];
  usableSectionCount: number;
  totalSectionCount: number;
  sectionStates?: Record<string, IntentSectionStateData>;
  reason?: string;
  nextAction?: string;
  path?: string;
  contentHash?: string;
  lastEditedAt?: string;
  sections?: IntentSectionsData;
  warnings: IntentDocWarningData[];
}

export function validateIntentWarning(v: unknown): IntentDocWarningData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'code') || !isString(v.code)) return null;
  if (!(VALID_INTENT_WARNING_CODES as readonly string[]).includes(v.code)) return null;
  if (!Object.hasOwn(v, 'message') || !isString(v.message)) return null;
  const result: IntentDocWarningData = { code: v.code, message: v.message };
  // Runtime Contract Rule #3: fail loud on wrong-type optional fields,
  // consistent with validateIntentSummary's optional-field handling.
  if (Object.hasOwn(v, 'section')) {
    if (!isString(v.section)) return null;
    result.section = v.section;
  }
  return result;
}

export function validateIntentSections(v: unknown): IntentSectionsData | null {
  if (!isObject(v)) return null;
  const result: IntentSectionsData = {};
  for (const key of VALID_INTENT_SECTION_KEYS) {
    if (Object.hasOwn(v, key)) {
      const val = v[key];
      if (val !== null && !isString(val)) return null;
      if (isString(val)) {
        result[key] = val;
      }
    }
  }
  return result;
}

export function validateIntentSummary(v: unknown): IntentSummaryData | null {
  if (!isObject(v)) return null;
  // Required fields
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'found') || !isBoolean(v.found)) return null;
  if (!Object.hasOwn(v, 'flagEnabled') || !isBoolean(v.flagEnabled)) return null;
  if (!Object.hasOwn(v, 'warnings') || !Array.isArray(v.warnings)) return null;
  const warnings = validateArray(v.warnings, validateIntentWarning);
  if (warnings === null) return null;

  // PRI-1234 / SPEC §12.2 — content readiness contract:
  //   contentReadiness ∈ enum; usableSectionCount ∈ 0..5 (integer);
  //   totalSectionCount === 5; readiness ↔ count consistency is enforced;
  //   a not-ok summary carries ZERO usable sections (nothing readable).
  if (!Object.hasOwn(v, 'contentReadiness') || !isString(v.contentReadiness)) return null;
  if (!(VALID_INTENT_CONTENT_READINESS as readonly string[]).includes(v.contentReadiness)) return null;
  const contentReadiness = v.contentReadiness as IntentSummaryData['contentReadiness'];
  if (!Object.hasOwn(v, 'usableSectionCount') || typeof v.usableSectionCount !== 'number') return null;
  if (!Number.isInteger(v.usableSectionCount) || v.usableSectionCount < 0 || v.usableSectionCount > 5) return null;
  const {usableSectionCount} = v;
  if (!Object.hasOwn(v, 'totalSectionCount') || v.totalSectionCount !== 5) return null;
  if (contentReadiness === 'configured' && usableSectionCount !== 5) return null;
  if (contentReadiness === 'incomplete' && (usableSectionCount < 1 || usableSectionCount > 4)) return null;
  if (contentReadiness === 'template_only' && usableSectionCount !== 0) return null;
  if (v.ok !== true && usableSectionCount !== 0) return null;

  const result: IntentSummaryData = {
    ok: v.ok,
    found: v.found,
    flagEnabled: v.flagEnabled,
    contentReadiness,
    usableSectionCount,
    totalSectionCount: 5,
    warnings,
  };

  // sectionStates — present on every ok=true summary; all 5 keys, each from
  // the legal enum, and the authored count must equal usableSectionCount.
  if (Object.hasOwn(v, 'sectionStates')) {
    if (v.sectionStates === null || typeof v.sectionStates !== 'object' || Array.isArray(v.sectionStates)) return null;
    const states = v.sectionStates as Record<string, unknown>;
    const sectionStates: Record<string, IntentSectionStateData> = {};
    for (const key of VALID_INTENT_SECTION_KEYS) {
      if (!Object.hasOwn(states, key)) return null;
      const state = states[key];
      if (typeof state !== 'string' || !(VALID_INTENT_SECTION_STATES as readonly string[]).includes(state)) return null;
      sectionStates[key] = state as IntentSectionStateData;
    }
    if (v.ok === true && Object.values(sectionStates).filter((s) => s === 'authored').length !== usableSectionCount) return null;
    result.sectionStates = sectionStates;
  }

  // Optional fields — validate type if present, fail loud on wrong type
  if (Object.hasOwn(v, 'reason')) {
    if (!isString(v.reason)) return null;
    if (!(VALID_INTENT_REASONS as readonly string[]).includes(v.reason)) return null;
    result.reason = v.reason;
  }
  if (Object.hasOwn(v, 'nextAction')) {
    if (!isString(v.nextAction)) return null;
    result.nextAction = v.nextAction;
  }
  if (Object.hasOwn(v, 'path')) {
    if (!isString(v.path)) return null;
    result.path = v.path;
  }
  if (Object.hasOwn(v, 'contentHash')) {
    if (!isString(v.contentHash)) return null;
    result.contentHash = v.contentHash;
  }
  if (Object.hasOwn(v, 'lastEditedAt')) {
    if (!isString(v.lastEditedAt)) return null;
    result.lastEditedAt = v.lastEditedAt;
  }
  if (Object.hasOwn(v, 'sections')) {
    const sections = validateIntentSections(v.sections);
    if (sections === null) return null;
    result.sections = sections;
  }
  return result;
}

// ── Intent Init / Save validators (PRI-477 onboarding) ────────────────────────

export interface IntentRawContentData {
  content: string;
  path: string;
}

export function validateIntentRawContent(v: unknown): IntentRawContentData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'content') || !isString(v.content)) return null;
  if (!Object.hasOwn(v, 'path') || !isString(v.path)) return null;
  return { content: v.content, path: v.path };
}

export interface IntentInitResultData {
  ok: boolean;
  created: boolean;
  path?: string;
  reason?: string;
  nextAction?: string;
}

export interface IntentSaveResultData {
  ok: boolean;
  saved: boolean;
  path?: string;
  contentHash?: string;
  lastEditedAt?: string;
  warnings?: IntentDocWarningData[];
  /** PRI-1234 / SPEC §12.1: same readiness projection as the summary. */
  contentReadiness?: IntentSummaryData['contentReadiness'];
  usableSectionCount?: number;
  totalSectionCount?: number;
  sectionStates?: IntentSummaryData['sectionStates'];
  reason?: string;
  nextAction?: string;
}

export function validateIntentInitResult(v: unknown): IntentInitResultData | null {
  if (!isObject(v)) return null;
  // Required fields
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'created') || !isBoolean(v.created)) return null;

  const result: IntentInitResultData = {
    ok: v.ok,
    created: v.created,
  };

  // Optional fields
  const path = readNullableString(v, 'path');
  if (!path.valid) return null;
  if (path.value !== null) result.path = path.value;

  const reason = readNullableString(v, 'reason');
  if (!reason.valid) return null;
  if (reason.value !== null) result.reason = reason.value;

  const nextAction = readNullableString(v, 'nextAction');
  if (!nextAction.valid) return null;
  if (nextAction.value !== null) result.nextAction = nextAction.value;

  return result;
}

export function validateIntentSaveResult(v: unknown): IntentSaveResultData | null {
  if (!isObject(v)) return null;
  // Required fields
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'saved') || !isBoolean(v.saved)) return null;

  const result: IntentSaveResultData = {
    ok: v.ok,
    saved: v.saved,
  };

  // Optional fields
  const path = readNullableString(v, 'path');
  if (!path.valid) return null;
  if (path.value !== null) result.path = path.value;

  const contentHash = readNullableString(v, 'contentHash');
  if (!contentHash.valid) return null;
  if (contentHash.value !== null) result.contentHash = contentHash.value;

  const lastEditedAt = readNullableString(v, 'lastEditedAt');
  if (!lastEditedAt.valid) return null;
  if (lastEditedAt.value !== null) result.lastEditedAt = lastEditedAt.value;

  const reason = readNullableString(v, 'reason');
  if (!reason.valid) return null;
  if (reason.value !== null) result.reason = reason.value;

  const nextAction = readNullableString(v, 'nextAction');
  if (!nextAction.valid) return null;
  if (nextAction.value !== null) result.nextAction = nextAction.value;

  if (Object.hasOwn(v, 'warnings')) {
    if (!Array.isArray(v.warnings)) return null;
    const warnings = validateArray(v.warnings, validateIntentWarning);
    if (warnings === null) return null;
    result.warnings = warnings;
  }

  // PRI-1234 / SPEC §12.1: optional readiness projection on the save response.
  // Same contract as the summary: enum membership, integer 0-5, total is 5.
  if (Object.hasOwn(v, 'contentReadiness')) {
    if (!isString(v.contentReadiness) || !(VALID_INTENT_CONTENT_READINESS as readonly string[]).includes(v.contentReadiness)) return null;
    result.contentReadiness = v.contentReadiness as IntentSummaryData['contentReadiness'];
  }
  if (Object.hasOwn(v, 'usableSectionCount')) {
    if (typeof v.usableSectionCount !== 'number' || !Number.isInteger(v.usableSectionCount) || v.usableSectionCount < 0 || v.usableSectionCount > 5) return null;
    result.usableSectionCount = v.usableSectionCount;
  }
  if (Object.hasOwn(v, 'totalSectionCount')) {
    if (v.totalSectionCount !== 5) return null;
    result.totalSectionCount = 5;
  }
  if (Object.hasOwn(v, 'sectionStates')) {
    if (v.sectionStates === null || typeof v.sectionStates !== 'object' || Array.isArray(v.sectionStates)) return null;
    const states = v.sectionStates as Record<string, unknown>;
    const sectionStates: NonNullable<IntentSummaryData['sectionStates']> = {};
    for (const key of VALID_INTENT_SECTION_KEYS) {
      if (!Object.hasOwn(states, key)) return null;
      const state = states[key];
      if (typeof state !== 'string' || !(VALID_INTENT_SECTION_STATES as readonly string[]).includes(state)) return null;
      sectionStates[key] = state as NonNullable<IntentSummaryData['sectionStates']>[typeof key];
    }
    result.sectionStates = sectionStates;
  }

  return result;
}

// ── Intent Version History (PRI-467) ─────────────────────────────────────────

export interface IntentVersionEntry {
  id: string;
  lang: string;
  contentHash: string;
  contentSnapshot: string;
  reason: string;
  createdAt: string;
}

export interface IntentVersionData {
  versions: IntentVersionEntry[];
}

function validateIntentVersionEntry(v: unknown): IntentVersionEntry | null {
  if (!isObject(v)) return null;
  // Required string fields — fail loud on missing or wrong type (rc-3, rc-4)
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'lang') || !isString(v.lang)) return null;
  if (!Object.hasOwn(v, 'contentHash') || !isString(v.contentHash)) return null;
  if (!Object.hasOwn(v, 'contentSnapshot') || !isString(v.contentSnapshot)) return null;
  if (!Object.hasOwn(v, 'reason') || !isString(v.reason)) return null;
  if (!Object.hasOwn(v, 'createdAt') || !isString(v.createdAt)) return null;
  return {
    id: v.id,
    lang: v.lang,
    contentHash: v.contentHash,
    contentSnapshot: v.contentSnapshot,
    reason: v.reason,
    createdAt: v.createdAt,
  };
}

export function validateIntentVersions(v: unknown): IntentVersionData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'versions') || !Array.isArray(v.versions)) return null;
  const versions = validateArray(v.versions, validateIntentVersionEntry);
  if (versions === null) return null;
  return { versions };
}

// ── Owner identity (ADR-0022 / PRI-578) ──────────────────────────────────────

export interface OwnerIdentityResolvedData {
  ownerId: string | null;
  credentialId: string | null;
  source: 'env' | 'file' | 'none' | 'invalid_env';
  /** Machine-readable reason (partial env pair, unreadable file). No identity values. */
  error?: string;
}

export interface OwnerIdentityRecordData {
  schemaVersion: number;
  ownerId: string;
  credentialId: string;
  registeredAt: string;
}

/** Canonical governance readiness — mirrors core OwnerConfigSnapshot. */
export interface OwnerGovernanceReadinessData {
  authenticationMode: 'authenticated' | 'no_auth';
  ownerIdentityConfiguration: 'configured' | 'missing' | 'invalid';
}

function parseOwnerGovernanceReadiness(v: unknown): OwnerGovernanceReadinessData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'authenticationMode') || (v.authenticationMode !== 'authenticated' && v.authenticationMode !== 'no_auth')) return null;
  if (!Object.hasOwn(v, 'ownerIdentityConfiguration') || (v.ownerIdentityConfiguration !== 'configured' && v.ownerIdentityConfiguration !== 'missing' && v.ownerIdentityConfiguration !== 'invalid')) return null;
  return { authenticationMode: v.authenticationMode, ownerIdentityConfiguration: v.ownerIdentityConfiguration };
}

export interface OwnerIdentityViewData {
  resolved: OwnerIdentityResolvedData;
  fileRecord: OwnerIdentityRecordData | null;
  fileError?: string;
  governance: OwnerGovernanceReadinessData;
}

function parseOwnerIdentityRecordData(v: unknown): OwnerIdentityRecordData | null {
  if (v === undefined || v === null) return null;
  if (!isObject(v)) return null;
  const rec = v;
  if (!Object.hasOwn(rec, 'schemaVersion') || !isNumber(rec.schemaVersion)) return null;
  if (!Object.hasOwn(rec, 'ownerId') || !isString(rec.ownerId)) return null;
  if (!Object.hasOwn(rec, 'credentialId') || !isString(rec.credentialId)) return null;
  if (!Object.hasOwn(rec, 'registeredAt') || !isString(rec.registeredAt)) return null;
  return { schemaVersion: rec.schemaVersion, ownerId: rec.ownerId, credentialId: rec.credentialId, registeredAt: rec.registeredAt };
}

export function validateOwnerIdentityView(v: unknown): OwnerIdentityViewData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'resolved') || !isObject(v.resolved)) return null;
  const r = v.resolved;
  if (!Object.hasOwn(r, 'ownerId') || (r.ownerId !== null && !isString(r.ownerId))) return null;
  if (!Object.hasOwn(r, 'credentialId') || (r.credentialId !== null && !isString(r.credentialId))) return null;
  if (!Object.hasOwn(r, 'source') || (r.source !== 'env' && r.source !== 'file' && r.source !== 'none' && r.source !== 'invalid_env')) return null;
  const governance = parseOwnerGovernanceReadiness(v.governance);
  if (governance === null) return null;
  const out: OwnerIdentityViewData = {
    resolved: {
      ownerId: r.ownerId,
      credentialId: r.credentialId,
      source: r.source,
      ...(Object.hasOwn(r, 'error') && isString(r.error) ? { error: r.error } : {}),
    },
    fileRecord: parseOwnerIdentityRecordData(v.fileRecord),
    governance,
  };
  if (Object.hasOwn(v, 'fileError') && isString(v.fileError)) out.fileError = v.fileError;
  return out;
}

export interface OwnerIdentityRegisterData {
  record: OwnerIdentityRecordData;
  source: 'file';
  governance: OwnerGovernanceReadinessData;
}

export function validateOwnerIdentityRegister(v: unknown): OwnerIdentityRegisterData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'source') || v.source !== 'file') return null;
  if (!Object.hasOwn(v, 'record') || !isObject(v.record)) return null;
  const rec = v.record;
  if (!Object.hasOwn(rec, 'schemaVersion') || !isNumber(rec.schemaVersion)) return null;
  if (!Object.hasOwn(rec, 'ownerId') || !isString(rec.ownerId)) return null;
  if (!Object.hasOwn(rec, 'credentialId') || !isString(rec.credentialId)) return null;
  if (!Object.hasOwn(rec, 'registeredAt') || !isString(rec.registeredAt)) return null;
  const governance = parseOwnerGovernanceReadiness(v.governance);
  if (governance === null) return null;
  return {
    source: 'file',
    record: { schemaVersion: rec.schemaVersion, ownerId: rec.ownerId, credentialId: rec.credentialId, registeredAt: rec.registeredAt },
    governance,
  };
}

export interface OwnerIdentityUnregisterData {
  ok: boolean;
  source: 'none';
  governance: OwnerGovernanceReadinessData;
}

export function validateOwnerIdentityUnregister(v: unknown): OwnerIdentityUnregisterData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok) || v.ok !== true) return null;
  if (!Object.hasOwn(v, 'source') || v.source !== 'none') return null;
  const governance = parseOwnerGovernanceReadiness(v.governance);
  if (governance === null) return null;
  return { ok: true, source: 'none', governance };
}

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

// ── 5B-F: rule compatibility scan view (read-only endpoint) ─────────────────

const COMPATIBILITY_SCAN_STATUSES = new Set<string>([
  'clean',
  'incomplete',
  'legacy_dependency',
  'no_state_db',
  'scan_failed',
]);

export function validateCompatibilityScanView(v: unknown): CompatibilityScanViewData | null {
  if (!isObject(v)) return null;
  const { status } = v;
  if (!isString(status) || !COMPATIBILITY_SCAN_STATUSES.has(status)) return null;
  const { scannedActivations } = v;
  const { findingsTotal } = v;
  if (!isNumber(scannedActivations) || !Number.isInteger(scannedActivations) || scannedActivations < 0) return null;
  if (!isNumber(findingsTotal) || !Number.isInteger(findingsTotal) || findingsTotal < 0) return null;
  if (!Object.hasOwn(v, 'unscannable') || !Array.isArray(v.unscannable)) return null;
  const unscannable: CompatibilityScanUnscannableView[] = [];
  for (const entry of v.unscannable) {
    if (!isObject(entry)) return null;
    const { reason } = entry;
    const { count } = entry;
    if (!isString(reason) || reason.length === 0) return null;
    if (!isNumber(count) || !Number.isInteger(count) || count <= 0) return null;
    if (!Object.hasOwn(entry, 'sampleActivationIds') || !Array.isArray(entry.sampleActivationIds)) return null;
    if (!entry.sampleActivationIds.every((id: unknown) => isString(id))) return null;
    unscannable.push({ reason, count, sampleActivationIds: [...entry.sampleActivationIds] as string[] });
  }
  const view: CompatibilityScanViewData = {
    status: status as CompatibilityScanViewData['status'],
    scannedActivations,
    unscannable,
    findingsTotal,
  };
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) view.reason = v.reason;
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) view.nextAction = v.nextAction;
  // PRI-1326 evidence block: optional for pre-upgrade servers; when present it
  // must be well-formed or the whole view is rejected (fail closed, rc-1/rc-3).
  if (Object.hasOwn(v, 'evidence')) {
    const rawEvidence = v.evidence;
    if (!isObject(rawEvidence)) return null;
    const { status: evidenceStatus } = rawEvidence;
    if (!isString(evidenceStatus)
      || !(evidenceStatus === 'clean' || evidenceStatus === 'evidence_incompatible' || evidenceStatus === 'incomplete')) return null;
    const { scannedArtifacts: evidenceScannedArtifacts } = rawEvidence;
    const { findingsTotal: evidenceFindingsTotal } = rawEvidence;
    const { unverifiedCount } = rawEvidence;
    if (!isNumber(evidenceScannedArtifacts) || !Number.isInteger(evidenceScannedArtifacts) || evidenceScannedArtifacts < 0) return null;
    if (!isNumber(evidenceFindingsTotal) || !Number.isInteger(evidenceFindingsTotal) || evidenceFindingsTotal < 0) return null;
    if (!isNumber(unverifiedCount) || !Number.isInteger(unverifiedCount) || unverifiedCount < 0) return null;
    const { byClass } = rawEvidence;
    if (!isObject(byClass)) return null;
    const classCounts: Record<string, number> = {};
    for (const key of Object.keys(byClass)) {
      const count = byClass[key];
      if (!isNumber(count) || !Number.isInteger(count) || count <= 0) return null;
      classCounts[key] = count;
    }
    const { activeArtifactIds } = rawEvidence;
    if (!Object.hasOwn(rawEvidence, 'activeArtifactIds') || !Array.isArray(activeArtifactIds)) return null;
    if (!activeArtifactIds.every((id: unknown) => isString(id))) return null;
    const evidence: CompatibilityScanEvidenceView = {
      status: evidenceStatus,
      scannedArtifacts: evidenceScannedArtifacts,
      findingsTotal: evidenceFindingsTotal,
      byClass: classCounts,
      activeArtifactIds: [...activeArtifactIds] as string[],
      unverifiedCount,
    };
    if (Object.hasOwn(rawEvidence, 'nextAction') && isString(rawEvidence.nextAction)) evidence.nextAction = rawEvidence.nextAction;
    view.evidence = evidence;
  }
  return view;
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

// ── PRI-1171 ticket ⑦: unified three-host ingestion health (read-only status,
// never trajectory browsing — SPEC G6). The CLI report is the authority; this
// validator only proves the fields the page renders, per host row.

export interface IngestionFlagViewData {
  state: 'ENABLED' | 'DISABLED' | 'UNKNOWN';
  source: string;
  /** Present when the CLI's config loader reported a malformed/unreadable config (rc-9). */
  reason?: string;
  nextAction?: string;
}

export interface IngestionConsentViewData {
  state: string;
  decidedAt?: string;
  decidedVia?: string;
  disclosureVersion?: string;
  reason?: string;
  nextAction?: string;
}

export interface IngestionCheckpointSessionData {
  rolloutIdentity: string;
  byteOffset: number;
  lagBytes: number | null;
  incompleteTail: boolean;
  lastDegradationReason: string | null;
  updatedAt: string;
}

export interface IngestionCheckpointSummaryData {
  total: number;
  lastSuccessAt: string | null;
  checkpointOffset: number | null;
  lagBytes: number | null;
  lagUndetectable: boolean;
  /** Concrete reason from the CLI authority when the lag could not be determined (rc-9). */
  lagUndetectableReason?: string | null;
  incompleteTailCount: number;
  lastDegradation: { reason: string; ordinal: number | null; updatedAt: string } | null;
  sessions: IngestionCheckpointSessionData[];
  truncated: boolean;
}

export interface IngestionLiveOnlyData {
  sessions: { rolloutIdentity: string; lastObservedAt: string; observationCount: number }[];
  truncated: boolean;
}

export interface IngestionMonitoredHostData {
  status: 'monitored';
  hostFlag: IngestionFlagViewData;
  ingestionFlag: IngestionFlagViewData;
  consent: IngestionConsentViewData;
  checkpoints: IngestionCheckpointSummaryData | { reason: string; nextAction: string };
  liveOnly: IngestionLiveOnlyData | { reason: string; nextAction: string };
}

export interface IngestionNotWiredHostData {
  status: 'not_wired';
  reason: string;
  nextAction: string;
}

export interface IngestionHealthSectionData {
  codex: IngestionMonitoredHostData | IngestionNotWiredHostData;
  workbuddy: IngestionMonitoredHostData | IngestionNotWiredHostData;
  openclaw: IngestionMonitoredHostData | IngestionNotWiredHostData;
}

export interface IngestionHealthResultData {
  status: 'ok' | 'unknown';
  generatedAt?: string;
  workspace?: string;
  ingestion?: IngestionHealthSectionData;
  reason?: string;
  nextAction?: string;
}

function ingestionFlagViewData(v: unknown): IngestionFlagViewData | null {
  if (!isObject(v)) return null;
  if (!isString(v.state)) return null;
  if (v.state !== 'ENABLED' && v.state !== 'DISABLED' && v.state !== 'UNKNOWN') return null;
  if (!isString(v.source)) return null;
  // Keep the loader diagnostics: an UNKNOWN flag must not be a bare state —
  // the page renders reason + nextAction (rc-9, PR #2563 review finding
  // 4545201331 was only half-fixed on the CLI side).
  const view: IngestionFlagViewData = { state: v.state, source: v.source };
  for (const key of ['reason', 'nextAction'] as const) {
    if (Object.hasOwn(v, key)) {
      if (!isString(v[key])) return null;
      view[key] = v[key];
    }
  }
  return view;
}

function ingestionConsentViewData(v: unknown): IngestionConsentViewData | null {
  if (!isObject(v) || !isString(v.state)) return null;
  const view: IngestionConsentViewData = { state: v.state };
  for (const key of ['decidedAt', 'decidedVia', 'disclosureVersion', 'reason', 'nextAction'] as const) {
    if (Object.hasOwn(v, key)) {
      if (!isString(v[key])) return null;
      view[key] = v[key];
    }
  }
  return view;
}

function isFiniteNumber(v: unknown): v is number {
  return isNumber(v) && Number.isFinite(v);
}

function checkpointSummaryData(v: unknown): IngestionCheckpointSummaryData | { reason: string; nextAction: string } | null {
  if (!isObject(v)) return null;
  if (isString(v.reason) && isString(v.nextAction) && !Object.hasOwn(v, 'total')) {
    return { reason: v.reason, nextAction: v.nextAction };
  }
  if (!isNumber(v.total) || !isNumber(v.incompleteTailCount) || !isBoolean(v.lagUndetectable) || !isBoolean(v.truncated) || !Array.isArray(v.sessions)) return null;
  const sessions: IngestionCheckpointSessionData[] = [];
  for (const s of v.sessions) {
    if (!isObject(s) || !isString(s.rolloutIdentity) || !isNumber(s.byteOffset) || !isBoolean(s.incompleteTail) || !isString(s.updatedAt)) return null;
    if (!Object.hasOwn(s, 'lagBytes') || (s.lagBytes !== null && !isNumber(s.lagBytes))) return null;
    if (!Object.hasOwn(s, 'lastDegradationReason') || (s.lastDegradationReason !== null && !isString(s.lastDegradationReason))) return null;
    sessions.push({
      rolloutIdentity: s.rolloutIdentity,
      byteOffset: s.byteOffset,
      lagBytes: s.lagBytes,
      incompleteTail: s.incompleteTail,
      lastDegradationReason: s.lastDegradationReason,
      updatedAt: s.updatedAt,
    });
  }
  let lastDegradation: IngestionCheckpointSummaryData['lastDegradation'] = null;
  if (Object.hasOwn(v, 'lastDegradation') && v.lastDegradation !== null) {
    if (!isObject(v.lastDegradation) || !isString(v.lastDegradation.reason) || !isString(v.lastDegradation.updatedAt)) return null;
    if (!Object.hasOwn(v.lastDegradation, 'ordinal') || (v.lastDegradation.ordinal !== null && !isFiniteNumber(v.lastDegradation.ordinal))) return null;
    lastDegradation = { reason: v.lastDegradation.reason, ordinal: v.lastDegradation.ordinal, updatedAt: v.lastDegradation.updatedAt };
  } else if (!Object.hasOwn(v, 'lastDegradation')) return null;
  if (!Object.hasOwn(v, 'lastSuccessAt') || (v.lastSuccessAt !== null && !isString(v.lastSuccessAt))) return null;
  if (!Object.hasOwn(v, 'checkpointOffset') || (v.checkpointOffset !== null && !isNumber(v.checkpointOffset))) return null;
  if (!Object.hasOwn(v, 'lagBytes') || (v.lagBytes !== null && !isNumber(v.lagBytes))) return null;
  // Optional for backward compatibility with an older CLI, but when present
  // it must be a string or null — never an arbitrary object reaching the page.
  const lagReason = Object.hasOwn(v, 'lagUndetectableReason') ? v.lagUndetectableReason : null;
  if (lagReason !== null && !isString(lagReason)) return null;
  return {
    total: v.total,
    lastSuccessAt: v.lastSuccessAt,
    checkpointOffset: v.checkpointOffset,
    lagBytes: v.lagBytes,
    lagUndetectable: v.lagUndetectable,
    lagUndetectableReason: lagReason,
    incompleteTailCount: v.incompleteTailCount,
    lastDegradation,
    sessions,
    truncated: v.truncated,
  };
}

function liveOnlyViewData(v: unknown): IngestionLiveOnlyData | { reason: string; nextAction: string } | null {
  if (!isObject(v)) return null;
  if (isString(v.reason) && isString(v.nextAction) && !Object.hasOwn(v, 'sessions')) {
    return { reason: v.reason, nextAction: v.nextAction };
  }
  if (!isBoolean(v.truncated) || !Array.isArray(v.sessions)) return null;
  const sessions: IngestionLiveOnlyData['sessions'] = [];
  for (const s of v.sessions) {
    if (!isObject(s) || !isString(s.rolloutIdentity) || !isString(s.lastObservedAt) || !isNumber(s.observationCount)) return null;
    sessions.push({ rolloutIdentity: s.rolloutIdentity, lastObservedAt: s.lastObservedAt, observationCount: s.observationCount });
  }
  return { sessions, truncated: v.truncated };
}

function ingestionHostRowData(v: unknown): IngestionMonitoredHostData | IngestionNotWiredHostData | null {
  if (!isObject(v) || !isString(v.status)) return null;
  if (v.status === 'not_wired') {
    if (!isString(v.reason) || !isString(v.nextAction)) return null;
    return { status: 'not_wired', reason: v.reason, nextAction: v.nextAction };
  }
  if (v.status !== 'monitored') return null;
  const hostFlag = ingestionFlagViewData(v.hostFlag);
  const ingestionFlag = ingestionFlagViewData(v.ingestionFlag);
  const consent = ingestionConsentViewData(v.consent);
  const checkpoints = checkpointSummaryData(v.checkpoints);
  const liveOnly = liveOnlyViewData(v.liveOnly);
  if (hostFlag === null || ingestionFlag === null || consent === null || checkpoints === null || liveOnly === null) return null;
  return { status: 'monitored', hostFlag, ingestionFlag, consent, checkpoints, liveOnly };
}

export function validateIngestionHealth(v: unknown): IngestionHealthResultData | null {
  if (!isObject(v) || !isString(v.status)) return null;
  if (v.status === 'unknown') {
    if (!isString(v.reason) || !isString(v.nextAction)) return null;
    return { status: 'unknown', reason: v.reason, nextAction: v.nextAction };
  }
  if (v.status !== 'ok') return null;
  // The route sends the MODEL's result shape: { status:'ok', snapshot:{
  // generatedAt, workspace, ingestion } } — the fields live one level down.
  if (!isObject(v.snapshot)) return null;
  const { snapshot } = v;
  if (!isString(snapshot.generatedAt) || !isString(snapshot.workspace) || !isObject(snapshot.ingestion)) return null;
  const codex = ingestionHostRowData(snapshot.ingestion.codex);
  const workbuddy = ingestionHostRowData(snapshot.ingestion.workbuddy);
  const openclaw = ingestionHostRowData(snapshot.ingestion.openclaw);
  if (codex === null || workbuddy === null || openclaw === null) return null;
  return {
    status: 'ok',
    generatedAt: snapshot.generatedAt,
    workspace: snapshot.workspace,
    ingestion: { codex, workbuddy, openclaw },
  };
}
