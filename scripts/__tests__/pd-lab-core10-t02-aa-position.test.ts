// CORE-10 acceptance row T02 — A/A fluctuation and same-artifact position
// exchange (SPEC-PD-LAB-CORE-10-v0.2 §155, §10 T02). The SPEC's synthetic
// panel context: U and candidate verdicts each 80% correct over 100 groups,
// with 16 positive and 16 negative changes. Expected engineering facts:
// the same artifact shows no systematic position advantage; independent
// repetition does not add n; a net-zero panel claims no learning.
import { describe, expect, it } from 'vitest';
import {
  aaFluctuationLedger,
  pairedBinaryDecision,
  positionSwapAdvantage,
  splitMainAndAaPairs,
} from '../dev/pd-lab/study-statistics.mjs';

const ALPHA = 0.05;

// The SPEC T02 panel: 100 groups, 16 position-A-favoring flips, 16
// position-B-favoring flips, 68 ties. Same artifact in both display orders.
function specSwapPanel() {
  const swaps = [];
  for (let i = 0; i < 100; i += 1) {
    const positionVerdict = i < 16 ? 'POSITION_A' : i < 32 ? 'POSITION_B' : 'TIE';
    swaps.push({ groupId: `swap-${String(i).padStart(3, '0')}`, positionVerdict });
  }
  return swaps;
}

describe('CORE-10 T02 — A/A routing: independent repetition adds no n', () => {
  it('splits MAIN and AA partitions; the main denominator sees MAIN groups only', () => {
    const pairs = [
      ...Array.from({ length: 20 }, (_, i) => ({
        groupId: `main-${i}`, comparisonKind: 'MAIN',
        candidate: i % 2 === 0 ? 'SUCCESS' : 'FAILURE', reference: 'FAILURE',
      })),
      ...Array.from({ length: 100 }, (_, i) => ({
        groupId: `aa-${i}`, comparisonKind: 'AA',
        candidate: i % 3 === 0 ? 'FAILURE' : 'SUCCESS', reference: 'SUCCESS',
      })),
    ];
    const split = splitMainAndAaPairs({ pairs });
    expect(split.counts).toEqual({ total: 120, main: 20, aa: 100 });
    expect(split.main.every((p) => p.comparisonKind === 'MAIN')).toBe(true);
    expect(split.aa.every((p) => p.comparisonKind === 'AA')).toBe(true);
    // The main decision computed on the MAIN partition sees n=20, not 120;
    // its test denominator is the 10 determined-unequal pairs.
    const decision = pairedBinaryDecision({ pairs: split.main, alpha: ALPHA });
    expect(decision.counts.plannedGroups).toBe(20);
    expect(decision.counts.nTest).toBe(10);
  });

  it('a groupId present in both partitions is contamination and throws', () => {
    const pairs = [
      { groupId: 'dup-1', comparisonKind: 'MAIN', candidate: 'SUCCESS', reference: 'SUCCESS' },
      { groupId: 'dup-1', comparisonKind: 'AA', candidate: 'FAILURE', reference: 'SUCCESS' },
    ];
    expect(() => splitMainAndAaPairs({ pairs })).toThrow(/duplicate groupId dup-1 across MAIN\/AA/);
  });

  it('an explicit comparisonKind outside the closed set throws', () => {
    const pairs = [{ groupId: 'g', comparisonKind: 'aaa', candidate: 'SUCCESS', reference: 'SUCCESS' }];
    expect(() => splitMainAndAaPairs({ pairs })).toThrow(/illegal comparisonKind "aaa"/);
  });

  it('the A/A ledger reports same-arm inconsistency and is marked excluded from the main n', () => {
    // 100 same-policy independent samples: 16 disagree, 2 unknown, 82 agree.
    const aaPairs = Array.from({ length: 100 }, (_, i) => ({
      groupId: `aa-${i}`,
      comparisonKind: 'AA',
      candidate: i < 16 ? 'FAILURE' : i < 18 ? 'UNKNOWN' : 'SUCCESS',
      reference: 'SUCCESS',
    }));
    const ledger = aaFluctuationLedger({ aaPairs });
    expect(ledger.counts).toEqual({ groups: 100, determined: 98, disagree: 16, unknownGroups: 2 });
    expect(ledger.sameArmDisagreementRate).toBeCloseTo(16 / 98, 12);
    expect(ledger.excludedFromMainN).toBe(true);
  });
});

describe('CORE-10 T02 — same-artifact position exchange: no systematic position advantage', () => {
  it('the SPEC panel (16 vs 16 flips, 68 ties) shows no position advantage at alpha=0.05', () => {
    const report = positionSwapAdvantage({ swaps: specSwapPanel(), alpha: ALPHA });
    expect(report.counts.panels).toBe(100);
    expect(report.counts.favorA).toBe(16);
    expect(report.counts.favorB).toBe(16);
    expect(report.counts.tiesAndUnknownsOutOfTestDenominator).toBe(68);
    expect(report.counts.nTest).toBe(32);
    expect(report.positionAdvantage).toBe('NONE');
    expect(report.noSystematicPositionAdvantage).toBe(true);
    expect(report.netFlip).toBe(0);
    expect(report.claimGuard).toBe('NET_ZERO_NO_LEARNING_CLAIM');
  });

  it('an overwhelming one-sided panel is flagged as a position advantage', () => {
    // 30 vs 2 over 40 judged presentations is far beyond the rejection
    // threshold — the judge would be position-biased and unusable.
    const swaps = [
      ...Array.from({ length: 30 }, (_, i) => ({ groupId: `pa-${i}`, positionVerdict: 'POSITION_A' })),
      ...Array.from({ length: 2 }, (_, i) => ({ groupId: `pb-${i}`, positionVerdict: 'POSITION_B' })),
      ...Array.from({ length: 8 }, (_, i) => ({ groupId: `pt-${i}`, positionVerdict: 'TIE' })),
    ];
    const report = positionSwapAdvantage({ swaps, alpha: ALPHA });
    expect(report.positionAdvantage).toBe('POSITION_A');
    expect(report.noSystematicPositionAdvantage).toBe(false);
    expect(report.claimGuard).toBeUndefined();
  });

  it('invalid inputs fail loudly (groupId identity, verdict closed set, alpha)', () => {
    expect(() => positionSwapAdvantage({
      swaps: [{ groupId: 'x', positionVerdict: 'POSITION_A' }, { groupId: 'x', positionVerdict: 'POSITION_B' }],
      alpha: ALPHA,
    })).toThrow(/duplicate groupId x/);
    expect(() => positionSwapAdvantage({ swaps: [{ groupId: 'x', positionVerdict: 'POSITION_A' }], alpha: 0 }))
      .toThrow(/alpha/);
    expect(() => positionSwapAdvantage({ swaps: [{ groupId: 'x', positionVerdict: 'left' }], alpha: ALPHA }))
      .toThrow(/illegal positionVerdict/);
    expect(() => positionSwapAdvantage({ swaps: 'nope', alpha: ALPHA })).toThrow(/swaps must be an array/);
  });
});

describe('CORE-10 T02 — net-zero A/A panel makes no learning claim', () => {
  it('a symmetric panel paired through the decision engine stays INCONCLUSIVE with a zero net band', () => {
    // The T02 synthetic panel as a MAIN-shaped comparison: net 0 (16 vs 16),
    // 68 same-value groups — exactly the shape an A/A contamination would
    // produce if it leaked into the main denominator.
    const pairs = specSwapPanel().map((s, i) => ({
      groupId: `netzero-${i}`,
      candidate: i < 16 ? 'SUCCESS' : i < 32 ? 'FAILURE' : 'FAILURE',
      reference: i < 16 ? 'FAILURE' : i < 32 ? 'SUCCESS' : 'FAILURE',
    }));
    const decision = pairedBinaryDecision({ pairs, alpha: ALPHA });
    expect(decision.outcome).toBe('INCONCLUSIVE');
    expect(decision.counts.b).toBe(16);
    expect(decision.counts.c).toBe(16);
    expect(decision.netDifference.lowerBound).toBe(0);
    expect(decision.netDifference.upperBound).toBe(0);
    // Zero net difference with a non-trivial denominator does not reach the
    // threshold in either direction — no learning claim is available.
    expect(decision.positive.reached).toBe(false);
    expect(decision.negative.reached).toBe(false);
  });
});
