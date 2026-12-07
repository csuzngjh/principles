import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { EvaluatorRunner } from '../evaluator-runner.js';
import { DefaultEvaluatorValidator } from '../evaluator-output.js';
import { StoreEventEmitter } from '../../store/event-emitter.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { createPITaskDiagnosticJson } from '../pitask-metadata.js';
import type { RefinerRuleHostGateDeps } from '../refiner-rulehost-gate.js';
import type { PDRuntimeAdapter } from '../../runtime-protocol.js';
import { validPolicyArtifact } from './policy-artifact-test-fixture.js';

let workspaceDir: string;
let stateManager: RuntimeStateManager;
const ARTIFICER_ID = 'artificer-policy-eval';
const EVAL_ID = 'evaluator-policy-eval';
const ARTIFICER_ART = 'pi-art-artificer-policy-eval';

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-eval-'));
  stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
});

afterEach(async () => {
  await stateManager.close();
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
    sourceTrace: { artificerArtifactId: ARTIFICER_ART },
    risks: [],
    generatedAt: new Date().toISOString(),
    adversarialResult: { passed: true, failedCases: [] },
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
  await mkTask(ARTIFICER_ID, 'artificer', []);
  await succeed(ARTIFICER_ID);
  await mkTask(EVAL_ID, 'evaluator', [ARTIFICER_ID]);
  const store = new SqlitePIArtifactStore(new SqliteConnection(workspaceDir));
  await store.upsertArtifact({
    artifactId: ARTIFICER_ART,
    artifactKind: 'principle',
    sourceTaskId: ARTIFICER_ID,
    lineageArtifactIds: [],
    validationStatus: 'validated',
    contentJson: JSON.stringify(validPolicyArtifact()),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  return store;
}

describe('EvaluatorRunner RulePolicy artifact branch', () => {
  it('approved policy strips model adversarialResult, skips implementationCode replay, and writes a validated rule artifact', async () => {
    const store = await seed();
    const calls = { count: 0 };
    const gateDeps: RefinerRuleHostGateDeps = {
      evaluateInSandbox: () => {
        calls.count += 1;
        return { success: true, failedCases: [], executionTimeMs: 1, forbiddenPatternViolations: [] };
      },
    };
    const runner = new EvaluatorRunner(
      { stateManager, runtimeAdapter: scriptedAdapter(evaluatorOutput()), eventEmitter: new StoreEventEmitter(), artifactStore: store, validator: new DefaultEvaluatorValidator(), gateDeps },
      { owner: 'policy-eval', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000 },
    );

    const result = await runner.run(EVAL_ID);

    expect(result.status).toBe('succeeded');
    expect(calls.count).toBe(0);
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
});
