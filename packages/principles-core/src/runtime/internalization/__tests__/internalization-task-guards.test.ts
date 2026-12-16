import { describe, it, expect } from 'vitest';
import type { PITaskRecord, LineageRef } from '../peer-runner-contracts.js';
import type { TaskRecord } from '../../task-status.js';
import {
  canRetryNow,
  canAcquireLease,
  areDependenciesMet,
  canTransitionTo,
  isResultRefImmutable,
  canUpdateLastError,
  isArtifactRejected,
  isUnresolvable,
  recordRejection,
  DEFAULT_UNRESOLVABLE_THRESHOLD,
} from '../internalization-task-guards.js';

function makePITask(overrides: Partial<PITaskRecord> = {}): PITaskRecord {
  const {
    taskId = 'test-task',
    taskKind = 'dreamer',
    status = 'pending',
    createdAt = new Date().toISOString(),
    updatedAt = new Date().toISOString(),
    leaseExpiresAt,
    attemptCount = 0,
    maxAttempts = 3,
    dependencyTaskIds = [],
    channel = 'prompt',
    timeoutMs = 60000,
    inputArtifactRefs = [],
    outputArtifactRefs = [],
  } = overrides;
  return {
    taskId,
    taskKind,
    status,
    createdAt,
    updatedAt,
    ...(leaseExpiresAt !== undefined && { leaseExpiresAt }),
    attemptCount,
    maxAttempts,
    dependencyTaskIds,
    channel,
    timeoutMs,
    inputArtifactRefs,
    outputArtifactRefs,
    ...('rejectionCount' in overrides
      ? { rejectionCount: overrides.rejectionCount }
      : { rejectionCount: 0 }),
  } as PITaskRecord;
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const {
    taskId = 'dep-task',
    status = 'succeeded',
    createdAt = new Date().toISOString(),
    updatedAt = new Date().toISOString(),
    attemptCount = 0,
    maxAttempts = 3,
  } = overrides;
  return {
    taskId,
    status,
    createdAt,
    updatedAt,
    attemptCount,
    maxAttempts,
  } as TaskRecord;
}

describe('Internalization Task Guards (PRI-62)', () => {
  describe('canRetryNow', () => {
    // Boundary matrix (PRI-62): identical predicate, only the timestamp/now
    // pair varies. Parameterized in place — the exact-boundary case is a
    // deliberate semantics pin and stays an explicit labeled case.
    it.each([
      { name: 'retry_wait with no leaseExpiresAt', status: 'retry_wait' as const, leaseExpiresAt: undefined, nowMs: undefined, expected: true },
      { name: 'retry_wait with expired leaseExpiresAt', status: 'retry_wait' as const, leaseExpiresAt: new Date(940_000).toISOString(), nowMs: 1_000_000, expected: true },
      { name: 'retry_wait with future leaseExpiresAt', status: 'retry_wait' as const, leaseExpiresAt: new Date(1_060_000).toISOString(), nowMs: 1_000_000, expected: false },
      { name: 'retry_wait with invalid leaseExpiresAt', status: 'retry_wait' as const, leaseExpiresAt: 'invalid-date', nowMs: undefined, expected: true },
      { name: 'retry_wait at exact boundary (leaseExpiresAt === nowMs)', status: 'retry_wait' as const, leaseExpiresAt: new Date(1_000_000).toISOString(), nowMs: 1_000_000, expected: true },
      { name: 'non-retry_wait status (pending)', status: 'pending' as const, leaseExpiresAt: undefined, nowMs: undefined, expected: true },
    ])('returns $expected for $name', ({ status, leaseExpiresAt, nowMs, expected }) => {
      expect(canRetryNow(makePITask({ status, leaseExpiresAt }), nowMs)).toBe(expected);
    });

    it('returns true for other non-retry_wait statuses', () => {
      expect(canRetryNow(makePITask({ status: 'leased' }))).toBe(true);
      expect(canRetryNow(makePITask({ status: 'succeeded' }))).toBe(true);
      expect(canRetryNow(makePITask({ status: 'failed' }))).toBe(true);
    });
  });

  describe('canAcquireLease', () => {
    it('returns true for pending status', () => {
      expect(canAcquireLease(makePITask({ status: 'pending' }))).toBe(true);
    });

    it('returns true for retry_wait status', () => {
      expect(canAcquireLease(makePITask({ status: 'retry_wait' }))).toBe(true);
    });

    it('returns false for leased status', () => {
      expect(canAcquireLease(makePITask({ status: 'leased' }))).toBe(false);
    });

    it('returns false for succeeded status', () => {
      expect(canAcquireLease(makePITask({ status: 'succeeded' }))).toBe(false);
    });

    it('returns false for failed status', () => {
      expect(canAcquireLease(makePITask({ status: 'failed' }))).toBe(false);
    });
  });

  describe('areDependenciesMet', () => {
    it('returns true for empty dependencyTaskIds', () => {
      const task = makePITask({ dependencyTaskIds: [] });
      expect(areDependenciesMet(task, [])).toBe(true);
    });

    it('returns true when all dependencies are succeeded', () => {
      const task = makePITask({ dependencyTaskIds: ['dep1', 'dep2'] });
      const dependencies = [
        makeTask({ taskId: 'dep1', status: 'succeeded' }),
        makeTask({ taskId: 'dep2', status: 'succeeded' }),
      ];
      expect(areDependenciesMet(task, dependencies)).toBe(true);
    });

    it('returns false when dependency is missing (fail closed)', () => {
      const task = makePITask({ dependencyTaskIds: ['dep1', 'dep2'] });
      const dependencies = [makeTask({ taskId: 'dep1', status: 'succeeded' })];
      expect(areDependenciesMet(task, dependencies)).toBe(false);
    });

    it('returns false when dependency is not succeeded', () => {
      const task = makePITask({ dependencyTaskIds: ['dep1', 'dep2'] });
      const dependencies = [
        makeTask({ taskId: 'dep1', status: 'succeeded' }),
        makeTask({ taskId: 'dep2', status: 'pending' }),
      ];
      expect(areDependenciesMet(task, dependencies)).toBe(false);
    });

    it('returns false when dependency is failed', () => {
      const task = makePITask({ dependencyTaskIds: ['dep1'] });
      const dependencies = [makeTask({ taskId: 'dep1', status: 'failed' })];
      expect(areDependenciesMet(task, dependencies)).toBe(false);
    });

    it('returns false when dependency is leased', () => {
      const task = makePITask({ dependencyTaskIds: ['dep1'] });
      const dependencies = [makeTask({ taskId: 'dep1', status: 'leased' })];
      expect(areDependenciesMet(task, dependencies)).toBe(false);
    });

    it('returns false when dependency is in retry_wait', () => {
      const task = makePITask({ dependencyTaskIds: ['dep1'] });
      const dependencies = [makeTask({ taskId: 'dep1', status: 'retry_wait' })];
      expect(areDependenciesMet(task, dependencies)).toBe(false);
    });

    it('ignores extra dependencies not referenced by task', () => {
      const task = makePITask({ dependencyTaskIds: ['dep1'] });
      const dependencies = [
        makeTask({ taskId: 'dep1', status: 'succeeded' }),
        makeTask({ taskId: 'dep-extra', status: 'pending' }),
      ];
      expect(areDependenciesMet(task, dependencies)).toBe(true);
    });
  });

  describe('canTransitionTo', () => {
    it('allows pending -> leased', () => {
      expect(canTransitionTo('pending', 'leased')).toBe(true);
    });

    it('allows leased -> succeeded', () => {
      expect(canTransitionTo('leased', 'succeeded')).toBe(true);
    });

    it('allows leased -> retry_wait', () => {
      expect(canTransitionTo('leased', 'retry_wait')).toBe(true);
    });

    it('allows leased -> failed', () => {
      expect(canTransitionTo('leased', 'failed')).toBe(true);
    });

    it('allows leased -> pending', () => {
      expect(canTransitionTo('leased', 'pending')).toBe(true);
    });

    it('retry_wait -> pending is NOT a normal edge (SPEC-002 OD-3 census correction: only the pain re-trigger performs it, exceptional)', () => {
      expect(canTransitionTo('retry_wait', 'pending')).toBe(false);
    });

    it('disallows pending -> succeeded', () => {
      expect(canTransitionTo('pending', 'succeeded')).toBe(false);
    });

    it('disallows pending -> failed', () => {
      expect(canTransitionTo('pending', 'failed')).toBe(false);
    });

    it('disallows pending -> retry_wait', () => {
      expect(canTransitionTo('pending', 'retry_wait')).toBe(false);
    });

    it('disallows pending -> pending (self-transition)', () => {
      expect(canTransitionTo('pending', 'pending')).toBe(false);
    });

    it('disallows leased -> leased (self-transition)', () => {
      expect(canTransitionTo('leased', 'leased')).toBe(false);
    });

    it('allows retry_wait -> leased (SPEC-002 OD-3 census correction: acquireLease re-leases directly after backoff — the pre-census table missed this NORMAL edge)', () => {
      expect(canTransitionTo('retry_wait', 'leased')).toBe(true);
    });

    it('disallows retry_wait -> succeeded', () => {
      expect(canTransitionTo('retry_wait', 'succeeded')).toBe(false);
    });

    it('disallows retry_wait -> failed', () => {
      expect(canTransitionTo('retry_wait', 'failed')).toBe(false);
    });

    it('disallows retry_wait -> retry_wait (self-transition)', () => {
      expect(canTransitionTo('retry_wait', 'retry_wait')).toBe(false);
    });

    it('succeeded -> pending is exceptional-only (needs authority), no normal succeeded out-edges (SPEC-002 OD-3)', () => {
      // 契约变更 (2026-08-18, MVP core-loop closure): succeeded → pending 是
      // revision reopen 的合法出边 (orchestrator.reopenTaskForRevision:
      // evaluator repair 轮、rollout revision 路由、上游修订级联)。
      // 其余 succeeded 出边仍然全部禁止。
      // SPEC-002 OD-3: succeeded → pending is an EXCEPTIONAL edge — it needs
      // revision_reopen / diagnostician_pipeline authority at the store, so it
      // no longer appears in the normal-edge predicate. Still possible; never
      // authority-free.
      expect(canTransitionTo('succeeded', 'pending')).toBe(false);
      expect(canTransitionTo('succeeded', 'leased')).toBe(false);
      expect(canTransitionTo('succeeded', 'failed')).toBe(false);
      expect(canTransitionTo('succeeded', 'retry_wait')).toBe(false);
    });

    it('needs_human_review -> pending is exceptional-only (needs authority), no normal NHR out-edges (SPEC-002 OD-3)', () => {
      // SPEC-002 OD-3: NHR → pending is exceptional (owner_retry /
      // revision_reopen authority) — absent from the normal-edge predicate.
      expect(canTransitionTo('needs_human_review', 'pending')).toBe(false);
      expect(canTransitionTo('needs_human_review', 'leased')).toBe(false);
      expect(canTransitionTo('needs_human_review', 'failed')).toBe(false);
    });

    it('disallows failed -> any state', () => {
      expect(canTransitionTo('failed', 'pending')).toBe(false);
      expect(canTransitionTo('failed', 'leased')).toBe(false);
      expect(canTransitionTo('failed', 'succeeded')).toBe(false);
      expect(canTransitionTo('failed', 'retry_wait')).toBe(false);
    });
  });

  describe('isResultRefImmutable', () => {
    it('returns true when status is succeeded', () => {
      expect(isResultRefImmutable(makePITask({ status: 'succeeded' }))).toBe(true);
    });

    it('returns false for other statuses', () => {
      expect(isResultRefImmutable(makePITask({ status: 'pending' }))).toBe(false);
      expect(isResultRefImmutable(makePITask({ status: 'leased' }))).toBe(false);
      expect(isResultRefImmutable(makePITask({ status: 'retry_wait' }))).toBe(false);
      expect(isResultRefImmutable(makePITask({ status: 'failed' }))).toBe(false);
    });
  });

  describe('canUpdateLastError', () => {
    it('returns true for retry_wait', () => {
      expect(canUpdateLastError(makePITask({ status: 'retry_wait' }))).toBe(true);
    });

    it('returns true for failed', () => {
      expect(canUpdateLastError(makePITask({ status: 'failed' }))).toBe(true);
    });

    it('returns false for pending', () => {
      expect(canUpdateLastError(makePITask({ status: 'pending' }))).toBe(false);
    });

    it('returns false for leased', () => {
      expect(canUpdateLastError(makePITask({ status: 'leased' }))).toBe(false);
    });

    it('returns false for succeeded', () => {
      expect(canUpdateLastError(makePITask({ status: 'succeeded' }))).toBe(false);
    });
  });

  describe('isArtifactRejected', () => {
    it('returns true when validationStatus is rejected', () => {
      const artifact = {
        artifactId: 'art-1',
        artifactKind: 'principle' as const,
        sourceTaskId: 'task-1',
        lineageRefs: [] as LineageRef[],
        validationStatus: 'rejected' as const,
      };
      expect(isArtifactRejected(artifact)).toBe(true);
    });

    it('returns false when validationStatus is validated', () => {
      const artifact = {
        artifactId: 'art-1',
        artifactKind: 'principle' as const,
        sourceTaskId: 'task-1',
        lineageRefs: [] as LineageRef[],
        validationStatus: 'validated' as const,
      };
      expect(isArtifactRejected(artifact)).toBe(false);
    });

    it('returns false when validationStatus is pending', () => {
      const artifact = {
        artifactId: 'art-1',
        artifactKind: 'principle' as const,
        sourceTaskId: 'task-1',
        lineageRefs: [] as LineageRef[],
        validationStatus: 'pending' as const,
      };
      expect(isArtifactRejected(artifact)).toBe(false);
    });
  });

  describe('Three Strikes Out (PRI-141)', () => {
    it('DEFAULT_UNRESOLVABLE_THRESHOLD is 3', () => {
      expect(DEFAULT_UNRESOLVABLE_THRESHOLD).toBe(3);
    });

    it('isUnresolvable returns false when below threshold', () => {
      expect(isUnresolvable(makePITask({ rejectionCount: 0 }))).toBe(false);
      expect(isUnresolvable(makePITask({ rejectionCount: 1 }))).toBe(false);
      expect(isUnresolvable(makePITask({ rejectionCount: 2 }))).toBe(false);
    });

    it('isUnresolvable returns true when at threshold', () => {
      expect(isUnresolvable(makePITask({ rejectionCount: 3 }))).toBe(true);
    });

    it('isUnresolvable returns true when above threshold', () => {
      expect(isUnresolvable(makePITask({ rejectionCount: 5 }))).toBe(true);
    });

    it('isUnresolvable handles undefined rejectionCount', () => {
      expect(isUnresolvable(makePITask({ rejectionCount: undefined }))).toBe(false);
    });

    it('isUnresolvable works with custom threshold', () => {
      expect(isUnresolvable(makePITask({ rejectionCount: 2 }), 2)).toBe(true);
      expect(isUnresolvable(makePITask({ rejectionCount: 1 }), 2)).toBe(false);
    });

    it('recordRejection increments rejectionCount', () => {
      const task = makePITask({ rejectionCount: 2 });
      const result = recordRejection(task);
      expect(result.rejectionCount).toBe(3);
    });

    it('recordRejection handles undefined rejectionCount', () => {
      const task = makePITask({ rejectionCount: undefined });
      const result = recordRejection(task);
      expect(result.rejectionCount).toBe(1);
    });

    it('recordRejection updates updatedAt', () => {
      const task = makePITask({ rejectionCount: 0, updatedAt: '2024-01-01T00:00:00.000Z' });
      const result = recordRejection(task);
      expect(result.updatedAt).not.toBe('2024-01-01T00:00:00.000Z');
      expect(new Date(result.updatedAt).getTime()).toBeGreaterThan(0);
    });

    it('recordRejection does not mutate the original task', () => {
      const task = makePITask({ rejectionCount: 2 });
      const result = recordRejection(task);
      expect(task.rejectionCount).toBe(2);
      expect(result.rejectionCount).toBe(3);
    });
  });
});
