import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createRuntimeStateHandle } from '@principles/core/runtime';
import { runWorkbuddyWorkspaceWorkerCycle } from '../src/worker/workspace-worker.js';
import { ensureGovernanceSchema } from '@principles/host-runtime';
import Database from 'better-sqlite3';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { makeHome, makeGovernance, makeStateDb, makeTrajectory, cleanupTempDirs } from './helpers/workbench.js';

afterAll(() => {
  cleanupTempDirs();
});

describe('WorkBuddy worker behaviorEvidence production wiring (R2-4)', () => {
  it('wires behaviorEvidence with WORKBUDDY_TOOL_SEMANTICS so a code_tool_hook artificer task never skips as evidence_source_unavailable', async () => {
    const home = makeHome();
    const workspaceDir = makeGovernance(home, { workbuddyFlag: true, readyRuntime: true });
    makeTrajectory(workspaceDir);
    const trajDb = new Database(resolveTrajectoryDbPath(workspaceDir));
    try { ensureGovernanceSchema(trajDb); } finally { trajDb.close(); }
    makeStateDb(workspaceDir);

    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
    try {
      const db = handle.stateManager.connection.getDb();
      const now = '2027-01-01T00:00:00.000Z';
      const diag = JSON.stringify({
        pi_metadata: {
          dependencyTaskIds: [],
          channel: 'code_tool_hook',
          pipelineMode: 'full_chain',
          timeoutMs: 300000,
          inputArtifactRefs: [],
          outputArtifactRefs: [],
          correlationId: 'cand-wb-1',
          rejectionCount: 0,
        },
      });
      db.prepare(`INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES ('artificer-wb-1', 'artificer', 'pending', 'cand-wb-1', 0, 3, ?, ?, ?)`).run(diag, now, now);
    } finally {
      await handle.close();
    }

    const events: { event: string; payload: string }[] = [];
    const result = await runWorkbuddyWorkspaceWorkerCycle({
      workspaceDir,
      emitEvent: (event, payload) => { events.push({ event, payload }); },
      idleTurnAuditor: null,
      stage2Classifier: null,
    });
    expect(result.mode).toBe('ready');
    expect(result.report?.downstream).not.toBeNull();
    expect(result.report?.downstream?.skipReason).toBe('artificer_blocked_on_owner_evidence');
    expect(events.filter((e) => e.event === 'INTERNALIZATION_CONSUMER_EVIDENCE_BLOCKED')
      .map((e) => JSON.parse(e.payload))).toEqual([expect.objectContaining({
      taskId: 'artificer-wb-1',
      reasonCode: 'owner_behavior_examples_required',
      reviewPersisted: true,
    })]);
    const skipEvents = events.filter((e) => e.event === 'INTERNALIZATION_CONSUMER_SKIP');
    expect(skipEvents.some((e) => e.payload.includes('evidence_source_unavailable'))).toBe(false);
    // Verify the task was actually picked up by the consumer (not rejected as invalid metadata)
    const verifyHandle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const task = await verifyHandle.stateManager.getTask('artificer-wb-1');
      // The preflight, not an LLM attempt or a metadata skip, owns this transition.
      expect(task).toMatchObject({ status: 'needs_human_review', attemptCount: 0 });
    } finally {
      await verifyHandle.close();
    }
  });
});
