import { describe, expect, it } from 'vitest';
import { decodeWorkbuddyInput } from '../src/codec/index.js';
import { getPromptModelCatalog, promptBudgetCharsForContextWindow, resolvePromptBudget } from '@principles/core/runtime';

/**
 * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §5.3 (WorkBuddy): `model` is an
 * OBSERVED OPTIONAL field of the frozen host contract — the only model
 * identity this host exposes; no capacity field exists. Consumed softly:
 * absent or malformed → undefined → fixed-budget fallback (SPEC §8.6:
 * metadata failure must never block the host conversation). Dynamic support
 * is catalog-unambiguous-match-only — never a guessed capacity. v0.3 adds the
 * `pi_catalog_model_id` tier: a name-only id the catalog answers unanimously
 * derives a real window, while any disagreement stays on the honest fallback.
 */

function userPromptPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'wb-session-1',
    transcript_path: null,
    generation_id: 'wb-gen-1',
    cwd: 'D:\\ws\\workbuddy-demo',
    permission_mode: 'default',
    prompt: '帮我检查这个仓库',
    ...overrides,
  };
}

describe('WorkBuddy decoder carries optional model identity (soft, non-blocking)', () => {
  it('a present model string rides the context under modelContext.modelId', () => {
    const event = decodeWorkbuddyInput(userPromptPayload({ model: 'glm-4.7' }));
    expect(event.context.modelContext?.modelId).toBe('glm-4.7');
  });

  it('absent model → no modelContext at all (fixed-budget semantics)', () => {
    const event = decodeWorkbuddyInput(userPromptPayload());
    expect(event.context.modelContext).toBeUndefined();
  });

  it('empty-string and non-string model values degrade to undefined WITHOUT failing the hook (§8.6)', () => {
    const empty = decodeWorkbuddyInput(userPromptPayload({ model: '' }));
    expect(empty.context.modelContext).toBeUndefined();
    const nonString = decodeWorkbuddyInput(userPromptPayload({ model: 12345 }));
    expect(nonString.context.modelContext).toBeUndefined();
  });

  it('tool events carry the same optional identity', () => {
    const event = decodeWorkbuddyInput({
      hook_event_name: 'PreToolUse',
      session_id: 'wb-session-1',
      transcript_path: null,
      generation_id: 'wb-gen-2',
      cwd: 'D:\\ws\\workbuddy-demo',
      permission_mode: 'default',
      tool_name: 'Read',
      tool_input: { path: 'D:\\ws\\workbuddy-demo\\README.md' },
      call_id: 'wb-call-1',
      model: 'claude-sonnet-4-5',
    });
    expect(event.context.modelContext?.modelId).toBe('claude-sonnet-4-5');
  });

  it('v3 derivation: multi-provider ids use conservative min, unknown ids fall back honestly (AC-04)', () => {
    // gpt-5.1 exists across multiple providers (min 128000) — conservative min
    // avoids legacy fallback while never over-allocating.
    const event = decodeWorkbuddyInput(userPromptPayload({ model: 'gpt-5.1' }));
    const catalog = getPromptModelCatalog();
    const minWindow = Math.min(...catalog.byModelId('gpt-5.1').map((e) => e.contextWindowTokens));
    const resolution = resolvePromptBudget({
      modelIdentity: { modelId: event.context.modelContext?.modelId },
      catalog,
    });
    expect(resolution.capacitySource).toBe('pi_catalog_model_id');
    expect(resolution.capacityStatus).toBe('confirmed');
    expect(resolution.contextWindowTokens).toBe(minWindow);
    expect(resolution.budgetChars).toBe(promptBudgetCharsForContextWindow(minWindow));

    // Truly unknown model id still degrades honestly to fallback (10000).
    const unknown = resolvePromptBudget({
      modelIdentity: { modelId: 'no-such-workbuddy-model' },
      catalog,
    });
    expect(unknown.budgetChars).toBe(10_000);
    expect(unknown.capacitySource).toBe('legacy_fallback');
    expect(unknown.capacityStatus).toBe('unknown');
    expect(unknown.fallbackReason).toBe('catalog_no_match_for_model_id');

    // Unanimous 1M id caps at the 16000 cognitive ceiling.
    const unanimous = resolvePromptBudget({
      modelIdentity: { modelId: 'claude-opus-5' },
      catalog,
    });
    expect(unanimous.capacitySource).toBe('pi_catalog_model_id');
    expect(unanimous.capacityStatus).toBe('confirmed');
    expect(unanimous.contextWindowTokens).toBe(1_000_000);
    expect(unanimous.budgetChars).toBe(promptBudgetCharsForContextWindow(1_000_000));
    expect(unanimous.fallbackReason).toBeUndefined();
  });
});
