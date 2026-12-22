import { describe, it, expect } from 'vitest';
import { DEFAULT_FEATURE_FLAGS, computeEffectiveFlags } from '../feature-flag-contract.js';
import { computeFeatureFlagsFromConfig, isFeatureEnabled } from '../../config/pd-config-feature-flags.js';
import type { EffectivePdConfig } from '../../config/pd-config-types.js';

const DIAG_PERSIST_FLAG_ID = 'pain_diagnosis_persistence';
const SELF_REPORT_FLAG_ID = 'principle_receipt_self_report';

function effectiveConfigWithFeatures(features: Record<string, unknown>): EffectivePdConfig {
  return { config: { features } } as unknown as EffectivePdConfig;
}

describe('pain_diagnosis_persistence & principle_receipt_self_report graduation (Clean-Slate Batch 2)', () => {
  it('neither retired flag is registered in DEFAULT_FEATURE_FLAGS', () => {
    expect(DEFAULT_FEATURE_FLAGS.find((f) => f.id === DIAG_PERSIST_FLAG_ID)).toBeUndefined();
    expect(DEFAULT_FEATURE_FLAGS.find((f) => f.id === SELF_REPORT_FLAG_ID)).toBeUndefined();
  });

  it('stale .pd/config.yaml overrides emit unknown flag ignored warnings without throwing', () => {
    const r = computeEffectiveFlags(
      {
        [DIAG_PERSIST_FLAG_ID]: { category: 'quiet', enabled: false },
        [SELF_REPORT_FLAG_ID]: { category: 'quiet', enabled: true },
      },
      DEFAULT_FEATURE_FLAGS,
      '/test/.pd/config.yaml',
    );
    expect(Object.hasOwn(r.flags, DIAG_PERSIST_FLAG_ID)).toBe(false);
    expect(Object.hasOwn(r.flags, SELF_REPORT_FLAG_ID)).toBe(false);
    expect(r.warnings).toContain(`flag '${DIAG_PERSIST_FLAG_ID}': unknown flag ignored`);
    expect(r.warnings).toContain(`flag '${SELF_REPORT_FLAG_ID}': unknown flag ignored`);

    const prod = computeFeatureFlagsFromConfig(effectiveConfigWithFeatures({
      [DIAG_PERSIST_FLAG_ID]: { category: 'quiet', enabled: true },
      [SELF_REPORT_FLAG_ID]: { category: 'quiet', enabled: false },
    }));
    expect(isFeatureEnabled(prod, DIAG_PERSIST_FLAG_ID)).toBe(false);
    expect(isFeatureEnabled(prod, SELF_REPORT_FLAG_ID)).toBe(false);
    expect(prod.warnings).toContain(`feature '${DIAG_PERSIST_FLAG_ID}': unknown flag ignored (not a registered capability)`);
    expect(prod.warnings).toContain(`feature '${SELF_REPORT_FLAG_ID}': unknown flag ignored (not a registered capability)`);
  });
});
