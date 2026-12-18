/**
 * Generators and an independent reference model for the Policy_Evaluator
 * property tests (Properties 10, 11, 12, 24, 25).
 *
 * Nothing here calls into `policy-evaluator.ts` internals. The reference model
 * restates the judgement order of design.md section 11 in the plainest way it
 * can; it may call `evaluateExpression` (own property tests) for the trigger and
 * `effectiveExemptPrefixes` (own tests) to build the environment.
 *
 * All times are `BASE_MS + offset`; the offsets include 0 and +-1 ms so the
 * "strictly later than the freshness base" boundary is hit on most runs.
 */
import fc from 'fast-check';
import type { ModeStateFact } from '../../rule-context-v2.js';
import type { RuleHostInput } from '../../rule-host-contracts.js';
import type { CognitiveActId } from '../../rule-policy/cognitive-acts.js';
import type { PolicyConclusion, PolicyEnv, PolicyEvaluationRequest } from '../../rule-policy/policy-evaluator.js';
import { evaluateExpression, type Expr, type ExprFacts } from '../../rule-policy/rule-expression.js';
import { effectiveExemptPrefixes, type PolicyActionKind, type PolicyEnforcement, type RulePolicyV2 } from '../../rule-policy/rule-policy.js';
import { MODE_DECLARATION_EXEMPT_PREFIXES } from '../../rule-policy/mode-declaration.js';
import { materialize, slotsArb, validExprArb } from './rule-expression-generators.js';

// ─── Constants ────────────────────────────────────────────────────────────────

export const RULE_ID = 'rule-1';
export const OTHER_RULE_ID = 'rule-2';
export const BASE_MS = Date.parse('2026-01-01T10:00:00.000Z');
export const BUILTIN_EXEMPT: readonly string[] = MODE_DECLARATION_EXEMPT_PREFIXES;
export const HOUR_MS = 3_600_000;

export const SELF_ACTS: readonly CognitiveActId[] = ['clarify', 'investigate', 'weigh', 'anticipate', 'diagnose', 'scope', 'verify'];
export const ALL_ACTS: readonly CognitiveActId[] = [...SELF_ACTS, 'escalate'];
export const CHECK_IDS: readonly string[] = ['c0', 'c1', 'c2'];
export const TIME_FACTS = ['session.lastWriteAt', 'session.toolFailureStreakStartAt', 'session.previousHighImpactAt'] as const;
export const TARGET_POOL: readonly string[] = [
  'src/a.ts',
  'src/b/c.ts',
  'docs/x.md',
  '.principles/modes/s1.json',
  '.principles/modes/sub/s2.json',
  'srcx/a.ts',
  '.principles/modesx/a.json',
];
const NONEXISTENT_REASONS = ['no_previous_high_impact', 'no_failure_streak', 'no_write_in_session'] as const;
const OFFSETS = [-HOUR_MS, -1_000, -1, 0, 1, 1_000, HOUR_MS] as const;

export function iso(offsetMs: number): string {
  return new Date(BASE_MS + offsetMs).toISOString();
}

function unknownMarker(reason: string): { readonly unknown: true; readonly reason: string } {
  return { unknown: true, reason };
}

function isUnknownMarker(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Reflect.get(value, 'unknown') === true;
}

function markerReason(value: unknown): string {
  const reason: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'reason') : undefined;
  return typeof reason === 'string' ? reason : 'unknown';
}

/** Independent restatement of the largest valid JavaScript Date epoch-ms magnitude. */
const REFERENCE_MAX_TIME_MS = 8.64e15;

const ISO_TIME_WITH_ZONE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i;

function possibleCalendarDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= ([31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0);
}

function parseTimeValue(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string') {
    const match = ISO_TIME_WITH_ZONE.exec(value);
    if (match === null || !possibleCalendarDay(Number(match[1]), Number(match[2]), Number(match[3]))) return null;
  }
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms) <= REFERENCE_MAX_TIME_MS ? ms : null;
}

// ─── Options ──────────────────────────────────────────────────────────────────

export interface RequestOptions {
  /** `obligation`: a write that surely triggers, with a usable Mode_State and a parseable base. */
  readonly shape: 'general' | 'obligation';
  readonly allowEscalate: boolean;
  /** `random` lets the policy turn the cross-check switch on. */
  readonly crossCheck: 'random' | 'off';
  /** Unparseable time strings in registrations, waivers and reminders. */
  readonly garbageTimes: boolean;
  /** Remove the first obligation act from the registrations, so the obligation is surely unmet. */
  readonly firstActMissing: boolean;
  /** Drop this rule's own waivers. */
  readonly noOwnWaivers: boolean;
}

export const GENERAL: RequestOptions = {
  shape: 'general',
  allowEscalate: true,
  crossCheck: 'random',
  garbageTimes: true,
  firstActMissing: false,
  noOwnWaivers: false,
};

export const OBLIGATION: RequestOptions = { ...GENERAL, shape: 'obligation', allowEscalate: false, garbageTimes: false };

// ─── Arbitraries ──────────────────────────────────────────────────────────────

const offsetArb = fc.constantFrom(...OFFSETS);

const WRITES_AT_LEAST = (n: number): Expr => ({ cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: n } });
const FAILURES_AT_LEAST = (n: number): Expr => ({ cmp: '>=', left: { fact: 'session.toolFailureStreak' }, right: { const: n } });
export const ALWAYS_TRUE_TRIGGER: Expr = WRITES_AT_LEAST(1);
const TRIGGERS: readonly Expr[] = [
  WRITES_AT_LEAST(1),
  WRITES_AT_LEAST(2),
  WRITES_AT_LEAST(3),
  { cmp: '==', left: { fact: 'action.bashRisk' }, right: { const: 'dangerous' } },
  FAILURES_AT_LEAST(1),
  FAILURES_AT_LEAST(2),
  { and: [{ anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_commit', 'vcs_publish'] } }, { fact: 'session.hasWrites' }] },
  { anyUnder: { fact: 'action.targets' }, prefixes: ['Src/'] },
  { cmp: '>=', left: { countHistory: { outcome: ['failure'] }, window: 5 }, right: { const: 1 } },
];

interface PolicyParts {
  readonly acts: readonly CognitiveActId[];
  readonly checkSlots: readonly number[];
  readonly trigger: Expr;
  readonly freshAfter: RulePolicyV2['obligation']['freshAfter'];
  readonly scopeEnforce: boolean;
  readonly crossCheck: boolean;
  readonly appliesTo: readonly PolicyActionKind[];
  readonly extraExempt: readonly string[];
}

function policyOf(parts: PolicyParts): RulePolicyV2 {
  const acts = parts.scopeEnforce && !parts.acts.includes('scope') ? [...parts.acts.slice(0, 3), 'scope' as const] : parts.acts;
  const customChecks = parts.checkSlots.map((slot, index) => ({ id: `c${index}`, act: acts[slot % acts.length] ?? 'clarify', question: `question ${index}` }));
  return {
    version: 2,
    principleId: 'P-5',
    appliesTo: parts.appliesTo,
    trigger: parts.trigger,
    obligation: {
      label: 'Generated obligation',
      acts,
      customChecks,
      freshAfter: parts.freshAfter,
      scope: { enforce: parts.scopeEnforce },
      requireEvidenceCrossCheck: parts.crossCheck,
    },
    suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: parts.extraExempt,
    messages: { why: 'Generated policies need evidence first.' },
    tests: [],
  };
}

export function policyArb(options: RequestOptions): fc.Arbitrary<RulePolicyV2> {
  return fc
    .record({
      acts: fc.uniqueArray(fc.constantFrom(...(options.allowEscalate ? ALL_ACTS : SELF_ACTS)), { minLength: 1, maxLength: 4 }),
      checkSlots: fc.array(fc.nat(3), { maxLength: 3 }),
      trigger: fc.oneof({ weight: 3, arbitrary: fc.constantFrom(...TRIGGERS) }, { weight: 2, arbitrary: validExprArb }),
      freshAfter: fc.constantFrom<RulePolicyV2['obligation']['freshAfter']>('session', ...TIME_FACTS),
      scopeEnforce: fc.boolean(),
      crossCheck: options.crossCheck === 'off' ? fc.constant(false) : fc.boolean(),
      appliesTo: fc.subarray<PolicyActionKind>(['write', 'execute', 'agent', 'communicate'], { minLength: 1 }),
      extraExempt: fc.subarray(['docs/', 'src/b', 'Docs/', 'Src/B']),
    })
    .map(policyOf);
}

export const enforcementArb: fc.Arbitrary<PolicyEnforcement> = fc
  .record({
    start: fc.constantFrom<PolicyEnforcement['start']>('observe', 'remind', 'block'),
    threshold: fc.option(fc.integer({ min: 1, max: 5 }), { nil: null }),
    waiverQuota: fc.integer({ min: 0, max: 3 }),
  })
  .map(({ start, threshold, waiverQuota }) => ({ start, escalateAfterReminders: start === 'remind' ? threshold : null, waiverQuota }));

const numberFactArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 8, arbitrary: fc.integer({ min: 0, max: 5 }) },
  { weight: 1, arbitrary: fc.constant(unknownMarker('history_unavailable')) },
  { weight: 1, arbitrary: fc.constant(undefined) },
);

const timeFactArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 8, arbitrary: offsetArb.map(iso) },
  { weight: 3, arbitrary: offsetArb.map((offset) => BASE_MS + offset) },
  { weight: 1, arbitrary: fc.constant('2026-01-01T10:00:00+08:00') },
  { weight: 2, arbitrary: fc.constantFrom(...NONEXISTENT_REASONS).map(unknownMarker) },
  { weight: 1, arbitrary: fc.constant(unknownMarker('history_unavailable')) },
  { weight: 1, arbitrary: fc.constantFrom('not a time', '2026-01-01T10:00:00', '2026-01-01') },
  { weight: 1, arbitrary: fc.constantFrom(8.64e15 + 1, -8.64e15 - 1) },
  { weight: 1, arbitrary: fc.constant(undefined) },
);

function factsOf(parts: Readonly<Record<string, unknown>>): ExprFacts {
  const facts: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parts)) {
    if (value !== undefined) facts[key] = value;
  }
  return facts;
}

export const factsArb: fc.Arbitrary<ExprFacts> = fc
  .record({
    'session.writeTargets': numberFactArb,
    'session.toolFailureStreak': numberFactArb,
    'action.bashRisk': fc.constantFrom('dangerous', 'normal', undefined),
    'action.commandClasses': fc.option(fc.subarray(['vcs_commit', 'vcs_publish', 'vcs_rewrite']), { nil: undefined }),
    'session.hasWrites': fc.option(fc.boolean(), { nil: undefined }),
    'session.lastWriteAt': timeFactArb,
    'session.toolFailureStreakStartAt': timeFactArb,
    'session.previousHighImpactAt': timeFactArb,
  })
  .map(factsOf);

function sortedTimes(offsets: readonly number[]): string[] {
  return [...offsets].sort((a, b) => a - b).map(iso);
}

const badTimeStringArb = fc.constantFrom('not a time', '2026-01-01T10:00:00', '2026-01-01');

function timeListArb(garbage: boolean): fc.Arbitrary<readonly string[]> {
  const plain = fc.array(offsetArb, { maxLength: 4 }).map(sortedTimes);
  if (!garbage) return plain;
  return fc.oneof(
    { weight: 6, arbitrary: plain },
    { weight: 1, arbitrary: fc.tuple(plain, badTimeStringArb).map(([list, bad]) => [...list, bad]) },
  );
}

type ActRecord = NonNullable<ModeStateFact['acts'][CognitiveActId]>;

function actRecordArb(garbage: boolean): fc.Arbitrary<ActRecord> {
  const at: fc.Arbitrary<string> = garbage ? fc.oneof({ weight: 9, arbitrary: offsetArb.map(iso) }, { weight: 1, arbitrary: badTimeStringArb }) : offsetArb.map(iso);
  return fc
    .record({
      recordedAt: at,
      answers: fc.subarray([...CHECK_IDS, 'zz']),
      score: fc.option(fc.constantFrom<number | null>(null, 0, 1), { nil: undefined }),
    })
    .map(({ recordedAt, answers, score }) => {
      const record: ActRecord = { recordedAt, revision: 1, customAnswerIds: answers };
      if (score !== undefined) record.crossCheck = { kind: 'reference', score };
      return record;
    });
}

export function modeStateArb(garbage: boolean): fc.Arbitrary<ModeStateFact> {
  return fc
    .record({
      status: fc.oneof({ weight: 10, arbitrary: fc.constant<ModeStateFact['status']>('declared') }, { weight: 1, arbitrary: fc.constant<ModeStateFact['status']>('absent') }, { weight: 1, arbitrary: fc.constant<ModeStateFact['status']>('unavailable') }),
      records: fc.array(fc.option(actRecordArb(garbage), { nil: undefined, freq: 3 }), { minLength: ALL_ACTS.length, maxLength: ALL_ACTS.length }),
      scopePaths: fc.oneof(fc.constant(null), fc.subarray(['src/', 'src/a.ts', 'docs', '.principles/modes', 'Src/', 'Docs']).map((list): readonly string[] => list)),
      situation: fc.constantFrom<ModeStateFact['latestSituationClass']>(null, 'routine'),
      ownWaivers: fc.option(timeListArb(garbage), { nil: undefined }),
      otherWaivers: timeListArb(false),
      ownReminders: fc.option(timeListArb(garbage), { nil: undefined }),
      otherReminders: timeListArb(false),
    })
    .map((parts) => {
      const acts: ModeStateFact['acts'] = {};
      ALL_ACTS.forEach((id, index) => {
        const record = parts.records[index];
        if (record !== undefined) acts[id] = record;
      });
      return {
        version: 1,
        status: parts.status,
        acts,
        scopePaths: parts.scopePaths,
        scopeRevision: parts.scopePaths === null ? null : 1,
        latestSituationClass: parts.situation,
        waiversByRule: { [OTHER_RULE_ID]: parts.otherWaivers, ...(parts.ownWaivers === undefined ? {} : { [RULE_ID]: parts.ownWaivers }) },
        remindersByRule: { [OTHER_RULE_ID]: parts.otherReminders, ...(parts.ownReminders === undefined ? {} : { [RULE_ID]: parts.ownReminders }) },
        declareHint: 'pd mode declare --file plan.json',
        waiveHint: 'pd mode waive --reason "..."',
        suggestedFile: '.principles/modes/s1.json',
      };
    });
}

export function inputOf(parts: {
  readonly kind: RuleHostInput['action']['canonicalKind'];
  readonly targets: readonly string[] | undefined;
  readonly recovery: RuleHostInput['action']['recoveryControl'];
}): RuleHostInput {
  return {
    action: {
      toolName: 'edit',
      normalizedPath: 'src/a.ts',
      paramsSummary: {},
      ...(parts.kind === undefined ? {} : { canonicalKind: parts.kind }),
      ...(parts.targets === undefined ? {} : { targetPaths: parts.targets }),
      ...(parts.recovery === undefined ? {} : { recoveryControl: parts.recovery }),
    },
    workspace: { isRiskPath: false },
    session: { sessionId: 's1' },
    evolution: { epTier: 0 },
    derived: { estimatedLineChanges: 1, bashRisk: 'normal' },
  };
}

export const inputArb: fc.Arbitrary<RuleHostInput> = fc
  .record({
    kind: fc.oneof(
      { weight: 6, arbitrary: fc.constant<RuleHostInput['action']['canonicalKind']>('write') },
      { weight: 1, arbitrary: fc.constant<RuleHostInput['action']['canonicalKind']>('execute') },
      { weight: 1, arbitrary: fc.constant<RuleHostInput['action']['canonicalKind']>('agent') },
      { weight: 1, arbitrary: fc.constant<RuleHostInput['action']['canonicalKind']>('communicate') },
      { weight: 1, arbitrary: fc.constant<RuleHostInput['action']['canonicalKind']>('read') },
      { weight: 1, arbitrary: fc.constant<RuleHostInput['action']['canonicalKind']>(undefined) },
    ),
    targets: fc.oneof({ weight: 12, arbitrary: fc.array(fc.constantFrom(...TARGET_POOL), { maxLength: 3 }) }, { weight: 1, arbitrary: fc.constant(undefined) }),
    recovery: fc.oneof(
      { weight: 12, arbitrary: fc.constant(undefined) },
      { weight: 1, arbitrary: fc.constantFrom<NonNullable<RuleHostInput['action']['recoveryControl']>>('pd_status', 'rulecode_deactivate', 'mode_declare', 'mode_waive') },
    ),
  })
  .map(({ kind, targets, recovery }) => inputOf({ kind, targets, recovery }));

function envOf(policy: RulePolicyV2, parts: { readonly hostDefault: readonly string[]; readonly gate: string | undefined; readonly platform: string }): PolicyEnv {
  return {
    locale: 'en',
    platform: parts.platform,
    ruleId: RULE_ID,
    effectiveExemptPrefixes: effectiveExemptPrefixes(policy, { builtin: BUILTIN_EXEMPT, hostDefault: parts.hostDefault }),
    designGateResolution: parts.gate,
  };
}

/** Make the request surely triggered, with a usable Mode_State and a parseable freshness base. */
function toObligationShape(request: PolicyEvaluationRequest): PolicyEvaluationRequest {
  const policy: RulePolicyV2 = {
    ...request.policy,
    appliesTo: ['write', 'execute', 'agent', 'communicate'],
    trigger: ALWAYS_TRUE_TRIGGER,
    extraExemptPrefixes: ['docs/', 'src/b'],
  };
  const facts: Record<string, unknown> = { ...request.facts, 'session.writeTargets': 3 };
  if (policy.obligation.freshAfter !== 'session') facts[policy.obligation.freshAfter] = iso(0);
  const modeState = request.modeState === undefined ? undefined : { ...request.modeState, status: 'declared' as const };
  return {
    ...request,
    policy,
    facts,
    input: inputOf({ kind: 'write', targets: ['src/a.ts'], recovery: undefined }),
    modeState,
    env: { ...request.env, effectiveExemptPrefixes: effectiveExemptPrefixes(policy, { builtin: BUILTIN_EXEMPT, hostDefault: [] }) },
  };
}

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

function adjustModeState(request: PolicyEvaluationRequest, options: RequestOptions): PolicyEvaluationRequest {
  const { modeState, policy } = request;
  if (modeState === undefined) return request;
  let next: ModeStateFact = modeState;
  const [first] = policy.obligation.acts;
  if (options.firstActMissing && first !== undefined) next = { ...next, acts: withoutKey(next.acts, first) };
  if (options.noOwnWaivers) next = { ...next, waiversByRule: withoutKey(next.waiversByRule, RULE_ID) };
  return { ...request, modeState: next };
}

export function requestArb(options: RequestOptions = GENERAL): fc.Arbitrary<PolicyEvaluationRequest> {
  const present = modeStateArb(options.garbageTimes);
  const modeState: fc.Arbitrary<ModeStateFact | undefined> =
    options.shape === 'obligation' ? present : fc.oneof({ weight: 12, arbitrary: present }, { weight: 1, arbitrary: fc.constant(undefined) });
  return fc
    .record({
      policy: policyArb(options),
      enforcement: enforcementArb,
      input: inputArb,
      facts: factsArb,
      expressionFacts: slotsArb,
      modeState,
      hostDefault: fc.subarray(['docs/', 'src/']),
      gate: fc.constantFrom<string | undefined>('approved', 'pending', 'unknown', undefined),
      platform: fc.constantFrom('linux', 'win32'),
    })
    .map(({ policy, enforcement, input, facts, expressionFacts, modeState: mode, hostDefault, gate, platform }) => {
      const mergedFacts: ExprFacts = { ...materialize(expressionFacts), ...facts };
      const base: PolicyEvaluationRequest = { policy, enforcement, input, facts: mergedFacts, modeState: mode, env: envOf(policy, { hostDefault, gate, platform }) };
      return adjustModeState(options.shape === 'obligation' ? toObligationShape(base) : base, options);
    });
}

// ─── Reference model ──────────────────────────────────────────────────────────

export interface Reference {
  readonly conclusion: PolicyConclusion;
  readonly reason: string;
  readonly missing: { readonly acts: readonly CognitiveActId[]; readonly customChecks: readonly string[] };
}

function within(key: string, prefix: string): boolean {
  const stripped = prefix.replace(/\/+$/, '');
  return stripped.length > 0 && (key === stripped || key.startsWith(`${stripped}/`));
}

/** Own-key shape test that narrows a union, kept local so the reference does not import production helpers. */
function has<K extends string, T extends object>(value: T, key: K): value is Extract<T, Readonly<Record<K, unknown>>> {
  return Object.hasOwn(value, key);
}

function foldPrefixesForPlatform(prefixes: readonly string[], platform: string): readonly string[] {
  return platform === 'win32' ? prefixes.map((prefix) => prefix.toLowerCase()) : prefixes;
}

function foldTriggerForPlatform(expr: Expr, platform: string): Expr {
  if (platform !== 'win32') return expr;
  const walk = (node: Expr): Expr => {
    if (has(node, 'and')) return { and: node.and.map(walk) };
    if (has(node, 'or')) return { or: node.or.map(walk) };
    if (has(node, 'not')) return { not: walk(node.not) };
    if (has(node, 'cmp')) return { cmp: node.cmp, left: walk(node.left), right: walk(node.right) };
    if (has(node, 'in')) return { in: walk(node.in), list: walk(node.list) };
    if (has(node, 'anyIn')) return { anyIn: walk(node.anyIn), list: walk(node.list) };
    if (has(node, 'anyUnder')) return { anyUnder: walk(node.anyUnder), prefixes: node.prefixes.map((prefix) => prefix.toLowerCase()) };
    if (has(node, 'allUnder')) return { allUnder: walk(node.allUnder), prefixes: node.prefixes.map((prefix) => prefix.toLowerCase()) };
    if (has(node, 'countHistory')) {
      const filter = node.countHistory;
      const countHistory = filter.under === undefined ? filter : { ...filter, under: filter.under.map((prefix) => prefix.toLowerCase()) };
      return node.window === undefined ? { countHistory } : { countHistory, window: node.window };
    }
    return node;
  };
  return walk(expr);
}

function outcome(conclusion: PolicyConclusion, reason: string, missing: Reference['missing'] = { acts: [], customChecks: [] }): Reference {
  return { conclusion, reason, missing };
}

type Base = { readonly ok: true; readonly t0: number | null } | { readonly ok: false };

/** The freshness base t0 in epoch ms (null: the session start), or not usable. */
export function referenceBase(policy: RulePolicyV2, facts: ExprFacts): Base {
  const fresh = policy.obligation.freshAfter;
  if (fresh === 'session') return { ok: true, t0: null };
  const value: unknown = facts[fresh];
  if (isUnknownMarker(value)) return (NONEXISTENT_REASONS as readonly string[]).includes(markerReason(value)) ? { ok: true, t0: null } : { ok: false };
  const ms = parseTimeValue(value);
  return ms === null ? { ok: false } : { ok: true, t0: ms };
}

/** Is `time` later than the base (a null base accepts every time)? */
export function laterThanBase(time: number, t0: number | null): boolean {
  return t0 === null || time > t0;
}

interface ActJudgement {
  readonly met: boolean;
  readonly checks: readonly string[];
  readonly unknown: string | null;
}

function judgeAct(request: PolicyEvaluationRequest, act: CognitiveActId, t0: number | null): ActJudgement {
  const { policy, env, modeState } = request;
  if (act === 'escalate') {
    const gate = env.designGateResolution;
    if (gate === undefined || gate === 'unknown') return { met: false, checks: [], unknown: 'design_gate_unknown' };
    return { met: gate === 'approved', checks: [], unknown: null };
  }
  const required = policy.obligation.customChecks.filter((check) => check.act === act).map((check) => check.id);
  const record = modeState?.acts[act];
  if (record === undefined) return { met: false, checks: required, unknown: null };
  const at = parseTimeValue(record.recordedAt);
  if (at === null) return { met: false, checks: [], unknown: 'declaration_time_unparseable' };
  if (!laterThanBase(at, t0)) return { met: false, checks: required, unknown: null };
  const unanswered = required.filter((id) => !record.customAnswerIds.includes(id));
  const crossNeeded = policy.obligation.requireEvidenceCrossCheck && (act === 'investigate' || act === 'verify');
  const score = record.crossCheck?.score;
  const crossOk = !crossNeeded || (typeof score === 'number' && score > 0);
  return { met: unanswered.length === 0 && crossOk, checks: unanswered, unknown: null };
}

/** Parsed times of one list; null when any entry is not a time. */
function parseAll(list: readonly string[] | undefined): readonly number[] | null {
  const times = (list ?? []).map((item) => parseTimeValue(item));
  return times.some((time) => time === null) ? null : times as readonly number[];
}

function tierOf(request: PolicyEvaluationRequest, t0: number | null, why: { readonly reason: string; readonly missing: Reference['missing'] }): Reference {
  const { reason, missing } = why;
  const { enforcement, modeState } = request;
  if (enforcement.start === 'observe') return outcome('observe', reason, missing);
  if (enforcement.start === 'block') return outcome('block', reason, missing);
  if (enforcement.start === 'pushback') return outcome('pushback', reason, missing);
  const threshold = enforcement.escalateAfterReminders;
  if (threshold === null) return outcome('remind', reason, missing);
  const reminders = parseAll(modeState?.remindersByRule[RULE_ID]);
  if (reminders === null) return outcome('unknown', 'reminder_time_unparseable', missing);
  const live = reminders.filter((time) => laterThanBase(time, t0)).length;
  return outcome(live >= threshold ? 'block' : 'remind', reason, missing);
}

function writeTargets(request: PolicyEvaluationRequest): readonly string[] {
  return request.input.action.targetPaths ?? [];
}

function drifted(request: PolicyEvaluationRequest, remaining: readonly string[]): boolean {
  const { policy, modeState, env } = request;
  if (!policy.obligation.scope.enforce || request.input.action.canonicalKind !== 'write') return false;
  const scope = foldPrefixesForPlatform(modeState?.scopePaths ?? [], env.platform);
  return scope.length > 0 && remaining.some((target) => !scope.some((prefix) => within(target, prefix)));
}

function judgeObligation(request: PolicyEvaluationRequest, remaining: readonly string[], t0: number | null): Reference {
  const judgements = request.policy.obligation.acts.map((act) => ({ act, ...judgeAct(request, act, t0) }));
  const missing = {
    acts: judgements.filter((entry) => !entry.met).map((entry) => entry.act),
    customChecks: judgements.flatMap((entry) => entry.checks),
  };
  const unknown = judgements.find((entry) => entry.unknown !== null)?.unknown;
  if (unknown !== undefined && unknown !== null) return outcome('unknown', unknown, missing);
  if (missing.acts.length === 0 && missing.customChecks.length === 0) {
    return drifted(request, remaining) ? tierOf(request, t0, { reason: 'scope_drift', missing }) : outcome('satisfied', 'obligation_satisfied');
  }
  const waivers = parseAll(request.modeState?.waiversByRule[RULE_ID]);
  if (waivers === null) return outcome('unknown', 'waiver_time_unparseable', missing);
  if (waivers.some((time) => laterThanBase(time, t0))) return outcome('waived', 'waived', missing);
  return tierOf(request, t0, { reason: 'obligation_unmet', missing });
}

/**
 * Plain restatement of the design section 11 order. Plain English: skip a
 * recovery marker or a kind the policy does not cover; a write with unproven
 * targets is unknown and one with only exempt targets is not triggered; then
 * the trigger, the base time, the obligation, a waiver, the enforcement tier.
 */
export function referenceJudge(request: PolicyEvaluationRequest): Reference {
  const { policy, input, env, modeState } = request;
  const kind = input.action.canonicalKind;
  if (input.action.recoveryControl !== undefined) return outcome('not_triggered', 'recovery_control');
  if ((kind !== 'write' && kind !== 'execute' && kind !== 'agent' && kind !== 'communicate') || !policy.appliesTo.includes(kind)) return outcome('not_triggered', 'action_kind_not_applicable');
  let remaining: readonly string[] = [];
  if (kind === 'write') {
    if (input.action.targetPaths === undefined) return outcome('unknown', 'target_unproven');
    const all = writeTargets(request);
    const exempt = foldPrefixesForPlatform(env.effectiveExemptPrefixes, env.platform);
    remaining = all.filter((target) => !exempt.some((prefix) => within(target, prefix)));
    if (remaining.length === 0) return outcome('not_triggered', all.length === 0 ? 'no_targets' : 'exempt');
  }
  const usable = modeState !== undefined && modeState.status !== 'unavailable';
  const base = referenceBase(policy, request.facts);
  const t0 = base.ok ? base.t0 : null;
  const triggerFacts = kind === 'write' && !isUnknownMarker(request.facts['action.targets'])
    ? { ...request.facts, 'action.targets': remaining }
    : request.facts;
  const trigger = evaluateExpression(foldTriggerForPlatform(policy.trigger, env.platform), triggerFacts).result;
  if (trigger === 'false') {
    return usable && drifted(request, remaining) ? tierOf(request, t0, { reason: 'scope_drift', missing: { acts: [], customChecks: [] } }) : outcome('not_triggered', 'trigger_false');
  }
  if (trigger === 'unknown') return outcome('unknown', 'trigger_unknown');
  if (!base.ok) return outcome('unknown', 'freshness_unknown');
  if (!usable) return outcome('unknown', 'mode_state_unavailable');
  return judgeObligation(request, remaining, t0);
}
