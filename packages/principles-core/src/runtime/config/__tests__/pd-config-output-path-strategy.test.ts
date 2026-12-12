/**
 * runtimeProfiles.*.outputPathStrategy plumbing tests (WP-A0).
 * The value set is the PiAiRuntimeAdapter contract exactly; absent means the
 * historical tool_call_first default.
 */
import { describe, it, expect } from 'vitest';
import { validatePdConfig } from '../pd-config-validate.js';
import { computeEffectivePdConfig, PD_CONFIG_VERSION } from '../index.js';
import { createAdapterConfigFromProfile } from '../pd-config-agent-binding.js';
import { isRuntimeConfigError, resolveRuntimeConfigForAgent } from '../../pain-signal-runtime-factory.js';

function makeRawConfig(outputPathStrategy?: unknown): Record<string, unknown> {
  return {
    version: PD_CONFIG_VERSION,
    features: {},
    runtimeProfiles: {
      'pd.test': {
        type: 'pi-ai',
        provider: 'zai',
        model: 'glm-5.3-flash',
        apiKeyEnv: 'ZAI_API_KEY',
        baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
        ...(outputPathStrategy !== undefined ? { outputPathStrategy } : {}),
      },
    },
    internalAgents: {
      defaultRuntime: 'pd.test',
      agents: { diagnostician: { enabled: true } },
    },
  };
}

describe('runtime profile outputPathStrategy', () => {
  it.each(['tool_call_first', 'json_mode_first', 'free_form_only'] as const)('validatePdConfig accepts %s and preserves it', (value) => {
    const result = validatePdConfig(makeRawConfig(value));
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.value.runtimeProfiles['pd.test']).toMatchObject({ outputPathStrategy: value });
  });

  it('validatePdConfig rejects an unknown strategy with a structured path error', () => {
    const result = validatePdConfig(makeRawConfig('tools_or_json'));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.path.endsWith('.outputPathStrategy'))).toBe(true);
    expect(result.errors.some((e) => e.nextAction.includes('outputPathStrategy'))).toBe(true);
  });

  it('createAdapterConfigFromProfile carries the configured strategy', () => {
    const validated = validatePdConfig(makeRawConfig('json_mode_first'));
    if (!validated.ok) throw new Error(JSON.stringify(validated.errors));
    const effective = computeEffectivePdConfig(validated.value);
    const profile = effective.config.runtimeProfiles['pd.test'];
    if (!profile) throw new Error('missing pd.test profile');
    const adapterConfig = createAdapterConfigFromProfile(profile, '/tmp/workspace');
    expect(adapterConfig.outputPathStrategy).toBe('json_mode_first');
  });

  it('resolveRuntimeConfigForAgent surfaces the configured strategy on RuntimeConfig', () => {
    const validated = validatePdConfig(makeRawConfig('free_form_only'));
    if (!validated.ok) throw new Error(JSON.stringify(validated.errors));
    const effective = computeEffectivePdConfig(validated.value);
    const resolved = resolveRuntimeConfigForAgent(effective, 'diagnostician', {
      getEnvVar: (name) => (name === 'ZAI_API_KEY' ? 'test-key' : undefined),
    });
    if (isRuntimeConfigError(resolved)) throw new Error(JSON.stringify(resolved));
    expect(resolved.outputPathStrategy).toBe('free_form_only');
  });

  it('omits outputPathStrategy when the profile omits it, preserving the adapter default', () => {
    const validated = validatePdConfig(makeRawConfig());
    if (!validated.ok) throw new Error(JSON.stringify(validated.errors));
    const effective = computeEffectivePdConfig(validated.value);
    const profile = effective.config.runtimeProfiles['pd.test'];
    if (!profile) throw new Error('missing pd.test profile');
    const adapterConfig = createAdapterConfigFromProfile(profile, '/tmp/workspace');
    expect(Object.hasOwn(adapterConfig, 'outputPathStrategy')).toBe(false);
  });
});
