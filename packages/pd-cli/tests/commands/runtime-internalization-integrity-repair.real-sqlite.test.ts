import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RuntimeStateManager } from '@principles/core/runtime';
import { handleRuntimeInternalizationIntegrityRepair } from '../../src/commands/runtime-internalization-integrity-repair.js';

describe('integrity-repair CLI / actual acquisition binding', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports an unverified historical running row on dry run and leaves it untouched on confirm', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-integrity-cli-'));
    const mgr = new RuntimeStateManager({ workspaceDir: workspace });
    try {
      await mgr.initialize();
      const taskId = 'diagnosis-cli';
      await mgr.createTask({ taskId, taskKind: 'diagnostician', status: 'pending', attemptCount: 0, maxAttempts: 3 });
      const lease = await mgr.acquireLeaseDetailed({ taskId, owner: 'worker', runtimeKind: 'pi-ai' });
      await mgr.markTaskSucceeded(taskId, 'result://current', { taskId, owner: 'worker', leaseGeneration: lease.leaseGeneration }, lease.runId);
      await mgr.runStore.createRun({
        runId: 'unbound-historical', taskId, runtimeKind: 'pi-ai', executionStatus: 'running',
        startedAt: '2025-01-01T00:00:00.000Z', attemptNumber: 0,
      });
      const output = vi.spyOn(console, 'log').mockImplementation(() => {});
      const persisted = await mgr.getRun('unbound-historical');
      for (const confirm of [false, true]) {
        output.mockClear();
        await handleRuntimeInternalizationIntegrityRepair({ workspace, json: true, confirm, dryRun: !confirm });
        expect(output).toHaveBeenCalledTimes(1);
        const report = JSON.parse(String(output.mock.calls[0]?.[0]));
        expect(report).toMatchObject({
          mode: confirm ? 'confirm' : 'dry_run', repairedCount: 0,
          actions: [expect.objectContaining({ targetId: 'unbound-historical', type: 'running_run_unverified', action: 'refuse_repair' })],
        });
        expect(await mgr.getRun('unbound-historical')).toEqual(persisted);
        expect(await mgr.getRun(lease.runId)).toMatchObject({ executionStatus: 'succeeded' });
        expect(await mgr.getTask(taskId)).toMatchObject({ status: 'succeeded', resultRef: 'result://current' });
      }
    } finally {
      await mgr.close();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
