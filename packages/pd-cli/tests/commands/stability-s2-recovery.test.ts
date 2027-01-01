import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RuntimeStateManager } from '@principles/core/runtime';
import { handleRuntimeRecoveryFailedTasks } from '../../src/commands/runtime-recovery-failed-tasks.js';

describe('S2 batch recovery through real SQLite CLI consumer', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('groups before checking child budget, accounts actual members and preserves successful stage', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-s2-batch-'));
    dirs.push(workspace);
    const manager = new RuntimeStateManager({ workspaceDir: workspace });
    await manager.initialize();
    try {
      await manager.createTask({ taskId: 'parent', taskKind: 'diagnostician', status: 'failed', attemptCount: 1, maxAttempts: 3 });
      await manager.createTask({ taskId: 'diag_rootcause-parent', taskKind: 'diag_rootcause', inputRef: 'parent', status: 'succeeded', attemptCount: 1, maxAttempts: 3, resultRef: 'artifact-root' });
      await manager.createTask({ taskId: 'diag_router-parent', taskKind: 'diag_router', inputRef: 'parent', status: 'failed', attemptCount: 3, maxAttempts: 3 });
      const before = await manager.listTasks();
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await handleRuntimeRecoveryFailedTasks({ workspace, json: true, dryRun: true });
      const preview = JSON.parse(String(spy.mock.calls.at(-1)?.[0]));
      expect(preview).toMatchObject({ recoveredCount: 0, skippedCount: 2 });
      expect(await manager.listTasks()).toEqual(before);
      await handleRuntimeRecoveryFailedTasks({ workspace, json: true, confirm: true });
      expect(await manager.listTasks()).toEqual(before);
      await handleRuntimeRecoveryFailedTasks({ workspace, json: true, confirm: true, force: true });
      const confirmed = JSON.parse(String(spy.mock.calls.at(-1)?.[0]));
      expect(confirmed.recoveredCount).toBe(2);
      expect(confirmed.recoveredTaskIds.sort()).toEqual(['diag_router-parent', 'parent']);
      expect(confirmed.tasks.find((row: { taskId: string }) => row.taskId === 'parent').forceApplied).toBe(false);
      expect(confirmed.tasks.find((row: { taskId: string }) => row.taskId === 'diag_router-parent').forceApplied).toBe(true);
      expect(await manager.getTask('parent')).toMatchObject({ status: 'pending', attemptCount: 0, maxAttempts: 3 });
      expect(await manager.getTask('diag_router-parent')).toMatchObject({ status: 'pending', attemptCount: 0, maxAttempts: 6 });
      expect(await manager.getTask('diag_rootcause-parent')).toMatchObject({ status: 'succeeded', resultRef: 'artifact-root' });
    } finally {
      await manager.close();
    }
  });
});
