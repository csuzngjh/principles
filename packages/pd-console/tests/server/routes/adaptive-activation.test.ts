/**
 * PR #2641 review — REAL HTTP route tests for the Adaptive Activation entry.
 *
 * These exercise `handleConfigRoute` (not only the store/model helpers):
 * GET/PATCH happy paths, validation 400s, append-only 409, body-size limit,
 * cross-workspace isolation, zero-network saves and credential non-disclosure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { handleConfigRoute } from '../../../src/server/routes/config.js';
import { getDefaultPdConfig, pdProviderCatalog } from '@principles/core/runtime';
import { decisionServiceId, resolveAdaptiveSelectionModel } from '@principles/host-runtime';
import { ADAPTIVE_ACTIVATION_SERVICE_PRESET, loadPdConfig } from '../../../src/server/config/pd-config-store.js';

function createMockRequest(
  method: string,
  options?: { rawBody?: string; url?: string },
): IncomingMessage {
  const bodyStr = options?.rawBody ?? '';
  return {
    method,
    url: options?.url ?? '/api/config/adaptive-activation',
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      if (event === 'data' && bodyStr.length > 0) handler(Buffer.from(bodyStr));
      if (event === 'end') handler();
    }),
  } as unknown as IncomingMessage;
}

function createMockResponse(): ServerResponse {
  const res = {
    headersSent: false,
    statusCode: 200,
    _body: '',
    writeHead: vi.fn(function (this: ServerResponse, statusCode: number) {
      res.statusCode = statusCode;
      return this;
    }),
    end: vi.fn(function (this: ServerResponse, data?: string) {
      if (data !== undefined) res._body = data;
      return this;
    }),
  } as unknown as ServerResponse;
  return res;
}

function bodyOf<T>(res: ServerResponse): T {
  return JSON.parse((res as unknown as { _body: string })._body) as T;
}

function okData<T>(res: ServerResponse): T {
  const body = bodyOf<{ success: true; data: T }>(res);
  expect(body.success).toBe(true);
  return body.data;
}

function errBody(res: ServerResponse): { success: false; error: string; message: string } {
  const body = bodyOf<{ success: false; error: string; message: string }>(res);
  expect(body.success).toBe(false);
  return body;
}

let tmpDir: string;
let workspaceA: string;
let workspaceB: string;

function writeConfig(workspace: string, mutate?: (config: ReturnType<typeof getDefaultPdConfig>) => void): void {
  fs.mkdirSync(path.join(workspace, '.pd'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features['host.codex.adaptive_activation'].enabled = false;
  config.features['host.openclaw.adaptive_activation'].enabled = false;
  config.features['host.workbuddy.adaptive_activation'].enabled = false;
  mutate?.(config);
  fs.writeFileSync(path.join(workspace, '.pd', 'config.yaml'), yaml.dump(config), 'utf8');
}

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-aa-route-'));
  workspaceA = path.join(tmpDir, 'ws-a');
  workspaceB = path.join(tmpDir, 'ws-b');
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });
  writeConfig(workspaceA);
  writeConfig(workspaceB);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function call(
  method: 'GET' | 'PATCH' | 'POST',
  workspace: string,
  rawBody?: string,
  url?: string,
): Promise<ServerResponse> {
  const req = createMockRequest(method, {
    ...(rawBody === undefined ? {} : { rawBody }),
    ...(url === undefined ? {} : { url }),
  });
  const res = createMockResponse();
  await handleConfigRoute(req, res, { workspaceDir: workspace, subPath: '/adaptive-activation' });
  return res;
}

describe('one machine-wide choice, independent workspaces', () => {
  it('adopts a custom model from the selected workspace, preserves all workspace files and never silently selects another remote', async () => {
    vi.stubEnv('PD_EXPERIMENT_ROOT', tmpDir);
    const owner = { model: 'perplexity/pplx-decider-flash-v1.3:free', apiKeyEnv: 'PD_SYNTHETIC_DECIDER', endpoint: 'https://owner.test/decisions' };
    const other = { ...owner, model: 'respan/span-01-lite:free', apiKeyEnv: 'OTHER_SYNTHETIC_KEY' };
    const file = (workspace: string) => path.join(workspace, '.pd', 'config.yaml');
    writeConfig(workspaceA, config => { config.adaptiveActivation = owner; });
    writeConfig(workspaceB, config => { config.adaptiveActivation = { ...other, sendPrincipleContext: true }; });
    const third = path.join(tmpDir, 'third');
    writeConfig(third);
    const workspaces = [workspaceA, workspaceB, third];
    const files = workspaces.map(ws => fs.readFileSync(file(ws), 'utf8'));
    try {
      vi.stubEnv('OPENROUTER_API_KEY', 'synthetic-test-only');
      const flags = ['host.openclaw.adaptive_activation', 'host.codex.adaptive_activation', 'host.workbuddy.adaptive_activation'] as const;
      const actualModel = (workspace: string, flag: typeof flags[number]) => {
        const state = loadPdConfig(workspace);
        if (!state.ok) throw new Error('invalid upgrade fixture');
        const cfg = state.effective.config;
        const resolution = resolveAdaptiveSelectionModel({
          ...cfg, features: { ...cfg.features, [flag]: {category:'quiet', enabled:true} },
        }, { ...process.env, [owner.apiKeyEnv]:'fake', [other.apiKeyEnv]:'fake' }, flag);
        return resolution.ok ? resolution.model.model : null;
      };
      expect(workspaces.map((ws,i) => actualModel(ws,flags[i]!))).toEqual([owner.model,other.model,other.model]);
      for (const ws of workspaces) {
        expect(okData<{sharedModelState:string}>(await call('GET',ws)).sharedModelState).toBe('unselected');
      }
      const id = 'workspace:' + decisionServiceId(owner);
      expect((await call('PATCH', workspaceA, JSON.stringify({ sharedModelId: id }))).statusCode).toBe(200);
      for (const [i, ws] of workspaces.entries()) {
        const view = okData<{ sharedModelState: string; service: { model: string }; sendPrincipleContext: boolean; availablePresets: { id: string; model: string }[] }>(await call('GET', ws));
        expect(view).toMatchObject({ sharedModelState: 'selected', service: { model: owner.model }, sendPrincipleContext: false });
        expect(view.availablePresets[0]).toMatchObject({ id: 'shared:' + decisionServiceId(owner), model: owner.model });
        expect(fs.readFileSync(file(ws), 'utf8')).toBe(files[i]);
        expect(actualModel(ws,flags[i]!)).toBe(owner.model);
      }
      expect((await call('PATCH', workspaceB, JSON.stringify({ timing: 'sync' }))).statusCode).toBe(200);
      expect(yaml.load(fs.readFileSync(file(workspaceB), 'utf8'))).toMatchObject({ adaptiveActivation: { ...other, timing: 'sync', sendPrincipleContext: true } });
      expect((await call('PATCH', workspaceB, JSON.stringify({ sharedModelId: id }))).statusCode).toBe(409);
      expect((await call('PATCH', workspaceB, JSON.stringify({ sendPrincipleContext: true, contextServiceId: 'shared:stale' }))).statusCode).toBe(409);
      const grant = await call('PATCH', workspaceB, JSON.stringify({ sendPrincipleContext: true, contextServiceId: 'shared:' + decisionServiceId(owner) }));
      expect(grant.statusCode).toBe(200);
      expect(okData<{ sendPrincipleContext: boolean }>(grant).sendPrincipleContext).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('GET /api/config/adaptive-activation', () => {
  it('returns THIS workspace state, including the evidence tri-state', async () => {
    const res = await call('GET', workspaceA);
    expect(res.statusCode).toBe(200);
    const data = okData<{
      workspaceDir: string;
      codex: { enabled: boolean; serviceConfigured: boolean; saved: boolean };
      evidence: { status: string; reason: string; parseFailures: number; logFilesRead: number };
    }>(res);
    expect(data.workspaceDir).toBe(workspaceA);
    // No injection logs exist for this workspace yet: a PROVEN absence.
    expect(data.evidence).toEqual({
      status: 'not_observed',
      reason: 'no_adaptive_fact',
      parseFailures: 0,
      logFilesRead: 0,
    });
    expect(data.codex.enabled).toBe(false);
  });

  it('does not leak another workspace config or logs', async () => {
    writeConfig(workspaceB, (config) => {
      config.features['host.codex.adaptive_activation'].enabled = true;
      config.adaptiveActivation = {
        endpoint: 'https://b.example.test/decisions',
        model: 'b-model',
        apiKeyEnv: 'B_KEY',
      };
    });
    const logsB = path.join(workspaceB, '.state', 'logs');
    fs.mkdirSync(logsB, { recursive: true });
    fs.writeFileSync(path.join(logsB, 'events_2026-11-14.jsonl'), JSON.stringify({
      ts: '2026-11-14T05:00:00.000Z',
      type: 'runtime_v2_prompt_activations_injected',
      sessionId: 'b-session',
      data: {
        sessionId: 'b-session',
        workspaceDir: workspaceB,
        runId: 'b-run',
        hostKind: 'codex',
        activationIds: ['act-B'],
        adaptive: { resultCode: 'selected:selected', scored: true, appendedActivationId: 'act-B' },
      },
    }), 'utf8');

    const resA = await call('GET', workspaceA);
    const dataA = okData<{
      service: { endpoint: string };
      evidence: { status: string };
      lastRecord: unknown;
    }>(resA);
    expect(dataA.service.endpoint).toBe(ADAPTIVE_ACTIVATION_SERVICE_PRESET.endpoint);
    expect(dataA.evidence.status).toBe('not_observed');
    expect(dataA.lastRecord).toBeNull();

    const resB = await call('GET', workspaceB);
    const dataB = okData<{
      service: { endpoint: string };
      evidence: { status: string };
      lastRecord: { appendedActivationId: string } | null;
    }>(resB);
    expect(dataB.service.endpoint).toBe('https://b.example.test/decisions');
    expect(dataB.evidence.status).toBe('observed');
    expect(dataB.lastRecord?.appendedActivationId).toBe('act-B');
  });

  it('reports UNKNOWN (not "not observed") when the log path cannot be read', async () => {
    fs.mkdirSync(path.join(workspaceA, '.state'), { recursive: true });
    fs.writeFileSync(path.join(workspaceA, '.state', 'logs'), 'not a directory', 'utf8');
    const res = await call('GET', workspaceA);
    const data = okData<{ evidence: { status: string; reason: string } }>(res);
    expect(data.evidence.status).toBe('unknown');
    expect(data.evidence.reason).toBe('logs_unreadable');
  });

  it('never returns the credential VALUE, only the environment variable name', async () => {
    const secret = 'sk-live-should-never-leak-1234567890';
    vi.stubEnv('OPENROUTER_API_KEY', secret);
    try {
      const res = await call('GET', workspaceA);
      const raw = (res as unknown as { _body: string })._body;
      expect(raw).not.toContain(secret);
      const data = okData<{ service: { apiKeyEnv: string; credentialSeenInConsoleProcess: boolean } }>(res);
      expect(data.service.apiKeyEnv).toBe('OPENROUTER_API_KEY');
      expect(data.service.credentialSeenInConsoleProcess).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('PATCH /api/config/adaptive-activation', () => {
  it('persists the preset and returns the re-read state, with zero scoring requests', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await call('PATCH', workspaceA, JSON.stringify({ service: ADAPTIVE_ACTIVATION_SERVICE_PRESET.id }));

    expect(res.statusCode).toBe(200);
    const data = okData<{ codex: { serviceConfigured: boolean; saved: boolean }; service: { model: string } }>(res);
    expect(data.codex.serviceConfigured).toBe(true);
    expect(data.codex.saved).toBe(false); // service saved, switch still off
    expect(data.service.model).toBe(ADAPTIVE_ACTIVATION_SERVICE_PRESET.model);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Persisted, not just echoed: a fresh GET sees the same thing.
    const reread = okData<{ codex: { serviceConfigured: boolean } }>(await call('GET', workspaceA));
    expect(reread.codex.serviceConfigured).toBe(true);
  });

  it('enables the switch after the service exists', async () => {
    await call('PATCH', workspaceA, JSON.stringify({ service: ADAPTIVE_ACTIVATION_SERVICE_PRESET.id }));
    const res = await call('PATCH', workspaceA, JSON.stringify({ enabled: true }));
    expect(res.statusCode).toBe(200);
    const data = okData<{ codex: { enabled: boolean; saved: boolean } }>(res);
    expect(data.codex.enabled).toBe(true);
    expect(data.codex.saved).toBe(true);
  });

  it('rejects invalid JSON with 400', async () => {
    const res = await call('PATCH', workspaceA, '{not json');
    expect(res.statusCode).toBe(400);
    expect(errBody(res).error).toBe('bad_request');
  });

  it('rejects an unknown field with 400', async () => {
    const res = await call('PATCH', workspaceA, JSON.stringify({ enabled: true, endpoint: 'https://evil.test' }));
    expect(res.statusCode).toBe(400);
    expect(errBody(res).error).toBe('unknown_field');
  });

  it('rejects an unsupported service with 400', async () => {
    const res = await call('PATCH', workspaceA, JSON.stringify({ service: 'some-other-service' }));
    expect(res.statusCode).toBe(400);
    expect(errBody(res).error).toBe('unknown_service');
  });

  it('rejects a non-boolean enabled with 400', async () => {
    const res = await call('PATCH', workspaceA, JSON.stringify({ enabled: 'yes' }));
    expect(res.statusCode).toBe(400);
    expect(errBody(res).error).toBe('bad_request');
  });

  it('persists the selection timing and returns it in the re-read state', async () => {
    await call('PATCH', workspaceA, JSON.stringify({ service: ADAPTIVE_ACTIVATION_SERVICE_PRESET.id }));
    const res = await call('PATCH', workspaceA, JSON.stringify({ timing: 'background' }));
    expect(res.statusCode).toBe(200);
    const data = okData<{ codex: { timing: 'sync' | 'background' } }>(res);
    expect(data.codex.timing).toBe('background');

    const back = await call('PATCH', workspaceA, JSON.stringify({ timing: 'sync' }));
    expect(back.statusCode).toBe(200);
    expect(okData<{ codex: { timing: 'sync' | 'background' } }>(back).codex.timing).toBe('sync');
  });

  it('rejects an unknown timing with 400', async () => {
    await call('PATCH', workspaceA, JSON.stringify({ service: ADAPTIVE_ACTIVATION_SERVICE_PRESET.id }));
    const res = await call('PATCH', workspaceA, JSON.stringify({ timing: 'later' }));
    expect(res.statusCode).toBe(400);
    expect(errBody(res).error).toBe('bad_request');
  });

  it('refuses append-only enablement on a replacement-mode config with 409', async () => {
    writeConfig(workspaceA, (config) => {
      config.features['host.codex.adaptive_activation'].enabled = true;
      config.adaptiveActivation = {
        endpoint: 'https://legacy.example.test/decisions',
        model: 'legacy',
        apiKeyEnv: 'LEGACY_KEY',
        replaceableActivationIds: ['act-legacy'],
      };
    });
    const res = await call('PATCH', workspaceA, JSON.stringify({ enabled: true }));
    expect(res.statusCode).toBe(409);
    expect(errBody(res).error).toBe('append_only_conflict');

    // The Owner's configuration is preserved.
    const view = okData<{ replaceableActivationIds: string[]; service: { model: string } }>(await call('GET', workspaceA));
    expect(view.replaceableActivationIds).toEqual(['act-legacy']);
    expect(view.service.model).toBe('legacy');
  });

  it('rejects an oversized body with 400', async () => {
    const huge = JSON.stringify({ enabled: true, padding: 'x'.repeat(70 * 1024) });
    const res = await call('PATCH', workspaceA, huge);
    expect(res.statusCode).toBe(400);
    expect(errBody(res).message).toContain('exceeds maximum allowed size');
  });

  it('rejects a non-AA method on this sub-path', async () => {
    const res = await call('POST', workspaceA, '{}');
    expect(res.statusCode).toBe(405);
  });
});

// ── PRI-1127: host-scoped WorkBuddy entry over the REAL HTTP route ───────────
describe('GET/PATCH /api/config/adaptive-activation?host=workbuddy', () => {
  interface HostView {
    workspaceDir: string;
    host: { kind: string; flag: string; enabled: boolean; saved: boolean };
    codex: { enabled: boolean };
    lastRound: { runId: string | null } | null;
  }

  it('returns the WorkBuddy switch and flag, without borrowing the Codex switch', async () => {
    writeConfig(workspaceA, (config) => {
      config.features['host.codex.adaptive_activation'].enabled = true;
      config.features['host.workbuddy.adaptive_activation'].enabled = false;
    });
    const wb = okData<HostView>(await call('GET', workspaceA, undefined, '/api/config/adaptive-activation?host=workbuddy'));
    expect(wb.workspaceDir).toBe(workspaceA);
    expect(wb.host).toMatchObject({ kind: 'workbuddy', flag: 'host.workbuddy.adaptive_activation', enabled: false });
    expect(wb.codex.enabled).toBe(true); // Codex stays a separate REAL fact

    const cx = okData<HostView>(await call('GET', workspaceA));
    expect(cx.host.kind).toBe('codex');
    expect(cx.host.enabled).toBe(true);
  });

  it('PATCH with host=workbuddy enables ONLY that flag and re-reads THAT host view', async () => {
    writeConfig(workspaceA, (config) => { config.features['host.workbuddy'].enabled = true; });
    const res = await call('PATCH', workspaceA, JSON.stringify({
      host: 'workbuddy', service: ADAPTIVE_ACTIVATION_SERVICE_PRESET.id, enabled: true,
    }));
    expect(res.statusCode).toBe(200);
    const data = okData<HostView>(res);
    expect(data.host).toMatchObject({ kind: 'workbuddy', enabled: true, saved: true });
    expect(data.codex.enabled).toBe(false);

    // Another workspace never sees this write.
    const other = okData<HostView>(await call('GET', workspaceB, undefined, '/api/config/adaptive-activation?host=workbuddy'));
    expect(other.workspaceDir).toBe(workspaceB);
    expect(other.host.enabled).toBe(false);
    expect(other.host.saved).toBe(false);
  });

  it('keeps the Codex timing setting out of WorkBuddy writes', async () => {
    const res = await call('PATCH', workspaceA, JSON.stringify({host: 'workbuddy', timing: 'background'}));
    expect(res.statusCode).toBe(400);
    expect(errBody(res).error).toBe('adaptive_timing_unsupported_host');
  });

  it('rejects an unknown host with 400 and leaves the workspace config untouched', async () => {
    const res = await call('PATCH', workspaceA, JSON.stringify({ host: 'some-other-host', enabled: false }));
    expect(res.statusCode).toBe(400);
    expect(errBody(res).error).toBe('unknown_host');
    const data = okData<HostView>(await call('GET', workspaceA));
    expect(data.host.enabled).toBe(false);
  });

  it('PATCH without a body host writes AND re-reads the SAME host even when the query names another', async () => {
    // Review fix: the body is the write authority. A query host must NOT be
    // used for the re-read, or the response would show a different host than
    // the switch that was just written (Codex written / WorkBuddy displayed).
    const res = await call('PATCH', workspaceA,
      JSON.stringify({ service: ADAPTIVE_ACTIVATION_SERVICE_PRESET.id, enabled: true }),
      '/api/config/adaptive-activation?host=workbuddy');
    expect(res.statusCode).toBe(200);
    const data = okData<HostView>(res);
    expect(data.host.kind).toBe('codex');
    expect(data.host.enabled).toBe(true);

    const wb = okData<HostView>(await call('GET', workspaceA, undefined, '/api/config/adaptive-activation?host=workbuddy'));
    expect(wb.host.kind).toBe('workbuddy');
    expect(wb.host.enabled).toBe(false);
  });
});

describe('ordinary adaptive off/on with local discovery', () => {
  const KEY = 'OPENROUTER_API_KEY';
  const SYNTHETIC = 'fixture-only-no-real-key';
  const codexFlag = 'host.codex.adaptive_activation';
  const cfg = () => {
    const result = loadPdConfig(workspaceA);
    if (!result.ok) throw new Error('fixture config invalid: ' + result.errors.map((error) => error.path + ':' + error.reason).join(';'));
    return result.effective.config;
  };
  type View = {
    codex: { enabled: boolean; serviceConfigured: boolean };
    autoDiscovered?: { apiKeyEnv: string } | null;
  };

  beforeEach(() => {
    fs.mkdirSync(path.join(tmpDir, 'credential-sandbox'));
    vi.stubEnv('PD_EXPERIMENT_ROOT', path.join(tmpDir, 'credential-sandbox'));
    for (const entry of pdProviderCatalog.listClassifiers()) {
      const envName = pdProviderCatalog.classifierDefaultApiKeyEnv(entry.provider);
      if (envName) vi.stubEnv(envName, undefined);
    }
    fs.writeFileSync(path.join(workspaceA, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('restores the default-on already-discovered provider after a disable without saving a new provider', async () => {
    vi.stubEnv(KEY, SYNTHETIC);
    const noCalls = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Must not use network'));
    const beforeConfig = cfg();
    expect(beforeConfig.adaptiveActivation).toBeUndefined();
    expect(resolveAdaptiveSelectionModel(beforeConfig, process.env, codexFlag)).toMatchObject({
      ok: true, model: { apiKeyEnv: KEY },
    });
    const initial = okData<View>(await call('GET', workspaceA));
    expect(initial).toMatchObject({ codex: { enabled: true, serviceConfigured: false }, autoDiscovered: { apiKeyEnv: KEY } });
    expect(JSON.stringify(initial)).not.toContain(SYNTHETIC);

    const disable = await call('PATCH', workspaceA, JSON.stringify({ enabled: false }));
    expect(disable.statusCode).toBe(200);
    expect(resolveAdaptiveSelectionModel(cfg(), process.env, codexFlag)).toMatchObject({
      ok: false, readiness: 'disabled',
    });
    expect(okData<View>(await call('GET', workspaceA))).toMatchObject({
      codex: { enabled: false, serviceConfigured: false }, autoDiscovered: { apiKeyEnv: KEY },
    });

    const enable = await call('PATCH', workspaceA, JSON.stringify({ enabled: true }));
    const afterConfig = cfg();
    expect(afterConfig.adaptiveActivation).toBeUndefined();
    for (const key of ['host.openclaw.adaptive_activation', 'host.workbuddy.adaptive_activation']) {
      expect(afterConfig.features[key]).toEqual(beforeConfig.features[key]);
    }
    expect(noCalls).not.toHaveBeenCalled();
    // Behavioral contract under test: the ordinary switch toggles only the same
    // host, it should not require pinning a provider that the runtime just discovered.
    const response = bodyOf<{ success: boolean; error?: string }>(enable);
    expect({ status: enable.statusCode, success: response.success, code: response.error }).toEqual({
      status: 200, success: true, code: undefined,
    });
    expect(resolveAdaptiveSelectionModel(afterConfig, process.env, codexFlag)).toMatchObject({
      ok: true, model: { apiKeyEnv: KEY },
    });
  });

  it('preserves normal readiness failure when no service or credential is available', async () => {
    expect(resolveAdaptiveSelectionModel(cfg(), process.env, codexFlag)).toMatchObject({
      ok: false, readiness: 'needs_setup',
    });
    expect((await call('PATCH', workspaceA, JSON.stringify({ enabled: false }))).statusCode).toBe(200);
    const missing = await call('PATCH', workspaceA, JSON.stringify({ enabled: true }));
    expect(missing.statusCode).toBe(400);
    expect(errBody(missing).error).toBe('adaptive_activation_not_configured');
  });

  it('preserves an ordinary saved preset off/on without another service write', async () => {
    vi.stubEnv(KEY, SYNTHETIC);
    expect((await call('PATCH', workspaceA, JSON.stringify({ service: ADAPTIVE_ACTIVATION_SERVICE_PRESET.id }))).statusCode).toBe(200);
    expect((await call('PATCH', workspaceA, JSON.stringify({ enabled: false }))).statusCode).toBe(200);
    expect((await call('PATCH', workspaceA, JSON.stringify({ enabled: true }))).statusCode).toBe(200);
    expect(cfg().adaptiveActivation?.apiKeyEnv).toBe(KEY);
  });
});
