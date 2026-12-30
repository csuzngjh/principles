/**
 * Pure two-tier prompt-directive selection contract (Phase 1 foundation for
 * session-level async task-relevant principle selection).
 *
 * Zero I/O, zero LLM calls, 100% deterministic. Operates on the exact additive
 * block costs measured by `sharedDirectiveBaseChars` and
 * `measureSharedDirectiveBlockChars` so budget accounting can never drift from
 * the production renderer.
 *
 * Invariants:
 *   1. Under-budget pass-through: when every non-oversized candidate fits
 *      together inside `budgetChars`, zero eligible principles are dropped.
 *   2. Owner Always-On tier protection: `alwaysOnPrincipleIds` are packed
 *      first and never evicted by situational relevance scores. If an
 *      Always-On principle cannot fit, it is surfaced explicitly in
 *      `alwaysOnOverflowIds` (rc-9: never silent).
 *   3. Budget as ceiling (scored mode): situational candidates below
 *      `relevanceThreshold` are withheld with reason
 *      `'below_relevance_threshold'` rather than stuffed to fill unused space.
 *   4. Explicit fallback mode: when no usable relevance scores are supplied,
 *      situational candidates follow `fallbackOrder` (e.g. `fair_rotation_v1`
 *      or FIFO) and `mode` reports `'fallback_scan'` (rc-9).
 */
import type { ActivatedPrinciple } from './prompt-activation-reader-contract.js';

export const DEFAULT_TIERED_RELEVANCE_THRESHOLD = 0.7;

/**
 * Scale-aware passthrough ceiling: when usable relevance scores are available,
 * under-budget pass-through only bypasses threshold filtering for small corpora
 * (≤ 15 fit-eligible principles). Once a corpus grows beyond this scale, budget
 * acts purely as a ceiling — irrelevant directives are withheld even if they
 * would physically fit inside the character budget.
 */
const DEFAULT_PASSTHROUGH_MAX_ITEMS = 15;

export type TieredSelectionMode =
  | 'under_budget_passthrough'
  | 'scored_tiered'
  | 'fallback_scan';

export type TieredWithheldReason =
  | 'oversized'
  | 'cost_unavailable'
  | 'below_relevance_threshold'
  | 'unscored_while_scored_active'
  | 'budget_exhausted';

export interface TieredWithheldEntry {
  readonly activationId: string;
  readonly principleId: string;
  readonly tier: 'always_on' | 'situational';
  readonly reason: TieredWithheldReason;
  readonly score?: number;
}

export interface SelectPromptDirectivesByTierInput {
  /** Candidate activations in their baseline deterministic order (e.g. rotation/FIFO). */
  readonly candidates: readonly ActivatedPrinciple[];
  /** Effective character budget (UTF-16 code units). */
  readonly budgetChars: number;
  /** Fixed wrapper overhead for any non-empty render (`sharedDirectiveBaseChars`). */
  readonly baseChars: number;
  /** Exact marginal rendered chars per activationId (`measureSharedDirectiveBlockChars`). */
  readonly blockCharsByActivationId: ReadonlyMap<string, number>;
  /** Owner-pinned always-on principles packed first and protected from score eviction. */
  readonly alwaysOnPrincipleIds?: ReadonlySet<string>;
  /**
   * Optional relevance scores in [0, 1] keyed by activationId (produced by
   * Phase 2's session-level async Decisions scorer). When absent or empty,
   * selection runs in explicit `'fallback_scan'` mode over `candidates`.
   */
  readonly relevanceScores?: ReadonlyMap<string, number>;
  /** A completed local scorer's omitted entries are ineligible, not a cache miss. */
  readonly completeScoreSet?: true;
  /** Minimum score required in `'scored_tiered'` mode (default 0.7). */
  readonly relevanceThreshold?: number;
  /**
   * Maximum fit-eligible candidate count that may still use
   * `'under_budget_passthrough'` when usable relevance scores exist (default 15).
   */
  readonly passthroughMaxItems?: number;
}

export interface SelectPromptDirectivesByTierResult {
  readonly mode: TieredSelectionMode;
  readonly included: ActivatedPrinciple[];
  readonly totalChars: number;
  readonly alwaysOnIncludedIds: string[];
  /** Always-on activation IDs that could not fit in `budgetChars` (never silent). */
  readonly alwaysOnOverflowIds: string[];
  readonly withheld: TieredWithheldEntry[];
  readonly truncated: boolean;
}

function isValidScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isValidCost(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function selectPromptDirectivesByTier(
  input: SelectPromptDirectivesByTierInput,
): SelectPromptDirectivesByTierResult {
  const {
    candidates,
    budgetChars,
    baseChars,
    blockCharsByActivationId,
    alwaysOnPrincipleIds,
    relevanceScores,
  } = input;
  const threshold = isValidScore(input.relevanceThreshold)
    ? input.relevanceThreshold
    : DEFAULT_TIERED_RELEVANCE_THRESHOLD;
  const passthroughMaxItems =
    typeof input.passthroughMaxItems === 'number'
    && Number.isInteger(input.passthroughMaxItems)
    && input.passthroughMaxItems >= 0
      ? input.passthroughMaxItems
      : DEFAULT_PASSTHROUGH_MAX_ITEMS;

  const isAlwaysOn = (p: ActivatedPrinciple): boolean =>
    alwaysOnPrincipleIds !== undefined && alwaysOnPrincipleIds.has(p.principleId);

  const alwaysOnCandidates: { principle: ActivatedPrinciple; cost: number; index: number }[] = [];
  const situationalCandidates: { principle: ActivatedPrinciple; cost: number; index: number }[] = [];
  const withheld: TieredWithheldEntry[] = [];
  const alwaysOnOverflowIds: string[] = [];

  for (let index = 0; index < candidates.length; index += 1) {
    const principle = candidates[index];
    if (!principle) continue;
    const tier = isAlwaysOn(principle) ? 'always_on' : 'situational';
    const cost = blockCharsByActivationId.get(principle.activationId);
    if (!isValidCost(cost)) {
      withheld.push({
        activationId: principle.activationId,
        principleId: principle.principleId,
        tier,
        reason: 'cost_unavailable',
      });
      if (tier === 'always_on') alwaysOnOverflowIds.push(principle.activationId);
      continue;
    }
    if (baseChars + cost > budgetChars) {
      withheld.push({
        activationId: principle.activationId,
        principleId: principle.principleId,
        tier,
        reason: 'oversized',
      });
      if (tier === 'always_on') alwaysOnOverflowIds.push(principle.activationId);
      continue;
    }
    if (tier === 'always_on') {
      alwaysOnCandidates.push({ principle, cost, index });
    } else {
      situationalCandidates.push({ principle, cost, index });
    }
  }

  // Determine whether usable relevance scores are present for Tier 2 before
  // checking pass-through: for larger corpora (> passthroughMaxItems) with
  // usable relevance scores, budget is a ceiling, NOT a fill target.
  const hasUsableScores =
    relevanceScores !== undefined && (input.completeScoreSet === true ||
      situationalCandidates.some((item) => isValidScore(relevanceScores.get(item.principle.activationId))));

  // Invariant 1 (scale-aware): Under-budget pass-through. If every fit-eligible
  // candidate fits simultaneously within `budgetChars`, keep them all ONLY when
  // either no usable scores exist yet or the corpus is small (≤ passthroughMaxItems).
  const allEligibleCost =
    alwaysOnCandidates.reduce((sum, item) => sum + item.cost, 0) +
    situationalCandidates.reduce((sum, item) => sum + item.cost, 0);
  const totalEligibleCount = alwaysOnCandidates.length + situationalCandidates.length;
  if (totalEligibleCount === 0) {
    return {
      mode: 'under_budget_passthrough',
      included: [],
      totalChars: 0,
      alwaysOnIncludedIds: [],
      alwaysOnOverflowIds,
      withheld,
      truncated: false,
    };
  }
  if (baseChars + allEligibleCost <= budgetChars && (!hasUsableScores || (input.completeScoreSet !== true && totalEligibleCount <= passthroughMaxItems))) {
    const included = [
      ...alwaysOnCandidates.map((item) => item.principle),
      ...situationalCandidates.map((item) => item.principle),
    ];
    return {
      mode: 'under_budget_passthrough',
      included,
      totalChars: baseChars + allEligibleCost,
      alwaysOnIncludedIds: alwaysOnCandidates.map((item) => item.principle.activationId),
      alwaysOnOverflowIds,
      withheld,
      truncated: false,
    };
  }

  // Tiered packing path: pack Tier 1 (Always-On) first.
  const included: ActivatedPrinciple[] = [];
  const alwaysOnIncludedIds: string[] = [];
  let runningChars = baseChars;
  let truncated = false;

  for (const item of alwaysOnCandidates) {
    if (runningChars + item.cost <= budgetChars) {
      included.push(item.principle);
      alwaysOnIncludedIds.push(item.principle.activationId);
      runningChars += item.cost;
    } else {
      truncated = true;
      alwaysOnOverflowIds.push(item.principle.activationId);
      withheld.push({
        activationId: item.principle.activationId,
        principleId: item.principle.principleId,
        tier: 'always_on',
        reason: 'budget_exhausted',
      });
    }
  }

  if (!hasUsableScores) {
    // Explicit fallback_scan over baseline order (e.g. fair_rotation_v1 / FIFO).
    for (const item of situationalCandidates) {
      if (runningChars + item.cost <= budgetChars) {
        included.push(item.principle);
        runningChars += item.cost;
      } else {
        truncated = true;
        withheld.push({
          activationId: item.principle.activationId,
          principleId: item.principle.principleId,
          tier: 'situational',
          reason: 'budget_exhausted',
        });
      }
    }
    return {
      mode: 'fallback_scan',
      included,
      totalChars: included.length > 0 ? runningChars : 0,
      alwaysOnIncludedIds,
      alwaysOnOverflowIds,
      withheld,
      truncated,
    };
  }

  // Scored mode: threshold filter first (budget is ceiling, not fill target),
  // then deterministic descending score order for budget admission.
  const qualified: { principle: ActivatedPrinciple; cost: number; index: number; score: number }[] = [];
  for (const item of situationalCandidates) {
    const rawScore = relevanceScores.get(item.principle.activationId);
    if (!isValidScore(rawScore)) {
      withheld.push({
        activationId: item.principle.activationId,
        principleId: item.principle.principleId,
        tier: 'situational',
        reason: 'unscored_while_scored_active',
      });
      continue;
    }
    if (rawScore < threshold) {
      withheld.push({
        activationId: item.principle.activationId,
        principleId: item.principle.principleId,
        tier: 'situational',
        reason: 'below_relevance_threshold',
        score: rawScore,
      });
      continue;
    }
    qualified.push({ ...item, score: rawScore });
  }

  qualified.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));

  const admittedSituational: ActivatedPrinciple[] = [];
  for (const item of qualified) {
    if (runningChars + item.cost <= budgetChars) {
      admittedSituational.push(item.principle);
      runningChars += item.cost;
    } else {
      truncated = true;
      withheld.push({
        activationId: item.principle.activationId,
        principleId: item.principle.principleId,
        tier: 'situational',
        reason: 'budget_exhausted',
        score: item.score,
      });
    }
  }

  // KV Cache prefix stability: after score-based admission, emit admitted
  // Tier 1 (Always-On) and Tier 2 (Situational) blocks in canonical
  // `principleId ASC, activationId ASC` order so minor score jitter across
  // turns never shuffles the prompt prefix when the admitted set is unchanged.
  const compareCanonical = (a: ActivatedPrinciple, b: ActivatedPrinciple): number => {
    if (a.principleId !== b.principleId) return a.principleId < b.principleId ? -1 : 1;
    if (a.activationId !== b.activationId) return a.activationId < b.activationId ? -1 : 1;
    return 0;
  };
  included.sort(compareCanonical);
  admittedSituational.sort(compareCanonical);
  included.push(...admittedSituational);

  return {
    mode: 'scored_tiered',
    included,
    totalChars: included.length > 0 ? runningChars : 0,
    alwaysOnIncludedIds,
    alwaysOnOverflowIds,
    withheld,
    truncated,
  };
}
