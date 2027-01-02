import Database from 'better-sqlite3';
/**
 * An aggregate Console instance for tests: real temp workspaces, the catalog
 * fed through its runtime seam (no `pd service status` is spawned), and the
 * REAL `handleRequest` driven by mock requests.
 *
 * `tests/server/console-target-dispatch.test.ts` proves request-level target
 * dispatch on it; `tests/server/merged-read-registry.test.ts` proves the
 * all-hosts reads against the real route handlers. Tests that replace a
 * route handler do so with `vi.mock` in their own file — nothing here mocks.
 */
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { closeServices, handleRequest, type AppServices } from '../../../src/server/index.js';
import { WorkspaceConfigStore } from '../../../src/server/config/WorkspaceConfigStore.js';
import { WorkspaceService } from '../../../src/server/models/WorkspaceService.js';
import { getFeedbackMaintainerEmail, getFeedbackChannelConfig } from '../../../src/server/config/pd-config-store.js';
import { createTargetCatalogManager, type ServedTarget, type TargetCatalogManager } from '../../../src/server/console-targets.js';
import type { ServiceHostStatusRuntime } from '../../../src/server/routes/service-host.js';
import { applyTrajectorySchemaBase, createRuntimeStateHandle, getDefaultPdConfig } from '@principles/core/runtime';
import { recordObservationOpportunity } from '@principles/core/runtime/forward-evidence';
import { ensureGovernanceSchema } from '@principles/host-runtime';
import { deriveInstallationId } from '@principles/install-layout';

export const PD_HOME = 'D:\\pd-home-dispatch';
export const INSTALLATION = deriveInstallationId(PD_HOME);
export const LOOPBACK = { host: '127.0.0.1:3100' };

export const sameDir = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

const createdDirs: string[] = [];
const runningCatalogs: TargetCatalogManager[] = [];

/** A real workspace directory with a valid PD config, so a write addressed to it can land. */
export function makeConsoleWorkspace(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-console-${label}-`));
  fs.mkdirSync(path.join(dir, '.pd'));
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), yaml.dump(getDefaultPdConfig()), 'utf8');
  createdDirs.push(dir);
  return dir;
}

/** A real initialized state.db — the workspace's ledger, as `pd runtime init` leaves it. */
export async function initStateDb(workspaceDir: string): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir });
  await handle.close();
}

export function boundRow(canonicalDir: string, hosts: string[]): Record<string, unknown> {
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

export interface TestRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Real request/response objects, no listener or connected socket. */
class TestResponse extends ServerResponse {
  private body = '';

  constructor(req: IncomingMessage, private readonly complete: (response: { status: number; body: string }) => void) {
    super(req);
  }

  override end(chunk?: unknown): this {
    if (this.writableEnded) return this;
    if (typeof chunk === 'string') this.body += chunk;
    super.end();
    this.complete({ status: this.statusCode, body: this.body });
    return this;
  }
}

export function send(handler: ReturnType<typeof handleRequest>, options: TestRequest): Promise<{ status: number; body: string }> {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
  const req = new IncomingMessage(socket);
  req.method = options.method;
  req.url = options.url;
  req.headers = { ...LOOPBACK, ...(options.headers ?? {}) };
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  req.httpVersion = '1.1';
  if (options.body !== undefined) req.push(Buffer.from(options.body));
  req.push(null);
  return new Promise((resolve) => handler(req, new TestResponse(req, resolve)));
}

export interface AggregateConsoleFixture {
  /** The startup workspace: only the entry hint on an aggregate instance. */
  readonly primary: string;
  readonly alpha: string;
  readonly beta: string;
  /** A third bound workspace (workbuddy), when `withThird` was asked for; null otherwise. */
  readonly gamma: string | null;
  readonly catalog: TargetCatalogManager;
  readonly services: AppServices;
  readonly handler: ReturnType<typeof handleRequest>;
  readonly target: (dir: string) => ServedTarget;
  /** Makes the next Service Host sample fail and waits for it: the catalog goes stale with its targets intact. */
  readonly goStale: () => Promise<TargetCatalogManager>;
}

/**
 * Two bound workspaces — alpha (codex) and beta (openclaw + workbuddy) — plus the startup one;
 * `withThird` adds gamma (workbuddy), for the states that need three of them.
 * `withLedgers` gives each bound workspace a real initialized state.db; without it a workspace has no
 * ledger (bound, never initialized), which is itself a state under test.
 */
export async function createAggregateFixture(options: { scopeMode?: 'single' | 'aggregate'; withCatalog?: boolean; withLedgers?: boolean; withThird?: boolean; alpha?: string } = { scopeMode: 'aggregate' }): Promise<AggregateConsoleFixture> {
  const primary = makeConsoleWorkspace('primary');
  const alpha = options.alpha ?? makeConsoleWorkspace('alpha');
  const beta = makeConsoleWorkspace('beta');
  const gamma = options.withThird === true ? makeConsoleWorkspace('gamma') : null;
  const ledgerDirs = [alpha, beta, ...(gamma !== null ? [gamma] : [])];
  if (options.withLedgers === true) {
    for (const dir of ledgerDirs) await initStateDb(dir);
  }
  let failSamples = false;
  const runtime: ServiceHostStatusRuntime = {
    async readStatus() {
      if (failSamples) return { ok: false, reason: 'service_host_status_timeout', nextAction: 'Retry.' };
      return {
        ok: true,
        document: {
          schemaVersion: 'pd.service-status.v1',
          installation: { pdHome: PD_HOME, homeDir: 'D:\\Users\\owner', homeSource: 'os.userInfo()', mode: 'production' },
          workspaces: [boundRow(alpha, ['codex']), boundRow(beta, ['openclaw', 'workbuddy']), ...(gamma !== null ? [boundRow(gamma, ['workbuddy'])] : [])],
          discoverySampledAt: '2026-12-28T03:00:00.000Z',
        },
      };
    },
  };
  const catalog = createTargetCatalogManager(runtime, INSTALLATION);
  if (options.withCatalog !== false) await catalog.refresh();
  runningCatalogs.push(catalog);
  const configStore = new WorkspaceConfigStore(path.join(primary, 'console-config'));
  const services: AppServices = {
    workspaceDir: primary,
    configStore,
    workspaceService: new WorkspaceService(configStore),
    feedbackFlags: { openclaw_diagnostician_consumer: { enabled: true } },
    maintainerEmail: getFeedbackMaintainerEmail(primary),
    channelConfig: getFeedbackChannelConfig(primary),
    scopeMode: options.scopeMode ?? 'aggregate',
    installationId: INSTALLATION,
    targetCatalog: options.withCatalog === false ? null : catalog,
  };
  return {
    primary,
    alpha,
    beta,
    gamma,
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

/** Stops every fixture's catalog, closes what the routes kept open, and removes its directories. Call from `afterEach`. */
export function cleanupConsoleFixtures(): void {
  for (const catalog of runningCatalogs.splice(0)) catalog.stop();
  // A route that read a real ledger keeps its connection for the next read;
  // on Windows an open file cannot be removed, so the routes are closed first.
  // `closeServices` disposes synchronously (it awaits nothing) — this runs in `afterEach` without being awaited.
  void closeServices();
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A small genuine local trajectory DB in the disposable test workspaces (never production). */
export function seedTestOpportunities(dir: string, host: 'codex' | 'openclaw' | 'workbuddy', count: number): void {
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const db = new Database(path.join(dir, '.state', 'trajectory.db'));
  try {
    // Use the product schema and writer: the CLI reads conversation checkpoints from this same database.
    applyTrajectorySchemaBase(db);
    ensureGovernanceSchema(db);
    for (let i = 0; i < count; i++) recordObservationOpportunity(db, {
      hostKind: host, sessionId: 's', turnId: 'fixture-turn', toolCallId: 'call-' + i,
      toolName: 'fixture_read', preReceivedAt: '2027-01-01T01:00:00Z',
    });
  } finally { db.close(); }
}
