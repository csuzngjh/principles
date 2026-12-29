/**
 * Aggregate entry of the Console launcher (SPEC-PD-MULTI-HOST-GOVERNANCE-
 * CONSOLE-001 §4.0): the handshake, the reuse decision, the deep link, the
 * pointer record and the per-installation launch lock.
 *
 * Everything here runs against an injected model of the machine — which ports
 * are held by which console, what each answers — so the decisions are pinned
 * without sockets or processes. The real CLI is exercised end to end in
 * commands/console-open.test.ts.
 *
 * The rule under test, throughout: an instance is reused ONLY when it is the
 * aggregate of this installation, run by this Owner, in a protocol this
 * launcher speaks, at the version it would start — and a workspace is opened
 * ONLY when that instance's own re-verified target list names it. Port
 * health alone never decides anything.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CONSOLE_AGGREGATION_PROTOCOL_VERSION,
  canonicalWorkspacePath,
  consoleLaunchLockPath,
  deriveInstallationId,
  deriveWorkspaceRefOfDirectory,
  processOwnerScope,
  type PdHomeResolution,
  type PdHomeSuccess,
  type WorkspacePathIdentityDeps,
} from '@principles/install-layout';
import {
  acquireConsoleLaunchLock,
  buildTargetPageUrl,
  chooseConsolePort,
  findRunningAggregate,
  judgeAggregateInstance,
  judgeStartedInstance,
  parseConsoleInstanceIdentity,
  parseConsoleInstanceRecord,
  parseConsoleTargetsCatalog,
  planConsoleEntry,
  readConsoleInstanceRecord,
  waitForConsoleTargets,
  writeConsoleInstanceRecord,
  type ConsoleEntryDeps,
  type ConsoleEntryIdentity,
  type ConsoleHealthProbeResult,
  type ConsoleInstanceIdentity,
  type ConsoleInstanceRecord,
} from '../../src/services/console-launcher.js';
import { resolveConsoleScope } from '../../src/commands/console.js';

const OWN: ConsoleEntryIdentity = { installationId: 'inst_own', ownerScope: 'owner_own', consoleVersion: '1.2.3' };
const ALPHA = path.resolve('D:\\workspaces\\alpha');
const BETA = path.resolve('D:\\workspaces\\beta');
const refOf = (dir: string): string => deriveWorkspaceRefOfDirectory(dir);

function identity(overrides: Partial<ConsoleInstanceIdentity> = {}): ConsoleInstanceIdentity {
  return {
    installationId: OWN.installationId,
    instanceId: '111-2026-12-28T10:00:00.000Z',
    consoleVersion: OWN.consoleVersion,
    scopeMode: 'aggregate',
    aggregationProtocolVersion: CONSOLE_AGGREGATION_PROTOCOL_VERSION,
    ownerScope: OWN.ownerScope,
    bindingRevision: 'bind_catalog',
    ...overrides,
  };
}

function healthy(instance: ConsoleInstanceIdentity): ConsoleHealthProbeResult {
  return { healthy: true, authenticationMode: 'no_auth', instance: { pid: 4242, serverEntry: null, webIndexExists: true }, identity: instance };
}

function target(dir: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspaceRef: refOf(dir), bindingRevision: `bind_${path.basename(dir)}`, hostKinds: ['codex'], name: path.basename(dir),
    discoveryVerdict: 'authorized', readable: true, writable: true, conflict: false, reason: null, nextAction: null, ...overrides,
  };
}

function catalogOf(targets: Record<string, unknown>[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    aggregationProtocolVersion: CONSOLE_AGGREGATION_PROTOCOL_VERSION, status: 'ready', sampledAt: '2026-12-28T10:00:00.000Z',
    bindingRevision: 'bind_catalog', degradedReason: null, nextAction: null, dispatchablePrefixes: ['/api/pain-inbox'], targets, ...overrides,
  };
}

interface FakeConsole {
  health: ConsoleHealthProbeResult;
  /** What the targets route answers; a missing entry answers null (no route). */
  targets?: unknown;
  refreshTargets?: unknown;
}

/** A model of the machine: which port is held, by what, and what it answers. */
class Machine {
  readonly ports = new Map<number, { inUse: boolean; console?: FakeConsole }>();
  readonly probed: number[] = [];
  readonly targetsAsked: { port: number; refresh: boolean }[] = [];
  checks = 0;

  hold(port: number, inUse = true, console?: FakeConsole): this {
    this.ports.set(port, { inUse, console });
    return this;
  }

  free(port: number): this {
    this.ports.set(port, { inUse: false });
    return this;
  }

  deps(extra: Partial<ConsoleEntryDeps> = {}): ConsoleEntryDeps {
    const machine = this;
    return {
      async isPortInUse(_host, port) {
        machine.checks += 1;
        return machine.ports.get(port)?.inUse ?? false;
      },
      async probeConsoleHealth(options) {
        machine.probed.push(options.port);
        return machine.ports.get(options.port)?.console?.health ?? { healthy: false, reason: 'connection refused', failureKind: 'unreachable' };
      },
      async requestTargets(_host, port, refresh) {
        machine.targetsAsked.push({ port, refresh });
        const held = machine.ports.get(port)?.console;
        return refresh ? (held?.refreshTargets ?? null) : (held?.targets ?? null);
      },
      ...extra,
    };
  }
}

const entry = (overrides: Partial<Parameters<typeof planConsoleEntry>[0]> = {}) => ({ own: OWN, workspaceDir: null, ...overrides });

describe('parseConsoleInstanceIdentity — an absent fact is null, never a match', () => {
  it('reads every handshake field and nulls what is missing or of the wrong type', () => {
    expect(parseConsoleInstanceIdentity({
      installationId: 'inst_x', instanceId: 'pid-1', consoleVersion: '1.0.0', scopeMode: 'aggregate',
      aggregationProtocolVersion: 2, ownerScope: 'owner_x', bindingRevision: null,
    })).toEqual({
      installationId: 'inst_x', instanceId: 'pid-1', consoleVersion: '1.0.0', scopeMode: 'aggregate',
      aggregationProtocolVersion: 2, ownerScope: 'owner_x', bindingRevision: null,
    });
    expect(parseConsoleInstanceIdentity({
      installationId: 7, instanceId: '', consoleVersion: true, scopeMode: 'everything',
      aggregationProtocolVersion: '1', ownerScope: {}, bindingRevision: 'bind_x',
    })).toEqual({
      installationId: null, instanceId: null, consoleVersion: null, scopeMode: null,
      aggregationProtocolVersion: null, ownerScope: null, bindingRevision: 'bind_x',
    });
    // A pre-protocol build: no block at all.
    expect(parseConsoleInstanceIdentity({ pid: 1 })).toEqual({
      installationId: null, instanceId: null, consoleVersion: null, scopeMode: null, aggregationProtocolVersion: null, ownerScope: null, bindingRevision: null,
    });
  });
});

describe('parseConsoleTargetsCatalog — every element is checked', () => {
  it('accepts a well-formed catalog', () => {
    const parsed = parseConsoleTargetsCatalog(catalogOf([target(ALPHA)]));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.catalog.targets[0]?.workspaceRef).toBe(refOf(ALPHA));
      expect(parsed.catalog.status).toBe('ready');
    }
  });

  it.each([
    ['not an object', 'nope', '$'],
    ['an unknown status', catalogOf([], { status: 'fine' }), 'status'],
    ['a target that is not an object', catalogOf([target(ALPHA), 'codex']), 'targets[1]'],
    ['a target without a ref', catalogOf([target(ALPHA, { workspaceRef: '' })]), 'targets[0].workspaceRef'],
    ['a target whose readable flag is a string', catalogOf([target(ALPHA, { readable: 'yes' })]), 'targets[0].readable'],
    ['a target with a non-string host', catalogOf([target(ALPHA, { hostKinds: ['codex', 3] })]), 'targets[0].hostKinds'],
    ['a target with a non-text reason', catalogOf([target(ALPHA, { reason: 5 })]), 'targets[0].reason'],
    ['a missing dispatchable prefix list', catalogOf([], { dispatchablePrefixes: undefined }), 'dispatchablePrefixes'],
  ])('refuses the whole catalog on %s', (_case, value, violation) => {
    const parsed = parseConsoleTargetsCatalog(value);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.violation).toBe(violation);
  });
});

describe('judgeAggregateInstance — what may be reused', () => {
  it('matches the aggregate of this installation, this Owner, this protocol and this version', () => {
    expect(judgeAggregateInstance(healthy(identity()), OWN)).toEqual({ match: true });
  });

  it.each([
    ['a pre-protocol build', { healthy: true }, 'single_scope'],
    ['a single-workspace instance', healthy(identity({ scopeMode: 'single' })), 'single_scope'],
    ['a newer protocol than the launcher speaks', healthy(identity({ aggregationProtocolVersion: CONSOLE_AGGREGATION_PROTOCOL_VERSION + 1 })), 'protocol_unsupported'],
    ['another installation', healthy(identity({ installationId: 'inst_other' })), 'other_installation'],
    ['another OS account', healthy(identity({ ownerScope: 'owner_other' })), 'other_owner'],
    ['an instance left over from before an update', healthy(identity({ consoleVersion: '0.9.0' })), 'version_mismatch'],
    ['a healthy answer that is not a PD console', { healthy: false, reason: 'console health JSON was missing healthy/success markers' }, 'not_a_console'],
  ] as const)('does not reuse %s', (_case, health, reason) => {
    const verdict = judgeAggregateInstance(health as ConsoleHealthProbeResult, OWN);
    expect(verdict.match).toBe(false);
    if (!verdict.match) expect(verdict.reason).toBe(reason);
  });

  it('a started instance must answer as the aggregate of this installation', () => {
    expect(judgeStartedInstance(healthy(identity()), OWN)).toEqual({ ok: true });
    const other = judgeStartedInstance(healthy(identity({ installationId: 'inst_other', scopeMode: 'single' })), OWN);
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.reason).toBe('console_identity_mismatch');
    const silent = judgeStartedInstance({ healthy: false }, OWN);
    if (!silent.ok) expect(silent.reason).toBe('console_not_ready');
  });
});

describe('findRunningAggregate — the port window', () => {
  it('returns the lowest port holding a matching aggregate and skips everything else', async () => {
    const machine = new Machine()
      .hold(3100, true, { health: { healthy: false, reason: 'not a console' } })
      .hold(3101, true, { health: healthy(identity({ consoleVersion: '0.9.0' })) })
      .hold(3102, true, { health: healthy(identity({ instanceId: 'first' })) })
      .hold(3103, true, { health: healthy(identity({ instanceId: 'second' })) });
    const scan = await findRunningAggregate('127.0.0.1', OWN, { preferredPort: 3100, deps: machine.deps() });
    expect(scan.found?.port).toBe(3102);
    expect(scan.found?.identity.instanceId).toBe('first');
    expect(scan.rejected).toEqual([
      { port: 3100, reason: 'not_a_console', detail: 'not a console' },
      { port: 3101, reason: 'version_mismatch', detail: 'running 0.9.0, installed 1.2.3' },
    ]);
  });

  it('stops at the first match and never probes a free port', async () => {
    const machine = new Machine().free(3100).free(3101).hold(3102, true, { health: healthy(identity()) }).hold(3103, true, { health: healthy(identity()) });
    const scan = await findRunningAggregate('127.0.0.1', OWN, { preferredPort: 3100, deps: machine.deps() });
    expect(scan.found?.port).toBe(3102);
    expect(machine.probed).toEqual([3102]);
  });

  it('also looks in the default window when the entry prefers another port', async () => {
    const machine = new Machine().hold(3100, true, { health: healthy(identity()) }).free(49400);
    const scan = await findRunningAggregate('127.0.0.1', OWN, { preferredPort: 49400, deps: machine.deps() });
    expect(scan.found?.port).toBe(3100);
  });
});

describe('planConsoleEntry — the normal entry', () => {
  it('refuses a non-loopback host before touching a port', async () => {
    const machine = new Machine();
    const plan = await planConsoleEntry(entry({ host: '0.0.0.0' }), machine.deps());
    expect(plan.status).toBe('refused');
    expect(machine.checks).toBe(0);
  });

  it('with nothing running, starts on the preferred port', async () => {
    const machine = new Machine().free(3100);
    const plan = await planConsoleEntry(entry(), machine.deps());
    expect(plan).toEqual({ status: 'start', port: 3100, host: '127.0.0.1' });
  });

  it('reuses the running aggregate for the default entry and re-verifies its bindings first', async () => {
    const machine = new Machine().hold(3100, true, { health: healthy(identity()), targets: catalogOf([target(ALPHA)]), refreshTargets: catalogOf([target(ALPHA)]) });
    const plan = await planConsoleEntry(entry(), machine.deps());
    expect(plan.status).toBe('reused');
    if (plan.status === 'reused') {
      expect(plan.url).toBe('http://127.0.0.1:3100');
      expect(plan.pageUrl).toBe(plan.url);
      expect(plan.target).toBeNull();
      expect(plan.authenticationMode).toBe('no_auth');
      expect(plan.instanceId).toBe(identity().instanceId);
    }
    // The refresh is the only read when it succeeds: the catalog returned is
    // the one re-verified now, never a cached one.
    expect(machine.targetsAsked).toEqual([{ port: 3100, refresh: true }]);
  });

  it('opens a named workspace by deep link on ITS verified ref; the base url carries neither hash nor query', async () => {
    const machine = new Machine().hold(3100, true, { health: healthy(identity()), refreshTargets: catalogOf([target(ALPHA), target(BETA, { hostKinds: ['openclaw', 'workbuddy'] })]) });
    const plan = await planConsoleEntry(entry({ workspaceDir: BETA }), machine.deps());
    expect(plan.status).toBe('reused');
    if (plan.status === 'reused') {
      expect(plan.target?.hostKinds).toEqual(['openclaw', 'workbuddy']);
      expect(plan.url).toBe('http://127.0.0.1:3100');
      expect(plan.pageUrl).toBe(buildTargetPageUrl('127.0.0.1', 3100, refOf(BETA)));
      expect(plan.pageUrl).toBe(`http://127.0.0.1:3100/?workspaceRef=${refOf(BETA)}`);
    }
  });

  it('a named workspace that is not a target is an error naming the way to manage it on its own', async () => {
    const machine = new Machine().hold(3100, true, { health: healthy(identity()), refreshTargets: catalogOf([target(ALPHA)]) });
    const plan = await planConsoleEntry(entry({ workspaceDir: path.resolve('D:\\workspaces\\unbound') }), machine.deps());
    expect(plan.status).toBe('failed');
    if (plan.status === 'failed') {
      expect(plan.reason).toBe('console_target_unknown');
      expect(plan.nextAction).toMatch(/--scope single --workspace/);
      expect(plan.nextAction).not.toContain('alpha');
    }
  });

  it('a conflicting and an unavailable target are refused with their own reason — never opened, never "first one"', async () => {
    const contested = path.resolve('D:\\workspaces\\contested');
    const gone = path.resolve('D:\\workspaces\\gone');
    const machine = new Machine().hold(3100, true, {
      health: healthy(identity()),
      refreshTargets: catalogOf([
        target(contested, { readable: false, writable: false, conflict: true, discoveryVerdict: 'conflicting', reason: 'cross_host_containment', nextAction: 'Resolve the bindings.' }),
        target(gone, { readable: false, writable: false, discoveryVerdict: 'unavailable', reason: 'workspace_directory_missing' }),
      ]),
    });
    const conflict = await planConsoleEntry(entry({ workspaceDir: contested }), machine.deps());
    if (conflict.status === 'failed') {
      expect(conflict.reason).toBe('console_target_conflict');
      expect(conflict.nextAction).toBe('Resolve the bindings.');
    } else expect.fail('a conflicting target was opened');
    const unreadable = await planConsoleEntry(entry({ workspaceDir: gone }), machine.deps());
    if (unreadable.status === 'failed') {
      expect(unreadable.reason).toBe('console_target_unreadable');
      expect(unreadable.nextAction).toContain('workspace_directory_missing');
    } else expect.fail('an unavailable target was opened');
  });

  it('a catalog that could not be verified refuses a named workspace; the default entry still opens the instance', async () => {
    const unavailable = catalogOf([], { status: 'unavailable', degradedReason: 'service_host_status_failed', bindingRevision: null, sampledAt: null });
    const machine = new Machine().hold(3100, true, { health: healthy(identity()), targets: unavailable, refreshTargets: unavailable });
    const named = await planConsoleEntry(entry({ workspaceDir: ALPHA }), machine.deps());
    if (named.status === 'failed') expect(named.reason).toBe('console_targets_unverified');
    else expect.fail('a workspace was opened on an unverified catalog');
    const whole = await planConsoleEntry(entry(), machine.deps());
    expect(whole.status).toBe('reused');
    if (whole.status === 'reused') expect(whole.note).toBe('The Console reports: service_host_status_failed');
  });

  it('a failed re-verification keeps the last verified targets for reads and says so', async () => {
    const stale = catalogOf([target(ALPHA)], { status: 'stale', degradedReason: 'service_host_status_timeout' });
    const machine = new Machine().hold(3100, true, { health: healthy(identity()), targets: stale, refreshTargets: null });
    const plan = await planConsoleEntry(entry({ workspaceDir: ALPHA }), machine.deps());
    expect(plan.status).toBe('reused');
    if (plan.status === 'reused') {
      expect(plan.catalog.status).toBe('stale');
      expect(plan.note).toMatch(/could not be re-verified just now \(service_host_status_timeout\)/);
    }
  });

  it('a refresh that did not answer is said, even when the list read instead is a verified one', async () => {
    const machine = new Machine().hold(3100, true, { health: healthy(identity()), targets: catalogOf([target(ALPHA)]), refreshTargets: null });
    const plan = await planConsoleEntry(entry({ workspaceDir: ALPHA }), machine.deps());
    if (plan.status !== 'reused') expect.fail('a verified list was not reused');
    else {
      expect(plan.catalog.status).toBe('ready');
      expect(plan.note).toMatch(/could not be re-checked just now/);
    }
  });

  it('an instance that answers nothing on its targets route is not reused', async () => {
    const machine = new Machine().hold(3100, true, { health: healthy(identity()) });
    const plan = await planConsoleEntry(entry(), machine.deps());
    if (plan.status === 'failed') {
      expect(plan.reason).toBe('console_targets_unreadable');
      expect(plan.port).toBe(3100);
    } else expect.fail('an instance without a target list was reused');
  });

  it('an instance answering an unverifiable catalog is not reused', async () => {
    const machine = new Machine().hold(3100, true, { health: healthy(identity()), targets: { status: 'ready', targets: 'yes' }, refreshTargets: { status: 'ready' } });
    const plan = await planConsoleEntry(entry(), machine.deps());
    if (plan.status === 'failed') expect(plan.reason).toBe('console_targets_schema_violation:targets');
    else expect.fail('an unverifiable catalog was reused');
  });

  it('an older single-workspace console on the preferred port is left alone and named; the aggregate starts beside it', async () => {
    const machine = new Machine()
      .hold(3100, true, { health: { healthy: true, authenticationMode: 'no_auth', instance: { pid: 7, serverEntry: null, webIndexExists: true, workspaceDir: ALPHA } } })
      .free(3101);
    const plan = await planConsoleEntry(entry({ workspaceDir: ALPHA }), machine.deps());
    expect(plan.status).toBe('start');
    if (plan.status === 'start') {
      expect(plan.port).toBe(3101);
      expect(plan.note).toMatch(/port 3100 is held by another Console \(single_scope: pre-protocol build\)/);
      expect(plan.note).toMatch(/left running/);
    }
    // The old instance is still held: nothing was evicted.
    expect(machine.ports.get(3100)?.inUse).toBe(true);
  });

  it('after an update the leftover old-version aggregate is not reused; a new one starts and the old is left running', async () => {
    const machine = new Machine().hold(3100, true, { health: healthy(identity({ consoleVersion: '0.9.0' })) }).free(3101);
    const plan = await planConsoleEntry(entry(), machine.deps());
    expect(plan.status).toBe('start');
    if (plan.status === 'start') {
      expect(plan.port).toBe(3101);
      expect(plan.note).toMatch(/version_mismatch/);
    }
    expect(machine.ports.get(3100)?.inUse).toBe(true);
  });

  it('an aggregate of another installation on the preferred port is never reused', async () => {
    const machine = new Machine().hold(3100, true, { health: healthy(identity({ installationId: 'inst_other' })) }).free(3101);
    const plan = await planConsoleEntry(entry(), machine.deps());
    expect(plan.status).toBe('start');
    if (plan.status === 'start') expect(plan.note).toMatch(/other_installation/);
  });

  it('names the console on the port the entry asked for, not one further down the window', async () => {
    const machine = new Machine()
      .hold(3100, true, { health: healthy(identity({ installationId: 'inst_other' })) })
      .hold(49400, true, { health: healthy(identity({ consoleVersion: '0.9.0' })) })
      .free(49401);
    const plan = await planConsoleEntry(entry({ preferredPort: 49400 }), machine.deps());
    if (plan.status !== 'start') expect.fail('nothing of this installation runs: a start was expected');
    else {
      expect(plan.port).toBe(49401);
      expect(plan.note).toMatch(/port 49400 is held by another Console \(version_mismatch: running 0\.9\.0, installed 1\.2\.3\)/);
    }
  });

  it('fails with a reason when the whole fallback window is taken', async () => {
    const machine = new Machine();
    for (let port = 3100; port < 3120; port += 1) machine.hold(port, true, { health: { healthy: false } });
    const plan = await planConsoleEntry(entry(), machine.deps());
    expect(plan.status).toBe('failed');
    if (plan.status === 'failed') expect(plan.reason).toMatch(/no available port in 3101\.\.3120/i);
  });
});

describe('the pointer record — "记录并复用新聚合地址"', () => {
  let tmp: string | undefined;

  afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  const recordPath = (): string => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-console-record-'));
    return path.join(tmp, 'pd-home', 'console-instance.json');
  };

  it('round-trips atomically and ignores a record of another installation', () => {
    const file = recordPath();
    const record: ConsoleInstanceRecord = { installationId: OWN.installationId, instanceId: 'pid-1', host: '127.0.0.1', port: 49400, recordedAt: '2026-12-28T10:00:00.000Z' };
    writeConsoleInstanceRecord(file, record);
    expect(readConsoleInstanceRecord(file, OWN.installationId)).toEqual(record);
    expect(readConsoleInstanceRecord(file, 'inst_other')).toBeNull();
    expect(fs.readdirSync(path.dirname(file))).toEqual(['console-instance.json']);
  });

  it.each([
    ['unreadable JSON', '{not json'],
    ['not an object', '[1,2]'],
    ['a non-loopback host', JSON.stringify({ installationId: OWN.installationId, instanceId: null, host: '0.0.0.0', port: 3100, recordedAt: 'now' })],
    ['an out-of-range port', JSON.stringify({ installationId: OWN.installationId, instanceId: null, host: '127.0.0.1', port: 70000, recordedAt: 'now' })],
    ['a missing timestamp', JSON.stringify({ installationId: OWN.installationId, instanceId: null, host: '127.0.0.1', port: 3100 })],
    ['a non-string instance id', JSON.stringify({ installationId: OWN.installationId, instanceId: 5, host: '127.0.0.1', port: 3100, recordedAt: 'now' })],
  ])('a record that is %s is no record', (_case, contents) => {
    const file = recordPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, 'utf8');
    expect(readConsoleInstanceRecord(file, OWN.installationId)).toBeNull();
  });

  it('finds the aggregate far from this entry\'s preferred port, and falls back to the window when the record is dead', async () => {
    const file = recordPath();
    const live = catalogOf([target(ALPHA)]);
    const machine = new Machine().hold(49400, true, { health: healthy(identity()), targets: live, refreshTargets: live }).free(3100);
    let record: ConsoleInstanceRecord | null = { installationId: OWN.installationId, instanceId: 'pid-1', host: '127.0.0.1', port: 49400, recordedAt: 'now' };
    const deps = machine.deps({ readInstanceRecord: () => record });
    const far = await planConsoleEntry(entry({ preferredPort: 3100, recordPath: file }), deps);
    expect(far.status).toBe('reused');
    if (far.status === 'reused') expect(far.port).toBe(49400);
    // The pointed instance is gone: the record is ignored, nothing else is
    // running in the window, so a new one starts.
    machine.ports.clear();
    const dead = await planConsoleEntry(entry({ preferredPort: 3100, recordPath: file }), deps);
    expect(dead.status).toBe('start');
    if (dead.status === 'start') expect(dead.port).toBe(3100);
    // No record at all: the window is scanned as before.
    record = null;
    machine.ports.clear();
    machine.hold(3102, true, { health: healthy(identity()), refreshTargets: live });
    const scanned = await planConsoleEntry(entry({ preferredPort: 3100, recordPath: file }), deps);
    expect(scanned.status).toBe('reused');
    if (scanned.status === 'reused') expect(scanned.port).toBe(3102);
  });

  it('a record pointing at a console of another installation is ignored — never reused through the pointer', async () => {
    const file = recordPath();
    const machine = new Machine().hold(49400, true, { health: healthy(identity({ installationId: 'inst_other' })) }).free(3100);
    const record: ConsoleInstanceRecord = { installationId: OWN.installationId, instanceId: 'pid-1', host: '127.0.0.1', port: 49400, recordedAt: 'now' };
    const plan = await planConsoleEntry(entry({ recordPath: file }), machine.deps({ readInstanceRecord: () => record }));
    expect(plan.status).toBe('start');
    if (plan.status === 'start') expect(plan.port).toBe(3100);
  });

  it('without a record, an entry preferring another port reuses the aggregate on the default window instead of starting a second one', async () => {
    const file = recordPath();
    const live = catalogOf([target(ALPHA)]);
    const machine = new Machine().hold(3100, true, { health: healthy(identity()), targets: live, refreshTargets: live }).free(49400);
    const plan = await planConsoleEntry(entry({ preferredPort: 49400, recordPath: file }), machine.deps({ readInstanceRecord: () => null }));
    if (plan.status !== 'reused') expect.fail('a running aggregate was passed over and a second one would start');
    else expect(plan.port).toBe(3100);
  });

  it('a pointer that cannot land leaves no temporary file behind', () => {
    const file = recordPath();
    fs.mkdirSync(file, { recursive: true }); // a directory where the record belongs: the rename cannot land
    expect(() => writeConsoleInstanceRecord(file, { installationId: OWN.installationId, instanceId: null, host: '127.0.0.1', port: 3100, recordedAt: 'now' })).toThrow();
    expect(fs.readdirSync(path.dirname(file))).toEqual(['console-instance.json']);
  });

  it('the real reader resolves the record path under the PD home, next to the launch lock', () => {
    const file = recordPath();
    expect(consoleLaunchLockPath(path.dirname(file))).toBe(path.join(path.dirname(file), 'console-launch.lock'));
  });
});

describe('waitForConsoleTargets — a just-started instance', () => {
  it('waits through pending and answers the first sampled catalog', async () => {
    let answers = 0;
    const deps = new Machine().deps({
      async requestTargets() {
        answers += 1;
        return answers < 3 ? catalogOf([], { status: 'pending', bindingRevision: null, sampledAt: null }) : catalogOf([target(ALPHA)]);
      },
    });
    const result = await waitForConsoleTargets('127.0.0.1', 3100, { attempts: 10, intervalMs: 1, deps });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.catalog.targets).toHaveLength(1);
    expect(answers).toBe(3);
  });

  it('reports the last thing it saw when the sample never lands', async () => {
    const silent = new Machine().deps({ async requestTargets() { return null; } });
    const result = await waitForConsoleTargets('127.0.0.1', 3100, { attempts: 3, intervalMs: 1, deps: silent });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('console_targets_unreadable');
  });
});

describe('acquireConsoleLaunchLock — one aggregate start per installation', () => {
  let tmp: string | undefined;
  const lockPath = (): string => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-console-lock-'));
    return path.join(tmp, 'pd-home', 'console-launch.lock');
  };

  afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it('is acquired exclusively, released by its holder, and a second release is harmless', async () => {
    const file = lockPath();
    const first = await acquireConsoleLaunchLock({ lockPath: file, pid: 101, isAlive: () => true });
    expect(first.ok).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
    const second = await acquireConsoleLaunchLock({ lockPath: file, pid: 202, isAlive: () => true, waitMs: 300, pollMs: 20 });
    if (second.ok) expect.fail('a held lock was handed out twice');
    else expect(second.reason).toBe('console_launch_in_progress');
    if (first.ok) {
      first.release();
      first.release();
    }
    expect(fs.existsSync(file)).toBe(false);
    const third = await acquireConsoleLaunchLock({ lockPath: file, pid: 303, isAlive: () => true });
    expect(third.ok).toBe(true);
    if (third.ok) third.release();
  });

  it('takes over the lock of a launcher that is provably gone — a crash never blocks the next entry', async () => {
    const file = lockPath();
    const crashed = await acquireConsoleLaunchLock({ lockPath: file, pid: 404, isAlive: () => false });
    expect(crashed.ok).toBe(true); // acquired, then "crashes" without releasing
    const alive = (pid: number): boolean => pid !== 404;
    const next = await acquireConsoleLaunchLock({ lockPath: file, pid: 505, isAlive: alive, waitMs: 0 });
    expect(next.ok).toBe(true);
    if (next.ok) {
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ pid: 505 });
      next.release();
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  it('waits for a live holder and proceeds once it releases', async () => {
    const file = lockPath();
    const held = await acquireConsoleLaunchLock({ lockPath: file, pid: 606, isAlive: () => true });
    if (!held.ok) throw new Error('fixture lock not acquired');
    setTimeout(() => held.release(), 120);
    const waited = await acquireConsoleLaunchLock({ lockPath: file, pid: 707, isAlive: () => true, waitMs: 2_000, pollMs: 40 });
    expect(waited.ok).toBe(true);
    if (waited.ok) waited.release();
  });

  it('never removes a lock another launcher took over in the meantime', async () => {
    const file = lockPath();
    const mine = await acquireConsoleLaunchLock({ lockPath: file, pid: 808, isAlive: () => false });
    expect(mine.ok).toBe(true);
    // Someone else replaces the file under us (a takeover after a crash).
    fs.writeFileSync(file, JSON.stringify({ pid: 909, startedAt: Date.now(), kind: 'console-launch' }), 'utf8');
    if (mine.ok) mine.release();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ pid: 909 });
  });

  it('a stale lock that cannot be removed is a structured failure, never an endless wait', async () => {
    const file = lockPath();
    // A directory where the lock file belongs: it can neither be read as a
    // lock nor removed as one, and it is older than the takeover age.
    fs.mkdirSync(file, { recursive: true });
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(file, old, old);
    const started = Date.now();
    const result = await acquireConsoleLaunchLock({ lockPath: file, pid: 909, isAlive: () => true, waitMs: 300, pollMs: 50 });
    expect(Date.now() - started).toBeLessThan(5_000);
    if (result.ok) expect.fail('a lock nobody could remove was handed out');
    else {
      expect(result.reason).toBe('console_launch_lock_stuck');
      expect(result.nextAction).toMatch(/could not be removed/);
    }
  });
});

describe('chooseConsolePort — the port mechanism both scopes share', () => {
  it('binds the preferred port when it is free and does not ask again for a probe it was given', async () => {
    const machine = new Machine().free(3100);
    const choice = await chooseConsolePort('127.0.0.1', 3100, { health: { healthy: false, reason: 'connection refused' }, io: machine.deps() });
    expect(choice).toEqual({ ok: true, port: 3100 });
    // With a probe supplied by the caller the mechanism issues no probe of its own.
    expect(machine.probed).toEqual([]);
  });

  it('moves to the next free port when the preferred one is held by something else, and names it', async () => {
    const machine = new Machine().hold(3100, true, { health: { healthy: false, reason: 'not a console' } }).free(3101);
    const choice = await chooseConsolePort('127.0.0.1', 3100, { io: machine.deps() });
    expect(choice).toEqual({ ok: true, port: 3101, note: 'Preferred port 3100 was busy; using 3101 instead' });
  });

  it('a caller-supplied probe of a healthy non-stale console is not repeated either', async () => {
    const machine = new Machine().hold(3100, true).free(3101);
    const given: ConsoleHealthProbeResult = { healthy: true, instance: { pid: 1, serverEntry: null, webIndexExists: true, workspaceDir: ALPHA } };
    const choice = await chooseConsolePort('127.0.0.1', 3100, { health: given, blockerNote: 'port 3100 serves another workspace', io: machine.deps() });
    expect(choice).toEqual({ ok: true, port: 3101, note: 'port 3100 serves another workspace; using 3101 instead' });
    expect(machine.probed).toEqual([]);
  });
});

describe('installation identity — the same home is the same id before and after it exists', () => {
  it('derives one id for a PD home whether or not anything has created it yet', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-console-identity-'));
    try {
      const home = path.join(tmp, 'never', 'created', '.pd');
      const before = deriveInstallationId(home);
      fs.mkdirSync(home, { recursive: true });
      expect(deriveInstallationId(home)).toBe(before);
      expect(deriveInstallationId(home)).not.toBe(deriveInstallationId(path.join(tmp, 'other', '.pd')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('the Owner scope is a digest of this OS account, equal for two processes of the same account', () => {
    expect(processOwnerScope()).toMatch(/^owner_[0-9a-f]{24}$/);
    expect(processOwnerScope()).toBe(processOwnerScope());
    expect(processOwnerScope()).not.toContain(process.env.USERNAME ?? 'no-username-here');
  });

  it('the workspace path identity follows the discovery rule: realpath when resolvable, else the lexical form', () => {
    // Host-absolute inputs, so the expectations hold on whatever machine runs
    // the test: the rule resolves with the HOST's path rules and only folds
    // case when the platform says Windows.
    const plain = path.resolve('Tmp', 'Identity', 'Plain');
    const real = path.resolve('Tmp', 'Identity', 'Real');
    const windows: WorkspacePathIdentityDeps = { platform: 'win32', realpath: (target) => (target.endsWith('Linked') ? real : undefined) };
    expect(canonicalWorkspacePath(path.join(path.dirname(plain), 'Linked'), windows)).toBe(real.toLowerCase());
    expect(canonicalWorkspacePath(plain, windows)).toBe(plain.toLowerCase());
    const posix: WorkspacePathIdentityDeps = { platform: 'linux', realpath: () => undefined };
    // No case-folding off Windows, whatever machine runs the test.
    expect(canonicalWorkspacePath(path.resolve('Tmp', 'A'), posix)).toBe(path.resolve('Tmp', 'A'));
  });
});

describe('resolveConsoleScope — which scope the normal entry opens', () => {
  const productionHome = (): PdHomeResolution => ({ ok: true, mode: 'production', homeDir: 'D:\\Users\\owner', pdHome: 'D:\\Users\\owner\\.pd', runtimeDir: '', pdRuntimeBackupsDir: '', openclawHome: '', openclawExtensionDir: '', consoleConfigDir: '', codexHome: '', codexWorkspaceDir: '', workbuddyConfigDir: '', workbuddyWorkspaceDir: '' } as PdHomeSuccess);
  const experimentHome = (): PdHomeResolution => ({ ...(productionHome() as PdHomeSuccess), mode: 'experiment', experimentRoot: 'D:\\lab' } as PdHomeSuccess);

  it('defaults to the aggregate in a normal install and to single in an isolated one', () => {
    expect(resolveConsoleScope(undefined, {}, productionHome)).toMatchObject({ ok: true, scope: 'aggregate' });
    expect(resolveConsoleScope(undefined, {}, experimentHome)).toMatchObject({ ok: true, scope: 'single' });
  });

  it('an explicit flag wins, then the environment switch', () => {
    expect(resolveConsoleScope('single', {}, productionHome)).toEqual({ ok: true, scope: 'single', home: null });
    expect(resolveConsoleScope(' aggregate ', {}, experimentHome)).toMatchObject({ ok: true, scope: 'aggregate' });
    expect(resolveConsoleScope(undefined, { PD_CONSOLE_SCOPE: 'single' }, productionHome)).toMatchObject({ ok: true, scope: 'single', home: null });
    expect(resolveConsoleScope('aggregate', { PD_CONSOLE_SCOPE: 'single' }, productionHome)).toMatchObject({ ok: true, scope: 'aggregate' });
  });

  it('an unknown scope is a structured failure, and an unusable home is a refusal with its own reason', () => {
    const bad = resolveConsoleScope('everything', {}, productionHome);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/Invalid scope/);
    const brokenHome: PdHomeResolution = { ok: false, reason: 'experiment_root_missing', message: 'gone', nextAction: 'Create it.', details: {} };
    const refused = resolveConsoleScope(undefined, {}, () => brokenHome);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toBe('pd_home_refused:experiment_root_missing');
    // An explicit single scope needs no home at all.
    expect(resolveConsoleScope('single', {}, () => brokenHome)).toEqual({ ok: true, scope: 'single', home: null });
  });
});
