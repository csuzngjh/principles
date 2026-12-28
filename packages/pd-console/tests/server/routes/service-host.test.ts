/**
 * SPEC-PD-SERVICE-HOST-001 §7/§8.2 (PRI-1281 Phase 3) — GET
 * /api/service-host/status: read-only wiring, the lifecycle-ownership
 * boundary (non-GET refused; only /status exists) and the honest failure
 * mapping through an injected CLI runtime.
 *
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.1: the workspace rows are what
 * binds a card to a real target, so they are verified field by field before
 * any of them reaches the browser. What the real producer emits is pinned by
 * service-host.producer-contract.test.ts; this file pins what is refused.
 */
import { describe, it, expect } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleServiceHostRoute, type ServiceHostStatusRuntime } from '../../../src/server/routes/service-host.js';

function createMockRequest(method: string): IncomingMessage {
  return { method, url: '/api/service-host/status' } as unknown as IncomingMessage;
}

function createMockResponse(): ServerResponse {
  const res = {
    headersSent: false,
    statusCode: 200,
    _body: '',
    writeHead: (statusCode: number) => {
      (res as unknown as { statusCode: number }).statusCode = statusCode;
      return res;
    },
    end: (data?: string) => {
      if (data !== undefined) (res as unknown as { _body: string })._body = data;
      return res;
    },
  };
  return res as unknown as ServerResponse;
}

/** One row shaped exactly as the real composer projects a shared, bound target. */
function boundRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    canonicalDir: 'D:\\projects\\shared',
    discoveryVerdict: 'authorized',
    ownerState: 'service_host_owned',
    effectiveOwner: 'service_host',
    hosts: ['codex', 'openclaw'],
    hostBindingState: 'bound',
    sources: [
      { source: 'claim', host: 'codex', via: 'host_declaration', path: 'D:\\projects\\shared' },
      { source: 'manifest', path: 'D:\\projects\\shared' },
    ],
    checks: { directory: 'present', stateDir: 'present', realpathResolved: true },
    ...overrides,
  };
}

function statusDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'pd.service-status.v1',
    scheduler: { registered: true, enabled: false },
    workspaces: [boundRow()],
    discoverySampledAt: '2026-12-28T03:00:00.000Z',
    degradedReasons: [],
    nextAction: 'ok',
    ...overrides,
  };
}

function runtimeReturning(document: unknown): ServiceHostStatusRuntime {
  return {
    async readStatus() {
      return { ok: true, document };
    },
  };
}

async function readStatus(document: unknown, subPath = '/status', method = 'GET'): Promise<{ statusCode: number; body: string }> {
  const res = createMockResponse();
  await handleServiceHostRoute(createMockRequest(method), res, { subPath, runtime: runtimeReturning(document) });
  return { statusCode: (res as unknown as { statusCode: number }).statusCode, body: (res as unknown as { _body: string })._body };
}

describe('GET /api/service-host/status (read-only contract)', () => {
  it('returns a verified status document verbatim (the Console adds no second interpretation)', async () => {
    const { statusCode, body } = await readStatus(statusDocument());
    expect(statusCode).toBe(200);
    const parsed = JSON.parse(body) as { schemaVersion: string; scheduler: { registered: boolean } };
    expect(parsed.schemaVersion).toBe('pd.service-status.v1');
    expect(parsed.scheduler.registered).toBe(true);
  });

  it('non-GET methods are refused — the Console never owns Service Host lifecycle (SPEC §7)', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const { statusCode, body } = await readStatus(statusDocument(), '/status', method);
      expect(statusCode).toBe(405);
      expect((JSON.parse(body) as { error: string }).error).toBe('method_not_allowed');
    }
  });

  it('unknown sub-paths 404 (no enable/disable/uninstall surface exists here)', async () => {
    expect((await readStatus(statusDocument(), '/enable')).statusCode).toBe(404);
  });

  it('a failed CLI status maps to 503 with the structured reason + nextAction (never fabricated data)', async () => {
    const res = createMockResponse();
    const failing: ServiceHostStatusRuntime = {
      async readStatus() {
        return { ok: false, reason: 'service_host_status_failed:exit_1:access denied', nextAction: 'Run pd service status in a terminal.' };
      },
    };
    await handleServiceHostRoute(createMockRequest('GET'), res, { subPath: '/status', runtime: failing });
    expect((res as unknown as { statusCode: number }).statusCode).toBe(503);
    const parsed = JSON.parse((res as unknown as { _body: string })._body) as { error: string; message: string };
    expect(parsed.error).toContain('service_host_status_failed');
    expect(parsed.message).toContain('pd service status');
  });
});

describe('binding rows are verified field by field before they reach the browser (§4.1)', () => {
  it('a shared target keeps its host dimension and every listing source', async () => {
    const { statusCode, body } = await readStatus(statusDocument());
    expect(statusCode).toBe(200);
    const parsed = JSON.parse(body) as { workspaces: { hosts: string[]; sources: { source: string; host?: string }[] }[] };
    expect(parsed.workspaces[0]?.hosts).toEqual(['codex', 'openclaw']);
    expect(parsed.workspaces[0]?.sources.map((source) => source.host ?? source.source)).toEqual(['codex', 'manifest']);
  });

  it('an empty, unstamped workspace list is "not sampled" and passes as such', async () => {
    const { statusCode, body } = await readStatus({ schemaVersion: 'pd.service-status.v1', workspaces: [], degradedReasons: ['manifest:corrupt'] });
    expect(statusCode).toBe(200);
    expect(JSON.parse(body)).not.toHaveProperty('discoverySampledAt');
  });

  it('a degraded target keeps its structured reason — a non-authorized verdict is a fact, not a violation', async () => {
    const { statusCode, body } = await readStatus(statusDocument({
      workspaces: [boundRow({
        discoveryVerdict: 'unavailable',
        checks: { directory: 'missing', stateDir: 'missing', realpathResolved: false },
        reason: 'workspace_directory_missing',
        nextAction: 'Re-register the workspace.',
      })],
    }));
    expect(statusCode).toBe(200);
    expect((JSON.parse(body) as { workspaces: { reason: string }[] }).workspaces[0]?.reason).toBe('workspace_directory_missing');
  });

  it.each([
    ['the document is not an object', [], '$'],
    ['an unknown schemaVersion', statusDocument({ schemaVersion: 'pd.service-status.v2' }), 'schemaVersion'],
    ['no workspace list at all', { schemaVersion: 'pd.service-status.v1' }, 'workspaces'],
    ['a row that is not an object', statusDocument({ workspaces: [boundRow(), 'codex'] }), 'workspaces[1]'],
    ['a row without a canonical directory', statusDocument({ workspaces: [boundRow({ canonicalDir: '' })] }), 'workspaces[0].canonicalDir'],
    ['two rows for one target', statusDocument({ workspaces: [boundRow(), boundRow()] }), 'workspaces[1].canonicalDir'],
    ['an unknown discovery verdict', statusDocument({ workspaces: [boundRow({ discoveryVerdict: 'healthy' })] }), 'workspaces[0].discoveryVerdict'],
    ['an unknown host identifier', statusDocument({ workspaces: [boundRow({ hosts: ['cursor'] })] }), 'workspaces[0].hosts[0]'],
    ['the same host bound twice', statusDocument({ workspaces: [boundRow({ hosts: ['codex', 'codex'] })] }), 'workspaces[0].hosts[1]'],
    ['hosts is not an array', statusDocument({ workspaces: [boundRow({ hosts: 'codex' })] }), 'workspaces[0].hosts'],
    ['bound state without any host', statusDocument({ workspaces: [boundRow({ hosts: [] })] }), 'workspaces[0].hostBindingState'],
    ['a host bound but reported as waiting', statusDocument({ workspaces: [boundRow({ hostBindingState: 'waiting_for_host_binding' })] }), 'workspaces[0].hostBindingState'],
    ['an unknown binding state', statusDocument({ workspaces: [boundRow({ hostBindingState: 'pending' })] }), 'workspaces[0].hostBindingState'],
    ['a target nobody listed', statusDocument({ workspaces: [boundRow({ sources: [] })] }), 'workspaces[0].sources'],
    ['an unknown listing source kind', statusDocument({ workspaces: [boundRow({ sources: [{ source: 'default', path: 'D:\\projects\\shared' }] })] }), 'workspaces[0].sources[0].source'],
    [
      'a claim whose host is not among the bound hosts',
      statusDocument({ workspaces: [boundRow({ hosts: ['codex'], sources: [{ source: 'claim', host: 'workbuddy', path: 'D:\\projects\\shared' }] })] }),
      'workspaces[0].sources[0].host',
    ],
    [
      'an unknown on-disk check value',
      statusDocument({ workspaces: [boundRow({ checks: { directory: 'gone', stateDir: 'present', realpathResolved: true } })] }),
      'workspaces[0].checks.directory',
    ],
    [
      'a non-authorized verdict with no reason',
      statusDocument({ workspaces: [boundRow({ discoveryVerdict: 'unavailable', checks: { directory: 'missing', stateDir: 'missing', realpathResolved: false } })] }),
      'workspaces[0].reason',
    ],
    ['a listed target without a sampling time', statusDocument({ discoverySampledAt: undefined }), 'discoverySampledAt'],
  ])('%s → the whole document is refused', async (_case, document, location) => {
    const { statusCode, body } = await readStatus(document);
    expect(statusCode).toBe(503);
    expect((JSON.parse(body) as { error: string }).error).toBe(`service_host_status_schema_violation:${location}`);
    // Nothing from a refused document reaches the browser — no path, no host,
    // no partial list that could be mistaken for the full target set.
    expect(body).not.toContain('projects');
    expect(body).not.toContain('workbuddy');
  });
});
