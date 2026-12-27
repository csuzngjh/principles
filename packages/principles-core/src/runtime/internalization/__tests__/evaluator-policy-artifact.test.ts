import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// adapter-chain-mock-exempt: actual production adapter, runner and SQLite; mock the external provider boundary only.
vi.mock('@earendil-works/pi-ai/compat', () => ({
  getModel: vi.fn(),
  getProviders: vi.fn(() => ['openrouter']),
  getModels: vi.fn(() => []),
  completeSimple: vi.fn(),
}));
import { completeSimple, getModel } from '@earendil-works/pi-ai/compat';
import { PiAiRuntimeAdapter } from '../../adapter/pi-ai-runtime-adapter.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { reopenTaskForRevision } from '../revision-reopen.js';
import { EvaluatorRunner } from '../evaluator-runner.js';
import { DefaultEvaluatorValidator } from '../evaluator-output.js';
import { StoreEventEmitter } from '../../store/event-emitter.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { createPITaskDiagnosticJson, hydratePITaskRecord, mergePITaskMetadata } from '../pitask-metadata.js';
import type { PDRuntimeAdapter } from '../../runtime-protocol.js';
import { validPolicyArtifact } from './policy-artifact-test-fixture.js';
import { resolveLedgerActivationId } from '../../activation/ledger-identity.js';
import { addPrincipleToLedger } from '../../../principle-tree-ledger.js';
import { PrincipleTreeLedgerAdapter } from '../../adapter/principle-tree-ledger-adapter.js';
import { validateRulePolicyArtifactContent } from '../rule-policy/policy-artifact.js';

let workspaceDir: string;
let stateManager: RuntimeStateManager;
const ARTIFICER_ID = 'artificer-policy-eval';
const EVAL_ID = 'evaluator-policy-eval';
const ARTIFICER_ART = 'pi-art-artificer-policy-eval';
const SCRIBE_ART = 'pi-art-scribe-owner-bound-policy';
const SCRIBE_TASK = 'scribe-owner-bound-policy';
const DREAMER_ART = 'pi-art-dreamer-owner-bound-policy';
const DREAMER_TASK = 'dreamer-owner-bound-policy-code_tool_hook';
const CANDIDATE_ID = 'b6613112-173a-4185-a5e1-1e383836ab16';
const PRINCIPLE_ID = 'a1100000-0000-4000-8000-000000000099';
const BINDING_DECISION_ID = '91729143-2a43-4132-a797-2c8300888836';

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-eval-'));
  stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
});

afterEach(async () => {
  await stateManager.close();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  try { fs.rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* temp */ }
});

function meta(o: Record<string, unknown> = {}): string {
  return createPITaskDiagnosticJson({ dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], ...o });
}

async function mkTask(id: string, kind: string, deps: string[]): Promise<void> {
  await stateManager.createTask({ taskId: id, taskKind: kind, status: 'pending', attemptCount: 0, maxAttempts: 3, diagnosticJson: meta({ dependencyTaskIds: deps }) });
}

async function succeed(id: string): Promise<void> {
  const lease = await stateManager.acquireLeaseDetailed({ taskId: id, owner: 'policy-eval', runtimeKind: 'test-double' });
  await stateManager.markTaskSucceeded(id, undefined, { taskId: id, owner: 'policy-eval', leaseGeneration: lease.leaseGeneration }, lease.runId);
}

function evaluatorOutput(): unknown {
  return {
    taskId: EVAL_ID,
    sourceArtificerArtifactId: ARTIFICER_ART,
    evaluation: { decision: 'approved', summary: 'policy is faithful', score: 0.9, strengths: [], concerns: [], requiredChanges: [] },
    risks: [],
    generatedAt: new Date().toISOString(),
    adversarialResult: { passed: true, failedCases: [] },
    sourceTrace: { artificerArtifactId: ARTIFICER_ART, scribeArtifactId: SCRIBE_ART },
  };
}

function scriptedAdapter(payload: unknown): PDRuntimeAdapter {
  return {
    startRun: async () => ({ runId: 'run-policy-eval', runtimeKind: 'test-double', startedAt: new Date().toISOString() }),
    pollRun: async () => ({ status: 'succeeded', runId: 'run-policy-eval' }),
    fetchOutput: async () => ({ runId: 'run-policy-eval', payload }),
    cancelRun: async () => undefined,
  } as unknown as PDRuntimeAdapter;
}

async function seed(): Promise<SqlitePIArtifactStore> {
  await mkTask(SCRIBE_TASK, 'scribe', []);
  await succeed(SCRIBE_TASK);
  await mkTask(ARTIFICER_ID, 'artificer', [SCRIBE_TASK]);
  await succeed(ARTIFICER_ID);
  await mkTask(EVAL_ID, 'evaluator', [ARTIFICER_ID]);
  const store = new SqlitePIArtifactStore(new SqliteConnection(workspaceDir));
  const now = new Date().toISOString();
  await stateManager.createTask({
    taskId: DREAMER_TASK,
    taskKind: 'dreamer',
    status: 'succeeded',
    attemptCount: 1,
    maxAttempts: 3,
    diagnosticJson: JSON.stringify({ candidateId: CANDIDATE_ID }),
  });
  await store.upsertArtifact({
    artifactId: DREAMER_ART,
    artifactKind: 'principle',
    sourceTaskId: DREAMER_TASK,
    lineageArtifactIds: [],
    validationStatus: 'validated',
    contentJson: '{}',
    createdAt: now,
    updatedAt: now,
  });
  await store.upsertArtifact({
    artifactId: SCRIBE_ART,
    artifactKind: 'principle',
    sourceTaskId: SCRIBE_TASK,
    sourcePrincipleId: PRINCIPLE_ID,
    lineageArtifactIds: [DREAMER_ART],
    validationStatus: 'validated',
    contentJson: JSON.stringify({
      principleDraft: { title: 'Owner method constraint', statement: 'Check the Owner-specified execution method before launching execution.' },
      sourceTrace: { dreamerArtifactId: DREAMER_ART },
      identityResolution: {
        candidateId: CANDIDATE_ID,
        basis: 'owner_rule_binding',
        principleId: PRINCIPLE_ID,
        bindingRevision: 1,
        decisionId: BINDING_DECISION_ID,
      },
    }),
    createdAt: now,
    updatedAt: now,
  });
  await store.upsertArtifact({
    artifactId: ARTIFICER_ART,
    artifactKind: 'principle',
    sourceTaskId: ARTIFICER_ID,
    lineageArtifactIds: [SCRIBE_ART],
    validationStatus: 'validated',
    contentJson: JSON.stringify(validPolicyArtifact()),
    createdAt: now,
    updatedAt: now,
  });
  return store;
}

describe('EvaluatorRunner model-only judgment through real adapter and SQLite', () => {
  it.each(['omit-trace', 'upstream-trace'] as const)('persists exact runner lineage and semantic verdict (%s)', async mode => {
    const store = await seed();
    if (mode === 'upstream-trace') {
      const scribe = await store.getArtifactById(SCRIBE_ART);
      if (!scribe) throw Error('missing Scribe fixture');
      await store.upsertArtifact({ ...scribe, contentJson: JSON.stringify({ ...JSON.parse(scribe.contentJson), sourceTrace: { dreamerArtifactId: DREAMER_ART, philosopherArtifactId: 'pi-art-philosopher-fixture' } }) });
    }
    const judgment = {
      evaluation: { decision: 'approved', summary: 'policy is faithful', score: 0.9, strengths: ['clear'], concerns: [], requiredChanges: [] },
      risks: ['remaining work'],
      ...(mode === 'upstream-trace' ? { sourceTrace: { dreamerArtifactId: DREAMER_ART, philosopherArtifactId: 'pi-art-philosopher-fixture' } } : {}),
    };
    vi.stubEnv('TEST_EVAL_LINEAGE_API_KEY', 'unused-synthetic-key');
    vi.mocked(getModel).mockReturnValue({ id: 'anthropic/claude-sonnet-4' } as ReturnType<typeof getModel>);
    vi.mocked(completeSimple).mockResolvedValue({
      content: [{ type: 'toolCall', id: 'call-model-judgment', name: 'record_evaluator_output', arguments: judgment }],
      role: 'assistant', stopReason: 'toolUse',
      api: 'openai-completions', provider: 'openrouter', model: 'anthropic/claude-sonnet-4',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(),
    });
    const adapter = new PiAiRuntimeAdapter({
      provider: 'openrouter', model: 'anthropic/claude-sonnet-4', apiKeyEnv: 'TEST_EVAL_LINEAGE_API_KEY', outputPathStrategy: 'tool_call_first',
    });
    const runner = new EvaluatorRunner({
      stateManager, runtimeAdapter: adapter, eventEmitter: new StoreEventEmitter(), artifactStore: store, validator: new DefaultEvaluatorValidator(),
    }, { owner: 'policy-eval', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });
    const before = Date.now();
    const result = await runner.run(EVAL_ID);
    expect(result.status, JSON.stringify(result)).toBe('succeeded');
    expect(vi.mocked(completeSimple)).toHaveBeenCalledTimes(1);
    const artifact = (await store.listBySourceTaskId(EVAL_ID)).find(row => row.artifactKind === 'principle');
    if (!artifact || !result.runId) throw Error('missing committed verdict');
    const output = JSON.parse(artifact.contentJson);
    expect(output).toMatchObject({
      taskId: EVAL_ID,
      sourceArtificerArtifactId: ARTIFICER_ART,
      sourceTrace: {
        artificerArtifactId: ARTIFICER_ART, scribeArtifactId: SCRIBE_ART,
        ...(judgment.sourceTrace ?? {}),
      },
      evaluation: judgment.evaluation,
      risks: judgment.risks,
    });
    expect(output.sourceTrace).toEqual({
      artificerArtifactId: ARTIFICER_ART, scribeArtifactId: SCRIBE_ART,
      ...(judgment.sourceTrace ?? {}),
    });
    expect(Date.parse(output.generatedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(output.generatedAt)).toBeLessThanOrEqual(Date.now());
    expect(JSON.parse((await stateManager.runStore.getRun(result.runId))?.outputPayload ?? '{}')).toEqual(output);
    expect(await new DefaultEvaluatorValidator().validate(output, EVAL_ID, ARTIFICER_ART)).toMatchObject({ valid: true });
    const terminalTask = await stateManager.getTask(EVAL_ID);
    if (!terminalTask) throw Error('missing terminal task');
    const recovered = await runner.recoverSucceededResult(terminalTask);
    expect(recovered).toMatchObject({ outcome: 'recovered', result: { status: 'succeeded', runId: result.runId, output } });
    expect(vi.mocked(completeSimple)).toHaveBeenCalledTimes(1);
    expect((await store.listBySourceTaskId(EVAL_ID)).find(row => row.artifactKind === 'principle')?.contentJson).toBe(artifact.contentJson);
  });
});

describe('EvaluatorRunner RulePolicy artifact branch', () => {
  it('approved policy strips model adversarialResult, skips implementationCode replay, and writes a validated rule artifact', async () => {
    const store = await seed();
    const runner = new EvaluatorRunner(
      { stateManager, runtimeAdapter: scriptedAdapter(evaluatorOutput()), eventEmitter: new StoreEventEmitter(), artifactStore: store, validator: new DefaultEvaluatorValidator() },
      { owner: 'policy-eval', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 },
    );

    const result = await runner.run(EVAL_ID);

    expect(result.status).toBe('succeeded');
    const artifacts = await store.listBySourceTaskId(EVAL_ID);
    const principle = artifacts.find((artifact) => artifact.artifactKind === 'principle');
    const rule = artifacts.find((artifact) => artifact.artifactKind === 'rule');
    expect(principle).toBeDefined();
    expect(rule).toBeDefined();
    if (!principle || !rule) return;
    const output = JSON.parse(principle.contentJson) as Record<string, unknown>;
    expect(Object.hasOwn(output, 'adversarialResult')).toBe(false);
    expect(rule.validationStatus).toBe('validated');
    const content = JSON.parse(rule.contentJson) as Record<string, unknown>;
    expect(content.rulePolicy).toBeDefined();
    expect(content.implementationCode).toBeUndefined();
    expect(content.adversarialResult).toBeUndefined();
    expect(content.generationReport).toBeDefined();
  });


  it('owner-bound policy assembly forwards the identity receipt and source trace so activation identity resolves', async () => {
    const store = await seed();
    const identity = {
      status: 'resolved' as const,
      candidateId: CANDIDATE_ID,
      principleId: PRINCIPLE_ID,
      basis: 'owner_rule_binding' as const,
      bindingRevision: 1,
      decisionId: BINDING_DECISION_ID,
      checkedAt: new Date().toISOString(),
    };
    const ledgerIdentity = {
      isAvailable: () => true,
      listForCandidate: () => [],
      hasPrinciple: (id: string) => id === PRINCIPLE_ID,
      resolveForCandidate: async (candidateId: string) => candidateId === CANDIDATE_ID
        ? identity
        : { status: 'unresolved' as const, reason: 'candidate_missing' as const, nextAction: 'inspect candidate' },
    };
    const debugEmitter = new StoreEventEmitter();
    const runner = new EvaluatorRunner(
      { stateManager, runtimeAdapter: scriptedAdapter(evaluatorOutput()), eventEmitter: debugEmitter, artifactStore: store, validator: new DefaultEvaluatorValidator(), ledgerIdentity },
      { owner: 'policy-eval', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 },
    );

    const result = await runner.run(EVAL_ID);
    expect(result.status).toBe('succeeded');

    const artifacts = await store.listBySourceTaskId(EVAL_ID);
    const rule = artifacts.find((artifact) => artifact.artifactKind === 'rule');
    expect(rule).toBeDefined();
    if (!rule) return;
    const parsed: unknown = JSON.parse(rule.contentJson);
    const validated = validateRulePolicyArtifactContent(parsed);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.content.identityResolution).toEqual({
      candidateId: CANDIDATE_ID,
      basis: 'owner_rule_binding',
      principleId: PRINCIPLE_ID,
      bindingRevision: 1,
      decisionId: BINDING_DECISION_ID,
    });
    expect(validated.content.sourceTrace).toEqual({ scribeArtifactId: SCRIBE_ART, dreamerArtifactId: DREAMER_ART });

    const activationIdentity = await resolveLedgerActivationId(rule, {
      ledger: ledgerIdentity,
      getArtifactById: (id) => store.getArtifactById(id),
      getTaskDiagnosticJson: async (id) => (await stateManager.getTask(id))?.diagnosticJson ?? null,
    });
    expect(activationIdentity).toEqual({ status: 'resolved', principleId: PRINCIPLE_ID, how: 'direct_validated' });
  });

});


// Two wholly independent persisted candidate/principle lineages. The only
// changed model material is the optional echoed Scribe identifier. The actual
// evaluated policy and Artificer dependency belong to A in every case.
const SCRIBE_B = 'pi-art-scribe-unrelated-b';
const DREAMER_B = 'pi-art-dreamer-unrelated-b';
const SCRIBE_TASK_B = 'scribe-unrelated-b';
const DREAMER_TASK_B = 'dreamer-unrelated-b-prompt';
const CANDIDATE_B = 'b6613112-173a-4185-a5e1-1e383836ab17';
const PRINCIPLE_B = 'a1100000-0000-4000-8000-000000000100';

async function seedIndependentPrinciples(): Promise<{ store: SqlitePIArtifactStore; ledger: PrincipleTreeLedgerAdapter }> {
  const store = await seed();
  const now = new Date().toISOString();
  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const ledger = new PrincipleTreeLedgerAdapter({ stateDir });
  for (const [candidateId, principleId, scribeId, scribeTask, dreamerId, dreamerTask] of [
    [CANDIDATE_ID, PRINCIPLE_ID, SCRIBE_ART, SCRIBE_TASK, DREAMER_ART, DREAMER_TASK],
    [CANDIDATE_B, PRINCIPLE_B, SCRIBE_B, SCRIBE_TASK_B, DREAMER_B, DREAMER_TASK_B],
  ] as const) {
    addPrincipleToLedger(stateDir, {
      id: principleId, version: 1, text: 'Synthetic principle ' + principleId,
      triggerPattern: 'synthetic condition', action: 'inspect evidence', status: 'active',
      priority: 'P1', scope: 'general', evaluability: 'manual_only', valueScore: 0.5, adherenceRate: 0.8,
      painPreventedCount: 0, derivedFromPainIds: [candidateId], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: now, updatedAt: now,
    });
    if (scribeId === SCRIBE_B) {
      await stateManager.createTask({ taskId: dreamerTask, taskKind: 'dreamer', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
        diagnosticJson: JSON.stringify({ candidateId }) });
      await store.upsertArtifact({ artifactId: dreamerId, artifactKind: 'principle', sourceTaskId: dreamerTask, lineageArtifactIds: [],
        validationStatus: 'validated', contentJson: '{}', createdAt: now, updatedAt: now });
      await mkTask(scribeTask, 'scribe', [dreamerTask]); await succeed(scribeTask);
    }
    await store.upsertArtifact({ artifactId: scribeId, artifactKind: 'principle', sourceTaskId: scribeTask,
      sourcePrincipleId: principleId, lineageArtifactIds: [dreamerId], validationStatus: 'pending',
      contentJson: JSON.stringify({ principleDraft: { title: 'Synthetic principle', statement: 'Inspect evidence.' },
        sourceTrace: { dreamerArtifactId: dreamerId },
        identityResolution: { candidateId, principleId, basis: 'derived_candidate' } }),
      createdAt: now, updatedAt: now });
  }
  return { store, ledger };
}

describe('Evaluator authoritative Scribe provenance (native SQLite)', () => {
  it.each(['correct', 'unrelated', 'omitted', 'modern-bound', 'legacy-pending', 'pending-stale'] as const)('approved verdict with %s Scribe echo never validates or binds B', async (echo) => {
    const { store, ledger } = await seedIndependentPrinciples();
    const ledgerIdentity = {
      isAvailable: () => ledger.isAvailable(),
      listForCandidate: (id: string) => ledger.listForCandidate(id),
      hasPrinciple: (id: string) => ledger.hasPrinciple(id),
      resolveForCandidate: async (candidateId: string) => ledger.resolveCandidatePrincipleIdentity(candidateId, 'principle'),
    };
    const payload = evaluatorOutput() as { sourceTrace: { artificerArtifactId: string; scribeArtifactId?: string } };
    if (echo === 'unrelated' || echo === 'modern-bound' || echo === 'legacy-pending') payload.sourceTrace.scribeArtifactId = SCRIBE_B;
    if (echo === 'omitted') delete payload.sourceTrace.scribeArtifactId;
    if (echo === 'modern-bound') {
      const artificer = await store.getArtifactById(ARTIFICER_ART);
      if (!artificer) throw Error('Artificer missing');
      await store.upsertArtifact({ ...artificer, contentJson: JSON.stringify(validPolicyArtifact({ inputContract: { sourceScribeArtifactId: SCRIBE_ART } })) });
    }
    let priorRun: string | undefined;
    if (echo === 'legacy-pending' || echo === 'pending-stale') {
      // Existing pre-fix checkpoint has the wrong optional echo, but no effect
      // was applied. Recovery must use the original approved semantic verdict,
      // actual input A and original run identity; no model and no history rewrite.
      const acquired = await stateManager.acquireLeaseDetailed({ taskId: EVAL_ID, owner: 'old-policy-eval', runtimeKind: 'test-double' });
      const pi = hydratePITaskRecord(acquired.task);
      if (!pi) throw Error('missing evaluator state');
      priorRun = acquired.runId;
      const outputPayload = JSON.stringify(payload);
      const fence = { taskId: EVAL_ID, owner: 'old-policy-eval', leaseGeneration: acquired.leaseGeneration };
      const now = new Date().toISOString();
      await stateManager.commitVerdictIntent({
        fence, runId: priorRun, outputPayload, reviewedArtifactId: ARTIFICER_ART,
        artifact: { artifactId: `pi-art-${EVAL_ID}-${priorRun}`, artifactKind: 'principle', sourceTaskId: EVAL_ID,
          lineageArtifactIds: [ARTIFICER_ART], contentJson: outputPayload, validationStatus: 'pending', createdAt: now, updatedAt: now },
        expectedDiagnosticJson: acquired.task.diagnosticJson ?? null,
        diagnosticJson: createPITaskDiagnosticJson(mergePITaskMetadata(pi, { runnerDecision: 'approved',
          completionIntent: { decision: 'approved', sourceRunId: priorRun, revisionEpoch: 0, status: 'pending' } })),
      });
      await stateManager.releaseLease(fence);
    }

    if (echo === 'pending-stale') {
      await stateManager.updateTaskDiagnosticJson(DREAMER_TASK, JSON.stringify({ ...JSON.parse(meta({ correlationId: CANDIDATE_ID })), candidateId: CANDIDATE_ID }));
      await stateManager.updateTaskDiagnosticJson(SCRIBE_TASK, meta({ dependencyTaskIds: [DREAMER_TASK], parentTaskId: DREAMER_TASK }));
      await stateManager.updateTaskDiagnosticJson(ARTIFICER_ID, meta({ dependencyTaskIds: [SCRIBE_TASK], parentTaskId: SCRIBE_TASK }));
      const oldScribe = await store.getArtifactById(SCRIBE_ART);
      if (!oldScribe) throw Error('missing source');
      expect(await reopenTaskForRevision(stateManager, SCRIBE_TASK, { revisionCauseId: 'real-scribe-review-revision', reason: 'upstream_revision_cascade' })).toMatchObject({ ok: true });
      const lease = await stateManager.acquireLeaseDetailed({ taskId: SCRIBE_TASK, owner: 'revised-scribe', runtimeKind: 'test-double' });
      const newScribeId = `pi-art-${SCRIBE_TASK}-${lease.runId}`;
      await stateManager.commitPIArtifactAndFinalize({
        fence: { taskId: SCRIBE_TASK, owner: 'revised-scribe', leaseGeneration: lease.leaseGeneration },
        runId: lease.runId, resultRef: 'scribe://'+lease.runId, outputPayload: oldScribe.contentJson,
        artifact: { ...oldScribe, artifactId: newScribeId },
      });
    }
    const fakeAdapter = scriptedAdapter(payload);
    let modelCalls = 0;
    const runtimeAdapter = { ...fakeAdapter, startRun: async (input: Parameters<PDRuntimeAdapter['startRun']>[0]) => {
      modelCalls++;
      if (priorRun) throw Error('Must not re-evaluate a sealed verdict');
      return fakeAdapter.startRun(input);
    }};
    const runner = new EvaluatorRunner({
      stateManager, runtimeAdapter, eventEmitter: new StoreEventEmitter(), artifactStore: store,
      validator: new DefaultEvaluatorValidator(), ledgerIdentity,
    }, { owner: 'policy-eval', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });
    const context = await runner.buildContext(EVAL_ID);
    expect(context.sourceScribeArtifactId).toBe(echo === 'pending-stale' ? null : SCRIBE_ART);
    const result = await runner.run(EVAL_ID);
    if (echo === 'pending-stale') {
      expect(modelCalls).toBe(0);
      expect((await store.getArtifactById(SCRIBE_ART))?.validationStatus).not.toBe('validated');
      expect((await store.listBySourceTaskId(EVAL_ID)).filter(a => a.artifactKind === 'rule')).toEqual([]);
      expect(result).toMatchObject({ status: 'retried', errorCategory: 'execution_failed' });
      const raw = await stateManager.getTask(EVAL_ID);
      expect(raw?.status).toBe('retry_wait');
      if (!raw) throw Error('missing retried evaluator task');
      expect(hydratePITaskRecord(raw)?.completionIntent).toMatchObject({ status: 'pending', sourceRunId: priorRun });
      expect((await store.getArtifactById(SCRIBE_B))?.validationStatus).toBe('pending');
      const [currentScribe] = await store.listBySourceTaskId(SCRIBE_TASK);
      expect(currentScribe?.artifactId).not.toBe(SCRIBE_ART);
      expect(currentScribe?.validationStatus).toBe('pending');
      return;
    }
    expect(result.status, JSON.stringify(result)).toBe('succeeded');
    expect(modelCalls).toBe(priorRun ? 0 : 1);
    if (priorRun) {
      expect(result.runId).toBe(priorRun);
      expect(JSON.parse((await stateManager.runStore.getRun(priorRun))?.outputPayload ?? '{}').sourceTrace.scribeArtifactId).toBe(SCRIBE_B);
    } else {
      expect(result.output?.sourceTrace.scribeArtifactId).toBe(SCRIBE_ART);
    }
    const rule = (await store.listBySourceTaskId(EVAL_ID)).find(artifact => artifact.artifactKind === 'rule');
    if (!rule) throw Error('validated rule missing');
    const parsed = validateRulePolicyArtifactContent(JSON.parse(rule.contentJson));
    if (!parsed.ok) throw Error(parsed.errors.join('; '));
    const activation = await resolveLedgerActivationId(rule, {
      ledger: ledgerIdentity, getArtifactById: id => store.getArtifactById(id),
      getTaskDiagnosticJson: async id => (await stateManager.getTask(id))?.diagnosticJson ?? null,
    });
    expect({
      aStatus: (await store.getArtifactById(SCRIBE_ART))?.validationStatus,
      bStatus: (await store.getArtifactById(SCRIBE_B))?.validationStatus,
      rulePrinciple: rule.sourcePrincipleId,
      policyPrinciple: parsed.content.rulePolicy.principleId,
      receiptPrinciple: parsed.content.identityResolution?.principleId,
      receiptCandidate: parsed.content.identityResolution?.candidateId,
      trace: parsed.content.sourceTrace,
      activation,
    }).toEqual({
      aStatus: 'validated', bStatus: 'pending', rulePrinciple: PRINCIPLE_ID, policyPrinciple: PRINCIPLE_ID,
      receiptPrinciple: PRINCIPLE_ID, receiptCandidate: CANDIDATE_ID, trace: { scribeArtifactId: SCRIBE_ART, dreamerArtifactId: DREAMER_ART },
      activation: { status: 'resolved', principleId: PRINCIPLE_ID, how: 'direct_validated' },
    });
    expect(rule.lineageArtifactIds).not.toContain(SCRIBE_B);
  });
});


describe('Evaluator checks the current Scribe revision', () => {
  it.each(['stale-input', 'revised-input'] as const)('after a real Scribe revision (%s), historical echo cannot revalidate retired source', async (mode) => {
    const { store, ledger } = await seedIndependentPrinciples();
    await stateManager.updateTaskDiagnosticJson(DREAMER_TASK, JSON.stringify({ ...JSON.parse(meta({ correlationId: CANDIDATE_ID })), candidateId: CANDIDATE_ID }));
    await stateManager.updateTaskDiagnosticJson(SCRIBE_TASK, meta({ dependencyTaskIds: [DREAMER_TASK], parentTaskId: DREAMER_TASK }));
    await stateManager.updateTaskDiagnosticJson(ARTIFICER_ID, meta({ dependencyTaskIds: [SCRIBE_TASK], parentTaskId: SCRIBE_TASK }));
    const scribe = await store.getArtifactById(SCRIBE_ART);
    const artificer = await store.getArtifactById(ARTIFICER_ART);
    if (!scribe || !artificer) throw Error('fixture source missing');
    const boundPolicy = (scribeId: string) => JSON.stringify(validPolicyArtifact({ inputContract: { sourceScribeArtifactId: scribeId } }));
    await store.upsertArtifact({ ...artificer, contentJson: boundPolicy(SCRIBE_ART) });
    expect(await reopenTaskForRevision(stateManager, SCRIBE_TASK, { revisionCauseId: 'real-scribe-revision', reason: 'upstream_revision_cascade' })).toMatchObject({ ok: true });
    const lease = await stateManager.acquireLeaseDetailed({ taskId: SCRIBE_TASK, owner: 'revised-scribe', runtimeKind: 'test-double' });
    const newScribeId = `pi-art-${SCRIBE_TASK}-${lease.runId}`;
    await stateManager.commitPIArtifactAndFinalize({
      fence: { taskId: SCRIBE_TASK, owner: 'revised-scribe', leaseGeneration: lease.leaseGeneration },
      runId: lease.runId, resultRef: 'scribe://'+lease.runId, outputPayload: scribe.contentJson,
      artifact: { ...scribe, artifactId: newScribeId },
    });
    expect(await store.getArtifactById(SCRIBE_ART)).not.toBeNull(); // historical evidence is retained
    if (mode === 'revised-input') {
      expect(await reopenTaskForRevision(stateManager, ARTIFICER_ID, { revisionCauseId: 'real-artificer-revision', reason: 'upstream_revision_cascade' })).toMatchObject({ ok: true });
      const updated = await stateManager.acquireLeaseDetailed({ taskId: ARTIFICER_ID, owner: 'revised-artificer', runtimeKind: 'test-double' });
      const newArtificerId = `pi-art-${ARTIFICER_ID}-${updated.runId}`;
      await stateManager.commitPIArtifactAndFinalize({
        fence: { taskId: ARTIFICER_ID, owner: 'revised-artificer', leaseGeneration: updated.leaseGeneration },
        runId: updated.runId, resultRef: 'artificer://'+updated.runId, outputPayload: boundPolicy(newScribeId),
        artifact: { ...artificer, artifactId: newArtificerId, lineageArtifactIds: [newScribeId], contentJson: boundPolicy(newScribeId) },
      });
    }
    let calls = 0;
    const fakeAdapter = scriptedAdapter(evaluatorOutput()); // deliberately old Scribe/Artificer echo
    const runner = new EvaluatorRunner({
      stateManager, runtimeAdapter: { ...fakeAdapter, startRun: async input => { calls++; return fakeAdapter.startRun(input); } },
      artifactStore: store, eventEmitter: new StoreEventEmitter(), validator: new DefaultEvaluatorValidator(),
      ledgerIdentity: { isAvailable: () => ledger.isAvailable(),
        hasPrinciple: id => ledger.hasPrinciple(id), resolveForCandidate: async candidateId => ledger.resolveCandidatePrincipleIdentity(candidateId, 'principle') },
    }, { owner: 'policy-eval', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 });
    const result = await runner.run(EVAL_ID);
    expect((await store.getArtifactById(SCRIBE_ART))?.validationStatus).not.toBe('validated');
    expect((await store.getArtifactById(SCRIBE_B))?.validationStatus).toBe('pending');
    if (mode === 'stale-input') {
      expect(result.status).toBe('failed'); expect(calls).toBe(0);
      expect((await store.getArtifactById(newScribeId))?.validationStatus).toBe('pending');
      expect(await store.listBySourceTaskId(EVAL_ID)).toEqual([]);
    } else {
      expect(result.status, JSON.stringify(result)).toBe('succeeded'); expect(calls).toBe(1);
      expect(result.output?.sourceTrace.scribeArtifactId).toBe(newScribeId);
      expect((await store.getArtifactById(newScribeId))?.validationStatus).toBe('validated');
      const rule = (await store.listBySourceTaskId(EVAL_ID)).find(a => a.artifactKind === 'rule');
      expect(rule?.sourcePrincipleId).toBe(PRINCIPLE_ID);
      expect(JSON.parse(rule?.contentJson ?? '{}').sourceTrace.scribeArtifactId).toBe(newScribeId);
    }
  });
});
