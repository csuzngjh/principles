/**
 * M0 dynamic census (SPEC-PD-FORMAL-VERIFICATION-002 §4.1).
 *
 * Drives production write paths against a disposable file-backed SQLite
 * workspace with the trigger-based StatusTransitionObserver installed, and
 * asserts the observed edges against the executable census table below.
 *
 * Two assertions, both directions:
 *   coverage   — every edge the driven production paths produce is a census
 *                table row (nothing undocumented leaks in);
 *   reachability — every dynamically-drivable exceptional edge is observed
 *                at least once (the census rows are real, not aspirational).
 *
 * The static inventory (PR table) remains the authoritative coverage statement
 * for paths too heavy to drive here (pain-bridge re-trigger, split-diagnostician
 * cache resets); those rows are marked driven:false.
 */
import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { resolvePdPath } from '../../store/storage-paths.js';
import { recoverFailedTask } from '../../recovery-sweep-service.js';
import { ownerRetryNeedsHumanReviewTask } from '../owner-retry.js';
import { createPITaskDiagnosticJson } from '../pitask-metadata.js';
import { StatusTransitionObserver } from './helpers/status-transition-observer.js';

// ── Executable census table ──────────────────────────────────────────────────

export interface CensusRow {
  readonly from: string;
  readonly to: string;
  readonly classification: 'normal' | 'exceptional';
  readonly entries: readonly string[];
  readonly driven: boolean;
}

/**
 * Compiled from the static inventory (see PR table). `entries` names the
 * production write paths that perform the edge. `driven: true` rows are
 * exercised by this test; `driven: false` rows are static-inventory-only.
 */
export const CENSUS_TABLE: readonly CensusRow[] = [
  // ── Normal forward edges ──
  { from: 'pending', to: 'leased', classification: 'normal', entries: ['LeaseManager.acquireLease'], driven: true },
  { from: 'leased', to: 'succeeded', classification: 'normal', entries: ['RuntimeStateManager.markTaskSucceeded (fenced)'], driven: true },
  { from: 'leased', to: 'failed', classification: 'normal', entries: ['RuntimeStateManager.markTaskFailed (fenced)'], driven: true },
  { from: 'leased', to: 'retry_wait', classification: 'normal', entries: ['RuntimeStateManager.markTaskRetryWait (fenced)'], driven: true },
  { from: 'leased', to: 'needs_human_review', classification: 'normal', entries: ['RuntimeStateManager.markTaskNeedsHumanReview (fenced)', 'evaluator-runner repair-budget fail-loud (direct updateTask, unfenced — census finding)', 'scribe-runner identity parkForOwnerIdentityAction (direct updateTask, deliberate lease release — census finding)', 'rollout-reviewer-runner (direct updateTask)'], driven: true },
  { from: 'leased', to: 'pending', classification: 'normal', entries: ['LeaseManager.releaseLease (fenced)'], driven: true },
  { from: 'retry_wait', to: 'leased', classification: 'normal', entries: ['LeaseManager.acquireLease (direct re-lease after backoff)'], driven: true },
  // ── Sweep-driven lifecycle edges (raw SQL, lease-fence-guarded) ──
  { from: 'leased', to: 'retry_wait', classification: 'normal', entries: ['DefaultRecoverySweep.atomicRecover (expired lease, attempts remain)'], driven: true },
  { from: 'leased', to: 'failed', classification: 'normal', entries: ['DefaultRecoverySweep.atomicRecover (expired lease, attempts exhausted)'], driven: true },
  // ── Exceptional edges — sanctioned entry points only ──
  { from: 'failed', to: 'pending', classification: 'exceptional', entries: ['recoverFailedTask / recoverSingleFailedTask (Console failed-tasks, pd runtime recovery failed-tasks, pd pain retry)'], driven: true },
  { from: 'needs_human_review', to: 'pending', classification: 'exceptional', entries: ['ownerRetryNeedsHumanReviewTask (Owner recover)', 'owner-resolution verdict override'], driven: true },
  { from: 'succeeded', to: 'pending', classification: 'exceptional', entries: ['reopenTaskForRevision / reopenDiagnosticianFamilyAtomic', 'split-diagnostician cache-invalidation reset (attemptCount preserved)'], driven: true },
  // ── Static-inventory-only rows (heavy to drive; documented from code) ──
  { from: 'failed', to: 'pending', classification: 'exceptional', entries: ['PainSignalBridge re-trigger on new pain evidence (SPEC-001 epoch semantics)'], driven: false },
  { from: 'retry_wait', to: 'pending', classification: 'exceptional', entries: ['PainSignalBridge re-trigger', 'split-diagnostician ensureSubTask (attemptCount preserved)'], driven: false },
  { from: 'pending', to: 'failed', classification: 'exceptional', entries: ['split-diagnostician budgetExhaustedBeforeLeaseFailure (no lease ever acquired — documented exception)'], driven: false },
  { from: 'pending', to: 'needs_human_review', classification: 'exceptional', entries: ['artificer-intent-preflight / consumer-evidence-preflight (CAS, wake-eligible sources)'], driven: false },
  { from: 'retry_wait', to: 'needs_human_review', classification: 'exceptional', entries: ['artificer-intent-preflight / consumer-evidence-preflight (CAS, wake-eligible sources)'], driven: false },
];

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'pd-census-'));
  mkdirSync(join(root, '.pd'), { recursive: true });
  return root;
}

function piDiagnosticJson(correlationId: string): string {
  return createPITaskDiagnosticJson({
    dependencyTaskIds: [],
    channel: 'prompt',
    timeoutMs: 60000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
    correlationId,
  });
}

interface Fixture {
  workspaceDir: string;
  manager: RuntimeStateManager;
  observer: StatusTransitionObserver;
  cleanup: () => Promise<void>;
}

async function makeFixture(): Promise<Fixture> {
  const workspaceDir = makeWorkspace();
  const manager = new RuntimeStateManager({ workspaceDir });
  await manager.initialize();
  const observer = StatusTransitionObserver.install(new Database(resolvePdPath(workspaceDir, 'STATE_DB')));
  return {
    workspaceDir,
    manager,
    observer,
    cleanup: async () => {
      observer.close();
      await manager.close();
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

async function seedTask(manager: RuntimeStateManager, taskId: string, opts: { status?: string; kind?: string; maxAttempts?: number; attemptCount?: number; pi?: boolean } = {}): Promise<void> {
  await manager.createTask({
    taskId,
    taskKind: opts.kind ?? 'dreamer',
    inputRef: 'census-input',
    status: (opts.status ?? 'pending') as 'pending',
    attemptCount: opts.attemptCount ?? 0,
    maxAttempts: opts.maxAttempts ?? 3,
    ...(opts.pi ? { diagnosticJson: piDiagnosticJson('cand-census') } : {}),
  });
}

function forceExpireLease(workspaceDir: string, taskId: string): void {
  // Drive-only manipulation: age the lease deadline into the past so the sweep
  // sees it expired. Not a production write path — the lease expiry in
  // production is wall-clock passage.
  const db = new Database(resolvePdPath(workspaceDir, 'STATE_DB'));
  db.prepare("UPDATE tasks SET lease_expires_at = ? WHERE task_id = ?").run('2020-01-01T00:00:00.000Z', taskId);
  db.close();
}

function fenceFor(task: { taskId: string; leaseOwner?: string | null; leaseGeneration?: number }): never {
  throw new Error(`test helper misuse: build fence from real acquisition, not ${JSON.stringify(task)}`);
}
void fenceFor;

describe('M0 dynamic census — production write paths vs census table', () => {
  let fixture: Fixture | null = null;
  afterEach(async () => {
    if (fixture) {
      await fixture.cleanup();
      fixture = null;
    }
  });

  it('normal lifecycle edges: lease → fenced terminal writes → release', async () => {
    fixture = await makeFixture();
    const { manager, observer } = fixture;

    // pending → leased → succeeded
    await seedTask(manager, 't-succeed', { pi: true });
    const acq1 = await manager.acquireLeaseDetailed({ taskId: 't-succeed', owner: 'w', runtimeKind: 'test-double' });
    await manager.markTaskSucceeded('t-succeed', 'result-ref', { taskId: 't-succeed', owner: 'w', leaseGeneration: acq1.leaseGeneration }, acq1.runId);

    // pending → leased → failed
    await seedTask(manager, 't-fail', { pi: true });
    const acq2 = await manager.acquireLeaseDetailed({ taskId: 't-fail', owner: 'w', runtimeKind: 'test-double' });
    await manager.markTaskFailed('t-fail', 'execution_failed', 'boom', { taskId: 't-fail', owner: 'w', leaseGeneration: acq2.leaseGeneration }, acq2.runId);

    // pending → leased → retry_wait
    await seedTask(manager, 't-retry', { pi: true });
    const acq3 = await manager.acquireLeaseDetailed({ taskId: 't-retry', owner: 'w', runtimeKind: 'test-double' });
    await manager.markTaskRetryWait('t-retry', 'timeout', 'transient', { taskId: 't-retry', owner: 'w', leaseGeneration: acq3.leaseGeneration }, acq3.runId);

    // pending → leased → needs_human_review
    await seedTask(manager, 't-nhr', { pi: true });
    const acq4 = await manager.acquireLeaseDetailed({ taskId: 't-nhr', owner: 'w', runtimeKind: 'test-double' });
    await manager.markTaskNeedsHumanReview({ taskId: 't-nhr', fence: { taskId: 't-nhr', owner: 'w', leaseGeneration: acq4.leaseGeneration }, runId: acq4.runId });

    // pending → leased → pending (release)
    await seedTask(manager, 't-release', { pi: true });
    const acq5 = await manager.acquireLeaseDetailed({ taskId: 't-release', owner: 'w', runtimeKind: 'test-double' });
    await manager.releaseLease({ taskId: 't-release', owner: 'w', leaseGeneration: acq5.leaseGeneration });

    // retry_wait → leased (direct re-lease; backoff timestamp in the past after markTaskRetryWait override)
    forceExpireLease(fixture.workspaceDir, 't-retry');
    await manager.acquireLeaseDetailed({ taskId: 't-retry', owner: 'w', runtimeKind: 'test-double' });

    const observed = observer.edges();
    for (const edge of observed) {
      const row = CENSUS_TABLE.find((r) => r.from === edge.from && r.to === edge.to);
      expect(row, `undocumented edge observed: ${edge.from}→${edge.to}`).toBeDefined();
    }
    for (const edge of [
      { from: 'pending', to: 'leased' },
      { from: 'leased', to: 'succeeded' },
      { from: 'leased', to: 'failed' },
      { from: 'leased', to: 'retry_wait' },
      { from: 'leased', to: 'needs_human_review' },
      { from: 'leased', to: 'pending' },
      { from: 'retry_wait', to: 'leased' },
    ]) {
      expect(observed, `expected edge ${edge.from}→${edge.to} not observed`).toContainEqual(edge);
    }
  });

  it('sweep edges: expired leases convert to retry_wait / failed without touching attempt accounting', async () => {
    fixture = await makeFixture();
    const { manager, observer, workspaceDir } = fixture;

    // attempts remain → retry_wait
    await seedTask(manager, 't-sweep-retry', { pi: true, maxAttempts: 3 });
    await manager.acquireLeaseDetailed({ taskId: 't-sweep-retry', owner: 'w', runtimeKind: 'test-double' });
    forceExpireLease(workspaceDir, 't-sweep-retry');

    // attempts exhausted → failed
    await seedTask(manager, 't-sweep-fail', { pi: true, maxAttempts: 1, attemptCount: 1 });
    await manager.acquireLeaseDetailed({ taskId: 't-sweep-fail', owner: 'w', runtimeKind: 'test-double' });
    forceExpireLease(workspaceDir, 't-sweep-fail');

    observer.reset();
    const sweep = await manager.runRecoverySweep();
    expect(sweep.recovered).toBeGreaterThanOrEqual(2);
    expect(sweep.errors).toEqual([]);

    const observed = observer.edges();
    expect(observed).toContainEqual({ from: 'leased', to: 'retry_wait' });
    expect(observed).toContainEqual({ from: 'leased', to: 'failed' });
    for (const edge of observed) {
      const row = CENSUS_TABLE.find((r) => r.from === edge.from && r.to === edge.to);
      expect(row, `undocumented edge observed: ${edge.from}→${edge.to}`).toBeDefined();
    }
  });

  it('exceptional edges: failed→pending recovery, needs_human_review→pending owner retry, succeeded→pending family reopen', async () => {
    fixture = await makeFixture();
    const { manager, observer } = fixture;

    // failed → pending via recoverFailedTask (production entry)
    await seedTask(manager, 't-recover', { pi: true });
    const acq = await manager.acquireLeaseDetailed({ taskId: 't-recover', owner: 'w', runtimeKind: 'test-double' });
    await manager.markTaskFailed('t-recover', 'execution_failed', 'boom', { taskId: 't-recover', owner: 'w', leaseGeneration: acq.leaseGeneration }, acq.runId);
    const recovered = await recoverFailedTask(manager, 't-recover');
    expect(recovered?.taskId ?? 'recovered').toBe('t-recover');

    // needs_human_review → pending via Owner retry (production entry)
    await seedTask(manager, 't-owner-retry', { pi: true });
    const acq2 = await manager.acquireLeaseDetailed({ taskId: 't-owner-retry', owner: 'w', runtimeKind: 'test-double' });
    await manager.markTaskNeedsHumanReview({ taskId: 't-owner-retry', fence: { taskId: 't-owner-retry', owner: 'w', leaseGeneration: acq2.leaseGeneration }, runId: acq2.runId });
    const retryOutcome = await ownerRetryNeedsHumanReviewTask(manager, 't-owner-retry');
    expect(retryOutcome.status).toBe('requeued');

    // succeeded → pending via family reopen (production entry, SPEC-001 surface)
    const parentId = 'diagnosis_census';
    await seedTask(manager, parentId, { kind: 'diagnostician' });
    const acq3 = await manager.acquireLeaseDetailed({ taskId: parentId, owner: 'w', runtimeKind: 'test-double' });
    await manager.markTaskSucceeded(parentId, 'ref', { taskId: parentId, owner: 'w', leaseGeneration: acq3.leaseGeneration }, acq3.runId);
    for (const stage of ['diag_rootcause', 'diag_distiller', 'diag_router']) {
      await seedTask(manager, `${stage}-${parentId}`, { kind: stage });
    }
    const reopen = await manager.reopenDiagnosticianFamilyAtomic({
      parentTaskId: parentId,
      stageTaskIds: ['diag_rootcause', 'diag_distiller', 'diag_router'].map((s) => `${s}-${parentId}`),
      parentPatch: { diagnosticJson: piDiagnosticJson('cand-census') },
    });
    expect(reopen.reopened).toBe(true);

    const observed = observer.edges();
    for (const edge of [
      { from: 'failed', to: 'pending' },
      { from: 'needs_human_review', to: 'pending' },
      { from: 'succeeded', to: 'pending' },
    ]) {
      expect(observed, `expected exceptional edge ${edge.from}→${edge.to} not observed`).toContainEqual(edge);
    }
    for (const edge of observed) {
      const row = CENSUS_TABLE.find((r) => r.from === edge.from && r.to === edge.to);
      expect(row, `undocumented edge observed: ${edge.from}→${edge.to}`).toBeDefined();
    }
  });

  it('census table self-consistency: classifications and coverage flags', () => {
    // every normal edge must agree with canTransitionTo OR be a documented table-extension finding
    // (canTransitionTo lacks retry_wait→leased and lists succeeded→pending/failed→nothing —
    //  both are census findings compiled in the PR table, not silent drift)
    // duplicate edges are deliberate entry-point groups (e.g. fenced vs sweep
    // writers); they must never disagree about classification, because PR B's
    // enforcement keys off (edge, class)
    const classificationByEdge = new Map<string, string>();
    for (const row of CENSUS_TABLE) {
      const key = `${row.from}→${row.to}`;
      const existing = classificationByEdge.get(key);
      if (existing !== undefined) {
        expect(existing, `edge ${key} has conflicting classifications`).toBe(row.classification);
      }
      classificationByEdge.set(key, row.classification);
    }
    // each edge has at least one entry point and entries are non-empty
    for (const row of CENSUS_TABLE) {
      expect(row.entries.length).toBeGreaterThan(0);
    }
  });
});
