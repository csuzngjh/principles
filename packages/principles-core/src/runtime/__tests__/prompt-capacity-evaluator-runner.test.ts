/**
 * pipeline-prompt-capacity task 1.2 (red regression): an evaluator prompt above
 * the runaway ceiling (200,000) is a structured PERMANENT failure after exactly
 * one attempt, with zero model calls and the details persisted in the task
 * diagnostic (output_failure_details).
 *
 * On origin/main the cap is 50,000 and the error is a plain RangeError that the
 * base runner classifies as execution_failed (details lost).
 *
 * Harness: mock deps copied from evaluator-runner-vslice.test.ts.
 *
 * Validates: Requirements 1.4, 1.5, 7.4.
 */
import { describe, it, expect, vi } from 'vitest';
import { EvaluatorRunner } from '../internalization/evaluator-runner.js';
import type { EvaluatorRunnerDeps } from '../internalization/evaluator-runner.js';
import { EvaluatorPromptBuilder } from '../internalization/evaluator-prompt-builder.js';
import type { PIArtifactRecord } from '../internalization/pi-artifact.js';
import { MemoryPIArtifactStore } from '../internalization/pi-artifact-store.js';
import type { PDRuntimeAdapter, RunHandle, RunStatus } from '../runtime-protocol.js';
import { DefaultEvaluatorValidator } from '../internalization/evaluator-output.js';
import { createPITaskDiagnosticJson } from '../internalization/pitask-metadata.js';
import type { TaskRecord } from '../task-status.js';
import { fencedStateManager as fenced } from './fixtures/fenced-state-manager.js';
import { resolveEffectivePromptCap } from '../adapter/context-budget.js';

const ARTIFICER_TASK_ID = 'artificer-001';
const SCRIBE_TASK_ID = 'scribe-001';
const EVALUATOR_TASK_ID = 'evaluator-001';

function baseTask(overrides: Partial<TaskRecord> & Pick<TaskRecord, 'taskId' | 'taskKind'>): TaskRecord {
  return {
    status: 'succeeded',
    attemptCount: 1,
    maxAttempts: 3,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

const evaluatorTask = baseTask({
  taskId: EVALUATOR_TASK_ID,
  taskKind: 'evaluator',
  status: 'pending',
  attemptCount: 0,
  diagnosticJson: createPITaskDiagnosticJson({
    dependencyTaskIds: [ARTIFICER_TASK_ID],
    channel: 'prompt',
    timeoutMs: 300_000,
    inputArtifactRefs: [{ artifactType: 'principle', ref: 'pi-art-artificer-001-run-001' }],
    outputArtifactRefs: [],
  }),
});
const artificerTask = baseTask({
  taskId: ARTIFICER_TASK_ID,
  taskKind: 'artificer',
  resultRef: 'artificer://run-001',
  diagnosticJson: createPITaskDiagnosticJson({
    dependencyTaskIds: [],
    channel: 'prompt',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [{ artifactType: 'principle', ref: 'pi-art-artificer-001-run-001' }],
  }),
});
const scribeTask = baseTask({
  taskId: SCRIBE_TASK_ID,
  taskKind: 'scribe',
  resultRef: 'scribe://run-001',
  diagnosticJson: createPITaskDiagnosticJson({
    dependencyTaskIds: [],
    channel: 'prompt',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [{ artifactType: 'principle', ref: 'pi-art-scribe-001' }],
  }),
});

const scribeArtifact: PIArtifactRecord = {
  artifactId: 'pi-art-scribe-001',
  artifactKind: 'principle',
  sourceTaskId: SCRIBE_TASK_ID,
  lineageArtifactIds: [],
  validationStatus: 'pending',
  contentJson: JSON.stringify({
    principleDraft: {
      title: 'Always validate async input',
      statement: 'Every async function must validate its input before processing.',
    },
    generatedAt: new Date().toISOString(),
  }),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

/** `summary` length drives the assembled prompt length past the ceiling. */
function artificerArtifact(summaryChars: number): PIArtifactRecord {
  return {
    artifactId: 'pi-art-artificer-001-run-001',
    artifactKind: 'principle',
    sourceTaskId: ARTIFICER_TASK_ID,
    lineageArtifactIds: [],
    validationStatus: 'pending',
    contentJson: JSON.stringify({
      taskId: ARTIFICER_TASK_ID,
      sourceScribeArtifactId: 'pi-art-scribe-001',
      implementationPlan: {
        summary: 's'.repeat(summaryChars),
        targetSurface: 'src/async-ops/*.ts',
        changes: ['Add try-catch to asyncOp1'],
        tests: ['Unit test for asyncOp1 error handling'],
        rolloutNotes: ['Deploy behind feature flag'],
        confidence: 0.85,
      },
      sourceTrace: { scribeArtifactId: 'pi-art-scribe-001' },
      risks: [],
      generatedAt: new Date().toISOString(),
    }),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

async function createDeps(summaryChars: number) {
  const store = new MemoryPIArtifactStore();
  await store.upsertArtifact(artificerArtifact(summaryChars));
  await store.upsertArtifact(scribeArtifact);
  const stateManager = fenced({
    // The real LeaseManager increments attempt_count on lease (lease-manager.ts: epochAttemptCount).
    acquireLease: vi.fn().mockResolvedValue({ ...evaluatorTask, status: 'leased', attemptCount: 1 }),
    getTask: vi.fn().mockImplementation((id: string) => {
      if (id === EVALUATOR_TASK_ID) return Promise.resolve(evaluatorTask);
      if (id === ARTIFICER_TASK_ID) return Promise.resolve(artificerTask);
      if (id === SCRIBE_TASK_ID) return Promise.resolve(scribeTask);
      return Promise.resolve(null);
    }),
    getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-evaluator-001', taskId: EVALUATOR_TASK_ID, runtimeKind: 'evaluator', startedAt: new Date().toISOString() }]),
    getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
      runs: [{ runId: 'run-evaluator-001', taskId: EVALUATOR_TASK_ID, runtimeKind: 'evaluator', startedAt: new Date().toISOString() }],
      degradedRuns: [],
    }),
    updateRunOutput: vi.fn().mockResolvedValue(undefined),
    updateTask: vi.fn().mockResolvedValue(undefined),
    markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
    updateTaskDiagnosticJson: vi.fn().mockResolvedValue(undefined),
    markTaskFailed: vi.fn().mockResolvedValue(undefined),
    markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
    // Permissive on purpose: a retryable classification would consume it.
    getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => true }),
  });
  const runHandle: RunHandle = { runId: 'run-evaluator-001', runtimeKind: 'test-double', startedAt: new Date().toISOString() };
  const succeededStatus: RunStatus = { status: 'succeeded', runId: 'run-evaluator-001' };
  const startRun = vi.fn().mockResolvedValue(runHandle);
  const runtimeAdapter = {
    startRun,
    pollRun: vi.fn().mockResolvedValue(succeededStatus),
    fetchOutput: vi.fn().mockResolvedValue({ payload: {} }),
    cancelRun: vi.fn().mockResolvedValue(undefined),
  } as unknown as PDRuntimeAdapter;
  const deps: EvaluatorRunnerDeps = {
    stateManager,
    runtimeAdapter,
    eventEmitter: { emitTelemetry: vi.fn() },
    validator: new DefaultEvaluatorValidator(),
    artifactStore: store,
  };
  return { deps, startRun, stateManager: stateManager as unknown as Record<'markTaskFailed' | 'markTaskRetryWait' | 'updateTask', ReturnType<typeof vi.fn>> };
}

function sentPayload(startRun: ReturnType<typeof vi.fn>): string {
  const request = startRun.mock.calls.at(0)?.at(0) as { inputPayload: string } | undefined;
  if (request === undefined) throw new Error('startRun was not called');
  return request.inputPayload;
}

/** Prompt length minus the summary payload, measured by sending a small artifact to the model. */
async function measureOverhead(): Promise<number> {
  const { deps, startRun } = await createDeps(1_000);
  const runner = new EvaluatorRunner(deps, { owner: 'test', runtimeKind: 'evaluator', pollIntervalMs: 10, timeoutMs: 1000 });
  await runner.run(EVALUATOR_TASK_ID);
  return sentPayload(startRun).length - 1_000;
}

describe('EvaluatorRunner above the runaway ceiling (pipeline-prompt-capacity)', () => {
  it('fails once, terminally, as input_invalid with persisted prompt_too_large details and no model call', async () => {
    const { deps, startRun, stateManager } = await createDeps(250_000);
    const runner = new EvaluatorRunner(deps, { owner: 'test', runtimeKind: 'evaluator', pollIntervalMs: 10, timeoutMs: 1000 });

    const result = await runner.run(EVALUATOR_TASK_ID);

    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
    expect(result.attemptCount).toBe(1);
    // failureReason is the error message; the structured reason (prompt_too_large) is asserted on persisted details below.
    expect(result.failureReason).toContain('prompt input exceeds 200000 characters');

    // exactly one terminal write, no retry path
    expect(stateManager.markTaskFailed).toHaveBeenCalledTimes(1);
    expect(stateManager.markTaskFailed).toHaveBeenCalledWith(
      EVALUATOR_TASK_ID,
      'input_invalid',
      expect.anything(),
      expect.objectContaining({ taskId: EVALUATOR_TASK_ID, owner: 'test' }),
      'run-evaluator-001',
    );
    expect(stateManager.markTaskRetryWait).not.toHaveBeenCalled();

    // zero model calls
    expect(startRun).not.toHaveBeenCalled();

    // structured details persisted where the operator reads them
    const patches = stateManager.updateTask.mock.calls.map((call) => call[1] as { diagnosticJson?: string });
    const diagnostics = patches
      .map((patch) => patch.diagnosticJson)
      .filter((json): json is string => typeof json === 'string')
      .map((json) => JSON.parse(json) as { output_failure_details?: Record<string, unknown> });
    const details = diagnostics.map((d) => d.output_failure_details).find((d) => d !== undefined);
    expect(details).toBeDefined();
    expect(details?.errorCategory).toBe('input_invalid');
    expect(details?.finalFailureReason).toBe('prompt_too_large');
    expect(details?.limitChars).toBe(200_000);
    expect(details?.capSource).toBe('runaway_ceiling');
    expect(typeof details?.actualChars).toBe('number');
    expect(details?.actualChars as number).toBeGreaterThan(200_000);
    // actualChars is the real serialized length: prompt overhead (measured from a control run) + the 250,000 summary chars.
    expect(details?.actualChars).toBe(await measureOverhead() + 250_000);
    expect(String(details?.nextAction).length).toBeGreaterThan(0);
  });

  it('a ~190,000 character prompt (just below the ceiling) reaches the model exactly once; the retry policy used here would retry', async () => {
    const { deps, startRun, stateManager } = await createDeps(190_000);
    const runner = new EvaluatorRunner(deps, { owner: 'test', runtimeKind: 'evaluator', pollIntervalMs: 10, timeoutMs: 1000 });

    await runner.run(EVALUATOR_TASK_ID);

    expect(startRun).toHaveBeenCalledTimes(1);
    expect(sentPayload(startRun).length).toBeLessThanOrEqual(200_000);
    // the harness retry policy is permissive, so the one-attempt result above is not an artifact of max_attempts
    expect(deps.stateManager.getRetryPolicy().shouldRetry(evaluatorTask)).toBe(true);
    expect(stateManager.markTaskFailed).not.toHaveBeenCalledWith(EVALUATOR_TASK_ID, 'input_invalid', expect.anything(), expect.anything(), expect.anything());
  });

  it('contrast: a plain Error from prompt assembly is retried (retry_wait), so permanence comes from input_invalid', async () => {
    const spy = vi.spyOn(EvaluatorPromptBuilder.prototype, 'buildPrompt').mockImplementation(() => {
      throw new Error('boom');
    });
    try {
      const { deps, startRun, stateManager } = await createDeps(1_000);
      const runner = new EvaluatorRunner(deps, { owner: 'test', runtimeKind: 'evaluator', pollIntervalMs: 10, timeoutMs: 1000 });

      const result = await runner.run(EVALUATOR_TASK_ID);

      expect(result.errorCategory).not.toBe('input_invalid');
      expect(stateManager.markTaskRetryWait).toHaveBeenCalledTimes(1);
      expect(stateManager.markTaskFailed).not.toHaveBeenCalled();
      expect(startRun).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('harness control: a small artifact reaches the model (green on origin/main; proves the red cases fail for size, not harness)', async () => {
    const { deps, startRun } = await createDeps(1_000);
    const runner = new EvaluatorRunner(deps, { owner: 'test', runtimeKind: 'evaluator', pollIntervalMs: 10, timeoutMs: 1000 });

    await runner.run(EVALUATOR_TASK_ID);

    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it('a 60,000 character artifact (above the old 50k cap, below the ceiling) reaches the model', async () => {
    const { deps, startRun } = await createDeps(60_000);
    const runner = new EvaluatorRunner(deps, { owner: 'test', runtimeKind: 'evaluator', pollIntervalMs: 10, timeoutMs: 1000 });

    await runner.run(EVALUATOR_TASK_ID);

    expect(startRun).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// task 6.1: Prompt_Size_Event (Requirements 5.1–5.4)
// ─────────────────────────────────────────────────────────────────────────────

type SizeDeps = Awaited<ReturnType<typeof createDeps>>;
interface EmittedEvent { eventType: string; traceId: string; payload: Record<string, unknown> }

function makeRunner(deps: EvaluatorRunnerDeps): EvaluatorRunner {
  return new EvaluatorRunner(deps, { owner: 'test', runtimeKind: 'evaluator', pollIntervalMs: 10, timeoutMs: 1000 });
}

/** `getModelInfo` is optional on the adapter; attach it only when the case needs it. */
function withModelInfo(h: SizeDeps, info: unknown): void {
  (h.deps.runtimeAdapter as unknown as { getModelInfo: () => unknown }).getModelInfo = () => info;
}

function sizeEvents(h: SizeDeps): EmittedEvent[] {
  const emit = h.deps.eventEmitter.emitTelemetry as unknown as ReturnType<typeof vi.fn>;
  return emit.mock.calls.map((call) => call[0] as EmittedEvent).filter((e) => e.eventType === 'evaluator_prompt_size');
}

function sizeEventCallOrder(h: SizeDeps): number[] {
  const emit = h.deps.eventEmitter.emitTelemetry as unknown as ReturnType<typeof vi.fn>;
  return emit.mock.calls
    .map((call, i) => ((call[0] as EmittedEvent).eventType === 'evaluator_prompt_size' ? (emit.mock.invocationCallOrder[i] ?? -1) : -1))
    .filter((order) => order >= 0);
}

async function runWith(summaryChars: number, info: unknown): Promise<SizeDeps> {
  const h = await createDeps(summaryChars);
  if (info !== undefined) withModelInfo(h, info);
  await makeRunner(h.deps).run(EVALUATOR_TASK_ID);
  return h;
}

describe('EvaluatorRunner Prompt_Size_Event (pipeline-prompt-capacity task 6.1)', () => {
  it('1,000,000-token window: capSource runaway_ceiling, ratio = promptChars / 200000', async () => {
    const h = await runWith(60_000, { provider: 'zai', model: 'glm-5.3-flash', contextWindowTokens: 1_000_000, maxOutputTokens: 16_384 });
    const events = sizeEvents(h);
    expect(events).toHaveLength(1);
    const [event] = events;
    const promptChars = sentPayload(h.startRun).length;
    expect(event?.traceId).toBe(EVALUATOR_TASK_ID);
    expect(event?.payload).toEqual({
      promptChars,
      effectiveCapChars: 200_000,
      capSource: 'runaway_ceiling',
      contextWindowTokens: 1_000_000,
      ratio: promptChars / 200_000,
      nearLimit: false,
    });
  });

  it('32,000-token window / 8,000 output: capSource model_window with the resolved cap', async () => {
    const h = await runWith(5_000, { provider: 'p', model: 'm', contextWindowTokens: 32_000, maxOutputTokens: 8_000 });
    const [event] = sizeEvents(h);
    const request = h.startRun.mock.calls.at(0)?.at(0) as { inputPayload: string; systemPrompt: string };
    const expected = resolveEffectivePromptCap({ provider: 'p', model: 'm', contextWindowTokens: 32_000, maxOutputTokens: 8_000 }, request.systemPrompt);
    expect(expected.capSource).toBe('model_window');
    expect(event?.payload.capSource).toBe('model_window');
    expect(event?.payload.effectiveCapChars).toBe(expected.capChars);
    expect(event?.payload.contextWindowTokens).toBe(32_000);
    expect(event?.payload.promptChars).toBe(request.inputPayload.length);
    expect(event?.payload.ratio).toBe(request.inputPayload.length / expected.capChars);
  });

  it.each([
    ['getModelInfo is absent', undefined],
    ['getModelInfo returns no window', { provider: 'p', model: 'm' }],
    ['getModelInfo returns a non-positive window', { provider: 'p', model: 'm', contextWindowTokens: 0 }],
  ])('unknown window (%s): capSource runaway_ceiling, contextWindowTokens null', async (_name, info) => {
    const h = await runWith(5_000, info);
    const [event] = sizeEvents(h);
    expect(event?.payload.capSource).toBe('runaway_ceiling');
    expect(event?.payload.effectiveCapChars).toBe(200_000);
    expect(event?.payload.contextWindowTokens).toBeNull();
    expect(h.startRun).toHaveBeenCalledTimes(1);
  });

  it('ratio boundary: exactly 0.8 of a model_window cap is nearLimit, one char less is not', async () => {
    // Find a window whose cap is a multiple of 5 (so 0.8 × cap is an integer and
    // promptChars / cap == 0.8 exactly), using the real evaluator system prompt.
    const probe = await runWith(1_000, { provider: 'p', model: 'm', contextWindowTokens: 32_000, maxOutputTokens: 8_000 });
    const { systemPrompt } = probe.startRun.mock.calls.at(0)?.at(0) as { systemPrompt: string };
    const overhead = await measureOverhead();
    let info: { provider: string; model: string; contextWindowTokens: number; maxOutputTokens: number } | undefined;
    let cap = 0;
    for (let window = 32_000; window < 32_400 && info === undefined; window += 1) {
      const candidate = { provider: 'p', model: 'm', contextWindowTokens: window, maxOutputTokens: 8_000 };
      const resolved = resolveEffectivePromptCap(candidate, systemPrompt);
      if (resolved.capSource === 'model_window' && resolved.capChars % 5 === 0 && resolved.capChars > overhead * 2) {
        info = candidate;
        cap = resolved.capChars;
      }
    }
    expect(info).toBeDefined();
    const target = (cap / 5) * 4; // exactly 0.8 × cap
    expect(target).toBeGreaterThan(overhead);

    const atBoundary = await runWith(target - overhead, info);
    const [atEvent] = sizeEvents(atBoundary);
    expect(atEvent?.payload.effectiveCapChars).toBe(cap);
    expect(atEvent?.payload.promptChars).toBe(target);
    expect(atEvent?.payload.ratio).toBe(0.8);
    expect(atEvent?.payload.nearLimit).toBe(true);

    const below = await runWith(target - overhead - 1, info);
    const [belowEvent] = sizeEvents(below);
    expect(belowEvent?.payload.promptChars).toBe(target - 1);
    expect(belowEvent?.payload.nearLimit).toBe(false);
  });

  it('the event precedes the adapter call', async () => {
    const h = await runWith(5_000, { provider: 'p', model: 'm', contextWindowTokens: 1_000_000, maxOutputTokens: 16_384 });
    const [eventOrder] = sizeEventCallOrder(h);
    const startOrder = h.startRun.mock.invocationCallOrder.at(0);
    expect(eventOrder).toBeDefined();
    expect(startOrder).toBeDefined();
    expect(eventOrder as number).toBeLessThan(startOrder as number);
  });

  it('over the ceiling: emits actualChars/limitChars/capSource/nearLimit before the task fails and rethrows the same classification', async () => {
    const h = await createDeps(250_000);
    const result = await makeRunner(h.deps).run(EVALUATOR_TASK_ID);

    const events = sizeEvents(h);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event?.payload).toEqual({
      actualChars: await measureOverhead() + 250_000,
      limitChars: 200_000,
      capSource: 'runaway_ceiling',
      nearLimit: true,
    });

    // before the terminal write
    const [eventOrder] = sizeEventCallOrder(h);
    const failedOrder = h.stateManager.markTaskFailed.mock.invocationCallOrder.at(0);
    expect(eventOrder as number).toBeLessThan(failedOrder as number);

    // classification untouched: terminal input_invalid, one attempt, no model call
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
    expect(result.attemptCount).toBe(1);
    expect(h.stateManager.markTaskRetryWait).not.toHaveBeenCalled();
    expect(h.startRun).not.toHaveBeenCalled();
    const details = h.stateManager.updateTask.mock.calls
      .map((call) => (call[1] as { diagnosticJson?: string }).diagnosticJson)
      .filter((json): json is string => typeof json === 'string')
      .map((json) => (JSON.parse(json) as { output_failure_details?: Record<string, unknown> }).output_failure_details)
      .find((d) => d !== undefined);
    expect(details?.finalFailureReason).toBe('prompt_too_large');
  });

  it('exhausted budget (capChars 0): payload is JSON-serializable, ratio is null, nearLimit true', async () => {
    const h = await runWith(1_000, { provider: 'p', model: 'm', contextWindowTokens: 4_000, maxOutputTokens: 1_000 });
    const [event] = sizeEvents(h);
    expect(event?.payload.effectiveCapChars).toBe(0);
    expect(event?.payload.capSource).toBe('model_window');
    expect(event?.payload.ratio).toBeNull();
    expect(event?.payload.nearLimit).toBe(true);
    expect(JSON.parse(JSON.stringify(event?.payload))).toEqual(event?.payload);
    // the adapter's Capacity_Preflight stays the model-capacity authority: no extra rejection here
    expect(h.startRun).toHaveBeenCalledTimes(1);
  });
});

describe('EvaluatorRunner near-limit end to end (pipeline-prompt-capacity task 6.2)', () => {
  it('a prompt at ~85% of a small window cap emits one nearLimit:true event and still runs the model (warning, not failure)', async () => {
    const probe = await runWith(1_000, { provider: 'p', model: 'm', contextWindowTokens: 32_000, maxOutputTokens: 8_000 });
    const overhead = await measureOverhead();
    const info = { provider: 'p', model: 'm', contextWindowTokens: 32_000, maxOutputTokens: 8_000 };
    const { systemPrompt } = probe.startRun.mock.calls.at(0)?.at(0) as { systemPrompt: string };
    const cap = resolveEffectivePromptCap(info, systemPrompt);
    expect(cap.capSource).toBe('model_window');
    const target = Math.floor(cap.capChars * 0.85);
    expect(target).toBeGreaterThan(overhead);

    const h = await runWith(target - overhead, info);
    const events = sizeEvents(h);
    expect(events).toHaveLength(1); // one attempt, one event
    const payload = events[0]?.payload as { promptChars: number; effectiveCapChars: number; ratio: number; nearLimit: boolean };
    expect(payload.promptChars).toBe(target);
    expect(payload.effectiveCapChars).toBe(cap.capChars);
    expect(payload.ratio).toBe(target / cap.capChars);
    expect(payload.ratio).toBeGreaterThan(0.8);
    expect(payload.nearLimit).toBe(true);
    // warning, not failure
    expect(h.startRun).toHaveBeenCalledTimes(1);
    // the stub model returns an empty payload, so later output validation may fail; that is not a size failure
    expect(h.stateManager.markTaskFailed).not.toHaveBeenCalledWith(EVALUATOR_TASK_ID, 'input_invalid', expect.anything(), expect.anything(), expect.anything());
  });
});