/**
 * Calibration of EVALUATOR_FIXED_OVERHEAD_CHARS (pipeline-prompt-capacity task 5.1; requirements 4.1, 7.1).
 *
 * Calibration source (measured 225dbc27 candidate; the fixture is synthetic with the same shapes/sizes):
 *   rulePolicy 13,475 (tests 12,371; 6 tests, ~2,062 each; source test with a 100-row history),
 *   generationReport 11,912 (attempts 10,158: round 1 = one validation failure, 4,102-char summary, 76 distinct details),
 *   inputContract 1,301 (intentContract 874), generationReport.final 1,664,
 *   evaluator message 40,311 before the attempts digest, ~30,700 after it.
 */
import { describe, expect, it } from 'vitest';
import { EvaluatorPromptBuilder } from '../evaluator-prompt-builder.js';
import { EVALUATOR_FIXED_OVERHEAD_CHARS } from '../artificer-policy-generation.js';
import { validateRulePolicyArtifactContent } from '../rule-policy/policy-artifact.js';
import { RULE_POLICY_LIMITS } from '../rule-policy/rule-policy.js';
import {
  WORST_CASE_FULL_TEST_COUNT_BUDGET_CHARS,
  WORST_CASE_MAX_POLICY_SIZE_CHARS,
  buildWorstCaseArtifact,
  buildWorstCaseEvaluatorInput,
} from './fixtures/worst-case-policy-artifact.js';

const builder = new EvaluatorPromptBuilder();

/** Honesty bound: the constant may exceed the measurement by at most this much. */
const MAX_HEADROOM_CHARS = 1_500;
const RECORDED_MESSAGE_CHARS_BEFORE_DIGEST = 40_311;

function content(artifact: Record<string, unknown>) {
  const validated = validateRulePolicyArtifactContent(artifact);
  if (!validated.ok) throw new Error(`fixture artifact invalid: ${validated.errors.join('; ')}`);
  return validated.content;
}

function measure(policySizeBudgetChars: number, options?: Parameters<typeof buildWorstCaseEvaluatorInput>[1]) {
  const artifact = buildWorstCaseArtifact({ policySizeBudgetChars });
  const rulePolicyText = JSON.stringify(content(artifact).rulePolicy);
  const built = builder.buildPrompt(buildWorstCaseEvaluatorInput(artifact, options));
  return {
    built,
    rulePolicyChars: rulePolicyText.length,
    occurrences: built.message.split(rulePolicyText).length - 1,
    fixedOverheadChars: built.message.length - rulePolicyText.length,
  };
}

describe('Worst_Case_Artifact fixture', () => {
  it.each([13_475, 20_000, 21_201, 21_202, 63_000, 150_000])('is valid and its rulePolicy serializes to exactly %i chars', (budget) => {
    const artifact = buildWorstCaseArtifact({ policySizeBudgetChars: budget });
    expect(JSON.stringify(content(artifact).rulePolicy).length).toBe(budget);
    expect(JSON.stringify(artifact.rulePolicy).length).toBe(budget);
  });

  it('respects the schema test-count limit and saturates at the reachable maximum', () => {
    const full = content(buildWorstCaseArtifact({ policySizeBudgetChars: WORST_CASE_FULL_TEST_COUNT_BUDGET_CHARS }));
    expect(full.rulePolicy.tests).toHaveLength(RULE_POLICY_LIMITS.testsMax);
    const saturated = buildWorstCaseArtifact({ policySizeBudgetChars: WORST_CASE_MAX_POLICY_SIZE_CHARS });
    expect(JSON.stringify(content(saturated).rulePolicy).length).toBe(WORST_CASE_MAX_POLICY_SIZE_CHARS);
    expect(() => buildWorstCaseArtifact({ policySizeBudgetChars: WORST_CASE_MAX_POLICY_SIZE_CHARS + 1_000 })).toThrow(RangeError);
    expect(() => buildWorstCaseArtifact({ policySizeBudgetChars: 1_000 })).toThrow(RangeError);
  });

  it('carries the recorded shapes: 3 failing rounds x 76 distinct details, ~4,100-char summaries, 100-row source history', () => {
    const artifact = content(buildWorstCaseArtifact({ policySizeBudgetChars: WORST_CASE_FULL_TEST_COUNT_BUDGET_CHARS }));
    expect(artifact.generationReport.rounds).toBe(3);
    expect(artifact.generationReport.attempts).toHaveLength(3);
    for (const attempt of artifact.generationReport.attempts) {
      const [failure] = attempt.failures as { summary: string; details: { path: string; message: string }[] }[];
      expect(attempt.failures).toHaveLength(1);
      expect(failure?.details).toHaveLength(76);
      expect(new Set(failure?.details.map((detail) => JSON.stringify(detail))).size).toBe(76);
      expect(failure?.summary.length).toBe(4_100);
    }
    const source = artifact.rulePolicy.tests.find((test) => test.origin === 'source');
    expect((source?.facts as { history: unknown[] }).history).toHaveLength(100);
    const inputContractChars = JSON.stringify(artifact.inputContract).length;
    expect(inputContractChars).toBeGreaterThanOrEqual(1_250);
    expect(inputContractChars).toBeLessThanOrEqual(1_400);
  });

  it('reproduces the recorded 225dbc27 sizes within 4% and the recorded evaluator message (5%) before/after the attempts digest', () => {
    const artifact = buildWorstCaseArtifact({ policySizeBudgetChars: 13_475, profile: 'recorded_225dbc27' });
    const near = (actual: number, expected: number, tolerance = 0.04): void => {
      expect(Math.abs(actual - expected) / expected).toBeLessThan(tolerance);
    };
    const parsed = content(artifact);
    near(JSON.stringify(parsed.rulePolicy.tests).length, 12_371);
    near(JSON.stringify(parsed.generationReport).length, 11_912);
    near(JSON.stringify(parsed.generationReport.attempts).length, 10_158);
    near(JSON.stringify(parsed.inputContract).length, 1_301);
    near(JSON.stringify(parsed.generationReport.final).length, 1_664);

    // Same inputs the recorded run had: formation evidence present, first attempt (no validator feedback, no previousEvaluation), recorded-size tool lists.
    const built = builder.buildPrompt(buildWorstCaseEvaluatorInput(artifact, { priorValidatorErrors: false, previousEvaluation: false, hostTools: 'recorded' }));
    const review = (built.promptInput.policyReview as NonNullable<typeof built.promptInput.policyReview>).generationReport;
    const note = `,"evaluatorAttemptsNote":${JSON.stringify(review.evaluatorAttemptsNote)}`;
    const beforeDigest = built.message
      .replace(JSON.stringify(review.attempts), JSON.stringify(parsed.generationReport.attempts))
      .replace(note, '');
    expect(beforeDigest.length).toBeGreaterThan(built.message.length);
    near(beforeDigest.length, RECORDED_MESSAGE_CHARS_BEFORE_DIGEST, 0.05);
    // The digest removes ~9,200 chars of the recorded ~40,300 (recorded estimate after: ~30,700).
    expect(beforeDigest.length - built.message.length).toBeGreaterThan(8_500);
    expect(built.message.length).toBeLessThan(33_500);
  });
});

describe('EVALUATOR_FIXED_OVERHEAD_CHARS calibration', () => {
  const worst = measure(WORST_CASE_FULL_TEST_COUNT_BUDGET_CHARS);

  it('carries rulePolicy exactly once in the evaluator message (after the #3090 projection)', () => {
    expect(worst.occurrences).toBe(1);
  });

  it('covers the measured fixed overhead of the Worst_Case_Artifact', () => {
    expect(worst.fixedOverheadChars).toBeLessThanOrEqual(EVALUATOR_FIXED_OVERHEAD_CHARS);
  });

  it(`is at most ${MAX_HEADROOM_CHARS} chars above the measurement`, () => {
    expect(EVALUATOR_FIXED_OVERHEAD_CHARS - worst.fixedOverheadChars).toBeLessThanOrEqual(MAX_HEADROOM_CHARS);
  });

  it('does not grow with the rulePolicy size once the test count is at its maximum', () => {
    expect(measure(100_000).fixedOverheadChars).toBe(worst.fixedOverheadChars);
  });

  it('is calibrated on the REPAIR round: previousEvaluation adds more than 10,000 chars over a first round', () => {
    const first = measure(WORST_CASE_FULL_TEST_COUNT_BUDGET_CHARS, { previousEvaluation: false });
    expect(worst.fixedOverheadChars - first.fixedOverheadChars).toBeGreaterThan(10_000);
    expect(EVALUATOR_FIXED_OVERHEAD_CHARS).toBeGreaterThan(first.fixedOverheadChars + 10_000);
  });

  it('is at least the overhead of any smaller rule (fewer tests, no optional blocks)', () => {
    for (const budget of [13_475, 30_000, 45_000]) {
      expect(measure(budget).fixedOverheadChars).toBeLessThanOrEqual(worst.fixedOverheadChars);
      expect(measure(budget, { formationContext: false, priorValidatorErrors: false, previousEvaluation: false }).fixedOverheadChars).toBeLessThanOrEqual(worst.fixedOverheadChars);
    }
  });
});
