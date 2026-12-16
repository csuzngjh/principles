/**
 * SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 3A — Production executor wiring test.
 *
 * Proves that `executeSelectedInternalizationTask` (the sole shared production
 * executor used by consumer-cycle and `pd runtime internalization run-once`)
 * wires the workspace's live consent-ledger `sourceMaterialAuthorization` port
 * into DreamerRunner, PhilosopherRunner, and ScribeRunner so revoked consent
 * blocks LLM invocation immediately with 0 `startRun` calls.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  RuntimeStateManager,
  StoreEventEmitter,
  createPITaskDiagnosticJson,
  type PDRuntimeAdapter,
  type RunHandle,
} from '@principles/core/runtime';
import { executeSelectedInternalizationTask } from '../src/internalization-task-executor.js';

const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-executor-auth-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('executeSelectedInternalizationTask — live consent-ledger revocation wiring (Step 3A)', () => {
  it('blocks Dreamer, Philosopher, and Scribe via the workspace consent ledger with 0 LLM startRun calls when consent is not granted', async () => {
    const workspaceDir = createWorkspace();
    const stateManager = new RuntimeStateManager({ workspaceDir });
    await stateManager.initialize();

    try {
      const now = '2026-12-01T10:00:00.000Z';
      const diagTaskId = 'diag-router-exec-1';
      const dreamerTaskId = 'dreamer-exec-1';
      const philoTaskId = 'philosopher-exec-1';
      const scribeTaskId = 'scribe-exec-1';

      // Seed succeeded diagnosis artifact containing a Codex consent-governed evidence sourceRef.
      // Because `.state/conversation-ingestion-consent.json` is absent/ungranted, live consent denies Codex.
      await stateManager.createTask({
        taskId: diagTaskId,
        taskKind: 'diag_router',
        status: 'succeeded',
        attemptCount: 1,
        maxAttempts: 3,
      });
      await stateManager.piArtifactStore.upsertArtifact({
        artifactId: 'pi-art-diag-exec-1',
        artifactKind: 'principle',
        sourceTaskId: diagTaskId,
        lineageArtifactIds: [],
        validationStatus: 'validated',
        contentJson: JSON.stringify({
          valid: true,
          diagnosisId: 'diag-exec-1',
          summary: 'Codex governed evidence',
          rootCause: 'Design: missing gate',
          violatedPrinciples: [],
          evidence: [{ sourceRef: 'governance_observation:codex|rollout-exec|turn-1|user', note: 'Codex excerpt' }],
          recommendations: [{ kind: 'principle', recommendationRef: 'principle-1', description: 'Check first.' }],
          confidence: 0.9,
        }),
        createdAt: now,
        updatedAt: now,
      });

      const startRun = vi.fn(async (): Promise<RunHandle> => ({
        runId: 'should-never-run',
        runtimeKind: 'test-double',
        startedAt: now,
      }));
      const runtimeAdapter = {
        kind: () => 'test-double',
        getCapabilities: () => ({ supportsStreaming: false, supportsCancellation: false, supportsStructuredOutput: true, maxTimeoutMs: 60_000 }),
        healthCheck: async () => ({ healthy: true }),
        startRun,
        pollRun: vi.fn(),
        cancelRun: vi.fn(),
        fetchOutput: vi.fn(),
        fetchArtifacts: vi.fn(),
      } as unknown as PDRuntimeAdapter;

      const commonDeps = {
        stateManager,
        runtimeAdapter,
        eventEmitter: new StoreEventEmitter(),
        artifactStore: stateManager.piArtifactStore,
        workspaceDir,
        runnerOptions: { owner: 'test-executor', runtimeKind: 'test-double', timeoutMs: 5_000, pollIntervalMs: 10 },
      };

      // 1. Dreamer blocked via live workspace consent ledger
      await stateManager.createTask({
        taskId: dreamerTaskId,
        taskKind: 'dreamer',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson: createPITaskDiagnosticJson({
          dependencyTaskIds: [diagTaskId],
          channel: 'prompt',
          timeoutMs: 60_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
        }),
      });
      const dreamerRes = await executeSelectedInternalizationTask({
        ...commonDeps,
        taskKind: 'dreamer',
        taskId: dreamerTaskId,
      });
      expect(dreamerRes.status).toBe('failed');
      expect(dreamerRes.errorCategory).toBe('input_invalid');
      expect(dreamerRes.failureReason).toContain('source_authorization_revoked');

      // 2. Philosopher blocked via live workspace consent ledger
      // SPEC-002: the dreamer-completed arrangement is impossible as a direct write (it just
      // failed) — explicit fixture SQL, not a laundered edge.
      stateManager.connection.getDb().prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = ?").run(dreamerTaskId);
      await stateManager.piArtifactStore.upsertArtifact({
        artifactId: 'pi-art-dreamer-exec-1',
        artifactKind: 'principle',
        sourceTaskId: dreamerTaskId,
        lineageArtifactIds: ['pi-art-diag-exec-1'],
        validationStatus: 'pending',
        contentJson: JSON.stringify({
          valid: true,
          taskId: dreamerTaskId,
          candidates: [{ candidateIndex: 0, badDecision: 'b', betterDecision: 'g', rationale: 'r', confidence: 0.8, riskLevel: 'low', strategicPerspective: 's' }],
          contextRefs: [],
          generatedAt: now,
        }),
        createdAt: now,
        updatedAt: now,
      });
      await stateManager.createTask({
        taskId: philoTaskId,
        taskKind: 'philosopher',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson: createPITaskDiagnosticJson({
          dependencyTaskIds: [dreamerTaskId],
          channel: 'prompt',
          timeoutMs: 60_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
        }),
      });
      const philoRes = await executeSelectedInternalizationTask({
        ...commonDeps,
        taskKind: 'philosopher',
        taskId: philoTaskId,
      });
      expect(philoRes.status).toBe('failed');
      expect(philoRes.errorCategory).toBe('input_invalid');
      expect(philoRes.failureReason).toContain('source_authorization_revoked');

      // 3. Scribe blocked via live workspace consent ledger
      // SPEC-002: fixture completion — explicit fixture SQL.
      stateManager.connection.getDb().prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = ?").run(philoTaskId);
      await stateManager.piArtifactStore.upsertArtifact({
        artifactId: 'pi-art-philo-exec-1',
        artifactKind: 'principle',
        sourceTaskId: philoTaskId,
        lineageArtifactIds: ['pi-art-dreamer-exec-1'],
        validationStatus: 'pending',
        contentJson: JSON.stringify({
          taskId: philoTaskId,
          sourceDreamerArtifactId: 'pi-art-dreamer-exec-1',
          thesis: 't',
          principleCandidate: { title: 't', rationale: 'r', scope: 's', confidence: 0.8 },
          risks: [],
          generatedAt: now,
        }),
        createdAt: now,
        updatedAt: now,
      });
      await stateManager.createTask({
        taskId: scribeTaskId,
        taskKind: 'scribe',
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson: createPITaskDiagnosticJson({
          dependencyTaskIds: [philoTaskId],
          channel: 'prompt',
          timeoutMs: 60_000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
        }),
      });
      const scribeRes = await executeSelectedInternalizationTask({
        ...commonDeps,
        taskKind: 'scribe',
        taskId: scribeTaskId,
      });
      expect(scribeRes.status).toBe('failed');
      expect(scribeRes.errorCategory).toBe('input_invalid');
      expect(scribeRes.failureReason).toContain('source_authorization_revoked');

      // Zero LLM invocations across all 3 stages.
      expect(startRun).not.toHaveBeenCalled();
    } finally {
      await stateManager.close();
    }
  });
});
