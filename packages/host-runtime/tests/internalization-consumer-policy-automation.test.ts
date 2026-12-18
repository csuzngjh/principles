import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDefaultPdConfig } from '@principles/core/runtime';

const mocks = vi.hoisted(() => ({
  sync: vi.fn(),
  scan: vi.fn(),
}));
vi.mock('../src/rule-policy-challenger.js', () => ({ syncPolicyChallengerCandidates: mocks.sync }));
vi.mock('../src/policy-refinement-scan.js', () => ({ scanPolicyRefinementTriggers: mocks.scan }));

import { runInternalizationConsumerCycle } from '../src/internalization-consumer-cycle.js';

const dirs: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cycle-policy-automation-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features.internalization_auto_consumer = { category: 'quiet', enabled: true };
  config.features.internalization_full_chain = { category: 'core', enabled: true };
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = { type: 'pi-ai', provider: 'base-prov', model: 'base-model', apiKeyEnv: 'BASE_KEY' };
  config.internalAgents.defaultRuntime = 'pd.default';
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  return root;
}

describe('consumer policy automation failure isolation', () => {
  it('reports challenger sync failure distinctly and still runs the refinement scan', async () => {
    process.env.BASE_KEY = 'test-key';
    mocks.sync.mockRejectedValue(new Error('challenger store unavailable'));
    mocks.scan.mockResolvedValue({ scanned: 1, enqueued: [], suppressed: [{ ruleLineageId: 'rule', reason: 'refinement_revision_already_attempted' }] });
    const events: string[] = [];
    const outcome = await runInternalizationConsumerCycle(workspace(), {
      owner: 'test', logLabel: 'TEST',
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      emitEvent: (name: string) => { events.push(name); },
    });
    expect(outcome.ran).toBe(false);
    expect(mocks.scan).toHaveBeenCalledTimes(1);
    expect(events).toContain('POLICY_CHALLENGER_SYNC_FAILED');
    expect(events).toContain('POLICY_REFINEMENT_SCAN');
    expect(events).not.toContain('POLICY_REFINEMENT_SCAN_FAILED');
    delete process.env.BASE_KEY;
  });
});
