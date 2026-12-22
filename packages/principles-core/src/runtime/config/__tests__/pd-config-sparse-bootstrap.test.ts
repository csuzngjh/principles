/**
 * PRI-645 — sparse bootstrap config contracts.
 *
 * Fresh configs (installer template, `pd runtime init`) now carry
 * `features: {}`; these tests lock the invariants that make that safe:
 *
 * 1. Effective parity — a sparse config resolves to EXACTLY the same
 *    effective flag map as the old dense default snapshot did.
 * 2. Category semantics — absence follows registry defaults for
 *    core/quiet-on/quiet-off/gone flags, and gone stays un-resurrectable.
 * 3. Registry authority — when the registry default flips, a sparse config
 *    follows the new default while an old-style default snapshot would pin
 *    the stale value (the hazard PRI-645 removes).
 * 4. Observation-window compatibility — the PRI-638 legacy
 *    diagnostician_split_pipeline=false cutover and the PRI-609 aliases keep
 *    working on existing configs regardless of bootstrap sparsification.
 */
import { describe, expect, it } from 'vitest';
import { computeEffectivePdConfig } from '../pd-config-effective.js';
import { getDefaultPdConfig } from '../pd-config-defaults.js';
import {
  DEFAULT_FEATURE_FLAGS,
  FEATURE_FLAG_ALIASES,
  computeEffectiveFlags,
} from '../../feature-flags/feature-flag-contract.js';
import type { PdConfig, FeatureFlagEntry } from '../pd-config-types.js';

function sparseConfig(): PdConfig {
  return { ...getDefaultPdConfig(), features: {} };
}

/** Build a config whose features section is exactly the given overrides
 * (typed parameter gives the literal contextual typing — a bare spread
 * widens `category` to string). */
function withFeatures(features: Record<string, FeatureFlagEntry>): PdConfig {
  return { ...getDefaultPdConfig(), features };
}

describe('PRI-645 effective parity — sparse vs dense bootstrap', () => {
  it('features: {} resolves to exactly the registry defaults for ALL registered flags', () => {
    const sparseEffective = computeEffectivePdConfig(sparseConfig());
    // The pre-PRI-645 bootstrap shape: a full registry snapshot in raw config.
    const denseEffective = computeEffectivePdConfig(getDefaultPdConfig());

    expect(Object.keys(sparseEffective.config.features)).toHaveLength(DEFAULT_FEATURE_FLAGS.length);
    for (const flag of DEFAULT_FEATURE_FLAGS) {
      const effective = sparseEffective.config.features[flag.id];
      expect(effective, `flag ${flag.id} missing from sparse effective map`).toBeDefined();
      expect(effective).toEqual({ category: flag.category, enabled: flag.enabled });
      // BEFORE == AFTER: identical to the dense-snapshot effective value.
      expect(effective).toEqual(denseEffective.config.features[flag.id]);
    }
    // No flag may be reported as changed-from-default on a fresh sparse config.
    expect(sparseEffective.featuresChangedFromDefault).toEqual([]);
  });

  it('registry defaults are the values sparse configs resolve to (registry snapshot, not a fixture)', () => {
    // The expected map is read from the canonical registry — never a
    // hand-maintained third copy of defaults (PRI-645 §21 anti-pattern).
    const effective = computeEffectivePdConfig(sparseConfig());
    const registryById = new Map(DEFAULT_FEATURE_FLAGS.map(f => [f.id, f]));
    for (const [id, entry] of Object.entries(effective.config.features)) {
      const def = registryById.get(id);
      expect(def, `effective flag ${id} not registered`).toBeDefined();
      expect(entry.category).toBe(def?.category);
      expect(entry.enabled).toBe(def?.enabled);
    }
  });
});

describe('PRI-645 category semantics under config absence', () => {
  it('core flag absence → registry default ON (prompt)', () => {
    const effective = computeEffectivePdConfig(sparseConfig());
    expect(effective.config.features.prompt).toEqual({ category: 'core', enabled: true });
  });

  it('quiet ON-default flag absence → registry default ON (openclaw_diagnostician_consumer)', () => {
    const effective = computeEffectivePdConfig(sparseConfig());
    const def = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'openclaw_diagnostician_consumer');
    expect(def?.enabled).toBe(true);
    expect(effective.config.features.openclaw_diagnostician_consumer).toEqual({ category: 'quiet', enabled: true });
  });

  it('quiet OFF-default flag absence → registry default OFF (diagnostician_async_cli)', () => {
    const effective = computeEffectivePdConfig(sparseConfig());
    const def = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'diagnostician_async_cli');
    expect(def?.enabled).toBe(false);
    expect(effective.config.features.diagnostician_async_cli).toEqual({ category: 'quiet', enabled: false });
  });

  it('gone flag contract rejects resurrection on synthetic gone flag and treats removed nocturnal as unknown', () => {
    const syntheticGone = [
      { id: 'synthetic_gone', category: 'gone' as const, enabled: false, since: '2026-05-24' },
    ];
    const absent = computeEffectiveFlags({}, syntheticGone, 'sparse-test');
    expect(absent.flags.synthetic_gone?.enabled).toBe(false);

    const resurrect = computeEffectiveFlags(
      { synthetic_gone: { category: 'gone', enabled: true } },
      syntheticGone,
      'sparse-test',
    );
    expect(resurrect.flags.synthetic_gone?.enabled).toBe(false);
    expect(resurrect.warnings.some(w => w.includes('gone flag cannot be re-enabled'))).toBe(true);

    const legacy = computeEffectivePdConfig(withFeatures({
      nocturnal: { category: 'gone', enabled: true },
    }));
    expect(Object.hasOwn(legacy.config.features, 'nocturnal')).toBe(false);
    expect(legacy.warnings.some(w => w.includes('nocturnal') && w.includes('unknown'))).toBe(true);
  });
});

describe('PRI-645 registry authority — sparse config does not pin old defaults', () => {
  it('a registry default flip reaches sparse configs but not old default snapshots', () => {
    // Pure merge seam: computeEffectiveFlags takes the registry as a
    // parameter, so a graduation flip is simulated without rewriting the
    // production constant (no brittle source rewriting).
    const flippedRegistry = DEFAULT_FEATURE_FLAGS.map(f =>
      f.id === 'diagnostician_async_cli' ? { ...f, enabled: !f.enabled } : f,
    );
    const flagDefaultBefore = DEFAULT_FEATURE_FLAGS.find(f => f.id === 'diagnostician_async_cli')?.enabled;
    const flagDefaultAfter = flippedRegistry.find(f => f.id === 'diagnostician_async_cli')?.enabled;
    expect(flagDefaultAfter).toBe(!flagDefaultBefore);

    // Sparse fresh config follows the NEW registry default.
    const sparse = computeEffectiveFlags({}, flippedRegistry, 'sparse-test');
    expect(sparse.flags.diagnostician_async_cli?.enabled).toBe(flagDefaultAfter);

    // The pre-PRI-645 bootstrap shape (a materialized default snapshot)
    // would keep serving the OLD value after the flip — frozen default.
    const oldSnapshot = computeEffectiveFlags(
      { diagnostician_async_cli: { category: 'quiet', enabled: flagDefaultBefore ?? false } },
      flippedRegistry,
      'dense-test',
    );
    expect(oldSnapshot.flags.diagnostician_async_cli?.enabled).toBe(flagDefaultBefore);
  });
});

describe('PRI-645 existing-config compatibility preserved', () => {
  it('retired diagnostician_split_pipeline in workspace config is diagnosed as unknown without overriding agent binding', () => {
    const config = withFeatures({
      diagnostician_split_pipeline: { category: 'quiet', enabled: false },
    });
    const effective = computeEffectivePdConfig(config);
    expect(effective.config.internalAgents.agents.diagnostician?.enabled).toBe(true);
    expect(Object.hasOwn(effective.config.features, 'diagnostician_split_pipeline')).toBe(false);
    expect(effective.warnings.some(w => w.includes('diagnostician_split_pipeline') && w.includes('unknown'))).toBe(true);
  });

  it('PRI-763: no registered aliases remain (pain admission aliases retired)', () => {
    expect(Object.keys(FEATURE_FLAG_ALIASES)).toHaveLength(0);
    // A stale snake_case pain key on an existing config must be diagnosed as
    // unknown — never silently honored, never an effective capability.
    const config = withFeatures({
      pain_evidence_admission: { category: 'quiet', enabled: false },
    });
    const effective = computeEffectivePdConfig(config);
    // Unknown keys are filtered out of the effective feature map entirely
    // (PRI-609: "not effective capabilities") and surface as a diagnostic.
    expect(Object.hasOwn(effective.config.features, 'pain_evidence_admission')).toBe(false);
    expect(effective.warnings.some(w => w.includes('pain_evidence_admission') && w.includes('unknown'))).toBe(true);
  });

  it('explicit owner overrides keep their source on a sparse-config workspace', () => {
    const config = withFeatures({
      prompt_full_pipeline: { category: 'quiet', enabled: true, source: 'owner' },
    });
    const effective = computeEffectivePdConfig(config);
    expect(effective.config.features.prompt_full_pipeline).toEqual({
      category: 'quiet',
      enabled: true,
      source: 'owner',
    });
    expect(effective.featuresChangedFromDefault).toContain('prompt_full_pipeline');
  });
});
