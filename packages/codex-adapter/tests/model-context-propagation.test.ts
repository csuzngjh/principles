import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { decodeCodexInput } from '../src/codec/index.js';
import { getPromptModelCatalog, promptBudgetCharsForContextWindow, resolvePromptBudget } from '@principles/core/runtime';

/**
 * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §5.2 (Codex): the decoder keeps the
 * VALIDATED `model` identity on the unified context (was: checked then
 * discarded); the id is an identity string, never a capacity — the budget
 * resolver decides via the installed catalog, falling back to the fixed
 * budget on unknown/ambiguous ids. Model metadata must not block the hook
 * or touch tool allow/deny decisions.
 */

const fixturesDir = path.resolve(__dirname, 'fixtures', 'g1-contract', 'hook-payloads', 'v0.162.1');

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(fixturesDir, name), 'utf8'));
}

describe('Codex decoder carries model identity for the model-aware budget', () => {
  it('every decoded event carries the validated model id under context.modelContext', () => {
    for (const name of [
      '01-session-start.json',
      '02-user-prompt-submit.json',
      '03-pre-tool-use.json',
      '04-post-tool-use.json',
      '05-stop.json',
    ]) {
      const event = decodeCodexInput(fixture(name));
      expect(event.context.modelContext?.modelId, name).toBe('gpt-6-astra');
    }
  });

  it('model identity is nested only — no stray flat field on the context', () => {
    const event = decodeCodexInput(fixture('02-user-prompt-submit.json'));
    expect(Object.hasOwn(event.context, 'modelId')).toBe(false);
    expect(Object.hasOwn(event.context, 'modelContext')).toBe(true);
  });

  it('a missing model still fails the frozen contract (rc-3, unchanged gate)', () => {
    const payload = fixture('02-user-prompt-submit.json') as Record<string, unknown>;
    delete payload.model;
    expect(() => decodeCodexInput(payload)).toThrow(/model/);
  });

  it('v3 conservative derivation: multi-provider Codex model id uses min(contextWindowTokens) instead of degrading to fallback', () => {
    // gpt-6-astra exists under azure/openai (272000) AND cloudflare-ai-gateway/
    // github-copilot/opencode (1050000) — conservative minimum (272000) guarantees
    // we never over-allocate while avoiding the legacy fallback penalty.
    const event = decodeCodexInput(fixture('02-user-prompt-submit.json'));
    const catalog = getPromptModelCatalog();
    const minWindow = Math.min(...catalog.byModelId(event.context.modelContext!.modelId!).map((e) => e.contextWindowTokens));
    const resolution = resolvePromptBudget({
      modelIdentity: { modelId: event.context.modelContext?.modelId },
      catalog,
    });
    expect(resolution.capacitySource).toBe('pi_catalog_model_id');
    expect(resolution.capacityStatus).toBe('confirmed');
    expect(resolution.contextWindowTokens).toBe(minWindow);
    expect(resolution.budgetChars).toBe(promptBudgetCharsForContextWindow(minWindow));
    expect(resolution.fallbackReason).toBeUndefined();

    // Truly unknown model id still degrades honestly to fallback (10000).
    const unknown = resolvePromptBudget({
      modelIdentity: { modelId: 'no-such-codex-model' },
      catalog,
    });
    expect(unknown.budgetChars).toBe(10_000);
    expect(unknown.capacitySource).toBe('legacy_fallback');
    expect(unknown.fallbackReason).toBe('catalog_no_match_for_model_id');
  });

  it('v0.3 derivation: a catalog-unanimous model id without a provider uses the derived window (own source label)', () => {
    const payload = fixture('02-user-prompt-submit.json') as Record<string, unknown>;
    payload.model = 'claude-opus-5';
    const event = decodeCodexInput(payload);
    const resolution = resolvePromptBudget({
      modelIdentity: { modelId: event.context.modelContext?.modelId },
      catalog: getPromptModelCatalog(),
    });
    // claude-opus-5 is unanimous across all providers (contextWindow 1000000) in
    // pi-ai 1.11.0. The Codex hook contract carries NO provider identity, so this
    // is the weaker `pi_catalog_model_id` tier: the catalog has exactly one
    // answer, the source label records the weaker basis, and the Owner's tier-0
    // declaration remains the override for a custom endpoint.
    expect(resolution.capacitySource).toBe('pi_catalog_model_id');
    expect(resolution.capacityStatus).toBe('confirmed');
    expect(resolution.contextWindowTokens).toBe(1_000_000);
    expect(resolution.budgetChars).toBe(promptBudgetCharsForContextWindow(1_000_000));
    expect(resolution.fallbackReason).toBeUndefined();
  });
});
