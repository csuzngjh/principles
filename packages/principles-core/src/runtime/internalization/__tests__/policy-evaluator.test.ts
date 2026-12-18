/**
 * Policy_Evaluator examples (Requirement 10, 12, 18.3; design.md §11), one block
 * per judgement step, plus the RuleHostResult mapping and a small reference-model
 * cross-check of `missing`. Property tests are tasks 15.2-15.6.
 */
import { describe, it, expect } from 'vitest';
import type { ModeStateFact, RuleContextV2 } from '../rule-context-v2.js';
import type { RuleHostInput } from '../rule-host-contracts.js';
import { validateRuleHostResult } from '../rule-host-validator.js';
import type { CognitiveActId } from '../rule-policy/cognitive-acts.js';
import {
  MINIMAL_POLICY_MESSAGE_RENDERER,
  evaluatePolicy,
  toRuleHostResult,
  type PolicyEnv,
  type PolicyEvaluationRequest,
  type PolicyMessageRenderer,
  type PolicyRenderContext,
} from '../rule-policy/policy-evaluator.js';
import type { Expr, ExprFacts } from '../rule-policy/rule-expression.js';
import type { PolicyEnforcement, RulePolicyV2 } from '../rule-policy/rule-policy.js';

// ─── Builders ─────────────────────────────────────────────────────────────────

const RULE_ID = 'rule-1';
const T0 = '2026-01-01T10:00:00.000Z';
const BEFORE = '2026-01-01T09:00:00.000Z';
const AFTER = '2026-01-01T11:00:00.000Z';
const BASE_FACT = 'session.previousHighImpactAt';
const BIG_CHANGE: Expr = { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } };
const TRIGGERING: ExprFacts = { 'session.writeTargets': 4 };

function makePolicy(over: {
  trigger?: Expr;
  appliesTo?: RulePolicyV2['appliesTo'];
  acts?: readonly CognitiveActId[];
  customChecks?: RulePolicyV2['obligation']['customChecks'];
  freshAfter?: RulePolicyV2['obligation']['freshAfter'];
  scopeEnforce?: boolean;
  crossCheck?: boolean;
} = {}): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'P-5',
    appliesTo: over.appliesTo ?? ['write'],
    trigger: over.trigger ?? BIG_CHANGE,
    obligation: {
      label: 'Large change',
      acts: over.acts ?? ['investigate'],
      customChecks: over.customChecks ?? [],
      freshAfter: over.freshAfter ?? 'session',
      scope: { enforce: over.scopeEnforce ?? false },
      requireEvidenceCrossCheck: over.crossCheck ?? false,
    },
    suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'Large edits need a look at the surroundings first.' },
    tests: [],
  };
}

function makeInput(over: { kind?: RuleHostInput['action']['canonicalKind']; targetPaths?: readonly string[] | null; recoveryControl?: 'mode_declare' } = {}): RuleHostInput {
  const targetPaths = over.targetPaths === undefined ? ['src/a.ts'] : over.targetPaths;
  return {
    action: {
      toolName: 'edit',
      normalizedPath: 'src/a.ts',
      paramsSummary: {},
      canonicalKind: over.kind ?? 'write',
      ...(targetPaths === null ? {} : { targetPaths }),
      ...(over.recoveryControl === undefined ? {} : { recoveryControl: over.recoveryControl }),
    },
    workspace: { isRiskPath: false },
    session: { sessionId: 's1' },
    evolution: { epTier: 0 },
    derived: { estimatedLineChanges: 1, bashRisk: 'normal' },
  };
}

type ActRecord = NonNullable<ModeStateFact['acts'][CognitiveActId]>;

function act(recordedAt: string, over: Partial<ActRecord> = {}): ActRecord {
  return { recordedAt, revision: 1, customAnswerIds: [], ...over };
}

function makeModeState(over: Partial<ModeStateFact> = {}): ModeStateFact {
  return {
    version: 1,
    status: 'declared',
    acts: {},
    scopePaths: null,
    scopeRevision: null,
    latestSituationClass: null,
    waiversByRule: {},
    remindersByRule: {},
    declareHint: 'pd mode declare --file plan.json',
    waiveHint: 'pd mode waive --reason "..."',
    suggestedFile: '.principles/modes/s1.json',
    ...over,
  };
}

function makeEnv(over: Partial<PolicyEnv> = {}): PolicyEnv {
  return { locale: 'en', platform: 'linux', ruleId: RULE_ID, effectiveExemptPrefixes: [], ...over };
}

function request(over: {
  policy?: RulePolicyV2;
  enforcement?: Partial<PolicyEnforcement>;
  input?: RuleHostInput;
  facts?: ExprFacts;
  modeState?: ModeStateFact | null;
  env?: Partial<PolicyEnv>;
} = {}): PolicyEvaluationRequest {
  return {
    policy: over.policy ?? makePolicy(),
    enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1, ...over.enforcement },
    input: over.input ?? makeInput(),
    facts: over.facts ?? TRIGGERING,
    modeState: over.modeState === null ? undefined : (over.modeState ?? makeModeState()),
    env: makeEnv(over.env),
  };
}

function run(over: Parameters<typeof request>[0] = {}): ReturnType<typeof evaluatePolicy> {
  return evaluatePolicy(request(over));
}

// ─── Steps 1-2: applicability and targets ─────────────────────────────────────

describe('step 1: Recovery_Marker and action kind', () => {
  it('a Recovery_Marker is never judged', () => {
    const e = run({ input: makeInput({ recoveryControl: 'mode_declare' }) });
    expect(e).toMatchObject({ conclusion: 'not_triggered', reason: 'recovery_control' });
  });

  it('a kind outside appliesTo is not triggered, and so are kinds a policy can never cover', () => {
    expect(run({ input: makeInput({ kind: 'execute' }) })).toMatchObject({ conclusion: 'not_triggered', reason: 'action_kind_not_applicable' });
    expect(run({ input: makeInput({ kind: 'read' }) }).conclusion).toBe('not_triggered');
    expect(run({ input: makeInput({ kind: 'other' }) }).conclusion).toBe('not_triggered');
  });

  it('an action without a canonical kind is not applicable', () => {
    const input = makeInput();
    const { canonicalKind: _unused, ...action } = input.action;
    expect(run({ input: { ...input, action } }).reason).toBe('action_kind_not_applicable');
  });

  it('execute and agent actions skip the target step', () => {
    const policy = makePolicy({ appliesTo: ['execute', 'agent'] });
    expect(run({ policy, input: makeInput({ kind: 'execute', targetPaths: null }) }).conclusion).toBe('block');
    expect(run({ policy, input: makeInput({ kind: 'agent', targetPaths: null }) }).conclusion).toBe('block');
  });
});

describe('step 2: write targets', () => {
  it('a write whose targets were not proven is unknown, never enforced', () => {
    const e = run({ input: makeInput({ targetPaths: null }) });
    expect(e).toMatchObject({ conclusion: 'unknown', reason: 'target_unproven', exprResult: 'unknown' });
  });

  it('a target list that is not a list of strings is unproven', () => {
    const base = makeInput();
    const input: RuleHostInput = JSON.parse(JSON.stringify({ ...base, action: { ...base.action, targetPaths: ['a', 3] } }));
    expect(run({ input }).reason).toBe('target_unproven');
  });

  it('all targets exempt is not triggered; an empty list says so', () => {
    expect(run({ input: makeInput({ targetPaths: ['docs/a.md', 'docs/b.md'] }), env: { effectiveExemptPrefixes: ['docs/'] } })).toMatchObject({
      conclusion: 'not_triggered',
      reason: 'exempt',
    });
    expect(run({ input: makeInput({ targetPaths: [] }) })).toMatchObject({ conclusion: 'not_triggered', reason: 'no_targets' });
  });

  it('the trigger sees only the non-exempt targets', () => {
    const policy = makePolicy({ trigger: { anyUnder: { fact: 'action.targets' }, prefixes: ['docs/'] } });
    const input = makeInput({ targetPaths: ['docs/a.md', 'src/a.ts'] });
    const facts: ExprFacts = { 'action.targets': ['docs/a.md', 'src/a.ts'] };
    expect(run({ policy, input, facts }).conclusion).toBe('block');
    expect(run({ policy, input, facts, env: { effectiveExemptPrefixes: ['docs/'] } })).toMatchObject({ conclusion: 'not_triggered', reason: 'trigger_false' });
  });

  it('leaves an unknown action.targets fact unknown', () => {
    const policy = makePolicy({ trigger: { anyUnder: { fact: 'action.targets' }, prefixes: ['src/'] } });
    const facts: ExprFacts = { 'action.targets': { unknown: true, reason: 'targets_limit_exceeded' } };
    expect(run({ policy, facts })).toMatchObject({ conclusion: 'unknown', reason: 'trigger_unknown' });
  });

  it('a large write inside the input cap still triggers — big actions must not escape enforcement', () => {
    // PR #3079 review regression: a targets x prefixes scan charged to the AST step
    // budget degraded this exact shape to `unknown` (41 targets x 5 prefixes costs 205
    // against a 200-step budget), so the largest writes — the riskiest ones — silently
    // escaped every rule whose trigger scans the target list.
    const prefixes = ['src/', 'docs/', 'scripts/', 'packages/', 'test/'];
    const policy = makePolicy({ trigger: { anyUnder: { fact: 'action.targets' }, prefixes } });
    const targets = ['src/x.ts', ...Array.from({ length: 40 }, (_, i) => `misc/file${i}.md`)];
    const input = makeInput({ targetPaths: targets });
    const facts: ExprFacts = { 'action.targets': targets };
    expect(run({ policy, input, facts })).toMatchObject({ conclusion: 'block', exprResult: 'true' });
  });
});

// ─── Step 3: trigger ──────────────────────────────────────────────────────────

describe('step 3: trigger expression', () => {
  it('false is not triggered', () => {
    expect(run({ facts: { 'session.writeTargets': 1 } })).toMatchObject({ conclusion: 'not_triggered', reason: 'trigger_false', exprResult: 'false' });
  });

  it('unknown is unknown and carries the unknown facts', () => {
    const e = run({ facts: {} });
    expect(e).toMatchObject({ conclusion: 'unknown', reason: 'trigger_unknown', exprResult: 'unknown' });
    expect(e.trace.unknownFacts.map((source) => source.id)).toEqual(['session.writeTargets']);
  });

  it('true carries the conditions that made it true', () => {
    const e = run({ modeState: makeModeState({ acts: { investigate: act(AFTER) } }) });
    expect(e.exprResult).toBe('true');
    expect(e.trace.conditions).toHaveLength(1);
  });
});

// ─── Step 4: freshness base ───────────────────────────────────────────────────

describe('step 4: freshness base', () => {
  const policy = makePolicy({ freshAfter: BASE_FACT });
  const declared = (recordedAt: string): ModeStateFact => makeModeState({ acts: { investigate: act(recordedAt) } });
  const facts = (value: ExprFacts[typeof BASE_FACT]): ExprFacts => ({ ...TRIGGERING, [BASE_FACT]: value });

  it('"session" has no base time', () => {
    expect(run({ modeState: declared(BEFORE) })).toMatchObject({ conclusion: 'satisfied', sinceAt: null });
  });

  it('a time fact is the base: only a later declaration counts, equal time does not', () => {
    expect(run({ policy, facts: facts(T0), modeState: declared(AFTER) })).toMatchObject({ conclusion: 'satisfied', sinceAt: T0 });
    expect(run({ policy, facts: facts(T0), modeState: declared(BEFORE) }).conclusion).toBe('block');
    const equal = run({ policy, facts: facts(T0), modeState: declared(T0) });
    expect(equal.conclusion).toBe('block');
    expect(equal.missing.acts).toEqual(['investigate']);
  });

  it('a numeric time fact is epoch milliseconds', () => {
    const e = run({ policy, facts: facts(Date.parse(T0)), modeState: declared(AFTER) });
    expect(e).toMatchObject({ conclusion: 'satisfied', sinceAt: T0 });
  });

  it('"never happened" unknowns mean the session start', () => {
    for (const reason of ['no_previous_high_impact', 'no_failure_streak', 'no_write_in_session']) {
      const e = run({ policy, facts: facts({ unknown: true, reason }), modeState: declared(BEFORE) });
      expect(e).toMatchObject({ conclusion: 'satisfied', sinceAt: null });
    }
  });

  it('any other unknown, a missing value or an unparseable time is unknown', () => {
    const modeState = declared(AFTER);
    for (const value of [{ unknown: true as const, reason: 'scan_limit_reached' }, 'not a time', Number.NaN]) {
      expect(run({ policy, facts: facts(value), modeState })).toMatchObject({ conclusion: 'unknown', reason: 'freshness_unknown' });
    }
    expect(run({ policy, facts: TRIGGERING, modeState })).toMatchObject({ conclusion: 'unknown', reason: 'freshness_unknown' });
  });
});

// ─── Step 5: obligation ───────────────────────────────────────────────────────

describe('step 5: obligation', () => {
  it('mode state missing or unavailable is unknown', () => {
    expect(run({ modeState: null })).toMatchObject({ conclusion: 'unknown', reason: 'mode_state_unavailable' });
    expect(run({ modeState: makeModeState({ status: 'unavailable' }) })).toMatchObject({ conclusion: 'unknown', reason: 'mode_state_unavailable' });
  });

  it('nothing registered (absent) misses every act', () => {
    const policy = makePolicy({ acts: ['investigate', 'verify'] });
    const e = run({ policy, modeState: makeModeState({ status: 'absent' }) });
    expect(e).toMatchObject({ conclusion: 'block', reason: 'obligation_unmet' });
    expect(e.missing.acts).toEqual(['investigate', 'verify']);
  });

  it('every registered act satisfies; a missing one is listed alone', () => {
    const policy = makePolicy({ acts: ['investigate', 'verify'] });
    const both = makeModeState({ acts: { investigate: act(AFTER), verify: act(AFTER) } });
    expect(run({ policy, modeState: both })).toMatchObject({ conclusion: 'satisfied', reason: 'obligation_satisfied' });
    const one = run({ policy, modeState: makeModeState({ acts: { investigate: act(AFTER) } }) });
    expect(one.missing.acts).toEqual(['verify']);
  });

  it('an act is satisfied only if all of its follow-up questions are answered', () => {
    const policy = makePolicy({
      acts: ['investigate', 'weigh'],
      customChecks: [
        { id: 'callers', act: 'investigate', question: 'Which callers?' },
        { id: 'tests', act: 'investigate', question: 'Which tests?' },
        { id: 'cost', act: 'weigh', question: 'What does it cost?' },
      ],
    });
    const modeState = makeModeState({ acts: { investigate: act(AFTER, { customAnswerIds: ['callers'] }), weigh: act(AFTER, { customAnswerIds: ['cost'] }) } });
    const e = run({ policy, modeState });
    expect(e.missing).toEqual({ acts: ['investigate'], customChecks: ['tests'] });
    const full = makeModeState({ acts: { investigate: act(AFTER, { customAnswerIds: ['callers', 'tests'] }), weigh: act(AFTER, { customAnswerIds: ['cost'] }) } });
    expect(run({ policy, modeState: full }).conclusion).toBe('satisfied');
  });

  it('an unregistered act lists all of its follow-up questions as unanswered', () => {
    const policy = makePolicy({ customChecks: [{ id: 'callers', act: 'investigate', question: 'Which callers?' }] });
    expect(run({ policy }).missing).toEqual({ acts: ['investigate'], customChecks: ['callers'] });
  });

  it('the cross-check switch needs a positive score on investigate and verify only', () => {
    const policy = makePolicy({ acts: ['investigate', 'weigh'], crossCheck: true });
    const withScore = (score: number | null): ModeStateFact =>
      makeModeState({ acts: { investigate: act(AFTER, { crossCheck: { kind: 'reference', score } }), weigh: act(AFTER) } });
    expect(run({ policy, modeState: withScore(0.4) }).conclusion).toBe('satisfied');
    expect(run({ policy, modeState: withScore(0) }).missing.acts).toEqual(['investigate']);
    expect(run({ policy, modeState: withScore(null) }).missing.acts).toEqual(['investigate']);
    const none = makeModeState({ acts: { investigate: act(AFTER), weigh: act(AFTER) } });
    expect(run({ policy, modeState: none }).missing.acts).toEqual(['investigate']);
    expect(run({ policy: makePolicy({ acts: ['investigate'], crossCheck: false }), modeState: none }).conclusion).toBe('satisfied');
  });

  it('verify is cross-checked too', () => {
    const policy = makePolicy({ acts: ['verify'], crossCheck: true });
    const modeState = makeModeState({ acts: { verify: act(AFTER) } });
    expect(run({ policy, modeState }).missing.acts).toEqual(['verify']);
  });

  it('escalate follows the design gate: approved, not approved, unknown', () => {
    const policy = makePolicy({ acts: ['escalate'] });
    expect(run({ policy, env: { designGateResolution: 'approved' } }).conclusion).toBe('satisfied');
    expect(run({ policy, env: { designGateResolution: 'not_approved' } })).toMatchObject({ conclusion: 'block', missing: { acts: ['escalate'], customChecks: [] } });
    expect(run({ policy, env: { designGateResolution: 'not_required' } }).conclusion).toBe('block');
    expect(run({ policy, env: { designGateResolution: 'unknown' } })).toMatchObject({ conclusion: 'unknown', reason: 'design_gate_unknown' });
    expect(run({ policy })).toMatchObject({ conclusion: 'unknown', reason: 'design_gate_unknown' });
  });

  it('unknown wins over an unmet act: nothing is enforced on a guess', () => {
    const policy = makePolicy({ acts: ['investigate', 'escalate'] });
    const e = run({ policy, modeState: makeModeState({ status: 'absent' }) });
    expect(e.conclusion).toBe('unknown');
    expect(e.missing.acts).toEqual(['investigate', 'escalate']);
  });

  it('a declaration time that cannot be parsed is unknown', () => {
    const modeState = makeModeState({ acts: { investigate: act('yesterday-ish') } });
    expect(run({ modeState })).toMatchObject({ conclusion: 'unknown', reason: 'declaration_time_unparseable' });
  });
});

// ─── Waivers ──────────────────────────────────────────────────────────────────

describe('waivers', () => {
  const policy = makePolicy({ freshAfter: BASE_FACT });
  const facts: ExprFacts = { ...TRIGGERING, [BASE_FACT]: T0 };
  const withWaivers = (...times: string[]): ModeStateFact => makeModeState({ waiversByRule: { [RULE_ID]: times } });

  it('a waiver newer than the base waives an unmet obligation', () => {
    expect(run({ policy, facts, modeState: withWaivers(AFTER) })).toMatchObject({ conclusion: 'waived', reason: 'waived' });
  });

  it('an older or equal waiver does not; another rule\'s waiver does not', () => {
    expect(run({ policy, facts, modeState: withWaivers(BEFORE) }).conclusion).toBe('block');
    expect(run({ policy, facts, modeState: withWaivers(T0) }).conclusion).toBe('block');
    expect(run({ policy, facts, modeState: makeModeState({ waiversByRule: { other: [AFTER] } }) }).conclusion).toBe('block');
  });

  it('with the session as base any waiver counts', () => {
    expect(run({ modeState: withWaivers(BEFORE) }).conclusion).toBe('waived');
  });

  it('waived keeps the list of what was missing', () => {
    expect(run({ modeState: withWaivers(AFTER) }).missing.acts).toEqual(['investigate']);
  });

  it('a met obligation stays satisfied even with a waiver on file', () => {
    const modeState = makeModeState({ acts: { investigate: act(AFTER) }, waiversByRule: { [RULE_ID]: [AFTER] } });
    expect(run({ modeState }).conclusion).toBe('satisfied');
  });

  it('a waiver time that cannot be parsed is unknown', () => {
    expect(run({ modeState: withWaivers('soon') })).toMatchObject({ conclusion: 'unknown', reason: 'waiver_time_unparseable' });
  });
});

// ─── Step 6: enforcement ──────────────────────────────────────────────────────

describe('step 6: enforcement levels', () => {
  it('observe, remind and block follow the start level', () => {
    expect(run({ enforcement: { start: 'observe' } }).conclusion).toBe('observe');
    expect(run({ enforcement: { start: 'remind' } }).conclusion).toBe('remind');
    expect(run({ enforcement: { start: 'block' } }).conclusion).toBe('block');
  });

  it('only block and remind carry their reason; the list of misses is full', () => {
    const e = run({ policy: makePolicy({ acts: ['investigate', 'scope'] }), enforcement: { start: 'remind' } });
    expect(e).toMatchObject({ reason: 'obligation_unmet', missing: { acts: ['investigate', 'scope'] } });
  });

  describe('escalation after reminders', () => {
    const policy = makePolicy({ freshAfter: BASE_FACT });
    const facts: ExprFacts = { ...TRIGGERING, [BASE_FACT]: T0 };
    const enforcement = { start: 'remind' as const, escalateAfterReminders: 2 };
    const reminded = (...times: string[]): ModeStateFact => makeModeState({ remindersByRule: { [RULE_ID]: times } });

    it('stays at remind below the threshold and blocks at it', () => {
      expect(run({ policy, facts, enforcement, modeState: reminded() }).conclusion).toBe('remind');
      expect(run({ policy, facts, enforcement, modeState: reminded(AFTER) }).conclusion).toBe('remind');
      expect(run({ policy, facts, enforcement, modeState: reminded(AFTER, AFTER) }).conclusion).toBe('block');
    });

    it('does not count reminders from before the base time, or at it', () => {
      expect(run({ policy, facts, enforcement, modeState: reminded(BEFORE, BEFORE, AFTER) }).conclusion).toBe('remind');
      expect(run({ policy, facts, enforcement, modeState: reminded(T0, AFTER) }).conclusion).toBe('remind');
    });

    it('counts the whole session when the base is the session', () => {
      expect(run({ enforcement, modeState: reminded(BEFORE, AFTER) }).conclusion).toBe('block');
    });

    it('ignores another rule\'s reminders', () => {
      const modeState = makeModeState({ remindersByRule: { other: [AFTER, AFTER, AFTER] } });
      expect(run({ enforcement, modeState }).conclusion).toBe('remind');
    });

    it('an unparseable reminder time is unknown', () => {
      expect(run({ enforcement, modeState: reminded('later') })).toMatchObject({ conclusion: 'unknown', reason: 'reminder_time_unparseable' });
    });
  });
});

// ─── Step 7: scope ────────────────────────────────────────────────────────────

describe('step 7: scope check', () => {
  const policy = makePolicy({ acts: ['scope'], scopeEnforce: true });
  const registered = (scopePaths: readonly string[] | null): ModeStateFact => makeModeState({ acts: { scope: act(AFTER) }, scopePaths });
  const inputWith = (...targetPaths: string[]) => makeInput({ targetPaths });

  it('writes inside the registered scope stay satisfied', () => {
    expect(run({ policy, modeState: registered(['src']), input: inputWith('src/a.ts') })).toMatchObject({ conclusion: 'satisfied', outOfScope: [] });
  });

  it('a write outside the scope is enforced at the configured level, listing the targets', () => {
    const input = inputWith('src/a.ts', 'lib/b.ts', 'lib/b.ts', 'srcx/c.ts');
    const e = run({ policy, modeState: registered(['src']), input, enforcement: { start: 'remind' } });
    expect(e).toMatchObject({ conclusion: 'remind', reason: 'scope_drift', outOfScope: ['lib/b.ts', 'srcx/c.ts'] });
    expect(run({ policy, modeState: registered(['src']), input, enforcement: { start: 'block' } }).conclusion).toBe('block');
    expect(run({ policy, modeState: registered(['src']), input, enforcement: { start: 'observe' } }).conclusion).toBe('observe');
  });

  it('exempt targets are never out of scope', () => {
    const e = run({ policy, modeState: registered(['src']), input: inputWith('src/a.ts', 'docs/n.md'), env: { effectiveExemptPrefixes: ['docs/'] } });
    expect(e.conclusion).toBe('satisfied');
  });

  it('no check without scope.enforce, without a registered scope, or on non-writes', () => {
    const outside = inputWith('lib/b.ts');
    expect(run({ policy: makePolicy({ acts: ['scope'], scopeEnforce: false }), modeState: registered(['src']), input: outside }).conclusion).toBe('satisfied');
    expect(run({ policy, modeState: registered(null), input: outside }).conclusion).toBe('satisfied');
    expect(run({ policy, modeState: registered([]), input: outside }).conclusion).toBe('satisfied');
    const executes = makePolicy({ acts: ['scope'], scopeEnforce: true, appliesTo: ['execute'] });
    expect(run({ policy: executes, modeState: registered(['src']), input: makeInput({ kind: 'execute', targetPaths: ['lib/b.ts'] }) }).conclusion).toBe('satisfied');
  });

  it('drift is found even when the trigger is false', () => {
    const e = run({ policy, modeState: registered(['src']), input: inputWith('lib/b.ts'), facts: { 'session.writeTargets': 1 }, enforcement: { start: 'remind' } });
    expect(e).toMatchObject({ conclusion: 'remind', reason: 'scope_drift', exprResult: 'false' });
    expect(run({ policy, modeState: registered(['src']), input: inputWith('src/a.ts'), facts: { 'session.writeTargets': 1 } })).toMatchObject({
      conclusion: 'not_triggered',
      reason: 'trigger_false',
    });
  });

  it('an unusable mode state never produces drift', () => {
    const modeState = makeModeState({ status: 'unavailable', scopePaths: ['src'] });
    expect(run({ policy, modeState, input: inputWith('lib/b.ts'), facts: { 'session.writeTargets': 1 } }).conclusion).toBe('not_triggered');
  });

  it('an already-blocking unmet obligation stays block and merges the drift', () => {
    const modeState = makeModeState({ scopePaths: ['src'] });
    const e = run({ policy, modeState, input: inputWith('lib/b.ts'), enforcement: { start: 'block' } });
    expect(e).toMatchObject({ conclusion: 'block', reason: 'obligation_unmet', outOfScope: ['lib/b.ts'] });
  });

  it('drift escalates with the same reminder count', () => {
    const modeState = { ...registered(['src']), remindersByRule: { [RULE_ID]: [AFTER, AFTER] } };
    const e = run({ policy, modeState, input: inputWith('lib/b.ts'), enforcement: { start: 'remind', escalateAfterReminders: 2 } });
    expect(e).toMatchObject({ conclusion: 'block', reason: 'scope_drift' });
  });

  it('a waived obligation is not re-checked for scope', () => {
    const modeState = makeModeState({ scopePaths: ['src'], waiversByRule: { [RULE_ID]: [AFTER] } });
    expect(run({ policy, modeState, input: inputWith('lib/b.ts') }).conclusion).toBe('waived');
  });
});

// ─── Self-assessment ──────────────────────────────────────────────────────────

describe('selfAssessmentMismatch', () => {
  it('is set when a routine situation still reminds or blocks', () => {
    const routine = makeModeState({ latestSituationClass: 'routine' });
    expect(run({ modeState: routine, enforcement: { start: 'remind' } }).selfAssessmentMismatch).toBe(true);
    expect(run({ modeState: routine, enforcement: { start: 'block' } }).selfAssessmentMismatch).toBe(true);
  });

  it('is not set for observe, waived, other situations or an unknown class', () => {
    const routine = makeModeState({ latestSituationClass: 'routine' });
    expect(run({ modeState: routine, enforcement: { start: 'observe' } }).selfAssessmentMismatch).toBe(false);
    expect(run({ modeState: makeModeState({ latestSituationClass: 'substantial' }) }).selfAssessmentMismatch).toBe(false);
    expect(run({ modeState: makeModeState({ latestSituationClass: null }) }).selfAssessmentMismatch).toBe(false);
    const waived = makeModeState({ latestSituationClass: 'routine', waiversByRule: { [RULE_ID]: [AFTER] } });
    expect(run({ modeState: waived }).selfAssessmentMismatch).toBe(false);
  });
});

// ─── win32 prefix folding ─────────────────────────────────────────────────────

describe('win32 prefix folding', () => {
  const policy = makePolicy({ trigger: { anyUnder: { fact: 'action.targets' }, prefixes: ['Src/'] } });
  const input = makeInput({ targetPaths: ['src/a.ts'] });
  const facts: ExprFacts = { 'action.targets': ['src/a.ts'] };

  it('a mixed-case trigger prefix matches the lower-case key on win32 only', () => {
    expect(run({ policy, input, facts, env: { platform: 'win32' } }).conclusion).toBe('block');
    expect(run({ policy, input, facts, env: { platform: 'linux' } }).reason).toBe('trigger_false');
  });

  it('a mixed-case exempt prefix covers the lower-case key on win32 only', () => {
    const exempt = { effectiveExemptPrefixes: ['Src/'] };
    expect(run({ input, env: { platform: 'win32', ...exempt } })).toMatchObject({ conclusion: 'not_triggered', reason: 'exempt' });
    expect(run({ input, env: { platform: 'linux', ...exempt } }).conclusion).toBe('block');
  });

  it('a mixed-case registered scope covers the lower-case key on win32, while linux and darwin stay case-sensitive', () => {
    const scoped = makePolicy({ trigger: { const: false }, scopeEnforce: true });
    const modeState = makeModeState({ scopePaths: ['Src/'], scopeRevision: 1 });
    expect(run({ policy: scoped, input, modeState, env: { platform: 'win32' } })).toMatchObject({ conclusion: 'not_triggered', reason: 'trigger_false' });
    for (const platform of ['linux', 'darwin']) {
      expect(run({ policy: scoped, input, modeState, env: { platform } })).toMatchObject({ conclusion: 'block', reason: 'scope_drift' });
    }
  });
});

// ─── Robustness ───────────────────────────────────────────────────────────────

describe('robustness', () => {
  it('never reads context.history', () => {
    const context: RuleContextV2 = {
      version: 2,
      get history(): never {
        throw new Error('history was read');
      },
      facts: { priorReadOfTarget: 'unknown', readCount: null, writeCount: null, uniqueWritePathCount: null, sameActionBlockCount: null },
    };
    const withContext: RuleHostInput = { ...makeInput(), context };
    expect(() => run({ input: withContext })).not.toThrow();
    expect(run({ input: withContext }).reason).not.toBe('evaluator_internal_error');
  });

  it('turns a malformed mode state into unknown, with the cause bounded, instead of throwing', () => {
    const malformed: ModeStateFact = JSON.parse(JSON.stringify({ ...makeModeState(), acts: null, waiversByRule: 'x' }));
    const e = run({ modeState: malformed });
    expect(e).toMatchObject({ conclusion: 'unknown', reason: 'evaluator_internal_error' });
    const [note] = e.trace.notes;
    expect(note).toContain('internal_error');
    expect((note ?? '').length).toBeLessThanOrEqual('internal_error: '.length + 200);
  });

  it('is deterministic and does not touch its input', () => {
    const req = request({ modeState: makeModeState({ acts: { investigate: act(AFTER) } }) });
    const before = JSON.stringify(req);
    expect(evaluatePolicy(req)).toEqual(evaluatePolicy(req));
    expect(JSON.stringify(req)).toBe(before);
  });
});

// ─── Reference model for `missing` ────────────────────────────────────────────

describe('missing matches an independent model', () => {
  const ACTS: readonly CognitiveActId[] = ['clarify', 'investigate', 'weigh', 'scope', 'verify'];
  const checks = [
    { id: 'c1', act: 'investigate' as const, question: 'q1' },
    { id: 'c2', act: 'verify' as const, question: 'q2' },
  ];
  const timings = [undefined, BEFORE, T0, AFTER] as const;
  const answers: readonly (readonly string[])[] = [[], ['c1'], ['c2'], ['c1', 'c2']];
  const scores = [null, 0, 1] as const;

  function modelMissing(m: { readonly recordedAt: string | undefined; readonly answered: readonly string[]; readonly score: number | null; readonly crossCheck: boolean; readonly actId: CognitiveActId }): { act: boolean; checks: string[] } {
    const { recordedAt, answered, score, crossCheck, actId } = m;
    const own = checks.filter((check) => check.act === actId).map((check) => check.id);
    if (recordedAt === undefined || !(Date.parse(recordedAt) > Date.parse(T0))) return { act: true, checks: own };
    const unanswered = own.filter((id) => !answered.includes(id));
    const needsScore = crossCheck && (actId === 'investigate' || actId === 'verify');
    return { act: unanswered.length > 0 || (needsScore && !(score !== null && score > 0)), checks: unanswered };
  }

  it('agrees over every combination of timing, answers, score and switch', () => {
    const policy = makePolicy({ acts: ACTS, customChecks: checks, freshAfter: BASE_FACT });
    for (const timing of timings) {
      for (const answered of answers) {
        for (const score of scores) {
          for (const crossCheck of [false, true]) {
            const record = (): ModeStateFact['acts'][CognitiveActId] =>
              timing === undefined ? undefined : act(timing, { customAnswerIds: answered, crossCheck: { kind: 'reference', score } });
            const acts: ModeStateFact['acts'] = {};
            for (const id of ACTS) {
              const rec = record();
              if (rec !== undefined) acts[id] = rec;
            }
            const e = run({
              policy: { ...policy, obligation: { ...policy.obligation, requireEvidenceCrossCheck: crossCheck } },
              facts: { ...TRIGGERING, [BASE_FACT]: T0 },
              modeState: makeModeState({ acts }),
              enforcement: { start: 'block' },
            });
            const per = ACTS.map((id) => ({ id, ...modelMissing({ recordedAt: timing, answered, score, crossCheck, actId: id }) }));
            expect(e.missing.acts).toEqual(per.filter((entry) => entry.act).map((entry) => entry.id));
            expect(e.missing.customChecks).toEqual(per.flatMap((entry) => entry.checks));
            expect(e.conclusion).toBe(per.some((entry) => entry.act) ? 'block' : 'satisfied');
          }
        }
      }
    }
  });
});

// ─── toRuleHostResult ─────────────────────────────────────────────────────────

describe('toRuleHostResult', () => {
  const FAULTY: PolicyMessageRenderer = {
    block: () => {
      throw new Error('boom');
    },
    remind: () => '',
    scopeDrift: () => {
      throw new Error('boom');
    },
  };

  function mapped(over: Parameters<typeof request>[0], renderer?: PolicyMessageRenderer) {
    const req = request(over);
    const result = toRuleHostResult(evaluatePolicy(req), req, renderer);
    expect(validateRuleHostResult(result)).toEqual({ valid: true, errors: [] });
    return result;
  }

  it('block becomes a blocking, matched result with the rendered text', () => {
    const result = mapped({ enforcement: { start: 'block' } });
    expect(result).toMatchObject({ decision: 'block', matched: true, ruleId: RULE_ID, principleId: 'P-5' });
    expect(result.reason).toBe('[PD rule] Large change: missing investigate');
    expect(result.advisory).toBeUndefined();
    expect(result.diagnostics).toMatchObject({ policyEvaluated: true, conclusion: 'block', exprResult: 'true', missing: { acts: ['investigate'], customChecks: [] }, sinceAt: null });
  });

  it('remind becomes a non-blocking allow with an advisory', () => {
    const result = mapped({ enforcement: { start: 'remind' } });
    expect(result).toMatchObject({ decision: 'allow', matched: false, reason: 'policy_remind', ruleId: RULE_ID });
    expect(result.advisory).toBe('[PD rule] Large change: remind, missing investigate');
    expect(result.diagnostics).toMatchObject({ conclusion: 'remind' });
  });

  it('scope drift uses the scope-drift text for both tiers', () => {
    const policy = makePolicy({ acts: ['scope'], scopeEnforce: true });
    const modeState = makeModeState({ acts: { scope: act(AFTER) }, scopePaths: ['src'] });
    const input = makeInput({ targetPaths: ['lib/b.ts'] });
    expect(mapped({ policy, modeState, input, enforcement: { start: 'block' } }).reason).toBe('[PD rule] Large change: out of scope lib/b.ts');
    expect(mapped({ policy, modeState, input, enforcement: { start: 'remind' } }).advisory).toBe('[PD rule] Large change: out of scope lib/b.ts');
  });

  it('every other conclusion is a plain allow that says why', () => {
    const cases: [Parameters<typeof request>[0], string][] = [
      [{ facts: { 'session.writeTargets': 1 } }, 'trigger_false'],
      [{ facts: {} }, 'trigger_unknown'],
      [{ modeState: makeModeState({ acts: { investigate: act(AFTER) } }) }, 'obligation_satisfied'],
      [{ modeState: makeModeState({ waiversByRule: { [RULE_ID]: [AFTER] } }) }, 'waived'],
      [{ enforcement: { start: 'observe' } }, 'obligation_unmet'],
    ];
    for (const [over, reason] of cases) {
      const result = mapped(over);
      expect(result).toMatchObject({ decision: 'allow', matched: false, reason });
      expect(result.advisory).toBeUndefined();
    }
  });

  it('puts no fact value and no trace in diagnostics', () => {
    const policy = makePolicy({ trigger: { cmp: '==', left: { fact: 'action.tool' }, right: { const: 'SECRET_TOOL_NAME' } } });
    const req = request({ policy, facts: { 'action.tool': 'SECRET_TOOL_NAME' } });
    const e = evaluatePolicy(req);
    expect(JSON.stringify(e.trace)).toContain('SECRET_TOOL_NAME');
    const result = toRuleHostResult(e, req);
    expect(JSON.stringify(result.diagnostics)).not.toContain('SECRET_TOOL_NAME');
    expect(result.diagnostics).not.toHaveProperty('trace');
  });

  it('bounds the out-of-scope list in diagnostics', () => {
    const policy = makePolicy({ acts: ['scope'], scopeEnforce: true });
    const targets = Array.from({ length: 30 }, (_, index) => `lib/${'x'.repeat(300)}${index}.ts`);
    const result = mapped({ policy, modeState: makeModeState({ acts: { scope: act(AFTER) }, scopePaths: ['src'] }), input: makeInput({ targetPaths: targets }) });
    const listed = result.diagnostics?.outOfScope;
    expect(Array.isArray(listed) ? listed.length : -1).toBe(10);
    expect(Array.isArray(listed) && listed.every((path) => typeof path === 'string' && path.length <= 200)).toBe(true);
  });

  it('keeps blocking when the renderer fails, and records the fault', () => {
    const result = mapped({ enforcement: { start: 'block' } }, FAULTY);
    expect(result).toMatchObject({ decision: 'block', matched: true });
    expect(result.reason).toContain('obligation_unmet');
    expect(result.diagnostics).toMatchObject({ renderFault: 'Error: boom' });
  });

  it('a reminder whose text cannot be produced degrades to a plain allow, visibly', () => {
    const result = mapped({ enforcement: { start: 'remind' } }, FAULTY);
    expect(result).toMatchObject({ decision: 'allow', matched: false, reason: 'policy_remind_render_failed' });
    expect(result.advisory).toBeUndefined();
    expect(result.diagnostics).toHaveProperty('renderFault');
  });

  it('clips an over-long advisory so the result still validates', () => {
    const long: PolicyMessageRenderer = { ...MINIMAL_POLICY_MESSAGE_RENDERER, remind: () => 'x'.repeat(5000) };
    expect(mapped({ enforcement: { start: 'remind' } }, long).advisory).toHaveLength(3000);
  });

  it('hands the renderer the hints, the remaining waivers and the file to write', () => {
    const seen: unknown[] = [];
    const spy: PolicyMessageRenderer = {
      ...MINIMAL_POLICY_MESSAGE_RENDERER,
      block: (_e, _policy, ctx) => {
        seen.push(ctx);
        return 'blocked';
      },
    };
    mapped(
      {
        policy: makePolicy({ freshAfter: BASE_FACT }),
        facts: { ...TRIGGERING, [BASE_FACT]: T0 },
        modeState: makeModeState({ waiversByRule: { [RULE_ID]: [BEFORE] } }),
        enforcement: { start: 'block', waiverQuota: 3 },
        env: { locale: 'zh-CN' },
      },
      spy,
    );
    expect(seen).toEqual([
      {
        locale: 'zh-CN',
        enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 3 },
        declareHint: 'pd mode declare --file plan.json',
        waiveHint: 'pd mode waive --reason "..."',
        suggestedFile: '.principles/modes/s1.json',
        waiversRemaining: 2,
        ruleId: RULE_ID,
        remindersUsed: 0,
        scopeRevision: null,
      },
    ]);
  });
  it('hands the renderer the reminders already recorded since the base time and the scope revision', () => {
    const seen: PolicyRenderContext[] = [];
    const spy: PolicyMessageRenderer = {
      ...MINIMAL_POLICY_MESSAGE_RENDERER,
      remind: (_e, _policy, ctx) => {
        seen.push(ctx);
        return 'reminded';
      },
    };
    mapped(
      {
        policy: makePolicy({ freshAfter: BASE_FACT }),
        facts: { ...TRIGGERING, [BASE_FACT]: T0 },
        modeState: makeModeState({ remindersByRule: { [RULE_ID]: [BEFORE, AFTER, AFTER] }, scopeRevision: 4, scopePaths: ['src/'] }),
        enforcement: { start: 'remind', escalateAfterReminders: 5 },
      },
      spy,
    );
    expect(seen.map((ctx) => ({ used: ctx.remindersUsed, revision: ctx.scopeRevision }))).toEqual([{ used: 2, revision: 4 }]);
  });
});

describe('RuleHostResult.advisory validation', () => {
  it('rejects a block that carries an advisory', () => {
    const verdict = validateRuleHostResult({ decision: 'block', matched: true, reason: 'x', advisory: 'note' });
    expect(verdict.valid).toBe(false);
  });
});
