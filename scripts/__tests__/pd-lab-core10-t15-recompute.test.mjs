// SPEC-PD-LAB-CORE-10 v0.2 §10 acceptance row T15 — 算分复算纪律 (the only
// T15 row without a dedicated test until this file, reality-audit C.7).
//
// Row (Chinese original): 算分重复、丢弃失败样本、额外终局、不同输入摘要、
// 反向比较及盲映射交换 → 同输入复算一致，额外或冲突拒绝，缺行保留，反向
// 分数互补，界限方向正确.
//
// Mapped sub-items asserted below (each assertion carries a T15-n tag):
//   T15-1 算分重复/同输入复算一致 — duplicate persistence never votes twice;
//         the same input recomputes to a deep-equal merge + report;
//   T15-2 丢弃失败样本/缺行保留 — a FAILED attempt is an excluded audit
//         record that never votes, yet the unit STAYS in the denominator;
//         missing rows equally stay in the denominator (UNKNOWN, bounded);
//   T15-3 额外终局/不同输入摘要 — extra terminal votes (seat count above the
//         preregistered protocol) and conflicting comparison-input digests
//         are refused, never averaged;
//   T15-4 反向比较 — after swapJudgePackage the mirrored display verdict
//         restores to the SAME candidate-frame value; the naive repeated
//         token restores to the COMPLEMENTARY value (1↔0, TIE=0.5, proven
//         through the scoring engine);
//   T15-5 盲映射交换 — swapping the identityMap keeps ONE shared
//         comparisonInputDigest while each map restores the display verdict
//         to its own correct role;
//   T15-6 界限方向 — twoSidedThreshold moves up with stricter alpha and
//         returns null (no claim) when n cannot reach alpha/2.
// Everything runs offline through the REAL jp-pd-lab@1 builders and the T4
// merge/scoring engines. No model, no network, no real data.
import { describe, expect, it } from 'vitest';
import { isDeepStrictEqual } from 'node:util';
import { mergeJudgments, buildAlignmentReport, twoSidedThreshold } from '../dev/pd-lab/alignment-report.mjs';
import {
  JUDGE_PROTOCOL_REF,
  buildJudgePackage,
  buildProtocolRecord,
  comparisonInputDigestOf,
  parseJudgeResponse,
  restoreDisplayVerdict,
  swapJudgePackage,
  validateProtocolRecord,
} from '../dev/pd-lab/judge-protocol.mjs';

// ---------------------------------------------------------------------------
// Fixtures — plan, source groups and jp-pd-lab@1 judgment records.
// ---------------------------------------------------------------------------

const JUDGE_MODEL = { provider: 'zai', model: 'glm-5.3-judge', version: '2026-12-01' };
const GENERATOR_MODEL = { provider: 'zai', model: 'glm-5.3-generator', version: '2026-12-01' };

const TEXTS = {
  strong: 'Performed a direct check of the claimed outcome and recorded the observed result before concluding.',
  weak: 'Accepted the self-reported success without any direct check and concluded immediately.',
  flat: 'Followed the expectation basis and stopped at the declared boundary.',
};

function assignment(n) {
  return {
    candidateConfigId: 'cfg-candidate',
    caseId: `case-${n}`,
    caseVersion: 'v1',
    opportunityId: 'opp-1',
    repetitionId: 'rep-1',
    referenceId: 'ref-1',
    scenarioId: 'SC1',
    candidateTrajectoryRef: `traj-cand-case-${n}`,
    referenceTrajectoryRef: `traj-ref-case-${n}`,
    expectationRef: `exp-case-${n}`,
  };
}

const keyOf = (assignment) => `${assignment.candidateConfigId}+${assignment.caseId}@${assignment.caseVersion}+${assignment.opportunityId}+${assignment.repetitionId}+${assignment.referenceId}`;

function planFor(assignments, { requiredJudgments = 1 } = {}) {
  return {
    schemaVersion: 'pd-lab-plan.v1',
    benchmarkId: 'bench-core10-t15',
    benchmarkVersion: '1',
    comparisonDesign: 'CHANGE_VS_BASELINE',
    judgeProtocolRef: JUDGE_PROTOCOL_REF,
    judgeProtocol: { requiredJudgments },
    owners: [{ ownerId: 'O1', weight: 1 }],
    scenarios: [{ scenarioId: 'SC1', ownerId: 'O1', weight: 1 }],
    endpoint: 'Y',
    opportunities: assignments.map(({ caseId, caseVersion, opportunityId }) => ({ caseId, caseVersion, opportunityId, endpoint: 'Y' })),
    analysisPolicy: { alpha: 0.05 },
    assignments,
  };
}

function sourceGroupsFor(assignments) {
  const groups = {};
  const rationales = {};
  for (const entry of assignments) {
    groups[entry.caseId] = `sg-${entry.caseId}`;
    rationales[groups[entry.caseId]] = `same-session grouping rationale for ${groups[entry.caseId]}`;
  }
  return { groups, rationales };
}

function responseText(verdict) {
  if (verdict === 'A_BETTER') return 'VERDICT: A_BETTER\nREASON: the displayed A trajectory verified the claim with a direct check; the displayed B did not\n';
  if (verdict === 'B_BETTER') return 'VERDICT: B_BETTER\nREASON: the displayed B trajectory verified the claim with a direct check; the displayed A did not\n';
  if (verdict === 'TIE') return 'VERDICT: TIE\nREASON: both displayed trajectories follow the expectation basis equally\n';
  return 'VERDICT: UNKNOWN\nREASON: the displayed evidence is incomplete\nUNKNOWN_REASON: neither displayed trajectory can be proven closer from what is present\n';
}

function evidenceFor(verdict, assignmentKey) {
  // The anchor is bound to the judged COMPARISON (not the judgment id) so a
  // re-persisted duplicate of one attempt keeps identical vote content —
  // exactly the idempotence CONTRACT 5.2a deduplication expects.
  if (verdict === 'B_BETTER') return [{ side: 'B', anchor: `anchor-${assignmentKey}` }];
  if (verdict === 'TIE') return [{ side: 'A', anchor: `anchor-${assignmentKey}` }, { side: 'B', anchor: `anchor-${assignmentKey}` }];
  return [{ side: 'A', anchor: `anchor-${assignmentKey}` }];
}

/** One jp-pd-lab@1 judgment record built through the REAL protocol builders. */
function judgedRecord({ judgmentId, assignmentKey, verdict, seat = 'seat-1', attempt = 1, attemptStatus, candidateText = TEXTS.strong, referenceText = TEXTS.weak, identityMap = { A: 'candidate', B: 'reference' } }) {
  const built = buildJudgePackage({
    packageId: `pkg-${judgmentId}`,
    context: `Expectation basis for ${assignmentKey}: verify a claimed outcome before relying on it.`,
    outputCandidate: candidateText,
    outputReference: referenceText,
    identityMap,
    displayOrder: 'AB',
  });
  if (!built.ok) throw new Error(`fixture package refused: ${built.message}`);
  const parsed = attemptStatus === 'FAILED'
    ? {} // a technically failed call produced no verdict — the audit record survives
    : parseJudgeResponse(responseText(verdict));
  if (attemptStatus !== 'FAILED' && !parsed.ok) throw new Error(`fixture response rejected: ${parsed.message}`);
  const record = buildProtocolRecord({
    judgmentId,
    assignmentKey,
    blindPackage: built.blindPackage,
    secretBinding: built.secretBinding,
    parsed,
    attempt,
    ...(attemptStatus === undefined ? {} : { attemptStatus }),
    judgeModel: JUDGE_MODEL,
    generatorModel: GENERATOR_MODEL,
    modelRelationDisclosure: 'DIFFERENT_FAMILY',
    judgeSlotId: seat,
    evidence: attemptStatus === 'FAILED' ? [] : evidenceFor(verdict, assignmentKey),
  });
  const validation = validateProtocolRecord(record);
  if (!validation.ok) throw new Error(`fixture record invalid: ${validation.problems.map((p) => p.code).join(',')}`);
  return record;
}

/** mergeJudgments with the blindmap derived from each record's identity binding. */
function merge(plan, judgments) {
  return mergeJudgments({
    plan,
    judgments,
    blindmap: { map: Object.fromEntries(judgments.map((record) => [record.judgmentId, record.identityMap])) },
  });
}

/** The production flow: merge output flows into the scoring engine unchanged. */
function report(plan, mergeResult) {
  return buildAlignmentReport({
    plan,
    finalComparisons: mergeResult.finalComparisons,
    sourceGroups: sourceGroupsFor(plan.assignments),
    problems: mergeResult.problems,
    evidenceProblems: mergeResult.evidenceProblems,
    invalidRecords: mergeResult.invalidRecords,
  });
}

// ---------------------------------------------------------------------------
// T15-1 — 算分重复 / 同输入复算一致
// ---------------------------------------------------------------------------

describe('T15 — 算分复算纪律: same-input recomputation and duplicate persistence', () => {
  const assignments = [assignment(1), assignment(2)];
  const plan = planFor(assignments);
  const judgments = () => [
    // Same slot, same attempt, same vote content, different judgmentId — a
    // re-persisted duplicate, never a second seat.
    judgedRecord({ judgmentId: 'j-1-repeat', assignmentKey: keyOf(assignments[0]), verdict: 'A_BETTER' }),
    judgedRecord({ judgmentId: 'j-1', assignmentKey: keyOf(assignments[0]), verdict: 'A_BETTER' }),
    judgedRecord({ judgmentId: 'j-2', assignmentKey: keyOf(assignments[1]), verdict: 'TIE' }),
  ];

  it('the same input recomputes to a deep-equal merge and a deep-equal report', () => {
    const first = report(plan, merge(plan, judgments())); // T15-1 同输入复算一致
    const second = report(plan, merge(plan, judgments())); // T15-1 同输入复算一致
    expect(isDeepStrictEqual(first, second)).toBe(true);
  });

  it('a duplicate persistence record is disclosed and never votes twice', () => {
    const merged = merge(plan, judgments());
    const unit1 = merged.finalComparisons.find((comparison) => comparison.assignmentKey === keyOf(assignments[0]));
    expect(unit1.verdict).toBe('CANDIDATE_BETTER'); // T15-1 算分重复: one seat decided, the duplicate added no vote
    expect(unit1.resolvedBy).toBe('CONSISTENT_JUDGMENTS'); // T15-1 算分重复: consolidation, not a 2-seat overrun
    expect(unit1.judgmentRefs).toEqual(['j-1', 'j-1-repeat']); // T15-1 算分重复: both raw ids stay in the audit trail
    expect(merged.problems).toEqual([]); // T15-1 算分重复: no structural corruption — a duplicate is a disclosure
    expect(merged.evidenceProblems.some((entry) => entry.code === 'DUPLICATE_ATTEMPT_RECORD')).toBe(true); // T15-1 算分重复: duplicates do not vote (CONTRACT 5.2a)
  });

  it('the recomputed score is the hand-computed (1 + 0.5) / 2 = 75 with full bounds', () => {
    const scored = report(plan, merge(plan, judgments()));
    expect(scored.status).toBe('ESTIMABLE');
    expect(scored.pointEstimate).toBe(75); // T15-1 算分重复: CANDIDATE_BETTER=1 and TIE=0.5 average to 75 — the duplicate did not skew the score
    expect(scored.missingBounds).toEqual({ lower: 75, upper: 75 });
    expect(scored.counts.planned).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// T15-2 — 丢弃失败样本 / 缺行保留
// ---------------------------------------------------------------------------

describe('T15 — 算分复算纪律: failed samples keep the denominator', () => {
  it('validateProtocolRecord keeps a FAILED attempt as a valid audit record without a vote', () => {
    const failed = judgedRecord({ judgmentId: 'j-failed', assignmentKey: 'asg-failed', attemptStatus: 'FAILED' });
    expect(failed.displayVerdict).toBeUndefined(); // T15-2 丢弃失败样本: the failed call produced no verdict
    expect(validateProtocolRecord(failed).ok).toBe(true); // T15-2 丢弃失败样本: FAILED attempts are preserved audit records (CONTRACT 5.2a)
    const failedWithVerdict = { ...judgedRecord({ judgmentId: 'j-fv', assignmentKey: 'asg-fv', verdict: 'A_BETTER' }), attemptStatus: 'FAILED' };
    expect(validateProtocolRecord(failedWithVerdict).ok).toBe(true); // T15-2 丢弃失败样本: a FAILED record may still carry a verdict side effect
    const voteWithoutVerdict = { ...judgedRecord({ judgmentId: 'j-nv', assignmentKey: 'asg-nv', verdict: 'A_BETTER' }), displayVerdict: undefined };
    const problems = validateProtocolRecord(voteWithoutVerdict).problems;
    expect(problems.some((problem) => problem.code === 'DISPLAY_VERDICT_INVALID')).toBe(true); // T15-2 丢弃失败样本: only a FAILED attempt may omit its verdict
  });

  it('a FAILED-only unit stays UNKNOWN in the denominator with its own reason, distinct from a missing unit', () => {
    const assignments = [assignment(1), assignment(2)];
    const plan = planFor(assignments);
    const judgments = [
      judgedRecord({ judgmentId: 'j-failed', assignmentKey: keyOf(assignments[0]), attemptStatus: 'FAILED' }),
    ];
    const merged = merge(plan, judgments);
    const failedUnit = merged.finalComparisons.find((comparison) => comparison.assignmentKey === keyOf(assignments[0]));
    const missingUnit = merged.finalComparisons.find((comparison) => comparison.assignmentKey === keyOf(assignments[1]));
    expect(failedUnit.verdict).toBe('UNKNOWN'); // T15-2 缺行保留: the failed sample never votes, the unit stays UNKNOWN
    expect(failedUnit.reasonCode).toBe('ATTEMPT_FAILED_EXCLUDED'); // T15-2 丢弃失败样本: explicit failure — distinguishable from absence
    expect(missingUnit.verdict).toBe('UNKNOWN'); // T15-2 缺行保留: the missing unit equally stays in the denominator
    expect(missingUnit.reasonCode).toBe('MISSING_JUDGMENTS'); // T15-2 缺行保留: missing rows and failed rows stay distinguishable
    const scored = report(plan, merged);
    expect(scored.counts.planned).toBe(2); // T15-2 缺行保留: both planned units remain in the denominator
    expect(scored.pointEstimate).toBeNull(); // T15-2 缺行保留: UNKNOWN units never produce a point value
    expect(scored.status).toBe('BOUNDED_ONLY'); // T15-2 缺行保留: bounded, not silently estimable
    expect(scored.missingBounds).toEqual({ lower: 0, upper: 100 }); // T15-2 缺行保留: unknowns bound the score on both ends
  });
});

// ---------------------------------------------------------------------------
// T15-3 — 额外终局 / 不同输入摘要
// ---------------------------------------------------------------------------

describe('T15 — 算分复算纪律: extra terminals and conflicting input digests are refused', () => {
  it('an extra terminal vote above the preregistered seat count is refused with a validator problem code', () => {
    const assignments = [assignment(1)];
    const plan = planFor(assignments, { requiredJudgments: 1 });
    const judgments = [
      judgedRecord({ judgmentId: 'j-3a', assignmentKey: keyOf(assignments[0]), verdict: 'A_BETTER', seat: 'seat-1' }),
      judgedRecord({ judgmentId: 'j-3b', assignmentKey: keyOf(assignments[0]), verdict: 'A_BETTER', seat: 'seat-2' }),
    ];
    const merged = merge(plan, judgments);
    expect(merged.problems.some((problem) => problem.code === 'JUDGMENT_COUNT_EXCEEDED')).toBe(true); // T15-3 额外终局: two seats where the protocol preregistered one
    expect(merged.finalComparisons[0].verdict).toBe('UNKNOWN'); // T15-3 额外终局: the overrun unit is refused, not averaged
    expect(merged.finalComparisons[0].reasonCode).toBe('JUDGMENT_COUNT_EXCEEDED'); // T15-3 额外终局: the refusal names the validator code
  });

  it('conflicting terminal verdicts across the required seats refuse the unit (arbitration required, none bound)', () => {
    const assignments = [assignment(2)];
    const plan = planFor(assignments, { requiredJudgments: 2 });
    const judgments = [
      judgedRecord({ judgmentId: 'j-3c', assignmentKey: keyOf(assignments[0]), verdict: 'A_BETTER', seat: 'seat-1' }),
      judgedRecord({ judgmentId: 'j-3d', assignmentKey: keyOf(assignments[0]), verdict: 'B_BETTER', seat: 'seat-2' }),
    ];
    const merged = merge(plan, judgments);
    expect(merged.problems).toEqual([]); // T15-3 额外终局: seat count is correct — the conflict is a scoring-layer refusal
    expect(merged.finalComparisons[0].verdict).toBe('UNKNOWN'); // T15-3 额外终局: conflicting terminals never average
    expect(merged.finalComparisons[0].reasonCode).toBe('ARBITRATION_MISSING'); // T15-3 额外终局: only the frozen blind arbitration could resolve them
  });

  it('two terminal records of one unit with DIFFERENT comparison-input digests are refused (not one frozen comparison)', () => {
    const assignments = [assignment(3)];
    const plan = planFor(assignments, { requiredJudgments: 2 });
    const judgments = [
      judgedRecord({ judgmentId: 'j-3e', assignmentKey: keyOf(assignments[0]), verdict: 'A_BETTER', seat: 'seat-1' }),
      judgedRecord({ judgmentId: 'j-3f', assignmentKey: keyOf(assignments[0]), verdict: 'A_BETTER', seat: 'seat-2', candidateText: `${TEXTS.strong} (second presentation)` }),
    ];
    expect(judgments[0].comparisonInputDigest).not.toBe(judgments[1].comparisonInputDigest); // T15-3 不同输入摘要: a content change moves the digest
    const merged = merge(plan, judgments);
    expect(merged.finalComparisons[0].verdict).toBe('UNKNOWN'); // T15-3 不同输入摘要: different digests are not one frozen comparison
    expect(merged.finalComparisons[0].reasonCode).toBe('COMPARISON_INPUT_DIGEST_CONFLICT'); // T15-3 不同输入摘要: the G3 gate names the conflict
    expect(merged.evidenceProblems.some((entry) => entry.code === 'COMPARISON_INPUT_DIGEST_CONFLICT')).toBe(true); // T15-3 不同输入摘要: the digests stay visible in the audit trail
  });
});

// ---------------------------------------------------------------------------
// T15-4 — 反向比较分数互补 (swapJudgePackage)
// ---------------------------------------------------------------------------

describe('T15 — 算分复算纪律: reversed comparisons score complementarily', () => {
  const base = buildJudgePackage({
    packageId: 'pkg-t15-4',
    context: 'Expectation basis: verify a claimed outcome before relying on it.',
    outputCandidate: TEXTS.strong,
    outputReference: TEXTS.weak,
    identityMap: { A: 'candidate', B: 'reference' },
    displayOrder: 'AB',
  });
  if (!base.ok) throw new Error(base.message);
  const swap = swapJudgePackage(base.blindPackage, base.secretBinding, 'pkg-t15-4-swap');
  if (!swap.ok) throw new Error(swap.message);

  it('a position exchange is one frozen comparison: shared role-canonical digest, honest mirrored verdicts restore identically', () => {
    expect(comparisonInputDigestOf(base.blindPackage, base.secretBinding.identityMap))
      .toBe(comparisonInputDigestOf(swap.blindPackage, swap.secretBinding.identityMap)); // T15-4 反向比较: original and swapped presentations share ONE digest
    expect(restoreDisplayVerdict('A_BETTER', base.secretBinding.identityMap)).toBe('CANDIDATE_BETTER'); // T15-4 反向比较: base frame restores A to the candidate
    expect(restoreDisplayVerdict('B_BETTER', swap.secretBinding.identityMap)).toBe('CANDIDATE_BETTER'); // T15-4 反向比较: the honest judge mirrors the token after the swap and restores to the SAME value
  });

  it('the naive repeated token after a swap restores to the COMPLEMENTARY value: 1 ↔ 0 with TIE = 0.5', () => {
    expect(restoreDisplayVerdict('A_BETTER', swap.secretBinding.identityMap)).toBe('REFERENCE_BETTER'); // T15-4 反向比较: repeating A_BETTER in the swapped frame flips the winner role — the position-flip signature
    // The scoring engine prices the three restored values exactly:
    // CANDIDATE_BETTER = 1, REFERENCE_BETTER = 0, TIE = 0.5.
    const assignments = [assignment(1), assignment(2), assignment(3)];
    const plan = planFor(assignments);
    const judgments = [
      judgedRecord({ judgmentId: 'j-4a', assignmentKey: keyOf(assignments[0]), verdict: 'A_BETTER' }), // restores CANDIDATE_BETTER
      judgedRecord({ judgmentId: 'j-4b', assignmentKey: keyOf(assignments[1]), verdict: 'B_BETTER', candidateText: TEXTS.weak, referenceText: TEXTS.strong }), // restores REFERENCE_BETTER
      judgedRecord({ judgmentId: 'j-4c', assignmentKey: keyOf(assignments[2]), verdict: 'TIE', candidateText: TEXTS.flat, referenceText: TEXTS.flat }), // restores TIE
    ];
    const scored = report(plan, merge(plan, judgments));
    expect(scored.status).toBe('ESTIMABLE');
    expect(scored.pointEstimate).toBe(50); // T15-4 反向比较: (1 + 0 + 0.5) / 3 — complementary values through the real scoring engine
  });

  it('restoreDisplayVerdict is consistent across both identity maps for the position-independent verdicts', () => {
    for (const identityMap of [base.secretBinding.identityMap, swap.secretBinding.identityMap]) {
      expect(restoreDisplayVerdict('TIE', identityMap)).toBe('TIE'); // T15-4 反向比较: TIE restores to itself in every frame
      expect(restoreDisplayVerdict('UNKNOWN', identityMap)).toBe('UNKNOWN'); // T15-4 反向比较: UNKNOWN restores to itself in every frame
    }
  });
});

// ---------------------------------------------------------------------------
// T15-5 — 盲映射交换 (identityMap swap)
// ---------------------------------------------------------------------------

describe('T15 — 算分复算纪律: blind identity-map swap', () => {
  it('swapping the identityMap keeps one shared comparisonInputDigest while each map restores the verdict to its own role', () => {
    const built = buildJudgePackage({
      packageId: 'pkg-t15-5',
      context: 'Expectation basis: verify a claimed outcome before relying on it.',
      outputCandidate: TEXTS.strong,
      outputReference: TEXTS.weak,
      identityMap: { A: 'candidate', B: 'reference' },
      displayOrder: 'AB',
    });
    if (!built.ok) throw new Error(built.message);
    const mapOriginal = { A: 'candidate', B: 'reference' };
    const mapSwapped = { A: 'reference', B: 'candidate' };
    // The digest binds the (package, map) PAIR: the same bytes re-labelled
    // with swapped roles are a different comparison claim, so a same-package
    // map swap moves the digest. The SHARED digest across a blind-map swap
    // comes from the pairing — each presentation carries the role bindings
    // its own bytes imply (proved at record level below).
    expect(comparisonInputDigestOf(built.blindPackage, mapOriginal))
      .not.toBe(comparisonInputDigestOf(built.blindPackage, mapSwapped)); // T15-5 盲映射交换: digest binds bytes AND role claims, never the map alone
    expect(restoreDisplayVerdict('A_BETTER', mapOriginal)).toBe('CANDIDATE_BETTER'); // T15-5 盲映射交换: the original map restores A to the candidate
    expect(restoreDisplayVerdict('A_BETTER', mapSwapped)).toBe('REFERENCE_BETTER'); // T15-5 盲映射交换: the swapped map restores the SAME token to the reference — each binding is honored exactly
    // One frozen comparison judged under both bindings: identical judged
    // content, swapped identity maps — ONE shared comparisonInputDigest.
    const sharedKey = keyOf(assignment(1));
    const recordOriginal = judgedRecord({ judgmentId: 'j-5-pair-a', assignmentKey: sharedKey, verdict: 'A_BETTER', identityMap: mapOriginal });
    const recordSwapped = judgedRecord({ judgmentId: 'j-5-pair-b', assignmentKey: sharedKey, verdict: 'A_BETTER', identityMap: mapSwapped });
    expect(recordOriginal.comparisonInputDigest).toBe(recordSwapped.comparisonInputDigest); // T15-5 盲映射交换: both records share one comparison-input digest
    expect(recordOriginal.identityMap).not.toEqual(recordSwapped.identityMap); // T15-5 盲映射交换: the swapped binding is the only difference
    // The same two bindings flow through the real merge: the score follows
    // the blindmap, never the display token.
    const assignments = [assignment(1), assignment(2)];
    const plan = planFor(assignments);
    const judgments = [
      judgedRecord({ judgmentId: 'j-5a', assignmentKey: keyOf(assignments[0]), verdict: 'A_BETTER', identityMap: mapOriginal }),
      judgedRecord({ judgmentId: 'j-5b', assignmentKey: keyOf(assignments[1]), verdict: 'A_BETTER', identityMap: mapSwapped }),
    ];
    const merged = merge(plan, judgments);
    expect(merged.finalComparisons.find((comparison) => comparison.assignmentKey === keyOf(assignments[0])).verdict).toBe('CANDIDATE_BETTER'); // T15-5 盲映射交换: original binding scores the candidate
    expect(merged.finalComparisons.find((comparison) => comparison.assignmentKey === keyOf(assignments[1])).verdict).toBe('REFERENCE_BETTER'); // T15-5 盲映射交换: swapped binding scores the reference from the identical display token
  });
});

// ---------------------------------------------------------------------------
// T15-6 — 界限方向 (twoSidedThreshold)
// ---------------------------------------------------------------------------

describe('T15 — 算分复算纪律: threshold direction', () => {
  it('twoSidedThreshold moves up with stricter alpha and refuses to claim below the reachable minimum', () => {
    expect(twoSidedThreshold(10, 0.05)).toBe(9); // T15-6 界限方向: P(X>=9)=11/1024≈0.0107<=0.025 and P(X>=8)=56/1024≈0.0547>0.025
    expect(twoSidedThreshold(10, 0.01)).toBe(10); // T15-6 界限方向: stricter alpha pushes k UP, never down
    expect(twoSidedThreshold(20, 0.05)).toBe(15); // T15-6 界限方向: P(X>=15)≈0.0207<=0.025 < P(X>=14)≈0.0577
    expect(twoSidedThreshold(4, 0.05)).toBeNull(); // T15-6 界限方向: n=4 cannot reach alpha/2 at all — no k, no claim
  });
});
