/**
 * How an aggregate Console actually BOOTS (SPEC-PD-MULTI-HOST-GOVERNANCE-
 * CONSOLE-001 §4.0), driven through the real `main()`: argument parsing, the
 * anchor, services, the listener — everything but a separate process.
 *
 * The Service Host status is injected at the catalog's runtime seam (no
 * `pd service status` is spawned); the workspaces are real directories and
 * the requests are real HTTP against the port `main()` bound.
 *
 *   - opened WITHOUT a workspace (the Companion's entry), the instance
 *     anchors at the first workspace it can verify — never the cwd — serves
 *     the handshake, lists its targets and dispatches by target;
 *   - opened WITH one, that workspace is the anchor;
 *   - with nothing it can verify, it refuses to start and says why.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { deriveInstallationId, deriveWorkspaceRefOfDirectory } from '@principles/install-layout';
import type { ServiceHostStatusRuntime } from '../../src/server/routes/service-host.js';
import { WORKSPACE_REF_HEADER } from '../../src/server/console-targets.js';
import { getPdHome } from '../../src/server/utils/pd-home.js';

const statusRuntime = vi.hoisted(() => ({
  current: null as ServiceHostStatusRuntime | null,
}));

vi.mock('../../src/server/routes/service-host.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/server/routes/service-host.js')>();
  return {
    ...original,
    createCliServiceHostStatusRuntime: () => {
      if (statusRuntime.current === null) throw new Error('no status runtime installed for this test');
      return statusRuntime.current;
    },
  };
});
vi.mock('../../src/server/models/HealthCheckModel.js', () => ({
  HealthCheckModel: class {
    async checkSystemHealth() {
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

import { main } from '../../src/server/index.js';

const PD_HOME = getPdHome().pdHome;
const INSTALLATION = deriveInstallationId(PD_HOME);
const SIGNALS = ['SIGTERM', 'SIGINT'] as const;

const createdDirs: string[] = [];
let booted: Booted | undefined;

function makeWorkspace(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-console-boot-${label}-`));
  fs.mkdirSync(path.join(dir, '.pd'));
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()), 'utf8');
  createdDirs.push(dir);
  return dir;
}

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

/** A status document of THIS installation naming the given rows. */
function statusRuntimeOf(rows: Record<string, unknown>[]): ServiceHostStatusRuntime {
  return {
    async readStatus() {
      return {
        ok: true,
        document: {
          schemaVersion: 'pd.service-status.v1',
          installation: { pdHome: PD_HOME, homeDir: path.dirname(PD_HOME), homeSource: 'os.userInfo()', mode: 'production' },
          workspaces: rows,
          discoverySampledAt: '2026-12-28T12:00:00.000Z',
        },
      };
    },
  };
}

function writeHistory(dir: string, id: string): void {
  fs.writeFileSync(path.join(dir, '.pd', 'update-history.json'), JSON.stringify([
    { id, timestamp: '2026-12-28T00:00:00.000Z', fromVersion: '1.0.0', toVersion: '1.1.0', success: true, kind: 'update' },
  ]), 'utf8');
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  if (port === 0) throw new Error('no free port');
  return port;
}

async function get(port: number, routePath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  // `Connection: close` — a kept-alive client socket would hold `server.close()` open at shutdown.
  const response = await fetch(`http://127.0.0.1:${port}${routePath}`, { headers: { ...headers, connection: 'close' } });
  return { status: response.status, body: await response.text() };
}

interface Booted {
  readonly port: number;
  readonly lines: string[];
  readonly stop: () => Promise<void>;
}

/**
 * Runs the real `main()` with the given flags plus a free port, waits until
 * it answers, and hands back what it printed and a `stop` that goes through
 * its own SIGTERM path.
 */
async function boot(flags: string[]): Promise<Booted> {
  const port = await freePort();
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); });
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const listenersBefore = new Map<SIGNALS[number], unknown[]>(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
  await main({ argv: ['node', 'server.js', ...flags, '--port', String(port)] });
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const probe = await get(port, '/api/health');
      if (probe.status === 200) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`console did not answer on ${port}; output:\n${lines.join('\n')}`);
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  return {
    port,
    lines,
    stop: async () => {
      const exited = new Promise<number | undefined>((resolve) => {
        exitSpy.mockImplementation(((code?: number) => { resolve(code); }) as never);
      });
      process.emit('SIGTERM', 'SIGTERM');
      const code = await exited;
      expect(code, 'shutdown exits through its own path').toBe(0);
      for (const signal of SIGNALS) {
        for (const listener of process.listeners(signal)) {
          if (!listenersBefore.get(signal)?.includes(listener)) process.removeListener(signal, listener);
        }
      }
      logSpy.mockRestore();
      errorSpy.mockRestore();
      exitSpy.mockRestore();
    },
  };
}

afterEach(async () => {
  await booted?.stop();
  booted = undefined;
  statusRuntime.current = null;
  vi.restoreAllMocks();
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('console server — how an aggregate instance boots', () => {
  it('opened without a workspace, it anchors at the first verified target, serves the handshake, lists its targets and dispatches by target', async () => {
    const alpha = makeWorkspace('alpha');
    const beta = makeWorkspace('beta');
    // Machine-level history is written under the anchor: give each workspace
    // a different entry so the one served tells which one that is.
    writeHistory(alpha, 'anchor-alpha-only');
    writeHistory(beta, 'beta-only');
    const defaultHint = (dir: string, exists: boolean) => ({
      ...boundRow(dir, ['openclaw']),
      sources: [{ source: 'claim', host: 'openclaw', via: 'default', path: dir }],
      discoveryVerdict: 'discovered',
      checks: { directory: exists ? 'present' : 'missing', stateDir: exists ? 'missing' : 'unchecked', realpathResolved: exists },
      reason: exists ? 'pd_state_dir_not_initialized' : 'default_location_not_created_yet',
    });
    // Real HTTP catalog must exclude never-initialized default hints, even
    // when one path exists. These status rows mirror the Service Host producer.
    statusRuntime.current = statusRuntimeOf([
      boundRow(alpha, ['codex']), boundRow(beta, ['openclaw', 'workbuddy']),
      defaultHint(alpha + '-clawd', false), defaultHint(alpha + '-default', true),
    ]);

    booted = await boot(['--scope', 'aggregate']);
    expect(booted.lines.join('\n')).toContain(`[pd-console] No --workspace flag; anchored at verified workspace '${path.basename(alpha)}' (codex).`);

    const health = JSON.parse((await get(booted.port, '/api/health')).body) as { data: { instance: Record<string, unknown> } };
    expect(health.data.instance).toMatchObject({ scopeMode: 'aggregate', installationId: INSTALLATION, aggregationProtocolVersion: 1 });
    expect(Object.hasOwn(health.data.instance, 'workspaceDir')).toBe(false);

    const catalog = JSON.parse((await get(booted.port, '/api/console/targets')).body) as { data: { status: string; targets: { workspaceRef: string; hostKinds: string[] }[] } };
    expect(catalog.data.status).toBe('ready');
    expect(catalog.data.targets.map((target) => target.workspaceRef).sort()).toEqual(
      [deriveWorkspaceRefOfDirectory(alpha), deriveWorkspaceRefOfDirectory(beta)].sort(),
    );

    // Business routes are dispatched by target; unaddressed, they are refused.
    const unaddressed = await get(booted.port, '/api/config/summary');
    expect(unaddressed.status).toBe(428);
    const addressed = await get(booted.port, '/api/config/summary', { [WORKSPACE_REF_HEADER]: deriveWorkspaceRefOfDirectory(beta) });
    expect(addressed.status, addressed.body).toBe(200);
    expect(path.resolve((JSON.parse(addressed.body) as { data: { workspace: { dir: string } } }).data.workspace.dir)).toBe(path.resolve(beta));

    // The installation-level history comes from the anchor — the first
    // verified target — and from nowhere else.
    const history = await get(booted.port, '/api/update/history');
    expect(history.status, history.body).toBe(200);
    expect(history.body).toContain('anchor-alpha-only');
    expect(history.body).not.toContain('beta-only');
  }, 60_000);

  it('opened with a workspace, that workspace is the anchor — the target list is still the whole installation', async () => {
    const alpha = makeWorkspace('alpha');
    const beta = makeWorkspace('beta');
    writeHistory(alpha, 'anchor-alpha-only');
    writeHistory(beta, 'beta-only');
    statusRuntime.current = statusRuntimeOf([boundRow(alpha, ['codex']), boundRow(beta, ['openclaw'])]);

    booted = await boot(['--scope', 'aggregate', '--workspace', beta]);
    expect(booted.lines.join('\n')).not.toContain('No --workspace flag');
    const history = await get(booted.port, '/api/update/history');
    expect(history.body).toContain('beta-only');
    expect(history.body).not.toContain('anchor-alpha-only');
    const catalog = JSON.parse((await get(booted.port, '/api/console/targets')).body) as { data: { targets: unknown[] } };
    expect(catalog.data.targets).toHaveLength(2);
  }, 60_000);

  it('with no workspace it can verify, it refuses to start — the reason and the next step are stated, and nothing listens', async () => {
    const alpha = makeWorkspace('alpha');
    // Bound, but not by the verified Owner: listed, never trusted.
    const unverified: Record<string, unknown> = { ...boundRow(alpha, ['codex']), discoveryVerdict: 'discovered', checks: { directory: 'present', stateDir: 'missing', realpathResolved: true }, reason: 'no_governance_state' };
    statusRuntime.current = statusRuntimeOf([unverified]);
    const port = await freePort();
    const lines: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); });
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await main({ argv: ['node', 'server.js', '--scope', 'aggregate', '--port', String(port)] });

    expect(exitSpy).toHaveBeenCalledWith(1);
    const refusal = lines.find((line) => line.includes('Refusing to start'));
    expect(refusal).toMatch(/^\[pd-console\] Refusing to start: console_no_verified_workspace \| next: .+pd console open --scope single --workspace <dir>/);
    await expect(get(port, '/api/health')).rejects.toThrow();
  }, 30_000);

  it('a single-workspace instance keeps its old startup: no scope flag, no catalog read, the working directory it always used', async () => {
    statusRuntime.current = {
      async readStatus() {
        throw new Error('a single-workspace instance must not sample the installation');
      },
    };
    booted = await boot([]);
    expect(booted.lines.join('\n')).not.toContain('Scope: aggregate');
    const health = JSON.parse((await get(booted.port, '/api/health')).body) as { data: { instance: Record<string, unknown> } };
    expect(health.data.instance.scopeMode).toBe('single');
    expect(typeof health.data.instance.workspaceDir).toBe('string');
  }, 60_000);
});
