import { it, expect } from 'vitest';
import { validatePdConfig, computeEffectivePdConfig, redactPdConfig, getDefaultPdConfig } from '../index.js';

it('defaults fresh and legacy configs to the three supported hosts without sharing arrays', () => {
  const enabledHosts = ['codex', 'openclaw', 'workbuddy'];
  const fresh = getDefaultPdConfig();
  expect(fresh.decisionRegistration).toEqual({ enabledHosts });
  expect(computeEffectivePdConfig(null).config.decisionRegistration).toEqual({ enabledHosts });
  expect(redactPdConfig(computeEffectivePdConfig(null)).decisionRegistration).toEqual({ enabledHosts });
  fresh.decisionRegistration?.enabledHosts.splice(0);
  expect(getDefaultPdConfig().decisionRegistration).toEqual({ enabledHosts });

  // Real legacy config omits the optional field entirely.
  delete fresh.decisionRegistration;
  const legacy = validatePdConfig(fresh);
  expect(legacy.ok).toBe(true);
  if (!legacy.ok) throw new Error('legacy config should validate');
  expect(legacy.value.decisionRegistration).toBeUndefined();
  const effective = computeEffectivePdConfig(legacy.value);
  expect(effective.config.decisionRegistration).toEqual({ enabledHosts });
  const redacted = redactPdConfig(effective);
  redacted.decisionRegistration?.enabledHosts.splice(0);
  expect(effective.config.decisionRegistration).toEqual({ enabledHosts });
  effective.config.decisionRegistration?.enabledHosts.splice(0);
  expect(computeEffectivePdConfig(legacy.value).config.decisionRegistration).toEqual({ enabledHosts });
});

it('preserves explicit per-host opt-out and subset, and rejects invalid host lists', () => {
  const base = computeEffectivePdConfig(null).config;
  for (const enabledHosts of [[], ['workbuddy'], ['codex', 'openclaw', 'workbuddy']]) {
    const result = validatePdConfig({ ...base, decisionRegistration: { enabledHosts } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const effective = computeEffectivePdConfig(result.value);
      expect(effective.config.decisionRegistration).toEqual({ enabledHosts });
      const redacted = redactPdConfig(effective);
      expect(redacted.decisionRegistration).toEqual({ enabledHosts });
      redacted.decisionRegistration?.enabledHosts.push('openclaw');
      expect(effective.config.decisionRegistration?.enabledHosts).toEqual(enabledHosts);
    }
  }
  for (const decisionRegistration of [null, {}, { enabledHosts: true }, { enabledHosts: ['all'] },
    { enabledHosts: ['codex', 'codex'] }, { enabledHosts: [], extra: true }]) {
    expect(validatePdConfig({ ...base, decisionRegistration }).ok).toBe(false);
  }
});
