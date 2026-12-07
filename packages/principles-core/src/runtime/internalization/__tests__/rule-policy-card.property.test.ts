/**
 * Property 17: rule card determinism and completeness (SPEC-PD-RULE-POLICY-001
 * Requirement 17; design.md P-8).
 *
 * For any valid rule / enforcement / host / locale, `renderRulePolicyCard`
 * is deterministic (identical inputs render byte-identical output) and complete:
 * the card carries the registry names of the required acts, the follow-up
 * question text, the effective waiver prefixes, `messages.why`, the fixed
 * enforcement and appeal phrases, and the catalog labels of the facts the
 * trigger expression references.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { COGNITIVE_ACTS, type CognitiveActId } from '../rule-policy/cognitive-acts.js';
import { FACT_CATALOG } from '../rule-policy/fact-catalog.js';
import { renderRulePolicyCard, type RulePolicyCardHost } from '../rule-policy/rule-policy-card.js';
import { effectiveExemptPrefixes, validateRulePolicyV2, type PolicyEnforcement, type RulePolicyV2 } from '../rule-policy/rule-policy.js';

const NUM_RUNS = 200;

const ACT_IDS = Object.keys(COGNITIVE_ACTS) as CognitiveActId[];
const NUMERIC_FACTS = (['session.writeTargets', 'session.toolFailureStreak'] as const).filter((id) => Object.hasOwn(FACT_CATALOG, id));
const SAFE_TEXT = fc.array(fc.constantFrom(...'abcdefgh STUVWXYZ0123456789_-'.split('')), { minLength: 3, maxLength: 24 }).map((chars) => chars.join(''));

const hostArb: fc.Arbitrary<RulePolicyCardHost> = fc.record({
  exemptPrefixes: fc.array(fc.constantFrom('memory/', '.state/', '.principles/', 'custom-prefix/'), { minLength: 0, maxLength: 3 }),
  hasDesignGate: fc.boolean(),
  hasAdvisoryChannel: fc.boolean(),
});

const enforcementArb: fc.Arbitrary<PolicyEnforcement | null> = fc.option(
  fc.record({
    start: fc.constantFrom('observe' as const, 'remind' as const, 'block' as const),
    escalateAfterReminders: fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
    waiverQuota: fc.integer({ min: 0, max: 5 }),
  }),
  { nil: null },
);

const policyArb = (): fc.Arbitrary<RulePolicyV2> => fc.record({
  appliesTo: fc.uniqueArray(fc.constantFrom('write' as const, 'execute' as const, 'agent' as const), { minLength: 1, maxLength: 3 }),
  acts: fc.uniqueArray(fc.constantFrom(...ACT_IDS), { minLength: 1, maxLength: 3 }),
  factId: fc.constantFrom(...NUMERIC_FACTS),
  threshold: fc.integer({ min: 1, max: 9 }),
  label: SAFE_TEXT,
  why: SAFE_TEXT,
  questions: fc.array(fc.record({ id: SAFE_TEXT, question: SAFE_TEXT }), { minLength: 0, maxLength: 2 }),
  freshAfter: fc.constantFrom('session' as const, 'session.lastWriteAt' as const, 'session.previousHighImpactAt' as const),
  scopeEnforce: fc.boolean(),
  extraExempt: fc.array(fc.constantFrom('extra-a/', 'extra-b/'), { minLength: 0, maxLength: 2 }),
}).map((parts) => {
  // scope.enforce=true requires the 'scope' act (validator invariant) — correlate the
  // generator instead of discarding those samples, so the enforced-scope path is covered.
  const acts = parts.scopeEnforce
    ? ['scope' as const, ...parts.acts.filter((act) => act !== 'scope')].slice(0, parts.acts.length)
    : parts.acts;
  return {
  version: 2,
  principleId: 'a1100000-0000-4000-8000-000000000099',
  appliesTo: parts.appliesTo,
  trigger: { cmp: '>=', left: { fact: parts.factId }, right: { const: parts.threshold } },
  obligation: {
    label: parts.label,
    acts,
    // customCheckIdPattern is /^[a-z0-9_]{1,32}$/ — hyphens are illegal, so the id is positional
    // (unique within the obligation) and never derived from arbitrary generated text. The check's
    // act must be a member of the final acts list, so it is drawn from `acts`, not the raw draw.
    customChecks: parts.questions.map((q, i) => ({ id: `check_${i}`, act: acts[0], question: q.question })),
    freshAfter: parts.freshAfter,
    scope: { enforce: parts.scopeEnforce },
    requireEvidenceCrossCheck: false,
  },
  suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
  extraExemptPrefixes: parts.extraExempt,
  messages: { why: parts.why },
  tests: [
    { id: 'source-case', origin: 'source', description: 'source-case', facts: { [parts.factId]: parts.threshold }, expect: 'trigger' },
    { id: 'positive-a', origin: 'positive', description: 'positive-a', facts: { [parts.factId]: parts.threshold }, expect: 'trigger' },
    { id: 'positive-b', origin: 'positive', description: 'positive-b', facts: { [parts.factId]: parts.threshold + 1 }, expect: 'trigger' },
    { id: 'negative-a', origin: 'negative', description: 'negative-a', facts: { [parts.factId]: 0 }, expect: 'no_trigger' },
    { id: 'negative-b', origin: 'negative', description: 'negative-b', facts: { [parts.factId]: parts.threshold - 1 }, expect: 'no_trigger' },
  ],
  } as unknown as RulePolicyV2;
});

function flatten(card: ReturnType<typeof renderRulePolicyCard>): string {
  return [card.title, card.summary, ...card.details, card.promptLine].join('\n');
}

describe('Property 17: rule card determinism and completeness', () => {
  it('renders deterministically and completely for any valid inputs', () => {
    fc.assert(
      fc.property(
        fc.record({
          host: hostArb,
          enforcement: enforcementArb,
          generated: fc.constantFrom('zh-CN' as const, 'en' as const).chain((locale) => policyArb().map((policy) => ({ policy, locale }))),
        }),
        ({ host, enforcement, generated: { policy, locale } }) => {
          const validated = validateRulePolicyV2(policy);
          fc.pre(validated.ok);
          const first = renderRulePolicyCard(policy, enforcement, host, locale);
          const second = renderRulePolicyCard(policy, enforcement, host, locale);

          // Determinism: byte-identical across repeated renders.
          expect(first).toEqual(second);

          const text = flatten(first);
          // Required act names come from the registry, in the render locale.
          for (const act of policy.obligation.acts) {
            expect(text).toContain(COGNITIVE_ACTS[act].text[locale].name);
          }
          // Follow-up question text appears verbatim.
          for (const check of policy.obligation.customChecks) {
            expect(text).toContain(check.question);
          }
          // messages.why appears verbatim.
          expect(text).toContain(policy.messages.why);
          // Catalog labels of the facts the trigger references appear.
          const factId = (policy.trigger as { left: { fact: keyof typeof FACT_CATALOG } }).left.fact;
          const {label} = FACT_CATALOG[factId];
          expect(text).toContain(label[locale]);
          // Fixed enforcement phrases: chosen start phrasing and appeal phrasing.
          if (enforcement !== null) {
            if (enforcement.start === 'observe') expect(text).toMatch(locale === 'en' ? /observe only/ : /只观察/);
            if (enforcement.start === 'remind') expect(text).toMatch(locale === 'en' ? /remind/ : /提醒/);
            if (enforcement.start === 'block') expect(text).toMatch(locale === 'en' ? /block/ : /拦截/);
            if (enforcement.waiverQuota > 0) expect(text).toMatch(locale === 'en' ? /waivable/ : /可申辩/);
            else expect(text).toMatch(locale === 'en' ? /not waivable/ : /不可申辩/);
          } else {
            expect(text).toMatch(locale === 'en' ? /undecided/ : /未定/);
          }
          // Effective waiver prefixes: custom extras the Owner added must be listed.
          const effective = effectiveExemptPrefixes(policy, { builtin: [], hostDefault: host.exemptPrefixes });
          for (const prefix of policy.extraExemptPrefixes) {
            expect(effective).toContain(prefix);
            expect(text).toContain(prefix);
          }
          // The prompt line exists and carries the rule title.
          expect(first.promptLine.length).toBeGreaterThan(0);
          expect(first.promptLine).toContain(policy.obligation.label);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
