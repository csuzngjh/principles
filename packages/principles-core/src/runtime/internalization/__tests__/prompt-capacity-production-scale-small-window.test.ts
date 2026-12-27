/**
 * pipeline-prompt-capacity task 7.2 (requirements 7.2, 7.3): the production-scale
 * worst case on a SMALL model window (40,000 tokens, 8,000 reserved for output).
 *
 * Everything is derived from the real functions (resolveEffectivePromptCap,
 * resolvePolicySizeBudget, policySizeFailure, EvaluatorPromptBuilder, the adapter's
 * resolveContextBudget + estimateRequestTokens). The 200,000-char counterpart is
 * prompt-capacity-production-scale.test.ts (7.1); the Artificer revision loop at this
 * same window is covered end to end by
 * runtime/__tests__/prompt-capacity-artificer-size-gate.test.ts ("realistic small window",
 * SMALL_WINDOW = 40,000 / 8,000), so it is not duplicated here.
 */
import { describe, expect, it } from 'vitest';
import { CHARS_PER_ESTIMATED_TOKEN, estimateRequestTokens, resolveContextBudget, resolveEffectivePromptCap } from '../../adapter/context-budget.js';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { EVALUATOR_FIXED_OVERHEAD_CHARS, policySizeFailure, resolvePolicySizeBudget } from '../artificer-policy-generation.js';
import { EvaluatorPromptBuilder, buildEvaluatorWorstCaseSystemPrompt } from '../evaluator-prompt-builder.js';
import { PROMPT_RUNAWAY_CEILING_CHARS } from '../prompt-serializer.js';
import { validateRulePolicyArtifactContent } from '../rule-policy/policy-artifact.js';
import { RULE_POLICY_LIMITS } from '../rule-policy/rule-policy.js';
import { fixturePolicy } from './fixtures/policy-generation-fixture.js';
import { validPolicyArtifact } from './policy-artifact-test-fixture.js';
import {
  WORST_CASE_FULL_TEST_COUNT_BUDGET_CHARS,
  buildWorstCaseArtifact,
  buildWorstCaseEvaluatorInput,
} from './fixtures/worst-case-policy-artifact.js';

const PROMPT_FRACTION = 0.8;
const RESERVED_OUTPUT_TOKENS = 8_000;
/** Req 7.3: each of the 30 tests is at least this many serialized characters. */
const MIN_TEST_CHARS = 2_100;

const builder = new EvaluatorPromptBuilder();
const systemPrompt = buildEvaluatorWorstCaseSystemPrompt();

function windowInfo(contextWindowTokens: number) {
  return { provider: 'test', model: 'small-window', contextWindowTokens, maxOutputTokens: RESERVED_OUTPUT_TOKENS };
}
function capAndBudget(contextWindowTokens: number) {
  const cap = resolveEffectivePromptCap(windowInfo(contextWindowTokens), systemPrompt);
  return { cap, budget: resolvePolicySizeBudget(cap.capChars, EVALUATOR_FIXED_OVERHEAD_CHARS) };
}

const WINDOW = 40_000;
const { cap, budget } = capAndBudget(WINDOW);
const line = PROMPT_FRACTION * cap.capChars;

describe('Worst_Case_Artifact at a 40,000-token window (7.2)', () => {
  const artifact = buildWorstCaseArtifact({ policySizeBudgetChars: budget });
  const built = builder.buildPrompt(buildWorstCaseEvaluatorInput(artifact));

  it('derives a model-window cap below the runaway ceiling and a positive budget', () => {
    // (40,000 - 8,000) x 0.9 = 28,800 input tokens, minus the worst-case system prompt, x chars/token.
    const expectedInputTokens = Math.floor((WINDOW - RESERVED_OUTPUT_TOKENS) * 0.9) - estimateTextTokens(systemPrompt);
    expect(cap.capSource).toBe('model_window');
    expect(cap.capChars).toBe(Math.floor(expectedInputTokens * CHARS_PER_ESTIMATED_TOKEN));
    expect(cap.capChars).toBeLessThan(PROMPT_RUNAWAY_CEILING_CHARS);
    expect(budget).toBeGreaterThan(0);
    expect(budget).toBe(Math.floor((line - EVALUATOR_FIXED_OVERHEAD_CHARS) / 100) * 100);
    expect(JSON.stringify((artifact as { rulePolicy: unknown }).rulePolicy).length).toBe(budget);
  });

  it('the REPAIR-round worst-case prompt stays within 80% of the effective cap', () => {
    expect(built.message.length).toBeLessThanOrEqual(line);
  });

  it('the adapter Capacity_Preflight (same functions) also accepts it: system + message tokens <= budgetTokens', () => {
    const { budgetTokens } = resolveContextBudget(WINDOW, RESERVED_OUTPUT_TOKENS);
    const estimated = estimateRequestTokens({ systemPrompt: built.systemPrompt, texts: [built.message] });
    expect(estimated).toBe(estimateTextTokens(built.systemPrompt) + estimateTextTokens(built.message));
    expect(estimated).toBeLessThanOrEqual(budgetTokens);
    console.info(`[7.2] prompt ${built.message.length} chars vs 80% line ${line}; preflight ${estimated} tokens vs budget ${budgetTokens}`);
  });
});

/**
 * Smallest rulePolicy size (100-char steps, starting at 30 x 2,100) at which the fixture's SMALLEST test reaches
 * MIN_TEST_CHARS. The fixture pads only the 29 non-source tests (the source test is ~9.5k on its own), so a total of
 * exactly 30 x 2,100 leaves the padded tests below 2,100 each; searching keeps the "each test >= 2,100" claim true
 * without pinning a magic number.
 */
function smallestBudgetWithEveryTestAtLeast(minTestChars: number): number {
  for (let size = WORST_CASE_FULL_TEST_COUNT_BUDGET_CHARS; size <= 200_000; size += 100) {
    const { rulePolicy } = buildWorstCaseArtifact({ policySizeBudgetChars: size }) as { rulePolicy: { tests: unknown[] } };
    if (Math.min(...rulePolicy.tests.map((test) => JSON.stringify(test).length)) >= minTestChars) return size;
  }
  throw new Error(`no fixture size reaches ${minTestChars} chars per test`);
}

describe('30 tests x >= 2,100 chars is rejected by the size gate at 40,000 tokens (7.3)', () => {
  const artifact = buildWorstCaseArtifact({ policySizeBudgetChars: smallestBudgetWithEveryTestAtLeast(MIN_TEST_CHARS) });
  const { rulePolicy } = artifact as { rulePolicy: { tests: unknown[] } };
  const actual = JSON.stringify(rulePolicy).length;

  it('is a schema-valid 30-test rule whose every test serializes to at least 2,100 chars', () => {
    expect(validateRulePolicyArtifactContent(artifact).ok).toBe(true);
    expect(rulePolicy.tests).toHaveLength(RULE_POLICY_LIMITS.testsMax);
    const sizes = rulePolicy.tests.map((test) => JSON.stringify(test).length);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(MIN_TEST_CHARS);
    expect(actual).toBeGreaterThanOrEqual(RULE_POLICY_LIMITS.testsMax * MIN_TEST_CHARS);
  });

  it('is rejected with rule_policy_too_large naming the actual size and the 40k budget', () => {
    expect(actual).toBeGreaterThan(budget);
    console.info(`[7.3] 30-test rule: ${actual} chars (min test ${Math.min(...rulePolicy.tests.map((test) => JSON.stringify(test).length))}) vs budget ${budget}`);
    const failure = policySizeFailure(rulePolicy, budget);
    expect(failure?.kind).toBe('validation');
    expect(failure?.summary).toBe(`rule_policy_too_large: ${actual} chars > budget ${budget}; reduce test count or descriptions`);
    expect(failure?.details).toEqual({ actual, budget });
  });

  it('the same rule passes the gate under the default 200,000 cap (budget 112,000): the window rejects it, not the rule', () => {
    const defaultCap = resolveEffectivePromptCap(null, systemPrompt);
    expect(defaultCap.capChars).toBe(PROMPT_RUNAWAY_CEILING_CHARS);
    const defaultBudget = resolvePolicySizeBudget(defaultCap.capChars, EVALUATOR_FIXED_OVERHEAD_CHARS);
    expect(defaultBudget).toBe(112_000);
    expect(policySizeFailure(rulePolicy, defaultBudget)).toBeNull();
  });
});

describe('Window floor: below it the model cannot host the evaluator (7.2 documentation)', () => {
  it('a 31,000-token window yields budget 0 and the gate rejects every draft', () => {
    // EVALUATOR_FIXED_OVERHEAD_CHARS (48,000, repair-round worst case) exceeds 0.8 x the cap of a 31,000-token
    // window, so no rulePolicy at all fits. This means "the model cannot host the evaluator", not "the rule is too large".
    const small = capAndBudget(31_000);
    expect(small.cap.capSource).toBe('model_window');
    expect(small.cap.capChars * PROMPT_FRACTION).toBeLessThan(EVALUATOR_FIXED_OVERHEAD_CHARS);
    expect(small.budget).toBe(0);
    const failure = policySizeFailure(fixturePolicy(), small.budget);
    expect(failure?.summary.startsWith('rule_policy_too_large')).toBe(true);
    expect(failure?.details).toMatchObject({ budget: 0 });
  });

  it('a 32,000-token window fits a real small valid policy, but still rejects oversize drafts', () => {
    const small = capAndBudget(32_000);
    expect(small.budget).toBeGreaterThan(0);
    expect(small.budget).toBe(Math.floor((PROMPT_FRACTION * small.cap.capChars - EVALUATOR_FIXED_OVERHEAD_CHARS) / 100) * 100);
    const artifact = validPolicyArtifact();
    const parsed = validateRulePolicyArtifactContent(artifact);
    if (!parsed.ok) throw Error(parsed.errors.join('; '));
    expect(policySizeFailure(parsed.content.rulePolicy, small.budget)).toBeNull();
    const built = builder.buildPrompt(buildWorstCaseEvaluatorInput(artifact));
    const { budgetTokens } = resolveContextBudget(32_000, RESERVED_OUTPUT_TOKENS);
    const estimated = estimateRequestTokens({ systemPrompt: built.systemPrompt, texts: [built.message] });
    expect(built.message.length).toBeLessThanOrEqual(PROMPT_FRACTION * small.cap.capChars);
    expect(estimated).toBeLessThanOrEqual(budgetTokens);
    const oversized = buildWorstCaseArtifact({ policySizeBudgetChars: 13_475 });
    expect(policySizeFailure(oversized.rulePolicy, small.budget)?.summary.startsWith('rule_policy_too_large')).toBe(true);
    console.info(`[7.2] 32,000 window: policy ${JSON.stringify(parsed.content.rulePolicy).length} chars vs budget ${small.budget}; prompt ${built.message.length} chars vs 80% line ${PROMPT_FRACTION * small.cap.capChars}; preflight ${estimated} tokens vs budget ${budgetTokens}`);
  });

  it('the smallest window (1,000-token steps from 31,000) with a positive budget lies at or below 40,000', () => {
    let first: number | null = null;
    for (let window = 31_000; window <= 100_000 && first === null; window += 1_000) {
      if (capAndBudget(window).budget > 0) first = window;
    }
    expect(first).not.toBeNull();
    const minimum = first as number;
    expect(minimum).toBeGreaterThan(31_000);
    expect(minimum).toBeLessThanOrEqual(WINDOW);
    expect(capAndBudget(minimum - 1_000).budget).toBe(0);
    // Report line (visible with --reporter=verbose): the minimum viable window.
    console.info(`[7.2] minimum viable window: ${minimum} tokens (budget ${capAndBudget(minimum).budget}); 40,000-token window: cap ${cap.capChars}, budget ${budget}`);
  });
});
