/**
 * Restored coverage for the CURRENT verifyRepairTaskIdentity contract.
 *
 * Source: round7 P1-1 repair identity matrix. Adaptations for the post-backfill
 * codebase:
 *   - the success case asserts the current success fields
 *     (authoritativeCorrelationId + channel); the removed needsLineageBackfill
 *     marker is not part of the contract anymore;
 *   - the two historical-row cases that expected missing parent/correlation or
 *     missing repairTaskRole to be "backfillable" are intentionally not restored
 *     here — current semantics fail closed as repair_lineage_incomplete;
 *   - all positive fixtures use explicit parentTaskId, correlationId and
 *     repairTaskRole; no retired backfill/planner API is referenced.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import type { TaskRecord } from '../../task-status.js';
import { verifyRepairTaskIdentity } from '../repair-task-identity.js';
import {
  artificerRepairTaskId,
  PI_METADATA_KEY,
  type PITaskMetadata,
  type RepairPayload,
  type RunnerDecision,
} from '../pitask-metadata.js';
import type { InternalizationChannel } from '../peer-runner-contracts.js';

const CAND = 'cand-repair-identity';

let workspaceDir: string;
let stateManager: RuntimeStateManager;

beforeEach(async () => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-repair-identity-'));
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
  readonly channel?: InternalizationChannel;
  readonly parentTaskId?: string;
  readonly correlationId?: string;
  readonly candidateId?: string;
  readonly dependencyTaskIds?: readonly string[];
  readonly runnerDecision?: RunnerDecision;
  readonly repairPayload?: RepairPayload;
  readonly repairTaskRole?: string;
}

function piMetadata(meta: SeedMeta): PITaskMetadata {
  return {
    dependencyTaskIds: [...(meta.dependencyTaskIds ?? [])],
    channel: meta.channel ?? 'prompt',
    pipelineMode: 'full_chain',
    timeoutMs: 300_000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
    ...(meta.parentTaskId !== undefined ? { parentTaskId: meta.parentTaskId } : {}),
    ...(meta.correlationId !== undefined ? { correlationId: meta.correlationId } : {}),
    ...(meta.runnerDecision !== undefined ? { runnerDecision: meta.runnerDecision } : {}),
    ...(meta.repairPayload !== undefined ? { repairPayload: meta.repairPayload } : {}),
    ...(meta.repairTaskRole !== undefined ? { repairTaskRole: meta.repairTaskRole } : {}),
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

/** Modern fully-parented chain: dreamer→philosopher→scribe→artificer→evaluator. */
async function seedModernChainToEvaluator(prefix: string): Promise<{ philosopher: string; scribe: string; artificer: string; evaluator: string }> {
  const dreamer = `${prefix}-dreamer`;
  const philosopher = `${prefix}-philosopher`;
  const scribe = `${prefix}-scribe`;
  const artificer = `${prefix}-artificer`;
  const evaluator = `${prefix}-evaluator`;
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
    dependencyTaskIds: [artificer], runnerDecision: 'needs_revision',
  });
  return { philosopher, scribe, artificer, evaluator };
}

function repairPayloadOf(sourceEvaluatorTaskId: string, repairIteration: number): RepairPayload {
  return {
    requiredChanges: ['fix the verified behavior'],
    concerns: [],
    previousScore: 0.3,
    repairIteration,
    sourceArtificerArtifactId: 'pi-art-source-artificer',
    sourceEvaluatorTaskId,
  };
}

interface RepairSeedOptions {
  readonly omitPayload?: boolean;
  readonly wrongSource?: string;
  readonly wrongIteration?: number;
  readonly taskIdOverride?: string;
  readonly parentOverride?: string;
  readonly correlationOverride?: string;
  readonly roleOverride?: string;
  readonly channelOverride?: InternalizationChannel;
}

async function seedRepairTask(sourceEvaluatorTaskId: string, iteration: number, opts: RepairSeedOptions = {}): Promise<string> {
  const payload = repairPayloadOf(opts.wrongSource ?? sourceEvaluatorTaskId, opts.wrongIteration ?? iteration);
  const taskId = opts.taskIdOverride ?? artificerRepairTaskId(payload.sourceEvaluatorTaskId, payload.repairIteration);
  await mkPiTask(taskId, 'artificer', {
    status: 'pending',
    channel: opts.channelOverride ?? 'prompt',
    parentTaskId: opts.parentOverride ?? sourceEvaluatorTaskId,
    correlationId: opts.correlationOverride ?? CAND,
    ...(opts.omitPayload === true ? {} : { repairPayload: payload }),
    repairTaskRole: opts.roleOverride ?? 'repair_artificer',
  });
  return taskId;
}

async function verifyRepair(taskId: string, sourceEvaluatorTaskId: string, iteration: number) {
  const row = need(await stateManager.getTask(taskId), `${taskId} row`);
  return verifyRepairTaskIdentity(row, sourceEvaluatorTaskId, iteration, stateManager);
}

describe('verifyRepairTaskIdentity — current complete-identity matrix', () => {
  it('accepts a fully-parented repair task and returns the authoritative correlation/channel', async () => {
    const { evaluator } = await seedModernChainToEvaluator('ok');
    const repair = await seedRepairTask(evaluator, 1);

    const result = await verifyRepair(repair, evaluator, 1);

    expect(result).toEqual({ ok: true, authoritativeCorrelationId: CAND, channel: 'prompt' });
  });

  it('rejects a missing repair payload as repair_payload_missing', async () => {
    const { evaluator } = await seedModernChainToEvaluator('np');
    const repair = await seedRepairTask(evaluator, 1, { omitPayload: true });

    const result = await verifyRepair(repair, evaluator, 1);

    expect(result).toMatchObject({ ok: false, reason: 'repair_payload_missing' });
  });

  it('rejects an explicit wrong repairTaskRole as repair_role_mismatch', async () => {
    const { evaluator } = await seedModernChainToEvaluator('rm');
    const repair = await seedRepairTask(evaluator, 1, { roleOverride: 'ordinary_artificer' });

    const result = await verifyRepair(repair, evaluator, 1);

    expect(result).toMatchObject({ ok: false, reason: 'repair_role_mismatch' });
  });

  it('rejects a payload source mismatch', async () => {
    const { evaluator } = await seedModernChainToEvaluator('sm');
    const repair = await seedRepairTask(evaluator, 1, { wrongSource: 'other-evaluator' });

    const result = await verifyRepair(repair, evaluator, 1);

    expect(result).toMatchObject({ ok: false, reason: 'repair_payload_source_mismatch' });
  });

  it('rejects a repair iteration mismatch', async () => {
    const { evaluator } = await seedModernChainToEvaluator('im');
    const repair = await seedRepairTask(evaluator, 1, { wrongIteration: 2 });

    const result = await verifyRepair(repair, evaluator, 1);

    expect(result).toMatchObject({ ok: false, reason: 'repair_payload_iteration_mismatch' });
  });

  it('rejects a deterministic taskId/payload identity mismatch', async () => {
    const { evaluator } = await seedModernChainToEvaluator('tm');
    const repair = await seedRepairTask(evaluator, 1, { taskIdOverride: 'artificer-repair-tampered-r1' });

    const result = await verifyRepair(repair, evaluator, 1);

    expect(result).toMatchObject({ ok: false, reason: 'repair_task_id_payload_mismatch' });
  });

  it('rejects a parentTaskId conflicting with the payload source', async () => {
    const { evaluator } = await seedModernChainToEvaluator('pc');
    const repair = await seedRepairTask(evaluator, 1, { parentOverride: 'someone-else' });

    const result = await verifyRepair(repair, evaluator, 1);

    expect(result).toMatchObject({ ok: false, reason: 'repair_parent_conflicts_payload_source' });
  });

  it('rejects a correlationId conflicting with the authoritative source lineage', async () => {
    const { evaluator } = await seedModernChainToEvaluator('cc');
    const repair = await seedRepairTask(evaluator, 1, { correlationOverride: 'cand-foreign' });

    const result = await verifyRepair(repair, evaluator, 1);

    expect(result).toMatchObject({ ok: false, reason: 'repair_correlation_conflicts_authoritative' });
  });

  it('rejects a repair/source channel mismatch', async () => {
    const { evaluator } = await seedModernChainToEvaluator('ch');
    const repair = await seedRepairTask(evaluator, 1, { channelOverride: 'skill' });

    const result = await verifyRepair(repair, evaluator, 1);

    expect(result).toMatchObject({ ok: false, reason: 'repair_channel_mismatch' });
  });

  it('rejects a payload source that is not an evaluator', async () => {
    const { artificer } = await seedModernChainToEvaluator('ne');
    const repair = await seedRepairTask(artificer, 1);

    const result = await verifyRepair(repair, artificer, 1);

    expect(result).toMatchObject({ ok: false, reason: 'repair_source_not_evaluator' });
  });
});
