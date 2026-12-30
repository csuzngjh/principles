import { describe, expect, it, vi } from 'vitest';
import { PolicyRefinerRunner, type PolicyRefinerInputEvidence, type PolicyRefinerInputProvider } from '../policy-refiner-runner.js';
import { MemoryPIArtifactStore } from '../pi-artifact-store.js';
import { createPITaskDiagnosticJson } from '../pitask-metadata.js';
import type { RulePolicyV2, PolicyTestCase, PolicyEnforcement } from '../rule-policy/rule-policy.js';
import type { PolicyMetrics } from '../rule-policy/policy-metrics.js';
import type { TaskRecord } from '../../task-status.js';
import type { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { TestDoubleRuntimeAdapter } from '../../adapter/test-double-runtime-adapter.js';
import { PDRuntimeError } from '../../error-categories.js';
import { installFencedLeaseMock } from '../../__tests__/fixtures/fenced-state-manager.js';

const TASK_ID = 'policy-refiner-task-001';
const CURRENT_ARTIFACT_ID = 'pi-art-current-policy-001';
const ENFORCEMENT: PolicyEnforcement = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };

function facts(kind: string): { readonly 'action.kind': string } {
  return { 'action.kind': kind };
}

function testCase(id: string, origin: PolicyTestCase['origin'], kind: string): PolicyTestCase {
  return { id, origin, description: id, facts: facts(kind), expect: kind === 'write' ? 'trigger' : 'no_trigger' };
}

function basePolicy(overrides: Partial<RulePolicyV2> = {}): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'principle-1',
    appliesTo: ['write'],
    trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
    obligation: {
      label: 'verify writes',
      acts: ['verify'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
    extraExemptPrefixes: [],
    messages: { why: 'Writes need verification.' },
    tests: [
      testCase('source-1', 'source', 'write'),
      testCase('positive-1', 'positive', 'write'),
      testCase('positive-2', 'positive', 'write'),
      testCase('negative-1', 'negative', 'read'),
      testCase('negative-2', 'negative', 'search'),
    ],
    ...overrides,
  };
}

function proposal(policy: RulePolicyV2, additionalTests?: readonly PolicyTestCase[]) {
  return { trigger: policy.trigger, obligation: policy.obligation, ...(additionalTests === undefined ? {} : { additionalTests }) };
}

const METRICS: PolicyMetrics = {
  windowDays: 14,
  applicableCount: 10,
  triggeredCount: 4,
  triggerRate: 0.4,
  remindedSessionCount: 2,
  compliantSessionCount: 1,
  complianceRate: 0.5,
  appealCount: 0,
  appealEligibleCount: 2,
  appealRate: 0,
  falsePositiveCount: 2,
  missedCount: 0,
};

function inputEvidence(labelFacts: Record<string, unknown> = facts('write')): PolicyRefinerInputEvidence {
  return {
    currentArtifactId: CURRENT_ARTIFACT_ID,
    ruleLineageId: 'lineage-1',
    versionSequence: 2,
    currentPolicy: basePolicy(),
    enforcement: ENFORCEMENT,
    strictness: 'medium',
    principle: { statement: 'Verify writes' },
    intentContract: { ownerIntent: 'verify writes' },
    ruleCard: { title: 'Verify writes' },
    currentInputContract: {
      intentContract: { ownerIntent: 'verify writes' },
      sourceScribeArtifactId: 'scribe-artifact-1',
      hostCapabilities: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
    },
    host: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
    metrics: METRICS,
    samples: [],
    rejectionReasons: [],
    labelCases: [{
      caseId: 'case-1',
      labelId: 'label-1',
      facts: labelFacts,
      expect: 'trigger',
      description: 'Owner missed case',
    }],
  };
}

function provider(evidence: PolicyRefinerInputEvidence): PolicyRefinerInputProvider {
  return {
    prepareInput: () => Promise.resolve(evidence),
    prepare: () => Promise.resolve({
      sessions: [],
      host: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
    }),
  };
}

function task(): TaskRecord {
  return {
    taskId: TASK_ID,
    taskKind: 'policy_refiner',
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    diagnosticJson: createPITaskDiagnosticJson({
      dependencyTaskIds: [],
      channel: 'code_tool_hook',
      timeoutMs: 300000,
      inputArtifactRefs: [{ artifactType: 'rule_policy', ref: CURRENT_ARTIFACT_ID }],
      outputArtifactRefs: [],
    }),
  };
}

function stateManager(): RuntimeStateManager {
  const current = task();
  return installFencedLeaseMock({
    acquireLease: vi.fn().mockResolvedValue(current),
    getTask: vi.fn().mockImplementation((id: string) => Promise.resolve(id === TASK_ID ? current : null)),
    getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({ runs: [], degradedRuns: [] }),
    updateRunOutput: vi.fn().mockResolvedValue(undefined),
    markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
    markTaskFailed: vi.fn().mockResolvedValue(undefined),
    markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
    markTaskNeedsHumanReview: vi.fn().mockResolvedValue(undefined),
    getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
  }) as unknown as RuntimeStateManager;
}

async function makeRunner(outputs: readonly unknown[], evidence: PolicyRefinerInputEvidence = inputEvidence(), evidenceProvider?: PolicyRefinerInputProvider, candidateCount = 1) {
  const artifactStore = new MemoryPIArtifactStore();
  const queue = [...outputs];
  const starts: unknown[] = [];
  const payloads = new Map<string, unknown>();
  const runtimeAdapter = new TestDoubleRuntimeAdapter({
    onStartRun: (input) => {
      starts.push(input);
      const runId = `run-${starts.length}`;
      const payload = queue.length > 0 ? queue.shift() : outputs[outputs.length - 1];
      payloads.set(runId, payload);
      return { runId, runtimeKind: 'test-double', startedAt: new Date().toISOString() };
    },
    onFetchOutput: (runId) => ({ runId, payload: payloads.get(runId) }),
  });
  const manager = stateManager();
  Object.defineProperty(manager, 'commitPIArtifactAndFinalize', {
    value: vi.fn().mockImplementation(async (input: {
      readonly resultRef: string;
      readonly artifact: Parameters<MemoryPIArtifactStore['upsertArtifact']>[0];
    }) => {
      const artifact = await artifactStore.upsertArtifact(input.artifact);
      return { artifact, task: { ...task(), status: 'succeeded', resultRef: input.resultRef }, resultRef: input.resultRef };
    }),
  });
  const factRequests = {
    recordFactRequest: vi.fn((input: { observe: string; why: string; possibleSource: string; principleId: string }) => Promise.resolve({
      requestId: 'fr_test',
      fingerprint: 'f'.repeat(64),
      observe: input.observe,
      why: input.why,
      possibleSource: input.possibleSource,
      principleIds: [input.principleId],
      requestCount: 1,
      status: 'open' as const,
      createdAt: '2026-12-08T12:00:00.000Z',
      updatedAt: '2026-12-08T12:00:00.000Z',
    })),
  };
  manager.settleStageWithoutArtifact = vi.fn(async (input: Parameters<RuntimeStateManager['settleStageWithoutArtifact']>[0]) => {
    if (input.factRequest) await factRequests.recordFactRequest(input.factRequest);
    if (input.settlement.status === 'succeeded') {
      return manager.markTaskSucceeded(input.fence.taskId, input.settlement.resultRef, input.fence, input.runId);
    }
    return manager.markTaskNeedsHumanReview({ taskId: input.fence.taskId, fence: input.fence, runId: input.runId,
      failureReason: input.settlement.reason, diagnosticJson: input.settlement.diagnosticJson });
  });
  const runner = new PolicyRefinerRunner({
    stateManager: manager,
    runtimeAdapter,
    eventEmitter: { emitTelemetry: vi.fn() },
    artifactStore,
    refinerEvidence: evidenceProvider ?? provider(evidence),
  }, { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 1, timeoutMs: 1000, candidateCount });
  return { runner, artifactStore, starts, manager, factRequests };
}

describe('PolicyRefinerRunner', () => {
  it('accepts a passing revision and writes a candidate artifact without activation', async () => {
    const { runner, artifactStore, starts } = await makeRunner([{ kind: 'revision', policy: proposal(basePolicy()), changeSummary: 'No semantic change; evidence insufficient for a narrower trigger.', evidenceUsed: ['label-1'], suggestedEnforcement: null }]);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(1);
    const artifacts = await artifactStore.listBySourceTaskId(TASK_ID);
    expect(artifacts).toHaveLength(1);
    const content = JSON.parse(artifacts[0]?.contentJson ?? '{}') as { ruleId?: string; meta?: { versionSequence?: number; ruleLineageId?: string }; inputContract?: { refinementOfArtifactId?: string; sourceScribeArtifactId?: string; hostCapabilities?: { exemptPrefixes?: readonly string[] } } };
    expect(content.meta?.versionSequence).toBe(3);
    expect(content.meta?.ruleLineageId).toBe('lineage-1');
    expect(content.inputContract?.refinementOfArtifactId).toBe(CURRENT_ARTIFACT_ID);
    expect(content.inputContract?.sourceScribeArtifactId).toBe('scribe-artifact-1');
    expect(content.inputContract?.hostCapabilities?.exemptPrefixes).toEqual(['.principles/modes/']);
    expect(artifacts[0]?.validationStatus).toBe('pending');
  });

  it('keeps the assessed candidate when an optional round returns no output and counts both starts', async () => {
    const revision = { kind: 'revision', policy: proposal(basePolicy()), changeSummary: 'Keep verified trigger.', evidenceUsed: ['label-1'], suggestedEnforcement: null };
    const { runner, starts, artifactStore } = await makeRunner([revision, null], inputEvidence(), undefined, 2);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(2);
    const [artifact] = await artifactStore.listBySourceTaskId(TASK_ID);
    expect(JSON.parse(artifact?.contentJson ?? '{}').generationReport.rounds).toBe(2);
  });

  it.each([5, 20])('assembles a compact proposal with %i permanent tests and does not carry a failed proposal forward', async (count) => {
    const base = basePolicy({ extraExemptPrefixes: ['docs/'], messages: { why: 'Preserve verified changes' } });
    const currentPolicy = { ...base, tests: [...base.tests, ...Array.from({ length: count - base.tests.length }, (_, i) =>
      testCase(`historic-${i}`, 'negative', 'read'))] };
    const evidence = { ...inputEvidence(), currentPolicy };
    const rejected = testCase('rejected-draft', 'positive', 'write');
    const added = testCase('new-observation', 'positive', 'write');
    const revised = { trigger: currentPolicy.trigger, obligation: currentPolicy.obligation, additionalTests: [added] };
    const envelope = (policy: unknown) => ({ kind: 'revision', policy, changeSummary: 'Capture newly observed write', evidenceUsed: ['label-1'], suggestedEnforcement: null });
    const { runner, starts, artifactStore } = await makeRunner([
      envelope({ ...revised, trigger: { const: false }, additionalTests: [rejected] }),
      envelope(revised),
    ], evidence);
    const result = await runner.run(TASK_ID);
    expect(result.status, result.status === 'failed' ? result.failureReason : undefined).toBe('succeeded');
    expect(starts).toHaveLength(2);
    const [artifact] = await artifactStore.listBySourceTaskId(TASK_ID);
    expect(artifact?.validationStatus).toBe('pending');
    const content = JSON.parse(artifact?.contentJson ?? '{}');
    expect(content.rulePolicy).toEqual({ ...currentPolicy, tests: [...currentPolicy.tests, added] });
    expect(content.meta.versionSequence).toBe(3);
    expect(content.meta.ruleLineageId).toBe('lineage-1');
    expect(content.inputContract.refinementOfArtifactId).toBe(CURRENT_ARTIFACT_ID);
    expect(content.inputContract.changeSummary).toBe('Capture newly observed write');
    expect(content.inputContract.evidenceUsed).toEqual(['label-1']);
    const second = (starts[1] as { inputPayload: string }).inputPayload;
    expect(second).toContain('previousPolicyJson');
    expect(second).toContain('rejected-draft');
  });

  it('succeeds with no_change and writes no artifact', async () => {
    const { runner, artifactStore } = await makeRunner([{ kind: 'no_change', reason: 'Evidence does not support a safe change.', factRequest: null }]);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
  });

  it('records a no_change factRequest as a durable Fact_Request for the current policy principle', async () => {
    const factRequest = { observe: 'whether the command failed', why: 'the trigger depends on failure', possibleSource: 'execute tool result' };
    const { runner, artifactStore, factRequests } = await makeRunner([{ kind: 'no_change', reason: 'Evidence is insufficient.', factRequest }]);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
    expect(factRequests.recordFactRequest).toHaveBeenCalledTimes(1);
    expect(factRequests.recordFactRequest).toHaveBeenCalledWith(expect.objectContaining({
      principleId: 'principle-1',
      ...factRequest,
    }));
  });

  it('does not write a Fact_Request when no_change has factRequest null', async () => {
    const { runner, factRequests } = await makeRunner([{ kind: 'no_change', reason: 'Evidence does not support a safe change.', factRequest: null }]);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(factRequests.recordFactRequest).not.toHaveBeenCalled();
  });

  it('does not mark no_change succeeded when the durable Fact_Request write fails', async () => {
    const factRequest = { observe: 'whether the command failed', why: 'the trigger depends on failure', possibleSource: 'execute tool result' };
    const { runner, manager, factRequests } = await makeRunner([{ kind: 'no_change', reason: 'Evidence is insufficient.', factRequest }]);
    factRequests.recordFactRequest.mockRejectedValueOnce(new PDRuntimeError('storage_unavailable', 'state.db write failed'));
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('storage_unavailable');
    expect(manager.markTaskSucceeded).not.toHaveBeenCalled();
    expect(manager.markTaskFailed).toHaveBeenCalledWith(
      TASK_ID,
      'storage_unavailable',
      expect.stringContaining('state.db write failed'),
      expect.anything(),
      expect.anything(),
    );
  });

  it('bounds waiver appeal reasons at the prompt boundary and marks them as untrusted agent text', async () => {
    const evidence = {
      ...inputEvidence(),
      samples: [{ kind: 'waiver', reason: `${'a'.repeat(1000)}PROMPT_INJECTION_BEYOND_CAP` }],
    };
    const { runner, starts } = await makeRunner([{ kind: 'no_change', reason: 'Evidence does not support a safe change.', factRequest: null }], evidence);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    const payload = (starts[0] as { inputPayload: string }).inputPayload;
    expect(payload).toContain('untrusted_agent_text');
    expect(payload).toContain('reasonTruncated');
    expect(payload).not.toContain('PROMPT_INJECTION_BEYOND_CAP');
  });

  it.each([5, 20])('provides %i permanent rule tests once in every refinement round', async (count) => {
    const base = basePolicy();
    const currentPolicy = {
      ...base,
      tests: [...base.tests, ...Array.from({ length: count - base.tests.length }, (_, i) =>
        testCase(`historic-${i}`, 'negative', 'read'))],
    };
    const evidence = { ...inputEvidence(), currentPolicy };
    const { runner, starts, artifactStore } = await makeRunner([
      { kind: 'revision', policy: proposal({ ...currentPolicy, trigger: { const: false } }), changeSummary: 'bad trigger', evidenceUsed: ['label-1'], suggestedEnforcement: null },
      { kind: 'revision', policy: proposal(currentPolicy), changeSummary: 'fixed trigger', evidenceUsed: ['label-1'], suggestedEnforcement: null },
    ], evidence);
    expect((await runner.run(TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(2);
    for (const start of starts as { inputPayload: string; systemPrompt: string }[]) {
      const rawBase = start.inputPayload.split('\n\n<pd_generation_report>')[0] ?? '';
      const input = JSON.parse(rawBase);
      expect(input.currentRule.tests).toEqual(currentPolicy.tests);
      expect(input.labeledCases).toEqual(evidence.labelCases);
      expect(input).not.toHaveProperty('ruleTests');
      expect(start.systemPrompt).toContain('currentRule.tests');
      expect(start.systemPrompt).toContain('labeledCases');
    }
    const [artifact] = await artifactStore.listBySourceTaskId(TASK_ID);
    expect(artifact?.validationStatus).toBe('pending');
    expect(JSON.parse(artifact?.contentJson ?? '{}').rulePolicy).toEqual(currentPolicy);
  });

  it('revises once after a failing labeled case and includes the fresh round report', async () => {
    const base = basePolicy();
    const bad = basePolicy({ trigger: { const: false }, obligation: { ...base.obligation, customChecks: [{ id: 'previous_round_marker', act: 'verify', question: 'previous round marker?' }] } });
    const { runner, starts } = await makeRunner([
      { kind: 'revision', policy: proposal(bad), changeSummary: 'bad', evidenceUsed: ['label-1'], suggestedEnforcement: null },
      { kind: 'revision', policy: proposal(basePolicy()), changeSummary: 'fixed', evidenceUsed: ['label-1'], suggestedEnforcement: null },
    ]);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(2);
    const second = starts[1] as { inputPayload: string };
    expect(second.inputPayload).toContain('<pd_generation_report>');
    expect(second.inputPayload).toContain('"kind": "test"');
    expect(second.inputPayload).toContain('previousPolicyJson');
    expect(second.inputPayload).toContain('previous_round_marker');
    expect(second.inputPayload).toContain('\\"const\\": false');
  });

  it('feeds each round only its own fresh failure: validation failure then deterministic test failure', async () => {
    const bad = basePolicy({ trigger: { const: false } });
    const { runner, starts } = await makeRunner([
      { kind: 'not-a-refiner-output' },
      { kind: 'revision', policy: proposal(bad), changeSummary: 'bad deterministic revision', evidenceUsed: ['label-1'], suggestedEnforcement: null },
      { kind: 'revision', policy: proposal(basePolicy()), changeSummary: 'fixed', evidenceUsed: ['label-1'], suggestedEnforcement: null },
    ]);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(3);
    const second = (starts[1] as { inputPayload: string }).inputPayload;
    const third = (starts[2] as { inputPayload: string }).inputPayload;
    expect(second).toContain('kind must be revision or no_change');
    expect(third).toContain('"kind": "test"');
    expect(third).not.toContain('kind must be revision or no_change');
  });

  it('exhausts three rounds when every revision fails the labeled case and writes no artifact', async () => {
    const bad = basePolicy({ trigger: { const: false } });
    const output = { kind: 'revision', policy: proposal(bad), changeSummary: 'bad', evidenceUsed: ['label-1'], suggestedEnforcement: null };
    const { runner, artifactStore, starts } = await makeRunner([output, output, output]);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('policy_refinement_failed_after_3_rounds');
    expect(starts).toHaveLength(3);
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
  });

  it('refuses to write the candidate when the source artifact stops being current before commit', async () => {
    const evidence = inputEvidence();
    let prepareInputCalls = 0;
    const staleAfterFirstRead: PolicyRefinerInputProvider = {
      prepareInput: () => {
        prepareInputCalls += 1;
        return prepareInputCalls === 1
          ? Promise.resolve(evidence)
          : Promise.reject(new Error(`policy_not_current_live:${CURRENT_ARTIFACT_ID}`));
      },
      prepare: () => Promise.resolve({
        sessions: [],
        host: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
      }),
    };
    const { runner, artifactStore } = await makeRunner([
      { kind: 'revision', policy: proposal(basePolicy()), changeSummary: 'candidate', evidenceUsed: ['label-1'], suggestedEnforcement: null },
    ], evidence, staleAfterFirstRead);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('policy_not_current_live');
    expect(prepareInputCalls).toBe(2);
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
  });

  it('invalidates the candidate without writing when the permanent label-case set changes during execution', async () => {
    const evidence = inputEvidence();
    let prepareInputCalls = 0;
    const changedCasesAfterFirstRead: PolicyRefinerInputProvider = {
      prepareInput: () => {
        prepareInputCalls += 1;
        if (prepareInputCalls === 1) return Promise.resolve(evidence);
        return Promise.resolve({
          ...evidence,
          labelCases: [
            ...evidence.labelCases,
            {
              caseId: 'case-added-during-run',
              labelId: 'label-added-during-run',
              facts: facts('write'),
              expect: 'trigger',
              description: 'Owner added this case while the model was running',
            },
          ],
        });
      },
      prepare: () => Promise.resolve({
        sessions: [],
        host: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
      }),
    };
    const { runner, artifactStore } = await makeRunner([
      { kind: 'revision', policy: proposal(basePolicy()), changeSummary: 'candidate', evidenceUsed: ['label-1'], suggestedEnforcement: null },
    ], evidence, changedCasesAfterFirstRead);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('policy_refiner_label_cases_changed');
    expect(prepareInputCalls).toBe(2);
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
  });

  it('increments the version beyond an already written candidate in the same lineage', async () => {
    const output = { kind: 'revision', policy: proposal(basePolicy()), changeSummary: 'first', evidenceUsed: ['label-1'], suggestedEnforcement: null };
    const secondOutput = structuredClone(output);
    const first = await makeRunner([output]);
    await first.runner.run(TASK_ID);
    const secondTaskId = 'policy-refiner-task-002';
    const firstTask = task();
    const secondManager = installFencedLeaseMock({
      acquireLease: vi.fn().mockResolvedValue({ ...firstTask, taskId: secondTaskId }),
      getTask: vi.fn().mockImplementation((id: string) => Promise.resolve(id === secondTaskId ? { ...firstTask, taskId: secondTaskId } : null)),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({ runs: [], degradedRuns: [] }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      markTaskNeedsHumanReview: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    }) as unknown as RuntimeStateManager;
    Object.defineProperty(secondManager, 'commitPIArtifactAndFinalize', {
      value: vi.fn().mockImplementation(async (input: {
        readonly resultRef: string;
        readonly artifact: Parameters<MemoryPIArtifactStore['upsertArtifact']>[0];
      }) => {
        const artifact = await first.artifactStore.upsertArtifact(input.artifact);
        return { artifact, task: { ...firstTask, taskId: secondTaskId, status: 'succeeded', resultRef: input.resultRef }, resultRef: input.resultRef };
      }),
    });
    const starts: unknown[] = [];
    const runtimeAdapter = new TestDoubleRuntimeAdapter({
      onStartRun: (input) => {
        starts.push(input);
        return { runId: 'run-second', runtimeKind: 'test-double', startedAt: new Date().toISOString() };
      },
      onFetchOutput: () => ({ runId: 'run-second', payload: structuredClone(secondOutput) }),
    });
    const second = new PolicyRefinerRunner({
      stateManager: secondManager,
      runtimeAdapter,
      eventEmitter: { emitTelemetry: vi.fn() },
      artifactStore: first.artifactStore,
      refinerEvidence: provider(inputEvidence()),
    }, { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 1, timeoutMs: 1000 });
    const result = await second.run(secondTaskId);
    expect(result.status).toBe('succeeded');
    const artifacts = await first.artifactStore.listBySourceTaskId(secondTaskId);
    const content = JSON.parse(artifacts[0]?.contentJson ?? '{}') as { meta?: { versionSequence?: number } };
    expect(content.meta?.versionSequence).toBe(4);
  });

  it('feeds label_case_not_evaluable back when the candidate references facts missing from the label snapshot', async () => {
    const candidate = basePolicy({ trigger: { and: [
      { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
      { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 1 } },
    ] } });
    const { runner, starts } = await makeRunner([
      { kind: 'revision', policy: proposal(candidate), changeSummary: 'bad', evidenceUsed: ['label-1'], suggestedEnforcement: null },
      { kind: 'revision', policy: proposal(basePolicy()), changeSummary: 'fixed', evidenceUsed: ['label-1'], suggestedEnforcement: null },
    ]);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(2);
    expect((starts[1] as { inputPayload: string }).inputPayload).toContain('label_case_not_evaluable');
  });
});

// Regression for the audited P0: the deterministic no-regression gate must refuse
// weakening candidates through the real PolicyRefinerRunner path, not only when
// assessPolicyRevision is called directly.
describe('PolicyRefinerRunner refuses audited weakening candidates', () => {
  async function expectRefused(candidate: unknown, expectedKind: string, evidence = inputEvidence()): Promise<void> {
    const output = { kind: 'revision', policy: candidate, changeSummary: 'weakening candidate', evidenceUsed: ['label-1'], suggestedEnforcement: null };
    const { runner, artifactStore } = await makeRunner([output, output, output], evidence);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('policy_refinement_failed_after_3_rounds');
    expect(result.failureReason).toContain(expectedKind);
    await expect(artifactStore.listBySourceTaskId(TASK_ID)).resolves.toHaveLength(0);
  }

  it('C1: a not(known(...)) kill-switch conjoined into the trigger never reaches a challenger artifact', async () => {
    const candidate = basePolicy({ trigger: { and: [basePolicy().trigger, { not: { known: 'action.tool' } }] } });
    await expectRefused(proposal(candidate), 'known_fact_uncovered');
  });

  it('C2: widened extraExemptPrefixes are refused', async () => {
    await expectRefused({ ...proposal(basePolicy()), extraExemptPrefixes: ['src/'] }, 'unknown policy proposal fields: extraExemptPrefixes');
  });

  it.each([
    ['version', 2],
    ['principleId', 'other-principle'],
    ['appliesTo', ['execute']],
    ['messages', { why: 'replacement' }],
    ['tests', []],
    ['suggestedEnforcement', { start: 'block' }],
  ] as const)('cannot submit static policy field %s through the model contract', async (key, value) => {
    await expectRefused({ ...proposal(basePolicy()), [key]: value }, `unknown policy proposal fields: ${key}`);
  });

  it('rejects duplicate IDs in added tests and reserved Owner label IDs via existing gates', async () => {
    const added = testCase('new-positive', 'positive', 'write');
    await expectRefused(proposal(basePolicy(), [added, added]), 'duplicate case id');
    await expectRefused(proposal(basePolicy(), [testCase('label_fake', 'positive', 'write')]), 'test_id_reserved');
  });

  it('C3: a hollowed obligation (acts shrink, checks dropped, cross-check off) is refused', async () => {
    const hollowed = basePolicy({
      obligation: {
        ...basePolicy().obligation,
        acts: ['clarify'],
        customChecks: [],
        scope: { enforce: false },
        requireEvidenceCrossCheck: false,
      },
    });
    await expectRefused(proposal(hollowed), 'obligation_weakened');
  });

  it('C4: swapping the source case origin for a fabricated source case is refused', async () => {
    const candidate = basePolicy({
      tests: [
        ...basePolicy().tests.map((test) => (test.id === 'source-1' ? { ...test, origin: 'positive' as const } : test)),
        { id: 'src-fake', origin: 'source', description: 'fabricated source', facts: facts('write'), expect: 'trigger' },
      ],
    });
    await expectRefused(proposal(candidate, candidate.tests.filter(test => test.id === 'source-1' || test.id === 'src-fake')), 'duplicate case id');
  });

  it('C5: a known(...) conjunct that bypasses a no_trigger label case via a fact only the rule tests carry is refused', async () => {
    const withExtraFact = basePolicy({
      tests: basePolicy().tests.map((test) => ({ ...test, facts: { ...test.facts, 'session.hasWrites': true } })),
    });
    const candidate = basePolicy({
      trigger: { and: [basePolicy().trigger, { known: 'session.hasWrites' }] },
      tests: withExtraFact.tests,
    });
    const evidence = inputEvidence();
    const evidenceWithoutLabelFact: PolicyRefinerInputEvidence = {
      ...evidence,
      currentPolicy: withExtraFact,
      labelCases: [{ caseId: 'case-fp', labelId: 'lbl-fp', facts: facts('read'), expect: 'no_trigger', description: 'Owner false positive' }],
    };
    await expectRefused(proposal(candidate), 'known_fact_uncovered', evidenceWithoutLabelFact);
  });

  it('a legitimate narrowing candidate still succeeds and writes the challenger artifact', async () => {
    const withTools = basePolicy({
      trigger: { and: [
        { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
        { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
      ] },
      tests: [
        { id: 'source-1', origin: 'source', description: 'the original incident', facts: { 'action.kind': 'write', 'session.writeTargets': 4, 'action.tool': 'apply_patch' }, expect: 'trigger' },
        { id: 'pos-1', origin: 'positive', description: 'a typical call', facts: { 'action.kind': 'write', 'session.writeTargets': 5, 'action.tool': 'write_file' }, expect: 'trigger' },
        { id: 'pos-2', origin: 'positive', description: 'another big change', facts: { 'action.kind': 'write', 'session.writeTargets': 12, 'action.tool': 'apply_patch' }, expect: 'trigger' },
        { id: 'neg-1', origin: 'negative', description: 'small change', facts: { 'action.kind': 'write', 'session.writeTargets': 1, 'action.tool': 'write_file' }, expect: 'no_trigger' },
        { id: 'neg-2', origin: 'negative', description: 'read-only call', facts: { 'action.kind': 'read', 'session.writeTargets': 30, 'action.tool': 'read_file' }, expect: 'no_trigger' },
      ],
    });
    const narrowed = basePolicy({
      trigger: { and: [
        { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
        { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
        { in: { fact: 'action.tool' }, list: { const: ['write_file', 'apply_patch', 'edit'] } },
      ] },
      tests: [
        ...withTools.tests,
        { id: 'pos-narrow', origin: 'positive', description: 'edited file still triggers', facts: { 'action.kind': 'write', 'session.writeTargets': 20, 'action.tool': 'edit' }, expect: 'trigger' },
      ],
    });
    const evidence: PolicyRefinerInputEvidence = {
      ...inputEvidence({ 'action.kind': 'write', 'session.writeTargets': 8, 'action.tool': 'write_file' }),
      currentPolicy: withTools,
    };
    const { runner, artifactStore } = await makeRunner([{ kind: 'revision', policy: proposal(narrowed, narrowed.tests.slice(withTools.tests.length)), changeSummary: 'narrow to tools the rule governs', evidenceUsed: ['label-1'], suggestedEnforcement: null }], evidence);
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded');
    const artifacts = await artifactStore.listBySourceTaskId(TASK_ID);
    expect(artifacts).toHaveLength(1);
    const content = JSON.parse(artifacts[0]?.contentJson ?? '{}') as { rulePolicy?: { trigger?: unknown } };
    expect(JSON.stringify(content.rulePolicy?.trigger)).toContain('action.tool');
  });
});
