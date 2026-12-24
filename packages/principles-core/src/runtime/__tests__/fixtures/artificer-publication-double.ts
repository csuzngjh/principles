import { vi } from 'vitest';
import type { PIArtifactStore } from '../../internalization/pi-artifact.js';
import type { RuntimeStateManager } from '../../store/runtime-state-manager.js';

/** Adapt in-memory Artificer tests to the combined production persistence call. */
export function installArtificerPublicationDouble(
  manager: RuntimeStateManager,
  store: PIArtifactStore,
): void {
  manager.commitPIArtifactAndFinalize = vi.fn(async ({ fence, runId, resultRef, artifact }) => {
    const savedArtifact = await store.upsertArtifact(artifact);
    await manager.markTaskSucceeded(fence.taskId, resultRef, fence, runId);
    const task = await manager.getTask(fence.taskId);
    if (!task) throw new Error('Missing Artificer task in test store');
    return { artifact: savedArtifact, task, resultRef };
  });
}
