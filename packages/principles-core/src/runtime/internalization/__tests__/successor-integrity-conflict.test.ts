/**
 * Restored orchestrator-level coverage for CURRENT successor integrity behavior.
 *
 * Source: round6 describe B. The fixtures are modern fully-parented full-chain
 * rows. Unlike the deleted legacy-backfill tests, these cases exercise only the
 * current commitNextTaskProposal lookup/conflict path and assert zero persisted
 * mutation when integrity is ambiguous.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import type { TaskRecord } from '../../task-status.js';
import { InternalizationOrchestrator } from '../internalization-orchestrator.js';
import {
  PI_METADATA_KEY,
  type PITaskMetadata,
  type RunnerDecision,
} from '../pitask-metadata.js';

const CAND = 'cand-successor-integrity';

let workspaceDir: string;
let stateManager: RuntimeStateManager;
let orchestrator: InternalizationOrchestrator;

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-successor-integrity-'));
  stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
  orchestrator = new InternalizationOrchestrator(
    { stateManager }, { owner: 'successor-integrity-test', runtimeKind: 'test-double', dryRun: true },
  );
});

afterEach(async () => {
  await stateManager.close();
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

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

async function seedFullChainToArtificer(prefix: string): Promise<{ dreamer: string; philosopher: string; scribe: string; artificer: string }> {
  const dreamer = `${prefix}-dreamer`;
  const philosopher = `${prefix}-philosopher`;
  const scribe = `${prefix}-scribe`;
  const artificer = `${prefix}-artificer`;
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
  return { dreamer, philosopher, scribe, artificer };
}

async function seedEvaluatorSuccessor(taskId: string, artificer: string): Promise<void> {
  await mkPiTask(taskId, 'evaluator', {
    status: 'succeeded',
    parentTaskId: artificer,
    correlationId: CAND,
    dependencyTaskIds: [artificer],
    runnerDecision: 'approved',
  });
}

async function taskSnapshot(): Promise<readonly (readonly [string, TaskRecord])[]> {
  const rows = await stateManager.listTasks({});
  return rows.map((row) => [row.taskId, row] as const).sort((a, b) => a[0].localeCompare(b[0]));
}

describe('commitNextTaskProposal — successor integrity conflict', () => {
  it('two successors for the same parent/kind/channel fail closed with all ids and zero persisted mutation', async () => {
    const { artificer } = await seedFullChainToArtificer('ib');
    await seedEvaluatorSuccessor('ib-evaluator-1', artificer);
    await seedEvaluatorSuccessor('ib-evaluator-2', artificer);
    const before = await taskSnapshot();

    const result = await orchestrator.commitNextTaskProposal(artificer);

    expect(result).toMatchObject({
      decision: 'successor_integrity_conflict',
      sourceTaskId: artificer,
      reason: 'multiple_successors_for_parent',
    });
    if (result.decision !== 'successor_integrity_conflict') {
      throw new Error(`expected successor_integrity_conflict, got ${JSON.stringify(result)}`);
    }
    expect(result.conflictingSuccessorTaskIds).toEqual(['ib-evaluator-1', 'ib-evaluator-2']);
    expect(result.detail).toContain(`parentTaskId=${artificer}`);
    expect(result.detail).toContain('successorKind=evaluator');
    expect(result.detail).toContain('channel=prompt');
    expect(await taskSnapshot()).toEqual(before);
  });

  it('a single matching successor still uses the successor_exists control path', async () => {
    const { artificer } = await seedFullChainToArtificer('is');
    await seedEvaluatorSuccessor('is-evaluator-1', artificer);
    const before = await taskSnapshot();

    const result = await orchestrator.commitNextTaskProposal(artificer);

    expect(result).toEqual({
      decision: 'successor_exists',
      sourceTaskId: artificer,
      successorTaskId: 'is-evaluator-1',
      successorKind: 'evaluator',
    });
    expect(await taskSnapshot()).toEqual(before);
  });
});
