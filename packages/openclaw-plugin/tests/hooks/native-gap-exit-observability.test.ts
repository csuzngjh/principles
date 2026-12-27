import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadPdConfigForPlugin } from '@principles/host-runtime';
import { resolveOpenClawNativeGap } from '../../src/index.js';

// These tests drive the REAL exported production wrapper — the same function
// the before_prompt_build wiring invokes (index.ts runtime options) — with a
// bounded fake plugin api. Per EP-02 #1/#3: isolated-helper tests are not the
// only production-wiring evidence; the wiring itself is pinned in index.ts.
//
// What these guard (2026-12-27 workspace diagnosis): every silent exit of the
// wrapper was indistinguishable from a healthy turn. Each skip now carries one
// bounded log line; net behavior (undefined → Native assembly continues) is
// unchanged, and the flag-disabled state stays silent BY DESIGN (the factory's
// 'disabled' readiness is also deliberately silent).

const HOST_EVENT = { kind: 'before_prompt_build', source: 'openclaw', rawPayload: {} } as never;
const CANDIDATES = [] as never;
const GAP_OPTIONS = { excludedByBudget: false } as never;

let tempWorkspaceDir: string;

beforeEach(() => {
  tempWorkspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-aa-exit-'));
  vi.clearAllMocks();
});

afterEach(() => {
  fs.rmSync(tempWorkspaceDir, { recursive: true, force: true });
});

function writeConfig(content: string): void {
  const pdDir = path.join(tempWorkspaceDir, '.pd');
  fs.mkdirSync(pdDir, { recursive: true });
  fs.writeFileSync(path.join(pdDir, 'config.yaml'), content);
}

function contextOf(): Record<string, unknown> {
  return {
    sessionId: 'test-session-1',
    workspaceDir: tempWorkspaceDir,
    trigger: 'user',
    agentId: 'main',
    sessionKey: 'agent:main:test-session-1',
  };
}

// runtimeProfiles + internalAgents are REQUIRED config sections (validator:
// "missing required field ..."); this skeleton mirrors the proven-valid live
// workspace config shape, so the config gate passes and the intended exit
// branch is exercised instead of an unintended config_invalid.
const VALID_CONFIG_SKELETON = [
  'version: 1',
  'runtimeProfiles:',
  '  pd.default:',
  '    type: pi-ai',
  '    provider: strata',
  '    model: qwen4-35b-a3b-compact',
  '    apiKeyEnv: STRATA_API_KEY',
  '    baseUrl: http://127.0.0.1:47831/v1',
  '    timeoutMs: 600000',
  '    maxTokens: 16384',
  'internalAgents:',
  '  defaultRuntime: pd.default',
  '  agents:',
  '    diagnostician:',
  '      enabled: true',
  '      runtimeProfile: pd.default',
  '',
].join('\n');
const FLAG_ON = `features:\n  host.openclaw.adaptive_activation:\n    category: quiet\n    enabled: true\n    source: owner\n${VALID_CONFIG_SKELETON}`;
const FLAG_OFF = `features:\n  host.openclaw.adaptive_activation:\n    category: quiet\n    enabled: false\n    source: owner\n${VALID_CONFIG_SKELETON}`;
// Validator contract: adaptiveActivation.endpoint must be an https URL; the
// rest of the config stays valid so THIS error is the one reported.
const INVALID_ENDPOINT = `adaptiveActivation:\n  endpoint: http://insecure.example.invalid\n  model: m\n  apiKeyEnv: K\n${VALID_CONFIG_SKELETON}`;

describe('OpenClaw native-gap silent-exit observability', () => {
  it('logs one bounded INFO line when the input classifier exits unavailable', async () => {
    writeConfig(FLAG_ON);
    const info = vi.fn();
    const warn = vi.fn();
    const api = { logger: { info, warn }, pluginConfig: {} } as never;
    const result = await resolveOpenClawNativeGap(
      { prompt: '', messages: [] } as never,
      contextOf() as never,
      HOST_EVENT, CANDIDATES, GAP_OPTIONS, api,
    );
    expect(result).toBeUndefined();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith('[PD:AA] Native gap skipped: input_unavailable no_message_text');
    expect(warn).not.toHaveBeenCalled();
  });

  it('stays silent (by design) when the feature flag is disabled', async () => {
    writeConfig(FLAG_OFF);
    const info = vi.fn();
    const warn = vi.fn();
    const api = { logger: { info, warn }, pluginConfig: {} } as never;
    const result = await resolveOpenClawNativeGap(
      { prompt: 'hello', currentUserMessage: 'hello', currentUserMessageId: 'm-1', messages: [] } as never,
      contextOf() as never,
      HOST_EVENT, CANDIDATES, GAP_OPTIONS, api,
    );
    expect(result).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs one bounded WARN line when the workspace config is invalid', async () => {
    writeConfig(INVALID_ENDPOINT);
    const info = vi.fn();
    const warn = vi.fn();
    const api = { logger: { info, warn }, pluginConfig: {} } as never;
    const result = await resolveOpenClawNativeGap(
      { prompt: 'hello', currentUserMessage: 'hello', currentUserMessageId: 'm-1', messages: [] } as never,
      contextOf() as never,
      HOST_EVENT, CANDIDATES, GAP_OPTIONS, api,
    );
    expect(result).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    // Defensive indexing: the package tsconfig runs noUncheckedIndexedAccess;
    // calls[0] is asserted non-empty by the preceding toHaveBeenCalledTimes.
    expect(warn).toHaveBeenCalledWith('[PD:AA] Native gap skipped: config_invalid; nextAction=inspect .pd/config.yaml; degraded to Native for this turn');
    expect(info).not.toHaveBeenCalled();
  });

  it('does not forward normal YAML parser source excerpts or multiline diagnostics', async () => {
    writeConfig('version: 1\nordinary-marker: [unterminated\nnext-marker: harmless\n');
    const config = loadPdConfigForPlugin(tempWorkspaceDir);
    expect(config.ok).toBe(false);
    expect(config.errors[0]?.reason).toContain('ordinary-marker');
    expect(config.errors[0]?.reason).toContain('\n');
    const info = vi.fn();
    const warn = vi.fn();
    const api = { logger: { info, warn }, pluginConfig: {} } as never;
    const result = await resolveOpenClawNativeGap(
      { prompt: 'hello', currentUserMessage: 'hello', currentUserMessageId: 'm-1', messages: [] } as never,
      contextOf() as never, HOST_EVENT, CANDIDATES, GAP_OPTIONS, api,
    );
    expect(result).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[PD:AA] Native gap skipped: config_invalid; nextAction=inspect .pd/config.yaml; degraded to Native for this turn');
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).not.toMatch(/ordinary-marker|next-marker|[\r\n]/);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    Object.assign(new Error('ordinary message marker\nsecond harmless line'), { name: 'ordinary-name-marker' }),
    'ordinary thrown value marker\nsecond harmless line',
  ])('logs a safe WARN category and degrades to Native when the wrapper throws (%#)', async failure => {
    const info = vi.fn();
    const warn = vi.fn();
    // The same wrapper catch handles both Error and arbitrary thrown values.
    const api = {
      get pluginConfig() { throw failure; },
      logger: { info, warn },
    } as never;
    const result = await resolveOpenClawNativeGap(
      { prompt: 'hello', messages: [] } as never,
      contextOf() as never,
      HOST_EVENT, CANDIDATES, GAP_OPTIONS, api,
    );
    expect(result).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[PD:AA] Native gap wrapper threw: wrapper_error; nextAction=inspect Adaptive configuration and plugin health; degraded to Native for this turn');
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).not.toMatch(/ordinary|second harmless line|[\r\n]/);
    expect(info).not.toHaveBeenCalled();
  });
});
