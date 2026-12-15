/**
 * Policy_Evaluator properties (design.md Correctness Properties 10, 11, 12, 24, 25;
 * the Mode_CLI half of Property 25 lives in pd-cli `mode.waive-quota.property.test.ts`).
 *
 * Inputs come from `helpers/policy-evaluator-generators.ts`; `referenceJudge`
 * there is an independent restatement of the judgement and never calls the
 * evaluator's internals.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import type { ModeStateFact } from '../rule-context-v2.js';
import { validateRuleHostResult } from '../rule-host-validator.js';
import type { CognitiveActId } from '../rule-policy/cognitive-acts.js';
import {
  MINIMAL_POLICY_MESSAGE_RENDERER,
  evaluatePolicy,
  toRuleHostResult,
  type PolicyConclusion,
  type PolicyEvaluationRequest,
  type PolicyMessageRenderer,
} from '../rule-policy/policy-evaluator.js';
import { effectiveExemptPrefixes } from '../rule-policy/rule-policy.js';
import {
  BUILTIN_EXEMPT,
  CHECK_IDS,
  GENERAL,
  HOUR_MS,
  OBLIGATION,
  RULE_ID,
  SELF_ACTS,
  inputOf,
  iso,
  laterThanBase,
  policyArb,
  referenceBase,
  referenceJudge,
  requestArb,
} from './helpers/policy-evaluator-generators.js';

const NUM_RUNS = 400;

const EXACT_OBLIGATION = { ...OBLIGATION, crossCheck: 'off' } as const;
/** An obligation that is surely unmet: the first required act has no registration. */
const UNMET = { ...OBLIGATION, firstActMissing: true } as const;

type ActRecord = NonNullable<ModeStateFact['acts'][CognitiveActId]>;

function mode(request: PolicyEvaluationRequest): ModeStateFact {
  if (request.modeState === undefined) throw new Error('generator contract: obligation shapes always carry a modeState');
  return request.modeState;
}

/** Base time as epoch ms, or null for the session start. The obligation shapes always give a usable base. */
function baseOf(request: PolicyEvaluationRequest): number | null {
  const base = referenceBase(request.policy, request.facts);
  if (!base.ok) throw new Error('generator contract: obligation shapes always give a parseable base');
  return base.t0;
}

/** Registrations of every policy act, later than the base, answering every follow-up. */
function supplemented(request: PolicyEvaluationRequest, acts: readonly CognitiveActId[]): PolicyEvaluationRequest {
  // Every generated base time is at most BASE + 1 hour.
  const record: ActRecord = { recordedAt: iso(2 * HOUR_MS), revision: 1, customAnswerIds: [...CHECK_IDS, 'zz'], crossCheck: { kind: 'reference', score: 1 } };
  const registered: ModeStateFact['acts'] = { ...mode(request).acts };
  for (const act of acts) registered[act] = { ...record };
  return { ...request, modeState: { ...mode(request), acts: registered } };
}

function counter(): { seen: Map<string, number>; note: (key: string) => void } {
  const seen = new Map<string, number>();
  return { seen, note: (key) => void seen.set(key, (seen.get(key) ?? 0) + 1) };
}

// ─── Property 10 ──────────────────────────────────────────────────────────────

describe('Property 10: time semantics of a met obligation', () => {
  // Validates: Requirements 10.5
  it('Property 10: an act is met iff its latest registration exists, is later than the base and answers every follow-up', () => {
    fc.assert(
      fc.property(requestArb(EXACT_OBLIGATION), (request) => {
        const e = evaluatePolicy(request);
        const t0 = baseOf(request);
        for (const act of request.policy.obligation.acts) {
          const record = mode(request).acts[act];
          const required = request.policy.obligation.customChecks.filter((check) => check.act === act).map((check) => check.id);
          const met = record !== undefined && laterThanBase(Date.parse(record.recordedAt), t0) && required.every((id) => record.customAnswerIds.includes(id));
          expect(e.missing.acts.includes(act)).toBe(!met);
          const unanswered = record !== undefined && laterThanBase(Date.parse(record.recordedAt), t0) ? required.filter((id) => !record.customAnswerIds.includes(id)) : required;
          expect(e.missing.customChecks.filter((id) => required.includes(id))).toEqual(unanswered);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Validates: Requirements 10.5
  it('Property 10: registering every missing act and follow-up (later than the base) ends a remind or block caused by the obligation', () => {
    const outcomes = counter();
    fc.assert(
      fc.property(requestArb(EXACT_OBLIGATION), (request) => {
        const before = evaluatePolicy(request);
        fc.pre(before.conclusion === 'remind' || before.conclusion === 'block');
        outcomes.note(before.reason);
        const after = evaluatePolicy(supplemented(request, request.policy.obligation.acts));
        expect(after.missing).toEqual({ acts: [], customChecks: [] });
        expect(after.reason).not.toBe('obligation_unmet');
        if (after.conclusion === 'remind' || after.conclusion === 'block') expect(after.reason).toBe('scope_drift');
      }),
      { numRuns: NUM_RUNS },
    );
    expect(outcomes.seen.get('obligation_unmet') ?? 0).toBeGreaterThan(0);
  });

  // Validates: Requirements 10.5
  it('Property 10: adding registrations never turns satisfied or not_triggered into remind or block (scope drift aside)', () => {
    const outcomes = counter();
    const check = (request: PolicyEvaluationRequest): void => {
      const before = evaluatePolicy(request);
      fc.pre((before.conclusion === 'satisfied' || before.conclusion === 'not_triggered') && request.modeState !== undefined);
      outcomes.note(before.conclusion);
      const after = evaluatePolicy(supplemented(request, SELF_ACTS));
      if (after.conclusion === 'remind' || after.conclusion === 'block') expect(after.reason).toBe('scope_drift');
    };
    fc.assert(fc.property(requestArb(GENERAL), check), { numRuns: NUM_RUNS });
    fc.assert(fc.property(requestArb(OBLIGATION), check), { numRuns: NUM_RUNS });
    expect(outcomes.seen.get('satisfied') ?? 0).toBeGreaterThan(0);
    expect(outcomes.seen.get('not_triggered') ?? 0).toBeGreaterThan(0);
  });
});

// ─── Property 11 ──────────────────────────────────────────────────────────────

describe('Property 11: the built-in exemption cannot be removed', () => {
  const MODE_TARGETS = ['.principles/modes/s1.json', '.principles/modes/sub/s2.json', '.principles/modes/anything.txt'] as const;

  // Validates: Requirements 6.5
  it('Property 11: every effective exempt set contains .principles/modes/', () => {
    fc.assert(
      fc.property(policyArb(GENERAL), fc.subarray(['docs/', 'src/', 'memory/']), (policy, hostDefault) => {
        expect(effectiveExemptPrefixes(policy, { builtin: BUILTIN_EXEMPT, hostDefault })).toContain('.principles/modes/');
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // Validates: Requirements 6.5
  it('Property 11: a write whose targets all lie under .principles/modes/ is not_triggered under any facts and registrations', () => {
    fc.assert(
      fc.property(requestArb(GENERAL), fc.array(fc.constantFrom(...MODE_TARGETS), { minLength: 1, maxLength: 3 }), (request, targets) => {
        expect(request.env.effectiveExemptPrefixes).toContain('.principles/modes/');
        const write = { ...request, input: inputOf({ kind: 'write', targets, recovery: undefined }) };
        const e = evaluatePolicy(write);
        expect(e.conclusion).toBe('not_triggered');
        if (write.policy.appliesTo.includes('write')) expect(e.reason).toBe('exempt');
        const result = toRuleHostResult(e, write);
        expect(result).toMatchObject({ decision: 'allow', matched: false });
        expect(result.advisory).toBeUndefined();
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 12 ──────────────────────────────────────────────────────────────

describe('Property 12: structural properties of the judgement', () => {
  // Validates: Requirements 10.1, 10.2, 10.3, 10.4, 10.6, 10.7, 10.9
  it('Property 12: matches the reference model, maps to RuleHostResult as specified and is repeatable', () => {
    fc.assert(
      fc.property(requestArb(GENERAL), (request) => {
        const snapshot = JSON.stringify(request);
        const e = evaluatePolicy(request);
        const reference = referenceJudge(request);
        expect({ conclusion: e.conclusion, reason: e.reason, missing: e.missing }).toEqual(reference);

        const { policy, input } = request;
        const kind = input.action.canonicalKind;
        const applicable = (kind === 'write' || kind === 'execute' || kind === 'agent' || kind === 'communicate') && policy.appliesTo.includes(kind);
        if (input.action.recoveryControl !== undefined || !applicable) expect(e.conclusion).toBe('not_triggered');
        else if (kind === 'write' && input.action.targetPaths === undefined) expect(e.conclusion).toBe('unknown');

        const result = toRuleHostResult(e, request);
        expect(validateRuleHostResult(result)).toEqual({ valid: true, errors: [] });
        expect(result.decision === 'block').toBe(e.conclusion === 'block');
        if (e.conclusion === 'remind') {
          expect(result).toMatchObject({ decision: 'allow', matched: false });
          expect(typeof result.advisory === 'string' && result.advisory.length > 0).toBe(true);
        } else {
          expect(result.advisory).toBeUndefined();
          if (e.conclusion !== 'block') expect(result).toMatchObject({ decision: 'allow', matched: false });
        }

        expect(evaluatePolicy(request)).toEqual(e);
        expect(JSON.stringify(request)).toBe(snapshot);
      }),
      { numRuns: 600 },
    );
  });

  // Generator-collapse guard. The random exploration above must not silently
  // degenerate into a single conclusion class (the oracle comparison would go
  // vacuous). Coverage of the rare conclusions (satisfied/remind ≈ 0.6% per
  // draw) over random seeds is probabilistic — measured ≈2.5–5% flake per CI
  // run — so the guard replays a FIXED seed instead: deterministic per commit,
  // and loud when a generator change collapses coverage (pick a fresh seed
  // after verifying the generator still reaches every class).
  it('Property 12 coverage: the generator reaches every conclusion class (seeded, deterministic)', () => {
    const conclusions = counter();
    fc.assert(
      fc.property(requestArb(GENERAL), (request) => {
        conclusions.note(evaluatePolicy(request).conclusion);
      }),
      { numRuns: 600, seed: 1 },
    );
    const all: readonly PolicyConclusion[] = ['not_triggered', 'unknown', 'satisfied', 'waived', 'observe', 'remind', 'block'];
    for (const conclusion of all) expect(conclusions.seen.get(conclusion) ?? 0, `generator never produced ${conclusion}`).toBeGreaterThan(0);
  });
});

// ─── Renderer fault injection ─────────────────────────────────────────────────

const RENDER_METHODS = ['block', 'remind', 'scopeDrift'] as const;
type RenderMethod = (typeof RENDER_METHODS)[number];

function faultyRenderer(method: RenderMethod, fault: 'throw' | 'empty' | 'valid'): PolicyMessageRenderer {
  const render = (name: RenderMethod, fallback: () => string): string => {
    if (name === method && fault === 'throw') throw new Error('injected renderer fault');
    if (name === method && fault === 'empty') return '';
    return fallback();
  };
  return {
    block: (...args) => render('block', () => MINIMAL_POLICY_MESSAGE_RENDERER.block(...args)),
    remind: (...args) => render('remind', () => MINIMAL_POLICY_MESSAGE_RENDERER.remind(...args)),
    scopeDrift: (...args) => render('scopeDrift', () => MINIMAL_POLICY_MESSAGE_RENDERER.scopeDrift(...args)),
  };
}

describe('Renderer fault injection: degradation without changing the judgement', () => {
  it('a throwing or empty renderer never changes a block and always degrades a reminder visibly', () => {
    const selections = counter();
    fc.assert(
      fc.property(requestArb({ ...UNMET, noOwnWaivers: true }), (request) => {
        const evaluation = evaluatePolicy(request);
        const activeMethod: RenderMethod | null = evaluation.reason === 'scope_drift'
          ? 'scopeDrift'
          : evaluation.conclusion === 'block'
            ? 'block'
            : evaluation.conclusion === 'remind'
              ? 'remind'
              : null;
        for (const method of RENDER_METHODS) {
          for (const fault of ['throw', 'empty', 'valid'] as const) {
            const activeFault = activeMethod === method && fault !== 'valid';
            if (activeMethod !== null) selections.note(`${activeMethod}:${fault}`);
            const host = toRuleHostResult(evaluation, request, faultyRenderer(method, fault));
            expect(validateRuleHostResult(host)).toEqual({ valid: true, errors: [] });
            if (evaluation.conclusion === 'block') {
              expect(host.decision).toBe('block');
              expect(host.matched).toBe(true);
              expect(host.advisory).toBeUndefined();
              if (activeFault) expect(host.diagnostics?.renderFault).toBeDefined();
            } else if (evaluation.conclusion === 'remind') {
              expect(host.decision).toBe('allow');
              if (activeFault) {
                expect(host.reason).toBe('policy_remind_render_failed');
                expect(host.advisory).toBeUndefined();
                expect(host.diagnostics?.renderFault).toBeDefined();
              } else {
                expect(typeof host.advisory === 'string' && host.advisory.length > 0).toBe(true);
              }
            } else {
              expect(host.decision).toBe('allow');
              expect(host.advisory).toBeUndefined();
            }
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
    expect(selections.seen.get('block:throw') ?? 0).toBeGreaterThan(0);
    expect(selections.seen.get('remind:throw') ?? 0).toBeGreaterThan(0);
  });
});

// ─── Property 24 ──────────────────────────────────────────────────────────────

describe('Property 24: enforcement level and escalation', () => {
  // Validates: Requirements 12.1, 12.2, 12.3, 12.4
  it('Property 24: an unmet, unwaived obligation gets the tier the enforcement and the live reminders call for', () => {
    const tiers = counter();
    fc.assert(
      fc.property(requestArb({ ...UNMET, noOwnWaivers: true }), (request) => {
        const { start, escalateAfterReminders: threshold } = request.enforcement;
        const t0 = baseOf(request);
        const live = (mode(request).remindersByRule[RULE_ID] ?? []).map((time) => Date.parse(time)).filter((time) => t0 === null || time > t0).length;
        let expected: PolicyConclusion = start;
        if (start === 'remind' && threshold !== null && live >= threshold) expected = 'block';
        const e = evaluatePolicy(request);
        tiers.note(`${expected}`);
        expect(e.conclusion).toBe(expected);
        expect(e.reason).toBe('obligation_unmet');
        if (start === 'remind' && threshold !== null) expect(e.conclusion === 'block').toBe(live >= threshold);
      }),
      { numRuns: NUM_RUNS },
    );
    for (const tier of ['observe', 'remind', 'block']) expect(tiers.seen.get(tier) ?? 0).toBeGreaterThan(0);
  });
});

// ─── Property 25 (evaluator half) ─────────────────────────────────────────────

describe('Property 25: waiver timeliness', () => {
  // Validates: Requirements 10.6, 12.6
  it('Property 25: waived iff the obligation is unmet and a waiver of this rule is later than the base', () => {
    const outcomes = counter();
    fc.assert(
      fc.property(requestArb(UNMET), (request) => {
        const t0 = baseOf(request);
        const own = (mode(request).waiversByRule[RULE_ID] ?? []).map((time) => Date.parse(time));
        const timely = own.some((time) => laterThanBase(time, t0));
        const e = evaluatePolicy(request);
        outcomes.note(String(timely));
        expect(e.conclusion === 'waived').toBe(timely);
        // The quota is the Mode_CLI's business: the judgement does not read it.
        for (const waiverQuota of [0, 3]) {
          expect(evaluatePolicy({ ...request, enforcement: { ...request.enforcement, waiverQuota } }).conclusion).toBe(e.conclusion);
        }
      }),
      { numRuns: NUM_RUNS },
    );
    expect(outcomes.seen.get('true') ?? 0).toBeGreaterThan(0);
    expect(outcomes.seen.get('false') ?? 0).toBeGreaterThan(0);
  });

  // Validates: Requirements 10.6, 12.6
  it('Property 25: a met obligation is never waived, whatever waivers exist', () => {
    fc.assert(
      fc.property(requestArb(EXACT_OBLIGATION), (request) => {
        const met = evaluatePolicy(supplemented(request, request.policy.obligation.acts));
        expect(met.conclusion).not.toBe('waived');
        expect(met.missing).toEqual({ acts: [], customChecks: [] });
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
