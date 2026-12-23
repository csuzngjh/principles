import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FEATURE_FLAGS,
  computeEffectiveFlags,
} from '../feature-flag-contract.js';
import { QUIET_FLAG_LIFECYCLE } from '../feature-flag-lifecycle.js';
import { computeFeatureFlagsFromConfig, isFeatureEnabled } from '../../config/pd-config-feature-flags.js';
import { computeEffectivePdConfig } from '../../config/pd-config-effective.js';

/**
 * owner_brief_generation registration contract.
 *
 * The flag gates the Owner-brief generation stage (extra model calls per
 * pending approval subject). Phase 1 registers it KEEP_QUIET and default OFF with
 * no production consumer yet: the scan and the lease scope that will read it
 * land in a later phase.
 */

const FLAG_ID = 'owner_brief_generation';

describe('owner_brief_generation flag registration', () => {
  it('is registered quiet and default-ON in the flag SSoT', () => {
    const flag = DEFAULT_FEATURE_FLAGS.find((entry) => entry.id === FLAG_ID);
    expect(flag).toBeDefined();
    expect(flag).toMatchObject({ category: 'quiet', enabled: true, since: '2026-12-17' });
    expect(flag?.description).toMatch(/model call/i);
  });

  it('has a complete KEEP_QUIET lifecycle census entry stating the cost-control rationale', () => {
    const entry = QUIET_FLAG_LIFECYCLE[FLAG_ID];
    expect(entry).toBeDefined();
    if (entry === undefined) throw new Error('census entry missing');
    expect(entry.decision).toBe('KEEP_QUIET');
    expect(entry.consumers.some((c) => c.includes('internalization-consumer-cycle') && c.includes('pd-console'))).toBe(true);
    expect(entry.decided).toBe('2026-12-17');
    expect(entry.evidence).toMatch(/Purpose/);
    expect(entry.evidence).toMatch(/Default/);
    expect(entry.evidence).toMatch(/Rollback/);
    expect(entry.evidence).toMatch(/model call/i);
    expect(entry.graduationCriteria).toMatch(/Owner/);
    expect(entry.retirementCriteria).toMatch(/templated/i);
    expect(entry.retirementCriteria).toMatch(/Owner/);
  });

  it('census records the 2026-12-22 default-on decision as TAKEN, never as a pending graduation criterion (review F2)', () => {
    const entry = QUIET_FLAG_LIFECYCLE[FLAG_ID];
    expect(entry).toBeDefined();
    if (entry === undefined) throw new Error('census entry missing');
    // The evidence text carries the directive date and the ON default...
    expect(entry.evidence).toContain('2026-12-22');
    expect(entry.evidence).toMatch(/Default: ON per Owner directive/);
    // ...and the graduation criteria must not still demand a default-on
    // decision the Owner already made (that would contradict the registry).
    expect(entry.graduationCriteria).not.toMatch(/decides default-on/i);
    expect(entry.graduationCriteria).not.toMatch(/decide default-on/i);
  });

  it('is ON under pure defaults (Owner directive 2026-12-22)', () => {
    const flags = computeFeatureFlagsFromConfig(computeEffectivePdConfig(null));
    expect(isFeatureEnabled(flags, FLAG_ID)).toBe(true);
  });

  it('is switchable by workspace override and independent of internalization_full_chain', () => {
    const configPath = '/workspace/.pd/config.yaml';
    const base = computeEffectiveFlags({}, DEFAULT_FEATURE_FLAGS, configPath);
    expect(base.flags[FLAG_ID]?.enabled).toBe(true);
    const fullChainDefault = base.flags.internalization_full_chain?.enabled;

    const on = computeEffectiveFlags({ [FLAG_ID]: { enabled: true } }, DEFAULT_FEATURE_FLAGS, configPath);
    expect(on.flags[FLAG_ID]?.enabled).toBe(true);
    expect(on.flags.internalization_full_chain?.enabled).toBe(fullChainDefault);

    const off = computeEffectiveFlags({ [FLAG_ID]: { enabled: false } }, DEFAULT_FEATURE_FLAGS, configPath);
    expect(off.flags[FLAG_ID]?.enabled).toBe(false);
  });
});
