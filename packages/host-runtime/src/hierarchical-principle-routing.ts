/**
 * Two-Stage Hierarchical Principle Routing for 500–1000+ Principle Scale.
 *
 * Design invariants:
 *   - ZERO keywords, ZERO BM25/FTS5, ZERO bag-of-words overlap.
 *   - ZERO embedding models / vector similarity.
 *   - Reuses the single verified Decisions scoring protocol (`scoreCandidatesInBatches`)
 *     for both Stage 1 (Coarse Domain Card scoring) and Stage 2 (Fine Principle scoring).
 *   - Activates automatically when `candidates.length > hierarchicalThreshold` (default 36,
 *     i.e. > 3 Decisions batches). Smaller corpora stay on the direct flat path with zero
 *     extra latency.
 *   - Bounds total Decisions API calls to O(1) waves even at 500–1000 principles:
 *       Stage 1: <= 24 Domain Cards (<= 2 Decisions batches, 1 parallel wave)
 *       Stage 2: <= 48 selected fine principles (<= 4 Decisions batches, 1 parallel wave)
 *     Total: <= 6 Decisions calls in 2 parallel waves (vs 42–84 flat calls in 11–21 waves).
 */
import type { ActivatedPrinciple } from '@principles/core/runtime';
import { ADAPTIVE_SELECTION_LIMITS, hash, type AdaptiveFailureCode } from './adaptive-selection.js';
import type { BatchScoringOutcome, ScoreCandidatesInBatchesInput } from './session-async-principle-selection.js';

export const HIERARCHICAL_ROUTING_DEFAULTS = {
  /** Use flat batch scoring at or below this count; activate 2-stage routing above it. */
  hierarchicalThreshold: 36,
  /** Target max principles per Domain Card before splitting. */
  maxPrinciplesPerDomain: 24,
  /** Hard cap on Stage 1 Domain Cards (24 = at most 2 Decisions batches of 12). */
  maxDomainCards: 24,
  /** Minimum Stage 1 score for a Domain Card to advance to Stage 2 fine scoring. */
  coarseThreshold: 0.45,
  /** Maximum number of top-scoring domains expanded into Stage 2. */
  maxSelectedDomains: 3,
  /** Hard cap on total Stage 2 fine candidates (48 = at most 4 Decisions batches). */
  maxFineCandidates: 48,
} as const;

export interface PrincipleDomainCard {
  readonly domainId: string;
  readonly label: string;
  readonly members: readonly ActivatedPrinciple[];
  /** Synthetic ActivatedPrinciple fed to the verified Decisions batch scorer. */
  readonly syntheticPrinciple: ActivatedPrinciple;
}

export interface HierarchicalRoutingOptions {
  readonly hierarchicalThreshold?: number;
  readonly maxPrinciplesPerDomain?: number;
  readonly maxDomainCards?: number;
  readonly coarseThreshold?: number;
  readonly maxSelectedDomains?: number;
  readonly maxFineCandidates?: number;
}

export interface HierarchicalRoutingMetrics {
  readonly mode: 'flat' | 'hierarchical';
  readonly domainCount: number;
  readonly selectedDomainCount: number;
  readonly stage1Batches: number;
  readonly stage2Batches: number;
  readonly coarsePrunedCount: number;
}

function capCodePoints(value: string, maxCodePoints: number): string {
  const normalized = value.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxCodePoints) return normalized;
  return `${chars.slice(0, Math.max(0, maxCodePoints - 1)).join('')}…`;
}

/**
 * Extracts a structural domain label from a principle's existing structured
 * `applicability` metadata (e.g. `"[Git] ..."`, `"Git: ..."`, `"DB / ..."`).
 * Purely structural — no keyword dictionary, no stemming, no embeddings.
 */
function extractStructuralDomainLabel(principle: ActivatedPrinciple): string | null {
  const first = principle.applicability?.[0]?.replace(/\s+/gu, ' ').trim();
  if (!first) return null;

  const bracketMatch = /^\[([^\]]{1,40})\]/u.exec(first);
  if (bracketMatch?.[1]) {
    const label = bracketMatch[1].trim();
    if (label.length > 0) return label;
  }

  const colonMatch = /^([^:：/]{1,40})\s*[:：/]/u.exec(first);
  if (colonMatch?.[1]) {
    const label = colonMatch[1].trim();
    if (label.length > 0) return label;
  }

  if (Array.from(first).length <= 32) {
    return first;
  }
  return null;
}

function comparePrinciplesCanonical(a: ActivatedPrinciple, b: ActivatedPrinciple): number {
  if (a.principleId !== b.principleId) return a.principleId < b.principleId ? -1 : 1;
  if (a.activationId !== b.activationId) return a.activationId < b.activationId ? -1 : 1;
  return 0;
}

function buildDomainSummaryText(label: string, members: readonly ActivatedPrinciple[]): string {
  const titles: string[] = [];
  const scenarios: string[] = [];
  const seenTitles = new Set<string>();
  const seenScenarios = new Set<string>();

  for (const member of members) {
    const title = member.title?.replace(/\s+/gu, ' ').trim();
    if (title && !seenTitles.has(title) && titles.length < 8) {
      seenTitles.add(title);
      titles.push(capCodePoints(title, 48));
    }
    const app = member.applicability?.[0]?.replace(/\s+/gu, ' ').trim();
    if (app && !seenScenarios.has(app) && scenarios.length < 6) {
      seenScenarios.add(app);
      scenarios.push(capCodePoints(app, 64));
    }
  }

  const parts: string[] = [`Domain "${capCodePoints(label, 48)}" (${members.length} principles)`];
  if (titles.length > 0) {
    parts.push(`Rules: ${titles.join('; ')}`);
  } else {
    const snippets = members
      .slice(0, 5)
      .map((m) => capCodePoints(m.text, 64));
    parts.push(`Rules: ${snippets.join('; ')}`);
  }
  if (scenarios.length > 0) {
    parts.push(`Scenarios: ${scenarios.join('; ')}`);
  }
  return capCodePoints(parts.join(' | '), ADAPTIVE_SELECTION_LIMITS.maxCandidateChars);
}

/**
 * Deterministically partitions a large set of situational principles into
 * bounded Domain Cards (`<= maxDomainCards`, default 24) using only existing
 * structural metadata (`applicability`, `title`, canonical IDs).
 */
export function buildPrincipleDomainCards(
  candidates: readonly ActivatedPrinciple[],
  options?: {
    readonly maxPrinciplesPerDomain?: number;
    readonly maxDomainCards?: number;
  },
): PrincipleDomainCard[] {
  if (candidates.length === 0) return [];
  const maxPerDomain = Math.max(
    1,
    Math.trunc(options?.maxPrinciplesPerDomain ?? HIERARCHICAL_ROUTING_DEFAULTS.maxPrinciplesPerDomain),
  );
  const maxCards = Math.max(
    1,
    Math.trunc(options?.maxDomainCards ?? HIERARCHICAL_ROUTING_DEFAULTS.maxDomainCards),
  );

  // 1. Canonical sort so grouping is 100% deterministic across runs/hosts.
  const sorted = [...candidates].sort(comparePrinciplesCanonical);

  // 2. Group by structural label when >= 2 principles share the same label;
  //    singletons/unlabeled principles go to a shared overflow pool to pack evenly.
  const rawBuckets = new Map<string, ActivatedPrinciple[]>();
  const unlabeled: ActivatedPrinciple[] = [];
  for (const principle of sorted) {
    const label = extractStructuralDomainLabel(principle);
    if (!label) {
      unlabeled.push(principle);
      continue;
    }
    const list = rawBuckets.get(label);
    if (list) list.push(principle);
    else rawBuckets.set(label, [principle]);
  }

  const labeledGroups: { label: string; members: ActivatedPrinciple[] }[] = [];
  for (const label of [...rawBuckets.keys()].sort()) {
    const members = rawBuckets.get(label);
    if (!members || members.length === 0) continue;
    const [single] = members;
    if (members.length === 1 && single) {
      unlabeled.push(single);
    } else {
      labeledGroups.push({ label, members });
    }
  }

  // 3. Split oversized labeled groups into <= maxPerDomain chunks.
  const groups: { label: string; members: ActivatedPrinciple[] }[] = [];
  for (const group of labeledGroups) {
    if (group.members.length <= maxPerDomain) {
      groups.push(group);
    } else {
      const totalParts = Math.ceil(group.members.length / maxPerDomain);
      for (let part = 0; part < totalParts; part += 1) {
        const slice = group.members.slice(part * maxPerDomain, (part + 1) * maxPerDomain);
        groups.push({ label: `${group.label} (${part + 1}/${totalParts})`, members: slice });
      }
    }
  }

  // 4. Pack remaining singletons/unlabeled principles into balanced groups.
  if (unlabeled.length > 0) {
    unlabeled.sort(comparePrinciplesCanonical);
    const totalChunks = Math.ceil(unlabeled.length / maxPerDomain);
    const chunkSize = Math.ceil(unlabeled.length / totalChunks);
    for (let i = 0; i < unlabeled.length; i += chunkSize) {
      const slice = unlabeled.slice(i, i + chunkSize);
      const chunkIdx = Math.floor(i / chunkSize) + 1;
      const firstLabel = slice[0] ? extractStructuralDomainLabel(slice[0]) : null;
      const label = firstLabel && slice.length <= 3
        ? `${firstLabel} & related`
        : `General Group ${chunkIdx}`;
      groups.push({ label, members: slice });
    }
  }

  // 5. Enforce hard cap `maxCards` (so Stage 1 stays <= 2 Decisions batches)
  //    by merging the two smallest groups until groups.length <= maxCards.
  while (groups.length > maxCards) {
    let firstIdx = 0;
    let secondIdx = 1;
    const [g0, g1] = groups;
    if (!g0 || !g1) break;
    if (g1.members.length < g0.members.length) {
      [firstIdx, secondIdx] = [secondIdx, firstIdx];
    }
    for (let i = 2; i < groups.length; i += 1) {
      const current = groups[i];
      const first = groups[firstIdx];
      const second = groups[secondIdx];
      if (!current || !first || !second) continue;
      const len = current.members.length;
      if (len < first.members.length) {
        secondIdx = firstIdx;
        firstIdx = i;
      } else if (len < second.members.length) {
        secondIdx = i;
      }
    }
    const lowIdx = Math.min(firstIdx, secondIdx);
    const highIdx = Math.max(firstIdx, secondIdx);
    const a = groups[lowIdx];
    const b = groups[highIdx];
    if (!a || !b) break;
    groups[lowIdx] = {
      label: `${capCodePoints(a.label, 20)} + ${capCodePoints(b.label, 20)}`,
      members: [...a.members, ...b.members].sort(comparePrinciplesCanonical),
    };
    groups.splice(highIdx, 1);
  }

  // 6. Emit PrincipleDomainCards with synthetic ActivatedPrinciple payloads.
  return groups.map((group, idx) => {
    const domainId = `domain-${idx + 1}`;
    const summaryText = buildDomainSummaryText(group.label, group.members);
    const digest = hash(summaryText);
    const syntheticPrinciple: ActivatedPrinciple = {
      principleId: domainId,
      identityKind: 'legacy_title',
      title: group.label,
      text: summaryText,
      artifactId: `domain-art-${idx + 1}`,
      activationId: domainId,
      artifactContentSha256: digest,
      authority: 'owner',
    };
    return {
      domainId,
      label: group.label,
      members: group.members,
      syntheticPrinciple,
    };
  });
}

export interface ScoreCandidatesHierarchicallyInput extends ScoreCandidatesInBatchesInput {
  readonly routing?: HierarchicalRoutingOptions;
  /** Injected flat batch scorer (avoids circular runtime imports). */
  readonly scoreFlat: (input: ScoreCandidatesInBatchesInput) => Promise<BatchScoringOutcome>;
}

/**
 * Two-stage coarse-to-fine Decisions scorer:
 *   - `candidates.length <= hierarchicalThreshold` → flat `scoreFlat` directly.
 *   - `candidates.length > hierarchicalThreshold` → Stage 1 Domain Cards → Stage 2 Fine Principles.
 */
export async function scoreCandidatesHierarchically(
  input: ScoreCandidatesHierarchicallyInput,
): Promise<BatchScoringOutcome> {
  const threshold = Math.max(
    1,
    Math.trunc(input.routing?.hierarchicalThreshold ?? HIERARCHICAL_ROUTING_DEFAULTS.hierarchicalThreshold),
  );
  if (input.candidates.length <= threshold) {
    const flat = await input.scoreFlat(input);
    return {
      ...flat,
      routing: {
        mode: 'flat',
        domainCount: 0,
        selectedDomainCount: 0,
        stage1Batches: 0,
        stage2Batches: flat.batchesTotal,
        coarsePrunedCount: 0,
      },
    };
  }

  const coarseThreshold = input.routing?.coarseThreshold ?? HIERARCHICAL_ROUTING_DEFAULTS.coarseThreshold;
  const maxSelectedDomains = Math.max(
    1,
    Math.trunc(input.routing?.maxSelectedDomains ?? HIERARCHICAL_ROUTING_DEFAULTS.maxSelectedDomains),
  );
  const maxFineCandidates = Math.max(
    1,
    Math.trunc(input.routing?.maxFineCandidates ?? HIERARCHICAL_ROUTING_DEFAULTS.maxFineCandidates),
  );

  const cards = buildPrincipleDomainCards(input.candidates, {
    ...(input.routing?.maxPrinciplesPerDomain !== undefined
      ? { maxPrinciplesPerDomain: input.routing.maxPrinciplesPerDomain }
      : {}),
    ...(input.routing?.maxDomainCards !== undefined
      ? { maxDomainCards: input.routing.maxDomainCards }
      : {}),
  });

  // Stage 1: Coarse Domain Card scoring via the exact same Decisions protocol.
  const stage1 = await input.scoreFlat({
    ...input,
    candidates: cards.map((card) => card.syntheticPrinciple),
  });

  if (stage1.status === 'degraded' || stage1.status === 'insufficient_context') {
    return {
      ...stage1,
      scores: new Map<string, number>(),
      routing: {
        mode: 'hierarchical',
        domainCount: cards.length,
        selectedDomainCount: 0,
        stage1Batches: stage1.batchesTotal,
        stage2Batches: 0,
        coarsePrunedCount: 0,
      },
    };
  }

  // Partition cards into: scored-above-threshold, scored-below-threshold (pruned), and unscored (Stage 1 partial failure).
  const qualifyingCards: { card: PrincipleDomainCard; score: number }[] = [];
  const prunedCards: PrincipleDomainCard[] = [];
  let stage1UnscoredCardCount = 0;

  for (const card of cards) {
    const score = stage1.scores.get(card.domainId);
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      stage1UnscoredCardCount += 1;
      continue;
    }
    if (score >= coarseThreshold) {
      qualifyingCards.push({ card, score });
    } else {
      prunedCards.push(card);
    }
  }

  qualifyingCards.sort((a, b) => (b.score !== a.score ? b.score - a.score : (a.card.domainId < b.card.domainId ? -1 : 1)));

  const selectedCards: PrincipleDomainCard[] = [];
  const prunedTailMembers: ActivatedPrinciple[] = [];
  const fineCandidates: ActivatedPrinciple[] = [];
  for (const entry of qualifyingCards) {
    if (selectedCards.length >= maxSelectedDomains) {
      prunedCards.push(entry.card);
      continue;
    }
    if (fineCandidates.length >= maxFineCandidates) {
      prunedCards.push(entry.card);
      continue;
    }
    const remainingCapacity = maxFineCandidates - fineCandidates.length;
    selectedCards.push(entry.card);
    if (entry.card.members.length <= remainingCapacity) {
      fineCandidates.push(...entry.card.members);
    } else {
      fineCandidates.push(...entry.card.members.slice(0, remainingCapacity));
      prunedTailMembers.push(...entry.card.members.slice(remainingCapacity));
    }
  }

  // Coarse-pruned principles receive explicit score 0 (cleanly withheld as below_relevance_threshold,
  // never falsely triggering coverage_gap or unscored_while_scored_active).
  const mergedScores = new Map<string, number>();
  let coarsePrunedCount = 0;
  for (const card of prunedCards) {
    for (const member of card.members) {
      mergedScores.set(member.activationId, 0);
      coarsePrunedCount += 1;
    }
  }
  for (const member of prunedTailMembers) {
    mergedScores.set(member.activationId, 0);
    coarsePrunedCount += 1;
  }

  if (fineCandidates.length === 0) {
    const status: BatchScoringOutcome['status'] =
      stage1.status === 'partial' || stage1UnscoredCardCount > 0 ? 'partial' : 'ok';
    return {
      status,
      reason: status === 'ok' ? 'coarse_pruned_all' : stage1.reason,
      scores: mergedScores,
      batchesTotal: stage1.batchesTotal,
      batchesSucceeded: stage1.batchesSucceeded,
      batchesFailed: stage1.batchesFailed,
      insufficientContextBatches: stage1.insufficientContextBatches,
      failureCodes: stage1.failureCodes,
      routing: {
        mode: 'hierarchical',
        domainCount: cards.length,
        selectedDomainCount: 0,
        stage1Batches: stage1.batchesTotal,
        stage2Batches: 0,
        coarsePrunedCount,
      },
    };
  }

  // Stage 2: Fine Principle scoring ONLY within selected top domains.
  const stage2 = await input.scoreFlat({
    ...input,
    candidates: fineCandidates,
  });

  const combinedFailureCodes: AdaptiveFailureCode[] = [
    ...stage1.failureCodes,
    ...stage2.failureCodes,
  ];
  const routing: HierarchicalRoutingMetrics = {
    mode: 'hierarchical',
    domainCount: cards.length,
    selectedDomainCount: selectedCards.length,
    stage1Batches: stage1.batchesTotal,
    stage2Batches: stage2.batchesTotal,
    coarsePrunedCount,
  };

  if (stage2.status === 'degraded' && stage2.reason === 'aborted') {
    return {
      status: 'degraded',
      reason: 'aborted',
      scores: new Map(),
      batchesTotal: stage1.batchesTotal + stage2.batchesTotal,
      batchesSucceeded: stage1.batchesSucceeded + stage2.batchesSucceeded,
      batchesFailed: stage1.batchesFailed + stage2.batchesFailed,
      insufficientContextBatches: stage1.insufficientContextBatches + stage2.insufficientContextBatches,
      failureCodes: combinedFailureCodes,
      routing,
    };
  }

  if (stage2.status === 'insufficient_context') {
    return {
      status: 'insufficient_context',
      reason: 'insufficient_context',
      scores: new Map(),
      batchesTotal: stage1.batchesTotal + stage2.batchesTotal,
      batchesSucceeded: stage1.batchesSucceeded + stage2.batchesSucceeded,
      batchesFailed: stage1.batchesFailed + stage2.batchesFailed,
      insufficientContextBatches: stage1.insufficientContextBatches + stage2.insufficientContextBatches,
      failureCodes: combinedFailureCodes,
      routing,
    };
  }

  if (stage2.status === 'degraded') {
    return {
      status: 'degraded',
      reason: stage2.reason,
      scores: new Map(),
      batchesTotal: stage1.batchesTotal + stage2.batchesTotal,
      batchesSucceeded: stage1.batchesSucceeded + stage2.batchesSucceeded,
      batchesFailed: stage1.batchesFailed + stage2.batchesFailed,
      insufficientContextBatches: stage1.insufficientContextBatches + stage2.insufficientContextBatches,
      failureCodes: combinedFailureCodes,
      routing,
    };
  }

  for (const [activationId, score] of stage2.scores.entries()) {
    mergedScores.set(activationId, score);
  }

  const isPartial =
    stage1.status === 'partial'
    || stage2.status === 'partial'
    || stage1UnscoredCardCount > 0;

  return {
    status: isPartial ? 'partial' : 'ok',
    reason: isPartial
      ? (stage2.status === 'partial' ? stage2.reason : stage1.reason)
      : 'scored_hierarchical',
    scores: mergedScores,
    batchesTotal: stage1.batchesTotal + stage2.batchesTotal,
    batchesSucceeded: stage1.batchesSucceeded + stage2.batchesSucceeded,
    batchesFailed: stage1.batchesFailed + stage2.batchesFailed,
    insufficientContextBatches: stage1.insufficientContextBatches + stage2.insufficientContextBatches,
    failureCodes: combinedFailureCodes,
    routing,
  };
}
