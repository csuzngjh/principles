/**
 * owner_brief kind seam (S1) — the new task kind is a CALIBRATION kind (same
 * queue, outside the peer DAG), the new artifact kind is a closed-union member,
 * and — in this phase — the task kind is NOT claimable by any consumer scope.
 */
import { describe, it, expect } from 'vitest';
import {
  CALIBRATION_RUNNER_KINDS,
  PEER_RUNNER_KINDS,
  PI_ARTIFACT_KINDS,
  isCalibrationRunnerKind,
  isDiagnosticianStageKind,
  isPIArtifactKind,
  isPeerRunnerKind,
  isRunnerKind,
} from '../../peer-runner-contracts.js';
import { hydratePITaskRecord } from '../../pitask-metadata.js';
import { classifyTaskActionability, MVP_CORE_TASK_KINDS } from '../../queue-actionability.js';
import {
  computeConsumerDecision,
  DEFAULT_CONSUMER_RUNNER_KINDS,
  FULL_CHAIN_CONSUMER_RUNNER_KINDS,
} from '../../internalization-consumer-decision.js';
import { AGENT_NAME_FOR_TASK_KIND } from '../../../pain-signal-runtime-factory.js';
import type { TaskRecord } from '../../../task-status.js';

describe('owner_brief task kind', () => {
  it('is a calibration kind: a RunnerKind, disjoint from peer and diagnostician kinds', () => {
    expect(CALIBRATION_RUNNER_KINDS).toContain('owner_brief');
    expect(isCalibrationRunnerKind('owner_brief')).toBe(true);
    expect(isRunnerKind('owner_brief')).toBe(true);
    expect(isPeerRunnerKind('owner_brief')).toBe(false);
    expect(isDiagnosticianStageKind('owner_brief')).toBe(false);
    expect(PEER_RUNNER_KINDS).toHaveLength(6);
    expect(isCalibrationRunnerKind('policy_refiner')).toBe(true);
    expect(isCalibrationRunnerKind('owner_brief_x')).toBe(false);
  });

  it('hydrates as a PI task record (non-null) so seeds/scans that hydrate keep working', () => {
    const task: TaskRecord & Record<string, unknown> = {
      taskId: 'brief-task-1',
      taskKind: 'owner_brief',
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attemptCount: 0,
      maxAttempts: 3,
      diagnosticJson: JSON.stringify({
        pi_metadata: {
          dependencyTaskIds: [], channel: 'prompt', timeoutMs: 60000,
          inputArtifactRefs: [], outputArtifactRefs: [], rejectionCount: 0,
        },
      }),
    };
    const hydrated = hydratePITaskRecord(task);
    expect(hydrated).not.toBeNull();
    expect(hydrated?.taskKind).toBe('owner_brief');
  });
});

describe('owner_brief artifact kind', () => {
  it('is a valid PI artifact kind', () => {
    expect(PI_ARTIFACT_KINDS).toContain('owner_brief');
    expect(isPIArtifactKind('owner_brief')).toBe(true);
    expect(isPIArtifactKind('owner_brief ')).toBe(false);
  });
});

describe('owner_brief is not claimable in this phase (flag-off safe)', () => {
  const policy = {
    enabledChannels: new Set(['prompt', 'code_tool_hook', 'defer_archive']),
    actionableTaskKinds: new Set<string>(MVP_CORE_TASK_KINDS),
  };

  it('is outside every consumer lease scope and the actionable-kind whitelist', () => {
    expect(MVP_CORE_TASK_KINDS).not.toContain('owner_brief');
    expect(FULL_CHAIN_CONSUMER_RUNNER_KINDS).not.toContain('owner_brief');
    expect(DEFAULT_CONSUMER_RUNNER_KINDS).not.toContain('owner_brief');
  });

  it('is suppressed as task_kind_not_mvp_actionable by the queue classifier', () => {
    const result = classifyTaskActionability(
      { taskId: 'brief-task-1', taskKind: 'owner_brief', channel: 'prompt' },
      policy,
    );
    expect(result.actionable).toBe(false);
    if (result.actionable) throw new Error('expected not actionable');
    expect(result.reason).toBe('task_kind_not_mvp_actionable');
    expect(result.diagnostic.taskKind).toBe('owner_brief');
  });

  it('the full-chain consumer decision never offers owner_brief to the lease loop', () => {
    const decision = computeConsumerDecision({
      autoConsumerEnabled: true,
      readyTaskCount: 3,
      runnerKinds: FULL_CHAIN_CONSUMER_RUNNER_KINDS,
    });
    expect(decision.shouldConsume).toBe(true);
    expect(decision.runnerKinds).not.toContain('owner_brief');
  });
});

describe('owner_brief runtime profile', () => {
  it('resolves its agent binding through the existing artificer agent (briefer and reviewer share one profile)', () => {
    expect(AGENT_NAME_FOR_TASK_KIND.owner_brief).toBe('artificer');
  });
});
