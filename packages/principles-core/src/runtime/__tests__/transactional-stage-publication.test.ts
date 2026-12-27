/** Real stage publication against native SQLite, across recovery and cold consumers.
 * Only model replies and the exact fault/interleaving are synthetic. */
import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { StoreEventEmitter } from '../store/event-emitter.js';
import { SqliteFencedTaskLifecycle } from '../store/lifecycle/fenced-task-writer.js';
import { SqlitePIArtifactStore } from '../store/artifact/sqlite-pi-artifact-store.js';
import { SqliteDiagnosticianCommitter } from '../store/commit/diagnostician-committer.js';
import { createPITaskDiagnosticJson } from '../internalization/pitask-metadata.js';
import { DiagRootCauseRunner } from '../internalization/diag-rootcause-runner.js';
import { DiagDistillerRunner } from '../internalization/diag-distiller-runner.js';
import { DiagRouterRunner } from '../internalization/diag-router-runner.js';
import { PhilosopherRunner } from '../internalization/philosopher-runner.js';
import { ScribeRunner } from '../internalization/scribe-runner.js';
import { DefaultScribeValidator } from '../internalization/scribe-output.js';
import { DefaultPhilosopherValidator } from '../internalization/philosopher-output.js';
import { DefaultDiagRootCauseValidator } from '../diagnostician/diag-rootcause-output.js';
import { DefaultDiagDistillerValidator } from '../diagnostician/diag-distiller-output.js';
import { MOCK_ROOT_CAUSE_OUTPUTS, MOCK_DISTILLER_OUTPUTS } from '../adapter/split-pipeline-fixtures.js';
import { TestDoubleRuntimeAdapter } from '../adapter/test-double-runtime-adapter.js';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { resolveStateDbPath } from '../store/storage-paths.js';

const ROOT = 'diag_rootcause-fixture';
const DIST = 'diag_distiller-fixture';
const ROUTER = 'diag_router-fixture';
const DREAMER = 'dreamer-fixture';
const PHIL = 'philosopher-fixture';
const SCRIBE = 'scribe-fixture';
const OLD = 'older-confirmed-note';
const WIN = 'newer-confirmed-note';
const ROOT_ART = 'root-fixture-input';
const DREAM_ART = 'dreamer-fixture-input';
const OPTS = { owner: 'same-role', runtimeKind: 'test-double', leaseTtlMs: 30_000,
  heartbeatIntervalMs: 8_000, pollIntervalMs: 10, timeoutMs: 5_000 };
const diagnostic = (deps: string[]) => createPITaskDiagnosticJson({
  channel: 'prompt', dependencyTaskIds: deps, timeoutMs: 60_000,
  inputArtifactRefs: [], outputArtifactRefs: [],
});
function signal<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
async function open(workspaceDir: string, emitter = new StoreEventEmitter()) {
  const manager = new RuntimeStateManager({ workspaceDir, emitter,
    retryPolicyConfig: { baseDelayMs: 20, maxDelayMs: 50, jitterFactor: 0 } });
  await manager.initialize();
  return manager;
}
function artifact(taskId: string, artifactId: string, content: unknown) {
  const now = new Date().toISOString();
  return { sourceTaskId: taskId, artifactId, artifactKind: 'principle' as const,
    lineageArtifactIds: [], validationStatus: 'pending' as const,
    contentJson: JSON.stringify(content), createdAt: now, updatedAt: now };
}
// eslint-disable-next-line @typescript-eslint/max-params -- compact fixture for a task and its expected state
async function task(manager: RuntimeStateManager, id: string, kind: string, deps: string[] = [], succeeded = false) {
  return manager.createTask({ taskId: id, taskKind: kind, status: succeeded ? 'succeeded' : 'pending',
    attemptCount: succeeded ? 1 : 0, maxAttempts: 3, diagnosticJson: diagnostic(deps) });
}
type Stage = 'rootcause' | 'distiller' | 'philosopher';
const taskFor = { rootcause: ROOT, distiller: DIST, philosopher: PHIL };
function rootOutput(id: string, marker: string) {
  return { ...MOCK_ROOT_CAUSE_OUTPUTS.R6, taskId: id, summary: marker,
    rootCause: 'Design: ' + marker };
}
function distOutput(id: string, marker: string) {
  return { ...MOCK_DISTILLER_OUTPUTS.R6, taskId: id, sourceRootCauseArtifactId: ROOT_ART,
    abstractedPrinciple: marker };
}
function philOutput(marker: string) {
  return { thesis: marker,
    principleCandidate: { title: marker, rationale: 'Use confirmed notes', scope: 'Scheduling', confidence: 0.9 },
    risks: [] };
}
async function seed(m: RuntimeStateManager, stage: Stage) {
  if (stage === 'rootcause') {
    await task(m, ROOT, 'diag_rootcause');
    await task(m, DIST, 'diag_distiller', [ROOT]);
  } else if (stage === 'distiller') {
    await task(m, ROOT, 'diag_rootcause', [], true);
    await m.piArtifactStore.upsertArtifact(artifact(ROOT, ROOT_ART, rootOutput(ROOT, 'fixture root cause')));
    await task(m, DIST, 'diag_distiller', [ROOT]);
    await task(m, ROUTER, 'diag_router', [ROOT, DIST]);
  } else {
    await task(m, DREAMER, 'dreamer', [], true);
    await m.piArtifactStore.upsertArtifact(artifact(DREAMER, DREAM_ART, {
      valid: true, taskId: DREAMER, candidates: [], contextRefs: [], generatedAt: new Date().toISOString(),
    }));
    await task(m, PHIL, 'philosopher', [DREAMER]);
    await task(m, SCRIBE, 'scribe', [PHIL]);
  }
}
// eslint-disable-next-line @typescript-eslint/max-params -- synthetic model barrier/observer for native SQLite race tests
function runner(m: RuntimeStateManager, stage: Stage, marker: string, wait?: Promise<void>, onModelWait?: () => void) {
  const output = stage === 'rootcause' ? rootOutput(ROOT, marker)
    : stage === 'distiller' ? distOutput(DIST, marker) : philOutput(marker);
  const adapter = new TestDoubleRuntimeAdapter({ onFetchOutput: async runId => {
    onModelWait?.();
    await wait;
    return { runId, payload: output };
  }});
  const starts = vi.spyOn(adapter, 'startRun');
  const deps = { stateManager: m, runtimeAdapter: adapter, artifactStore: m.piArtifactStore,
    eventEmitter: new StoreEventEmitter() };
  switch (stage) {
    case 'rootcause': return { starts, worker: new DiagRootCauseRunner({ ...deps,
      validator: new DefaultDiagRootCauseValidator(),
      contextAssembler: { assemble: async taskId => ({ taskId, contextId: 'fixture-context',
        contextHash: 'fixture-context-hash', workspaceDir: m.workspaceDir, sourceRefs: ['owner_reported:cli'],
        conversationWindow: [], diagnosisTarget: { painId: 'pain-fixture', source: 'cli', reasonSummary: 'fixture report',
          provenance: 'owner_reported_no_host_trace', evidence: [{ sourceRef: 'owner_reported:cli', note: 'Owner reports a stale scheduling note.' }] } }) },
    }, OPTS) };
    case 'distiller': return { starts, worker: new DiagDistillerRunner({ ...deps, validator: new DefaultDiagDistillerValidator() }, OPTS) };
    case 'philosopher': return { starts, worker: new PhilosopherRunner({ ...deps, validator: new DefaultPhilosopherValidator() }, OPTS) };
  }
}
async function readDownstream(m: RuntimeStateManager, stage: Stage) {
  const adapter = new TestDoubleRuntimeAdapter();
  const starts = vi.spyOn(adapter, 'startRun');
  const deps = { stateManager: m, runtimeAdapter: adapter, artifactStore: m.piArtifactStore,
    eventEmitter: new StoreEventEmitter() };
  if (stage === 'rootcause') {
    const r = new DiagDistillerRunner({ ...deps, validator: new DefaultDiagDistillerValidator() }, OPTS);
    const c = await r.buildContext(DIST);
    await r.invokeRuntime(DIST, c);
  } else if (stage === 'distiller') {
    const r = new DiagRouterRunner({ ...deps, committer: new SqliteDiagnosticianCommitter(m.connection),
      trustedPrincipleSource: { readTrustedPrinciples: () => ({ status: 'ok', principles: [] }) } }, OPTS);
    const c = await r.buildContext(ROUTER);
    await r.invokeRuntime(ROUTER, c);
  } else {
    const r = new ScribeRunner({ ...deps, validator: new DefaultScribeValidator() }, OPTS);
    const c = await r.buildContext(SCRIBE);
    await r.invokeRuntime(SCRIBE, c);
  }
  expect(starts).toHaveBeenCalledTimes(1);
  return JSON.stringify(starts.mock.calls[0]?.[0]);
}
async function expireAndTakeOver(a: RuntimeStateManager, b: RuntimeStateManager, id: string) {
  const leased = await a.getTask(id);
  expect(leased?.status).toBe('leased');
  vi.setSystemTime(Date.parse(leased?.leaseExpiresAt ?? '') + 1);
  expect(await b.runRecoverySweep()).toEqual({ recovered: 1, errors: [] });
  const waiting = await b.getTask(id);
  expect(waiting?.status).toBe('retry_wait');
  vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
}

it.each(['rootcause', 'distiller', 'philosopher'] as const)('A1: %s later stale output cannot change what the real downstream prompt sees', async stage => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-stage-'));
  const a = await open(tmp);
  let b: RuntimeStateManager | undefined;
  let cold: RuntimeStateManager | undefined;
  const arrived = signal<string>(); const release = signal<void>();
  let work: Promise<{ status: string }> | undefined;
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await seed(a, stage);
    const id = taskFor[stage];
    const commit = a.commitPIArtifactAndFinalize.bind(a);
    vi.spyOn(a, 'commitPIArtifactAndFinalize').mockImplementation(async input => {
      arrived.resolve(input.runId); await release.promise; return commit(input);
    });
    const upsert = a.piArtifactStore.upsertArtifact.bind(a.piArtifactStore);
    vi.spyOn(a.piArtifactStore, 'upsertArtifact').mockImplementation(async value => {
      const [run] = await a.getRunsByTask(id);
      if (!run) throw Error('fixture did not acquire');
      arrived.resolve(run.runId); await release.promise; return upsert(value);
    });
    const first = runner(a, stage, OLD);
    work = first.worker.run(id);
    const oldId = await Promise.race([arrived.promise, work.then(r => {
      throw Error('did not reach publication: ' + JSON.stringify(r));
    })]);
    b = await open(tmp);
    expect(b.connection.getDb()).not.toBe(a.connection.getDb());
    await expireAndTakeOver(a, b, id);
    const second = runner(b, stage, WIN);
    const winner = await second.worker.run(id);
    expect(winner.status).toBe('succeeded');
    if (!winner.runId || !winner.resultRef || !winner.artifactId) throw Error('winner missing execution lineage');
    const before = await b.getTask(id);
    expect(before).toMatchObject({ status: 'succeeded', resultRef: winner.resultRef });
    const winnerArtifact = await b.piArtifactStore.listBySourceTaskId(id);
    expect(winnerArtifact).toEqual([expect.objectContaining({ contentJson: expect.stringContaining(WIN) })]);
    release.resolve(undefined);
    expect(await work).toMatchObject({ status: 'failed', errorCategory: 'lease_conflict' });
    cold = await open(tmp);
    const after = await cold.piArtifactStore.listBySourceTaskId(id);
    const prompt = await readDownstream(cold, stage);
    expect({ after, task: await cold.getTask(id), promptWinner: prompt.includes(WIN), promptStale: prompt.includes(OLD) })
      .toEqual({ after: winnerArtifact, task: before, promptWinner: true, promptStale: false });
    expect(await cold.runStore.getRun(oldId)).toMatchObject({ executionStatus: 'failed', reason: 'lease_expired' });
    expect((await cold.runStore.getRun(oldId))?.outputPayload ?? null).toBeNull();
    const winnerRun = await cold.runStore.getRun(winner.runId);
    expect(winnerRun).toMatchObject({ executionStatus: 'succeeded', reason: 'task_completed', outputPayload: expect.stringContaining(WIN) });
    expect(winnerRun?.outputPayload).not.toContain(OLD);
    if (stage === 'philosopher') {
      const expected = { taskId: PHIL, sourceDreamerArtifactId: DREAM_ART,
        ...philOutput(WIN), generatedAt: expect.any(String) };
      if (!after[0] || !winnerRun?.outputPayload) throw Error('missing durable philosopher output');
      expect(JSON.parse(after[0].contentJson)).toEqual(expected);
      expect(JSON.parse(winnerRun.outputPayload)).toEqual(expected);
    }
    expect(after[0]?.artifactId).toBe(winner.artifactId);
    expect(first.starts).toHaveBeenCalledTimes(1);
    expect(second.starts).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve(undefined); await work?.catch(() => undefined);
    vi.useRealTimers(); vi.restoreAllMocks(); await cold?.close(); await b?.close(); await a.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 20_000);

async function acquire(m: RuntimeStateManager, taskId: string) {
  const lease = await m.acquireLeaseDetailed({ taskId, owner: OPTS.owner, runtimeKind: 'test-double' });
  return { ...lease, fence: { taskId, owner: OPTS.owner, leaseGeneration: lease.leaseGeneration } };
}
function publication(id: string, lease: Awaited<ReturnType<typeof acquire>>) {
  return { fence: lease.fence, runId: lease.runId, resultRef: 'fixture://' + lease.runId, outputPayload: JSON.stringify({ marker: WIN }),
    artifact: artifact(id, 'art-' + lease.runId, { marker: WIN }) };
}

it('A2: new live generation cannot close a prior attempt or the wrong task run', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-pair-'));
  const a = await open(tmp); let b: RuntimeStateManager | undefined;
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await task(a, PHIL, 'philosopher'); await task(a, DIST, 'diag_distiller');
    const old = await acquire(a, PHIL);
    b = await open(tmp);
    await expireAndTakeOver(a, b, PHIL);
    const current = await acquire(b, PHIL);
    const other = await acquire(b, DIST);
    for (const wrong of [old.runId, other.runId, 'missing']) {
      await expect(b.commitPIArtifactAndFinalize({ ...publication(PHIL, current), runId: wrong })).rejects.toMatchObject({ category: wrong === old.runId ? 'lease_conflict' : 'storage_unavailable' });
      expect(await b.getTask(PHIL)).toEqual(current.task);
      expect(await b.piArtifactStore.listBySourceTaskId(PHIL)).toEqual([]);
    }
    expect(await b.runStore.getRun(old.runId)).toMatchObject({ executionStatus: 'failed' });
    expect(await b.runStore.getRun(current.runId)).toMatchObject({ executionStatus: 'running' });
    await b.commitPIArtifactAndFinalize(publication(PHIL, current));
    expect(await b.runStore.getRun(current.runId)).toMatchObject({ executionStatus: 'succeeded' });
  } finally {
    vi.useRealTimers(); await b?.close(); await a.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it.each(['output', 'artifact', 'terminal'] as const)('A3: native %s write failure cannot expose a partial stage', async boundary => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-rollback-'));
  const m = await open(tmp);
  try {
    await seed(m, 'philosopher');
    const db = m.connection.getDb();
    const sql = boundary === 'output'
      ? "BEFORE UPDATE OF output_payload ON runs WHEN NEW.task_id='philosopher-fixture'"
      : boundary === 'artifact'
        ? "BEFORE INSERT ON pi_artifacts WHEN NEW.source_task_id='philosopher-fixture'"
        : "BEFORE UPDATE ON tasks WHEN NEW.task_id='philosopher-fixture' AND NEW.status='succeeded'";
    db.exec("CREATE TRIGGER fixture_fault " + sql + " BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    const attempt = await runner(m, 'philosopher', OLD).worker.run(PHIL);
    expect(attempt.status).not.toBe('succeeded');
    expect(await m.getTask(PHIL)).not.toMatchObject({ status: 'succeeded' });
    expect(await m.piArtifactStore.listBySourceTaskId(PHIL)).toEqual([]);
    const [run] = await m.getRunsByTask(PHIL);
    expect(run?.outputPayload ?? null).toBeNull();
    db.exec('DROP TRIGGER fixture_fault');
    // The retry must genuinely succeed, not only hide a partial result.
    let retry = await m.getTask(PHIL);
    vi.useFakeTimers({ toFake: ['Date'] });
    if (boundary === 'output' && retry?.status === 'leased') {
      // The sustained output failure also prevents diagnostic failure evidence
      // writes. No successful terminal may be invented; once storage is back,
      // ordinary expiry/recovery is the authority for taking a new lease.
      vi.setSystemTime(Date.parse(retry.leaseExpiresAt ?? '') + 1);
      expect(await m.runRecoverySweep()).toEqual({ recovered: 1, errors: [] });
      retry = await m.getTask(PHIL);
    }
    expect(retry?.status).toBe('retry_wait');
    vi.setSystemTime(Date.parse(retry?.leaseExpiresAt ?? '') + 1);
    const next = runner(m, 'philosopher', WIN);
    const fixed = await next.worker.run(PHIL);
    expect(fixed.status).toBe('succeeded');
    expect(await m.piArtifactStore.listBySourceTaskId(PHIL)).toEqual([
      expect.objectContaining({ contentJson: expect.stringContaining(WIN) }),
    ]);
    expect(next.starts).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); await m.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

it('A4: independent scope cannot return success inside another scope that rolls back', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-scopes-'));
  const m = await open(tmp); const held = signal<void>(); const release = signal<void>();
  let outside: Promise<unknown> | undefined; let outer: Promise<unknown> | undefined;
  try {
    await task(m, PHIL, 'philosopher'); const lease = await acquire(m, PHIL);
    outer = m.withWriteTransaction(async () => {
      held.resolve(undefined); await release.promise; throw Error('fixture rollback');
    }).catch(error => error);
    await held.promise;
    let done = false;
    outside = m.commitPIArtifactAndFinalize(publication(PHIL, lease)).then(value => { done = true; return value; });
    const independent = outside.catch(error => error);
    await new Promise(resolve => setTimeout(resolve, 20));
    const completedInsideOuter = done;
    release.resolve(undefined); await outer; await independent;
    expect(completedInsideOuter).toBe(false);
    expect(await m.getTask(PHIL)).toMatchObject({ status: 'succeeded' });
    expect(await m.piArtifactStore.listBySourceTaskId(PHIL)).toHaveLength(1);
  } finally {
    release.resolve(undefined); await outer?.catch(() => undefined); await outside?.catch(() => undefined);
    await m.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it('A4: failure in a post-commit observer cannot turn durable publication into a rejected call', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-notification-'));
  const emitter = new StoreEventEmitter(); const m = await open(tmp, emitter);
  try {
    await task(m, PHIL, 'philosopher'); const lease = await acquire(m, PHIL);
    emitter.on('task_succeeded', () => { throw Error('fixture observer failure'); });
    await expect(m.commitPIArtifactAndFinalize(publication(PHIL, lease))).resolves.toMatchObject({ resultRef: 'fixture://' + lease.runId });
    expect(await m.getTask(PHIL)).toMatchObject({ status: 'succeeded' });
    expect(await m.piArtifactStore.listBySourceTaskId(PHIL)).toHaveLength(1);
  } finally { await m.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

it('A4: model wait does not hold a database write lock against unrelated work', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-model-wait-'));
  const a = await open(tmp); const b = await open(tmp);
  const waiting = signal<void>(); const release = signal<void>();
  let work: Promise<unknown> | undefined;
  try {
    await seed(a, 'philosopher');
    const actual = runner(a, 'philosopher', WIN, release.promise, () => waiting.resolve(undefined));
    work = actual.worker.run(PHIL);
    await Promise.race([waiting.promise, work.then(r => { throw Error('no model invocation: ' + JSON.stringify(r)); })]);
    await task(b, 'unrelated-fixture', 'dreamer');
    expect(await b.getTask('unrelated-fixture')).toMatchObject({ status: 'pending' });
    release.resolve(undefined); expect(await work).toMatchObject({ status: 'succeeded' });
  } finally {
    release.resolve(undefined); await work?.catch(() => undefined); vi.restoreAllMocks();
    await b.close(); await a.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});



it.each(['publication', 'renew', 'release'] as const)('A4: physical writer lock outlives lease; %s rejects', async operation => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-write-lock-'));
  const a = await open(tmp);
  let worker: Worker | undefined;
  try {
    await task(a, PHIL, 'philosopher');
    const acquired = await a.acquireLeaseDetailed({ taskId: PHIL, owner: OPTS.owner,
      runtimeKind: 'test-double', durationMs: 2_000 });
    const live = { ...acquired, fence: { taskId: PHIL, owner: OPTS.owner, leaseGeneration: acquired.leaseGeneration } };
    // A competing SQLite connection must release on its own thread, not a
    // timer on the same JS event loop that better-sqlite3 would block.
    worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const Database = require(workerData.sqliteModule);
      const db = new Database(workerData.dbPath);
      db.exec('BEGIN IMMEDIATE');
      parentPort.postMessage('held');
      setTimeout(() => { db.exec('ROLLBACK'); db.close(); parentPort.close(); }, 2400);
    `, { eval: true, workerData: { dbPath: resolveStateDbPath(tmp), sqliteModule: createRequire(import.meta.url).resolve('better-sqlite3') } });
    await new Promise<void>((resolve, reject) => {
      worker?.once('message', value => value === 'held' ? resolve() : reject(Error('wrong lock witness')));
      worker?.once('error', reject);
    });
    expect(Date.now()).toBeLessThan(Date.parse(live.task.leaseExpiresAt ?? ''));
    const attempt = operation === 'publication' ? a.commitPIArtifactAndFinalize(publication(PHIL, live))
      : operation === 'renew' ? a.renewLease(live.fence, 30_000) : a.releaseLease(live.fence);
    await expect(attempt).rejects.toMatchObject({ category: 'lease_conflict' });
    expect(await a.getTask(PHIL)).toEqual(live.task);
    expect(await a.piArtifactStore.listBySourceTaskId(PHIL)).toEqual([]);
  } finally { await worker?.terminate(); await a.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
}, 15_000);

it('A4: diagnostic mutation cannot publish using a time captured before expiry', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-diagnostic-clock-'));
  const a = await open(tmp);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await task(a, PHIL, 'philosopher'); const live = await acquire(a, PHIL);
    await expect(a.applyFencedDiagnosticJson(live.fence, () => {
      vi.setSystemTime(Date.parse(live.task.leaseExpiresAt ?? '') + 1);
      return JSON.stringify({ marker: OLD });
    })).rejects.toMatchObject({ category: 'lease_conflict' });
    expect((await a.getTask(PHIL))?.diagnosticJson).toBe(live.task.diagnosticJson);
  } finally { vi.useRealTimers(); await a.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});


it('A4: public commit refuses inherited async scope; explicitly composed synchronous writers remain rollback-safe', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-same-scope-'));
  const m = await open(tmp);
  try {
    await task(m, PHIL, 'philosopher');
    const live = await acquire(m, PHIL);
    await m.withWriteTransaction(async () => {
      await expect(m.commitPIArtifactAndFinalize(publication(PHIL, live)))
        .rejects.toMatchObject({ category: 'input_invalid' });
      expect(await m.piArtifactStore.listBySourceTaskId(PHIL)).toEqual([]);
    });
    const artifactStore = new SqlitePIArtifactStore(m.connection);
    const lifecycle = new SqliteFencedTaskLifecycle(m.connection);
    const input = publication(PHIL, live);
    expect(() => m.connection.getDb().transaction(() => {
      artifactStore.upsertArtifactSync(input.artifact);
      lifecycle.markSucceededSync({ ...input, errorCategory: null, outputPayload: JSON.stringify({ marker: WIN }) });
      throw Error('outer transaction rolls back');
    }).immediate()).toThrow('outer transaction rolls back');
    expect(await m.getTask(PHIL)).toEqual(live.task);
    expect(await m.piArtifactStore.listBySourceTaskId(PHIL)).toEqual([]);
    expect((await m.runStore.getRun(live.runId))?.outputPayload ?? null).toBeNull();
    await m.commitPIArtifactAndFinalize({ ...input, outputPayload: JSON.stringify({ marker: WIN }) });
    expect(await m.getTask(PHIL)).toMatchObject({ status: 'succeeded' });
    expect(await m.runStore.getRun(live.runId)).toMatchObject({ executionStatus: 'succeeded', outputPayload: JSON.stringify({ marker: WIN }) });
  } finally { await m.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});


it('A4: acquisition, diagnostic, terminal and expiry recovery wait for an unrelated async write unit to roll back', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-tx-lifecycle-scopes-'));
  const m = await open(tmp); const held = signal<void>(); const unblock = signal<void>();
  let outer: Promise<unknown> | undefined;
  const pending: Promise<unknown>[] = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await task(m, 'pending-fixture', 'dreamer');
    await task(m, PHIL, 'philosopher'); const active = await acquire(m, PHIL);
    await task(m, 'expiring-fixture', 'dreamer');
    const expired = await m.acquireLeaseDetailed({ taskId: 'expiring-fixture', owner: OPTS.owner,
      runtimeKind: 'test-double', durationMs: 100 });
    vi.setSystemTime(Date.parse(expired.task.leaseExpiresAt ?? '') + 1);
    outer = m.withWriteTransaction(async () => { held.resolve(undefined); await unblock.promise; throw Error('outer rolled back'); })
      .catch(error => error);
    await held.promise;
    let settled = 0;
    const capture = <T>(p: Promise<T>) => {
      const wrapped = p.then(result => { settled++; return result; });
      pending.push(wrapped.catch(error => error));
      return wrapped;
    };
    const claim = capture(acquire(m, 'pending-fixture'));
    const diag = capture(m.applyFencedDiagnosticJson(active.fence, () => JSON.stringify({ marker: WIN })));
    const finish = capture(m.markTaskFailed(PHIL, 'execution_failed', 'fixture failure', active.fence, active.runId));
    const recover = capture(m.runRecoverySweep());
    await new Promise(resolve => setTimeout(resolve, 20));
    const settledEarly = settled;
    unblock.resolve(undefined); await outer; await Promise.all(pending);
    expect(settledEarly).toBe(0);
    expect((await claim).task.status).toBe('leased');
    expect((await diag).diagnosticJson).toBe(JSON.stringify({ marker: WIN }));
    expect((await finish).status).toBe('failed');
    expect(await recover).toEqual({ recovered: 1, errors: [] });
    expect(await m.getTask('pending-fixture')).toMatchObject({ status: 'leased' });
    expect(await m.getTask(PHIL)).toMatchObject({ status: 'failed', diagnosticJson: JSON.stringify({ marker: WIN }) });
    expect(await m.getTask('expiring-fixture')).toMatchObject({ status: 'retry_wait' });
    expect(await m.runStore.getRun(expired.runId)).toMatchObject({ executionStatus: 'failed', reason: 'lease_expired' });
  } finally {
    unblock.resolve(undefined); await outer?.catch(() => undefined); await Promise.all(pending);
    vi.useRealTimers(); await m.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});
