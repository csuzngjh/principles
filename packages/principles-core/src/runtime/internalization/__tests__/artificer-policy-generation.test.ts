import { installArtificerPublicationDouble } from '../../__tests__/fixtures/artificer-publication-double.js';
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ArtificerRunner, type ArtificerRunnerDeps } from '../artificer-runner.js';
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

function executeCall(sequence: number, overrides: { readonly kind?: 'execute' | 'agent'; readonly bashRisk?: 'safe' | 'normal' | 'dangerous' | 'unknown'; readonly commandClasses?: readonly string[]; readonly hasWrites?: boolean } = {}): ReplayTimelineCall {
  const kind = overrides.kind ?? 'execute';
  return {
    sequence,
    toolCallId: sequence,
    input: {
      action: { toolName: 'exec', normalizedPath: null, paramsSummary: {}, canonicalKind: kind, targetPaths: [] },
      workspace: { isRiskPath: false },
      session: { sessionId: `exec-s${sequence}` },
      evolution: { epTier: 0 },
      derived: { estimatedLineChanges: 0, bashRisk: overrides.bashRisk ?? 'normal' },
    },
    facts: {
      'action.kind': kind,
      'action.bashRisk': overrides.bashRisk ?? 'normal',
      'action.commandClasses': overrides.commandClasses ?? [],
      'session.hasWrites': overrides.hasWrites ?? false,
    },
  };
}

function factTestCase(input: { readonly id: string; readonly origin: 'source' | 'positive' | 'negative'; readonly testFacts: Record<string, unknown>; readonly expectTrigger: boolean }) {
  return { id: input.id, origin: input.origin, description: `${input.origin} ${input.id}`, facts: input.testFacts, expect: input.expectTrigger ? 'trigger' as const : 'no_trigger' as const };
}

function ownerMethodBroadPolicy(): RulePolicyV2 {
  const positiveFacts = { 'action.kind': 'execute', 'action.bashRisk': 'normal' };
  return policy({
    appliesTo: ['execute', 'agent'],
    trigger: {
      and: [
        { in: { fact: 'action.kind' }, list: { const: ['execute', 'agent'] } },
        { in: { fact: 'action.bashRisk' }, list: { const: ['normal', 'dangerous'] } },
      ],
    },
    obligation: {
      label: 'check owner method constraint',
      acts: ['clarify'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    tests: [
      factTestCase({ id: 'source-exec', origin: 'source', testFacts: positiveFacts, expectTrigger: true }),
      factTestCase({ id: 'positive-dangerous', origin: 'positive', testFacts: { 'action.kind': 'execute', 'action.bashRisk': 'dangerous' }, expectTrigger: true }),
      factTestCase({ id: 'positive-agent', origin: 'positive', testFacts: { 'action.kind': 'agent', 'action.bashRisk': 'normal' }, expectTrigger: true }),
      factTestCase({ id: 'negative-read', origin: 'negative', testFacts: { 'action.kind': 'read', 'action.bashRisk': 'normal' }, expectTrigger: false }),
      factTestCase({ id: 'negative-unknown', origin: 'negative', testFacts: { 'action.kind': 'execute', 'action.bashRisk': 'unknown' }, expectTrigger: false }),
    ],
  });
}

function lowSampleBroadSessions(): readonly { readonly sessionId: string; readonly budgetExclusionReason?: 'source_case_session'; readonly calls: readonly ReplayTimelineCall[] }[] {
  return [
    { sessionId: 'source-session', budgetExclusionReason: 'source_case_session', calls: [executeCall(1)] },
    ...Array.from({ length: 9 }, (_unused, index) => ({ sessionId: `ordinary-${index + 1}`, calls: [executeCall(index + 2)] })),
  ];
}

function configReferencesPolicy(): RulePolicyV2 {
  const triggerFacts = { 'action.kind': 'execute', 'action.commandClasses': ['vcs_commit'], 'session.hasWrites': true };
  return policy({
    appliesTo: ['execute'],
    trigger: {
      and: [
        { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_commit', 'vcs_publish'] } },
        { fact: 'session.hasWrites' },
      ],
    },
    obligation: {
      label: 'inventory shared references',
      acts: ['verify'],
      customChecks: [],
      freshAfter: 'session.lastWriteAt',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    tests: [
      factTestCase({ id: 'source-commit', origin: 'source', testFacts: triggerFacts, expectTrigger: true }),
      factTestCase({ id: 'positive-publish', origin: 'positive', testFacts: { ...triggerFacts, 'action.commandClasses': ['vcs_publish'] }, expectTrigger: true }),
      factTestCase({ id: 'positive-two-targets', origin: 'positive', testFacts: { ...triggerFacts, 'session.writeTargets': 2 }, expectTrigger: true }),
      factTestCase({ id: 'negative-no-writes', origin: 'negative', testFacts: { 'action.kind': 'execute', 'action.commandClasses': ['vcs_commit'], 'session.hasWrites': false }, expectTrigger: false }),
      factTestCase({ id: 'negative-ordinary-exec', origin: 'negative', testFacts: { 'action.kind': 'execute', 'action.commandClasses': [], 'session.hasWrites': true }, expectTrigger: false }),
    ],
  });
}

function configReferencesSessions(): readonly { readonly sessionId: string; readonly budgetExclusionReason?: 'source_case_session'; readonly calls: readonly ReplayTimelineCall[] }[] {
  const triggered = { commandClasses: ['vcs_commit'] as const, hasWrites: true };
  return [
    { sessionId: 'source-session', budgetExclusionReason: 'source_case_session', calls: [executeCall(1, triggered)] },
    { sessionId: 'triggered-session', calls: [executeCall(2, triggered)] },
    ...Array.from({ length: 8 }, (_unused, index) => ({ sessionId: `quiet-${index + 1}`, calls: [executeCall(index + 3, { commandClasses: [], hasWrites: false })] })),
  ];
}

function evidenceProviderFor(sourceCase: ReturnType<typeof factTestCase>, sessions: readonly { readonly sessionId: string; readonly budgetExclusionReason?: 'source_case_session'; readonly calls: readonly ReplayTimelineCall[] }[]): PolicyGenerationEvidenceProvider {
  return {
    prepareSource: () => Promise.resolve({ sourceCase }),
    prepare: () => Promise.resolve({ sourceCase, sessions, host: { exemptPrefixes: [], hasDesignGate: true, hasAdvisoryChannel: true } }),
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
  installArtificerPublicationDouble(manager, artifactStore);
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
  const deps: ArtificerRunnerDeps = {
    stateManager: manager,
    runtimeAdapter,
    eventEmitter: { emitTelemetry: vi.fn() },
    artifactStore,
        behaviorExamplePack: pack(),
    policyEvidence: evidenceProvider(),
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
        judgementTriggerBasis: 'including_source_session',
        judgementTriggerBudgetApplicableJudgements: 4,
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
    expect(assessment.failures.find((failure) => failure.kind === 'trigger_budget')?.summary).toContain('judgementTriggerBudgetShare 1');
    expect(assessment.replay?.judgementTriggerApplicableJudgements).toBe(30);
    expect(assessment.replay?.judgementTriggerBasis).toBe('excluding_source_session');
    expect(assessment.replay?.judgementTriggerBudgetApplicableJudgements).toBe(30);
  });


  it('uses the all-judgement fallback for a small sample and rejects the rep2 broad Owner-method rule', async () => {
    const broad = ownerMethodBroadPolicy();
    const sourceCase = broad.tests.find((test) => test.origin === 'source');
    if (sourceCase === undefined) throw new Error('broad policy source test missing');
    const assessment = await assessPolicyDraft({
      rawPolicy: broad,
      evidenceProvider: evidenceProviderFor(sourceCase, lowSampleBroadSessions()),
      evidenceRefs: ['tool_call:1'],
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(assessment.ok).toBe(false);
    expect(assessment.failures.map((failure) => failure.kind)).toContain('trigger_budget');
    expect(assessment.failures.find((failure) => failure.kind === 'trigger_budget')?.summary).toContain('including_source_session');
    expect(assessment.replay).toMatchObject({
      judgementTriggerBasis: 'including_source_session',
      judgementTriggerBudgetApplicableJudgements: 10,
      judgementTriggerBudgetTriggeredJudgements: 10,
      judgementTriggerBudgetShare: 1,
    });
    expect(assessment.warnings).toEqual([]);
  });

  it('still accepts the config-references rule when the all-judgement fallback share is within budget', async () => {
    const configPolicy = configReferencesPolicy();
    const sourceCase = configPolicy.tests.find((test) => test.origin === 'source');
    if (sourceCase === undefined) throw new Error('config policy source test missing');
    const assessment = await assessPolicyDraft({
      rawPolicy: configPolicy,
      evidenceProvider: evidenceProviderFor(sourceCase, configReferencesSessions()),
      evidenceRefs: ['tool_call:1'],
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(assessment.failures.map((failure) => failure.kind)).not.toContain('trigger_budget');
    expect(assessment.ok).toBe(true);
    expect(assessment.replay).toMatchObject({
      judgementTriggerBasis: 'including_source_session',
      judgementTriggerBudgetApplicableJudgements: 10,
      judgementTriggerBudgetTriggeredJudgements: 2,
      judgementTriggerBudgetShare: 0.2,
    });
    expect(assessment.warnings).toHaveLength(1);
    expect(assessment.warnings[0]).toMatchObject({ kind: 'sample_insufficient', sampleSize: 10 });
    expect(assessment.warnings[0]?.summary).toContain('including_source_session');
    expect(assessment.warnings[0]?.summary).toContain('2/10');
  });

  describe('small-sample trigger budget: only gross over-breadth fails', () => {
    const triggered = { commandClasses: ['vcs_commit'] as const, hasWrites: true };
    const quiet = { commandClasses: [] as readonly string[], hasWrites: false };
    type Sessions = ReturnType<typeof lowSampleBroadSessions>;

    /** One source session holding every judgement: the single-session sample shape. */
    function singleSession(triggeredCount: number, quietCount: number): Sessions {
      const calls = [
        ...Array.from({ length: triggeredCount }, (_unused, index) => executeCall(index + 1, triggered)),
        ...Array.from({ length: quietCount }, (_unused, index) => executeCall(triggeredCount + index + 1, quiet)),
      ];
      return [{ sessionId: 'source-session', budgetExclusionReason: 'source_case_session', calls }];
    }

    /** Source session (one triggered call) plus one ordinary session per remaining judgement. */
    function withOrdinarySessions(ordinaryTriggered: number, ordinaryQuiet: number): Sessions {
      return [
        { sessionId: 'source-session', budgetExclusionReason: 'source_case_session', calls: [executeCall(1, triggered)] },
        ...Array.from({ length: ordinaryTriggered }, (_unused, index) => ({ sessionId: `t-${index}`, calls: [executeCall(index + 2, triggered)] })),
        ...Array.from({ length: ordinaryQuiet }, (_unused, index) => ({ sessionId: `q-${index}`, calls: [executeCall(ordinaryTriggered + index + 2, quiet)] })),
      ];
    }

    async function assess(sessions: Sessions, policyOverride?: RulePolicyV2) {
      const rawPolicy = policyOverride ?? configReferencesPolicy();
      const sourceCase = rawPolicy.tests.find((test) => test.origin === 'source');
      if (sourceCase === undefined) throw new Error('source test missing');
      return assessPolicyDraft({
        rawPolicy,
        evidenceProvider: evidenceProviderFor(sourceCase, sessions),
        evidenceRefs: ['tool_call:1'],
        strictness: 'medium',
        env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
      });
    }

    const kinds = (assessment: Awaited<ReturnType<typeof assess>>) => assessment.failures.map((failure) => failure.kind);

    it('rejects a gross over-breadth single-session sample with a too-broad summary', async () => {
      const assessment = await assess(singleSession(9, 1));
      expect(assessment.ok).toBe(false);
      const summary = assessment.failures.find((failure) => failure.kind === 'trigger_budget')?.summary ?? '';
      expect(summary).toContain('9/10');
      expect(summary).toContain('too broad');
      expect(summary).toContain('including_source_session');
    });

    it('passes the diagnose-escalate round 2 shape (111/173 in one session) with a sample_insufficient warning', async () => {
      const assessment = await assess(singleSession(111, 62));
      expect(kinds(assessment)).not.toContain('trigger_budget');
      expect(assessment.ok).toBe(true);
      expect(assessment.replay).toMatchObject({
        judgementTriggerApplicableJudgements: 0,
        judgementTriggerBasis: 'including_source_session',
        judgementTriggerBudgetApplicableJudgements: 173,
        judgementTriggerBudgetTriggeredJudgements: 111,
      });
      expect(assessment.warnings).toHaveLength(1);
      expect(assessment.warnings[0]).toMatchObject({ kind: 'sample_insufficient', sampleSize: 173 });
      expect(assessment.warnings[0]?.summary).toContain('111/173');
    });

    it('treats a share of exactly 0.75 as not gross (strictly greater is required)', async () => {
      const assessment = await assess(singleSession(15, 5));
      expect(kinds(assessment)).not.toContain('trigger_budget');
      expect(assessment.warnings[0]).toMatchObject({ kind: 'sample_insufficient', sampleSize: 20 });
    });

    it('only warns when fewer than 10 judgements exist, even at full share', async () => {
      const assessment = await assess(singleSession(9, 0));
      expect(kinds(assessment)).not.toContain('trigger_budget');
      expect(assessment.ok).toBe(true);
      expect(assessment.warnings[0]).toMatchObject({ kind: 'sample_insufficient', sampleSize: 9 });
    });

    it('still enforces the strictness budget once the excluding-source sample has 30 judgements (over budget fails)', async () => {
      const assessment = await assess(withOrdinarySessions(10, 20));
      expect(assessment.replay?.judgementTriggerBasis).toBe('excluding_source_session');
      expect(kinds(assessment)).toContain('trigger_budget');
      expect(assessment.failures.find((failure) => failure.kind === 'trigger_budget')?.summary).toContain('exceeds medium budget');
    });

    it('still enforces the strictness budget once the excluding-source sample has 30 judgements (within budget passes)', async () => {
      const assessment = await assess(withOrdinarySessions(5, 25));
      expect(assessment.replay?.judgementTriggerBasis).toBe('excluding_source_session');
      expect(kinds(assessment)).not.toContain('trigger_budget');
      expect(assessment.ok).toBe(true);
      expect(assessment.warnings).toEqual([]);
    });

    it('rejects the rep2 broad Owner-method rule over a gross single-session sample', async () => {
      const broad = ownerMethodBroadPolicy();
      const calls = Array.from({ length: 12 }, (_unused, index) => executeCall(index + 1));
      const assessment = await assess([{ sessionId: 'source-session', budgetExclusionReason: 'source_case_session', calls }], broad);
      expect(kinds(assessment)).toContain('trigger_budget');
    });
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

  it('sends failing rows once on rounds two and three but retains both original failed attempts in the artifact', async () => {
    const good = policy();
    const bad = policy({ tests: good.tests.map((test) =>
      test.origin === 'negative' ? { ...test, facts: facts('write') } : test) });
    const { runner, starts, artifactStore } = await makeRunner([bad, bad, good].map((draft) =>
      ({ kind: 'policy', policy: draft, rationale: 'verify writes' })));
    expect((await runner.run(ARTIFICER_TASK_ID)).status).toBe('succeeded');
    expect(starts).toHaveLength(3);
    const [artifact] = await artifactStore.listBySourceTaskId(ARTIFICER_TASK_ID);
    const content = validateRulePolicyArtifactContent(JSON.parse(artifact?.contentJson ?? ''));
    if (!content.ok) throw new Error('expected validated policy artifact');
    const { attempts } = content.content.generationReport;
    expect(attempts).toHaveLength(2);
    for (const [index, start] of starts.slice(1).entries()) {
      const { inputPayload } = start as { inputPayload: string };
      const [, json] = inputPayload.split('<pd_generation_report>');
      const report = JSON.parse(json?.split('</pd_generation_report>')[0] ?? '') as {
        failures: { kind: string; summary: string; details?: unknown }[];
        test: { results: { id: string; pass: boolean }[] };
      };
      expect(report.test.results).toHaveLength(5);
      const rows = report.test.results.filter((row) => !row.pass);
      expect(rows.map((row) => row.id)).toEqual(['negative-a', 'negative-b']);
      const summary = { kind: 'test', summary: '2 test case(s) failed' };
      expect(report.failures.find((failure) => failure.kind === 'test')).toStrictEqual(summary);
      expect(attempts[index]?.failures).toContainEqual({ ...summary, details: rows });
    }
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


  it('rejects a draft whose trigger requires a kind outside appliesTo even when every appliesTo kind is matrix-evaluable', async () => {
    // WP-A production evidence (artificer-c16cae24): appliesTo write/execute/agent with a
    // trigger requiring action.kind == 'communicate'. Production evaluates applicability
    // before the trigger, so every communicate action is action_kind_not_applicable and
    // the rule can never fire — yet the pre-fix gates passed it 6/6. Generation must fail.
    const c16Shape = {
      version: 2 as const,
      principleId: 'owner_principle',
      appliesTo: ['write', 'execute', 'agent'] as const,
      trigger: {
        and: [
          { cmp: '==' as const, left: { fact: 'action.kind' }, right: { const: 'communicate' } },
          { fact: 'session.hasWrites' },
        ],
      },
      obligation: {
        label: 'pre-delivery coverage check',
        acts: ['verify'] as const,
        customChecks: [],
        freshAfter: 'session' as const,
        scope: { enforce: false },
        requireEvidenceCrossCheck: false,
      },
      suggestedEnforcement: { start: 'observe' as const, escalateAfterReminders: null, waiverQuota: 0 },
      extraExemptPrefixes: [],
      messages: { why: 'completion declarations need coverage reconciliation' },
      tests: [
        { id: 'source-comm', origin: 'source' as const, description: 'the incident', facts: { 'action.kind': 'communicate', 'session.hasWrites': true }, expect: 'trigger' as const },
        { id: 'positive-comm-1', origin: 'positive' as const, description: 'typical', facts: { 'action.kind': 'communicate', 'session.hasWrites': true }, expect: 'trigger' as const },
        { id: 'positive-comm-2', origin: 'positive' as const, description: 'typical', facts: { 'action.kind': 'communicate', 'session.hasWrites': true }, expect: 'trigger' as const },
        { id: 'negative-midtask', origin: 'negative' as const, description: 'unrelated', facts: { 'action.kind': 'communicate', 'session.hasWrites': false }, expect: 'no_trigger' as const },
        { id: 'negative-write', origin: 'negative' as const, description: 'unrelated', facts: { 'action.kind': 'write', 'session.hasWrites': true }, expect: 'no_trigger' as const },
      ],
    };
    const sourceCase = { id: 'source-1', origin: 'source' as const, description: 'PD reconstructed source case', facts: { 'action.kind': 'communicate', 'session.hasWrites': true }, expect: 'trigger' as const };
    const provider: PolicyGenerationEvidenceProvider = {
      prepareSource: () => Promise.resolve({ sourceCase }),
      prepare: () => Promise.resolve({ sourceCase, sessions: [{ sessionId: 's1', calls: [call(1, 'write')] }], host: { exemptPrefixes: [], hasDesignGate: true, hasAdvisoryChannel: true } }),
    };
    const assessment = await assessPolicyDraft({
      rawPolicy: c16Shape,
      evidenceProvider: provider,
      evidenceRefs: ['tool_call:215'],
      strictness: 'medium',
      env: { locale: 'en', platform: 'linux', effectiveExemptPrefixes: [] },
    });
    expect(assessment.ok).toBe(false);
    expect(assessment.failures.map((failure) => failure.kind)).toContain('test');
    const testFailure = assessment.failures.find((failure) => failure.kind === 'test');
    expect(JSON.stringify(testFailure?.details)).toContain('inapplicableInProduction');
    expect(assessment.failures.map((failure) => failure.kind)).toContain('source_case');
    // the negative write case remains a normal pass: applicability only falsifies impossible trigger expectations
    const writeNegative = assessment.test?.results.find((result) => result.id === 'negative-write');
    expect(writeNegative?.pass).toBe(true);
    // Never project away differing evidence, even if marked as a test failure.
    const distinct = { kind: 'test' as const, summary: 'another check', details: ['independent diagnostic'] };
    const report = revisionReportText({ ...assessment, failures: [distinct] }, 'medium');
    expect(report).toContain('independent diagnostic');
    expect(testFailure?.details).toBeDefined();
  });


  it('rejects an unsupported reason contradicted by the fact catalog and puts the reason code into revision', async () => {
    const unsupported = { kind: 'unsupported', reasonCode: 'fact_unavailable', explanation: 'Missing method evidence.', factRequest: { observe: 'Observe action.commandClasses and action.bashRisk.', why: 'needed', possibleSource: 'exec parser' } };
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

  it('accepts an unsupported output that mentions existing facts only to explain why they are insufficient', async () => {
    const unsupported = {
      kind: 'unsupported',
      reasonCode: 'fact_unavailable',
      explanation: 'Facts like action.tool and action.bashRisk exist but cannot express whether the Owner explicitly constrained the method for this task.',
      factRequest: {
        observe: 'Whether the current task has Owner-specified method constraints and whether the pending launch channel matches them.',
        why: 'Needed to distinguish governed launches from routine execution.',
        possibleSource: 'Owner instruction metadata compared with launch-time tool payload.',
      },
    };
    const { runner, starts } = await makeRunner([unsupported]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toBe('unsupported:fact_unavailable');
    expect(starts).toHaveLength(1);
  });

  it('still rejects an unsupported fact request that asks to observe an existing dotted catalog fact', async () => {
    const unsupported = {
      kind: 'unsupported',
      reasonCode: 'fact_unavailable',
      explanation: 'Need a fact.',
      factRequest: { observe: 'Observe action.tool for every execute action.', why: 'The trigger needs it.', possibleSource: 'tool payload' },
    };
    const { runner, starts } = await makeRunner([unsupported, unsupported, unsupported]);
    const result = await runner.run(ARTIFICER_TASK_ID);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('unsupported_reason_contradicted_by_catalog: action.tool');
    expect(starts).toHaveLength(3);
  });

  it('rejects quoted history in factRequest.observe but not the unquoted ordinary word', async () => {
    const quoted = {
      kind: 'unsupported',
      reasonCode: 'fact_unavailable',
      explanation: 'Need history.',
      factRequest: { observe: 'Observe `history` for this action.', why: 'The trigger needs it.', possibleSource: 'trajectory' },
    };
    const rejected = await makeRunner([quoted]);
    const rejectedResult = await rejected.runner.run(ARTIFICER_TASK_ID);
    expect(rejectedResult.failureReason).toContain('unsupported_reason_contradicted_by_catalog: history');

    const unquoted = {
      kind: 'unsupported',
      reasonCode: 'fact_unavailable',
      explanation: 'Need Owner constraints.',
      factRequest: { observe: 'Whether prior task history contains an Owner-specified method constraint.', why: 'Needed for scoping.', possibleSource: 'instruction metadata' },
    };
    const accepted = await makeRunner([unquoted]);
    const acceptedResult = await accepted.runner.run(ARTIFICER_TASK_ID);
    expect(acceptedResult.failureReason).toBe('unsupported:fact_unavailable');
    expect(accepted.starts).toHaveLength(1);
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
