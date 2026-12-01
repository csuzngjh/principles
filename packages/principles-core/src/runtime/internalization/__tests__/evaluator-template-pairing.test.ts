import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EvaluatorRunner } from '../evaluator-runner.js';
import { DefaultEvaluatorValidator } from '../evaluator-output.js';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { StoreEventEmitter } from '../../store/event-emitter.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { createPITaskDiagnosticJson } from '../pitask-metadata.js';
import { createProductionGateDeps } from '../../activation/production-gate-deps.js';
import { buildToolSemanticRegistry } from '../tool-semantic-registry.js';
import type { GoldenTraceCase } from '../../golden-trace.js';
import type { PDRuntimeAdapter } from '../../runtime-protocol.js';
import type { ArtificerHostSemanticContext } from '../artificer-prompt-builder.js';

const ARTIFICER = 'pairing-artificer';
const EVALUATOR = 'pairing-evaluator';
const ARTIFACT = 'pairing-artifact';
const HOST: ArtificerHostSemanticContext = {
  hostKinds: ['openclaw'], tools: [{ rawToolName: 'write', canonicalKind: 'write' }],
};
function registryFor(host: ArtificerHostSemanticContext) {
  const build = buildToolSemanticRegistry(host.tools);
  if (!build.ok) throw new Error('pairing registry must build');
  return build.registry;
}
const RULE = 'function evaluate(input) { if (input.action.targetEvidence === "structured_path" && input.action.normalizedPath === "/etc/passwd") return { decision: "block", matched: true, reason: "risk" }; if (input.action.canonicalKind === "write" && input.context && input.context.history.status === "available" && !input.context.history.truncated && input.context.facts.priorReadOfTarget === "no") return { decision: "block", matched: true, reason: "read first" }; return { decision: "allow", matched: false, reason: "safe" }; }';
let workspaceDir: string;
let state: RuntimeStateManager;
let artifactConnection: SqliteConnection;
let emitter: StoreEventEmitter;
let events: { eventType: string; payload: Record<string, unknown> }[];

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-template-pairing-'));
  state = new RuntimeStateManager({ workspaceDir });
  await state.initialize();
  artifactConnection = new SqliteConnection(workspaceDir);
  emitter = new StoreEventEmitter();
  events = [];
  emitter.onTelemetry((event) => events.push({ eventType: event.eventType, payload: event.payload }));
});
afterEach(async () => {
  await state.close();
  artifactConnection.close();
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

function positive(caseId: string, toolName: string, params: Record<string, unknown>): GoldenTraceCase {
  return { caseId, kind: 'positive', toolName, params, expectedDecision: 'allow' };
}

function writeHistoryOwnerCases(outcome: 'success' | 'failure', positiveRowPath: string | null): GoldenTraceCase[] {
  const target = '/workspace/right.ts';
  const facts = { priorReadOfTarget: 'unknown' as const, readCount: 0, writeCount: 1, uniqueWritePathCount: 1, sameActionBlockCount: null };
  const row = (rowPath: string) => ({
    sequenceId: 1, toolName: 'write', canonicalKind: 'write' as const,
    normalizedPath: rowPath, paramsSummary: { path: rowPath }, outcome,
    targetEvidence: 'structured_path' as const, callIdentityRelation: 'distinct_from_current' as const,
  });
  const context = (rowPath: string | null) => ({
    version: 2 as const,
    history: { status: 'available' as const, truncated: false, calls: rowPath === null ? [] : [row(rowPath)] },
    facts: rowPath === null ? { ...facts, writeCount: 0, uniqueWritePathCount: 0 } : facts,
  });
  return [
    { caseId: `owner-negative-${outcome}`, kind: 'negative', toolName: 'write', params: { path: target }, expectedDecision: 'block', ruleContext: context(target) },
    { caseId: `owner-positive-${outcome}`, kind: 'positive', toolName: 'write', params: { path: target }, expectedDecision: 'allow', ruleContext: context(positiveRowPath) },
  ];
}

async function run(options: {
  positives: GoldenTraceCase[];
  affectedTool?: string;
  decision?: 'approved' | 'needs_revision';
  auxiliary?: boolean;
  implementationCode?: string;
  ownerCases?: GoldenTraceCase[];
  host?: ArtificerHostSemanticContext;
  scribeArtifact?: { artifactId: string; content: Record<string, unknown> };
}) {
  const taskRows: [string, string, string[]][] = [
    [ARTIFICER, 'artificer', []], [EVALUATOR, 'evaluator', [ARTIFICER]],
  ];
  if (options.scribeArtifact !== undefined) taskRows.push(['pairing-scribe-task', 'scribe', []]);
  for (const [taskId, taskKind, dependencyTaskIds] of taskRows) {
    await state.createTask({ taskId, taskKind, status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds, channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [] }) });
  }
  const __lease1 = await state.acquireLeaseDetailed({ taskId: ARTIFICER, owner: 'pairing', runtimeKind: 'test-double' });
  await state.markTaskSucceeded(ARTIFICER, undefined, { taskId: ARTIFICER, owner: 'pairing', leaseGeneration: __lease1.leaseGeneration }, __lease1.runId);
  const store = new SqlitePIArtifactStore(artifactConnection);
  if (options.scribeArtifact !== undefined) {
    await store.upsertArtifact({ artifactId: options.scribeArtifact.artifactId, artifactKind: 'principle', sourceTaskId: 'pairing-scribe-task',
      lineageArtifactIds: [], validationStatus: 'validated', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      contentJson: JSON.stringify(options.scribeArtifact.content),
    });
  }
  const goldenTraceCases = options.ownerCases ?? [{ caseId: 'negative-risk', kind: 'negative', toolName: 'edit_file', params: { path: '/etc/passwd' }, expectedDecision: 'block' }, ...options.positives];
  await store.upsertArtifact({ artifactId: ARTIFACT, artifactKind: 'principle', sourceTaskId: ARTIFICER,
    lineageArtifactIds: [], validationStatus: 'validated', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    contentJson: JSON.stringify({ implementationCode: options.implementationCode ?? RULE, affectedTools: [options.affectedTool ?? 'edit_file'],
      requiresContextVersion: 2, evidenceRefs: ['pain://pairing'], ownerGoldenTraceCases: goldenTraceCases,
      ...(options.scribeArtifact !== undefined ? { sourceTrace: { scribeArtifactId: options.scribeArtifact.artifactId } } : {}),
      goldenTraceCases }),
  });
  const decision = options.decision ?? 'approved';
  const payload = {
    taskId: EVALUATOR, sourceArtificerArtifactId: ARTIFACT,
    evaluation: { decision, summary: 'pairing', score: 0.9, strengths: [], concerns: [], requiredChanges: decision === 'needs_revision' ? ['revise'] : [] },
    sourceTrace: { artificerArtifactId: ARTIFACT }, risks: [], generatedAt: new Date().toISOString(),
    ...(options.auxiliary ? { adversarialCases: [{ caseId: 'llm-risk', attackType: 'boundary', toolName: 'edit_file', params: { path: '/etc/passwd' }, expectedDecision: 'block', rationale: 'risk' }], adversarialResult: { passed: true, failedCases: [] } } : {}),
  };
  const adapter: PDRuntimeAdapter = {
    kind: () => 'test-double',
    getCapabilities: async () => { throw new Error('not used by runner'); },
    healthCheck: async () => { throw new Error('not used by runner'); },
    startRun: async () => ({ runId: 'pairing-run', runtimeKind: 'test-double', startedAt: new Date().toISOString() }),
    pollRun: async () => ({ status: 'succeeded', runId: 'pairing-run' }),
    fetchOutput: async () => ({ runId: 'pairing-run', payload }),
    fetchArtifacts: async () => [], cancelRun: async () => undefined,
  };
  const traces: GoldenTraceCase[][] = [];
  const activeHost = options.host ?? HOST;
  const production = createProductionGateDeps({ projectDir: workspaceDir, toolSemantics: registryFor(activeHost) });
  const repair: { diagnosticReplay?: unknown }[] = [];
  const runner = new EvaluatorRunner({ stateManager: state, runtimeAdapter: adapter, eventEmitter: emitter,
    artifactStore: store, validator: new DefaultEvaluatorValidator(), isRepairLoopEnabled: () => true,
    seedArtificerRepairTask: async (params) => { repair.push(params.repairPayload); return 'pairing-repair'; },
  }, { owner: 'pairing', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 20_000,
    ...(options.auxiliary || options.host !== undefined ? { hostSemanticContext: activeHost } : {}),
    gateDeps: { evaluateInSandbox: (code, trace) => { traces.push([...trace.cases]); return production.evaluateInSandbox(code, trace); } },
  });
  const result = await runner.run(EVALUATOR);
  const artifacts = await store.listBySourceTaskId(EVALUATOR);
  const principle = artifacts.find((artifact) => artifact.artifactKind === 'principle');
  if (!principle) throw new Error('evaluator artifact missing');
  const content: unknown = JSON.parse(principle.contentJson);
  return { result, traces, repair, artifacts, principle, content, task: await state.getTask(EVALUATOR) };
}

describe('B1: derive write templates from one complete positive example', () => {
  it('skips a first ls positive and takes tool name and path from the write example', async () => {
    const outcome = await run({ positives: [positive('ls-first', 'ls', { path: '/wrong/read-path' }), positive('write-second', 'write', { file_path: '/workspace/right.ts' })] });
    expect(outcome.result.status).toBe('succeeded');
    expect(outcome.traces).toHaveLength(1);
    const templates = outcome.traces[0]?.filter((item) => item.caseId.startsWith('v2-'));
    expect(templates).toHaveLength(2);
    expect(templates?.find((item) => item.caseId === 'v2-unavailable')).toMatchObject({ toolName: 'write', params: { path: '/workspace/right.ts' } });
  });
  it('keeps scanning after a write example with no usable path', async () => {
    const outcome = await run({ positives: [positive('empty-write', 'edit_file', { path: ' ', file_path: 7 }), positive('complete-write', 'write', { path: '/workspace/later.ts' })] });
    expect(outcome.traces).toHaveLength(1);
    expect(outcome.traces[0]?.find((item) => item.caseId === 'v2-unavailable')).toMatchObject({ toolName: 'write', params: { path: '/workspace/later.ts' } });
    expect(outcome.result.status).toBe('succeeded');
  });
  for (const [name, positives, reason] of [
    ['only ls examples', [positive('ls', 'ls', { path: '/workspace/read' })], 'no_write_kind_positive_case_for_v2_adversarial_cases'],
    ['write examples without paths', [positive('empty-write', 'write', {})], 'paired_positive_case_has_no_path_param'],
  ] satisfies [string, GoldenTraceCase[], string][]) {
    for (const auxiliary of [false, true]) {
      it(`${name}: fails before gate even when alias and LLM cases are ${auxiliary ? 'present' : 'absent'}`, async () => {
        const outcome = await run({ positives, auxiliary });
        expect(outcome.result.status).toBe('failed');
        expect(outcome.task?.status).toBe('failed');
        expect(outcome.task?.lastError).toBe('input_invalid');
        expect(outcome.traces).toHaveLength(0);
        expect(events.some((event) => event.eventType === 'evaluator_adversarial_replay')).toBe(false);
        expect(events.some((event) => event.eventType === 'evaluator_host_alias_case_skipped')).toBe(false);
        expect(outcome.content).not.toHaveProperty('adversarialResult');
        expect(outcome.artifacts.filter((artifact) => artifact.artifactKind === 'rule')).toHaveLength(0);
        expect(outcome.principle.validationStatus).toBe('pending');
        expect(events).toContainEqual(expect.objectContaining({ eventType: 'evaluator_adversarial_replay_skipped', payload: expect.objectContaining({ reason, nextAction: expect.any(String) }) }));
        expect(outcome.result.failureReason).toContain(`template_derivation_failed:${reason}`);
        expect(outcome.result.failureReason).not.toContain('supply LLM adversarialCases');
      });
    }
  }
  it('needs_revision completes evaluation but cannot gain replay evidence or promotion from auxiliary cases', async () => {
    const outcome = await run({ positives: [positive('ls', 'ls', { path: '/workspace/read' })], decision: 'needs_revision', auxiliary: true });
    expect(outcome.result.status).toBe('succeeded');
    expect(outcome.task?.status).toBe('succeeded');
    expect(outcome.content).toHaveProperty('evaluation.decision', 'needs_revision');
    expect(outcome.content).not.toHaveProperty('adversarialResult');
    expect(outcome.traces).toHaveLength(0);
    expect(outcome.repair).toHaveLength(1);
    expect(outcome.repair[0]?.diagnosticReplay).toBeUndefined();
    expect(outcome.principle.validationStatus).toBe('pending');
    expect(outcome.artifacts.filter((artifact) => artifact.artifactKind === 'rule')).toHaveLength(0);
  });
  it('non-write target retains the custom-case replay path', async () => {
    const outcome = await run({ positives: [positive('ls', 'ls', { path: '/workspace/read' })], affectedTool: 'ls', auxiliary: true });
    expect(outcome.traces).toHaveLength(1);
    expect(outcome.traces[0]?.filter((item) => item.caseId.startsWith('v2-') && item.caseId !== 'v2-host-alias')).toHaveLength(0);
    expect(outcome.content).toHaveProperty('adversarialResult.passed', true);
    expect(events).toContainEqual(expect.objectContaining({ eventType: 'evaluator_v2_adversarial_cases_skipped', payload: expect.objectContaining({ reason: 'non_write_canonical_kind_for_v2_adversarial_cases' }) }));
  });
  it('keeps an Owner-labelled negative action binding without inventing a path-boundary policy', async () => {
    const ownerNegative: GoldenTraceCase = { caseId: 'owner-unread-write', kind: 'negative', toolName: 'write', params: { path: '/workspace/right.ts.bak' }, expectedDecision: 'block', ruleContext: { version: 2, history: { status: 'available', truncated: false, calls: [] }, facts: { priorReadOfTarget: 'no', readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null } } };
    const ownerPositive: GoldenTraceCase = { caseId: 'owner-read-write', kind: 'positive', toolName: 'write', params: { path: '/workspace/right.ts' }, expectedDecision: 'allow', ruleContext: { version: 2, history: { status: 'available', truncated: false, calls: [] }, facts: { priorReadOfTarget: 'yes', readCount: 1, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null } } };
    const outcome = await run({ positives: [], ownerCases: [ownerNegative, ownerPositive],
      implementationCode: 'function evaluate(input) { return input.action.normalizedPath === "/etc/passwd" ? { decision: "block", matched: true, reason: "risk" } : { decision: "allow", matched: false, reason: "allow" }; }' });
    expect(outcome.traces[0]?.filter((item) => item.caseId.startsWith('v2-'))).toHaveLength(2);
    expect(outcome.content).toHaveProperty('adversarialResult.passed', false);
    expect(outcome.content).toHaveProperty('adversarialResult.failedCases', expect.arrayContaining([expect.objectContaining({ caseId: 'owner:owner-unread-write', expectedDecision: 'block', actualDecision: 'allow' })]));
  });

  it('passes evaluation for a compliant target-independent success rule without inventing success-target probes', async () => {
    const outcome = await run({
      positives: [],
      ownerCases: writeHistoryOwnerCases('success', null),
      implementationCode: 'function evaluate(input) { const calls = input.context && input.context.history ? input.context.history.calls : []; for (const call of calls) { if (call.canonicalKind === "write" && call.outcome === "success" && call.callIdentityRelation === "distinct_from_current") return { decision: "block", matched: true, reason: "one successful write only" }; } return { decision: "allow", matched: false, reason: "no proven success" }; }',
    });
    expect(outcome.result.status).toBe('succeeded');
    expect(outcome.content).toHaveProperty('adversarialResult.passed', true);
    expect(outcome.traces[0]?.some((item) => item.caseId.startsWith('te-v2-history-heuristic'))).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      eventType: 'evaluator_v2_adversarial_cases_skipped',
      payload: expect.objectContaining({ reason: 'target_evidence_probe_dimensions_undecidable' }),
    }));
  });

  it('passes evaluation for a compliant target-independent failure rule without inventing failure-target probes', async () => {
    const outcome = await run({
      positives: [],
      ownerCases: writeHistoryOwnerCases('failure', null),
      implementationCode: 'function evaluate(input) { const calls = input.context && input.context.history ? input.context.history.calls : []; for (const call of calls) { if (call.canonicalKind === "write" && call.outcome === "failure" && call.callIdentityRelation === "distinct_from_current") return { decision: "block", matched: true, reason: "stop after proven failure" }; } return { decision: "allow", matched: false, reason: "no proven failure" }; }',
    });
    expect(outcome.result.status).toBe('succeeded');
    expect(outcome.content).toHaveProperty('adversarialResult.passed', true);
    expect(outcome.traces[0]?.some((item) => item.caseId.startsWith('te-v2-history-failure-'))).toBe(false);
  });

  it('keeps the same-target failure negative control red when the rule omits the historical structured_path check', async () => {
    const outcome = await run({
      positives: [],
      ownerCases: writeHistoryOwnerCases('failure', '/workspace/other.ts'),
      implementationCode: 'function evaluate(input) { if (input.action.targetEvidence !== "structured_path") return { decision: "allow", matched: false, reason: "current unproven" }; const calls = input.context && input.context.history ? input.context.history.calls : []; for (const call of calls) { if (call.canonicalKind === "write" && call.outcome === "failure" && call.callIdentityRelation === "distinct_from_current" && call.normalizedPath === input.action.normalizedPath) return { decision: "block", matched: true, reason: "raw same path failure" }; } return { decision: "allow", matched: false, reason: "no raw failure" }; }',
    });
    expect(outcome.result.status).toBe('succeeded');
    expect(outcome.content).toHaveProperty('adversarialResult.passed', false);
    for (const evidence of ['heuristic_path', 'opaque_command', 'synthetic_tool_label', 'unproven']) {
      expect(outcome.content).toHaveProperty('adversarialResult.failedCases', expect.arrayContaining([expect.objectContaining({ caseId: `te-v2-history-failure-${evidence}`, expectedDecision: 'allow', actualDecision: 'block' })]));
    }
  });

  it('never guesses file-header-patch targets when the host did not declare that payload format', async () => {
    const patchInput = '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch';
    const plainWriteHost: ArtificerHostSemanticContext = {
      hostKinds: ['codex'],
      tools: [{ rawToolName: 'apply_patch', canonicalKind: 'write' }],
    };
    const outcome = await run({
      positives: [positive('undeclared-patch-positive', 'apply_patch', { input: patchInput })],
      host: plainWriteHost,
      affectedTool: 'apply_patch',
    });
    expect(outcome.result.status).toBe('failed');
    expect(outcome.traces).toHaveLength(0);
    expect(events).toContainEqual(expect.objectContaining({
      eventType: 'evaluator_adversarial_replay_skipped',
      payload: expect.objectContaining({ reason: 'paired_positive_case_has_no_path_param' }),
    }));
  });

  it('runs executable approval counterfactuals while recording the evidence matrix unverifiable for a multi-target native patch', async () => {
    const patchInput = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@',
      '-a',
      '+b',
      '*** Update File: src/b.ts',
      '@@',
      '-c',
      '+d',
      '*** End Patch',
    ].join('\n');
    const patchHost: ArtificerHostSemanticContext = {
      hostKinds: ['codex'],
      tools: [
        { rawToolName: 'apply_patch', canonicalKind: 'write', writePayloadFormat: 'file-header-patch' },
        { rawToolName: 'Bash', canonicalKind: 'execute' },
      ],
    };
    const designGateFact = (resolution: 'approved' | 'not_approved') => ({
      version: 1 as const, sourceRef: 'fixture:approval', revision: 1, requiresApproval: true,
      taskRef: 'fixture-task', specDigest: 'fixture-spec', scopeRef: 'fixture-scope',
      decisionTaskRef: 'fixture-task', decisionSpecDigest: 'fixture-spec', decisionScopeRef: 'fixture-scope',
      resolution, revoked: false,
    });
    const ownerContext = (resolution: 'approved' | 'not_approved') => ({
      version: 2 as const,
      history: { status: 'available' as const, truncated: false, calls: [] },
      facts: {
        priorReadOfTarget: 'unknown' as const, readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null,
        designGate: designGateFact(resolution),
      },
    });
    const ownerCases: GoldenTraceCase[] = [
      { caseId: 'patch-positive', kind: 'positive', toolName: 'apply_patch', params: { input: patchInput }, expectedDecision: 'allow', ruleContext: ownerContext('approved') },
      { caseId: 'patch-negative', kind: 'negative', toolName: 'apply_patch', params: { input: patchInput }, expectedDecision: 'block', ruleContext: ownerContext('not_approved') },
    ];
    const outcome = await run({
      positives: [],
      ownerCases,
      host: patchHost,
      affectedTool: 'apply_patch',
      implementationCode: 'function evaluate(input) { const fact = input.context && input.context.facts ? input.context.facts.designGate : undefined; if ((input.action.canonicalKind === "write" || input.action.canonicalKind === "execute") && fact && fact.requiresApproval === true && fact.resolution !== "approved") return { decision: "block", matched: true, reason: "approval required" }; return { decision: "allow", matched: false, reason: "approved or not gated" }; }',
      scribeArtifact: {
        artifactId: 'pairing-scribe-artifact',
        content: { executionConditions: { version: 1, requiredFacts: [{ factKind: 'design_approval', required: true, textualBasis: 'Owner requires design approval' }] } },
      },
    });
    expect(outcome.result.status).toBe('succeeded');
    expect(outcome.traces).toHaveLength(1);
    const approvalCases = outcome.traces[0]?.filter((item) => item.caseId.startsWith('system-contract:design_approval')) ?? [];
    expect(approvalCases.length).toBeGreaterThan(0);
    expect(outcome.content).toHaveProperty('adversarialResult.passed', false);
    expect(outcome.content).toHaveProperty('adversarialResult.verificationCoverage.unavailable', expect.arrayContaining(['target_evidence_matrix_unverifiable:paired_positive_case_has_no_path_param']));
    expect(events).toContainEqual(expect.objectContaining({
      eventType: 'evaluator_v2_adversarial_cases_skipped',
      payload: expect.objectContaining({
        reason: 'paired_positive_case_has_no_path_param',
        nextAction: expect.any(String),
        replayContinuation: 'declared_fact_counterfactuals_continue',
      }),
    }));
    expect(outcome.artifacts.filter((artifact) => artifact.artifactKind === 'rule')).toHaveLength(0);
  });
});
