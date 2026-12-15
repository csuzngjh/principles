import path from 'node:path';
import { HOST_ENV_OVERRIDE_KEYS } from '../dev/aa-controlled-admission/lib/env-isolation.mjs';

/**
 * Canonical host/workspace environment overrides stripped by the vitest
 * user-home sandbox.
 *
 * The OpenClaw/PD/Node-runtime portion reuses the controlled-admission host
 * environment inventory instead of maintaining a second approximation of it:
 * `NODE_OPTIONS`/`NODE_PATH` are deliberately included because either one can
 * inject or resolve code outside the sandbox in every child process. Installer
 * tests additionally strip Codex/WorkBuddy/XDG authorities that the AA
 * experiment inventory does not own.
 *
 * Tests that exercise one of these knobs must set it explicitly AFTER the
 * sandbox setup (or after pinInstallerSandboxTo) so the value is part of the
 * fixture contract rather than ambient machine state.
 */
export const SANDBOX_HOST_ENV_OVERRIDE_KEYS = Object.freeze([...new Set([
  ...HOST_ENV_OVERRIDE_KEYS,

  // PD installer/service pointers outside the AA inventory.
  'PD_MCP_LOG_DIR',
  'PD_MCP_WORKSPACE_DIR',
  'PD_SERVICE_PD_HOME',
  'PD_INSTALL_PLUGIN_DIR',

  // Other host config roots.
  'CODEX_HOME',
  'WORKBUDDY_CONFIG_DIR',
  'CODEBUDDY_CONFIG_DIR',

  // XDG config/data/state default to the sandboxed HOME once removed.
  // XDG_CACHE_HOME is NOT here: it is pinned explicitly because OpenClaw's
  // Windows cache path otherwise falls back to the real LOCALAPPDATA tree.
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
])]);

/** Environment keys that must point inside the sandbox rather than be absent. */
export const SANDBOX_PINNED_ENV_KEYS = Object.freeze([
  'XDG_CACHE_HOME',
]);

/** Values for pinned sandbox environment keys, derived from one sandbox home. */
export function sandboxPinnedEnvValues(sandboxHome) {
  return {
    XDG_CACHE_HOME: path.join(sandboxHome, '.cache'),
  };
}
