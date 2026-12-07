/**
 * PRI-758 regression: an `approved` semantic verdict whose deterministic
 * adversarial replay FAILED must route the code_tool_hook chain back into the
 * PRI-509 repair loop (budget/NHR semantics identical to needs_revision)
 * instead of silently advancing without the mandatory validated rule
 * artifact.
 *
 * Uses the same REAL deterministic replay gate harness as
 * evaluator-artificer-repair-replay.test.ts — the BAD_RULE_CODE crashes the
 * sandbox, so adversarialResult.passed=false is produced by production code,
 * not mocked.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { EvaluatorRunner } from '../evaluator-runner.js';
import { hydratePITaskRecord } from '../pitask-metadata.js';
import { decideInternalizationTransition, transitionInputFromTask } from '../internalization-transition-decision.js';
import { DefaultEvaluatorValidator } from '../evaluator-output.js';
import { StoreEventEmitter } from '../../store/event-emitter.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { createPITaskDiagnosticJson } from '../pitask-metadata.js';
import { createProductionGateDeps } from '../../activation/production-gate-deps.js';
import { artificerRepairTaskId } from '../pitask-metadata.js';
import type { PDRuntimeAdapter } from '../../runtime-protocol.js';

let workspaceDir: string;
let stateManager: RuntimeStateManager;
let emitter: StoreEventEmitter;
let store: SqlitePIArtifactStore;

const SCRIBE_ID = 'scribe-p758';
const PHILOSOPHER_ID = 'philosopher-p758';
const ART_ID = 'artificer-p758';
const EVAL_ID = 'evaluator-p758';
const REPAIR_ID = artificerRepairTaskId(EVAL_ID, 1);
const SCRIBE_ART = 'pi-art-scribe-p758';
const PHILOSOPHER_ART = 'pi-art-philosopher-p758';

/** Crashes the sandbox: paramsSummary is an object with no `includes`. */
const BROKEN_RULE_CODE = `function evaluate(input, helpers) {
  if (input.action.paramsSummary.includes('/etc/passwd')) {
    return { decision: 'block', matched: true, reason: 'risk path' };
  }
  return { decision: 'allow', matched: false, reason: 'safe path' };
}`;

function artificerArtifactContent(): string {
  const ruleContext = {
    version: 2,
    history: { status: 'unavailable', truncated: false, calls: [] },
    facts: { priorReadOfTarget: 'unknown', readCount: null, writeCount: null, uniqueWritePathCount: null, sameActionBlockCount: null },
  };
  const cases = [
    { caseId: 'neg-1', kind: 'negative', toolName: 'write_file', params: { path: '/etc/passwd' }, expectedDecision: 'block', ruleContext },
    { caseId: 'pos-1', kind: 'positive', toolName: 'write_file', params: { path: '/workspace/a.ts' }, expectedDecision: 'allow', ruleContext },
  ];
  return JSON.stringify({
    implementationSummary: 'broken rule', risks: [],
    requiresContextVersion: 2,
    evidenceRefs: ['pain:p758'],
    implementationCode: BROKEN_RULE_CODE,
    goldenTraceCases: cases,
    ownerGoldenTraceCases: cases,
    affectedTools: ['write_file'],
  });
}

function legacyV2ArtifactMissingOwnerStamp(): string {
  return JSON.stringify({
    sourceScribeArtifactId: SCRIBE_ART,
    requiresContextVersion: 2,
    implementationSummary: 'legacy RuleCode missing system Owner-pack provenance',
    implementationCode: BROKEN_RULE_CODE,
    goldenTraceCases: [
      { caseId: 'model-neg', kind: 'negative', toolName: 'write_file', params: { path: '/etc/passwd' }, expectedDecision: 'block' },
      { caseId: 'model-pos', kind: 'positive', toolName: 'write_file', params: { path: '/workspace/a.ts' }, expectedDecision: 'allow' },
    ],
    affectedTools: ['write_file'],
  });
}

function scriptedAdapter(payload: unknown, runId: string, onStart?: () => void): PDRuntimeAdapter {
  return {
    startRun: async () => {
      onStart?.();
      return { runId, runtimeKind: 'test-double', startedAt: new Date().toISOString() };
    },
    pollRun: async () => ({ status: 'succeeded', runId }),
    fetchOutput: async () => ({ runId, payload }),
    cancelRun: async () => undefined,
  } as unknown as PDRuntimeAdapter;
}

async function setupChain(channel: 'prompt' | 'code_tool_hook' = 'prompt'): Promise<string> {
  // PRI-1293 Phase 3: 血缘可证明的链 — commit/reopen 血缘门禁要求任务可回溯
  // 根 dreamer (种子根 + parentTaskId 线性挂链)。
  await stateManager.createTask({
    taskId: 'dreamer-p758-src', taskKind: 'dreamer', status: 'pending', attemptCount: 0, maxAttempts: 3,
    diagnosticJson: JSON.stringify({
      pi_metadata: { dependencyTaskIds: [], channel, timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [] },
      candidateId: 'p758',
    }),
  });
  await stateManager.createTask({
    taskId: PHILOSOPHER_ID, taskKind: 'philosopher', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
    diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: [], channel, timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], parentTaskId: 'dreamer-p758-src', correlationId: 'p758' }),
  });
  await store.upsertArtifact({
    artifactId: PHILOSOPHER_ART, artifactKind: 'principle', sourceTaskId: PHILOSOPHER_ID,
    lineageArtifactIds: [], validationStatus: 'validated',
    contentJson: JSON.stringify({ thesis: 'The agent must inspect relevant intent material before implementation.', analysis: 'A decision without its upstream context can diverge from the Owner intent.' }),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  await stateManager.createTask({
    taskId: SCRIBE_ID, taskKind: 'scribe', status: 'pending', attemptCount: 0, maxAttempts: 3,
    diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: [PHILOSOPHER_ID], channel, timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], parentTaskId: PHILOSOPHER_ID, correlationId: 'p758' }),
  });
  const __lease1 = await stateManager.acquireLeaseDetailed({ taskId: SCRIBE_ID, owner: 'p758', runtimeKind: 'test-double' });
  await stateManager.markTaskSucceeded(SCRIBE_ID, undefined, { taskId: SCRIBE_ID, owner: 'p758', leaseGeneration: __lease1.leaseGeneration }, __lease1.runId);
  await store.upsertArtifact({
    artifactId: SCRIBE_ART, artifactKind: 'principle', sourceTaskId: SCRIBE_ID,
    lineageArtifactIds: [], validationStatus: 'validated',
    contentJson: JSON.stringify({
      principleId: 'pri-758-verify-sync',
      principleDraft: { statement: 'Verify source state before cross-session sync.' },
      sourcePhilosopherArtifactId: PHILOSOPHER_ART,
      sourceTrace: { philosopherArtifactId: PHILOSOPHER_ART },
      intentContract: {
        ownerIntent: 'Verify source state before cross-session sync.',
        targetBehavior: 'Check the source state before syncing.',
        forbiddenBehavior: 'Syncing without checking the source state.',
        evidenceSource: 'pain://p758-owner-example',
        validationExpectation: 'The agent verifies state before syncing.',
      },
      executionConditions: { version: 1, requiredFacts: [] },
    }),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  await stateManager.createTask({
    taskId: ART_ID, taskKind: 'artificer', status: 'pending', attemptCount: 0, maxAttempts: 3,
    diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: [SCRIBE_ID], channel, timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], parentTaskId: SCRIBE_ID, correlationId: 'p758' }),
  });
  return ART_ID;
}

function makeEvaluator(options: {
  approved: boolean;
  repairEnabled: boolean;
  seeds: string[];
  llmCalls?: string[];
  gateEnabled?: boolean;
  sourceArtificerArtifactId?: string;
  runId?: string;
  repairRound?: boolean;
}) {
  const {
    approved,
    repairEnabled,
    seeds: calls,
    llmCalls = [],
    gateEnabled = true,
    sourceArtificerArtifactId = `pi-art-${ART_ID}`,
    runId = 'run-p758',
    repairRound = false,
  } = options;
  return new EvaluatorRunner(
    {
      stateManager,
      runtimeAdapter: scriptedAdapter(
        {
          taskId: EVAL_ID,
          sourceArtificerArtifactId,
          evaluation: {
            decision: approved ? 'approved' : 'needs_revision',
            summary: 'PRI-758 regression',
            score: approved ? 0.9 : 0.5,
            strengths: [],
            concerns: [],
            requiredChanges: [],
            ...(repairRound
              ? {
                  priorRequirementStatuses: [],
                  requirementLedger: [],
                }
              : {}),
          },
          sourceTrace: { artificerArtifactId: sourceArtificerArtifactId, scribeArtifactId: SCRIBE_ART },
          risks: [],
          generatedAt: new Date().toISOString(),
        },
        runId,
        () => llmCalls.push('called'),
      ),
      eventEmitter: emitter,
      artifactStore: store,
      validator: new DefaultEvaluatorValidator(),
      isRepairLoopEnabled: () => repairEnabled,
      seedArtificerRepairTask: async (params) => {
        // Mirror the production Repair Creation Authority: replay/adoption of
        // the same deterministic repair returns the existing row; `calls`
        // records only an actual new repair creation.
        if (await stateManager.getTask(REPAIR_ID)) return REPAIR_ID;
        calls.push('seed');
        await stateManager.createTask({
          taskId: REPAIR_ID, taskKind: 'artificer', status: 'pending', attemptCount: 0, maxAttempts: 3,
          diagnosticJson: createPITaskDiagnosticJson({
            dependencyTaskIds: [...params.inheritedDependencyTaskIds],
            channel: params.inheritedChannel,
            timeoutMs: params.inheritedTimeoutMs,
            inputArtifactRefs: [...params.inheritedInputArtifactRefs],
            outputArtifactRefs: [],
            parentTaskId: params.repairPayload.sourceEvaluatorTaskId,
            correlationId: 'p758',
            repairPayload: params.repairPayload,
            repairTaskRole: 'repair_artificer',
            ...(params.ownerEvidenceSelection ? { ownerEvidenceSelection: params.ownerEvidenceSelection } : {}),
          }),
        });
        return REPAIR_ID;
      },
    },
    {
      owner: 'p758', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000,
      ...(gateEnabled ? { gateDeps: createProductionGateDeps() } : {}),
    },
  );
}

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pri758-'));
  stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
  emitter = new StoreEventEmitter();
  store = new SqlitePIArtifactStore(new SqliteConnection(workspaceDir));
});

afterEach(async () => {
  await stateManager.close();
  try { fs.rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* temp */ }
});

describe('PRI-758: approved + adversarial replay failed routes into repair', () => {
  it('prompt-channel V2 code without Owner provenance remains a prompt result and cannot create RuleCode', async () => {
    await setupChain('prompt');
    await store.upsertArtifact({
      artifactId: `pi-art-${ART_ID}`, artifactKind: 'principle', sourceTaskId: ART_ID,
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: legacyV2ArtifactMissingOwnerStamp(),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const __lease2 = await stateManager.acquireLeaseDetailed({ taskId: ART_ID, owner: 'p758', runtimeKind: 'test-double' });
    await stateManager.markTaskSucceeded(ART_ID, undefined, { taskId: ART_ID, owner: 'p758', leaseGeneration: __lease2.leaseGeneration }, __lease2.runId);
    await stateManager.createTask({
      taskId: EVAL_ID, taskKind: 'evaluator', status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: [ART_ID], channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], parentTaskId: ART_ID, correlationId: 'p758' }),
    });

    const seeds: string[] = [];
    const llmCalls: string[] = [];
    const result = await makeEvaluator({ approved: true, repairEnabled: true, seeds, llmCalls, gateEnabled: false }).run(EVAL_ID);
    expect(result.status).toBe('succeeded');
    expect(llmCalls).toHaveLength(1);
    expect(seeds).toHaveLength(0);
    const evaluatorArtifacts = await store.listBySourceTaskId(EVAL_ID);
    expect(evaluatorArtifacts.some((artifact) => artifact.artifactKind === 'rule')).toBe(false);
    const evaluatorPrinciple = evaluatorArtifacts.find((artifact) => artifact.artifactKind === 'principle');
    expect(evaluatorPrinciple).toBeDefined();
    if (!evaluatorPrinciple) return;
    const output = JSON.parse(evaluatorPrinciple.contentJson) as { adversarialResult?: unknown };
    expect(Object.hasOwn(output, 'adversarialResult')).toBe(false);
    expect((await stateManager.getTask(EVAL_ID))?.diagnosticJson).not.toContain('owner_golden_trace_provenance_missing');
  });

  it('code_tool_hook missing-stamp input fails loud when the bounded repair loop is disabled', async () => {
    await setupChain('code_tool_hook');
    await store.upsertArtifact({
      artifactId: `pi-art-${ART_ID}`, artifactKind: 'principle', sourceTaskId: ART_ID,
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: legacyV2ArtifactMissingOwnerStamp(),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const __lease3 = await stateManager.acquireLeaseDetailed({ taskId: ART_ID, owner: 'p758', runtimeKind: 'test-double' });
    await stateManager.markTaskSucceeded(ART_ID, undefined, { taskId: ART_ID, owner: 'p758', leaseGeneration: __lease3.leaseGeneration }, __lease3.runId);
    await stateManager.createTask({
      taskId: EVAL_ID, taskKind: 'evaluator', status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: [ART_ID], channel: 'code_tool_hook', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], parentTaskId: ART_ID, correlationId: 'p758' }),
    });

    const seeds: string[] = [];
    const result = await makeEvaluator({ approved: true, repairEnabled: false, seeds }).run(EVAL_ID);
    expect(result.status).toBe('failed');
    expect(seeds).toHaveLength(0);
    expect(result.failureReason).toContain('owner_golden_trace_stamp_missing_or_invalid');
    expect((await store.listBySourceTaskId(EVAL_ID)).some((artifact) => artifact.artifactKind === 'rule')).toBe(false);
  });

  it('seeds the artificer repair task instead of advancing without a rule artifact', async () => {
    await setupChain();
    await store.upsertArtifact({
      artifactId: `pi-art-${ART_ID}`, artifactKind: 'principle', sourceTaskId: ART_ID,
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: artificerArtifactContent(),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const __lease4 = await stateManager.acquireLeaseDetailed({ taskId: ART_ID, owner: 'p758', runtimeKind: 'test-double' });
    await stateManager.markTaskSucceeded(ART_ID, undefined, { taskId: ART_ID, owner: 'p758', leaseGeneration: __lease4.leaseGeneration }, __lease4.runId);
    await stateManager.createTask({
      taskId: EVAL_ID, taskKind: 'evaluator', status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: [ART_ID], channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], parentTaskId: ART_ID, correlationId: 'p758' }),
    });

    const calls: string[] = [];
    const evaluator = makeEvaluator({ approved: true, repairEnabled: true, seeds: calls });
    const result = await evaluator.run(EVAL_ID);
    expect(result.status).toBe('succeeded');
    expect(calls.length).toBe(1);
    // The mandatory rule artifact must NOT exist (replay failed).
    const ruleArtifacts = await store.listBySourceTaskId(EVAL_ID);
    expect(ruleArtifacts.some((a) => a.artifactKind === 'rule')).toBe(false);

    // CodeRabbit blocker assertion: the durable transition decision must be
    // needs_revision (blocks ADVANCE — no rollout successor is seeded for
    // this chain while repair is pending).
    const evalTask = await stateManager.getTask(EVAL_ID);
    expect(evalTask).toBeDefined();
    if (!evalTask) return;
    const piTask = hydratePITaskRecord(evalTask);
    if (!piTask) throw new Error('expected PITaskRecord for evaluator task');
    // Durable verdict stays the TRUTHFUL semantic decision ('approved') —
    // resume consistency requires intent.decision === durable output.
    expect(piTask.runnerDecision).toBe('approved');
    // The transition layer must block ADVANCE on replay failure (PRI-758).
    const transition = decideInternalizationTransition(
      transitionInputFromTask(piTask, { adversarialReplayFailed: true }),
    );
    expect(transition.kind).toBe('REVISION_REQUIRED');
    // CodeRabbit blocker: assert the PRODUCTION commit boundary —
    // commitNextTaskProposal must return blocked_by_revision and must NOT
    // seed a rollout successor while repair is pending.
    const { InternalizationOrchestrator } = await import('../internalization-orchestrator.js');
    const orchestrator = new InternalizationOrchestrator(
      { stateManager },
      { owner: 'p758', runtimeKind: 'test-double', dryRun: true },
    );
    const commit = await orchestrator.commitNextTaskProposal(EVAL_ID);
    expect(commit.decision).toBe('blocked_by_revision');
    const rolloutTasks = (await stateManager.listTasks({})).filter(
      (t) => t.taskKind === 'rollout_reviewer',
    );
    expect(rolloutTasks.length).toBe(0);
  });

  it('does not seed repair when the repair loop is disabled (legacy advance)', async () => {
    await setupChain();
    await store.upsertArtifact({
      artifactId: `pi-art-${ART_ID}`, artifactKind: 'principle', sourceTaskId: ART_ID,
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: artificerArtifactContent(),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const __lease5 = await stateManager.acquireLeaseDetailed({ taskId: ART_ID, owner: 'p758', runtimeKind: 'test-double' });
    await stateManager.markTaskSucceeded(ART_ID, undefined, { taskId: ART_ID, owner: 'p758', leaseGeneration: __lease5.leaseGeneration }, __lease5.runId);
    await stateManager.createTask({
      taskId: EVAL_ID, taskKind: 'evaluator', status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: [ART_ID], channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], parentTaskId: ART_ID, correlationId: 'p758' }),
    });

    const calls: string[] = [];
    const evaluator = makeEvaluator({ approved: true, repairEnabled: false, seeds: calls });
    const result = await evaluator.run(EVAL_ID);
    expect(result.status).toBe('succeeded');
    expect(calls.length).toBe(0);
    const ruleArtifacts = await store.listBySourceTaskId(EVAL_ID);
    expect(ruleArtifacts.some((a) => a.artifactKind === 'rule')).toBe(false);
  });

  it('crash-resume with the same evaluator runId reuses the seeded repair (no double-seed)', async () => {
    await setupChain();
    await store.upsertArtifact({
      artifactId: `pi-art-${ART_ID}`, artifactKind: 'principle', sourceTaskId: ART_ID,
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: artificerArtifactContent(),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const __lease6 = await stateManager.acquireLeaseDetailed({ taskId: ART_ID, owner: 'p758', runtimeKind: 'test-double' });
    await stateManager.markTaskSucceeded(ART_ID, undefined, { taskId: ART_ID, owner: 'p758', leaseGeneration: __lease6.leaseGeneration }, __lease6.runId);
    await stateManager.createTask({
      taskId: EVAL_ID, taskKind: 'evaluator', status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: createPITaskDiagnosticJson({ dependencyTaskIds: [ART_ID], channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], parentTaskId: ART_ID, correlationId: 'p758' }),
    });

    const calls: string[] = [];
    const evaluator = makeEvaluator({ approved: true, repairEnabled: true, seeds: calls });
    const first = await evaluator.run(EVAL_ID);
    expect(first.status).toBe('succeeded');
    expect(calls.length).toBe(1);

    // Simulate crash-resume: the evaluator task re-enters the queue and the
    // scripted adapter replays the SAME runId. The seeder must recognize the
    // existing repair for this run and reuse it (no second repair task, no
    // increment against the budget).
    const evaluator2 = makeEvaluator({ approved: true, repairEnabled: true, seeds: calls });
    const conn = new SqliteConnection(workspaceDir);
    try {
      conn.getDb().prepare("UPDATE tasks SET status = 'pending', attempt_count = 0 WHERE task_id = ?").run(EVAL_ID);
    } finally {
      conn.close();
    }
    const second = await evaluator2.run(EVAL_ID);
    expect(second.status).toBe('succeeded');
    expect(calls.length).toBe(1);
  });

});
