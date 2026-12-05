/** OpenClaw compatibility facade for canonical PD config and observer readiness. */
export {
  getPdConfigPath,
  loadFeatureFlagFromConfig,
  loadPdConfigForPlugin,
  PD_CONFIG_DIR,
  PD_CONFIG_FILENAME,
} from '@principles/host-runtime';
export type {
  PluginConfigLoadResult,
  ObserverConfigResult,
  ObserverReadiness,
} from '@principles/host-runtime';

import { resolveObserverConfig as resolveSharedObserverConfig, type CorrectionObserverLogger } from '@principles/host-runtime';

// Retain the old internal signature; the shared loader never used the logger.
export function resolveObserverConfig(
  ...[workspaceDir, flagId, agentName]: [...Parameters<typeof resolveSharedObserverConfig>, logger?: CorrectionObserverLogger]
) {
  return resolveSharedObserverConfig(workspaceDir, flagId, agentName);
}
