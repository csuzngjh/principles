import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ScribeRunner } from '../internalization/scribe-runner.js';
import type { ScribeRunnerDeps } from '../internalization/scribe-runner.js';
import type { PIArtifactStore, PIArtifactRecord } from '../internalization/pi-artifact.js';
import { MemoryPIArtifactStore } from '../internalization/pi-artifact-store.js';
import type { PDRuntimeAdapter, RunHandle, RunStatus } from '../runtime-protocol.js';
import type { StoreEventEmitter } from '../store/event-emitter.js';
import type { ScribeOutputV1, ScribeValidator, ScribeValidationResult } from '../internalization/scribe-output.js';
import { DefaultScribeValidator } from '../internalization/scribe-output.js';
import { createPITaskDiagnosticJson } from '../internalization/pitask-metadata.js';
import type { TaskRecord } from '../task-status.js';
import { RunnerPhase } from '../runner/runner-phase.js';

import { PDRuntimeError } from '../error-categories.js';
import { fencedStateManager as fenced, installPIArtifactCommitMock } from './fixtures/fenced-state-manager.js';
import { checkValidatorCategory } from './fixtures/validator-category.js';

const PHILOSOPHER_TASK_ID = 'philosopher-001';
const SCRIBE_TASK_ID = 'scribe-001';
const LAWFUL_DREAMER_TASK_ID = 'dreamer-001';
const LAWFUL_DREAMER_ART_ID = 'pi-art-dreamer-001';

/**
 * P1-2: the Scribe fails closed unless the dreamer the philosopher names is
 * readable AND its task row places it in a lawful chain. The tests in this
 * file exercise unrelated Scribe behaviors, so the harness completes that
 * lawful upstream for whatever store it hands to the runner. The gate itself
 * is proven — against a bare store — in
 * `internalization/__tests__/scribe-upstream-evidence-authorization.test.ts`.
 */
function makeDreamerTask(): TaskRecord {
  return {
    taskId: LAWFUL_DREAMER_TASK_ID,
    taskKind: 'dreamer',
    status: 'succeeded',
    attemptCount: 1,
    maxAttempts: 3,
    resultRef: 'dreamer://run-001',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    diagnosticJson: createPITaskDiagnosticJson({
      dependencyTaskIds: [],
      channel: 'prompt',
      timeoutMs: 300_000,
      inputArtifactRefs: [],
      outputArtifactRefs: [{ artifactType: 'principle', ref: LAWFUL_DREAMER_ART_ID }],
    }),
  };
}

function makeDreamerArtifact(): PIArtifactRecord {
  return {
    artifactId: LAWFUL_DREAMER_ART_ID,
    artifactKind: 'principle',
    sourceTaskId: LAWFUL_DREAMER_TASK_ID,
    lineageArtifactIds: [],
    validationStatus: 'pending',
    contentJson: JSON.stringify({
      valid: true,
      taskId: LAWFUL_DREAMER_TASK_ID,
      candidates: [],
      contextRefs: [],
      generatedAt: new Date().toISOString(),
    }),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function withLawfulDreamerUpstream(store: PIArtifactStore): PIArtifactStore {
  const dreamer = makeDreamerArtifact();
  return {
    createArtifact: (record) => store.createArtifact(record),
    upsertArtifact: (record) => store.upsertArtifact(record),
    getArtifactById: (artifactId) =>
      artifactId === dreamer.artifactId ? Promise.resolve(dreamer) : store.getArtifactById(artifactId),
    listBySourceTaskId: (sourceTaskId) =>
      sourceTaskId === LAWFUL_DREAMER_TASK_ID ? Promise.resolve([dreamer]) : store.listBySourceTaskId(sourceTaskId),
    listLineage: (artifactId) => store.listLineage(artifactId),
    updateValidationStatus: (artifactId, validationStatus) => store.updateValidationStatus(artifactId, validationStatus),
  };
}

function makePhilosopherTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId: PHILOSOPHER_TASK_ID,
    taskKind: 'philosopher',
    status: 'succeeded',
    attemptCount: 1,
    maxAttempts: 3,
    resultRef: 'philosopher://run-001',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    diagnosticJson: createPITaskDiagnosticJson({
      dependencyTaskIds: [],
      channel: 'prompt',
      timeoutMs: 300_000,
      inputArtifactRefs: [],
      outputArtifactRefs: [{ artifactType: 'principle', ref: 'pi-art-philosopher-001-run-001' }],
    }),
    ...overrides,
  };
}

function makeScribeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId: SCRIBE_TASK_ID,
    taskKind: 'scribe',
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    diagnosticJson: createPITaskDiagnosticJson({
      dependencyTaskIds: [PHILOSOPHER_TASK_ID],
      channel: 'prompt',
      timeoutMs: 300_000,
      inputArtifactRefs: [{ artifactType: 'principle', ref: 'pi-art-philosopher-001-run-001' }],
      outputArtifactRefs: [],
    }),
    ...overrides,
  };
}

function makeScribeOutput(): ScribeOutputV1 {
  return {
    taskId: SCRIBE_TASK_ID,
    sourcePhilosopherArtifactId: 'pi-art-philosopher-001-run-001',
    principleDraft: {
      title: 'Systematic Error Handling',
      statement: 'All async operations must include explicit error handling',
      rationale: 'Uncaught errors cascade into system instability',
      applicability: ['All async operations'],
      antiPatterns: ['Ignoring promise rejections'],
      confidence: 0.9,
    },
    sourceTrace: {
      philosopherArtifactId: 'pi-art-philosopher-001-run-001',
    },
    risks: ['May add latency from error checking'],
    generatedAt: new Date().toISOString(),
    intentContract: {
      ownerIntent: 'Handle failures from async operations deliberately.',
      targetBehavior: 'Include explicit error handling for async operations.',
      forbiddenBehavior: 'Ignore or leave rejected async operations unhandled.',
      evidenceSource: 'the source Philosopher principle candidate',
      validationExpectation: 'A generated rule must match the explicit error-handling principle.',
    },
    // This new-generation fixture explicitly declares no external facts are
    // required; legacy outputs may omit this field and remain readable.
    executionConditions: { version: 1, requiredFacts: [] },
  };
}

function makePhilosopherArtifact(): PIArtifactRecord {
  return {
    artifactId: 'pi-art-philosopher-001-run-001',
    artifactKind: 'principle',
    sourceTaskId: PHILOSOPHER_TASK_ID,
    lineageArtifactIds: [],
    validationStatus: 'pending',
    contentJson: JSON.stringify({
      taskId: PHILOSOPHER_TASK_ID,
      sourceDreamerArtifactId: 'pi-art-dreamer-001',
      thesis: 'Error handling should be systematic',
      principleCandidate: {
        title: 'Systematic Error Handling',
        rationale: 'Uncaught errors cascade',
        scope: 'All async operations',
        confidence: 0.9,
      },
      risks: [],
      generatedAt: new Date().toISOString(),
    }),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe('ScribeRunner (migrated to BasePeerRunner)', () => {
  let artifactStore: PIArtifactStore = new MemoryPIArtifactStore();

  /** Extract recorded mock calls from a vi.fn() reached through an unknown-typed object. */
  function getMockCalls(holder: unknown, method: string): unknown[][] {
    const record = holder as Record<string, { mock?: { calls?: unknown[][] } }>;
    return record[method]?.mock?.calls ?? [];
  }

  beforeEach(() => {
    artifactStore = new MemoryPIArtifactStore();
  });

  function createMockDeps(overrides: Partial<ScribeRunnerDeps> = {}): ScribeRunnerDeps {
    const scribeTask = makeScribeTask();
    const philosopherTask = makePhilosopherTask();

    const stateManager = fenced({
      acquireLease: vi.fn().mockResolvedValue(scribeTask),
      getTask: vi.fn().mockImplementation((id: string) => {
        if (id === SCRIBE_TASK_ID) return Promise.resolve(scribeTask);
        if (id === PHILOSOPHER_TASK_ID) return Promise.resolve(philosopherTask);
        if (id === LAWFUL_DREAMER_TASK_ID) return Promise.resolve(makeDreamerTask());
        return Promise.resolve(null);
      }),
      getRunsByTask: vi.fn().mockResolvedValue([{
        runId: 'run-scribe-001',
        taskId: SCRIBE_TASK_ID,
        runtimeKind: 'scribe',
        startedAt: new Date().toISOString(),
      }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
        runs: [{ runId: 'run-scribe-001', taskId: SCRIBE_TASK_ID, runtimeKind: 'scribe', startedAt: new Date().toISOString() }],
        degradedRuns: [],
      }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });

    const runHandle: RunHandle = { runId: 'run-scribe-001', runtimeKind: 'test-double', startedAt: new Date().toISOString() };
    const succeededStatus: RunStatus = { status: 'succeeded', runId: 'run-scribe-001' };

    const runtimeAdapter = {
      startRun: vi.fn().mockResolvedValue(runHandle),
      pollRun: vi.fn().mockResolvedValue(succeededStatus),
      fetchOutput: vi.fn().mockResolvedValue({
        payload: makeScribeOutput(),
      }),
      cancelRun: vi.fn().mockResolvedValue(undefined),
    } as unknown as PDRuntimeAdapter;

    const eventEmitter = {
      emitTelemetry: vi.fn(),
    } as unknown as StoreEventEmitter;

    const validator = new DefaultScribeValidator();

    const deps = {
      stateManager,
      runtimeAdapter,
      eventEmitter,
      validator,
      ...overrides,
      artifactStore: withLawfulDreamerUpstream(overrides.artifactStore ?? artifactStore),
    };
    installPIArtifactCommitMock(deps.stateManager, deps.artifactStore);
    return deps;
  }

  // ── Existing behavior: task kind validation ────────────────────────────────

  it('taskKind not scribe fails closed and releases lease', async () => {
    const wrongKindTask = makeScribeTask({ taskKind: 'dreamer' });
    const deps = createMockDeps();
    (deps.stateManager as unknown as Record<string, unknown>).acquireLease = vi.fn().mockResolvedValue(wrongKindTask);

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
    expect(result.failureReason).toContain("must be 'scribe'");
    expect(deps.stateManager.markTaskFailed).toHaveBeenCalledWith(
      SCRIBE_TASK_ID,
      'input_invalid',
      undefined,
      expect.objectContaining({ taskId: SCRIBE_TASK_ID, owner: 'test', leaseGeneration: 1 }),
      'run-scribe-001',
    );
  });

  // ── Existing behavior: lease conflict ──────────────────────────────────────

  it('lease conflict is non-mutating', async () => {
    const deps = createMockDeps();
    const leaseError = new PDRuntimeError('lease_conflict', 'Another runner holds the lease');
    (deps.stateManager as unknown as Record<string, unknown>).acquireLease = vi.fn().mockRejectedValue(leaseError);

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('lease_conflict');
    expect(deps.stateManager.markTaskFailed).not.toHaveBeenCalled();
    expect(deps.stateManager.markTaskRetryWait).not.toHaveBeenCalled();
  });

  // ── Existing behavior: missing philosopher dependency ──────────────────────

  it('missing philosopher dependency blocked/failure', async () => {
    const noDepTask = makeScribeTask({
      diagnosticJson: createPITaskDiagnosticJson({
        dependencyTaskIds: [],
        channel: 'prompt',
        timeoutMs: 300_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    });
    const deps = createMockDeps();
    (deps.stateManager as unknown as Record<string, unknown>).acquireLease = vi.fn().mockResolvedValue(noDepTask);
    (deps.stateManager as unknown as Record<string, unknown>).getTask = vi.fn().mockResolvedValue(noDepTask);

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
  });

  // ── Existing behavior: philosopher not succeeded ───────────────────────────

  it('philosopher dependency not succeeded cannot execute', async () => {
    const pendingPhilosopher = makePhilosopherTask({ status: 'pending' });
    const deps = createMockDeps();
    (deps.stateManager as unknown as Record<string, unknown>).getTask = vi.fn().mockImplementation((id: string) => {
      if (id === SCRIBE_TASK_ID) return Promise.resolve(makeScribeTask());
      if (id === PHILOSOPHER_TASK_ID) return Promise.resolve(pendingPhilosopher);
      return Promise.resolve(null);
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
  });

  // ── Existing behavior: philosopher artifact missing ────────────────────────

  it('philosopher artifact missing goes to retry/fail', async () => {
    const emptyArtifactStore = new MemoryPIArtifactStore();
    const deps = createMockDeps({ artifactStore: emptyArtifactStore });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
  });

  // ── Existing behavior: valid output writes artifact ────────────────────────

  it('valid runtime output writes scribe PIArtifact', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(result.artifactId).toBeDefined();

    const artifacts = await store.listBySourceTaskId(SCRIBE_TASK_ID);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.artifactKind).toBe('principle');
  });

  // ── Existing behavior: valid output marks succeeded ────────────────────────

  it('semantic-only model output obtains authoritative lineage and does not log a false echo correction', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store, validator: new DefaultScribeValidator({ requireRuleCodeContracts: true }) });
    const { taskId: _taskId, sourcePhilosopherArtifactId: _source, sourceTrace: _trace, generatedAt: _generatedAt, ...semantic } = makeScribeOutput();
    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({ payload: semantic });
    const runner = new ScribeRunner(deps, { owner: 'test', runtimeKind: 'scribe', pollIntervalMs: 10, timeoutMs: 1000 });
    expect((await runner.run(SCRIBE_TASK_ID)).status).toBe('succeeded');
    const artifacts = await store.listBySourceTaskId(SCRIBE_TASK_ID);
    expect(artifacts).toHaveLength(1);
    if (!artifacts[0]) throw Error('missing durable output');
    expect(JSON.parse(artifacts[0].contentJson)).toMatchObject({ ...semantic, taskId: SCRIBE_TASK_ID,
      sourcePhilosopherArtifactId: 'pi-art-philosopher-001-run-001',
      sourceTrace: { philosopherArtifactId: 'pi-art-philosopher-001-run-001', dreamerArtifactId: LAWFUL_DREAMER_ART_ID },
      generatedAt: expect.any(String),
    });
    const telemetry = getMockCalls(deps.eventEmitter, 'emitTelemetry');
    expect(telemetry.some(call => (call[0] as { eventType: string }).eventType === 'scribe_lineage_echo_corrected')).toBe(false);
  });

  it('valid runtime output marks task succeeded', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store, validator: new DefaultScribeValidator({ requireRuleCodeContracts: true }) });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(deps.stateManager.markTaskSucceeded).toHaveBeenCalledWith(
      SCRIBE_TASK_ID,
      expect.stringContaining('scribe://'),
      expect.objectContaining({ taskId: SCRIBE_TASK_ID, owner: 'test', leaseGeneration: 1 }),
      'run-scribe-001',
    );
  });

  it('strict new-generation Scribe validation rejects omitted contracts before writing an artifact', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store, validator: new DefaultScribeValidator({ requireRuleCodeContracts: true }) });
    const output = makeScribeOutput();
    delete (output as { intentContract?: ScribeOutputV1['intentContract'] }).intentContract;
    delete (output as { executionConditions?: ScribeOutputV1['executionConditions'] }).executionConditions;
    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({ payload: output });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });
    const result = await runner.run(SCRIBE_TASK_ID);

    expect(result.status).toBe('failed');
    expect(deps.stateManager.markTaskSucceeded).not.toHaveBeenCalled();
    expect(await store.listBySourceTaskId(SCRIBE_TASK_ID)).toHaveLength(0);
  });

  // ── Existing behavior: invalid output does not write artifact ──────────────

  it('invalid output does not write artifact', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const invalidOutput: ScribeOutputV1 = {
      taskId: 'wrong-task-id',
      sourcePhilosopherArtifactId: '',
      principleDraft: {
        title: '',
        statement: '',
        rationale: '',
        applicability: [],
        antiPatterns: [],
        confidence: 1.5,
      },
      sourceTrace: {
        philosopherArtifactId: '',
      },
      risks: 'not-array' as unknown as string[],
      generatedAt: '',
    };

    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: invalidOutput,
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');

    const artifacts = await store.listBySourceTaskId(SCRIBE_TASK_ID);
    expect(artifacts).toHaveLength(0);
  });

  // ── Existing behavior: artifact write failure ──────────────────────────────

  it('artifact write failure goes to retry/fail, not mark succeeded', async () => {
    const failingStore = {
      listBySourceTaskId: vi.fn().mockResolvedValue([makePhilosopherArtifact()]),
      upsertArtifact: vi.fn().mockRejectedValue(new Error('Disk full')),
    } as unknown as PIArtifactStore;

    const deps = createMockDeps({ artifactStore: failingStore });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    expect(deps.stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  // ── PRI-541: lineage echo reconciliation replaces the old fail-closed contract ─
  //
  // The OLD contract (mismatched sourcePhilosopherArtifactId echo →
  // output_invalid → max_attempts_exceeded) dead-ended candidates in
  // production: LLMs routinely truncate long artifact IDs when echoing them
  // back, and the failure burned all retry attempts. The NEW contract:
  // lineage is runner-owned metadata, postFetchTransform reconciles the echo
  // with the authoritative context value BEFORE validation, and a
  // scribe_lineage_echo_corrected telemetry event is emitted (rc-9).

  it('LLM-echoed truncated lineage is reconciled and succeeds with telemetry', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    // Simulate the production failure mode: truncated artifact ID echo.
    const echoedOutput = makeScribeOutput();
    (echoedOutput as unknown as Record<string, unknown>).sourcePhilosopherArtifactId = 'pi-art-philosopher-001';
    (echoedOutput.sourceTrace as unknown as Record<string, unknown>).philosopherArtifactId = 'pi-art-philosopher-001';

    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: echoedOutput,
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(deps.stateManager.markTaskSucceeded).toHaveBeenCalled();

    // Persisted output carries the authoritative lineage, not the LLM echo.
    const outputCalls = getMockCalls(deps.stateManager, 'updateRunOutput');
    const persistedJson = outputCalls[0]?.[1] as string;
    const persisted = JSON.parse(persistedJson) as Record<string, { philosopherArtifactId?: string }>;
    expect(persisted.sourcePhilosopherArtifactId).toBe('pi-art-philosopher-001-run-001');
    expect(persisted.sourceTrace?.philosopherArtifactId).toBe('pi-art-philosopher-001-run-001');

    // Telemetry makes the correction observable (rc-9).
    const telemetryCalls = getMockCalls(deps.eventEmitter, 'emitTelemetry');
    const correctedEvent = telemetryCalls
      .map((call) => call[0] as { eventType: string; payload: Record<string, unknown> })
      .find((evt) => evt.eventType === 'scribe_lineage_echo_corrected');
    expect(correctedEvent).toBeDefined();
    expect(correctedEvent?.payload.correctedFields).toEqual(
      expect.arrayContaining(['sourcePhilosopherArtifactId', 'sourceTrace.philosopherArtifactId']),
    );
  });

  it('content-field validation failures are NOT reconciled and still fail', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    // Lineage echoes are correct here, but the draft content is invalid —
    // reconciliation must not mask genuine output_invalid content errors.
    const badContentOutput = makeScribeOutput();
    (badContentOutput.principleDraft as unknown as Record<string, unknown>).confidence = 1.5;

    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: badContentOutput,
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    // P1-3: classified cause preserved; budget reported as terminalReason.
    expect(result.errorCategory).toBe('output_invalid');
    expect(result.terminalReason).toBe('max_attempts_exceeded');

    const artifacts = await store.listBySourceTaskId(SCRIBE_TASK_ID);
    expect(artifacts).toHaveLength(0);
    expect(deps.stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  // ── PRI-541: present-but-empty taskId is a wrong echo — corrected ──────────
  //
  // Under the OLD inject-only contract, taskId: '' was left untouched to
  // fail loud in the validator. Under the PRI-541 reconciliation contract,
  // an empty string is a corrupted echo of a runner-owned value (same class
  // as a truncated artifact ID) and is overwritten with the authoritative
  // taskId. The ERR-049 fail-loud semantics still hold for fields the gate
  // does not own — the gate only rewrites fields it has authoritative
  // values for.

  it('present-but-empty taskId is reconciled to the authoritative taskId', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const emptyTaskIdOutput = makeScribeOutput();
    (emptyTaskIdOutput as unknown as Record<string, unknown>).taskId = '';

    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: emptyTaskIdOutput,
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');

    const outputCalls = getMockCalls(deps.stateManager, 'updateRunOutput');
    const persistedJson = outputCalls[0]?.[1] as string;
    const persisted = JSON.parse(persistedJson) as { taskId?: string };
    expect(persisted.taskId).toBe(SCRIBE_TASK_ID);
  });

  // ── NEW: missing taskId re-injected by postFetchTransform ──────────────────

  it('missing taskId is re-injected by postFetchTransform per stripLineage contract', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    // Output without taskId — should be re-injected
    const noTaskIdOutput = { ...makeScribeOutput() };
    delete (noTaskIdOutput as unknown as Record<string, unknown>).taskId;

    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: noTaskIdOutput,
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    // taskId is re-injected, so validation should pass
    expect(result.status).toBe('succeeded');
    expect(result.artifactId).toBeDefined();
  });

  // ── NEW: invalid validator errorCategory runtime guard ─────────────────────

  checkValidatorCategory(SCRIBE_TASK_ID, async (validator) => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store, validator });
    const runner = new ScribeRunner(deps, { owner: 'test', runtimeKind: 'scribe', pollIntervalMs: 10, timeoutMs: 1000 });
    return { runner, deps };
  });

  it('invalid validator errorCategory is runtime-guarded and does not pass through', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());

    // Create a validator that returns an invalid errorCategory
    const badValidator: ScribeValidator = {
      validate: async (_output: unknown, _taskId: string): Promise<ScribeValidationResult> => {
        return { valid: false, errors: ['test error'], errorCategory: 'not_a_real_category' };
      },
    };

    const deps = createMockDeps({ artifactStore: store, validator: badValidator });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    // The invalid errorCategory is replaced with 'output_invalid' by validateOutput,
    // which is retriable; after retry exhaustion the classified cause is
    // preserved and the budget is reported as terminalReason (P1-3).
    expect(result.errorCategory).toBe('output_invalid');
    expect(result.terminalReason).toBe('max_attempts_exceeded');
  });

  // ── NEW: currentPhase is Completed after success ───────────────────────────

  it('currentPhase is Completed after successful run', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(runner.currentPhase).toBe(RunnerPhase.Completed);
  });

  // ── NEW: currentPhase is Failed after validation failure ───────────────────

  it('currentPhase is Failed after validation failure', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const invalidOutput = { wrong: 'shape' };
    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: invalidOutput,
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    expect(runner.currentPhase).toBe(RunnerPhase.Failed);
  });

  // ── NEW: validation failure does not write artifact ────────────────────────

  it('validation failure does not write artifact or mark succeeded', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    // Malformed output that fails validation
    const malformedOutput = {
      notTheRightShape: true,
    };

    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: malformedOutput,
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');

    // No artifact written
    const artifacts = await store.listBySourceTaskId(SCRIBE_TASK_ID);
    expect(artifacts).toHaveLength(0);

    // No markTaskSucceeded
    expect(deps.stateManager.markTaskSucceeded).not.toHaveBeenCalled();

    // No updateRunOutput
    expect((deps.stateManager as unknown as { updateRunOutput: ReturnType<typeof vi.fn> }).updateRunOutput).not.toHaveBeenCalled();
  });

  // ── NEW: malformed output (non-object) does not write artifact ─────────────

  it('malformed output (non-object payload) does not write artifact', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    // Non-object payload
    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: 'not-an-object',
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');

    // No artifact written
    const artifacts = await store.listBySourceTaskId(SCRIBE_TASK_ID);
    expect(artifacts).toHaveLength(0);
  });

  // ── NEW: succeedTask writes correct artifactKind ───────────────────────────

  it('succeedTask writes artifact with correct artifactKind principle', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');

    const artifacts = await store.listBySourceTaskId(SCRIBE_TASK_ID);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.artifactKind).toBe('principle');
  });

  // ── NEW: succeedTask calls markTaskSucceeded ───────────────────────────────

  it('succeedTask calls markTaskSucceeded with scribe:// resultRef', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(deps.stateManager.markTaskSucceeded).toHaveBeenCalledWith(
      SCRIBE_TASK_ID,
      expect.stringMatching(/^scribe:\/\//),
      expect.objectContaining({ taskId: SCRIBE_TASK_ID, owner: 'test', leaseGeneration: 1 }),
      'run-scribe-001',
    );
  });

  // ── NEW: succeedTask calls updateRunOutput before markTaskSucceeded ────────

  it('succeedTask calls updateRunOutput before markTaskSucceeded', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const callOrder: string[] = [];
    (deps.stateManager as unknown as { updateRunOutput: ReturnType<typeof vi.fn> }).updateRunOutput.mockImplementation(() => {
      callOrder.push('updateRunOutput');
      return Promise.resolve();
    });
    (deps.stateManager.markTaskSucceeded as ReturnType<typeof vi.fn>).mockImplementation(() => {
      callOrder.push('markTaskSucceeded');
      return Promise.resolve();
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(callOrder).toEqual(['updateRunOutput', 'markTaskSucceeded']);
  });

  // ── PRI-541: reconciliation runs even before a permissive validator ────────
  //
  // Previously this scenario (permissive validator + mismatched echo) tested
  // the succeedTask lineage check as the last line of defense. With the
  // shared lineage echo gate, postFetchTransform reconciles the echo BEFORE
  // validation, so the succeedTask check no longer fires on this path (it
  // remains in the code as defense in depth). The observable contract:
  // the authoritative value is persisted, never the LLM echo.

  it('lineage echo is reconciled even when the validator is permissive', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const permissiveValidator: ScribeValidator = {
      validate: async (): Promise<ScribeValidationResult> => {
        return { valid: true, errors: [] };
      },
    };

    const mismatchedOutput = makeScribeOutput();
    (mismatchedOutput as unknown as Record<string, unknown>).sourcePhilosopherArtifactId = 'wrong-artifact-id';

    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: mismatchedOutput,
    });

    const depsWithPermissiveValidator = { ...deps, validator: permissiveValidator };

    const runner = new ScribeRunner(depsWithPermissiveValidator, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    // The echo was reconciled pre-validation → the run succeeds and the
    // persisted artifact carries the authoritative lineage.
    expect(result.status).toBe('succeeded');

    const outputCalls = getMockCalls(deps.stateManager, 'updateRunOutput');
    const persistedJson = outputCalls[0]?.[1] as string;
    const persisted = JSON.parse(persistedJson) as { sourcePhilosopherArtifactId?: string };
    expect(persisted.sourcePhilosopherArtifactId).toBe('pi-art-philosopher-001-run-001');
  });

  // ── NEW: postFetchTransform operates on unknown, not typed output ──────────

  it('postFetchTransform re-injects taskId on unknown output before validation', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    // Output without taskId — postFetchTransform should inject it
    const outputWithoutTaskId = { ...makeScribeOutput() };
    delete (outputWithoutTaskId as unknown as Record<string, unknown>).taskId;

    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: outputWithoutTaskId,
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');
  });

  // ── NEW: output_invalid is retriable (not in permanentErrorCategories) ──────

  it('output_invalid is retriable (may retry, not permanent)', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());
    const deps = createMockDeps({ artifactStore: store });

    const invalidOutput = { wrong: 'shape' };
    (deps.runtimeAdapter as unknown as Record<string, unknown>).fetchOutput = vi.fn().mockResolvedValue({
      payload: invalidOutput,
    });

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('failed');
    // output_invalid is NOT in permanentErrorCategories (matching Dreamer/Philosopher),
    // so it may retry. With retry policy shouldRetry: false, it falls to markTaskFailed.
    expect(deps.stateManager.markTaskFailed).toHaveBeenCalled();
  });

  // ── Telemetry dedup regression test ───────────────────────────────────────

  it('successful run emits exactly 1 scribe_output_validated and 1 scribe_principle_draft_generated', async () => {
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(makePhilosopherArtifact());

    const deps = createMockDeps({ artifactStore: store });
    const emitTelemetry = vi.fn();
    (deps.eventEmitter as unknown as Record<string, unknown>).emitTelemetry = emitTelemetry;

    const runner = new ScribeRunner(deps, {
      owner: 'test-dedup',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 5000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    expect(result.status).toBe('succeeded');

    // Count telemetry events by type
    const outputValidatedCalls = emitTelemetry.mock.calls.filter(
      (c: unknown[]) => typeof c[0] === 'object' && c[0] !== null && 'eventType' in c[0] && c[0].eventType === 'scribe_output_validated',
    );
    const draftGeneratedCalls = emitTelemetry.mock.calls.filter(
      (c: unknown[]) => typeof c[0] === 'object' && c[0] !== null && 'eventType' in c[0] && c[0].eventType === 'scribe_principle_draft_generated',
    );

    // Exactly 1 output_validated (from BasePeerRunner), not 2
    expect(outputValidatedCalls).toHaveLength(1);
    // Exactly 1 principle_draft_generated (from emitSuccessTelemetry)
    expect(draftGeneratedCalls).toHaveLength(1);
  });
});

describe('DefaultScribeValidator (PRI-109)', () => {
  const validator = new DefaultScribeValidator();

  it('accepts valid Scribe output', async () => {
    const result = await validator.validate(makeScribeOutput(), SCRIBE_TASK_ID);
    expect(result.valid).toBe(true);
  });

  it('rejects taskId mismatch', async () => {
    const output = makeScribeOutput();
    (output as unknown as Record<string, unknown>).taskId = 'wrong';
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('taskId mismatch'))).toBe(true);
  });

  it('rejects missing sourcePhilosopherArtifactId', async () => {
    const output = makeScribeOutput();
    (output as unknown as Record<string, unknown>).sourcePhilosopherArtifactId = '';
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('sourcePhilosopherArtifactId'))).toBe(true);
  });

  it('rejects confidence as string', async () => {
    const output = makeScribeOutput();
    (output.principleDraft as unknown as Record<string, unknown>).confidence = '0.9';
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('confidence must be number'))).toBe(true);
  });

  it('rejects confidence > 1', async () => {
    const output = makeScribeOutput();
    (output.principleDraft as unknown as Record<string, unknown>).confidence = 1.5;
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('confidence must be in [0, 1]'))).toBe(true);
  });

  it('rejects null output', async () => {
    const result = await validator.validate(null, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
  });

  it('rejects missing principleDraft.title', async () => {
    const output = makeScribeOutput();
    (output.principleDraft as unknown as Record<string, unknown>).title = '';
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('principleDraft.title'))).toBe(true);
  });

  it('rejects missing sourceTrace.philosopherArtifactId', async () => {
    const output = makeScribeOutput();
    (output.sourceTrace as unknown as Record<string, unknown>).philosopherArtifactId = '';
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('sourceTrace.philosopherArtifactId'))).toBe(true);
  });

  it('rejects applicability with non-string elements', async () => {
    const output = makeScribeOutput();
    (output.principleDraft as unknown as Record<string, unknown>).applicability = [1, 2];
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('applicability must be an array of strings'))).toBe(true);
  });

  it('rejects antiPatterns with non-string elements', async () => {
    const output = makeScribeOutput();
    (output.principleDraft as unknown as Record<string, unknown>).antiPatterns = [true];
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('antiPatterns must be an array of strings'))).toBe(true);
  });

  it('rejects risks with non-string elements', async () => {
    const output = makeScribeOutput();
    (output as unknown as Record<string, unknown>).risks = [42];
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('risks must be an array of strings'))).toBe(true);
  });

  it('rejects mismatched sourcePhilosopherArtifactId when expected is provided', async () => {
    const output = makeScribeOutput();
    (output as unknown as Record<string, unknown>).sourcePhilosopherArtifactId = 'wrong-artifact-id';
    const result = await validator.validate(output, SCRIBE_TASK_ID, 'pi-art-philosopher-001-run-001');
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('sourcePhilosopherArtifactId mismatch'))).toBe(true);
  });

  it('rejects mismatched sourceTrace.philosopherArtifactId when expected is provided', async () => {
    const output = makeScribeOutput();
    (output.sourceTrace as unknown as Record<string, unknown>).philosopherArtifactId = 'wrong-artifact-id';
    const result = await validator.validate(output, SCRIBE_TASK_ID, 'pi-art-philosopher-001-run-001');
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('sourceTrace.philosopherArtifactId mismatch'))).toBe(true);
  });

  it('accepts valid output with matching expectedSourcePhilosopherArtifactId', async () => {
    const output = makeScribeOutput();
    const result = await validator.validate(output, SCRIBE_TASK_ID, 'pi-art-philosopher-001-run-001');
    expect(result.valid).toBe(true);
  });

  // ── ERR-013: prototype-inherited required fields must be rejected ────────

  it('rejects prototype-inherited taskId (e.g. toString) — ERR-013', async () => {
    const proto = { taskId: 'inherited-task-id' };
    const output = Object.create(proto) as Record<string, unknown>;
    output.sourcePhilosopherArtifactId = 'pi-art-philosopher-001-run-001';
    output.principleDraft = {
      title: 't', statement: 's', rationale: 'r',
      applicability: [], antiPatterns: [], confidence: 0.9,
    };
    output.sourceTrace = { philosopherArtifactId: 'pi-art-philosopher-001-run-001' };
    output.risks = [];
    output.generatedAt = new Date().toISOString();
    // taskId is only on prototype, not own property — must fail
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('taskId'))).toBe(true);
  });

  it('rejects prototype-inherited sourcePhilosopherArtifactId — ERR-013', async () => {
    const output = makeScribeOutput();
    // Delete own property, put on prototype
    const obj = output as unknown as Record<string, unknown>;
    const originalValue = obj.sourcePhilosopherArtifactId;
    delete obj.sourcePhilosopherArtifactId;
    Object.setPrototypeOf(obj, { sourcePhilosopherArtifactId: originalValue });
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('sourcePhilosopherArtifactId'))).toBe(true);
  });

  it('rejects prototype-inherited sourceTrace.philosopherArtifactId — ERR-013', async () => {
    const output = makeScribeOutput();
    const st = output.sourceTrace as unknown as Record<string, unknown>;
    const originalValue = st.philosopherArtifactId;
    delete st.philosopherArtifactId;
    Object.setPrototypeOf(st, { philosopherArtifactId: originalValue });
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('sourceTrace.philosopherArtifactId'))).toBe(true);
  });

  // ── dreamerArtifactId validation ────────────────────────────────────────

  it('accepts valid dreamerArtifactId when present', async () => {
    const output = makeScribeOutput();
    (output.sourceTrace as unknown as Record<string, unknown>).dreamerArtifactId = 'pi-art-dreamer-001';
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(true);
  });

  it('rejects malformed dreamerArtifactId (non-string) — ERR-001', async () => {
    const output = makeScribeOutput();
    (output.sourceTrace as unknown as Record<string, unknown>).dreamerArtifactId = 42;
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('dreamerArtifactId'))).toBe(true);
  });

  it('rejects empty dreamerArtifactId — ERR-001', async () => {
    const output = makeScribeOutput();
    (output.sourceTrace as unknown as Record<string, unknown>).dreamerArtifactId = '';
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('dreamerArtifactId'))).toBe(true);
  });

  it('accepts output without dreamerArtifactId (optional)', async () => {
    const output = makeScribeOutput();
    // makeScribeOutput() doesn't include dreamerArtifactId by default
    const result = await validator.validate(output, SCRIBE_TASK_ID);
    expect(result.valid).toBe(true);
  });
});

// ── PRI-838: formation evidence reaches the scribe prompt (the DC-1 seam) ───
//
// The unit tests cover the resolver and the prompt builder separately; this
// block covers the WIRING between them — the actual defect PRI-838 fixes. If
// ScribeRunner stopped threading formationContext from buildContext into
// invokeRuntime, these are the tests that would fail.

describe('PRI-838: ScribeRunner resolves formation evidence into the prompt', () => {
  const DREAMER_TASK_ID = 'dreamer-838';
  const DIAG_TASK_ID = 'diag-router-838';
  const DREAMER_ART_ID = 'pi-art-dreamer-838';
  const DIAG_ART_ID = 'pi-art-diag-838';
  const PHILOSOPHER_ART_ID = 'pi-art-philosopher-001-run-001';

  function makeArtifact(params: {
    artifactId: string;
    sourceTaskId: string;
    content: unknown;
  }): PIArtifactRecord {
    return {
      artifactId: params.artifactId,
      artifactKind: 'principle',
      sourceTaskId: params.sourceTaskId,
      lineageArtifactIds: [],
      validationStatus: 'pending',
      contentJson: JSON.stringify(params.content),
      createdAt: '2026-09-18T00:00:00.000Z',
      updatedAt: '2026-09-18T00:00:00.000Z',
    };
  }

  const philosopherContent = {
    taskId: PHILOSOPHER_TASK_ID,
    sourceDreamerArtifactId: DREAMER_ART_ID,
    thesis: 'prefer reading contracts over guessing them',
    principleCandidate: { title: 'Contract First', rationale: 'R', scope: 'S', confidence: 0.9 },
    risks: [],
    generatedAt: '2026-09-18T00:00:00.000Z',
  };

  const dreamerContent = {
    valid: true,
    taskId: DREAMER_TASK_ID,
    candidates: [
      { candidateIndex: 0, badDecision: 'guessed the contract from examples', betterDecision: 'read the contract', rationale: 'guessing drifts', confidence: 0.4, riskLevel: 'high', strategicPerspective: 'defensive' },
      { candidateIndex: 1, badDecision: 'skipped the contract file', betterDecision: 'read it before acting', rationale: 'silent drift', confidence: 0.9, riskLevel: 'low', strategicPerspective: 'evidence-first' },
    ],
    sourcePainId: 'pain-838',
    contextRefs: ['pi-art-pain-838'],
    generatedAt: '2026-09-18T00:00:00.000Z',
  };

  const diagnosisContent = {
    valid: true,
    diagnosisId: 'diag-838',
    summary: 'contract guessed',
    rootCause: 'Assumption: the contract was inferred from example files',
    violatedPrinciples: [{ principleId: 'T-03', title: 'Evidence first', rationale: 'read, do not guess' }],
    evidence: [{ sourceRef: 'trajectory://s-838/t-4', note: 'wrote config without reading the contract' }],
    recommendations: [{ kind: 'principle', description: 'read the authoritative contract first' }],
    confidence: 0.8,
  };

  async function runScribe(params: {
    withDreamer?: boolean;
    withDiagnosis?: boolean;
    dreamerArtifactId?: string;
    /** `false` → the dreamer task has NO diagnostic dependency (legitimately absent diagnosis). */
    withDiagnosticStage?: boolean;
  }) {
    const artifactStore = new MemoryPIArtifactStore();
    await artifactStore.upsertArtifact(makeArtifact({
      artifactId: PHILOSOPHER_ART_ID,
      sourceTaskId: PHILOSOPHER_TASK_ID,
      content: params.dreamerArtifactId === undefined
        ? philosopherContent
        : { ...philosopherContent, sourceDreamerArtifactId: params.dreamerArtifactId },
    }));

    if (params.withDreamer !== false) {
      await artifactStore.upsertArtifact(makeArtifact({
        artifactId: DREAMER_ART_ID,
        sourceTaskId: DREAMER_TASK_ID,
        content: dreamerContent,
      }));
    }
    if (params.withDiagnosis !== false) {
      await artifactStore.upsertArtifact(makeArtifact({
        artifactId: DIAG_ART_ID,
        sourceTaskId: DIAG_TASK_ID,
        content: diagnosisContent,
      }));
    }

    const withDiagnosticStage = params.withDiagnosticStage !== false;
    const scribeTask = makeScribeTask();
    const philosopherTask = makePhilosopherTask();
    const dreamerTask: TaskRecord = {
      taskId: DREAMER_TASK_ID,
      taskKind: 'dreamer',
      status: 'succeeded',
      attemptCount: 1,
      maxAttempts: 3,
      resultRef: 'dreamer://run-838',
      createdAt: '2026-09-18T00:00:00.000Z',
      updatedAt: '2026-09-18T00:00:00.000Z',
      diagnosticJson: createPITaskDiagnosticJson({
        dependencyTaskIds: withDiagnosticStage ? [DIAG_TASK_ID] : [],
        channel: 'prompt',
        timeoutMs: 300_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [{ artifactType: 'principle', ref: DREAMER_ART_ID }],
      }),
    };
    const diagTask: TaskRecord = {
      taskId: DIAG_TASK_ID,
      taskKind: 'diag_router',
      status: 'succeeded',
      attemptCount: 1,
      maxAttempts: 3,
      resultRef: 'diag-router://run-838',
      createdAt: '2026-09-18T00:00:00.000Z',
      updatedAt: '2026-09-18T00:00:00.000Z',
      diagnosticJson: createPITaskDiagnosticJson({
        dependencyTaskIds: [],
        channel: 'prompt',
        timeoutMs: 300_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [{ artifactType: 'principle', ref: DIAG_ART_ID }],
      }),
    };

    const stateManager = fenced({
      acquireLease: vi.fn().mockResolvedValue(scribeTask),
      getTask: vi.fn().mockImplementation((id: string) => {
        if (id === SCRIBE_TASK_ID) return Promise.resolve(scribeTask);
        if (id === PHILOSOPHER_TASK_ID) return Promise.resolve(philosopherTask);
        if (id === DREAMER_TASK_ID) return Promise.resolve(dreamerTask);
        if (id === DIAG_TASK_ID) return Promise.resolve(withDiagnosticStage ? diagTask : null);
        return Promise.resolve(null);
      }),
      getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-scribe-001', taskId: SCRIBE_TASK_ID, runtimeKind: 'scribe', startedAt: '2026-09-18T00:00:00.000Z' }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
        runs: [{ runId: 'run-scribe-001', taskId: SCRIBE_TASK_ID, runtimeKind: 'scribe', startedAt: '2026-09-18T00:00:00.000Z' }],
        degradedRuns: [],
      }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });

    const runHandle: RunHandle = { runId: 'run-scribe-001', runtimeKind: 'test-double', startedAt: '2026-09-18T00:00:00.000Z' };
    const succeededStatus: RunStatus = { status: 'succeeded', runId: 'run-scribe-001' };

    let capturedInput: { inputPayload?: unknown; systemPrompt?: unknown } | undefined;
    const runtimeAdapter = {
      startRun: vi.fn().mockImplementation((input: { inputPayload?: unknown; systemPrompt?: unknown }) => {
        capturedInput = input;
        return Promise.resolve(runHandle);
      }),
      pollRun: vi.fn().mockResolvedValue(succeededStatus),
      fetchOutput: vi.fn().mockResolvedValue({ payload: makeScribeOutput() }),
      cancelRun: vi.fn().mockResolvedValue(undefined),
    } as unknown as PDRuntimeAdapter;

    const emitTelemetry = vi.fn();
    installPIArtifactCommitMock(stateManager, artifactStore);
    const deps: ScribeRunnerDeps = {
      stateManager,
      runtimeAdapter,
      eventEmitter: { emitTelemetry },
      validator: new DefaultScribeValidator(),
      artifactStore,
    };

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    return { result, capturedInput, emitTelemetry, startRun: runtimeAdapter.startRun, artifactStore };
  }

  it('Case 1: dreamer + diagnosis both resolvable → payload carries the full formation context', async () => {
    const { result, capturedInput } = await runScribe({});

    expect(result.status).toBe('succeeded');
    const payload = JSON.parse(String(capturedInput?.inputPayload)) as {
      formationContext?: {
        dreamerProposals: { candidateIndex: number; priorityRank: number }[];
        sourceDiagnosis?: { rootCause: string };
        provenance: { sourcePainId: string | null; lineageArtifactIds: string[] };
      };
    };

    expect(payload.formationContext).toBeDefined();
    // DC-1 fix: the dreamer's alternatives are no longer structurally dropped.
    expect(payload.formationContext?.dreamerProposals).toHaveLength(2);
    expect(payload.formationContext?.dreamerProposals.map((c) => c.candidateIndex)).toEqual([1, 0]);
    expect(payload.formationContext?.sourceDiagnosis?.rootCause).toContain('Assumption:');
    expect(payload.formationContext?.provenance.sourcePainId).toBe('pain-838');

    // The addendum that assigns candidate priority rides the system channel.
    expect(String(capturedInput?.systemPrompt)).toContain('CANDIDATE PRIORITY (must obey)');
  });

  // ── P1-2 (PR #2865 remediation): these three cases used to assert "degrade
  // and succeed". That was the fail-open bug: an upstream stage the topology
  // requires could not be verified, yet the Scribe reached the model with an
  // empty / narrowed authorization ref set. They now fail closed.

  it('Case 2 (P1-2): the diagnostic stage succeeded but its artifact is missing → fail closed (never degraded to "no diagnosis")', async () => {
    const { result, capturedInput, startRun, artifactStore } = await runScribe({ withDiagnosis: false });

    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
    expect(result.failureReason).toContain('source_authorization_unverifiable');
    expect(result.failureReason).toContain('diagnosis_artifact');
    expect(result.failureReason).toContain(`diag_router:${DIAG_TASK_ID}`);
    expect(startRun).not.toHaveBeenCalled();
    expect(capturedInput).toBeUndefined();
    expect(await artifactStore.listBySourceTaskId(SCRIBE_TASK_ID)).toHaveLength(0);
  });

  it('Case 2b (P1-2): dreamer artifact missing → fail closed; the gap stays observable', async () => {
    const { result, capturedInput, emitTelemetry, startRun } = await runScribe({ withDreamer: false, withDiagnosis: false });

    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('source_authorization_unverifiable');
    expect(result.failureReason).toContain('dreamer_artifact');
    expect(startRun).not.toHaveBeenCalled();
    expect(capturedInput).toBeUndefined();

    // rc-9: the gap is observable.
    expect(emitTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: expect.stringContaining('formation_dreamer_artifact_missing'),
        traceId: SCRIBE_TASK_ID,
      }),
    );
  });

  it('Case 3 (P1-2): a philosopher artifact without sourceDreamerArtifactId → the dreamer evidence cannot be located → fail closed', async () => {
    const { result, capturedInput, startRun } = await runScribe({ dreamerArtifactId: '' });

    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('source_authorization_unverifiable');
    expect(result.failureReason).toContain('philosopher_artifact');
    expect(startRun).not.toHaveBeenCalled();
    expect(capturedInput).toBeUndefined();
  });

  it('Case 4 (P1-2 regression): the dreamer has NO diagnostic dependency → the diagnosis is legitimately absent → the run degrades and succeeds', async () => {
    const { result, capturedInput, startRun, artifactStore } = await runScribe({ withDiagnosticStage: false, withDiagnosis: false });

    expect(result.status, result.failureReason).toBe('succeeded');
    expect(startRun).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(capturedInput?.inputPayload)) as {
      formationContext?: { dreamerProposals: unknown[]; sourceDiagnosis?: unknown; truncationNotes: string[] };
    };
    expect(payload.formationContext?.dreamerProposals).toHaveLength(2);
    expect(payload.formationContext?.sourceDiagnosis).toBeUndefined();
    expect(await artifactStore.listBySourceTaskId(SCRIBE_TASK_ID)).toHaveLength(1);
  });

  it('the scribe still echoes the authoritative dreamer lineage id (PRI-816 preserved)', async () => {
    const { result, capturedInput } = await runScribe({});
    expect(result.status).toBe('succeeded');
    const payload = JSON.parse(String(capturedInput?.inputPayload)) as { sourceDreamerArtifactId?: string };
    expect(payload.sourceDreamerArtifactId).toBe(DREAMER_ART_ID);
  });
});

// ── I2 — CHAIN STAMPING (Owner review of PR #1856, P1: fix the production
// chain, not the test) ────────────────────────────────────────────────────────
//
// ScribeRunner resolves the ledger principle id from the scribe → dreamer
// artifact → dreamer task seed (candidateId) → ledger chain and stamps
// `sourcePrincipleId` onto the artifact it writes. Fail-soft: an unresolvable
// chain writes the artifact unstamped and emits `identity_stamp_skipped` —
// the activation boundary then resolves from lineage or refuses. Never a
// guess.

describe('I2: ScribeRunner ledger identity chain stamping', () => {
  // A plausible task spelling must not substitute for the authoritative seed.
  const DREAMER_TASK_ID = 'dreamer-c3330000-0000-4000-8000-000000003333-code_tool_hook';
  const UUID_CANDIDATE = 'c3330000-0000-4000-8000-000000003333';
  const SEED_CANDIDATE = 'seed-candidate-pri492'; // non-UUID: proves the seed path is shape-free
  const DREAMER_ART_ID = 'pi-art-dreamer-stamp';
  const PHILOSOPHER_ART_ID = 'pi-art-philosopher-001-run-001';
  const LEDGER_PID = 'e1110000-0000-4000-8000-000000000111';
  const STAMPED_ARTIFACT_ID = 'pi-art-scribe-001-run-scribe-001';

  function makeStampArtifact(artifactId: string, sourceTaskId: string, content: unknown): PIArtifactRecord {
    return {
      artifactId,
      artifactKind: 'principle',
      sourceTaskId,
      lineageArtifactIds: [],
      validationStatus: 'pending',
      contentJson: JSON.stringify(content),
      createdAt: '2026-09-18T00:00:00.000Z',
      updatedAt: '2026-09-18T00:00:00.000Z',
    };
  }

  async function runStampingScribe(params: {
    seedCandidateId?: string | null; // null → no authoritative candidate binding
    candidateMatches: number;
    withDreamerArtifact?: boolean;
    withDreamerLineage?: boolean; // false → philosopher artifact carries no sourceDreamerArtifactId
    withLedgerDeps?: boolean; // false → legacy caller without ledgerIdentity (no stamping at all)
    ledgerAvailable?: boolean; // PRI-915: false → ledger backing store unreadable
  }) {
    const artifactStore = new MemoryPIArtifactStore();
    const philosopherContent: Record<string, unknown> = {
      taskId: PHILOSOPHER_TASK_ID,
      thesis: 'prefer evidence over guessing',
      principleCandidate: { title: 'Evidence First', rationale: 'R', scope: 'S', confidence: 0.9 },
      risks: [],
      generatedAt: '2026-09-18T00:00:00.000Z',
    };
    if (params.withDreamerLineage !== false) {
      philosopherContent.sourceDreamerArtifactId = DREAMER_ART_ID;
    }
    await artifactStore.upsertArtifact(makeStampArtifact(PHILOSOPHER_ART_ID, PHILOSOPHER_TASK_ID, philosopherContent));

    if (params.withDreamerArtifact !== false) {
      await artifactStore.upsertArtifact(makeStampArtifact(DREAMER_ART_ID, DREAMER_TASK_ID, {
        valid: true,
        taskId: DREAMER_TASK_ID,
        candidates: [],
        contextRefs: [],
        generatedAt: '2026-09-18T00:00:00.000Z',
      }));
    }

    const scribeTask = makeScribeTask();
    const philosopherTask = makePhilosopherTask();
    // The dreamer task seed: the authoritative candidateId carrier (bridge shape).
    const dreamerTask: TaskRecord = {
      taskId: DREAMER_TASK_ID,
      taskKind: 'dreamer',
      status: 'succeeded',
      attemptCount: 1,
      maxAttempts: 3,
      resultRef: 'dreamer://run-stamp',
      createdAt: '2026-09-18T00:00:00.000Z',
      updatedAt: '2026-09-18T00:00:00.000Z',
      diagnosticJson: params.seedCandidateId == null
        ? createPITaskDiagnosticJson({
            dependencyTaskIds: [],
            channel: 'prompt',
            timeoutMs: 300_000,
            inputArtifactRefs: [],
            outputArtifactRefs: [],
          })
        : JSON.stringify({
          // Real bridge seed shape: the FULL pi_metadata envelope (the Scribe's
          // upstream verification reads it — PR #2872 F4) plus the top-level
          // candidateId the identity chain reads.
          pi_metadata: {
            correlationId: params.seedCandidateId,
            dependencyTaskIds: [],
            channel: 'prompt',
            timeoutMs: 300_000,
            inputArtifactRefs: [],
            outputArtifactRefs: [],
            rejectionCount: 0,
          },
          candidateId: params.seedCandidateId,
        }),
    };

    const stateManager = fenced({
      acquireLease: vi.fn().mockResolvedValue(scribeTask),
      getTask: vi.fn().mockImplementation((id: string) => {
        if (id === SCRIBE_TASK_ID) return Promise.resolve(scribeTask);
        if (id === PHILOSOPHER_TASK_ID) return Promise.resolve(philosopherTask);
        if (id === DREAMER_TASK_ID) return Promise.resolve(dreamerTask);
        return Promise.resolve(null);
      }),
      getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-scribe-001', taskId: SCRIBE_TASK_ID, runtimeKind: 'scribe', startedAt: '2026-09-18T00:00:00.000Z' }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
        runs: [{ runId: 'run-scribe-001', taskId: SCRIBE_TASK_ID, runtimeKind: 'scribe', startedAt: '2026-09-18T00:00:00.000Z' }],
        degradedRuns: [],
      }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });

    const runHandle: RunHandle = { runId: 'run-scribe-001', runtimeKind: 'test-double', startedAt: '2026-09-18T00:00:00.000Z' };
    const succeededStatus: RunStatus = { status: 'succeeded', runId: 'run-scribe-001' };

    const runtimeAdapter = {
      startRun: vi.fn().mockResolvedValue(runHandle),
      pollRun: vi.fn().mockResolvedValue(succeededStatus),
      fetchOutput: vi.fn().mockResolvedValue({ payload: makeScribeOutput() }),
      cancelRun: vi.fn().mockResolvedValue(undefined),
    } as unknown as PDRuntimeAdapter;

    const emitTelemetry = vi.fn();
    installPIArtifactCommitMock(stateManager, artifactStore);
    const deps: ScribeRunnerDeps = {
      stateManager,
      runtimeAdapter,
      eventEmitter: { emitTelemetry },
      validator: new DefaultScribeValidator(),
      artifactStore,
      ...(params.withLedgerDeps === false
        ? {}
        : {
            ledgerIdentity: {
              isAvailable: () => params.ledgerAvailable ?? true,
              readPrincipleVersion: (id: string) => id === LEDGER_PID ? 7 : undefined,
              listForCandidate: (candidateId: string) => {
                const wanted = params.seedCandidateId ?? UUID_CANDIDATE;
                return candidateId === wanted
                  ? Array.from({ length: params.candidateMatches }, () => ({ id: LEDGER_PID }))
                  : [];
              },
            },
          }),
    };

    const runner = new ScribeRunner(deps, {
      owner: 'test',
      runtimeKind: 'scribe',
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });

    const result = await runner.run(SCRIBE_TASK_ID);
    const stampedArtifact = await artifactStore.getArtifactById(STAMPED_ARTIFACT_ID);
    return { result, stampedArtifact, emitTelemetry };
  }

  function stampEvents(emitTelemetry: { mock: { calls: unknown[][] } }, eventType: string): Record<string, unknown>[] {
    return emitTelemetry.mock.calls
      .map((call) => call[0] as { eventType?: string; payload?: Record<string, unknown> })
      .filter((event) => event.eventType === `scribe_${eventType}`)
      .map((event) => event.payload ?? {});
  }

  it('R5-11 stamps sourcePrincipleId from the authoritative dreamer task seed (candidateId)', async () => {
    const { result, stampedArtifact } = await runStampingScribe({ seedCandidateId: SEED_CANDIDATE, candidateMatches: 1 });

    expect(result.status).toBe('succeeded');
    expect(stampedArtifact?.sourcePrincipleId).toBe(LEDGER_PID);
    expect(JSON.parse(stampedArtifact?.contentJson ?? '{}')).toMatchObject({ principleVersion: 7 });
  });

  it('leaves the artifact unstamped when the seed has no candidateId even if its ID spelling matches a ledger principle', async () => {
    const { result, stampedArtifact, emitTelemetry } = await runStampingScribe({
      seedCandidateId: null, candidateMatches: 1,
    });

    expect(result.status).toBe('succeeded');
    expect(stampedArtifact).not.toBeNull();
    expect(stampedArtifact?.sourcePrincipleId).toBeUndefined();
    expect(stampEvents(emitTelemetry, 'identity_stamp_skipped')).toHaveLength(1);
  });

  // P1-2 (PR #2865 remediation): a missing dreamer upstream no longer
  // reaches the stamping step at all — the Scribe fails closed before any
  // model input is built, so there is nothing to stamp and nothing written.

  it('P1-2: the dreamer artifact missing → fail closed; nothing is written and no stamp event is emitted', async () => {
    const { result, stampedArtifact, emitTelemetry } = await runStampingScribe({
      seedCandidateId: SEED_CANDIDATE,
      candidateMatches: 1,
      withDreamerArtifact: false,
    });

    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('source_authorization_unverifiable');
    expect(result.failureReason).toContain('dreamer_artifact');
    expect(stampedArtifact).toBeNull();
    expect(stampEvents(emitTelemetry, 'identity_stamp_skipped')).toHaveLength(0);
    expect(stampEvents(emitTelemetry, 'identity_stamp_failed')).toHaveLength(0);
  });

  it('writes the artifact unstamped + identity_stamp_skipped when the lineage has 0 ledger matches', async () => {
    const { result, stampedArtifact, emitTelemetry } = await runStampingScribe({ seedCandidateId: SEED_CANDIDATE, candidateMatches: 0 });

    expect(result.status).toBe('succeeded');
    expect(stampedArtifact?.sourcePrincipleId).toBeUndefined();
    expect(stampEvents(emitTelemetry, 'identity_stamp_skipped')).toHaveLength(1);
  });

  // PRI-915: an unreadable ledger collapses listForCandidate to `[]` — the
  // skip event must say "cannot read", not the generic unresolved-chain copy.
  it('reports ledger_unavailable in the skip reason when the ledger is unreadable', async () => {
    const { result, stampedArtifact, emitTelemetry } = await runStampingScribe({
      seedCandidateId: SEED_CANDIDATE,
      candidateMatches: 1,
      ledgerAvailable: false,
    });

    expect(result.status).toBe('succeeded');
    expect(stampedArtifact?.sourcePrincipleId).toBeUndefined();
    const skipped = stampEvents(emitTelemetry, 'identity_stamp_skipped');
    expect(skipped).toHaveLength(1);
    expect(String(skipped[0]?.reason)).toContain('ledger_unavailable');
    expect(String(skipped[0]?.reason)).not.toContain('0/>1 ledger matches');
  });

  it('writes the artifact unstamped + identity_stamp_skipped when the candidate is ambiguous (>1 matches)', async () => {
    const { result, stampedArtifact, emitTelemetry } = await runStampingScribe({ seedCandidateId: SEED_CANDIDATE, candidateMatches: 2 });

    expect(result.status).toBe('succeeded');
    expect(stampedArtifact?.sourcePrincipleId).toBeUndefined();
    expect(stampEvents(emitTelemetry, 'identity_stamp_skipped')).toHaveLength(1);
  });

  it('P1-2: a philosopher artifact with no dreamer lineage at all → fail closed; nothing is written', async () => {
    const { result, stampedArtifact, emitTelemetry } = await runStampingScribe({
      seedCandidateId: SEED_CANDIDATE,
      candidateMatches: 1,
      withDreamerLineage: false,
    });

    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('source_authorization_unverifiable');
    expect(result.failureReason).toContain('philosopher_artifact');
    expect(stampedArtifact).toBeNull();
    expect(stampEvents(emitTelemetry, 'identity_stamp_skipped')).toHaveLength(0);
  });

  it('legacy callers without ledgerIdentity deps never stamp and emit no stamp events', async () => {
    const { result, stampedArtifact, emitTelemetry } = await runStampingScribe({
      seedCandidateId: SEED_CANDIDATE,
      candidateMatches: 1,
      withLedgerDeps: false,
    });

    expect(result.status).toBe('succeeded');
    expect(stampedArtifact?.sourcePrincipleId).toBeUndefined();
    expect(stampEvents(emitTelemetry, 'identity_stamp_skipped')).toHaveLength(0);
    expect(stampEvents(emitTelemetry, 'identity_stamp_failed')).toHaveLength(0);
  });

  it('task_succeeded event carries sourcePrincipleId when the chain resolves', async () => {
    const { result, emitTelemetry } = await runStampingScribe({ seedCandidateId: SEED_CANDIDATE, candidateMatches: 1 });

    expect(result.status).toBe('succeeded');
    const succeeded = stampEvents(emitTelemetry, 'task_succeeded');
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0]?.sourcePrincipleId).toBe(LEDGER_PID);
  });
});
