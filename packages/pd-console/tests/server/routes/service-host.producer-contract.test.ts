/**
 * Consumer contract (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.1): the
 * Console route must accept exactly what the real producer emits.
 *
 * The route keeps its own reading vocabulary of the status enums because
 * pd-console must not depend on pd-cli. This file is the pin between the two.
 * It drives the REAL composer and the REAL discovery projection and sends the
 * result through the REAL route handler, so:
 *
 *   - a value the producer can emit but the Console cannot read fails here;
 *   - a value the producer can no longer emit drops out of the typed table
 *     below and the compiler flags the row.
 *
 * What is REFUSED is pinned by service-host.test.ts.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MCP_BINDING_HOSTS } from '@principles/install-layout';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleServiceHostRoute, type ServiceHostStatusRuntime } from '../../../src/server/routes/service-host.js';
import { composeServiceHostStatus, toServiceHostStatusWorkspace } from '../../../../pd-cli/src/services/service-host/scheduler/service-status.js';
import type { SchedulerCommandRunner, SchedulerFileIo } from '../../../../pd-cli/src/services/service-host/scheduler/contract.js';
import { schedulerIdentityFor } from '../../../../pd-cli/src/services/service-host/scheduler/contract.js';
import type { WorkspaceDiscoveryEntry } from '../../../../pd-cli/src/services/service-host/workspace-discovery.js';
import { WORKSPACE_DISCOVERY_VERDICTS } from '../../../../pd-cli/src/services/service-host/workspace-discovery.js';

const dirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pd-console-status-contract-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

async function throughRoute(document: unknown): Promise<{ statusCode: number; body: string }> {
  const runtime: ServiceHostStatusRuntime = { async readStatus() { return { ok: true, document }; } };
  const res = createMockResponse();
  await handleServiceHostRoute({ method: 'GET', url: '/api/service-host/status' } as unknown as IncomingMessage, res, { subPath: '/status', runtime });
  return { statusCode: (res as unknown as { statusCode: number }).statusCode, body: (res as unknown as { _body: string })._body };
}

// ── The real composer ───────────────────────────────────────────────────────

/** The composer is probed with a fixed Windows-flavoured scheduler on every platform. */
const PROBE_PLATFORM = 'win32' as const;

const mapFileIo: SchedulerFileIo = {
  readIfExists: () => ({ ok: false, reason: 'missing' }),
  writeAtomic: () => ({ ok: true }),
  remove: () => ({ ok: true }),
  exists: () => false,
  mkdirs: () => ({ ok: true }),
};

/** Windows-flavoured fake scheduler that answers "registered and Ready". */
const readyRunner: SchedulerCommandRunner = {
  async run() {
    return {
      code: 0,
      stdout: JSON.stringify({
        found: true,
        state: 'Ready',
        xml: '<Task><Actions><Command>C:\\node\\node.exe</Command><Arguments>"cli" --pd-home x</Arguments><Interval>PT2M</Interval></Actions></Task>',
      }),
      stderr: '',
    };
  },
};

function installWith(home: string, workspace: string): void {
  const pdDir = path.join(home, '.pd');
  mkdirSync(pdDir, { recursive: true });
  writeFileSync(path.join(pdDir, 'install.json'), JSON.stringify({
    layoutVersion: 1, mode: 'canonical', hosts: ['codex'], workspaces: [workspace], backgroundExecutions: {},
  }), 'utf8');
  writeFileSync(path.join(pdDir, 'active.json'), JSON.stringify({
    schemaVersion: 1, generation: 5, releaseId: 'bundled-9.9.9-contract', releaseMetadataDigest: 'a'.repeat(64),
    previousReleaseId: null, transactionId: 'txn-contract-1', productVersion: '9.9.9',
  }), 'utf8');
}

describe('the real composer output passes the real Console route', () => {
  it('a listed workspace travels with its binding sources and the sampling time', async () => {
    const home = tempHome();
    const workspace = `${home}${path.sep}ws`;
    mkdirSync(path.join(workspace, '.pd'), { recursive: true });
    installWith(home, workspace);
    const identity = schedulerIdentityFor(path.join(home, '.pd'));
    const composed = await composeServiceHostStatus({
      trustedHomeDir: home,
      probes: {
        platform: PROBE_PLATFORM,
        runner: readyRunner,
        fileIo: mapFileIo,
        nodePath: process.execPath,
        resolveCliEntry: () => ({ kind: 'entry', entry: `cli-entry-for-${identity.installKey}`, source: 'canonical' }),
      },
    });
    expect(composed.ok).toBe(true);
    if (!composed.ok) return;

    const { statusCode, body } = await throughRoute(composed.status);
    expect(statusCode).toBe(200);
    const parsed = JSON.parse(body) as {
      discoverySampledAt?: string;
      workspaces: { canonicalDir: string; hosts: string[]; sources: { source: string; path: string }[]; checks: unknown }[];
    };
    expect(typeof parsed.discoverySampledAt).toBe('string');
    const row = parsed.workspaces.find((candidate) => candidate.canonicalDir.toLowerCase() === workspace.toLowerCase());
    expect(row?.sources).toEqual([{ source: 'manifest', path: workspace }]);
    expect(row?.hosts).toEqual([]);
    expect(row?.checks).toMatchObject({ directory: 'present', stateDir: 'present' });
  });

  it('an install whose manifest cannot be read yields the unstamped empty list the route accepts', async () => {
    const home = tempHome();
    const pdDir = path.join(home, '.pd');
    mkdirSync(pdDir, { recursive: true });
    writeFileSync(path.join(pdDir, 'active.json'), JSON.stringify({
      schemaVersion: 1, generation: 5, releaseId: 'bundled-9.9.9-contract', releaseMetadataDigest: 'a'.repeat(64),
      previousReleaseId: null, transactionId: 'txn-contract-1', productVersion: '9.9.9',
    }), 'utf8');
    const identity = schedulerIdentityFor(pdDir);
    const composed = await composeServiceHostStatus({
      trustedHomeDir: home,
      probes: {
        platform: PROBE_PLATFORM,
        runner: readyRunner,
        fileIo: mapFileIo,
        nodePath: process.execPath,
        resolveCliEntry: () => ({ kind: 'entry', entry: `cli-entry-for-${identity.installKey}`, source: 'canonical' }),
      },
    });
    expect(composed.ok).toBe(true);
    if (!composed.ok) return;

    const { statusCode, body } = await throughRoute(composed.status);
    expect(statusCode).toBe(200);
    expect(JSON.parse(body)).not.toHaveProperty('discoverySampledAt');
  });
});

// ── Every value the producer's types can carry ──────────────────────────────

/** An opaque target identity; its spelling is never interpreted here. */
const WS = path.resolve('/pd-contract/ws');

function entry(overrides: Partial<WorkspaceDiscoveryEntry> = {}): WorkspaceDiscoveryEntry {
  return {
    canonicalDir: WS,
    verdict: 'authorized',
    hosts: [],
    sources: [{ source: 'manifest', path: WS }],
    owner: {
      state: 'service_host_owned', effectiveOwner: 'service_host', source: 'record', generation: 1,
      operationId: null, previousOwner: null, targetOwner: null, updatedAt: '2026-12-28T03:00:00.000Z',
    },
    checks: { directory: 'present', stateDir: 'present', realpathResolved: true },
    ...overrides,
  };
}

/** One real projection per enum value the producer's types declare. */
const producerRows: readonly (readonly [string, WorkspaceDiscoveryEntry])[] = [
  ['authorized, not bound to any host', entry()],
  ['degraded — state dir missing', entry({
    verdict: 'degraded', checks: { directory: 'present', stateDir: 'missing', realpathResolved: true },
    reason: 'workspace_state_dir_missing', nextAction: 'Re-run the host setup for this workspace.',
  })],
  ['unavailable — directory missing', entry({
    verdict: 'unavailable', checks: { directory: 'missing', stateDir: 'missing', realpathResolved: false },
    reason: 'workspace_directory_missing', nextAction: 'Re-register the workspace.',
  })],
  ['unavailable — path is not a directory', entry({
    verdict: 'unavailable', checks: { directory: 'not_a_directory', stateDir: 'unchecked', realpathResolved: false },
    reason: 'workspace_path_not_a_directory', nextAction: 'Re-register the workspace.',
  })],
  ['conflicting — nested in another host\'s tree', entry({
    verdict: 'conflicting', hosts: ['codex'],
    sources: [{ source: 'claim', host: 'codex', via: 'payload_binding', path: WS }],
    checks: { directory: 'present', stateDir: 'present', realpathResolved: true },
    reason: 'workspace_containment_conflict:openclaw', nextAction: 'Fix the binding.',
  })],
  ['invalid — validation error', entry({
    verdict: 'invalid', checks: { directory: 'unchecked', stateDir: 'unchecked', realpathResolved: false },
    reason: 'discovery_validation_error:x', nextAction: 'Re-run pd service run-once --dry-run.',
  })],
  ['discovered — state dir not initialized', entry({
    verdict: 'discovered', checks: { directory: 'present', stateDir: 'missing', realpathResolved: true },
    reason: 'pd_state_dir_not_initialized',
  })],
  ...MCP_BINDING_HOSTS.map((host): readonly [string, WorkspaceDiscoveryEntry] => [
    `bound to ${host} by a host declaration`,
    entry({ hosts: [host], sources: [{ source: 'claim', host, via: 'host_declaration', path: WS }] }),
  ]),
];

describe('every value the producer can emit is accepted', () => {
  it.each(producerRows)('%s', async (_name, discovery) => {
    const row = toServiceHostStatusWorkspace(discovery);
    const { statusCode, body } = await throughRoute({
      schemaVersion: 'pd.service-status.v1',
      generatedAt: '2026-12-28T03:00:00.000Z',
      workspaces: [row],
      discoverySampledAt: '2026-12-28T03:00:00.000Z',
      degradedReasons: [],
      nextAction: 'ok',
    });
    expect(statusCode, body).toBe(200);
    expect((JSON.parse(body) as { workspaces: unknown[] }).workspaces).toEqual([row]);
  });

  it('the table covers the producer\'s verdict list exactly (a new verdict must be added here)', () => {
    const covered = new Set(producerRows.map(([, discovery]) => discovery.verdict));
    expect(covered).toEqual(new Set(WORKSPACE_DISCOVERY_VERDICTS));
  });
});
