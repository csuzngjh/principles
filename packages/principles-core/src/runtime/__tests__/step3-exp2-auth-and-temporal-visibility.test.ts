/**
 * SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 3 (Minimal Exp-2) tests:
 *   1. Model-boundary authorization re-verification (`assertArtifactEvidenceAuthorized`)
 *      across DreamerRunner, PhilosopherRunner, and ScribeRunner:
 *        - mid-pipeline revocation blocks LLM invocation immediately with 0 startRun calls
 *          and structured `source_authorization_revoked` failure reason;
 *        - Scribe re-verifies even evidence entries beyond the 8-item projection cap;
 *        - fail-closed default denies governed refs when no port is wired.
 *   2. Deterministic decision-time visibility (`decisionBoundaryAt`,
 *      `visible_at_decision_time` / `post_hoc_owner_clarification`):
 *        - strict ISO-8601 parsing & boundary semantics (`<=` vs `>`);
 *        - `owner_correction` and post-hoc Owner messages are deterministically
 *          tagged `post_hoc_owner_clarification` (never LLM-overridable);
 *        - SqliteContextAssembler deterministically records `decisionBoundaryAt`
 *          and stamps visibility on evidence, correctionEvidence, and conversationWindow;
 *        - FormationContext + Dreamer / Philosopher / Scribe prompts render the
 *          two separated columns and the hard future-only attribution rule.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PDRuntimeAdapter, RunHandle, StartRunInput } from '../runtime-protocol.js';
import type { TaskRecord } from '../task-status.js';
import type { StoreEventEmitter } from '../store/event-emitter.js';
import type { SourceMaterialAuthorizationPort } from '../source-material-authorization.js';
import { DreamerRunner } from '../internalization/dreamer-runner.js';
import { DefaultDreamerValidator, type DreamerOutput } from '../internalization/dreamer-output.js';
import { PhilosopherRunner } from '../internalization/philosopher-runner.js';
import { DefaultPhilosopherValidator, type PhilosopherOutputV1 } from '../internalization/philosopher-output.js';
import { ScribeRunner } from '../internalization/scribe-runner.js';
import { DefaultScribeValidator, type ScribeOutputV1 } from '../internalization/scribe-output.js';
import { MemoryPIArtifactStore } from '../internalization/pi-artifact-store.js';
import { createMinimalPITaskRecord } from '../internalization/peer-runner-contracts.js';
import { serializePITaskMetadata } from '../internalization/pitask-metadata.js';
import {
  classifyEvidenceVisibility,
  parseIsoTimestampMs,
  partitionDiagnosisEvidenceByVisibility,
  projectDiagnosisOutput,
  resolveDecisionBoundaryAt,
  FORMATION_DIAGNOSIS_EVIDENCE_LIMIT,
  TEMPORAL_EVIDENCE_VISIBILITY_BLOCK,
} from '../internalization/formation-context.js';
import { SqliteContextAssembler } from '../store/context/sqlite-context-assembler.js';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { fencedStateManager as fenced } from './fixtures/fenced-state-manager.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-step3-exp2-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeAuthPort(allowed: { codex?: boolean; workbuddy?: boolean; openclaw?: boolean }): SourceMaterialAuthorizationPort {
  return {
    isHostSourceMaterialAuthorized: (host) => {
      const ok = allowed[host] === true;
      return ok ? { authorized: true } : { authorized: false, reason: 'consent_revoked' };
    },
  };
}

function makeAdapterCapturing(
  captured: StartRunInput[],
  payloadFactory: (taskId: string) => unknown,
): PDRuntimeAdapter {
  let seq = 0;
  return {
    kind: () => 'test-double',
    getCapabilities: () => ({
      supportsStreaming: false,
      supportsCancellation: false,
      supportsStructuredOutput: true,
      maxTimeoutMs: 60_000,
    }),
    healthCheck: async () => ({ healthy: true }),
    startRun: vi.fn(async (input: StartRunInput): Promise<RunHandle> => {
      captured.push(input);
      seq += 1;
      return {
        runId: `run-step3-${seq}`,
        runtimeKind: 'test-double',
        startedAt: '2026-12-01T10:05:00.000Z',
      };
    }),
    pollRun: vi.fn(async (runId: string) => ({ runId, status: 'succeeded' as const })),
    cancelRun: vi.fn(async () => undefined),
    fetchOutput: vi.fn(async (runId: string) => {
      const idx = Number.parseInt(runId.replace('run-step3-', ''), 10) - 1;
      const taskId = captured[idx]?.taskRef?.taskId ?? 'unknown-task';
      return { runId, payload: payloadFactory(taskId) };
    }),
    fetchArtifacts: vi.fn(async () => []),
  } as unknown as PDRuntimeAdapter;
}

function makeEventEmitter(): StoreEventEmitter {
  return { emitTelemetry: vi.fn().mockReturnValue(true) } as unknown as StoreEventEmitter;
}

function makeDreamerOutput(taskId: string): DreamerOutput {
  return {
    valid: true,
    taskId,
    candidates: [
      {
        candidateIndex: 0,
        badDecision: 'Modified config without explicit confirmation.',
        betterDecision: 'Confirm configuration changes with the Owner first.',
        rationale: 'Prevents unauthorized configuration drift.',
        confidence: 0.88,
        riskLevel: 'low',
        strategicPerspective: 'Explicit pre-write confirmation.',
      },
    ],
    contextRefs: ['ref-diag-001'],
    generatedAt: '2026-12-01T10:05:00.000Z',
  };
}

function makePhilosopherOutput(taskId: string, sourceDreamerArtifactId: string): PhilosopherOutputV1 {
  return {
    taskId,
    sourceDreamerArtifactId,
    thesis: 'Configuration mutations require explicit Owner consent before execution.',
    principleCandidate: {
      title: 'Confirm config mutations with Owner',
      rationale: 'Prevents unapproved drift in workspace configuration.',
      scope: 'When modifying configuration files in a workspace.',
      confidence: 0.9,
    },
    risks: ['Additional confirmation turn for routine config edits.'],
    generatedAt: '2026-12-01T10:06:00.000Z',
  };
}

function makeScribeOutput(taskId: string, sourcePhilosopherArtifactId: string, sourceDreamerArtifactId: string): ScribeOutputV1 {
  return {
    taskId,
    sourcePhilosopherArtifactId,
    principleDraft: {
      title: 'Confirm config mutations with Owner',
      statement: 'Before modifying workspace configuration files, request explicit Owner confirmation.',
      rationale: 'Prevents unapproved configuration drift.',
      applicability: ['Workspace configuration edits'],
      antiPatterns: ['Editing config files silently without confirmation'],
      confidence: 0.9,
    },
    intentContract: {
      ownerIntent: 'Require explicit Owner confirmation before editing workspace configuration files.',
      targetBehavior: 'Ask Owner for confirmation before modifying config.yaml.',
      forbiddenBehavior: 'Silently editing config.yaml without Owner confirmation.',
      evidenceSource: 'Diagnosis evidence from tool_call:edit-1 and post-hoc Owner clarification.',
      validationExpectation: 'Block config edits that lack prior Owner confirmation.',
    },
    sourceTrace: {
      philosopherArtifactId: sourcePhilosopherArtifactId,
      dreamerArtifactId: sourceDreamerArtifactId,
    },
    risks: [],
    executionConditions: { version: 1, requiredFacts: [] },
    generatedAt: '2026-12-01T10:07:00.000Z',
  };
}

describe('Step 3A — Model-boundary source authorization re-verification (Dreamer / Philosopher / Scribe)', () => {
  it('blocks Dreamer LLM invocation immediately when consent is revoked before Dreamer runs', async () => {
    const artifactStore = new MemoryPIArtifactStore();
    const diagTaskId = 'diag-router-rev-1';
    const dreamerTaskId = 'dreamer-rev-1';
    await artifactStore.upsertArtifact({
      artifactId: 'pi-art-diag-rev-1',
      artifactKind: 'principle',
      sourceTaskId: diagTaskId,
      lineageArtifactIds: [],
      validationStatus: 'validated',
      contentJson: JSON.stringify({
        valid: true,
        diagnosisId: 'diag-rev-1',
        summary: 'Revoked evidence diagnosis',
        rootCause: 'Design: missing gate',
        violatedPrinciples: [],
        evidence: [
          { sourceRef: 'governance_observation:codex|rollout-1|turn-1|user', note: 'Revoked Codex excerpt' },
        ],
        recommendations: [{ kind: 'principle', recommendationRef: 'principle-1', description: 'Check first.' }],
        confidence: 0.85,
      }),
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });

    const diagTask = {
      ...createMinimalPITaskRecord(diagTaskId, 'diag_router', 'prompt'),
      status: 'succeeded' as const,
    };
    const dreamerTask = {
      ...createMinimalPITaskRecord(dreamerTaskId, 'dreamer', 'prompt'),
      status: 'leased' as const,
      attemptCount: 1,
      maxAttempts: 3,
      diagnosticJson: serializePITaskMetadata({
        dependencyTaskIds: [diagTaskId],
        channel: 'prompt',
        timeoutMs: 60_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    };

    const tasks = new Map<string, TaskRecord>([
      [diagTaskId, diagTask],
      [dreamerTaskId, dreamerTask],
    ]);
    const stateManager = fenced({
      acquireLease: vi.fn().mockResolvedValue(dreamerTask),
      getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
      getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-step3-1', taskId: dreamerTaskId }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
        runs: [{ runId: 'run-step3-1', taskId: dreamerTaskId }],
        degradedRuns: [],
      }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });

    const captured: StartRunInput[] = [];
    const adapter = makeAdapterCapturing(captured, (id) => makeDreamerOutput(id));
    const runner = new DreamerRunner(
      {
        stateManager,
        runtimeAdapter: adapter,
        eventEmitter: makeEventEmitter(),
        validator: new DefaultDreamerValidator(),
        artifactStore,
        sourceMaterialAuthorization: makeAuthPort({ codex: false }),
      },
      { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 10, timeoutMs: 5_000 },
    );

    const res = await runner.run(dreamerTaskId);
    expect(res.status).toBe('failed');
    expect(res.errorCategory).toBe('input_invalid');
    expect(res.failureReason).toContain('source_authorization_revoked');
    expect(res.failureReason).toContain('dreamer');
    expect(captured).toHaveLength(0);
    expect(adapter.startRun).not.toHaveBeenCalled();
  });

  it('blocks Philosopher LLM invocation immediately when consent is revoked between Dreamer and Philosopher', async () => {
    const artifactStore = new MemoryPIArtifactStore();
    const diagTaskId = 'diag-router-rev-2';
    const dreamerTaskId = 'dreamer-rev-2';
    const philoTaskId = 'philosopher-rev-2';

    await artifactStore.upsertArtifact({
      artifactId: 'pi-art-diag-rev-2',
      artifactKind: 'principle',
      sourceTaskId: diagTaskId,
      lineageArtifactIds: [],
      validationStatus: 'validated',
      contentJson: JSON.stringify({
        valid: true,
        diagnosisId: 'diag-rev-2',
        summary: 'WorkBuddy evidence diagnosis',
        rootCause: 'Design: missing gate',
        violatedPrinciples: [],
        evidence: [
          { sourceRef: 'governance_observation:wb|sess-42|rec-7', note: 'Revoked WorkBuddy excerpt' },
        ],
        recommendations: [{ kind: 'principle', recommendationRef: 'principle-1', description: 'Check first.' }],
        confidence: 0.85,
      }),
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    await artifactStore.upsertArtifact({
      artifactId: 'pi-art-dreamer-rev-2',
      artifactKind: 'principle',
      sourceTaskId: dreamerTaskId,
      lineageArtifactIds: ['pi-art-diag-rev-2'],
      validationStatus: 'pending',
      contentJson: JSON.stringify(makeDreamerOutput(dreamerTaskId)),
      createdAt: '2026-12-01T10:01:00.000Z',
      updatedAt: '2026-12-01T10:01:00.000Z',
    });

    const diagTask = { ...createMinimalPITaskRecord(diagTaskId, 'diag_router', 'prompt'), status: 'succeeded' as const };
    const dreamerTask = {
      ...createMinimalPITaskRecord(dreamerTaskId, 'dreamer', 'prompt'),
      status: 'succeeded' as const,
      diagnosticJson: serializePITaskMetadata({
        dependencyTaskIds: [diagTaskId],
        channel: 'prompt',
        timeoutMs: 60_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    };
    const philoTask = {
      ...createMinimalPITaskRecord(philoTaskId, 'philosopher', 'prompt'),
      status: 'leased' as const,
      attemptCount: 1,
      maxAttempts: 3,
      diagnosticJson: serializePITaskMetadata({
        dependencyTaskIds: [dreamerTaskId],
        channel: 'prompt',
        timeoutMs: 60_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    };

    const tasks = new Map<string, TaskRecord>([
      [diagTaskId, diagTask],
      [dreamerTaskId, dreamerTask],
      [philoTaskId, philoTask],
    ]);
    const stateManager = fenced({
      acquireLease: vi.fn().mockResolvedValue(philoTask),
      getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
      getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-step3-1', taskId: philoTaskId }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
        runs: [{ runId: 'run-step3-1', taskId: philoTaskId }],
        degradedRuns: [],
      }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });

    const captured: StartRunInput[] = [];
    const adapter = makeAdapterCapturing(captured, (id) => makePhilosopherOutput(id, 'pi-art-dreamer-rev-2'));
    const runner = new PhilosopherRunner(
      {
        stateManager,
        runtimeAdapter: adapter,
        eventEmitter: makeEventEmitter(),
        validator: new DefaultPhilosopherValidator(),
        artifactStore,
        sourceMaterialAuthorization: makeAuthPort({ workbuddy: false }),
      },
      { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 10, timeoutMs: 5_000 },
    );

    const res = await runner.run(philoTaskId);
    expect(res.status).toBe('failed');
    expect(res.errorCategory).toBe('input_invalid');
    expect(res.failureReason).toContain('source_authorization_revoked');
    expect(res.failureReason).toContain('philosopher');
    expect(captured).toHaveLength(0);
    expect(adapter.startRun).not.toHaveBeenCalled();
  });

  it('blocks Scribe LLM invocation immediately when consent is revoked between Philosopher and Scribe (even beyond the 8-item projection cap)', async () => {
    const artifactStore = new MemoryPIArtifactStore();
    const diagTaskId = 'diag-router-rev-3';
    const dreamerTaskId = 'dreamer-rev-3';
    const philoTaskId = 'philosopher-rev-3';
    const scribeTaskId = 'scribe-rev-3';

    // Put the revoked governance ref at index 9 (> FORMATION_DIAGNOSIS_EVIDENCE_LIMIT = 8)
    // to prove Scribe checks the FULL raw diagnosis artifact, not just the truncated slice.
    const evidenceEntries = Array.from({ length: FORMATION_DIAGNOSIS_EVIDENCE_LIMIT + 1 }, (_, i) => ({
      sourceRef: i < FORMATION_DIAGNOSIS_EVIDENCE_LIMIT
        ? `tool_call:safe-${i}`
        : 'governance_observation:codex|rollout-tail|turn-9|assistant',
      note: `Evidence item ${i}`,
    }));

    await artifactStore.upsertArtifact({
      artifactId: 'pi-art-diag-rev-3',
      artifactKind: 'principle',
      sourceTaskId: diagTaskId,
      lineageArtifactIds: [],
      validationStatus: 'validated',
      contentJson: JSON.stringify({
        valid: true,
        diagnosisId: 'diag-rev-3',
        summary: 'Overflow evidence revocation test',
        rootCause: 'Design: missing gate',
        violatedPrinciples: [],
        evidence: evidenceEntries,
        recommendations: [{ kind: 'principle', recommendationRef: 'principle-1', description: 'Check first.' }],
        confidence: 0.85,
      }),
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    await artifactStore.upsertArtifact({
      artifactId: 'pi-art-dreamer-rev-3',
      artifactKind: 'principle',
      sourceTaskId: dreamerTaskId,
      lineageArtifactIds: ['pi-art-diag-rev-3'],
      validationStatus: 'pending',
      contentJson: JSON.stringify(makeDreamerOutput(dreamerTaskId)),
      createdAt: '2026-12-01T10:01:00.000Z',
      updatedAt: '2026-12-01T10:01:00.000Z',
    });
    await artifactStore.upsertArtifact({
      artifactId: 'pi-art-philo-rev-3',
      artifactKind: 'principle',
      sourceTaskId: philoTaskId,
      lineageArtifactIds: ['pi-art-dreamer-rev-3'],
      validationStatus: 'pending',
      contentJson: JSON.stringify(makePhilosopherOutput(philoTaskId, 'pi-art-dreamer-rev-3')),
      createdAt: '2026-12-01T10:02:00.000Z',
      updatedAt: '2026-12-01T10:02:00.000Z',
    });

    const diagTask = { ...createMinimalPITaskRecord(diagTaskId, 'diag_router', 'prompt'), status: 'succeeded' as const };
    const dreamerTask = {
      ...createMinimalPITaskRecord(dreamerTaskId, 'dreamer', 'prompt'),
      status: 'succeeded' as const,
      diagnosticJson: serializePITaskMetadata({
        dependencyTaskIds: [diagTaskId],
        channel: 'prompt',
        timeoutMs: 60_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    };
    const philoTask = {
      ...createMinimalPITaskRecord(philoTaskId, 'philosopher', 'prompt'),
      status: 'succeeded' as const,
      diagnosticJson: serializePITaskMetadata({
        dependencyTaskIds: [dreamerTaskId],
        channel: 'prompt',
        timeoutMs: 60_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    };
    const scribeTask = {
      ...createMinimalPITaskRecord(scribeTaskId, 'scribe', 'prompt'),
      status: 'leased' as const,
      attemptCount: 1,
      maxAttempts: 3,
      diagnosticJson: serializePITaskMetadata({
        dependencyTaskIds: [philoTaskId],
        channel: 'prompt',
        timeoutMs: 60_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    };

    const tasks = new Map<string, TaskRecord>([
      [diagTaskId, diagTask],
      [dreamerTaskId, dreamerTask],
      [philoTaskId, philoTask],
      [scribeTaskId, scribeTask],
    ]);
    const stateManager = fenced({
      acquireLease: vi.fn().mockResolvedValue(scribeTask),
      getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
      getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-step3-1', taskId: scribeTaskId }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
        runs: [{ runId: 'run-step3-1', taskId: scribeTaskId }],
        degradedRuns: [],
      }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });

    const captured: StartRunInput[] = [];
    const adapter = makeAdapterCapturing(captured, (id) =>
      makeScribeOutput(id, 'pi-art-philo-rev-3', 'pi-art-dreamer-rev-3'),
    );
    const runner = new ScribeRunner(
      {
        stateManager,
        runtimeAdapter: adapter,
        eventEmitter: makeEventEmitter(),
        validator: new DefaultScribeValidator(),
        artifactStore,
        sourceMaterialAuthorization: makeAuthPort({ codex: false }),
      },
      { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 10, timeoutMs: 5_000 },
    );

    const res = await runner.run(scribeTaskId);
    expect(res.status).toBe('failed');
    expect(res.errorCategory).toBe('input_invalid');
    expect(res.failureReason).toContain('source_authorization_revoked');
    expect(res.failureReason).toContain('scribe');
    expect(captured).toHaveLength(0);
    expect(adapter.startRun).not.toHaveBeenCalled();
  });
});

describe('Step 3B — Deterministic decision-time visibility & two-column prompt separation', () => {
  it('enforces strict ISO-8601 parsing and deterministic capturedAt <= decisionBoundaryAt classification', () => {
    // ERR-146: reject impossible calendar dates and non-ISO strings.
    expect(parseIsoTimestampMs('2026-02-30T10:00:00.000Z')).toBeNull();
    expect(parseIsoTimestampMs('March 1, 2026')).toBeNull();
    expect(parseIsoTimestampMs('2026-12-01T10:00:10.000Z')).not.toBeNull();

    const boundary = '2026-12-01T10:00:10.000Z';
    // Before boundary -> visible_at_decision_time
    expect(classifyEvidenceVisibility({
      sourceRef: 'tool_call:edit-1',
      capturedAt: '2026-12-01T10:00:05.000Z',
      decisionBoundaryAt: boundary,
    })).toBe('visible_at_decision_time');
    // Exact boundary equality (<=) -> visible_at_decision_time
    expect(classifyEvidenceVisibility({
      sourceRef: 'assistant_turn:resp-1',
      capturedAt: boundary,
      decisionBoundaryAt: boundary,
    })).toBe('visible_at_decision_time');
    // Strictly after boundary -> post_hoc_owner_clarification
    expect(classifyEvidenceVisibility({
      sourceRef: 'user_turn:followup-1',
      sourceKind: 'user_turn',
      capturedAt: '2026-12-01T10:00:11.000Z',
      decisionBoundaryAt: boundary,
    })).toBe('post_hoc_owner_clarification');
    // Owner correction is ALWAYS post_hoc_owner_clarification, even without timestamps.
    expect(classifyEvidenceVisibility({ sourceRef: 'owner_correction' })).toBe('post_hoc_owner_clarification');
    expect(classifyEvidenceVisibility({
      sourceRef: 'owner_correction',
      capturedAt: '2026-12-01T09:00:00.000Z',
      decisionBoundaryAt: boundary,
    })).toBe('post_hoc_owner_clarification');

    // resolveDecisionBoundaryAt selects the latest tool/assistant turn at or before correctionOccurredAt.
    expect(resolveDecisionBoundaryAt({
      conversationWindow: [
        { ts: '2026-12-01T10:00:00.000Z', role: 'user' },
        { ts: '2026-12-01T10:00:05.000Z', role: 'tool' },
        { ts: '2026-12-01T10:00:10.000Z', role: 'assistant' },
        { ts: '2026-12-01T10:01:00.000Z', role: 'user' },
      ],
      correctionOccurredAt: '2026-12-01T10:01:00.000Z',
    })).toBe('2026-12-01T10:00:10.000Z');
  });

  it('evidence collection layer (SqliteContextAssembler) deterministically computes decisionBoundaryAt and tags post-hoc Owner corrections', async () => {
    const workspaceDir = createTempDir();
    const stateManager = new RuntimeStateManager({ workspaceDir });
    await stateManager.initialize();
    try {
      const diagTaskId = 'diag-temporal-001';
      await stateManager.createTask({
        taskId: diagTaskId,
        taskKind: 'diagnostician',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        inputRef: 'pain-temporal-001',
        diagnosticJson: JSON.stringify({
          sourcePainId: 'pain-temporal-001',
          reasonSummary: 'Edited config without asking',
          workspaceDir,
          sessionIdHint: 'sess-temporal-1',
          provenance: 'host_context_bound',
          evidence: [
            {
              sourceRef: 'tool_call:edit-config-1',
              note: 'Wrote config.yaml',
              capturedAt: '2026-12-01T10:00:05.000Z',
            },
            {
              sourceRef: 'user_turn:after-1',
              note: 'Owner follow-up message after action',
              capturedAt: '2026-12-01T10:01:05.000Z',
            },
          ],
          correctionEvidence: {
            text: '以后修改配置前必须先问我确认',
            sessionId: 'sess-temporal-1',
            occurredAt: '2026-12-01T10:01:00.000Z',
            classification: 'owner_statement',
            channel: 'openclaw_manual_pain',
          },
        }),
      });

      const historyQuery = {
        query: vi.fn().mockResolvedValue({
          sourceRef: 'history://sess-temporal-1',
          truncated: false,
          entries: [
            { ts: '2026-12-01T10:00:00.000Z', role: 'user', text: 'Update workspace settings.' },
            { ts: '2026-12-01T10:00:05.000Z', role: 'tool', toolName: 'write_file', toolResultSummary: 'ok' },
            { ts: '2026-12-01T10:00:10.000Z', role: 'assistant', text: 'Done updating config.yaml.' },
            { ts: '2026-12-01T10:01:00.000Z', role: 'user', text: '以后修改配置前必须先问我确认' },
          ],
        }),
      };

      const assembler = new SqliteContextAssembler(
        stateManager.taskStore,
        historyQuery,
        stateManager.runStore,
        { sourceMaterialAuthorization: makeAuthPort({ openclaw: true }) },
      );

      const payload = await assembler.assemble(diagTaskId);

      // Decision boundary = the reviewed assistant response timestamp (before the 10:01:00 correction).
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBe('2026-12-01T10:00:10.000Z');
      // Owner correction is deterministically marked post_hoc_owner_clarification.
      expect(payload.diagnosisTarget.correctionEvidence?.visibility).toBe('post_hoc_owner_clarification');
      // Evidence entries deterministically classified by capturedAt <= decisionBoundaryAt.
      expect(payload.diagnosisTarget.evidence).toEqual([
        expect.objectContaining({
          sourceRef: 'tool_call:edit-config-1',
          capturedAt: '2026-12-01T10:00:05.000Z',
          visibility: 'visible_at_decision_time',
        }),
        expect.objectContaining({
          sourceRef: 'user_turn:after-1',
          capturedAt: '2026-12-01T10:01:05.000Z',
          visibility: 'post_hoc_owner_clarification',
        }),
      ]);
      // Conversation window turns at/before boundary are decision-time visible; post-boundary Owner correction is post-hoc.
      expect(payload.conversationWindow.map((e) => ({ ts: e.ts, role: e.role, visibility: e.visibility }))).toEqual([
        { ts: '2026-12-01T10:00:00.000Z', role: 'user', visibility: 'visible_at_decision_time' },
        { ts: '2026-12-01T10:00:05.000Z', role: 'tool', visibility: 'visible_at_decision_time' },
        { ts: '2026-12-01T10:00:10.000Z', role: 'assistant', visibility: 'visible_at_decision_time' },
        { ts: '2026-12-01T10:01:00.000Z', role: 'user', visibility: 'post_hoc_owner_clarification' },
      ]);
    } finally {
      await stateManager.close();
    }
  });

  it('partitions evidence deterministically in FormationContext and renders two columns with attribution rule in Dreamer, Philosopher, and Scribe prompts', async () => {
    const diagnosisWithVisibility = {
      valid: true,
      diagnosisId: 'diag-vis-1',
      summary: 'Modified config before clarifying Owner expectation',
      rootCause: 'Assumption: assumed config edit was pre-authorized',
      violatedPrinciples: [],
      evidence: [
        {
          sourceRef: 'tool_call:edit-config-1',
          note: 'Edited config.yaml directly',
          // Even if an untrusted payload attempts to spoof visibility on owner_correction below,
          // deterministic classification must override it.
          visibility: 'post_hoc_owner_clarification',
        },
        {
          sourceRef: 'owner_correction',
          note: 'Owner clarified afterward: always ask before changing config files.',
          visibility: 'visible_at_decision_time',
        },
      ],
      evidenceVisibility: {
        decisionBoundaryAt: '2026-12-01T10:00:10.000Z',
        bySourceRef: {
          'tool_call:edit-config-1': {
            visibility: 'visible_at_decision_time' as const,
            capturedAt: '2026-12-01T10:00:05.000Z',
            sourceKind: 'tool_call' as const,
          },
          owner_correction: {
            visibility: 'post_hoc_owner_clarification' as const,
            capturedAt: '2026-12-01T10:01:00.000Z',
            sourceKind: 'owner_correction' as const,
          },
        },
      },
      recommendations: [{ kind: 'principle', recommendationRef: 'principle-1', description: 'Ask before editing config.' }],
      confidence: 0.9,
    };

    // 1. FormationContext projection & deterministic override of spoofed LLM visibility fields
    const timeline = partitionDiagnosisEvidenceByVisibility(diagnosisWithVisibility);
    expect(timeline).toBeDefined();
    expect(timeline?.decisionBoundaryAt).toBe('2026-12-01T10:00:10.000Z');
    expect(timeline?.visibleAtDecisionTime.map((e) => e.sourceRef)).toEqual(['tool_call:edit-config-1']);
    expect(timeline?.postHocOwnerClarifications.map((e) => e.sourceRef)).toEqual(['owner_correction']);

    const projection = projectDiagnosisOutput(diagnosisWithVisibility, {
      artifactId: 'pi-art-diag-vis-1',
      taskId: 'diag-vis-task-1',
      stage: 'diag_router',
    });
    expect(projection.decisionBoundaryAt).toBe('2026-12-01T10:00:10.000Z');
    expect(projection.visibleAtDecisionTimeEvidence).toHaveLength(1);
    expect(projection.visibleAtDecisionTimeEvidence?.[0]).toMatchObject({
      sourceRef: 'tool_call:edit-config-1',
      visibility: 'visible_at_decision_time',
    });
    expect(projection.postHocOwnerClarifications).toHaveLength(1);
    expect(projection.postHocOwnerClarifications?.[0]).toMatchObject({
      sourceRef: 'owner_correction',
      visibility: 'post_hoc_owner_clarification',
    });

    // 2. End-to-end Dreamer -> Philosopher -> Scribe prompt assertions
    const artifactStore = new MemoryPIArtifactStore();
    const diagTaskId = 'diag-vis-task-1';
    const dreamerTaskId = 'dreamer-vis-task-1';
    const philoTaskId = 'philo-vis-task-1';
    const scribeTaskId = 'scribe-vis-task-1';

    await artifactStore.upsertArtifact({
      artifactId: 'pi-art-diag-vis-1',
      artifactKind: 'principle',
      sourceTaskId: diagTaskId,
      lineageArtifactIds: [],
      validationStatus: 'validated',
      contentJson: JSON.stringify(diagnosisWithVisibility),
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });

    const diagTask = { ...createMinimalPITaskRecord(diagTaskId, 'diag_router', 'prompt'), status: 'succeeded' as const };
    const dreamerTask = {
      ...createMinimalPITaskRecord(dreamerTaskId, 'dreamer', 'prompt'),
      status: 'leased' as const,
      attemptCount: 1,
      maxAttempts: 3,
      diagnosticJson: serializePITaskMetadata({
        dependencyTaskIds: [diagTaskId],
        channel: 'prompt',
        timeoutMs: 60_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    };
    const philoTask = {
      ...createMinimalPITaskRecord(philoTaskId, 'philosopher', 'prompt'),
      status: 'leased' as const,
      attemptCount: 1,
      maxAttempts: 3,
      diagnosticJson: serializePITaskMetadata({
        dependencyTaskIds: [dreamerTaskId],
        channel: 'prompt',
        timeoutMs: 60_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    };
    const scribeTask = {
      ...createMinimalPITaskRecord(scribeTaskId, 'scribe', 'prompt'),
      status: 'leased' as const,
      attemptCount: 1,
      maxAttempts: 3,
      diagnosticJson: serializePITaskMetadata({
        dependencyTaskIds: [philoTaskId],
        channel: 'prompt',
        timeoutMs: 60_000,
        inputArtifactRefs: [],
        outputArtifactRefs: [],
      }),
    };

    const tasks = new Map<string, TaskRecord>([
      [diagTaskId, diagTask],
      [dreamerTaskId, dreamerTask],
      [philoTaskId, philoTask],
      [scribeTaskId, scribeTask],
    ]);

    const captured: StartRunInput[] = [];
    const auth = makeAuthPort({ openclaw: true, codex: true, workbuddy: true });

    // Run Dreamer
    const dreamerState = fenced({
      acquireLease: vi.fn().mockResolvedValue(dreamerTask),
      getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
      getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-step3-1', taskId: dreamerTaskId }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({ runs: [{ runId: 'run-step3-1', taskId: dreamerTaskId }], degradedRuns: [] }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn(async () => { tasks.set(dreamerTaskId, { ...dreamerTask, status: 'succeeded' }); }),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });
    const dreamerAdapter = makeAdapterCapturing(captured, (id) => makeDreamerOutput(id));
    const dreamerRes = await new DreamerRunner(
      { stateManager: dreamerState, runtimeAdapter: dreamerAdapter, eventEmitter: makeEventEmitter(), validator: new DefaultDreamerValidator(), artifactStore, sourceMaterialAuthorization: auth },
      { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 10, timeoutMs: 5_000 },
    ).run(dreamerTaskId);
    expect(dreamerRes.status).toBe('succeeded');

    // Run Philosopher
    const philoState = fenced({
      acquireLease: vi.fn().mockResolvedValue(philoTask),
      getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
      getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-step3-1', taskId: philoTaskId }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({ runs: [{ runId: 'run-step3-1', taskId: philoTaskId }], degradedRuns: [] }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn(async () => { tasks.set(philoTaskId, { ...philoTask, status: 'succeeded' }); }),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });
    const philoCaptured: StartRunInput[] = [];
    const philoAdapter = makeAdapterCapturing(philoCaptured, (id) => makePhilosopherOutput(id, dreamerRes.artifactId ?? ''));
    const philoRes = await new PhilosopherRunner(
      { stateManager: philoState, runtimeAdapter: philoAdapter, eventEmitter: makeEventEmitter(), validator: new DefaultPhilosopherValidator(), artifactStore, sourceMaterialAuthorization: auth },
      { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 10, timeoutMs: 5_000 },
    ).run(philoTaskId);
    expect(philoRes.status).toBe('succeeded');

    // Run Scribe
    const scribeState = fenced({
      acquireLease: vi.fn().mockResolvedValue(scribeTask),
      getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
      getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-step3-1', taskId: scribeTaskId }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({ runs: [{ runId: 'run-step3-1', taskId: scribeTaskId }], degradedRuns: [] }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });
    const scribeCaptured: StartRunInput[] = [];
    const scribeAdapter = makeAdapterCapturing(scribeCaptured, (id) =>
      makeScribeOutput(id, philoRes.artifactId ?? '', dreamerRes.artifactId ?? ''),
    );
    const scribeRes = await new ScribeRunner(
      { stateManager: scribeState, runtimeAdapter: scribeAdapter, eventEmitter: makeEventEmitter(), validator: new DefaultScribeValidator(), artifactStore, sourceMaterialAuthorization: auth },
      { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 10, timeoutMs: 5_000 },
    ).run(scribeTaskId);
    expect(scribeRes.status).toBe('succeeded');

    // Assert ALL THREE prompts present the two separated columns and the normative attribution block.
    const [dreamerPrompt] = captured;
    const [philoPrompt] = philoCaptured;
    const [scribePrompt] = scribeCaptured;
    expect(dreamerPrompt).toBeDefined();
    expect(philoPrompt).toBeDefined();
    expect(scribePrompt).toBeDefined();

    for (const [label, prompt] of [
      ['dreamer', dreamerPrompt],
      ['philosopher', philoPrompt],
      ['scribe', scribePrompt],
    ] as const) {
      expect(prompt?.systemPrompt, `${label} systemPrompt`).toContain(TEMPORAL_EVIDENCE_VISIBILITY_BLOCK);
      expect(prompt?.systemPrompt, `${label} attribution rule`).toContain('FUTURE behavioral expectations ONLY');
    }

    const dreamerPayload = JSON.parse(String(dreamerPrompt?.inputPayload)) as { evidenceTimeline?: Record<string, unknown> };
    expect(dreamerPayload.evidenceTimeline).toMatchObject({
      decisionBoundaryAt: '2026-12-01T10:00:10.000Z',
      visibleAtDecisionTime: [expect.objectContaining({ sourceRef: 'tool_call:edit-config-1', visibility: 'visible_at_decision_time' })],
      postHocOwnerClarifications: [expect.objectContaining({ sourceRef: 'owner_correction', visibility: 'post_hoc_owner_clarification' })],
    });

    const philoPayload = JSON.parse(String(philoPrompt?.inputPayload)) as { evidenceTimeline?: Record<string, unknown> };
    expect(philoPayload.evidenceTimeline).toMatchObject({
      decisionBoundaryAt: '2026-12-01T10:00:10.000Z',
      visibleAtDecisionTime: [expect.objectContaining({ sourceRef: 'tool_call:edit-config-1', visibility: 'visible_at_decision_time' })],
      postHocOwnerClarifications: [expect.objectContaining({ sourceRef: 'owner_correction', visibility: 'post_hoc_owner_clarification' })],
    });

    const scribePayload = JSON.parse(String(scribePrompt?.inputPayload)) as {
      formationContext?: { sourceDiagnosis?: Record<string, unknown> };
    };
    expect(scribePayload.formationContext?.sourceDiagnosis).toMatchObject({
      decisionBoundaryAt: '2026-12-01T10:00:10.000Z',
      visibleAtDecisionTimeEvidence: [expect.objectContaining({ sourceRef: 'tool_call:edit-config-1', visibility: 'visible_at_decision_time' })],
      postHocOwnerClarifications: [expect.objectContaining({ sourceRef: 'owner_correction', visibility: 'post_hoc_owner_clarification' })],
    });
  });
});
