/**
 * SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 1 tests:
 *   - DreamerRunner reads the seeded candidate's persisted `sourceRecommendation`
 *     and injects `focusedRecommendation` into the Dreamer prompt.
 *   - Safe, observable degradation (`dreamer_focused_recommendation_unavailable`)
 *     when seed candidateId, candidate store, candidate row, or sourceRecommendationJson
 *     is missing or malformed — never fabricates a recommendation.
 *   - Real SQLite RuntimeStateManager integration: a single diagnosis containing
 *     2 independent recommendations seeds 2 Dreamer chains whose focused targets
 *     are strictly isolated while both retain the full shared diagnosis background.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PDRuntimeAdapter, RunHandle, StartRunInput } from '../runtime-protocol.js';
import type { StoreEventEmitter } from '../store/event-emitter.js';
import { DreamerRunner } from '../internalization/dreamer-runner.js';
import { DefaultDreamerValidator, type DreamerOutput } from '../internalization/dreamer-output.js';
import { MemoryPIArtifactStore } from '../internalization/pi-artifact-store.js';
import { createMinimalPITaskRecord } from '../internalization/peer-runner-contracts.js';
import { buildDreamerSeedFromCandidate } from '../internalization/intake-to-internalization-bridge.js';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { fencedStateManager as fenced, installPIArtifactCommitMock } from './fixtures/fenced-state-manager.js';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-step1-dreamer-focus-'));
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

function makeValidDreamerOutput(taskId: string, betterDecision: string): DreamerOutput {
  return {
    valid: true,
    taskId,
    candidates: [
      {
        candidateIndex: 0,
        badDecision: 'Acted without the required safeguard.',
        betterDecision,
        rationale: 'Directly addresses the seeded focused recommendation.',
        confidence: 0.85,
        riskLevel: 'low',
        strategicPerspective: 'Scoped intervention for the assigned recommendation.',
      },
    ],
    contextRefs: [],
    generatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function makeMockAdapter(captured: StartRunInput[], outputByTask: (taskId: string) => DreamerOutput): PDRuntimeAdapter {
  let runSeq = 0;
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
      runSeq += 1;
      return {
        runId: `run-dreamer-${runSeq}`,
        runtimeKind: 'test-double',
        startedAt: '2026-12-01T00:00:00.000Z',
      };
    }),
    pollRun: vi.fn(async (runId: string) => ({
      runId,
      status: 'succeeded' as const,
    })),
    cancelRun: vi.fn(async () => undefined),
    fetchOutput: vi.fn(async (runId: string) => {
      const idx = Number.parseInt(runId.replace('run-dreamer-', ''), 10) - 1;
      const taskId = captured[idx]?.taskRef?.taskId ?? 'unknown-task';
      return {
        runId,
        payload: outputByTask(taskId),
      };
    }),
    fetchArtifacts: vi.fn(async () => []),
  } as unknown as PDRuntimeAdapter;
}

describe('DreamerRunner Step 1 focusedRecommendation (unit + SQLite integration)', () => {
  it('isolates focusedRecommendation across 2 Dreamer chains from one diagnosis while keeping shared background evidence', async () => {
    const workspaceDir = createTempWorkspace();
    const stateManager = new RuntimeStateManager({ workspaceDir });
    await stateManager.initialize();

    try {
      const diagTaskId = 'diag-router-multi-001';
      await stateManager.createTask({
        taskId: diagTaskId,
        taskKind: 'diag_router',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        inputRef: 'pain-multi-001',
      });

      const leasedDiag = await stateManager.acquireLeaseDetailed({
        taskId: diagTaskId,
        owner: 'test-owner',
        runtimeKind: 'test-double',
        durationMs: 60_000,
      });
      const diagRunId = leasedDiag.runId;

      const sharedDiagnosis = {
        schemaVersion: 'diagnostician-output-v2' as const,
        valid: true,
        diagnosisId: 'diag-multi-001',
        summary: 'Agent modified config without approval and skipped post-change delivery verification.',
        rootCause: 'Design: Missing pre-change authorization gate and missing post-change verification step.',
        violatedPrinciples: [
          { rationale: 'Modified config without explicit Owner consent.' },
          { rationale: 'Reported completion without verifying live artifact state.' },
        ],
        evidence: [
          { sourceRef: 'tool_call:edit-config-1', note: 'Edited config.yaml without asking Owner.' },
          { sourceRef: 'assistant_turn:report-1', note: 'Claimed config update succeeded without checking reload.' },
        ],
        recommendations: [
          {
            kind: 'principle' as const,
            recommendationRef: 'principle-1',
            description: 'Require explicit Owner approval before modifying workspace configuration files.',
            abstractedPrinciple: 'Obtain explicit Owner approval before modifying configuration files.',
          },
          {
            kind: 'principle' as const,
            recommendationRef: 'principle-2',
            description: 'Verify the effective delivered state before reporting task completion.',
            abstractedPrinciple: 'Verify actual post-change state before declaring completion.',
          },
        ],
        confidence: 0.9,
        ambiguityNotes: [],
      };

      const committed = await stateManager.commitDiagnosticianAndFinalize({
        fence: {
          taskId: diagTaskId,
          owner: 'test-owner',
          leaseGeneration: leasedDiag.leaseGeneration,
        },
        runId: diagRunId,
        commit: {
          taskId: diagTaskId,
          runId: diagRunId,
          output: sharedDiagnosis,
          idempotencyKey: `${diagTaskId}:${diagRunId}`,
        },
        piArtifact: {
          artifactId: 'pi-art-diag-multi-001',
          artifactKind: 'principle',
          sourceTaskId: diagTaskId,
          lineageArtifactIds: [],
          validationStatus: 'accepted',
          contentJson: JSON.stringify(sharedDiagnosis),
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      });

      expect(committed.commit.candidateCount).toBe(2);
      const candidates = await stateManager.getCandidatesByTaskId(diagTaskId);
      expect(candidates).toHaveLength(2);

      const configCandidate = candidates.find((c) => c.description.includes('configuration files'));
      const verifyCandidate = candidates.find((c) => c.description.includes('Verify the effective delivered state'));
      expect(configCandidate).toBeDefined();
      expect(verifyCandidate).toBeDefined();
      if (!configCandidate || !verifyCandidate) throw new Error('Expected both candidates');

      const seed1 = buildDreamerSeedFromCandidate(configCandidate, {
        route: 'principle-ledger',
        ready: true,
        sourcePainId: 'pain-multi-001',
      });
      const seed2 = buildDreamerSeedFromCandidate(verifyCandidate, {
        route: 'principle-ledger',
        ready: true,
        sourcePainId: 'pain-multi-001',
      });
      if (Object.hasOwn(seed1, 'decision') || Object.hasOwn(seed2, 'decision')) {
        throw new Error('Expected both candidates to produce Dreamer task seeds');
      }
      const taskSeed1 = seed1 as Extract<typeof seed1, { diagnosticJson: string }>;
      const taskSeed2 = seed2 as Extract<typeof seed2, { diagnosticJson: string }>;

      await stateManager.createTask({
        taskId: taskSeed1.taskId,
        taskKind: taskSeed1.taskKind,
        status: taskSeed1.status,
        attemptCount: taskSeed1.attemptCount,
        maxAttempts: taskSeed1.maxAttempts,
        diagnosticJson: taskSeed1.diagnosticJson,
      });
      await stateManager.createTask({
        taskId: taskSeed2.taskId,
        taskKind: taskSeed2.taskKind,
        status: taskSeed2.status,
        attemptCount: taskSeed2.attemptCount,
        maxAttempts: taskSeed2.maxAttempts,
        diagnosticJson: taskSeed2.diagnosticJson,
      });

      const capturedInputs: StartRunInput[] = [];
      const emittedEvents: { eventType: string; payload: Record<string, unknown> }[] = [];
      const eventEmitter = {
        emitTelemetry: vi.fn((evt: { eventType: string; payload: Record<string, unknown> }) => {
          emittedEvents.push(evt);
          return true;
        }),
      } as unknown as StoreEventEmitter;

      const adapter = makeMockAdapter(capturedInputs, (taskId) =>
        makeValidDreamerOutput(
          taskId,
          taskId === taskSeed1.taskId
            ? 'Ask Owner for explicit confirmation before changing configuration.'
            : 'Inspect effective runtime state before declaring completion.',
        ),
      );

      const runner = new DreamerRunner(
        {
          stateManager,
          runtimeAdapter: adapter,
          eventEmitter,
          validator: new DefaultDreamerValidator(),
          artifactStore: stateManager.piArtifactStore,
        },
        {
          owner: 'test-dreamer-owner',
          runtimeKind: 'test-double',
          pollIntervalMs: 10,
          timeoutMs: 5_000,
        },
      );

      const res1 = await runner.run(taskSeed1.taskId);
      const res2 = await runner.run(taskSeed2.taskId);

      expect(res1.status).toBe('succeeded');
      expect(res2.status).toBe('succeeded');
      expect(capturedInputs).toHaveLength(2);

      const [call1, call2] = capturedInputs;
      expect(call1).toBeDefined();
      expect(call2).toBeDefined();
      if (!call1 || !call2) throw new Error('Expected 2 captured startRun calls');

      expect(typeof call1.inputPayload).toBe('string');
      expect(typeof call2.inputPayload).toBe('string');
      const payload1 = JSON.parse(String(call1.inputPayload)) as {
        focusedRecommendation?: Record<string, unknown>;
        predecessorOutput?: Record<string, unknown>;
      };
      const payload2 = JSON.parse(String(call2.inputPayload)) as {
        focusedRecommendation?: Record<string, unknown>;
        predecessorOutput?: Record<string, unknown>;
      };

      // Chain 1 focuses strictly on config authorization, not delivery verification.
      expect(payload1.focusedRecommendation).toMatchObject({
        candidateId: configCandidate.candidateId,
        recommendationRef: 'principle-1',
        kind: 'principle',
        description: 'Require explicit Owner approval before modifying workspace configuration files.',
      });
      expect(JSON.stringify(payload1.focusedRecommendation)).not.toContain('Verify the effective delivered state');

      // Chain 2 focuses strictly on delivery verification, not config authorization.
      expect(payload2.focusedRecommendation).toMatchObject({
        candidateId: verifyCandidate.candidateId,
        recommendationRef: 'principle-2',
        kind: 'principle',
        description: 'Verify the effective delivered state before reporting task completion.',
      });
      expect(JSON.stringify(payload2.focusedRecommendation)).not.toContain('modifying workspace configuration files');

      // Both chains preserve the full shared diagnosis background evidence.
      expect(payload1.predecessorOutput).toMatchObject({
        rootCause: sharedDiagnosis.rootCause,
        evidence: sharedDiagnosis.evidence,
      });
      expect(payload2.predecessorOutput).toMatchObject({
        rootCause: sharedDiagnosis.rootCause,
        evidence: sharedDiagnosis.evidence,
      });

      // Both prompts carry explicit isolation instructions.
      expect(call1.systemPrompt).toContain('FOCUSED RECOMMENDATION SCOPE:');
      expect(call2.systemPrompt).toContain('FOCUSED RECOMMENDATION SCOPE:');

      // Healthy focused runs emit no unavailability degradation events.
      expect(emittedEvents.filter((e) => e.eventType === 'dreamer_focused_recommendation_unavailable')).toHaveLength(0);
    } finally {
      await stateManager.close();
    }
  });

  it.each([
    {
      name: 'seed candidateId missing from task metadata',
      taskId: 'task-dreamer-unseeded',
      diagnosticJson: createMinimalPITaskRecord('task-dreamer-unseeded', 'dreamer', 'prompt').diagnosticJson,
      getCandidate: vi.fn().mockResolvedValue(null),
      expectedReason: 'seed_candidate_id_missing',
    },
    {
      name: 'seeded candidate row not found in store',
      taskId: 'dreamer-11111111-1111-4111-8111-111111111111-prompt',
      diagnosticJson: JSON.stringify({
        pi_metadata: {
          dependencyTaskIds: [],
          channel: 'prompt',
          timeoutMs: 300_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
        },
        candidateId: '11111111-1111-4111-8111-111111111111',
      }),
      getCandidate: vi.fn().mockResolvedValue(null),
      expectedReason: 'seed_candidate_not_found',
    },
    {
      name: 'persisted sourceRecommendationJson is malformed JSON',
      taskId: 'dreamer-22222222-2222-4222-8222-222222222222-prompt',
      diagnosticJson: JSON.stringify({
        pi_metadata: {
          dependencyTaskIds: [],
          channel: 'prompt',
          timeoutMs: 300_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
        },
        candidateId: '22222222-2222-4222-8222-222222222222',
      }),
      getCandidate: vi.fn().mockResolvedValue({
        candidateId: '22222222-2222-4222-8222-222222222222',
        artifactId: 'art-1',
        taskId: 'diag-1',
        sourceRunId: 'run-1',
        title: 'Broken candidate',
        description: 'Fallback description should NOT be fabricated as sourceRecommendation',
        confidence: 0.8,
        sourceRecommendationJson: '{not-valid-json',
        recommendationKind: 'principle',
        rawRecommendationKind: 'principle',
        status: 'pending',
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
      expectedReason: 'source_recommendation_invalid',
    },
    {
      name: 'persisted sourceRecommendationJson lacks description (never fabricated)',
      taskId: 'dreamer-33333333-3333-4333-8333-333333333333-prompt',
      diagnosticJson: JSON.stringify({
        pi_metadata: {
          dependencyTaskIds: [],
          channel: 'prompt',
          timeoutMs: 300_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
        },
        candidateId: '33333333-3333-4333-8333-333333333333',
      }),
      getCandidate: vi.fn().mockResolvedValue({
        candidateId: '33333333-3333-4333-8333-333333333333',
        artifactId: 'art-1',
        taskId: 'diag-1',
        sourceRunId: 'run-1',
        title: 'Candidate without recommendation description',
        description: 'Do not fabricate me',
        confidence: 0.8,
        sourceRecommendationJson: JSON.stringify({ kind: 'principle', description: '   ' }),
        recommendationKind: 'principle',
        rawRecommendationKind: 'principle',
        status: 'pending',
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
      expectedReason: 'source_recommendation_invalid',
    },
    {
      name: 'candidate store lookup throws error',
      taskId: 'dreamer-44444444-4444-4444-8444-444444444444-prompt',
      diagnosticJson: JSON.stringify({
        pi_metadata: {
          dependencyTaskIds: [],
          channel: 'prompt',
          timeoutMs: 300_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
        },
        candidateId: '44444444-4444-4444-8444-444444444444',
      }),
      getCandidate: vi.fn().mockRejectedValue(new Error('sqlite_busy: /secret/abs/path')),
      expectedReason: 'candidate_lookup_failed',
    },
  ])('degrades safely with observable telemetry when $name', async ({ taskId, diagnosticJson, getCandidate, expectedReason }) => {
    const taskRecord = {
      ...createMinimalPITaskRecord(taskId, 'dreamer', 'prompt'),
      diagnosticJson,
      status: 'leased' as const,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      attemptCount: 1,
      maxAttempts: 3,
    };

    const stateManager = fenced({
      acquireLease: vi.fn().mockResolvedValue(taskRecord),
      getTask: vi.fn().mockResolvedValue(taskRecord),
      getCandidate,
      getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-dreamer-1', taskId }]),
      getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
        runs: [{ runId: 'run-dreamer-1', taskId }],
        degradedRuns: [],
      }),
      updateRunOutput: vi.fn().mockResolvedValue(undefined),
      markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
      markTaskFailed: vi.fn().mockResolvedValue(undefined),
      markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
      getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
    });

    const capturedInputs: StartRunInput[] = [];
    const emittedEvents: { eventType: string; payload: Record<string, unknown> }[] = [];
    const eventEmitter = {
      emitTelemetry: vi.fn((evt: { eventType: string; payload: Record<string, unknown> }) => {
        emittedEvents.push(evt);
        return true;
      }),
    } as unknown as StoreEventEmitter;

    const artifactStore = new MemoryPIArtifactStore();
    installPIArtifactCommitMock(stateManager, artifactStore);
    const runner = new DreamerRunner(
      {
        stateManager,
        runtimeAdapter: makeMockAdapter(capturedInputs, (id) => makeValidDreamerOutput(id, 'Fallback behavior')),
        eventEmitter,
        validator: new DefaultDreamerValidator(),
        artifactStore,
      },
      {
        owner: 'test-owner',
        runtimeKind: 'test-double',
        pollIntervalMs: 10,
        timeoutMs: 5_000,
      },
    );

    const res = await runner.run(taskId);
    expect(res.status).toBe('succeeded');
    expect(capturedInputs).toHaveLength(1);
    const [firstInput] = capturedInputs;
    expect(firstInput).toBeDefined();
    if (!firstInput) throw new Error('Expected captured input');

    expect(typeof firstInput.inputPayload).toBe('string');
    const payload = JSON.parse(String(firstInput.inputPayload)) as Record<string, unknown>;
    expect(Object.hasOwn(payload, 'focusedRecommendation')).toBe(false);
    expect(firstInput.systemPrompt).not.toContain('FOCUSED RECOMMENDATION SCOPE:');

    const degEvent = emittedEvents.find((e) => e.eventType === 'dreamer_focused_recommendation_unavailable');
    expect(degEvent).toBeDefined();
    expect(degEvent?.payload.reason).toBe(expectedReason);
    expect(typeof degEvent?.payload.nextAction).toBe('string');
    expect(String(degEvent?.payload.nextAction).length).toBeGreaterThan(0);
    // EP-08 / ERR-198: never leak raw absolute paths from caught exceptions.
    expect(JSON.stringify(degEvent?.payload)).not.toContain('/secret/abs/path');
  });
});
