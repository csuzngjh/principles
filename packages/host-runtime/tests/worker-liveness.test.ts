import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKER_LIVENESS_STAGE_DEADLINE_MS,
  createWorkerLogger,
  directoryExists,
  finalizeWorkerLiveness,
  invocationIdLivenessPatch,
  isPlainRecord,
  readWorkerLiveness,
  resolveWorkerCycleDriver,
  writeWorkerLiveness,
  withWorkerCycleLiveness,
  settleTerminatedWorkerInvocation,
} from '../src/worker-liveness.js';

const LIVENESS_FILE = 'test-worker-liveness.json';

let workspaceDir: string;
let prevSource: string | undefined;
let prevInvocationId: string | undefined;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-worker-liveness-'));
  prevSource = process.env.PD_INVOCATION_SOURCE;
  prevInvocationId = process.env.PD_INVOCATION_ID;
  delete process.env.PD_INVOCATION_SOURCE;
  delete process.env.PD_INVOCATION_ID;
});

afterEach(() => {
  if (prevSource === undefined) delete process.env.PD_INVOCATION_SOURCE;
  else process.env.PD_INVOCATION_SOURCE = prevSource;
  if (prevInvocationId === undefined) delete process.env.PD_INVOCATION_ID;
  else process.env.PD_INVOCATION_ID = prevInvocationId;
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

describe('worker-liveness helpers', () => {
  it('exposes expected stage deadlines for all three host workers', () => {
    expect(WORKER_LIVENESS_STAGE_DEADLINE_MS).toEqual({
      ownership_check: 60_000,
      declaration: 60_000,
      catch_up: 5 * 60_000,
      reconcile: 5 * 60_000,
      post_processing: 5 * 60_000,
      pain_evidence_recovery: 5 * 60_000,
      downstream_cycle: 10 * 60_000,
      diagnosis_execution: 15 * 60_000,
    });
  });

  it('isPlainRecord accepts only non-null non-array objects', () => {
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord({ a: 1 })).toBe(true);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord(undefined)).toBe(false);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord('str')).toBe(false);
    expect(isPlainRecord(42)).toBe(false);
  });

  it('directoryExists distinguishes directories, files, and missing paths', () => {
    const filePath = path.join(workspaceDir, 'file.txt');
    fs.writeFileSync(filePath, 'hello', 'utf8');
    expect(directoryExists(workspaceDir)).toBe(true);
    expect(directoryExists(filePath)).toBe(false);
    expect(directoryExists(path.join(workspaceDir, 'missing'))).toBe(false);
  });

  it('createWorkerLogger returns the provided logger or a safe no-op logger', () => {
    const custom = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect(createWorkerLogger(custom)).toBe(custom);
    const noop = createWorkerLogger();
    expect(() => {
      noop.info('i');
      noop.warn('w');
      noop.error('e');
    }).not.toThrow();
  });

  it('resolveWorkerCycleDriver attributes only service_host and collapses legacy/unknown to manual', () => {
    expect(resolveWorkerCycleDriver()).toBe('manual');
    process.env.PD_INVOCATION_SOURCE = 'companion';
    expect(resolveWorkerCycleDriver()).toBe('manual');
    process.env.PD_INVOCATION_SOURCE = 'manual';
    expect(resolveWorkerCycleDriver()).toBe('manual');
    process.env.PD_INVOCATION_SOURCE = 'service_host';
    expect(resolveWorkerCycleDriver()).toBe('service_host');
  });

  it('invocationIdLivenessPatch records non-empty ids and clears empty/absent ids', () => {
    expect(invocationIdLivenessPatch()).toEqual({ lastInvocationId: null });
    process.env.PD_INVOCATION_ID = '';
    expect(invocationIdLivenessPatch()).toEqual({ lastInvocationId: null });
    process.env.PD_INVOCATION_ID = 'inv-123';
    expect(invocationIdLivenessPatch()).toEqual({ lastInvocationId: 'inv-123' });
  });

  it('writeWorkerLiveness creates .state, merges patches, adds updatedAt, and leaves no staging residue', () => {
    writeWorkerLiveness(workspaceDir, LIVENESS_FILE, { runningStage: 'catch_up', keepMe: true });
    writeWorkerLiveness(workspaceDir, LIVENESS_FILE, { runningStage: 'downstream_cycle' });

    const record = readWorkerLiveness(workspaceDir, LIVENESS_FILE);
    expect(record).toMatchObject({
      runningStage: 'downstream_cycle',
      keepMe: true,
    });
    expect(typeof record?.updatedAt).toBe('string');
    expect(fs.readdirSync(path.join(workspaceDir, '.state'))).toEqual([LIVENESS_FILE]);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(workspaceDir, '.state', LIVENESS_FILE)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('readWorkerLiveness returns null for missing, corrupt, non-record JSON and preserves historical records verbatim', () => {
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toBeNull();

    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, LIVENESS_FILE);

    fs.writeFileSync(file, '{not-json', 'utf8');
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toBeNull();

    fs.writeFileSync(file, JSON.stringify(['array']), 'utf8');
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toBeNull();

    fs.writeFileSync(file, JSON.stringify({ lastCycleDriver: 'companion', lastCycleMode: 'ready' }), 'utf8');
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toEqual({
      lastCycleDriver: 'companion',
      lastCycleMode: 'ready',
    });
  });

  it('writeWorkerLiveness recovers cleanly when existing liveness file is malformed JSON', () => {
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, LIVENESS_FILE), '{corrupt', 'utf8');

    writeWorkerLiveness(workspaceDir, LIVENESS_FILE, { runningStage: 'declaration' });
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toMatchObject({ runningStage: 'declaration' });
  });

  it('rejects path-traversal and non-basename liveness file names on both read and write', () => {
    const outsidePath = path.join(workspaceDir, 'escaped.json');
    for (const badName of ['', '.', '..', '../escaped.json', 'sub/file.json', 'sub\\file.json', path.join(workspaceDir, 'abs.json')]) {
      writeWorkerLiveness(workspaceDir, badName, { runningStage: 'catch_up' });
      expect(readWorkerLiveness(workspaceDir, badName)).toBeNull();
    }
    expect(fs.existsSync(outsidePath)).toBe(false);
    expect(fs.existsSync(path.join(workspaceDir, '.state'))).toBe(false);
  });

  it('writeWorkerLiveness swallows write failures so bookkeeping cannot break a worker cycle', () => {
    // Place a regular file at `.state` so mkdirSync/atomic write fails deterministically.
    fs.writeFileSync(path.join(workspaceDir, '.state'), 'not-a-directory', 'utf8');
    expect(() => writeWorkerLiveness(workspaceDir, LIVENESS_FILE, { runningStage: 'catch_up' })).not.toThrow();
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toBeNull();
  });

  it('finalizeWorkerLiveness clears running stage/deadline, records duration/mode/driver/reason, and clears stale invocation id', () => {
    const startedAt = new Date(Date.now() - 250);
    process.env.PD_INVOCATION_SOURCE = 'service_host';
    process.env.PD_INVOCATION_ID = 'inv-abc';

    writeWorkerLiveness(workspaceDir, LIVENESS_FILE, {
      runningStage: 'downstream_cycle',
      stageDeadline: new Date(Date.now() + 60_000).toISOString(),
    });
    finalizeWorkerLiveness(workspaceDir, LIVENESS_FILE, {
      cycleStartedAt: startedAt,
      mode: 'degraded',
      reason: 'downstream:cycle_error',
    });

    const first = readWorkerLiveness(workspaceDir, LIVENESS_FILE);
    expect(first).toMatchObject({
      runningStage: null,
      stageDeadline: null,
      lastCycleMode: 'degraded',
      lastCycleDriver: 'service_host',
      lastDegradedReason: 'downstream:cycle_error',
      lastInvocationId: 'inv-abc',
    });
    expect(typeof first?.lastCycleCompletedAt).toBe('string');
    expect(typeof first?.lastCycleDurationMs).toBe('number');
    expect((first?.lastCycleDurationMs as number)).toBeGreaterThanOrEqual(200);

    // Manual cycle clears stale lastInvocationId and omits lastDegradedReason patch when reason is undefined.
    delete process.env.PD_INVOCATION_SOURCE;
    delete process.env.PD_INVOCATION_ID;
    finalizeWorkerLiveness(workspaceDir, LIVENESS_FILE, { cycleStartedAt: startedAt, mode: 'ready' });
    const second = readWorkerLiveness(workspaceDir, LIVENESS_FILE);
    expect(second).toMatchObject({
      runningStage: null,
      stageDeadline: null,
      lastCycleMode: 'ready',
      lastCycleDriver: 'manual',
      lastInvocationId: null,
      lastDegradedReason: 'downstream:cycle_error',
    });
  });

  it('finalizeWorkerLiveness omits lastDegradedReason on a fresh ready cycle', () => {
    const startedAt = new Date();
    finalizeWorkerLiveness(workspaceDir, LIVENESS_FILE, { cycleStartedAt: startedAt, mode: 'ready' });
    const record = readWorkerLiveness(workspaceDir, LIVENESS_FILE);
    expect(record).toMatchObject({
      runningStage: null,
      stageDeadline: null,
      lastCycleMode: 'ready',
      lastCycleDriver: 'manual',
      lastInvocationId: null,
    });
    expect(Object.hasOwn(record ?? {}, 'lastDegradedReason')).toBe(false);
  });
});

describe('S4-C: invocation ownership', () => {
  it('never lets a late stage or completion, including same-ms cycles, erase a later invocation', async () => {
    const at = new Date();
    let resume!: () => void;
    const oldGate = new Promise<void>((resolve) => { resume = resolve; });
    let finishNew!: () => void;
    const newGate = new Promise<void>((resolve) => { finishNew = resolve; });
    const old = withWorkerCycleLiveness({ workspaceDir, fileName: LIVENESS_FILE }, at, async (cycle) => {
      cycle.stage('catch_up');
      await oldGate;
      cycle.stage('post_processing');
      return { mode: 'ready' };
    });
    const newer = withWorkerCycleLiveness({ workspaceDir, fileName: LIVENESS_FILE }, at, async (cycle) => {
      cycle.stage('reconcile');
      await newGate;
      return { mode: 'ready' };
    });
    const active = readWorkerLiveness(workspaceDir, LIVENESS_FILE)?.cycleId;
    resume();
    await old;
    finalizeWorkerLiveness(workspaceDir, LIVENESS_FILE, { cycleStartedAt: at, mode: 'ready' });
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toMatchObject({ cycleId: active, runningStage: 'reconcile' });
    finishNew();
    await newer;
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toMatchObject({ cycleId: active, runningStage: null, lastCycleMode: 'ready' });
  });

  it('admits a new cycle after the wall clock moved backwards', async () => {
    const previous = new Date();
    const target = { workspaceDir, fileName: LIVENESS_FILE };
    await withWorkerCycleLiveness(target, previous, async (cycle) => {
      cycle.stage('reconcile');
      return { mode: 'degraded', reason: 'old_error' };
    });
    const previousId = readWorkerLiveness(workspaceDir, LIVENESS_FILE)?.cycleId;
    const rolledBack = new Date(previous.getTime() - 60_000);
    await withWorkerCycleLiveness(target, rolledBack, async (cycle) => {
      cycle.stage('paused');
      expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)?.cycleId).not.toBe(previousId);
      return { mode: 'paused' };
    });
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toMatchObject({
      lastCycleStartedAt: rolledBack.toISOString(), lastCycleMode: 'paused', runningStage: 'paused',
    });
  });

  it('an older callback delayed before its first stage cannot claim an equal-time newer cycle', async () => {
    const target = { workspaceDir, fileName: LIVENESS_FILE };
    const at = new Date();
    let resumeOld!: () => void;
    const oldGate = new Promise<void>((resolve) => { resumeOld = resolve; });
    let resumeCurrent!: () => void;
    const currentGate = new Promise<void>((resolve) => { resumeCurrent = resolve; });
    const old = withWorkerCycleLiveness(target, at, async (cycle) => {
      await oldGate;
      cycle.stage('catch_up');
      return { mode: 'degraded', reason: 'old_error' };
    });
    const current = withWorkerCycleLiveness(target, at, async (cycle) => {
      cycle.stage('reconcile');
      await currentGate;
      return { mode: 'ready' };
    });
    const currentId = readWorkerLiveness(workspaceDir, LIVENESS_FILE)?.cycleId;
    resumeOld();
    await old;
    const duringCurrent = readWorkerLiveness(workspaceDir, LIVENESS_FILE);
    resumeCurrent();
    await current;
    expect(duringCurrent).toMatchObject({ cycleId: currentId, runningStage: 'reconcile' });
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toMatchObject({
      cycleId: currentId, runningStage: null, lastCycleMode: 'ready',
    });
  });

  it('recovers a real first-stage lock miss and leaves a completed same-ms owner alone', async () => {
    const at = new Date();
    const lock = path.join(workspaceDir, '.state', LIVENESS_FILE + '.state-lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, 'temporarily occupied');
    await withWorkerCycleLiveness({ workspaceDir, fileName: LIVENESS_FILE }, at, async (cycle) => {
      cycle.stage('catch_up');
      expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toBeNull();
      fs.unlinkSync(lock);
      cycle.stage('post_processing');
      expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)?.runningStage).toBe('post_processing');
      return { mode: 'ready' };
    });
    finalizeWorkerLiveness(workspaceDir, LIVENESS_FILE, { cycleStartedAt: at, mode: 'degraded' });
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toMatchObject({ lastCycleMode: 'ready', runningStage: null });
  });

  it('will not publish after losing the real filesystem lock before commit', () => {
    writeWorkerLiveness(workspaceDir, LIVENESS_FILE, { runningStage: 'original' });
    const lock = path.join(workspaceDir, '.state', LIVENESS_FILE + '.state-lock');
    writeWorkerLiveness(workspaceDir, LIVENESS_FILE, {
      get runningStage() {
        fs.unlinkSync(lock);
        fs.writeFileSync(lock, 'different owner');
        return 'overwritten';
      },
    });
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)?.runningStage).toBe('original');
    expect(fs.readFileSync(lock, 'utf8')).toBe('different owner');
  });

  it('cannot reclaim an equal-time newer completion after a missed first lock', async () => {
    const at = new Date();
    const lock = path.join(workspaceDir, '.state', LIVENESS_FILE + '.state-lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, 'temporarily occupied');
    await withWorkerCycleLiveness({ workspaceDir, fileName: LIVENESS_FILE }, at, async (old) => {
      old.stage('reconcile');
      fs.unlinkSync(lock);
      await withWorkerCycleLiveness({ workspaceDir, fileName: LIVENESS_FILE }, at, async (current) => {
        current.stage('catch_up');
        return { mode: 'ready' };
      });
      old.stage('diagnosis_execution');
      return { mode: 'degraded', reason: 'old_error' };
    });
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toMatchObject({ lastCycleMode: 'ready', runningStage: null });
  });

  it('settles an exited child that left its fresh lock; never displaces a live owner', async () => {
    const started = new Date().toISOString();
    writeWorkerLiveness(workspaceDir, LIVENESS_FILE, { cycleId: 'owner', runningStage: 'reconcile', lastCycleStartedAt: started, lastCycleDriver: 'service_host' });
    const lock = path.join(workspaceDir, '.state', LIVENESS_FILE + '.state-lock');
    const child = spawnSync(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1], process.pid+' 0123456789abcdef '+new Date().toISOString()+'\\n')", lock]);
    expect(child.status).toBe(0);
    // A different PID is not authority to take this fresh lock.
    expect(await settleTerminatedWorkerInvocation({ workspaceDir, fileName: LIVENESS_FILE }, 'owner', { reason: 'worker_cancelled', exitedPid: process.pid })).toBe('unavailable');
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)?.runningStage).toBe('reconcile');
    expect(await settleTerminatedWorkerInvocation({ workspaceDir, fileName: LIVENESS_FILE }, 'owner', { reason: 'worker_cancelled', exitedPid: child.pid })).toBe('written');
    expect(readWorkerLiveness(workspaceDir, LIVENESS_FILE)).toMatchObject({ lastCycleMode: 'degraded', runningStage: null, lastDegradedReason: 'worker_cancelled' });
  });

  it('settles exceptions without claiming success or recording exception text', async () => {
    await expect(withWorkerCycleLiveness({ workspaceDir, fileName: LIVENESS_FILE }, new Date(), async (cycle) => {
      cycle.stage('diagnosis_execution');
      throw new Error('sensitive upstream details');
    })).rejects.toThrow('sensitive upstream details');
    const actual = readWorkerLiveness(workspaceDir, LIVENESS_FILE);
    expect(actual).toMatchObject({ runningStage: null, stageDeadline: null, lastCycleMode: 'degraded', lastDegradedReason: 'worker_cycle_exception' });
    expect(JSON.stringify(actual)).not.toContain('sensitive upstream details');
  });
});
