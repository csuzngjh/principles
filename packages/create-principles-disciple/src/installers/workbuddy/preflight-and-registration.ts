import { existsSync, mkdirSync, readFileSync, rmSync, cpSync, writeFileSync, openSync, closeSync } from 'node:fs';
import * as path from 'node:path';
import { getInstallLayoutPaths, getMcpServerEntry, getWorkbuddyWorkspaceDir } from '@principles/install-layout';
import type { HostDetectResult } from '@principles/core/host';
import { getHomeDir } from '../../mvp-config.js';
import {
  WORKBUDDY_MARKETPLACE_NAME,
  WORKBUDDY_PLUGIN_NAME,
  resolveWorkbuddyPaths,
  writeFileAtomicSync,
} from './paths-and-json.js';

// ─── Detect details ─────────────────────────────────────────────────────────

export interface WorkbuddyDetectDetails extends HostDetectResult {
  /** WorkBuddy host discovered (config dir exists). */
  hostFound: boolean;
  /** Engine CLI binary located. */
  engineFound: boolean;
  /** Resolved engine path when found. */
  enginePath?: string;
  /** installed_plugins.json v2 carries our registration. */
  registered: boolean;
  /** settings.json enabledPlugins[key] === true. */
  pluginEnabled: boolean;
  /** Explicit host.workbuddy override in the governance config (null = default OFF). */
  flagOverride: boolean | null;
  /** ~/.pd/runtime/workbuddy-adapter present (package.json + dist). */
  runtimeReachable: boolean;
  /** Governance workspace dir created (OD-07 initialized). */
  governanceInitialized: boolean;
  /** settings.json exists AND parsed (false also when unparsable — install fails loud there). */
  settingsExisted: boolean;
}

// ─── WorkBuddyHostInstaller ─────────────────────────────────────────────────

export interface WorkbuddyEarlyPreflightDeps {
  homeDir?: () => string;
  /** Exclusive-open probe; returns the errno string when the file is held. */
  probeHostFileLock?: (filePath: string) => string | undefined;
}

export type WorkbuddyEarlyPreflight = { ok: true } | { ok: false; reason: string; nextAction: string };

/**
 * Default lock probe: a read-WRITE open of the host JSON file.
 *
 * Why `r+` and not `r`: a plain read open succeeds whenever the holder shared
 * FILE_SHARE_READ — the common case for a running editor-host — while the
 * commit-stage `rename` still fails. A write-intent open narrows that gap by
 * requiring write access on the shared handle.
 *
 * Known limit (documented, not guessed): the final `rename` to this path needs
 * DELETE sharing, which Node exposes no flag for, so a host that grants
 * read+write but not delete is NOT detectable here. That residual case is
 * covered by atomicReplaceTextFile's rename retry rather than by this probe.
 *
 * EPERM/EBUSY (sharing violation while WorkBuddy runs) and EACCES are lock
 * signals; anything else (incl. ENOENT) is not a lock verdict.
 */
function defaultProbeHostFileLock(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r+');
    closeSync(fd);
    fd = undefined;
    return undefined;
  } catch (error: unknown) {
    const code = (error as { code?: unknown })?.code;
    if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') return String(code);
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/**
 * PRI-1062: hard preflights the main installer runs BEFORE any side effect.
 *
 * Call-site contract (enforced in installer.ts): this must run before the
 * gateway pre-flight, because that block may STOP a running OpenClaw gateway.
 * A refusal from here returns immediately and would otherwise leave the
 * Owner's gateway down, since the restart is only honoured at the end of the
 * install flow.
 *
 * A RUNNING WorkBuddy holds settings.json with exclusive sharing — the
 * commit-stage atomic rename fails with EPERM after minutes of npm work and
 * the whole install rolls back. Check the host file locks before deployment.
 * PD installs and registers Node command hooks; the host owns their shell.
 * A bare bash probe cannot verify that shell and may start WSL on Windows.
 */
export function runWorkbuddyEarlyPreflight(deps: WorkbuddyEarlyPreflightDeps = {}): WorkbuddyEarlyPreflight {
  const paths = resolveWorkbuddyPaths((deps.homeDir ?? getHomeDir)());
  const probe = deps.probeHostFileLock ?? defaultProbeHostFileLock;
  const hostFiles: readonly (readonly [label: string, filePath: string])[] = [
    ['settings.json', paths.settingsPath],
    ['installed_plugins.json', paths.registryPath],
  ];
  for (const [label, filePath] of hostFiles) {
    if (!existsSync(filePath)) continue;
    const code = probe(filePath);
    if (code !== undefined) {
      return {
        ok: false,
        reason: `workbuddy_host_file_locked: ${label} is held with an exclusive handle (${code}) — WorkBuddy appears to be running. The registration commit would fail after minutes of work and roll the install back.`,
        nextAction: 'Fully exit WorkBuddy (tray icon → Quit, then confirm in Task Manager that no WorkBuddy process remains) and re-run the installer. This check ran before any installation work, so nothing needs recovering.',
      };
    }
  }
  return { ok: true };
}

/** Materialize the PD-owned marketplace dir (source never escapes its root). */
export function materializeMarketplace(marketplaceRoot: string, pluginDir: string): void {
  rmSync(marketplaceRoot, { recursive: true, force: true });
  const marketplaceManifestDir = path.join(marketplaceRoot, '.codebuddy-plugin');
  mkdirSync(marketplaceManifestDir, { recursive: true });
  const marketplaceManifest = {
    name: WORKBUDDY_MARKETPLACE_NAME,
    plugins: [{ name: WORKBUDDY_PLUGIN_NAME, source: `./${WORKBUDDY_PLUGIN_NAME}` }],
  };
  writeFileSync(path.join(marketplaceManifestDir, 'marketplace.json'), JSON.stringify(marketplaceManifest, null, 2) + '\n', 'utf-8');
  // Plugin skeleton copied INSIDE the marketplace root — the engine rejects
  // sources that escape it ("Path escapes marketplace root", frozen facts).
  cpSync(pluginDir, path.join(marketplaceRoot, WORKBUDDY_PLUGIN_NAME), { recursive: true });
}

/**
 * Gate 4 (PRI-1071): write the launcher binding into the marketplace payload
 * copy — the frozen governance workspace (getWorkbuddyWorkspaceDir SSoT) and
 * the canonical installed MCP server entry. Written only when the server
 * component exists (an older runtime without it stays honestly absent; the
 * launcher then fails closed with binding_missing — equally recoverable by
 * re-running the installer). A failure degrades to a structured note (G4-07:
 * MCP unavailability must not break the WorkBuddy host install).
 */
export function writeWorkbuddyMcpBinding(marketplaceRoot: string, homeDir: string): { ok: boolean; reason?: string } {
  try {
    const layout = getInstallLayoutPaths(homeDir);
    // Gate 4 P2: the launcher validates serverEntry against this recorded
    // runtime root + the Install Layout SSoT component dir, so the binding
    // cannot point the host at arbitrary JavaScript.
    const serverEntry = getMcpServerEntry(layout);
    if (!existsSync(serverEntry)) return { ok: false, reason: 'mcp_server_component_missing' };
    let mcpServerVersion = 'unknown';
    try {
      const manifest = JSON.parse(readFileSync(path.join(layout.mcpServerDir, 'package.json'), 'utf-8')) as { version?: unknown };
      if (typeof manifest.version === 'string') mcpServerVersion = manifest.version;
    } catch { /* version stays unknown (rc-3: never coerce) */ }
    const binding = {
      schemaVersion: 'pd.mcp-binding.v1',
      host: 'workbuddy',
      workspaceDir: getWorkbuddyWorkspaceDir(homeDir, process.env.WORKBUDDY_CONFIG_DIR),
      runtimeDir: layout.runtimeDir,
      serverEntry,
      versions: { mcpServer: mcpServerVersion },
      writtenAt: new Date().toISOString(),
    };
    writeFileAtomicSync(path.join(marketplaceRoot, WORKBUDDY_PLUGIN_NAME, 'mcp-binding.json'), JSON.stringify(binding, null, 2) + '\n');
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `write_failed:${error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120)}` };
  }
}
