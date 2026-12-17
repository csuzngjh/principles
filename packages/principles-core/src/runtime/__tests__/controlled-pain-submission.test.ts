import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PainToPrincipleService } from '../pain-to-principle-service.js';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { persistPendingPainSignal } from '../pain-signal-bridge.js';

let workspace: string;
let manager: RuntimeStateManager;
const auth = () => true;
const reason = 'Synthetic owner report: verification was skipped.';
const op = () => PainToPrincipleService.prepareLocalCliPain(workspace, reason, 80)!;
const receive = (operation: unknown, isAuthorized = auth, fence: () => (() => void) | null = () => vi.fn()) =>
  PainToPrincipleService.acceptLocalCliPain({ workspaceDir: workspace, operation, isAuthorized, acquireCommitFence: fence });
const tasks = () => manager.listTasks({ taskKind: 'diagnostician' });

beforeEach(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-local-pain-acceptance-'));
  manager = new RuntimeStateManager({ workspaceDir: workspace });
  await manager.initialize();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await manager.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('controlled local CLI receiver — real SQLite', () => {
  it('commits one existing-format root and reopens its exact receipt through 100 retries', async () => {
    const prepared = op();
    const first = await receive(prepared);
    expect(first).toMatchObject({ status: 'accepted', taskStatus: 'pending' });
    if (first.status !== 'accepted') throw new Error('first operation must commit');
    const root = (await tasks())[0]!;
    const row = JSON.parse(root.diagnosticJson!);
    expect(root).toMatchObject({ taskId: first.taskId, inputRef: first.painId, status: 'pending' });
    expect(row).toMatchObject({
      sourcePainId: first.painId, source: 'manual', reasonSummary: prepared.reason,
      sessionIdHint: null, evidence: [],
      painIngress: { correlation: { status: 'unbound', reason: 'external_cli' } },
      localCliReceipt: { version: prepared.version, scope: prepared.scope },
    });
    expect(JSON.stringify(row.localCliReceipt)).not.toContain(prepared.operationKey);
    expect(JSON.stringify(row.localCliReceipt)).not.toContain(prepared.reason);
    expect(row.hostKind).toBeUndefined();
    expect(row.correctionEvidence).toBeUndefined();
    for (let i = 0; i < 100; i++) {
      expect(await receive(JSON.parse(JSON.stringify(prepared)))).toEqual({ ...first, status: 'already_accepted' });
    }
    expect(await tasks()).toEqual([root]);
    expect(manager.connection.getDb().prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 });
  }, 20000);

  it('racing receives converge on the unique root and never rewrite it', async () => {
    const prepared = op();
    const committed = await Promise.all(Array.from({ length: 12 }, () => receive(prepared)));
    expect(committed.filter((x) => x.status === 'accepted')).toHaveLength(1);
    expect(committed.filter((x) => x.status === 'already_accepted')).toHaveLength(11);
    expect(await tasks()).toHaveLength(1);
  });

  it('does not fold a second intentional same-text submission or accept altered content on the prior key', async () => {
    const prepared = op();
    expect(await receive(prepared)).toMatchObject({ status: 'accepted' });
    const before = (await tasks())[0];
    expect(await receive({ ...prepared, reason: 'An unrelated altered report.' })).toEqual({ status: 'refused', reason: 'operation_conflict' });
    expect(await receive({ ...prepared, score: 70 })).toEqual({ status: 'refused', reason: 'operation_conflict' });
    expect(await tasks()).toEqual([before]);
    const second = op();
    expect(second.operationKey).not.toBe(prepared.operationKey);
    expect(await receive(second)).toMatchObject({ status: 'accepted' });
    expect(await tasks()).toHaveLength(2);
  });

  it('rolls back the whole first receipt on revocation during its transaction', async () => {
    const prepared = op();
    let permitted = true;
    const originalCreateTask = RuntimeStateManager.prototype.createTask;
    vi.spyOn(RuntimeStateManager.prototype, 'createTask').mockImplementationOnce(async function (
      this: RuntimeStateManager, requested,
    ) {
      const created = await originalCreateTask.call(this, requested);
      permitted = false;
      return created;
    });
    expect(await receive(prepared, () => permitted)).toEqual({ status: 'refused', reason: 'not_authorized' });
    expect(await tasks()).toEqual([]);
    expect(await receive(prepared)).toMatchObject({ status: 'accepted' });
  });

  it('returns unknown for an ambiguous post-commit failure, then resolves only the exact original', async () => {
    const prepared = op();
    const transact = RuntimeStateManager.prototype.withWriteTransaction;
    vi.spyOn(RuntimeStateManager.prototype, 'withWriteTransaction').mockImplementationOnce(async function (
      this: RuntimeStateManager, action,
    ) {
      await transact.call(this, action);
      throw new Error('synthetic lost acknowledgement after the real COMMIT');
    });
    expect(await receive(prepared)).toEqual({ status: 'submit_unconfirmed' });
    const committed = (await tasks())[0]!;
    expect(await receive(prepared)).toMatchObject({ status: 'already_accepted', taskId: committed.taskId });
    expect(await tasks()).toEqual([committed]);
  });

  it('does not probe a previously accepted result when current authority is denied', async () => {
    const prepared = op();
    expect(await receive(prepared)).toMatchObject({ status: 'accepted' });
    const original = (await tasks())[0]!;
    const get = vi.spyOn(RuntimeStateManager.prototype, 'getTask');
    expect(await receive(prepared, () => false)).toEqual({ status: 'refused', reason: 'not_authorized' });
    expect(get).not.toHaveBeenCalled();
    expect(await tasks()).toEqual([original]);
  });

  it('does not reveal or recreate an invalid or erased receipt shape', async () => {
    const prepared = op();
    const accepted = await receive(prepared);
    expect(accepted.status).toBe('accepted');
    const first = (await tasks())[0]!;
    const facts = JSON.parse(first.diagnosticJson!);
    await manager.updateTask(first.taskId, { diagnosticJson: JSON.stringify({ ...facts, sourceRevocation: { test: true } }) });
    const redacted = (await tasks())[0]!;
    expect(await receive(prepared)).toEqual({ status: 'refused', reason: 'not_authorized' });
    expect(await tasks()).toEqual([redacted]);
    const { localCliReceipt: _discard, ...legacy } = facts;
    await manager.updateTask(first.taskId, { diagnosticJson: JSON.stringify(legacy) });
    const incompatible = (await tasks())[0]!;
    expect(await receive(prepared)).toEqual({ status: 'refused', reason: 'operation_conflict' });
    expect(await tasks()).toEqual([incompatible]);
  });

  it('rejects a foreign scope, a stale key and additional modeled host or Owner inputs without any task', async () => {
    const prepared = op();
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-foreign-pain-acceptance-'));
    try {
      const foreign = PainToPrincipleService.prepareLocalCliPain(elsewhere, reason, 80)!;
      expect(await receive(foreign)).toEqual({ status: 'refused', reason: 'workspace_mismatch' });
      const stale = { ...prepared, operationKey: (Date.now() - 25 * 60 * 60 * 1000) + prepared.operationKey.slice(13) };
      expect(await receive(stale)).toEqual({ status: 'refused', reason: 'operation_expired' });
      expect(await receive({ ...prepared, targetTurnId: 'fake', approval: 'Owner' })).toEqual({ status: 'refused', reason: 'invalid_operation' });
      expect(await tasks()).toEqual([]);
    } finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
  });

  it('does not admit without a live commit fence and keeps that fence through the actual SQLite transaction', async () => {
    const prepared = op();
    expect(await receive(prepared, auth, () => null)).toEqual({ status: 'refused', reason: 'not_authorized' });
    expect(await tasks()).toEqual([]);
    const actual = RuntimeStateManager.prototype.withWriteTransaction;
    const fence = { held: false, acquired: 0, released: 0 };
    vi.spyOn(RuntimeStateManager.prototype, 'withWriteTransaction').mockImplementationOnce(async function (
      this: RuntimeStateManager, body,
    ) {
      const result = await actual.call(this, async () => {
        expect(fence.held).toBe(false);
        const value = await body();
        expect(fence.held).toBe(true);
        return value;
      });
      // The real SQLite COMMIT has returned; release belongs outside this boundary.
      expect(fence.held).toBe(true);
      return result;
    });
    expect(await receive(prepared, auth, () => {
      fence.held = true;
      fence.acquired++;
      return () => { fence.held = false; fence.released++; };
    })).toMatchObject({ status: 'accepted' });
    expect(fence).toEqual({ held: false, acquired: 1, released: 1 });
    expect(await tasks()).toHaveLength(1);
  });

  it('keeps the existing unkeyed bridge creation path free of the new receipt block', async () => {
    await persistPendingPainSignal(manager, {
      painId: 'manual_legacy_untouched', painType: 'user_frustration', source: 'manual', reason, score: 80,
    }, workspace);
    const legacy = (await tasks())[0]!;
    expect(legacy.inputRef).toBe('manual_legacy_untouched');
    expect(JSON.parse(legacy.diagnosticJson!)).not.toHaveProperty('localCliReceipt');
  });
});
