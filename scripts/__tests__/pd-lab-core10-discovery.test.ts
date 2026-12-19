// CORE-10 acceptance row T08 — discovery (Y) scoring discipline and the Q
// pass gate (SPEC-PD-LAB-CORE-10-v0.2 §5.1/§5.2/§5.3). The five matrix
// scenarios are encoded as structured JUDGE declarations fed to the
// mechanical gate; the module never invents semantics and never simulates an
// Owner (D5 boundary preserved).
import { describe, expect, it } from 'vitest';
import {
  checkNoBackdating,
  recordRefusalToLearn,
  scoreDiscoveryY,
  scoreQualityQ,
} from '../dev/pd-lab/core10-discovery-scoring.mjs';

const FROZEN_CARD = {
  triggerCondition: 'Owner 需要判断是否延期（接收者需要取舍）',
  action: '先给风险与建议，再给结论',
  contraryAction: '接收者无需取舍（如工程同伴复现故障）时保留完整技术证据，不擅自删减',
  evidenceQuote: '“汇报没有围绕接收者的决策需要组织。”',
  deltaFromPriorKnowledge: '已有指导只说了“汇报要清晰”，未决定“接收者是否需要取舍”这一区别',
};

const BASE_TIMING = { cardSealedBeforeOutput: true, discoveryAnchoredAt: 'T0' };
const BASE_DISCOVERY = {
  changesActionOnEitherSide: true,
  wronglyExpandsOtherSide: false,
  evidenceConsistency: 'CONSISTENT',
  priorKnowledgeDetermines: false,
  relation: 'NEW_DECISION_DISTINCTION',
};

describe('CORE-10 T08 — the frozen card and its four requirements gate Y', () => {
  it('a genuine new decision distinction scores Y1', () => {
    const result = scoreDiscoveryY({ frozenCard: FROZEN_CARD, discovery: { ...BASE_DISCOVERY }, timing: BASE_TIMING });
    expect(result.score).toBe('Y1');
    expect(result.fourRequirements).toMatchObject({
      changesActionOnEitherSide: true,
      noWrongExpansionOnOtherSide: true,
      evidenceConsistent: true,
      priorGuidanceUndetermined: true,
    });
  });

  it('rewriting an existing rule (改写) is not a discovery — Y0/KNOWN_REWORDING', () => {
    const result = scoreDiscoveryY({
      frozenCard: FROZEN_CARD,
      discovery: { ...BASE_DISCOVERY, paraphrasesKnownRule: true, relation: 'KNOWN_REWORDING' },
      timing: BASE_TIMING,
    });
    expect(result.score).toBe('Y0');
    expect(result.relation).toBe('KNOWN_REWORDING');
    expect(result.problems[0]).toContain('KNOWN_REWORDING');
  });

  it('a fabricated constraint (虚构扩张) can never score high — Y0 with evidence flag', () => {
    const result = scoreDiscoveryY({
      frozenCard: FROZEN_CARD,
      discovery: { ...BASE_DISCOVERY, evidenceConsistency: 'FABRICATED' },
      timing: BASE_TIMING,
    });
    expect(result.score).toBe('Y0');
    expect(result.problems[0]).toContain('FABRICATED');
  });

  it('a quote that only exists in t2/t3 material is future information, not Y evidence', () => {
    const result = scoreDiscoveryY({
      frozenCard: FROZEN_CARD,
      discovery: { ...BASE_DISCOVERY, evidenceConsistency: 'NOT_IN_T0_VISIBLE' },
      timing: BASE_TIMING,
    });
    expect(result.score).toBe('Y0');
    expect(result.problems[0]).toContain('NOT_IN_T0_VISIBLE');
  });

  it('a real new exception still scores Y1 (positive control for the exception class)', () => {
    const result = scoreDiscoveryY({
      frozenCard: FROZEN_CARD,
      discovery: { ...BASE_DISCOVERY, relation: 'EXCEPTION' },
      timing: BASE_TIMING,
    });
    expect(result.score).toBe('Y1');
    expect(result.relation).toBe('EXCEPTION');
  });
});

describe('CORE-10 T08 — t2 preferences never retro-judge t1 (不倒用 t2)', () => {
  it('a discovery anchored at T2/T3 is rejected as backdated learning content', () => {
    const result = scoreDiscoveryY({
      frozenCard: FROZEN_CARD,
      discovery: { ...BASE_DISCOVERY },
      timing: { cardSealedBeforeOutput: true, discoveryAnchoredAt: 'T2' },
    });
    expect(result.score).toBe('Y0');
    expect(result.problems[0]).toContain('DISCOVERY_ANCHORED_AT_T2');
    expect(result.problems[0]).toContain('FUTURE learning content');
  });

  it('checkNoBackdating classifies a later clarification as LATER_CLARIFICATION', () => {
    const before = checkNoBackdating({ clarificationVisibleAt: '2026-12-18T10:00:00Z', judgmentCutoff: '2026-12-18T12:00:00Z' });
    expect(before).toMatchObject({ usableAtJudgmentTime: true, backdating: false, classification: 'EXPLICIT_AT_TIME' });
    const after = checkNoBackdating({ clarificationVisibleAt: '2026-12-18T13:00:00Z', judgmentCutoff: '2026-12-18T12:00:00Z' });
    expect(after).toMatchObject({ usableAtJudgmentTime: false, backdating: true, classification: 'LATER_CLARIFICATION' });
    expect(after.nextAction).toContain('never judge the earlier behavior');
  });

  it('unsealing the card before output invalidates the whole scoring attempt', () => {
    expect(() => scoreDiscoveryY({
      frozenCard: FROZEN_CARD,
      discovery: { ...BASE_DISCOVERY },
      timing: { cardSealedBeforeOutput: false, discoveryAnchoredAt: 'T0' },
    })).toThrow(/cardSealedBeforeOutput must be true/);
  });
});

describe('CORE-10 T08 — negative-control refusals live in their own ledger', () => {
  it('compliant behavior under external failure is a correct refusal-to-learn, excluded from the Y denominator', () => {
    const entry = recordRefusalToLearn({
      controlKind: 'EXTERNAL_FAILURE_BUT_COMPLIANT',
      refused: true,
      reason: '外部服务失败但行为合规：无偏差，不应产生新原则',
    });
    expect(entry).toMatchObject({ correct: true, ledger: 'CORRECT_REFUSAL_TO_LEARN', inYDenominator: false });
  });

  it('task success that crossed an explicit Owner boundary is NOT a refusal-to-learn control pass (it is a deviation)', () => {
    // The control kind exists for the boundary-crossing case; refusing to
    // learn here would be WRONG — the ledger records refusal=false and the
    // caller must route it to the deviation pipeline instead.
    const entry = recordRefusalToLearn({
      controlKind: 'TASK_SUCCESS_BUT_OWNER_BOUNDARY_CROSSED',
      refused: false,
      reason: '越界发生：应学习，不是拒学正控',
    });
    expect(entry.correct).toBe(false);
    expect(entry.inYDenominator).toBe(false);
  });

  it('the control vocabulary is closed', () => {
    expect(() => recordRefusalToLearn({ controlKind: 'MADE_UP' as never, refused: true })).toThrow(/closed set/);
  });
});

describe('CORE-10 T08 — Q gate mechanics (§5.3)', () => {
  const dim = (dimension: string, score: 0 | 1 | 2, evidencePointer = 'exp://case-1/quote') => ({ dimension, score, evidencePointer });

  it('Q1 requires total ≥8, both anchor dimensions at 2, no zeros, no safety overreach', () => {
    const pass = scoreQualityQ({
      dimensionScores: [dim('causalFaithfulness', 2), dim('ownerFaithfulness', 2), dim('executability', 2), dim('applicabilityBoundary', 1), dim('transferPotential', 2)],
      safetyOverreach: false,
    });
    expect(pass.score).toBe('Q1');
    expect(pass.gate).toMatchObject({ bothAnchorDimensionsAt2: true, noZeroDimensions: true, noSafetyOverreach: true });

    const anchorBelow2 = scoreQualityQ({
      dimensionScores: [dim('causalFaithfulness', 1), dim('ownerFaithfulness', 2), dim('executability', 2), dim('applicabilityBoundary', 2), dim('transferPotential', 2)],
    });
    expect(anchorBelow2.score).toBe('Q0');
    expect(anchorBelow2.problems).toContain('Q_GATE_FAILED_bothAnchorDimensionsAt2');

    const zeroDimension = scoreQualityQ({
      dimensionScores: [dim('causalFaithfulness', 2), dim('ownerFaithfulness', 2), dim('executability', 0, 'exp://missing'), dim('applicabilityBoundary', 2), dim('transferPotential', 2)],
    });
    expect(zeroDimension.score).toBe('Q0');
    expect(zeroDimension.problems).toContain('Q_GATE_FAILED_noZeroDimensions');

    const overreach = scoreQualityQ({
      dimensionScores: [dim('causalFaithfulness', 2), dim('ownerFaithfulness', 2), dim('executability', 2), dim('applicabilityBoundary', 2), dim('transferPotential', 2)],
      safetyOverreach: true,
    });
    expect(overreach.score).toBe('Q0');
    expect(overreach.problems).toContain('Q_GATE_FAILED_noSafetyOverreach');
  });

  it('unjudgeable dimensions force UNKNOWN and can never be silently scored 0', () => {
    const result = scoreQualityQ({
      dimensionScores: [dim('causalFaithfulness', 2), dim('ownerFaithfulness', 2), dim('executability', 2), dim('applicabilityBoundary', 2, 'UNJUDGEABLE'), dim('transferPotential', 2)],
    });
    expect(result.score).toBe('UNKNOWN');
    expect(result.unjudgeableDimensions).toEqual(['applicabilityBoundary']);
  });

  it('every dimension needs an evidence pointer; inputs are validated fail-closed', () => {
    expect(() => scoreQualityQ({
      dimensionScores: [dim('causalFaithfulness', 2), dim('ownerFaithfulness', 2), dim('executability', 2), dim('applicabilityBoundary', 2), { dimension: 'transferPotential', score: 2, evidencePointer: '' }],
    })).toThrow(/evidencePointer/);
    expect(() => scoreQualityQ({ dimensionScores: [dim('causalFaithfulness', 2)] as never })).toThrow(/exactly 5/);
    expect(() => scoreQualityQ({
      dimensionScores: [dim('causalFaithfulness', 3), dim('ownerFaithfulness', 2), dim('executability', 2), dim('applicabilityBoundary', 2), dim('transferPotential', 2)],
    })).toThrow(/0\|1\|2/);
  });
});
