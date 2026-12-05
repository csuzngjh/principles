import {
  updateSignalHealth as updateSharedSignalHealth,
  type SignalHealthState,
} from '@principles/host-runtime';
import { SystemLogger } from './system-logger.js';

export { readSignalHealth } from '@principles/host-runtime';
export type { SignalHealthState } from '@principles/host-runtime';

export function reportSignalHealthWriteError(workspaceDir: string, err: unknown): void {
  SystemLogger.log(workspaceDir, 'SIGNAL_HEALTH_WRITE_FAIL', String(err));
}

export function updateSignalHealth(stateDir: string, mutate: (state: SignalHealthState) => void): void {
  updateSharedSignalHealth(stateDir, mutate, reportSignalHealthWriteError);
}
