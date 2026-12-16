/**
 * pipeline-prompt-capacity task 1.2 (red regression): the generation-stage size
 * gate (design D5). A draft rulePolicy that the evaluator prompt could not hold
 * must be rejected inside the Artificer revision loop, not discovered later by
 * the evaluator.
 *
 * Validates: Requirements 4.2 (unit examples). Loop wiring: see
 * runtime/__tests__/prompt-capacity-artificer-size-gate.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { resolveEffectivePromptCap } from '../../adapter/context-budget.js';
import { EVALUATOR_FIXED_OVERHEAD_CHARS, policySizeFailure, resolvePolicySizeBudget } from '../artificer-policy-generation.js';
import { EvaluatorPromptBuilder, buildEvaluatorWorstCaseSystemPrompt } from '../evaluator-prompt-builder.js';
import { validateRulePolicyArtifactContent } from '../rule-policy/policy-artifact.js';
import { fixturePolicy } from './fixtures/policy-generation-fixture.js';
import { buildWorstCaseArtifact, buildWorstCaseEvaluatorInput } from './fixtures/worst-case-policy-artifact.js';

describe('resolvePolicySizeBudget (pipeline-prompt-capacity)', () => {
  it('is floor-to-100 of 0.8 x cap minus fixed overhead', () => {
    expect(resolvePolicySizeBudget(200_000, 20_000)).toBe(140_000);
    expect(resolvePolicySizeBudget(100_000, 30_050)).toBe(49_900);
  });

  it('never goes below 0', () => {
    expect(resolvePolicySizeBudget(1_000, 5_000)).toBe(0);
    expect(resolvePolicySizeBudget(0, 0)).toBe(0);
  });
});

describe('policySizeFailure (pipeline-prompt-capacity)', () => {
  it('returns null when the serialized policy fits the budget (boundary inclusive)', () => {
    const policy = fixturePolicy();
    const { length } = JSON.stringify(policy);
    expect(policySizeFailure(policy, length)).toBeNull();
    expect(policySizeFailure(policy, length + 1_000)).toBeNull();
  });

  it('returns a validation failure with actual/budget details when it exceeds the budget', () => {
    const policy = fixturePolicy();
    const { length: actual } = JSON.stringify(policy);
    const budget = actual - 1;
    const failure = policySizeFailure(policy, budget);
    expect(failure).not.toBeNull();
    expect(failure?.kind).toBe('validation');
    expect(failure?.summary.startsWith('rule_policy_too_large')).toBe(true);
    expect(failure?.details).toEqual({ actual, budget });
  });
});

describe('policySizeFailure with values that cannot be sized (rc-8)', () => {
  it('reports a cyclic value as a bounded structured failure instead of throwing', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const failure = policySizeFailure(cyclic, 1_000);
    expect(failure?.kind).toBe('validation');
    expect(failure?.summary.startsWith('rule_policy_unserializable')).toBe(true);
    expect(failure?.summary.length).toBeLessThanOrEqual(260);
  });

  it('stays total when the thrown value itself cannot be stringified (null prototype)', () => {
    const hostile = {
      toJSON(): never {
        throw Object.create(null);
      },
    };
    const failure = policySizeFailure(hostile, 1_000);
    expect(failure?.kind).toBe('validation');
    expect(failure?.summary).toBe('rule_policy_unserializable: thrown value is not printable');
  });

  it('reports BigInt and undefined the same way', () => {
    expect(policySizeFailure({ n: 1n }, 1_000)?.summary.startsWith('rule_policy_unserializable')).toBe(true);
    expect(policySizeFailure(undefined, 1_000)?.summary.startsWith('rule_policy_unserializable')).toBe(true);
  });
});

describe('Policy_Size_Budget derived from the real evaluator constants (Requirement 4.1)', () => {
  it('uses the overhead constant and the worst-case system prompt, not literals', () => {
    expect(buildEvaluatorWorstCaseSystemPrompt().length).toBeGreaterThan(10_000);
    // A 1,000,000-token window leaves the 200,000-char runaway ceiling as the cap: 0.8 x 200,000 - EVALUATOR_FIXED_OVERHEAD_CHARS.
    const cap = resolveEffectivePromptCap(
      { provider: 'test', model: 'big', contextWindowTokens: 1_000_000, maxOutputTokens: 8_000 },
      buildEvaluatorWorstCaseSystemPrompt(),
    );
    expect(cap.capChars).toBe(200_000);
    const budget = resolvePolicySizeBudget(cap.capChars, EVALUATOR_FIXED_OVERHEAD_CHARS);
    expect(budget).toBe(Math.floor((0.8 * 200_000 - EVALUATOR_FIXED_OVERHEAD_CHARS) / 100) * 100);
    const fixture = (buildWorstCaseArtifact({ policySizeBudgetChars: 62_000 }) as { rulePolicy: unknown }).rulePolicy;
    expect(JSON.stringify(fixture).length).toBe(62_000);
    expect(policySizeFailure(fixture, budget)).toBeNull();
  });
});

describe('the size gate does not apply to persisted artifacts (Requirement 4.5)', () => {
  const OVERSIZE_FOR_SMALL_WINDOW = 60_000;
  const smallWindowCap = resolveEffectivePromptCap(
    { provider: 'test', model: 'small', contextWindowTokens: 32_000, maxOutputTokens: 8_000 },
    buildEvaluatorWorstCaseSystemPrompt(),
  );
  const smallWindowBudget = resolvePolicySizeBudget(smallWindowCap.capChars, EVALUATOR_FIXED_OVERHEAD_CHARS);

  it('a 60,000-char rulePolicy is above the small-window budget, yet the persisted-artifact validator accepts it', () => {
    const artifact = buildWorstCaseArtifact({ policySizeBudgetChars: OVERSIZE_FOR_SMALL_WINDOW });
    const { rulePolicy } = artifact as { rulePolicy: unknown };
    expect(JSON.stringify(rulePolicy).length).toBe(OVERSIZE_FOR_SMALL_WINDOW);
    // Control: the generation gate WOULD reject this policy under the small window.
    expect(smallWindowBudget).toBeLessThan(OVERSIZE_FOR_SMALL_WINDOW);
    expect(policySizeFailure(rulePolicy, smallWindowBudget)?.summary.startsWith('rule_policy_too_large')).toBe(true);
    // The validator has no window input, so a persisted artifact is never size-gated.
    const validated = validateRulePolicyArtifactContent(artifact);
    expect(validated.ok).toBe(true);
  });

  it('the evaluator prompt builder still builds its prompt for that artifact within the 1M-window cap', () => {
    const artifact = buildWorstCaseArtifact({ policySizeBudgetChars: OVERSIZE_FOR_SMALL_WINDOW });
    const built = new EvaluatorPromptBuilder().buildPrompt(buildWorstCaseEvaluatorInput(artifact));
    const bigCap = resolveEffectivePromptCap(
      { provider: 'test', model: 'big', contextWindowTokens: 1_000_000, maxOutputTokens: 8_000 },
      built.systemPrompt,
    );
    expect(built.message.length).toBeGreaterThan(OVERSIZE_FOR_SMALL_WINDOW);
    expect(built.message.length).toBeLessThanOrEqual(bigCap.capChars);
  });
});
