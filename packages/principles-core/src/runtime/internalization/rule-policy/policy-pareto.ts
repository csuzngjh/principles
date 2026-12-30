/**
 * Occam's Razor + 3-objective Pareto Frontier selector for RulePolicy refinement
 * (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 Phase 2).
 *
 * Pure, deterministic, core-internal helper: no I/O, no external dependencies.
 */
import type { Expr } from './rule-expression.js';

export interface ParetoCandidate<T> {
  readonly index: number;
  /** Lower is better: fraction of historical replay judgements triggered. */
  readonly triggerShare: number;
  /** Lower is better: fraction of historical replay judgements evaluating to unknown. */
  readonly unknownShare: number;
  /** Lower is better: AST node count of policy.trigger (Occam's Razor). */
  readonly nodeCount: number;
  readonly payload: T;
}

export interface ParetoSelectionSummary {
  readonly totalEvaluated: number;
  readonly frontierCount: number;
  readonly selectedIndex: number;
  readonly selectedNodeCount: number;
  readonly selectedTriggerShare: number;
  readonly selectedUnknownShare: number;
}

export interface ParetoSelectionResult<T> {
  readonly champion: ParetoCandidate<T>;
  readonly frontier: readonly ParetoCandidate<T>[];
  readonly summary: ParetoSelectionSummary;
}

/**
 * Counts AST nodes in a validated `Expr` (linear traversal).
 * Every leaf (`const`, `fact`, `known`, `countHistory`) counts as 1.
 */
export function countExpressionNodes(expr: Expr): number {
  if (
    Object.hasOwn(expr, 'const')
    || Object.hasOwn(expr, 'fact')
    || Object.hasOwn(expr, 'known')
    || Object.hasOwn(expr, 'countHistory')
  ) {
    return 1;
  }
  if (Object.hasOwn(expr, 'not')) {
    return 1 + countExpressionNodes((expr as { readonly not: Expr }).not);
  }
  if (Object.hasOwn(expr, 'cmp')) {
    const node = expr as { readonly left: Expr; readonly right: Expr };
    return 1 + countExpressionNodes(node.left) + countExpressionNodes(node.right);
  }
  if (Object.hasOwn(expr, 'in')) {
    const node = expr as { readonly in: Expr; readonly list: Expr };
    return 1 + countExpressionNodes(node.in) + countExpressionNodes(node.list);
  }
  if (Object.hasOwn(expr, 'anyIn')) {
    const node = expr as { readonly anyIn: Expr; readonly list: Expr };
    return 1 + countExpressionNodes(node.anyIn) + countExpressionNodes(node.list);
  }
  if (Object.hasOwn(expr, 'anyUnder')) {
    return 1 + countExpressionNodes((expr as { readonly anyUnder: Expr }).anyUnder);
  }
  if (Object.hasOwn(expr, 'allUnder')) {
    return 1 + countExpressionNodes((expr as { readonly allUnder: Expr }).allUnder);
  }
  if (Object.hasOwn(expr, 'and')) {
    return 1 + (expr as { readonly and: readonly Expr[] }).and.reduce((sum, child) => sum + countExpressionNodes(child), 0);
  }
  if (Object.hasOwn(expr, 'or')) {
    return 1 + (expr as { readonly or: readonly Expr[] }).or.reduce((sum, child) => sum + countExpressionNodes(child), 0);
  }
  return 1;
}

function dominates<T>(a: ParetoCandidate<T>, b: ParetoCandidate<T>): boolean {
  const noWorse =
    a.triggerShare <= b.triggerShare
    && a.unknownShare <= b.unknownShare
    && a.nodeCount <= b.nodeCount;
  const strictlyBetter =
    a.triggerShare < b.triggerShare
    || a.unknownShare < b.unknownShare
    || a.nodeCount < b.nodeCount;
  return noWorse && strictlyBetter;
}

/**
 * Lower is better: balances replay friction (triggerShare), blind spots
 * (unknownShare), and expression simplicity (normalized AST nodeCount).
 */
function occamScalarScore<T>(candidate: ParetoCandidate<T>): number {
  const normalizedNodes = Math.min(candidate.nodeCount, 200) / 200;
  return (candidate.triggerShare * 0.5) + (candidate.unknownShare * 0.3) + (normalizedNodes * 0.2);
}

/**
 * Filters passing policy candidates to the non-dominated Pareto frontier on
 * `(triggerShare ↓, unknownShare ↓, nodeCount ↓)` and deterministically picks
 * the Occam's Razor champion.
 */
export function selectParetoChampion<T>(
  candidates: readonly ParetoCandidate<T>[],
): ParetoSelectionResult<T> {
  if (candidates.length === 0) {
    throw new Error('selectParetoChampion requires at least one candidate');
  }
  const frontier = candidates.filter(
    (candidate) => !candidates.some((other) => other.index !== candidate.index && dominates(other, candidate)),
  );
  const pool = frontier.length > 0 ? frontier : candidates;

  const sorted = [...pool].sort((left, right) => {
    const scoreDiff = occamScalarScore(left) - occamScalarScore(right);
    if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
    if (left.nodeCount !== right.nodeCount) return left.nodeCount - right.nodeCount;
    if (left.triggerShare !== right.triggerShare) return left.triggerShare - right.triggerShare;
    return left.index - right.index;
  });

  const [champion] = sorted;
  if (champion === undefined) {
    throw new Error('selectParetoChampion requires at least one candidate');
  }
  return {
    champion,
    frontier: pool,
    summary: {
      totalEvaluated: candidates.length,
      frontierCount: pool.length,
      selectedIndex: champion.index,
      selectedNodeCount: champion.nodeCount,
      selectedTriggerShare: champion.triggerShare,
      selectedUnknownShare: champion.unknownShare,
    },
  };
}
