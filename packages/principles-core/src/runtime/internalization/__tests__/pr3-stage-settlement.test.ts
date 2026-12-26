/** Native production-runner settlement regressions (isolated SQLite, synthetic provider). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PolicyRefinerRunner, type PolicyRefinerInputEvidence, type PolicyRefinerInputProvider } from '../policy-refiner-runner.js';
import { createPITaskDiagnosticJson, hydratePITaskRecord } from '../pitask-metadata.js';
import type { RulePolicyV2, PolicyTestCase, PolicyEnforcement } from '../rule-policy/rule-policy.js';
import type { PolicyMetrics } from '../rule-policy/policy-metrics.js';
import type { TaskRecord } from '../../task-status.js';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { SqliteFactRequestStore } from '../../store/rule-policy/sqlite-fact-request-store.js';
import { TestDoubleRuntimeAdapter } from '../../adapter/test-double-runtime-adapter.js';
import { ArtificerRunner } from '../artificer-runner.js';
import type { BehaviorExamplePack } from '../behavior-example-pack.js';
import type { PolicyGenerationEvidenceProvider } from '../artificer-policy-generation.js';
import type { ReplayTimelineCall } from '../rule-policy/policy-replay.js';
import { ScribeRunner } from '../scribe-runner.js';
import { DefaultScribeValidator } from '../scribe-output.js';
import type { CandidatePrincipleIdentityResolution } from '../../types/rule-candidate-binding.js';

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

function task(taskId = TASK_ID): TaskRecord {
  return {
    taskId,
    taskKind: 'policy_refiner',
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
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


function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { resolve, promise };
}
const request = { observe: 'whether write was checked', why: 'needed for obligation', possibleSource: 'tool result' };
const PID = '11111111-2222-4222-8222-222222222222';
const identity = { status: 'resolved', candidateId: 'candidate', principleId: PID, basis: 'owner_rule_binding',
  bindingRevision: 1, decisionId: 'decision', checkedAt: '2026-10-25T00:00:00.000Z' } satisfies CandidatePrincipleIdentityResolution;
const SCRIBE_ID = 'new-scribe';

let dir: string;
let manager: RuntimeStateManager;
async function open(): Promise<RuntimeStateManager> {
  const m = new RuntimeStateManager({ workspaceDir: dir, retryPolicyConfig: { baseDelayMs: 10, maxDelayMs: 20, jitterFactor: 0 } });
  await m.initialize();
  return m;
}
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pr3-stage-settlement-'));
  vi.stubGlobal('fetch', () => { throw Error('offline fixture'); });
  manager = await open();
});
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  await manager.close(); fs.rmSync(dir, { recursive: true, force: true });
});
function makeRefiner(m: RuntimeStateManager, fact = true) {
  const adapter = new TestDoubleRuntimeAdapter({ onFetchOutput: runId => ({
    runId, payload: { kind: 'no_change', reason: 'Evidence is insufficient.', factRequest: fact ? request : null },
  }) });
  return { adapter, runner: new PolicyRefinerRunner({
    stateManager: m, runtimeAdapter: adapter, eventEmitter: { emitTelemetry: vi.fn() }, artifactStore: m.piArtifactStore,
    refinerEvidence: provider(inputEvidence()),
  }, { owner: 'same-role', runtimeKind: 'test-double', pollIntervalMs: 1, timeoutMs: 5_000, leaseTtlMs: 30_000, heartbeatIntervalMs: 8_000 }) };
}
function factsRows(m: RuntimeStateManager) {
  return new SqliteFactRequestStore(m.connection).listFactRequests();
}
async function expireAndRecover(old: RuntimeStateManager, cold: RuntimeStateManager, taskId: string) {
  const leased = await old.getTask(taskId);
  expect(leased?.status).toBe('leased');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse(leased?.leaseExpiresAt ?? '') + 1);
  expect(await cold.runRecoverySweep()).toEqual({ recovered: 1, errors: [] });
  const waiting = await cold.getTask(taskId);
  expect(waiting?.status).toBe('retry_wait');
  vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
  return leased;
}

async function seedScribe(changeDuringModel: boolean, initial: CandidatePrincipleIdentityResolution = identity) {
  let current = initial;
  const m = manager;
  const metadata = (deps: string[]) => createPITaskDiagnosticJson({ dependencyTaskIds: deps, channel: 'code_tool_hook',
    timeoutMs: 5_000, inputArtifactRefs: [], outputArtifactRefs: [] });
  await m.createTask({ taskId: 'dreamer-task', taskKind: 'dreamer', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
    diagnosticJson: JSON.stringify({ ...JSON.parse(metadata([])), candidateId: 'candidate' }) });
  await m.createTask({ taskId: 'philosopher-task', taskKind: 'philosopher', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
    diagnosticJson: metadata(['dreamer-task']) });
  await m.createTask({ taskId: SCRIBE_ID, taskKind: 'scribe', status: 'pending', attemptCount: 0, maxAttempts: 3,
    diagnosticJson: metadata(['philosopher-task']) });
  const common = { artifactKind: 'principle' as const, lineageArtifactIds: [], validationStatus: 'pending' as const,
    createdAt: identity.checkedAt, updatedAt: identity.checkedAt };
  await m.piArtifactStore.upsertArtifact({ ...common, artifactId: 'pi-dreamer-source', sourceTaskId: 'dreamer-task',
    contentJson: JSON.stringify({ valid: true, taskId: 'dreamer-task', candidates: [], contextRefs: [] }) });
  await m.piArtifactStore.upsertArtifact({ ...common, artifactId: 'philosopher-source', sourceTaskId: 'philosopher-task',
    contentJson: JSON.stringify({ sourceDreamerArtifactId: 'pi-dreamer-source', principleCandidates: [] }) });
  const adapter = new TestDoubleRuntimeAdapter({ onFetchOutput: runId => {
    if (changeDuringModel) current = { ...identity, bindingRevision: 3, decisionId: 'new-decision' };
    return { runId, payload: {
      taskId: SCRIBE_ID, sourcePhilosopherArtifactId: 'philosopher-source',
      principleDraft: { title: 'Scope', statement: 'Protect the approved scope.', rationale: 'Avoid unscoped writes.',
        applicability: ['writes'], antiPatterns: ['unscoped writes'], confidence: 0.9 },
      sourceTrace: { philosopherArtifactId: 'philosopher-source', dreamerArtifactId: 'pi-dreamer-source' },
      risks: [], generatedAt: identity.checkedAt,
      intentContract: { ownerIntent: 'Protect scope', targetBehavior: 'Check scope', forbiddenBehavior: 'Unscoped writes',
        evidenceSource: 'philosopher', validationExpectation: 'Block out-of-scope writes' },
      executionConditions: { version: 1, requiredFacts: [] },
      identityResolution: { ...identity, candidateId: 'model-forged', principleId: 'model-title' },
    } };
  } });
  const start = vi.spyOn(adapter, 'startRun');
  const runner = new ScribeRunner({ stateManager: m, artifactStore: m.piArtifactStore, eventEmitter: { emitTelemetry: vi.fn() },
    runtimeAdapter: adapter, validator: new DefaultScribeValidator(), ledgerIdentity: {
      resolveForCandidate: async () => current, isAvailable: () => true, listForCandidate: () => [],
    },
  }, { owner: 'same-role', runtimeKind: 'test-double', timeoutMs: 5_000 });
  return { runner, start };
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

const AUTO_SCRIBE = 'scribe-policy-native';
const ARTIFICER_ID = 'artificer-policy-native';
const unsupportedFact = { observe: 'exit state', why: 'needed for trigger', possibleSource: 'tool result' };
async function seedArtificer() {
  const metadata = (deps: string[], channel: 'prompt' | 'code_tool_hook') => createPITaskDiagnosticJson({
    dependencyTaskIds: deps, channel, timeoutMs: 5_000, inputArtifactRefs: [], outputArtifactRefs: [],
  });
  await manager.createTask({ taskId: AUTO_SCRIBE, taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
    diagnosticJson: metadata([], 'code_tool_hook') });
  await manager.createTask({ taskId: ARTIFICER_ID, taskKind: 'artificer', status: 'pending', attemptCount: 0, maxAttempts: 3,
    diagnosticJson: metadata([AUTO_SCRIBE], 'prompt') });
  const now = new Date().toISOString();
  await manager.piArtifactStore.upsertArtifact({ artifactId: 'pi-art-scribe-policy-native', artifactKind: 'principle',
    sourceTaskId: AUTO_SCRIBE, sourcePrincipleId: 'principle-001', lineageArtifactIds: [], validationStatus: 'validated',
    contentJson: JSON.stringify({ principleDraft: { title: 'Verify writes', statement: 'Verify every write.' }, intentContract: { ownerIntent: 'verify writes' } }),
    createdAt: now, updatedAt: now });
}
function makeArtificer(fact = true) {
  const unsupported = fact ? { kind: 'unsupported', reasonCode: 'fact_unavailable', explanation: 'Need command exit state.', factRequest: unsupportedFact }
    : { kind: 'unsupported', reasonCode: 'not_tool_observable', explanation: 'This principle governs wording rather than a tool action.' };
  const adapter = new TestDoubleRuntimeAdapter({ onFetchOutput: runId => ({ runId, payload: unsupported }) });
  const start = vi.spyOn(adapter, 'startRun');
  return { start, runner: new ArtificerRunner({ stateManager: manager, artifactStore: manager.piArtifactStore, eventEmitter: { emitTelemetry: vi.fn() },
    runtimeAdapter: adapter, behaviorExamplePack: pack(), policyEvidence: evidenceProvider(),
  }, { owner: 'same-role', runtimeKind: 'artificer', pollIntervalMs: 1, timeoutMs: 5_000 }) };
}

describe('PR3 native stage settlement', () => {
  it.each([true, false])('Refiner no_change (fact=%s) keeps one truthful terminal and no draft artifact', async fact => {
    await manager.createTask(task());
    const { runner, adapter } = makeRefiner(manager, fact);
    const start = vi.spyOn(adapter, 'startRun');
    const result = await runner.run(TASK_ID);
    expect(result.status).toBe('succeeded'); expect(start).toHaveBeenCalledOnce();
    expect(await manager.getTask(TASK_ID)).toMatchObject({ status: 'succeeded', resultRef: result.resultRef });
    const run = await manager.runStore.getRun(result.runId ?? '');
    expect(run).toMatchObject({ executionStatus: 'succeeded', reason: 'task_completed', outputPayload: expect.stringContaining('no_change') });
    expect(run?.endedAt).toBeTruthy();
    expect(await manager.piArtifactStore.listBySourceTaskId(TASK_ID)).toEqual([]);
    expect(factsRows(manager)).toEqual(fact ? [expect.objectContaining({ requestCount: 1, principleIds: ['principle-1'], status: 'open', observe: request.observe })] : []);
    if (fact) {
      // Do not deduplicate independent lawful observations merely because the
      // fact fingerprint matches. The existing merge-counting contract lives on.
      const next = TASK_ID + '-distinct';
      await manager.createTask(task(next));
      expect(await makeRefiner(manager).runner.run(next)).toMatchObject({ status: 'succeeded' });
      expect(factsRows(manager)).toEqual([expect.objectContaining({ requestCount: 2, principleIds: ['principle-1'], status: 'open' })]);
    }
  });

  it('expired Refiner A cannot recount fact or mutate the actual winning B terminal', async () => {
    await manager.createTask(task());
    const cold = await open();
    const entered = barrier(); const release = barrier();
    const settle = manager.settleStageWithoutArtifact.bind(manager);
    vi.spyOn(manager, 'settleStageWithoutArtifact').mockImplementation(async input => {
      entered.resolve(); await release.promise; return settle(input);
    });
    const old = makeRefiner(manager).runner.run(TASK_ID);
    try {
      await Promise.race([entered.promise, old.then(r => { throw Error('old did not reach settlement: ' + JSON.stringify(r)); })]);
      expect(factsRows(manager)).toEqual([]);
      const abandonedId = (await manager.getRunsByTask(TASK_ID)).at(-1)?.runId;
      if (!abandonedId) throw Error('missing old run');
      const lease = await expireAndRecover(manager, cold, TASK_ID);
      const winning = await makeRefiner(cold).runner.run(TASK_ID);
      expect(winning.status).toBe('succeeded');
      const winner = await cold.getTask(TASK_ID);
      expect(winner?.leaseGeneration).toBeGreaterThan(lease?.leaseGeneration ?? 0);
      const factsBefore = factsRows(cold);
      expect(factsBefore).toEqual([expect.objectContaining({ requestCount: 1 })]);
      const runsBefore = await cold.getRunsByTask(TASK_ID);
      expect(await cold.runStore.getRun(abandonedId)).toMatchObject({ executionStatus: 'failed', reason: 'lease_expired' });
      release.resolve();
      const late = await old;
      expect(late.status).not.toBe('succeeded');
      expect(await cold.getTask(TASK_ID)).toEqual(winner);
      expect(await cold.getRunsByTask(TASK_ID)).toEqual(runsBefore);
      expect(factsRows(cold)).toEqual(factsBefore);
      expect(await cold.piArtifactStore.listBySourceTaskId(TASK_ID)).toEqual([]);
    } finally { release.resolve(); await old.catch(() => undefined); await cold.close(); }
  }, 20_000);

  it('Refiner terminal fault rolls back run output and fact; legal retry publishes exactly once', async () => {
    await manager.createTask(task());
    const db = manager.connection.getDb();
    db.exec(`CREATE TRIGGER fixture_refiner_terminal_failure BEFORE UPDATE OF status ON tasks
      WHEN NEW.task_id = '${TASK_ID}' AND NEW.status = 'succeeded'
      BEGIN SELECT RAISE(ABORT, 'synthetic terminal failure'); END;`);
    const first = await makeRefiner(manager).runner.run(TASK_ID);
    expect(first.status).toBe('retried');
    expect((await manager.getTask(TASK_ID))?.status).toBe('retry_wait');
    expect(factsRows(manager)).toEqual([]);
    expect((await manager.getRunsByTask(TASK_ID)).at(-1)?.outputPayload ?? null).toBeNull();
    expect(await manager.piArtifactStore.listBySourceTaskId(TASK_ID)).toEqual([]);
    db.exec('DROP TRIGGER fixture_refiner_terminal_failure');
    const waiting = await manager.getTask(TASK_ID);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
    const second = await makeRefiner(manager).runner.run(TASK_ID);
    expect(second.status).toBe('succeeded');
    expect(factsRows(manager)).toEqual([expect.objectContaining({ requestCount: 1, observe: request.observe })]);
    expect(await manager.runStore.getRun(second.runId ?? '')).toMatchObject({ executionStatus: 'succeeded', reason: 'task_completed' });
  });

  it.each([true, false])('Artificer unsupported (fact=%s) records truthful NHR without ordinary artifact', async fact => {
    await seedArtificer();
    const { runner, start } = makeArtificer(fact);
    const result = await runner.run(ARTIFICER_ID);
    const reason = fact ? 'unsupported:fact_unavailable' : 'unsupported:not_tool_observable';
    expect(result).toMatchObject({ status: 'failed', failureReason: reason }); expect(start).toHaveBeenCalledOnce();
    const taskRecord = await manager.getTask(ARTIFICER_ID);
    expect(taskRecord?.status).toBe('needs_human_review');
    if (!taskRecord) throw Error('missing Artificer task');
    expect(hydratePITaskRecord(taskRecord)?.humanReviewContext).toMatchObject({ reasonCode: reason, sourceRunId: result.runId });
    const run = await manager.runStore.getRun(result.runId ?? '');
    expect(run).toMatchObject({ executionStatus: 'failed', outputPayload: expect.stringContaining('unsupported') });
    expect(run?.endedAt).toBeTruthy();
    expect(await manager.piArtifactStore.listBySourceTaskId(ARTIFICER_ID)).toEqual([]);
    expect(factsRows(manager)).toEqual(fact ? [expect.objectContaining({ requestCount: 1, principleIds: ['principle-001'], status: 'open', observe: unsupportedFact.observe })] : []);
  });

  it('Artificer NHR write fault rolls back fact, unsupported output and review context; retry settles together', async () => {
    await seedArtificer();
    const db = manager.connection.getDb();
    db.exec(`CREATE TRIGGER fixture_artificer_review_failure BEFORE UPDATE OF status ON tasks
      WHEN NEW.task_id = '${ARTIFICER_ID}' AND NEW.status = 'needs_human_review'
      BEGIN SELECT RAISE(ABORT, 'synthetic review terminal failure'); END;`);
    const first = await makeArtificer().runner.run(ARTIFICER_ID);
    expect(first.status).toBe('retried');
    const waiting = await manager.getTask(ARTIFICER_ID);
    expect(waiting?.status).toBe('retry_wait');
    if (!waiting) throw Error('missing waiting Artificer task');
    expect(hydratePITaskRecord(waiting)?.humanReviewContext).toBeUndefined();
    expect(factsRows(manager)).toEqual([]);
    expect((await manager.getRunsByTask(ARTIFICER_ID)).at(-1)?.outputPayload ?? null).toBeNull();
    expect(await manager.piArtifactStore.listBySourceTaskId(ARTIFICER_ID)).toEqual([]);
    db.exec('DROP TRIGGER fixture_artificer_review_failure');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
    const second = await makeArtificer().runner.run(ARTIFICER_ID);
    expect(second).toMatchObject({ status: 'failed', failureReason: 'unsupported:fact_unavailable' });
    expect(await manager.getTask(ARTIFICER_ID)).toMatchObject({ status: 'needs_human_review' });
    expect(factsRows(manager)).toEqual([expect.objectContaining({ requestCount: 1, observe: unsupportedFact.observe })]);
    expect(await manager.runStore.getRun(second.runId ?? '')).toMatchObject({ executionStatus: 'failed', outputPayload: expect.stringContaining('fact_unavailable') });
  });

  it('Scribe unresolved preflight remains a genuine no-model Owner wait', async () => {
    const { runner, start } = await seedScribe(false, { status: 'unresolved', reason: 'missing', nextAction: 'Owner must bind.' });
    expect(await runner.run(SCRIBE_ID)).toMatchObject({ status: 'failed', failureReason: 'awaiting_owner_binding:missing' });
    expect(start).not.toHaveBeenCalled();
    expect(await manager.getTask(SCRIBE_ID)).toMatchObject({ status: 'needs_human_review', attemptCount: 0 });
    expect(await manager.getRunsByTask(SCRIBE_ID)).toEqual([]);
    expect(await manager.piArtifactStore.listBySourceTaskId(SCRIBE_ID)).toEqual([]);
  });

  it('Scribe identity changed during model work parks the current run without leaking rejected output', async () => {
    const { runner, start } = await seedScribe(true);
    expect(await runner.run(SCRIBE_ID)).toMatchObject({ status: 'failed', failureReason: 'identity_changed_during_generation' });
    expect(start).toHaveBeenCalledOnce();
    expect(await manager.getTask(SCRIBE_ID)).toMatchObject({ status: 'needs_human_review', attemptCount: 1 });
    const run = (await manager.getRunsByTask(SCRIBE_ID)).at(-1);
    expect(run).toMatchObject({ executionStatus: 'failed' }); expect(run?.endedAt).toBeTruthy();
    expect(run?.outputPayload ?? null).toBeNull();
    expect(await manager.piArtifactStore.listBySourceTaskId(SCRIBE_ID)).toEqual([]);
  });

  it('expired Scribe A identity park cannot remove B lease or rewrite either run', async () => {
    const { runner } = await seedScribe(true);
    const cold = await open();
    const entered = barrier(); const release = barrier();
    const park = manager.markTaskNeedsHumanReview.bind(manager);
    vi.spyOn(manager, 'markTaskNeedsHumanReview').mockImplementation(async input => {
      if (input.taskId === SCRIBE_ID) { entered.resolve(); await release.promise; }
      return park(input);
    });
    const old = runner.run(SCRIBE_ID);
    try {
      await Promise.race([entered.promise, old.then(r => { throw Error('old did not reach fenced park: ' + JSON.stringify(r)); })]);
      const lease = await expireAndRecover(manager, cold, SCRIBE_ID);
      const next = await cold.acquireLeaseDetailed({ taskId: SCRIBE_ID, owner: 'new-worker', runtimeKind: 'test-double' });
      expect(next.leaseGeneration).toBeGreaterThan(lease?.leaseGeneration ?? 0);
      const winner = await cold.getTask(SCRIBE_ID);
      const runs = await cold.getRunsByTask(SCRIBE_ID);
      expect(winner).toMatchObject({ status: 'leased', leaseOwner: 'new-worker', leaseGeneration: next.leaseGeneration });
      release.resolve();
      expect((await old).status).not.toBe('succeeded');
      expect(await cold.getTask(SCRIBE_ID)).toEqual(winner);
      expect(await cold.getRunsByTask(SCRIBE_ID)).toEqual(runs);
      expect(await cold.piArtifactStore.listBySourceTaskId(SCRIBE_ID)).toEqual([]);
      const current = await cold.getTask(SCRIBE_ID);
      if (!current) throw Error('missing currently leased Scribe task');
      expect(hydratePITaskRecord(current)?.status).toBe('leased');
    } finally { release.resolve(); await old.catch(() => undefined); await cold.close(); }
  }, 20_000);
});
