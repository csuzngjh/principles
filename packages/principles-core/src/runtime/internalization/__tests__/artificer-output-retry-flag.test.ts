/**
 * Clean-Slate Wave 2C: `output_invalid` retry contract on ArtificerRunner.
 *
 * Historically gated by `artificer_output_retry` (graduated default-on 2026-08-29,
 * PRI-621). That flag is retired in Wave 2C: `output_invalid` is unconditionally
 * retriable via BasePeerRunner's bounded retry policy regardless of whether
 * `effectiveConfig` is supplied, while the 5 genuinely permanent categories stay
 * permanent.
 *
 * @see packages/principles-core/src/runtime/internalization/artificer-runner.ts
 *   (permanentErrorCategories)
 */
import { describe, it, expect, vi } from 'vitest';
import { ArtificerRunner, type ArtificerRunnerDeps } from '../artificer-runner.js';
import { DefaultArtificerValidator } from '../artificer-output.js';
import type { EffectivePdConfig } from '../../config/pd-config-types.js';
import { getDefaultPdConfig } from '../../config/pd-config-defaults.js';
import { resolveProfile } from '../../config/pd-profile-constants.js';
import type { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import type { PDRuntimeAdapter } from '../../runtime-protocol.js';
import type { StoreEventEmitter } from '../../store/event-emitter.js';
import type { PIArtifactStore } from '../pi-artifact.js';

// ── Test fixtures ─────────────────────────────────────────────────────────────

function makeMinimalDeps(): ArtificerRunnerDeps {
  const empty = { get: vi.fn(), set: vi.fn() } as unknown;
  return {
    stateManager: empty as RuntimeStateManager,
    runtimeAdapter: empty as PDRuntimeAdapter,
    eventEmitter: empty as StoreEventEmitter,
    validator: new DefaultArtificerValidator(),
    artifactStore: empty as PIArtifactStore,
  };
}

function makeRunner(effectiveConfig?: EffectivePdConfig): ArtificerRunner {
  return new ArtificerRunner(makeMinimalDeps(), {
    owner: 'test',
    runtimeKind: 'artificer',
    effectiveConfig,
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('ArtificerRunner permanentErrorCategories — unconditional output_invalid retry', () => {
  it('output_invalid is retriable even when effectiveConfig is absent', () => {
    const runner = makeRunner();
    expect(runner.permanentErrorCategories.has('output_invalid')).toBe(false);
  });

  it('output_invalid is retriable under the plain registry-default config', () => {
    const base = getDefaultPdConfig();
    const runner = makeRunner({
      config: { ...base },
      source: 'user_config',
      warnings: [],
      featuresChangedFromDefault: [],
      resolvedProfile: resolveProfile({}),
      resolvedContextInjection: {
        thinkingOs: false,
        projectFocus: 'off',
      },
    });
    expect(runner.permanentErrorCategories.has('output_invalid')).toBe(false);
  });

  it('non-output_invalid permanent categories remain permanent', () => {
    const runner = makeRunner();
    for (const category of ['storage_unavailable', 'workspace_invalid', 'capability_missing', 'cancelled', 'input_invalid'] as const) {
      expect(runner.permanentErrorCategories.has(category)).toBe(true);
    }
  });
});
