import { writeLedgerFixture } from '../ledger-fixture.js';
import { seedCohort, expected } from '../../../principles-core/tests/fixtures/follow-up-fixture.js';
import { SqliteConnection } from '@principles/core/runtime';
import { parseFollowUp } from '../../src/ui/pages/principles/FollowUp.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { handleRulePolicyRoute } from '../../src/server/routes/rule-policy.js';

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-rule-policy-route-'));
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  writeFileSync(path.join(dir, '.pd', 'config.yaml'), [
    'version: 1',
    'workspace:',
    `  default: ${dir.replaceAll(path.sep, '/')}`,
    '  strictness: medium',
    'runtimeProfiles:',
    '  openclaw.default:',
    '    type: openclaw',
    '    source: default',
    'internalAgents:',
    '  defaultRuntime: openclaw.default',
    '  agents:',
    '    diagnostician:',
    '      enabled: true',
    '    dreamer:',
    '      enabled: true',
    '    scribe:',
    '      enabled: true',
    'features: {}',
    '',
  ].join('\n'), 'utf8');
  return dir;
}

async function invoke(route: string, method: string, body?: unknown, rawBody = false, dir = workspace()): Promise<{ status: number; json: Record<string, unknown> }> {
  const server: Server = createServer((req, res) => {
    void handleRulePolicyRoute(req, res, { workspaceDir: dir, subPath: route.split("?")[0]!, ownerActor: null });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
      method,
      ...(body === undefined ? {} : { body: rawBody ? String(body) : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('rule-policy production route boundary', () => {
  it('T19 reads independent synthetic opportunities through HTTP and the principle detail parser', async () => {
    const dir = workspace();
    const id = '11111111-1111-4111-8111-111111111111';
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    writeLedgerFixture(path.join(dir, '.state'), {
      _tree: { principles: { [id]: { id, status: 'active', version: 1, text: 'verify first', triggerPattern: 'delivery',
        action: 'verify', derivedFromPainIds: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } },
        rules: {}, implementations: {}, metrics: {}, lastUpdated: new Date().toISOString() },
    });
    const connection = new SqliteConnection({ workspaceDir: dir });
    connection.getDb();
    connection.close();
    try {
      seedCohort(dir, id);
      const route = '/follow-up?principleId=' + id;
      const result = await invoke(route, 'GET', undefined, false, dir);
      expect(result.json.data, JSON.stringify(result.json.data)).toMatchObject(expected);
      expect(parseFollowUp(result.json.data, id)).toMatchObject({ first: { yes: 1, n: 2 }, missed: { yes: 1, n: 1 } });
      expect(parseFollowUp(result.json.data, 'different')).toBeNull();
      expect((await invoke(route + '&workspaceDir=other', 'GET')).status).toBe(400);
    } finally { vi.unstubAllEnvs(); }
  });

  it('returns an honest unavailable overview when state.db is missing', async () => {
    const result = await invoke('/overview', 'GET');
    expect(result.status).toBe(200);
    expect(result.json.success).toBe(true);
    const data = result.json.data as Record<string, unknown>;
    expect(Array.isArray(data.unavailable)).toBe(true);
    expect(JSON.stringify(data.unavailable)).toContain('state.db missing');
  });

  it('refuses strictness writes without Owner authentication with a structured nextAction', async () => {
    const result = await invoke('/strictness', 'POST', { strictness: 'strict' });
    expect(result.status).toBe(403);
    expect(result.json.success).toBe(false);
    expect(result.json.error).toBe('owner_authentication_required');
    expect(typeof result.json.nextAction).toBe('string');
  });
  it('logs malformed JSON bodies with structured reason and nextAction', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await invoke('/strictness', 'POST', '{not-json', true);
      expect(result.status).toBe(400);
      const line = warn.mock.calls.map((call) => String(call[0])).find((entry) => entry.includes('request_body_invalid'));
      expect(line).toBeTruthy();
      expect(line).toContain('nextAction');
    } finally {
      warn.mockRestore();
    }
  });
});
