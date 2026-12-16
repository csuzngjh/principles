/**
 * Feature: pipeline-prompt-capacity, Property 5: 预算推导与大小门
 *
 * **Validates: Requirements 4.1, 4.2**
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { EVALUATOR_FIXED_OVERHEAD_CHARS, policySizeFailure, resolvePolicySizeBudget } from '../artificer-policy-generation.js';

const NUM_RUNS = 200;
const FORTY_K_WINDOW_CAP = 40_000 * 3; // 40k-token window at the 3 chars/token estimate; any value in range is exercised below

/** Exact reference: floor100(max(0, (8*cap - 10*overhead)/10)) in BigInt (no float drift). */
function referenceBudget(cap: number, overhead: number): number {
  const num = 8n * BigInt(cap) - 10n * BigInt(overhead); // value * 10
  if (num <= 0n) return 0;
  return Number((num / 1000n) * 100n); // floor(num/10/100)*100 for non-negative num
}

const capArb = fc.oneof(
  fc.integer({ min: 0, max: 400_000 }),
  fc.integer({ min: 0, max: 5 }),
  fc.constantFrom(0, 200_000, FORTY_K_WINDOW_CAP, 400_000),
  // exact multiples of 125 => 0.8*cap is an integer multiple of 100
  fc.integer({ min: 0, max: 3_200 }).map((k) => k * 125),
);
const overheadArb = fc.oneof(
  fc.integer({ min: 0, max: 450_000 }),
  fc.constantFrom(0, EVALUATOR_FIXED_OVERHEAD_CHARS, 450_000),
  fc.integer({ min: 0, max: 4_500 }).map((k) => k * 100),
);

describe('Feature: pipeline-prompt-capacity, Property 5: 预算推导与大小门', () => {
  it('A. resolvePolicySizeBudget matches the exact reference and is a bounded, monotone multiple of 100', () => {
    fc.assert(
      fc.property(capArb, overheadArb, fc.tuple(fc.integer({ min: 0, max: 50_000 }), fc.integer({ min: 0, max: 50_000 })), (cap, overhead, [dCap, dOv]) => {
        const b = resolvePolicySizeBudget(cap, overhead);
        expect(b).toBe(referenceBudget(cap, overhead));
        expect(Number.isInteger(b)).toBe(true);
        expect(b).toBeGreaterThanOrEqual(0);
        expect(b % 100).toBe(0);
        expect(b).toBeLessThanOrEqual(0.8 * cap);
        expect(resolvePolicySizeBudget(cap + dCap, overhead)).toBeGreaterThanOrEqual(b);
        expect(resolvePolicySizeBudget(cap, overhead + dOv)).toBeLessThanOrEqual(b);
        // real overhead constant
        const real = resolvePolicySizeBudget(cap, EVALUATOR_FIXED_OVERHEAD_CHARS);
        expect(real).toBe(referenceBudget(cap, EVALUATOR_FIXED_OVERHEAD_CHARS));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('A. real caps with the real overhead', () => {
    expect(resolvePolicySizeBudget(200_000, EVALUATOR_FIXED_OVERHEAD_CHARS)).toBe(referenceBudget(200_000, EVALUATOR_FIXED_OVERHEAD_CHARS));
    expect(resolvePolicySizeBudget(0, 0)).toBe(0);
  });

  const jsonArb: fc.Arbitrary<unknown> = fc.jsonValue();
  /** Object whose JSON length is exactly `target` (target >= 8), else a small fallback. */
  const sizedPolicy = (target: number): unknown => ({ p: 'a'.repeat(Math.max(0, target - 8)) });

  it('B. size gate is null iff JSON length <= budget, with exact failure details', () => {
    const budgetArb = fc.integer({ min: 0, max: 20_000 });
    const caseArb = fc.oneof(
      fc.tuple(jsonArb, budgetArb).map(([x, b]) => ({ x, b })),
      fc.tuple(budgetArb, fc.constantFrom(-1, 0, 1)).map(([b, d]) => ({ x: sizedPolicy(b + d), b })),
      fc.tuple(fc.array(jsonArb, { maxLength: 8 }), budgetArb).map(([x, b]) => ({ x, b })),
      fc.tuple(fc.string({ maxLength: 300 }), budgetArb).map(([x, b]) => ({ x, b })),
      // budget exactly at / around the JSON length of a random value
      fc.tuple(jsonArb, fc.constantFrom(-1, 0, 1)).map(([x, d]) => ({ x, b: Math.max(0, (JSON.stringify(x)?.length ?? 0) + d) })),
    );
    fc.assert(
      fc.property(caseArb, ({ x, b }) => {
        const len = JSON.stringify(x).length;
        const f = policySizeFailure(x, b);
        if (len <= b) {
          expect(f).toBeNull();
        } else {
          expect(f).toMatchObject({ kind: 'validation', details: { actual: len, budget: b } });
          expect(f?.summary.startsWith('rule_policy_too_large')).toBe(true);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('B. unserializable values never throw and yield a bounded rule_policy_unserializable failure', () => {
    // Contract (implementation): summary = 'rule_policy_unserializable: ' + reason, reason sliced to 200 chars,
    // so the summary is <= 27 + 200 chars (the design's "message <= 200" applies to the reason part).
    const PREFIX = 'rule_policy_unserializable: ';
    const longMsg = fc.string({ minLength: 0, maxLength: 1000 });
    const unserializableArb: fc.Arbitrary<unknown> = fc.oneof(
      fc.constant(undefined),
      fc.constant(() => 1),
      fc.constant(Symbol('s')),
      fc.bigInt().map((n) => ({ n })),
      fc.bigInt(),
      fc.constant(null).map(() => {
        const a: Record<string, unknown> = {};
        a.self = a;
        return a;
      }),
      fc.constant(null).map(() => {
        const a: unknown[] = [];
        a.push(a);
        return a;
      }),
      longMsg.map((m) => ({ toJSON: () => { throw new Error(m); } })),
      // non-Error throw value (String(error) path)
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      longMsg.map((m) => ({ nested: { toJSON: () => { throw m; } } })),
    );
    fc.assert(
      fc.property(unserializableArb, fc.integer({ min: 0, max: 1_000_000 }), (x, b) => {
        expect(() => policySizeFailure(x, b)).not.toThrow();
        const f = policySizeFailure(x, b);
        expect(f).toMatchObject({ kind: 'validation' });
        expect(f?.summary.startsWith('rule_policy_unserializable')).toBe(true);
        expect(f?.summary.length).toBeLessThanOrEqual(PREFIX.length + 200);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
