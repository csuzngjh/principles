import type { KeywordOptimizationPorts } from '@principles/host-runtime';
import { SystemLogger } from '../core/system-logger.js';
import { TrajectoryRegistry } from '../core/trajectory.js';

export type { CorrectionObserverPayload, TrajectoryHistoryEntry } from '@principles/host-runtime';

export function openClawKeywordOptimizationPorts(workspaceDir: string): KeywordOptimizationPorts {
  return {
    audit: (detail) => SystemLogger.log(workspaceDir, 'KEYWORD_LEARNING', detail),
    openTrajectory: () => {
      const db = TrajectoryRegistry.get(workspaceDir, { bootstrapIfMissing: false });
      // Lend the read operations, not ownership of the registry connection.
      return {
        listRecentSessions: (options) => db.listRecentSessions(options),
        listUserTurnsForSession: (sessionId) => db.listUserTurnsForSession(sessionId),
      };
    },
  };
}
