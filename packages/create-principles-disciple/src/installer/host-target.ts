import { getPluginExtDir, getInstalledPluginDir } from '../mvp-config.js';
import { type HostSelection } from '../installers/index.js';

// Shared components use ~/.pd/runtime. The plugin package is host-neutral for
// Codex-only installs; OpenClaw/all still receive their adapter copy under
// ~/.openclaw/extensions for host discovery.
// Library-level legacy default for helpers called OUTSIDE an install run
// (tests, diagnostics, backup helpers). install() overwrites it from the
// operator's explicit host selection before any deployment step — the CLI
// itself never defaults to OpenClaw anymore (PRI-1278 Phase 5).
export let activeHostTarget: HostSelection = 'openclaw';

export function setActiveHostTarget(host: HostSelection): void {
  activeHostTarget = host;
}

export function installsOpenClaw(host: HostSelection): boolean {
  return host === 'openclaw' || host === 'all';
}

export function installsWorkbuddy(host: HostSelection): boolean {
  return host === 'workbuddy' || host === 'all';
}

export function pluginInstallDirs(): string[] {
  return installsOpenClaw(activeHostTarget)
    ? [getInstalledPluginDir(), getPluginExtDir()]
    : [getInstalledPluginDir()];
}
