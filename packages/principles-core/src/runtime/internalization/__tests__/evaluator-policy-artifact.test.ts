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

function testCase(input: { id: string; origin: 'source' | 'positive' | 'negative'; count: number; expectation: 'trigger' | 'no_trigger' }) {
  return { id: input.id, origin: input.origin, description: input.id, facts: { 'session.writeTargets': input.count }, expect: input.expectation };
}

export function validPolicyArtifact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const policy = {
    version: 2,
    principleId: 'a1100000-0000-4000-8000-000000000099',
    appliesTo: ['write'],
    trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
    obligation: {
      label: 'investigate broad writes',
      acts: ['investigate'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'broad writes need investigation' },
    tests: [
      testCase({ id: 'source-case', origin: 'source', count: 3, expectation: 'trigger' }),
      testCase({ id: 'positive-three', origin: 'positive', count: 3, expectation: 'trigger' }),
      testCase({ id: 'positive-four', origin: 'positive', count: 4, expectation: 'trigger' }),
      testCase({ id: 'negative-one', origin: 'negative', count: 1, expectation: 'no_trigger' }),
      testCase({ id: 'negative-two', origin: 'negative', count: 2, expectation: 'no_trigger' }),
    ],
  };
  return {
    ruleId: 'rule-policy-eval',
    ruleLineageId: 'lineage-policy-eval',
    rulePolicy: policy,
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId: 'rule-policy-eval', versionSequence: 1, ruleLineageId: 'lineage-policy-eval' },
    inputContract: { hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true } },
    generationReport: { rounds: 1, strictness: 'medium', triggerBudget: 0.25, final: { test: { passed: 5 }, replay: { triggerShare: 0.1 } } },
    ...overrides,
  };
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
