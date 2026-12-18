/**
 * Dedicated adapter configuration for the owner-brief stage (S6).
 *
 * Two adapter settings would silently change what the model sees or how many
 * model calls one logical call costs:
 *  - a profile-level `systemPrompt` is appended after the run's own system prompt
 *    (mergeSystemPromptLayers), so the owner-brief prompts would no longer reach
 *    the model verbatim;
 *  - `maxRepairAttempts` lets the adapter re-ask the model after a schema miss,
 *    which the call budget (briefer x1 + reviewer x1 + rewrite x1) does not count.
 */
import { describe, it, expect } from 'vitest';
import { PiAiRuntimeAdapter, type PiAiRuntimeAdapterConfig } from '../../../adapter/pi-ai-runtime-adapter.js';
import { ownerBriefAdapterConfig } from '../../owner-brief/owner-brief-adapter-config.js';

const base: PiAiRuntimeAdapterConfig = {
  provider: 'openrouter',
  model: 'some/model',
  apiKeyEnv: 'SOME_KEY_ENV',
  baseUrl: 'https://example.invalid/v1',
  timeoutMs: 90_000,
  maxRetries: 2,
  maxTokens: 4000,
  maxRepairAttempts: 3,
  systemPrompt: 'profile-level instructions that must not reach the owner-brief prompts',
  outputPathStrategy: 'tool_call_first',
};

describe('ownerBriefAdapterConfig', () => {
  it('turns structured-output repair off and drops the profile system prompt', () => {
    const config = ownerBriefAdapterConfig(base);
    expect(config.maxRepairAttempts).toBe(0);
    expect(Object.hasOwn(config, 'systemPrompt')).toBe(false);
  });

  it('keeps every other setting (same provider and model: briefer and reviewer share one profile)', () => {
    const { maxRepairAttempts: _r, systemPrompt: _s, ...kept } = base;
    const config = ownerBriefAdapterConfig(base);
    expect(config).toMatchObject({...kept, maxRetries:0, outputPathStrategy:'free_form_only'});
  });

  it('does not mutate its input', () => {
    const snapshot = JSON.stringify(base);
    ownerBriefAdapterConfig(base);
    expect(JSON.stringify(base)).toBe(snapshot);
  });

  it('works when the input has neither setting', () => {
    const config = ownerBriefAdapterConfig({ provider: 'p', model: 'm', apiKeyEnv: 'K' });
    expect(config.maxRepairAttempts).toBe(0);
    expect(Object.hasOwn(config, 'systemPrompt')).toBe(false);
  });

  it('produces a configuration the real adapter accepts', () => {
    expect(() => new PiAiRuntimeAdapter(ownerBriefAdapterConfig(base))).not.toThrow();
  });
});
