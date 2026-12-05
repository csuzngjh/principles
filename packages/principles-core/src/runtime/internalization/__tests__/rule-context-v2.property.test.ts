/**
 * Property 18 (core half): result-class facts do not depend on `outcome`.
 *
 * The spec wording is "inserting `unknown`-outcome rows leaves
 * outcome-dependent counts unchanged". `computeBehaviorFacts` and
 * `computeConservativeBehaviorFacts` never read `outcome` (counts derive from
 * canonicalKind / targetEvidence / normalizedPath only; sameActionBlockCount is
 * a caller pass-through), so the observable form of the property is:
 * replacing any subset of rows' outcome with `unknown` yields deeply equal
 * facts from both functions.
 *
 * Windows contain only read/search/write/agent rows: execute/other rows make
 * the conservative variant degrade, which would mask the property.
 *
 * Validates: Requirements 16.2
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computeBehaviorFacts,
  computeConservativeBehaviorFacts,
  type CanonicalKind,
  type RuleHistoryWindow,
  type RuleTargetEvidence,
  type RuleToolCallRecord,
  type RuleToolOutcome,
} from '../rule-context-v2.js';

const NUM_RUNS = 200;

const kindArb = fc.constantFrom<CanonicalKind>('read', 'search', 'write', 'agent');
const outcomeArb = fc.constantFrom<RuleToolOutcome>('success', 'failure', 'blocked', 'unknown');
const evidenceArb = fc.constantFrom<RuleTargetEvidence>(
  'structured_path', 'heuristic_path', 'synthetic_tool_label', 'opaque_command', 'no_target', 'unproven',
);
const pathArb = fc.option(
  fc.constantFrom('src/a.ts', 'src/b.ts', 'docs/readme.md', 'lib/x/y.ts', 'a.ts'),
  { nil: null },
);

const rowArb = fc.record({
  canonicalKind: kindArb,
  normalizedPath: pathArb,
  outcome: outcomeArb,
  targetEvidence: fc.option(evidenceArb, { nil: undefined }),
});

const windowArb = fc.record({
  rows: fc.array(rowArb, { minLength: 0, maxLength: 60 }),
  truncated: fc.boolean(),
});

function toWindow(rows: readonly { canonicalKind: CanonicalKind; normalizedPath: string | null; outcome: RuleToolOutcome; targetEvidence?: RuleTargetEvidence }[], truncated: boolean): RuleHistoryWindow {
  const calls: RuleToolCallRecord[] = rows.map((r, i) => {
    const call: RuleToolCallRecord = {
      sequenceId: i + 1,
      toolName: `tool-${r.canonicalKind}`,
      canonicalKind: r.canonicalKind,
      normalizedPath: r.normalizedPath,
      paramsSummary: {},
      outcome: r.outcome,
    };
    if (r.targetEvidence !== undefined) call.targetEvidence = r.targetEvidence;
    return call;
  });
  return { status: 'available', truncated, calls };
}

describe('Property 18: unknown outcome does not change behavior facts', () => {
  // Validates: Requirements 16.2
  it('Property 18a: replacing any subset of outcomes with unknown leaves both facts functions unchanged', () => {
    fc.assert(
      fc.property(
        fc.record({
          window: windowArb,
          mask: fc.array(fc.boolean(), { minLength: 60, maxLength: 60 }),
          target: pathArb,
          targetEvidence: evidenceArb,
          blockCount: fc.option(fc.nat({ max: 5 }), { nil: null }),
        }),
        ({ window: { rows, truncated }, mask, target, targetEvidence, blockCount }) => {
          const original = toWindow(rows, truncated);
          const mutated = toWindow(rows.map((r, i) => (mask[i] ? { ...r, outcome: 'unknown' as const } : r)), truncated);

          expect(computeBehaviorFacts(mutated, target, blockCount)).toEqual(computeBehaviorFacts(original, target, blockCount));
          expect(computeConservativeBehaviorFacts(mutated, target, blockCount))
            .toEqual(computeConservativeBehaviorFacts(original, target, blockCount));

          const structuredTarget = { path: target, evidence: targetEvidence };
          expect(computeBehaviorFacts(mutated, structuredTarget, blockCount)).toEqual(computeBehaviorFacts(original, structuredTarget, blockCount));
          expect(computeConservativeBehaviorFacts(mutated, structuredTarget, blockCount))
            .toEqual(computeConservativeBehaviorFacts(original, structuredTarget, blockCount));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
