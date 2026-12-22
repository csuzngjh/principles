import { describe, it, expect } from 'vitest';
import { DEFAULT_FEATURE_FLAGS, computeEffectiveFlags } from '../feature-flag-contract.js';
import { computeFeatureFlagsFromConfig, isFeatureEnabled } from '../../config/pd-config-feature-flags.js';
import type { EffectivePdConfig } from '../../config/pd-config-types.js';

const INTENT_FLAG_ID = 'intent_engineering';

function effectiveConfigWithFeatures(features: Record<string, unknown>): EffectivePdConfig {
  return { config: { features } } as unknown as EffectivePdConfig;
}

describe('intent_engineering flag graduation (Clean-Slate Batch 2)', () => {
  it('is no longer registered in DEFAULT_FEATURE_FLAGS', () => {
    expect(DEFAULT_FEATURE_FLAGS.find((f) => f.id === INTENT_FLAG_ID)).toBeUndefined();
  });

  it('legacy config overrides emit unknown flag ignored without throwing', () => {
    const r = computeEffectiveFlags(
      { [INTENT_FLAG_ID]: { category: 'quiet', enabled: false } },
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/config.yaml',
    );
    expect(Object.hasOwn(r.flags, INTENT_FLAG_ID)).toBe(false);
    expect(r.warnings).toContain(`flag '${INTENT_FLAG_ID}': unknown flag ignored`);

    const prod = computeFeatureFlagsFromConfig(effectiveConfigWithFeatures({
      [INTENT_FLAG_ID]: { category: 'quiet', enabled: true },
    }));
    expect(isFeatureEnabled(prod, INTENT_FLAG_ID)).toBe(false);
    expect(prod.warnings).toContain(`feature '${INTENT_FLAG_ID}': unknown flag ignored (not a registered capability)`);
  });
});