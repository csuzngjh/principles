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
import { resolveLedgerActivationId } from '../../activation/ledger-identity.js';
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
      { stateManager, runtimeAdapter: scriptedAdapter(evaluatorOutput()), eventEmitter: new StoreEventEmitter(), artifactStore: store, validator: new DefaultEvaluatorValidator() },
      { owner: 'policy-eval', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000, gateDeps },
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
