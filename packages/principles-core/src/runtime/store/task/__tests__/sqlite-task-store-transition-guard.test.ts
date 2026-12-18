/**
 * Transition-guard enforcement tests (SPEC-PD-FORMAL-VERIFICATION-002 §4.3, I1).
 *
 * The store is the enforcement point: every status write — generic patch or
 * CAS — may only persist a census-normal forward edge, or an exceptional edge
 * whose sanctioned authority the caller declared. The check rides the UPDATE's
 * own WHERE clause (atomic, no read-then-write).
 *
 * Negative-control pairing: the sibling census suite asserts production writers
 * stay inside the table; these tests assert the table is enforced at all.
 */
import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeStateManager } from '../../runtime-state-manager.js';
import { PDRuntimeError } from '../../../error-categories.js';
import { isStatusTransitionLegal } from '../task-status-transitions.js';

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'pd-guard-'));
  mkdirSync(join(root, '.pd'), { recursive: true });
  return root;
}

async function seedIn(manager: RuntimeStateManager, taskId: string, status: 'pending' | 'leased' | 'succeeded' | 'retry_wait' | 'failed' | 'needs_human_review'): Promise<void> {
  // Fixture seeding at creation time is not a transition — the guard governs
  // UPDATES of existing rows, not initial states.
  await manager.createTask({
    taskId,
    taskKind: 'dreamer',
    inputRef: 'guard-input',
    status,
    attemptCount: 0,
    maxAttempts: 3,
  });
}

describe('sqlite task store — transition guard', () => {
  let workspaceDir: string | null = null;
  let manager: RuntimeStateManager | null = null;

  async function fixture(): Promise<RuntimeStateManager> {
    workspaceDir = makeWorkspace();
    manager = new RuntimeStateManager({ workspaceDir });
    await manager.initialize();
    return manager;
  }

  afterEach(async () => {
    if (manager) await manager.close();
    if (workspaceDir) rmSync(workspaceDir, { recursive: true, force: true });
    manager = null;
    workspaceDir = null;
  });

  function expectIllegal(error: unknown, from: string, to: string): void {
    expect(error).toBeInstanceOf(PDRuntimeError);
    const e = error as PDRuntimeError;
    expect(e.category).toBe('input_invalid');
    expect(e.message).toContain(`${from} → ${to}`);
  }

  // ── Normal forward edges need no authority ──

  it('normal edge leased → succeeded passes a plain patch', async () => {
    const m = await fixture();
    await seedIn(m, 't1', 'leased');
    const updated = await m.updateTask('t1', { status: 'succeeded' });
    expect(updated.status).toBe('succeeded');
  });

  it('retry_wait → leased is a normal table edge, but plain patches can never perform it — lease acquisition must mint a generation (DB trigger)', async () => {
    // The census correction (OD-3): retry_wait → leased IS in the normal
    // table — acquireLease performs it directly after backoff. Assert the
    // guard's own predicate admits the edge…
    expect(isStatusTransitionLegal('retry_wait', 'leased')).toBe(true);
    // …while the orthogonal lease-generation trigger (pre-existing invariant)
    // makes every plain-patch write of `leased` fail regardless of the guard:
    // leasing is only ever legitimate through LeaseManager.acquireLease,
    // which mints a strictly-greater generation in the same statement.
    const m = await fixture();
    await seedIn(m, 't2', 'retry_wait');
    const error = await m.updateTask('t2', { status: 'leased' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('lease_generation');
  });

  it('same-status write is not a transition and always passes', async () => {
    const m = await fixture();
    await seedIn(m, 't3', 'succeeded');
    const updated = await m.updateTask('t3', { status: 'succeeded', lastError: null });
    expect(updated.status).toBe('succeeded');
  });

  it('patches without a status field are unaffected', async () => {
    const m = await fixture();
    await seedIn(m, 't4', 'failed');
    const updated = await m.updateTask('t4', { lastError: 'execution_failed' });
    expect(updated.lastError).toBe('execution_failed');
    expect(updated.status).toBe('failed');
  });

  // ── Illegal forward/backward jumps are refused atomically ──

  it('non-edge succeeded → failed is refused and the row is unchanged', async () => {
    const m = await fixture();
    await seedIn(m, 't5', 'succeeded');
    const error = await m.updateTask('t5', { status: 'failed' }).catch((e: unknown) => e);
    expectIllegal(error, 'succeeded', 'failed');
    expect((await m.getTask('t5'))?.status).toBe('succeeded');
  });

  it('non-edge pending → succeeded is refused', async () => {
    const m = await fixture();
    await seedIn(m, 't6', 'pending');
    const error = await m.updateTask('t6', { status: 'succeeded' }).catch((e: unknown) => e);
    expectIllegal(error, 'pending', 'succeeded');
  });

  it('non-edge needs_human_review → leased is refused', async () => {
    const m = await fixture();
    await seedIn(m, 't7', 'needs_human_review');
    const error = await m.updateTask('t7', { status: 'leased' }).catch((e: unknown) => e);
    expectIllegal(error, 'needs_human_review', 'leased');
  });

  // ── Exceptional edges require their sanctioned authority ──

  it('failed → pending without authority is refused (the OD-1 census edge)', async () => {
    const m = await fixture();
    await seedIn(m, 't8', 'failed');
    const error = await m.updateTask('t8', { status: 'pending' }).catch((e: unknown) => e);
    expectIllegal(error, 'failed', 'pending');
    expect((await m.getTask('t8'))?.status).toBe('failed');
  });

  it('failed → pending with the WRONG authority is refused', async () => {
    const m = await fixture();
    await seedIn(m, 't9', 'failed');
    const error = await m.updateTask('t9', { status: 'pending' }, { transitionAuthority: 'owner_attention_park' }).catch((e: unknown) => e);
    expectIllegal(error, 'failed', 'pending');
  });

  it('failed → pending with failed_task_recovery authority passes', async () => {
    const m = await fixture();
    await seedIn(m, 't10', 'failed');
    const updated = await m.updateTask('t10', { status: 'pending', attemptCount: 0 }, { transitionAuthority: 'failed_task_recovery' });
    expect(updated.status).toBe('pending');
  });

  it('succeeded → pending with revision_reopen authority passes; without it is refused', async () => {
    const m = await fixture();
    await seedIn(m, 't11', 'succeeded');
    const error = await m.updateTask('t11', { status: 'pending' }).catch((e: unknown) => e);
    expectIllegal(error, 'succeeded', 'pending');
    const updated = await m.updateTask('t11', { status: 'pending' }, { transitionAuthority: 'revision_reopen' });
    expect(updated.status).toBe('pending');
  });

  it('succeeded → pending with integrity_remediation authority passes; wrong authority is refused', async () => {
    const m = await fixture();
    await seedIn(m, 't12r', 'succeeded');
    const wrong = await m.updateTask('t12r', { status: 'pending' }, { transitionAuthority: 'owner_retry' }).catch((e: unknown) => e);
    expectIllegal(wrong, 'succeeded', 'pending');
    const updated = await m.updateTask('t12r', { status: 'pending' }, { transitionAuthority: 'integrity_remediation' });
    expect(updated.status).toBe('pending');
  });

  it('integrity_remediation authority is confined: failed → pending is NOT in its set', async () => {
    const m = await fixture();
    await seedIn(m, 't12s', 'failed');
    const error = await m.updateTask('t12s', { status: 'pending' }, { transitionAuthority: 'integrity_remediation' }).catch((e: unknown) => e);
    expectIllegal(error, 'failed', 'pending');
  });

  it('needs_human_review → pending with owner_retry authority passes', async () => {
    const m = await fixture();
    await seedIn(m, 't12', 'needs_human_review');
    const updated = await m.updateTask('t12', { status: 'pending' }, { transitionAuthority: 'owner_retry' });
    expect(updated.status).toBe('pending');
  });

  it('authority never widens normal edges into non-edges: succeeded → leased is refused even with authority', async () => {
    const m = await fixture();
    await seedIn(m, 't13', 'succeeded');
    const error = await m.updateTask('t13', { status: 'leased' }, { transitionAuthority: 'revision_reopen' }).catch((e: unknown) => e);
    expectIllegal(error, 'succeeded', 'leased');
  });

  // ── CAS variant: edge validated against the pinned expectedStatus ──

  it('CAS write with illegal edge fails even when the preconditions match', async () => {
    const m = await fixture();
    await seedIn(m, 't14', 'failed');
    const task = await m.getTask('t14');
    const error = await m.updateTaskIfDiagnosticJsonUnchanged(
      't14',
      task?.diagnosticJson ?? null,
      { status: 'pending' },
      { expectedStatus: 'failed' },
    ).catch((e: unknown) => e);
    expectIllegal(error, 'failed', 'pending');
  });

  it('CAS write with sanctioned edge and correct authority passes', async () => {
    const m = await fixture();
    await seedIn(m, 't15', 'failed');
    const task = await m.getTask('t15');
    const updated = await m.updateTaskIfDiagnosticJsonUnchanged(
      't15',
      task?.diagnosticJson ?? null,
      { status: 'pending', attemptCount: 0 },
      { expectedStatus: 'failed', transitionAuthority: 'failed_task_recovery' },
    );
    expect(updated?.status).toBe('pending');
  });

  it('task-not-found still reports storage_unavailable, not a transition refusal', async () => {
    const m = await fixture();
    const error = await m.updateTask('missing', { status: 'leased' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PDRuntimeError);
    expect((error as PDRuntimeError).category).toBe('storage_unavailable');
  });
});
