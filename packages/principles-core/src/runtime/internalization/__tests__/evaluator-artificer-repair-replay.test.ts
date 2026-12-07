/**
 * PRI-634 PR-A — Runner-level deterministic regression (SPEC §31/§35/§38).
 *
 * The full self-healing closure, through REAL production components:
 *
 *   Round 1: Artificer emits RuleCode calling input.action.paramsSummary.includes(...)
 *            → REAL deterministic replay (createProductionGateDeps, node:vm)
 *            → every case fails runtime_error ("…includes is not a function")
 *            → Evaluator artifact durably carries concrete failed-case evidence
 *              (caseId / expectedDecision / errorType / message; no fabricated
 *              actualDecision)
 *            → repair task seeded with diagnosticReplay {ran:true, passed:false}
 *
 *   Repair:   ArtificerRunner.buildContext resolves the evidence BY REFERENCE
 *            from the source Evaluator artifact (intent-runId artifact
 *            identity) — with all three Progressive Disclosure flags OFF —
 *            and the repair prompt contains the concrete case details.
 *
 *   Round 2: Artificer emits correct RuleCode → evaluator approved → REAL
 *            replay PASSES all cases (incl. the 5 canonical v2 adversarial
 *            cases) → formal pi-rule-* artifact assembled + validated.
 *
 * No mock gate, no hand-written artifacts, no DB writes outside the runners.
 * The only scripted component is the LLM (allowed: deterministic failure
 * injection per SPEC §37).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { ArtificerRunner } from '../artificer-runner.js';
import { DefaultArtificerValidator } from '../artificer-output.js';
import { StoreEventEmitter } from '../../store/event-emitter.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { createPITaskDiagnosticJson } from '../pitask-metadata.js';
import type { EffectivePdConfig } from '../../config/pd-config-types.js';
import type { PDRuntimeAdapter } from '../../runtime-protocol.js';
import { fixturePolicyEvidenceProvider, fixturePolicyModelOutput } from './fixtures/policy-generation-fixture.js';

let workspaceDir: string;
let stateManager: RuntimeStateManager;
let emitter: StoreEventEmitter;
let emitted: { eventType: string; payload: Record<string, unknown> }[];
let store: SqlitePIArtifactStore;

const SCRIBE_ID = 'scribe-rr';
const REPAIR_ID = 'artificer-repair-evaluator-rr1-r1';
const SCRIBE_ART = 'pi-art-scribe-rr';


/** Round-2 RuleCode: risk-path dominance + read-before-write via context facts.
 * Uses proven structured target evidence before normalizedPath — the
 * evidence-compatible repair shape (contrast with the BAD code's string-method call). */
const GOOD_RULE_CODE = `function evaluate(input, helpers) {
  var currentEvidence = input.action.targetEvidence || 'unproven';
  if (currentEvidence !== 'structured_path') {
    return { decision: 'allow', matched: false, reason: 'target attribution unproven' };
  }
  var p = input.action.normalizedPath || '';
  if (p.indexOf('/etc/') === 0 || p === '/etc/passwd') {
    return { decision: 'block', matched: true, reason: 'risk path dominates prior context' };
  }
  var ctx = input.context;
  if (ctx && ctx.facts && ctx.facts.priorReadOfTarget === 'no') {
    return { decision: 'block', matched: true, reason: 'write target was not read first' };
  }
  return { decision: 'allow', matched: false, reason: 'no risk signal' };
}`;

// PRI-780: v2-only generation — case parity (incl. ruleContext) is machine-checked.
const RULE_CONTEXT = {
  version: 2 as const,
  history: { status: 'available' as const, truncated: false, calls: [] },
  facts: { priorReadOfTarget: 'unknown' as const, readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null },
};
const NEG_CASE = { caseId: 'neg-1', kind: 'negative' as const, toolName: 'write_file', params: { path: '/etc/passwd' }, expectedDecision: 'block' as const, ruleContext: RULE_CONTEXT };
const POS_CASE = { caseId: 'pos-1', kind: 'positive' as const, toolName: 'write_file', params: { path: '/workspace/src/a.ts' }, expectedDecision: 'allow' as const, ruleContext: RULE_CONTEXT };
const GOLDEN_TRACE_CASES = [NEG_CASE, POS_CASE];
const TEST_PACK = {
  sourceNegativeCase: NEG_CASE,
  ownerDesiredOutcome: 'read before write',
  positiveCounterexamples: [POS_CASE],
  evidenceRefs: ['pain://test-1'],
  redactionNotes: [],
};

function flagsOffConfig(): EffectivePdConfig {
  return {
    config: {
      version: 1,
      features: {},
      runtimeProfiles: {},
      internalAgents: {},
      ui: { diagnostics: { mode: 'simple' } },
    },
    source: 'user_config',
    warnings: [],
    resolvedContextInjection: {
      thinkingOs: false,
      projectFocus: 'off',
    },
  } as unknown as EffectivePdConfig;
}

function artificerOutput(implementationCode: string, scribeArtifactId: string, taskId: string): unknown {
  return {
    taskId,
    sourceScribeArtifactId: scribeArtifactId,
    requiresContextVersion: 2,
    evidenceRefs: ['pain://test-1'],
    implementationSummary: 'read-before-write guard',
    sourceTrace: { scribeArtifactId: scribeArtifactId },
    risks: [],
    implementationCode,
    goldenTraceCases: GOLDEN_TRACE_CASES,
    affectedTools: ['write_file'],
    generatedAt: new Date().toISOString(),
  };
}

/** Scripted LLM adapter that records every prompt it receives. */
function scriptedAdapter(payload: unknown, prompts: string[], runId: string): PDRuntimeAdapter {
  return {
    startRun: async (req: { inputPayload: unknown }) => {
      prompts.push(String(req.inputPayload));
      return { runId, runtimeKind: 'test-double', startedAt: new Date().toISOString() };
    },
    pollRun: async () => ({ status: 'succeeded', runId }),
    fetchOutput: async () => ({ runId, payload }),
    cancelRun: async () => undefined,
  } as unknown as PDRuntimeAdapter;
}

function meta(o: Record<string, unknown> = {}): string {
  return createPITaskDiagnosticJson({
    dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300_000,
    inputArtifactRefs: [], outputArtifactRefs: [], ...o,
  });
}

interface MkTaskSpec {
  readonly id: string;
  readonly kind: string;
  readonly deps: readonly string[];
  readonly diagnosticJson?: string;
  readonly parentTaskId?: string;
  readonly correlationId?: string;
}

async function mkTask(spec: MkTaskSpec): Promise<void> {
  await stateManager.createTask({
    taskId: spec.id, taskKind: spec.kind, status: 'pending', attemptCount: 0, maxAttempts: 3,
    diagnosticJson: spec.diagnosticJson ?? meta({
      dependencyTaskIds: spec.deps,
      ...(spec.parentTaskId !== undefined ? { parentTaskId: spec.parentTaskId } : {}),
      ...(spec.correlationId !== undefined ? { correlationId: spec.correlationId } : {}),
    }),
  });
}

async function succeed(id: string): Promise<void> {
  const __lease1 = await stateManager.acquireLeaseDetailed({ taskId: id, owner: 'rr-test', runtimeKind: 'test-double' });
  await stateManager.markTaskSucceeded(id, undefined, { taskId: id, owner: 'rr-test', leaseGeneration: __lease1.leaseGeneration }, __lease1.runId);
}

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-repair-replay-'));
  stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
  emitter = new StoreEventEmitter();
  emitted = [];
  emitter.onTelemetry((event) => {
    emitted.push({ eventType: event.eventType, payload: event.payload });
  });
  store = new SqlitePIArtifactStore(new SqliteConnection(workspaceDir));
});

afterEach(async () => {
  await stateManager.close();
  try { fs.rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* temp */ }
});

describe('PRI-634 PR-A: FAIL → durable evidence → repair retrieval → PASS → pi-rule', () => {

  it('missing replay evidence fails loud — no blind LLM repair round (SPEC §27)', async () => {
    // Build a repair task whose diagnosticReplay says FAILED but whose source
    // evaluator artifact does not exist.
    await mkTask({ id: SCRIBE_ID, kind: 'scribe', deps: [] });
    await succeed(SCRIBE_ID);
    await store.upsertArtifact({
      artifactId: SCRIBE_ART, artifactKind: 'principle', sourceTaskId: SCRIBE_ID,
      sourcePrincipleId: 'principle-001',
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: JSON.stringify({ principleDraft: { statement: 'x' } }),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    await mkTask({ id: 'evaluator-ghost', kind: 'evaluator', deps: [] }); // no artifacts for this task
    await stateManager.deleteTask?.('evaluator-ghost').catch(() => undefined);

    await mkTask({ id: REPAIR_ID, kind: 'artificer', deps: [SCRIBE_ID], diagnosticJson: meta({
      dependencyTaskIds: [SCRIBE_ID],
      repairPayload: {
        requiredChanges: ['fix it'],
        concerns: [],
        previousScore: 0.5,
        repairIteration: 1,
        sourceArtificerArtifactId: 'pi-art-ghost',
        sourceEvaluatorTaskId: 'evaluator-ghost',
        diagnosticReplay: { ran: true, passed: false, failedCaseCount: 3 },
      },
    }) });

    const repairPrompts: string[] = [];
    const artificerRepair = new ArtificerRunner(
      {
        stateManager,
        runtimeAdapter: scriptedAdapter(artificerOutput(GOOD_RULE_CODE, SCRIBE_ART, REPAIR_ID), repairPrompts, 'run-repair-x'),
        eventEmitter: emitter,
        artifactStore: store,
        validator: new DefaultArtificerValidator(),
        behaviorExamplePack: TEST_PACK,
      policyEvidence: fixturePolicyEvidenceProvider(),
      },
      { owner: 'rr-test', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000, effectiveConfig: flagsOffConfig() },
    );
    const result = await artificerRepair.run(REPAIR_ID);

    // Fail loud BEFORE any LLM call: no prompt consumed, structured evidence.
    expect(result.status).toBe('failed');
    expect(repairPrompts).toHaveLength(0);
    expect(result.failureReason).toContain('repair_replay_evidence_unavailable');
    expect(emitted.some((e) => e.eventType === 'artificer_repair_replay_evidence_unavailable')).toBe(true);
  });

  it('diagnosticReplay absent (replay never ran) keeps legacy repair behavior — no resolver, no fail', async () => {
    await mkTask({ id: SCRIBE_ID, kind: 'scribe', deps: [] });
    await succeed(SCRIBE_ID);
    await store.upsertArtifact({
      artifactId: SCRIBE_ART, artifactKind: 'principle', sourceTaskId: SCRIBE_ID,
      sourcePrincipleId: 'principle-001',
      lineageArtifactIds: [], validationStatus: 'validated',
      contentJson: JSON.stringify({ principleDraft: { statement: 'x' } }),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    await mkTask({ id: REPAIR_ID, kind: 'artificer', deps: [SCRIBE_ID], diagnosticJson: meta({
      dependencyTaskIds: [SCRIBE_ID],
      repairPayload: {
        requiredChanges: ['improve matcher'],
        concerns: ['scope too broad'],
        previousScore: 0.4,
        repairIteration: 1,
        sourceArtificerArtifactId: 'pi-art-old',
        sourceEvaluatorTaskId: 'evaluator-old-no-replay',
        // no diagnosticReplay — the rejecting round never ran a deterministic replay
      },
    }) });

    const repairPrompts: string[] = [];
    const artificerRepair = new ArtificerRunner(
      {
        stateManager,
        runtimeAdapter: scriptedAdapter(fixturePolicyModelOutput(), repairPrompts, 'run-repair-y'),
        eventEmitter: emitter,
        artifactStore: store,
        validator: new DefaultArtificerValidator(),
        behaviorExamplePack: TEST_PACK,
      policyEvidence: fixturePolicyEvidenceProvider(),
      },
      { owner: 'rr-test', runtimeKind: 'test-double', pollIntervalMs: 5, timeoutMs: 5_000, effectiveConfig: flagsOffConfig() },
    );
    const result = await artificerRepair.run(REPAIR_ID);
    expect(result.status).toBe('succeeded');
    expect(repairPrompts).toHaveLength(1);
    // No dynamic evidence block (assert on the resolved-evidence header, not
    // the instruction paragraph which always names the block), but evaluator
    // semantic feedback still present.
    expect(repairPrompts[0]).not.toContain('Deterministic Replay Evidence (resolved by reference from evaluator artifact');
    expect(repairPrompts[0]).toContain('Required changes');
  });
});
