/**
 * PRI-818 (R-08) — factory wiring test: effectiveConfig must reach Stage C.
 *
 * R-08: pain-signal-runtime-factory passed `effectiveConfig` to the Stage A
 * (rootcause) and Stage B (distiller) runners but NOT to the Stage C
 * (router) runner, so `isDegradationEnabled()` was always false there and
 * the ADR-0019 rate-limit fast-fail degradation path could never fire for
 * Stage C.
 *
 * This test exercises the REAL factory construction path
 * (`createPainSignalBridge` → `constructBridge`) with the three diag runner
 * classes mocked to capture their constructor options, and asserts that the
 * exact effectiveConfig handed to the factory arrives in ALL THREE runner
 * options objects (cli-7-style: test the actual wiring, not a handler).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { ctorCaptures } = vi.hoisted(() => ({
  ctorCaptures: [] as { name: string; options: unknown }[],
}));

function makeMockRunnerClass(name: string) {
  return class {
    constructor(_deps: unknown, options: unknown) {
      ctorCaptures.push({ name, options });
    }
    // The factory wires these runners into a SplitDiagnosticianRunner; the
    // bridge under construction is never run in this test, so run() only
    // needs to exist for type shape.
    // eslint-disable-next-line @typescript-eslint/class-methods-use-this
    run = async (taskId: string) => ({
      status: 'failed' as const,
      taskId,
      errorCategory: 'output_invalid' as const,
      failureReason: 'mock runner (wiring test)',
      attemptCount: 1,
    });
  };
}

vi.mock('../internalization/diag-router-runner.js', () => ({
  DiagRouterRunner: makeMockRunnerClass('router'),
}));
vi.mock('../internalization/diag-rootcause-runner.js', () => ({
  DiagRootCauseRunner: makeMockRunnerClass('rootcause'),
}));
vi.mock('../internalization/diag-distiller-runner.js', () => ({
  DiagDistillerRunner: makeMockRunnerClass('distiller'),
}));

import { createPainSignalBridge, disposePainSignalBridgesForWorkspace } from '../pain-signal-runtime-factory.js';
import { PainToPrincipleService } from '../index.js';
import { computeEffectivePdConfig } from '../config/pd-config-effective.js';

const OWNER = 'pri-818-wiring-test';

function makeWorkspace(): { workspaceDir: string; stateDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'pri-818-wiring-'));
  return { workspaceDir: join(root, 'workspace'), stateDir: join(root, 'state') };
}

describe('PRI-818 R-08: createPainSignalBridge wiring passes effectiveConfig to all three diag runners', () => {
  afterEach(async () => {
    ctorCaptures.length = 0;
  });

  it('reports config_missing to SDK callers for a legacy-only workspace without constructing adapters or writing state', async () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    mkdirSync(stateDir);
    writeFileSync(join(stateDir, 'workflows.yaml'), [
      'version: "1"',
      'funnels:',
      '  - workflowId: pd-runtime-v2-diagnosis',
      '    stages: []',
      '    policy:',
      '      runtimeKind: pi-ai',
      '      provider: anthropic',
      '      model: unused',
      '      apiKeyEnv: TEST_KEY',
    ].join('\n'));
    const getEnvVar = vi.fn(() => 'not-a-real-credential');
    try {
      const options: Parameters<typeof createPainSignalBridge>[0] = {
        workspaceDir,
        stateDir,
        ledgerAdapter: {} as never,
        getEnvVar,
        intentDocReader: { readIntentDoc: () => ({ ok: false, found: false, flagEnabled: false, reason: 'flag_disabled' as const, nextAction: 'test-only disabled intent reader' }) },
        trajectoryTurnReader: { listUserTurnsForSession: () => [], listAssistantTurns: () => [] },
        sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: false as const, reason: 'authorization_unavailable' as const }) },
      };
      await expect(createPainSignalBridge(options)).rejects.toThrow(/Missing effective workspace config.*\.pd\/config\.yaml/);

      const result = await new PainToPrincipleService(options).recordPain({
        painId: 'legacy-only-workspace',
        painType: 'user_frustration',
        source: 'manual',
        reason: 'SDK error classification regression',
      });
      expect(result).toMatchObject({
        status: 'failed',
        failureCategory: 'config_missing',
        message: expect.stringContaining('load .pd/config.yaml'),
      });
      expect(getEnvVar).not.toHaveBeenCalled();
      expect(ctorCaptures).toHaveLength(0);
      expect(existsSync(join(workspaceDir, '.pd', 'state.db'))).toBe(false);
    } finally {
      await disposePainSignalBridgesForWorkspace(workspaceDir).catch(() => undefined);
      rmSync(join(workspaceDir, '..'), { recursive: true, force: true });
    }
  });

  it('router runner options include effectiveConfig (same object as handed to the factory)', async () => {
    const { workspaceDir, stateDir } = makeWorkspace();
    try {
      // Minimal Owner config: diagnostician enabled, bound to a configured
      // pi-ai profile — the only runtime backend PD runs internal agents on
      // (ADR-0029). The env accessor is injected, so no credential exists here.
      const effectiveConfig = computeEffectivePdConfig({
        features: {},
        runtimeProfiles: {
          'diag-profile': {
            type: 'pi-ai',
            provider: 'anthropic',
            model: 'claude-3-5-sonnet',
            apiKeyEnv: 'PRI818_WIRING_TEST_KEY',
          },
        },
        internalAgents: {
          defaultRuntime: 'diag-profile',
          agents: {
            diagnostician: { enabled: true, runtimeProfile: 'diag-profile' },
          },
        },
      } as never) as Parameters<typeof createPainSignalBridge>[0]['effectiveConfig'];

      if (!effectiveConfig) throw new Error('computeEffectivePdConfig returned undefined');

      await createPainSignalBridge({
      intentDocReader: { readIntentDoc: () => ({ ok: false, found: false, flagEnabled: false, reason: 'flag_disabled' as const, nextAction: 'test-only disabled intent reader' }) },
      trajectoryTurnReader: { listUserTurnsForSession: () => [], listAssistantTurns: () => [] },
      sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: false as const, reason: 'authorization_unavailable' as const }) },
        workspaceDir,
        stateDir,
        ledgerAdapter: {} as never,
        owner: OWNER,
        effectiveConfig,
        getEnvVar: (name: string) => (name === 'PRI818_WIRING_TEST_KEY' ? 'test-sentinel-not-a-credential' : undefined),
      });

      const routerCaptures = ctorCaptures.filter((c) => c.name === 'router');
      expect(routerCaptures).toHaveLength(1);
      expect(routerCaptures[0]?.options).toMatchObject({
        owner: OWNER,
        effectiveConfig,
      });

      // Guard: Stage A/B must keep receiving it too (regression net for the
      // original R-08 class of wiring drift).
      for (const name of ['rootcause', 'distiller']) {
        const sameStage = ctorCaptures.filter((x) => x.name === name);
        expect(sameStage).toHaveLength(1);
        expect(sameStage[0]?.options).toMatchObject({ effectiveConfig });
      }
    } finally {
      await disposePainSignalBridgesForWorkspace(workspaceDir).catch(() => undefined);
      rmSync(join(workspaceDir, '..'), { recursive: true, force: true });
    }
  });
});
