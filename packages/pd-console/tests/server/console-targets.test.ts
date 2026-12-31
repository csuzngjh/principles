/**
 * Trusted target catalog and request-level dispatch of the multi-host Console
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.1/§4.2).
 *
 * What these tests pin:
 *   - which discovery rows become readable/writable targets (归属判据), and
 *     that an untrusted or unverifiable document never yields one;
 *   - the opaque shape: a ref is a digest of the canonical directory, the
 *     binding revision moves with the binding and not with anything else, and
 *     no path leaves the server through the public catalog;
 *   - the freshness lifecycle (pending → ready → stale/unavailable) and the
 *     single-flight refresh;
 *   - every refusal of the dispatch, each BEFORE a handler could run.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { IncomingMessage } from 'node:http';
import {
  CONSOLE_AGGREGATION_PROTOCOL_VERSION,
  buildConsoleTargets,
  chooseAggregateAnchor,
  consoleInstanceId,
  createTargetCatalogManager,
  isTargetDispatchable,
  readTargetRequest,
  resolveRequestTarget,
  TARGET_DISPATCHABLE_PREFIXES,
  toPublicCatalog,
  WORKSPACE_REF_HEADER,
  BINDING_REVISION_HEADER,
  type ConsoleTargetCatalog,
} from '../../src/server/console-targets.js';
import type { ServiceHostStatusRuntime } from '../../src/server/routes/service-host.js';
import { deriveInstallationId, deriveWorkspaceRefOfDirectory } from '@principles/install-layout';

const PD_HOME = 'D:\\pd-home';
const SHARED_WORKSPACE = process.platform === 'win32' ? 'D:\\projects\\shared' : '/projects/shared';
const INSTALLATION = deriveInstallationId(PD_HOME);

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    canonicalDir: SHARED_WORKSPACE,
    discoveryVerdict: 'authorized',
    ownerState: 'service_host_owned',
    effectiveOwner: 'service_host',
    hosts: ['codex', 'openclaw'],
    hostBindingState: 'bound',
    sources: [
      { source: 'claim', host: 'codex', via: 'host_declaration', path: SHARED_WORKSPACE },
      { source: 'manifest', path: SHARED_WORKSPACE },
    ],
    checks: { directory: 'present', stateDir: 'present', realpathResolved: true },
    ...overrides,
  };
}

function statusDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'pd.service-status.v1',
    installation: { pdHome: PD_HOME, homeDir: 'D:\\Users\\owner', homeSource: 'os.userInfo()', mode: 'production' },
    workspaces: [row()],
    discoverySampledAt: '2026-12-28T03:00:00.000Z',
    ...overrides,
  };
}

const baseRequest = { request: { workspaceRef: null, bindingRevision: null }, routePath: '/api/pain-inbox', mutating: false, scopeMode: 'aggregate', primaryWorkspaceDir: 'D:\\entry-hint' } as const;

function readyCatalog(workspaces: Record<string, unknown>[] = [row()]): ConsoleTargetCatalog {
  return buildConsoleTargets(statusDocument({ workspaces }), INSTALLATION);
}

describe('buildConsoleTargets — which discovery rows become targets', () => {
  it('an authorized, bound target of the verified Owner is readable and writable, with its hosts and no path', () => {
    const catalog = buildConsoleTargets(statusDocument(), INSTALLATION);
    expect(catalog.status).toBe('ready');
    expect(catalog.degradedReason).toBeNull();
    expect(catalog.sampledAt).toBe('2026-12-28T03:00:00.000Z');
    const [target] = catalog.targets;
    expect(target?.readable).toBe(true);
    expect(target?.writable).toBe(true);
    expect(target?.conflict).toBe(false);
    expect(target?.hostKinds).toEqual(['codex', 'openclaw']);
    expect(target?.name).toBe('shared');
    expect(target?.canonicalDir).toBe(SHARED_WORKSPACE);
    const publicCatalog = toPublicCatalog(catalog, CONSOLE_AGGREGATION_PROTOCOL_VERSION);
    expect(JSON.stringify(publicCatalog)).not.toContain('projects');
    expect(publicCatalog.aggregationProtocolVersion).toBe(CONSOLE_AGGREGATION_PROTOCOL_VERSION);
    expect(publicCatalog.dispatchablePrefixes).toEqual([...TARGET_DISPATCHABLE_PREFIXES]);
  });

  it('the ref is the digest of the canonical directory — what the launcher derives for an explicit --workspace', () => {
    const catalog = buildConsoleTargets(statusDocument(), INSTALLATION);
    expect(catalog.targets[0]?.workspaceRef).toBe(deriveWorkspaceRefOfDirectory(SHARED_WORKSPACE));
    // One directory, however it is spelled.
    expect(deriveWorkspaceRefOfDirectory(process.platform === 'win32' ? 'd:/projects/SHARED/' : '/projects/shared/')).toBe(catalog.targets[0]?.workspaceRef);
  });

  it('a status from another installation serves nothing — no workspace crosses installations', () => {
    const catalog = buildConsoleTargets(statusDocument({
      installation: { pdHome: 'D:\\somewhere-else', homeDir: 'D:\\Users\\owner', homeSource: 'os.userInfo()' },
    }), INSTALLATION);
    expect(catalog.status).toBe('unavailable');
    expect(catalog.targets).toEqual([]);
    expect(catalog.degradedReason).toBe('service_host_status_installation_mismatch');
  });

  it('an unverified Owner (injected home) lists targets but reads and writes none of them, and says why', () => {
    const catalog = buildConsoleTargets(statusDocument({
      installation: { pdHome: PD_HOME, homeDir: 'D:\\Users\\owner', homeSource: 'injected' },
    }), INSTALLATION);
    expect(catalog.status).toBe('ready');
    expect(catalog.targets).toHaveLength(1);
    expect(catalog.targets[0]?.readable).toBe(false);
    expect(catalog.targets[0]?.writable).toBe(false);
    expect(catalog.degradedReason).toBe('owner_unverified');
    expect(catalog.nextAction).toMatch(/single-workspace Console/);
  });

  it.each([
    ['unavailable', { checks: { directory: 'missing', stateDir: 'missing', realpathResolved: false }, reason: 'workspace_directory_missing' }],
    ['degraded', { checks: { directory: 'present', stateDir: 'missing', realpathResolved: true }, reason: 'state_dir_missing' }],
    ['invalid', { reason: 'identity_unresolvable' }],
    ['conflicting', { hosts: ['codex', 'openclaw', 'workbuddy'], reason: 'cross_host_containment' }],
  ] as const)('a %s target is listed with its reason, never read, never written', (verdict, overrides) => {
    const catalog = buildConsoleTargets(statusDocument({ workspaces: [row({ discoveryVerdict: verdict, ...overrides })] }), INSTALLATION);
    const [target] = catalog.targets;
    expect(target?.discoveryVerdict).toBe(verdict);
    expect(target?.readable).toBe(false);
    expect(target?.writable).toBe(false);
    expect(target?.conflict).toBe(verdict === 'conflicting');
    expect(target?.reason).toBe(overrides.reason);
  });

  it('a "discovered" location that carries no PD state is not read', () => {
    const catalog = buildConsoleTargets(statusDocument({
      workspaces: [row({ discoveryVerdict: 'discovered', checks: { directory: 'present', stateDir: 'missing', realpathResolved: true }, reason: 'no_governance_state' })],
    }), INSTALLATION);
    expect(catalog.targets[0]?.readable).toBe(false);
  });

  it('excludes only unregistered default hints, retaining actual target failures and stable revisions', () => {
    const defaultHint = (canonicalDir: string, exists: boolean) => row({
      canonicalDir, hosts: ['openclaw'],
      sources: [{ source: 'claim', host: 'openclaw', via: 'default', path: canonicalDir }],
      discoveryVerdict: 'discovered',
      checks: { directory: exists ? 'present' : 'missing', stateDir: exists ? 'missing' : 'unchecked', realpathResolved: exists },
      reason: exists ? 'pd_state_dir_not_initialized' : 'default_location_not_created_yet',
    });
    const registered = [row(), row({ canonicalDir: SHARED_WORKSPACE + '-codex', hosts: ['codex'], sources: [{ source: 'manifest', path: SHARED_WORKSPACE + '-codex' }] }),
      row({ canonicalDir: SHARED_WORKSPACE + '-workbuddy', hosts: ['workbuddy'], sources: [{ source: 'manifest', path: SHARED_WORKSPACE + '-workbuddy' }] })];
    const hints = [defaultHint(SHARED_WORKSPACE + '-clawd', false), defaultHint(SHARED_WORKSPACE + '-default', true)];
    const actual = readyCatalog([...registered, ...hints]);
    const expected = readyCatalog(registered);
    expect(actual.status, actual.degradedReason ?? '').toBe('ready');
    expect(actual.targets).toEqual(expected.targets);
    expect(actual.targets).toHaveLength(3);
    expect(actual.bindingRevision).toBe(expected.bindingRevision);
    expect(toPublicCatalog(actual, CONSOLE_AGGREGATION_PROTOCOL_VERSION).targets).toHaveLength(3);

    const broken = row({ canonicalDir: SHARED_WORKSPACE + '-broken', discoveryVerdict: 'unavailable',
      sources: [{ source: 'manifest', path: SHARED_WORKSPACE + '-broken' }],
      checks: { directory: 'missing', stateDir: 'unchecked', realpathResolved: false }, reason: 'workspace_directory_missing' });
    const degraded = readyCatalog([...registered, ...hints, broken]);
    expect(degraded.targets).toHaveLength(4);
    expect(degraded.targets.find((target) => target.canonicalDir === broken.canonicalDir)).toMatchObject({
      readable: false, writable: false, reason: 'workspace_directory_missing',
    });
  });

  it('a document the status route would refuse is refused here too — no target from an unverified row', () => {
    const catalog = buildConsoleTargets(statusDocument({ schemaVersion: 'pd.service-status.v2' }), INSTALLATION);
    expect(catalog.status).toBe('unavailable');
    expect(catalog.degradedReason).toBe('service_host_status_schema_violation:schemaVersion');
    expect(catalog.targets).toEqual([]);
  });

  it('two workspaces sharing one directory are two discovery rows at most once — and distinct directories stay distinct targets', () => {
    const catalog = buildConsoleTargets(statusDocument({
      workspaces: [row(), row({ canonicalDir: 'D:\\projects\\codex-only', hosts: ['codex'], sources: [{ source: 'claim', host: 'codex', via: 'host_declaration', path: 'D:\\projects\\codex-only' }] })],
    }), INSTALLATION);
    expect(catalog.targets.map((target) => target.workspaceRef)).toHaveLength(2);
    expect(new Set(catalog.targets.map((target) => target.workspaceRef)).size).toBe(2);
  });
});

describe('bindingRevision', () => {
  const shared = row();
  const codexOnly = row({ canonicalDir: 'D:\\projects\\b', hosts: ['codex'], sources: [{ source: 'manifest', path: 'D:\\projects\\b' }] });
  const revisionOf = (catalog: ConsoleTargetCatalog, canonicalDir: string): string | undefined =>
    catalog.targets.find((target) => target.canonicalDir === canonicalDir)?.bindingRevision;

  it('stays put across samples and row order, and moves when a host or a binding record moves', () => {
    const first = buildConsoleTargets(statusDocument({ workspaces: [shared, codexOnly] }), INSTALLATION);
    const later = buildConsoleTargets(statusDocument({ discoverySampledAt: '2026-12-28T09:00:00.000Z', workspaces: [codexOnly, shared] }), INSTALLATION);
    expect(first.bindingRevision).toBe(later.bindingRevision);
    expect(revisionOf(first, SHARED_WORKSPACE)).toBe(revisionOf(later, SHARED_WORKSPACE));

    const hostAdded = buildConsoleTargets(statusDocument({ workspaces: [row({ hosts: ['codex', 'openclaw', 'workbuddy'] }), codexOnly] }), INSTALLATION);
    expect(revisionOf(hostAdded, SHARED_WORKSPACE)).not.toBe(revisionOf(first, SHARED_WORKSPACE));
    const bindingMoved = buildConsoleTargets(statusDocument({ workspaces: [row({ sources: [{ source: 'manifest', path: SHARED_WORKSPACE }] }), codexOnly] }), INSTALLATION);
    expect(revisionOf(bindingMoved, SHARED_WORKSPACE)).not.toBe(revisionOf(first, SHARED_WORKSPACE));
    // One target moving moves the catalog revision; a sample that changed
    // nothing does not.
    expect(hostAdded.bindingRevision).not.toBe(first.bindingRevision);
    expect(later.bindingRevision).toBe(first.bindingRevision);
  });
});

function runtimeSequenced(results: Array<Awaited<ReturnType<ServiceHostStatusRuntime['readStatus']>>>): ServiceHostStatusRuntime & { calls: number } {
  const runtime = {
    calls: 0,
    async readStatus() {
      const next = results[runtime.calls] ?? results[results.length - 1];
      runtime.calls += 1;
      return next as Awaited<ReturnType<ServiceHostStatusRuntime['readStatus']>>;
    },
  };
  return runtime;
}

describe('target catalog manager — freshness without blocking on the CLI', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is pending until the first sample, then ready', async () => {
    const manager = createTargetCatalogManager(runtimeSequenced([{ ok: true, document: statusDocument() }]), INSTALLATION);
    expect(manager.current().status).toBe('pending');
    const catalog = await manager.refresh();
    expect(catalog.status).toBe('ready');
    expect(manager.current()).toBe(catalog);
  });

  it('a failed refresh after a good one is stale: the last verified targets stay readable and the failure is named', async () => {
    const manager = createTargetCatalogManager(runtimeSequenced([
      { ok: true, document: statusDocument() },
      { ok: false, reason: 'service_host_status_timeout', nextAction: 'Retry.' },
    ]), INSTALLATION);
    await manager.refresh();
    const stale = await manager.refresh();
    expect(stale.status).toBe('stale');
    expect(stale.degradedReason).toBe('service_host_status_timeout');
    expect(stale.nextAction).toBe('Retry.');
    expect(stale.targets[0]?.readable).toBe(true);
    // …but a stale binding is not re-verified, so no write is dispatched.
    const write = resolveRequestTarget({ ...baseRequest, request: { workspaceRef: stale.targets[0]?.workspaceRef ?? '', bindingRevision: stale.targets[0]?.bindingRevision ?? '' }, mutating: true, catalog: stale });
    expect(write.ok).toBe(false);
    if (!write.ok) expect(write.error).toBe('target_binding_unverified');
  });

  it('a failed first sample is unavailable — never "pending" forever and never "no targets"', async () => {
    const manager = createTargetCatalogManager(runtimeSequenced([{ ok: false, reason: 'service_host_status_failed', nextAction: 'Run it in a terminal.' }]), INSTALLATION);
    const catalog = await manager.refresh();
    expect(catalog.status).toBe('unavailable');
    expect(catalog.degradedReason).toBe('service_host_status_failed');
    expect(catalog.bindingRevision).toBeNull();
  });

  it('a throwing runtime is contained as a named failure', async () => {
    const manager = createTargetCatalogManager({
      async readStatus() { throw new Error('spawn exploded'); },
    }, INSTALLATION);
    const catalog = await manager.refresh();
    expect(catalog.status).toBe('unavailable');
    expect(catalog.degradedReason).toBe('service_host_status_failed:spawn exploded');
  });

  it('refresh is single-flight: two concurrent callers share one status read', async () => {
    let release: (value: void) => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runtime = runtimeSequenced([{ ok: true, document: statusDocument() }]);
    const manager = createTargetCatalogManager({
      async readStatus() {
        await gate;
        return runtime.readStatus();
      },
    }, INSTALLATION);
    const first = manager.refresh();
    const second = manager.refresh();
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(runtime.calls).toBe(1);
    expect(a).toBe(b);
  });

  it('start samples at once and on the interval; stop ends it', async () => {
    vi.useFakeTimers();
    const runtime = runtimeSequenced([{ ok: true, document: statusDocument() }]);
    const manager = createTargetCatalogManager(runtime, INSTALLATION);
    manager.start(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(3500);
    expect(runtime.calls).toBe(4);
    manager.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(runtime.calls).toBe(4);
  });
});

describe('isTargetDispatchable — the one list the server and the UI share', () => {
  it('covers every business mount and none of the installation-level ones', () => {
    for (const routePath of ['/api/pain-inbox', '/api/principles', '/api/principles/core', '/api/approvals/abc/approve', '/api/config/summary', '/api/governance/queue', '/api/feedback/reports', '/api/lifecycle', '/api/health/ingestion']) {
      expect(isTargetDispatchable(routePath)).toBe(true);
    }
    for (const routePath of ['/api/health', '/api/update', '/api/update/history/prune', '/api/workspaces', '/api/service-host/status', '/api/owner-identity', '/api/console/targets']) {
      expect(isTargetDispatchable(routePath)).toBe(false);
    }
    // A prefix is a path segment, not a string start.
    expect(isTargetDispatchable('/api/evidence-chain-of-trust')).toBe(false);
    expect(isTargetDispatchable('/api/configuration')).toBe(false);
  });

  it('every entry is an /api/ path without a trailing slash or query', () => {
    for (const prefix of TARGET_DISPATCHABLE_PREFIXES) {
      expect(prefix).toMatch(/^\/api\/[a-z0-9-]+(\/[a-z0-9-]+)*$/);
    }
  });
});

describe('readTargetRequest', () => {
  it('reads the target from the headers or the query, headers first', () => {
    const req = {
      url: '/api/pain-inbox?workspaceRef=ws_query&bindingRevision=bind_query',
      headers: { [WORKSPACE_REF_HEADER]: 'ws_header', [BINDING_REVISION_HEADER]: 'bind_header' },
    } as unknown as IncomingMessage;
    expect(readTargetRequest(req)).toEqual({ workspaceRef: 'ws_header', bindingRevision: 'bind_header' });
    const queryOnly = { url: '/api/pain-inbox?workspaceRef=ws_query&bindingRevision=bind_query', headers: {} } as unknown as IncomingMessage;
    expect(readTargetRequest(queryOnly)).toEqual({ workspaceRef: 'ws_query', bindingRevision: 'bind_query' });
    const none = { url: '/api/pain-inbox', headers: {} } as unknown as IncomingMessage;
    expect(readTargetRequest(none)).toEqual({ workspaceRef: null, bindingRevision: null });
  });
});

describe('resolveRequestTarget', () => {
  const target = () => readyCatalog().targets[0];
  const addressed = (overrides: Partial<Parameters<typeof resolveRequestTarget>[0]> = {}) => {
    const catalog = readyCatalog();
    const first = catalog.targets[0];
    if (first === undefined) throw new Error('fixture target missing');
    return resolveRequestTarget({
      ...baseRequest,
      request: { workspaceRef: first.workspaceRef, bindingRevision: first.bindingRevision },
      catalog,
      ...overrides,
    });
  };

  it('a single-workspace instance serves its bound workspace and refuses any target', () => {
    const plain = resolveRequestTarget({ ...baseRequest, scopeMode: 'single' });
    expect(plain).toEqual({ ok: true, workspaceDir: 'D:\\entry-hint', target: null });
    const withTarget = resolveRequestTarget({ ...baseRequest, scopeMode: 'single', request: { workspaceRef: 'ws_x', bindingRevision: null } });
    expect(withTarget.ok).toBe(false);
    if (!withTarget.ok) {
      expect(withTarget.status).toBe(403);
      expect(withTarget.error).toBe('target_scope_mismatch');
    }
  });

  it('an aggregate instance never serves the startup directory to an unaddressed business request — it names the readable targets instead', () => {
    const catalog = readyCatalog([
      row(),
      row({ canonicalDir: 'D:\\projects\\broken', discoveryVerdict: 'unavailable', checks: { directory: 'missing', stateDir: 'missing', realpathResolved: false }, reason: 'workspace_directory_missing' }),
    ]);
    const result = resolveRequestTarget({ ...baseRequest, catalog });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(428);
      expect(result.error).toBe('target_required');
      expect(result.details?.targets).toEqual([
        expect.objectContaining({ workspaceRef: catalog.targets[0]?.workspaceRef, readable: true }),
      ]);
      expect(JSON.stringify(result.details)).not.toContain('projects');
    }
  });

  it('an installation-level route takes the startup directory when unaddressed, and refuses a target', () => {
    const machine = { ...baseRequest, routePath: '/api/update/history/prune', mutating: true };
    expect(resolveRequestTarget(machine)).toEqual({ ok: true, workspaceDir: 'D:\\entry-hint', target: null });
    const withTarget = resolveRequestTarget({ ...machine, request: { workspaceRef: target()?.workspaceRef ?? 'ws_x', bindingRevision: null } });
    expect(withTarget.ok).toBe(false);
    if (!withTarget.ok) expect(withTarget.error).toBe('target_not_applicable');
  });

  it('serves a readable target from ITS directory, not the startup one', () => {
    const result = addressed();
    expect(result).toEqual({ ok: true, workspaceDir: SHARED_WORKSPACE, target: expect.objectContaining({ workspaceRef: target()?.workspaceRef }) });
  });

  it('a read of a target needs no binding revision; a write does', () => {
    expect(addressed({ request: { workspaceRef: target()?.workspaceRef ?? '', bindingRevision: null }, mutating: true }).ok).toBe(false);
    const missing = addressed({ request: { workspaceRef: target()?.workspaceRef ?? '', bindingRevision: null }, mutating: true });
    if (!missing.ok) {
      expect(missing.status).toBe(428);
      expect(missing.error).toBe('binding_revision_required');
    }
    expect(addressed({ mutating: true }).ok).toBe(true);
  });

  it('a write prepared against another revision of the target is refused before any mutation', () => {
    const result = addressed({ request: { workspaceRef: target()?.workspaceRef ?? '', bindingRevision: 'bind_stale' }, mutating: true });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.error).toBe('target_stale');
    }
  });

  it('a conflict, an unreadable and an unknown target each refuse with their own code', () => {
    const catalog = readyCatalog([
      row({ canonicalDir: 'D:\\projects\\contested', discoveryVerdict: 'conflicting', reason: 'cross_host_containment', nextAction: 'Resolve the bindings.' }),
      row({ canonicalDir: 'D:\\projects\\gone', discoveryVerdict: 'unavailable', checks: { directory: 'missing', stateDir: 'missing', realpathResolved: false }, reason: 'workspace_directory_missing' }),
    ]);
    const [contested, gone] = catalog.targets;
    const conflict = resolveRequestTarget({ ...baseRequest, request: { workspaceRef: contested?.workspaceRef ?? '', bindingRevision: null }, catalog });
    if (!conflict.ok) {
      expect(conflict.error).toBe('target_conflict');
      expect(conflict.message).toBe('cross_host_containment');
      expect(conflict.nextAction).toBe('Resolve the bindings.');
    } else expect.fail('a conflicting target was served');
    const unreadable = resolveRequestTarget({ ...baseRequest, request: { workspaceRef: gone?.workspaceRef ?? '', bindingRevision: null }, catalog });
    if (!unreadable.ok) {
      expect(unreadable.status).toBe(403);
      expect(unreadable.error).toBe('target_unreadable');
    } else expect.fail('an unavailable target was served');
    const unknown = resolveRequestTarget({ ...baseRequest, request: { workspaceRef: 'ws_not-listed', bindingRevision: null }, catalog });
    if (!unknown.ok) {
      expect(unknown.status).toBe(404);
      expect(unknown.error).toBe('target_unknown');
    } else expect.fail('an unlisted ref was served');
  });

  it('a reference of the wrong shape is no reference — and whatever was sent is never echoed back', () => {
    const catalog = readyCatalog();
    const odd = 'ws_"><script>alert(1)</script>';
    const result = resolveRequestTarget({ ...baseRequest, request: { workspaceRef: odd, bindingRevision: null }, catalog });
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.error).toBe('target_unknown');
      expect(JSON.stringify(result)).not.toContain('script');
      expect(JSON.stringify(result)).not.toContain('ws_">');
    } else expect.fail('a malformed ref was served');
  });

  it('an unverified Owner leaves every target listed but refused, read and write alike', () => {
    const catalog = buildConsoleTargets(statusDocument({
      installation: { pdHome: PD_HOME, homeDir: 'D:\\Users\\owner', homeSource: 'injected' },
    }), INSTALLATION);
    const first = catalog.targets[0];
    const read = resolveRequestTarget({ ...baseRequest, request: { workspaceRef: first?.workspaceRef ?? '', bindingRevision: first?.bindingRevision ?? '' }, catalog });
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.error).toBe('target_unreadable');
    const result = resolveRequestTarget({ ...baseRequest, mutating: true, catalog });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.details?.targets).toEqual([]);
  });

  it('pending, unavailable and catalog-less aggregates refuse with 503 — never a fallback directory', () => {
    const pending = resolveRequestTarget({ ...baseRequest, request: { workspaceRef: 'ws_x', bindingRevision: null }, catalog: { status: 'pending', sampledAt: null, bindingRevision: null, degradedReason: null, nextAction: null, targets: [] } });
    if (!pending.ok) {
      expect(pending.status).toBe(503);
      expect(pending.error).toBe('targets_pending');
    }
    const unavailable = resolveRequestTarget({ ...baseRequest, request: { workspaceRef: 'ws_x', bindingRevision: null }, catalog: { status: 'unavailable', sampledAt: null, bindingRevision: null, degradedReason: 'service_host_status_failed', nextAction: null, targets: [] } });
    if (!unavailable.ok) {
      expect(unavailable.status).toBe(503);
      expect(unavailable.error).toBe('targets_unavailable');
      expect(unavailable.message).toBe('service_host_status_failed');
    }
    const noCatalog = resolveRequestTarget({ ...baseRequest, request: { workspaceRef: 'ws_x', bindingRevision: null } });
    if (!noCatalog.ok) {
      expect(noCatalog.error).toBe('targets_unavailable');
      expect(noCatalog.message).toBe('target_catalog_missing');
    }
  });
});

describe('chooseAggregateAnchor — where a workspace-less aggregate instance anchors', () => {
  const conflicting = row({ canonicalDir: 'D:\\projects\\conflicted', discoveryVerdict: 'conflicting', reason: 'workspace_containment_conflict:workbuddy:payload_binding:D\\projects\\conflicted', nextAction: 'Fix the binding; the workspace will not be served until then.' });
  const verified = row({ canonicalDir: 'D:\\projects\\verified', hosts: ['workbuddy'], sources: [{ source: 'claim', host: 'workbuddy', via: 'host_declaration', path: 'D:\\projects\\verified' }] });
  const withoutState = row({ canonicalDir: 'D:\\projects\\empty', discoveryVerdict: 'discovered', checks: { directory: 'present', stateDir: 'missing', realpathResolved: true }, reason: 'no_governance_state' });

  it('is the first target the installation bound and this Owner can read and write — the one the update history may go to', () => {
    const catalog = readyCatalog([conflicting, withoutState, verified]);
    expect(catalog.status, catalog.degradedReason ?? '').toBe('ready');
    expect(catalog.targets).toHaveLength(3);
    const anchor = chooseAggregateAnchor(catalog);
    expect(anchor?.canonicalDir).toBe('D:\\projects\\verified');
    expect(anchor?.hostKinds).toEqual(['workbuddy']);
  });

  it('is never an unverified location, a conflicting binding, or anything but a ready catalog', () => {
    expect(chooseAggregateAnchor(readyCatalog([conflicting, withoutState]))).toBeNull();
    expect(chooseAggregateAnchor(readyCatalog([row()]))?.canonicalDir).toBe(SHARED_WORKSPACE);
    // An unverified Owner lists targets but trusts none — nothing is anchored.
    const unverified = buildConsoleTargets(statusDocument({ installation: { pdHome: PD_HOME, homeDir: 'D:\\Users\\owner', homeSource: 'env', mode: 'production' } }), INSTALLATION);
    expect(unverified.targets).toHaveLength(1);
    expect(chooseAggregateAnchor(unverified)).toBeNull();
    const anotherInstallation = buildConsoleTargets(statusDocument({ installation: { pdHome: 'D:\\another-install', homeDir: 'D:\\Users\\owner', homeSource: 'os.userInfo()', mode: 'production' } }), INSTALLATION);
    expect(anotherInstallation.status).toBe('unavailable');
    expect(chooseAggregateAnchor(anotherInstallation)).toBeNull();
    expect(chooseAggregateAnchor({ ...readyCatalog(), status: 'pending' })).toBeNull();
    expect(chooseAggregateAnchor({ ...readyCatalog(), status: 'unavailable' })).toBeNull();
    expect(chooseAggregateAnchor({ ...readyCatalog(), status: 'stale' })).toBeNull();
  });
});

describe('consoleInstanceId', () => {
  it('identifies one process run: the pid and the moment it started', () => {
    const id = consoleInstanceId();
    expect(id).toMatch(new RegExp(`^${process.pid}-\\d{4}-\\d{2}-\\d{2}T`));
    expect(consoleInstanceId()).toBe(id);
  });
});
