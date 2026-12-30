/**
 * In-process judgement of active RulePolicyV2 rules for the RuleHost gate
 * (SPEC-PD-RULE-POLICY-001 Requirement 10.13, 10.14, 13.1, 13.2, 13.6; design.md §13).
 *
 * `production-rulehost-gate.ts` finds the policy candidates (digest, validation, catalog
 * version, Owner enforcement: `rule-policy-active.ts`) and hands them here with the call's
 * `RuleHostInput`. This module:
 *   1. loads the session's `modeState` and assembles the facts ONCE for all candidates;
 *   2. judges each candidate with core's `evaluatePolicy` and converts the verdict with the
 *      real message renderer (`createPolicyMessageRenderer`, never the minimal default);
 *   3. writes one Decision_Ledger row per applicable verdict and bumps the
 *      session counter of every applicable judgement. A failed write never changes a verdict
 *      (Requirement 13.6): it becomes a warning and an observation;
 *   4. reports observations, degradations and the live reminder text.
 *
 * Only `live` verdicts reach the gate's merge. `shadow` and `challenger` verdicts are written to
 * the ledger and returned for telemetry but never contribute a decision or advisory text.
 * Nothing here starts a child process or executes artifact-supplied code.
 */
import {
  SqliteConnection,
  type GovernanceHostKind,
  type RuleContextV2,
  type RuleHostInput,
  type RuleHostResult,
  type ToolSemanticRegistry,
} from '@principles/core/runtime';
import type { BashRiskLevel } from '@principles/core/runtime/internalization/bash-risk';
import type { CanonicalKind, ModeStateFact } from '@principles/core/runtime/internalization/rule-context-v2';
import {
  RULE_HOST_ADVISORY_MAX,
  createPolicyMessageRenderer,
  effectiveExemptPrefixes,
  evaluatePolicy,
  referencedFactIds,
  toRuleHostResult,
  type PdLocale,
  type PolicyEvaluation,
  type PolicyEvaluationRequest,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { recordDegradedEnforcement } from './degraded-enforcement-marker.js';
import { loadPdConfigForPlugin } from './pd-config.js';
import {
  assembleFacts,
  normalizedPathTargetKeys,
  type AssembledFacts,
  type CurrentActionFacts,
  type ReadSessionActivityRows,
} from './fact-assembler.js';
import { loadModeStateFact, resolveTrustedPdBinary, type TrustedPdBinary } from './mode-state-facts.js';
import { BUILTIN_EXEMPT_PREFIXES, defaultExemptPrefixes } from './rule-policy-host-defaults.js';
import { canonicalPolicyTargetPaths } from './rule-policy-paths-fs.js';
import type { ActivePolicy, PolicyMode } from './rule-policy-active.js';
import { unavailableSessionWriteTargets } from './session-write-targets.js';
import {
  BUILTIN_SPIRAL_BRAKE_ACTIVATION_ID,
  BUILTIN_SPIRAL_BRAKE_RULE_ID,
  evaluateSpiralRiskBrake,
} from './spiral-brake-evaluator.js';

type LedgerRecordInput = Parameters<SqliteDecisionLedgerStore['recordDecision']>[0];

const MAX_OBSERVATIONS = 16;
const MAX_REASON = 300;
const ADVISORY_SEPARATOR = '\n\n';

/** Why a judged rule counts as "applicable" is the negation of these `not_triggered` reasons. */
const NOT_APPLICABLE_REASONS: ReadonlySet<string> = new Set(['recovery_control', 'action_kind_not_applicable', 'no_targets', 'exempt']);

/** Unknown-fact reasons that mean "the data could not be had", as opposed to "nothing happened". */
const AVAILABILITY_FAILURE_PREFIXES: readonly string[] = [
  'host_did_not_provide',
  'session_activity_',
  'history_unavailable',
  'history_conversion_failed',
  'session_write_targets_failed',
  'mode_state_unavailable',
  'scan_limit_reached',
  'created_at_unparseable',
];

export interface PolicyReaderRequest {
  workspaceDir: string;
  sessionId: string;
  toolName: string;
}

export interface RulePolicyGateOptions {
  /** Language of the texts shown to the host agent; defaults to `zh-CN`. */
  locale?: PdLocale;
  /** The installed pd binary used in recovery hints and recognised as a recovery control. Defaults to `resolveTrustedPdBinary()`. */
  pdBinary?: TrustedPdBinary;
  /**
   * Per-call reader of the session's earlier tool calls, feeding the `session.*` facts. Absent
   * means those facts are unknown (`session_activity_read_failed`), never zero.
   */
  createSessionActivityReader?: (request: PolicyReaderRequest) => ReadSessionActivityRows;
  /**
   * Whether the host has a channel that hands a reminder to the model without blocking the call
   * (Requirement 12.5). Defaults to true. When false, a live rule that starts at `remind` is
   * judged as `observe` (it never reminds, never counts a reminder and never escalates) and each
   * judgement that would have reminded leaves a `policy_degraded` observation with its next action.
   */
  advisoryChannelAvailable?: boolean;
  now?: () => Date;
  /** Path key platform; defaults to `process.platform`. */
  platform?: string;
}

/** One bounded, host-neutral signal about a judgement that did not simply allow or enforce. */
export interface PolicyObservation {
  kind:
    | 'policy_unknown'
    | 'policy_target_unproven'
    | 'mode_self_assessment_mismatch'
    | 'policy_render_fault'
    | 'policy_ledger_write_failed'
    | 'policy_degraded';
  ruleId: string;
  activationId: string;
  mode: PolicyMode;
  reason: string;
  nextAction: string;
}

export interface PolicyRuleOutcome {
  active: ActivePolicy;
  evaluation: PolicyEvaluation;
  /** The verdict in host-contract form. Only `live` outcomes may join the gate's merge. */
  result: RuleHostResult;
}

export interface PolicyRuleError {
  active: ActivePolicy;
  reason: string;
}

export interface PolicyRun {
  outcomes: readonly PolicyRuleOutcome[];
  errors: readonly PolicyRuleError[];
  observations: readonly PolicyObservation[];
  /** Human-readable problems for the host logger, with their next action. */
  warnings: readonly { reason: string; nextAction: string }[];
  /** Reminder text of the LIVE policies that reminded, ordered by rule id; undefined when none. */
  advisory: string | undefined;
  /** Exactly the rules whose complete reminder text is represented in `advisory`. */
  advisoryRuleIds: readonly string[];
}

export interface PolicyEvaluationArgs {
  candidates: readonly ActivePolicy[];
  hostInput: RuleHostInput;
  context: RuleContextV2 | undefined;
  /** Read-only governance connection the gate already holds. */
  governanceDb: SqliteConnection;
  workspaceDir: string;
  sessionId: string;
  /** Native physical tool-call id of this exact invocation, when the host provides one. */
  toolCallId?: string;
  projectRoot: string;
  toolName: string;
  canonicalKind: CanonicalKind;
  bashRisk: BashRiskLevel;
  toolSemantics: ToolSemanticRegistry;
  /** Gate start time; the cutoff for earlier-call facts. */
  startedAt: number;
}

export interface PolicyRuntime {
  /** Absolute pd binary paths recognised as a recovery control by the shared action builder. */
  trustedPdBinaries(): readonly string[];
  evaluate(args: PolicyEvaluationArgs): PolicyRun;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, MAX_REASON);
}

/**
 * Write-target canonicalization lives in rule-policy-paths-fs.ts and is shared
 * with offline replay: one realpath/unproven semantic, no second implementation.
 */

function withTargetPaths(input: RuleHostInput, targetPaths: readonly string[] | undefined): RuleHostInput {
  const { targetPaths: _discarded, ...action } = input.action;
  return { ...input, action: targetPaths === undefined ? action : { ...action, targetPaths } };
}

function isApplicable(evaluation: PolicyEvaluation): boolean {
  return evaluation.conclusion !== 'not_triggered' || !NOT_APPLICABLE_REASONS.has(evaluation.reason);
}

function isAvailabilityFailure(reason: string): boolean {
  return AVAILABILITY_FAILURE_PREFIXES.some((prefix) => reason.startsWith(prefix));
}

/** The first reason a LIVE rule could not judge because data was unavailable, or null. */
function degradationOf(live: readonly PolicyRuleOutcome[], modeState: ModeStateFact): string | null {
  if (live.length === 0) return null;
  if (modeState.status === 'unavailable') return `policy_mode_state_unavailable: ${modeState.unavailableReason ?? 'unknown'}`;
  for (const { active, evaluation } of live) {
    if (evaluation.conclusion !== 'unknown') continue;
    if (evaluation.reason === 'evaluator_internal_error') return `policy_evaluator_internal_error: rule ${active.ruleId}`;
    const lost = evaluation.trace.unknownFacts.find((fact) => isAvailabilityFailure(fact.reason));
    if (lost !== undefined) return `policy_fact_unavailable: rule ${active.ruleId} fact ${lost.id} (${lost.reason})`;
  }
  return null;
}

function observationsOf(outcomes: readonly PolicyRuleOutcome[]): PolicyObservation[] {
  const found: PolicyObservation[] = [];
  for (const { active, evaluation, result } of outcomes) {
    const base = { ruleId: active.ruleId, activationId: active.activationId, mode: active.mode };
    if (evaluation.conclusion === 'unknown') {
      const unproven = evaluation.reason === 'target_unproven';
      found.push({
        ...base,
        kind: unproven ? 'policy_target_unproven' : 'policy_unknown',
        reason: evaluation.reason,
        nextAction: unproven
          ? 'the write target could not be proven inside the project, so the rule did not judge this call; no action is needed unless it keeps happening'
          : 'the rule could not decide because a fact was unknown; inspect the facts in the decision ledger if this repeats',
      });
    }
    if (evaluation.selfAssessmentMismatch) {
      found.push({
        ...base,
        kind: 'mode_self_assessment_mismatch',
        reason: 'the host declared a routine situation but the rule still reminded or blocked',
        nextAction: 'review the rule trigger and the situation guidance shown to the host agent',
      });
    }
    const renderFault = isRecord(result.diagnostics) ? result.diagnostics.renderFault : undefined;
    if (typeof renderFault === 'string') {
      found.push({
        ...base,
        kind: 'policy_render_fault',
        reason: renderFault.slice(0, MAX_REASON),
        nextAction: 'the verdict was kept with a plain message; report the message renderer fault',
      });
    }
  }
  return found;
}

function collectAdvisory(live: readonly PolicyRuleOutcome[]): { text: string; ruleIds: readonly string[] } | undefined {
  const entries = live
    .filter(({ result }) => result.decision === 'allow' && typeof result.advisory === 'string' && result.advisory.length > 0)
    .sort((left, right) => (left.active.ruleId < right.active.ruleId ? -1 : left.active.ruleId > right.active.ruleId ? 1 : 0));
  let text = '';
  const ruleIds: string[] = [];
  for (const entry of entries) {
    const part = entry.result.advisory ?? '';
    const candidate = text.length === 0 ? part : `${text}${ADVISORY_SEPARATOR}${part}`;
    // A partially clipped rule message is not that rule's delivered reminder. Only a
    // complete entry joins the aggregate and may later count toward that rule's escalation.
    if (candidate.length > RULE_HOST_ADVISORY_MAX) continue;
    text = candidate;
    ruleIds.push(entry.active.ruleId);
  }
  return text.length === 0 ? undefined : { text, ruleIds };
}

// ── ledger ───────────────────────────────────────────────────────────────────

interface LedgerContext {
  workspaceDir: string;
  projectRoot: string;
  sessionId: string;
  toolCallId: string | undefined;
  hostKind: GovernanceHostKind | undefined;
  facts: AssembledFacts;
  now: Date;
}

function factsSnapshot(active: ActivePolicy, facts: AssembledFacts): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const id of referencedFactIds(active.policy)) {
    if (Object.hasOwn(facts, id)) snapshot[id] = facts[id];
  }
  return snapshot;
}

function ledgerRecordOf(
  outcome: PolicyRuleOutcome,
  hostKind: GovernanceHostKind,
  ctx: LedgerContext,
): LedgerRecordInput | null {
  const { active, evaluation } = outcome;
  const neutral = evaluation.conclusion === 'not_triggered';
  // turn_end pushback is not a tool-call decision and is outside this production gate.
  if (evaluation.conclusion === 'pushback') return null;
  const unknown = evaluation.conclusion === 'unknown';
  return {
    ruleId: active.ruleId,
    ruleLineageId: active.ruleLineageId,
    artifactId: active.artifactId,
    activationId: active.activationId,
    mode: active.mode,
    hostKind,
    projectWorkspacePath: ctx.projectRoot,
    hostSessionId: ctx.sessionId,
    toolCallId: ctx.toolCallId ?? '',
    // The store keeps `unknown` conclusions with exprResult `unknown`; the real value stays in the trace notes.
    exprResult: unknown ? 'unknown' : evaluation.exprResult,
    conclusion: evaluation.conclusion === 'not_triggered' ? 'observe' : evaluation.conclusion,
    missing: { acts: [...evaluation.missing.acts], customChecks: [...evaluation.missing.customChecks] },
    trace: {
      ...evaluation.trace,
      notes: [...(neutral ? ['policy_conclusion:not_triggered'] : []), ...evaluation.trace.notes, `policy_reason:${evaluation.reason}`, ...(unknown ? [`policy_expr_result:${evaluation.exprResult}`] : [])],
    },
    facts: factsSnapshot(active, ctx.facts),
    // Delivery is a later host fact. The gate has only produced reminder text at this point,
    // so every row starts unconfirmed; the host receipt path flips the one-way bit.
    advisoryDelivered: false,
  };
}

/** Writes ledger rows and counters. Returns one bounded message per failure; never throws. */
function writeLedger(outcomes: readonly PolicyRuleOutcome[], ctx: LedgerContext, duplicates: Set<PolicyRuleOutcome>): { reason: string; subject: PolicyRuleOutcome }[] {
  const recordable = outcomes.filter((outcome) => isApplicable(outcome.evaluation));
  if (recordable.length === 0) return [];
  const { hostKind } = ctx;
  const failed = (reason: string) => recordable.map(subject => ({ reason, subject }));
  if (hostKind === undefined) return failed('policy_ledger_skipped: the gate was created without a host kind, so decisions cannot be attributed');
  if (ctx.toolCallId === undefined || ctx.toolCallId.trim().length === 0) {
    return failed('policy_ledger_skipped: the host did not provide a physical toolCallId, so decisions cannot be made idempotent or delivery-confirmed');
  }
  const failures: { reason: string; subject: PolicyRuleOutcome }[] = [];
  let connection: SqliteConnection | null = null;
  try {
    connection = new SqliteConnection({ workspaceDir: ctx.workspaceDir, readonly: false, bootstrapIfMissing: false });
    const ledger = new SqliteDecisionLedgerStore(connection);
    for (const outcome of recordable) {
      const { active } = outcome;
      try {
        const record = ledgerRecordOf(outcome, hostKind, ctx);
        if (record !== null && !ledger.recordApplicable(record, ctx.now).inserted) duplicates.add(outcome);
      } catch (error: unknown) {
        if (error instanceof Error && error.message.includes('physical_call_identity_conflict')) duplicates.add(outcome);
        failures.push({ subject: outcome, reason: `rule ${active.ruleId} (${active.mode}): ${errorText(error)}` });
      }
    }
  } catch (error: unknown) {
    failures.push(...failed(`ledger unavailable: ${errorText(error)}`));
  } finally {
    try {
      connection?.close();
    } catch (error: unknown) {
      failures.push(...failed(`ledger connection close failed: ${errorText(error)}`));
    }
  }
  return failures;
}

// ── evaluation ───────────────────────────────────────────────────────────────

function envOf(active: ActivePolicy, args: PolicyEvaluationArgs, settings: { locale: PdLocale; platform: string; hostKind: GovernanceHostKind | undefined }): PolicyEvaluationRequest['env'] {
  return {
    locale: settings.locale,
    platform: settings.platform,
    ruleId: active.ruleId,
    effectiveExemptPrefixes: effectiveExemptPrefixes(active.policy, {
      builtin: BUILTIN_EXEMPT_PREFIXES,
      hostDefault: settings.hostKind === undefined ? [] : defaultExemptPrefixes(settings.hostKind),
    }),
    designGateResolution: args.context?.facts.designGate?.resolution,
  };
}

function currentFacts(args: PolicyEvaluationArgs, targetPaths: readonly string[] | undefined): CurrentActionFacts {
  const { commandClasses } = args.hostInput.action;
  return {
    kind: args.canonicalKind,
    toolName: args.toolName,
    normalizedPath: args.hostInput.action.normalizedPath,
    targetEvidence: args.hostInput.action.targetEvidence,
    ...(targetPaths !== undefined ? { targetPaths } : {}),
    ...(commandClasses !== undefined ? { commandClasses } : {}),
    bashRisk: args.bashRisk,
    isSensitivePath: args.hostInput.workspace.isRiskPath,
    commandParams: args.hostInput.action.paramsSummary,
  };
}

function missingActivityReader(): ReadSessionActivityRows {
  return () => {
    throw new Error('session_activity_reader_not_provided');
  };
}

/** Parse the host-provided MCP hook name into its actual routing identity.
 * Codex and WorkBuddy use the `mcp__` envelope; OpenClaw materializes the
 * server and tool without that envelope. This is transport routing, not a
 * CanonicalKind classification (the decision ledger is not a file write).
 */
export function parseNativeMcpHookToolName(toolName: string, hostKind: 'codex' | 'workbuddy' | 'openclaw'): { serverId: string; toolId: string } | null {
  if (typeof toolName !== 'string') return null;
  const prefix = hostKind === 'openclaw' ? '' : 'mcp__';
  if (!toolName.startsWith(prefix)) return null;
  const rest = toolName.slice(prefix.length);
  const separator = rest.indexOf('__');
  if (separator <= 0 || separator + 2 >= rest.length) return null;
  return { serverId: rest.slice(0, separator), toolId: rest.slice(separator + 2) };
}

/**
 * One exact native decision control route for the production gate, persisted
 * trajectory interpretation and the receiving host's receipt handler. Bare
 * names, foreign servers and mismatched host prefixes are not PD routing.
 * This identifies a control call; it grants no registration authority.
 */
export function isDecisionRegistrationControlTool(hostKind: string | undefined, toolName: string): boolean {
  if (hostKind !== 'codex' && hostKind !== 'workbuddy' && hostKind !== 'openclaw') return false;
  const parsed = parseNativeMcpHookToolName(toolName, hostKind);
  return parsed !== null && parsed.toolId === 'pd_register_decision'
    && (parsed.serverId === 'pd-recall' || (hostKind === 'codex' && parsed.serverId === 'pd_recall'));
}

function isDecisionToolEnabledLive(workspaceDir: string, hostKind: GovernanceHostKind | undefined): boolean {
  if (hostKind !== 'codex' && hostKind !== 'workbuddy' && hostKind !== 'openclaw') return false;
  const loaded = loadPdConfigForPlugin(workspaceDir);
  if (!loaded.ok) return false;
  const hosts = loaded.effective.config.decisionRegistration?.enabledHosts;
  return Array.isArray(hosts) && hosts.includes(hostKind);
}

function createHostAwarePolicyMessageRenderer(
  base: ReturnType<typeof createPolicyMessageRenderer>,
  isDecisionToolAvailable: () => boolean,
): ReturnType<typeof createPolicyMessageRenderer> {
  const withToolAvailability = <T extends { readonly declareHint: string | null; readonly decisionToolAvailable?: boolean }>(ctx: T): T => {
    if (ctx.decisionToolAvailable !== undefined || ctx.declareHint !== null) return ctx;
    return isDecisionToolAvailable() ? { ...ctx, decisionToolAvailable: true } : ctx;
  };
  return {
    block: (e, policy, ctx) => base.block(e, policy, withToolAvailability(ctx)),
    remind: (e, policy, ctx) => base.remind(e, policy, withToolAvailability(ctx)),
    scopeDrift: (e, policy, ctx) => base.scopeDrift(e, policy, withToolAvailability(ctx)),
  };
}

export function createPolicyRuntime(options: RulePolicyGateOptions | undefined, hostKind: GovernanceHostKind | undefined): PolicyRuntime {
  const locale = options?.locale ?? 'zh-CN';
  const platform = options?.platform ?? process.platform;
  const baseRenderer = createPolicyMessageRenderer();
  let pdBinary: TrustedPdBinary | undefined = options?.pdBinary;
  const resolvePdBinary = (): TrustedPdBinary => {
    pdBinary ??= resolveTrustedPdBinary();
    return pdBinary;
  };

  const evaluate = (args: PolicyEvaluationArgs): PolicyRun => {
    const warnings: { reason: string; nextAction: string }[] = [];
    const evalNow = options?.now?.() ?? new Date(args.startedAt);
    const evalBeforeKey = evalNow.toISOString();

    let rawReadActivity: ReadSessionActivityRows | undefined;
    try {
      rawReadActivity = options?.createSessionActivityReader?.({
        workspaceDir: args.workspaceDir, sessionId: args.sessionId, toolName: args.toolName,
      });
    } catch (error) {
      warnings.push({ reason: `session_activity_reader_failed: ${errorText(error)}`,
        nextAction: 'inspect session history collection; rules independent of history are still evaluated' });
    }
    const cachedActivity = new Map<string, ReturnType<ReadSessionActivityRows>>();
    const readActivity: ReadSessionActivityRows | undefined = rawReadActivity === undefined
      ? undefined
      : (sessionId, beforeKey, limit) => {
        const cacheKey = `${sessionId}\0${beforeKey}\0${limit}`;
        const hit = cachedActivity.get(cacheKey);
        if (hit !== undefined) return hit;
        const result = rawReadActivity(sessionId, beforeKey, limit);
        cachedActivity.set(cacheKey, result);
        return result;
      };

    const outcomes: PolicyRuleOutcome[] = [];
    const errors: PolicyRuleError[] = [];
    const observations: PolicyObservation[] = [];
    let advisory: string | undefined;
    const advisoryRuleIds: string[] = [];

    if (args.candidates.length > 0) {
      const needed = new Set(args.candidates.flatMap((candidate) => [...referencedFactIds(candidate.policy)]));
      const firstLive = args.candidates.find((candidate) => candidate.mode === 'live');
      const modeState = loadModeStateFact({
        governanceDb: args.governanceDb,
        projectRoot: args.projectRoot,
        hostKind,
        hostSessionId: args.sessionId,
        governanceWorkspaceDir: args.workspaceDir,
        // The raw absolute shim: how it is written into a command is core's recovery-command renderer's job.
        pdBin: resolvePdBinary().trusted[0] ?? null,
        beforeToolCallId: args.toolCallId,
        ruleIds: args.candidates.map((candidate) => candidate.ruleId),
        // Only a live rule may name the suggested file: a shadow or challenger label must never reach the live message.
        ...(firstLive !== undefined ? { labelHint: firstLive.policy.obligation.label } : {}),
        platform,
      });
      const inputTargetPaths = args.hostInput.action.targetPaths
        ?? normalizedPathTargetKeys(args.hostInput.action.normalizedPath, args.hostInput.action.targetEvidence, platform);
      const targetPaths = args.canonicalKind === 'write'
        ? canonicalPolicyTargetPaths(inputTargetPaths, args.projectRoot, platform)
        : inputTargetPaths;
      const policyInput = args.canonicalKind === 'write' ? withTargetPaths(args.hostInput, targetPaths) : args.hostInput;

      let facts: AssembledFacts = {};
      try {
        facts = assembleFacts({
          needed,
          current: currentFacts(args, targetPaths),
          sessionWriteTargets: args.context?.facts.sessionWriteTargets ?? unavailableSessionWriteTargets('host_did_not_provide'),
          readActivity: readActivity ?? missingActivityReader(),
          history: args.context?.history,
          modeState,
          designGate: args.context?.facts.designGate,
          toolSemantics: args.toolSemantics,
          sessionId: args.sessionId,
          beforeKey: evalBeforeKey,
          projectRoot: args.projectRoot,
          platform,
        });
      } catch (error: unknown) {
        warnings.push({
          reason: `policy_fact_assembly_failed: ${errorText(error)}`,
          nextAction: 'every fact is unknown for this call, so rule policies could not judge it; inspect the fact assembler inputs',
        });
      }

      const unreminded: ActivePolicy[] = [];
      const renderer = createHostAwarePolicyMessageRenderer(
        baseRenderer,
        () => isDecisionToolEnabledLive(args.workspaceDir, hostKind),
      );
      for (const active of args.candidates) {
        try {
          const withoutChannel = options?.advisoryChannelAvailable === false && active.mode === 'live' && active.enforcement.start === 'remind';
          const enforcement: PolicyEvaluationRequest['enforcement'] = withoutChannel
            ? { ...active.enforcement, start: 'observe', escalateAfterReminders: null }
            : active.enforcement;
          const request: PolicyEvaluationRequest = {
            policy: active.policy,
            enforcement,
            input: policyInput,
            facts,
            modeState,
            env: envOf(active, args, { locale, platform, hostKind }),
          };
          const evaluation = evaluatePolicy(request);
          outcomes.push({ active, evaluation, result: toRuleHostResult(evaluation, request, renderer) });
          if (withoutChannel && evaluation.conclusion === 'observe') unreminded.push(active);
        } catch (error: unknown) {
          const message = errorText(error);
          errors.push({ active, reason: message });
          warnings.push({
            reason: `policy_evaluation_failed: rule ${active.ruleId} (${active.mode}): ${message}`,
            nextAction: 'the rule was not judged for this call; report the evaluator fault',
          });
        }
      }

      const live = outcomes.filter((outcome) => outcome.active.mode === 'live');
      observations.push(...observationsOf(outcomes));

      const degraded = degradationOf(live, modeState);
      if (degraded !== null) {
        warnings.push({ reason: degraded, nextAction: 'the affected live rule could not judge this call; the call was allowed. Check the host context wiring and the governance workspace' });
        recordDegradedEnforcement(args.workspaceDir, degraded.slice(0, MAX_REASON));
        const [first] = live;
        if (first !== undefined) {
          observations.push({
            kind: 'policy_degraded',
            ruleId: first.active.ruleId,
            activationId: first.active.activationId,
            mode: 'live',
            reason: degraded.slice(0, MAX_REASON),
            nextAction: 'check the host context wiring and the governance workspace',
          });
        }
      }

      for (const active of unreminded) {
        const reason = `advisory_channel_unavailable: host ${hostKind ?? 'unknown'} has no way to hand a reminder to the model without blocking, so rule ${active.ruleId} was judged as observe`;
        const nextAction = 'the reminder was not delivered and no reminder was counted; set the rule to block if it must be enforced on this host, or keep it as observe';
        warnings.push({ reason, nextAction });
        recordDegradedEnforcement(args.workspaceDir, reason.slice(0, MAX_REASON));
        observations.push({ kind: 'policy_degraded', ruleId: active.ruleId, activationId: active.activationId, mode: active.mode, reason: reason.slice(0, MAX_REASON), nextAction });
      }

      const duplicates = new Set<PolicyRuleOutcome>();
      const ledgerFailures = writeLedger(outcomes, {
        workspaceDir: args.workspaceDir,
        projectRoot: args.projectRoot,
        sessionId: args.sessionId,
        toolCallId: args.toolCallId,
        hostKind,
        facts,
        now: evalNow,
      }, duplicates);
      const collectedAdvisory = collectAdvisory(live.filter(outcome => !duplicates.has(outcome)));
      advisory = collectedAdvisory?.text;
      advisoryRuleIds.push(...(collectedAdvisory?.ruleIds ?? []));
      for (const { reason: failure, subject } of ledgerFailures) {
        const nextAction = 'check the host call identity and the governance ledger before relying on this verdict as evidence';
        warnings.push({ reason: `policy_ledger_write_failed: ${failure}`, nextAction });
        observations.push({ kind: 'policy_ledger_write_failed', ruleId: subject.active.ruleId, activationId: subject.active.activationId, mode: subject.active.mode, reason: failure.slice(0, MAX_REASON), nextAction });
      }
    }

    const spiralResult = evaluateSpiralRiskBrake({
      workspaceDir: args.workspaceDir,
      projectRoot: args.projectRoot,
      sessionId: args.sessionId,
      ...(args.toolCallId !== undefined ? { toolCallId: args.toolCallId } : {}),
      hostKind,
      canonicalKind: args.canonicalKind,
      locale,
      advisoryChannelAvailable: options?.advisoryChannelAvailable !== false,
      readActivity,
      now: evalNow,
    });
    if (spiralResult.degradedReason !== undefined) {
      const nextAction = 'the spiral brake reminder was not delivered because this host lacks a non-blocking advisory channel; it was recorded as observe';
      warnings.push({ reason: spiralResult.degradedReason, nextAction });
      recordDegradedEnforcement(args.workspaceDir, spiralResult.degradedReason.slice(0, MAX_REASON));
      observations.push({
        kind: 'policy_degraded',
        ruleId: BUILTIN_SPIRAL_BRAKE_RULE_ID,
        activationId: BUILTIN_SPIRAL_BRAKE_ACTIVATION_ID,
        mode: spiralResult.mode ?? 'shadow',
        reason: spiralResult.degradedReason.slice(0, MAX_REASON),
        nextAction,
      });
    }
    if (spiralResult.ledgerError !== undefined) {
      const nextAction = 'check the governance ledger before relying on spiral brake telemetry';
      warnings.push({ reason: `policy_ledger_write_failed: ${spiralResult.ledgerError}`, nextAction });
      observations.push({
        kind: 'policy_ledger_write_failed',
        ruleId: BUILTIN_SPIRAL_BRAKE_RULE_ID,
        activationId: BUILTIN_SPIRAL_BRAKE_ACTIVATION_ID,
        mode: spiralResult.mode ?? 'shadow',
        reason: spiralResult.ledgerError.slice(0, MAX_REASON),
        nextAction,
      });
    }
    if (spiralResult.advisoryText !== undefined) {
      const combined = advisory ? `${advisory}${ADVISORY_SEPARATOR}${spiralResult.advisoryText}` : spiralResult.advisoryText;
      if (combined.length <= RULE_HOST_ADVISORY_MAX) {
        advisory = combined;
        advisoryRuleIds.push(BUILTIN_SPIRAL_BRAKE_RULE_ID);
      } else if (!advisory) {
        advisory = spiralResult.advisoryText.slice(0, RULE_HOST_ADVISORY_MAX);
        advisoryRuleIds.push(BUILTIN_SPIRAL_BRAKE_RULE_ID);
      }
    }

    return { outcomes, errors, observations: observations.slice(0, MAX_OBSERVATIONS), warnings, advisory, advisoryRuleIds };
  };

  return {
    trustedPdBinaries: () => resolvePdBinary().trusted,
    evaluate,
  };
}
