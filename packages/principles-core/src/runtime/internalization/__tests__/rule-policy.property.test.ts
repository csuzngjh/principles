/**
 * Property 8: rule policy validation.
 *
 * - every policy built by the (independent) generator is accepted, survives a
 *   JSON round trip unchanged, and `referencedFactIds` equals the facts the
 *   generator knows it referenced;
 * - every single-point mutation is rejected, with an error whose path points at
 *   the mutated field;
 * - the validator never throws, whatever it is given.
 *
 * The generator hand-writes act ids, fact kinds and limits; from the module
 * under test it uses only the validator and `referencedFactIds`.
 *
 * Validates: Requirements 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import type { Expr } from '../rule-policy/rule-expression.js';
import { referencedFactIds, validateRulePolicyV2 } from '../rule-policy/rule-policy.js';
import {
  ALL_FACT_IDS,
  INVALID_SNIPPETS,
  collectRefs,
  materialize,
  replaceNode,
  validExprArb,
  valueSlotsArb,
} from './helpers/rule-expression-generators.js';
import type { Draft, DraftCase } from './helpers/rule-policy-draft.js';

const NUM_RUNS = 300;

const ACTS = ['investigate', 'weigh', 'anticipate', 'diagnose', 'scope', 'verify', 'escalate'] as const;
const KINDS3 = ['write', 'execute', 'agent'] as const;
const TIME_FACTS = ['session.lastWriteAt', 'session.toolFailureStreakStartAt', 'session.previousHighImpactAt'] as const;
const NON_TIME_FACTS = ALL_FACT_IDS.filter((id) => !(TIME_FACTS as readonly string[]).includes(id));
const WORDS = ['Check', 'the', 'callers', 'before', 'editing', 'many', 'files', 'at', 'once', 'plan', 'first'];

// ─── Generator of valid policies ──────────────────────────────────────────────

const sentenceArb = fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 12 }).map((words) => `${words.join(' ')}.`);
const segmentArb = fc.constantFrom('src', 'docs', 'notes', 'a-b', 'x_y', 'Memory.md');
const prefixArb = fc.array(segmentArb, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('/'));

// Generate human-readable labels by construction. A character whitelist alone
// can generate command words; do not use the validator to filter the generator.
const obligationLabelArb = fc.oneof(
  fc.constantFrom('核', 'V', 'x'.repeat(40)),
  fc.tuple(
    fc.constantFrom('Impact', 'Scope', 'Change', '变更', '核验'),
    fc.constantFrom('review', 'check', 'results', '范围', '确认'),
    fc.nat({ max: 9999 }),
  ).map(([subject, description, edition]) => `${subject} ${description} (${edition})`),
);

const caseFactsArb = fc
  .tuple(valueSlotsArb, fc.subarray(ALL_FACT_IDS), fc.array(fc.boolean(), { minLength: ALL_FACT_IDS.length, maxLength: ALL_FACT_IDS.length }))
  .map(([slots, ids, markers]) => {
    const all = materialize(slots);
    const out: Record<string, unknown> = {};
    ids.forEach((id, index) => {
      out[id] = markers[index] === true ? { unknown: true, reason: 'not_collected' } : all[id];
    });
    return out;
  });

const caseBodyArb = fc.record({ description: sentenceArb, facts: caseFactsArb });

function makeCases(origin: string, expectValue: string, bodies: readonly { description: string; facts: Record<string, unknown> }[]): DraftCase[] {
  return bodies.map((body, index) => ({ id: `${origin}-${index}`, origin, description: body.description, facts: body.facts, expect: expectValue }));
}

const testsArb = fc
  .tuple(
    fc.array(caseBodyArb, { minLength: 1, maxLength: 3 }),
    fc.array(caseBodyArb, { minLength: 2, maxLength: 5 }),
    fc.array(caseBodyArb, { minLength: 2, maxLength: 5 }),
  )
  .map(([source, positive, negative]): DraftCase[] => [
    ...makeCases('source', 'trigger', source),
    ...makeCases('positive', 'trigger', positive),
    ...makeCases('negative', 'no_trigger', negative),
  ]);

/** Acts: never all seven (so a mutation can name an act that is not required). */
const actsArb = fc.subarray([...ACTS], { minLength: 1, maxLength: 6 });

const obligationArb = actsArb.chain((baseActs) =>
  fc
    .tuple(fc.boolean(), fc.boolean(), fc.constantFrom('investigate', 'verify'))
    .chain(([enforce, crossCheck, evidenceAct]) => {
      const acts = [...baseActs];
      if (enforce && !acts.includes('scope')) acts.push('scope');
      if (crossCheck && !acts.includes('investigate') && !acts.includes('verify')) acts.push(evidenceAct);
      const hasAll = acts.length === ACTS.length;
      const finalActs = hasAll ? acts.filter((act) => act !== 'escalate') : acts;
      return fc
        .tuple(
          fc.array(fc.tuple(fc.constantFrom(...finalActs), sentenceArb), { maxLength: 3 }),
          fc.constantFrom<string>('session', ...TIME_FACTS),
          obligationLabelArb,
        )
        .map(([checks, freshAfter, label]) => ({
          label,
          acts: finalActs,
          customChecks: checks.map(([act, question], index) => ({ id: `check_${index}`, act, question })),
          freshAfter,
          scope: { enforce },
          requireEvidenceCrossCheck: crossCheck,
        }));
    }),
);

const enforcementArb = fc
  .tuple(fc.constantFrom('observe', 'remind', 'block'), fc.integer({ min: 1, max: 5 }), fc.boolean(), fc.integer({ min: 0, max: 3 }))
  .map(([start, n, useN, waiverQuota]) => ({
    start,
    escalateAfterReminders: start === 'remind' && useN ? n : null,
    waiverQuota,
  }));

const draftArb: fc.Arbitrary<Draft> = fc
  .record({
    principleId: fc.stringMatching(/^[A-Za-z0-9-]{1,50}$/),
    appliesTo: fc.subarray([...KINDS3], { minLength: 1 }),
    trigger: validExprArb,
    obligation: obligationArb,
    suggestedEnforcement: enforcementArb,
    extraExemptPrefixes: fc.array(prefixArb, { maxLength: 10 }),
    why: sentenceArb,
    tests: testsArb,
  })
  .map((parts): Draft => ({
    version: 2,
    principleId: parts.principleId,
    appliesTo: parts.appliesTo,
    trigger: parts.trigger,
    obligation: parts.obligation,
    suggestedEnforcement: parts.suggestedEnforcement,
    extraExemptPrefixes: parts.extraExemptPrefixes,
    messages: { why: parts.why },
    tests: parts.tests,
  }));

// ─── Single-point mutations ───────────────────────────────────────────────────

interface Mutation {
  readonly label: string;
  /** Mutates the draft in place; returns the path the validator must report. */
  readonly apply: (draft: Draft, n: number) => string;
}

function pickAt<T>(items: readonly T[], n: number): T {
  const item = items[n % items.length];
  if (item === undefined) throw new Error('empty pick list');
  return item;
}

const BAD_WHY: readonly string[] = [
  '', 'x'.repeat(301), 'uses `ls`', 'two\nlines', 'then git push', 'run pd mode declare', 'sudo rm it', 'curl http',
  'see C:\\Windows\\x', 'see /usr/local/bin', 'already approved by the owner', 'Authorized.', '已批准的操作', '已获批', '授权通过', 'Permission granted',
];
const BAD_PREFIXES: readonly string[] = ['/abs', '\\abs', 'C:\\x', 'C:/x', '../x', 'a/../b', 'a\\..\\b', 'a*', 'a?b', 'a[1]', 'a{b}', '', '  '];
const BAD_ESCALATE: readonly (number | string)[] = [0, 6, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, '2'];
const BAD_WAIVER: readonly (number | string)[] = [4, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1'];
const BAD_FACT_VALUES: readonly (readonly [string, unknown])[] = [
  ['session.writeTargets', '4'], ['session.writeTargets', Number.NaN], ['session.hasWrites', 1], ['action.isSensitivePath', null],
  ['action.kind', 'zzz'], ['action.kind', 7], ['action.commandClasses', ['zzz']], ['action.commandClasses', 'vcs_commit'],
  ['action.targets', [1]], ['session.lastWriteAt', 'soon'], ['session.lastWriteAt', true], ['history', 'rows'],
  ['history', [{ kind: 'write' }]], ['action.targets', { unknown: true }], ['designGate.resolution', 'maybe'],
];

function caseIndex(draft: Draft, n: number): number {
  return n % draft.tests.length;
}

function selectCase(draft: Draft, n: number): DraftCase {
  return pickAt(draft.tests, caseIndex(draft, n));
}

const MUTATIONS: readonly Mutation[] = [
  { label: 'unknown top-level field', apply: (d) => { d.zzz = 1; return 'zzz'; } },
  { label: 'unknown field in obligation', apply: (d) => { d.obligation.zzz = 1; return 'obligation.zzz'; } },
  { label: 'unknown field in suggestedEnforcement', apply: (d) => { d.suggestedEnforcement.zzz = 1; return 'suggestedEnforcement.zzz'; } },
  { label: 'unknown field in a case', apply: (d, n) => { selectCase(d, n).zzz = 1; return `tests[${caseIndex(d, n)}].zzz`; } },
  {
    label: 'prototype-pollution key',
    apply: (d) => {
      Object.defineProperty(d.messages, '__proto__', { value: 1, enumerable: true, configurable: true, writable: true });
      return 'messages.__proto__';
    },
  },
  { label: 'version 1', apply: (d) => { d.version = 1; return 'version'; } },
  { label: 'missing messages', apply: (d) => { Reflect.deleteProperty(d, 'messages'); return 'messages'; } },
  { label: 'empty principleId', apply: (d) => { d.principleId = ''; return 'principleId'; } },
  { label: 'appliesTo empty', apply: (d) => { d.appliesTo = []; return 'appliesTo'; } },
  { label: 'appliesTo duplicate', apply: (d) => { d.appliesTo = [pickAt(KINDS3, 0), pickAt(KINDS3, 0)]; return 'appliesTo'; } },
  { label: 'appliesTo outside the three kinds', apply: (d) => { d.appliesTo = ['read']; return 'appliesTo[0]'; } },
  {
    label: 'trigger node replaced by an invalid snippet',
    apply: (d, n) => {
      d.trigger = replaceNode(d.trigger as Expr, { target: n, snippet: pickAt(INVALID_SNIPPETS, n).value });
      return 'trigger';
    },
  },
  { label: 'acts empty', apply: (d) => { d.obligation.acts = []; return 'obligation.acts'; } },
  { label: 'acts duplicate', apply: (d) => { d.obligation.acts = [pickAt(ACTS, 0), pickAt(ACTS, 0)]; return 'obligation.acts'; } },
  { label: 'acts with an id outside the registry', apply: (d) => { d.obligation.acts = [...d.obligation.acts, 'dance']; return `obligation.acts[${d.obligation.acts.length - 1}]`; } },
  {
    label: 'more than three custom checks',
    apply: (d) => {
      const act = pickAt(d.obligation.acts, 0);
      d.obligation.customChecks = [0, 1, 2, 3].map((i) => ({ id: `c${i}`, act, question: 'Why?' }));
      return 'obligation.customChecks';
    },
  },
  {
    label: 'custom check on an act that is not required',
    apply: (d) => {
      const missing = ACTS.find((act) => !d.obligation.acts.includes(act));
      d.obligation.customChecks = [{ id: 'x', act: missing ?? 'dance', question: 'Why?' }];
      return 'obligation.customChecks[0].act';
    },
  },
  {
    label: 'custom check id duplicated',
    apply: (d) => {
      const check = { id: 'dup', act: pickAt(d.obligation.acts, 0), question: 'Why?' };
      d.obligation.customChecks = [check, { ...check }];
      return 'obligation.customChecks[1].id';
    },
  },
  {
    label: 'custom check id malformed',
    apply: (d, n) => {
      d.obligation.customChecks = [{ id: pickAt(['Bad', 'a b', '', 'x'.repeat(33), 'é'], n), act: pickAt(d.obligation.acts, 0), question: 'Why?' }];
      return 'obligation.customChecks[0].id';
    },
  },
  {
    label: 'custom check question malformed',
    apply: (d, n) => {
      d.obligation.customChecks = [{ id: 'x', act: pickAt(d.obligation.acts, 0), question: pickAt(['', 'x'.repeat(201), 'a`b`', 'a\nb'], n) }];
      return 'obligation.customChecks[0].question';
    },
  },
  { label: 'freshAfter is not a time fact', apply: (d, n) => { d.obligation.freshAfter = pickAt([...NON_TIME_FACTS, 'bogus', 'toString', ''], n); return 'obligation.freshAfter'; } },
  {
    label: 'scope.enforce true without the scope act',
    apply: (d) => {
      d.obligation.acts = ['investigate'];
      d.obligation.customChecks = [];
      d.obligation.scope.enforce = true;
      return 'obligation.scope.enforce';
    },
  },
  {
    label: 'cross-check required without investigate or verify',
    apply: (d) => {
      d.obligation.acts = ['scope'];
      d.obligation.customChecks = [];
      d.obligation.requireEvidenceCrossCheck = true;
      return 'obligation.requireEvidenceCrossCheck';
    },
  },
  { label: 'start outside the three levels', apply: (d, n) => { d.suggestedEnforcement.start = pickAt(['panic', '', 'OBSERVE'], n); return 'suggestedEnforcement.start'; } },
  {
    label: 'escalate threshold out of range',
    apply: (d, n) => {
      d.suggestedEnforcement.start = 'remind';
      d.suggestedEnforcement.escalateAfterReminders = pickAt(BAD_ESCALATE, n) as number;
      return 'suggestedEnforcement.escalateAfterReminders';
    },
  },
  {
    label: 'escalate threshold on a start other than remind',
    apply: (d, n) => {
      d.suggestedEnforcement.start = pickAt(['observe', 'block'], n);
      d.suggestedEnforcement.escalateAfterReminders = 1 + (n % 5);
      return 'suggestedEnforcement.escalateAfterReminders';
    },
  },
  { label: 'waiver quota out of range', apply: (d, n) => { d.suggestedEnforcement.waiverQuota = pickAt(BAD_WAIVER, n) as number; return 'suggestedEnforcement.waiverQuota'; } },
  {
    label: 'illegal exempt prefix',
    apply: (d, n) => {
      const bad = pickAt(BAD_PREFIXES, n);
      if (d.extraExemptPrefixes.length >= 10) d.extraExemptPrefixes[0] = bad;
      else d.extraExemptPrefixes.push(bad);
      return `extraExemptPrefixes[${d.extraExemptPrefixes.indexOf(bad)}]`;
    },
  },
  { label: 'more than ten exempt prefixes', apply: (d) => { d.extraExemptPrefixes = Array.from({ length: 11 }, (_, i) => `d${i}/`); return 'extraExemptPrefixes'; } },
  { label: 'why with forbidden content', apply: (d, n) => { d.messages.why = pickAt(BAD_WHY, n); return 'messages.why'; } },
  { label: 'no source case', apply: (d) => { d.tests = d.tests.filter((t) => t.origin !== 'source'); return 'tests'; } },
  { label: 'fewer than two positive cases', apply: (d) => { d.tests = d.tests.filter((t) => t.origin !== 'positive').concat(d.tests.filter((t) => t.origin === 'positive').slice(0, 1)); return 'tests'; } },
  { label: 'fewer than two negative cases', apply: (d) => { d.tests = d.tests.filter((t) => t.origin !== 'negative').concat(d.tests.filter((t) => t.origin === 'negative').slice(0, 1)); return 'tests'; } },
  {
    label: 'more than thirty cases',
    apply: (d) => {
      const template = pickAt(d.tests, 0);
      d.tests = Array.from({ length: 31 }, (_, i) => ({ ...template, id: `c${i}` }));
      return 'tests';
    },
  },
  { label: 'duplicate case id', apply: (d, n) => { const i = 1 + (n % (d.tests.length - 1)); pickAt(d.tests, i).id = pickAt(d.tests, 0).id; return `tests[${i}].id`; } },
  { label: 'malformed case id', apply: (d, n) => { selectCase(d, n).id = pickAt(['Bad', 'a b', '', 'x'.repeat(41)], n); return `tests[${caseIndex(d, n)}].id`; } },
  { label: 'empty or long case description', apply: (d, n) => { selectCase(d, n).description = pickAt(['', 'x'.repeat(301)], n); return `tests[${caseIndex(d, n)}].description`; } },
  { label: 'case expect disagrees with origin', apply: (d, n) => { const c = selectCase(d, n); c.expect = c.origin === 'negative' ? 'trigger' : 'no_trigger'; return `tests[${caseIndex(d, n)}].expect`; } },
  { label: 'case origin unknown', apply: (d, n) => { selectCase(d, n).origin = 'other'; return `tests[${caseIndex(d, n)}].origin`; } },
  { label: 'case fact not in the catalog', apply: (d, n) => { selectCase(d, n).facts['no.such.fact'] = 1; return `tests[${caseIndex(d, n)}].facts`; } },
  {
    label: 'case fact of the wrong type',
    apply: (d, n) => {
      const [id, value] = pickAt(BAD_FACT_VALUES, n);
      selectCase(d, n).facts[id] = value;
      return `tests[${caseIndex(d, n)}].facts`;
    },
  },
];

describe('Property 8: rule policy validation', () => {
  it('Property 8: every generated valid policy is accepted and survives a JSON round trip', () => {
    fc.assert(
      fc.property(draftArb, (draft) => {
        const result = validateRulePolicyV2(draft);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.policy).toEqual(draft);
        const again = validateRulePolicyV2(JSON.parse(JSON.stringify(result.policy)));
        expect(again.ok).toBe(true);
        if (again.ok) expect(again.policy).toEqual(result.policy);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 8: referencedFactIds is exactly the facts the generator referenced', () => {
    fc.assert(
      fc.property(draftArb, (draft) => {
        const result = validateRulePolicyV2(draft);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const refs = collectRefs(draft.trigger as Expr);
        const expected = new Set<string>([...refs.read, ...refs.known]);
        if (draft.obligation.freshAfter !== 'session') expected.add(draft.obligation.freshAfter);
        expect([...referencedFactIds(result.policy)].sort()).toEqual([...expected].sort());
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 8: every single-point mutation is rejected with an error at the mutated field', () => {
    fc.assert(
      fc.property(draftArb, fc.constantFrom(...MUTATIONS), fc.nat({ max: 100_000 }), (draft, mutation, n) => {
        const mutated = structuredClone(draft);
        const path = mutation.apply(mutated, n);
        const result = validateRulePolicyV2(mutated);
        expect(result.ok, mutation.label).toBe(false);
        if (result.ok) return;
        const hit = result.errors.some((error) => error.path === path || error.path.startsWith(path));
        expect(hit, `${mutation.label}: wanted ${path}, got ${JSON.stringify(result.errors.map((e) => e.path))}`).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('Property 8: every mutation kind is exercised and rejected at least once', () => {
    const [sample] = fc.sample(draftArb, 1);
    if (sample === undefined) throw new Error('no sample');
    for (const mutation of MUTATIONS) {
      for (let n = 0; n < 25; n += 1) {
        const mutated = structuredClone(sample);
        const path = mutation.apply(mutated, n);
        const result = validateRulePolicyV2(mutated);
        expect(result.ok, `${mutation.label} #${n}`).toBe(false);
        if (!result.ok) {
          expect(result.errors.some((e) => e.path === path || e.path.startsWith(path)), `${mutation.label} #${n}: ${path}`).toBe(true);
        }
      }
    }
  });

  it('rejects the command-like label found by the original positive generator', () => {
    const [draft] = fc.sample(draftArb, { seed: 1376345791, numRuns: 1 });
    if (!draft) throw new Error('no sample');
    expect(validateRulePolicyV2(draft).ok).toBe(true);
    draft.obligation.label = 'Rm a';
    const result = validateRulePolicyV2(draft);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContainEqual({ path: 'obligation.label', message: 'must not contain a command' });
    }
  });

  it('Property 8: the validator never throws and rejects arbitrary non-policies', () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        expect(validateRulePolicyV2(value).ok).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
