import { ruleAttentionWorkspaceKey } from './rule-attention-workspace-key.js';
/**
 * RulePolicy Console model — Owner-facing activation/session governance reads
 * and writes. All mutations require the authenticated configured Owner actor
 * supplied by the route; the Console never invents a break-glass identity.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  RuntimeStateManager,
  SqliteActivationSafetyStore,
  RuleCodeOwnerDecisionService,
  SqlitePIArtifactStore,
  SqliteConnection,
  computeArtifactDigest,
  filterPromptActivations,
  isFeatureEnabled,
  resolvePrincipleFromArtifact,
  type ActivationDecisionRecord,
  type ActivationStatusRecord,
  type OwnerPromotionActor,
  type OwnerPromotionResult,
  type PromotionRollbackActivationBinding,
  type ToolSemanticRegistry,
} from '@principles/core/runtime';
import { readLedgerState } from '@principles/core/principle-tree-ledger';
import {
  evaluateDecisionConsistency,
  evaluatePolicyChallengerPromotionReadiness,
  evaluatePolicyRollbackPromotionReadiness,
  evaluateRuleActivation,
  loadActivePolicies,
  policyModeOfAction,
  policyRollbackActivationIdentity,
  readPolicyChallengerStatuses,
  readPolicyReplayTrajectoryRows,
  reconstructPolicySourceCaseFromRows,
  resolveApplicableRuleForAction,
  resolveAssociatedRuleExemptPrefixes,
  resolveWorkspaceHostToolSemantics,
  declaredPolicyEnforcementHost,
  resolvePolicyEnforcementHost,
  readDegradedEnforcement,
  loadHostToolDeclarations,
  type ChoiceEvidenceStatus,
  type DecisionConsistencyResult,
  type RegistrationStatus,
} from '@principles/host-runtime';
import {
  SqliteDecisionLedgerStore,
  SqliteModeDeclarationStore,
  SqliteFactRequestStore,
  computePolicyMetrics,
  STRICTNESS_TRIGGER_BUDGETS,
  type DecisionBasisV1,
  type ModeCrossCheck,
  type PrincipleCrossCheckResult,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  buildPolicyLabelCase,
  referencedFactIds,
  renderRulePolicyCard,
  rulePolicyCardHostFromArtifact,
  summarizeRuleActivity,
  validateRulePolicyArtifactContent,
  validatePolicyEnforcement,
  validateRulePolicyV2,
  checkPolicyEnforcementCompatibility,
  policyEnforcementConstraintOf,
  type PolicyEnforcement,
  type PolicyEnforcementConstraint,
  type PolicyEnforcementHost,
  type RuleActivityDecisionInput,
  type RuleActivityDigest,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import { policyEnforcementOptionsOf, type PolicyEnforcementOptions } from './policy-enforcement-options.js';
import { authorizeGovernanceAction } from 'principles-disciple/governance-audit';
import { computeFlagsFromLoadResult, getPrinciplesOutputLanguage, loadPdConfig, updateWorkspaceStrictness } from '../config/pd-config-store.js';

export interface StrictnessInfo {
  readonly value: 'loose' | 'medium' | 'strict';
  readonly configured: boolean;
  readonly triggerBudget: number;
  readonly status: 'ok' | 'unavailable';
  readonly unavailableReason?: string;
}

export interface RulePolicyDecisionView {
  readonly decisionId: string;
  readonly ruleId: string;
  readonly ruleLineageId: string;
  readonly artifactId: string;
  readonly mode: string;
  readonly hostKind: string;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
  readonly toolCallId: string;
  readonly decidedAt: string;
  readonly conclusion: string;
  readonly exprResult: string;
  readonly blockLabelEligible: boolean;
  readonly labels: readonly { label: string; note: string | null; createdAt: string }[];
}

export interface RulePolicyVersionView {
  readonly artifactId: string;
  readonly versionSequence: number | null;
  readonly validationStatus: string;
  readonly createdAt: string;
  readonly ownerApproved: boolean;
  readonly activeMode: string | null;
  readonly activationId: string | null;
  /** Levels the server accepts for this version (challenger approval and rollback pick from it). Absent when the artifact carries no readable policy. */
  readonly enforcementOptions?: PolicyEnforcementOptions;
}

export interface RulePolicyLineageView {
  readonly ruleLineageId: string;
  readonly ruleId: string;
  readonly activationId: string;
  readonly artifactId: string;
  readonly mode: 'live' | 'shadow' | 'challenger';
  readonly enforcement: PolicyEnforcement;
  readonly metrics: {
    readonly status: 'ok' | 'unavailable';
    readonly unavailableReason?: string;
    readonly totals?: Record<string, number>;
    readonly triggerRate?: { rate: number | null; denominator: number };
    readonly complianceRate?: { rate: number | null; denominator: number };
    readonly appealRate?: { rate: number | null; denominator: number };
    readonly falseBlocks?: number;
    readonly missedBlocks?: number;
  };
  readonly versions: readonly RulePolicyVersionView[];
}

export type ResolvedPrincipleStatus =
  | 'active_in_workspace'
  | 'inactive_in_workspace'
  | 'unknown_id'
  | 'unavailable';

export interface ResolvedPrincipleRef {
  readonly principleId: string;
  readonly displayLabel: string;
  readonly title: string | null;
  readonly overridden: boolean;
  readonly status: ResolvedPrincipleStatus;
}

export interface DecisionBasisPrincipleSummary {
  readonly principleId: string;
  readonly displayLabel: string;
  readonly title: string | null;
  readonly status: ResolvedPrincipleStatus;
  readonly citationCount: number;
  readonly overrideCount: number;
}

export interface DecisionBasisSummary {
  readonly windowDays: typeof ACTIVITY_WINDOW_DAYS;
  readonly windowSince: string;
  readonly totalDeclarations: number;
  readonly checkableCount: number;
  readonly consistentCount: number;
  readonly mismatchCount: number;
  readonly tensionCount: number;
  /** null when checkableCount === 0 so the UI never invents a fake 0%. */
  readonly consistentRate: number | null;
  /** Sessions in the window whose declarations could not be read; none of their declarations is counted. */
  readonly unreadableSessionCount: number;
  readonly byPrinciple: readonly DecisionBasisPrincipleSummary[];
}

export interface RulePolicyDeclarationQualityLabel {
  readonly ruleLineageId: string;
  readonly label: string;
  readonly note: string | null;
  readonly actorKind: string;
  readonly createdAt: string;
}

export interface RulePolicyMissedBlockTarget {
  readonly ruleLineageId: string;
  readonly artifactId: string;
  readonly activationId: string;
  readonly decisionId: string;
  readonly toolCallId: number;
}

export interface RulePolicyDeclarationView {
  readonly recordKind: string;
  readonly revision: number;
  readonly recordedAt: string;
  readonly content: unknown;
  readonly crossCheck: ModeCrossCheck | null;
  readonly qualityLabels: readonly RulePolicyDeclarationQualityLabel[];
  readonly decisionBasis?: DecisionBasisV1;
  readonly principleCrossCheck?: PrincipleCrossCheckResult | null;
  readonly resolvedPrinciples?: readonly ResolvedPrincipleRef[];
  readonly consistency?: DecisionConsistencyResult;
  readonly mismatchToolCallId?: number;
  /**
   * Exact, unambiguous live rule decision for the post-declaration `mismatchToolCallId`.
   * Sole authority for `/labels/missed`. Null when absent or ambiguous — never falls back
   * to the pre-declaration `associated*` review context.
   */
  readonly missedBlockTarget: RulePolicyMissedBlockTarget | null;
  /** D6 read-only derived fields from `evaluateDecisionConsistency`. */
  readonly registration?: RegistrationStatus;
  readonly choiceEvidence?: ChoiceEvidenceStatus;
  readonly windowTruncated?: boolean;
  readonly hasAssociatedRule: boolean;
  /** Pre-declaration rule review context only (`decided_at <= recordedAt`). Never use for `/labels/missed`. */
  readonly associatedRuleLineageId?: string;
  readonly associatedDecisionId?: string;
  readonly associatedActivationId?: string;
  readonly associatedArtifactId?: string;
}

export interface RulePolicyFactRequestView {
  readonly requestId: string;
  readonly observe: string;
  readonly why: string;
  readonly possibleSource: string;
  readonly principleIds: readonly string[];
  readonly requestCount: number;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RulePolicySessionView {
  readonly hostKind: string;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
  readonly lastAt: string;
  readonly decisionCount: number;
  /** Ledger rows whose conclusion is `block`. A verdict, never proof that the host stopped the call. */
  readonly blockedCount: number;
  /** Of those, the ones judged after the turn had already ended, where nothing can be intercepted. */
  readonly turnEndBlockVerdicts: number;
  readonly declarations: readonly RulePolicyDeclarationView[];
}

export interface RulePolicyOverview {
  readonly generatedAt: string;
  readonly strictness: StrictnessInfo;
  readonly lineages: readonly RulePolicyLineageView[];
  readonly challengers: readonly unknown[];
  readonly recentJudgments: readonly RulePolicyDecisionView[];
  readonly sessions: readonly RulePolicySessionView[];
  readonly factRequests: readonly RulePolicyFactRequestView[];
  readonly decisionBasisSummary: DecisionBasisSummary | null;
  readonly unavailable: readonly { area: string; reason: string; nextAction: string }[];
}

/** Owner-facing activity window. The decision-ledger retention floor is 7 days (docs/runtime/rule-policy-retention.md). */
const ACTIVITY_WINDOW_DAYS = 7;
const MAX_REASON_CHARS = 300;
const MISMATCH_LOOKUP_PAGE_SIZE = 50;
const MISMATCH_LOOKUP_MAX_PAGES = 20;
const ACTIVATION_PAGE_NEXT_ACTION = 'Open the activation page, inspect this rule artifact, and repair or re-propose the rule.';
const LEDGER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ModeStoreRecord = ReturnType<SqliteModeDeclarationStore['listForSession']>[number];
type ModeStoreDeclarationRecord = Extract<ModeStoreRecord, { recordKind: 'declaration' }>;

interface PrincipleLookupEntry {
  readonly status: 'active_in_workspace' | 'inactive_in_workspace';
  readonly title: string | null;
}

interface PrincipleLookup {
  readonly available: boolean;
  readonly byId: ReadonlyMap<string, PrincipleLookupEntry>;
  readonly unavailableReason?: string;
}

interface MatchedLiveDecisionRow {
  readonly decision_id: string;
  readonly rule_lineage_id: string;
  readonly artifact_id: string;
  readonly activation_id: string;
  readonly decided_at: string;
}

function pushUnavailableOnce(
  unavailable: RulePolicyOverview['unavailable'][number][],
  entry: RulePolicyOverview['unavailable'][number],
): void {
  if (unavailable.some((item) => item.area === entry.area && item.reason === entry.reason)) return;
  unavailable.push(entry);
}

function normalizePrincipleRefId(value: string): string {
  const trimmed = value.trim();
  return LEDGER_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  const chars = Array.from(text);
  return chars.length > maxCodePoints ? `${chars.slice(0, maxCodePoints).join('')}…` : chars.join('');
}

function extractPrincipleTitle(text: string): string | null {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const cleaned = firstLine.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim();
  if (cleaned === '') return null;
  const chars = Array.from(cleaned);
  return chars.length > 60 ? `${chars.slice(0, 59).join('')}…` : cleaned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapPromptActivationRow(row: unknown): ActivationStatusRecord | null {
  if (!isRecord(row)) return null;
  const { activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at } = row;
  if (
    typeof activation_id !== 'string' || activation_id.length === 0
    || typeof idempotency_key !== 'string' || idempotency_key.length === 0
    || typeof artifact_id !== 'string' || artifact_id.length === 0
    || channel !== 'prompt'
    || typeof action !== 'string' || action.length === 0
    || typeof activated_at !== 'string' || activated_at.length === 0
  ) {
    return null;
  }
  return {
    activationId: activation_id,
    idempotencyKey: idempotency_key,
    artifactId: artifact_id,
    channel: 'prompt',
    action,
    targetRef: typeof target_ref === 'string' ? target_ref : '',
    activatedAt: activated_at,
    promotedAt: typeof promoted_at === 'string' && promoted_at.length > 0 ? promoted_at : null,
    deactivatedAt: typeof deactivated_at === 'string' && deactivated_at.length > 0 ? deactivated_at : null,
  };
}

function emptyDecisionBasisSummary(windowSince: string): DecisionBasisSummary {
  return {
    windowDays: ACTIVITY_WINDOW_DAYS,
    windowSince,
    totalDeclarations: 0,
    checkableCount: 0,
    consistentCount: 0,
    mismatchCount: 0,
    tensionCount: 0,
    consistentRate: null,
    unreadableSessionCount: 0,
    byPrinciple: [],
  };
}

/**
 * What a rule's verdicts can prove about its effect (SPEC-PD-RULE-POLICY-IMPACT-001 R2, §9).
 * Every number is a count of verdicts or of recorded sends. None of them is a count of what the
 * agent did afterwards: PD has no measurement for that yet, hence `behaviorChange`.
 */
export interface RuleActivityImpact {
  /** Host kinds the window's verdicts came from; several when the rule ran on more than one host. */
  readonly hosts: readonly string[];
  readonly evaluationPoint: 'tool_call' | 'turn_end' | 'mixed' | 'unknown';
  readonly configuredStart: PolicyEnforcement['start'];
  /** What the configured level does to the agent. null: nothing — it cannot act where this rule is judged. */
  readonly effectiveAction: PolicyEnforcement['start'] | null;
  /** Why the configured level does not act as configured; null when it does. */
  readonly restriction: { readonly reason: string; readonly message: string; readonly allowedStarts: readonly PolicyEnforcement['start'][] } | null;
  /** What one verdict is about: a tool call, a turn, or unknown. */
  readonly unit: 'call' | 'turn' | 'unknown';
  /** Verdicts in the window, one per physical call or turn. */
  readonly evaluated: number;
  readonly notTriggered: number;
  readonly undecidable: number;
  /** Verdicts that concluded the call or turn should be blocked. A verdict; not proof that anything was stopped. */
  readonly blockDecisions: number;
  /** Turn-end rules only: 0, because the reply is already out when the verdict is reached. */
  readonly confirmedBlocks?: 0;
  /** Tool-call rules only: no producer records whether the host stopped the call, so the number is unknown. */
  readonly hostBlockConfirmation?: 'unavailable';
  /** Live requests for a follow-up turn that PD tried to send (sent, or the send failed). */
  readonly pushbackAttempts: number;
  readonly behaviorChange: 'unknown';
  /** `review_enforcement` while the configured level cannot act as configured. */
  readonly nextAction: 'review_enforcement' | null;
}

export interface RuleActivityEntry {
  readonly activationId: string;
  readonly ruleId: string;
  readonly ruleLineageId: string;
  readonly mode: 'live' | 'shadow';
  readonly title: string;
  readonly summary: string;
  readonly enforcement: PolicyEnforcement;
  readonly runningState:
    | { readonly state: 'running' }
    | { readonly state: 'not_running'; readonly reason: string }
    | { readonly state: 'unknown'; readonly reason: string };
  readonly activity:
    | { readonly status: 'ok'; readonly checkedCount: number; readonly digest: RuleActivityDigest; readonly impact: RuleActivityImpact }
    | { readonly status: 'unavailable'; readonly reason: string };
}

/**
 * One thing the activity summary could not show. `activationId` and `notRunning`
 * appear together, and only for an activation the loader refused in a live or
 * shadow mode: the gate does not evaluate it. Every other item omits both fields,
 * because the rule is still evaluated or nothing is known about it.
 */
export interface RuleActivityUnavailableItem {
  readonly area: string;
  readonly reason: string;
  readonly nextAction: string;
  readonly activationId?: string;
  readonly notRunning?: boolean;
}

/** Verdicts grouped by the host they came from. A host absent here has no verdict in this workspace's window; that is not "no rules". */
export interface RuleActivityHostSummary {
  readonly hostKind: string;
  /** Entries whose window holds verdicts from this host. */
  readonly ruleCount: number;
  /** Of those, the live ones whose configured level cannot act as configured. A shadow rule does not act by design. */
  readonly restrictedCount: number;
}

/** How much of the rule set the entries cover. `missingRules` are the ones listed in `unavailable`. */
export interface RuleActivityCoverage {
  readonly shownRules: number;
  readonly missingRules: number;
}

export interface RuleActivitySummary {
  readonly operationCount?: number;
  readonly generatedAt: string;
  readonly windowDays: typeof ACTIVITY_WINDOW_DAYS;
  /** Start of the window; a verdict is counted when it happened, at or after this time. */
  readonly windowSince: string;
  readonly entries: readonly RuleActivityEntry[];
  readonly attention?: {
    workspaceKey: string;
    cursor: string;
    items: {
      activationId: string;
      eventId: string;
      kind: 'restricted' | 'blocked' | 'degraded';
      title: string;
      approvedAt: string | null;
      host: string | null;
    }[];
  };
  readonly hosts: readonly RuleActivityHostSummary[];
  readonly coverage: RuleActivityCoverage;
  readonly unavailable: readonly RuleActivityUnavailableItem[];
}

/** Collapse whitespace and cap length so a stored or thrown message cannot flood the response. */
function boundedText(text: string): string {
  const collapsed = Array.from(text.replace(/\s+/g, ' ').trim());
  return collapsed.length > MAX_REASON_CHARS ? `${collapsed.slice(0, MAX_REASON_CHARS - 1).join('')}…` : collapsed.join('');
}

function errorText(error: unknown): string {
  const text = boundedText(error instanceof Error ? error.message : String(error));
  return text === '' ? 'unknown_error' : text;
}

export type MutationResult =
  | { ok: true; [key: string]: unknown }
  | { ok: false; statusCode: number; reason: string; nextAction: string; details?: Record<string, unknown> };

function fail(statusCode: number, reason: string, nextAction: string): MutationResult {
  return { ok: false, statusCode, reason, nextAction };
}

type PromotionRefusal = Extract<OwnerPromotionResult, { ok: false }>;

/** A refused promotion as the route needs it: the structured reason, and for a refused level which field, why, and what is offered instead. */
function promotionRefusal(result: PromotionRefusal): MutationResult {
  const refusal = fail(409, result.reasonCode, result.nextAction);
  const { enforcement } = result;
  return enforcement === undefined ? refusal : { ...refusal, details: { field: enforcement.field, reason: enforcement.reason, allowedStarts: enforcement.allowedStarts } };
}

function validEnforcement(value: unknown): { ok: true; enforcement: PolicyEnforcement } | { ok: false } {
  const validated = validatePolicyEnforcement(value);
  return validated.ok ? { ok: true, enforcement: validated.enforcement } : { ok: false };
}

export class RulePolicyConsoleModel {
  constructor(
    private readonly workspaceDir: string,
    private readonly ownerActor: OwnerPromotionActor | null,
  ) {}

  private configuredOwner(): OwnerPromotionActor | null {
    return this.ownerActor !== null && this.ownerActor.principal.kind === 'configured_owner' ? this.ownerActor : null;
  }

  private requireOwner(): MutationResult | null {
    return this.configuredOwner() === null
      ? fail(403, 'owner_authentication_required', 'Register the Owner identity in the Console; rule governance writes have no break-glass path.')
      : null;
  }

  private connection(readonly: boolean): SqliteConnection {
    return new SqliteConnection({ workspaceDir: this.workspaceDir, readonly, bootstrapIfMissing: false });
  }

  private strictness(): StrictnessInfo {
    const config = loadPdConfig(this.workspaceDir);
    const raw = config.ok ? config.effective.config.workspace?.strictness : undefined;
    const value: 'loose' | 'medium' | 'strict' = raw === 'loose' || raw === 'strict' || raw === 'medium' ? raw : 'medium';
    if (!config.ok) {
      return {
        value,
        configured: false,
        triggerBudget: STRICTNESS_TRIGGER_BUDGETS[value],
        status: 'unavailable',
        unavailableReason: config.errors.map((error) => `${error.path}: ${error.reason}`).join('; '),
      };
    }
    return { value, configured: raw === 'loose' || raw === 'strict' || raw === 'medium', triggerBudget: STRICTNESS_TRIGGER_BUDGETS[value], status: 'ok' };
  }

  private static metricsFor(connection: SqliteConnection, ruleLineageId: string, ruleId: string): RulePolicyLineageView['metrics'] {
    try {
      const now = new Date();
      const since = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
      const ledger = new SqliteDecisionLedgerStore(connection);
      const modeStore = new SqliteModeDeclarationStore(connection);
      const decisions = ledger.listDecisionsForRuleVersionInWindow(ruleId, 'live', since);
      const labels = ledger.listLabelsForRuleInWindow(ruleLineageId, since);
      const waivers = modeStore.listWaiversForRuleSince(ruleId, since);
      const applicableCount = ledger.countApplicableJudgements(ruleId, 'live', { since, until: now });
      if (applicableCount === null) {
        return { status: 'unavailable', unavailableReason: 'policy_metrics_history_incomplete' };
      }
      const metrics = computePolicyMetrics({
        decisions,
        applicableCount,
        labels,
        appeals: waivers.map((waiver) => ({ appealedAt: waiver.recordedAt })),
        now,
      });
      return {
        status: 'ok',
        totals: {
          applicableJudgements: applicableCount,
          triggeredJudgements: metrics.triggeredCount,
          remindedSessions: metrics.remindedSessionCount,
          appealEligible: metrics.appealEligibleCount,
          appeals: metrics.appealCount,
        },
        triggerRate: { rate: metrics.triggerRate, denominator: applicableCount },
        complianceRate: { rate: metrics.complianceRate, denominator: metrics.remindedSessionCount },
        appealRate: { rate: metrics.appealRate, denominator: metrics.appealEligibleCount },
        falseBlocks: metrics.falsePositiveCount,
        missedBlocks: metrics.missedCount,
      };
    } catch (error: unknown) {
      return { status: 'unavailable', unavailableReason: error instanceof Error ? error.message : String(error) };
    }
  }

  private static versionsFor(connection: SqliteConnection, lineageId: string, workspaceHost: PolicyEnforcementHost | null): readonly RulePolicyVersionView[] {
    const rows: unknown = connection.getDb().prepare(`
      SELECT artifact_id, validation_status, content_json, created_at FROM pi_artifacts
      WHERE json_extract(content_json, '$.ruleLineageId') = ?
      ORDER BY json_extract(content_json, '$.meta.versionSequence') ASC, created_at ASC
    `).all(lineageId);
    if (!Array.isArray(rows)) return [];
    const { active } = loadActivePolicies(connection);
    const approvedRows: unknown = connection.getDb().prepare(`
      SELECT DISTINCT artifact_id FROM activation_decisions WHERE decision = 'promote_live' AND principal_kind = 'configured_owner'
    `).all();
    const approved = new Set(Array.isArray(approvedRows) ? approvedRows.filter(isRecord).map((row) => String(row.artifact_id)) : []);
    return rows.filter(isRecord).map((row) => {
      let versionSequence: number | null;
      try {
        const content: unknown = JSON.parse(String(row.content_json));
        const sequence = isRecord(content) && isRecord(content.meta) ? content.meta.versionSequence : null;
        versionSequence = typeof sequence === 'number' && Number.isSafeInteger(sequence) ? sequence : null;
      } catch { versionSequence = null; }
      const artifactId = String(row.artifact_id);
      const activation = active.find((policy) => policy.artifactId === artifactId);
      const enforcementOptions = RulePolicyConsoleModel.artifactEnforcementOptions(connection, artifactId, workspaceHost);
      return {
        artifactId,
        versionSequence,
        validationStatus: String(row.validation_status),
        createdAt: String(row.created_at),
        ownerApproved: approved.has(artifactId),
        activeMode: activation?.mode ?? null,
        activationId: activation?.activationId ?? null,
        ...(enforcementOptions === undefined ? {} : { enforcementOptions }),
      };
    });
  }

  /**
   * What the server accepts for one artifact: its evaluation point and the levels that can act
   * there on this workspace's proven channels. Undefined when the artifact carries no readable
   * policy or cannot be read; the page then offers nothing in its place.
   */
  private static artifactEnforcementOptions(connection: SqliteConnection, artifactId: string, workspaceHost: PolicyEnforcementHost | null): PolicyEnforcementOptions | undefined {
    try {
      const row: unknown = connection.getDb().prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(artifactId);
      const content: unknown = isRecord(row) && typeof row.content_json === 'string' ? JSON.parse(row.content_json) : null;
      const constraint = policyEnforcementConstraintOf(content);
      return constraint === null ? undefined : policyEnforcementOptionsOf({ ...constraint, host: workspaceHost ?? constraint.host });
    } catch {
      return undefined;
    }
  }

  private static decisionView(row: Record<string, unknown>, labels: readonly { label: string; note: string | null; createdAt: string }[]): RulePolicyDecisionView {
    return {
      decisionId: String(row.decision_id), ruleId: String(row.rule_id), ruleLineageId: String(row.rule_lineage_id),
      artifactId: String(row.artifact_id), mode: String(row.mode), hostKind: String(row.host_kind),
      projectWorkspacePath: String(row.project_workspace_path), hostSessionId: String(row.host_session_id),
      toolCallId: String(row.tool_call_id), decidedAt: String(row.decided_at), conclusion: String(row.conclusion),
      exprResult: String(row.expr_result),
      blockLabelEligible: SqliteDecisionLedgerStore.isBlockLabelEligible({
        mode: row.mode, conclusion: row.conclusion, toolCallId: row.tool_call_id, trace: row.trace_json,
      }),
      labels,
    };
  }

  private static buildPrincipleLookup(workspaceDir: string, connection: SqliteConnection): PrincipleLookup {
    const byId = new Map<string, PrincipleLookupEntry>();
    try {
      const ledgerResult = readLedgerState(path.join(workspaceDir, '.state'), connection);
      if (ledgerResult.availability.status === 'unreadable') {
        // The unreadable availability carries `problem`; keep the generic label only for an empty one.
        const problem = boundedText(ledgerResult.availability.problem);
        return { available: false, byId, unavailableReason: problem === '' ? 'principle_ledger_unreadable' : problem };
      }
      for (const [id, principle] of Object.entries(ledgerResult.ledger.tree.principles)) {
        const title = typeof principle.text === 'string' ? extractPrincipleTitle(principle.text) : null;
        byId.set(normalizePrincipleRefId(id), {
          status: principle.status === 'active' ? 'active_in_workspace' : 'inactive_in_workspace',
          title,
        });
      }
      const db = connection.getDb();
      const rawActivations: unknown = db.prepare(`
        SELECT activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at
        FROM activations
        WHERE channel = 'prompt' AND deactivated_at IS NULL
        ORDER BY activated_at ASC, activation_id ASC
      `).all();
      const activations = filterPromptActivations(
        Array.isArray(rawActivations)
          ? rawActivations.map(mapPromptActivationRow).filter((item): item is ActivationStatusRecord => item !== null)
          : [],
      );
      if (activations.length > 0) {
        const artifactStmt = db.prepare(`
          SELECT artifact_id, artifact_kind, content_json, validation_status, source_principle_id
          FROM pi_artifacts
          WHERE artifact_id = ?
        `);
        for (const activation of activations) {
          const artifact: unknown = artifactStmt.get(activation.artifactId);
          if (!isRecord(artifact) || typeof artifact.artifact_id !== 'string' || typeof artifact.artifact_kind !== 'string'
            || typeof artifact.content_json !== 'string' || typeof artifact.validation_status !== 'string') {
            continue;
          }
          const resolved = resolvePrincipleFromArtifact({
            artifact_id: artifact.artifact_id,
            artifact_kind: artifact.artifact_kind,
            content_json: artifact.content_json,
            validation_status: artifact.validation_status,
            source_principle_id: typeof artifact.source_principle_id === 'string' ? artifact.source_principle_id : null,
          }, activation);
          if (!resolved.ok) continue;
          const id = normalizePrincipleRefId(resolved.principle.principleId);
          const existing = byId.get(id);
          const resolvedTitle = typeof resolved.principle.title === 'string' && resolved.principle.title.trim() !== ''
            ? truncateCodePoints(resolved.principle.title.trim(), 60)
            : extractPrincipleTitle(resolved.principle.text);
          byId.set(id, {
            status: 'active_in_workspace',
            title: existing?.title ?? resolvedTitle,
          });
        }
      }
      return { available: true, byId };
    } catch (error: unknown) {
      return { available: false, byId, unavailableReason: errorText(error) };
    }
  }

  private static resolvePrincipleRefs(
    basis: DecisionBasisV1,
    principleCrossCheck: PrincipleCrossCheckResult | null,
    lookup: PrincipleLookup,
  ): readonly ResolvedPrincipleRef[] {
    const recordedStatusById = new Map<string, ResolvedPrincipleStatus>();
    if (principleCrossCheck?.status === 'checked') {
      for (const entry of principleCrossCheck.entries) {
        recordedStatusById.set(normalizePrincipleRefId(entry.principleId), entry.status);
      }
    }
    return basis.principles.map((ref): ResolvedPrincipleRef => {
      const normalized = normalizePrincipleRefId(ref.principleId);
      const hit = lookup.byId.get(normalized);
      const overridden = ref.overridden === true;
      if (hit !== undefined) {
        return {
          principleId: ref.principleId,
          displayLabel: hit.title ?? truncateCodePoints(ref.principleId.trim(), 12),
          title: hit.title,
          overridden,
          status: hit.status,
        };
      }
      const status: ResolvedPrincipleStatus = lookup.available
        ? 'unknown_id'
        : (recordedStatusById.get(normalized) ?? 'unavailable');
      return {
        principleId: ref.principleId,
        displayLabel: truncateCodePoints(ref.principleId.trim(), 12),
        title: null,
        overridden,
        status,
      };
    });
  }

  private static findNextDeclarationRecordedAt(
    records: readonly ModeStoreRecord[],
    currentIndex: number,
  ): string | null {
    for (let idx = currentIndex + 1; idx < records.length; idx += 1) {
      const candidate = records[idx];
      if (candidate?.recordKind === 'declaration') return candidate.recordedAt;
    }
    return null;
  }

  private static resolveMismatchToolCallIdForDeclaration(options: {
    workspaceDir: string;
    consistency: DecisionConsistencyResult;
    record: Pick<ModeStoreDeclarationRecord, 'hostKind' | 'projectWorkspacePath' | 'hostSessionId' | 'recordedAt'>;
    nextDeclarationRecordedAt: string | null;
  }): { toolCallId?: number; nativeToolCallId?: string; unavailableReason?: string } {
    const { workspaceDir, consistency, record, nextDeclarationRecordedAt } = options;
    if (consistency.status !== 'mismatch' || consistency.mismatchDetail === null) {
      return {};
    }
    const { hostKind, projectWorkspacePath, hostSessionId } = record;
    if (hostKind !== 'openclaw' && hostKind !== 'codex' && hostKind !== 'workbuddy') {
      return { unavailableReason: `unsupported_host_kind:${hostKind}` };
    }
    const { tool, createdAt } = consistency.mismatchDetail;
    const mismatchMs = Date.parse(createdAt);
    const recordedMs = Date.parse(record.recordedAt);
    const nextMs = nextDeclarationRecordedAt === null ? null : Date.parse(nextDeclarationRecordedAt);
    if (!Number.isFinite(mismatchMs) || !Number.isFinite(recordedMs)) return {};
    if (mismatchMs < recordedMs) return {};
    if (nextMs !== null && (!Number.isFinite(nextMs) || mismatchMs >= nextMs)) return {};
    try {
      const matches: { rowId: number; nativeId?: string }[] = [];
      let afterCursor: { createdAt: string; id: number } | undefined;
      for (let page = 0; page < MISMATCH_LOOKUP_MAX_PAGES; page += 1) {
        const { rows } = readPolicyReplayTrajectoryRows(workspaceDir, {
          hostKinds: [hostKind],
          projectDir: projectWorkspacePath,
          sessionId: hostSessionId,
          since: createdAt,
          ...(afterCursor === undefined ? {} : { afterCursor }),
          maxRows: MISMATCH_LOOKUP_PAGE_SIZE,
        });
        if (rows.length === 0) break;
        let passedMismatchTime = false;
        for (const row of rows) {
          const rowMs = Date.parse(row.createdAt);
          if (!Number.isFinite(rowMs)) continue;
          if (rowMs > mismatchMs) {
            passedMismatchTime = true;
            break;
          }
          if (rowMs === mismatchMs && row.toolName === tool && row.createdAt === createdAt) {
            matches.push({
              rowId: row.id,
              ...(row.toolUseId !== undefined && row.toolUseId.trim().length > 0 ? { nativeId: row.toolUseId } : {}),
            });
          }
        }
        if (matches.length > 1 || passedMismatchTime || rows.length < MISMATCH_LOOKUP_PAGE_SIZE) break;
        const last = rows[rows.length - 1];
        if (last === undefined) break;
        afterCursor = { createdAt: last.createdAt, id: last.id };
      }
      const match = matches.length === 1 ? matches[0] : undefined;
      if (match === undefined) return {};
      // The number identifies a trajectory row for navigation, not the
      // original physical call ID stored in the rule decision ledger.
      if (match.nativeId === undefined) {
        return { toolCallId: match.rowId, unavailableReason: 'native_tool_call_id_missing' };
      }
      return { toolCallId: match.rowId, nativeToolCallId: match.nativeId };
    } catch (error: unknown) {
      return { unavailableReason: errorText(error) };
    }
  }


  private static readLatestLiveDecisionBeforeDeclaration(options: {
    latestLiveDecisionStmt: { readonly get: (...params: unknown[]) => unknown };
    hostKind: string;
    projectWorkspacePath: string;
    hostSessionId: string;
    recordedAt: string;
  }): MatchedLiveDecisionRow | undefined {
    const { latestLiveDecisionStmt, hostKind, projectWorkspacePath, hostSessionId, recordedAt } = options;
    const item: unknown = latestLiveDecisionStmt.get(hostKind, projectWorkspacePath, hostSessionId, recordedAt);
    if (!isRecord(item)) return undefined;
    const {
      decision_id,
      rule_lineage_id,
      artifact_id,
      activation_id,
      decided_at,
    } = item;
    if (
      typeof decision_id === 'string'
      && typeof rule_lineage_id === 'string'
      && typeof artifact_id === 'string'
      && typeof activation_id === 'string'
      && typeof decided_at === 'string'
    ) {
      return {
        decision_id,
        rule_lineage_id,
        artifact_id,
        activation_id,
        decided_at,
      };
    }
    return undefined;
  }

  private static evaluateDeclarationConsistencyForRecord(options: {
    workspaceDir: string;
    connection: SqliteConnection;
    record: ModeStoreDeclarationRecord;
    nextDeclarationRecordedAt: string | null;
    associatedRuleExemptPrefixes: readonly string[] | undefined;
    registry?: ToolSemanticRegistry;
    now: Date;
  }): DecisionConsistencyResult {
    const {
      workspaceDir,
      connection,
      record,
      nextDeclarationRecordedAt,
      associatedRuleExemptPrefixes,
      registry,
      now,
    } = options;
    return evaluateDecisionConsistency({
      workspaceDir,
      declaration: {
        hostKind: record.hostKind,
        projectWorkspacePath: record.projectWorkspacePath,
        hostSessionId: record.hostSessionId,
        revision: record.revision,
        recordedAt: record.recordedAt,
        declaration: record.declaration,
        crossCheck: record.crossCheck,
      },
      ...(associatedRuleExemptPrefixes === undefined || associatedRuleExemptPrefixes.length === 0 ? {} : { associatedRuleExemptPrefixes }),
      ...(registry === undefined ? {} : { registry }),
      governanceDb: connection,
      nextDeclarationRecordedAt,
      now,
    });
  }

  private static computeDecisionBasisSummary(options: {
    workspaceDir: string;
    connection: SqliteConnection;
    readSessionRecords: (
      hostKind: string,
      projectWorkspacePath: string,
      hostSessionId: string,
    ) => { ok: true; records: readonly ModeStoreRecord[] } | { ok: false; error: unknown };
    getSharedRegistry: () => ToolSemanticRegistry | undefined;
    consistencyByTargetId: Map<string, DecisionConsistencyResult>;
    lookup: PrincipleLookup;
    now: Date;
    unavailable: RulePolicyOverview['unavailable'][number][];
  }): DecisionBasisSummary | null {
    const {
      workspaceDir,
      connection,
      readSessionRecords,
      getSharedRegistry,
      consistencyByTargetId,
      lookup,
      now,
      unavailable,
    } = options;
    const windowSince = new Date(now.getTime() - ACTIVITY_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    try {
      const sessionKeys: unknown = connection.getDb().prepare(`
        SELECT DISTINCT host_kind, project_workspace_path, host_session_id
        FROM mode_declarations
        WHERE record_kind = 'declaration' AND recorded_at >= ?
      `).all(windowSince);
      if (!Array.isArray(sessionKeys) || sessionKeys.length === 0) {
        return emptyDecisionBasisSummary(windowSince);
      }
      let totalDeclarations = 0;
      let checkableCount = 0;
      let consistentCount = 0;
      let mismatchCount = 0;
      let tensionCount = 0;
      let unreadableSessionCount = 0;
      const byPrinciple = new Map<string, {
        principleId: string;
        displayLabel: string;
        title: string | null;
        status: ResolvedPrincipleStatus;
        citationCount: number;
        overrideCount: number;
      }>();

      for (const keyRow of sessionKeys.filter(isRecord)) {
        const hostKind = typeof keyRow.host_kind === 'string' ? keyRow.host_kind : '';
        const projectWorkspacePath = typeof keyRow.project_workspace_path === 'string' ? keyRow.project_workspace_path : '';
        const hostSessionId = typeof keyRow.host_session_id === 'string' ? keyRow.host_session_id : '';
        if (hostKind === '' || projectWorkspacePath === '' || hostSessionId === '') continue;
        const readResult = readSessionRecords(hostKind, projectWorkspacePath, hostSessionId);
        if (!readResult.ok) {
          // One unreadable session (for example one that still holds a pre-V2 row) must not take the
          // whole window down. Its declarations are excluded, and the summary says how many were.
          unreadableSessionCount += 1;
          pushUnavailableOnce(unavailable, {
            area: `declarations (${hostKind}:${hostSessionId})`,
            reason: errorText(readResult.error),
            nextAction: 'Inspect mode declaration storage for this session; its declarations are not part of the 7-day summary.',
          });
          continue;
        }
        const { records } = readResult;
        for (let index = 0; index < records.length; index += 1) {
          const record = records[index];
          if (record === undefined || record.recordKind !== 'declaration' || record.recordedAt < windowSince) continue;
          totalDeclarations += 1;
          const targetId = `${record.hostKind}:${record.projectWorkspacePath}:${record.hostSessionId}:${record.revision}`;
          let consistency = consistencyByTargetId.get(targetId);
          if (consistency === undefined) {
            const nextDeclarationRecordedAt = RulePolicyConsoleModel.findNextDeclarationRecordedAt(records, index);
            const associatedRuleExemptPrefixes = resolveAssociatedRuleExemptPrefixes(connection, record);
            consistency = RulePolicyConsoleModel.evaluateDeclarationConsistencyForRecord({
              workspaceDir,
              connection,
              record,
              nextDeclarationRecordedAt,
              associatedRuleExemptPrefixes,
              registry: getSharedRegistry(),
              now,
            });
            consistencyByTargetId.set(targetId, consistency);
          }
          if (consistency.status === 'trajectory_unavailable') {
            pushUnavailableOnce(unavailable, {
              area: `trajectory (${hostKind}:${hostSessionId})`,
              reason: consistency.unavailableReason ?? 'trajectory_unavailable',
              nextAction: 'Inspect trajectory.db for this workspace; consistency is reported as trajectory_unavailable.',
            });
          }
          if (consistency.status === 'consistent') {
            checkableCount += 1;
            consistentCount += 1;
          } else if (consistency.status === 'mismatch') {
            checkableCount += 1;
            mismatchCount += 1;
          }
          if (consistency.hasPrincipleTension) {
            tensionCount += 1;
          }
          const resolved = RulePolicyConsoleModel.resolvePrincipleRefs(
            record.declaration.decisionBasis,
            record.crossCheck?.principles ?? null,
            lookup,
          );
          for (const ref of resolved) {
            const key = normalizePrincipleRefId(ref.principleId);
            const existing = byPrinciple.get(key);
            if (existing === undefined) {
              byPrinciple.set(key, {
                principleId: ref.principleId,
                displayLabel: ref.displayLabel,
                title: ref.title,
                status: ref.status,
                citationCount: 1,
                overrideCount: ref.overridden ? 1 : 0,
              });
            } else {
              existing.citationCount += 1;
              if (ref.overridden) existing.overrideCount += 1;
            }
          }
        }
      }

      return {
        windowDays: ACTIVITY_WINDOW_DAYS,
        windowSince,
        totalDeclarations,
        checkableCount,
        consistentCount,
        mismatchCount,
        tensionCount,
        consistentRate: checkableCount === 0 ? null : consistentCount / checkableCount,
        unreadableSessionCount,
        byPrinciple: [...byPrinciple.values()].sort((left, right) => (
          right.citationCount !== left.citationCount
            ? right.citationCount - left.citationCount
            : left.principleId.localeCompare(right.principleId)
        )),
      };
    } catch (error: unknown) {
      unavailable.push({
        area: 'decision basis summary',
        reason: errorText(error),
        nextAction: 'Inspect mode declaration storage; other rule-policy evidence remains available.',
      });
      return null;
    }
  }

  getOverview(): RulePolicyOverview {
    const now = new Date();
    const unavailable: RulePolicyOverview['unavailable'][number][] = [];
    const strictness = this.strictness();
    if (!fs.existsSync(path.join(this.workspaceDir, '.pd', 'state.db'))) {
      unavailable.push({ area: 'policy activations', reason: 'state.db missing', nextAction: 'Initialize or repair this PD workspace before interpreting rule-policy evidence.' });
      return {
        generatedAt: now.toISOString(),
        strictness,
        lineages: [],
        challengers: [],
        recentJudgments: [],
        sessions: [],
        factRequests: [],
        // Nothing was read, so a zero-count summary would be an invented fact.
        decisionBasisSummary: null,
        unavailable,
      };
    }
    const connection = this.connection(true);
    try {
      const { active, faults } = loadActivePolicies(connection);
      for (const fault of faults) unavailable.push({ area: 'policies', reason: fault.reason, nextAction: fault.nextAction });
      const workspaceHost = declaredPolicyEnforcementHost(this.workspaceDir);
      const principleLookup = RulePolicyConsoleModel.buildPrincipleLookup(this.workspaceDir, connection);
      if (!principleLookup.available) {
        pushUnavailableOnce(unavailable, {
          area: 'principle lookup',
          reason: principleLookup.unavailableReason ?? 'principle_ledger_unreadable',
          nextAction: 'Inspect .state principle ledger and prompt activations; declaration references remain visible as unavailable.',
        });
      }
      const livePolicies = active.filter((policy) => policy.mode === 'live');
      const activationIdByLineage = new Map(livePolicies.map((policy) => [policy.ruleLineageId, policy.activationId]));
      const lineages = livePolicies.map((policy) => ({
        ruleLineageId: policy.ruleLineageId,
        ruleId: policy.ruleId,
        activationId: policy.activationId,
        artifactId: policy.artifactId,
        mode: policy.mode,
        enforcement: policy.enforcement,
        metrics: RulePolicyConsoleModel.metricsFor(connection, policy.ruleLineageId, policy.ruleId),
        versions: RulePolicyConsoleModel.versionsFor(connection, policy.ruleLineageId, workspaceHost),
      }));
      const decisionRows: unknown = connection.getDb().prepare(`
        SELECT * FROM policy_decisions WHERE mode='live' ORDER BY decided_at DESC LIMIT 30
      `).all();
      const labelRows: unknown = connection.getDb().prepare(`
        SELECT target_id, label, note, created_at FROM policy_labels WHERE target_kind='decision'
      `).all();
      const labelsByDecision = new Map<string, { label: string; note: string | null; createdAt: string }[]>();
      if (Array.isArray(labelRows)) for (const row of labelRows.filter(isRecord)) {
        const list = labelsByDecision.get(String(row.target_id)) ?? [];
        list.push({ label: String(row.label), note: typeof row.note === 'string' ? row.note : null, createdAt: String(row.created_at) });
        labelsByDecision.set(String(row.target_id), list);
      }
      const recentJudgments = Array.isArray(decisionRows)
        ? decisionRows.filter(isRecord).map((row) => RulePolicyConsoleModel.decisionView(row, labelsByDecision.get(String(row.decision_id)) ?? []))
        : [];
      const sessionRows: unknown = connection.getDb().prepare(`
        SELECT host_kind, project_workspace_path, host_session_id,
          COUNT(*) AS decision_count,
          SUM(CASE WHEN conclusion='block' THEN 1 ELSE 0 END) AS blocked_count,
          -- A text match on purpose: one row with a corrupt trace must not take the whole
          -- overview down, and a JSON function would. The quoted token is one whole note.
          SUM(CASE WHEN conclusion='block' AND trace_json LIKE '%"evaluation_point:turn_end"%' THEN 1 ELSE 0 END) AS turn_end_block_count,
          MAX(decided_at) AS last_at
        FROM policy_decisions GROUP BY host_kind, project_workspace_path, host_session_id
        ORDER BY last_at DESC LIMIT 10
      `).all();
      const declarationStore = new SqliteModeDeclarationStore(connection);
      const sessionSeeds = new Map<string, {
        hostKind: string;
        projectWorkspacePath: string;
        hostSessionId: string;
        lastAt: string;
        decisionCount: number;
        blockedCount: number;
        turnEndBlockVerdicts: number;
      }>();
      if (Array.isArray(sessionRows)) {
        for (const row of sessionRows.filter(isRecord)) {
          const hostKind = String(row.host_kind);
          const projectWorkspacePath = String(row.project_workspace_path);
          const hostSessionId = String(row.host_session_id);
          sessionSeeds.set(`${hostKind}:${projectWorkspacePath}:${hostSessionId}`, {
            hostKind,
            projectWorkspacePath,
            hostSessionId,
            lastAt: String(row.last_at),
            decisionCount: typeof row.decision_count === 'number' ? row.decision_count : 0,
            blockedCount: typeof row.blocked_count === 'number' ? row.blocked_count : 0,
            turnEndBlockVerdicts: typeof row.turn_end_block_count === 'number' ? row.turn_end_block_count : 0,
          });
        }
      }
      try {
        for (const summary of declarationStore.listRecentSessions(10)) {
          const key = `${summary.hostKind}:${summary.projectWorkspacePath}:${summary.hostSessionId}`;
          const existing = sessionSeeds.get(key);
          if (existing === undefined) {
            sessionSeeds.set(key, {
              hostKind: summary.hostKind,
              projectWorkspacePath: summary.projectWorkspacePath,
              hostSessionId: summary.hostSessionId,
              lastAt: summary.lastRecordedAt,
              decisionCount: 0,
              blockedCount: 0,
              turnEndBlockVerdicts: 0,
            });
          } else if (summary.lastRecordedAt > existing.lastAt) {
            existing.lastAt = summary.lastRecordedAt;
          }
        }
      } catch (error: unknown) {
        unavailable.push({ area: 'declarations', reason: errorText(error), nextAction: 'Inspect mode declaration storage; judgments remain available.' });
      }
      const mergedSessions = [...sessionSeeds.values()]
        .sort((left, right) => right.lastAt.localeCompare(left.lastAt))
        .slice(0, 10);
      const declarationLabelRows: unknown = connection.getDb().prepare(`
        SELECT rule_lineage_id, target_id, label, note, actor_kind, created_at
        FROM policy_labels
        WHERE target_kind = 'declaration' AND label IN ('substantive', 'perfunctory', 'unclear')
      `).all();
      const qualityLabelsByTarget = new Map<string, RulePolicyDeclarationQualityLabel[]>();
      if (Array.isArray(declarationLabelRows)) for (const row of declarationLabelRows.filter(isRecord)) {
        const target = typeof row.target_id === 'string' ? row.target_id : '';
        if (target === '') continue;
        const list = qualityLabelsByTarget.get(target) ?? [];
        list.push({
          ruleLineageId: String(row.rule_lineage_id),
          label: String(row.label),
          note: typeof row.note === 'string' ? row.note : null,
          actorKind: String(row.actor_kind),
          createdAt: String(row.created_at),
        });
        qualityLabelsByTarget.set(target, list);
      }
      const latestLiveDecisionStmt = connection.getDb().prepare(`
        SELECT decision_id, rule_lineage_id, artifact_id, activation_id, decided_at
        FROM policy_decisions
        WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ? AND mode = 'live' AND decided_at <= ?
        ORDER BY decided_at DESC, rowid DESC
        LIMIT 1
      `);
      let cachedToolSemantics: ReturnType<typeof resolveWorkspaceHostToolSemantics> | undefined;
      const getSharedRegistry = (): ToolSemanticRegistry | undefined => {
        cachedToolSemantics ??= resolveWorkspaceHostToolSemantics(this.workspaceDir);
        return cachedToolSemantics.ok ? cachedToolSemantics.registry : undefined;
      };
      const sessionRecordsCache = new Map<string, { ok: true; records: readonly ModeStoreRecord[] } | { ok: false; error: unknown }>();
      const readSessionRecords = (
        hostKind: string,
        projectWorkspacePath: string,
        hostSessionId: string,
      ): { ok: true; records: readonly ModeStoreRecord[] } | { ok: false; error: unknown } => {
        const key = `${hostKind}\0${projectWorkspacePath}\0${hostSessionId}`;
        const cached = sessionRecordsCache.get(key);
        if (cached !== undefined) return cached;
        try {
          const result = { ok: true as const, records: declarationStore.listForSession(hostKind, projectWorkspacePath, hostSessionId) };
          sessionRecordsCache.set(key, result);
          return result;
        } catch (error: unknown) {
          const result = { ok: false as const, error };
          sessionRecordsCache.set(key, result);
          return result;
        }
      };
      const consistencyByTargetId = new Map<string, DecisionConsistencyResult>();
      const sessions = mergedSessions.map((seed) => {
        let declarations: RulePolicyDeclarationView[] = [];
        const readResult = readSessionRecords(seed.hostKind, seed.projectWorkspacePath, seed.hostSessionId);
        if (!readResult.ok) {
          const { error } = readResult;
          unavailable.push({ area: 'declarations', reason: error instanceof Error ? error.message : String(error), nextAction: 'Inspect mode declaration storage; judgments remain available.' });
        } else {
          const { records } = readResult;
          declarations = records.map((record, index): RulePolicyDeclarationView => {
            const targetId = `${record.hostKind}:${record.projectWorkspacePath}:${record.hostSessionId}:${record.revision}`;
            const qualityLabels = qualityLabelsByTarget.get(targetId) ?? [];
            if (record.recordKind !== 'declaration') {
              return {
                recordKind: record.recordKind,
                revision: record.revision,
                recordedAt: record.recordedAt,
                content: record.waiver,
                crossCheck: null,
                qualityLabels,
                missedBlockTarget: null,
                hasAssociatedRule: false,
              };
            }
            const nextDeclarationRecordedAt = RulePolicyConsoleModel.findNextDeclarationRecordedAt(records, index);
            const matchedDecision = RulePolicyConsoleModel.readLatestLiveDecisionBeforeDeclaration({
              latestLiveDecisionStmt,
              hostKind: seed.hostKind,
              projectWorkspacePath: seed.projectWorkspacePath,
              hostSessionId: seed.hostSessionId,
              recordedAt: record.recordedAt,
            });
            const associatedRuleLineageId = matchedDecision?.rule_lineage_id;
            const associatedRuleExemptPrefixes = resolveAssociatedRuleExemptPrefixes(connection, record);
            const consistency = RulePolicyConsoleModel.evaluateDeclarationConsistencyForRecord({
              workspaceDir: this.workspaceDir,
              connection,
              record,
              nextDeclarationRecordedAt,
              associatedRuleExemptPrefixes,
              registry: getSharedRegistry(),
              now,
            });
            consistencyByTargetId.set(targetId, consistency);
            if (consistency.status === 'trajectory_unavailable') {
              pushUnavailableOnce(unavailable, {
                area: `trajectory (${seed.hostKind}:${seed.hostSessionId})`,
                reason: consistency.unavailableReason ?? 'trajectory_unavailable',
                nextAction: 'Inspect trajectory.db for this workspace; consistency is reported as trajectory_unavailable.',
              });
            }
            const mismatchLookup = RulePolicyConsoleModel.resolveMismatchToolCallIdForDeclaration({
              workspaceDir: this.workspaceDir,
              consistency,
              record,
              nextDeclarationRecordedAt,
            });
            if (mismatchLookup.unavailableReason !== undefined) {
              pushUnavailableOnce(unavailable, {
                area: `trajectory (${seed.hostKind}:${seed.hostSessionId})`,
                reason: mismatchLookup.unavailableReason,
                nextAction: 'Inspect trajectory.db for this workspace; missed-block tool call ID could not be resolved.',
              });
            }
            const mismatchToolCallId = mismatchLookup.toolCallId;
            const applicableForMismatch = mismatchLookup.nativeToolCallId === undefined
              ? null
              : resolveApplicableRuleForAction({
                  governanceDb: connection,
                  hostKind: record.hostKind,
                  projectWorkspacePath: record.projectWorkspacePath,
                  hostSessionId: record.hostSessionId,
                  toolCallId: mismatchLookup.nativeToolCallId,
                });
            const missedBlockTarget: RulePolicyMissedBlockTarget | null =
              mismatchToolCallId !== undefined && applicableForMismatch !== null
                ? {
                    ruleLineageId: applicableForMismatch.ruleLineageId,
                    artifactId: applicableForMismatch.artifactId,
                    activationId: applicableForMismatch.activationId,
                    decisionId: applicableForMismatch.decisionId,
                    toolCallId: mismatchToolCallId,
                  }
                : null;
            const associatedActivationId = associatedRuleLineageId === undefined
              ? undefined
              : (activationIdByLineage.get(associatedRuleLineageId) ?? matchedDecision?.activation_id);
            const principleCrossCheck = record.crossCheck?.principles ?? null;
            const resolvedPrinciples = RulePolicyConsoleModel.resolvePrincipleRefs(
              record.declaration.decisionBasis,
              principleCrossCheck,
              principleLookup,
            );
            return {
              recordKind: record.recordKind,
              revision: record.revision,
              recordedAt: record.recordedAt,
              content: record.declaration,
              crossCheck: record.crossCheck,
              qualityLabels,
              decisionBasis: record.declaration.decisionBasis,
              principleCrossCheck,
              resolvedPrinciples,
              consistency,
              ...(mismatchToolCallId === undefined ? {} : { mismatchToolCallId }),
              missedBlockTarget,
              ...(consistency.registration === undefined ? {} : { registration: consistency.registration }),
              ...(consistency.choiceEvidence === undefined ? {} : { choiceEvidence: consistency.choiceEvidence }),
              ...(consistency.windowTruncated === undefined ? {} : { windowTruncated: consistency.windowTruncated }),
              hasAssociatedRule: associatedRuleLineageId !== undefined,
              ...(associatedRuleLineageId === undefined ? {} : { associatedRuleLineageId }),
              ...(matchedDecision === undefined ? {} : {
                associatedDecisionId: matchedDecision.decision_id,
                associatedArtifactId: matchedDecision.artifact_id,
              }),
              ...(associatedActivationId === undefined ? {} : { associatedActivationId }),
            };
          });
        }
        return {
          hostKind: seed.hostKind,
          projectWorkspacePath: seed.projectWorkspacePath,
          hostSessionId: seed.hostSessionId,
          lastAt: seed.lastAt,
          decisionCount: seed.decisionCount,
          blockedCount: seed.blockedCount,
          turnEndBlockVerdicts: seed.turnEndBlockVerdicts,
          declarations,
        };
      });
      const decisionBasisSummary = RulePolicyConsoleModel.computeDecisionBasisSummary({
        workspaceDir: this.workspaceDir,
        connection,
        readSessionRecords,
        getSharedRegistry,
        consistencyByTargetId,
        lookup: principleLookup,
        now,
        unavailable,
      });
      let factRequests: readonly RulePolicyFactRequestView[] = [];
      try {
        factRequests = new SqliteFactRequestStore(connection).listFactRequests({ limit: 100 }).map((request) => ({
          requestId: request.requestId,
          observe: request.observe,
          why: request.why,
          possibleSource: request.possibleSource,
          principleIds: request.principleIds,
          requestCount: request.requestCount,
          status: request.status,
          createdAt: request.createdAt,
          updatedAt: request.updatedAt,
        }));
      } catch (error: unknown) {
        unavailable.push({ area: 'fact requests', reason: error instanceof Error ? error.message : String(error), nextAction: 'Inspect fact request storage; rule evidence remains available.' });
      }
      let challengers: readonly unknown[] = [];
      try {
        // Each challenger carries what the server would accept on approval, read from its own artifact.
        challengers = readPolicyChallengerStatuses(this.workspaceDir).map((status: unknown) => {
          if (!isRecord(status) || typeof status.artifactId !== 'string') return status;
          const enforcementOptions = RulePolicyConsoleModel.artifactEnforcementOptions(connection, status.artifactId, workspaceHost);
          return enforcementOptions === undefined ? status : { ...status, enforcementOptions };
        });
      } catch (error: unknown) { unavailable.push({ area: 'challengers', reason: error instanceof Error ? error.message : String(error), nextAction: 'Inspect challenger activation state; live rules remain available.' }); }
      return { generatedAt: now.toISOString(), strictness, lineages, challengers, recentJudgments, sessions, factRequests, decisionBasisSummary, unavailable };
    } finally { connection.close(); }
  }

  /** Card title and summary for one active policy, from its stored artifact; `ok: false` when the artifact cannot be rendered. */
  private static cardFor(
    connection: SqliteConnection,
    policy: ReturnType<typeof loadActivePolicies>['active'][number],
    locale: 'zh-CN' | 'en',
  ): { ok: true; title: string; summary: string; constraint: PolicyEnforcementConstraint | null } | { ok: false; reason: string } {
    let row: unknown;
    try {
      row = connection.getDb().prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(policy.artifactId);
    } catch (error: unknown) {
      return { ok: false, reason: `policy_artifact_invalid: artifact could not be read (${errorText(error)})` };
    }
    if (!isRecord(row) || typeof row.content_json !== 'string') {
      return { ok: false, reason: 'policy_artifact_invalid: artifact content is missing' };
    }
    let content: unknown;
    try {
      content = JSON.parse(row.content_json);
    } catch (error: unknown) {
      return { ok: false, reason: `policy_artifact_invalid: artifact content is not valid JSON (${errorText(error)})` };
    }
    const validated = validateRulePolicyArtifactContent(content);
    if (!validated.ok) {
      return { ok: false, reason: boundedText(`policy_artifact_invalid: ${validated.errors.slice(0, 3).join('; ')}`) };
    }
    const card = renderRulePolicyCard(validated.content.rulePolicy, policy.enforcement, rulePolicyCardHostFromArtifact(validated.content), locale);
    return { ok: true, title: card.title, summary: card.summary, constraint: policyEnforcementConstraintOf(validated.content) };
  }

  private static noticeHostLabel(workspaceDir: string): string | null {
    const loaded = loadHostToolDeclarations(workspaceDir);
    if (!loaded.ok) return null;
    const kinds = [...new Set(loaded.declarations.map((declaration) => declaration.hostKind))].sort();
    return kinds.length > 0 ? kinds.join(',') : null;
  }

  private static approvedAtFor(connection: SqliteConnection, activationId: string): string | null {
    try {
      const row: unknown = connection.getDb().prepare(`
        SELECT decided_at FROM activation_decisions
        WHERE subject_kind = 'activation' AND activation_id = ?
          AND decision IN ('promote_live', 'continue_observing', 'recover_to_shadow')
          AND principal_kind = 'configured_owner'
        ORDER BY decided_at DESC, rowid DESC LIMIT 1
      `).get(activationId);
      return isRecord(row) && typeof row.decided_at === 'string' && row.decided_at.length > 0 ? row.decided_at : null;
    } catch {
      return null;
    }
  }

  /** First runtime-verified live block for this activation. Shadow trials are not read here. */
  private static firstLiveBlock(connection: SqliteConnection, activationId: string): { ok: true; evidenceId: string | null } | { ok: false } {
    try {
      const present = connection.getDb().prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'intervention_evidence_records'",
      ).get();
      if (present === undefined) return { ok: true, evidenceId: null };
      const rows: unknown[] = connection.getDb().prepare(`
        SELECT evidence_id, payload_json FROM intervention_evidence_records
        WHERE activation_id = ? AND record_kind = 'application'
        ORDER BY recorded_at ASC, evidence_id ASC
      `).all(activationId);
      for (const row of rows) {
        if (!isRecord(row) || typeof row.evidence_id !== 'string' || typeof row.payload_json !== 'string') continue;
        let payload: unknown;
        try { payload = JSON.parse(row.payload_json); } catch { continue; }
        if (isRecord(payload) && payload.proofMethod === 'runtime_verified' && payload.action === 'tool_blocked') {
          return { ok: true, evidenceId: row.evidence_id };
        }
      }
      return { ok: true, evidenceId: null };
    } catch {
      return { ok: false };
    }
  }

  private static lastPolicyDecisionAt(connection: SqliteConnection): { ok: true; decidedAt: string | null } | { ok: false } {
    try {
      const present = connection.getDb().prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'policy_decisions'",
      ).get();
      if (present === undefined) return { ok: true, decidedAt: null };
      const row: unknown = connection.getDb().prepare('SELECT MAX(decided_at) AS decided_at FROM policy_decisions').get();
      return { ok: true, decidedAt: isRecord(row) && typeof row.decided_at === 'string' && row.decided_at.length > 0 ? row.decided_at : null };
    } catch {
      return { ok: false };
    }
  }

  /**
   * True only when the refused activation is provably a live or shadow rule.
   * Loader faults carry no mode, so read `activations.action`; a challenger is not an
   * activity entry, and an unreadable or unrecognized action is unknown, never "not running".
   */
  private static loaderFaultIsNotRunning(connection: SqliteConnection, activationId: string): boolean {
    try {
      const row: unknown = connection.getDb().prepare('SELECT action FROM activations WHERE activation_id = ?').get(activationId);
      const mode = isRecord(row) ? policyModeOfAction(row.action) : null;
      return mode === 'live' || mode === 'shadow';
    } catch {
      return false;
    }
  }

  private static runningStateFor(connection: SqliteConnection, activationId: string, artifactId: string): RuleActivityEntry['runningState'] {
    try {
      const evaluated = evaluateRuleActivation(connection.getDb(), activationId, artifactId);
      return evaluated.evaluable ? { state: 'running' } : { state: 'not_running', reason: boundedText(evaluated.reason) };
    } catch (error: unknown) {
      return { state: 'unknown', reason: errorText(error) };
    }
  }

  private static activityFor(
    connection: SqliteConnection,
    policy: ReturnType<typeof loadActivePolicies>['active'][number],
    options: {
      readonly mode: 'live' | 'shadow';
      readonly operations?: Set<string>;
      readonly locale: 'zh-CN' | 'en';
      readonly now: Date;
      readonly constraint: PolicyEnforcementConstraint | null;
      readonly workspaceHost: PolicyEnforcementHost | null;
    },
  ): RuleActivityEntry['activity'] {
    const { mode, locale, now, constraint, workspaceHost } = options;
    try {
      const since = new Date(now.getTime() - ACTIVITY_WINDOW_DAYS * 24 * 60 * 60 * 1000);
      const ledger = new SqliteDecisionLedgerStore(connection);
      const rows = ledger.listDecisionsForRuleVersionInWindow(policy.ruleId, mode, since)
        .filter(row => row.activationId === policy.activationId && row.artifactId === policy.artifactId
          && row.ruleLineageId === policy.ruleLineageId && Date.parse(row.decidedAt) <= now.getTime());
      const checkedCount = ledger.countApplicableJudgements(policy.ruleId, mode, { since, until: now });
      // null = retention pruning removed rows inside the window; a count would be a truncated subset.
      if (checkedCount === null) return { status: 'unavailable', reason: 'policy_metrics_history_incomplete' };
      const decisions = rows.map((row): RuleActivityDecisionInput => ({
        decidedAt: row.decidedAt,
        conclusion: row.conclusion,
        advisoryDelivered: row.advisoryDelivered,
        missingActs: row.missing.acts,
        facts: row.facts,
        exprResult: row.exprResult,
        notes: row.trace.notes,
      }));
      const digest = summarizeRuleActivity({ decisions, since, now, locale });
      const impact = RulePolicyConsoleModel.impactFor(policy, rows, { since, now, constraint, workspaceHost, digest });
      if (options.operations) for (const row of rows) {
        options.operations.add(JSON.stringify([row.hostKind, row.projectWorkspacePath, row.hostSessionId,
          row.trace.notes.includes('evaluation_point:turn_end'), row.toolCallId]));
      }
      return {
        status: 'ok',
        checkedCount: rows.length,
        digest,
        impact,
      };
    } catch (error: unknown) {
      return { status: 'unavailable', reason: errorText(error) };
    }
  }

  /**
   * Why the configured level cannot act as configured, judged by the same check that refuses an
   * Owner decision (the workspace's proven channels first, the artifact's snapshot otherwise).
   * An unreadable rule leaves the evaluation point unknown, which is never reported as "fine".
   */
  private static restrictionOf(
    configuredStart: PolicyEnforcement['start'],
    constraint: PolicyEnforcementConstraint | null,
    workspaceHost: PolicyEnforcementHost | null,
  ): RuleActivityImpact['restriction'] {
    if (constraint === null) {
      return { reason: 'policy_artifact_unreadable', message: 'The rule artifact carries no readable policy, so where this rule is judged is unknown.', allowedStarts: [] };
    }
    const result = checkPolicyEnforcementCompatibility(configuredStart, constraint.appliesTo, workspaceHost ?? constraint.host);
    return result.ok ? null : { reason: result.reason, message: result.message, allowedStarts: result.allowedStarts };
  }

  /** What the rule's verdicts prove about its effect. Only rows inside the same window as the digest are counted. */
  private static impactFor(
    policy: ReturnType<typeof loadActivePolicies>['active'][number],
    rows: ReturnType<SqliteDecisionLedgerStore['listDecisionsForRuleVersionInWindow']>,
    options: {
      readonly digest: RuleActivityDigest;
      readonly since: Date;
      readonly now: Date;
      readonly constraint: PolicyEnforcementConstraint | null;
      readonly workspaceHost: PolicyEnforcementHost | null;
    },
  ): RuleActivityImpact {
    const sinceMs = options.since.getTime();
    const nowMs = options.now.getTime();
    const inWindow = rows.filter((row) => {
      const time = Date.parse(row.decidedAt);
      return !Number.isNaN(time) && time >= sinceMs && time <= nowMs;
    });
    const noteLists = inWindow.map((row) => row.trace.notes);
    const turnEndRows = noteLists.filter((notes) => notes.includes('evaluation_point:turn_end')).length;
    const point = options.constraint?.evaluationPoint ?? 'unknown';
    // What one verdict is about is read from the rows; the rule's evaluation point stands in only while there are none.
    const unit: RuleActivityImpact['unit'] = inWindow.length === 0
      ? (point === 'turn_end' ? 'turn' : point === 'tool_call' ? 'call' : 'unknown')
      : turnEndRows === inWindow.length ? 'turn' : turnEndRows === 0 ? 'call' : 'unknown';
    const configuredStart = policy.enforcement.start;
    const restriction = RulePolicyConsoleModel.restrictionOf(configuredStart, options.constraint, options.workspaceHost);
    // A `block` verdict, or a triggered verdict whose configured block the runtime could not act on.
    const blockDecisions = inWindow.filter((row, index) => row.conclusion === 'block'
      || (row.conclusion === 'observe' && row.exprResult === 'true' && (noteLists[index] ?? []).includes('enforcement_incompatible:block'))).length;
    // An attempt whose outcome nobody recorded is still an attempt: its slot was taken.
    const pushbackAttempts = inWindow.filter((row, index) => row.mode === 'live'
      && (noteLists[index] ?? []).some((note) => note === 'pushback_sent' || note === 'pushback_send_unverified' || note.startsWith('pushback_failed:'))).length;
    return {
      hosts: [...new Set(inWindow.map((row) => row.hostKind))].sort(),
      evaluationPoint: point,
      configuredStart,
      effectiveAction: restriction === null ? configuredStart : null,
      restriction,
      unit,
      evaluated: inWindow.length,
      notTriggered: options.digest.counts.not_triggered,
      undecidable: options.digest.counts.undecidable,
      blockDecisions,
      ...(unit === 'turn' ? { confirmedBlocks: 0 as const } : {}),
      ...(unit === 'call' ? { hostBlockConfirmation: 'unavailable' as const } : {}),
      pushbackAttempts,
      behaviorChange: 'unknown',
      nextAction: restriction === null ? null : 'review_enforcement',
    };
  }

  /** Per host, over the entries whose verdicts could be read. */
  private static hostSummaries(entries: readonly RuleActivityEntry[]): readonly RuleActivityHostSummary[] {
    const byHost = new Map<string, { hostKind: string; ruleCount: number; restrictedCount: number }>();
    for (const entry of entries) {
      if (entry.activity.status !== 'ok') continue;
      for (const hostKind of entry.activity.impact.hosts) {
        const summary = byHost.get(hostKind) ?? { hostKind, ruleCount: 0, restrictedCount: 0 };
        summary.ruleCount += 1;
        if (entry.mode === 'live' && entry.activity.impact.restriction !== null) summary.restrictedCount += 1;
        byHost.set(hostKind, summary);
      }
    }
    return [...byHost.values()].sort((left, right) => left.hostKind.localeCompare(right.hostKind));
  }

  /**
   * Read-only per-rule activity for the Owner: live and shadow rules (challengers
   * excluded) with plain-language card text, whether the rule is running, what its
   * verdicts prove about its effect, and the last 7 days of decisions. Never writes.
   * An unreadable ledger is reported as `unavailable`, never as zero counts.
   */
  getActivationEvents(activationId: string, unknownOnly: boolean, page: number): {
    activationId: string; mode: string; page: number; unknownOnly: boolean; more: boolean;
    items: { eventId: string; host: string; at: string; category: string; reason: string | null }[];
  } | null {
    const connection = this.connection(true);
    try {
      const policies = loadActivePolicies(connection).active.filter(p => p.activationId === activationId);
      const [policy] = policies;
      if (policies.length !== 1 || !policy || policy.mode === 'challenger') return null;
      const now = new Date();
      const since = new Date(now.getTime() - ACTIVITY_WINDOW_DAYS * 86_400_000);
      const ledger = new SqliteDecisionLedgerStore(connection);
      const rows = ledger.listActivationEvents({ ...policy, since, until: now, unknownOnly, page });
      const items = rows.slice(0, 20).map(row => {
        const digest = summarizeRuleActivity({ since, now, locale: 'en', decisions: [{
          decidedAt: row.decidedAt, conclusion: row.conclusion, advisoryDelivered: row.advisoryDelivered,
          missingActs: row.missing.acts, facts: row.facts, exprResult: row.exprResult, notes: row.trace.notes,
        }] });
        const category = digest.moments[0]?.category;
        if (!category) throw new Error('event_category_missing');
        const reason = row.trace.unknownFacts.map(fact => isRecord(fact) ? fact.reason : undefined)
          .find(value => typeof value === 'string' && ['command_dynamic_unresolved', 'command_unparsed', 'host_did_not_provide', 'parse_failed'].includes(value));
        return { eventId: createHash('sha256').update(row.decisionId).digest('hex'), host: row.hostKind,
          at: row.decidedAt, category, reason: typeof reason === 'string' ? reason : null };
      });
      return { activationId, mode: policy.mode, page, unknownOnly, items, more: rows.length > 20 };
    } finally { connection.close(); }
  }

  getActivitySummary(): RuleActivitySummary {
    return this.readActivity(false);
  }

  getAttention() {
    return { attention: this.readActivity(true).attention };
  }

  private readActivity(attentionOnly: boolean): RuleActivitySummary {
    const now = new Date();
    const generatedAt = now.toISOString();
    const windowSince = new Date(now.getTime() - ACTIVITY_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const unavailable: RuleActivityUnavailableItem[] = [];
    if (!fs.existsSync(path.join(this.workspaceDir, '.pd', 'state.db'))) {
      unavailable.push({ area: 'policy activations', reason: 'state.db missing', nextAction: 'Initialize or repair this PD workspace before interpreting rule-policy evidence.' });
      return { generatedAt, windowDays: ACTIVITY_WINDOW_DAYS, windowSince, entries: [], hosts: [], coverage: { shownRules: 0, missingRules: 0 }, unavailable };
    }
    const language = getPrinciplesOutputLanguage(this.workspaceDir);
    const locale = language.ok ? language.outputLanguage : 'zh-CN';
    const connection = this.connection(true);
    try {
      const { active, faults } = loadActivePolicies(connection);
      for (const fault of faults) {
        const item: RuleActivityUnavailableItem = { area: 'policies', reason: boundedText(fault.reason), nextAction: boundedText(fault.nextAction) };
        unavailable.push(RulePolicyConsoleModel.loaderFaultIsNotRunning(connection, fault.activationId)
          ? { ...item, activationId: fault.activationId, notRunning: true }
          : item);
      }
      const resolution = resolvePolicyEnforcementHost(this.workspaceDir);
      if (!resolution.ok) unavailable.push({ area: 'host', reason: boundedText(resolution.reason), nextAction: boundedText(resolution.nextAction) });
      const workspaceHost = resolution.ok ? resolution.host : null;
      const entries: RuleActivityEntry[] = [];
      const operations = new Set<string>();
      const hash = (value: string) => createHash('sha256').update(value).digest('hex');
      const items: NonNullable<RuleActivitySummary['attention']>['items'] = [];
      let complete = workspaceHost !== null && this.configuredOwner() !== null;
      for (const policy of active) {
        if (policy.mode !== 'live' && policy.mode !== 'shadow') continue;
        const card = RulePolicyConsoleModel.cardFor(connection, policy, locale);
        if (!card.ok) {
          unavailable.push({ area: `rule ${policy.ruleId}`, reason: card.reason, nextAction: ACTIVATION_PAGE_NEXT_ACTION });
          continue;
        }
        const runningState = RulePolicyConsoleModel.runningStateFor(connection, policy.activationId, policy.artifactId);
        if (!card.constraint || runningState.state === 'unknown') complete = false;
        const approvedAt = RulePolicyConsoleModel.approvedAtFor(connection, policy.activationId);
        const noticeBase = {
          activationId: policy.activationId,
          title: Array.from(card.title).slice(0, 160).join(''),
          approvedAt,
          host: RulePolicyConsoleModel.noticeHostLabel(this.workspaceDir),
        };
        if (policy.mode === 'live' && runningState.state === 'running' && workspaceHost && card.constraint) {
          const restriction = RulePolicyConsoleModel.restrictionOf(policy.enforcement.start, card.constraint, workspaceHost);
          if (restriction) items.push({
            ...noticeBase, kind: 'restricted',
            eventId: hash(JSON.stringify([policy.activationId, policy.enforcement.start, restriction.reason])),
          });
        }
        if (policy.mode === 'live') {
          const firstBlock = RulePolicyConsoleModel.firstLiveBlock(connection, policy.activationId);
          if (!firstBlock.ok) complete = false;
          else if (firstBlock.evidenceId !== null) items.push({
            ...noticeBase, kind: 'blocked',
            eventId: hash(JSON.stringify([policy.activationId, 'blocked', firstBlock.evidenceId])),
          });
        }
        // Companion polls configuration and control state only. No trajectory or decision scans.
        if (attentionOnly) continue;
        entries.push({
          activationId: policy.activationId,
          ruleId: policy.ruleId,
          ruleLineageId: policy.ruleLineageId,
          mode: policy.mode,
          title: card.title,
          summary: card.summary,
          enforcement: policy.enforcement,
          runningState,
          activity: !resolution.ok ? { status: 'unavailable', reason: 'host_declaration_invalid' } : RulePolicyConsoleModel.activityFor(connection, policy, { mode: policy.mode, locale, now, constraint: card.constraint, workspaceHost,
            ...(runningState.state === 'running' ? { operations } : {}) }),
        });
      }
      const degraded = readDegradedEnforcement(this.workspaceDir);
      if (degraded.state === 'unknown') complete = false;
      if (degraded.state === 'degraded' && typeof degraded.lastSeenAt === 'string') {
        const lastDecision = RulePolicyConsoleModel.lastPolicyDecisionAt(connection);
        if (!lastDecision.ok) complete = false;
        else if (lastDecision.decidedAt === null || degraded.lastSeenAt > lastDecision.decidedAt) {
          items.push({
            activationId: 'workspace',
            kind: 'degraded',
            eventId: hash(JSON.stringify(['degraded', degraded.lastSeenAt, degraded.reason ?? ''])),
            title: '规则评估持续失败',
            approvedAt: degraded.lastSeenAt,
            host: RulePolicyConsoleModel.noticeHostLabel(this.workspaceDir),
          });
        }
      }
      items.sort((a, b) => a.eventId.localeCompare(b.eventId));
      if (unavailable.length > 0) complete = false;
      return {
        ...(complete ? { attention: { workspaceKey: ruleAttentionWorkspaceKey(this.workspaceDir), cursor: hash(JSON.stringify(items)), items } } : {}),
        operationCount: operations.size,
        generatedAt,
        windowDays: ACTIVITY_WINDOW_DAYS,
        windowSince,
        entries,
        hosts: RulePolicyConsoleModel.hostSummaries(entries),
        coverage: { shownRules: entries.length, missingRules: unavailable.length },
        unavailable,
      };
    } finally { connection.close(); }
  }

  labelDecision(input: { decisionId: string; label: string; note?: string }): MutationResult {
    const auth = this.requireOwner(); if (auth !== null) return auth;
    const actor = this.configuredOwner(); if (actor === null) return fail(403, 'owner_authentication_required', 'Register the Owner identity in the Console.');
    if (!['correct_block', 'false_positive'].includes(input.label)) return fail(400, 'label_invalid', 'A decision judgment can be labeled correct_block or false_positive.');
    const connection = this.connection(false);
    try {
      const ledger = new SqliteDecisionLedgerStore(connection);
      const decision = ledger.getDecision(input.decisionId);
      if (decision === null) return fail(404, 'decision_not_found', 'Label a decision still present in the 7-day decision ledger.');
      if (decision.mode !== 'live') return fail(409, 'decision_not_live', 'Only live judgments can be labeled as correct or mistaken blocks; challenger observations are comparison evidence, not live behavior.');
      if (!SqliteDecisionLedgerStore.isBlockLabelEligible(decision)) {
        return fail(409, 'decision_not_block_verdict', 'Choose a live tool-call block verdict for this feedback.');
      }
      const now = new Date();
      const spec = buildPolicyLabelCase({ label: input.label, facts: decision.facts, target: { kind: 'decision', decisionId: decision.decisionId } });
      if (spec === null) return fail(400, 'label_case_invalid', 'The decision facts cannot form a permanent label case.');
      const written = connection.getDb().transaction(() => {
        const label = ledger.addLabel({
          ruleLineageId: decision.ruleLineageId, targetKind: 'decision', targetId: decision.decisionId,
          label: input.label as 'correct_block' | 'false_positive', ...(input.note === undefined ? {} : { note: input.note }),
          actorKind: 'owner', ownerId: actor.principal.kind === 'configured_owner' ? actor.principal.ownerId : '',
        }, now);
        const labelCase = ledger.addLabelCase({ ruleLineageId: decision.ruleLineageId, labelId: label.labelId, facts: spec.facts, expect: spec.expect, description: spec.description }, now);
        return { label, labelCase };
      }).immediate();
      return { ok: true, labelId: written.label.labelId, caseId: written.labelCase.caseId, expect: written.labelCase.expect };
    } catch { return fail(500, 'label_write_failed', 'No partial label should be assumed. Inspect state.db integrity, then retry from a fresh overview.'); }
    finally { connection.close(); }
  }

  labelMissed(input: { sessionId: string; toolCallId: number; artifactId: string; note?: string }): MutationResult {
    const auth = this.requireOwner(); if (auth !== null) return auth;
    const actor = this.configuredOwner(); if (actor === null) return fail(403, 'owner_authentication_required', 'Register the Owner identity in the Console.');
    const connection = this.connection(false);
    try {
      const artifactRow: unknown = connection.getDb().prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(input.artifactId);
      if (!isRecord(artifactRow) || typeof artifactRow.content_json !== 'string') return fail(404, 'artifact_not_found', 'Choose a rule artifact present in this workspace.');
      let content: unknown;
      try { content = JSON.parse(artifactRow.content_json); }
      catch { return fail(400, 'artifact_content_invalid', 'The artifact content is not valid JSON; inspect it before labeling.'); }
      const meta = isRecord(content) && isRecord(content.meta) ? content.meta : null;
      const ruleLineageId = meta !== null && typeof meta.ruleLineageId === 'string' ? meta.ruleLineageId : null;
      if (!isRecord(content) || ruleLineageId === null) return fail(400, 'artifact_lineage_missing', 'Only generated RulePolicyV2 artifacts can own session labels.');
      const policyValidated = validateRulePolicyV2(content.rulePolicy);
      if (!policyValidated.ok) return fail(400, 'policy_artifact_invalid', 'Inspect the artifact rulePolicy before labeling misses.');
      const semantics = resolveWorkspaceHostToolSemantics(this.workspaceDir);
      if (!semantics.ok) return fail(409, 'tool_semantics_unavailable', semantics.reason);
      const rows = readPolicyReplayTrajectoryRows(this.workspaceDir, {});
      const target = rows.rows.find((row) => row.id === input.toolCallId);
      if (target === undefined || target.sessionId !== input.sessionId) return fail(404, 'tool_call_not_found', 'Pass the trajectory row id of a call inside the session being labeled.');
      const ambiguousSession = rows.rows.some((row) => row.sessionId === input.sessionId && (row.projectDir !== target.projectDir || row.hostKind !== target.hostKind));
      if (ambiguousSession) return fail(409, 'tool_call_not_in_session', 'That session id is used across multiple hosts or workspaces; use the Console session scope that owns the call.');
      if (target.hostKind !== 'openclaw' && target.hostKind !== 'codex' && target.hostKind !== 'workbuddy') {
        return fail(409, 'unsupported_host_kind', `Host kind '${target.hostKind}' is not supported for missed-block labeling.`);
      }
      // The API receives a local row ID for exact evidence reconstruction.
      // Rule judgments instead carry the host's native physical call ID.
      const toolCallKey = target.toolUseId;
      if (toolCallKey === undefined || toolCallKey.trim().length === 0) {
        return fail(409, 'native_tool_call_id_missing', 'The original host call ID is unavailable; this action cannot be safely labeled against a specific live rule.');
      }
      const applicable = resolveApplicableRuleForAction({
        governanceDb: connection,
        hostKind: target.hostKind,
        projectWorkspacePath: target.projectDir,
        hostSessionId: target.sessionId,
        toolCallId: toolCallKey,
      });
      if (applicable === null) {
        const candidateRows: unknown = connection.getDb().prepare(`
          SELECT 1 FROM policy_decisions
          WHERE host_kind = ? AND project_workspace_path = ? AND host_session_id = ? AND tool_call_id = ? AND mode = 'live'
          LIMIT 2
        `).all(target.hostKind, target.projectDir, target.sessionId, toolCallKey);
        const count = Array.isArray(candidateRows) ? candidateRows.length : 0;
        if (count > 1) {
          return fail(409, 'applicable_rule_ambiguous', 'Multiple live rule decisions match this action; missed-block labeling is rejected for ambiguous targets.');
        }
        return fail(409, 'applicable_rule_not_found', 'No live rule decision matches this action; only actions with an exact applicable rule decision can be labeled as missed.');
      }
      if (applicable.artifactId !== input.artifactId || applicable.ruleLineageId !== ruleLineageId) {
        return fail(409, 'applicable_rule_mismatch', 'The submitted rule artifact does not match the live rule decision for this action; refresh and try again.');
      }
      const reconstructed = reconstructPolicySourceCaseFromRows({
        rows: rows.rows, toolCallId: input.toolCallId, policy: policyValidated.policy,
        options: { toolSemantics: semantics.registry, neededFactIds: referencedFactIds(policyValidated.policy) },
      });
      if (reconstructed === null) return fail(400, 'tool_call_reconstruction_failed', 'The selected call cannot be reconstructed as policy facts.');
      const ledger = new SqliteDecisionLedgerStore(connection);
      const now = new Date();
      const spec = buildPolicyLabelCase({ label: 'missed', facts: reconstructed.facts, target: { kind: 'session', sessionId: input.sessionId, toolCallId: input.toolCallId } });
      if (spec === null) return fail(400, 'label_case_invalid', 'The reconstructed call cannot form a permanent label case.');
      const existingCase: unknown = connection.getDb().prepare(`
        SELECT 1 FROM policy_label_cases WHERE rule_lineage_id = ? AND description = ? LIMIT 1
      `).get(ruleLineageId, spec.description);
      if (existingCase !== undefined) {
        return fail(409, 'missed_label_duplicate', 'This action has already been labeled as missed for the matching rule lineage.');
      }
      const written = connection.getDb().transaction(() => {
        const duplicateInTx: unknown = connection.getDb().prepare(`
          SELECT 1 FROM policy_label_cases WHERE rule_lineage_id = ? AND description = ? LIMIT 1
        `).get(ruleLineageId, spec.description);
        if (duplicateInTx !== undefined) return null;
        const label = ledger.addLabel({
          ruleLineageId, targetKind: 'session', targetId: input.sessionId,
          label: 'missed', ...(input.note === undefined ? {} : { note: input.note }), actorKind: 'owner', ownerId: actor.principal.kind === 'configured_owner' ? actor.principal.ownerId : '',
        }, now);
        const labelCase = ledger.addLabelCase({ ruleLineageId, labelId: label.labelId, facts: spec.facts, expect: spec.expect, description: spec.description }, now);
        return { label, labelCase };
      }).immediate();
      if (written === null) {
        return fail(409, 'missed_label_duplicate', 'This action has already been labeled as missed for the matching rule lineage.');
      }
      return { ok: true, labelId: written.label.labelId, caseId: written.labelCase.caseId, expect: written.labelCase.expect };
    } catch { return fail(500, 'missed_label_write_failed', 'No partial label should be assumed. Inspect state.db and trajectory integrity, then retry from a fresh overview.'); }
    finally { connection.close(); }
  }

  private async promotionService(input: { evaluator: 'challenger' | 'rollback'; action: 'promote' | 'rollback'; activationId: string; reasonCode: string; actor: OwnerPromotionActor }): Promise<{ service: RuleCodeOwnerDecisionService; close: () => Promise<void> }> {
    const { evaluator, action, activationId, reasonCode, actor } = input;
    let manager: RuntimeStateManager | null = null;
    const flags = computeFlagsFromLoadResult(loadPdConfig(this.workspaceDir));
    const service = new RuleCodeOwnerDecisionService({
      ownerLiveDecisionEnabled: () => isFeatureEnabled(flags, 'rulecode_owner_live_decision'),
      safetyControlsEnabled: () => isFeatureEnabled(flags, 'rulecode_safety_controls'),
      evaluateReadiness: async (request) => evaluator === 'challenger'
        ? evaluatePolicyChallengerPromotionReadiness({ workspaceDir: this.workspaceDir, ownerIdentity: actor }, request)
        : evaluatePolicyRollbackPromotionReadiness({ workspaceDir: this.workspaceDir, ownerIdentity: actor }, request),
      commitPromotion: async (commit) => {
        manager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir: this.workspaceDir, readonly: false });
        await manager.initialize();
        const activeManager = manager;
        return authorizeGovernanceAction(
          path.join(this.workspaceDir, '.pd'),
          { action, activationId, actor: 'owner', reasonCode, outcome: 'authorized' },
          () => new SqliteActivationSafetyStore(activeManager.connection).commitPromotion(commit),
        );
      },
      newDecisionId: () => `decision-${randomUUID()}`,
      now: () => new Date().toISOString(),
    });
    return { service, close: async () => { if (manager !== null) await manager.close(); } };
  }

  async approveChallenger(input: { activationId: string; note: string; enforcement: unknown; reasonCode?: string }): Promise<MutationResult> {
    const auth = this.requireOwner(); if (auth !== null) return auth;
    const actor = this.configuredOwner(); if (actor === null) return fail(403, 'owner_authentication_required', 'Register the Owner identity in the Console.');
    const enforcement = validEnforcement(input.enforcement);
    if (!enforcement.ok) return fail(400, 'enforcement_invalid', 'Choose start, escalation and waiver quota explicitly.');
    try {
      const status = readPolicyChallengerStatuses(this.workspaceDir).find((item) => item.activationId === input.activationId);
      if (status === undefined) return fail(404, 'challenger_not_active', 'Only an active challenger trial can be approved.');
      const reasonCode = input.reasonCode ?? 'challenger_trial_completed';
      const { service, close } = await this.promotionService({ evaluator: 'challenger', action: 'promote', activationId: input.activationId, reasonCode, actor });
      try {
        const result: OwnerPromotionResult = await service.promote({
          activationId: input.activationId,
          expectedArtifactId: status.artifactId,
          expectedArtifactDigest: status.artifactDigest,
          expectedControlVersion: status.controlVersion,
          idempotencyKey: `console-rule-challenger-approve:${input.activationId}`,
          reasonCode,
          note: input.note,
          enforcement: enforcement.enforcement,
          confirmed: true,
          dryRun: false,
        }, actor);
        if (!result.ok) return promotionRefusal(result); if (result.decision !== 'promoted') return fail(500, 'promotion_not_committed', 'The confirmed Owner decision did not commit; inspect activation history before retrying.'); return { ok: true, decisionId: result.decisionId, promotedAt: result.promotedAt }

      } finally { await close(); }
    } catch { return fail(500, 'challenger_approve_failed', 'No partial promotion should be assumed. Refresh challenger status before retrying.'); }
  }

  async rejectChallenger(input: { activationId: string; reason: string; reasonCode?: string }): Promise<MutationResult> {
    const auth = this.requireOwner(); if (auth !== null) return auth;
    const actor = this.configuredOwner(); if (actor === null) return fail(403, 'owner_authentication_required', 'Register the Owner identity in the Console.');
    const connection = this.connection(false);
    try {
      const status = readPolicyChallengerStatuses(this.workspaceDir).find((item) => item.activationId === input.activationId);
      if (status === undefined) return fail(404, 'challenger_not_active', 'Only an active challenger trial can be rejected.');
      const decision: ActivationDecisionRecord = {
        decisionId: `decision-${randomUUID()}`,
        subject: { kind: 'activation', activationId: input.activationId, artifactId: status.artifactId, artifactDigest: status.artifactDigest },
        decision: 'reject_after_shadow', principal: actor.principal, authentication: actor.authentication,
        reasonCode: input.reasonCode ?? 'owner_rejected_challenger', note: input.reason, evidenceSnapshotId: null, decidedAt: new Date().toISOString(),
      };
      const committed = await authorizeGovernanceAction(
        path.join(this.workspaceDir, '.pd'),
        { action: 'reject', activationId: input.activationId, actor: 'owner', reasonCode: decision.reasonCode, outcome: 'authorized' },
        () => new SqliteActivationSafetyStore(connection).rejectPolicyChallenger(decision, `console-rule-challenger-reject:${input.activationId}`),
      );
      return { ok: true, decisionId: committed.decisionId, deactivatedAt: committed.deactivatedAt };
    } catch { return fail(500, 'challenger_reject_failed', 'No partial rejection should be assumed. Refresh challenger status before retrying.'); }
    finally { connection.close(); }
  }

  async rollback(input: { targetArtifactId: string; currentArtifactId: string; note: string; enforcement: unknown; reasonCode?: string }): Promise<MutationResult> {
    const auth = this.requireOwner(); if (auth !== null) return auth;
    const actor = this.configuredOwner(); if (actor === null) return fail(403, 'owner_authentication_required', 'Register the Owner identity in the Console.');
    const enforcement = validEnforcement(input.enforcement);
    if (!enforcement.ok) return fail(400, 'enforcement_invalid', 'Choose enforcement explicitly; rollback never silently reuses old values.');
    const readConnection = this.connection(true);
    try {
      const artifact = await new SqlitePIArtifactStore(readConnection).getArtifactById(input.targetArtifactId);
      if (artifact === null) return fail(404, 'rollback_target_invalid', 'Choose a retained, valid rule artifact.');
      let parsed: unknown;
      try { parsed = JSON.parse(artifact.contentJson); }
      catch { return fail(400, 'rollback_target_invalid', 'The target artifact content is not valid JSON.'); }
      const validated = validateRulePolicyArtifactContent(parsed);
      if (!validated.ok) return fail(400, 'rollback_target_invalid', 'The target artifact does not contain a valid RulePolicy artifact.');
      const { active } = loadActivePolicies(readConnection);
      const current = active.find((policy) => policy.mode === 'live' && policy.artifactId === input.currentArtifactId && policy.ruleLineageId === validated.content.ruleLineageId);
      if (current === undefined) return fail(409, 'current_live_mismatch', 'Refresh the version chain and choose the current live artifact.');
      // The unique current activation id (not just the artifact pair) is part of the key:
      // a ping-pong (v2→v1→v2→v1) must never replay the first v2→v1 decision as a success.
      const idempotencyKey = `console-rule-rollback:${input.targetArtifactId}:${current.activationId}`;
      const identity = policyRollbackActivationIdentity(validated.content.ruleId, input.targetArtifactId, idempotencyKey);
      const reasonCode = input.reasonCode ?? 'owner_rollback_to_approved_version';
      const { service, close } = await this.promotionService({ evaluator: 'rollback', action: 'rollback', activationId: identity.activationId, reasonCode, actor });
      try {
        const result = await service.promote({
          activationId: identity.activationId,
          expectedArtifactId: input.targetArtifactId,
          expectedArtifactDigest: computeArtifactDigest(artifact),
          expectedControlVersion: 1,
          idempotencyKey,
          reasonCode,
          note: input.note,
          enforcement: enforcement.enforcement,
          rollbackActivation: { currentActivationId: current.activationId, currentArtifactId: input.currentArtifactId, targetRef: identity.targetRef } satisfies PromotionRollbackActivationBinding,
          confirmed: true,
          dryRun: false,
        }, actor);
        if (!result.ok) return promotionRefusal(result); if (result.decision !== 'promoted') return fail(500, 'promotion_not_committed', 'The confirmed Owner decision did not commit; inspect activation history before retrying.'); return { ok: true, decisionId: result.decisionId, promotedAt: result.promotedAt }

      } finally { await close(); }
    } catch { return fail(500, 'rollback_failed', 'No partial rollback should be assumed. Refresh the version chain before retrying.'); }
    finally { readConnection.close(); }
  }

  updateStrictness(value: unknown): MutationResult {
    const auth = this.requireOwner(); if (auth !== null) return auth;
    if (value !== 'loose' && value !== 'medium' && value !== 'strict') return fail(400, 'strictness_invalid', 'Choose loose, medium or strict.');
    const written = updateWorkspaceStrictness(this.workspaceDir, value);
    if (!written.ok) return fail(written.statusCode, written.error, written.nextAction);
    const confirmed = this.strictness();
    if (confirmed.value !== value) return fail(500, 'confirm_read_failed', 'Inspect .pd/config.yaml; the strictness write could not be confirmed.');
    return { ok: true, strictness: confirmed };
  }
}
