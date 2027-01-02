import type { KeywordOptimizationPorts } from '@principles/host-runtime';
import { SystemLogger } from '../core/system-logger.js';

export type { CorrectionObserverPayload, TrajectoryHistoryEntry } from '@principles/host-runtime';

// The host supplies its log only. The shared observer owns its read-only
// evidence reader, consent generation and connection lifecycle on all hosts.
export function openClawKeywordOptimizationPorts(workspaceDir: string): KeywordOptimizationPorts {
  return { audit: detail => SystemLogger.log(workspaceDir, 'KEYWORD_LEARNING', detail) };
}
