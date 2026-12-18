/**
 * pipeline-prompt-capacity task 1.2 (red regression): the effective prompt cap
 * resolver (design D1). Expected module: adapter/context-budget.ts.
 *
 * Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5.
 */
import { describe, it, expect } from 'vitest';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import {
  CHARS_PER_ESTIMATED_TOKEN,
  resolveContextBudget,
  resolveEffectivePromptCap,
} from '../context-budget.js';

const CEILING = 200_000;
const REALISTIC_SYSTEM_PROMPT = 'You are the evaluator. Review the rule policy against the evidence. '.repeat(120);

function reference(window: number, maxOutput: number, systemPrompt: string): number {
  const { budgetTokens } = resolveContextBudget(window, maxOutput);
  const inputTokens = budgetTokens - estimateTextTokens(systemPrompt);
  return Math.min(CEILING, Math.max(0, Math.floor(inputTokens * CHARS_PER_ESTIMATED_TOKEN)));
}

describe('resolveEffectivePromptCap (pipeline-prompt-capacity)', () => {
  it('probes the chars-per-token ratio from pi-ai estimateTextTokens (currently 3.5)', () => {
    expect(CHARS_PER_ESTIMATED_TOKEN).toBeCloseTo(3.5, 10);
  });

  it('1,000,000-token window (the glm-5.3-flash profile) resolves to the runaway ceiling', () => {
    const cap = resolveEffectivePromptCap(
      { provider: 'zai', model: 'glm-5.3-flash', contextWindowTokens: 1_000_000, maxOutputTokens: 16_384 },
      REALISTIC_SYSTEM_PROMPT,
    );
    expect(cap.capChars).toBe(200_000);
    expect(cap.capSource).toBe('runaway_ceiling');
    expect(cap.contextWindowTokens).toBe(1_000_000);
  });

  it('32,000-token window resolves below the ceiling from the model window', () => {
    const cap = resolveEffectivePromptCap(
      { provider: 'p', model: 'm', contextWindowTokens: 32_000, maxOutputTokens: 8_000 },
      REALISTIC_SYSTEM_PROMPT,
    );
    expect(cap.capChars).toBeLessThan(CEILING);
    expect(cap.capSource).toBe('model_window');
    expect(cap.capChars).toBe(reference(32_000, 8_000, REALISTIC_SYSTEM_PROMPT));
    expect(cap.contextWindowTokens).toBe(32_000);
  });

  it('unknown window (null model info) falls back to the ceiling and says so', () => {
    const cap = resolveEffectivePromptCap(null, REALISTIC_SYSTEM_PROMPT);
    expect(cap.capChars).toBe(200_000);
    expect(cap.capSource).toBe('runaway_ceiling');
    expect(cap.contextWindowTokens).toBeNull();
  });

  it('model info without contextWindowTokens is an unknown window', () => {
    const cap = resolveEffectivePromptCap({ provider: 'p', model: 'm' }, REALISTIC_SYSTEM_PROMPT);
    expect(cap.capChars).toBe(200_000);
    expect(cap.capSource).toBe('runaway_ceiling');
    expect(cap.contextWindowTokens).toBeNull();
  });

  it('tiny window with a huge system prompt yields capChars 0 from the model window (task 2.3)', () => {
    const hugeSystemPrompt = 'rule '.repeat(10_000);
    const cap = resolveEffectivePromptCap(
      { provider: 'p', model: 'm', contextWindowTokens: 4_000, maxOutputTokens: 1_000 },
      hugeSystemPrompt,
    );
    expect(cap.capChars).toBe(0);
    expect(cap.capSource).toBe('model_window');
  });
});

/** Smallest 'x'-run whose estimated token count is exactly `tokens` (derived, not hard-coded). */
function promptWithTokens(tokens: number): string {
  if (tokens <= 0) return '';
  for (let n = Math.max(1, Math.floor(tokens * CHARS_PER_ESTIMATED_TOKEN) - 8); n < tokens * 8; n += 1) {
    const candidate = 'x'.repeat(n);
    if (estimateTextTokens(candidate) === tokens) return candidate;
  }
  throw new Error(`no prompt estimates to exactly ${tokens} tokens`);
}

describe('resolveEffectivePromptCap boundaries (Requirement 2.4, task 2.3)', () => {
  const WINDOW = 100_000;
  const MAX_OUTPUT = 0;
  const { budgetTokens } = resolveContextBudget(WINDOW, MAX_OUTPUT);
  const resolveWith = (inputTokens: number) => {
    const systemPrompt = promptWithTokens(budgetTokens - inputTokens);
    expect(budgetTokens - estimateTextTokens(systemPrompt)).toBe(inputTokens);
    return resolveEffectivePromptCap(
      { provider: 'p', model: 'm', contextWindowTokens: WINDOW, maxOutputTokens: MAX_OUTPUT },
      systemPrompt,
    );
  };

  it('inputTokens exactly 0 → capChars 0 from the model window', () => {
    const cap = resolveWith(0);
    expect(cap.capChars).toBe(0);
    expect(cap.capSource).toBe('model_window');
  });

  it('inputTokens exactly 1 → floor(1 × chars-per-token) from the model window', () => {
    const cap = resolveWith(1);
    expect(cap.capChars).toBe(Math.floor(CHARS_PER_ESTIMATED_TOKEN));
    expect(cap.capChars).toBeGreaterThan(0);
    expect(cap.capSource).toBe('model_window');
  });

  it('negative inputTokens → capChars 0 (never negative) from the model window', () => {
    for (const inputTokens of [-1, -250]) {
      const cap = resolveWith(inputTokens);
      expect(cap.capChars).toBe(0);
      expect(Object.is(cap.capChars, -0)).toBe(false);
      expect(cap.capSource).toBe('model_window');
    }
  });

  it('window no larger than maxOutput (budgetTokens 0) → capChars 0 from the model window', () => {
    expect(resolveContextBudget(4_000, 4_000).budgetTokens).toBe(0);
    expect(resolveContextBudget(4_000, 9_000).budgetTokens).toBe(0);
    for (const maxOutputTokens of [4_000, 9_000]) {
      const cap = resolveEffectivePromptCap(
        { provider: 'p', model: 'm', contextWindowTokens: 4_000, maxOutputTokens },
        '',
      );
      expect(cap.capChars).toBe(0);
      expect(cap.capSource).toBe('model_window');
    }
  });

  it('window-derived value exactly equal to the ceiling ties to runaway_ceiling', () => {
    const tieTokens = Math.ceil(CEILING / CHARS_PER_ESTIMATED_TOKEN);
    // Preconditions: tieTokens is the smallest input that reaches the ceiling, and it lands exactly on it.
    expect(Math.floor(tieTokens * CHARS_PER_ESTIMATED_TOKEN)).toBe(CEILING);
    expect(Math.floor((tieTokens - 1) * CHARS_PER_ESTIMATED_TOKEN)).toBeLessThan(CEILING);

    const tie = resolveWith(tieTokens);
    expect(tie.capChars).toBe(CEILING);
    expect(tie.capSource).toBe('runaway_ceiling');

    const justBelow = resolveWith(tieTokens - 1);
    expect(justBelow.capChars).toBe(Math.floor((tieTokens - 1) * CHARS_PER_ESTIMATED_TOKEN));
    expect(justBelow.capChars).toBeLessThan(CEILING);
    expect(justBelow.capSource).toBe('model_window');
  });
});
