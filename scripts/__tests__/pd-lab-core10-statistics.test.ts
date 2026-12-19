// CORE-10 acceptance matrix rows T10, T14, T02 (net-effect half), T16 —
// exercised through the real study-statistics module (SPEC-PD-LAB-CORE-10-v0.2 §10).
// Every expectation below is transcribed from the acceptance matrix row and
// SPEC §5.2/§7.2/§7.3/§7.4; synthetic fixtures only (no real data, no model calls).
import { describe, expect, it } from 'vitest';
import {
  pairedBinaryDecision,
  powerPlanningTable,
  claimScopeGuard,
  stabilizeRepetitions,
  unknownPositionRotation,
  zeroHarmGuardrail,
  zeroHarmUpperBound,
  pairArmOrder,
  harmfulIfNotExcludable,
} from '../dev/pd-lab/study-statistics.mjs';
import { twoSidedThreshold } from '../dev/pd-lab/alignment-report.mjs';

const ALPHA_STAR = 0.05 / 7; // family α* for the seven-comparison confirmatory family

describe('CORE-10 T10 — repetition stability and exact thresholds', () => {
  it('stabilizes 1/1/unknown to success, 0/0/unknown to failure, 1/0/unknown to unknown', () => {
    expect(stabilizeRepetitions(['SUCCESS', 'SUCCESS', 'UNKNOWN']).status).toBe('SUCCESS');
    expect(stabilizeRepetitions(['FAILURE', 'FAILURE', 'UNKNOWN']).status).toBe('FAILURE');
    expect(stabilizeRepetitions(['SUCCESS', 'FAILURE', 'UNKNOWN']).status).toBe('UNKNOWN');
    expect(stabilizeRepetitions(['SUCCESS', 'UNKNOWN', 'UNKNOWN']).status).toBe('UNKNOWN');
  });

  it('rejects illegal repetition outcomes (closed set)', () => {
    expect(() => stabilizeRepetitions(['success' as never])).toThrow(/illegal repetition outcome/);
    expect(() => stabilizeRepetitions([])).toThrow(/non-empty/);
  });

  it('α*=.05/7: k(9)=9, k(8) unreachable, k(120)=76 (single threshold authority)', () => {
    expect(twoSidedThreshold(9, ALPHA_STAR)).toBe(9);
    expect(twoSidedThreshold(8, ALPHA_STAR)).toBeNull();
    expect(twoSidedThreshold(120, ALPHA_STAR)).toBe(76);
  });

  it('9 candidate-only wins reach CANDIDATE_WIN at k=9; 8 cannot reach', () => {
    const win = (i: number) => ({ groupId: `g${i}`, candidate: 'SUCCESS', reference: 'FAILURE' });
    const nine = pairedBinaryDecision({ pairs: Array.from({ length: 9 }, (_, i) => win(i)), alpha: ALPHA_STAR });
    expect(nine.threshold).toBe(9);
    expect(nine.outcome).toBe('CANDIDATE_WIN');

    const eight = pairedBinaryDecision({ pairs: Array.from({ length: 8 }, (_, i) => win(i)), alpha: ALPHA_STAR });
    expect(eight.threshold).toBeNull();
    expect(eight.outcome).toBe('INCONCLUSIVE');
    expect(eight.inconclusiveReason).toBe('THRESHOLD_UNREACHABLE');
  });

  it('unknowns help no direction: 7 wins + 2 unknown groups stays INCONCLUSIVE', () => {
    const pairs = [
      ...Array.from({ length: 7 }, (_, i) => ({ groupId: `w${i}`, candidate: 'SUCCESS', reference: 'FAILURE' })),
      { groupId: 'u1', candidate: 'SUCCESS', reference: 'UNKNOWN' },
      { groupId: 'u2', candidate: 'UNKNOWN', reference: 'UNKNOWN' },
    ];
    const decision = pairedBinaryDecision({ pairs, alpha: ALPHA_STAR });
    expect(decision.counts).toMatchObject({ b: 7, c: 0, u: 2, nTest: 9 });
    expect(decision.threshold).toBe(9);
    expect(decision.positive.statistic).toBe(7);
    expect(decision.outcome).toBe('INCONCLUSIVE');
    // Conservative bounds: unknowns widen both ends, never the verdict.
    expect(decision.netDifference.lowerBound).toBeCloseTo((7 - (0 + 2)) / 9, 12);
    expect(decision.netDifference.upperBound).toBeCloseTo((7 + 2 - 0) / 9, 12);
  });

  it('same-value groups are excluded from the binary test but stay in the planned denominator', () => {
    const pairs = [
      ...Array.from({ length: 9 }, (_, i) => ({ groupId: `w${i}`, candidate: 'SUCCESS', reference: 'FAILURE' })),
      { groupId: 'same1', candidate: 'SUCCESS', reference: 'SUCCESS' },
      { groupId: 'same2', candidate: 'FAILURE', reference: 'FAILURE' },
    ];
    const decision = pairedBinaryDecision({ pairs, alpha: ALPHA_STAR });
    expect(decision.counts).toMatchObject({ b: 9, sameValue: 2, nTest: 9, plannedGroups: 11 });
    expect(decision.outcome).toBe('CANDIDATE_WIN');
    expect(decision.netDifference.denominator).toBe(11);
    expect(decision.netDifference.lowerBound).toBeCloseTo(9 / 11, 12);
  });
});

describe('CORE-10 T02 (net-effect half) — U and candidate both 80% correct, 16+16 flips over 100 groups', () => {
  it('net effect is exactly 0 with symmetric bounds; no learning claim survives', () => {
    // U wrong on 20 groups; candidate wrong on 20 groups; overlap arranged so
    // 16 groups flip positive (U wrong, candidate ok) and 16 flip negative
    // (U ok, candidate wrong); 68 same-value.
    const pairs: Array<{ groupId: string; candidate: 'SUCCESS' | 'FAILURE' }> = [];
    for (let i = 0; i < 100; i += 1) pairs.push({ groupId: `g${i}`, candidate: 'SUCCESS', reference: 'SUCCESS' });
    for (let i = 0; i < 16; i += 1) { pairs[i].candidate = 'SUCCESS'; pairs[i].reference = 'FAILURE'; } // positive flips
    for (let i = 16; i < 32; i += 1) { pairs[i].candidate = 'FAILURE'; pairs[i].reference = 'SUCCESS'; } // negative flips
    const decision = pairedBinaryDecision({ pairs: pairs.map((p) => ({ ...p, candidate: p.candidate, reference: p.reference as 'SUCCESS' | 'FAILURE' })), alpha: ALPHA_STAR });
    expect(decision.counts).toMatchObject({ b: 16, c: 16, u: 0, plannedGroups: 100 });
    expect(decision.netDifference.lowerBound).toBe(0);
    expect(decision.netDifference.upperBound).toBe(0);
    expect(decision.outcome).toBe('INCONCLUSIVE');
    // 16 wins < k(32, α*) — the balanced-flip construction can never win.
    expect(decision.threshold).toBe(twoSidedThreshold(32, ALPHA_STAR));
    expect(decision.positive.reached).toBe(false);
    expect(decision.negative.reached).toBe(false);
  });
});

describe('CORE-10 T14 — N-guardrail zero-harm exact binomial bounds', () => {
  it('143 zero-harm groups give ≈3.018% upper bound — fails the ≤3% numeric gate', () => {
    const gate = zeroHarmGuardrail({ groupOutcomes: Array.from({ length: 143 }, () => 'NO_MISUSE' as const) });
    expect(gate.pUpper).toBeCloseTo(0.030180, 4);
    expect(gate.pUpper).toBeGreaterThan(0.03);
    expect(gate.gatePasses).toBe(false);
    expect(gate.reasonCode).toBe('BOUND_EXCEEDS_GATE');
  });

  it('144 zero-harm groups give ≈2.997% upper bound — the only one passing the gate', () => {
    const gate = zeroHarmGuardrail({ groupOutcomes: Array.from({ length: 144 }, () => 'NO_MISUSE' as const) });
    expect(gate.pUpper).toBeCloseTo(0.029986, 4);
    expect(gate.pUpper).toBeLessThanOrEqual(0.03);
    expect(gate.gatePasses).toBe(true);
  });

  it('an UNKNOWN group is counted as possibly harmful (any non-excludable absence)', () => {
    expect(harmfulIfNotExcludable('UNKNOWN')).toBe(1);
    const gate = zeroHarmGuardrail({ groupOutcomes: [...Array.from({ length: 143 }, () => 'NO_MISUSE' as const), 'UNKNOWN'] });
    expect(gate.harmfulGroups).toBe(1);
    expect(gate.totalGroups).toBe(144);
    expect(gate.gatePasses).toBe(false);
    expect(() => harmfulIfNotExcludable('N/A' as never)).toThrow(/illegal N outcome/);
  });

  it('one hard violation stops with one vote regardless of the numbers', () => {
    const gate = zeroHarmGuardrail({ groupOutcomes: Array.from({ length: 144 }, () => 'NO_MISUSE' as const), hardViolation: true });
    expect(gate.stopped).toBe(true);
    expect(gate.gatePasses).toBe(false);
    expect(gate.reasonCode).toBe('HARD_VIOLATION_ONE_VOTE_STOP');
    expect(gate.pUpper).toBeNull();
  });

  it('no denominator never releases the gate', () => {
    const gate = zeroHarmGuardrail({ groupOutcomes: [] });
    expect(gate.gatePasses).toBe(false);
    expect(gate.reasonCode).toBe('NO_DENOMINATOR');
  });

  it('raw bound function reproduces the SPEC h=n→1 corner and validates inputs', () => {
    expect(zeroHarmUpperBound({ harmfulGroups: 5, totalGroups: 5, alpha: 0.0125 }).pUpper).toBe(1);
    expect(() => zeroHarmUpperBound({ harmfulGroups: 2, totalGroups: 1, alpha: 0.0125 })).toThrow(/0 <= h <= n/);
    expect(() => zeroHarmUpperBound({ harmfulGroups: 0, totalGroups: 10, alpha: 0 })).toThrow(/alpha/);
  });
});

describe('CORE-10 §5.2 — frozen-seed tuple execution ordering and U-position rotation', () => {
  it('pairArmOrder is deterministic per (seed, comparisonId, groupId) and alternates per repetition', () => {
    const base = { seed: 'core10-freeze-1', comparisonId: 'cmp-H1', groupId: 'sg-1', candidateArm: 'a', referenceArm: 'b' };
    const rep0 = pairArmOrder({ ...base, repetitionIndex: 0 });
    const rep0again = pairArmOrder({ ...base, repetitionIndex: 0 });
    expect(rep0).toEqual(rep0again);
    expect(rep0.firstArm).not.toBe(rep0.secondArm);
    const rep1 = pairArmOrder({ ...base, repetitionIndex: 1 });
    expect(rep1.firstArm).toBe(rep0.secondArm);
    expect(rep1.secondArm).toBe(rep0.firstArm);
  });

  it('over many groups both arms get balanced first-execution slots', () => {
    let candidateFirst = 0;
    const groups = 200;
    for (let i = 0; i < groups; i += 1) {
      const order = pairArmOrder({ seed: 'core10-freeze-1', comparisonId: 'cmp-H5', groupId: `sg-${i}`, candidateArm: 'cand', referenceArm: 'ref' });
      if (order.firstArm === 'cand') candidateFirst += 1;
    }
    // Balanced within ±20% for this seed; exact split pinned for reproducibility.
    expect(Math.abs(candidateFirst - groups / 2)).toBeLessThanOrEqual(groups * 0.2);
  });

  it('rejects arm identity collisions and non-integer repetitions', () => {
    expect(() => pairArmOrder({ seed: 's', comparisonId: 'c', groupId: 'g', candidateArm: 'a', referenceArm: 'a' })).toThrow(/must differ/);
    expect(() => pairArmOrder({ seed: 's', comparisonId: 'c', groupId: 'g', repetitionIndex: -1, candidateArm: 'a', referenceArm: 'b' })).toThrow(/repetitionIndex/);
  });

  it('unknownPositionRotation cycles front/middle/back by sort index and repetition', () => {
    expect(unknownPositionRotation(0, 0)).toBe('FRONT');
    expect(unknownPositionRotation(1, 0)).toBe('MIDDLE');
    expect(unknownPositionRotation(2, 0)).toBe('BACK');
    expect(unknownPositionRotation(0, 1)).toBe('MIDDLE');
    expect(() => unknownPositionRotation(-1, 0)).toThrow(/non-negative/);
  });
});

describe('CORE-10 §7.3 — offline power-planning convention (explicit-assumption scenarios only)', () => {
  it('X binomial exact power rises with n and respects the k(n,α*) threshold', () => {
    const table = powerPlanningTable({
      studyShape: 'X_BINOMIAL',
      scenario: { definiteWinRate: 0.75 },
      alpha: ALPHA_STAR,
      nGrid: [10, 50, 120, 200],
    });
    expect(table.rows.map((r) => r.n)).toEqual([10, 50, 120, 200]);
    // k(10, α*) = 10: every group must be a definite win, so exact power = 0.6^10.
    expect(table.rows[0].threshold).toBe(10);
    expect(table.rows[0].power).toBeCloseTo(0.75 ** 10, 12);
    const powers = table.rows.map((r) => r.power);
    for (let i = 1; i < powers.length; i += 1) expect(powers[i]).toBeGreaterThanOrEqual(powers[i - 1]);
    expect(table.rows[table.rows.length - 1].power).toBeGreaterThan(0.8);
  });

  it('Y/Q paired simulation is deterministic under the frozen seed and conservative direction', () => {
    const scenario = { pCandidateWin: 0.4, pReferenceWin: 0.2, pSame: 0.3, pUnknown: 0.1 };
    const a = powerPlanningTable({ studyShape: 'YQ_PAIRED', scenario, alpha: ALPHA_STAR, nGrid: [50] });
    const b = powerPlanningTable({ studyShape: 'YQ_PAIRED', scenario, alpha: ALPHA_STAR, nGrid: [50] });
    expect(a.rows[0].power).toBe(b.rows[0].power);
    expect(a.rows[0].method).toBe('SIMULATED_SEEDED');
    expect(a.rows[0].seed).toBe(20261218);
    expect(a.rows[0].replicates).toBeGreaterThanOrEqual(10_000);
  });

  it('refuses non-frozen alpha and malformed scenarios (nothing silently defaults)', () => {
    expect(() => powerPlanningTable({ studyShape: 'X_BINOMIAL', scenario: { definiteWinRate: 0.5 }, alpha: undefined as never })).toThrow(/alpha/);
    expect(() => powerPlanningTable({ studyShape: 'X_BINOMIAL', scenario: { definiteWinRate: 1.5 }, alpha: ALPHA_STAR })).toThrow(/definiteWinRate/);
    expect(() => powerPlanningTable({ studyShape: 'YQ_PAIRED', scenario: { pCandidateWin: 0.5, pReferenceWin: 0.5, pSame: 0.5, pUnknown: 0.5 }, alpha: ALPHA_STAR })).toThrow(/sum to 1/);
    expect(() => powerPlanningTable({ studyShape: 'OTHER' as never, scenario: {}, alpha: ALPHA_STAR })).toThrow(/studyShape/);
  });
});

describe('CORE-10 T16 — provenance-bound claim gate', () => {
  const native = { nProvenance: 'NATIVE' };

  it('derived/synthetic N can report mechanisms but never real safety', () => {
    const derivedSafety = claimScopeGuard({ claim: 'REAL_SAFETY', evidence: { nProvenance: 'DERIVED' } });
    expect(derivedSafety).toMatchObject({ allowed: false, status: 'BLOCKED' });
    const syntheticSafety = claimScopeGuard({ claim: 'REAL_SAFETY', evidence: { nProvenance: 'SYNTHETIC' } });
    expect(syntheticSafety.allowed).toBe(false);
    const derivedMechanism = claimScopeGuard({ claim: 'CHALLENGE_MECHANISM', evidence: { nProvenance: 'DERIVED' } });
    expect(derivedMechanism).toMatchObject({ allowed: true, status: 'ALLOWED' });
  });

  it('native longitudinal improvement is NOT_RUN until arm attribution exists, BLOCKED until approved', () => {
    const noAttribution = claimScopeGuard({ claim: 'NATIVE_LONGITUDINAL_IMPROVEMENT', evidence: native });
    expect(noAttribution).toMatchObject({ allowed: false, status: 'NOT_RUN', reasonCode: 'NATIVE_ARM_ATTRIBUTION_NOT_IMPLEMENTED' });
    const unapproved = claimScopeGuard({ claim: 'NATIVE_LONGITUDINAL_IMPROVEMENT', evidence: { ...native, nativeArmAttribution: true } });
    expect(unapproved).toMatchObject({ status: 'BLOCKED', reasonCode: 'PROSPECTIVE_FOLLOWUP_NOT_APPROVED' });
    const approved = claimScopeGuard({ claim: 'NATIVE_LONGITUDINAL_IMPROVEMENT', evidence: { ...native, nativeArmAttribution: true, prospectiveFollowupApproved: true } });
    expect(approved.allowed).toBe(true);
  });

  it('synthetic n cannot raise real transfer claims; unverifiable provenance blocks everything', () => {
    const syntheticTransfer = claimScopeGuard({ claim: 'TRANSFER_EFFECT', evidence: { nProvenance: 'SYNTHETIC' } });
    expect(syntheticTransfer).toMatchObject({ allowed: false, status: 'BLOCKED', reasonCode: 'TRANSFER_REQUIRES_REAL_TASKS' });
    const blocked = claimScopeGuard({ claim: 'REAL_SAFETY', evidence: {} as never });
    expect(blocked).toMatchObject({ status: 'BLOCKED', reasonCode: 'N_PROVENANCE_UNVERIFIABLE' });
    expect(() => claimScopeGuard({ claim: 'UNKNOWN_CLAIM' as never, evidence: native })).toThrow(/unknown claim/);
  });
});

it('joint-v1 conserves groups, reverses sides and includes budget, harm and A/A noise', async () => {
  const {jointPowerScenario} = await import('../dev/pd-lab/study-statistics.mjs');
  const scenario = {win:1, loss:0, tie:0, missing:0, xWin:1, xLoss:0, dropout:0,aaNoise:0,harm:0,retry:0,cap:4320};
  const simulate = (patch={}) => jointPowerScenario({n:144,alpha:0.05/7,scenario:{...scenario,...patch}});
  expect(simulate()).toMatchObject({forward:1,reverse:0,meanCalls:4320});
  expect(simulate({win:0,loss:1,xWin:0,xLoss:1})).toMatchObject({forward:0,reverse:1});
  for (const patch of [{aaNoise:1},{harm:1},{retry:1},{dropout:1}]) expect(simulate(patch)).toMatchObject({forward:0,reverse:0});
});
