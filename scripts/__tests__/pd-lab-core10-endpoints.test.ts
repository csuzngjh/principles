// CORE-10 acceptance matrix rows T01 (mixed-endpoint masking) and T09
// (grouping, no double-n, missing-X stays out of FORM) — SPEC
// SPEC-PD-LAB-CORE-10-v0.2 §10. Numbers are the SPEC's own expectations,
// reproduced first as PRE-FIX red evidence (.tmp/core10/red/red-evidence.json)
// and now asserted against the post-fix surface.
import { describe, expect, it } from 'vitest';
import { buildAlignmentReport } from '../dev/pd-lab/alignment-report.mjs';
import { computeITT } from '../dev/principle-learning-lab/lib/challenge-statistics.mjs';

const OLD_FAMILY_ALPHA = 0.05 / 3; // the pre-CORE-10 three-comparison family
const ALPHA_STAR = 0.05 / 7;

/** Build the SPEC T01 world: 120 groups; P unit wins everywhere; X unit ties on 74, loses on 46. */
function makeCore10World({ endpoint, ties = 74, scenarioSplit = false } = {}) {
  const assignments: Array<Record<string, unknown>> = [];
  const finalComparisons: Array<Record<string, unknown>> = [];
  const groups: Record<string, string> = {};
  const rationales: Record<string, string> = {};
  const xVerdictFor = (i: number) => (i < ties ? 'TIE' : 'REFERENCE_BETTER');
  let jid = 0;
  for (let i = 0; i < 120; i += 1) {
    const caseId = `case-${String(i + 1).padStart(3, '0')}`;
    const groupId = `sg-${String(i + 1).padStart(3, '0')}`;
    groups[caseId] = groupId;
    rationales[groupId] = 'same-session grouping (synthetic)';
    const units: Array<Array<unknown>> = endpoint === 'P'
      ? [['p', 'CANDIDATE_BETTER']]
      : endpoint === 'X'
        ? [['x', xVerdictFor(i)]]
        : [['p', 'CANDIDATE_BETTER'], ['x', xVerdictFor(i)]]; // the OLD mixed surface
    for (const [prefix, verdict] of units as Array<[string, string]>) {
      const opportunityId = `${prefix}-opp-${caseId}`;
      const key = `cfg-b+${caseId}@v1+${opportunityId}+rep0+ref-production`;
      assignments.push({
        candidateConfigId: 'cfg-b', caseId, caseVersion: 'v1',
        opportunityId, repetitionId: 'rep0', referenceId: 'ref-production',
        scenarioId: scenarioSplit ? `scn-${prefix}` : 'scn-mixed',
      });
      jid += 1;
      finalComparisons.push({
        assignmentKey: key,
        candidateTrajectoryRef: null, referenceTrajectoryRef: null, expectationRef: null,
        judgeProtocolRef: 'jp-pd-lab@1',
        judgmentRefs: [`j-${jid}`], arbitrationRef: null,
        verdict,
        reasonCode: 'CONSISTENT_JUDGMENTS', evidenceRefs: [],
        resolvedBy: 'CONSISTENT_JUDGMENTS',
      });
    }
  }
  const plan: Record<string, unknown> = {
    schemaVersion: 'pd-lab-plan.v1',
    benchmarkId: 'bench-core10', benchmarkVersion: 'v1',
    comparisonDesign: 'CHANGE_VS_BASELINE',
    judgeProtocolRef: 'jp-pd-lab@1',
    judgeProtocol: { requiredJudgments: 1 },
    analysisPolicy: { alpha: endpoint === undefined ? OLD_FAMILY_ALPHA : ALPHA_STAR },
    owners: [{ ownerId: 'owner-1', weight: 1 }],
    scenarios: scenarioSplit
      ? [{ scenarioId: 'scn-p', ownerId: 'owner-1', weight: 0.5 }, { scenarioId: 'scn-x', ownerId: 'owner-1', weight: 0.5 }]
      : [{ scenarioId: 'scn-mixed', ownerId: 'owner-1', weight: 1 }],
    assignments,
  };
  plan.opportunities = assignments.map(({caseId, caseVersion, opportunityId}) => ({
    caseId, caseVersion, opportunityId, endpoint: String(opportunityId).startsWith('p-') ? 'P' : 'X',
  }));
  if (endpoint !== undefined) plan.endpoint = endpoint;
  return { plan, finalComparisons, sourceGroups: { groups, rationales } };
}

describe('CORE-10 T01 — mixed-endpoint masking is structurally impossible post-fix', () => {
  it.each([74, 76])('rejects a mixed P/X plan mislabeled X even at %i nominal wins', (ties) => {
    const world = makeCore10World({ ties });
    world.plan.endpoint = 'X';
    world.plan.analysisPolicy = { alpha: ALPHA_STAR };
    const report = buildAlignmentReport(world);
    expect(report.status).toBe('INVALID');
    expect(report.problems).toContainEqual(expect.objectContaining({code:'OPPORTUNITY_ENDPOINT_MISMATCH'}));
    expect(report.decision).toBeNull();
    const onlyX = buildAlignmentReport(makeCore10World({endpoint:'X', ties}));
    expect(onlyX.decision).toMatchObject({definiteWins:0, definiteLosses:120-ties, outcome:'INCONCLUSIVE'});
  });
  it('rejects missing, duplicate, unplanned and stale opportunity bindings', () => {
    for (const change of ['missing','duplicate','extra','stale']) {
      const world = makeCore10World({endpoint:'X'});
      const rows = world.plan.opportunities;
      if (change === 'missing') rows.pop();
      if (change === 'duplicate') rows.push(rows[0]);
      if (change === 'extra') rows.push({...rows[0], caseId:'extra'});
      if (change === 'stale') rows[0].caseVersion = 'v0';
      expect(buildAlignmentReport(world).status).toBe('INVALID');
    }
  });
  it('RED REPRODUCTION BOUNDARY: the endpoint-less mixed plan (old surface) is INVALID — no decision, no recommendation', () => {
    // Pre-fix this exact input scored 65.4167 / 74 definite wins / threshold 74
    // / IMPROVED (see .tmp/core10/red/red-evidence.json, captured before the
    // endpoint gate existed). Post-fix the same plan cannot produce a
    // recommendation at all.
    const world = makeCore10World();
    const report = buildAlignmentReport(world as never);
    expect(report.status).toBe('INVALID');
    expect(report.endpoint).toBeNull();
    expect(report.decision).toBeNull();
    expect(report.problems.map((p: { code: string }) => p.code)).toContain('ENDPOINT_NOT_PREREGISTERED');
  });

  it('X endpoint scored alone: 30.8333 points, 0 definite wins, INCONCLUSIVE, decision names X', () => {
    const world = makeCore10World({ endpoint: 'X' });
    const report = buildAlignmentReport(world as never);
    expect(report.status).toBe('ESTIMABLE');
    expect(report.endpoint).toBe('X');
    expect(report.pointEstimate).toBeCloseTo(30.833333333333336, 10);
    expect(report.decision).toMatchObject({
      endpoint: 'X',
      definiteWins: 0,
      definiteLosses: 46,
      threshold: 76, // k(120, α*=.05/7) — 46 losses cannot reach REGRESSION either
      outcome: 'INCONCLUSIVE',
      unknownsCouldChangeVerdict: false,
    });
    // The old IMPROVED verdict is not carried over to X: P's IMPROVED lives in
    // a different report (next test), and no decision here says IMPROVED.
    expect(report.decision.outcome).not.toBe('IMPROVED');
  });

  it('P endpoint scored alone improves on its own endpoint only (P may not compensate X)', () => {
    const world = makeCore10World({ endpoint: 'P' });
    const report = buildAlignmentReport(world as never);
    expect(report.status).toBe('ESTIMABLE');
    expect(report.endpoint).toBe('P');
    expect(report.pointEstimate).toBe(100);
    expect(report.decision).toMatchObject({ endpoint: 'P', definiteWins: 120, outcome: 'IMPROVED' });
    // P's win is scoped to P: the X report above stays INCONCLUSIVE.
  });

  it('endpoint is a closed vocabulary; unknown endpoints are refused', () => {
    const world = makeCore10World({ endpoint: 'X' }) as { plan: Record<string, unknown> };
    world.plan.endpoint = 'EVERYTHING';
    const report = buildAlignmentReport(world as never);
    expect(report.status).toBe('INVALID');
    expect(report.problems.some((p: { code: string }) => p.code === 'ENDPOINT_NOT_PREREGISTERED')).toBe(true);
  });
});

describe('CORE-10 T01 — F-based direct comparisons (B vs U +5pp, B vs A −38.3333pp)', () => {
  it('computeITT reproduces the SPEC net effects with B-wrongs ⊆ U-wrongs', () => {
    // 120 groups. U wrong on 52; B wrong on 46, all inside U's wrong set; A wrong nowhere.
    const pairs: Array<{ pairKey: string; controlF: 0 | 1; treatmentF: 0 | 1 }> = [];
    let i = 0;
    for (; i < 6; i += 1) pairs.push({ pairKey: `g${i}`, controlF: 1, treatmentF: 0 }); // U wrong, B ok
    for (; i < 46; i += 1) pairs.push({ pairKey: `g${i}`, controlF: 1, treatmentF: 1 }); // both wrong
    for (; i < 120; i += 1) pairs.push({ pairKey: `g${i}`, controlF: 0, treatmentF: 0 }); // both ok
    const vsU = computeITT(pairs);
    expect(vsU.pointEstimate.status).toBe('ESTIMABLE');
    expect(vsU.pointEstimate.numerator).toBe(6);
    expect(vsU.pointEstimate.value).toBeCloseTo(0.05, 12); // +5pp for B vs U

    const vsAPairs = pairs.map((p, index) => ({ ...p, controlF: 0 as const, pairKey: `a${index}` }));
    const vsA = computeITT(vsAPairs.map((p, index) => ({ ...p, treatmentF: index < 6 + 40 ? 1 : 0 })));
    // A wrong nowhere; B wrong on exactly 46 of the same 120 groups.
    const fixed = vsAPairs.map((p, index) => ({ ...p, treatmentF: index < 46 ? 1 : 0 }));
    const vsAExact = computeITT(fixed);
    expect(vsAExact.pointEstimate.value).toBeCloseTo(-46 / 120, 12); // −38.3333pp for B vs A
    expect(vsA.pointEstimate.value).toBeCloseTo(-46 / 120, 12);
  });
});

describe('CORE-10 T09 — grouping recomputability, no double-n, missing-X stays out of FORM', () => {
  it('same-source multi-pain and derived variants collapse into one group; group count does not grow', () => {
    const assignments = [
      { caseId: 'case-a', caseVersion: 'v1', opportunityId: 'opp-1', repetitionId: 'rep-1', referenceId: 'ref-1', scenarioId: 'SC1', candidateConfigId: 'cfg-candidate' },
      { caseId: 'case-a2', caseVersion: 'v1', opportunityId: 'opp-1', repetitionId: 'rep-1', referenceId: 'ref-1', scenarioId: 'SC1', candidateConfigId: 'cfg-candidate' }, // derived variant of case-a
      { caseId: 'case-b', caseVersion: 'v1', opportunityId: 'opp-1', repetitionId: 'rep-1', referenceId: 'ref-1', scenarioId: 'SC1', candidateConfigId: 'cfg-candidate' },
    ];
    const plan = {
      schemaVersion: 'pd-lab-plan.v1', benchmarkId: 'b', benchmarkVersion: '1',
      endpoint: 'Y',
      opportunities: assignments.map(({caseId, caseVersion, opportunityId}) => ({caseId, caseVersion, opportunityId, endpoint:'Y'})),
      comparisonDesign: 'CHANGE_VS_BASELINE', judgeProtocolRef: 'jp-test@1',
      judgeProtocol: { requiredJudgments: 1 }, analysisPolicy: { alpha: ALPHA_STAR },
      owners: [{ ownerId: 'O1', weight: 1 }],
      scenarios: [{ scenarioId: 'SC1', ownerId: 'O1', weight: 1 }],
      assignments,
    };
    const finalComparisons = assignments.map((a, index) => ({
      assignmentKey: `cfg-candidate+${a.caseId}@v1+opp-1+rep-1+ref-1`,
      judgeProtocolRef: 'jp-test@1', judgmentRefs: [`j${index}`], arbitrationRef: null,
      verdict: index === 0 ? 'CANDIDATE_BETTER' : index === 1 ? 'TIE' : 'REFERENCE_BETTER',
      reasonCode: 'x', evidenceRefs: [], resolvedBy: 'CONSISTENT_JUDGMENTS',
    }));
    const report = buildAlignmentReport({
      plan,
      finalComparisons,
      sourceGroups: {
        groups: { 'case-a': 'sg-1', 'case-a2': 'sg-1', 'case-b': 'sg-2' },
        rationales: { 'sg-1': 'same-session pains + derived variant (reviewed)', 'sg-2': 'independent session' },
      },
    });
    expect(report.counts.sourceGroups).toBe(2); // three cases, two groups — no double-n
    expect(report.counts.planned).toBe(3);
    // Group sg-1 = mean(1, 0.5) = exact 0.75 → lower_g > 0.5 → DEFINITE_WIN;
    // group sg-2 = 0 → definite loss. n=2 has no reachable threshold at α*
    // (k(2)=null) → INCONCLUSIVE despite one win each way.
    expect(report.decision.groups).toHaveLength(2);
    expect(report.decision.groups.find((g: { sourceGroupId: string }) => g.sourceGroupId === 'sg-1').classification).toBe('DEFINITE_WIN');
    expect(report.decision.groups.find((g: { sourceGroupId: string }) => g.sourceGroupId === 'sg-1').lower_g).toBeCloseTo(0.75, 12);
    expect(report.decision.outcome).toBe('INCONCLUSIVE');
  });

  it('missing X does not contaminate a FORM (Y) report: the Y plan is self-contained and names no X units', () => {
    const world = makeCore10World({ endpoint: 'P' });
    // A FORM-side study only carries its own endpoint; the Y plan below has
    // zero X assignments, so X claims cannot borrow its denominator.
    const yPlan: Record<string, unknown> = {
      ...(world.plan as Record<string, unknown>),
      endpoint: 'Y',
      opportunities: world.plan.opportunities.map(row => ({...row, endpoint:'Y'})),
      benchmarkId: 'bench-form-only',
    };
    const report = buildAlignmentReport({ ...world, plan: yPlan } as never);
    expect(report.status).toBe('ESTIMABLE');
    expect(report.endpoint).toBe('Y');
    expect(report.counts.planned).toBe(120);
    // Every assignment in the Y plan belongs to the FORM study; there is no
    // X endpoint decision anywhere in this report.
    expect(report.decision.endpoint).toBe('Y');
    expect(report.problems).toEqual([]);
  });
});
