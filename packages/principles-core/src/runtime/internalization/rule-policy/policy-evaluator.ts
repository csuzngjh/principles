/**
 * Policy_Evaluator (Requirement 10, 12, 18.3; design.md §11).
 *
 * Decides what one tool call means under one RulePolicyV2: not triggered,
 * unknown, satisfied, waived, or (by the Owner's enforcement level) observe,
 * remind or block. Pure: no I/O, no clock, no randomness, never reads
 * `input.context.history` (the host already condensed it into `facts`).
 *
 * Order of judgement (design §11):
 *   1  Recovery_Marker, or the action kind is not in `appliesTo`   -> not_triggered
 *   2  write targets: any unproven -> unknown; all exempt          -> not_triggered
 *   3  trigger expression: false -> step 7; unknown -> unknown
 *   4  freshness base t0 (`freshAfter`)
 *   5  obligation: self-reported acts, follow-up answers, cross-check, escalate
 *      all met -> step 7; else a waiver newer than t0 -> waived
 *   6  unmet and not waived -> observe | remind | block (escalation by reminders)
 *   7  scope check (writes only, `scope.enforce`, registered scope)
 *   8  satisfied | not_triggered
 *
 * Every degradation says why (`reason`); an unparseable time or an internal error
 * is `unknown`, and `unknown` never reminds or blocks (Requirement 10.4).
 *
 * Message text is NOT written here. `toRuleHostResult` asks an injected
 * `PolicyMessageRenderer`; `createPolicyMessageRenderer()` in `policy-messages.ts`
 * is the real one (P-3, P-3b, P-4) and the RuleHost gate must pass it.
 * `MINIMAL_POLICY_MESSAGE_RENDERER` remains only as the default for tests.
 */
import { RULE_HOST_ADVISORY_MAX, type RuleHostInput, type RuleHostResult } from '../rule-host-contracts.js';
import type { ModeStateFact } from '../rule-context-v2.js';
import type { CognitiveActId, PdLocale } from './cognitive-acts.js';
import { evaluateExpression, type ExprEvaluation, type ExprFacts, type ExprResult, type ExprTrace } from './rule-expression.js';
import { foldPolicyPrefixes, type PolicyActionKind, type PolicyEnforcement, type RulePolicyV2 } from './rule-policy.js';
import { matchesAnyPrefix } from './rule-policy-paths.js';

// ─── Public types ─────────────────────────────────────────────────────────────

export type PolicyConclusion = 'not_triggered' | 'unknown' | 'satisfied' | 'waived' | 'observe' | 'remind' | 'block' | 'pushback';

export interface PolicyEvaluation {
  readonly conclusion: PolicyConclusion;
  /** Result of the trigger expression; `false` when it was never evaluated (steps 1-2 not_triggered), `unknown` for `target_unproven`. */
  readonly exprResult: ExprResult;
  readonly trace: ExprTrace;
  /** Unmet acts (obligation order) and unanswered follow-up ids. Empty unless the obligation was judged. */
  readonly missing: { readonly acts: readonly CognitiveActId[]; readonly customChecks: readonly string[] };
  /** Write targets (policy keys, exemptions removed) outside the registered scope. */
  readonly outOfScope: readonly string[];
  /** Machine-readable cause, e.g. `obligation_unmet`, `scope_drift`, `target_unproven`. */
  readonly reason: string;
  /** The freshness base t0 as ISO time; null when the base is the session start or was not computed. */
  readonly sinceAt: string | null;
  /** The declared situation was `routine` but the rule still reminded or blocked. */
  readonly selfAssessmentMismatch: boolean;
}

export interface PolicyEnv {
  readonly locale: PdLocale;
  /** `process.platform`-style; `win32` folds exempt prefixes to lower case (target keys are already folded by the host). */
  readonly platform: string;
  readonly ruleId: string;
  /** Built-in + host default + policy exemptions, as built by `effectiveExemptPrefixes`. */
  readonly effectiveExemptPrefixes: readonly string[];
  /** `designGate.resolution` as the host knows it; absent or `unknown` means the host cannot tell. */
  readonly designGateResolution?: string | undefined;
}

/** Evaluation context shared by tool-action and turn-end evaluation points. */
export interface PolicyEvaluationContext {
  readonly policy: RulePolicyV2;
  readonly enforcement: PolicyEnforcement;
  readonly facts: ExprFacts;
  readonly modeState: ModeStateFact | undefined;
  readonly env: PolicyEnv;
}

/** Everything one tool-action judgement reads. The same object is passed to `toRuleHostResult`. */
export interface PolicyEvaluationRequest extends PolicyEvaluationContext {
  readonly input: RuleHostInput;
}

/** What a message renderer may use besides the evaluation and the policy. */
export interface PolicyRenderContext {
  readonly locale: PdLocale;
  readonly enforcement: PolicyEnforcement;
  readonly declareHint: string | null;
  readonly waiveHint: string | null;
  readonly suggestedFile: string | null;
  /** Waiver quota minus waivers already used on this rule in this session (never negative). */
  readonly waiversRemaining: number;
  /** The rule id the message is about; replaces the `__RULE_ID__` token in `waiveHint`. */
  readonly ruleId?: string;
  /** Live reminders already recorded for this rule since the freshness base (this one not counted). Used for the escalation sentence of the reminder text. */
  readonly remindersUsed?: number;
  /** Revision of the registered scope; null or absent when unknown. */
  readonly scopeRevision?: number | null;
}

export interface PolicyMessageRenderer {
  block(evaluation: PolicyEvaluation, policy: RulePolicyV2, ctx: PolicyRenderContext): string;
  remind(evaluation: PolicyEvaluation, policy: RulePolicyV2, ctx: PolicyRenderContext): string;
  scopeDrift(evaluation: PolicyEvaluation, policy: RulePolicyV2, ctx: PolicyRenderContext): string;
}

// ─── Constants and small readers ──────────────────────────────────────────────

/** Reasons a time fact is unknown only because the thing never happened: the freshness base is then the session start. */
const NONEXISTENT_TIME_REASONS: ReadonlySet<string> = new Set(['no_previous_high_impact', 'no_failure_streak', 'no_write_in_session']);

const MAX_TIME_MS = 8.64e15;
const MAX_ERROR_NOTE = 200;
const MAX_DIAGNOSTIC_PATHS = 10;
const MAX_DIAGNOSTIC_PATH = 200;

const EMPTY_TRACE: ExprTrace = Object.freeze({ conditions: [], unknownFacts: [], notes: [] });
const NO_ACTS: readonly CognitiveActId[] = [];
const NO_IDS: readonly string[] = [];
const NO_MISSING: PolicyEvaluation['missing'] = Object.freeze({ acts: NO_ACTS, customChecks: NO_IDS });

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownValue(record: object, key: string): unknown {
  return Object.hasOwn(record, key) ? Reflect.get(record, key) : undefined;
}

/** Epoch milliseconds, or null for anything that is not a finite, representable time. */
function parseTime(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_TIME_MS ? ms : null;
}

/** The reason of an `{ unknown: true, reason }` fact marker; null when `value` is not one. */
function unknownMarkerReason(value: unknown): string | null {
  if (!isRecord(value) || ownValue(value, 'unknown') !== true) return null;
  const reason = ownValue(value, 'reason');
  return typeof reason === 'string' ? reason : 'unknown';
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function actionKindOf(input: RuleHostInput): PolicyActionKind | null {
  switch (input.action.canonicalKind) {
    case 'write':
      return 'write';
    case 'execute':
      return 'execute';
    case 'agent':
      return 'agent';
    case 'communicate':
      return 'communicate';
    default:
      return null;
  }
}

// ─── Result construction ──────────────────────────────────────────────────────

interface Draft {
  readonly conclusion: PolicyConclusion;
  readonly reason: string;
  readonly exprResult?: ExprResult;
  readonly trace?: ExprTrace;
  readonly missing?: PolicyEvaluation['missing'];
  readonly outOfScope?: readonly string[];
  readonly t0?: number | null;
}

function sinceAtOf(t0: number | null | undefined): string | null {
  return t0 === undefined || t0 === null ? null : new Date(t0).toISOString();
}

function conclude(request: PolicyEvaluationContext, draft: Draft): PolicyEvaluation {
  const enforced = draft.conclusion === 'remind' || draft.conclusion === 'block';
  return {
    conclusion: draft.conclusion,
    exprResult: draft.exprResult ?? 'false',
    trace: draft.trace ?? EMPTY_TRACE,
    missing: draft.missing ?? NO_MISSING,
    outOfScope: draft.outOfScope ?? [],
    reason: draft.reason,
    sinceAt: sinceAtOf(draft.t0),
    selfAssessmentMismatch: enforced && request.modeState?.latestSituationClass === 'routine',
  };
}

function unknownDraft(reason: string, rest: Omit<Draft, 'conclusion' | 'reason'> = {}): Draft {
  return { conclusion: 'unknown', reason, ...rest };
}

// ─── Steps 1-2: applicability and write targets ───────────────────────────────

type TargetResolution =
  | { readonly kind: 'unproven' }
  | { readonly kind: 'none' }
  | { readonly kind: 'proven'; readonly all: readonly string[]; readonly remaining: readonly string[] };

function foldExemptPrefixes(env: PolicyEnv): readonly string[] {
  return env.platform === 'win32' ? env.effectiveExemptPrefixes.map((prefix) => prefix.toLowerCase()) : env.effectiveExemptPrefixes;
}

function resolveTargets(request: PolicyEvaluationRequest): TargetResolution {
  const raw: unknown = request.input.action.targetPaths;
  if (!Array.isArray(raw)) return { kind: 'unproven' };
  const all: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return { kind: 'unproven' };
    all.push(item);
  }
  const exempt = foldExemptPrefixes(request.env);
  return { kind: 'proven', all, remaining: all.filter((target) => !matchesAnyPrefix(target, exempt)) };
}

/** `action.targets` is judged without exempt paths; an unknown marker (e.g. too many targets) is left alone. */
function withRemainingTargets(facts: ExprFacts, remaining: readonly string[]): ExprFacts {
  const current = Object.hasOwn(facts, 'action.targets') ? facts['action.targets'] : undefined;
  if (unknownMarkerReason(current) !== null) return facts;
  return { ...facts, 'action.targets': remaining };
}

// ─── Step 4: freshness base ───────────────────────────────────────────────────

type Base = { readonly ok: true; readonly t0: number | null } | { readonly ok: false; readonly reason: string };

function resolveBase(policy: RulePolicyV2, facts: ExprFacts): Base {
  const { freshAfter } = policy.obligation;
  if (freshAfter === 'session') return { ok: true, t0: null };
  const value: unknown = Object.hasOwn(facts, freshAfter) ? facts[freshAfter] : undefined;
  const missingReason = unknownMarkerReason(value);
  if (missingReason !== null) {
    return NONEXISTENT_TIME_REASONS.has(missingReason) ? { ok: true, t0: null } : { ok: false, reason: 'freshness_unknown' };
  }
  const t0 = parseTime(value);
  return t0 === null ? { ok: false, reason: 'freshness_unknown' } : { ok: true, t0 };
}

// ─── Judgement state shared by steps 5-8 ──────────────────────────────────────

interface Judged {
  readonly request: PolicyEvaluationContext;
  readonly kind: PolicyActionKind;
  /** Write targets with exemptions removed; empty for other kinds. */
  readonly remaining: readonly string[];
  readonly evaluation: ExprEvaluation;
  readonly t0: number | null;
}

function draftOf(j: Judged, draft: Draft): PolicyEvaluation {
  return conclude(j.request, { exprResult: j.evaluation.result, trace: j.evaluation.trace, t0: j.t0, ...draft });
}

// ─── Step 5: obligation ───────────────────────────────────────────────────────

interface ObligationCheck {
  readonly acts: readonly CognitiveActId[];
  readonly customChecks: readonly string[];
  readonly unknownReason: string | null;
}

interface ActCheck {
  readonly met: boolean;
  readonly missingChecks: readonly string[];
  readonly unknownReason: string | null;
}

function checksOf(policy: RulePolicyV2, act: CognitiveActId): readonly string[] {
  return policy.obligation.customChecks.filter((check) => check.act === act).map((check) => check.id);
}

/** With the cross-check switch on, investigate and verify need a positive score from the host's comparison. */
function crossCheckHolds(requirement: boolean, act: CognitiveActId, record: Record<string, unknown>): boolean {
  if (!requirement || (act !== 'investigate' && act !== 'verify')) return true;
  const crossCheck = ownValue(record, 'crossCheck');
  const score = isRecord(crossCheck) ? ownValue(crossCheck, 'score') : null;
  return typeof score === 'number' && score > 0;
}

function escalateCheck(env: PolicyEnv): ActCheck {
  const resolution = env.designGateResolution;
  if (resolution === undefined || resolution === 'unknown') return { met: false, missingChecks: [], unknownReason: 'design_gate_unknown' };
  return { met: resolution === 'approved', missingChecks: [], unknownReason: null };
}

function selfReportedCheck(j: Judged, modeState: ModeStateFact, act: CognitiveActId): ActCheck {
  const { policy } = j.request;
  const required = checksOf(policy, act);
  const record = ownValue(modeState.acts, act);
  if (!isRecord(record)) return { met: false, missingChecks: required, unknownReason: null };
  const recordedAt = parseTime(ownValue(record, 'recordedAt'));
  if (recordedAt === null) return { met: false, missingChecks: [], unknownReason: 'declaration_time_unparseable' };
  if (j.t0 !== null && recordedAt <= j.t0) return { met: false, missingChecks: required, unknownReason: null };
  const answered = stringList(ownValue(record, 'customAnswerIds'));
  const missingChecks = required.filter((id) => !answered.includes(id));
  const crossOk = crossCheckHolds(policy.obligation.requireEvidenceCrossCheck, act, record);
  return { met: missingChecks.length === 0 && crossOk, missingChecks, unknownReason: null };
}

function checkAct(j: Judged, modeState: ModeStateFact, act: CognitiveActId): ActCheck {
  return act === 'escalate' ? escalateCheck(j.request.env) : selfReportedCheck(j, modeState, act);
}

function checkObligation(j: Judged, modeState: ModeStateFact): ObligationCheck {
  const acts: CognitiveActId[] = [];
  const customChecks: string[] = [];
  let unknownReason: string | null = null;
  for (const act of j.request.policy.obligation.acts) {
    const check = checkAct(j, modeState, act);
    if (check.unknownReason !== null) unknownReason ??= check.unknownReason;
    if (!check.met) acts.push(act);
    customChecks.push(...check.missingChecks);
  }
  return { acts, customChecks, unknownReason };
}

/** Times recorded for `ruleId` in `table`; `null` when the entry exists but is not a list of parseable times. */
function timesFor(table: unknown, ruleId: string): readonly number[] | null {
  if (!isRecord(table)) return null;
  const raw = ownValue(table, ruleId);
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const times: number[] = [];
  for (const item of raw) {
    const ms = parseTime(item);
    if (ms === null) return null;
    times.push(ms);
  }
  return times;
}

function newerThan(times: readonly number[], t0: number | null): number {
  return t0 === null ? times.length : times.filter((ms) => ms > t0).length;
}

// ─── Steps 6-7: enforcement tier and scope ────────────────────────────────────

type Tier = { readonly kind: 'tier'; readonly conclusion: 'observe' | 'remind' | 'block' | 'pushback' } | { readonly kind: 'unknown'; readonly reason: string };

function enforcementTier(j: Judged, modeState: ModeStateFact): Tier {
  const { start, escalateAfterReminders } = j.request.enforcement;
  if (start === 'observe') return { kind: 'tier', conclusion: 'observe' };
  if (start === 'block') return { kind: 'tier', conclusion: 'block' };
  if (start === 'pushback') return { kind: 'tier', conclusion: 'pushback' };
  if (escalateAfterReminders === null) return { kind: 'tier', conclusion: 'remind' };
  const reminders = timesFor(modeState.remindersByRule, j.request.env.ruleId);
  if (reminders === null) return { kind: 'unknown', reason: 'reminder_time_unparseable' };
  return { kind: 'tier', conclusion: newerThan(reminders, j.t0) >= escalateAfterReminders ? 'block' : 'remind' };
}

function registeredScope(modeState: ModeStateFact): readonly string[] {
  return stringList(modeState.scopePaths);
}

function findOutOfScope(j: Judged, modeState: ModeStateFact): readonly string[] {
  if (!j.request.policy.obligation.scope.enforce || j.kind !== 'write') return [];
  const scope = registeredScope(modeState);
  if (scope.length === 0) return [];
  const outside = j.remaining.filter((target) => !matchesAnyPrefix(target, scope));
  return outside.filter((target, index) => outside.indexOf(target) === index);
}

function usableModeState(j: Judged): ModeStateFact | null {
  const { modeState } = j.request;
  return modeState === undefined || modeState.status === 'unavailable' ? null : modeState;
}

function enforcedDraft(tier: Tier, reason: string, rest: Omit<Draft, 'conclusion' | 'reason'>): Draft {
  return tier.kind === 'unknown' ? unknownDraft(tier.reason, rest) : { conclusion: tier.conclusion, reason, ...rest };
}

/** Step 7 and 8: scope drift turns a met or untriggered result into the enforcement tier. */
function scopeCheck(j: Judged, fallback: Draft): PolicyEvaluation {
  const modeState = usableModeState(j);
  const outOfScope = modeState === null ? [] : findOutOfScope(j, modeState);
  if (modeState === null || outOfScope.length === 0) return draftOf(j, fallback);
  return draftOf(j, enforcedDraft(enforcementTier(j, modeState), 'scope_drift', { outOfScope }));
}

function judgeUnmet(j: Judged, modeState: ModeStateFact, obligation: ObligationCheck): PolicyEvaluation {
  const missing = { acts: obligation.acts, customChecks: obligation.customChecks };
  const waivers = timesFor(modeState.waiversByRule, j.request.env.ruleId);
  if (waivers === null) return draftOf(j, unknownDraft('waiver_time_unparseable', { missing }));
  if (newerThan(waivers, j.t0) > 0) return draftOf(j, { conclusion: 'waived', reason: 'waived', missing });
  const outOfScope = findOutOfScope(j, modeState);
  return draftOf(j, enforcedDraft(enforcementTier(j, modeState), 'obligation_unmet', { missing, outOfScope }));
}

function judgeObligation(j: Judged): PolicyEvaluation {
  const modeState = usableModeState(j);
  if (modeState === null) return draftOf(j, unknownDraft('mode_state_unavailable'));
  const obligation = checkObligation(j, modeState);
  const missing = { acts: obligation.acts, customChecks: obligation.customChecks };
  if (obligation.unknownReason !== null) return draftOf(j, unknownDraft(obligation.unknownReason, { missing }));
  if (obligation.acts.length === 0 && obligation.customChecks.length === 0) {
    return scopeCheck(j, { conclusion: 'satisfied', reason: 'obligation_satisfied' });
  }
  return judgeUnmet(j, modeState, obligation);
}

// ─── Evaluation entry ─────────────────────────────────────────────────────────

function notTriggered(request: PolicyEvaluationContext, reason: string): PolicyEvaluation {
  return conclude(request, { conclusion: 'not_triggered', reason });
}

function evaluateTrigger(request: PolicyEvaluationContext, facts: ExprFacts): ExprEvaluation {
  const folded = foldPolicyPrefixes(request.policy, request.env.platform);
  return evaluateExpression(folded.trigger, facts);
}

/** Step 3 false: the freshness base is only needed to count reminders for escalation; an unknown base counts the whole session. */
function judgeUntriggered(j: Judged): PolicyEvaluation {
  return scopeCheck(j, { conclusion: 'not_triggered', reason: 'trigger_false' });
}

interface Prepared {
  readonly kind: PolicyActionKind;
  readonly remaining: readonly string[];
  readonly facts: ExprFacts;
}

function evaluateTriggered(request: PolicyEvaluationContext, prepared: Prepared): PolicyEvaluation {
  const { kind, remaining, facts } = prepared;
  const evaluation = evaluateTrigger(request, facts);
  const base = resolveBase(request.policy, facts);
  const judged: Judged = { request, kind, remaining, evaluation, t0: base.ok ? base.t0 : null };
  if (evaluation.result === 'false') return judgeUntriggered(judged);
  if (evaluation.result === 'unknown') return draftOf(judged, unknownDraft('trigger_unknown'));
  if (!base.ok) return draftOf(judged, unknownDraft(base.reason));
  return judgeObligation(judged);
}

function evaluateChecked(request: PolicyEvaluationRequest): PolicyEvaluation {
  const { input, policy } = request;
  if (input.action.recoveryControl !== undefined) return notTriggered(request, 'recovery_control');
  const kind = actionKindOf(input);
  if (kind === null || !policy.appliesTo.includes(kind)) return notTriggered(request, 'action_kind_not_applicable');
  if (kind !== 'write') return evaluateTriggered(request, { kind, remaining: [], facts: request.facts });
  const targets = resolveTargets(request);
  if (targets.kind !== 'proven') return conclude(request, unknownDraft('target_unproven', { exprResult: 'unknown' }));
  if (targets.remaining.length === 0) return notTriggered(request, targets.all.length === 0 ? 'no_targets' : 'exempt');
  return evaluateTriggered(request, { kind, remaining: targets.remaining, facts: withRemainingTargets(request.facts, targets.remaining) });
}

function internalErrorNote(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return clip(text, MAX_ERROR_NOTE);
}

/**
 * Judge one tool call under one policy. Pure and total: an error inside the
 * judgement (for example a malformed `modeState`) becomes `unknown` with reason
 * `evaluator_internal_error` and the cause in `trace.notes`.
 */
export function evaluatePolicy(request: PolicyEvaluationRequest): PolicyEvaluation {
  try {
    return evaluateChecked(request);
  } catch (error: unknown) {
    const trace: ExprTrace = { conditions: [], unknownFacts: [], notes: [`internal_error: ${internalErrorNote(error)}`] };
    return {
      conclusion: 'unknown',
      exprResult: 'unknown',
      trace,
      missing: NO_MISSING,
      outOfScope: [],
      reason: 'evaluator_internal_error',
      sinceAt: null,
      selfAssessmentMismatch: false,
    };
  }
}

// ─── turn_end evaluation point ────────────────────────────────────────────────

export interface TurnEndEvaluationState {
  /** OpenClaw `agent_end.success`; only successful runs are turn-end evaluation points. */
  readonly success: boolean;
  /** The final assistant message contains no tool call. */
  readonly finalAssistantHasToolCall: boolean;
  /** PD-originated pushback launched this run; it is never evaluated again. */
  readonly triggeredByPushback: boolean;
}

export interface TurnEndPolicyEvaluationRequest extends PolicyEvaluationContext {
  readonly turn: TurnEndEvaluationState;
}

function evaluateTurnEndChecked(request: TurnEndPolicyEvaluationRequest): PolicyEvaluation {
  if (!request.turn.success) return notTriggered(request, 'agent_end_not_success');
  if (request.turn.finalAssistantHasToolCall) return notTriggered(request, 'final_assistant_has_tool_call');
  if (request.turn.triggeredByPushback) return notTriggered(request, 'pushback_triggered_turn');
  if (!request.policy.appliesTo.includes('turn_end')) return notTriggered(request, 'action_kind_not_applicable');
  return evaluateTriggered(request, { kind: 'turn_end', remaining: [], facts: request.facts });
}

/** Judge one successful final assistant turn under one turn_end policy. Pure and total. */
export function evaluateTurnEndPolicy(request: TurnEndPolicyEvaluationRequest): PolicyEvaluation {
  try {
    return evaluateTurnEndChecked(request);
  } catch (error: unknown) {
    const trace: ExprTrace = { conditions: [], unknownFacts: [], notes: [`internal_error: ${internalErrorNote(error)}`] };
    return {
      conclusion: 'unknown',
      exprResult: 'unknown',
      trace,
      missing: NO_MISSING,
      outOfScope: [],
      reason: 'evaluator_internal_error',
      sinceAt: null,
      selfAssessmentMismatch: false,
    };
  }
}

// ─── Mapping to RuleHostResult ────────────────────────────────────────────────

/**
 * Placeholder wording kept as the default of `toRuleHostResult` so evaluator tests
 * do not depend on the real texts. Production code must pass
 * `createPolicyMessageRenderer()` (policy-messages.ts) explicitly.
 */
export const MINIMAL_POLICY_MESSAGE_RENDERER: PolicyMessageRenderer = {
  block: (e, policy) => `[PD rule] ${policy.obligation.label}: missing ${e.missing.acts.join(',')}`,
  remind: (e, policy) => `[PD rule] ${policy.obligation.label}: remind, missing ${e.missing.acts.join(',')}`,
  scopeDrift: (e, policy) => `[PD rule] ${policy.obligation.label}: out of scope ${e.outOfScope.join(',')}`,
};

function renderContext(request: PolicyEvaluationContext, e: PolicyEvaluation): PolicyRenderContext {
  const { modeState, enforcement, env } = request;
  const used = modeState === undefined ? 0 : (timesFor(modeState.waiversByRule, env.ruleId) ?? []).length;
  const reminders = modeState === undefined ? [] : (timesFor(modeState.remindersByRule, env.ruleId) ?? []);
  return {
    ruleId: env.ruleId,
    remindersUsed: newerThan(reminders, e.sinceAt === null ? null : parseTime(e.sinceAt)),
    scopeRevision: modeState?.scopeRevision ?? null,
    locale: env.locale,
    enforcement,
    declareHint: modeState?.declareHint ?? null,
    waiveHint: modeState?.waiveHint ?? null,
    suggestedFile: modeState?.suggestedFile ?? null,
    waiversRemaining: Math.max(0, enforcement.waiverQuota - used),
  };
}

type Rendered = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly note: string };

function render(produce: () => string): Rendered {
  try {
    const text = produce();
    return typeof text === 'string' && text.length > 0 ? { ok: true, text } : { ok: false, note: 'renderer_returned_no_text' };
  } catch (error: unknown) {
    return { ok: false, note: internalErrorNote(error) };
  }
}

/** Bounded, value-free summary: ids, counts and project-relative keys only; never fact values or the trace. */
function diagnosticsOf(e: PolicyEvaluation, extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    policyEvaluated: true,
    conclusion: e.conclusion,
    policyReason: e.reason,
    exprResult: e.exprResult,
    missing: { acts: [...e.missing.acts], customChecks: [...e.missing.customChecks] },
    outOfScope: e.outOfScope.slice(0, MAX_DIAGNOSTIC_PATHS).map((path) => clip(path, MAX_DIAGNOSTIC_PATH)),
    selfAssessmentMismatch: e.selfAssessmentMismatch,
    sinceAt: e.sinceAt,
    ...extra,
  };
}

function enforcedText(e: PolicyEvaluation, request: PolicyEvaluationRequest, renderer: PolicyMessageRenderer): Rendered {
  const ctx = renderContext(request, e);
  const { policy } = request;
  if (e.conclusion === 'remind') {
    return render(() => (e.reason === 'scope_drift' ? renderer.scopeDrift(e, policy, ctx) : renderer.remind(e, policy, ctx)));
  }
  return render(() => (e.reason === 'scope_drift' ? renderer.scopeDrift(e, policy, ctx) : renderer.block(e, policy, ctx)));
}

function identity(request: PolicyEvaluationRequest): { readonly ruleId: string; readonly principleId: string } {
  return { ruleId: request.env.ruleId, principleId: request.policy.principleId };
}

function blockResult(e: PolicyEvaluation, request: PolicyEvaluationRequest, renderer: PolicyMessageRenderer): RuleHostResult {
  const rendered = enforcedText(e, request, renderer);
  const reason = rendered.ok ? rendered.text : `[PD rule] ${request.policy.obligation.label}: blocked (${e.reason})`;
  const extra = rendered.ok ? {} : { renderFault: rendered.note };
  return { decision: 'block', matched: true, reason, ...identity(request), diagnostics: diagnosticsOf(e, extra) };
}

function remindResult(e: PolicyEvaluation, request: PolicyEvaluationRequest, renderer: PolicyMessageRenderer): RuleHostResult {
  const rendered = enforcedText(e, request, renderer);
  if (!rendered.ok) {
    return { decision: 'allow', matched: false, reason: 'policy_remind_render_failed', ...identity(request), diagnostics: diagnosticsOf(e, { renderFault: rendered.note }) };
  }
  const advisory = clip(rendered.text, RULE_HOST_ADVISORY_MAX);
  return { decision: 'allow', matched: false, reason: 'policy_remind', advisory, ...identity(request), diagnostics: diagnosticsOf(e) };
}

/**
 * Map a judgement to the host contract: `block` -> block; `remind` -> allow with
 * `advisory`; everything else -> allow, `matched:false`. The message text comes
 * from `renderer`; a renderer that throws never changes the decision (a block
 * keeps blocking with a plain reason, a reminder degrades to a plain allow), and
 * the fault is recorded in `diagnostics.renderFault`.
 */
export function toRuleHostResult(
  e: PolicyEvaluation,
  request: PolicyEvaluationRequest,
  renderer: PolicyMessageRenderer = MINIMAL_POLICY_MESSAGE_RENDERER,
): RuleHostResult {
  if (e.conclusion === 'block') return blockResult(e, request, renderer);
  if (e.conclusion === 'remind') return remindResult(e, request, renderer);
  const reason = e.reason.length > 0 ? e.reason : e.conclusion;
  return { decision: 'allow', matched: false, reason, ...identity(request), diagnostics: diagnosticsOf(e) };
}
