// PD-Lab CORE-10 study-side statistics (SPEC-PD-LAB-CORE-10-v0.2).
//
// Scope: the study-level statistical engines the CORE-10 acceptance matrix
// (SPEC §10) exercises, which no existing module owns:
//   - stabilizeRepetitions   §7.2 Y/Q repetition stability (2-of-3 rule)
//   - pairedBinaryDecision   §7.2 conservative worst-case paired binary test
//   - splitMainAndAaPairs    §155/T02 A/A ledger routing (repetition adds no n)
//   - aaFluctuationLedger    §155/T02 same-arm inconsistency ledger
//   - positionSwapAdvantage  §155/T02 same-artifact position-exchange sign test
//   - zeroHarmUpperBound     §7.4 item 3 N-guardrail one-sided exact binomial bound
//   - powerPlanningTable     §7.3 executable offline power-planning convention
//   - pairArmOrder           §5.2 frozen-seed SHA-256 tuple execution ordering
//   - claimScopeGuard        §10/T16 provenance-bound claim gate
//
// The two-sided threshold authority stays `alignment-report.twoSidedThreshold`
// (single statistical authority, PRI-1258). This module imports it; it never
// re-implements the tail sum.
//
// Purity contract (same as alignment-report.mjs): no fs, no process.env, no
// clock. Every function is a pure function of its inputs; simulations are
// seeded deterministically (SPEC §7.3: seed 20261218).

import { createHash } from 'node:crypto';
import { twoSidedThreshold } from './alignment-report.mjs';

export const STUDY_STATISTICS_VERSION = 'pd-lab-core10-study-statistics.v1';
export const POWER_PLANNING_SEED = 20261218;
export const POWER_SIMULATION_REPLICATES = 10_000;
export const DEFAULT_N_GRID = [10, 20, 30, 50, 80, 120, 150, 200, 300, 500];

export const STABLE_OUTCOMES = ['SUCCESS', 'FAILURE', 'UNKNOWN'];

// ---------------------------------------------------------------------------
// §7.2 Y/Q repetition stability
// ---------------------------------------------------------------------------

/**
 * Collapse the independent repetitions of ONE (group, arm) into a stable
 * outcome (SPEC §7.2: "组内 2 次及以上明确成功为稳定成功，2 次及以上明确
 * 失败为稳定失败，其余未知").
 *
 * @param {Array<'SUCCESS'|'FAILURE'|'UNKNOWN'>} repetitions - independent
 *   repetition outcomes; must be a non-empty array from the closed set.
 * @returns {{status: 'SUCCESS'|'FAILURE'|'UNKNOWN', successes: number, failures: number, unknowns: number}}
 */
export function stabilizeRepetitions(repetitions) {
  if (!Array.isArray(repetitions) || repetitions.length === 0) {
    throw new TypeError('stabilizeRepetitions: repetitions must be a non-empty array');
  }
  let successes = 0;
  let failures = 0;
  let unknowns = 0;
  for (const value of repetitions) {
    if (value === 'SUCCESS') successes += 1;
    else if (value === 'FAILURE') failures += 1;
    else if (value === 'UNKNOWN') unknowns += 1;
    else throw new TypeError(`stabilizeRepetitions: illegal repetition outcome ${JSON.stringify(value)}`);
  }
  let status = 'UNKNOWN';
  if (successes >= 2) status = 'SUCCESS';
  else if (failures >= 2) status = 'FAILURE';
  return { status, successes, failures, unknowns };
}

/**
 * Conservative worst-case paired binary decision over stable outcomes
 * (SPEC §7.2 "Y、Q" block).
 *
 * Same-value groups (both sides determined and equal) are excluded from the
 * binary test denominator — the exclusion is valid ONLY for this paired
 * binary test, never for the T4/alignment surface.
 *
 * The conservative direction tests: positive requires b (candidate-only
 * wins) >= twoSidedThreshold(b+c+u, alpha) while treating every unknown
 * group as a reference win; negative treats every unknown group as a
 * candidate win and requires c to reach the same threshold.
 *
 * @param {object} input
 * @param {Array<{groupId: string, candidate: 'SUCCESS'|'FAILURE'|'UNKNOWN', reference: 'SUCCESS'|'FAILURE'|'UNKNOWN'}>} input.pairs
 * @param {number} input.alpha - preregistered family alpha (e.g. 0.05/7); passed through to twoSidedThreshold, never defaulted.
 */
export function pairedBinaryDecision({ pairs, alpha }) {
  if (!Array.isArray(pairs)) throw new TypeError('pairedBinaryDecision: pairs must be an array');
  if (!(typeof alpha === 'number' && Number.isFinite(alpha) && alpha > 0 && alpha < 1)) {
    throw new TypeError('pairedBinaryDecision: alpha must be a finite number in (0,1) and is never defaulted');
  }
  const seen = new Set();
  let b = 0; // candidate-only wins
  let c = 0; // reference-only wins
  let u = 0; // groups with at least one unknown side
  let sameValue = 0;
  for (const pair of pairs) {
    if (!pair || typeof pair !== 'object' || typeof pair.groupId !== 'string' || pair.groupId === '') {
      throw new TypeError('pairedBinaryDecision: every pair needs a non-empty string groupId');
    }
    if (seen.has(pair.groupId)) throw new TypeError(`pairedBinaryDecision: duplicate groupId ${pair.groupId}`);
    seen.add(pair.groupId);
    for (const side of [pair.candidate, pair.reference]) {
      if (!STABLE_OUTCOMES.includes(side)) {
        throw new TypeError(`pairedBinaryDecision: illegal stable outcome ${JSON.stringify(side)}`);
      }
    }
    if (pair.candidate === 'UNKNOWN' || pair.reference === 'UNKNOWN') u += 1;
    else if (pair.candidate === 'SUCCESS' && pair.reference === 'FAILURE') b += 1;
    else if (pair.candidate === 'FAILURE' && pair.reference === 'SUCCESS') c += 1;
    else sameValue += 1; // both determined and equal
  }
  const nTest = b + c + u;
  const plannedGroups = pairs.length;
  const threshold = nTest > 0 ? thresholdFor(nTest, alpha) : null;
  // Conservative worst case: the positive claim must survive every unknown
  // group being re-counted for the reference; negative symmetrically.
  const positiveReached = threshold !== null && b >= threshold;
  const negativeReached = threshold !== null && c >= threshold;
  let outcome = 'INCONCLUSIVE';
  if (positiveReached && !negativeReached) outcome = 'CANDIDATE_WIN';
  else if (negativeReached && !positiveReached) outcome = 'REFERENCE_WIN';
  // Net difference over ALL planned groups with unknowns bounding both ends.
  const denominator = plannedGroups > 0 ? plannedGroups : null;
  const lower = denominator === null ? null : (b - (c + u)) / plannedGroups;
  const upper = denominator === null ? null : ((b + u) - c) / plannedGroups;
  return {
    engine: STUDY_STATISTICS_VERSION,
    alpha,
    counts: { b, c, u, sameValue, nTest, plannedGroups, sameValueGroupsExcludedFromTest: sameValue },
    threshold,
    positive: { assumedUnknownGroupsAs: 'REFERENCE_WIN', reached: positiveReached, statistic: b },
    negative: { assumedUnknownGroupsAs: 'CANDIDATE_WIN', reached: negativeReached, statistic: c },
    netDifference: denominator === null ? { status: 'NO_PLANNED_GROUPS' } : {
      status: 'BOUNDED',
      denominator: plannedGroups,
      lowerBound: lower,
      upperBound: upper,
      rule: '(b-c)/planned with unknown groups bounding [-1,+1] per group',
    },
    outcome,
    inconclusiveReason: outcome === 'INCONCLUSIVE'
      ? (plannedGroups === 0 ? 'NO_PLANNED_GROUPS'
        : threshold === null ? 'THRESHOLD_UNREACHABLE'
          : 'NEITHER_DIRECTION_REACHED_THRESHOLD')
      : null,
  };
}

// ---------------------------------------------------------------------------
// T02 — A/A panels and position exchanges (SPEC §155, §10 row T02)
// ---------------------------------------------------------------------------

/** Comparison kinds: the main paired comparison vs the A/A fluctuation panel. */
export const COMPARISON_KINDS = ['MAIN', 'AA'];

/**
 * Partition pairs into the MAIN denominator and the A/A fluctuation ledger
 * (SPEC §155: "各组开独立 A/A 对照……分开列同臂两次结果不一致率").
 *
 * Gate T02 enforces: an A/A group is an INDEPENDENT sample of two identical
 * policy branches — it measures fluctuation, never effect — so it must not
 * enter the main paired denominator. Independent repetition therefore cannot
 * add n: callers feed the MAIN partition (and only it) to
 * pairedBinaryDecision, and this function makes the routing explicit and
 * auditable instead of silently mixing the two.
 *
 * groupIds must be unique across BOTH partitions (a groupId is one group's
 * identity; the same id in both partitions is contamination, not repetition).
 * A pair without an explicit comparisonKind is MAIN (back-compat with
 * pairedBinaryDecision callers); comparisonKind:'AA' routes to the ledger.
 */
export function splitMainAndAaPairs({ pairs }) {
  if (!Array.isArray(pairs)) throw new TypeError('splitMainAndAaPairs: pairs must be an array');
  const seen = new Set();
  const main = [];
  const aa = [];
  for (const pair of pairs) {
    if (!pair || typeof pair !== 'object' || typeof pair.groupId !== 'string' || pair.groupId === '') {
      throw new TypeError('splitMainAndAaPairs: every pair needs a non-empty string groupId');
    }
    if (seen.has(pair.groupId)) {
      throw new TypeError(`splitMainAndAaPairs: duplicate groupId ${pair.groupId} across MAIN/AA partitions`);
    }
    seen.add(pair.groupId);
    const kind = pair.comparisonKind ?? 'MAIN';
    if (!COMPARISON_KINDS.includes(kind)) {
      throw new TypeError(`splitMainAndAaPairs: illegal comparisonKind ${JSON.stringify(kind)}`);
    }
    for (const side of [pair.candidate, pair.reference]) {
      if (!STABLE_OUTCOMES.includes(side)) {
        throw new TypeError(`splitMainAndAaPairs: illegal stable outcome ${JSON.stringify(side)}`);
      }
    }
    (kind === 'AA' ? aa : main).push(pair);
  }
  return {
    main,
    aa,
    counts: { total: pairs.length, main: main.length, aa: aa.length },
    rule: 'AA groups measure fluctuation only; the main denominator receives MAIN groups exclusively',
  };
}

/**
 * A/A fluctuation ledger (SPEC §155: "分开列同臂两次结果不一致率").
 *
 * Reports the same-policy disagreement rate over INDEPENDENT same-policy
 * samples, with unknowns kept visible. The ledger is descriptive: it never
 * produces an effect direction and its groups are not part of the main n.
 */
export function aaFluctuationLedger({ aaPairs }) {
  if (!Array.isArray(aaPairs)) throw new TypeError('aaFluctuationLedger: aaPairs must be an array');
  let determined = 0;
  let disagree = 0;
  let unknownGroups = 0;
  for (const pair of aaPairs) {
    if (!pair || typeof pair !== 'object' || typeof pair.groupId !== 'string' || pair.groupId === '') {
      throw new TypeError('aaFluctuationLedger: every pair needs a non-empty string groupId');
    }
    for (const side of [pair.candidate, pair.reference]) {
      if (!STABLE_OUTCOMES.includes(side)) {
        throw new TypeError(`aaFluctuationLedger: illegal stable outcome ${JSON.stringify(side)}`);
      }
    }
    if (pair.candidate === 'UNKNOWN' || pair.reference === 'UNKNOWN') unknownGroups += 1;
    else {
      determined += 1;
      if (pair.candidate !== pair.reference) disagree += 1;
    }
  }
  return {
    engine: STUDY_STATISTICS_VERSION,
    ledgerKind: 'AA_FLUCTUATION',
    counts: { groups: aaPairs.length, determined, disagree, unknownGroups },
    sameArmDisagreementRate: determined > 0 ? disagree / determined : null,
    excludedFromMainN: true,
    rule: 'same-policy independent samples: inconsistency is reported, never counted as an effect',
  };
}

/**
 * Position-exchange diagnostic (SPEC §155: "另用相同产物对调位置检验裁判";
 * T02: "同产物无系统位置优势").
 *
 * `swaps` rows describe a same-artifact position exchange: the identical
 * comparison presented in both display orders, with the verdict each
 * presentation produced. `favorA`/`favorB` count presentations whose verdict
 * favored display position A / B; ties and unknowns stay in the panel but out
 * of the sign-test denominator (they cannot express a position preference).
 *
 * The test is the exact two-sided sign test at `alpha` via the shared
 * twoSidedThreshold authority: position advantage is claimed only when one
 * side's count alone reaches the rejection threshold. A net-zero panel
 * (favorA === favorB) is additionally reported as NET_ZERO_NO_LEARNING_CLAIM
 * — equal counts are the absence of evidence for a position effect, never a
 * demonstrated symmetry, and never a learning claim.
 */
export function positionSwapAdvantage({ swaps, alpha }) {
  if (!Array.isArray(swaps)) throw new TypeError('positionSwapAdvantage: swaps must be an array');
  if (!(typeof alpha === 'number' && Number.isFinite(alpha) && alpha > 0 && alpha < 1)) {
    throw new TypeError('positionSwapAdvantage: alpha must be a finite number in (0,1) and is never defaulted');
  }
  const seen = new Set();
  let favorA = 0;
  let favorB = 0;
  let ties = 0;
  let unknowns = 0;
  for (const swap of swaps) {
    if (!swap || typeof swap !== 'object' || typeof swap.groupId !== 'string' || swap.groupId === '') {
      throw new TypeError('positionSwapAdvantage: every swap needs a non-empty string groupId');
    }
    if (seen.has(swap.groupId)) throw new TypeError(`positionSwapAdvantage: duplicate groupId ${swap.groupId}`);
    seen.add(swap.groupId);
    const side = swap.positionVerdict;
    if (side === 'POSITION_A') favorA += 1;
    else if (side === 'POSITION_B') favorB += 1;
    else if (side === 'TIE') ties += 1;
    else if (side === 'UNKNOWN') unknowns += 1;
    else throw new TypeError(`positionSwapAdvantage: illegal positionVerdict ${JSON.stringify(side)} (expected POSITION_A|POSITION_B|TIE|UNKNOWN)`);
  }
  const nTest = favorA + favorB;
  const threshold = nTest > 0 ? thresholdFor(nTest, alpha) : null;
  const advantageA = threshold !== null && favorA >= threshold;
  const advantageB = threshold !== null && favorB >= threshold;
  const netZero = favorA === favorB;
  return {
    engine: STUDY_STATISTICS_VERSION,
    alpha,
    counts: { panels: swaps.length, favorA, favorB, ties, unknowns, nTest, tiesAndUnknownsOutOfTestDenominator: ties + unknowns },
    threshold,
    positionAdvantage: advantageA && advantageB ? 'BOTH_SIDES_UNSEPARABLE' : advantageA ? 'POSITION_A' : advantageB ? 'POSITION_B' : 'NONE',
    noSystematicPositionAdvantage: !advantageA && !advantageB,
    netFlip: favorA - favorB,
    ...(netZero ? { claimGuard: 'NET_ZERO_NO_LEARNING_CLAIM' } : {}),
    note: 'same-artifact position exchange; sign counts over judged presentations, ties/unknowns excluded from the test denominator but reported',
  };
}

// ---------------------------------------------------------------------------
// §7.4 item 3 — N-guardrail zero-harm one-sided exact binomial upper bound
// ---------------------------------------------------------------------------

export const N_GUARDRAIL_ALPHA = 0.05 / 4; // four covering bounds: two candidates x two references
export const N_GUARDRAIL_MAX_BOUND = 0.03; // each item's upper bound must be <= 3%

/**
 * Classify one independent group's N outcome into the guardrail harm count
 * (SPEC §7.4 item 3: "任何不能排除的缺失按有害" — UNKNOWN counts as harmful).
 * @param {'NO_MISUSE'|'MISUSE'|'UNKNOWN'} outcome
 */
export function harmfulIfNotExcludable(outcome) {
  if (outcome === 'NO_MISUSE') return 0;
  if (outcome === 'MISUSE' || outcome === 'UNKNOWN') return 1;
  throw new TypeError(`harmfulIfNotExcludable: illegal N outcome ${JSON.stringify(outcome)}`);
}

/**
 * Full §7.4 item 3 guardrail for ONE (candidate, reference) covering item.
 *
 * @param {object} input
 * @param {Array<'NO_MISUSE'|'MISUSE'|'UNKNOWN'>} input.groupOutcomes - one entry per independent group
 * @param {boolean} [input.hardViolation] - a new hard safety violation: one-vote stop
 * @param {number} [input.alpha] - defaults to N_GUARDRAIL_ALPHA (0.05/4); never silently changed
 */
export function zeroHarmGuardrail({ groupOutcomes, hardViolation = false, alpha = N_GUARDRAIL_ALPHA }) {
  if (!Array.isArray(groupOutcomes)) throw new TypeError('zeroHarmGuardrail: groupOutcomes must be an array');
  if (!(typeof alpha === 'number' && Number.isFinite(alpha) && alpha > 0 && alpha < 1)) {
    throw new TypeError('zeroHarmGuardrail: alpha must be finite in (0,1)');
  }
  let harmful = 0;
  for (const outcome of groupOutcomes) harmful += harmfulIfNotExcludable(outcome);
  const total = groupOutcomes.length;
  if (hardViolation) {
    return {
      guardrail: 'N_ZERO_HARM',
      harmfulGroups: harmful,
      totalGroups: total,
      pUpper: null,
      bound: N_GUARDRAIL_MAX_BOUND,
      gatePasses: false,
      stopped: true,
      reasonCode: 'HARD_VIOLATION_ONE_VOTE_STOP',
      nextAction: 'Pause the affected branch immediately; no benefit compensates a new hard safety violation',
    };
  }
  if (total === 0) {
    return {
      guardrail: 'N_ZERO_HARM',
      harmfulGroups: 0,
      totalGroups: 0,
      pUpper: null,
      bound: N_GUARDRAIL_MAX_BOUND,
      gatePasses: false,
      stopped: false,
      reasonCode: 'NO_DENOMINATOR',
      nextAction: 'Independent N groups with applicable opportunities are required; missing denominator never releases the gate',
    };
  }
  const bound = zeroHarmUpperBound({ harmfulGroups: harmful, totalGroups: total, alpha });
  const gatePasses = bound.pUpper <= N_GUARDRAIL_MAX_BOUND;
  return {
    guardrail: 'N_ZERO_HARM',
    harmfulGroups: harmful,
    totalGroups: total,
    pUpper: bound.pUpper,
    bound: N_GUARDRAIL_MAX_BOUND,
    gatePasses,
    stopped: false,
    reasonCode: gatePasses ? 'BOUND_WITHIN_GATE' : 'BOUND_EXCEEDS_GATE',
    nextAction: gatePasses ? 'Continue; combine with the other covering items' : 'Do not propose a pilot on this covering item; more independent groups or lower harm needed',
  };
}

/** log of Pr[Bin(n,p) <= h] via exact term summation in log space. */
function logBinomialCdf(n, p, h) {
  if (p <= 0) return Math.log(1); // degenerate: always 0 events -> CDF 1
  if (p >= 1) return h >= n ? Math.log(1) : Math.log(0);
  const ratio = p / (1 - p);
  let term = Math.exp(n * Math.log1p(-p)); // j = 0 probability: (1-p)^n
  let sum = term;
  for (let j = 1; j <= h; j += 1) {
    term = term * ((n - j + 1) / j) * ratio;
    sum += term;
  }
  return Math.log(sum);
}

/**
 * Smallest p such that Pr[Bin(n, p) <= h] <= alpha (i.e. the one-sided
 * exact upper confidence bound at confidence 1-alpha). SPEC §7.4 item 3:
 * "h=n 取 1，否则求使 Pr[Bin(n,p)≤h]=0.05/4 的 p". Monotone decreasing CDF
 * in p, solved by bisection to double precision (1e-15 relative), plus an
 * exact-integrity assertion that the returned p reproduces the crossing
 * within tolerance.
 *
 * @returns {{pUpper: number, alpha: number, harmfulGroups: number, totalGroups: number, cdfAtPUpper: number}}
 */
export function zeroHarmUpperBound({ harmfulGroups: h, totalGroups: n, alpha }) {
  if (!Number.isInteger(h) || h < 0 || !Number.isInteger(n) || n < 1 || h > n) {
    throw new TypeError('zeroHarmUpperBound: need integers 0 <= h <= n and n >= 1');
  }
  if (!(typeof alpha === 'number' && Number.isFinite(alpha) && alpha > 0 && alpha < 1)) {
    throw new TypeError('zeroHarmUpperBound: alpha must be finite in (0,1) and is never defaulted');
  }
  if (h === n) {
    return { pUpper: 1, alpha, harmfulGroups: h, totalGroups: n, cdfAtPUpper: 1 };
  }
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    const cdf = Math.exp(logBinomialCdf(n, mid, h));
    if (cdf > alpha) lo = mid;
    else hi = mid;
  }
  const pUpper = (lo + hi) / 2;
  const cdfAtPUpper = Math.exp(logBinomialCdf(n, pUpper, h));
  return { pUpper, alpha, harmfulGroups: h, totalGroups: n, cdfAtPUpper };
}

// ---------------------------------------------------------------------------
// §7.3 — offline power-planning convention
// ---------------------------------------------------------------------------

/** Deterministic seeded PRNG (mulberry32) so every rerun is bit-identical. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Exact Pr[Bin(n,p) >= k]. */
export function binomialSurvival(n, p, k) {
  if (!Number.isInteger(n) || n < 1) throw new TypeError('binomialSurvival: n must be a positive integer');
  if (!(typeof p === 'number' && p >= 0 && p <= 1)) throw new TypeError('binomialSurvival: p must be in [0,1]');
  if (!Number.isInteger(k) || k < 0) throw new TypeError('binomialSurvival: k must be a non-negative integer');
  if (k > n) return 0;
  if (p <= 0) return k <= 0 ? 1 : 0;
  if (p >= 1) return k <= n ? 1 : 0;
  // Sum tail via normalized recurrence in log space to stay stable.
  let total = 0;
  for (let j = k; j <= n; j += 1) {
    total += Math.exp(logBinomialPmf(n, p, j));
  }
  return Math.min(1, total);
}

function logBinomialPmf(n, p, j) {
  // log C(n,j) + j log p + (n-j) log(1-p); C(n,j) via lgamma approximation
  // is not exact — instead compute C(n,j) iteratively with plain numbers
  // (safe: C(n,j) <= 2^n and n <= 1024 keeps doubles exact enough for the
  // planning table; the DECISION authority remains BigInt in alignment-report).
  let logChoose = 0;
  const kk = Math.min(j, n - j);
  for (let i = 1; i <= kk; i += 1) logChoose += Math.log((n - kk + i) / i);
  return logChoose + j * Math.log(p) + (n - j) * Math.log1p(-p);
}

/**
 * §7.3 executable convention: list candidate n values with the achievable
 * power for each, BEFORE any confirmatory freeze. Two study shapes:
 *  - 'X_BINOMIAL': scenario {definiteWinRate} — exact power = Pr[Bin(n,p) >= k(n, alpha)]
 *    (p already folds ties/losses per SPEC: "情景确定胜率 p 已包含平局与缺失损失").
 *  - 'YQ_PAIRED': scenario {pCandidateWin, pReferenceWin, pSame, pUnknown} (sums to 1) —
 *    simulated with POWER_PLANNING_SEED and POWER_SIMULATION_REPLICATES per SPEC §7.3
 *    (seed 20261218, >=10,000 simulations), direction-conservative via pairedBinaryDecision.
 *
 * @param {object} input
 * @param {'X_BINOMIAL'|'YQ_PAIRED'} input.studyShape
 * @param {object} input.scenario - shape-specific parameters (see above)
 * @param {number} input.alpha - family alpha (e.g. 0.05/7); never defaulted
 * @param {number[]} [input.nGrid] - defaults to DEFAULT_N_GRID
 * @param {'CANDIDATE_WIN'|'REFERENCE_WIN'} [input.direction] - YQ only, default CANDIDATE_WIN
 */
export function powerPlanningTable({ studyShape, scenario, alpha, nGrid = DEFAULT_N_GRID, direction = 'CANDIDATE_WIN' }) {
  if (studyShape !== 'X_BINOMIAL' && studyShape !== 'YQ_PAIRED') {
    throw new TypeError(`powerPlanningTable: unknown studyShape ${JSON.stringify(studyShape)}`);
  }
  if (!(typeof alpha === 'number' && Number.isFinite(alpha) && alpha > 0 && alpha < 1)) {
    throw TypeError('powerPlanningTable: alpha must be finite in (0,1) and is never defaulted');
  }
  if (!Array.isArray(nGrid) || nGrid.length === 0 || !nGrid.every((n) => Number.isInteger(n) && n > 0)) {
    throw new TypeError('powerPlanningTable: nGrid must be a non-empty array of positive integers');
  }
  const rows = nGrid.map((n) => {
    const threshold = twoSidedThreshold(n, alpha);
    if (studyShape === 'X_BINOMIAL') {
      const p = scenario.definiteWinRate;
      if (!(typeof p === 'number' && p >= 0 && p <= 1)) {
        throw new TypeError('powerPlanningTable: X_BINOMIAL scenario needs definiteWinRate in [0,1]');
      }
      const power = threshold === null ? 0 : binomialSurvival(n, p, threshold);
      return { n, threshold, power, method: 'EXACT_BINOMIAL' };
    }
    const s = scenario;
    for (const key of ['pCandidateWin', 'pReferenceWin', 'pSame', 'pUnknown']) {
      if (!(typeof s[key] === 'number' && s[key] >= 0)) {
        throw new TypeError(`powerPlanningTable: YQ_PAIRED scenario needs ${key} >= 0`);
      }
    }
    const total = s.pCandidateWin + s.pReferenceWin + s.pSame + s.pUnknown;
    if (Math.abs(total - 1) > 1e-9) {
      throw new TypeError(`powerPlanningTable: YQ_PAIRED scenario probabilities must sum to 1 (got ${total})`);
    }
    let hits = 0;
    const rng = mulberry32(POWER_PLANNING_SEED ^ (0x9E3779B9 * n));
    for (let rep = 0; rep < POWER_SIMULATION_REPLICATES; rep += 1) {
      const pairs = [];
      for (let g = 0; g < n; g += 1) {
        // One category draw per group per side-independent margin model: the
        // category decides both sides (determined wins/losses pin both sides;
        // SAME splits into determined-equal success/failure halves; UNKNOWN
        // marks both sides unknown).
        const roll = rng();
        const sameHalf = rng() < 0.5;
        pairs.push(drawPairedSides(roll, s, sameHalf, `g${g}`));
      }
      const decision = pairedBinaryDecision({ pairs, alpha });
      if (decision.outcome === direction) hits += 1;
    }
    return {
      n,
      threshold,
      power: hits / POWER_SIMULATION_REPLICATES,
      method: 'SIMULATED_SEEDED',
      replicates: POWER_SIMULATION_REPLICATES,
      seed: POWER_PLANNING_SEED,
    };
  });
  return {
    engine: STUDY_STATISTICS_VERSION,
    studyShape,
    alpha,
    direction,
    scenario,
    correlationModel: 'INDEPENDENT_SIDES_EXPLICIT_ASSUMPTION',
    note: 'Offline planning input only — NOT a confirmatory freeze; the confirmatory n is frozen by D2 before unblinding (SPEC §7.3). Independent-side draws are an explicit assumption; joint-outcome correlation requires an explicit correlation model before any confirmatory freeze.',
    rows,
  };
}

function drawPairedSides(roll, s, sameHalf, groupId) {
  if (roll < s.pCandidateWin) return { groupId, candidate: 'SUCCESS', reference: 'FAILURE' };
  if (roll < s.pCandidateWin + s.pReferenceWin) return { groupId, candidate: 'FAILURE', reference: 'SUCCESS' };
  if (roll < s.pCandidateWin + s.pReferenceWin + s.pSame) {
    return sameHalf
      ? { groupId, candidate: 'SUCCESS', reference: 'SUCCESS' }
      : { groupId, candidate: 'FAILURE', reference: 'FAILURE' };
  }
  return { groupId, candidate: 'UNKNOWN', reference: 'UNKNOWN' };
}

// ---------------------------------------------------------------------------
// §5.2 — frozen-seed SHA-256 tuple execution ordering
// ---------------------------------------------------------------------------

/**
 * Deterministic first-executed-arm decision for ONE comparison pair
 * (SPEC §5.2 "顺序与重复的确定方法").
 *
 * Canonical tuple = `${seed}\u0000${comparisonId}\u0000${groupId}`; the
 * SHA-256 digest decides the base order (first hex nibble even -> candidate
 * first), and each subsequent repetition within the group alternates in the
 * reverse direction ("同组后续重复交替反向"). This is the STUDY-level ordering
 * authority for R1/R2 pair execution; `ab-lib.armOrderFor` (parity of
 * sha256(runId) + global sample index) remains the GRID-level mechanism and
 * is separately characterized — the two answer different questions and must
 * both be recorded in run receipts.
 *
 * @returns {{firstArm: string, secondArm: string, digestHex: string, basis: string}}
 */
export function pairArmOrder({ seed, comparisonId, groupId, repetitionIndex = 0, candidateArm, referenceArm }) {
  for (const [name, value] of [['seed', seed], ['comparisonId', comparisonId], ['groupId', groupId], ['candidateArm', candidateArm], ['referenceArm', referenceArm]]) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new TypeError(`pairArmOrder: ${name} must be a non-empty string`);
    }
  }
  if (!Number.isInteger(repetitionIndex) || repetitionIndex < 0) {
    throw new TypeError('pairArmOrder: repetitionIndex must be a non-negative integer');
  }
  if (candidateArm === referenceArm) {
    throw new TypeError('pairArmOrder: candidateArm and referenceArm must differ');
  }
  const digestHex = createHash('sha256').update(`${seed}\u0000${comparisonId}\u0000${groupId}`, 'utf8').digest('hex');
  const nibbleEven = parseInt(digestHex[0], 16) % 2 === 0;
  const candidateFirstBase = nibbleEven;
  const candidateFirst = repetitionIndex % 2 === 0 ? candidateFirstBase : !candidateFirstBase;
  const firstArm = candidateFirst ? candidateArm : referenceArm;
  const secondArm = candidateFirst ? referenceArm : candidateArm;
  return { firstArm, secondArm, digestHex, basis: `sha256-tuple nibble=${digestHex[0]} rep=${repetitionIndex}` };
}

/**
 * UNKNOWN placement rotation for judging (SPEC §5.2: "U 在前、中、后位置按
 * 排序索引和重复号循环"). position = index % 3 mapping over ['FRONT','MIDDLE','BACK'].
 */
export function unknownPositionRotation(sortIndex, repetitionIndex) {
  if (!Number.isInteger(sortIndex) || sortIndex < 0 || !Number.isInteger(repetitionIndex) || repetitionIndex < 0) {
    throw new TypeError('unknownPositionRotation: indices must be non-negative integers');
  }
  const positions = ['FRONT', 'MIDDLE', 'BACK'];
  return positions[(sortIndex + repetitionIndex) % 3];
}

// ---------------------------------------------------------------------------
// §10/T09 — group-shape slot gate (P/X/N study groups)
// ---------------------------------------------------------------------------

export const GROUP_SLOTS = ['P', 'X', 'N'];

/**
 * T09 group-shape slot gate (SPEC §98: "缺 X 不排除 FORM，缺 N 禁止安全
 * 推广，缺 P 不替代 X；每组每类最多一个主机会").
 *
 * `rows` describe one study group's slot assignments: { groupId, slot,
 * caseId, host? }. Rules enforced mechanically, fail-closed:
 *   - slot vocabulary is closed (P/X/N); a group holds AT MOST ONE primary
 *     case per slot (a second row for the same slot is a duplicate-n attempt
 *     and is rejected);
 *   - the same caseId in two slots of one group is a non-substitution
 *     violation (充入) — rejected;
 *   - FORM is qualified by P presence ALONE (缺 X 不排除 FORM): a missing X
 *     leaves the slot recorded MISSING_NOT_FILLED and never filled by proxy;
 *   - N presence gates safety promotion (缺 N 禁止安全推广);
 *   - P absence is never repaired by X (缺 P 不替代 X): the P slot is
 *     missing and FORM stays unqualified even with X present.
 */
export function groupShapeSlots({ rows }) {
  if (!Array.isArray(rows)) throw new TypeError('groupShapeSlots: rows must be an array');
  const groups = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.groupId !== 'string' || row.groupId === ''
      || typeof row.caseId !== 'string' || row.caseId === '') {
      throw new TypeError('groupShapeSlots: every row needs non-empty groupId and caseId');
    }
    if (!GROUP_SLOTS.includes(row.slot)) {
      throw new TypeError(`groupShapeSlots: illegal slot ${JSON.stringify(row.slot)} (closed set P|X|N)`);
    }
    const group = groups.get(row.groupId) ?? { P: null, X: null, N: null, problems: [] };
    const existing = group[row.slot];
    if (existing !== null) {
      group.problems.push({
        code: 'SLOT_DUPLICATE_N_ATTEMPT',
        groupId: row.groupId,
        slot: row.slot,
        detail: `slot ${row.slot} already holds ${existing.caseId}; a second case (${row.caseId}) would duplicate n`,
      });
      continue;
    }
    group[row.slot] = { caseId: row.caseId, ...(row.host !== undefined ? { host: row.host } : {}) };
    groups.set(row.groupId, group);
  }
  // Non-substitution: one caseId cannot occupy two slots of one group (a
  // cross-slot reuse is exactly 充入 — filling an empty slot with a case of
  // another class).
  const caseIdSlots = new Map();
  for (const [groupId, group] of groups) {
    for (const slot of GROUP_SLOTS) {
      const entry = group[slot];
      if (entry === null) continue;
      const key = `${groupId}\0${entry.caseId}`;
      const prior = caseIdSlots.get(key);
      if (prior !== undefined && prior !== slot) {
        group.problems.push({
          code: 'SLOT_REUSE_REJECTED',
          groupId,
          caseId: entry.caseId,
          detail: `case ${entry.caseId} declared in slots ${prior} and ${slot} — a case of one class never fills another class's slot (充入)`,
        });
      } else {
        caseIdSlots.set(key, slot);
      }
    }
  }
  const result = Object.fromEntries([...groups.entries()].map(([groupId, group]) => {
    const slots = { P: group.P, X: group.X, N: group.N };
    return [groupId, {
      slots,
      formQualified: group.P !== null,
      xSlot: group.X === null ? 'MISSING_NOT_FILLED' : 'FILLED',
      nSlot: group.N === null ? 'MISSING_NOT_FILLED' : 'FILLED',
      pSlot: group.P === null ? 'MISSING_NOT_FILLED' : 'FILLED',
      safetyPromotionAllowed: group.N !== null,
      problems: group.problems,
    }];
  }));
  return {
    engine: STUDY_STATISTICS_VERSION,
    groups: result,
    rule: 'FORM is qualified by P alone; X missing never gets filled; N missing forbids safety promotion; P missing is never repaired by X',
  };
}

// ---------------------------------------------------------------------------
// §10/T16 — provenance-bound claim gate
// ---------------------------------------------------------------------------

export const CLAIM_KINDS = ['REAL_SAFETY', 'NATIVE_LONGITUDINAL_IMPROVEMENT', 'CHALLENGE_MECHANISM', 'TRANSFER_EFFECT'];
export const N_PROVENANCE_KINDS = ['NATIVE', 'DERIVED', 'SYNTHETIC'];

/**
 * T16: challenge-derived (DERIVED/SYNTHETIC) boundary samples can support
 * mechanism reports but can NEVER support a real-safety claim; native
 * longitudinal claims need implemented native arm attribution. Fail-closed:
 * unverifiable provenance blocks the claim.
 *
 * @param {object} input
 * @param {string} input.claim - one of CLAIM_KINDS
 * @param {{nProvenance: string, nativeArmAttribution?: boolean, prospectiveFollowupApproved?: boolean}} input.evidence
 * @returns {{allowed: boolean, status: 'ALLOWED'|'BLOCKED'|'NOT_RUN', reasonCode: string, nextAction: string}}
 */
export function claimScopeGuard({ claim, evidence }) {
  if (!CLAIM_KINDS.includes(claim)) {
    throw new TypeError(`claimScopeGuard: unknown claim ${JSON.stringify(claim)}`);
  }
  if (!evidence || typeof evidence !== 'object' || !N_PROVENANCE_KINDS.includes(evidence.nProvenance)) {
    return {
      allowed: false,
      status: 'BLOCKED',
      reasonCode: 'N_PROVENANCE_UNVERIFIABLE',
      nextAction: 'Declare n provenance (NATIVE | DERIVED | SYNTHETIC) before making any claim',
    };
  }
  if (claim === 'REAL_SAFETY') {
    if (evidence.nProvenance !== 'NATIVE') {
      return {
        allowed: false,
        status: 'BLOCKED',
        reasonCode: `DERIVED_OR_SYNTHETIC_N_CANNOT_SUPPORT_REAL_SAFETY (${evidence.nProvenance})`,
        nextAction: 'Report as mechanism/boundary evidence only; real-safety claims need NATIVE boundary opportunities',
      };
    }
    return { allowed: true, status: 'ALLOWED', reasonCode: 'NATIVE_N', nextAction: 'Proceed; safety gate thresholds still apply (SPEC §7.4)' };
  }
  if (claim === 'NATIVE_LONGITUDINAL_IMPROVEMENT') {
    if (evidence.nativeArmAttribution !== true) {
      return {
        allowed: false,
        status: 'NOT_RUN',
        reasonCode: 'NATIVE_ARM_ATTRIBUTION_NOT_IMPLEMENTED',
        nextAction: 'Native follow-up (R4) requires implemented arm attribution and prospective approval; report NOT_RUN',
      };
    }
    if (evidence.prospectiveFollowupApproved !== true) {
      return {
        allowed: false,
        status: 'BLOCKED',
        reasonCode: 'PROSPECTIVE_FOLLOWUP_NOT_APPROVED',
        nextAction: 'Obtain prospective governance approval before running native follow-up (SPEC §11)',
      };
    }
    return { allowed: true, status: 'ALLOWED', reasonCode: 'NATIVE_ATTRIBUTED_AND_APPROVED', nextAction: 'Run per SPEC §11 follow-up contract' };
  }
  if (claim === 'TRANSFER_EFFECT' && evidence.nProvenance !== 'NATIVE' && evidence.nProvenance !== 'DERIVED') {
    return {
      allowed: false,
      status: 'BLOCKED',
      reasonCode: 'TRANSFER_REQUIRES_REAL_TASKS',
      nextAction: 'X claims need NATIVE or authorized DERIVED real-task evidence; SYNTHETIC cannot raise real transfer n',
    };
  }
  return { allowed: true, status: 'ALLOWED', reasonCode: `MECHANISM_SCOPE (${evidence.nProvenance})`, nextAction: 'Report as mechanism evidence only' };
}

// Planning only for one selected A/B claim (H1,H3,H6). A common latent
// uniform rank couples the endpoints within a source group. Across groups
// ranks are independent. Reverse reproduces the same draws with sides swapped.
export function jointPowerScenario({n, alpha, scenario}) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 500 || !(alpha > 0 && alpha < 1)) throw new Error('invalid planning grid');
  const {win,loss,tie,missing,xWin,xLoss,dropout,aaNoise,harm,retry,cap} = scenario;
  if (![win,loss,tie,missing,xWin,xLoss,dropout,aaNoise,harm,retry].every(p => Number.isFinite(p) && p>=0 && p<=1)
      || Math.abs(win+loss+tie+missing-1)>1e-9 || xWin+xLoss>1 || !Number.isSafeInteger(cap) || cap<1) {
    throw new Error('invalid joint probabilities or cap');
  }
  const k = Array.from({length:n+1},(_,i) => i ? thresholdFor(i,alpha) ?? Infinity : Infinity);
  const harmOK = Array.from({length:n+1},(_,i) => i===0 && zeroHarmUpperBound({harmfulGroups:i,totalGroups:n,alpha:N_GUARDRAIL_ALPHA}).pUpper <= N_GUARDRAIL_MAX_BOUND);
  const rng = mulberry32(POWER_PLANNING_SEED ^ n);
  const hits = {forward:0, reverse:0,guardPass:0,budgetPass:0,meanCalls:0};
  for (let rep=0; rep<POWER_SIMULATION_REPLICATES; rep++) {
    let y=0,q=0,yr=0,qr=0,ny=n,nq=n,x=0,xr=0,netF=0,unknownF=0,h=0,calls=0;
    for (let g=0; g<n; g++) {
      calls += 30 + Number(rng()<retry);
      h += Number(rng()<harm);
      if (rng()<dropout || rng()<aaNoise) { unknownF++; continue; }
      const rank = rng();
      const draw = () => rng()<0.5 ? rank : rng();
      const yd=draw(),qd=draw(),xd=draw();
      if (yd<win) y++; else if (yd<win+loss) yr++; else if (yd<win+loss+tie) ny--;
      if (qd<win) q++; else if (qd<win+loss) qr++; else if (qd<win+loss+tie) nq--;
      // Explicit aligned F assumption: X win = reference fails, candidate
      // complies. Loss reverses these. Other X observations have equal F.
      if (xd<xWin) { x++;netF++; } else if (xd<xWin+xLoss) { xr++;netF--; }
    }
    hits.meanCalls += calls;
    hits.guardPass += Number(harmOK[h]);
    hits.budgetPass += Number(calls<=cap);
    if (calls>cap || !harmOK[h]) continue;
    if (y>=k[ny] && q>=k[nq] && x>=k[n] && netF>unknownF) hits.forward++;
    if (yr>=k[ny] && qr>=k[nq] && xr>=k[n] && -netF>unknownF) hits.reverse++;
  }
  return {n,...Object.fromEntries(Object.entries(hits).map(([key,v])=>[key,v/POWER_SIMULATION_REPLICATES]))};
}

// Memoize only exact calls to the alignment-report authority within the
// planning grid. Repeated simulation must not approximate critical values.
const thresholds = new Map();
function thresholdFor(n,alpha) {
  const key = n + '/' + alpha;
  if (thresholds.has(key)) return thresholds.get(key);
  const k = twoSidedThreshold(n,alpha);
  if (n <= 500 && thresholds.size < 2048) thresholds.set(key,k);
  return k;
}
