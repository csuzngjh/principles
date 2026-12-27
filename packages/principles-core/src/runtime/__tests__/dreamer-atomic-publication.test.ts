/** Drive the real Dreamer store and cold Philosopher reader across ordinary
 * lease recovery. Only the model outputs and the interleaving are controlled. */
import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DreamerRunner } from '../internalization/dreamer-runner.js';
import { Value } from '@sinclair/typebox/value';
import { DreamerOutputV1Schema, DefaultDreamerValidator } from '../internalization/dreamer-output.js';
import { PhilosopherRunner } from '../internalization/philosopher-runner.js';
import { DefaultPhilosopherValidator } from '../internalization/philosopher-output.js';
import { createPITaskDiagnosticJson } from '../internalization/pitask-metadata.js';
import type { PDRuntimeAdapter, StartRunInput } from '../runtime-protocol.js';
import type { PIArtifactRecord } from '../internalization/pi-artifact.js';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { storeEmitter } from '../store/event-emitter.js';

const DREAMER = 'dreamer-fixture-cold-takeover';
const PHILOSOPHER = 'philosopher-fixture-cold-takeover';
const WAITING_WRITER = 'Use the older scheduling note';
const WINNING_WRITER = 'Use the most recently confirmed scheduling note';
const OPTS = { owner: 'same-worker-role', runtimeKind: 'pi-ai', leaseTtlMs: 30_000,
  heartbeatIntervalMs: 8_000, pollIntervalMs: 10, timeoutMs: 900 };
function signal<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
function fakeAdapter(marker: string, observer?: (input: StartRunInput) => void) {
  const startRun = vi.fn(async (input: StartRunInput) => {
    observer?.(input);
    return { runId: `fixture-${marker}`, runtimeKind: 'pi-ai', startedAt: new Date().toISOString() };
  });
  const adapter = {
    startRun,
    pollRun: async (runId: string) => ({ runId, status: 'succeeded' }),
    fetchOutput: async (runId: string) => ({
      runId,
      payload: {
        valid: true, taskId: DREAMER, contextRefs: [], generatedAt: new Date().toISOString(),
        candidates: [{ candidateIndex: 0, badDecision: 'The schedule was reused without first looking for changes',
          betterDecision: marker, rationale: 'A confirmed note is required before proceeding',
          confidence: 0.88, riskLevel: 'low', strategicPerspective: 'reliability' }],
      },
    }),
    cancelRun: async () => undefined,
  } as unknown as PDRuntimeAdapter;
  return { adapter, startRun };
}
function dreamer(manager: RuntimeStateManager, adapter: PDRuntimeAdapter) {
  return new DreamerRunner({
    stateManager: manager, runtimeAdapter: adapter, artifactStore: manager.piArtifactStore,
    validator: new DefaultDreamerValidator(), eventEmitter: storeEmitter,
  }, OPTS);
}

it.each(['before publication', 'artifact publication'] as const)(
  'rejects superseded Dreamer %s and keeps only the winner visible to a cold Philosopher', async (boundary) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-dreamer-cold-artifact-'));
  const network = vi.fn(() => { throw new Error('No external provider in this fixture'); });
  vi.stubGlobal('fetch', network);
  const open = async (readonly = false) => {
    const manager = new RuntimeStateManager({
      workspaceDir: temp, readonly,
      retryPolicyConfig: { baseDelayMs: 20, maxDelayMs: 50, jitterFactor: 0 },
    });
    await manager.initialize();
    return manager;
  };
  const a = await open();
  let b: RuntimeStateManager | undefined;
  let readOnly: RuntimeStateManager | undefined;
  const aArrived = signal<string>();
  const releaseA = signal<void>();
  let workA: ReturnType<DreamerRunner['run']> | undefined;
  try {
    const pending = (taskId: string, taskKind: 'dreamer' | 'philosopher', deps: string[]) => ({
      taskId, taskKind, status: 'pending' as const, attemptCount: 0, maxAttempts: 3,
      diagnosticJson: createPITaskDiagnosticJson({ channel: 'prompt',
        dependencyTaskIds: deps, timeoutMs: 60_000, inputArtifactRefs: [], outputArtifactRefs: [] }),
    });
    await a.createTask(pending(DREAMER, 'dreamer', []));
    await a.createTask(pending(PHILOSOPHER, 'philosopher', [DREAMER]));
    const events = vi.spyOn(storeEmitter, 'emitTelemetry');
    const retryA = vi.spyOn(a, 'markTaskRetryWait');
    const adapterA = fakeAdapter(WAITING_WRITER);
    const oldRunner = dreamer(a, adapterA.adapter);
    // Pause after the runner's ownership check but before the real writer.
    if (boundary === 'artifact publication') {
      const commit = a.commitPIArtifactAndFinalize.bind(a);
      vi.spyOn(a, 'commitPIArtifactAndFinalize').mockImplementation(async (input) => {
        aArrived.resolve(input.runId);
        await releaseA.promise;
        return commit(input);
      });
      // Same persistence boundary for the pre-fix comparison, where the
      // actual worker called the legacy separate writer instead.
      const upsert = a.piArtifactStore.upsertArtifact.bind(a.piArtifactStore);
      vi.spyOn(a.piArtifactStore, 'upsertArtifact').mockImplementation(async (artifact) => {
        const [run] = await a.getRunsByTask(DREAMER);
        if (!run) throw new Error('Dreamer did not acquire a run');
        aArrived.resolve(run.runId);
        await releaseA.promise;
        return upsert(artifact);
      });
    } else {
      const succeed = oldRunner.succeedTask.bind(oldRunner);
      vi.spyOn(oldRunner, 'succeedTask').mockImplementation(async (...input) => {
        aArrived.resolve(input[1]);
        await releaseA.promise;
        return succeed(...input);
      });
    }
    const adapterB = fakeAdapter(WINNING_WRITER);
    workA = oldRunner.run(DREAMER);
    const staleRun = await Promise.race([
      aArrived.promise,
      workA.then(r => { throw new Error('A did not reach the selected real writer: ' + JSON.stringify(r)); }),
    ]);
    const leasedA = await a.getTask(DREAMER);
    expect(leasedA).toMatchObject({ status: 'leased', attemptCount: 1 });
    expect(await a.piArtifactStore.listBySourceTaskId(DREAMER)).toEqual([]);
    const expire = Date.parse(leasedA?.leaseExpiresAt ?? '');
    expect(expire).toBeGreaterThan(Date.now());
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(expire + 1);

    b = await open();
    expect(b.connection.getDb()).not.toBe(a.connection.getDb());
    expect(await b.runRecoverySweep()).toEqual({ recovered: 1, errors: [] });
    const waiting = await b.getTask(DREAMER);
    expect(waiting).toMatchObject({ status: 'retry_wait', attemptCount: 1 });
    const due = Date.parse(waiting?.leaseExpiresAt ?? '');
    expect(due).toBeGreaterThan(Date.now());
    vi.setSystemTime(due + 1);
    const winner = await dreamer(b, adapterB.adapter).run(DREAMER);
    expect(winner).toMatchObject({ status: 'succeeded', attemptCount: 2 });
    const winnerTask = await b.getTask(DREAMER);
    expect(winnerTask).toMatchObject({ status: 'succeeded', resultRef: winner.resultRef });
    expect(winnerTask?.leaseGeneration).toBeGreaterThan(leasedA?.leaseGeneration ?? 0);
    const beforeLate = await b.piArtifactStore.listBySourceTaskId(DREAMER);
    expect(beforeLate).toEqual([expect.objectContaining({
      artifactId: winner.artifactId, contentJson: expect.stringContaining(WINNING_WRITER),
    })]);
    const oldRunBeforeResume = await b.runStore.getRun(staleRun);
    expect(oldRunBeforeResume).toMatchObject({ executionStatus: 'failed', reason: 'lease_expired' });
    expect(oldRunBeforeResume?.outputPayload ?? null).toBeNull();
    const beforeResumeEvents = events.mock.calls.length;
    vi.setSystemTime(Date.now() + 1);
    releaseA.resolve(undefined);
    const abandoned = await workA;
    expect(abandoned).toMatchObject({ status: 'failed', errorCategory: 'lease_conflict' });
    // Cold independent consumer, not just a direct SQL diff: the real
    // Philosopher builds context and the model request body; the adapter only
    // captures a synthetic request locally.
    readOnly = await open(true);
    expect(await readOnly.getTask(DREAMER)).toEqual(winnerTask);
    const observed: string[] = [];
    const inspector = fakeAdapter('philosopher-observer', (input) => {
      if (typeof input.inputPayload !== 'string') throw new Error('Expected the real Philosopher prompt to be a JSON string');
      observed.push(input.inputPayload);
    });
    const philosopher = new PhilosopherRunner({
      stateManager: readOnly, runtimeAdapter: inspector.adapter, artifactStore: readOnly.piArtifactStore,
      validator: new DefaultPhilosopherValidator(), eventEmitter: { emitTelemetry: vi.fn() },
    }, OPTS);
    const ctx = await philosopher.buildContext(PHILOSOPHER);
    await philosopher.invokeRuntime(PHILOSOPHER, ctx);
    const afterLate = await readOnly.piArtifactStore.listBySourceTaskId(DREAMER);
    expect(adapterA.startRun).toHaveBeenCalledExactlyOnceWith(expect.any(Object));
    expect(adapterB.startRun).toHaveBeenCalledExactlyOnceWith(expect.any(Object));
    expect(network).not.toHaveBeenCalled();
    const db = readOnly.connection.getDb();
    expect(db.prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM activations').get()).toEqual({ n: 0 });
    expect({ artifacts: afterLate, source: ctx.sourceDreamerArtifactId,
      winningText: observed[0]?.includes(WINNING_WRITER), staleText: observed[0]?.includes(WAITING_WRITER) })
      .toEqual({ artifacts: beforeLate, source: winner.artifactId, winningText: true, staleText: false });
    expect(await b.runStore.getRun(staleRun)).toEqual(oldRunBeforeResume);
    expect(retryA).not.toHaveBeenCalled();
    expect(events.mock.calls.slice(beforeResumeEvents).map(([event]) => event.eventType)).not.toContain('run_completed');
    for (const type of ['task_succeeded', 'dreamer_task_succeeded']) {
      expect(events.mock.calls.filter(([event]) => event.eventType === type && event.traceId === DREAMER)).toHaveLength(1);
    }
  } finally {
    releaseA.resolve(undefined);
    await workA?.catch(() => undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await readOnly?.close();
    await b?.close();
    await a.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 20_000);

it('rejects a wrong task or run even with a live generation and rolls back any partial artifact', async () => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-dreamer-wrong-execution-'));
  const manager = new RuntimeStateManager({ workspaceDir });
  try {
    await manager.initialize();
    const other = 'another-dreamer';
    for (const taskId of [DREAMER, other]) {
      await manager.createTask({ taskId, taskKind: 'dreamer', status: 'pending', attemptCount: 0, maxAttempts: 3 });
    }
    const a = await manager.acquireLeaseDetailed({ taskId: DREAMER, owner: OPTS.owner, runtimeKind: 'pi-ai' });
    const b = await manager.acquireLeaseDetailed({ taskId: other, owner: OPTS.owner, runtimeKind: 'pi-ai' });
    const time = new Date().toISOString();
    const artifact: PIArtifactRecord = {
      artifactId: 'fixture-dreamer-atomic-artifact', artifactKind: 'principle', sourceTaskId: DREAMER,
      lineageArtifactIds: [], validationStatus: 'pending', contentJson: '{}', createdAt: time, updatedAt: time,
    };
    const before = await manager.getRunsByTask(DREAMER);
    await expect(manager.commitPIArtifactAndFinalize({
      artifact, outputPayload: '{}', runId: b.runId, resultRef: `dreamer://${b.runId}`,
      fence: { taskId: other, owner: OPTS.owner, leaseGeneration: b.leaseGeneration },
    })).rejects.toMatchObject({ category: 'input_invalid' });
    const fence = { taskId: DREAMER, owner: OPTS.owner, leaseGeneration: a.leaseGeneration };
    await expect(manager.commitPIArtifactAndFinalize({
      artifact, outputPayload: '{}', runId: b.runId, resultRef: `dreamer://${b.runId}`, fence,
    })).rejects.toMatchObject({ category: 'storage_unavailable' });
    expect(await manager.piArtifactStore.getArtifactById(artifact.artifactId)).toBeNull();
    expect(await manager.getTask(DREAMER)).toEqual(a.task);
    expect(await manager.getTask(other)).toEqual(b.task);
    expect(await manager.getRunsByTask(DREAMER)).toEqual(before);
  } finally {
    await manager.close();
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

it.each(['artifact insert', 'terminal update'] as const)(
  'an ordinary failed %s never exposes a partial artifact and a new worker retries normally', async (failure) => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-dreamer-atomic-retry-'));
    const open = async () => {
      const manager = new RuntimeStateManager({ workspaceDir, retryPolicyConfig: {
        baseDelayMs: 20, maxDelayMs: 50, jitterFactor: 0,
      } });
      await manager.initialize();
      return manager;
    };
    const before = await open();
    let next: RuntimeStateManager | undefined;
    try {
      await before.createTask({ taskId: DREAMER, taskKind: 'dreamer', status: 'pending', attemptCount: 0, maxAttempts: 3 });
      const db = before.connection.getDb();
      if (failure === 'artifact insert') {
        db.exec("CREATE TRIGGER audit_dreamer_fault BEFORE INSERT ON pi_artifacts WHEN NEW.source_task_id = 'dreamer-fixture-cold-takeover' BEGIN SELECT RAISE(ABORT, 'fixture artifact storage failure'); END");
      } else {
        db.exec("CREATE TRIGGER audit_dreamer_fault BEFORE UPDATE ON tasks WHEN NEW.task_id = 'dreamer-fixture-cold-takeover' AND NEW.status = 'succeeded' BEGIN SELECT RAISE(ABORT, 'fixture terminal storage failure'); END");
      }
      const initial = await dreamer(before, fakeAdapter(WAITING_WRITER).adapter).run(DREAMER);
      expect(initial).toMatchObject({ status: 'retried', errorCategory: 'artifact_commit_failed', attemptCount: 1 });
      const waiting = await before.getTask(DREAMER);
      expect(waiting).toMatchObject({ status: 'retry_wait' });
      expect(await before.piArtifactStore.listBySourceTaskId(DREAMER)).toEqual([]);
      expect((await before.getRunsByTask(DREAMER)).map(row => row.executionStatus)).toEqual(['failed']);
      db.exec('DROP TRIGGER audit_dreamer_fault');
      await before.close();

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
      next = await open();
      const second = fakeAdapter(WINNING_WRITER);
      const recovered = await dreamer(next, second.adapter).run(DREAMER);
      expect(recovered).toMatchObject({ status: 'succeeded', attemptCount: 2 });
      expect(await next.piArtifactStore.listBySourceTaskId(DREAMER)).toEqual([expect.objectContaining({
        artifactId: recovered.artifactId, contentJson: expect.stringContaining(WINNING_WRITER),
      })]);
      expect(second.startRun).toHaveBeenCalledTimes(1);
      expect(await next.getTask(DREAMER)).toMatchObject({ status: 'succeeded', resultRef: recovered.resultRef });
    } finally {
      vi.useRealTimers();
      await next?.close();
      await before.close();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  },
);


it.each(['compact', 'historical-echo'] as const)('real Dreamer publication assembles the unchanged V1 envelope from %s raw output', async mode => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-dreamer-raw-envelope-'));
  const network = vi.fn(() => { throw new Error('No external provider'); });
  vi.stubGlobal('fetch', network);
  const manager = new RuntimeStateManager({workspaceDir:temp});
  const candidates = [{candidateIndex:0, badDecision:'ignored an observed note', betterDecision:'verify the current note', rationale:'the evidence matters', confidence:.8, riskLevel:'low', strategicPerspective:'reliability'}];
  const raw = {
    candidates, contextRefs:['observed-note'], sourcePrincipleId:'T-01',
    ...(mode === 'historical-echo' ? { valid:false, taskId:'wrong-id', sourcePainId:'invented-pain', generatedAt:'1900-01-01T00:00:00Z' } : {}),
  };
  try {
    await manager.initialize();
    await manager.createTask({taskId:DREAMER,taskKind:'dreamer',status:'pending',attemptCount:0,maxAttempts:3,
      diagnosticJson:JSON.stringify({...JSON.parse(createPITaskDiagnosticJson({channel:'prompt',dependencyTaskIds:[],timeoutMs:60000,inputArtifactRefs:[],outputArtifactRefs:[]})),sourcePainId:'authoritative-pain'})});
    const {adapter} = fakeAdapter('unused');
    vi.spyOn(adapter,'fetchOutput').mockImplementation(async runId => ({runId,payload:raw}));
    const events = vi.spyOn(storeEmitter,'emitTelemetry');
    const result = await dreamer(manager,adapter).run(DREAMER);
    expect(result.status).toBe('succeeded');
    if (result.status !== 'succeeded' || !result.runId || !result.artifactId || !result.output) throw new Error(JSON.stringify(result));
    const run = await manager.runStore.getRun(result.runId);
    const artifact = await manager.piArtifactStore.getArtifactById(result.artifactId);
    const persisted: unknown = JSON.parse(run?.outputPayload ?? '{}');
    expect(persisted).toEqual(result.output);
    expect(JSON.parse(artifact?.contentJson ?? '{}')).toEqual(persisted);
    expect(Value.Check(DreamerOutputV1Schema,persisted)).toBe(true);
    expect(persisted).toEqual({valid:true,taskId:DREAMER,sourcePainId:'authoritative-pain',sourcePrincipleId:'T-01',candidates,contextRefs:['observed-note'],generatedAt:expect.any(String)});
    expect(result.output.generatedAt).not.toBe('1900-01-01T00:00:00Z');
    expect(events.mock.calls.filter(([event])=>event.eventType === 'dreamer_self_attested_valid_overridden')).toHaveLength(mode === 'compact' ? 0 : 1);
    expect(network).not.toHaveBeenCalled();
  } finally {
    manager.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); fs.rmSync(temp,{recursive:true,force:true});
  }
});
