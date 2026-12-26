/**
 * pipeline-prompt-capacity task 1.2 (red regression): Artificer revision loop
 * with the generation-stage size gate (design D5, Requirement 4.3/4.4).
 *
 * Determinism: the runtime adapter reports a model whose context window equals
 * its output reservation, so `resolveContextBudget` yields budgetTokens 0 and
 * the Effective_Cap is 0 chars REGARDLESS of the system prompt or the (later
 * calibrated) EVALUATOR_FIXED_OVERHEAD_CHARS. Policy_Size_Budget is therefore 0
 * and every draft is "too large". That makes the assertions independent of
 * constants that task 5.1 measures.
 *
 * Harness: copied from artificer-runner-evidence-guard.test.ts (mock state
 * manager + runtime adapter; only the LLM boundary is doubled).
 *
 * Validates: Requirements 4.3, 4.4.
 */
import { installArtificerPublicationDouble } from './fixtures/artificer-publication-double.js';
import { describe, it, expect, vi } from 'vitest';
import { ArtificerRunner } from '../internalization/artificer-runner.js';
import type { ArtificerRunnerDeps } from '../internalization/artificer-runner.js';
import type { PIArtifactRecord } from '../internalization/pi-artifact.js';
import { MemoryPIArtifactStore } from '../internalization/pi-artifact-store.js';
import type { PDRuntimeAdapter, RunHandle, RunStatus } from '../runtime-protocol.js';
import type { StoreEventEmitter } from '../store/event-emitter.js';
import type { BehaviorExamplePack } from '../internalization/behavior-example-pack.js';
import { createPITaskDiagnosticJson } from '../internalization/pitask-metadata.js';
import type { TaskRecord } from '../task-status.js';
import { fencedStateManager as fenced } from './fixtures/fenced-state-manager.js';
import { fixturePolicy, fixturePolicyEvidenceProvider, fixturePolicyModelOutput } from '../internalization/__tests__/fixtures/policy-generation-fixture.js';
import { buildWorstCaseArtifact } from '../internalization/__tests__/fixtures/worst-case-policy-artifact.js';
import { resolveEffectivePromptCap } from '../adapter/context-budget.js';
import { EVALUATOR_FIXED_OVERHEAD_CHARS, resolvePolicySizeBudget } from '../internalization/artificer-policy-generation.js';
import { buildEvaluatorWorstCaseSystemPrompt } from '../internalization/evaluator-prompt-builder.js';

/**
 * A small window whose Policy_Size_Budget is positive but below the test drafts. EVALUATOR_FIXED_OVERHEAD_CHARS
 * (repair-round worst case, 48,000) exceeds 0.8 x the cap of a 31,000-token window, so that window now has a
 * budget of 0; 40,000 tokens (8,000 reserved) is the smallest round-number window with a usable budget.
 * The budget is derived from the real functions, never pinned to a literal.
 */
const SMALL_WINDOW = { contextWindowTokens: 40_000, maxOutputTokens: 8_000 };
const SMALL_BUDGET = resolvePolicySizeBudget(
  resolveEffectivePromptCap({ provider: 'test', model: 'small', ...SMALL_WINDOW }, buildEvaluatorWorstCaseSystemPrompt()).capChars,
  EVALUATOR_FIXED_OVERHEAD_CHARS,
);

/** Narrow an indexed or nullable test value without a non-null assertion. */
function req<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}

const SCRIBE_TASK_ID = 'scribe-001';
const ARTIFICER_TASK_ID = 'artificer-001';
const PHILOSOPHER_TASK_ID = 'philosopher-runner-001';

function task(overrides: Partial<TaskRecord> & Pick<TaskRecord, 'taskId' | 'taskKind'>): TaskRecord {
  return {
    status: 'succeeded',
    attemptCount: 1,
    maxAttempts: 3,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

const artificerTask = task({
  taskId: ARTIFICER_TASK_ID,
  taskKind: 'artificer',
  status: 'pending',
  attemptCount: 0,
  diagnosticJson: createPITaskDiagnosticJson({
    dependencyTaskIds: [SCRIBE_TASK_ID],
    channel: 'code_tool_hook',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
  }),
});
const scribeTask = task({
  taskId: SCRIBE_TASK_ID,
  taskKind: 'scribe',
  resultRef: 'scribe://run-001',
  diagnosticJson: createPITaskDiagnosticJson({
    dependencyTaskIds: [PHILOSOPHER_TASK_ID],
    channel: 'prompt',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
  }),
});
const philosopherTask = task({
  taskId: PHILOSOPHER_TASK_ID,
  taskKind: 'philosopher',
  resultRef: 'philosopher://run-001',
  diagnosticJson: createPITaskDiagnosticJson({
    dependencyTaskIds: [],
    channel: 'prompt',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
  }),
});

const RULE_CONTEXT = {
  version: 2 as const,
  history: { status: 'available' as const, truncated: false, calls: [] },
  facts: { priorReadOfTarget: 'unknown' as const, readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null },
};

const PACK: BehaviorExamplePack = {
  sourceNegativeCase: {
    caseId: 'negative-1',
    kind: 'negative',
    toolName: 'write_file',
    params: { path: '/etc/passwd' },
    expectedDecision: 'block',
    ruleContext: RULE_CONTEXT,
  },
  ownerDesiredOutcome: 'block writes outside the workspace',
  positiveCounterexamples: [{
    caseId: 'positive-1',
    kind: 'positive',
    toolName: 'write_file',
    params: { path: '/project/file.txt' },
    expectedDecision: 'allow',
    ruleContext: RULE_CONTEXT,
  }],
  evidenceRefs: ['pain://1'],
  redactionNotes: [],
};

const SCRIBE_ARTIFACT: PIArtifactRecord = {
  artifactId: 'pi-art-scribe-001-run-001',
  artifactKind: 'principle',
  sourceTaskId: SCRIBE_TASK_ID,
  sourcePrincipleId: 'principle-001',
  lineageArtifactIds: [],
  validationStatus: 'pending',
  contentJson: JSON.stringify({
    taskId: SCRIBE_TASK_ID,
    sourcePhilosopherArtifactId: 'pi-art-philosopher-001',
    principleDraft: {
      title: 'Systematic Error Handling',
      statement: 'All async operations must include explicit error handling',
      rationale: 'Uncaught errors cascade into system instability',
      applicability: ['All async operations'],
      antiPatterns: ['Ignoring promise rejections'],
      confidence: 0.9,
    },
    sourceTrace: { philosopherArtifactId: 'pi-art-philosopher-001' },
    risks: [],
    intentContract: {
      ownerIntent: 'async operations must carry explicit error handling',
      targetBehavior: 'every async operation includes explicit error handling',
      forbiddenBehavior: 'ignoring promise rejections and async failures',
      evidenceSource: 'test fixture',
      validationExpectation: 'rule enforces the error-handling contract on async operations',
    },
    executionConditions: { version: 1, requiredFacts: [] },
    generatedAt: new Date().toISOString(),
  }),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

async function createHarness(modelInfo: { contextWindowTokens: number; maxOutputTokens: number } | null) {
  const stateManager = fenced({
    acquireLease: vi.fn().mockResolvedValue(artificerTask),
    getTask: vi.fn().mockImplementation((id: string) => {
      if (id === ARTIFICER_TASK_ID) return Promise.resolve(artificerTask);
      if (id === SCRIBE_TASK_ID) return Promise.resolve(scribeTask);
      if (id === PHILOSOPHER_TASK_ID) return Promise.resolve(philosopherTask);
      return Promise.resolve(null);
    }),
    getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-artificer-001', taskId: ARTIFICER_TASK_ID, runtimeKind: 'artificer', startedAt: new Date().toISOString() }]),
    getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
      runs: [{ runId: 'run-artificer-001', taskId: ARTIFICER_TASK_ID, runtimeKind: 'artificer', startedAt: new Date().toISOString() }],
      degradedRuns: [],
    }),
    updateRunOutput: vi.fn().mockResolvedValue(undefined),
    updateTask: vi.fn().mockResolvedValue(undefined),
    markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
    markTaskFailed: vi.fn().mockResolvedValue(undefined),
    markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
    getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => true }),
  });
  const runHandle: RunHandle = { runId: 'run-artificer-001', runtimeKind: 'test-double', startedAt: new Date().toISOString() };
  const succeededStatus: RunStatus = { status: 'succeeded', runId: 'run-artificer-001' };
  const startRun = vi.fn().mockResolvedValue(runHandle);
  const runtimeAdapter = {
    startRun,
    pollRun: vi.fn().mockResolvedValue(succeededStatus),
    fetchOutput: vi.fn().mockResolvedValue({ payload: fixturePolicyModelOutput() }),
    cancelRun: vi.fn().mockResolvedValue(undefined),
    getModelInfo: vi.fn().mockReturnValue(modelInfo === null ? null : { provider: 'test', model: 'tiny', ...modelInfo }),
  } as unknown as PDRuntimeAdapter;
  const eventEmitter = { emitTelemetry: vi.fn() } as unknown as StoreEventEmitter;
  const artifactStore = new MemoryPIArtifactStore();
  installArtificerPublicationDouble(stateManager, artifactStore);
  await artifactStore.upsertArtifact(SCRIBE_ARTIFACT);
  await artifactStore.upsertArtifact({
    artifactId: 'pi-art-philosopher-runner-001',
    artifactKind: 'principle',
    sourceTaskId: PHILOSOPHER_TASK_ID,
    lineageArtifactIds: [],
    validationStatus: 'validated',
    contentJson: JSON.stringify({ taskId: PHILOSOPHER_TASK_ID, analysis: 'The agent must read the target file before writing it.' }),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const deps: ArtificerRunnerDeps = {
    stateManager,
    runtimeAdapter,
    eventEmitter,
    artifactStore,
    behaviorExamplePack: PACK,
    policyEvidence: fixturePolicyEvidenceProvider(),
  };
  return { deps, startRun, fetchOutput: runtimeAdapter.fetchOutput as unknown as ReturnType<typeof vi.fn>, stateManager: stateManager as unknown as Record<string, ReturnType<typeof vi.fn>>, artifactStore };
}

describe('ArtificerRunner size gate (pipeline-prompt-capacity)', () => {
  it('rejects an over-budget draft every round, feeds rule_policy_too_large to the next round, and persists no artifact', async () => {
    // window == reserve => budgetTokens 0 => capChars 0 => Policy_Size_Budget 0
    const harness = await createHarness({ contextWindowTokens: 1_000, maxOutputTokens: 1_000 });
    const runner = new ArtificerRunner(harness.deps, { owner: 'test', runtimeKind: 'artificer', pollIntervalMs: 10, timeoutMs: 1000 });

    const result = await runner.run(ARTIFICER_TASK_ID);

    // Round 1, 2 and 3 each reach the model; the size gate fails each round.
    expect(harness.startRun).toHaveBeenCalledTimes(3);
    const payloads = harness.startRun.mock.calls.map((call) => String((call[0] as { inputPayload: string }).inputPayload));
    expect(payloads[0]).not.toContain('rule_policy_too_large');
    // Round 1's size-gate failure is fed to round 2 (and round 2's to round 3).
    expect(payloads[1]).toContain('rule_policy_too_large');
    expect(payloads[2]).toContain('rule_policy_too_large');

    // Final round still too large: existing generation-failure path, permanent, no artifact.
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
    expect(result.failureReason).toContain('policy_generation_failed_after_3_rounds');
    expect(result.failureReason).toContain('rule_policy_too_large');
    expect(harness.stateManager.markTaskRetryWait).not.toHaveBeenCalled();
    const artifacts = await harness.artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID);
    expect(artifacts).toHaveLength(0);
  });

  it('positive control: with an unknown window (ceiling 200,000) the same fixture draft is accepted in round 1', async () => {
    const harness = await createHarness(null);
    const runner = new ArtificerRunner(harness.deps, { owner: 'test', runtimeKind: 'artificer', pollIntervalMs: 10, timeoutMs: 1000 });

    const result = await runner.run(ARTIFICER_TASK_ID);

    expect(result.status).toBe('succeeded');
    expect(harness.startRun).toHaveBeenCalledTimes(1);
  });

  it('realistic small window: round 1 over the real budget is fed back, round 2 small draft is accepted and persisted', async () => {
    // Small window (see SMALL_WINDOW): Policy_Size_Budget is SMALL_BUDGET with the worst-case evaluator system prompt.
    const harness = await createHarness(SMALL_WINDOW);
    const base = fixturePolicy();
    const padding = Array.from({ length: 25 }, (_, index) => `/pad/${String(index).padStart(2, '0')}/${'x'.repeat(480)}`);
    const oversized = fixturePolicy({
      tests: base.tests.map((test, index) => (index === 1 || index === 2 ? { ...test, facts: { ...test.facts, 'action.targets': padding } } : test)),
    });
    expect(JSON.stringify(oversized).length).toBeGreaterThan(SMALL_BUDGET);
    harness.fetchOutput.mockResolvedValueOnce({ payload: { kind: 'policy', policy: oversized, rationale: 'too big' } });
    const runner = new ArtificerRunner(harness.deps, { owner: 'test', runtimeKind: 'artificer', pollIntervalMs: 10, timeoutMs: 1000 });
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(harness.startRun).toHaveBeenCalledTimes(2);
    const payloads = harness.startRun.mock.calls.map((call) => String((call[0] as { inputPayload: string }).inputPayload));
    expect(payloads[0]).not.toContain('rule_policy_too_large');
    expect(payloads[1]).toContain('rule_policy_too_large');
    expect(/budget (\d+)/.exec(req(payloads[1]))?.[1]).toBe(String(SMALL_BUDGET));
    const artifacts = await harness.artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID);
    expect(artifacts).toHaveLength(1);
    const content = JSON.parse(req(artifacts[0]).contentJson) as { generationReport: { rounds: number; attempts: { round: number; failures: { kind: string; summary: string }[] }[] } };
    expect(content.generationReport.rounds).toBe(2);
    expect(content.generationReport.attempts).toHaveLength(1);
    expect(content.generationReport.attempts[0]?.round).toBe(1);
    expect(content.generationReport.attempts[0]?.failures.map((failure) => failure.summary).join(';')).toContain('rule_policy_too_large');
  });

  it('1M-token window: the default fixture draft passes the gate in round 1 with no size failure recorded', async () => {
    const harness = await createHarness({ contextWindowTokens: 1_000_000, maxOutputTokens: 8_000 });
    const runner = new ArtificerRunner(harness.deps, { owner: 'test', runtimeKind: 'artificer', pollIntervalMs: 10, timeoutMs: 1000 });
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(harness.startRun).toHaveBeenCalledTimes(1);
    const artifacts = await harness.artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID);
    expect(artifacts[0]?.contentJson).not.toContain('rule_policy_too_large');
  });
});

/** Task 5.4 (Requirements 4.3, 4.4, 4.5): per-round feedback, final-round exhaustion, persisted artifacts. */
describe('ArtificerRunner size gate: round feedback, exhaustion, persisted artifacts (task 5.4)', () => {

  /** An over-budget policy; `padEntries` 480-char paths in two non-source tests set its size. */
  function oversizedPolicy(padEntries: number, overrides: { failFirstPositive?: 'test' | 'schema' } = {}) {
    const base = fixturePolicy();
    const padding = Array.from({ length: padEntries }, (_, index) => `/pad/${String(index).padStart(2, '0')}/${'x'.repeat(480)}`);
    return fixturePolicy({
      tests: base.tests.map((test, index) => {
        if (index === 1 && overrides.failFirstPositive === 'test') {
          // Schema-valid, but the trigger (action.kind == write) does not fire on a read fact: a 	est failure.
          return { ...test, facts: { ...test.facts, 'action.kind': 'read', 'action.targets': padding } };
        }
        if (index === 1 && overrides.failFirstPositive === 'schema') {
          return { ...test, facts: { ...test.facts, 'action.targets': padding }, expect: 'no_trigger' as const };
        }
        return index === 1 || index === 2 ? { ...test, facts: { ...test.facts, 'action.targets': padding } } : test;
      }),
    });
  }
  const modelOutput = (policy: unknown) => ({ payload: { kind: 'policy', policy, rationale: 'too big' } });
  const payloadsOf = (startRun: ReturnType<typeof vi.fn>) => startRun.mock.calls.map((call) => String((call[0] as { inputPayload: string }).inputPayload));
  const tooLarge = (payload: string) => {
    const match = /rule_policy_too_large: (\d+) chars > budget (\d+)/.exec(payload);
    return match === null ? null : { actual: Number(match[1]), budget: Number(match[2]) };
  };
  const makeRunner = (harness: Awaited<ReturnType<typeof createHarness>>) =>
    new ArtificerRunner(harness.deps, { owner: 'test', runtimeKind: 'artificer', pollIntervalMs: 10, timeoutMs: 1000 });

  it('4.3: round 1 failure (actual + budget) reaches round 2; round 3 carries round 2 size B, not round 1 size A', async () => {
    const harness = await createHarness(SMALL_WINDOW);
    harness.fetchOutput
      .mockResolvedValueOnce(modelOutput(oversizedPolicy(25)))
      .mockResolvedValueOnce(modelOutput(oversizedPolicy(30)));
    const result = await makeRunner(harness).run(ARTIFICER_TASK_ID);

    const payloads = payloadsOf(harness.startRun);
    expect(payloads).toHaveLength(3);
    expect(tooLarge(req(payloads[0]))).toBeNull();
    const round2 = tooLarge(req(payloads[1]));
    const round3 = tooLarge(req(payloads[2]));
    expect(round2).not.toBeNull();
    expect(round3).not.toBeNull();
    expect(round2?.budget).toBe(SMALL_BUDGET);
    expect(round3?.budget).toBe(SMALL_BUDGET);
    expect(req(round2).actual).toBeGreaterThan(SMALL_BUDGET);
    // Distinct per-round data: round 3 names round 2's size B, and round 1's size A is gone.
    expect(req(round3).actual).toBeGreaterThan(req(round2).actual);
    expect(payloads[2]).not.toContain(`rule_policy_too_large: ${req(round2).actual} chars`);
    expect(payloads[2]).toContain(`rule_policy_too_large: ${req(round3).actual} chars`);
    expect(result.status).toBe('succeeded');
    const artifacts = await harness.artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID);
    const report = (JSON.parse(req(artifacts[0]).contentJson) as { generationReport: { rounds: number; attempts: { round: number; failures: { summary: string }[] }[] } }).generationReport;
    expect(report.rounds).toBe(3);
    expect(report.attempts.map((attempt) => tooLarge(req(attempt.failures[0]).summary)?.actual)).toEqual([req(round2).actual, req(round3).actual]);
  });

  it('4.4: three oversize rounds fail through the existing path: input_invalid, markTaskFailed, no artifact, no success report', async () => {
    const harness = await createHarness(SMALL_WINDOW);
    harness.fetchOutput.mockResolvedValue(modelOutput(oversizedPolicy(25)));
    const result = await makeRunner(harness).run(ARTIFICER_TASK_ID);

    expect(harness.startRun).toHaveBeenCalledTimes(3);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
    expect(result.failureReason).toContain('policy_generation_failed_after_3_rounds');
    expect(result.failureReason).toContain('rule_policy_too_large');
    expect(harness.stateManager.markTaskFailed).toHaveBeenCalledWith(
      ARTIFICER_TASK_ID,
      'input_invalid',
      expect.stringContaining('rule_policy_too_large'),
      expect.objectContaining({ taskId: ARTIFICER_TASK_ID, owner: 'test' }),
      'run-artificer-001',
    );
    // Not left leased/pending through a success or retry path.
    expect(harness.stateManager.markTaskSucceeded).not.toHaveBeenCalled();
    expect(harness.stateManager.markTaskRetryWait).not.toHaveBeenCalled();
    expect(await harness.artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID)).toHaveLength(0);
    // The only artifacts in the store are the seeded upstream ones; nothing carries a generationReport.
    const pdTaskOutputs = (harness.stateManager.updateRunOutput as ReturnType<typeof vi.fn>).mock.calls.map((call) => JSON.stringify(call));
    expect(pdTaskOutputs.some((text) => text.includes('"generationReport"') && text.includes('"final"'))).toBe(false);
  });

  it('4.3: a size failure and a policy test failure in the same round are both recorded in the same attempts entry', async () => {
    const harness = await createHarness(SMALL_WINDOW);
    // Round 1: over budget AND a test case that fails; rounds 2: valid default fixture.
    harness.fetchOutput.mockResolvedValueOnce(modelOutput(oversizedPolicy(25, { failFirstPositive: 'test' })));
    const result = await makeRunner(harness).run(ARTIFICER_TASK_ID);

    expect(result.status).toBe('succeeded');
    const artifacts = await harness.artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID);
    const report = (JSON.parse(req(artifacts[0]).contentJson) as { generationReport: { attempts: { round: number; failures: { kind: string; summary: string }[] }[] } }).generationReport;
    expect(report.attempts).toHaveLength(1);
    const kinds = req(report.attempts[0]).failures.map((failure) => failure.kind);
    expect(kinds).toContain('test');
    expect(req(report.attempts[0]).failures.some((failure) => failure.kind === 'validation' && failure.summary.startsWith('rule_policy_too_large'))).toBe(true);
    // Both are fed to round 2 as well.
    const round2 = req(payloadsOf(harness.startRun)[1]);
    expect(round2).toContain('rule_policy_too_large');
    expect(round2).toContain('test case(s) failed');
  });

  it('4.3: a schema failure (no assessed policy) plus an oversize raw draft record both failures in one attempts entry', async () => {
    const harness = await createHarness(SMALL_WINDOW);
    harness.fetchOutput.mockResolvedValueOnce(modelOutput(oversizedPolicy(25, { failFirstPositive: 'schema' })));
    const result = await makeRunner(harness).run(ARTIFICER_TASK_ID);

    expect(result.status).toBe('succeeded');
    const artifacts = await harness.artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID);
    const report = (JSON.parse(req(artifacts[0]).contentJson) as { generationReport: { attempts: { failures: { kind: string; summary: string }[] }[] } }).generationReport;
    const summaries = req(report.attempts[0]).failures.map((failure) => failure.summary);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toContain('tests[1].expect');
    expect(summaries[1]).toMatch(new RegExp(`^rule_policy_too_large: \\d+ chars > budget ${SMALL_BUDGET}`));
  });

  it('a draft that fails schema validation (no assessed policy) does not crash the gate; the schema failure is recorded and fed back', async () => {
    const harness = await createHarness({ contextWindowTokens: 1_000, maxOutputTokens: 1_000 });
    const { tests: _omitted, ...withoutTests } = fixturePolicy();
    harness.fetchOutput.mockResolvedValue(modelOutput(withoutTests));
    const result = await makeRunner(harness).run(ARTIFICER_TASK_ID);

    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('policy_generation_failed_after_3_rounds');
    // The schema failure survives next to whatever the gate decided (no overwrite, no TypeError).
    expect(result.failureReason).toMatch(/validation:[^;]*tests/);
    expect(result.failureReason).not.toContain('TypeError');
    expect(harness.startRun).toHaveBeenCalledTimes(3);
    expect(await harness.artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID)).toHaveLength(0);
  });

  it('4.5: an already persisted oversize artifact still passes the runner validator under the same small window', async () => {
    const harness = await createHarness(SMALL_WINDOW);
    const persisted = buildWorstCaseArtifact({ policySizeBudgetChars: 60_000 });
    expect(JSON.stringify((persisted as { rulePolicy: unknown }).rulePolicy).length).toBeGreaterThan(SMALL_BUDGET);
    const verdict = await makeRunner(harness).validateOutput(persisted, ARTIFICER_TASK_ID, {} as never);
    expect(verdict).toEqual({ valid: true, errors: [] });
  });
});
