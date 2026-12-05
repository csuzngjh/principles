import type { KeywordOptimizationPorts } from '@principles/host-runtime';
import { SystemLogger } from '../core/system-logger.js';
import { TrajectoryRegistry } from '../core/trajectory.js';

export type { CorrectionObserverPayload, TrajectoryHistoryEntry } from '@principles/host-runtime';

export function openClawKeywordOptimizationPorts(workspaceDir: string, isSourceAuthorized?: () => boolean): KeywordOptimizationPorts {
  return {
    audit: (detail) => SystemLogger.log(workspaceDir, 'KEYWORD_LEARNING', detail),
    openTrajectory: () => {
      const open = () => TrajectoryRegistry.get(workspaceDir, { bootstrapIfMissing: false });
      // Lend the read operations, not ownership of the registry connection.
      // Check again at each read, including on an already-created reader.
      return {
        ...(isSourceAuthorized ? { isSourceAuthorized } : {}),
        listRecentSessions: (options) => isSourceAuthorized?.() === false ? [] : open().listRecentSessions(options),
        listUserTurnsForSession: (sessionId) => isSourceAuthorized?.() === false ? [] : open().listUserTurnsForSession(sessionId),
      };
    },
  };
}
