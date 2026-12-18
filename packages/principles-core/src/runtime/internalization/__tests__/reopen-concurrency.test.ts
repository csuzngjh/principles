/**
 * Restored concurrency pins for CURRENT revision reopen / CAS behavior.
 *
 * Sources: round8 owner-verdict drift regression and round7 leaseGeneration CAS
 * mechanism pin. Both fixtures use explicit modern lineage fields. No retired
 * lineage-backfill API is referenced; the assertions are for the current
 * fail-closed concurrent_modification/CAS contract.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import type { TaskRecord } from '../../task-status.js';
import { reopenTaskForRevision } from '../revision-reopen.js';
import {
  PI_METADATA_KEY,
  type PITaskMetadata,
  type RunnerDecision,
} from '../pitask-metadata.js';

let workspaceDir: string;
let stateManager: RuntimeStateManager;

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-reopen-concurrency-'));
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
  readonly runnerDecision?: RunnerDecision;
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

describe('reopenTaskForRevision — concurrent owner verdict protection', () => {
  it('owner verdict written during the lineage read window causes concurrent_modification and is preserved', async () => {
    await mkPiTask('dreamer-r1', 'dreamer', {
      status: 'succeeded', correlationId: 'r1c', candidateId: 'r1c',
    });
    await mkPiTask('ev-r1', 'evaluator', {
      status: 'succeeded', parentTaskId: 'dreamer-r1', correlationId: 'r1c', dependencyTaskIds: [],
    });

    // Interleave the owner write after reopen's first snapshot and before its
    // post-lineage authoritative re-read. The first read must still return the
    // pre-write row to reproduce the production read window.
    const originalGetTask = stateManager.getTask.bind(stateManager);
    let reads = 0;
    stateManager.getTask = async (id: string) => {
      const row = await originalGetTask(id);
      if (id === 'ev-r1') {
        reads += 1;
        if (reads === 1) {
          const current = need(await originalGetTask('ev-r1'), 'ev-r1 current row');
          const parsed = JSON.parse(current.diagnosticJson ?? '{}') as Record<string, unknown>;
          const piMeta = (parsed[PI_METADATA_KEY] ?? {}) as Record<string, unknown>;
          piMeta.runnerDecision = 'approved';
          parsed[PI_METADATA_KEY] = piMeta;
          await stateManager.updateTask('ev-r1', { diagnosticJson: JSON.stringify(parsed) });
        }
      }
      return row;
    };

    let result: Awaited<ReturnType<typeof reopenTaskForRevision>> | undefined;
    try {
      result = await reopenTaskForRevision(stateManager, 'ev-r1', { revisionCauseId: 'c-r1' });
    } finally {
      stateManager.getTask = originalGetTask;
    }

    expect(reads).toBeGreaterThanOrEqual(2);
    expect(result).toMatchObject({ ok: false, reason: 'concurrent_modification' });
    // The injected write changes only runnerDecision metadata. Pin that the
    // metadata-drift comparator — not a coincidental status/lease drift — is
    // the witness for this rejection.
    expect(result?.detail).toContain('state=false');
    expect(result?.detail).toContain('metadata=true');

    const after = need(await stateManager.getTask('ev-r1'), 'ev-r1 after');
    expect(after.status).toBe('succeeded');
    const parsed = JSON.parse(after.diagnosticJson ?? '{}') as Record<string, unknown>;
    const afterPi = (parsed[PI_METADATA_KEY] ?? {}) as Record<string, unknown>;
    expect(afterPi.runnerDecision).toBe('approved');
    expect(afterPi.revisionCount ?? 0).toBe(0);
    expect(afterPi.revisionCauseId).toBeUndefined();
  });
});

describe('RuntimeStateManager CAS — leaseGeneration precondition', () => {
  it('same owner/expiry with a different generation defeats CAS; the exact generation succeeds', async () => {
    await mkPiTask('cas-task', 'artificer', { status: 'needs_human_review' });
    const row = need(await stateManager.getTask('cas-task'), 'cas-task row');

    const wrongGeneration = await stateManager.updateTaskIfDiagnosticJsonUnchanged(
      'cas-task',
      row.diagnosticJson ?? null,
      { status: 'pending' },
      {
        expectedStatus: 'needs_human_review',
        expectedAttemptCount: row.attemptCount,
        expectedMaxAttempts: row.maxAttempts,
        expectedLeaseOwner: row.leaseOwner ?? null,
        expectedLeaseExpiresAt: row.leaseExpiresAt ?? null,
        expectedLeaseGeneration: (row.leaseGeneration ?? 0) + 1,
        transitionAuthority: 'owner_retry',
      },
    );

    expect(wrongGeneration).toBeNull();
    const afterWrongGeneration = need(await stateManager.getTask('cas-task'), 'cas-task after wrong generation');
    expect(afterWrongGeneration.status).toBe('needs_human_review');
    expect(afterWrongGeneration.diagnosticJson).toBe(row.diagnosticJson);

    const exactGeneration = await stateManager.updateTaskIfDiagnosticJsonUnchanged(
      'cas-task',
      row.diagnosticJson ?? null,
      { status: 'pending' },
      {
        expectedStatus: 'needs_human_review',
        expectedAttemptCount: row.attemptCount,
        expectedMaxAttempts: row.maxAttempts,
        expectedLeaseOwner: row.leaseOwner ?? null,
        expectedLeaseExpiresAt: row.leaseExpiresAt ?? null,
        expectedLeaseGeneration: row.leaseGeneration ?? 0,
        transitionAuthority: 'owner_retry',
      },
    );

    expect(exactGeneration?.status).toBe('pending');
    expect(need(await stateManager.getTask('cas-task'), 'cas-task after exact generation').status).toBe('pending');
  });
});
