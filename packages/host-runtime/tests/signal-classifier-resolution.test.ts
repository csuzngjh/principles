import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { createSignalClassifierForWorkspace } from '../src/signal-classifier.js';

const API_KEY_ENV = 'PD_SIGNAL_CLASSIFIER_RESOLUTION_KEY';
const tempDirs: string[] = [];

function makeWorkspace(profileTimeoutMs?: number): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-signal-resolution-'));
  tempDirs.push(workspaceDir);
  const config = getDefaultPdConfig();
  config.runtimeProfiles['pd.default'] = {
    type: 'pi-ai',
    provider: 'resolution-provider',
    model: 'resolution-model',
    apiKeyEnv: API_KEY_ENV,
    ...(profileTimeoutMs !== undefined ? { timeoutMs: profileTimeoutMs } : {}),
  };
  config.internalAgents.defaultRuntime = 'pd.default';
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
  return workspaceDir;
}

function resolveTimeout(workspaceDir: string, options: Parameters<typeof createSignalClassifierForWorkspace>[1]): number | null {
  const resolution = createSignalClassifierForWorkspace(workspaceDir, options);
  return resolution.ok ? resolution.profile.timeoutMs : null;
}

afterEach(() => {
  delete process.env[API_KEY_ENV];
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('createSignalClassifierForWorkspace timeout precedence', () => {
  it('uses options.timeoutMs before profile.timeoutMs, defaultTimeoutMs, and the 60s fallback', () => {
    process.env[API_KEY_ENV] = 'test-key';
    const workspaceDir = makeWorkspace(20_000);

    expect(resolveTimeout(workspaceDir, { timeoutMs: 5_000, defaultTimeoutMs: 30_000 })).toBe(5_000);
  });

  it('uses profile.timeoutMs before defaultTimeoutMs and the 60s fallback', () => {
    process.env[API_KEY_ENV] = 'test-key';
    const workspaceDir = makeWorkspace(20_000);

    expect(resolveTimeout(workspaceDir, { defaultTimeoutMs: 30_000 })).toBe(20_000);
  });

  it('uses defaultTimeoutMs before the 60s fallback when the profile has no timeout', () => {
    process.env[API_KEY_ENV] = 'test-key';
    const workspaceDir = makeWorkspace();

    expect(resolveTimeout(workspaceDir, { defaultTimeoutMs: 30_000 })).toBe(30_000);
  });

  it('keeps the 60s fallback when neither caller nor profile configures a timeout', () => {
    process.env[API_KEY_ENV] = 'test-key';
    const workspaceDir = makeWorkspace();

    expect(resolveTimeout(workspaceDir, {})).toBe(60_000);
  });
});
