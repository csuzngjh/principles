/**
 * Property 26: 标注用例忠实于标注 (Validates Requirement 13.5)
 *
 * The case a label generates must be faithful to the label: the expectation is
 * fixed by the label kind (correct_block/missed → trigger, false_positive →
 * no_trigger), registration-only labels never produce a case, and the case facts
 * are exactly the source facts — nothing added, dropped or mutated.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { buildPolicyLabelCase, policyLabelCaseExpectation } from '../rule-policy/policy-testing.js';

const CASE_LABELS = ['correct_block', 'false_positive', 'missed'] as const;
const REGISTRATION_LABELS = ['substantive', 'perfunctory', 'unclear'] as const;

const factsArb: fc.Arbitrary<Record<string, unknown>> = fc.dictionary(
  fc.stringMatching(/^[a-z][a-z0-9.]{1,20}$/),
  fc.oneof(fc.string({ maxLength: 30 }), fc.integer(), fc.boolean(), fc.array(fc.integer(), { maxLength: 5 })),
  { maxKeys: 8 },
);

const decisionTargetArb = fc.record({
  kind: fc.constant('decision' as const),
  decisionId: fc.uuid(),
});
const sessionTargetArb = fc.record({
  kind: fc.constant('session' as const),
  sessionId: fc.uuid(),
  toolCallId: fc.integer({ min: 1, max: 99999 }),
});

describe('Property 26: label cases are faithful to their labels', () => {
  it('expectation is fixed by the label kind and facts pass through exactly', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...CASE_LABELS),
        factsArb,
        fc.oneof(decisionTargetArb, sessionTargetArb),
        (label, facts, target) => {
          const spec = buildPolicyLabelCase({ label, facts, target });
          expect(spec).not.toBeNull();
          if (spec === null) return;

          // the label alone fixes the expectation
          const expectedExpect = label === 'false_positive' ? 'no_trigger' : 'trigger';
          expect(spec.expect).toBe(expectedExpect);
          expect(policyLabelCaseExpectation(label)).toBe(expectedExpect);

          // facts are exactly the source facts — same reference, nothing added or dropped
          expect(spec.facts).toBe(facts);
          expect(Object.keys(spec.facts).sort()).toEqual(Object.keys(facts).sort());

          // the description keeps the case traceable to its origin
          if (target.kind === 'decision') {
            expect(spec.description).toContain(target.decisionId);
          } else {
            expect(spec.description).toContain(target.sessionId);
            expect(spec.description).toContain(String(target.toolCallId));
          }
          expect(spec.description).toContain(label);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('registration-only labels never generate a case', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...REGISTRATION_LABELS),
        factsArb,
        fc.oneof(decisionTargetArb, sessionTargetArb),
        (label, facts, target) => {
          expect(buildPolicyLabelCase({ label, facts, target })).toBeNull();
          expect(policyLabelCaseExpectation(label)).toBeNull();
        },
      ),
      { numRuns: 100 },
    );
  });

  it('the expectation mapping depends only on the label, never on facts or target', () => {
    fc.assert(
      fc.property(
        fc.record({
          label: fc.constantFrom(...CASE_LABELS),
          factsA: factsArb,
          factsB: factsArb,
          targetA: fc.oneof(decisionTargetArb, sessionTargetArb),
          targetB: fc.oneof(decisionTargetArb, sessionTargetArb),
        }),
        ({ label, factsA, factsB, targetA, targetB }) => {
          const a = buildPolicyLabelCase({ label, facts: factsA, target: targetA });
          const b = buildPolicyLabelCase({ label, facts: factsB, target: targetB });
          expect(a?.expect).toBe(b?.expect);
        },
      ),
      { numRuns: 100 },
    );
  });
});
