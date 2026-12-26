/** Native cross-connection receiver: a stale callback paused after host-side
 * validation cannot queue an approval after another execution takes over. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { RuntimeStateManager, SqliteConnection, SqliteApprovalQueueStore, createPITaskDiagnosticJson } from '@principles/core/runtime';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { dispatchRolloutActivation } from '../src/internalization-consumer-governance.js';

function signal<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { resolve, promise };
}

it('PR2: a late scheduler callback must prove live verdict authority at the actual approval queue write', async () => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-verdict-receiver-'));
  const a = new RuntimeStateManager({ workspaceDir, retryPolicyConfig: { baseDelayMs: 20, maxDelayMs: 50, jitterFactor: 0 } });
  let b: RuntimeStateManager | undefined;
  let approvalConnection: SqliteConnection | undefined;
  let workA: Promise<unknown> | undefined;
  const held = signal<void>(); const release = signal<void>();
  const principleId = 'a1100000-0000-4000-8000-000000000099';
  const evaluatorId = 'scribe-fixture-receiver';
  const reviewerId = 'rollout_reviewer-fixture-receiver';
  const reviewedArtifact = 'fixture-current-scribe';
  const ruleArtifact = reviewedArtifact;
  const now = () => new Date().toISOString();
  const meta = (dependencies: string[], extra: Record<string, unknown> = {}) => createPITaskDiagnosticJson({
    dependencyTaskIds: dependencies, channel: 'prompt', pipelineMode: 'standard', timeoutMs: 60_000,
    inputArtifactRefs: [], outputArtifactRefs: [], ...extra,
  });
  try {
    await a.initialize();
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    addPrincipleToLedger(path.join(workspaceDir, '.state'), { id: principleId, version: 1, text: 'Investigate broad writes', action: '',
      triggerPattern: '', status: 'active', priority: 'P2', scope: 'general', evaluability: 'weak_heuristic', valueScore: 0,
      adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: now(), updatedAt: now() });
    await a.createTask({ taskId: evaluatorId, taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3, diagnosticJson: meta([]) });
    await a.piArtifactStore.upsertArtifact({ artifactId: reviewedArtifact, artifactKind: 'principle', sourceTaskId: evaluatorId,
      sourcePrincipleId: principleId, validationStatus: 'validated', lineageArtifactIds: [],
      contentJson: JSON.stringify({ principleId, text: 'Investigate broad writes' }), createdAt: now(), updatedAt: now() });
    await a.createTask({ taskId: reviewerId, taskKind: 'rollout_reviewer', status: 'pending', attemptCount: 0, maxAttempts: 3, diagnosticJson: meta([evaluatorId]) });
    const first = await a.acquireLeaseDetailed({ taskId: reviewerId, owner: 'fixture-worker', runtimeKind: 'test-double' });
    const output = { taskId: reviewerId, sourceScribeArtifactId: reviewedArtifact,
      review: { decision: 'approve_rollout', summary: 'fixture', confidence: 0.9, requiredChanges: [], rolloutRisks: [], safetyChecks: [] },
      sourceTrace: { scribeArtifactId: reviewedArtifact }, risks: [], generatedAt: now() };
    // Prepare a realistic persisted, historically recoverable validated verdict
    // via the original production stores. The receiver, not the LLM, is tested.
    await a.runStore.updateRun(first.runId, { outputPayload: JSON.stringify(output), executionStatus: 'succeeded', reason: 'output_captured', endedAt: new Date().toISOString() });
    await a.piArtifactStore.upsertArtifact({ artifactId: `pi-art-${reviewerId}-${first.runId}`, artifactKind: 'principle',
      sourceTaskId: reviewerId, validationStatus: 'pending', lineageArtifactIds: [reviewedArtifact], contentJson: JSON.stringify(output), createdAt: now(), updatedAt: now() });
    await a.updateTaskDiagnosticJson(reviewerId, meta([evaluatorId], { runnerDecision: 'approve_rollout',
      completionIntent: { decision: 'approve_rollout', sourceRunId: first.runId, revisionEpoch: 0, status: 'pending' } }));
    const authority = { fence: { taskId: reviewerId, owner: 'fixture-worker', leaseGeneration: first.leaseGeneration },
      executionRunId: first.runId, sourceRunId: first.runId, reviewedArtifactId: reviewedArtifact };
    const input = { artifactId: ruleArtifact, channel: 'prompt' as const, rolloutTaskId: reviewerId, confidence: 0.9, verdictAuthority: authority };
    // Wait at the actual SQLite enqueue entry, AFTER every host-side
    // preflight. The implementation itself is called only after takeover.
    const enqueue = SqliteApprovalQueueStore.prototype.enqueue;
    let firstWrite = true;
    vi.spyOn(SqliteApprovalQueueStore.prototype, 'enqueue').mockImplementation(async function(this: SqliteApprovalQueueStore, ...args) {
      if (firstWrite) { firstWrite = false; held.resolve(undefined); await release.promise; }
      return enqueue.apply(this, args);
    });
    workA = dispatchRolloutActivation(workspaceDir, input);
    await Promise.race([held.promise, workA.then(outcome => { throw Error('valid fixture failed before receiver write: ' + JSON.stringify(outcome)); })]);
    approvalConnection = new SqliteConnection({ workspaceDir, bootstrapIfMissing: false });
    const approvals = new SqliteApprovalQueueStore(approvalConnection);
    expect(await approvals.listPending()).toEqual([]);
    b = new RuntimeStateManager({ workspaceDir, retryPolicyConfig: { baseDelayMs: 20, maxDelayMs: 50, jitterFactor: 0 } }); await b.initialize();
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.parse(first.task.leaseExpiresAt ?? '') + 1);
    expect(await b.runRecoverySweep()).toEqual({ recovered: 1, errors: [] });
    const waiting = await b.getTask(reviewerId);
    vi.setSystemTime(Date.parse(waiting?.leaseExpiresAt ?? '') + 1);
    const second = await b.acquireLeaseDetailed({ taskId: reviewerId, owner: 'fixture-worker', runtimeKind: 'test-double' });
    const stale = expect(workA).rejects.toMatchObject({ category: 'lease_conflict' });
    release.resolve(undefined);
    await stale;
    expect(await approvals.listPending()).toEqual([]);
    // Same source resume is legitimate with a new execution identity. This
    // checks the receiver didn't solve staleness by barring all recovered work.
    const current = { ...input, verdictAuthority: { ...authority, executionRunId: second.runId,
      fence: { ...authority.fence, leaseGeneration: second.leaseGeneration } } };
    const accepted = await dispatchRolloutActivation(workspaceDir, current);
    expect(accepted).toMatchObject({ decision: 'queued_for_approval' });
    expect(await dispatchRolloutActivation(workspaceDir, current)).toMatchObject({ decision: 'queued_for_approval' });
    expect(await approvals.listPending()).toEqual([expect.objectContaining({ artifactId: ruleArtifact, status: 'pending' })]);
  } finally {
    release.resolve(undefined); await workA?.catch(() => undefined); vi.useRealTimers(); vi.restoreAllMocks();
    approvalConnection?.close(); await b?.close(); await a.close(); fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
}, 20_000);
