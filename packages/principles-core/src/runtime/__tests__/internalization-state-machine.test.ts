/**
 * Internalization State Machine Guards — Unit Tests (PRI-62)
 *
 * TDD: Tests written first to define the expected behavior of guard functions
 * and state-machine decision logic for the Internalization Engine.
 */
import { describe, it, expect } from 'vitest';
import type { TaskRecord } from '../task-status.js';
import type { PITaskRecord, LineageRef } from '../internalization/peer-runner-contracts.js';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

// ── Test helpers ───────────────────────────────────────────────────────────────

function makePITask(overrides: Partial<PITaskRecord> = {}): PITaskRecord {
  const {
    taskId = 'test-task',
    taskKind = 'dreamer',
    status = 'pending',
    createdAt = new Date().toISOString(),
    updatedAt = new Date().toISOString(),
    attemptCount = 0,
    maxAttempts = 3,
    dependencyTaskIds = [],
    channel = 'prompt',
    timeoutMs = 60000,
    inputArtifactRefs = [],
    outputArtifactRefs = [],
    rejectionCount = 0,
  } = overrides;
  return {
    taskId,
    taskKind,
    status,
    createdAt,
    updatedAt,
    attemptCount,
    maxAttempts,
    dependencyTaskIds,
    channel,
    timeoutMs,
    inputArtifactRefs,
    outputArtifactRefs,
    rejectionCount,
  };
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

// ── Architecture Guard Helpers ────────────────────────────────────────────────

function moduleHasNoInfraImports(modulePath: string): Promise<boolean> {
  const src = readFileSync(resolve(__dirname, '..', modulePath), 'utf-8');
  return Promise.resolve(
    !src.includes('node:fs') &&
    !src.includes('node:path') &&
    !src.includes('openclaw-plugin') &&
    !src.includes('node:cron')
  );
}

// ── canAcquireLease ───────────────────────────────────────────────────────────

describe('canAcquireLease', () => {
  it('pending task can be leased', async () => {
    const { canAcquireLease } = await import('../internalization/internalization-task-guards.js');
    expect(canAcquireLease(makePITask({ status: 'pending' }))).toBe(true);
  });

  it('retry_wait task can be leased (recovery allowed)', async () => {
    const { canAcquireLease } = await import('../internalization/internalization-task-guards.js');
    expect(canAcquireLease(makePITask({ status: 'retry_wait' }))).toBe(true);
  });

  it('leased task cannot be leased again', async () => {
    const { canAcquireLease } = await import('../internalization/internalization-task-guards.js');
    expect(canAcquireLease(makePITask({ status: 'leased' }))).toBe(false);
  });

  it('succeeded task cannot be leased (terminal)', async () => {
    const { canAcquireLease } = await import('../internalization/internalization-task-guards.js');
    expect(canAcquireLease(makePITask({ status: 'succeeded' }))).toBe(false);
  });

  it('failed task cannot be leased (terminal)', async () => {
    const { canAcquireLease } = await import('../internalization/internalization-task-guards.js');
    expect(canAcquireLease(makePITask({ status: 'failed' }))).toBe(false);
  });
});



// ── canTransitionTo ──────────────────────────────────────────────────────────

describe('canTransitionTo', () => {
  it('pending → leased is valid', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    expect(canTransitionTo('pending', 'leased')).toBe(true);
  });

  it('leased → succeeded is valid', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    expect(canTransitionTo('leased', 'succeeded')).toBe(true);
  });

  it('leased → retry_wait is valid', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    expect(canTransitionTo('leased', 'retry_wait')).toBe(true);
  });

  it('leased → failed is valid', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    expect(canTransitionTo('leased', 'failed')).toBe(true);
  });

  it('leased → pending is valid (lease release / force-expire)', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    expect(canTransitionTo('leased', 'pending')).toBe(true);
  });

  it('retry_wait → leased is the normal post-backoff edge; retry_wait → pending is exceptional-only (SPEC-002 OD-3 census correction)', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    expect(canTransitionTo('retry_wait', 'leased')).toBe(true);
    expect(canTransitionTo('retry_wait', 'pending')).toBe(false);
  });

  it('succeeded → pending allowed ONLY as revision reopen; other transitions invalid (P0-D contract)', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    // SPEC-002 OD-3: succeeded→pending remains possible ONLY through the
    // revision_reopen authority — it is not a normal edge any writer may use.
    expect(canTransitionTo('succeeded', 'pending')).toBe(false);
    expect(canTransitionTo('succeeded', 'leased')).toBe(false);
    expect(canTransitionTo('succeeded', 'retry_wait')).toBe(false);
    expect(canTransitionTo('succeeded', 'failed')).toBe(false);
  });

  it('failed → any state is invalid (terminal)', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    expect(canTransitionTo('failed', 'pending')).toBe(false);
    expect(canTransitionTo('failed', 'leased')).toBe(false);
    expect(canTransitionTo('failed', 'retry_wait')).toBe(false);
    expect(canTransitionTo('failed', 'succeeded')).toBe(false);
  });

  it('pending → succeeded is invalid (must lease first)', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    expect(canTransitionTo('pending', 'succeeded')).toBe(false);
  });

  it('pending → retry_wait is invalid', async () => {
    const { canTransitionTo } = await import('../internalization/internalization-task-guards.js');
    expect(canTransitionTo('pending', 'retry_wait')).toBe(false);
  });
});

// ── validateInternalizationTaskReady ──────────────────────────────────────────

describe('validateInternalizationTaskReady', () => {
  it('no deps + pending → proceed', async () => {
    const { validateInternalizationTaskReady } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({ status: 'pending', dependencyTaskIds: [] });
    const result = validateInternalizationTaskReady(task, []);
    expect(result.decision).toBe('proceed');
    expect(result.ready).toBe(true);
    expect(result.blockedBy).toHaveLength(0);
  });

  it('all deps succeeded → proceed', async () => {
    const { validateInternalizationTaskReady } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({ status: 'pending', dependencyTaskIds: ['dep-1'] });
    const deps = [makeTask({ taskId: 'dep-1', status: 'succeeded' })];
    const result = validateInternalizationTaskReady(task, deps);
    expect(result.decision).toBe('proceed');
    expect(result.ready).toBe(true);
  });

  it('dep pending → blocked', async () => {
    const { validateInternalizationTaskReady } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({ status: 'pending', dependencyTaskIds: ['dep-1'] });
    const deps = [makeTask({ taskId: 'dep-1', status: 'pending' })];
    const result = validateInternalizationTaskReady(task, deps);
    expect(result.decision).toBe('blocked');
    expect(result.ready).toBe(false);
    expect(result.blockedBy).toContain('dep-1');
  });

  it('dep failed → dependency_failed (NOT auto-fail)', async () => {
    const { validateInternalizationTaskReady } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({ status: 'pending', dependencyTaskIds: ['dep-1'] });
    const deps = [makeTask({ taskId: 'dep-1', status: 'failed' })];
    const result = validateInternalizationTaskReady(task, deps);
    expect(result.decision).toBe('dependency_failed');
    expect(result.ready).toBe(false);
    expect(result.failedDependencies).toContain('dep-1');
  });

  it('task already leased → blocked', async () => {
    const { validateInternalizationTaskReady } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({ status: 'leased', dependencyTaskIds: [] });
    const result = validateInternalizationTaskReady(task, []);
    expect(result.decision).toBe('blocked');
    expect(result.ready).toBe(false);
  });
});





// ── createNextTaskProposal ────────────────────────────────────────────────────

describe('createNextTaskProposal', () => {
  it('dreamer succeeded → propose philosopher', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'dreamer-1',
      taskKind: 'dreamer',
      status: 'succeeded',
      outputArtifactRefs: [{ artifactType: 'principle', ref: 'art-1' }],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).not.toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const r = result!;
    expect(r.taskKind).toBe('philosopher');
    expect(r.parentTaskId).toBe('dreamer-1');
    expect(r.dependencyTaskIds).toContain('dreamer-1');
  });

  it('philosopher succeeded → propose scribe', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'phil-1',
      taskKind: 'philosopher',
      status: 'succeeded',
      outputArtifactRefs: [{ artifactType: 'rule', ref: 'art-2' }],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).not.toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    expect(result!.taskKind).toBe('scribe');
  });

  it('evaluator succeeded → propose rollout_reviewer', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'eval-1',
      taskKind: 'evaluator',
      status: 'succeeded',
      // PRI-720: the evaluator→rollout_reviewer edge exists on the code chain
      // (an evaluator is a full-chain entity — the standard prompt graph never
      // creates one).
      channel: 'code_tool_hook',
      outputArtifactRefs: [],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).not.toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    expect(result!.taskKind).toBe('rollout_reviewer');
  });

  it('rollout_reviewer succeeded → null (terminal peer runner)', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'rr-1',
      taskKind: 'rollout_reviewer',
      status: 'succeeded',
      channel: 'prompt',
      outputArtifactRefs: [],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).toBeNull();
  });

  it('dreamer succeeded → philosopher (channel passed through)', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'dreamer-1',
      taskKind: 'dreamer',
      status: 'succeeded',
      channel: 'code_tool_hook',
      outputArtifactRefs: [{ artifactType: 'principle', ref: 'art-1' }],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).not.toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const r = result!;
    expect(r.taskKind).toBe('philosopher');
    expect(r.channel).toBe('code_tool_hook');
  });

  it('pending task → null (non-succeeded status must not generate proposal)', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'dreamer-1',
      taskKind: 'dreamer',
      status: 'pending',
      outputArtifactRefs: [{ artifactType: 'principle', ref: 'art-1' }],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).toBeNull();
  });

  it('failed task → null (non-succeeded status must not generate proposal)', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'dreamer-1',
      taskKind: 'dreamer',
      status: 'failed',
      outputArtifactRefs: [],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).toBeNull();
  });

  it('channel does not alter allowed successors', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    for (const channel of ['prompt', 'skill', 'code_tool_hook', 'defer_archive'] as const) {
      const task = makePITask({
        taskId: 'dreamer-1',
        taskKind: 'dreamer',
        status: 'succeeded',
        channel,
        outputArtifactRefs: [{ artifactType: 'principle', ref: 'art-1' }],
      });
      const result = createNextTaskProposal(task, []);
      expect(result).not.toBeNull();
      if (!result) throw new Error('expected non-null result');
      expect(result.taskKind).toBe('philosopher');
      expect(result.channel).toBe(channel);
    }
  });

  it('rollout_reviewer + skill → null (terminal peer runner)', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'rr-1',
      taskKind: 'rollout_reviewer',
      status: 'succeeded',
      channel: 'skill',
      outputArtifactRefs: [],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).toBeNull();
  });

  it('rollout_reviewer + code_tool_hook → null (terminal peer runner)', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'rr-1',
      taskKind: 'rollout_reviewer',
      status: 'succeeded',
      channel: 'code_tool_hook',
      outputArtifactRefs: [],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).toBeNull();
  });

  it('rollout_reviewer + prompt → null (terminal peer runner)', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'rr-1',
      taskKind: 'rollout_reviewer',
      status: 'succeeded',
      channel: 'prompt',
      outputArtifactRefs: [],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).toBeNull();
  });

  it('rollout_reviewer + defer_archive → null (terminal peer runner)', async () => {
    const { createNextTaskProposal } = await import('../internalization/internalization-state-machine.js');
    const task = makePITask({
      taskId: 'rr-1',
      taskKind: 'rollout_reviewer',
      status: 'succeeded',
      channel: 'defer_archive',
      outputArtifactRefs: [],
    });
    const result = createNextTaskProposal(task, []);
    expect(result).toBeNull();
  });
});

// ── validateInternalizationGraph ──────────────────────────────────────────────

describe('validateInternalizationGraph', () => {
  it('valid linear chain → valid', async () => {
    const { validateInternalizationGraph } = await import('../internalization/internalization-state-machine.js');
    const tasks = [
      makePITask({ taskId: 't1', taskKind: 'dreamer', dependencyTaskIds: [] }),
      makePITask({ taskId: 't2', taskKind: 'philosopher', dependencyTaskIds: ['t1'] }),
      makePITask({ taskId: 't3', taskKind: 'scribe', dependencyTaskIds: ['t2'] }),
    ];
    const result = validateInternalizationGraph(tasks);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('graph with cycle → invalid + cycle error', async () => {
    const { validateInternalizationGraph } = await import('../internalization/internalization-state-machine.js');
    // t1 → t2 → t3 → t1 (cycle)
    const tasks = [
      makePITask({ taskId: 't1', taskKind: 'dreamer', dependencyTaskIds: ['t3'] }),
      makePITask({ taskId: 't2', taskKind: 'philosopher', dependencyTaskIds: ['t1'] }),
      makePITask({ taskId: 't3', taskKind: 'scribe', dependencyTaskIds: ['t2'] }),
    ];
    const result = validateInternalizationGraph(tasks);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.type === 'cycle')).toBe(true);
  });

  it('graph with disallowed edge → invalid + disallowed_edge error', async () => {
    const { validateInternalizationGraph } = await import('../internalization/internalization-state-machine.js');
    // scribe → dreamer is NOT a valid edge (must go through pipeline)
    const tasks = [
      makePITask({ taskId: 't1', taskKind: 'scribe', dependencyTaskIds: [] }),
      makePITask({ taskId: 't2', taskKind: 'dreamer', dependencyTaskIds: ['t1'] }),
    ];
    const result = validateInternalizationGraph(tasks);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.type === 'disallowed_edge')).toBe(true);
  });

  it('empty graph → valid', async () => {
    const { validateInternalizationGraph } = await import('../internalization/internalization-state-machine.js');
    const result = validateInternalizationGraph([]);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });
});




// ── isArtifactRejected ───────────────────────────────────────────────────────

describe('isArtifactRejected', () => {
  it('rejected artifact returns true', async () => {
    const { isArtifactRejected } = await import('../internalization/internalization-task-guards.js');
    const artifact = {
      artifactId: 'art-1',
      artifactKind: 'principle' as const,
      sourceTaskId: 'task-1',
      lineageRefs: [] as LineageRef[],
      validationStatus: 'rejected' as const,
    };
    expect(isArtifactRejected(artifact)).toBe(true);
  });

  it('validated artifact returns false', async () => {
    const { isArtifactRejected } = await import('../internalization/internalization-task-guards.js');
    const artifact = {
      artifactId: 'art-1',
      artifactKind: 'principle' as const,
      sourceTaskId: 'task-1',
      lineageRefs: [] as LineageRef[],
      validationStatus: 'validated' as const,
    };
    expect(isArtifactRejected(artifact)).toBe(false);
  });

  it('pending artifact returns false', async () => {
    const { isArtifactRejected } = await import('../internalization/internalization-task-guards.js');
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

// ── Architecture Guards ───────────────────────────────────────────────────────

describe('Architecture Guards: no infrastructure imports', () => {
  it('internalization-task-guards.ts has zero infra imports', async () => {
    expect(await moduleHasNoInfraImports('internalization/internalization-task-guards.ts')).toBe(true);
  });

  it('internalization-state-machine.ts has zero infra imports', async () => {
    expect(await moduleHasNoInfraImports('internalization/internalization-state-machine.ts')).toBe(true);
  });

  it('state machine guard does not call PDRuntimeAdapter', async () => {
    const src = readFileSync(resolve(__dirname, '..', 'internalization/internalization-state-machine.ts'), 'utf-8');
    // PDRuntimeAdapter is only mentioned in a comment — no actual runtime call
    expect(src).not.toMatch(/\bPDRuntimeAdapter\s*\(/);
  });

  it('guard functions return proposals, not direct createTask calls', async () => {
    const src = readFileSync(resolve(__dirname, '..', 'internalization/internalization-state-machine.ts'), 'utf-8');
    // Pure return values — no store mutation functions called
    expect(src).not.toMatch(/\bcreateTask\s*\(/);
    expect(src).not.toMatch(/\bmarkTask\S+\s*\(/);
  });
});
