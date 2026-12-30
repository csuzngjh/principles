import { describe, expect, it } from 'vitest';
import {
  computeEffectivePdConfig,
  validatePdConfig,
  type PdConfig,
} from '../index.js';
import { DEFAULT_CONTEXT_INJECTION } from '../pd-config-defaults.js';

function makeValidConfig(
  contextInjection?: PdConfig['contextInjection'],
): PdConfig {
  return {
    version: 1,
    features: {
      prompt: { category: 'core', enabled: true },
      code_tool_hook: { category: 'core', enabled: true },
      defer_archive: { category: 'core', enabled: true },
      correction_observer: { category: 'quiet', enabled: true },
      gfi: { category: 'quiet', enabled: false },
      nocturnal: { category: 'gone', enabled: false },
    },
    runtimeProfiles: {
      'openclaw.default': { type: 'openclaw', source: 'default' },
    },
    internalAgents: {
      defaultRuntime: 'openclaw.default',
      agents: {
        diagnostician: { enabled: true },
        dreamer: { enabled: true },
        scribe: { enabled: true },
        artificer: { enabled: true },
        philosopher: { enabled: false },
        evaluator: { enabled: false },
        rolloutReviewer: { enabled: false },
        correctionObserver: { enabled: false },
        signalCollector: { enabled: false },
      },
    },
    ui: { diagnostics: { mode: 'simple' } },
    ...(contextInjection ? { contextInjection } : {}),
  };
}

describe('contextInjection.dualSlotAppendContext config', () => {
  it('defaults to on in DEFAULT_CONTEXT_INJECTION and computeEffectivePdConfig', () => {
    expect(DEFAULT_CONTEXT_INJECTION.dualSlotAppendContext).toBe('on');
    const effective = computeEffectivePdConfig(makeValidConfig());
    expect(effective.resolvedContextInjection.dualSlotAppendContext).toBe('on');
  });

  it('accepts off, shadow, and on modes', () => {
    for (const mode of ['off', 'shadow', 'on'] as const) {
      const cfg = makeValidConfig({ dualSlotAppendContext: mode });
      const validation = validatePdConfig(cfg);
      expect(validation.ok).toBe(true);
      const effective = computeEffectivePdConfig(cfg);
      expect(effective.resolvedContextInjection.dualSlotAppendContext).toBe(mode);
    }
  });

  it('rejects invalid dualSlotAppendContext values', () => {
    const cfg = makeValidConfig({
      dualSlotAppendContext: 'invalid' as unknown as 'on',
    });
    const validation = validatePdConfig(cfg);
    expect(validation).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([
        expect.objectContaining({ path: 'contextInjection.dualSlotAppendContext' }),
      ]),
    });
  });
});
