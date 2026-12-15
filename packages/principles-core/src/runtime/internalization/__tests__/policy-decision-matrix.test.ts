/**
 * Exhaustive Policy_Evaluator decision matrix (SPEC-PD-FORMAL-VERIFICATION-001 T3-T7).
 *
 * The matrix is deliberately small and exact: 2x3x3x2x3x4x2x3 = 2592 cases over
 * applicability, trigger outcome, obligation state, scope drift, waiver freshness,
 * enforcement start, recovery marker and target coverage. Every case is compared
 * with the independent `referenceJudge`, then the host-contract equivalences are
 * asserted directly.
 */
import { describe, expect, it } from 'vitest';
import type { ModeStateFact } from '../rule-context-v2.js';
import { validateRuleHostResult } from '../rule-host-validator.js';
import { evaluatePolicy, toRuleHostResult, type PolicyEvaluationRequest } from '../rule-policy/policy-evaluator.js';
import type { Expr, ExprFacts } from '../rule-policy/rule-expression.js';
import type { PolicyEnforcement, RulePolicyV2 } from '../rule-policy/rule-policy.js';
import { BASE_MS, RULE_ID, inputOf, iso, referenceJudge } from './helpers/policy-evaluator-generators.js';

const APPLICABILITY = ['applicable', 'not_applicable'] as const;
const TRIGGER_OUTCOMES = ['true', 'false', 'unknown'] as const;
const OBLIGATION_STATES = ['met', 'unmet', 'unknown'] as const;
const SCOPE_STATES = ['inside', 'drift'] as const;
const WAIVER_STATES = ['none', 'timely', 'stale'] as const;
const ENFORCEMENT_STARTS = ['observe', 'remind', 'block', 'pushback'] as const;
const RECOVERY_STATES = ['none', 'present'] as const;
const TARGET_COVERAGE = ['live', 'exempt', 'empty'] as const;

type Applicability = (typeof APPLICABILITY)[number];
type TriggerOutcome = (typeof TRIGGER_OUTCOMES)[number];
type ObligationState = (typeof OBLIGATION_STATES)[number];
type ScopeState = (typeof SCOPE_STATES)[number];
type WaiverState = (typeof WAIVER_STATES)[number];
type EnforcementStart = (typeof ENFORCEMENT_STARTS)[number];
type RecoveryState = (typeof RECOVERY_STATES)[number];
type TargetCoverage = (typeof TARGET_COVERAGE)[number];

interface MatrixCase {
  readonly applicability: Applicability;
  readonly triggerOutcome: TriggerOutcome;
  readonly obligationState: ObligationState;
  readonly scopeState: ScopeState;
  readonly waiverState: WaiverState;
  readonly enforcementStart: EnforcementStart;
  readonly recoveryState: RecoveryState;
  readonly targetCoverage: TargetCoverage;
}

const TRIGGER: Expr = { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 1 } };
const BASE_FACT = 'session.previousHighImpactAt';

function policyOf(testCase: MatrixCase): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'P-matrix',
    appliesTo: testCase.applicability === 'applicable' ? ['write'] : ['execute'],
    trigger: TRIGGER,
    obligation: {
      label: 'Matrix obligation',
      acts: ['investigate'],
      customChecks: [],
      freshAfter: BASE_FACT,
      scope: { enforce: true },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'Matrix cases need investigation.' },
    tests: [],
  };
}

function factsOf(testCase: MatrixCase): ExprFacts {
  const facts: Record<string, unknown> = { [BASE_FACT]: iso(0) };
  if (testCase.triggerOutcome === 'true') facts['session.writeTargets'] = 1;
  if (testCase.triggerOutcome === 'false') facts['session.writeTargets'] = 0;
  return facts;
}

function modeStateOf(testCase: MatrixCase): ModeStateFact {
  const acts: ModeStateFact['acts'] = {};
  if (testCase.obligationState === 'met') acts.investigate = { recordedAt: iso(1_000), revision: 1, customAnswerIds: [] };
  if (testCase.obligationState === 'unknown') acts.investigate = { recordedAt: 'not a time', revision: 1, customAnswerIds: [] };
  const waivers: Record<string, readonly string[]> = {};
  if (testCase.waiverState === 'timely') waivers[RULE_ID] = [iso(1_000)];
  if (testCase.waiverState === 'stale') waivers[RULE_ID] = [iso(-1_000)];
  return {
    version: 1,
    status: 'declared',
    acts,
    scopePaths: [testCase.scopeState === 'inside' ? 'src/' : 'docs/'],
    scopeRevision: 1,
    latestSituationClass: null,
    waiversByRule: waivers,
    remindersByRule: {},
    declareHint: 'pd mode declare --file plan.json',
    waiveHint: 'pd mode waive --reason "..."',
    suggestedFile: '.principles/modes/s1.json',
  };
}

function requestOf(testCase: MatrixCase): PolicyEvaluationRequest {
  const targets = testCase.targetCoverage === 'live' ? ['src/a.ts'] : testCase.targetCoverage === 'exempt' ? ['docs/a.md'] : [];
  const enforcement: PolicyEnforcement = { start: testCase.enforcementStart, escalateAfterReminders: null, waiverQuota: 1 };
  return {
    policy: policyOf(testCase),
    enforcement,
    input: inputOf({ kind: 'write', targets, recovery: testCase.recoveryState === 'present' ? 'mode_declare' : undefined }),
    facts: factsOf(testCase),
    modeState: modeStateOf(testCase),
    env: {
      locale: 'en',
      platform: 'linux',
      ruleId: RULE_ID,
      effectiveExemptPrefixes: testCase.targetCoverage === 'exempt' ? ['docs/'] : [],
      designGateResolution: 'approved',
    },
  };
}

function labelOf(testCase: MatrixCase): string {
  return [
    testCase.applicability,
    `trigger:${testCase.triggerOutcome}`,
    `obligation:${testCase.obligationState}`,
    `scope:${testCase.scopeState}`,
    `waiver:${testCase.waiverState}`,
    `start:${testCase.enforcementStart}`,
    `recovery:${testCase.recoveryState}`,
    `targets:${testCase.targetCoverage}`,
  ].join(' ');
}

const CASES: readonly MatrixCase[] = APPLICABILITY.flatMap((applicability) =>
  TRIGGER_OUTCOMES.flatMap((triggerOutcome) =>
    OBLIGATION_STATES.flatMap((obligationState) =>
      SCOPE_STATES.flatMap((scopeState) =>
        WAIVER_STATES.flatMap((waiverState) =>
          ENFORCEMENT_STARTS.flatMap((enforcementStart) =>
            RECOVERY_STATES.flatMap((recoveryState) =>
              TARGET_COVERAGE.map((targetCoverage) => ({
                applicability,
                triggerOutcome,
                obligationState,
                scopeState,
                waiverState,
                enforcementStart,
                recoveryState,
                targetCoverage,
              })),
            ),
          ),
        ),
      ),
    ),
  ),
);

describe('Policy_Evaluator exhaustive decision matrix', () => {
  it('enumerates exactly 2592 combinations and matches the independent reference in every one', () => {
    expect(CASES).toHaveLength(2 * 3 * 3 * 2 * 3 * 4 * 2 * 3);
    for (const testCase of CASES) {
      const label = labelOf(testCase);
      const request = requestOf(testCase);
      const evaluation = evaluatePolicy(request);
      const reference = referenceJudge(request);
      expect({ conclusion: evaluation.conclusion, reason: evaluation.reason, missing: evaluation.missing }, label).toEqual(reference);

      const host = toRuleHostResult(evaluation, request);
      expect(validateRuleHostResult(host), label).toEqual({ valid: true, errors: [] });
      expect(host.decision === 'block', label).toBe(evaluation.conclusion === 'block');
      if (evaluation.conclusion === 'remind') expect(typeof host.advisory === 'string' && host.advisory.length > 0, label).toBe(true);
      else expect(host.advisory, label).toBeUndefined();
      if (evaluation.conclusion === 'unknown') expect(host, label).toMatchObject({ decision: 'allow', matched: false });

      const shortCircuited = testCase.recoveryState === 'present'
        || testCase.applicability === 'not_applicable'
        || testCase.targetCoverage === 'exempt'
        || testCase.targetCoverage === 'empty';
      if (shortCircuited) {
        expect(evaluation.conclusion, label).toBe('not_triggered');
        expect(host, label).toMatchObject({ decision: 'allow', matched: false });
      }

      const unmetEnforced = !shortCircuited
        && testCase.triggerOutcome === 'true'
        && testCase.obligationState === 'unmet'
        && testCase.waiverState === 'none';
      if (unmetEnforced) {
        expect(evaluation.conclusion, label).toBe(testCase.enforcementStart);
        expect(evaluation.reason, label).toBe('obligation_unmet');
      }

      const falsePlusDrift = !shortCircuited && testCase.triggerOutcome === 'false' && testCase.scopeState === 'drift';
      if (falsePlusDrift) {
        expect(evaluation.conclusion, label).toBe(testCase.enforcementStart);
        expect(evaluation.reason, label).toBe('scope_drift');
      }

      const timelyWaiver = !shortCircuited
        && testCase.triggerOutcome === 'true'
        && testCase.obligationState === 'unmet'
        && testCase.waiverState === 'timely';
      if (timelyWaiver) expect(evaluation.conclusion, label).toBe('waived');

      const staleWaiver = !shortCircuited
        && testCase.triggerOutcome === 'true'
        && testCase.obligationState === 'unmet'
        && testCase.waiverState === 'stale';
      if (staleWaiver) expect(evaluation.conclusion, label).not.toBe('waived');
    }
  });

  it('uses a parseable freshness base in every generated matrix case', () => {
    expect(Number.isFinite(BASE_MS)).toBe(true);
    for (const testCase of CASES.slice(0, 10)) expect(requestOf(testCase).facts[BASE_FACT]).toBe(iso(0));
  });
});

// ─── T4 fail-safe unknown causes ──────────────────────────────────────────────

const FAILSAFE_BASE: MatrixCase = {
  applicability: 'applicable',
  triggerOutcome: 'true',
  obligationState: 'unmet',
  scopeState: 'inside',
  waiverState: 'none',
  enforcementStart: 'remind',
  recoveryState: 'none',
  targetCoverage: 'live',
};

const FAILSAFE_CAUSES = [
  'target_unproven',
  'trigger_unknown',
  't0_unparseable',
  'mode_state_unavailable',
  'obligation_unknown',
  'waiver_time_unparseable',
  'reminder_time_unparseable',
  'evaluator_internal_error',
] as const;
type FailSafeCause = (typeof FAILSAFE_CAUSES)[number];

function requiredModeState(request: PolicyEvaluationRequest): ModeStateFact {
  if (request.modeState === undefined) throw new Error('matrix fixture must carry mode state');
  return request.modeState;
}

function withFailSafeCause(request: PolicyEvaluationRequest, cause: FailSafeCause): PolicyEvaluationRequest {
  const mode = requiredModeState(request);
  if (cause === 'target_unproven') return { ...request, input: inputOf({ kind: 'write', targets: undefined, recovery: undefined }) };
  if (cause === 'trigger_unknown') {
    const facts = { ...request.facts };
    delete facts['session.writeTargets'];
    return { ...request, facts };
  }
  if (cause === 't0_unparseable') return { ...request, facts: { ...request.facts, [BASE_FACT]: 'not a time' } };
  if (cause === 'mode_state_unavailable') return { ...request, modeState: { ...mode, status: 'unavailable' } };
  if (cause === 'obligation_unknown') {
    return { ...request, modeState: { ...mode, acts: { investigate: { recordedAt: 'not a time', revision: 1, customAnswerIds: [] } } } };
  }
  if (cause === 'waiver_time_unparseable') {
    // Explicit decision for §5.1: one corrupt sibling poisons the waiver list.
    // The evaluator must not silently select the valid newer waiver beside it.
    return { ...request, modeState: { ...mode, waiversByRule: { [RULE_ID]: [iso(1_000), 'not a time'] } } };
  }
  if (cause === 'reminder_time_unparseable') {
    return {
      ...request,
      enforcement: { ...request.enforcement, escalateAfterReminders: 1 },
      modeState: { ...mode, remindersByRule: { [RULE_ID]: ['not a time'] } },
    };
  }
  const malformed = JSON.parse(JSON.stringify({ ...mode, acts: null })) as ModeStateFact;
  return { ...request, modeState: malformed };
}

describe('Policy_Evaluator T4 fail-safe matrix', () => {
  it('every reachable corruption cause yields unknown across every enforcement start, and unknown maps to plain allow', () => {
    let checked = 0;
    for (const cause of FAILSAFE_CAUSES) {
      for (const start of ENFORCEMENT_STARTS) {
        const base = requestOf({ ...FAILSAFE_BASE, enforcementStart: start });
        const request = withFailSafeCause(base, cause);
        const evaluation = evaluatePolicy(request);
        const irrelevantReminderTable = cause === 'reminder_time_unparseable' && start !== 'remind';
        const label = `${cause} start:${start}`;
        if (irrelevantReminderTable) expect(evaluation.conclusion, label).toBe(start);
        else {
          expect(evaluation.conclusion, label).toBe('unknown');
          const host = toRuleHostResult(evaluation, request);
          expect(host, label).toMatchObject({ decision: 'allow', matched: false });
          expect(host.advisory, label).toBeUndefined();
        }
        checked += 1;
      }
    }
    expect(checked).toBe(FAILSAFE_CAUSES.length * ENFORCEMENT_STARTS.length);
  });

  it('T3 short-circuits still win over a would-be-unknown trigger', () => {
    const variants: MatrixCase[] = [
      { ...FAILSAFE_BASE, recoveryState: 'present' },
      { ...FAILSAFE_BASE, applicability: 'not_applicable' },
      { ...FAILSAFE_BASE, targetCoverage: 'exempt' },
      { ...FAILSAFE_BASE, targetCoverage: 'empty' },
    ];
    for (const testCase of variants) {
      const request = withFailSafeCause(requestOf(testCase), 'trigger_unknown');
      expect(evaluatePolicy(request).conclusion, labelOf(testCase)).toBe('not_triggered');
    }
  });

  it('a false trigger suppresses later corruption causes when no scope drift is present', () => {
    const laterCauses = FAILSAFE_CAUSES.filter((cause) => cause !== 'target_unproven' && cause !== 'trigger_unknown');
    for (const cause of laterCauses) {
      const request = withFailSafeCause(requestOf({ ...FAILSAFE_BASE, triggerOutcome: 'false' }), cause);
      expect(evaluatePolicy(request), cause).toMatchObject({ conclusion: 'not_triggered', reason: 'trigger_false' });
    }
  });

  it('explicit t0 decision: false trigger plus scope drift remains enforcement and counts reminders across the whole session', () => {
    const drifted = requestOf({ ...FAILSAFE_BASE, triggerOutcome: 'false', scopeState: 'drift' });
    const mode = requiredModeState(drifted);
    const request: PolicyEvaluationRequest = {
      ...withFailSafeCause(drifted, 't0_unparseable'),
      enforcement: { start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 },
      modeState: { ...mode, remindersByRule: { [RULE_ID]: [iso(-3_600_000)] } },
    };
    expect(evaluatePolicy(request)).toMatchObject({ conclusion: 'block', reason: 'scope_drift' });
  });
});

// ─── T6 escalation monotonicity matrix ────────────────────────────────────────

describe('Policy_Evaluator T6 escalation matrix', () => {
  function requestWithReminders(enforcement: PolicyEnforcement, reminders: readonly string[]): PolicyEvaluationRequest {
    const base = requestOf({ ...FAILSAFE_BASE, enforcementStart: 'remind' });
    const mode = requiredModeState(base);
    return {
      ...base,
      enforcement,
      modeState: { ...mode, remindersByRule: { [RULE_ID]: reminders } },
    };
  }

  it('is monotone in live reminders and crosses to block exactly at every threshold boundary', () => {
    const rank = { observe: 0, remind: 1, block: 2 } as const;
    let checked = 0;
    for (const threshold of [1, 2, 3]) {
      let previousRank: number = rank.remind;
      for (const liveCount of [0, 1, 2, 3, 4]) {
        // Two non-live controls ride along in every case: one at t0 and one before it.
        const reminders = [iso(0), iso(-1_000), ...Array.from({ length: liveCount }, (_, index) => iso(1_000 + index))];
        const evaluation = evaluatePolicy(requestWithReminders(
          { start: 'remind', escalateAfterReminders: threshold, waiverQuota: 1 },
          reminders,
        ));
        const expected = liveCount >= threshold ? 'block' : 'remind';
        expect(evaluation, `threshold:${threshold} live:${liveCount}`).toMatchObject({ conclusion: expected, reason: 'obligation_unmet' });
        const currentRank = rank[evaluation.conclusion as 'remind' | 'block'];
        expect(currentRank).toBeGreaterThanOrEqual(previousRank);
        previousRank = currentRank;
        checked += 1;
      }
    }
    expect(checked).toBe(3 * 5);
  });

  it('start observe never escalates, and a null threshold stays remind even with enough live reminders', () => {
    const enough = [iso(1_000), iso(2_000), iso(3_000)];
    expect(evaluatePolicy(requestWithReminders(
      { start: 'observe', escalateAfterReminders: 1, waiverQuota: 1 },
      enough,
    ))).toMatchObject({ conclusion: 'observe', reason: 'obligation_unmet' });
    expect(evaluatePolicy(requestWithReminders(
      { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
      enough,
    ))).toMatchObject({ conclusion: 'remind', reason: 'obligation_unmet' });
  });
});
