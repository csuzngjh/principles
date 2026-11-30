/**
 * Real command-registration and handler contract for `pd service run-once`
 * in the Service-Host-only architecture. The tests exercise the shipped
 * Commander program object, not a hand-copied parser: managed and dry-run
 * modes remain, while shadow and ownership-transition commands are absent.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Command, Option } from 'commander';
import { buildPdProgram } from '../../src/program.js';
import { getBuiltPdCliPath } from '../helpers/pd-cli-path.js';

let pinnedHomedir: string | undefined;
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    userInfo: (options?: Parameters<typeof actual.userInfo>[0]) => {
      const info = actual.userInfo(options);
      return pinnedHomedir === undefined ? info : { ...info, homedir: pinnedHomedir };
    },
  };
});

const dirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pd-cli-service-'));
  dirs.push(dir);
  return dir;
}

function findCommand(parent: Command, name: string): Command {
  const found = parent.commands.find((cmd) => cmd.name() === name);
  expect(found, `${name} command must be registered`).toBeDefined();
  return found as Command;
}

function findService(): Command {
  return findCommand(buildPdProgram(), 'service');
}

function findServiceRunOnce(): Command {
  return findCommand(findService(), 'run-once');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = 0;
  pinnedHomedir = undefined;
  // buildPdProgram() returns a module singleton; reset parsed option values
  // so tests remain order-independent.
  const runOnce = findServiceRunOnce();
  for (const opt of runOnce.options) {
    if (opt.long !== undefined) {
      runOnce.setOptionValue(opt.long.replace(/^--/, '').replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase()), opt.defaultValue);
    }
  }
});

function writeInstall(home: string, workspace: string, ownershipState: string): void {
  const pdDir = path.join(home, '.pd');
  mkdirSync(pdDir, { recursive: true });
  writeFileSync(path.join(pdDir, 'install.json'), JSON.stringify({
    layoutVersion: 1,
    mode: 'canonical',
    hosts: ['codex'],
    workspaces: [workspace],
    backgroundExecutions: {
      [workspace]: {
        state: ownershipState,
        effectiveOwner: ownershipState === 'service_host_owned' ? 'service_host' : 'legacy',
        generation: 1,
        operationId: ownershipState === 'handover_preparing' ? 'op-fixture' : null,
        previousOwner: ownershipState === 'handover_preparing' ? 'legacy' : null,
        targetOwner: ownershipState === 'handover_preparing' ? 'service_host' : null,
        updatedAt: '2026-11-20T00:00:00.000Z',
      },
    },
  }), 'utf8');
  writeFileSync(path.join(pdDir, 'active.json'), JSON.stringify({
    schemaVersion: 1,
    generation: 5,
    releaseId: 'bundled-9.9.9-cli',
    releaseMetadataDigest: 'a'.repeat(64),
    previousReleaseId: null,
    transactionId: 'txn-1',
    productVersion: '9.9.9',
  }), 'utf8');
}

function writeCorruptStaleLock(serviceDir: string): void {
  mkdirSync(serviceDir, { recursive: true });
  const lockPath = path.join(serviceDir, 'service-run.lock');
  writeFileSync(lockPath, 'anonymous corrupt holder body', 'utf8');
  const stale = new Date(Date.now() - 31 * 60_000);
  utimesSync(lockPath, stale, stale);
}

async function parseOneJson(runOnce: Command, args: string[]): Promise<Record<string, unknown>> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await runOnce.parseAsync(args, { from: 'user' });
    const jsonLines = logSpy.mock.calls.filter((call) => typeof call[0] === 'string' && call[0].startsWith('{'));
    expect(jsonLines, 'cli-1: exactly one stdout JSON document').toHaveLength(1);
    return JSON.parse(jsonLines[0]?.[0] as string) as Record<string, unknown>;
  } finally {
    logSpy.mockRestore();
  }
}

describe('registration (cli-7: the shipped program object)', () => {
  it('run-once keeps managed/dry-run inputs and exposes no shadow-mode inputs', () => {
    const runOnce = findServiceRunOnce();
    const names = runOnce.options.map((option: Option) => option.long);
    expect(names).toEqual(expect.arrayContaining(['--dry-run', '--trigger', '--pd-home', '--timeout-ms', '--scheduler-quiet', '--json']));
    expect(names).not.toContain('--shadow');
    expect(names).not.toContain('--workspace');
    expect(names).not.toContain('--host');
  });

  it('service handover and rollback are no longer registered', () => {
    const names = findService().commands.map((command) => command.name());
    expect(names).toEqual(expect.arrayContaining(['run-once', 'install', 'enable', 'disable', 'uninstall', 'status']));
    expect(names).not.toContain('handover');
    expect(names).not.toContain('rollback');
  });
});

describe('run-once managed/dry-run behavior through the real action', () => {
  it('a bare managed run over a legacy-only install is a legal empty completed run (exit 0, no worker)', async () => {
    const home = tempHome();
    const ws = path.join(home, 'legacy-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'legacy_owned');
    pinnedHomedir = home;
    const parsed = await parseOneJson(findServiceRunOnce(), ['--json', '--trigger', 'scheduler']) as {
      outcome: string;
      managed?: { emptyReason?: string; executions?: Array<{ admission: string; skipReason?: string }> };
    };
    expect(parsed.outcome).toBe('completed');
    expect(parsed.managed?.emptyReason).toBe('no_service_host_owned_workspaces');
    expect(parsed.managed?.executions?.[0]?.admission).toBe('skipped');
    expect(parsed.managed?.executions?.[0]?.skipReason).toBe('workspace_not_service_host_owned:legacy_owned');
    expect(process.exitCode).toBe(0);
  });

  it('a service-host-owned workspace with no host binding is a normal waiting state (exit 0)', async () => {
    const home = tempHome();
    const ws = path.join(home, 'hostless-sh-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'service_host_owned');
    pinnedHomedir = home;

    const parsed = await parseOneJson(findServiceRunOnce(), ['--json']) as {
      managed?: { executions?: Array<{ admission: string; workspaceState: string; skipReason?: string }> };
    };

    expect(parsed.managed?.executions?.[0]).toMatchObject({
      admission: 'skipped',
      workspaceState: 'waiting_for_host_binding',
    });
    expect(parsed.managed?.executions?.[0]?.skipReason).toMatch(/^no_adapter_supports_workspace:/);
    expect(process.exitCode).toBe(0);
  });

  it('a service-host-owned workspace that fails admission is not hidden by admission=skipped (exit 1)', async () => {
    const home = tempHome();
    const ws = path.join(home, 'missing-sh-ws');
    // Intentionally no workspace/.pd directory: the owner record says Service
    // Host should consume it, but discovery cannot authorize the workspace.
    writeInstall(home, ws, 'service_host_owned');
    pinnedHomedir = home;

    const parsed = await parseOneJson(findServiceRunOnce(), ['--json']) as {
      nextAction?: string;
      managed?: {
        emptyReason?: string;
        executions?: Array<{ admission: string; workspaceState: string; skipReason?: string }>;
      };
    };

    expect(parsed.managed?.executions?.[0]?.admission).toBe('skipped');
    expect(parsed.managed?.executions?.[0]?.skipReason).toMatch(/^workspace_not_authorized:/);
    expect(parsed.managed?.emptyReason).toBeUndefined();
    expect(parsed.nextAction).toContain('Fix the workspace registration/on-disk state');
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it('transition-state residue is skipped by binary admission, never consumed as service-host-owned', async () => {
    const home = tempHome();
    const ws = path.join(home, 'residue-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'handover_preparing');
    pinnedHomedir = home;
    const parsed = await parseOneJson(findServiceRunOnce(), ['--json']) as {
      outcome: string;
      managed?: { executions?: Array<{ admission: string; skipReason?: string; skipNextAction?: string }> };
    };
    expect(parsed.outcome).toBe('completed');
    expect(parsed.managed?.executions?.[0]?.admission).toBe('skipped');
    expect(parsed.managed?.executions?.[0]?.skipReason).toBe('workspace_not_service_host_owned:handover_preparing');
    expect(parsed.managed?.executions?.[0]?.skipNextAction).toContain('installer/provisioning repair');
    expect(process.exitCode).toBe(0);
  });

  it('scheduler-quiet suppresses console JSON and terminates through the explicit scheduler exit boundary', async () => {
    const home = tempHome();
    const ws = path.join(home, 'legacy-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'legacy_owned');
    pinnedHomedir = home;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit:${code}`);
    });
    try {
      await expect(findServiceRunOnce().parseAsync(['--json', '--trigger', 'scheduler', '--scheduler-quiet'], { from: 'user' }))
        .rejects.toThrow('exit:0');
      expect(logSpy, 'scheduler quiet must not write the machine result to interactive stdout').not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      logSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('built CLI subprocess emits no console output in scheduler-quiet mode and still writes the authoritative status', () => {
    const home = tempHome();
    const ws = path.join(home, 'legacy-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'legacy_owned');

    const result = spawnSync(process.execPath, [
      getBuiltPdCliPath(),
      'service', 'run-once',
      '--json',
      '--trigger', 'scheduler',
      '--scheduler-quiet',
      '--pd-home', home,
    ], { encoding: 'utf8', timeout: 30_000 });

    expect(result.error).toBeUndefined();
    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    const statusPath = path.join(home, '.pd', 'service', 'run-once-status.json');
    expect(existsSync(statusPath)).toBe(true);
    const status = JSON.parse(readFileSync(statusPath, 'utf8')) as {
      schemaVersion?: string;
      outcome?: string;
      triggerSource?: string;
      managed?: { emptyReason?: string };
    };
    expect(status).toMatchObject({
      schemaVersion: 'pd.service-run-status.v1',
      outcome: 'completed',
      triggerSource: 'scheduler',
    });
    expect(status.managed?.emptyReason).toBe('no_service_host_owned_workspaces');
  });

  it('built CLI subprocess stays silent in scheduler-quiet mode even without --json', () => {
    const home = tempHome();
    const ws = path.join(home, 'legacy-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'legacy_owned');

    const result = spawnSync(process.execPath, [
      getBuiltPdCliPath(),
      'service', 'run-once',
      '--trigger', 'scheduler',
      '--scheduler-quiet',
      '--pd-home', home,
    ], { encoding: 'utf8', timeout: 30_000 });

    expect(result.error).toBeUndefined();
    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('built CLI dry-run scheduler-quiet also stays silent and exits deterministically', () => {
    const home = tempHome();
    const ws = path.join(home, 'legacy-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'legacy_owned');

    const result = spawnSync(process.execPath, [
      getBuiltPdCliPath(),
      'service', 'run-once',
      '--dry-run',
      '--trigger', 'scheduler',
      '--scheduler-quiet',
      '--pd-home', home,
    ], { encoding: 'utf8', timeout: 30_000 });

    expect(result.error).toBeUndefined();
    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('built CLI scheduler-quiet persists structured lock refusal diagnostics without console output', () => {
    const home = tempHome();
    const ws = path.join(home, 'legacy-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'legacy_owned');
    const serviceDir = path.join(home, '.pd', 'service');
    writeCorruptStaleLock(serviceDir);

    const result = spawnSync(process.execPath, [
      getBuiltPdCliPath(),
      'service', 'run-once',
      '--trigger', 'scheduler',
      '--scheduler-quiet',
      '--pd-home', home,
    ], { encoding: 'utf8', timeout: 30_000 });

    expect(result.error).toBeUndefined();
    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(1);
    expect(result.stdout, 'quiet refusal must not depend on stdout').toBe('');
    expect(result.stderr, 'quiet refusal must not depend on stderr').toBe('');
    const statusPath = path.join(serviceDir, 'run-once-status.json');
    expect(existsSync(statusPath), 'quiet refusal must leave a persistent structured witness').toBe(true);
    const status = JSON.parse(readFileSync(statusPath, 'utf8')) as {
      schemaVersion?: string;
      outcome?: string;
      triggerSource?: string;
      reason?: string;
      nextAction?: string;
      discovery?: { incomplete?: boolean; discoveredTotal?: number };
      workspaces?: unknown[];
      managed?: { executions?: unknown[]; progressCarryVerdict?: string };
    };
    expect(status).toMatchObject({
      schemaVersion: 'pd.service-run-status.v1',
      outcome: 'refused',
      triggerSource: 'scheduler',
    });
    expect(status.reason).toMatch(/^service_run_lock_corrupt:/);
    expect(status.nextAction).toContain('Inspect the run lock');
    expect(status.discovery?.incomplete).toBe(true);
    expect(status.discovery?.discoveredTotal).toBe(0);
    expect(status.workspaces).toEqual([]);
    expect(status.managed?.executions).toEqual([]);
    expect(status.managed?.progressCarryVerdict).toBe('not_evaluated');
  });

  it('built CLI scheduler-quiet stays silent when the refusal status write itself fails', () => {
    const home = tempHome();
    const ws = path.join(home, 'legacy-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'legacy_owned');
    const serviceDir = path.join(home, '.pd', 'service');
    writeCorruptStaleLock(serviceDir);
    // A directory at the atomic-write target makes the status persistence
    // fail while leaving the service directory itself writable.
    mkdirSync(path.join(serviceDir, 'run-once-status.json'));

    const result = spawnSync(process.execPath, [
      getBuiltPdCliPath(),
      'service', 'run-once',
      '--trigger', 'scheduler',
      '--scheduler-quiet',
      '--pd-home', home,
    ], { encoding: 'utf8', timeout: 30_000 });

    expect(result.error).toBeUndefined();
    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(1);
    expect(result.stdout, 'quiet mode must not write stdout even when diagnostics cannot persist').toBe('');
    expect(result.stderr, 'quiet mode must not write stderr even when diagnostics cannot persist').toBe('');
  });

  it('built CLI non-quiet refusal keeps the interactive status-write failure diagnostic', () => {
    const home = tempHome();
    const ws = path.join(home, 'legacy-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'legacy_owned');
    const serviceDir = path.join(home, '.pd', 'service');
    writeCorruptStaleLock(serviceDir);
    mkdirSync(path.join(serviceDir, 'run-once-status.json'));

    const result = spawnSync(process.execPath, [
      getBuiltPdCliPath(),
      'service', 'run-once',
      '--trigger', 'scheduler',
      '--pd-home', home,
    ], { encoding: 'utf8', timeout: 30_000 });

    expect(result.error).toBeUndefined();
    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(1);
    expect(result.stderr).toContain('service_run_lock_corrupt:');
    expect(result.stderr).toContain('status write FAILED:');
  });

  it('built CLI scheduler-quiet exits even when another event-loop handle remains active', () => {
    const home = tempHome();
    const ws = path.join(home, 'legacy-ws');
    mkdirSync(path.join(ws, '.pd'), { recursive: true });
    writeInstall(home, ws, 'legacy_owned');
    const wrapper = path.join(home, 'quiet-active-handle-wrapper.mjs');
    writeFileSync(wrapper, [
      "setInterval(() => {}, 60_000);",
      `process.argv = [process.execPath, 'pd', 'service', 'run-once', '--json', '--trigger', 'scheduler', '--scheduler-quiet', '--pd-home', ${JSON.stringify(home)}];`,
      `await import(${JSON.stringify(pathToFileURL(getBuiltPdCliPath()).href)});`,
      ''
    ].join('\n'), 'utf8');

    const result = spawnSync(process.execPath, [wrapper], { encoding: 'utf8', timeout: 10_000 });

    expect(result.error).toBeUndefined();
    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('an invalid trigger is refused fail-closed', async () => {
    const parsed = await parseOneJson(findServiceRunOnce(), ['--json', '--trigger', 'login']);
    expect(parsed).toMatchObject({ outcome: 'refused', reason: 'invalid_trigger:login' });
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it('an invalid timeout is refused before any execution', async () => {
    const parsed = await parseOneJson(findServiceRunOnce(), ['--json', '--timeout-ms', '5m']);
    expect(parsed).toMatchObject({ outcome: 'refused', reason: 'invalid_timeout_ms:5m' });
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it('dry-run keeps the fail-closed read-only contract for a missing install', async () => {
    pinnedHomedir = tempHome();
    const parsed = await parseOneJson(findServiceRunOnce(), ['--dry-run', '--json']);
    expect(parsed).toMatchObject({ outcome: 'refused', dryRun: true });
    expect(String(parsed.reason)).toMatch(/^install_manifest_missing|^active_release_missing/);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });
});

describe('P1-01 final-closure — SIGHUP joins the terminal abort path', () => {
  it('a real SIGHUP aborts the coordinator signal and the in-flight worker process GROUP is terminated (POSIX)', async () => {
    if (process.platform === 'win32') return;
    const { wireTerminalAbortSignals } = await import('../../src/commands/service-run-once.js');
    const { runWorkerProcess } = await import('../../src/services/service-host/worker-process.js');
    const fixtures = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'services', 'service-host', 'fixtures');
    const controller = new AbortController();
    const unwire = wireTerminalAbortSignals(controller);
    try {
      const run = runWorkerProcess({
        cliEntry: path.join(fixtures, 'hang-with-descendant.mjs'),
        args: [],
        env: {},
        timeoutMs: 30_000,
        signal: controller.signal,
      });
      process.kill(process.pid, 'SIGHUP');
      const result = await run;
      expect(controller.signal.aborted).toBe(true);
      expect(result.cancelled).toBe(true);
      expect(result.closeObserved).toBe(true);
      expect(result.terminationConfirmed).toBe(true);
    } finally {
      unwire();
    }
  });

  it('the teardown removes every listener it installed', async () => {
    const { wireTerminalAbortSignals } = await import('../../src/commands/service-run-once.js');
    const before = {
      sigint: process.listenerCount('SIGINT'),
      sigterm: process.listenerCount('SIGTERM'),
      sighup: process.listenerCount('SIGHUP'),
    };
    const controller = new AbortController();
    const unwire = wireTerminalAbortSignals(controller);
    expect(process.listenerCount('SIGINT')).toBe(before.sigint + 1);
    expect(process.listenerCount('SIGTERM')).toBe(before.sigterm + 1);
    if (process.platform !== 'win32') expect(process.listenerCount('SIGHUP')).toBe(before.sighup + 1);
    unwire();
    expect(process.listenerCount('SIGINT')).toBe(before.sigint);
    expect(process.listenerCount('SIGTERM')).toBe(before.sigterm);
    expect(process.listenerCount('SIGHUP')).toBe(before.sighup);
  });
});
