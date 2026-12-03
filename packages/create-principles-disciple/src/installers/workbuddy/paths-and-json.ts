import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, cpSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import semver from 'semver';
import { getInstallLayoutPaths, getWorkbuddyWorkspaceDir } from '@principles/install-layout';
import { atomicReplaceTextFile, errnoCode } from '../../utils/config-file-io.js';

/** Plugin name inside the PD-owned marketplace (kebab-case per plugin.json contract). */
export const WORKBUDDY_PLUGIN_NAME = 'principles-disciple';
/** PD-owned local marketplace name. enabledPlugins keys use "plugin@marketplace". */
export const WORKBUDDY_MARKETPLACE_NAME = 'principles-disciple-market';
/** Registry/settings key: "principles-disciple@principles-disciple-market". */
export const WORKBUDDY_PLUGIN_KEY = `${WORKBUDDY_PLUGIN_NAME}@${WORKBUDDY_MARKETPLACE_NAME}`;
export const WORKBUDDY_REQUIRED_SKILLS = ['pd-cli-operator', 'pd-pain-signal', 'pd-review', 'pd-control'];

/**
 * Files the host needs to load this plugin. One list serves both the
 * "is the cached payload current?" comparison and the "did the staged copy
 * finish?" proof — two copies of this set would drift apart silently.
 */
export const WORKBUDDY_PAYLOAD_FILES = [
  path.join('.codebuddy-plugin', 'plugin.json'),
  path.join('hooks', 'hooks.json'),
  path.join('mcp', 'launcher.cjs'),
  path.join('scripts', 'wrapper.cjs'),
  path.join('scripts', 'pd-control.cjs'),
  ...WORKBUDDY_REQUIRED_SKILLS.map((skill) => path.join('skills', skill, 'SKILL.md')),
];

/** Engine CLI shipped with WorkBuddy Desktop (probe P01 frozen path). */
export const WORKBUDDY_ENGINE_RELATIVE = ['resources', 'app.asar.unpacked', 'cli', 'dist', 'codebuddy-lite-wb.mjs'];

/** Engine command success markers (frozen by probe P01 regexes). */
export const MARKETPLACE_ADD_OK = /added successfully|already/i;
export const PLUGIN_INSTALL_OK = /Successfully installed/i;
export const PLUGIN_UNINSTALL_OK = /Successfully uninstalled/i;

export const ENGINE_COMMAND_TIMEOUT_MS = 120_000;

/** `pd runtime init` for the governance workspace (schema + config + state.db). */
export const GOVERNANCE_INIT_TIMEOUT_MS = 180_000;

// ─── Type guards (rc-2: no `as` bypass) ─────────────────────────────────────
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Atomic replace for the binding file (same discipline as the OpenClaw plugin
 * writer and `$pd-control setup`): a reader must never observe a truncated
 * binding. No generic config subsystem — one helper next to its only use.
 */
export function writeFileAtomicSync(file: string, contents: string): void {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    writeFileSync(temp, contents, 'utf-8');
    renameSync(temp, file);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best-effort cleanup of our own temp file */
    }
    throw error;
  }
}

/**
 * Cache-binding comparison for the idempotent path. `writtenAt` is a
 * per-install timestamp, so comparing raw bytes would force a cache refresh
 * on every run; comparing the rest proves the launcher will read the same
 * workspace/entry/versions the marketplace copy declares. Absent on both
 * sides is a match (no MCP payload); absent on one side is drift.
 */
export function mcpBindingMatches(sourceDir: string, cacheDir: string): boolean {
  const bindingFile = 'mcp-binding.json';
  const read = (dir: string): Record<string, unknown> | null | undefined => {
    const file = path.join(dir, bindingFile);
    if (!existsSync(file)) return undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf-8'));
      if (!isRecord(parsed)) return null;
      const { writtenAt: _writtenAt, ...rest } = parsed;
      return rest;
    } catch {
      return null;
    }
  };
  const source = read(sourceDir);
  const cached = read(cacheDir);
  if (source === undefined && cached === undefined) return true;
  if (source === undefined || cached === undefined || source === null || cached === null) return false;
  return JSON.stringify(source) === JSON.stringify(cached);
}

/** Native v2 stores scope records as an array; old PD installs used one object. */
export function userInstalledPluginRecord(value: unknown): Record<string, unknown> | undefined {
  const records = Array.isArray(value) ? value : [value];
  return records.find((record): record is Record<string, unknown> =>
    isRecord(record) && record.scope === 'user' && record.projectPath === undefined);
}

export function isSafePluginVersion(version: unknown): version is string {
  return typeof version === 'string'
    && /^[0-9][0-9A-Za-z.+-]*$/.test(version)
    && semver.valid(version) !== null;
}

/** Deletion/writes may target only a strict child of our fixed cache root. */
export function workbuddyCacheVersionDir(cacheRoot: string, version: string): string | undefined {
  if (!isSafePluginVersion(version)) return undefined;
  const root = path.resolve(cacheRoot);
  const target = path.resolve(root, version);
  const relative = path.relative(root, target);
  if (relative.length === 0 || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
  return target;
}

/** Every scope record PD may have written for its key (native array or legacy object). */
export function installedPluginRecords(value: unknown): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : [value]).filter(isRecord);
}

/**
 * Proof that a *staged* cache payload is complete before it replaces the live
 * one. Returns the first missing/empty required file, or undefined when the
 * payload is loadable. Never trusts `cpSync` returning without throwing.
 */
export function missingWorkbuddyPayloadFile(root: string): string | undefined {
  for (const file of WORKBUDDY_PAYLOAD_FILES) {
    try {
      if (readFileSync(path.join(root, file)).length > 0) continue;
    } catch { /* unreachable payload — reported below, never guessed */ }
    return file;
  }
  return undefined;
}

export interface WorkbuddyCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface WorkbuddyCommandOptions {
  timeoutMs?: number;
  /**
   * Extra environment for the engine child (merged over process.env).
   * S2 (review 2026-10-13): the REAL engine resolves its config root from
   * CODEBUDDY_CONFIG_DIR first (Phase 0 P0 isolation recipe) — without an
   * explicit override it registers into ~/.codebuddy or a pre-existing
   * CodeBuddy root while the installer verifies the declared WorkBuddy root.
   */
  env?: Record<string, string>;
}

export interface WorkbuddyHostInstallerDeps {
  /** Home directory resolver (tests inject a temp dir; default: getHomeDir()). */
  homeDir?: () => string;
  /** Engine path resolver (default: env override + Program Files probe). */
  enginePath?: () => string | undefined;
  /**
   * pd-cli runtime entry resolver (default: the installed runtime pd-cli under
   * install-layout's pdCliDir). Its `runtime init` is the SHARED initializer
   * that creates the governance workspace's .pd/config.yaml (core defaults),
   * .pd/state.db and the canonical .state/trajectory.db schema — the same
   * entry the main installer runs for the generic workspace (review R1).
   */
  pdCliEntry?: () => string | undefined;
  /** Command runner (default: spawnSync). Tests inject a fake engine boundary. */
  runCommand?: (file: string, args: readonly string[], opts?: WorkbuddyCommandOptions) => WorkbuddyCommandResult;
  /**
   * Directory copier used ONLY for the install transaction's pre-upgrade cache
   * backup (default: fs.cpSync). Same seam class as runCommand: tests inject a
   * real copy-boundary failure; the safety proof is the real file state.
   */
  backupCopyDir?: typeof cpSync;
  /** Atomic config writer seam for deterministic rollback fault injection. */
  atomicReplaceConfig?: typeof atomicReplaceTextFile;
  /** Synchronous non-cooperating host-write seam for concurrency regression tests. */
  beforeCompensation?: () => void;
  /**
   * Rollback filesystem seams (production: node:fs). Same seam class as
   * backupCopyDir/runCommand: tests replace the REAL copy/rename boundary to
   * inject staging/swap failures; safety is proven by real file assertions.
   */
  cacheRollbackOps?: {
    copyDir: typeof cpSync;
    rename: typeof renameSync;
  };
}

/** All WorkBuddy paths PD may touch, derived from install-layout (never hand-joined ad hoc). */
export interface WorkbuddyPaths {
  homeDir: string;
  /** Host config dir (engine honors WORKBUDDY_CONFIG_DIR when set). */
  configDir: string;
  settingsPath: string;
  registryPath: string;
  /** <config>/plugins/cache/<marketplace>/<plugin> — our versioned cache subtree root. */
  cachePluginRoot: string;
  /** PD-owned marketplace root: ~/.pd/workbuddy-marketplace. */
  marketplaceRoot: string;
  /** ~/.workbuddy/pd-workspace (OD-07 governance workspace). */
  governanceDir: string;
  /** ~/.pd/runtime/workbuddy-adapter (frozen install-layout path). */
  runtimeAdapterDir: string;
  /** ~/.pd/install.json. */
  installManifestPath: string;
}

export function resolveWorkbuddyPaths(homeDir: string): WorkbuddyPaths {
  const layout = getInstallLayoutPaths(homeDir);
  // The governance workspace and host config root are derived together so
  // an explicit WORKBUDDY_CONFIG_DIR cannot split PD's database from the host
  // registration it is installed beside. The host-owned tree remains in place.
  //
  // HOST BOUNDARY (review P3, probe P0 fact): this installer targets the
  // WorkBuddy DESKTOP host, whose registration root is ~/.workbuddy (real
  // desktop plugins observed there). The standalone CLI engine's user-scope
  // root is ~/.codebuddy (CODEBUDDY_CONFIG_DIR); a CLI-only user's engine
  // will not read a registration written here. WORKBUDDY_CONFIG_DIR remains
  // the isolation override (Phase 0 lab discipline).
  const governanceDir = getWorkbuddyWorkspaceDir(homeDir, process.env.WORKBUDDY_CONFIG_DIR);
  const configDir = path.dirname(governanceDir);
  return {
    homeDir: layout.homeDir,
    configDir,
    settingsPath: path.join(configDir, 'settings.json'),
    registryPath: path.join(configDir, 'plugins', 'installed_plugins.json'),
    cachePluginRoot: path.join(configDir, 'plugins', 'cache', WORKBUDDY_MARKETPLACE_NAME, WORKBUDDY_PLUGIN_NAME),
    marketplaceRoot: path.join(layout.pdDir, 'workbuddy-marketplace'),
    governanceDir,
    runtimeAdapterDir: layout.workbuddyAdapterDir,
    installManifestPath: layout.manifest,
  };
}

/**
 * Enumerate Windows FIXED drives only. Letters can represent network or
 * removable volumes; never treat A-Z as equivalent to fixed media.
 * A failed/unsupported probe falls back to explicit ProgramFiles/SystemDrive
 * paths, not a guess across mapped network drives.
 */
function workbuddyFixedDriveLetters(): string[] {
  if (process.platform !== 'win32') return [];
  const probe = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq [System.IO.DriveType]::Fixed } | ForEach-Object { $_.Name }',
  ], { encoding: 'utf8', windowsHide: true, timeout: 5_000, maxBuffer: 8 * 1024 });
  if (probe.error || probe.status !== 0 || typeof probe.stdout !== 'string') return [];
  return probe.stdout.split(/\r?\n/).map((line) => line.trim())
    .filter((root) => /^[A-Za-z]:\\$/.test(root))
    .map((root) => root.slice(0, 2).toUpperCase());
}

/**
 * Candidate Program Files roots probed for the WorkBuddy engine, in order:
 * the env-declared Program Files (both variants), the SystemDrive root, then —
 * Windows only — the same directories on each discovered fixed drive.
 *
 * G1 (2026-10-15): a Desktop install outside the SystemDrive's Program Files
 * (e.g. D:\Program Files\WorkBuddy, the machine this gap was proven on)
 * previously resolved to "engine not found", so install skipped its engine
 * verification and detect() reported an absent engine on a real installation.
 */
export function workbuddyEngineCandidateRoots(
  env: Record<string, string | undefined> = process.env,
  fixedDriveLetters?: readonly string[],
): string[] {
  const roots: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0 && !roots.includes(value)) roots.push(value);
  };
  push(env.ProgramFiles);
  push(env['ProgramFiles(x86)']);
  const systemDrive = typeof env.SystemDrive === 'string' ? env.SystemDrive : '';
  if (systemDrive.length > 0) push(path.join(systemDrive, 'Program Files'));
  if (process.platform === 'win32') {
    for (const drive of fixedDriveLetters ?? workbuddyFixedDriveLetters()) {
      if (!/^[A-Za-z]:$/.test(drive)) continue;
      if (systemDrive.length > 0 && drive.toLowerCase() === systemDrive.toLowerCase()) continue;
      push(path.win32.join(drive + path.win32.sep, 'Program Files'));
      push(path.win32.join(drive + path.win32.sep, 'Program Files (x86)'));
    }
  }
  return roots;
}

/**
 * Resolve the WorkBuddy engine CLI path.
 *
 * Order: PD_WORKBUDDY_ENGINE / WB_ENGINE env override (probe convention) →
 * the Desktop install location under Program Files (frozen by probe P01),
 * multi-drive per workbuddyEngineCandidateRoots. The engine is NOT exposed on
 * PATH — absence is a detectable, reportable fact, never a guess.
 */
export function resolveWorkbuddyEnginePath(): string | undefined {
  for (const envName of ['PD_WORKBUDDY_ENGINE', 'WB_ENGINE']) {
    const value = process.env[envName];
    if (value && value.length > 0 && existsSync(value)) return value;
  }
  for (const root of workbuddyEngineCandidateRoots()) {
    const candidate = path.join(root, 'WorkBuddy', ...WORKBUDDY_ENGINE_RELATIVE);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

// ─── settings.json / registry read helpers (fail-loud discipline) ───────────

export type JsonFileRead =
  | { ok: true; value: Record<string, unknown>; existed: true }
  | { ok: true; value: undefined; existed: false }
  | { ok: false; reason: string; nextAction: string; path: string };

/** Read + validate a host JSON file. Malformed content is a HARD STOP (rc-3). */
export function readHostJsonFile(filePath: string): JsonFileRead {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return { ok: true, value: undefined, existed: false };
    return {
      ok: false, path: filePath,
      reason: `workbuddy_settings_unreadable: cannot read ${filePath} (${error instanceof Error ? error.message : String(error)}). No PD write was performed.`,
      nextAction: 'Restore host file read access before installing or uninstalling; do not delete caches while registry references are unknown.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      path: filePath,
      reason: `workbuddy_settings_unparsable: ${filePath} exists but is not valid JSON (${error instanceof Error ? error.message : String(error)}). No PD write was performed.`,
      nextAction: `Fix or remove the malformed file manually, then re-run: npx create-principles-disciple --host workbuddy. PD never merges into a config it cannot parse.`,
    };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      path: filePath,
      reason: `workbuddy_settings_unparsable: ${filePath} parsed to ${Array.isArray(parsed) ? 'an array' : typeof parsed}, expected an object. No PD write was performed.`,
      nextAction: `Fix or remove the malformed file manually, then re-run: npx create-principles-disciple --host workbuddy.`,
    };
  }
  return { ok: true, value: parsed, existed: true };
}

/**
 * Atomic, backup-protected JSON write for host config files.
 *
 * Discipline (SPEC §6): parse-failure callers never reach this function; the
 * write itself backs up the previous bytes, replaces atomically (temp file +
 * rename), and restores the backup when the replacement fails.
 */
export function writeHostJsonFileProtected(filePath: string, content: string): { ok: true } | { ok: false; reason: string; nextAction: string } {
  let backupPath: string | undefined;
  if (existsSync(filePath)) {
    backupPath = `${filePath}.pd-backup-${Date.now()}`;
    try {
      cpSync(filePath, backupPath);
    } catch (error) {
      return {
        ok: false,
        reason: `workbuddy_settings_backup_failed: could not back up ${filePath} (${error instanceof Error ? error.message : String(error)}). No write was performed.`,
        nextAction: `Free the file (close WorkBuddy) and re-run, or back it up manually and re-run.`,
      };
    }
  }
  try {
    // The registry/settings may live in directories the host has not created
    // yet (direct-write on a fresh config dir) — creating the PARENT is part
    // of creating a new host file, not a mutation of existing host state.
    mkdirSync(path.dirname(filePath), { recursive: true });
    atomicReplaceTextFile(filePath, content);
    if (backupPath !== undefined) {
      try { rmSync(backupPath, { force: true }); } catch { /* best effort — the write already succeeded */ }
    }
    return { ok: true };
  } catch (error) {
    // Restore the backup before reporting — the file must not stay half-written.
    let restoreError: string | undefined;
    if (backupPath !== undefined) {
      try {
        cpSync(backupPath, filePath);
        rmSync(backupPath, { force: true });
      } catch (restoreErr) {
        restoreError = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
      }
    }
    return {
      ok: false,
      reason: `workbuddy_settings_write_failed: atomic replace of ${filePath} failed (${error instanceof Error ? error.message : String(error)})${restoreError !== undefined ? `; backup restore also failed (${restoreError}) — the previous content is preserved at ${backupPath}` : '; previous content restored from backup'}.`,
      nextAction: restoreError !== undefined && backupPath !== undefined
        ? `Manually restore ${backupPath} to ${filePath}, then re-run the installer.`
        : `Re-run the installer after closing WorkBuddy (the file may be locked).`,
    };
  }
}
