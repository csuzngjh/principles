import { describe, expect, it } from 'vitest';
import type { Expr } from '../rule-policy/rule-expression.js';
import { countExpressionNodes, selectParetoChampion } from '../rule-policy/policy-pareto.js';

describe('policy-pareto (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 2)', () => {
  it('counts AST expression nodes accurately across leaf and composite operators', () => {
    const simple: Expr = { cmp: '>=', left: { fact: 'session.recentFailureCount' }, right: { const: 2 } };
    expect(countExpressionNodes(simple)).toBe(3);

    const complex: Expr = {
      and: [
        simple,
        { not: { anyUnder: { fact: 'action.targets' }, prefixes: ['docs/'] } },
      ],
    };
    // and(1) + simple(3) + not(1) + anyUnder(1) + fact(1) = 7
    expect(countExpressionNodes(complex)).toBe(7);
  });

  it('drops dominated candidates and selects the Occam Razor Pareto champion', () => {
    const result = selectParetoChampion([
      // Dominated by candidate 1 on all 3 objectives
      { index: 0, triggerShare: 0.25, unknownShare: 0.1, nodeCount: 18, payload: 'bloated' },
      // Pareto-optimal: low friction, low unknown, minimal nodes
      { index: 1, triggerShare: 0.12, unknownShare: 0.05, nodeCount: 5, payload: 'occam-winner' },
      // Also on frontier (slightly lower triggerShare, much heavier nodes + higher unknown)
      { index: 2, triggerShare: 0.1, unknownShare: 0.2, nodeCount: 80, payload: 'overfit' },
    ]);

    expect(result.champion.payload).toBe('occam-winner');
    expect(result.summary.totalEvaluated).toBe(3);
    expect(result.summary.frontierCount).toBe(2);
    expect(result.summary.selectedIndex).toBe(1);
    expect(result.summary.selectedNodeCount).toBe(5);
  });

  it('breaks equal-metric ties strictly in favor of fewer AST nodes', () => {
    const result = selectParetoChampion([
      { index: 0, triggerShare: 0.15, unknownShare: 0.02, nodeCount: 14, payload: 'heavy' },
      { index: 1, triggerShare: 0.15, unknownShare: 0.02, nodeCount: 4, payload: 'concise' },
    ]);

    expect(result.champion.payload).toBe('concise');
    expect(result.summary.frontierCount).toBe(1);
  });
});
