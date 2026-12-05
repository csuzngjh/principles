/**
 * Property 2 (Requirement 1.7): the history-unavailable invariant of
 * validateRuleContextV2 is independent of `facts.sessionWriteTargets`.
 *
 * Validates: Requirements 1.7
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  validateRuleContextV2,
  type CanonicalKind,
  type RuleContextV2,
  type SessionWriteTargets,
  type RuleToolCallRecord,
  type RuleToolOutcome,
} from '../rule-context-v2.js';

const NUM_RUNS = 200;

const kindArb = fc.constantFrom<CanonicalKind>('read', 'search', 'write', 'agent');
const outcomeArb = fc.constantFrom<RuleToolOutcome>('success', 'failure', 'blocked', 'unknown');
const pathArb = fc.option(
  fc.constantFrom('src/a.ts', 'src/b.ts', 'docs/readme.md', 'lib/x/y.ts', 'a.ts'),
  { nil: null },
);

type EvidenceStateValue = 'yes' | 'no' | 'unknown';
type CountField = 'readCount' | 'writeCount' | 'uniqueWritePathCount' | 'sameActionBlockCount';
const COUNT_FIELDS: readonly CountField[] = ['readCount', 'writeCount', 'uniqueWritePathCount', 'sameActionBlockCount'];

const countArb = fc.option(fc.nat({ max: 1000 }), { nil: null });
const priorReadArb = fc.constantFrom<EvidenceStateValue>('yes', 'no', 'unknown');

const unavailableCallsArb = fc.array(
  fc.record({ canonicalKind: kindArb, normalizedPath: pathArb, outcome: outcomeArb }),
  { minLength: 0, maxLength: 5 },
);

const baseFactsArb = fc.record({
  readCount: countArb,
  writeCount: countArb,
  uniqueWritePathCount: countArb,
  sameActionBlockCount: countArb,
  priorReadOfTarget: priorReadArb,
});

const historyUnavailableArb = fc.record({
  truncated: fc.boolean(),
  reason: fc.string({ minLength: 1, maxLength: 40 }),
  calls: unavailableCallsArb,
});

const sessionWriteTargetsArb: fc.Arbitrary<SessionWriteTargets | undefined> = fc.oneof(
  fc.constant(undefined),
  fc.record({
    status: fc.constant('available' as const),
    lowerBound: fc.nat({ max: 50 }),
    includesCurrent: fc.boolean(),
  }),
  fc.record({
    status: fc.constant('unavailable' as const),
    reason: fc.string({ minLength: 1, maxLength: 300 }),
  }),
);

function buildUnavailableContext(
  h: { truncated: boolean; reason: string; calls: readonly { canonicalKind: CanonicalKind; normalizedPath: string | null; outcome: RuleToolOutcome }[] },
  facts: { readCount: number | null; writeCount: number | null; uniqueWritePathCount: number | null; sameActionBlockCount: number | null; priorReadOfTarget: EvidenceStateValue },
  swt: SessionWriteTargets | undefined,
): RuleContextV2 {
  return {
    version: 2,
    history: {
      status: 'unavailable',
      unavailableReason: h.reason,
      truncated: h.truncated,
      calls: h.calls.map((r, i): RuleToolCallRecord => ({
        sequenceId: i + 1,
        toolName: `tool-${r.canonicalKind}`,
        canonicalKind: r.canonicalKind,
        normalizedPath: r.normalizedPath,
        paramsSummary: {},
        outcome: r.outcome,
      })),
    },
    facts: swt === undefined ? { ...facts } : { ...facts, sessionWriteTargets: swt },
  };
}

const referenceValid = (f: { readCount: number | null; writeCount: number | null; uniqueWritePathCount: number | null; sameActionBlockCount: number | null; priorReadOfTarget: EvidenceStateValue }): boolean =>
  f.readCount === null && f.writeCount === null && f.uniqueWritePathCount === null
  && f.sameActionBlockCount === null && f.priorReadOfTarget === 'unknown';

// Bias towards the all-null/unknown posture so the "valid" branch is exercised often.
const factsBiasedArb = fc.oneof(
  baseFactsArb,
  fc.constant({ readCount: null, writeCount: null, uniqueWritePathCount: null, sameActionBlockCount: null, priorReadOfTarget: 'unknown' }),
);

describe('Property 2: unavailable history invariant ignores sessionWriteTargets', () => {
  // Validates: Requirements 1.7
  it('Property 2a: verdict equals the reference assertion under every sessionWriteTargets value', () => {
    fc.assert(
      fc.property(
        historyUnavailableArb,
        factsBiasedArb,
        fc.tuple(sessionWriteTargetsArb, sessionWriteTargetsArb, sessionWriteTargetsArb),
        (h, facts, [a, b, c]) => {
          const expected = referenceValid(facts);
          const variants: (SessionWriteTargets | undefined)[] = [
            undefined,
            { status: 'available', lowerBound: 7, includesCurrent: true },
            { status: 'unavailable', reason: 'host could not compute' },
            a, b, c,
          ];
          for (const swt of variants) {
            const result = validateRuleContextV2(buildUnavailableContext(h, facts, swt));
            expect(result.valid).toBe(expected);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  // Validates: Requirements 1.7
  it('Property 2b: any single-point mutation of an exact fact is rejected and the error names that field', () => {
    const mutationArb = fc.oneof(
      fc.record({ kind: fc.constant('count' as const), field: fc.constantFrom(...COUNT_FIELDS), value: fc.nat({ max: 1000 }) }),
      fc.record({ kind: fc.constant('prior' as const), value: fc.constantFrom<EvidenceStateValue>('yes', 'no') }),
    );
    const swtArb = fc.oneof(
      fc.constant(undefined),
      fc.record({
        status: fc.constant('available' as const),
        lowerBound: fc.integer({ min: 1, max: 50 }),
        includesCurrent: fc.boolean(),
      }),
      fc.record({ status: fc.constant('unavailable' as const), reason: fc.string({ minLength: 1, maxLength: 300 }) }),
    );
    fc.assert(
      fc.property(historyUnavailableArb, mutationArb, swtArb, (h, mutation, swt) => {
        const canonical = { readCount: null, writeCount: null, uniqueWritePathCount: null, sameActionBlockCount: null, priorReadOfTarget: 'unknown' as EvidenceStateValue };
        const facts = mutation.kind === 'count'
          ? { ...canonical, [mutation.field]: mutation.value }
          : { ...canonical, priorReadOfTarget: mutation.value };
        const result = validateRuleContextV2(buildUnavailableContext(h, facts, swt));
        const field = mutation.kind === 'count' ? mutation.field : 'priorReadOfTarget';
        expect(result.valid).toBe(false);
        expect(result.errors.some((e) => e.includes(field))).toBe(true);
        expect(result.errors.some((e) => e.includes('sessionWriteTargets'))).toBe(false);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
