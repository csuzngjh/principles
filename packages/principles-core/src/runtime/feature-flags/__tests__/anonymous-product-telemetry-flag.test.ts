import { describe, it, expect } from 'vitest';
import { DEFAULT_FEATURE_FLAGS, computeEffectiveFlags } from '../feature-flag-contract.js';
import { QUIET_FLAG_LIFECYCLE } from '../feature-flag-lifecycle.js';
import { computeFeatureFlagsFromConfig, isFeatureEnabled } from '../../config/pd-config-feature-flags.js';
import type { EffectivePdConfig } from '../../config/pd-config-types.js';

const FLAG_ID = 'anonymous_product_telemetry';

function effectiveConfigWithFeatures(features: Record<string, unknown>): EffectivePdConfig {
  return { config: { features } } as unknown as EffectivePdConfig;
}

describe('anonymous_product_telemetry flag retirement (Clean-Slate Batch 3)', () => {
  it('is no longer registered in DEFAULT_FEATURE_FLAGS or QUIET_FLAG_LIFECYCLE', () => {
    expect(DEFAULT_FEATURE_FLAGS.find((f) => f.id === FLAG_ID)).toBeUndefined();
    expect(Object.hasOwn(QUIET_FLAG_LIFECYCLE, FLAG_ID)).toBe(false);
  });

  it('legacy config overrides emit unknown flag ignored without enabling the removed flag', () => {
    const r = computeEffectiveFlags(
      { [FLAG_ID]: { category: 'quiet', enabled: true } },
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/feature-flags.yaml',
    );
    expect(Object.hasOwn(r.flags, FLAG_ID)).toBe(false);
    expect(r.warnings).toContain(`flag '${FLAG_ID}': unknown flag ignored`);

    const prod = computeFeatureFlagsFromConfig(effectiveConfigWithFeatures({
      [FLAG_ID]: { category: 'quiet', enabled: true },
    }));
    expect(isFeatureEnabled(prod, FLAG_ID)).toBe(false);
    expect(prod.warnings).toContain(`feature '${FLAG_ID}': unknown flag ignored (not a registered capability)`);
  });
});
