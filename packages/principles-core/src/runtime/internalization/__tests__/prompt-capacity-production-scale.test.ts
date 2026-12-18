/**
 * pipeline-prompt-capacity task 7.1 (requirements 7.1, 3.4, 4.1): production-scale regression.
 *
 * The Owner profile is a 1,000,000-token window with 16,384 output tokens, so the
 * effective cap is the 200,000-char runaway ceiling. The size gate derives the
 * policy budget from 0.8 x cap - EVALUATOR_FIXED_OVERHEAD_CHARS (52,500) = 107,500, and the
 * evaluator prompt for a rule AT that budget on a REPAIR round (30 tests, every optional block
 * at its bound: formationContext, validator feedback, previousEvaluation with 10 concerns +
 * 20 requirements + 800-char repairSummary, 64 host tool kinds, a 96-name tool catalog,
 * 3 failing generation rounds x 76 details) must stay at or below 0.8 x cap.
 *
 * Slack at budget 107,500 (measured 2026-12-17): message 159,846 chars vs the
 * 160,000 line = 154 chars (0.08% of the cap). The slack is small BY DESIGN: the
 * budget is floor-to-100 of (0.8 x cap - overhead), so the slack is the 100-char
 * rounding plus EVALUATOR_FIXED_OVERHEAD_CHARS minus the measured overhead. The
 * overhead constant itself is calibrated in prompt-capacity-overhead-calibration.test.ts
 * (measured overhead <= constant, headroom <= 1,500); this file does not duplicate it.
 */
import { describe, expect, it } from 'vitest';
import { resolveEffectivePromptCap } from '../../adapter/context-budget.js';
import { EVALUATOR_FIXED_OVERHEAD_CHARS, resolvePolicySizeBudget } from '../artificer-policy-generation.js';
import { EvaluatorPromptBuilder, buildEvaluatorWorstCaseSystemPrompt } from '../evaluator-prompt-builder.js';
import { PROMPT_RUNAWAY_CEILING_CHARS, serializePromptInput } from '../prompt-serializer.js';
import { validateRulePolicyArtifactContent } from '../rule-policy/policy-artifact.js';
import { RULE_POLICY_LIMITS } from '../rule-policy/rule-policy.js';
import {
  PREVIOUS_EVALUATION_CAPS,
  WORST_CASE_CATALOG_MULTIPLIER,
  WORST_CASE_HOST_TOOL_KINDS,
  WORST_CASE_HOST_TOOL_NAME_CHARS,
  WORST_CASE_HOST_TOOL_NAME_PATTERN_MAX,
  WORST_CASE_PREVIOUS_REQUIREMENTS,
  buildWorstCaseArtifact,
  buildWorstCaseEvaluatorInput,
} from './fixtures/worst-case-policy-artifact.js';

/** The real Owner profile shape (glm-5.3-flash, custom baseUrl, maxTokens 16,384). */
const OWNER_MODEL_INFO = { provider: 'owner-profile', model: 'glm-5.3-flash', contextWindowTokens: 1_000_000, maxOutputTokens: 16_384 } as const;
const PROMPT_FRACTION = 0.8;
/** Pre-3.1 real measurement of the failing 225dbc27 evaluator message. */
const RECORDED_MESSAGE_CHARS_BEFORE_DIGEST = 40_311;

const builder = new EvaluatorPromptBuilder();
const systemPrompt = buildEvaluatorWorstCaseSystemPrompt();
const cap = resolveEffectivePromptCap(OWNER_MODEL_INFO, systemPrompt);
const budget = resolvePolicySizeBudget(cap.capChars, EVALUATOR_FIXED_OVERHEAD_CHARS);
const line = PROMPT_FRACTION * cap.capChars;

function rulePolicyText(artifact: Record<string, unknown>): string {
  const validated = validateRulePolicyArtifactContent(artifact);
  if (!validated.ok) throw new Error(`fixture artifact invalid: ${validated.errors.join('; ')}`);
  return JSON.stringify(validated.content.rulePolicy);
}

function build(policySizeBudgetChars: number, profile?: 'recorded_225dbc27', inputOptions?: Parameters<typeof buildWorstCaseEvaluatorInput>[1]) {
  const artifact = buildWorstCaseArtifact({ policySizeBudgetChars, ...(profile !== undefined ? { profile } : {}) });
  const built = builder.buildPrompt(buildWorstCaseEvaluatorInput(artifact, inputOptions));
  const text = rulePolicyText(artifact);
  return { artifact, built, text, overhead: built.message.length - text.length };
}

describe('Worst_Case_Artifact at the Owner profile cap (7.1)', () => {
  const worst = build(budget);

  it('derives the cap and budget from the real functions (200,000 runaway ceiling, floor-to-100 of 0.8 x cap - overhead)', () => {
    expect(cap.capSource).toBe('runaway_ceiling');
    expect(cap.capChars).toBe(PROMPT_RUNAWAY_CEILING_CHARS);
    expect(budget).toBe(Math.floor((line - EVALUATOR_FIXED_OVERHEAD_CHARS) / 100) * 100);
    expect(JSON.stringify((worst.artifact as { rulePolicy: unknown }).rulePolicy).length).toBe(budget);
    expect((worst.artifact as { rulePolicy: { tests: unknown[] } }).rulePolicy.tests).toHaveLength(RULE_POLICY_LIMITS.testsMax);
  });

  it('the full REPAIR-round evaluator prompt stays within 80% of the cap (slack under 1% of the cap at the 160,000 line)', () => {
    expect(worst.built.message.length).toBeLessThanOrEqual(line);
    // Slack tripwire: never negative; by design under 1% of the cap.
    const slack = line - worst.built.message.length;
    expect(slack).toBeGreaterThanOrEqual(0);
    expect(slack).toBeLessThan(0.01 * cap.capChars);
  });

  it('the serializer accepted the message (under the runaway ceiling, re-serialization identical)', () => {
    expect(worst.built.message.length).toBeLessThanOrEqual(PROMPT_RUNAWAY_CEILING_CHARS);
    expect(serializePromptInput(worst.built.promptInput)).toBe(worst.built.message);
  });

  it('carries rulePolicy exactly once', () => {
    expect(worst.built.message.split(worst.text).length - 1).toBe(1);
  });

  it('sends the attempts digest, not the 3 x 76-detail report', () => {
    const attempts = worst.built.promptInput.policyReview?.generationReport.attempts ?? [];
    expect(attempts).toHaveLength(3);
    for (const attempt of attempts) {
      expect(attempt.failures).toHaveLength(1);
      expect(attempt.failures[0]).toMatchObject({ kind: 'validation', detailCount: 76 });
      expect(Object.keys(attempt.failures[0] ?? {}).sort()).toEqual(['detailCount', 'kind', 'summary']);
      expect(attempt.failures[0]?.summary.length).toBeLessThanOrEqual(160);
    }
    // 76th detail of each round lies beyond the 160-char summary prefix; no detail object may appear.
    expect(worst.built.message).not.toContain('"path":"tests[');
    expect(worst.built.message).not.toContain('tests[8].facts.history[0].targets');
  });
});

describe('Real-shape control: the recorded 225dbc27 profile (7.1)', () => {
  // Same inputs as the recorded run: formation evidence present, first attempt (no validator feedback, no previousEvaluation), recorded-size tool lists.
  const recorded = build(13_475, 'recorded_225dbc27', { priorValidatorErrors: false, previousEvaluation: false, hostTools: 'recorded' });

  it('is clearly smaller than the pre-3.1 measurement (40,311) and at most 33,000 chars', () => {
    expect(recorded.built.message.length).toBeLessThan(RECORDED_MESSAGE_CHARS_BEFORE_DIGEST);
    expect(recorded.built.message.length).toBeLessThanOrEqual(33_000);
  });

  it('is at most 20% of the cap', () => {
    expect(recorded.built.message.length).toBeLessThanOrEqual(0.2 * cap.capChars);
  });
});

describe('EVALUATOR_FIXED_OVERHEAD_CHARS bounds the non-rule part (4.1, 7.1)', () => {
  it.each([13_475, 60_000, budget])('prompt minus rulePolicy is within the constant at rulePolicy budget %i', (policyBudget) => {
    const { overhead } = build(policyBudget);
    expect(overhead).toBeLessThanOrEqual(EVALUATOR_FIXED_OVERHEAD_CHARS);
  });

  it('prompt length grows by no more than the budget delta plus the extra per-test rows', () => {
    const small = build(13_475);
    const large = build(budget);
    // Beyond the budget delta, the only growth is the per-test table rows 6 -> 30 (bounded by the overhead constant).
    expect(large.built.message.length - small.built.message.length - (budget - 13_475)).toBeLessThanOrEqual(EVALUATOR_FIXED_OVERHEAD_CHARS - small.overhead);
  });
});

describe('REPAIR-round components are present in the worst case (7.1, 3.4)', () => {
  const worst = build(budget);
  const previous = worst.built.promptInput.previousEvaluation;

  it('carries previousEvaluation at its production caps', () => {
    expect(previous?.concerns).toHaveLength(PREVIOUS_EVALUATION_CAPS.concernsMax);
    expect(previous?.requirements).toHaveLength(WORST_CASE_PREVIOUS_REQUIREMENTS);
    expect(previous?.repairSummary?.length).toBe(PREVIOUS_EVALUATION_CAPS.repairSummaryMaxChars);
    for (const text of [...(previous?.concerns ?? []), ...(previous?.requirements.map((requirement) => requirement.statement) ?? [])]) {
      expect(text.length).toBe(PREVIOUS_EVALUATION_CAPS.textMaxChars);
    }
  });

  it('carries 64 host tool kinds and a catalog 3x the real 32-name OpenClaw catalog', () => {
    expect(worst.built.promptInput.hostToolKinds).toHaveLength(WORST_CASE_HOST_TOOL_KINDS);
    const catalog = worst.built.promptInput.hostToolCatalog;
    expect((catalog?.readOnlyTools.length ?? 0) + (catalog?.writeTools.length ?? 0)).toBe(32 * WORST_CASE_CATALOG_MULTIPLIER);
  });

  it('a repair round is measurably larger than a first round (the guarantee must be measured on repair rounds)', () => {
    const first = build(budget, undefined, { previousEvaluation: false, priorValidatorErrors: false });
    expect(worst.built.message.length).toBeGreaterThan(first.built.message.length + 10_000);
  });
});

describe('RESIDUAL RISK: requirementLedger is NOT capped in code; hard-failure margin is a controlled prompt_too_large (7.1)', () => {
  // The ledger is bounded by validation, not by a cap: the evaluator output validator forces the echoed
  // ledger to equal the input requirements verbatim, requiredChanges are sliced to 10 x 500, and repair
  // iterations stop at 2, so a prompt holds at most WORST_CASE_PREVIOUS_REQUIREMENTS (20) requirements.
  // If that chain were ever bypassed, the prompt would still stop at the 200,000-char serializer ceiling
  // with a permanent, Console-visible `prompt_too_large` failure; it is never sent silently oversized.
  const worst = build(budget);

  function messageChars(requirementCount: number): number {
    const artifact = buildWorstCaseArtifact({ policySizeBudgetChars: budget });
    return builder.buildPrompt(buildWorstCaseEvaluatorInput(artifact, { previousRequirementCount: requirementCount })).message.length;
  }

  it('the margin between the worst case and the hard ceiling is positive and bounds the extra requirements', () => {
    const margin = PROMPT_RUNAWAY_CEILING_CHARS - worst.built.message.length;
    expect(margin).toBeGreaterThan(0.15 * cap.capChars);
    const perRequirement = messageChars(WORST_CASE_PREVIOUS_REQUIREMENTS + 1) - worst.built.message.length;
    const extraThatFit = Math.floor(margin / perRequirement);
    expect(extraThatFit).toBeGreaterThan(50);
    expect(messageChars(WORST_CASE_PREVIOUS_REQUIREMENTS + extraThatFit)).toBeLessThanOrEqual(PROMPT_RUNAWAY_CEILING_CHARS);
    expect(() => messageChars(WORST_CASE_PREVIOUS_REQUIREMENTS + extraThatFit + 1)).toThrow(/prompt input exceeds 200000 characters/);
  });

  it('host tool names at the 128-char schema maximum (uncapped by this task) still fit under the hard ceiling', () => {
    const extraNameChars = 2 * WORST_CASE_HOST_TOOL_KINDS * (WORST_CASE_HOST_TOOL_NAME_PATTERN_MAX - WORST_CASE_HOST_TOOL_NAME_CHARS);
    // kinds are serialized once per tool; the 2x allows for the same names appearing in the catalog. A loose upper bound.
    expect(worst.built.message.length + extraNameChars).toBeLessThanOrEqual(PROMPT_RUNAWAY_CEILING_CHARS);
  });
});
