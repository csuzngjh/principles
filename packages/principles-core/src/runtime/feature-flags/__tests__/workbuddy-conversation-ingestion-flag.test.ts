import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FEATURE_FLAGS,
  computeEffectiveFlags,
} from '../feature-flag-contract.js';
import { QUIET_FLAG_LIFECYCLE } from '../feature-flag-lifecycle.js';
import { computeFeatureFlagsFromConfig, isFeatureEnabled } from '../../config/pd-config-feature-flags.js';
import { computeEffectivePdConfig } from '../../config/pd-config-effective.js';

/**
 * workbuddy_conversation_ingestion registration contract (PRI-1171 P2,
 * ticket ⑥). Mirrors the Codex flag contract but keeps the third host's
 * three-gate model explicit: the ingestion flag is independent of the
 * `host.workbuddy` master switch and of the v3 consent record.
 */
describe('workbuddy_conversation_ingestion flag registration', () => {
  it('is registered quiet and default-on in the flag SSoT (SPEC-PD-PAIN-DETECTION-UPGRADE-001 v0.6)', () => {
    const flag = DEFAULT_FEATURE_FLAGS.find((entry) => entry.id === 'workbuddy_conversation_ingestion');
    expect(flag).toBeDefined();
    expect(flag).toMatchObject({ category: 'quiet', enabled: true, since: '2026-11-11' });
    expect(flag?.description).toContain('SPEC-PD-PAIN-DETECTION-UPGRADE-001 v0.6');
  });

  it('has a complete KEEP_QUIET lifecycle census entry', () => {
    const entry = QUIET_FLAG_LIFECYCLE.workbuddy_conversation_ingestion;
    expect(entry).toBeDefined();
    if (entry === undefined) throw new Error('census entry missing');
    expect(entry.decision).toBe('KEEP_QUIET');
    expect(entry.consumers.length).toBeGreaterThan(0);
    expect(entry.decided).toBe('2026-11-11');
    expect(entry.graduationCriteria).toContain('governance_observations');
    expect(entry.retirementCriteria.length).toBeGreaterThan(0);
  });

  it('defaults on under pure defaults while remaining consent-gated (SPEC-PD-PAIN-DETECTION-UPGRADE-001 v0.6)', () => {
    const effective = computeEffectivePdConfig(null);
    const flags = computeFeatureFlagsFromConfig(effective);
    expect(isFeatureEnabled(flags, 'workbuddy_conversation_ingestion')).toBe(true);
  });

  it('is independently switchable and never implicitly enables host.workbuddy', () => {
    const configPath = '/workspace/.pd/config.yaml';
    const base = computeEffectiveFlags({}, DEFAULT_FEATURE_FLAGS, configPath);
    expect(base.flags.workbuddy_conversation_ingestion?.enabled).toBe(true);
    const disabled = computeEffectiveFlags({ workbuddy_conversation_ingestion: { enabled: false } }, DEFAULT_FEATURE_FLAGS, configPath);
    expect(disabled.flags.workbuddy_conversation_ingestion?.enabled).toBe(false);

    const both = computeEffectiveFlags({
      workbuddy_conversation_ingestion: { enabled: true },
      'host.workbuddy': { enabled: true },
    }, DEFAULT_FEATURE_FLAGS, configPath);
    expect(both.flags.workbuddy_conversation_ingestion?.enabled).toBe(true);
    expect(both.flags['host.workbuddy']?.enabled).toBe(true);

    // Turning ingestion on while host.workbuddy is explicitly disabled must NOT
    // re-enable the host master: the runtime still short-circuits on host.workbuddy.
    const hostOff = computeEffectiveFlags({
      workbuddy_conversation_ingestion: { enabled: true },
      'host.workbuddy': { enabled: false },
    }, DEFAULT_FEATURE_FLAGS, configPath);
    expect(hostOff.flags.workbuddy_conversation_ingestion?.enabled).toBe(true);
    expect(hostOff.flags['host.workbuddy']?.enabled).toBe(false);
  });
});
