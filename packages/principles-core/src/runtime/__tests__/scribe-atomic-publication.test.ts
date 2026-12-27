/** The real Scribe and independent SQLite consumers across ordinary lease recovery.
 * Only the model output and the scheduling interleaving are synthetic. */
import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ScribeRunner } from '../internalization/scribe-runner.js';
import { DefaultScribeValidator, type ScribeOutputV1 } from '../internalization/scribe-output.js';
import { ArtificerRunner } from '../internalization/artificer-runner.js';
import { RolloutReviewerRunner } from '../internalization/rollout-reviewer-runner.js';
import { DefaultRolloutReviewerValidator } from '../internalization/rollout-reviewer-output.js';
import { createPITaskDiagnosticJson } from '../internalization/pitask-metadata.js';
import { TestDoubleRuntimeAdapter } from '../adapter/test-double-runtime-adapter.js';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { storeEmitter } from '../store/event-emitter.js';

const DREAMER = 'dreamer-fixture-scribe-cold';
const PHILOSOPHER = 'philosopher-fixture-scribe-cold';
const SCRIBE = 'scribe-fixture-cold-takeover';
const ARTIFICER = 'artificer-fixture-scribe-cold';
const ROLLOUT = 'rollout-fixture-scribe-cold';
const DREAMER_ART = 'pi-art-dreamer-scribe-fixture';
const PHILOSOPHER_ART = 'pi-art-philosopher-scribe-fixture';
const WAITING_WRITER = 'Use the older scheduling note';
const WINNING_WRITER = 'Use the most recently confirmed scheduling note';
const OPTS = { owner: 'same-worker-role', runtimeKind: 'test-double', leaseTtlMs: 30_000,
  heartbeatIntervalMs: 8_000, pollIntervalMs: 10, timeoutMs: 5_000 };

function signal<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

function diagnostic(deps: string[], revisionCount = 0, fullChain = false) {
  return createPITaskDiagnosticJson({
    channel: 'prompt', pipelineMode: fullChain ? 'full_chain' : 'standard',
    dependencyTaskIds: deps, timeoutMs: 60_000, inputArtifactRefs: [], outputArtifactRefs: [],
    ...(revisionCount > 0 ? { revisionCount } : {}),
  });
}

async function seed(manager: RuntimeStateManager, revisionCount = 0) {
  const now = new Date().toISOString();
  for (const [taskId, taskKind, deps] of [
    [DREAMER, 'dreamer', []], [PHILOSOPHER, 'philosopher', [DREAMER]],
  ] as const) {
    await manager.createTask({ taskId, taskKind, status: 'succeeded', attemptCount: 1, maxAttempts: 3,
      resultRef: `${taskKind}://upstream`, diagnosticJson: diagnostic([...deps]) });
  }
  const common = { artifactKind: 'principle' as const, validationStatus: 'validated' as const,
    createdAt: now, updatedAt: now };
  await manager.piArtifactStore.upsertArtifact({ ...common, artifactId: DREAMER_ART,
    sourceTaskId: DREAMER, lineageArtifactIds: [],
    contentJson: JSON.stringify({ valid: true, taskId: DREAMER, candidates: [], contextRefs: [], generatedAt: now }) });
  await manager.piArtifactStore.upsertArtifact({ ...common, artifactId: PHILOSOPHER_ART,
    sourceTaskId: PHILOSOPHER, lineageArtifactIds: [DREAMER_ART],
    contentJson: JSON.stringify({ taskId: PHILOSOPHER, sourceDreamerArtifactId: DREAMER_ART,
      thesis: 'Use confirmed scheduling notes', principleCandidate: {
        title: 'Confirmed scheduling notes', rationale: 'Avoid stale scheduling information',
        scope: 'Scheduling', confidence: 0.9,
      }, risks: [], generatedAt: now }) });
  await manager.createTask({ taskId: SCRIBE, taskKind: 'scribe', status: 'pending', attemptCount: 0,
    maxAttempts: 3, diagnosticJson: diagnostic([PHILOSOPHER], revisionCount) });
  // The two supported downstream context readers: prompt semantic review and
  // the explicit full-chain path that reads a Scribe artifact for Artificer.
  await manager.createTask({ taskId: ARTIFICER, taskKind: 'artificer', status: 'pending', attemptCount: 0,
    maxAttempts: 3, diagnosticJson: diagnostic([SCRIBE], 0, true) });
  await manager.createTask({ taskId: ROLLOUT, taskKind: 'rollout_reviewer', status: 'pending', attemptCount: 0,
    maxAttempts: 3, diagnosticJson: diagnostic([SCRIBE]) });
}

function output(marker: string): Omit<ScribeOutputV1, 'taskId' | 'sourcePhilosopherArtifactId' | 'sourceTrace' | 'generatedAt'> {
  return {
    principleDraft: { title: marker, statement: marker, rationale: 'Confirmed notes prevent stale scheduling',
      applicability: ['Scheduling updates'], antiPatterns: ['Reusing stale notes'], confidence: 0.9 },
    risks: [],
    intentContract: { ownerIntent: 'Protect the confirmed schedule', targetBehavior: 'Use confirmed scheduling notes',
      forbiddenBehavior: 'Reuse stale notes', evidenceSource: 'The source Philosopher candidate',
      validationExpectation: 'Prefer the most recently confirmed scheduling note' },
    executionConditions: { version: 1, requiredFacts: [] },
  };
}

function scribe(manager: RuntimeStateManager, marker: string) {
  const adapter = new TestDoubleRuntimeAdapter({ onFetchOutput: runId => ({ runId, payload: output(marker) }) });
  const startRun = vi.spyOn(adapter, 'startRun');
  const runner = new ScribeRunner({ stateManager: manager, runtimeAdapter: adapter,
    artifactStore: manager.piArtifactStore, validator: new DefaultScribeValidator(), eventEmitter: storeEmitter }, OPTS);
  return { runner, startRun };
}

async function open(workspaceDir: string) {
  const manager = new RuntimeStateManager({ workspaceDir,
    retryPolicyConfig: { baseDelayMs: 20, maxDelayMs: 50, jitterFactor: 0 } });
  await manager.initialize();
  return manager;
}

it.each([
  { revisionCount: 0, boundary: 'artifact publication' },
  { revisionCount: 1, boundary: 'artifact publication' },
  { revisionCount: 0, boundary: 'before publication' },
] as const)('Scribe $boundary with revision $revisionCount cannot overwrite the successful retry', async ({ revisionCount, boundary }) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-scribe-cold-publication-'));
  const network = vi.fn(() => { throw new Error('No external provider in this fixture'); });
  vi.stubGlobal('fetch', network);
  const a = await open(temp);
  let b: RuntimeStateManager | undefined;
  let cold: RuntimeStateManager | undefined;
  const arrived = signal<string>();
  const release = signal<void>();
  let workA: ReturnType<ScribeRunner['run']> | undefined;
  try {
    await seed(a, revisionCount);
    const retryA = vi.spyOn(a, 'markTaskRetryWait');
    const first = scribe(a, WAITING_WRITER);
    // Both spies pause the same publication seam in old and fixed code, so the
    // test fails against the old separate writer instead of waiting forever.
    if (boundary === 'artifact publication') {
      const commit = a.commitPIArtifactAndFinalize.bind(a);
      vi.spyOn(a, 'commitPIArtifactAndFinalize').mockImplementation(async input => {
        arrived.resolve(input.runId);
        await release.promise;
        return commit(input);
      });
      const upsert = a.piArtifactStore.upsertArtifact.bind(a.piArtifactStore);
      vi.spyOn(a.piArtifactStore, 'upsertArtifact').mockImplementation(async artifact => {
        const [run] = await a.getRunsByTask(SCRIBE);
        if (!run) throw new Error('Scribe did not acquire a run');
        arrived.resolve(run.runId);
        await release.promise;
        return upsert(artifact);
      });
    } else {
      const succeed = first.runner.succeedTask.bind(first.runner);
      vi.spyOn(first.runner, 'succeedTask').mockImplementation(async (...input) => {
        arrived.resolve(input[1]);
        await release.promise;
        return succeed(...input);
      });
    }
    workA = first.runner.run(SCRIBE);
    const staleRun = await Promise.race([
      arrived.promise,
      workA.then(r => { throw new Error('A did not reach real publication: ' + JSON.stringify(r)); }),
    ]);
    const leased = await a.getTask(SCRIBE);
    expect(leased).toMatchObject({ status: 'leased', attemptCount: 1 });
    const expiry = Date.parse(leased?.leaseExpiresAt ?? '');
    expect(expiry).toBeGreaterThan(Date.now());
    expect(await a.piArtifactStore.listBySourceTaskId(SCRIBE)).toEqual([]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(expiry + 1);

    b = await open(temp);
    expect(b.connection.getDb()).not.toBe(a.connection.getDb());
    expect(await b.runRecoverySweep()).toEqual({ recovered: 1, errors: [] });
    const waiting = await b.getTask(SCRIBE);
    expect(waiting).toMatchObject({ status: 'retry_wait', attemptCount: 1 });
    vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
    const second = scribe(b, WINNING_WRITER);
    const winner = await second.runner.run(SCRIBE);
    expect(winner).toMatchObject({ status: 'succeeded', attemptCount: 2 });
    const winnerTask = await b.getTask(SCRIBE);
    expect(winnerTask).toMatchObject({ status: 'succeeded', resultRef: winner.resultRef });
    expect(winnerTask?.leaseGeneration).toBeGreaterThan(leased?.leaseGeneration ?? 0);
    const winnerArtifacts = await b.piArtifactStore.listBySourceTaskId(SCRIBE);
    expect(winnerArtifacts).toEqual([expect.objectContaining({
      artifactId: winner.artifactId, contentJson: expect.stringContaining(WINNING_WRITER),
      lineageArtifactIds: [PHILOSOPHER_ART], validationStatus: 'pending',
    })]);
    const oldRun = await b.runStore.getRun(staleRun);
    expect(oldRun).toMatchObject({ executionStatus: 'failed', reason: 'lease_expired' });
    expect(oldRun?.outputPayload ?? null).toBeNull();

    vi.setSystemTime(Date.now() + 1);
    release.resolve(undefined);
    expect(await workA).toMatchObject({ status: 'failed', errorCategory: 'lease_conflict' });
    cold = await open(temp);
    expect(await cold.getTask(SCRIBE)).toEqual(winnerTask);
    expect(await cold.piArtifactStore.listBySourceTaskId(SCRIBE)).toEqual(winnerArtifacts);
    const persisted = winnerArtifacts[0];
    if (!persisted) throw Error('missing durable scribe artifact');
    expect(JSON.parse(persisted.contentJson)).toMatchObject({
      ...output(WINNING_WRITER), taskId: SCRIBE, sourcePhilosopherArtifactId: PHILOSOPHER_ART,
      sourceTrace: { philosopherArtifactId: PHILOSOPHER_ART, dreamerArtifactId: DREAMER_ART },
      generatedAt: expect.any(String),
    });
    expect(await cold.runStore.getRun(staleRun)).toEqual(oldRun);
    expect(retryA).not.toHaveBeenCalled();
    const inert = new TestDoubleRuntimeAdapter();
    const artificer = new ArtificerRunner({ stateManager: cold, runtimeAdapter: inert,
      artifactStore: cold.piArtifactStore, eventEmitter: storeEmitter }, OPTS);
    const context = await artificer.buildContext(ARTIFICER);
    expect(context.sourceScribeArtifactId).toBe(winner.artifactId);
    expect(context.scribeArtifact).toContain(WINNING_WRITER);
    expect(context.scribeArtifact).not.toContain(WAITING_WRITER);

    // Exercise the real semantic-review request path without dispatching any
    // policy: a local adapter captures the prompt and stops after invocation.
    const localReview = new TestDoubleRuntimeAdapter({ onPollRun: runId => ({ runId, status: 'failed', reason: 'fixture stops after request' }) });
    const reviewStart = vi.spyOn(localReview, 'startRun');
    const reviewer = new RolloutReviewerRunner({ stateManager: cold, runtimeAdapter: localReview,
      artifactStore: cold.piArtifactStore, eventEmitter: storeEmitter, validator: new DefaultRolloutReviewerValidator() }, OPTS);
    await reviewer.run(ROLLOUT);
    expect(reviewStart).toHaveBeenCalledTimes(1);
    const prompt = reviewStart.mock.calls[0]?.[0].inputPayload;
    expect(prompt).toContain(winner.artifactId);
    expect(prompt).toContain(WINNING_WRITER);
    expect(prompt).not.toContain(WAITING_WRITER);
    expect(network).not.toHaveBeenCalled();
    expect(first.startRun).toHaveBeenCalledTimes(1);
    expect(second.startRun).toHaveBeenCalledTimes(1);
    const db = cold.connection.getDb();
    expect(db.prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM activations').get()).toEqual({ n: 0 });
  } finally {
    release.resolve(undefined);
    await workA?.catch(() => undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await cold?.close();
    await b?.close();
    await a.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 20_000);

it('Scribe terminal storage failure rolls back its artifact and resumes with a healthy retry', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-scribe-atomic-retry-'));
  const manager = await open(temp);
  try {
    await seed(manager);
    const db = manager.connection.getDb();
    db.exec("CREATE TRIGGER fixture_scribe_terminal_failure BEFORE UPDATE ON tasks WHEN NEW.task_id = 'scribe-fixture-cold-takeover' AND NEW.status = 'succeeded' BEGIN SELECT RAISE(ABORT, 'fixture terminal storage failure'); END");
    const first = await scribe(manager, WAITING_WRITER).runner.run(SCRIBE);
    expect(first).toMatchObject({ status: 'retried', errorCategory: 'artifact_commit_failed', attemptCount: 1 });
    expect(await manager.piArtifactStore.listBySourceTaskId(SCRIBE)).toEqual([]);
    const waiting = await manager.getTask(SCRIBE);
    expect(waiting).toMatchObject({ status: 'retry_wait' });
    expect((await manager.getRunsByTask(SCRIBE)).map(run => run.executionStatus)).toEqual(['failed']);
    db.exec('DROP TRIGGER fixture_scribe_terminal_failure');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
    const result = await scribe(manager, WINNING_WRITER).runner.run(SCRIBE);
    expect(result).toMatchObject({ status: 'succeeded', attemptCount: 2 });
    expect(await manager.getTask(SCRIBE)).toMatchObject({ status: 'succeeded', resultRef: result.resultRef });
    expect(await manager.piArtifactStore.listBySourceTaskId(SCRIBE)).toEqual([expect.objectContaining({
      artifactId: result.artifactId, lineageArtifactIds: [PHILOSOPHER_ART],
      contentJson: expect.stringContaining(WINNING_WRITER),
    })]);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await manager.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
