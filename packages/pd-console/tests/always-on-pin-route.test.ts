import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { handleConfigRoute } from '../src/server/routes/config.js';
import { ALWAYS_ON_PIN_SOFT_LIMIT } from '../src/server/config/pd-config-store.js';

let server: Server | null = null;
const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-always-on-pin-route-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  return dir;
}

async function startConfigServer(workspaceDir: string): Promise<string> {
  server = createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0] ?? '/';
    const subPath = pathname.startsWith('/api/config')
      ? pathname.slice('/api/config'.length) || '/'
      : pathname;
    void handleConfigRoute(req, res, { workspaceDir, subPath });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function readConfigYaml(workspaceDir: string): Record<string, unknown> {
  const content = readFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), 'utf8');
  return yaml.load(content, { schema: yaml.JSON_SCHEMA }) as Record<string, unknown>;
}

afterEach(async () => {
  if (server !== null) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('/api/config/session-selection/always-on routes', () => {
  it('returns empty list and softLimit 8 by default when config.yaml is absent', async () => {
    const ws = createTempWorkspace();
    const base = await startConfigServer(ws);

    const res = await fetch(`${base}/api/config/session-selection/always-on`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { alwaysOnPrincipleIds: string[]; softLimit: number };
    };
    expect(body).toEqual({
      success: true,
      data: {
        alwaysOnPrincipleIds: [],
        softLimit: ALWAYS_ON_PIN_SOFT_LIMIT,
      },
    });
    expect(body.data.softLimit).toBe(8);
  });

  it('returns 405 for unsupported HTTP methods', async () => {
    const ws = createTempWorkspace();
    const base = await startConfigServer(ws);

    const postList = await fetch(`${base}/api/config/session-selection/always-on`, {
      method: 'POST',
    });
    expect(postList.status).toBe(405);

    const getItem = await fetch(`${base}/api/config/session-selection/always-on/p-1`, {
      method: 'GET',
    });
    expect(getItem.status).toBe(405);

    const postItem = await fetch(`${base}/api/config/session-selection/always-on/p-1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(postItem.status).toBe(405);
  });

  it('pins and unpins a principle while preserving unrelated config sections', async () => {
    const ws = createTempWorkspace();
    const configPath = path.join(ws, '.pd', 'config.yaml');
    const defaults = getDefaultPdConfig();
    writeFileSync(
      configPath,
      yaml.dump({
        version: defaults.version,
        features: {},
        runtimeProfiles: defaults.runtimeProfiles,
        internalAgents: {
          defaultRuntime: defaults.internalAgents.defaultRuntime,
          agents: {},
        },
        ui: defaults.ui,
        principles: { outputLanguage: 'zh-CN' },
        sessionSelection: {
          enabled: true,
          backend: 'local_lexical',
          relevanceThreshold: 0.14,
          alwaysOnPrincipleIds: ['p-existing'],
        },
      }),
      'utf8',
    );
    const base = await startConfigServer(ws);

    const pinRes = await fetch(`${base}/api/config/session-selection/always-on/p-alpha`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(pinRes.status).toBe(200);
    const pinBody = (await pinRes.json()) as {
      success: boolean;
      data: {
        principleId: string;
        pinned: boolean;
        alwaysOnPrincipleIds: string[];
        softLimit: number;
        softLimitExceeded: boolean;
      };
    };
    expect(pinBody).toEqual({
      success: true,
      data: {
        principleId: 'p-alpha',
        pinned: true,
        alwaysOnPrincipleIds: ['p-alpha', 'p-existing'],
        softLimit: 8,
        softLimitExceeded: false,
      },
    });

    let persisted = readConfigYaml(ws);
    expect(persisted.principles).toEqual({ outputLanguage: 'zh-CN' });
    expect(persisted.sessionSelection).toEqual({
      enabled: true,
      backend: 'local_lexical',
      relevanceThreshold: 0.14,
      alwaysOnPrincipleIds: ['p-alpha', 'p-existing'],
    });

    const unpinRes = await fetch(`${base}/api/config/session-selection/always-on/p-alpha`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: false }),
    });
    expect(unpinRes.status).toBe(200);
    const unpinBody = (await unpinRes.json()) as {
      success: boolean;
      data: { alwaysOnPrincipleIds: string[]; pinned: boolean };
    };
    expect(unpinBody.data.pinned).toBe(false);
    expect(unpinBody.data.alwaysOnPrincipleIds).toEqual(['p-existing']);

    persisted = readConfigYaml(ws);
    expect(persisted.principles).toEqual({ outputLanguage: 'zh-CN' });
    expect((persisted.sessionSelection as Record<string, unknown>).alwaysOnPrincipleIds).toEqual([
      'p-existing',
    ]);
  });

  it('serializes concurrent PUT requests so neither pin is lost', async () => {
    const ws = createTempWorkspace();
    const base = await startConfigServer(ws);

    const [resA, resB] = await Promise.all([
      fetch(`${base}/api/config/session-selection/always-on/p-concurrent-a`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: true }),
      }),
      fetch(`${base}/api/config/session-selection/always-on/p-concurrent-b`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: true }),
      }),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const getRes = await fetch(`${base}/api/config/session-selection/always-on`);
    const getBody = (await getRes.json()) as {
      success: boolean;
      data: { alwaysOnPrincipleIds: string[] };
    };
    expect(getBody.data.alwaysOnPrincipleIds).toEqual(['p-concurrent-a', 'p-concurrent-b']);
  });

  it('sets softLimitExceeded to true when pinning a 9th principle', async () => {
    const ws = createTempWorkspace();
    const base = await startConfigServer(ws);

    for (let i = 1; i <= 8; i++) {
      const res = await fetch(`${base}/api/config/session-selection/always-on/p-0${i}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: true }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { softLimitExceeded: boolean } };
      expect(body.data.softLimitExceeded).toBe(false);
    }

    const ninthRes = await fetch(`${base}/api/config/session-selection/always-on/p-09`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(ninthRes.status).toBe(200);
    const ninthBody = (await ninthRes.json()) as {
      data: { alwaysOnPrincipleIds: string[]; softLimitExceeded: boolean };
    };
    expect(ninthBody.data.alwaysOnPrincipleIds).toHaveLength(9);
    expect(ninthBody.data.softLimitExceeded).toBe(true);
  });

  it.each([
    { name: 'non-boolean pinned', body: { pinned: 'yes' } },
    { name: 'missing pinned', body: {} },
    { name: 'unknown field', body: { pinned: true, extra: 'nope' } },
    { name: 'top-level secret field', body: { pinned: true, api_key: 'sk-test' } },
    { name: 'nested secret field', body: { pinned: true, nested: { token: 'abc' } } },
  ])('rejects invalid body ($name) with 400', async ({ body }) => {
    const ws = createTempWorkspace();
    const base = await startConfigServer(ws);

    const res = await fetch(`${base}/api/config/session-selection/always-on/p-bad`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
  });

  it('rejects reserved principleId with 400', async () => {
    const ws = createTempWorkspace();
    const base = await startConfigServer(ws);

    const res = await fetch(`${base}/api/config/session-selection/always-on/__proto__`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(res.status).toBe(400);
  });

  it('fails closed with 422 on malformed config.yaml without overwriting it', async () => {
    const ws = createTempWorkspace();
    const configPath = path.join(ws, '.pd', 'config.yaml');
    const brokenYaml = 'version: [unclosed';
    writeFileSync(configPath, brokenYaml, 'utf8');
    const base = await startConfigServer(ws);

    const getRes = await fetch(`${base}/api/config/session-selection/always-on`);
    expect(getRes.status).toBe(422);

    const putRes = await fetch(`${base}/api/config/session-selection/always-on/p-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(putRes.status).toBe(422);

    expect(readFileSync(configPath, 'utf8')).toBe(brokenYaml);
  });

  it('fails closed with 422 when existing YAML fails validatePdConfig', async () => {
    const ws = createTempWorkspace();
    const configPath = path.join(ws, '.pd', 'config.yaml');
    const defaults = getDefaultPdConfig();
    const invalidYaml = yaml.dump({
      version: defaults.version,
      features: {},
      runtimeProfiles: defaults.runtimeProfiles,
      internalAgents: {
        defaultRuntime: defaults.internalAgents.defaultRuntime,
        agents: {},
      },
      ui: defaults.ui,
      sessionSelection: {
        relevanceThreshold: 99,
      },
    });
    writeFileSync(configPath, invalidYaml, 'utf8');
    const base = await startConfigServer(ws);

    const getRes = await fetch(`${base}/api/config/session-selection/always-on`);
    expect(getRes.status).toBe(422);

    const putRes = await fetch(`${base}/api/config/session-selection/always-on/p-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(putRes.status).toBe(422);

    expect(readFileSync(configPath, 'utf8')).toBe(invalidYaml);
  });
});
