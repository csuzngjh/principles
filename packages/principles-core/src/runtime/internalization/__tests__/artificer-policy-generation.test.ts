import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ArtificerRunner, type ArtificerRunnerDeps } from '../artificer-runner.js';
import { DefaultArtificerValidator } from '../artificer-output.js';
import { MemoryPIArtifactStore } from '../pi-artifact-store.js';
import { createPITaskDiagnosticJson } from '../pitask-metadata.js';
import type { BehaviorExamplePack } from '../behavior-example-pack.js';
import type { PolicyGenerationEvidenceProvider } from '../artificer-policy-generation.js';
import { ArtificerPolicyGenerationOutputSchema, assessPolicyDraft, renderArtificerPolicyPrompt, revisionReportText } from '../artificer-policy-generation.js';
import { validateRulePolicyArtifactContent } from '../rule-policy/policy-artifact.js';
import { RulePolicyModelOutputSchema } from '../rule-policy/policy-model-output-schema.js';
import type { RulePolicyV2 } from '../rule-policy/rule-policy.js';
import { FACT_CATALOG } from '../rule-policy/fact-catalog.js';
import { COGNITIVE_ACTS } from '../rule-policy/cognitive-acts.js';
import type { ReplayTimelineCall } from '../rule-policy/policy-replay.js';
import type { TaskRecord } from '../../task-status.js';
import type { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { TestDoubleRuntimeAdapter } from '../../adapter/test-double-runtime-adapter.js';
import { PDRuntimeError } from '../../error-categories.js';
import { installFencedLeaseMock } from '../../__tests__/fixtures/fenced-state-manager.js';

const SCRIBE_TASK_ID = 'scribe-policy-001';
const ARTIFICER_TASK_ID = 'artificer-policy-001';
const SCRIBE_ARTIFACT_ID = 'pi-art-scribe-policy-001';

function facts(kind: string): { readonly 'action.kind': string } {
  return { 'action.kind': kind };
}

function testCase(input: { id: string; origin: 'source' | 'positive' | 'negative'; kind: string; expectTrigger: boolean }) {
  return { id: input.id, origin: input.origin, description: `${input.origin} ${input.id}`, facts: facts(input.kind), expect: input.expectTrigger ? 'trigger' as const : 'no_trigger' as const };
}

function policy(overrides: Partial<RulePolicyV2> = {}): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'model-must-not-win',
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
      testCase({ id: 'source-model', origin: 'source', kind: 'read', expectTrigger: true }),
      testCase({ id: 'positive-a', origin: 'positive', kind: 'write', expectTrigger: true }),
      testCase({ id: 'positive-b', origin: 'positive', kind: 'write', expectTrigger: true }),
      testCase({ id: 'negative-a', origin: 'negative', kind: 'read', expectTrigger: false }),
      testCase({ id: 'negative-b', origin: 'negative', kind: 'search', expectTrigger: false }),
    ],
    ...overrides,
  };
}

function call(sequence: number, kind: string): ReplayTimelineCall {
  return {
    sequence,
    toolCallId: sequence,
    input: {
      action: { toolName: 'edit', normalizedPath: 'src/a.ts', paramsSummary: {}, canonicalKind: 'write', targetPaths: ['src/a.ts'] },
      workspace: { isRiskPath: false },
      session: { sessionId: `s${sequence}` },
      evolution: { epTier: 0 },
      derived: { estimatedLineChanges: 1, bashRisk: 'normal' },
    },
    facts: facts(kind),
  };
}

function evidenceProvider(): PolicyGenerationEvidenceProvider {
  const sourceCase = { id: 'source-1', origin: 'source' as const, description: 'PD reconstructed source case', facts: facts('write'), expect: 'trigger' as const };
  return {
    prepareSource: () => Promise.resolve({ sourceCase }),
    prepare: () => Promise.resolve({
      sourceCase,
      sessions: [
        { sessionId: 's1', calls: [call(1, 'write')] },
        { sessionId: 's2', calls: [call(2, 'read')] },
        { sessionId: 's3', calls: [call(3, 'read')] },
        { sessionId: 's4', calls: [call(4, 'read')] },
      ],
      host: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
    }),
  };
}

function pack(): BehaviorExamplePack {
  const ruleContext = {
    version: 2 as const,
    history: { status: 'available' as const, truncated: false, calls: [] },
    facts: { priorReadOfTarget: 'unknown' as const, readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null },
  };
  return {
    sourceNegativeCase: { caseId: 'negative-1', kind: 'negative', toolName: 'edit', params: { path: 'src/a.ts' }, expectedDecision: 'block', ruleContext },
    ownerDesiredOutcome: 'verify writes',
    positiveCounterexamples: [
      { caseId: 'positive-1', kind: 'positive', toolName: 'read', params: { path: 'src/a.ts' }, expectedDecision: 'allow', ruleContext },
    ],
    evidenceRefs: ['pain:1', 'tool_call:1'],
    redactionNotes: [],
  };
}

function task(kind: 'scribe' | 'artificer'): TaskRecord {
  return {
    taskId: kind === 'scribe' ? SCRIBE_TASK_ID : ARTIFICER_TASK_ID,
    taskKind: kind,
    status: kind === 'scribe' ? 'succeeded' : 'pending',
    attemptCount: kind === 'scribe' ? 1 : 0,
    maxAttempts: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    diagnosticJson: createPITaskDiagnosticJson({
      dependencyTaskIds: kind === 'artificer' ? [SCRIBE_TASK_ID] : [],
      channel: kind === 'artificer' ? 'prompt' : 'code_tool_hook',
      timeoutMs: 300000,
      inputArtifactRefs: [],
      outputArtifactRefs: [],
    }),
  };
}

function stateManager(): RuntimeStateManager {
  const artificer = task('artificer');
  const scribe = task('scribe');
  return installFencedLeaseMock({
    acquireLease: vi.fn().mockResolvedValue(artificer),
    getTask: vi.fn().mockImplementation((id: string) => Promise.resolve(id === ARTIFICER_TASK_ID ? artificer : id === SCRIBE_TASK_ID ? scribe : null)),
    getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({ runs: [], degradedRuns: [] }),
    updateRunOutput: vi.fn().mockResolvedValue(undefined),
    markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
    markTaskFailed: vi.fn().mockResolvedValue(undefined),
    markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
    markTaskNeedsHumanReview: vi.fn().mockResolvedValue(undefined),
    getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
  }) as unknown as RuntimeStateManager;
}

async function makeRunner(outputs: readonly unknown[]) {
  const artifactStore = new MemoryPIArtifactStore();
  await artifactStore.upsertArtifact({
    artifactId: SCRIBE_ARTIFACT_ID,
    artifactKind: 'principle',
    sourceTaskId: SCRIBE_TASK_ID,
    sourcePrincipleId: 'principle-001',
    lineageArtifactIds: [],
    validationStatus: 'validated',
    contentJson: JSON.stringify({ principleDraft: { title: 'Verify writes', statement: 'Verify every write.' }, intentContract: { ownerIntent: 'verify writes' } }),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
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
  const deps: ArtificerRunnerDeps = {
    stateManager: manager,
    runtimeAdapter,
    eventEmitter: { emitTelemetry: vi.fn() },
    artifactStore,
    validator: new DefaultArtificerValidator(),
    behaviorExamplePack: pack(),
    policyEvidence: evidenceProvider(),
    factRequests,
  };
  return {
    artifactStore,
    starts,
    manager,
    factRequests,
    runner: new ArtificerRunner(deps, { owner: 'test', runtimeKind: 'artificer', pollIntervalMs: 1, timeoutMs: 1000 }),
  };
}


describe('RulePolicy model output enforcement contract', () => {
  it('does not ask the model for policy.suggestedEnforcement', () => {
    expect(Object.hasOwn(RulePolicyModelOutputSchema.properties, 'suggestedEnforcement')).toBe(false);
    expect(JSON.stringify(ArtificerPolicyGenerationOutputSchema)).not.toContain('"suggestedEnforcement"');
  });
});

describe('P-5 prompt rendering', () => {
  it('matches the verbatim template after only the two registry placeholders are rendered', () => {
    const template = fs.readFileSync(path.resolve(process.cwd(), 'src/runtime/internalization/__tests__/fixtures/artificer-p5-template.txt'), 'utf8');
    const renderedFacts = Object.values(FACT_CATALOG).map((fact) => `- ${fact.id} (${fact.type}): ${fact.label.en}${fact.enumValues === undefined ? '' : `; values: ${fact.enumValues.join(', ')}`}`).join(String.fromCharCode(10));
    const acts = Object.values(COGNITIVE_ACTS).map((act) => `- ${act.id}: ${act.text.en.oneLine}`).join(String.fromCharCode(10));
    const expected = template
      .replace('{for each fact: - {id} ({type}): {en label}{; values: ... if enum}}', renderedFacts)
      .replace('{for each act: - {id}: {en.oneLine}}', acts);
    const rendered = renderArtificerPolicyPrompt();
    expect(rendered).toBe(expected);
    expect(rendered).not.toContain('function evaluate');
    expect(rendered).not.toContain('"suggestedEnforcement"');
    expect(rendered).not.toContain('PD fills in the source facts');
    expect(rendered).toContain('Trigger syntax quick reference');
    expect(rendered).toContain('return unsupported instead of using placeholder or meaningless expression nodes');
    for (const fact of Object.values(FACT_CATALOG)) expect(rendered).toContain(`- ${fact.id} (${fact.type}):`);
    for (const act of Object.values(COGNITIVE_ACTS)) expect(rendered).toContain(`- ${act.id}:`);
  });
});

describe('Artificer RulePolicy generation loop', () => {
  it('accepts a valid policy, overrides model source facts, and writes the artifact envelope', async () => {
    const { runner, artifactStore, starts } = await makeRunner([{ kind: 'policy', policy: policy(), rationale: 'write policy' }]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('succeeded');
    const artifacts = await artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID);
    expect(artifacts).toHaveLength(1);
    const content = validateRulePolicyArtifactContent(JSON.parse(artifacts[0]?.contentJson ?? ''));
    expect(content.ok).toBe(true);
    if (content.ok) {
      expect(content.content.rulePolicy.principleId).toBe('principle-001');
      expect(content.content.rulePolicy.tests.find((test) => test.origin === 'source')?.facts).toEqual(facts('write'));
      expect(content.content.ruleLineageId).toBe(artifacts[0]?.artifactId);
      expect(content.content.inputContract).toMatchObject({
        hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true, exemptPrefixes: ['.principles/modes/'] },
        sourceEvidenceRefs: ['pain:1', 'tool_call:1'],
      });
      expect(content.content.generationReport.warnings).toEqual([
        expect.objectContaining({ kind: 'sample_insufficient', sampleSize: 4 }),
      ]);
      expect(content.content.generationReport.final.replay).toMatchObject({
        judgementTriggerApplicableJudgements: 4,
        judgementTriggerShare: 0.25,
      });
    }
    const input = starts[0] as { inputPayload: string; systemPrompt: string; outputSchemaRef: string };
    expect(input.outputSchemaRef).toBe('artificer-policy-output');
    expect(input.systemPrompt).not.toContain('function evaluate');
    expect(input.systemPrompt).toContain('action.kind');
    expect(input.inputPayload).toContain('workspaceStrictness');
  });



  it('fills PD default enforcement before validation, so an invalid model-authored combination does not waste a round', async () => {
    const invalidEnforcement = { start: 'block' as const, escalateAfterReminders: 2, waiverQuota: 3 };
    const { runner, artifactStore, starts } = await makeRunner([{ kind: 'policy', policy: policy({ suggestedEnforcement: invalidEnforcement }), rationale: 'write policy' }]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(1);
    const artifacts = await artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID);
    const content = validateRulePolicyArtifactContent(JSON.parse(artifacts[0]?.contentJson ?? ''));
    expect(content.ok).toBe(true);
    if (content.ok) {
      expect(content.content.rulePolicy.suggestedEnforcement).toEqual({ start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 });
    }
  });

  it('still rejects an every-write trigger once the judgement-rate sample is sufficient', async () => {
    const sourceCase = { id: 'source-1', origin: 'source' as const, description: 'PD reconstructed source case', facts: facts('write'), expect: 'trigger' as const };
    const sessions = Array.from({ length: 30 }, (_, index) => ({ sessionId: `broad-${index + 1}`, calls: [call(index + 1, 'write')] }));
    const provider: PolicyGenerationEvidenceProvider = {
      prepareSource: () => Promise.resolve({ sourceCase }),
      prepare: () => Promise.resolve({ sourceCase, sessions, host: { exemptPrefixes: [], hasDesignGate: true, hasAdvisoryChannel: true } }),
    };
    const assessment = await assessPolicyDraft({
      rawPolicy: policy(),
      evidenceProvider: provider,
      evidenceRefs: ['tool_call:1'],
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(assessment.ok).toBe(false);
    expect(assessment.failures.map((failure) => failure.kind)).toContain('trigger_budget');
    expect(assessment.failures.find((failure) => failure.kind === 'trigger_budget')?.summary).toContain('judgementTriggerShare 1');
    expect(assessment.replay?.judgementTriggerApplicableJudgements).toBe(30);
  });


  it('includes the trigger syntax cheat sheet in revision reports', () => {
    const report = revisionReportText({ ok: false, failures: [], warnings: [] }, 'medium', { version: 2 });
    const parsed = JSON.parse(report.slice(report.indexOf('{'), report.lastIndexOf('}') + 1)) as {
      triggerSyntaxCheatSheet?: { items?: readonly { name: string; example: string }[] };
    };
    const items = parsed.triggerSyntaxCheatSheet?.items ?? [];
    expect(items.map((item) => item.name)).toEqual(expect.arrayContaining([
      'boolean fact',
      'comparison',
      'logic composition',
      'command class membership',
      'history count',
      'known fact',
    ]));
    expect(items.find((item) => item.name === 'boolean fact')?.example).toBe('{"fact":"session.hasWrites"}');
    expect(items.find((item) => item.name === 'history count')?.example).toContain('"tool"');
    expect(items.find((item) => item.name === 'history count')?.example).toContain('"window":10');
  });

  it('caps the previous policy JSON at exactly 20000 characters and marks truncation', () => {
    const report = revisionReportText({ ok: false, failures: [], warnings: [] }, 'medium', { version: 2, padding: 'x'.repeat(21000) });
    const parsed = JSON.parse(report.slice(report.indexOf('{'), report.lastIndexOf('}') + 1)) as {
      previousPolicyJson: { text: string; truncated: boolean; maxCharacters: number };
    };
    expect(parsed.previousPolicyJson.truncated).toBe(true);
    expect(parsed.previousPolicyJson.maxCharacters).toBe(20000);
    expect(parsed.previousPolicyJson.text).toHaveLength(20000);
    expect(parsed.previousPolicyJson.text.endsWith('...[truncated]')).toBe(true);
  });

  it('revises after an invalid first output and includes that exact policy JSON in round two', async () => {
    const invalidPolicy = { version: 2, tests: 'not-an-array', trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } } };
    const { runner, starts } = await makeRunner([{ kind: 'policy', policy: invalidPolicy, rationale: 'first' }, { kind: 'policy', policy: policy(), rationale: 'write policy' }]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(2);
    const second = starts[1] as { inputPayload: string };
    expect(second.inputPayload).toContain('<pd_generation_report>');
    expect(second.inputPayload).toContain('"kind": "validation"');
    expect(second.inputPayload).toContain('previousPolicyJson');
    expect(second.inputPayload).toContain('not-an-array');
  });

  it('exhausts three failed rounds into terminal failed without artifact', async () => {
    const { runner, artifactStore, starts } = await makeRunner([{ bad: 1 }, { bad: 2 }, { bad: 3 }]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('policy_generation_failed_after_3_rounds');
    expect(starts).toHaveLength(3);
    await expect(artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID)).resolves.toHaveLength(0);
  });

  // communicate is in the schema vocabulary (#3005) but no RuleHost input can carry it, so the
  // fixed matrix has nothing to judge: a communicate-only draft must be refused with the named
  // reason in every revision round, never stored.
  it('refuses a communicate-only draft every round with policy_kind_not_evaluable', async () => {
    const communicateDraft = () => policy({
      appliesTo: ['communicate'],
      trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'communicate' } },
      tests: [
        { id: 'source-comm', origin: 'source', description: 'the incident', facts: facts('communicate'), expect: 'trigger' },
        { id: 'positive-comm-1', origin: 'positive', description: 'typical', facts: facts('communicate'), expect: 'trigger' },
        { id: 'positive-comm-2', origin: 'positive', description: 'typical', facts: facts('communicate'), expect: 'trigger' },
        { id: 'negative-write-1', origin: 'negative', description: 'unrelated', facts: facts('write'), expect: 'no_trigger' },
        { id: 'negative-write-2', origin: 'negative', description: 'unrelated', facts: facts('write'), expect: 'no_trigger' },
      ],
    });
    const { runner, artifactStore, starts } = await makeRunner([
      { kind: 'policy', policy: communicateDraft(), rationale: 'communicate policy' },
      { kind: 'policy', policy: communicateDraft(), rationale: 'communicate policy' },
      { kind: 'policy', policy: communicateDraft(), rationale: 'communicate policy' },
    ]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('policy_generation_failed_after_3_rounds');
    for (const start of starts.slice(1)) {
      const input = start as { inputPayload: string };
      expect(input.inputPayload).toContain('policy_kind_not_evaluable:communicate');
    }
    await expect(artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID)).resolves.toHaveLength(0);
  });


  it('rejects an unsupported reason contradicted by the fact catalog and puts the reason code into revision', async () => {
    const unsupported = { kind: 'unsupported', reasonCode: 'fact_unavailable', explanation: 'Missing action.commandClasses and action.bashRisk.', factRequest: { observe: 'command classes', why: 'needed', possibleSource: 'exec parser' } };
    const { runner, starts, artifactStore } = await makeRunner([unsupported, { kind: 'policy', policy: policy(), rationale: 'write policy' }]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(starts).toHaveLength(2);
    const second = starts[1] as { inputPayload: string };
    expect(second.inputPayload).toContain('unsupported_reason_contradicted_by_catalog');
    expect(second.inputPayload).toContain('action.commandClasses');
    await expect(artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID)).resolves.toHaveLength(1);
  });

  it('does not treat the ordinary English word history as the catalog fact id', async () => {
    const unsupported = {
      kind: 'unsupported',
      reasonCode: 'fact_unavailable',
      explanation: 'The source incident is indistinguishable from routine execution even when browser use appeared in history; no fact captures the Owner-declared method constraint.',
      factRequest: { observe: 'Owner-declared method constraints', why: 'needed to separate constrained launches', possibleSource: 'Owner message metadata' },
    };
    const { runner, starts } = await makeRunner([unsupported]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toBe('unsupported:fact_unavailable');
    expect(starts).toHaveLength(1);
  });

  it('does not treat catalog fact mentions in non-fact_unavailable unsupported reasons as contradictions', async () => {
    const unsupported = { kind: 'unsupported', reasonCode: 'not_tool_observable', explanation: 'Even though action.commandClasses exists, this principle governs wording rather than a tool action.' };
    const { runner, starts, artifactStore } = await makeRunner([unsupported]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toBe('unsupported:not_tool_observable');
    expect(starts).toHaveLength(1);
    await expect(artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID)).resolves.toHaveLength(0);
  });

  it('records fact_unavailable as a durable Fact_Request and reaches terminal failed without artifact', async () => {
    const { runner, artifactStore, manager, factRequests } = await makeRunner([{ kind: 'unsupported', reasonCode: 'fact_unavailable', explanation: 'Need command exit state.', factRequest: { observe: 'exit state', why: 'needed for trigger', possibleSource: 'tool result' } }]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBeUndefined();
    expect(result.failureReason).toBe('unsupported:fact_unavailable');
    await expect(artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID)).resolves.toHaveLength(0);
    const markReview = manager.markTaskNeedsHumanReview as unknown as ReturnType<typeof vi.fn>;
    expect(markReview).toHaveBeenCalledTimes(1);
    const reviewCall = markReview.mock.calls[0]?.[0] as { diagnosticJson?: string; failureReason?: string };
    expect(reviewCall.failureReason).toBe('unsupported:fact_unavailable');
    const diagnostic = JSON.parse(reviewCall.diagnosticJson ?? '{}') as {
      pi_metadata?: { humanReviewContext?: { reasonCode?: string; detail?: string } };
      policy_fact_requests?: readonly Record<string, unknown>[];
    };
    expect(diagnostic.pi_metadata?.humanReviewContext?.reasonCode).toBe('unsupported:fact_unavailable');
    expect(diagnostic.pi_metadata?.humanReviewContext?.detail).toBe('Need command exit state.');
    expect(diagnostic.policy_fact_requests).toHaveLength(1);
    expect(diagnostic.policy_fact_requests?.[0]).toMatchObject({
      principleId: 'principle-001',
      observe: 'exit state',
      why: 'needed for trigger',
      possibleSource: 'tool result',
      requestCount: 1,
    });
    expect(factRequests.recordFactRequest).toHaveBeenCalledTimes(1);
    expect(factRequests.recordFactRequest).toHaveBeenCalledWith(expect.objectContaining({
      principleId: 'principle-001',
      observe: 'exit state',
      why: 'needed for trigger',
      possibleSource: 'tool result',
    }));
  });

  it('does not reach needs_human_review when the durable Fact_Request write fails', async () => {
    const { runner, manager, factRequests } = await makeRunner([{ kind: 'unsupported', reasonCode: 'fact_unavailable', explanation: 'Need command exit state.', factRequest: { observe: 'exit state', why: 'needed for trigger', possibleSource: 'tool result' } }]);
    factRequests.recordFactRequest.mockRejectedValueOnce(new PDRuntimeError('storage_unavailable', 'state.db write failed'));
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('storage_unavailable');
    expect(manager.markTaskNeedsHumanReview).not.toHaveBeenCalled();
    expect(manager.markTaskFailed).toHaveBeenCalledWith(
      ARTIFICER_TASK_ID,
      'storage_unavailable',
      expect.stringContaining('state.db write failed'),
      expect.anything(),
      expect.anything(),
    );
  });
});
