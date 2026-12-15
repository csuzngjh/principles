/**
 * Properties 21-23: the Rule_Expression checker and evaluator.
 *
 * - Property 21: the checker rejects (with located errors) or accepts, and an
 *   accepted expression evaluates safely for any fact assignment.
 * - Property 22: three-valued logic is sound and matches a naive Kleene
 *   reference written independently of the module.
 * - Property 23: the trace of a true result is a sufficient, honest record.
 *
 * Generators and the reference live in `helpers/` and import only types from
 * the module under test.
 *
 * Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  checkExpression,
  evaluateExpression,
  EXPRESSION_LIMITS,
  type Expr,
  type ExprEvaluation,
} from '../rule-policy/rule-expression.js';
import type { FactId } from '../rule-policy/fact-catalog.js';
import {
  ALL_FACT_IDS,
  READABLE_FACT_IDS,
  anythingArb,
  collectRefs,
  countNodes,
  has,
  leafArb,
  limitExprArb,
  materialize,
  mutatedExprArb,
  slotsArb,
  validExprArb,
  valueSlotsArb,
  type Slot,
  type Slots,
} from './helpers/rule-expression-generators.js';
import {
  leafSignatures,
  reevaluateTraceLeaf,
  referenceEvaluate,
  traceLeafSignature,
} from './helpers/rule-expression-reference.js';

const NUM_RUNS = 300;
const NUM_RUNS_ARBITRARY = 500;
const RESULTS = ['true', 'false', 'unknown'];

function accept(input: unknown): Expr {
  const checked = checkExpression(input);
  if (!checked.ok) throw new Error(`expected an accepted expression: ${JSON.stringify(checked.errors)}`);
  return checked.expr;
}

function evaluate(expr: Expr, slots: Slots, maxSteps?: number): ExprEvaluation {
  return evaluateExpression(expr, materialize(slots), maxSteps === undefined ? {} : { maxSteps });
}

function ids(sources: readonly { readonly id: string }[]): string[] {
  return [...new Set(sources.map((source) => source.id))].sort();
}

// ─── Property 21 ──────────────────────────────────────────────────────────────

describe('Property 21: the checker guarantees safe evaluation', () => {
  // Validates: Requirements 9.1, 9.2, 9.4
  it('accepts every generated valid expression, as a rebuilt copy within the limits', () => {
    fc.assert(
      fc.property(validExprArb, (expr) => {
        const checked = checkExpression(expr);
        expect(checked.ok).toBe(true);
        if (!checked.ok) return;
        expect(checked.expr).toEqual(expr);
        expect(checked.expr).not.toBe(expr);
        expect(checked.stats.nodes).toBe(countNodes(expr));
        expect(checked.stats.nodes).toBeLessThanOrEqual(EXPRESSION_LIMITS.maxNodes);
        expect(checked.stats.depth).toBeLessThanOrEqual(EXPRESSION_LIMITS.maxDepth);
      }),
      { numRuns: NUM_RUNS_ARBITRARY },
    );
  });

  it('rejects a valid expression with one node replaced by an invalid snippet, and locates every error', () => {
    fc.assert(
      fc.property(mutatedExprArb, ({ expr, label }) => {
        const checked = checkExpression(expr);
        expect(checked.ok, label).toBe(false);
        if (checked.ok) return;
        expect(checked.errors.length).toBeGreaterThan(0);
        for (const error of checked.errors) {
          expect(error.path.startsWith('$'), `${label}: ${error.path}`).toBe(true);
          expect(error.message.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: NUM_RUNS_ARBITRARY },
    );
  });

  it('rejects every limit-class mutation (depth, nodes, children, string, list, prefix, window)', () => {
    fc.assert(
      fc.property(limitExprArb, ({ expr, label }) => {
        const checked = checkExpression(expr);
        expect(checked.ok, label).toBe(false);
        if (checked.ok) return;
        for (const error of checked.errors) expect(error.path.startsWith('$'), `${label}: ${error.path}`).toBe(true);
      }),
      { numRuns: NUM_RUNS_ARBITRARY },
    );
  });

  it('never throws on arbitrary input; the result is ok within limits, or located errors', () => {
    fc.assert(
      fc.property(anythingArb, (input) => {
        const checked = checkExpression(input);
        if (checked.ok) {
          expect(checked.stats.nodes).toBeLessThanOrEqual(EXPRESSION_LIMITS.maxNodes);
          expect(checked.stats.depth).toBeLessThanOrEqual(EXPRESSION_LIMITS.maxDepth);
          return;
        }
        expect(checked.errors.length).toBeGreaterThan(0);
        for (const error of checked.errors) expect(error.path.startsWith('$')).toBe(true);
      }),
      { numRuns: NUM_RUNS_ARBITRARY },
    );
  });

  it('evaluates any accepted expression over any assignment (legal, unknown, missing, mistyped) within the step bound', () => {
    fc.assert(
      fc.property(validExprArb, slotsArb, fc.option(fc.nat({ max: 40 }), { nil: undefined }), (input, slots, maxSteps) => {
        const checked = checkExpression(input);
        expect(checked.ok).toBe(true);
        if (!checked.ok) return;
        const evaluation = evaluate(checked.expr, slots, maxSteps);
        expect(RESULTS).toContain(evaluation.result);
        expect(evaluation.steps).toBeLessThanOrEqual(maxSteps ?? checked.stats.nodes * 100);
        if (maxSteps === undefined) expect(evaluation.trace.notes).not.toContain('step_budget_exceeded');
      }),
      { numRuns: NUM_RUNS_ARBITRARY },
    );
  });

  it('evaluates what the checker accepts out of mutated input too (no throw, three-valued)', () => {
    fc.assert(
      fc.property(mutatedExprArb, slotsArb, ({ expr }, slots) => {
        const checked = checkExpression(expr);
        if (!checked.ok) return;
        expect(RESULTS).toContain(evaluate(checked.expr, slots).result);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  // The "arbitrary input" examples below pin the hostile-size cases of 9.4.
  describe('hostile input is rejected fast, without a stack overflow', () => {
    function nested(shape: 'not' | 'and', levels: number): unknown {
      let node: unknown = { const: true };
      for (let level = 0; level < levels; level += 1) node = shape === 'not' ? { not: node } : { and: [node] };
      return node;
    }
    function wide(levels: number): unknown {
      if (levels === 0) return { const: true };
      return { and: Array.from({ length: 20 }, () => wide(levels - 1)) };
    }
    const cases: readonly { readonly name: string; readonly input: () => unknown }[] = [
      { name: '100000 children in one and', input: () => ({ and: Array.from({ length: 100_000 }, () => ({ const: true })) }) },
      { name: 'depth 10000 of nested not', input: () => nested('not', 10_000) },
      { name: 'depth 10000 of nested and', input: () => nested('and', 10_000) },
      { name: '8420 nodes, 20-way fan-out', input: () => wide(3) },
      { name: 'a 1,000,000 character string', input: () => ({ cmp: '==', left: { fact: 'action.tool' }, right: { const: 'x'.repeat(1_000_000) } }) },
      { name: 'a 1,000,000 item list', input: () => ({ in: { fact: 'action.tool' }, list: { const: Array.from({ length: 1_000_000 }, () => 'x') } }) },
      { name: 'a 1,000,000 character prefix', input: () => ({ anyUnder: { fact: 'action.targets' }, prefixes: ['p'.repeat(1_000_000)] }) },
      { name: 'an object with 100000 keys', input: () => Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, i])) },
    ];
    checkExpression({ const: true }); // warm up
    it.each(cases)('$name', ({ input }) => {
      const hostile = input();
      const started = performance.now();
      const checked = checkExpression(hostile);
      const elapsed = performance.now() - started;
      expect(checked.ok).toBe(false);
      if (!checked.ok) for (const error of checked.errors) expect(error.path.startsWith('$')).toBe(true);
      expect(elapsed).toBeLessThan(200);
    });
  });

  it('does not run getters of the input', () => {
    let ran = false;
    const trap = {
      get const(): boolean {
        ran = true;
        throw new Error('getter ran');
      },
    };
    expect(checkExpression(trap).ok).toBe(false);
    expect(ran).toBe(false);
  });
});

// ─── Property 22 ──────────────────────────────────────────────────────────────

const fillsArb = fc.array(valueSlotsArb, { minLength: 5, maxLength: 5 });
const falseArb: fc.Arbitrary<Expr> = fc.constantFrom<Expr>(
  { const: false },
  { cmp: '<', left: { const: 1 }, right: { const: 0 } },
  { in: { const: 'a' }, list: { const: [] } },
  { not: { const: true } },
);
const trueArb: fc.Arbitrary<Expr> = fc.constantFrom<Expr>(
  { const: true },
  { cmp: '>', left: { const: 1 }, right: { const: 0 } },
  { in: { const: 'a' }, list: { const: ['a'] } },
  { not: { const: false } },
);
const smallLeavesArb = fc.array(leafArb, { maxLength: 3 });

describe('Property 22: three-valued logic is sound', () => {
  // Validates: Requirements 9.3
  it('agrees with a naive Kleene reference, including which facts were read as unknown', () => {
    fc.assert(
      fc.property(validExprArb, slotsArb, (input, slots) => {
        const expr = accept(input);
        const actual = evaluate(expr, slots);
        const expected = referenceEvaluate(input, slots);
        expect(actual.result).toBe(expected.result);
        if (actual.result !== 'true') expect(ids(actual.trace.unknownFacts)).toEqual([...expected.unknownIds].sort());
      }),
      { numRuns: NUM_RUNS_ARBITRARY },
    );
  });

  it('keeps a true or false result when every unknown fact is replaced by a legal value', () => {
    // `known(f)` observes unknown-ness itself, so facts it reads are not substituted.
    fc.assert(
      fc.property(validExprArb, slotsArb, fillsArb, (input, slots, fills) => {
        const expr = accept(input);
        const base = evaluate(expr, slots);
        if (base.result === 'unknown') return;
        const refs = collectRefs(input);
        const replaceable = [...refs.read].filter((id) => !refs.known.has(id) && slots[id].kind !== 'value');
        for (const fill of fills) {
          const next: Record<FactId, Slot> = { ...slots };
          for (const id of replaceable) next[id] = fill[id];
          expect(evaluate(expr, next).result).toBe(base.result);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('known(f) is never unknown and says whether f holds a legal value', () => {
    fc.assert(
      fc.property(fc.constantFrom(...READABLE_FACT_IDS), slotsArb, (id, slots) => {
        const expr = accept({ known: id });
        const { result } = evaluate(expr, slots);
        expect(['true', 'false']).toContain(result);
        expect(result).toBe(referenceEvaluate({ known: id }, slots).result);
        expect(evaluate(accept({ not: { known: id } }), slots).result).not.toBe('unknown');
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('a false conjunct makes and false and a true disjunct makes or true, whatever else is unknown', () => {
    fc.assert(
      fc.property(fc.record({ before: smallLeavesArb, after: smallLeavesArb, no: falseArb, yes: trueArb, slots: slotsArb }), (drawn) => {
        const { before, after, no, yes, slots } = drawn;
        expect(evaluate(accept({ and: [...before, no, ...after] }), slots).result).toBe('false');
        expect(evaluate(accept({ or: [...before, yes, ...after] }), slots).result).toBe('true');
        // Nested: each side is definite, so the whole is definite, whatever else is unknown.
        const nested: Expr = { or: [{ and: [...before, no] }, { not: { or: [...after, yes] } }] };
        expect(evaluate(accept(nested), slots).result).toBe('false');
        expect(referenceEvaluate(nested, slots).result).toBe('false');
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('an empty path list is never vacuously under a prefix', () => {
    const allUnder: Expr = { allUnder: { fact: 'action.targets' }, prefixes: ['src'] };
    const slots = (targets: readonly string[]): Slots => ({
      ...(Object.fromEntries(ALL_FACT_IDS.map((id) => [id, { kind: 'missing' }])) as unknown as Slots),
      'action.targets': { kind: 'value', value: targets },
    });
    expect(evaluate(accept(allUnder), slots([])).result).toBe('false');
    expect(evaluate(accept(allUnder), slots(['src/a'])).result).toBe('true');
    expect(evaluate(accept(allUnder), slots(['src/a', 'docs/b'])).result).toBe('false');
    expect(evaluate(accept({ not: allUnder }), slots([])).result).toBe('true');
  });

  it('an unparseable time is unknown, not an arbitrary comparison result', () => {
    const later: Expr = { cmp: '>', left: { fact: 'session.lastWriteAt' }, right: { fact: 'session.previousHighImpactAt' } };
    const notEqual: Expr = { cmp: '!=', left: { fact: 'session.lastWriteAt' }, right: { fact: 'session.previousHighImpactAt' } };
    const slots = (lastWriteAt: Slot): Slots => ({
      ...(Object.fromEntries(ALL_FACT_IDS.map((id) => [id, { kind: 'missing' }])) as unknown as Slots),
      'session.lastWriteAt': lastWriteAt,
      'session.previousHighImpactAt': { kind: 'value', value: '2026-12-05T00:00:00.000Z' },
    });
    for (const op of [later, notEqual]) {
      const evaluation = evaluate(accept(op), slots({ kind: 'badTime' }));
      expect(evaluation.result).toBe('unknown');
      expect(evaluation.trace.unknownFacts.map((source) => source.reason)).toEqual(['time_unparseable']);
    }
    expect(evaluate(accept(later), slots({ kind: 'value', value: '2026-12-06T00:00:00.000Z' })).result).toBe('true');
  });

  it('satisfies the Kleene K3 absorption and De Morgan laws for every truth-value pair', () => {
    const byValue = {
      true: accept({ const: true }),
      false: accept({ const: false }),
      unknown: accept({ cmp: '>', left: { fact: 'session.writeTargets' }, right: { const: 0 } }),
    } as const;
    expect(evaluateExpression(byValue.unknown, {}).result).toBe('unknown');

    for (const aValue of RESULTS) {
      for (const bValue of RESULTS) {
        const a = byValue[aValue as keyof typeof byValue];
        const b = byValue[bValue as keyof typeof byValue];
        const equivalences: readonly (readonly [Expr, Expr])[] = [
          [{ and: [a, { or: [a, b] }] }, a],
          [{ or: [a, { and: [a, b] }] }, a],
          [{ not: { and: [a, b] } }, { or: [{ not: a }, { not: b }] }],
          [{ not: { or: [a, b] } }, { and: [{ not: a }, { not: b }] }],
        ];
        for (const [left, right] of equivalences) {
          const leftEvaluation = evaluateExpression(accept(left), {});
          const rightEvaluation = evaluateExpression(accept(right), {});
          expect(leftEvaluation.result, `${aValue},${bValue}: ${JSON.stringify(left)}`).toBe(rightEvaluation.result);
          expect(leftEvaluation.trace.notes).not.toContain('step_budget_exceeded');
          expect(rightEvaluation.trace.notes).not.toContain('step_budget_exceeded');
        }
      }
    }
  });
});

// ─── Property 23 ──────────────────────────────────────────────────────────────

function keptFacts(evaluation: ExprEvaluation): Set<FactId> {
  const kept = new Set<FactId>();
  for (const condition of evaluation.trace.conditions) {
    for (const traced of condition.facts) kept.add(traced.id);
    const { detail } = condition;
    const operands = has(detail, 'left') ? [detail.left, detail.right] : [];
    // A history count records the count, window and filter, not the rows; the rows are the `history` fact.
    if (operands.some((operand) => has(operand, 'count'))) kept.add('history');
  }
  return kept;
}

describe('Property 23: the trace of a true result is sufficient and honest', () => {
  // Validates: Requirements 9.5
  it('lists conditions that each hold on their own record and, alone, still make the expression true', () => {
    fc.assert(
      fc.property(validExprArb, slotsArb, (input, slots) => {
        const expr = accept(input);
        const evaluation = evaluate(expr, slots);
        if (evaluation.result !== 'true') return;
        const { conditions, unknownFacts } = evaluation.trace;

        // (a) a true result always names at least one condition (a root constant is itself a `const` condition)
        expect(conditions.length).toBeGreaterThan(0);
        expect(unknownFacts).toEqual([]);

        // (b) every condition holds as recorded (a `negated` one is a condition that does NOT hold)
        const known = leafSignatures(input);
        for (const condition of conditions) {
          expect(known.has(traceLeafSignature(condition))).toBe(true);
          expect(reevaluateTraceLeaf(condition, slots)).toBe(condition.negated !== true);
        }

        // (c1) only the traced leaves known, every other leaf unknown: still true
        const traced = new Set(conditions.map(traceLeafSignature));
        expect(referenceEvaluate(input, slots, (signature) => traced.has(signature)).result).toBe('true');

        // (c2) only the traced facts kept, every other fact unknown: still true (real evaluator)
        const kept = keptFacts(evaluation);
        const reduced: Record<FactId, Slot> = { ...slots };
        for (const id of ALL_FACT_IDS) if (!kept.has(id)) reduced[id] = { kind: 'marker', reason: 'dropped' };
        expect(evaluate(expr, reduced).result).toBe('true');
      }),
      { numRuns: NUM_RUNS_ARBITRARY },
    );
  });

  it('records no condition for a false or unknown result, and names exactly the unknown facts that were read', () => {
    fc.assert(
      fc.property(validExprArb, slotsArb, (input, slots) => {
        const expr = accept(input);
        const evaluation = evaluate(expr, slots);
        if (evaluation.result === 'true') return;
        expect(evaluation.trace.conditions).toEqual([]);
        expect(ids(evaluation.trace.unknownFacts)).toEqual([...referenceEvaluate(input, slots).unknownIds].sort());
        for (const source of evaluation.trace.unknownFacts) expect(source.reason.length).toBeGreaterThan(0);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('an or names one true branch and an and names all of its branches', () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 6 }), fc.integer({ min: 0, max: 3 }), slotsArb, (count, falses, slots) => {
        const yes = Array.from({ length: count }, () => ({ const: true }));
        const no = Array.from({ length: falses }, () => ({ const: false }));
        expect(evaluate(accept({ or: [...no, ...yes] }), slots).trace.conditions).toHaveLength(1);
        expect(evaluate(accept({ and: yes }), slots).trace.conditions).toHaveLength(count);
        // The guarded forms: a false branch inside an and is an `and` that is false, with no condition.
        expect(evaluate(accept({ and: [...no, ...yes, { const: false }] }), slots).trace.conditions).toEqual([]);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('a constant true root is recorded as one const condition; a negated false one as a negated condition', () => {
    const facts = {};
    const direct = evaluateExpression(accept({ const: true }), facts);
    expect(direct.trace.conditions.map((c) => [c.leaf, c.negated])).toEqual([['const', undefined]]);
    const negated = evaluateExpression(accept({ not: { const: false } }), facts);
    expect(negated.result).toBe('true');
    expect(negated.trace.conditions.map((c) => [c.leaf, c.negated])).toEqual([['const', true]]);
  });
});

// ─── Findings carried from task 12.1's notes ──────────────────────────────────

describe('Rule_Expression: two open questions from the 12.1 notes', () => {
  const slots = (targets: readonly string[]): Slots => ({
    ...(Object.fromEntries(ALL_FACT_IDS.map((id) => [id, { kind: 'missing' }])) as unknown as Slots),
    'action.targets': { kind: 'value', value: targets },
  });

  it('prefix matching is case-sensitive: a capitalised prefix cannot match a lowercased win32 policy key', () => {
    // Characterisation. win32 policy keys are lowercased (toPolicyPathKey), the checker accepts `Src/`,
    // and the evaluator has no platform to normalise with, so such a prefix silently never fires.
    const expr = accept({ anyUnder: { fact: 'action.targets' }, prefixes: ['Src/'] });
    expect(evaluate(expr, slots(['src/a.ts'])).result).toBe('false');
    expect(evaluate(accept({ anyUnder: { fact: 'action.targets' }, prefixes: ['src/'] }), slots(['src/a.ts'])).result).toBe('true');
  });

  it('in-cap large scans evaluate decisively — a big action must never silently un-enforce a rule', () => {
    // PR #3079 review regression: charging targets x prefixes to the AST step budget
    // degraded legitimate large actions (41 targets x 5 prefixes) to `unknown`, which
    // silently un-enforces every rule whose trigger or scope check scans the target list.
    // The scan cost is bounded by construction — at most maxPathList targets x maxList
    // prefixes — so it needs no budget charge.
    const fivePrefixes = accept({ anyUnder: { fact: 'action.targets' }, prefixes: Array.from({ length: 5 }, (_, i) => `dir${i}`) });
    const medium = Array.from({ length: 41 }, (_, i) => `zzz/file${i}`);
    const mediumOut = evaluate(fivePrefixes, slots(medium));
    expect(mediumOut.result).toBe('false');
    expect(mediumOut.trace.notes).not.toContain('step_budget_exceeded');

    // Worst case the input contract admits: maxPathList targets x maxList prefixes, with a hit.
    const worst = Array.from({ length: EXPRESSION_LIMITS.maxPathList - 1 }, (_, i) => `zzz/file${i}`);
    const maxPrefixes = accept({ anyUnder: { fact: 'action.targets' }, prefixes: Array.from({ length: EXPRESSION_LIMITS.maxList }, (_, i) => `dir${i}`) });
    const started = performance.now();
    const hit = evaluate(maxPrefixes, slots([...worst, 'dir0/x']));
    const elapsed = performance.now() - started;
    expect(hit.result).toBe('true');
    expect(hit.trace.notes).not.toContain('step_budget_exceeded');
    expect(elapsed).toBeLessThan(5000);
  });

  it('a pathlist fact longer than maxPathList degrades to unknown at fact coercion, not mid-scan', () => {
    const over = Array.from({ length: EXPRESSION_LIMITS.maxPathList + 1 }, (_, i) => `zzz/file${i}`);
    const expr = accept({ anyUnder: { fact: 'action.targets' }, prefixes: ['zzz'] });
    const out = evaluate(expr, slots(over));
    expect(out.result).toBe('unknown');
    expect(out.trace.unknownFacts.map((fact) => [fact.id, fact.reason])).toEqual([['action.targets', 'targets_limit_exceeded']]);
  });
});
