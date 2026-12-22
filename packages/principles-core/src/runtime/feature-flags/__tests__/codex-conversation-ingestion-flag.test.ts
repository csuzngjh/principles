import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FEATURE_FLAGS,
  computeEffectiveFlags,
} from '../feature-flag-contract.js';
import { QUIET_FLAG_LIFECYCLE } from '../feature-flag-lifecycle.js';
import { computeFeatureFlagsFromConfig, isFeatureEnabled } from '../../config/pd-config-feature-flags.js';
import { computeEffectivePdConfig } from '../../config/pd-config-effective.js';

/**
 * codex_conversation_ingestion registration contract (Codex Governance
 * Closure Slice A; SPEC rev 2 §17, ADR-0020 §11.2).
 */

describe('codex_conversation_ingestion flag retirement (Clean-Slate Batch 1)', () => {
  it('is no longer registered in DEFAULT_FEATURE_FLAGS or QUIET_FLAG_LIFECYCLE', () => {
    const flag = DEFAULT_FEATURE_FLAGS.find((entry) => entry.id === 'codex_conversation_ingestion');
    expect(flag).toBeUndefined();
    expect(Object.hasOwn(QUIET_FLAG_LIFECYCLE, 'codex_conversation_ingestion')).toBe(false);
  });

  it('is absent from pure default flags and stale overrides emit unknown flag ignored', () => {
    const effective = computeEffectivePdConfig(null);
    const flags = computeFeatureFlagsFromConfig(effective);
    expect(isFeatureEnabled(flags, 'codex_conversation_ingestion')).toBe(false);
    expect(Object.hasOwn(flags.flags, 'codex_conversation_ingestion')).toBe(false);

    const configPath = '/workspace/.pd/config.yaml';
    const staleDisabled = computeEffectiveFlags({ codex_conversation_ingestion: { enabled: false } }, DEFAULT_FEATURE_FLAGS, configPath);
    expect(Object.hasOwn(staleDisabled.flags, 'codex_conversation_ingestion')).toBe(false);
    expect(staleDisabled.warnings).toContain("flag 'codex_conversation_ingestion': unknown flag ignored");

    const staleEnabled = computeEffectiveFlags({ codex_conversation_ingestion: { enabled: true } }, DEFAULT_FEATURE_FLAGS, configPath);
    expect(Object.hasOwn(staleEnabled.flags, 'codex_conversation_ingestion')).toBe(false);
    expect(staleEnabled.warnings).toContain("flag 'codex_conversation_ingestion': unknown flag ignored");
  });
});
