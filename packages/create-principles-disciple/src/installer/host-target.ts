import { getPluginExtDir, getInstalledPluginDir } from '../mvp-config.js';
import { type HostSelection, type HostTarget } from '../installers/index.js';

// Shared components use ~/.pd/runtime. The plugin package is host-neutral for
// Codex-only installs; OpenClaw/all still receive their adapter copy under
// ~/.openclaw/extensions for host discovery.
// Library-level legacy default for helpers called OUTSIDE an install run
// (tests, diagnostics, backup helpers). install() overwrites it from the
// operator's explicit host selection before any deployment step — the CLI
// itself never defaults to OpenClaw anymore (PRI-1278 Phase 5).
export let activeHostTarget: HostSelection = 'openclaw';
let activeOpenClawPayload = true;

export function installsOpenClaw(host: HostSelection): boolean {
  return host === 'openclaw' || host === 'all';
}

export function setActiveHostTarget(host: HostSelection, refreshTargets: readonly HostTarget[] = []): void {
  activeHostTarget = host;
  activeOpenClawPayload = installsOpenClaw(host) || refreshTargets.includes('openclaw');
}

// Payload deployment covers already-installed OpenClaw without changing the
// requested host selection used for workspace/registration decisions.
export function deploysOpenClawPayload(): boolean {
  return activeOpenClawPayload;
}

export function installsWorkbuddy(host: HostSelection): boolean {
  return host === 'workbuddy' || host === 'all';
}

export function pluginInstallDirs(): string[] {
  return deploysOpenClawPayload()
    ? [getInstalledPluginDir(), getPluginExtDir()]
    : [getInstalledPluginDir()];
}
