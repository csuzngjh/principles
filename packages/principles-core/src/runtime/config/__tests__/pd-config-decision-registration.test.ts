import { it, expect } from 'vitest';
import { validatePdConfig, computeEffectivePdConfig, redactPdConfig } from '../index.js';

it('requires independent explicit host grants and preserves an empty disable list', () => {
  const base = computeEffectivePdConfig(null).config;
  expect(base.decisionRegistration).toBeUndefined();
  expect(redactPdConfig(computeEffectivePdConfig(null)).decisionRegistration).toBeUndefined();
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
