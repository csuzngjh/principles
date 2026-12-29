/**
 * Request-level target dispatch, wired through the REAL server handler
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.0/§4.2).
 *
 * `console-targets.test.ts` pins the resolver's decisions in isolation; this
 * file proves the production wiring: that `handleRequest` resolves the target
 * ONCE, before any route runs, and that the handler it then calls reads and
 * writes the directory of the target it was addressed to — never the
 * startup workspace, never another target's.
 *
 * The workspaces are real directories; the Service Host status is injected
 * through the catalog's runtime seam, so no `pd service status` is spawned.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { handleRequest, type AppServices } from '../../src/server/index.js';
import {
  BINDING_REVISION_HEADER,
  createTargetCatalogManager,
  WORKSPACE_REF_HEADER,
  type ServedTarget,
  type TargetCatalogManager,
} from '../../src/server/console-targets.js';
import type { ServiceHostStatusRuntime } from '../../src/server/routes/service-host.js';
import { ADAPTIVE_ACTIVATION_SERVICE_PRESET } from '../../src/server/config/pd-config-store.js';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { deriveInstallationId } from '@principles/install-layout';

const { healthWorkspaces } = vi.hoisted(() => ({ healthWorkspaces: [] as string[] }));
vi.mock('../../src/server/models/HealthCheckModel.js', () => ({
  HealthCheckModel: class {
    constructor(private readonly workspaceDir: string) {}
    async checkSystemHealth() {
      healthWorkspaces.push(this.workspaceDir);
      return { overall: 'healthy' };
    }
    dispose() { /* nothing to dispose in the stub */ }
  },
}));
vi.mock('../../src/server/models/CodexGovernanceHealthModel.js', () => ({
  CodexGovernanceHealthModel: class {
    async collect() {
      return { status: 'ok' as const, health: { status: 'ok', ready: true } };
    }
  },
}));

// The feedback channels route is replaced by a recorder: it is the cheapest
// route that receives the workspace's OWN feedback settings, which is what the
// "config follows the target" test below is about — not the probe itself.
vi.mock('../../src/server/routes/feedback-reports.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/server/routes/feedback-reports.js')>();
  return { ...original, handleFeedbackChannelsRoute: vi.fn() };
});

import { sendJson } from '../../src/server/utils/response.js';
import { handleFeedbackChannelsRoute } from '../../src/server/routes/feedback-reports.js';

const PD_HOME = 'D:\\pd-home-dispatch';
const INSTALLATION = deriveInstallationId(PD_HOME);
const LOOPBACK = { host: '127.0.0.1:3100' };

const sameDir = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

function makeWorkspace(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-console-dispatch-${label}-`));
  fs.mkdirSync(path.join(dir, '.pd'));
  // A valid PD config, so that a write addressed to this workspace CAN land —
  // the point of the write tests is where it lands, not whether it validates.
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()), 'utf8');
  createdDirs.push(dir);
  return dir;
}

const createdDirs: string[] = [];

function boundRow(canonicalDir: string, hosts: string[]): Record<string, unknown> {
  return {
    canonicalDir,
    discoveryVerdict: 'authorized',
    ownerState: 'service_host_owned',
    effectiveOwner: 'service_host',
    hosts,
    hostBindingState: 'bound',
    sources: [{ source: 'claim', host: hosts[0], via: 'host_declaration', path: canonicalDir }],
    checks: { directory: 'present', stateDir: 'present', realpathResolved: true },
  };
}

interface TestResponse extends ServerResponse {
  body: string;
  status: number;
}

function createMockResponse(): TestResponse {
  const res = {
    headersSent: false,
    status: 0,
    body: '',
    setHeader: vi.fn(),
    writeHead(statusCode: number) {
      res.status = statusCode;
      return res;
    },
    end(chunk?: unknown) {
      if (typeof chunk === 'string') res.body += chunk;
      return res;
    },
  } as unknown as TestResponse;
  return res;
}

interface TestRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

function send(handler: ReturnType<typeof handleRequest>, options: TestRequest): Promise<{ status: number; body: string }> {
  const req = {
    method: options.method,
    url: options.url,
    headers: { ...LOOPBACK, ...(options.headers ?? {}) },
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'data' && options.body !== undefined) listener(Buffer.from(options.body));
      if (event === 'end') listener();
    }),
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage;
  const res = createMockResponse();
  return new Promise((resolve) => {
    const originalEnd = res.end.bind(res);
    res.end = ((chunk?: unknown) => {
      originalEnd(chunk);
      resolve({ status: res.status, body: res.body });
      return res;
    }) as ServerResponse['end'];
    handler(req, res);
  });
}

const errorOf = (body: string): string => (JSON.parse(body) as { error: string }).error;

interface Fixture {
  readonly primary: string;
  readonly alpha: string;
  readonly beta: string;
  readonly catalog: TargetCatalogManager;
  readonly services: AppServices;
  readonly handler: ReturnType<typeof handleRequest>;
  readonly target: (dir: string) => ServedTarget;
  /** Makes the next Service Host sample fail and waits for it: the catalog goes stale with its targets intact. */
  readonly goStale: () => Promise<TargetCatalogManager>;
}

async function startFixture(options: { scopeMode: 'single' | 'aggregate'; withCatalog?: boolean } = { scopeMode: 'aggregate' }): Promise<Fixture> {
  const primary = makeWorkspace('primary');
  const alpha = makeWorkspace('alpha');
  const beta = makeWorkspace('beta');
  let failSamples = false;
  const runtime: ServiceHostStatusRuntime = {
    async readStatus() {
      if (failSamples) return { ok: false, reason: 'service_host_status_timeout', nextAction: 'Retry.' };
      return {
        ok: true,
        document: {
          schemaVersion: 'pd.service-status.v1',
          installation: { pdHome: PD_HOME, homeDir: 'D:\\Users\\owner', homeSource: 'os.userInfo()', mode: 'production' },
          workspaces: [boundRow(alpha, ['codex']), boundRow(beta, ['openclaw', 'workbuddy'])],
          discoverySampledAt: '2026-12-28T03:00:00.000Z',
        },
      };
    },
  };
  const catalog = createTargetCatalogManager(runtime, INSTALLATION);
  if (options.withCatalog !== false) await catalog.refresh();
  const services = {
    workspaceDir: primary,
    scopeMode: options.scopeMode ?? 'aggregate',
    installationId: INSTALLATION,
    targetCatalog: options.withCatalog === false ? null : catalog,
  } as unknown as AppServices;
  return {
    primary,
    alpha,
    beta,
    catalog,
    services,
    handler: handleRequest(services),
    target: (dir) => {
      const found = catalog.current().targets.find((candidate) => sameDir(candidate.canonicalDir, dir));
      if (found === undefined) throw new Error(`fixture target missing for ${dir}`);
      return found;
    },
    goStale: async () => {
      failSamples = true;
      return catalog.refresh();
    },
  };
}

/** The directory a /api/config/summary response was served from (the identity the shell reads). */
const servedDir = (body: string): string => (JSON.parse(body) as { data: { workspace: { dir: string } } }).data.workspace.dir;

/** The bytes of a workspace's PD config — what "written" or "untouched" is measured on. */
const configBytes = (dir: string): string | null => (fs.existsSync(path.join(dir, '.pd', 'config.yaml')) ? fs.readFileSync(path.join(dir, '.pd', 'config.yaml'), 'utf8') : null);

/** Gives a workspace one feedback setting of its own (`feedback.maintainer_email`). */
function setMaintainerEmail(dir: string, email: string): void {
  const configPath = path.join(dir, '.pd', 'config.yaml');
  const parsed = yaml.load(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(configPath, yaml.dump({ ...parsed, feedback: { maintainer_email: email } }), 'utf8');
}

const ADAPTIVE_WRITE: TestRequest = {
  method: 'PATCH',
  url: '/api/config/adaptive-activation',
  body: JSON.stringify({ service: ADAPTIVE_ACTIVATION_SERVICE_PRESET.id }),
};

function cleanup(): void {
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Config bytes of every workspace of the fixture, to tell "written" from "untouched". */
function snapshotConfigs(f: Fixture): Map<string, string | null> {
  return new Map([f.alpha, f.beta, f.primary].map((dir) => [dir, configBytes(dir)] as const));
}

function unchangedConfigs(f: Fixture, before: Map<string, string | null>): string[] {
  return [f.alpha, f.beta, f.primary].filter((dir) => configBytes(dir) === before.get(dir));
}

describe('console server — request-level target dispatch', () => {
  let f: Fixture | undefined;

  afterEach(() => {
    f?.catalog.stop();
    f = undefined;
    cleanup();
  });

  it('an aggregate instance refuses an unaddressed business request and names the readable targets — the startup workspace is not served in their place', async () => {
    f = await startFixture();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/config/summary' });
    expect(status).toBe(428);
    const payload = JSON.parse(body) as { error: string; message: string; nextAction: string; targets: { workspaceRef: string; name: string }[] };
    expect(payload.error).toBe('target_required');
    expect(payload.message).toMatch(/several workspaces/);
    expect(payload.nextAction).toMatch(/api\/console\/targets/);
    expect(payload.targets.map((target) => target.name).sort()).toEqual([path.basename(f.alpha), path.basename(f.beta)].sort());
    expect(body).not.toContain(os.tmpdir());
  });

  it('an addressed read is served from the TARGET directory, whichever host started the instance', async () => {
    f = await startFixture();
    const beta = f.target(f.beta);
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef } });
    expect(status, body).toBe(200);
    expect(sameDir(servedDir(body), f.beta)).toBe(true);
    expect(sameDir(servedDir(body), f.primary)).toBe(false);
  });

  it('the same route addresses two targets in turn — a read of one never returns the other', async () => {
    f = await startFixture();
    const alpha = f.target(f.alpha);
    const beta = f.target(f.beta);
    const first = await send(f.handler, { method: 'GET', url: `/api/config/summary?workspaceRef=${alpha.workspaceRef}` });
    const second = await send(f.handler, { method: 'GET', url: `/api/config/summary?workspaceRef=${beta.workspaceRef}` });
    expect(first.status, first.body).toBe(200);
    expect(second.status, second.body).toBe(200);
    expect(sameDir(servedDir(first.body), f.alpha)).toBe(true);
    expect(sameDir(servedDir(second.body), f.beta)).toBe(true);
    expect(sameDir(servedDir(first.body), servedDir(second.body))).toBe(false);
  });

  it('a write lands in the addressed target only — the other targets stay untouched', async () => {
    f = await startFixture();
    const beta = f.target(f.beta);
    const before = snapshotConfigs(f);
    const { status, body } = await send(f.handler, {
      ...ADAPTIVE_WRITE,
      headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef, [BINDING_REVISION_HEADER]: beta.bindingRevision },
    });
    expect(status, body).toBe(200);
    expect((JSON.parse(body) as { success: boolean }).success).toBe(true);
    // Persisted in the target …
    expect(configBytes(f.beta)).not.toBe(before.get(f.beta));
    // … and nowhere else: the other target and the startup workspace are byte-identical to before.
    expect(configBytes(f.alpha)).toBe(before.get(f.alpha));
    expect(configBytes(f.primary)).toBe(before.get(f.primary));
  });

  it('a write without the binding revision, or with a stale one, is refused before the handler — nothing is written anywhere', async () => {
    f = await startFixture();
    const beta = f.target(f.beta);
    const before = snapshotConfigs(f);
    const missing = await send(f.handler, { ...ADAPTIVE_WRITE, headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef } });
    expect(missing.status).toBe(428);
    expect(errorOf(missing.body)).toBe('binding_revision_required');
    const stale = await send(f.handler, { ...ADAPTIVE_WRITE, headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef, [BINDING_REVISION_HEADER]: 'bind_outdated' } });
    expect(stale.status).toBe(409);
    expect(errorOf(stale.body)).toBe('target_stale');
    expect(unchangedConfigs(f, before)).toEqual([f.alpha, f.beta, f.primary]);
  });

  it('when the binding could not be re-verified (stale catalog), reads keep working and writes wait — nothing is written', async () => {
    f = await startFixture();
    const beta = f.target(f.beta);
    const before = snapshotConfigs(f);
    const stale = await f.goStale();
    expect(stale.status).toBe('stale');
    const read = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef } });
    expect(read.status, read.body).toBe(200);
    const write = await send(f.handler, {
      ...ADAPTIVE_WRITE,
      headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef, [BINDING_REVISION_HEADER]: beta.bindingRevision },
    });
    expect(write.status).toBe(503);
    expect(errorOf(write.body)).toBe('target_binding_unverified');
    expect(unchangedConfigs(f, before)).toEqual([f.alpha, f.beta, f.primary]);
  });

  it('an installation-level route refuses a target instead of serving one workspace under a machine-level name', async () => {
    f = await startFixture();
    const alpha = f.target(f.alpha);
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/service-host/status', headers: { [WORKSPACE_REF_HEADER]: alpha.workspaceRef } });
    expect(status).toBe(403);
    expect(errorOf(body)).toBe('target_not_applicable');
  });

  it('an unknown ref and a path sent as a ref are both refused — a path is never a target', async () => {
    f = await startFixture();
    const unknown = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: 'ws_not-a-target' } });
    expect(unknown.status).toBe(404);
    expect(errorOf(unknown.body)).toBe('target_unknown');
    const asPath = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: f.alpha } });
    expect(asPath.status).toBe(404);
    expect(errorOf(asPath.body)).toBe('target_unknown');
  });

  it('a single-workspace instance keeps its exact behavior: no target needed, any target refused', async () => {
    f = await startFixture({ scopeMode: 'single', withCatalog: false });
    const plain = await send(f.handler, { method: 'GET', url: '/api/config/summary' });
    expect(plain.status, plain.body).toBe(200);
    expect(sameDir(servedDir(plain.body), f.primary)).toBe(true);
    const addressed = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: 'ws_anything' } });
    expect(addressed.status).toBe(403);
    expect(errorOf(addressed.body)).toBe('target_scope_mismatch');
  });

  it('with the catalog pending or unavailable, an addressed request is 503 — never the startup workspace', async () => {
    f = await startFixture({ withCatalog: false });
    const pending = await send(f.handler, { method: 'GET', url: '/api/config/summary', headers: { [WORKSPACE_REF_HEADER]: 'ws_anything' } });
    expect(pending.status, pending.body).toBe(503);
    expect(errorOf(pending.body)).toBe('targets_unavailable');
  });

  it('the workspace that answers also supplies its own PD config — the startup workspace\'s settings never stand in for a target\'s', async () => {
    f = await startFixture();
    // Three workspaces, three different feedback settings; only the startup
    // one was read when the instance was initialised.
    setMaintainerEmail(f.primary, 'primary@example.com');
    setMaintainerEmail(f.beta, 'beta@example.com');
    const seen: string[] = [];
    vi.mocked(handleFeedbackChannelsRoute).mockImplementation(async (_req, res, ctx) => {
      seen.push(ctx.maintainerEmail);
      sendJson(res, 200, { success: true, data: { maintainerEmail: ctx.maintainerEmail } });
    });
    const beta = f.target(f.beta);
    const alpha = f.target(f.alpha);
    const toBeta = await send(f.handler, { method: 'GET', url: '/api/feedback/submit/channels', headers: { [WORKSPACE_REF_HEADER]: beta.workspaceRef } });
    expect(toBeta.status, toBeta.body).toBe(200);
    expect((JSON.parse(toBeta.body) as { data: { maintainerEmail: string } }).data.maintainerEmail).toBe('beta@example.com');
    const toAlpha = await send(f.handler, { method: 'GET', url: '/api/feedback/submit/channels', headers: { [WORKSPACE_REF_HEADER]: alpha.workspaceRef } });
    expect(toAlpha.status, toAlpha.body).toBe(200);
    // alpha configures no address: the documented default, read from alpha — not beta's, not the startup workspace's.
    expect((JSON.parse(toAlpha.body) as { data: { maintainerEmail: string } }).data.maintainerEmail).toBe('maintainer@example.com');
    expect(seen).not.toContain('primary@example.com');
  });
});

describe('console server — /api/console/targets and the health handshake', () => {
  let f: Fixture | undefined;

  afterEach(() => {
    f?.catalog.stop();
    f = undefined;
    cleanup();
  });

  it('GET /api/console/targets answers the catalog without paths and with the dispatchable prefixes', async () => {
    f = await startFixture();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/console/targets' });
    expect(status).toBe(200);
    const payload = JSON.parse(body) as { success: boolean; data: { status: string; targets: { workspaceRef: string; hostKinds: string[]; readable: boolean }[]; dispatchablePrefixes: string[] } };
    expect(payload.success).toBe(true);
    expect(payload.data.status).toBe('ready');
    expect(payload.data.targets).toHaveLength(2);
    expect(payload.data.targets.map((target) => target.hostKinds).sort()).toEqual([['codex'], ['openclaw', 'workbuddy']]);
    expect(payload.data.dispatchablePrefixes).toContain('/api/config');
    expect(body).not.toContain(os.tmpdir());
  });

  it('POST /api/console/targets/refresh re-samples and answers AFTER the run; other methods and paths are refused', async () => {
    f = await startFixture();
    const { status, body } = await send(f.handler, { method: 'POST', url: '/api/console/targets/refresh' });
    expect(status).toBe(200);
    expect((JSON.parse(body) as { data: { status: string } }).data.status).toBe('ready');
    const wrongMethod = await send(f.handler, { method: 'POST', url: '/api/console/targets' });
    expect(wrongMethod.status).toBe(405);
    const unknown = await send(f.handler, { method: 'GET', url: '/api/console/anything' });
    expect(unknown.status).toBe(404);
  });

  it('a failed re-sample keeps the last verified targets and names the failure', async () => {
    f = await startFixture();
    await f.goStale();
    const { body } = await send(f.handler, { method: 'GET', url: '/api/console/targets' });
    const payload = JSON.parse(body) as { data: { status: string; degradedReason: string | null; targets: unknown[] } };
    expect(payload.data.status).toBe('stale');
    expect(payload.data.degradedReason).toBe('service_host_status_timeout');
    expect(payload.data.targets).toHaveLength(2);
  });

  it('a single-workspace instance has no target list — 404, not an empty list', async () => {
    f = await startFixture({ scopeMode: 'single', withCatalog: false });
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/console/targets' });
    expect(status).toBe(404);
    expect(errorOf(body)).toBe('not_found');
  });

  it('the health handshake declares installation, instance, version, scope, protocol, Owner scope and revision — and no path', async () => {
    f = await startFixture();
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/health' });
    expect(status).toBe(200);
    const instance = (JSON.parse(body) as { data: { instance: Record<string, unknown> } }).data.instance;
    expect(instance.installationId).toBe(INSTALLATION);
    expect(instance.instanceId).toMatch(new RegExp(`^${process.pid}-`));
    expect(instance.consoleVersion).toEqual(expect.any(String));
    expect(instance.scopeMode).toBe('aggregate');
    expect(instance.aggregationProtocolVersion).toBe(1);
    expect(instance.ownerScope).toMatch(/^owner_[0-9a-f]{24}$/);
    expect(instance.bindingRevision).toBe(f.catalog.current().bindingRevision);
    // No path on an aggregate instance: targets are addressed by ref.
    expect(Object.hasOwn(instance, 'workspaceDir')).toBe(false);
    expect(body).not.toContain(os.tmpdir());
  });

  it('workspace diagnostics follow the selected target while the launcher handshake keeps its anchor', async () => {
    f = await startFixture();
    healthWorkspaces.length = 0;
    const a = f.target(f.alpha);
    const b = f.target(f.beta);
    for (const target of [b, a]) {
      const response = await send(f.handler, { method: 'GET', url: '/api/health/workspace', headers: { [WORKSPACE_REF_HEADER]: target.workspaceRef, [BINDING_REVISION_HEADER]: target.bindingRevision } });
      expect(response.status, response.body).toBe(200);
    }
    expect(healthWorkspaces.map((dir) => path.resolve(dir))).toEqual([path.resolve(f.beta), path.resolve(f.alpha)]);
    const handshake = await send(f.handler, { method: 'GET', url: '/api/health' });
    expect(handshake.status).toBe(200);
    expect(healthWorkspaces.at(-1)).toBe(f.primary);
  });

  it('a feedback draft addressed to alpha is persisted and read only in alpha', async () => {
    f = await startFixture();
    const a = f.target(f.alpha);
    const b = f.target(f.beta);
    const headers = (target: ServedTarget) => ({ [WORKSPACE_REF_HEADER]: target.workspaceRef, [BINDING_REVISION_HEADER]: target.bindingRevision });
    const created = await send(f.handler, { method: 'POST', url: '/api/feedback/reports', headers: headers(a), body: JSON.stringify({ input: { type: 'bug', title: 'Synthetic feedback', description: 'Synthetic description' }, diagnostics: {} }) });
    expect(created.status, created.body).toBe(200);
    for (const [target, count] of [[a, 1], [b, 0]] as const) {
      const listed = await send(f.handler, { method: 'GET', url: '/api/feedback/reports', headers: headers(target) });
      expect(listed.status, listed.body).toBe(200);
      const drafts = JSON.parse(listed.body).data.drafts;
      expect(drafts).toHaveLength(count);
      if (count === 1) expect(drafts[0].title).toBe('Synthetic feedback');
    }
  });

  it('a single-workspace instance keeps reporting its bound workspace — the exact-match reuse contract is unchanged', async () => {
    f = await startFixture({ scopeMode: 'single', withCatalog: false });
    const { status, body } = await send(f.handler, { method: 'GET', url: '/api/health' });
    expect(status).toBe(200);
    const instance = (JSON.parse(body) as { data: { instance: Record<string, unknown> } }).data.instance;
    expect(instance.scopeMode).toBe('single');
    expect(sameDir(instance.workspaceDir as string, f.primary)).toBe(true);
    expect(instance.bindingRevision).toBeNull();
  });

  it('the target list stays behind the loopback Host/Origin guard like every /api route', async () => {
    f = await startFixture();
    const rebound = await send(f.handler, { method: 'GET', url: '/api/console/targets', headers: { host: 'evil.example:3100' } });
    expect(rebound.status).toBe(403);
    expect(errorOf(rebound.body)).not.toBe('not_found');
  });
});
