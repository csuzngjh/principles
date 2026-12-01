/**
 * Restored coverage for CURRENT revision-cause history idempotency.
 *
 * Source: round6 describe C. The fixture is a modern fully-parented full-chain.
 * The completion helper writes a fresh approved verdict after each leased
 * completion so the final same-cause replay proves the verdict is preserved
 * rather than passing vacuously on an already-cleared field. No retired
 * lineage-backfill API is referenced.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import type { TaskRecord } from '../../task-status.js';
import { reopenTaskForRevision } from '../revision-reopen.js';
import {
  createPITaskDiagnosticJson,
  hydratePITaskRecord,
  mergePITaskMetadata,
  PI_METADATA_KEY,
  type PITaskMetadata,
} from '../pitask-metadata.js';

const CAND = 'cand-revision-history';

let workspaceDir: string;
let stateManager: RuntimeStateManager;

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-revision-history-'));
  stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
});

afterEach(async () => {
  await stateManager.close();
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

function need<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${label}`);
  return value;
}

interface SeedMeta {
  readonly status?: TaskRecord['status'];
  readonly parentTaskId?: string;
  readonly correlationId?: string;
  readonly candidateId?: string;
  readonly dependencyTaskIds?: readonly string[];
  readonly runnerDecision?: 'approved';
}

function piMetadata(meta: SeedMeta): PITaskMetadata {
  return {
    dependencyTaskIds: [...(meta.dependencyTaskIds ?? [])],
    channel: 'prompt',
    pipelineMode: 'full_chain',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
    ...(meta.parentTaskId !== undefined ? { parentTaskId: meta.parentTaskId } : {}),
    ...(meta.correlationId !== undefined ? { correlationId: meta.correlationId } : {}),
    ...(meta.runnerDecision !== undefined ? { runnerDecision: meta.runnerDecision } : {}),
  };
}

async function mkPiTask(taskId: string, taskKind: string, meta: SeedMeta): Promise<TaskRecord> {
  return stateManager.createTask({
    taskId,
    taskKind,
    status: meta.status ?? 'pending',
    attemptCount: meta.status === 'succeeded' ? 1 : 0,
    maxAttempts: 3,
    diagnosticJson: JSON.stringify({
      [PI_METADATA_KEY]: piMetadata(meta),
      ...(meta.candidateId !== undefined ? { candidateId: meta.candidateId } : {}),
    }),
  });
}

async function seedChainToEvaluator(): Promise<{ artificer: string; evaluator: string }> {
  const dreamer = 'history-dreamer';
  const philosopher = 'history-philosopher';
  const scribe = 'history-scribe';
  const artificer = 'history-artificer';
  const evaluator = 'history-evaluator';
  await mkPiTask(dreamer, 'dreamer', {
    status: 'succeeded', correlationId: CAND, candidateId: CAND,
  });
  await mkPiTask(philosopher, 'philosopher', {
    status: 'succeeded', parentTaskId: dreamer, correlationId: CAND, dependencyTaskIds: [dreamer],
  });
  await mkPiTask(scribe, 'scribe', {
    status: 'succeeded', parentTaskId: philosopher, correlationId: CAND, dependencyTaskIds: [philosopher],
  });
  await mkPiTask(artificer, 'artificer', {
    status: 'succeeded', parentTaskId: scribe, correlationId: CAND, dependencyTaskIds: [scribe],
  });
  await mkPiTask(evaluator, 'evaluator', {
    status: 'succeeded', parentTaskId: artificer, correlationId: CAND,
    dependencyTaskIds: [artificer], runnerDecision: 'approved',
  });
  return { artificer, evaluator };
}

async function completePendingTaskWithApprovedVerdict(taskId: string): Promise<void> {
  const lease = await stateManager.acquireLeaseDetailed({
    taskId,
    owner: 'revision-history-test',
    runtimeKind: 'test-double',
  });
  await stateManager.markTaskSucceeded(
    taskId,
    undefined,
    { taskId, owner: 'revision-history-test', leaseGeneration: lease.leaseGeneration },
    lease.runId,
  );
  const completedPi = hydratePITaskRecord(need(await stateManager.getTask(taskId), `${taskId} completed row`));
  await stateManager.updateTaskDiagnosticJson(
    taskId,
    createPITaskDiagnosticJson(mergePITaskMetadata(need(completedPi, `${taskId} completed metadata`), {
      runnerDecision: 'approved',
    })),
  );
}

describe('reopenTaskForRevision — revision cause history has no eviction', () => {
  it('after 40 distinct causes, replaying the first cause is an idempotent no-op that preserves verdict and dependencies', async () => {
    const { artificer, evaluator } = await seedChainToEvaluator();
    const causes: string[] = [];
    for (let i = 1; i <= 40; i += 1) {
      causes.push(`cascade:corrX:artificer:r${i}`);
    }

    for (const cause of causes) {
      const reopened = await reopenTaskForRevision(stateManager, evaluator, { revisionCauseId: cause });
      expect(reopened.ok, JSON.stringify(reopened)).toBe(true);
      const pendingRow = need(await stateManager.getTask(evaluator), 'evaluator after reopen');
      expect(pendingRow.status).toBe('pending');
      await completePendingTaskWithApprovedVerdict(evaluator);
    }

    const afterForty = hydratePITaskRecord(need(await stateManager.getTask(evaluator), 'evaluator after forty causes'));
    const piAfterForty = need(afterForty, 'evaluator metadata after forty causes');
    expect(piAfterForty.consumedRevisionCauseIds).toEqual(causes);
    expect(piAfterForty.revisionCount ?? 0).toBe(40);
    const revisionCountBeforeReplay = piAfterForty.revisionCount ?? 0;

    const replay = await reopenTaskForRevision(stateManager, evaluator, { revisionCauseId: causes[0] ?? 'cause-fallback-never-used' });

    expect(replay).toEqual({ ok: true, reason: 'idempotent_replay_same_revision' });
    const finalRow = need(await stateManager.getTask(evaluator), 'evaluator after replay');
    const finalPi = need(hydratePITaskRecord(finalRow), 'evaluator metadata after replay');
    expect(finalRow.status).toBe('succeeded');
    expect(finalPi.revisionCount ?? 0).toBe(revisionCountBeforeReplay);
    expect(finalPi.runnerDecision).toBe('approved');
    expect(finalPi.dependencyTaskIds).toEqual([artificer]);
    expect(finalPi.consumedRevisionCauseIds).toEqual(causes);

    // An unrelated metadata merge must copy the consumption history forward
    // even when it does not rewrite the revisionCauseId slot.
    await stateManager.updateTaskDiagnosticJson(
      evaluator,
      createPITaskDiagnosticJson(mergePITaskMetadata(finalPi, { revisionFeedback: 'unrelated-metadata-touch' })),
    );
    const metadataTouchedPi = need(
      hydratePITaskRecord(need(await stateManager.getTask(evaluator), 'evaluator after metadata touch')),
      'evaluator metadata after metadata touch',
    );
    expect(metadataTouchedPi.consumedRevisionCauseIds).toEqual(causes);
    expect(metadataTouchedPi.revisionCount ?? 0).toBe(revisionCountBeforeReplay);
  });
});
