/**
 * RulePolicy Replay_Engine (Requirement 14.2-14.3; design.md §15).
 *
 * The engine is pure: callers read the trajectory store read-only and supply an
 * in-memory session timeline whose per-call facts were reconstructed with the same
 * Fact_Assembler computation used by production. This module owns ordering,
 * per-call `evaluatePolicy` invocation, first-trigger selection, and report math;
 * it never opens or writes a database or file. `modeState` is always `absent`, so
 * replay never simulates session reminder escalation.
 */
import type { ModeStateFact } from '../rule-context-v2.js';
import type { RuleHostInput } from '../rule-host-contracts.js';
import { evaluatePolicy, evaluateTurnEndPolicy, type PolicyEnv, type PolicyEvaluation, type TurnEndEvaluationState } from './policy-evaluator.js';
import { explainTrace } from './policy-messages.js';
import { testCaseKindProvenOutsideAppliesTo } from './policy-testing.js';
import { evaluateExpression, type ExprFacts } from './rule-expression.js';
import {
  foldPolicyPrefixes,
  validatePolicyEnforcement,
  type PolicyEnforcement,
  type RulePolicyV2,
} from './rule-policy.js';

/** One call in ascending session order, with the input/facts of its original decision point. */
export interface ReplayTimelineCall {
  /** 1-based position inside the session timeline. */
  readonly sequence: number;
  /** Durable tool_calls.id when the timeline came from trajectory storage. */
  readonly toolCallId: number;
  readonly input: RuleHostInput;
  readonly facts: ExprFacts;
  /** Host-specific exemptions in force at this call; absent means the replay env default. */
  readonly effectiveExemptPrefixes?: readonly string[];
}

export interface ReplayTurnEnd {
  /** 1-based position inside the reconstructed run/session timeline. */
  readonly sequence: number;
  /** Durable assistant_turns.id when the timeline came from trajectory storage. */
  readonly turnEndId: number;
  readonly state: TurnEndEvaluationState;
  readonly facts: ExprFacts;
  readonly effectiveExemptPrefixes?: readonly string[];
}

export interface SessionTimeline {
  readonly sessionId: string;
  readonly calls: readonly ReplayTimelineCall[];
  readonly turnEnds?: readonly ReplayTurnEnd[];
  /** Provenance marker owned by the evidence assembler; excluded only from judgement-rate budget statistics. */
  readonly budgetExclusionReason?: 'source_case_session';
}

export type ReplayTriggerCause = 'trigger' | 'scope';

export interface ReplaySample {
  readonly sessionIdPrefix: string;
  readonly sequence: number;
  readonly toolCallId?: number;
  readonly turnEndId?: number;
  readonly evaluationPoint: 'tool_call' | 'turn_end';
  readonly cause: ReplayTriggerCause;
  readonly conclusion: 'observe' | 'remind' | 'block' | 'pushback';
  readonly reason: string;
  readonly explanation: readonly string[];
}

export interface ReplayFirstTrigger {
  readonly sessionId: string;
  readonly sequence: number;
  readonly toolCallId?: number;
  readonly turnEndId?: number;
  readonly evaluationPoint: 'tool_call' | 'turn_end';
  readonly cause: ReplayTriggerCause;
  readonly conclusion: 'observe' | 'remind' | 'block' | 'pushback';
  readonly reason: string;
}

export interface ReplayReport {
  readonly sourceCaseTriggered: boolean;
  readonly sourceCaseMissingFactIds: readonly string[];
  readonly sessionsWithApplicableActions: number;
  readonly sessionsFirstTriggered: number;
  readonly triggerShare: number;
  /** Applicable judgements whose trigger expression evaluated true / applicable judgements, excluding sessions marked as the source-case session. */
  readonly judgementTriggerShare: number;
  readonly judgementTriggerApplicableJudgements: number;
  readonly judgementTriggerTriggeredJudgements: number;
  readonly judgementTriggerExcludedSessions: number;
  /** Denominator actually used by the generation/refinement trigger budget gate. */
  readonly judgementTriggerBasis?: 'excluding_source_session' | 'including_source_session';
  readonly judgementTriggerBudgetShare?: number;
  readonly judgementTriggerBudgetApplicableJudgements?: number;
  readonly judgementTriggerBudgetTriggeredJudgements?: number;
  readonly unknownShare: number;
  readonly targetUnprovenShare: number;
  readonly applicableJudgements: number;
  readonly unknownJudgements: number;
  readonly targetUnprovenJudgements: number;
  readonly simulatedEnforcement: PolicyEnforcement;
  readonly simulatedEnforcementSource: 'suggested' | 'observe_fallback';
  readonly firstTriggers: readonly ReplayFirstTrigger[];
  readonly samples: readonly ReplaySample[];
}

const NOT_APPLICABLE_REASONS: ReadonlySet<string> = new Set(['recovery_control', 'action_kind_not_applicable', 'exempt', 'agent_end_not_success', 'final_assistant_has_tool_call', 'pushback_triggered_turn']);
const ENFORCED_CONCLUSIONS: ReadonlySet<string> = new Set(['observe', 'remind', 'block', 'pushback']);
const MAX_SAMPLES = 5;

function absentModeState(): ModeStateFact {
  return {
    version: 1,
    status: 'absent',
    acts: {},
    scopePaths: null,
    scopeRevision: null,
    latestSituationClass: null,
    waiversByRule: {},
    remindersByRule: {},
    declareHint: null,
    waiveHint: null,
    suggestedFile: null,
  };
}

function simulationEnforcement(policy: RulePolicyV2): { enforcement: PolicyEnforcement; source: 'suggested' | 'observe_fallback' } {
  const suggested = validatePolicyEnforcement(policy.suggestedEnforcement);
  if (suggested.ok) return { enforcement: suggested.enforcement, source: 'suggested' };
  return { enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 }, source: 'observe_fallback' };
}

function sourceCase(policy: RulePolicyV2): { triggered: boolean; missingFactIds: readonly string[] } {
  const missing = new Set<string>();
  let triggered = true;
  const folded = foldPolicyPrefixes(policy, 'linux');
  for (const test of policy.tests.filter((entry) => entry.origin === 'source')) {
    const evaluation = evaluateExpression(folded.trigger, test.facts);
    if (evaluation.result !== 'true') triggered = false;
    // Same production-applicability witness as the test runner: a source case whose
    // facts prove a kind outside appliesTo can never trigger in production, so the
    // bare expression result must not count as the source case triggering.
    if (testCaseKindProvenOutsideAppliesTo(policy, test.facts)) triggered = false;
    for (const fact of evaluation.trace.unknownFacts) missing.add(fact.id);
  }
  return { triggered, missingFactIds: [...missing].sort() };
}

function isApplicable(evaluation: PolicyEvaluation): boolean {
  return !NOT_APPLICABLE_REASONS.has(evaluation.reason);
}

type EnforcedEvaluation = PolicyEvaluation & { readonly conclusion: 'observe' | 'remind' | 'block' | 'pushback' };

function enforced(evaluation: PolicyEvaluation): evaluation is EnforcedEvaluation {
  return ENFORCED_CONCLUSIONS.has(evaluation.conclusion);
}

function share(part: number, whole: number): number {
  return whole === 0 ? 0 : part / whole;
}


export type JudgementTriggerBudgetGate =
  | { readonly kind: 'within_budget' }
  | { readonly kind: 'sample_insufficient'; readonly summary: string; readonly sampleSize: number }
  | { readonly kind: 'over_budget'; readonly summary: string };

/**
 * Heuristic limit for the small-sample fallback only: when fewer than 30 judgements exist outside
 * the source-case session, the sample is dominated by one session whose judgements are not independent,
 * so the strictness budget would misjudge legitimate rules. Only a trigger share above this limit
 * (with at least 10 judgements) is rejected as grossly over-broad. Full strictness budgets apply only
 * when the excluding-source-session sample has at least 30 judgements.
 */
export const SMALL_SAMPLE_GROSS_BREADTH_LIMIT = 0.75;

/** Single judgement-count budget rule shared by generation and refinement. */
export function assessJudgementTriggerBudget(replay: ReplayReport, strictness: string, budget: number): JudgementTriggerBudgetGate {
  const applicable = replay.judgementTriggerBudgetApplicableJudgements ?? replay.judgementTriggerApplicableJudgements;
  const triggered = replay.judgementTriggerBudgetTriggeredJudgements ?? replay.judgementTriggerTriggeredJudgements;
  const triggerShare = replay.judgementTriggerBudgetShare ?? replay.judgementTriggerShare;
  const basis = replay.judgementTriggerBasis ?? 'excluding_source_session';
  if (basis === 'excluding_source_session') {
    if (applicable < 10) {
      return {
        kind: 'sample_insufficient',
        summary: `only ${applicable} applicable judgement(s) in the ${basis} replay sample; trigger rate is advisory`,
        sampleSize: applicable,
      };
    }
    if (triggerShare > budget) {
      return {
        kind: 'over_budget',
        summary: `judgementTriggerBudgetShare ${triggerShare} exceeds ${strictness} budget ${budget} using ${basis} (${applicable} applicable judgements)`,
      };
    }
    return { kind: 'within_budget' };
  }
  if (applicable >= 10 && triggerShare > SMALL_SAMPLE_GROSS_BREADTH_LIMIT) {
    return {
      kind: 'over_budget',
      summary: `rule would fire on ${triggered}/${applicable} relevant actions (share ${triggerShare}, ${basis}); too broad to be a specific rule (small-sample gross-breadth limit ${SMALL_SAMPLE_GROSS_BREADTH_LIMIT})`,
    };
  }
  return {
    kind: 'sample_insufficient',
    summary: `small replay sample: rule fires on ${triggered}/${applicable} applicable judgements (share ${triggerShare}, ${basis}); the ${strictness} budget ${budget} is not enforced because fewer than 30 judgements exist outside the source session`,
    sampleSize: applicable,
  };
}
/**
 * Replay already-read session timelines in order. The position of the first
 * enforced conclusion is exactly the first position at which the same per-call
 * input/facts passed to `evaluatePolicy` produce observe/remind/block (Property 30).
 */
export function simulatePolicyReplay(
  policy: RulePolicyV2,
  sessions: Iterable<SessionTimeline>,
  env: PolicyEnv,
): ReplayReport {
  const simulation = simulationEnforcement(policy);
  const modeState = absentModeState();
  const source = sourceCase(policy);
  const samples: ReplaySample[] = [];
  const firstTriggers: ReplayFirstTrigger[] = [];
  let sessionsWithApplicableActions = 0;
  let sessionsFirstTriggered = 0;
  let applicableJudgements = 0;
  let unknownJudgements = 0;
  let targetUnprovenJudgements = 0;
  let allTriggeredJudgements = 0;
  let budgetApplicableJudgements = 0;
  let budgetTriggeredJudgements = 0;
  let budgetExcludedSessions = 0;

  for (const session of sessions) {
    let applicableInSession = false;
    let sessionApplicableJudgements = 0;
    let sessionTriggeredJudgements = 0;
    let firstTrigger: { point: { readonly sequence: number; readonly toolCallId?: number; readonly turnEndId?: number }; evaluation: EnforcedEvaluation } | undefined;
    const turnEndReplay = policy.appliesTo.includes('turn_end');
    if (turnEndReplay) {
      for (const turnEnd of session.turnEnds ?? []) {
        const evaluation = evaluateTurnEndPolicy({
          policy,
          enforcement: simulation.enforcement,
          facts: turnEnd.facts,
          modeState,
          env: turnEnd.effectiveExemptPrefixes === undefined ? env : { ...env, effectiveExemptPrefixes: turnEnd.effectiveExemptPrefixes },
          turn: turnEnd.state,
        });
        if (!isApplicable(evaluation)) continue;
        applicableInSession = true;
        applicableJudgements += 1;
        sessionApplicableJudgements += 1;
        if (evaluation.exprResult === 'unknown') unknownJudgements += 1;
        if (evaluation.exprResult === 'true') {
          allTriggeredJudgements += 1;
          sessionTriggeredJudgements += 1;
        }
        if (firstTrigger === undefined && enforced(evaluation)) firstTrigger = { point: turnEnd, evaluation };
      }
    } else {
      for (const call of session.calls) {
        const evaluation = evaluatePolicy({
          policy,
          enforcement: simulation.enforcement,
          input: call.input,
          facts: call.facts,
          modeState,
          env: call.effectiveExemptPrefixes === undefined ? env : { ...env, effectiveExemptPrefixes: call.effectiveExemptPrefixes },
        });
        if (!isApplicable(evaluation)) continue;
        applicableInSession = true;
        applicableJudgements += 1;
        sessionApplicableJudgements += 1;
        if (evaluation.exprResult === 'unknown') unknownJudgements += 1;
        if (evaluation.reason === 'target_unproven') targetUnprovenJudgements += 1;
        if (evaluation.exprResult === 'true') {
          allTriggeredJudgements += 1;
          sessionTriggeredJudgements += 1;
        }
        if (firstTrigger === undefined && enforced(evaluation)) firstTrigger = { point: call, evaluation };
      }
    }
    if (applicableInSession) sessionsWithApplicableActions += 1;
    if (session.budgetExclusionReason === 'source_case_session') {
      budgetExcludedSessions += 1;
    } else {
      budgetApplicableJudgements += sessionApplicableJudgements;
      budgetTriggeredJudgements += sessionTriggeredJudgements;
    }
    if (firstTrigger !== undefined) {
      sessionsFirstTriggered += 1;
      firstTriggers.push({
        sessionId: session.sessionId,
        sequence: firstTrigger.point.sequence,
        ...(firstTrigger.point.toolCallId === undefined ? {} : { toolCallId: firstTrigger.point.toolCallId }),
        ...(firstTrigger.point.turnEndId === undefined ? {} : { turnEndId: firstTrigger.point.turnEndId }),
        evaluationPoint: firstTrigger.point.turnEndId === undefined ? 'tool_call' as const : 'turn_end' as const,
        cause: firstTrigger.evaluation.reason === 'scope_drift' ? 'scope' : 'trigger',
        conclusion: firstTrigger.evaluation.conclusion,
        reason: firstTrigger.evaluation.reason,
      });
      if (samples.length < MAX_SAMPLES) {
        samples.push({
          sessionIdPrefix: session.sessionId.slice(0, 8),
          sequence: firstTrigger.point.sequence,
          ...(firstTrigger.point.toolCallId === undefined ? {} : { toolCallId: firstTrigger.point.toolCallId }),
          ...(firstTrigger.point.turnEndId === undefined ? {} : { turnEndId: firstTrigger.point.turnEndId }),
          evaluationPoint: firstTrigger.point.turnEndId === undefined ? 'tool_call' as const : 'turn_end' as const,
          cause: firstTrigger.evaluation.reason === 'scope_drift' ? 'scope' : 'trigger',
          conclusion: firstTrigger.evaluation.conclusion,
          reason: firstTrigger.evaluation.reason,
          explanation: explainTrace(firstTrigger.evaluation.trace, env.locale),
        });
      }
    }
  }

  const useExcludedSample = budgetApplicableJudgements >= 30;
  const budgetBasis = useExcludedSample ? 'excluding_source_session' : 'including_source_session';
  const effectiveApplicableJudgements = useExcludedSample ? budgetApplicableJudgements : applicableJudgements;
  const effectiveTriggeredJudgements = useExcludedSample ? budgetTriggeredJudgements : allTriggeredJudgements;

  return {
    sourceCaseTriggered: source.triggered,
    sourceCaseMissingFactIds: source.missingFactIds,
    sessionsWithApplicableActions,
    sessionsFirstTriggered,
    triggerShare: share(sessionsFirstTriggered, sessionsWithApplicableActions),
    judgementTriggerShare: share(budgetTriggeredJudgements, budgetApplicableJudgements),
    judgementTriggerApplicableJudgements: budgetApplicableJudgements,
    judgementTriggerTriggeredJudgements: budgetTriggeredJudgements,
    judgementTriggerExcludedSessions: budgetExcludedSessions,
    judgementTriggerBasis: budgetBasis,
    judgementTriggerBudgetShare: share(effectiveTriggeredJudgements, effectiveApplicableJudgements),
    judgementTriggerBudgetApplicableJudgements: effectiveApplicableJudgements,
    judgementTriggerBudgetTriggeredJudgements: effectiveTriggeredJudgements,
    unknownShare: share(unknownJudgements, applicableJudgements),
    targetUnprovenShare: share(targetUnprovenJudgements, applicableJudgements),
    applicableJudgements,
    unknownJudgements,
    targetUnprovenJudgements,
    simulatedEnforcement: simulation.enforcement,
    simulatedEnforcementSource: simulation.source,
    firstTriggers,
    samples,
  };
}

/**
 * Build a permanent source test case from one reconstructed decision point (V15).
 * Facts that the reconstruction could not prove must already carry the unknown
 * marker; this helper never fills gaps by inference.
 */
export function reconstructSourcePolicyTestCase(input: {
  readonly id: string;
  readonly description: string;
  readonly facts: ExprFacts;
}): { readonly id: string; readonly origin: 'source'; readonly description: string; readonly facts: ExprFacts; readonly expect: 'trigger' } {
  return {
    id: input.id,
    origin: 'source',
    description: input.description,
    facts: input.facts,
    expect: 'trigger',
  };
}
