/**
 * WorkBuddyHostInstaller — implements HostInstaller for WorkBuddy Desktop
 * (ADR-0020 third host, SPEC workbuddy-host-adapter v0.3.0 §4.1/§6).
 *
 * Registration model (frozen Phase 0 probe P01, 2026-10-12 — see
 * packages/workbuddy-adapter/tests/fixtures/host-contract/manifest-facts.json):
 * - PD owns a local marketplace directory (~/.pd/workbuddy-marketplace/) with
 *   .codebuddy-plugin/marketplace.json + the plugin skeleton copied from the
 *   bundled @principles/workbuddy-adapter payload (source must stay inside the
 *   marketplace root — the engine rejects escapes).
 * - Registration runs through the REAL engine commands when reachable:
 *     node <engine> plugin marketplace add <dir>
 *     node <engine> plugin install principles-disciple@principles-disciple-market
 * - When the engine binary is unreachable, a direct-write path may register in
 *   the frozen formats instead (enabledPlugins["name@marketplace"]:true in
 *   settings.json + installed_plugins.json v2 + versioned cache copy). The
 *   result always reports WHICH mode ran (rc-9 — never a silent degradation).
 *
 * Install ≠ enable (OD-03): install registers the plugin but NEVER flips the
 * existing host.workbuddy feature flag (quiet, registry default OFF). Explicit enable remains a
 * separate, user-visible step (enableGovernance below).
 *
 * Governance workspace (OD-07, frozen by probe P06): install explicitly
 * creates ~/.workbuddy/pd-workspace via install-layout's
 * getWorkbuddyWorkspaceDir() and registers it in ~/.pd/install.json. The dir is
 * NEVER auto-reused from Codex/OpenClaw state and NEVER deleted on uninstall
 * (it owns the governance database).
 *
 * Uninstall deletes ONLY provably-PD-owned files: our marketplace dir and our
 * versioned cache dirs. It preserves the governance database, other plugins,
 * other hosts' runtimes and the shared worker.
 *
 * Runtime Contract Rules:
 * - rc-1-treat-as-unknown: settings.json / installed_plugins.json / config.yaml
 *   are parsed as unknown and validated with guards.
 * - rc-2-no-as-bypass: membership checks use Object.hasOwn + typeof guards.
 * - rc-3-fail-loud-missing: a malformed settings.json/registry STOPS all
 *   writes (zero modification) with reason + nextAction.
 * - rc-5-object-hasown-not-in: untrusted key membership via Object.hasOwn.
 * - rc-8-safe-serialization: only strings/numbers recorded in results.
 * - rc-9-no-silent-fallback: engine-unreachable fallback is reported in the
 *   result reason; every result carries reason + nextAction.
 */
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, cpSync, copyFileSync, writeFileSync, openSync, closeSync, type Dirent } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import semver from 'semver';
import {
  getInstallLayoutPaths,
  getWorkbuddyWorkspaceDir,
  installManifestHostsForPersist,
  mergeInstallManifestWorkspaces,
  parseInstallManifest,
  INSTALL_LAYOUT_VERSION,
  type InstallHost,
} from '@principles/install-layout';
// withInstallManifestWriteLock ships with the PRI-1282 install-layout
// cohort; a registry-resolved older dep lacks it, so the merge below
// detects the export (same release-window posture as installer.ts).
import * as installLayoutModule from '@principles/install-layout';
// 2026-11-08: the shared state DEFINITIONS for pd-cli health live in
// @principles/install-layout (interpretWorkbuddyPluginState /
// getWorkbuddyHostConfigPaths). The installer does NOT import them at
// runtime: its packaged dist must keep loading against the PUBLISHED
// install-layout (registry-parity smoke, PRI-669/RF-02), and a normal PR
// cannot raise the version floor (release-intent guard N-version). The
// local constants/judgment below are the pinned mirror — a CI parity test
// pins installer state == install-layout state on a fixture matrix (the
// same discipline as the Codex legacy-registration parser mirror).

/** Plugin name inside the PD-owned marketplace (kebab-case per plugin.json contract). */
export const WORKBUDDY_PLUGIN_NAME = 'principles-disciple';
/** PD-owned local marketplace name. enabledPlugins keys use "plugin@marketplace". */
export const WORKBUDDY_MARKETPLACE_NAME = 'principles-disciple-market';
/** Registry/settings key: "principles-disciple@principles-disciple-market". */
export const WORKBUDDY_PLUGIN_KEY = `${WORKBUDDY_PLUGIN_NAME}@${WORKBUDDY_MARKETPLACE_NAME}`;
const WORKBUDDY_REQUIRED_SKILLS = ['pd-cli-operator', 'pd-pain-signal', 'pd-review', 'pd-control'];
import { atomicReplaceTextFile, AtomicReplaceCleanupError, AtomicReplaceConflictError, errnoCode } from '../utils/config-file-io.js';
import { checkMcpRegistrationConflict, classifyWorkbuddyMcpJsonObject, PD_MCP_SERVER_NAME } from './mcp-registration-conflict.js';
import { deprecateAllLegacyWorkbuddySkills } from './legacy-workbuddy-skill.js';
import { resolveMcpServerDir, resolveMcpServerEntry } from '../mcp-server-layout-compat.js';
import { getHomeDir, generateConfigYamlContent, getConfigYamlPath, resolveDefaultModelForProvider, isValidHttpBaseUrl } from '../mvp-config.js';
import type { HostPluginStateSummary, HostStateSummaryResult } from '../install-summary.js';
import type {
  HostInstaller,
  HostInstallContext,
  HostInstallResult,
  HostUninstallContext,
  HostUninstallResult,
  HostDetectResult,
} from '@principles/core/host';

// Type-only import from @principles/core — erased at compile time; this
// package ships self-contained without @principles/core (PRI-625/PRI-669).

/**
 * Files the host needs to load this plugin. One list serves both the
 * "is the cached payload current?" comparison and the "did the staged copy
 * finish?" proof — two copies of this set would drift apart silently.
 */
const WORKBUDDY_PAYLOAD_FILES = [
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
const MARKETPLACE_ADD_OK = /added successfully|already/i;
const PLUGIN_INSTALL_OK = /Successfully installed/i;
const PLUGIN_UNINSTALL_OK = /Successfully uninstalled/i;

const ENGINE_COMMAND_TIMEOUT_MS = 120_000;

/** `pd runtime init` for the governance workspace (schema + config + state.db). */
const GOVERNANCE_INIT_TIMEOUT_MS = 180_000;

// ─── Type guards (rc-2: no `as` bypass) ─────────────────────────────────────
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Atomic replace for the binding file (same discipline as the OpenClaw plugin
 * writer and `$pd-control setup`): a reader must never observe a truncated
 * binding. No generic config subsystem — one helper next to its only use.
 */
function writeFileAtomicSync(file: string, contents: string): void {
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
function mcpBindingMatches(sourceDir: string, cacheDir: string): boolean {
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
function userInstalledPluginRecord(value: unknown): Record<string, unknown> | undefined {
  const records = Array.isArray(value) ? value : [value];
  return records.find((record): record is Record<string, unknown> =>
    isRecord(record) && record.scope === 'user' && record.projectPath === undefined);
}

function isSafePluginVersion(version: unknown): version is string {
  return typeof version === 'string'
    && /^[0-9][0-9A-Za-z.+-]*$/.test(version)
    && semver.valid(version) !== null;
}

/** Deletion/writes may target only a strict child of our fixed cache root. */
function workbuddyCacheVersionDir(cacheRoot: string, version: string): string | undefined {
  if (!isSafePluginVersion(version)) return undefined;
  const root = path.resolve(cacheRoot);
  const target = path.resolve(root, version);
  const relative = path.relative(root, target);
  if (relative.length === 0 || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
  return target;
}

/** Every scope record PD may have written for its key (native array or legacy object). */
function installedPluginRecords(value: unknown): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : [value]).filter(isRecord);
}

/**
 * Proof that a *staged* cache payload is complete before it replaces the live
 * one. Returns the first missing/empty required file, or undefined when the
 * payload is loadable. Never trusts `cpSync` returning without throwing.
 */
function missingWorkbuddyPayloadFile(root: string): string | undefined {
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

// ─── Install transaction compensation (2026-11-07) ──────────────────────────
/**
 * The registration transaction inside directWriteRegistration covers only the
 * cache + settings + registry commit. Every LATER stage (governance workspace
 * init, runtime profile, install manifest, governance flags) previously
 * failed LOUD but left the just-completed registration in place — a plugin
 * registered against a governance state that never materialized.
 *
 * The install transaction closes that gap: before the FIRST host-visible
 * mutation (registration), openWorkbuddyInstallTxn snapshots every PD-owned
 * mutation target (settings.json, installed_plugins.json, the incoming cache
 * version dir, ~/.pd/install.json, the governance config) as raw BYTES.
 * Each later stage records what it wrote; a post-registration failure restores
 * those snapshots in REVERSE WRITE ORDER under byte guards. A file that no
 * longer matches the exact bytes PD wrote is never restored; the original
 * snapshot is persisted to a recovery directory and the rollback reports
 * ROLLBACK_INCOMPLETE with those verifiable paths + SHA-256 values.
 *
 * CONCURRENCY LIMIT (explicit, not a CAS): read-then-rename is two syscalls.
 * A non-cooperating process can write between the final byte check and the
 * rename; portable filesystems expose no compare-and-swap rename, so that
 * window cannot be eliminated. We narrow it (re-check on every retry, re-check
 * moved cache payloads, quarantine-and-verify before deletion) and NEVER claim
 * a concurrent edit survived. When a conflict is observed we refuse, preserve
 * the original snapshot and tell the Owner to reconcile manually.
 *
 * The governance workspace DIRECTORY is never deleted: a fresh workspace
 * created by a failed attempt is preserved and reported (it may hold
 * runtime-init databases), matching the data-preservation guideline.
 */

interface WorkbuddyFileSnapshot {
  existed: boolean;
  /** Exact source bytes; text decoding would corrupt invalid UTF-8 host files. */
  bytes: Buffer | undefined;
}

interface WorkbuddyFileEvidenceRecord {
  originalPath: string;
  existed: boolean;
  snapshotFile?: string;
  sha256?: string;
}

interface WorkbuddyInstallTxn {
  /** Evidence dir for the pre-existing cache payload (kept on partial rollback). */
  readonly evidenceDir: string;
  /** Earliest observed bytes per path — the restore target. */
  readonly fileSnapshots: Map<string, WorkbuddyFileSnapshot>;
  /** Chronological list of paths PD wrote (deduped at restore time). */
  readonly writtenPaths: string[];
  /** The exact bytes PD last wrote on each path — the concurrency guard. */
  readonly lastWrittenBytes: Map<string, Buffer>;
  /** Lazily-created durable evidence for original file snapshots skipped by rollback. */
  fileEvidenceDir: string | undefined;
  readonly fileEvidenceRecords: WorkbuddyFileEvidenceRecord[];
  /** Atomic writer used at the rollback commit boundary (production + test seam). */
  readonly atomicReplace: typeof atomicReplaceTextFile;
  /** Cache rollback copy/rename boundary (production: node:fs). */
  readonly cacheOps: { copyDir: typeof cpSync; rename: typeof renameSync };
  readonly governanceDir: string;
  readonly governanceDirExistedBefore: boolean;
  /** Host registration must not be left pointing at a deleted cache. */
  readonly settingsPath: string;
  readonly registryPath: string;
  readonly cacheVersionDir: string | undefined;
  readonly cacheExisted: boolean;
  /** Copy of the pre-existing cache payload (undefined when absent or the snapshot copy failed). */
  cacheBackupDir: string | undefined;
  /** Digest of the pre-existing cache payload (verify the restore landed). */
  readonly cacheDigestBefore: string | undefined;
  /** Digest observed right after registration — the cache hash guard. */
  cacheDigestAfterRegistration: string | undefined;
}

function workbuddyDigestTree(root: string): string {
  const hash = createHash('sha256');
  const walk = (dir: string, relative: string): void => {
    // Hash directory structure too: a new empty dir is a concurrent write.
    // An unreadable subtree is UNPROVABLE, not a stable equal digest.
    hash.update('dir:' + relative + '\n');
    const entries: Dirent[] = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relative.length === 0 ? entry.name : relative + '/' + entry.name;
      const entryPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        // A symlink/junction is not followed, but its target string is part
        // of the identity of the cache, and must not be silently ignored.
        hash.update('link:' + rel + ':' + readlinkSync(entryPath) + '\n');
      } else if (entry.isDirectory()) {
        walk(entryPath, rel);
      } else if (entry.isFile()) {
        hash.update('file:' + rel + ':' + createHash('sha256').update(readFileSync(entryPath)).digest('hex') + '\n');
      } else {
        throw new Error('unsupported cache filesystem entry: ' + entryPath);
      }
    }
  };
  walk(root, '');
  return hash.digest('hex');
}

/** Byte snapshot of one file (undefined bytes when absent). */
function snapshotWorkbuddyFile(filePath: string): WorkbuddyFileSnapshot {
  try {
    return { existed: true, bytes: readFileSync(filePath) };
  } catch (error) {
    // Only ENOENT proves absence. EACCES/EISDIR and other read failures cannot
    // be converted to "new file": rollback would then delete Owner content.
    if (errnoCode(error) === 'ENOENT') return { existed: false, bytes: undefined };
    throw error;
  }
}

function openWorkbuddyInstallTxn(
  p: WorkbuddyPaths,
  version: string,
  deps: {
    copyDir?: typeof cpSync;
    atomicReplace?: typeof atomicReplaceTextFile;
    cacheOps?: { copyDir: typeof cpSync; rename: typeof renameSync };
  } = {},
): { ok: true; txn: WorkbuddyInstallTxn } | { ok: false; reason: string; nextAction: string } {
  const snapshots = new Map<string, WorkbuddyFileSnapshot>();
  const governanceConfigPath = path.join(p.governanceDir, '.pd', 'config.yaml');
  const governanceDirExistedBefore = existsSync(p.governanceDir);
  try {
    for (const filePath of [p.settingsPath, p.registryPath, p.installManifestPath, governanceConfigPath]) {
      snapshots.set(filePath, snapshotWorkbuddyFile(filePath));
    }
  } catch (error) {
    return {
      ok: false,
      reason: 'workbuddy_transaction_snapshot_failed: cannot prove the previous host configuration before registration (' +
        (error instanceof Error ? error.message : String(error)) + '). No host registration or cache replacement was started; the PD marketplace staging files may already exist.',
      nextAction: 'Repair the unreadable host file or its permissions and retry; do not delete it to make the install proceed.',
    };
  }

  const versionDir = workbuddyCacheVersionDir(p.cachePluginRoot, version);
  let cacheExisted = false;
  let cacheDigestBefore: string | undefined;
  let cacheBackupDir: string | undefined;
  if (versionDir !== undefined && existsSync(versionDir)) {
    cacheExisted = true;
    try {
      cacheDigestBefore = workbuddyDigestTree(versionDir);
    } catch (error) {
      return {
        ok: false,
        reason: 'workbuddy_cache_snapshot_failed: cache cannot be fully read before upgrade (' +
          (error instanceof Error ? error.message : String(error)) + '); no cache replacement attempted.',
        nextAction: 'Repair or remove the unreadable cache entry only after preserving Owner data, then retry.',
      };
    }
    cacheBackupDir = path.join(path.dirname(path.resolve(p.cachePluginRoot)), `.pd-txn-backup-${process.pid}-${Date.now()}`);
    // 2026-11-08 P1 fix: for an UPGRADE (a pre-existing cache payload), the
    // backup is the rollback's only material. A backup that cannot be created
    // — or one whose CONTENT cannot be proven identical to the payload it
    // copied (content-level digest, not a mere existence/success check) —
    // REFUSES the whole upgrade BEFORE any cache replacement is attempted.
    // Returning without a usable backup used to let the install proceed and
    // later delete the current cache against a rollback it could not serve.
    // `deps.copyDir` is the same test seam class as deps.runCommand (real
    // boundary substitution; safety is proven by real file assertions).
    const copyDir = deps.copyDir ?? cpSync;
    let backupError: string | undefined;
    try {
      rmSync(cacheBackupDir, { recursive: true, force: true });
      copyDir(versionDir, cacheBackupDir, { recursive: true });
      if (workbuddyDigestTree(cacheBackupDir) !== cacheDigestBefore) {
        backupError = 'the copied backup does not match the current payload (digest mismatch)';
      }
    } catch (error) {
      backupError = error instanceof Error ? error.message : String(error);
    }
    if (backupError !== undefined) {
      try { rmSync(cacheBackupDir, { recursive: true, force: true }); } catch { /* reported below */ }
      return {
        ok: false,
        reason: `workbuddy_cache_backup_failed: could not prove a restorable backup of the current cache payload ${versionDir} — ${backupError}. The upgrade was REFUSED before any replacement: the current payload and the host registration are untouched.`,
        nextAction: 'Free the storage / close the tools holding the plugin cache files, then re-run the installer. The previous plugin version remains installed and usable.',
      };
    }
  }

  return {
    ok: true,
    txn: {
      evidenceDir: cacheExisted
        ? (cacheBackupDir ?? '(pre-install backup unavailable)')
        : '(no pre-existing cache payload — fresh install)',
      fileSnapshots: snapshots,
      writtenPaths: [],
      lastWrittenBytes: new Map(),
      fileEvidenceDir: undefined,
      fileEvidenceRecords: [],
      atomicReplace: deps.atomicReplace ?? atomicReplaceTextFile,
      cacheOps: deps.cacheOps ?? { copyDir: cpSync, rename: renameSync },
      governanceDir: p.governanceDir,
      governanceDirExistedBefore,
      settingsPath: p.settingsPath,
      registryPath: p.registryPath,
      cacheVersionDir: versionDir,
      cacheExisted,
      cacheBackupDir,
      cacheDigestBefore,
      cacheDigestAfterRegistration: undefined,
    },
  };
}

/** Record a successful PD write (rc-7: current state, not a prior iteration). */
function recordWorkbuddyTxnWrite(
  txn: WorkbuddyInstallTxn,
  filePath: string,
  bytesAfterWrite: string | Uint8Array,
): void {
  if (!txn.writtenPaths.includes(filePath)) txn.writtenPaths.push(filePath);
  txn.lastWrittenBytes.set(filePath, Buffer.from(bytesAfterWrite));
}

/** After registration committed, pin the guard baselines PD must restore against.
 *
 * Known limit (documented, accepted): the baselines are pinned by reading the
 * files right after registration. Within this process the read is synchronous
 * with the write (no yield point), so only a CROSS-PROCESS host write landing
 * inside that sub-millisecond window can be pinned as "what PD wrote" — the
 * same unavoidable FS race class writeHostJsonFileProtected already accepts.
 * Every modification AFTER the pin is correctly detected by the guard. */
function captureWorkbuddyPostRegistration(
  txn: WorkbuddyInstallTxn,
  p: WorkbuddyPaths,
  mode: 'engine' | 'direct-write' | 'already-registered',
): void {
  // A no-op registration did not write any host files/cache. In particular,
  // never attribute a concurrent Owner edit to PD and roll it back.
  if (mode === 'already-registered') {
    txn.cacheDigestAfterRegistration = txn.cacheDigestBefore;
    return;
  }
  for (const filePath of [p.settingsPath, p.registryPath]) {
    const before = txn.fileSnapshots.get(filePath);
    const after = snapshotWorkbuddyFile(filePath);
    if (after.existed && after.bytes !== undefined &&
      (!before?.existed || before.bytes === undefined || !after.bytes.equals(before.bytes))) {
      recordWorkbuddyTxnWrite(txn, filePath, after.bytes);
    }
  }
  if (txn.cacheVersionDir !== undefined && existsSync(txn.cacheVersionDir)) {
    txn.cacheDigestAfterRegistration = workbuddyDigestTree(txn.cacheVersionDir);
  }
}

function preserveWorkbuddyFileSnapshot(
  txn: WorkbuddyInstallTxn,
  filePath: string,
): { ok: true; directory: string } | { ok: false; reason: string } {
  const snapshot = txn.fileSnapshots.get(filePath);
  if (snapshot === undefined) return { ok: false, reason: 'no original snapshot was recorded' };
  try {
    if (txn.fileEvidenceDir === undefined) {
      mkdirSync(path.dirname(txn.settingsPath), { recursive: true });
      txn.fileEvidenceDir = mkdtempSync(path.join(path.dirname(txn.settingsPath), '.pd-workbuddy-recovery-'));
    }
    let record = txn.fileEvidenceRecords.find((item) => item.originalPath === filePath);
    if (record === undefined) {
      record = { originalPath: filePath, existed: snapshot.existed };
      if (snapshot.existed && snapshot.bytes !== undefined) {
        const snapshotName = createHash('sha256').update(filePath).digest('hex') + '.bin';
        const snapshotFile = path.join(txn.fileEvidenceDir, snapshotName);
        writeFileSync(snapshotFile, snapshot.bytes, { flag: 'wx', mode: 0o600 });
        record.snapshotFile = snapshotFile;
        record.sha256 = createHash('sha256').update(snapshot.bytes).digest('hex');
      }
      txn.fileEvidenceRecords.push(record);
    }
    writeFileSync(
      path.join(txn.fileEvidenceDir, 'manifest.json'),
      JSON.stringify({ format: 'pd-workbuddy-file-recovery-v1', records: txn.fileEvidenceRecords }, null, 2) + '\n',
      'utf-8',
    );
    return { ok: true, directory: txn.fileEvidenceDir };
  } catch (error) {
    return {
      ok: false,
      reason: 'could not persist the original file snapshot (' + (error instanceof Error ? error.message : String(error)) + ')',
    };
  }
}

/** Restore one file snapshot under a byte guard. Returns an error detail or undefined. */
function restoreWorkbuddyFileSnapshot(txn: WorkbuddyInstallTxn, filePath: string): string | undefined {
  const snapshot = txn.fileSnapshots.get(filePath);
  if (snapshot === undefined) return undefined; // never tracked — not ours to touch
  const expected = txn.lastWrittenBytes.get(filePath);
  if (expected === undefined) return undefined; // PD never wrote it in this txn — nothing to undo

  const evidenceNote = (): string => {
    const evidence = preserveWorkbuddyFileSnapshot(txn, filePath);
    return evidence.ok
      ? '; original snapshot preserved at ' + evidence.directory
      : '; ' + evidence.reason;
  };

  let current: WorkbuddyFileSnapshot;
  try {
    current = snapshotWorkbuddyFile(filePath);
  } catch (error) {
    return filePath + ': unreadable during rollback (' +
      (error instanceof Error ? error.message : String(error)) + ')' + evidenceNote();
  }
  if (current.existed !== true || current.bytes === undefined || !current.bytes.equals(expected)) {
    return filePath + ': changed after PD wrote it (concurrent modification) — restore skipped to avoid clobbering' + evidenceNote();
  }
  if (snapshot.existed && snapshot.bytes !== undefined && current.bytes.equals(snapshot.bytes)) return undefined;
  try {
    if (!snapshot.existed || snapshot.bytes === undefined) {
      // Only a file that did NOT exist before this transaction may be removed.
      // Move the candidate out of the live path, RE-READ the moved bytes and
      // compare them to what PD wrote before deleting anything. This narrows
      // the check/delete race and keeps concurrent content instead of erasing
      // it. (The residual read-then-rename window is documented above.)
      const quarantine = filePath + '.pd-rollback-delete-' + process.pid + '-' + Date.now();
      renameSync(filePath, quarantine);
      const quarantinedBytes = readFileSync(quarantine);
      if (!quarantinedBytes.equals(expected)) {
        try {
          if (!existsSync(filePath)) {
            renameSync(quarantine, filePath);
            return filePath + ': changed during rollback; deletion refused and the concurrent content was returned to its live path' + evidenceNote();
          }
          return filePath + ': changed during rollback; deletion refused, the moved content is preserved at ' +
            quarantine + ' (a different file already occupies the live path)' + evidenceNote();
        } catch (restoreError) {
          return filePath + ': changed during rollback; deletion refused, the concurrent content is preserved at ' +
            quarantine + ' and could NOT be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) + ')' + evidenceNote();
        }
      }
      rmSync(quarantine, { force: true });
    } else {
      // Re-check the exact bytes at the atomic replacement boundary. A conflict
      // is not repaired by copying the old backup over the concurrent edit.
      // Routed through the txn seam so the read-then-rename boundary is
      // testable with a real, non-cooperating concurrent write.
      txn.atomicReplace(filePath, snapshot.bytes, undefined, {}, expected);
    }
    return undefined;
  } catch (error) {
    if (error instanceof AtomicReplaceConflictError) {
      return filePath + ': changed at the rollback commit boundary; restore refused to preserve the concurrent edit (' +
        error.message + ')' + evidenceNote();
    }
    return filePath + ': restore failed (' + (error instanceof Error ? error.message : String(error)) + ')' + evidenceNote();
  }
}

/** Restore the cache payload snapshot. Returns an error detail or undefined.
 *
 * 2026-11-08 P1 ordering fix — the restore NEVER deletes the current payload
 * before its replacement material is proven:
 *   1. the pre-install backup must EXIST,
 *   2. its content must digest-match the digest recorded at transaction open,
 *   3. the restore is staged into an isolated temp dir and the STAGED copy is
 *      digest-verified,
 *   4. only then is the current payload swapped out via renames (no window
 *      where the version dir is absent), and a failed second rename puts the
 *      current payload back in place.
 * A missing or corrupted backup REFUSES the destructive step: the current
 * payload is preserved as-is and the caller reports ROLLBACK_INCOMPLETE —
 * it never claims the previous version was restored. */
function restoreWorkbuddyCacheSnapshot(txn: WorkbuddyInstallTxn): string | undefined {
  if (txn.cacheVersionDir === undefined) return undefined;
  if (txn.cacheDigestAfterRegistration === txn.cacheDigestBefore && txn.cacheExisted) {
    // The registration left the cache byte-identical to its starting state:
    // an unrelated later cache change is not PD's to roll back.
    return undefined;
  }
  if (txn.cacheDigestAfterRegistration === undefined) {
    return txn.cacheExisted ? 'cache: post-registration digest missing — restore skipped' : undefined;
  }
  let currentDigest: string;
  try {
    currentDigest = existsSync(txn.cacheVersionDir) ? workbuddyDigestTree(txn.cacheVersionDir) : 'absent';
  } catch {
    return 'cache: unreadable during rollback';
  }
  if (currentDigest !== txn.cacheDigestAfterRegistration) {
    return 'cache: changed after PD wrote it (concurrent modification) — restore skipped to avoid clobbering';
  }
  // No-change short-circuit: an already-registered fast-path install (or any
  // run whose registration left the payload identical) has nothing to undo —
  // skip the destructive rm+cp cycle entirely instead of risking a healthy
  // cache on a no-op restore.
  if (currentDigest === txn.cacheDigestBefore) return undefined;
  try {
    if (txn.cacheExisted && txn.cacheDigestBefore !== undefined) {
      // 1+2. Verify the backup BEFORE touching the current payload.
      if (txn.cacheBackupDir === undefined) {
        return 'cache: pre-install backup missing — the CURRENT payload is preserved untouched; restore refused';
      }
      let backupDigest: string;
      try {
        backupDigest = workbuddyDigestTree(txn.cacheBackupDir);
      } catch {
        return 'cache: pre-install backup unreadable — the CURRENT payload is preserved untouched; restore refused';
      }
      if (backupDigest !== txn.cacheDigestBefore) {
        return 'cache: pre-install backup digest mismatch — the CURRENT payload is preserved untouched; restore refused';
      }
      // 3. Stage the replacement material in isolation and verify the staged copy.
      const cacheParent = path.dirname(path.resolve(txn.cacheVersionDir));
      const staging = path.join(cacheParent, `.pd-restore-${process.pid}-${Date.now()}`);
      try {
        rmSync(staging, { recursive: true, force: true });
        txn.cacheOps.copyDir(txn.cacheBackupDir, staging, { recursive: true });
        if (workbuddyDigestTree(staging) !== txn.cacheDigestBefore) {
          try { rmSync(staging, { recursive: true, force: true }); } catch { /* reported below */ }
          return 'cache: staged restore material failed verification — the CURRENT payload is preserved untouched; restore refused';
        }
      } catch (stagingError) {
        try { rmSync(staging, { recursive: true, force: true }); } catch { /* reported below */ }
        return 'cache: staging the restore material failed (' + (stagingError instanceof Error ? stagingError.message : String(stagingError)) + ') — the CURRENT payload is preserved untouched; restore refused';
      }
      // 4. Swap via renames — the version dir is never absent: current → discard, staged → live.
      const discard = path.join(cacheParent, `.pd-discard-${process.pid}-${Date.now()}`);
      try {
        txn.cacheOps.rename(txn.cacheVersionDir, discard);
      } catch (setAsideError) {
        try { rmSync(staging, { recursive: true, force: true }); } catch { /* inert residue */ }
        return 'cache: could not set the current payload aside (' + (setAsideError instanceof Error ? setAsideError.message : String(setAsideError)) + ') — the CURRENT payload is preserved untouched; restore refused';
      }
      // Re-hash the directory AFTER it has been moved out of the live path.
      // This catches a writer that changed the payload between the initial
      // digest and rename; do not discard or replace bytes that were not the
      // exact tree PD observed after registration.
      let movedDigest: string;
      try {
        movedDigest = workbuddyDigestTree(discard);
      } catch (error) {
        try {
          if (!existsSync(txn.cacheVersionDir)) txn.cacheOps.rename(discard, txn.cacheVersionDir);
        } catch (restoreError) {
          return 'cache: moved payload became unreadable during rollback (' +
            (error instanceof Error ? error.message : String(error)) +
            ') and could not be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) +
            '); preserved at ' + discard;
        }
        try { rmSync(staging, { recursive: true, force: true }); } catch { /* inert residue */ }
        return 'cache: moved payload became unreadable during rollback; current payload restored to its live path and replacement refused';
      }
      if (movedDigest !== txn.cacheDigestAfterRegistration) {
        try {
          if (!existsSync(txn.cacheVersionDir)) txn.cacheOps.rename(discard, txn.cacheVersionDir);
        } catch (restoreError) {
          return 'cache: payload changed during rollback and could not be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) +
            '); concurrent payload preserved at ' + discard;
        }
        try { rmSync(staging, { recursive: true, force: true }); } catch { /* inert residue */ }
        return 'cache: payload changed during rollback after the initial digest check; current payload restored to its live path and replacement refused';
      }
      try {
        txn.cacheOps.rename(staging, txn.cacheVersionDir);
      } catch (swapError) {
        // Best effort: put the current payload back in place, never leave the
        // version dir absent.
        try {
          txn.cacheOps.rename(discard, txn.cacheVersionDir);
          try { rmSync(staging, { recursive: true, force: true }); } catch { /* inert residue */ }
          return 'cache: restore swap failed (' + (swapError instanceof Error ? swapError.message : String(swapError)) + ') — the CURRENT payload was recovered in place';
        } catch (recoverError) {
          return 'cache: restore swap failed (' + (swapError instanceof Error ? swapError.message : String(swapError)) + ') and the current payload could NOT be recovered in place (' + (recoverError instanceof Error ? recoverError.message : String(recoverError)) + '); the previous current payload is preserved at ' + discard;
        }
      }
      try { rmSync(discard, { recursive: true, force: true }); } catch { /* inert residue, named below if it matters */ }
      if (workbuddyDigestTree(txn.cacheVersionDir) !== txn.cacheDigestBefore) {
        return 'cache: restored payload digest mismatch — previous version may be unusable';
      }
      return undefined;
    } else {
      // Fresh install: PD created this payload, so removal is eligible — but
      // still never rmSync a LIVE tree blindly. Move it aside, re-hash the
      // moved tree and only delete the exact payload PD left there. A host
      // writer that added/changed files between the first digest and this step
      // is preserved and reported instead of silently erased.
      const cacheParent = path.dirname(path.resolve(txn.cacheVersionDir));
      const discard = path.join(cacheParent, `.pd-discard-${process.pid}-${Date.now()}`);
      renameSync(txn.cacheVersionDir, discard);
      let movedDigest: string;
      try {
        movedDigest = workbuddyDigestTree(discard);
      } catch (error) {
        try {
          if (!existsSync(txn.cacheVersionDir)) txn.cacheOps.rename(discard, txn.cacheVersionDir);
          return 'cache: moved payload became unreadable during rollback; deletion refused';
        } catch (restoreError) {
          return 'cache: moved payload became unreadable during rollback (' +
            (error instanceof Error ? error.message : String(error)) + ') and could not be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) + '); preserved at ' + discard;
        }
      }
      if (movedDigest !== txn.cacheDigestAfterRegistration) {
        try {
          if (!existsSync(txn.cacheVersionDir)) txn.cacheOps.rename(discard, txn.cacheVersionDir);
          return 'cache: payload changed during rollback; current payload restored to its live path and deletion refused';
        } catch (restoreError) {
          return 'cache: payload changed during rollback and could not be returned to its live path (' +
            (restoreError instanceof Error ? restoreError.message : String(restoreError)) + '); concurrent payload preserved at ' + discard;
        }
      }
      try {
        rmSync(discard, { recursive: true, force: true });
      } catch (deleteError) {
        // No live path is missing data here — but never lose the bytes: put the
        // verified PD payload back where it was and report the residue.
        try { txn.cacheOps.rename(discard, txn.cacheVersionDir); } catch { /* preserved at discard, named below */ }
        return 'cache: could not delete the PD-created payload (' +
          (deleteError instanceof Error ? deleteError.message : String(deleteError)) +
          '); it was preserved at ' + discard;
      }
    }
    return undefined;
  } catch (error) {
    return 'cache: restore failed (' + (error instanceof Error ? error.message : String(error)) + ')';
  }
}

type WorkbuddyCacheEvidenceState =
  | { state: 'not-required' }
  | { state: 'available'; path: string }
  | { state: 'missing'; path?: string }
  | { state: 'unreadable'; path: string; detail: string }
  | { state: 'corrupt'; path: string };

function inspectWorkbuddyCacheEvidence(txn: WorkbuddyInstallTxn): WorkbuddyCacheEvidenceState {
  if (!txn.cacheExisted || txn.cacheDigestAfterRegistration === txn.cacheDigestBefore) {
    return { state: 'not-required' };
  }
  if (txn.cacheBackupDir === undefined || !existsSync(txn.cacheBackupDir)) {
    return { state: 'missing', ...(txn.cacheBackupDir !== undefined ? { path: txn.cacheBackupDir } : {}) };
  }
  try {
    if (txn.cacheDigestBefore === undefined || workbuddyDigestTree(txn.cacheBackupDir) !== txn.cacheDigestBefore) {
      return { state: 'corrupt', path: txn.cacheBackupDir };
    }
    return { state: 'available', path: txn.cacheBackupDir };
  } catch (error) {
    return {
      state: 'unreadable',
      path: txn.cacheBackupDir,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

interface WorkbuddyCompensation {
  /** True ONLY when every tracked surface was verified restored. */
  readonly complete: boolean;
  /** Operator-facing rollback outcome for the failure reason (rc-9). */
  readonly summary: string;
  /** Next action for the operator (manual recovery on partial rollback). */
  readonly nextAction: string;
  /** Governance-workspace disposition note (preserved / restored). */
  readonly governanceNote: string;
}

/** Reverse-order, byte-guarded restore of every surface this transaction touched.
 *
 * The write order is: registration (settings/registry + cache) → governance
 * init config → runtime profile → install manifest → governance flags.
 * `writtenPaths` is appended in that exact order, so the reverse loop below
 * restores the LATEST stages first. The cache belongs to the EARLIEST
 * (registration) stage and is therefore undone LAST — after the registration
 * files that point at it have been proven restorable. That dependency order
 * is deliberate: deleting/swapping a cache while a registration still points
 * at it would leave a dangling plugin, which is a worse outcome than a
 * strict timestamp reversal. */
function compensateWorkbuddyInstall(txn: WorkbuddyInstallTxn, unprovenRegistration?: string): WorkbuddyCompensation {
  const errors: string[] = [];
  // When post-registration baselines could not be pinned, nothing may be
  // claimed as restored. Force a partial-rollback verdict (which also keeps
  // every evidence directory) instead of a false "fully restored".
  if (unprovenRegistration !== undefined) errors.push('registration: ' + unprovenRegistration);

  // 1. Later-stage file writes, reverse chronological (latest first), deduped.
  const seen = new Set<string>();
  for (let index = txn.writtenPaths.length - 1; index >= 0; index--) {
    const rawPath = txn.writtenPaths[index];
    if (rawPath === undefined) continue;
    if (seen.has(rawPath)) continue;
    seen.add(rawPath);
    const filePath: string = rawPath;
    // The governance config inside a workspace CREATED by this attempt is
    // part of the preserved fresh workspace (never auto-deleted) — skip the
    // byte restore, report the preserved dir instead.
    if (filePath === path.join(txn.governanceDir, '.pd', 'config.yaml') && !txn.governanceDirExistedBefore) continue;
    const error = restoreWorkbuddyFileSnapshot(txn, filePath);
    if (error !== undefined) errors.push(error);
  }

  // 2. The registry is the pointer to the cache. If a concurrent host edit
  // blocked registry/settings recovery, deleting the cache would produce a
  // dangling registration. Preserve the cache and report partial rollback.
  const registrationRestoreFailed = errors.some((error) =>
    error.startsWith(txn.settingsPath + ':') || error.startsWith(txn.registryPath + ':'));
  if (registrationRestoreFailed) {
    errors.push('cache: preserved because host registration/settings could not be safely restored');
  } else {
    const cacheError = restoreWorkbuddyCacheSnapshot(txn);
    if (cacheError !== undefined) errors.push(cacheError);
  }

  // 3. Evidence retention: discard cache evidence only after every tracked
  //    surface is restored. A partial rollback keeps the backup and any
  //    original file snapshots needed for manual recovery.
  if (errors.length === 0 && txn.cacheBackupDir !== undefined) {
    try { rmSync(txn.cacheBackupDir, { recursive: true, force: true }); } catch { /* inert recovery copy; success state remains restored */ }
  }

  const cacheEvidence = inspectWorkbuddyCacheEvidence(txn);
  // Verifiable recovery evidence: every skipped original is listed with its
  // exact snapshot file and SHA-256, so the Owner can prove the bytes instead
  // of trusting a directory name. Records for files that did not exist before
  // the transaction carry no snapshot bytes by construction.
  const evidenceManifest = txn.fileEvidenceDir !== undefined
    ? path.join(txn.fileEvidenceDir, 'manifest.json')
    : undefined;
  const fileRecords = txn.fileEvidenceRecords.map((record) =>
    record.originalPath + (record.snapshotFile !== undefined && record.sha256 !== undefined
      ? ' -> ' + record.snapshotFile + ' (sha256=' + record.sha256 + ', existed=' + record.existed + ')'
      : ' (absent before install: PD-created file, no original bytes)'),
  );
  const fileEvidenceNote = txn.fileEvidenceDir !== undefined
    ? 'Original host-file snapshots preserved at ' + txn.fileEvidenceDir +
      ' (manifest ' + (evidenceManifest ?? 'unavailable') + '): ' +
      (fileRecords.length > 0 ? fileRecords.join(' | ') : 'no records') + '.'
    : '';
  const cacheEvidenceNote = cacheEvidence.state === 'available'
    ? 'Verified pre-install cache snapshot preserved at ' + cacheEvidence.path + '.'
    : cacheEvidence.state === 'missing'
      ? 'Pre-install cache snapshot is MISSING' + (cacheEvidence.path !== undefined ? ' at ' + cacheEvidence.path : '') + '; do not rely on a cache backup.'
      : cacheEvidence.state === 'corrupt'
        ? 'Pre-install cache snapshot is CORRUPT at ' + cacheEvidence.path + '; do not rely on it.'
        : cacheEvidence.state === 'unreadable'
          ? 'Pre-install cache snapshot is UNREADABLE at ' + cacheEvidence.path + ' (' + cacheEvidence.detail + '); do not rely on it.'
          : '';
  const evidenceNotes = [cacheEvidenceNote, fileEvidenceNote].filter((note) => note.length > 0).join(' ');

  const governanceNote = txn.governanceDirExistedBefore
    ? 'The pre-existing governance workspace was preserved (only PD flag/profile edits were eligible for rollback).'
    : 'The governance workspace created by this attempt is PRESERVED at ' + txn.governanceDir + ' (never auto-deleted; it may hold runtime-init databases) — remove it manually only after review or re-run the installer to complete initialization.';

  const complete = errors.length === 0;
  return {
    complete,
    summary: complete
      ? 'Previous cache and registration state restored.'
      : 'ROLLBACK_INCOMPLETE: ' + errors.join('; ') + (evidenceNotes.length > 0 ? '. ' + evidenceNotes : '. No verified recovery evidence is currently available.'),
    nextAction: complete
      ? 'Fix the reported cause and re-run the installer (idempotent).'
      : 'Do not treat the WorkBuddy plugin as installed or usable. ' +
        (cacheEvidence.state === 'available' ? 'The verified previous cache is at ' + cacheEvidence.path + '. ' : '') +
        (evidenceManifest !== undefined ? 'Original host-file snapshots with SHA-256 values and their manifest are at ' + evidenceManifest + ' (directory ' + txn.fileEvidenceDir + '). ' : '') +
        'If a required evidence set is missing, unreadable, or corrupt, do not attempt an automatic restore from it; reconcile the listed surfaces manually before re-running the installer. ' +
        'A concurrent write inside the final read-then-rename window cannot be ruled out on portable filesystems; verify each named file against its snapshot before treating the rollback as complete.',
    governanceNote,
  };
}

// ─── Plugin payload (adapter package contract) ──────────────────────────────

/**
 * Locate the WorkBuddy plugin skeleton shipped by @principles/workbuddy-adapter.
 *
 * Contract with the adapter package (SPEC §4.1 — the adapter owns decoder,
 * encoder, entries AND the plugin skeleton): the bundled payload contains
 * `plugin/` with `.codebuddy-plugin/plugin.json` (name === principles-disciple)
 * and `hooks/hooks.json` at the plugin ROOT (frozen manifest-facts layout).
 * Lookup order: the installer payload being deployed (ctx.pluginDir), then the
 * installed runtime copy (~/.pd/runtime/workbuddy-adapter) for re-runs.
 */
export interface WorkbuddyPluginPayload {
  pluginDir: string;
  version: string;
  /**
   * Manifest-declared default. Only an explicit `defaultEnabled: true` counts
   * as enabled-on-install; PD declares `true` so a fresh install works out of
   * the box (an explicit Owner `false` in settings.json still wins).
   */
  defaultEnabled: boolean;
}

export function findWorkbuddyPluginPayload(pluginDir: string, runtimeAdapterDir: string): { payload?: WorkbuddyPluginPayload; reason?: string } {
  for (const root of [path.join(pluginDir, 'workbuddy-adapter', 'plugin'), path.join(runtimeAdapterDir, 'plugin')]) {
    const manifestPath = path.join(root, '.codebuddy-plugin', 'plugin.json');
    const hooksPath = path.join(root, 'hooks', 'hooks.json');
    if (!existsSync(manifestPath) || !existsSync(hooksPath)) continue;
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    } catch {
      return { reason: `workbuddy_plugin_manifest_unparsable: ${manifestPath} is not valid JSON. Refusing to register a plugin whose identity cannot be verified.` };
    }
    if (!isRecord(manifest) || manifest.name !== WORKBUDDY_PLUGIN_NAME) {
      return { reason: `workbuddy_plugin_manifest_invalid: ${manifestPath} must declare name "${WORKBUDDY_PLUGIN_NAME}" (got ${isRecord(manifest) ? JSON.stringify(manifest.name) : 'unparsable manifest'}).` };
    }
    if (!isSafePluginVersion(manifest.version)) {
      return { reason: `workbuddy_plugin_version_invalid: ${manifestPath} must declare a safe single-segment semantic version.` };
    }
    let hooks: unknown;
    try {
      hooks = JSON.parse(readFileSync(hooksPath, 'utf-8'));
    } catch {
      return { reason: `workbuddy_plugin_hooks_unparsable: ${hooksPath} is not valid JSON. Refusing to register a plugin whose hook wiring cannot be verified.` };
    }
    if (!isRecord(hooks) || !isRecord(hooks.hooks)) {
      return { reason: `workbuddy_plugin_hooks_invalid: ${hooksPath} must contain a "hooks" object (frozen manifest-facts shape).` };
    }
    // Plugin-root discovery is the WorkBuddy skill delivery boundary. Do not
    // register an old hook-only payload as a complete install.
    for (const skill of WORKBUDDY_REQUIRED_SKILLS) {
      const skillPath = path.join(root, 'skills', skill, 'SKILL.md');
      try {
        if (readFileSync(skillPath, 'utf-8').trim().length > 0) continue;
      } catch { /* Missing/unreadable required skills fail before registration. */ }
      return { reason: `workbuddy_plugin_skill_missing: required nonempty skill ${skillPath}. Reinstall with a complete WorkBuddy payload.` };
    }
    if (!existsSync(path.join(root, 'scripts', 'pd-control.cjs'))) {
      return { reason: `workbuddy_plugin_control_missing: ${root} must ship scripts/pd-control.cjs for the pd-disable skill.` };
    }
    const { version } = manifest;
    return { payload: { pluginDir: root, version, defaultEnabled: manifest.defaultEnabled === true } };
  }
  return {
    reason: `workbuddy_adapter_payload_missing: no WorkBuddy plugin skeleton found (looked for workbuddy-adapter/plugin/.codebuddy-plugin/plugin.json under the installer payload and ${runtimeAdapterDir}). The @principles/workbuddy-adapter component is not part of this installer build.`,
  };
}

// ─── Install manifest merge (hosts ∪ workbuddy, workspaces ∪ governance) ────

/** Read install.json preserving unknown keys (PRI-709 P0-1 merge semantics). */
function readInstallJsonRecord(manifestPath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Merge 'workbuddy' + the governance workspace into ~/.pd/install.json.
 *
 * Set-union semantics: existing hosts (codex/openclaw) and workspaces are
 * always preserved; unknown top-level keys (the update side owns
 * channel/autoCheck/releaseMetadataUrl — PRI-709 P0-1) are carried through.
 * Malformed existing manifest → hard stop, zero modification.
 */
function mergeWorkbuddyIntoInstallManifestLocked(
  manifestPath: string,
  governanceDir: string,
  atomicReplace: typeof atomicReplaceTextFile = atomicReplaceTextFile,
): { ok: true; writtenContent: string } | { ok: false; reason: string; nextAction: string; committed?: boolean; writtenContent?: string } {
  let current: unknown;
  let existed = false;
  try {
    current = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    existed = true;
  } catch (error) {
    if (existsSync(manifestPath)) {
      return {
        ok: false,
        reason: `install_manifest_unparsable: ${manifestPath} exists but is not valid JSON (${error instanceof Error ? error.message : String(error)}). No write was performed.`,
        nextAction: `Repair or remove ~/.pd/install.json manually, then re-run the installer.`,
      };
    }
  }
  const parsed = parseInstallManifest(current);
  if (existed && current !== undefined && !parsed.manifest) {
    return {
      ok: false,
      reason: `install_manifest_malformed: ${parsed.error ?? 'unknown'}. No write was performed.`,
      nextAction: `Repair ~/.pd/install.json (layoutVersion ${INSTALL_LAYOUT_VERSION}, mode canonical, hosts array) and re-run.`,
    };
  }
  // Persisted hosts carry forward unknown registrations too
  // (installManifestHostsForPersist) — rebuilding from parsed.manifest.hosts
  // alone would silently unregister a host this reader version does not know.
  const hosts: string[] = [...new Set([...installManifestHostsForPersist(parsed.manifest), 'workbuddy'])];
  const workspaces = mergeInstallManifestWorkspaces(parsed.manifest, governanceDir);
  let existingRecord: Record<string, unknown> = {};
  if (existed) {
    const raw = readInstallJsonRecord(manifestPath);
    if (raw !== undefined) existingRecord = raw;
  }
  const payload: Record<string, unknown> = {
    ...existingRecord,
    layoutVersion: INSTALL_LAYOUT_VERSION,
    mode: 'canonical',
    hosts,
    workspaces,
  };
  const writtenContent = JSON.stringify(payload, null, 2) + '\n';
  try {
    mkdirSync(path.dirname(manifestPath), { recursive: true });
    // Atomic replace (temp + rename): a mid-write ENOSPC/EPERM must leave the
    // previous manifest intact. A committed rename followed by temp cleanup
    // failure is different: the new bytes are live and must enter compensation.
    atomicReplace(manifestPath, writtenContent);
    return { ok: true, writtenContent };
  } catch (error) {
    const committed = error instanceof AtomicReplaceCleanupError && error.committed;
    return {
      ok: false,
      reason: committed
        ? `install_manifest_write_committed_but_cleanup_failed: ${manifestPath} was already replaced (${error instanceof Error ? error.message : String(error)}).`
        : `install_manifest_write_failed: ${manifestPath} could not be written (${error instanceof Error ? error.message : String(error)}). The previous manifest was left unchanged.`,
      nextAction: committed
        ? `Check permissions on ~/.pd; the manifest was changed and must enter rollback before re-running the installer.`
        : `Check permissions on ~/.pd and re-run the installer.`,
      // The rename committed: these bytes ARE live. The caller MUST register
      // the write or compensation will leave a changed manifest behind (P1).
      ...(committed ? { committed: true, writtenContent } : {}),
    };
  }
}

/**
 * Whether the pd runtime INSTALLED on this machine can perform §8.4
 * handover/rollback manifest writes. The bundled pd resolves its own
 * `~/.pd/runtime/install-layout` copy, independent of the installer's npm
 * dep version — so "our dep predates the lock export" does NOT prove "no
 * ownership writer exists on this machine" (PRI-1282 review r7).
 */
type InstalledOwnershipCapability = 'pre_cohort' | 'cohort' | 'unverifiable';

function installedOwnershipCapability(): InstalledOwnershipCapability {
  const transitionModule = path.join(getHomeDir(), '.pd', 'runtime', 'install-layout', 'dist', 'background-execution-transition.js');
  let content: string;
  try {
    content = readFileSync(transitionModule, 'utf-8');
  } catch (error) {
    return errnoCode(error) === 'ENOENT' ? 'pre_cohort' : 'unverifiable';
  }
  return content.includes('withInstallManifestWriteLock') ? 'cohort' : 'pre_cohort';
}

function cohortWindowUnlockedWriteUnsafe(operation: string, capability: InstalledOwnershipCapability): { ok: false; reason: string; nextAction: string } {
  return {
    ok: false,
    reason: `install_manifest_lock_unavailable: the bundled @principles/install-layout predates the §8.4 manifest write lock while the installed runtime ${capability === 'cohort' ? 'IS ownership-capable' : 'capability could not be verified'} — an unlocked ${operation} could clobber an in-flight handover/rollback write. No write was performed.`,
    nextAction: 'Update @principles/install-layout to a release that exports withInstallManifestWriteLock, or re-run the installer once the dependency resolves to that cohort.',
  };
}

export function mergeWorkbuddyIntoInstallManifest(
  manifestPath: string,
  governanceDir: string,
  atomicReplace: typeof atomicReplaceTextFile = atomicReplaceTextFile,
): { ok: true; writtenContent: string } | { ok: false; reason: string; nextAction: string; committed?: boolean; writtenContent?: string } {
  // The manifest also carries §8.4 ownership records. Every read-modify-write
  // must join the same physical lock; an older dependency cohort without the
  // lock export is incompatible and must not write around the ownership CAS.
  const lock = installLayoutModule.withInstallManifestWriteLock;
  if (typeof lock !== 'function') {
    // An old installer dependency can coexist with a newer installed pd
    // runtime. Unlocked writes are safe only when that runtime is verifiably
    // pre-§8.4; otherwise it may be writing ownership concurrently.
    const capability = installedOwnershipCapability();
    if (capability !== 'pre_cohort') {
      return cohortWindowUnlockedWriteUnsafe('workbuddy.mergeInstallManifest', capability);
    }
    return mergeWorkbuddyIntoInstallManifestLocked(manifestPath, governanceDir, atomicReplace);
  }
  const locked = lock(
    { manifestPath, operation: 'workbuddy.mergeInstallManifest', context: governanceDir },
    () => mergeWorkbuddyIntoInstallManifestLocked(manifestPath, governanceDir, atomicReplace),
  );
  if (!locked.ok) {
    return {
      ok: false,
      reason: `install_manifest_lock_unavailable: ${locked.message}. No write was performed.`,
      nextAction: 'Wait for the in-flight manifest operation to finish and re-run the installer; the write is never done unlocked.',
    };
  }
  return locked.value;
}

/** Remove 'workbuddy' from manifest hosts (uninstall bookkeeping; workspaces/governance data preserved). */
function removeWorkbuddyFromInstallManifestHosts(
  manifestPath: string,
): { ok: true } | { ok: false; reason: string; nextAction: string } {
  if (!existsSync(manifestPath)) return { ok: true };
  const lock = installLayoutModule.withInstallManifestWriteLock;
  if (typeof lock !== 'function') {
    return {
      ok: false,
      reason: 'install_manifest_lock_unavailable: the installed @principles/install-layout does not expose the shared manifest lock; WorkBuddy was removed but the host registration remains.',
      nextAction: 'Update the installer/runtime cohort, then retry WorkBuddy uninstall to remove the stale host registration safely.',
    };
  }
  const write = (): void => {
    // Re-read inside the lock: bytes observed before the critical section are stale.
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    if (!isRecord(parsed) || !Array.isArray(parsed.hosts)) return;
    const hosts = parsed.hosts.filter((h): h is InstallHost => typeof h === 'string' && h !== 'workbuddy');
    const payload: Record<string, unknown> = { ...parsed, hosts };
    atomicReplaceTextFile(manifestPath, JSON.stringify(payload, null, 2) + '\n');
  };
  try {
    const locked = lock(
      { manifestPath, operation: 'workbuddy.removeFromInstallManifest', context: path.dirname(manifestPath) },
      write,
    );
    if (!locked.ok) {
      return {
        ok: false,
        reason: `install_manifest_lock_unavailable: ${locked.message}; WorkBuddy host registration was preserved.`,
        nextAction: 'Wait for the in-flight manifest operation to finish, then retry WorkBuddy uninstall.',
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `workbuddy_manifest_uninstall_write_failed: ${error instanceof Error ? error.message : String(error)}; the host registration was preserved.`,
      nextAction: 'Inspect ~/.pd/install.json and the manifest lock, then retry WorkBuddy uninstall.',
    };
  }
}

// ─── Feature flag override (config.yaml line-targeted edit) ─────────────────

const FEATURES_LINE = /^features:\s*(?:#.*)?$/;
const FEATURES_EMPTY_MAPPING_LINE = /^features:\s*\{\s*\}\s*(?:#.*)?$/;

/**
 * Registry-required category for the host.workbuddy flag entry. SSoT:
 * packages/principles-core/src/runtime/feature-flags/feature-flag-contract.ts
 * ({ id: 'host.workbuddy', category: 'quiet', ... }). The production config
 * validator (pd-config-validate) REJECTS feature entries without a category,
 * so an enabled-only override makes every hook invocation degrade (review R1).
 * tests/workbuddy-governance-chain.test.ts pins this literal against
 * DEFAULT_FEATURE_FLAGS to catch registry drift.
 */
const WORKBUDDY_FLAG_CATEGORY = 'quiet';

function stripYamlComment(line: string): string {
  const hash = line.indexOf('#');
  return (hash === -1 ? line : line.slice(0, hash)).trim();
}

function leadingSpaces(line: string): number {
  return /^ +/.exec(line)?.[0].length ?? 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const FLAG_EDIT_MANUAL_GUIDANCE =
  'Edit the governance config.yaml by hand: keep the block-style mapping and change only features.<key>.enabled (or add the key under the top-level features: mapping). The installer refuses whole-file rewrites so Owner comments and unknown fields survive.';

type LineEditResult = { ok: true; next: string } | { ok: false; reason: string; nextAction: string };

/** Half-open line range: [start, end). */
type LineRange = { start: number; end: number };

type FlagEditRequest = { flagId: string; enabled: boolean; category: string; configPath: string };

function failLineEdit(configPath: string, code: string, detail: string): LineEditResult {
  return {
    ok: false,
    reason: `${code}: ${detail} (${configPath}). No write was performed.`,
    nextAction: `${FLAG_EDIT_MANUAL_GUIDANCE} Affected file: ${configPath}.`,
  };
}

function inspectFeaturesHeader(lines: string[]): { index: number; style: 'block' | 'empty' | 'flow' } | null {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string' || !/^features:/.test(line)) continue;
    if (FEATURES_LINE.test(line)) return { index, style: 'block' };
    if (FEATURES_EMPTY_MAPPING_LINE.test(line)) return { index, style: 'empty' };
    return { index, style: 'flow' };
  }
  return null;
}

function findUnsafeYamlConstruct(lines: string[], start: number): { line: number; kind: string } | null {
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') break;
    const body = stripYamlComment(line);
    if (index > start && body.trim() === '') continue;
    if (index > start && !/^\s/.test(line)) break;
    if (/^\s*<<:/.test(body)) return { line: index, kind: 'YAML merge key (<<:)' };
    if (/(?:^|\s)&[A-Za-z0-9_]/.test(body)) return { line: index, kind: 'YAML anchor (&)' };
    if (/(?:^|\s)\*[A-Za-z0-9_]/.test(body)) return { line: index, kind: 'YAML alias (*)' };
  }
  return null;
}

function featuresBlockEnd(lines: string[], start: number): number {
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') return index;
    const body = line.trim();
    if (body === '' || body.startsWith('#')) continue;
    if (!/^\s/.test(line)) return index;
  }
  return lines.length;
}

function findKeyLineIndexes(lines: string[], range: LineRange, flagId: string): number[] {
  const indexes: number[] = [];
  for (let index = range.start + 1; index < range.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') break;
    if (stripYamlComment(line).trim() === `${flagId}:`) indexes.push(index);
  }
  return indexes;
}

/**
 * Detect a flag entry written inline (`flagId: { enabled: true }` or
 * `flagId: [ ... ]`) inside the features block. Such an entry has no
 * independent `enabled:` line to rewrite, so it is refused explicitly rather
 * than reported as an unparsable rewrite after a duplicate key is inserted.
 */
function findInlineFlagEntry(lines: string[], range: LineRange, flagId: string): number | null {
  const pattern = new RegExp(`^${escapeRegExp(flagId)}:\\s*[\\[{]`);
  for (let index = range.start + 1; index < range.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') break;
    if (pattern.test(stripYamlComment(line).trim())) return index;
  }
  return null;
}

function flagBlockEnd(lines: string[], keyIndex: number, keyIndent: number): number {
  for (let index = keyIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') return index;
    const body = line.trim();
    if (body === '' || body.startsWith('#')) continue;
    if (leadingSpaces(line) <= keyIndent) return index;
  }
  return lines.length;
}

function childIndentOf(lines: string[], keyIndex: number, options: { end: number; keyIndent: number }): number {
  for (let index = keyIndex + 1; index < options.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') continue;
    const body = line.trim();
    if (body === '' || body.startsWith('#')) continue;
    const indent = leadingSpaces(line);
    if (indent > options.keyIndent) return indent;
  }
  return options.keyIndent + 2;
}

/**
 * Infer the child indentation used by an existing features block, so a
 * missing flag is inserted in the file's own style (2, 4, 6 spaces …) instead
 * of a guessed `key + 2`. Returns null when the block has no nested content to
 * learn from.
 */
function inferChildIndent(lines: string[], range: LineRange, keyIndent: number): number | null {
  let parentIndent: number | null = null;
  for (let index = range.start; index < range.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') continue;
    const body = line.trim();
    if (body === '' || body.startsWith('#')) continue;
    const indent = leadingSpaces(line);
    if (parentIndent !== null && indent > parentIndent) return indent;
    parentIndent = indent === keyIndent ? indent : null;
  }
  return null;
}

function findFieldIndexes(lines: string[], range: LineRange, options: { field: string; indent: number }): number[] {
  const pattern = new RegExp(`^ {${options.indent}}${escapeRegExp(options.field)}:(\\s|$)`);
  const indexes: number[] = [];
  for (let index = range.start; index < range.end; index += 1) {
    const line = lines[index];
    if (typeof line !== 'string') continue;
    if (pattern.test(line)) indexes.push(index);
  }
  return indexes;
}

function rewriteScalarLine(line: string, field: string, value: string): string | null {
  const match = new RegExp(`^(\\s*)${escapeRegExp(field)}:(\\s*)(.*)$`).exec(line);
  if (!match) return null;
  const remainder = match[3] ?? '';
  const hash = remainder.indexOf('#');
  const comment = hash === -1 ? '' : remainder.slice(hash);
  const valuePart = hash === -1 ? remainder : remainder.slice(0, hash);
  const trailing = /\s*$/.exec(valuePart)?.[0] ?? '';
  const rawValue = valuePart.trim();
  if (rawValue === '') return null;
  if (/^(?:~|null|Null|NULL)$/.test(rawValue)) return null;
  const quoted = /^(['"])([^'"]*)(['"])$/.exec(rawValue);
  const quote = quoted ? quoted[1] : '';
  return `${match[1]}${field}:${match[2]}${quote}${value}${quote}${trailing}${comment}`;
}

/**
 * Locate `features.<flagId>` in block-style YAML and rewrite ONLY its
 * `enabled` line (plus, when missing, its registry `category` line). Every
 * byte outside the flag block is verified unchanged before writing; anything
 * the editor cannot locate safely fails closed instead of falling back to a
 * whole-file `yaml.dump` (which would drop Owner comments).
 *
 * KNOWN LIMITATIONS (all fail closed, never rewritten; the first two are
 * rejected by the YAML parse that runs before any edit):
 * - tab-based indentation (invalid YAML);
 * - any config that does not parse;
 * - `features:` or the flag entry written in flow style (`{ ... }` / `[ ... ]`);
 * - YAML anchors, aliases or merge keys (`&`, `*`, `<<:`) inside features;
 * - a flag appearing twice, or the same field twice inside one flag block;
 * - a field that is not a scalar (`enabled`/`category` written as a nested map).
 */
function applyFeatureFlagLineEdit(raw: string, request: FlagEditRequest): LineEditResult {
  const { flagId, enabled, category, configPath } = request;
  // Preserve the file's own line ending: inserting "\n" into a CRLF config
  // would change every following byte's neighbourhood (mixed EOL).
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(eol);

  const header = inspectFeaturesHeader(lines);
  if (header?.style === 'flow') {
    return failLineEdit(configPath, 'config_features_flow_style', 'the top-level features: mapping is written inline (flow style)');
  }
  if (header) {
    const unsafe = findUnsafeYamlConstruct(lines, header.index);
    if (unsafe !== null) {
      return failLineEdit(configPath, 'config_yaml_anchor_or_merge_key', `${unsafe.kind} at line ${unsafe.line + 1}`);
    }
  }

  const featuresStart = header?.index ?? lines.length;
  const featuresEnd = header ? featuresBlockEnd(lines, header.index) : lines.length;
  const featuresRange: LineRange = { start: featuresStart, end: featuresEnd };
  if (header) {
    const inline = findInlineFlagEntry(lines, featuresRange, flagId);
    if (inline !== null) {
      return failLineEdit(configPath, 'config_flag_flow_style', `features.${flagId} is written inline at line ${inline + 1}`);
    }
  }
  const keyIndexes = header ? findKeyLineIndexes(lines, featuresRange, flagId) : [];
  if (keyIndexes.length > 1) {
    return failLineEdit(configPath, 'config_flag_block_ambiguous', `features.${flagId} appears ${keyIndexes.length} times`);
  }

  let working: string[];
  let allowedStart: number;
  let allowedEnd: number;

  if (keyIndexes.length === 1) {
    const [keyIndex] = keyIndexes;
    const keyLine = keyIndex === undefined ? undefined : lines[keyIndex];
    if (keyIndex === undefined || keyLine === undefined) {
      return failLineEdit(configPath, 'config_flag_block_ambiguous', `features.${flagId} could not be located`);
    }
    const keyIndent = leadingSpaces(keyLine);
    const blockEnd = flagBlockEnd(lines, keyIndex, keyIndent);
    const childIndent = childIndentOf(lines, keyIndex, { end: blockEnd, keyIndent });
    working = [...lines];

    const enabledIndexes = findFieldIndexes(working, { start: keyIndex + 1, end: blockEnd }, { field: 'enabled', indent: childIndent });
    if (enabledIndexes.length > 1) {
      return failLineEdit(configPath, 'config_flag_field_duplicate', `features.${flagId}.enabled appears ${enabledIndexes.length} times`);
    }
    const [existingEnabled] = enabledIndexes;
    let enabledIndex: number;
    if (existingEnabled !== undefined) {
      const enabledLine = working[existingEnabled];
      const rewritten = typeof enabledLine === 'string' ? rewriteScalarLine(enabledLine, 'enabled', String(enabled)) : null;
      if (rewritten === null) {
        return failLineEdit(configPath, 'config_flag_field_unsupported', `features.${flagId}.enabled is not a scalar boolean`);
      }
      working[existingEnabled] = rewritten;
      enabledIndex = existingEnabled;
    } else {
      enabledIndex = keyIndex + 1;
      working.splice(enabledIndex, 0, `${' '.repeat(childIndent)}enabled: ${enabled}`);
    }

    const blockEndAfterInsert = flagBlockEnd(working, keyIndex, keyIndent);
    const categoryIndexes = findFieldIndexes(working, { start: keyIndex + 1, end: blockEndAfterInsert }, { field: 'category', indent: childIndent });
    if (categoryIndexes.length > 1) {
      return failLineEdit(configPath, 'config_flag_field_duplicate', `features.${flagId}.category appears ${categoryIndexes.length} times`);
    }
    const [existingCategory] = categoryIndexes;
    if (existingCategory !== undefined) {
      const categoryLine = working[existingCategory];
      const rewritten = typeof categoryLine === 'string' ? rewriteScalarLine(categoryLine, 'category', category) : null;
      if (rewritten === null) {
        return failLineEdit(configPath, 'config_flag_field_unsupported', `features.${flagId}.category is not a scalar string`);
      }
      working[existingCategory] = rewritten;
    } else {
      working.splice(enabledIndex + 1, 0, `${' '.repeat(childIndent)}category: ${category}`);
    }

    allowedStart = keyIndex;
    allowedEnd = blockEnd;
  } else if (header === null) {
    working = [
      ...lines,
      'features:',
      `  ${flagId}:`,
      `    enabled: ${enabled}`,
      `    category: ${category}`,
    ];
    allowedStart = lines.length;
    allowedEnd = lines.length;
  } else {
    working = [...lines];
    let keyIndent = 2;
    const firstChild = working.slice(header.index + 1, featuresEnd).find((line) => {
      if (typeof line !== 'string') return false;
      const body = line.trim();
      return body !== '' && !body.startsWith('#');
    });
    if (typeof firstChild === 'string') keyIndent = leadingSpaces(firstChild);
    const childIndent = inferChildIndent(working, { start: header.index + 1, end: featuresEnd }, keyIndent) ?? keyIndent + 2;
    const insertAt = header.index + 1;
    if (header.style === 'empty') working[header.index] = 'features:';
    working.splice(
      insertAt,
      0,
      `${' '.repeat(keyIndent)}${flagId}:`,
      `${' '.repeat(childIndent)}enabled: ${enabled}`,
      `${' '.repeat(childIndent)}category: ${category}`,
    );
    allowedStart = header.style === 'empty' ? header.index : insertAt;
    allowedEnd = header.style === 'empty' ? header.index + 1 : insertAt;
  }

  const next = working.join(eol);
  const prefix = lines.slice(0, allowedStart).join(eol);
  const suffix = lines.slice(allowedEnd).join(eol);
  if (!next.startsWith(prefix) || !next.endsWith(suffix)) {
    return failLineEdit(configPath, 'config_edit_out_of_scope', `bytes outside features.${flagId} would change`);
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(next);
  } catch {
    return failLineEdit(configPath, 'config_rewrite_invalid', `the edited YAML no longer parses`);
  }
  const features = isRecord(parsed) ? parsed.features : undefined;
  const entry = isRecord(features) ? features[flagId] : undefined;
  if (!isRecord(entry) || entry.enabled !== enabled || entry.category !== category) {
    return failLineEdit(configPath, 'config_rewrite_verification_failed', `features.${flagId} did not round-trip to enabled=${String(enabled)}, category=${category}`);
  }

  return { ok: true, next };
}

export type FlagOverrideResult = { ok: true; configPath: string; enabled: boolean } | { ok: false; reason: string; nextAction: string };

/**
 * Enable/disable `features.host.workbuddy.enabled` in the GOVERNANCE
 * workspace's .pd/config.yaml with a line-targeted edit (comments and unknown
 * keys preserved), creating a loader-valid config from the installer template
 * when absent. Atomic write; round-trip verified.
 */

/**
 * PRI-1064 (Owner directive 2026-10-31): governance is ON by default at
 * install time. The only state preserved as OFF is an EXPLICIT opt-out
 * (`enabled: false` the Owner wrote). A pre-existing config with sparse
 * flags (e.g. left by a failed install round) no longer silently keeps
 * governance off — the user saw "Install complete!" while every hook
 * skipped with host.workbuddy_disabled.
 * Both entries are validated and atomically committed in one file write;
 * an already-correct config is left byte-identical (no rewrite).
 *
 * 2026-11-05 (Owner decision): `workbuddy_live_keyword_pain` is written
 * `enabled: false` unconditionally. WorkBuddy has no persisted observation
 * writer, so the automatic keyword path can only end as `observation_only`
 * (an abandoned marker, never a Pain row). Leaving the flag ON made install
 * output claim an automatic capability that does not exist. The flag id stays
 * (it is part of the feature-flag contract and may exist in old configs), but
 * the installer never turns it on.
 */
export function ensureWorkbuddyGovernanceEnabled(
  governanceDir: string,
  options: { persist?: boolean; atomicReplace?: typeof atomicReplaceTextFile } = {},
): FlagOverrideResult & {
  hostExplicitOff: boolean;
  keywordExplicitOff: boolean;
  /** The keyword gate as it actually reads back after the migration. */
  keywordPainEnabled: boolean;
  changed: boolean;
  /** Exact content that became live (success OR committed-cleanup failure). */
  writtenContent?: string;
  /** True when the rename committed but temp-dir cleanup failed: this IS a write. */
  committed?: boolean;
  /** Present on a committed-cleanup failure so the caller can register the write. */
  configPath?: string;
} {
  const persist = options.persist !== false;
  const atomicReplace = options.atomicReplace ?? atomicReplaceTextFile;
  const configPath = path.join(governanceDir, '.pd', 'config.yaml');
  let rawText: string;
  try { rawText = readFileSync(configPath, 'utf-8'); }
  catch {
    return {
      ok: false,
      reason: 'fresh_workbuddy_config_unreadable',
      nextAction: `Fix the YAML by hand (the installer never rewrites the whole file), then retry. Affected file: ${configPath}.`,
      hostExplicitOff: false,
      keywordExplicitOff: false,
      keywordPainEnabled: false,
      changed: false,
    };
  }
  let raw: unknown;
  try { raw = yaml.load(rawText); }
  catch {
    return {
      ok: false,
      reason: 'fresh_workbuddy_config_unreadable',
      nextAction: `Fix the YAML by hand (the installer never rewrites the whole file), then retry. Affected file: ${configPath}.`,
      hostExplicitOff: false,
      keywordExplicitOff: false,
      keywordPainEnabled: false,
      changed: false,
    };
  }
  if (!isRecord(raw) || !isRecord(raw.features)) {
    return { ok: false, reason: 'fresh_workbuddy_features_invalid', nextAction: 'Governance config needs a features mapping.', hostExplicitOff: false, keywordExplicitOff: false, keywordPainEnabled: false, changed: false };
  }
  const oldHost = raw.features['host.workbuddy'];
  const oldKeyword = raw.features.workbuddy_live_keyword_pain;
  const hostExplicitOff = isRecord(oldHost) && oldHost.enabled === false;
  const keywordExplicitOff = isRecord(oldKeyword) && oldKeyword.enabled === false;
  // Read-only mode (`status`): report the gates the config ACTUALLY holds and
  // never write. A flag that is absent is OFF (the registry default), never the
  // install-time projection — guessing ON would misreport a config that does
  // not set the gate. The install path keeps its migration below.
  if (!persist) {
    return {
      ok: true, configPath,
      enabled: isRecord(oldHost) && oldHost.enabled === true,
      hostExplicitOff, keywordExplicitOff,
      keywordPainEnabled: isRecord(oldKeyword) && oldKeyword.enabled === true, changed: false,
    };
  }
  const alreadyCorrect = isRecord(oldHost) && oldHost.enabled === !hostExplicitOff && oldHost.category === WORKBUDDY_FLAG_CATEGORY
    && isRecord(oldKeyword) && oldKeyword.enabled === false && oldKeyword.category === WORKBUDDY_FLAG_CATEGORY;
  if (alreadyCorrect) {
    return { ok: true, configPath, enabled: !hostExplicitOff, hostExplicitOff, keywordExplicitOff, keywordPainEnabled: false, changed: false };
  }

  // Line-targeted edits: only the two flag blocks change; every comment,
  // unknown feature and unrelated byte outside them is verified unchanged.
  const edits: { flagId: string; enabled: boolean }[] = [
    { flagId: 'host.workbuddy', enabled: !hostExplicitOff },
    { flagId: 'workbuddy_live_keyword_pain', enabled: false },
  ];
  let next = rawText;
  for (const edit of edits) {
    const outcome = applyFeatureFlagLineEdit(next, {
      flagId: edit.flagId,
      enabled: edit.enabled,
      category: WORKBUDDY_FLAG_CATEGORY,
      configPath,
    });
    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason, nextAction: outcome.nextAction, hostExplicitOff, keywordExplicitOff, keywordPainEnabled: false, changed: false };
    }
    ({ next } = outcome);
  }

  // The summary must report the gate that the config ACTUALLY holds, not the
  // value we intended to write. `applyFeatureFlagLineEdit` has already parsed
  // `next` successfully, so this read only feeds the summary.
  const finalParsed: unknown = yaml.load(next);
  const finalFeatures = isRecord(finalParsed) ? finalParsed.features : undefined;
  const finalKeyword = isRecord(finalFeatures) ? finalFeatures.workbuddy_live_keyword_pain : undefined;
  const keywordPainEnabled = isRecord(finalKeyword) && finalKeyword.enabled === true;

  try {
    atomicReplace(configPath, next);
  } catch (error) {
    // COMMITTED-BUT-CLEANUP-FAILED is a real write: the new bytes are live.
    // Reporting a plain "write failed" here would leave the changed config out
    // of the transaction, so compensation would never restore it (P1).
    if (error instanceof AtomicReplaceCleanupError && error.committed) {
      return {
        ok: false, configPath,
        reason: `fresh_workbuddy_flag_write_committed_but_cleanup_failed: ${error.message}`,
        nextAction: 'Repair config storage and retry; the governance config was already changed and must be rolled back.',
        hostExplicitOff, keywordExplicitOff, keywordPainEnabled,
        changed: true, committed: true, writtenContent: next,
      };
    }
    return { ok: false, reason: 'fresh_workbuddy_flag_write_failed', nextAction: 'Repair config storage and retry.', hostExplicitOff, keywordExplicitOff, keywordPainEnabled, changed: false };
  }
  return { ok: true, configPath, enabled: !hostExplicitOff, hostExplicitOff, keywordExplicitOff, keywordPainEnabled, changed: true, writtenContent: next };
}

/**
 * The single plugin-state judgment: registration (registry) and enablement
 * (settings) are INDEPENDENT facts and neither may be inferred from the other
 * (OD-03). Extracted so the install path and the read-only `status` path share
 * exactly one implementation.
 */
export function readWorkbuddyPluginState(p: WorkbuddyPaths): HostPluginStateSummary {
  // Pinned mirror of install-layout's interpretWorkbuddyPluginState — the
  // shared judgment pd-cli health applies. A CI parity test
  // (workbuddy-plugin-state-parity.test.ts) pins the two implementations to
  // identical outputs on a fixture matrix; a runtime import cannot exist
  // here because the packaged installer must keep loading against the
  // PUBLISHED install-layout (registry-parity smoke, PRI-669/RF-02; the
  // release-intent guard N-version forbids raising the version floor in a
  // normal PR).
  const registry = readHostJsonFile(p.registryPath);
  const registered = registry.ok && registry.existed && isRecord(registry.value.plugins)
    ? Object.hasOwn(registry.value.plugins, WORKBUDDY_PLUGIN_KEY)
    : false;
  const settings = readHostJsonFile(p.settingsPath);
  const enabledPlugins = settings.ok && isRecord(settings.value?.enabledPlugins) ? settings.value.enabledPlugins : undefined;
  const raw = enabledPlugins === undefined ? undefined : enabledPlugins[WORKBUDDY_PLUGIN_KEY];
  return {
    registered,
    registryReadable: registry.ok,
    enabled: typeof raw === 'boolean' ? raw : null,
  };
}

/**
 * Read-only host state projection for the installer's `status` command.
 *
 * It reports the SAME three independent facts the install summary reports —
 * registry presence, enablement, governance gates — and is rendered by the
 * SAME authority (`formatHostStateSummary`). It never writes: an unreadable
 * source becomes UNKNOWN/UNREADABLE, never a guessed value.
 */
export function readWorkbuddyHostState(homeDir: string): HostStateSummaryResult {
  const p = resolveWorkbuddyPaths(homeDir);
  const pluginState = readWorkbuddyPluginState(p);
  const governance = ensureWorkbuddyGovernanceEnabled(p.governanceDir, { persist: false });
  if (!governance.ok) {
    const configPath = path.join(p.governanceDir, '.pd', 'config.yaml');
    return {
      success: true,
      hostId: 'workbuddy',
      pluginState,
      governance: {
        enabled: false,
        explicitOptOut: false,
        configPath,
        readable: false,
        unreadableReason: `${governance.reason} (${configPath})`,
      },
    };
  }
  return {
    success: true,
    hostId: 'workbuddy',
    pluginState,
    governance: {
      enabled: governance.enabled,
      explicitOptOut: governance.hostExplicitOff,
      keywordPainEnabled: governance.keywordPainEnabled,
      configPath: governance.configPath,
      readable: true,
    },
  };
}

/**
 * PRI-1064 review: the install summary must state the governance gate
 * truthfully.
 *
 * 2026-11-05 (Owner decision): WorkBuddy has no persisted observation writer,
 * so automatic Pain detection is UNSUPPORTED there — every keyword candidate
 * ends as `observation_only` and is never persisted. The summary therefore
 * NEVER reports keyword Pain as ON; it states the actual intake path (the
 * explicit `PD记录痛苦：` prefix) instead. Reporting the keyword gate as ON was
 * a false capability claim of exactly the kind this change set out to remove.
 */
export function describeGovernanceDefaults(
  state: { hostExplicitOff: boolean; keywordExplicitOff: boolean; changed: boolean } | null,
  governanceDir: string,
): string {
  if (state === null) {
    return ` Governance flag state is UNKNOWN — no governance config exists at ${governanceDir} (run "pd runtime init --workspace ${governanceDir}", then re-run the installer).`;
  }
  const manualIntake = 'Automatic Pain detection is not available in WorkBuddy; record pain with the explicit prefix "PD记录痛苦：".';
  if (state.hostExplicitOff) {
    return ` WorkBuddy governance is OFF — your explicit opt-out (features.host.workbuddy.enabled=false) was preserved; four-term keyword Pain detection is OFF${state.keywordExplicitOff ? ' (the OFF setting was preserved)' : ' (automatic detection is unavailable in WorkBuddy, so it is kept OFF)'}. ${manualIntake}`;
  }
  const hostState = ` WorkBuddy governance is ON${state.changed ? ' (enabled by this install)' : ' (already enabled)'} — this flag only acts through the plugin/hook channel, so it has no effect until the plugin is enabled in WorkBuddy`;
  const keywordState = state.keywordExplicitOff
    ? 'four-term keyword Pain detection is OFF — the OFF setting was preserved (an explicit Owner opt-out is never overridden)'
    : 'four-term keyword Pain detection is OFF — automatic detection is unavailable in WorkBuddy, so it is kept OFF';
  return `${hostState}; ${keywordState}. ${manualIntake}`;
}

/**
 * Generic line-targeted flag editor (flag id + registry category are
 * parameters). Writes only the flag's `enabled`/`category` lines, keeps every
 * other byte intact, and fails closed when the block cannot be located safely.
 */
export function setWorkbuddyFeatureFlag(
  governanceDir: string,
  flag: { flagId: string; enabled: boolean; category: string },
): FlagOverrideResult {
  const { flagId, enabled, category } = flag;
  const configDir = path.join(governanceDir, '.pd');
  const configPath = path.join(configDir, 'config.yaml');
  let raw: string;
  if (existsSync(configPath)) {
    try {
      raw = readFileSync(configPath, 'utf-8');
    } catch (error) {
      return { ok: false, reason: `config_read_failed: ${configPath} (${error instanceof Error ? error.message : String(error)})`, nextAction: 'Fix file permissions and retry.' };
    }
    // A config that cannot parse is a hard stop (rc-3) — never edited blind.
    try {
      yaml.load(raw);
    } catch (error) {
      return {
        ok: false,
        reason: `config_unparsable: ${configPath} is not valid YAML (${error instanceof Error ? error.message : String(error)}). No write was performed.`,
        nextAction: 'Fix or delete the malformed config.yaml by hand, then retry.',
      };
    }
  } else {
    raw = generateConfigYamlContent();
  }

  const outcome = applyFeatureFlagLineEdit(raw, { flagId, enabled, category, configPath });
  if (!outcome.ok) return outcome;

  try {
    mkdirSync(configDir, { recursive: true });
    atomicReplaceTextFile(configPath, outcome.next);
  } catch (error) {
    return { ok: false, reason: `config_write_failed: ${configPath} (${error instanceof Error ? error.message : String(error)})`, nextAction: 'Fix permissions/free the file and retry.' };
  }
  return { ok: true, configPath, enabled };
}

export function setWorkbuddyGovernanceFlag(governanceDir: string, enabled: boolean): FlagOverrideResult {
  return setWorkbuddyFeatureFlag(governanceDir, { flagId: 'host.workbuddy', enabled, category: WORKBUDDY_FLAG_CATEGORY });
}

/** Read the explicit host.workbuddy override state (null = no explicit override → registry default OFF). */
export function readWorkbuddyGovernanceFlagOverride(governanceDir: string): boolean | null {
  const configPath = path.join(governanceDir, '.pd', 'config.yaml');
  if (!existsSync(configPath)) return null;
  try {
    const parsed: unknown = yaml.load(readFileSync(configPath, 'utf-8'));
    if (!isRecord(parsed) || !isRecord(parsed.features)) return null;
    const entry = parsed.features['host.workbuddy'];
    if (!isRecord(entry) || typeof entry.enabled !== 'boolean') return null;
    return entry.enabled;
  } catch {
    return null;
  }
}

// ─── Governance LLM runtime profile (round-3 remediation P1) ────────────────

/**
 * Profile id the installer writes — the same id `generateConfigYamlContent`
 * pre-fills for the project config (Fix-4 shape), so the WorkBuddy governance
 * profile and the other hosts' project profile have ONE shape.
 */
const GOVERNANCE_PROFILE_ID = 'pd.default';

type GovernanceProfileApplyResult =
  | {
    ok: true;
    configPath: string;
    writtenContent: string;
    profileId: string;
    /** The model actually written (explicit, preserved, or per-provider default). */
    model: string;
    /** Agents whose EXPLICIT per-agent runtimeProfile still points elsewhere
     *  after the override (legacy init rows / Owner rows). Reported, never
     *  silently overridden (round-4 S1). */
    pendingAgents: string[];
  }
  | {
    ok: false;
    reason: string;
    nextAction: string;
    /** True when the rename committed but temp-dir cleanup failed: bytes ARE live. */
    committed?: boolean;
    writtenContent?: string;
    configPath?: string;
  };

/**
 * Apply the install-collected LLM runtime profile (--provider/--api-key-env/
 * --model/--base-url) to the GOVERNANCE workspace's .pd/config.yaml — the
 * single config the WorkBuddy worker/console/hook chain reads (round-3 P1:
 * the main installer previously wrote the profile into the PROJECT
 * config.yaml while this host's governance workspace kept the runtime-init
 * defaults, so the diagnostician had no usable profile).
 *
 * Semantics (frozen remediation contract):
 * - explicit install profile ⇒ override `runtimeProfiles.pd.default` (same
 *   write shape as generateConfigYamlContent; unknown extra fields of an
 *   existing pd.default such as baseUrl/maxTokens are preserved) and point
 *   `internalAgents.defaultRuntime` + the diagnostician binding at it.
 *   Other profiles and every other agent binding are preserved; the
 *   diagnostician's `enabled` kill switch is never touched (PRI-638: Owner
 *   capability authority stays with the Owner).
 * - Model (round-4 S2): an explicit non-empty --model wins; when --model is
 *   omitted, an existing non-empty pd.default model is PRESERVED
 *   (existing-coverage contract) and otherwise the shared per-provider
 *   default (resolveDefaultModelForProvider) is applied so the profile is
 *   genuinely ready. An explicit BLANK --model fails loud — it never passes
 *   validation and never writes an empty model.
 * - Pending-config honesty (round-4 S1): agents whose EXPLICIT per-agent
 *   runtimeProfile still points elsewhere after the override (legacy init
 *   rows indistinguishable from Owner choices) are returned as
 *   `pendingAgents` for the installer result — kept as-is, never silently
 *   rebound.
 * - Only `apiKeyEnv` (an environment variable NAME) is ever written — no key
 *   material reaches config, logs or errors.
 * - The leading comment header of the existing config is preserved; the
 *   rewrite carries an explicit installer marker so the provenance of the
 *   override stays observable. (Inline comments inside the rewritten nested
 *   blocks cannot survive a parse-mutate-dump edit; the previous content is
 *   only ever replaced atomically AFTER a full round-trip verification.)
 * - Round-trip verified loader-grade (JSON_SCHEMA parse + non-empty
 *   provider/model/apiKeyEnv + binding assertions) BEFORE the atomic replace;
 *   any mismatch or write failure leaves the file untouched and fails the
 *   install loudly (rc-3/rc-9).
 *
 * Module-private: the only writer/reader is install() below (step 6.5); the
 * regression suite exercises it through the REAL install() boundary.
 */
function applyWorkbuddyGovernanceRuntimeProfile(
  governanceDir: string,
  profile: { readonly provider?: string; readonly model?: string; readonly apiKeyEnv?: string; readonly baseUrl?: string },
  atomicReplace: typeof atomicReplaceTextFile = atomicReplaceTextFile,
): GovernanceProfileApplyResult {
  // rc-1/rc-3: validate here — upstream CLI validation is not trusted as a
  // substitute for a guard at the write boundary.
  const provider = typeof profile.provider === 'string' ? profile.provider.trim() : '';
  const apiKeyEnv = typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv.trim() : '';
  if (provider.length === 0 || apiKeyEnv.length === 0) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid: --provider/--api-key-env must both be non-empty (got provider=${JSON.stringify(provider || undefined)}, apiKeyEnv=${JSON.stringify(apiKeyEnv || undefined)}).`,
      nextAction: 'Re-run the installer with both --provider <openai|anthropic|deepseek> and --api-key-env <ENV_VAR_NAME>.',
    };
  }
  // Round-4 R3 / round-5 S3: an explicit --base-url must be a usable http(s)
  // endpoint — pi-ai treats its PRESENCE as "custom endpoint, skip the model
  // catalog", so a junk value would silently break every governance LLM call.
  // EXPLICIT blank fails loud (same rule as blank --model); validity is real
  // URL parsing via the ONE shared validation (a prefix regex let `https://`
  // through — round-5 independent repro round5-badurl-results.json).
  const baseUrlRaw = typeof profile.baseUrl === 'string' ? profile.baseUrl : undefined;
  const baseUrl = baseUrlRaw !== undefined ? baseUrlRaw.trim() : '';
  if (baseUrlRaw !== undefined && baseUrl.length === 0) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid: --base-url was given but blank. Pass a valid http(s) endpoint URL, or omit --base-url to use the provider default.`,
      nextAction: 'Re-run the installer with --base-url <https endpoint> (or omit it).',
    };
  }
  if (baseUrl.length > 0 && !isValidHttpBaseUrl(baseUrl)) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid: --base-url "${baseUrl}" is not a valid http(s) URL with a hostname.`,
      nextAction: 'Re-run the installer with --base-url <https endpoint> (or omit it to use the provider default).',
    };
  }
  // Round-4 S2: a blank --model is an EXPLICIT invalid value — reject it
  // instead of silently treating it as omitted (an empty written model would
  // fail the resolver later with needs_setup).
  if (typeof profile.model === 'string' && profile.model.trim().length === 0) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid: --model was given but blank. Pass a non-empty model id, or omit --model to keep the existing configured model (or apply the per-provider default).`,
      nextAction: 'Re-run the installer with --model <model-id> (or without --model).',
    };
  }
  const modelArg = typeof profile.model === 'string' ? profile.model.trim() : '';

  const configPath = getConfigYamlPath(governanceDir);
  if (!existsSync(configPath)) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_read_failed: ${configPath} does not exist after governance initialization.`,
      nextAction: `Re-run the installer; if it repeats, run "pd runtime init --confirm --workspace ${governanceDir}" manually to see the underlying error.`,
    };
  }
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf-8');
  } catch (error) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_read_failed: ${configPath} (${error instanceof Error ? error.message : String(error)}).`,
      nextAction: 'Close other tools holding the config file, check permissions, then re-run the installer.',
    };
  }
  // A config that cannot parse is a hard stop (rc-3) — never edited blind.
  let parsed: unknown;
  try {
    parsed = yaml.load(raw);
  } catch (error) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_unparsable: ${configPath} is not valid YAML (${error instanceof Error ? error.message : String(error)}). No write was performed.`,
      nextAction: 'Fix or delete the malformed governance config.yaml, then re-run the installer.',
    };
  }
  // rc-2: structural guards with explicit narrowing — the sections the edit
  // touches must already exist (a loader-valid config always carries them).
  const configRecord = isRecord(parsed) ? parsed : undefined;
  const runtimeProfiles = configRecord !== undefined && isRecord(configRecord.runtimeProfiles) ? configRecord.runtimeProfiles : undefined;
  const internalAgents = configRecord !== undefined && isRecord(configRecord.internalAgents) ? configRecord.internalAgents : undefined;
  const agentBindings = internalAgents !== undefined && isRecord(internalAgents.agents) ? internalAgents.agents : undefined;
  if (runtimeProfiles === undefined || internalAgents === undefined || agentBindings === undefined) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_invalid_structure: ${configPath} is missing runtimeProfiles/internalAgents (the loader would reject it). No write was performed.`,
      nextAction: `Restore a loader-valid governance config ("pd runtime init --confirm --workspace ${governanceDir}" never overwrites an existing file — fix the sections manually), then re-run the installer.`,
    };
  }

  // Preserve unknown extra fields of an existing pd.default (baseUrl,
  // timeoutMs, maxTokens, …); the install-collected fields win.
  const existingProfile = isRecord(runtimeProfiles[GOVERNANCE_PROFILE_ID]) ? runtimeProfiles[GOVERNANCE_PROFILE_ID] : {};
  // Round-4 S2 model resolution: explicit --model wins; omitted → preserve
  // the existing valid model (existing-coverage contract); otherwise apply
  // the shared per-provider default. No path writes an empty model.
  const existingModel = typeof existingProfile.model === 'string' ? existingProfile.model.trim() : '';
  let model = modelArg;
  if (model.length === 0) {
    if (existingModel.length > 0) {
      model = existingModel;
    } else {
      model = resolveDefaultModelForProvider(provider);
      if (model.length === 0) {
        return {
          ok: false,
          reason: `workbuddy_governance_profile_model_unresolvable: --model was omitted and provider '${provider}' has no known default model.`,
          nextAction: 'Re-run the installer with --model <model-id> for the selected provider.',
        };
      }
    }
  }
  runtimeProfiles[GOVERNANCE_PROFILE_ID] = {
    ...existingProfile,
    type: 'pi-ai',
    provider,
    model,
    apiKeyEnv,
    // Custom endpoint only when collected; an existing pd.default.baseUrl
    // survives via the spread above when the arg is omitted.
    ...(baseUrl.length > 0 ? { baseUrl } : {}),
  };
  internalAgents.defaultRuntime = GOVERNANCE_PROFILE_ID;
  // Preserve the diagnostician's other binding fields (its `enabled` kill
  // switch stays Owner-authoritative — PRI-638 — never re-enabled here).
  const existingBinding = isRecord(agentBindings.diagnostician) ? agentBindings.diagnostician : {};
  agentBindings.diagnostician = { ...existingBinding, runtimeProfile: GOVERNANCE_PROFILE_ID };
  // Round-4 S1 pending-config honesty: agents whose EXPLICIT per-agent row
  // still points elsewhere (legacy init rows / Owner rows — indistinguishable
  // here, so never overridden) keep resolving to their own profile. Report
  // them; the installer result carries the honest state and the rebind path.
  // Data-driven from the config's own agents map — no second agent-name list.
  const pendingAgents = Object.keys(agentBindings).filter((name) => {
    const binding = agentBindings[name];
    return isRecord(binding)
      && typeof binding.runtimeProfile === 'string'
      && binding.runtimeProfile !== GOVERNANCE_PROFILE_ID;
  });

  // Preserve the leading comment header (the "single source of truth" banner
  // pd runtime init writes) and mark the installer override.
  const headerLines: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' && headerLines.length === 0) continue;
    if (trimmed.startsWith('#')) headerLines.push(line);
    else break;
  }
  const marker = '# runtimeProfiles.pd.default + internalAgents default/diagnostician binding written by the Principles Disciple installer (--provider/--api-key-env/--model/--base-url).';
  const body = yaml.dump(parsed, { lineWidth: -1, quoteStyle: 'double' });
  const next = headerLines.length > 0 ? `${headerLines.join('\n')}\n${marker}\n${body}` : `${marker}\n${body}`;

  // Round-trip verification, loader-grade: parse with the SAME schema the
  // production loader uses and assert exactly what the install promised
  // before anything touches the disk.
  let verify: unknown;
  try {
    verify = yaml.load(next, { schema: yaml.JSON_SCHEMA });
  } catch (error) {
    return {
      ok: false,
      reason: `workbuddy_governance_profile_rewrite_invalid: verification parse failed (${error instanceof Error ? error.message : String(error)}). Nothing was written.`,
      nextAction: 'Report this failure — the profile edit produced invalid YAML.',
    };
  }
  const verifiedRecord = isRecord(verify) ? verify : undefined;
  const verifiedProfiles = verifiedRecord !== undefined && isRecord(verifiedRecord.runtimeProfiles) ? verifiedRecord.runtimeProfiles : undefined;
  const verifiedInternal = verifiedRecord !== undefined && isRecord(verifiedRecord.internalAgents) ? verifiedRecord.internalAgents : undefined;
  const verifiedAgentBindings = verifiedInternal !== undefined && isRecord(verifiedInternal.agents) ? verifiedInternal.agents : undefined;
  const verifiedProfile = verifiedProfiles !== undefined ? verifiedProfiles[GOVERNANCE_PROFILE_ID] : undefined;
  const verifiedBinding = verifiedAgentBindings !== undefined ? verifiedAgentBindings.diagnostician : undefined;
  const verifyOk = isRecord(verifiedProfile)
    && verifiedProfile.type === 'pi-ai'
    && verifiedProfile.provider === provider && provider.length > 0
    && verifiedProfile.model === model && typeof model === 'string' && model.length > 0
    && verifiedProfile.apiKeyEnv === apiKeyEnv && apiKeyEnv.length > 0
    // A requested custom endpoint must survive the round trip (dropping it
    // would silently reintroduce provider catalog validation).
    && (baseUrl.length === 0 || verifiedProfile.baseUrl === baseUrl)
    && verifiedInternal !== undefined
    && verifiedInternal.defaultRuntime === GOVERNANCE_PROFILE_ID
    && isRecord(verifiedBinding)
    && verifiedBinding.runtimeProfile === GOVERNANCE_PROFILE_ID;
  if (!verifyOk) {
    return {
      ok: false,
      reason: 'workbuddy_governance_profile_rewrite_mismatch: round-trip verification did not observe the requested profile + binding. Nothing was written.',
      nextAction: 'Report this failure with the governance config.yaml content.',
    };
  }

  try {
    mkdirSync(path.dirname(configPath), { recursive: true });
    atomicReplace(configPath, next);
  } catch (error) {
    // A committed rename with a failed temp cleanup is NOT "left unchanged".
    // Surface the committed bytes so the install transaction registers the
    // write and compensation can restore the previous config (P1).
    if (error instanceof AtomicReplaceCleanupError && error.committed) {
      return {
        ok: false,
        reason: `workbuddy_governance_profile_write_committed_but_cleanup_failed: ${configPath} was already replaced (${error.message}).`,
        nextAction: `Check permissions under ${path.dirname(configPath)}; the governance config was changed and must enter rollback.`,
        committed: true, writtenContent: next, configPath,
      };
    }
    return {
      ok: false,
      reason: `workbuddy_governance_profile_write_failed: could not write ${configPath} (${error instanceof Error ? error.message : String(error)}). The previous governance config was left unchanged.`,
      nextAction: `Check permissions under ${path.dirname(configPath)}, close tools holding the file, then re-run the installer.`,
    };
  }
  return { ok: true, configPath, writtenContent: next, profileId: GOVERNANCE_PROFILE_ID, model, pendingAgents };
}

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

/** Shared Git Bash failure message (win32 hooks launch through bash). */
function gitBashUnavailableReason(detail: string): { reason: string; nextAction: string } {
  return {
    reason: `git_bash_not_available: WorkBuddy executes command hooks through Git Bash on Windows, but "bash" is not resolvable (${detail}). Hooks would fail to launch.`,
    nextAction: 'Install Git for Windows (or otherwise provide bash.exe on PATH), then re-run the installer.',
  };
}

export interface WorkbuddyEarlyPreflightDeps {
  homeDir?: () => string;
  /** Bash availability probe override (default: literal `bash -c "exit 0"`). */
  probeBash?: () => { ok: true } | { ok: false; detail: string };
  /** Exclusive-open probe; returns the errno string when the file is held. */
  probeHostFileLock?: (filePath: string) => string | undefined;
  platform?: (typeof process)['platform'];
}

export type WorkbuddyEarlyPreflight = { ok: true } | { ok: false; reason: string; nextAction: string };

/** Default bash probe: literal program name + argv array, no shell. */
function defaultProbeBash(): { ok: true } | { ok: false; detail: string } {
  try {
    execFileSync('bash', ['-c', 'exit 0'], { encoding: 'utf-8', timeout: 15_000, windowsHide: true });
    return { ok: true };
  } catch (error) {
    const err = error as { status?: number; message?: string };
    return { ok: false, detail: typeof err.status === 'number' ? `exit ${err.status}` : (err.message ?? 'unresolvable') };
  }
}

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
 * the whole install rolls back. Git Bash availability is equally knowable
 * up front. Both checks are cheap (one bash spawn + two file opens) and
 * fail with a nextAction naming the exact user action.
 */
export function runWorkbuddyEarlyPreflight(deps: WorkbuddyEarlyPreflightDeps = {}): WorkbuddyEarlyPreflight {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') {
    const bash = (deps.probeBash ?? defaultProbeBash)();
    if (!bash.ok) return { ok: false, ...gitBashUnavailableReason(bash.detail) };
  }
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
function materializeMarketplace(marketplaceRoot: string, pluginDir: string): void {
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
function writeWorkbuddyMcpBinding(marketplaceRoot: string, homeDir: string): { ok: boolean; reason?: string } {
  try {
    const layout = getInstallLayoutPaths(homeDir);
    // Gate 4 P2: the launcher validates serverEntry against this recorded
    // runtime root + the Install Layout SSoT component dir, so the binding
    // cannot point the host at arbitrary JavaScript.
    const serverEntry = resolveMcpServerEntry(layout);
    if (!existsSync(serverEntry)) return { ok: false, reason: 'mcp_server_component_missing' };
    let mcpServerVersion = 'unknown';
    try {
      const manifest = JSON.parse(readFileSync(path.join(resolveMcpServerDir(layout), 'package.json'), 'utf-8')) as { version?: unknown };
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

export class WorkBuddyHostInstaller implements HostInstaller {
  readonly hostId = 'workbuddy';

  private readonly deps: Required<WorkbuddyHostInstallerDeps>;

  constructor(deps: WorkbuddyHostInstallerDeps = {}) {
    const homeDir = deps.homeDir ?? getHomeDir;
    this.deps = {
      homeDir,
      enginePath: deps.enginePath ?? resolveWorkbuddyEnginePath,
      pdCliEntry: deps.pdCliEntry ?? (() => {
        // install-layout SSoT: the shared runtime pd-cli the main installer
        // deploys and invokes (getInstallLayoutPaths(home).pdCliDir).
        const entry = path.join(getInstallLayoutPaths(homeDir()).pdCliDir, 'dist', 'index.js');
        return existsSync(entry) ? entry : undefined;
      }),
      backupCopyDir: deps.backupCopyDir ?? cpSync,
      atomicReplaceConfig: deps.atomicReplaceConfig ?? atomicReplaceTextFile,
      beforeCompensation: deps.beforeCompensation ?? (() => undefined),
      cacheRollbackOps: deps.cacheRollbackOps ?? { copyDir: cpSync, rename: renameSync },
      runCommand: deps.runCommand ?? ((file, args, opts) => {
        const result = spawnSync(file, [...args], {
          encoding: 'utf-8',
          timeout: opts?.timeoutMs ?? ENGINE_COMMAND_TIMEOUT_MS,
          windowsHide: true,
          ...(opts?.env !== undefined ? { env: { ...process.env, ...opts.env } } : {}),
        });
        return {
          status: result.status,
          stdout: typeof result.stdout === 'string' ? result.stdout : '',
          stderr: typeof result.stderr === 'string' ? result.stderr : '',
          error: result.error instanceof Error ? result.error.message : result.error !== undefined ? String(result.error) : undefined,
        };
      }),
    };
  }

  private paths(): WorkbuddyPaths {
    return resolveWorkbuddyPaths(this.deps.homeDir());
  }

  /**
   * Run `node <engine> <args>`; returns undefined when the invocation itself
   * failed.
   *
   * S2 (review 2026-10-13): every engine command is pinned to the DECLARED
   * config root by injecting BOTH isolation variables (the Phase 0 P0
   * recipe). The real engine prefers CODEBUDDY_CONFIG_DIR; without the
   * injection it registered into ~/.codebuddy / a pre-existing CodeBuddy root
   * while this installer verified the declared WorkBuddy root — command
   * success and target registration diverged. WORKBUDDY_CONFIG_DIR is
   * injected as well so engine versions that honor the WorkBuddy-scoped
   * variable stay on the same root.
   */
  private runEngine(args: readonly string[]): WorkbuddyCommandResult & { engine: string } | undefined {
    const engine = this.deps.enginePath();
    if (engine === undefined) return undefined;
    const {configDir} = this.paths();
    const result = this.deps.runCommand(process.execPath, [engine, ...args], {
      env: {
        CODEBUDDY_CONFIG_DIR: configDir,
        WORKBUDDY_CONFIG_DIR: configDir,
      },
    });
    return { ...result, engine };
  }

  // ── Preconditions ──────────────────────────────────────────────────────────

  /** Hooks run via `node` on PATH through Git Bash (frozen hook-runtime-contract shellAndRuntime). */
  private preflightRuntime(): { ok: true } | { ok: false; reason: string; nextAction: string } {
    const nodeCheck = this.deps.runCommand('node', ['--version'], { timeoutMs: 15_000 });
    if (nodeCheck.status !== 0) {
      return {
        ok: false,
        reason: `node_not_available: WorkBuddy command hooks start with "node" resolved from PATH, but invoking it failed (${nodeCheck.error ?? `exit ${nodeCheck.status}`}). PD cannot install a hook chain that would never start.`,
        nextAction: 'Install Node.js (>= 20) and make "node" resolvable on PATH, then re-run the installer.',
      };
    }
    if (process.platform === 'win32') {
      const bashCheck = this.deps.runCommand('bash', ['-c', 'exit 0'], { timeoutMs: 15_000 });
      if (bashCheck.status !== 0) {
        return { ok: false, ...gitBashUnavailableReason(bashCheck.error ?? `exit ${bashCheck.status}`) };
      }
    }
    return { ok: true };
  }

  // ─── install ──────────────────────────────────────────────────────────────

  async install(ctx: HostInstallContext): Promise<HostInstallResult> {
    const p = this.paths();
    const details = this.detectDetails();

    // 1. Preflight: host presence + hook runtime prerequisites.
    if (!details.hostFound && !details.engineFound) {
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: 'workbuddy_host_not_found: neither a WorkBuddy config directory nor the WorkBuddy engine was found on this machine.',
        nextAction: 'Install WorkBuddy Desktop (the engine ships inside it), start it once, then re-run: npx create-principles-disciple --host workbuddy.',
      };
    }
    const runtime = this.preflightRuntime();
    if (!runtime.ok) {
      return { success: false, hostId: this.hostId, configPath: p.settingsPath, configAction: 'skipped', reason: runtime.reason, nextAction: runtime.nextAction };
    }

    // 2. Preflight the host JSON files BEFORE any write: a malformed
    //    settings.json / installed_plugins.json must stop the install with
    //    ZERO side effects (rc-3) — not fail halfway after the marketplace
    //    dir was already materialized.
    const settingsPre = readHostJsonFile(p.settingsPath);
    if (!settingsPre.ok) {
      return { success: false, hostId: this.hostId, configPath: p.settingsPath, configAction: 'skipped', reason: settingsPre.reason, nextAction: settingsPre.nextAction };
    }
    const registryPre = readHostJsonFile(p.registryPath);
    if (!registryPre.ok) {
      return { success: false, hostId: this.hostId, configPath: p.settingsPath, configAction: 'skipped', reason: registryPre.reason, nextAction: registryPre.nextAction };
    }

    // 3. Locate the bundled plugin skeleton (adapter payload).
    const payloadFind = findWorkbuddyPluginPayload(ctx.pluginDir, p.runtimeAdapterDir);
    if (!payloadFind.payload) {
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: payloadFind.reason ?? 'workbuddy_adapter_payload_missing',
        nextAction: 'Update the installer (npx create-principles-disciple@latest) — this build does not carry the @principles/workbuddy-adapter component.',
      };
    }
    const {payload} = payloadFind;

    // 3b. SPEC §7.5/§11.3: a same-name user-level MCP server must never be
    // adopted or overwritten. The check is read-only and leaves the file alone.
    //
    // PRI-1249: a PROVEN foreign entry (`conflict`) always stops the install.
    // An entry whose ownership cannot be proven (`unverifiable` — in practice a
    // dead absolute `mcp/launcher.cjs` left behind by an older registration)
    // used to stop it too, and because `writeWorkbuddyMcpBinding` runs later in
    // this method, a host that was ALREADY installed could never be re-bound to
    // a new shared runtime: the launcher then failed closed forever with
    // `binding_version_mismatch`, and every official remedy (install / update /
    // repair) re-hit this same gate.
    //
    // The deadlock only exists for hosts PD has already bound, so only those
    // are allowed past an unprovable entry. A first registration keeps Gate 4's
    // hard stop: there the entry may belong to someone else entirely.
    //
    // "Already bound" must be read from a fact this run does NOT destroy:
    // `materializeMarketplace()` wipes the marketplace payload before copying,
    // so a copy failure would erase the binding that authorises the retry and
    // re-create the very deadlock this fix removes. The host's own registration
    // record survives that, so either signal counts.
    //
    // Why proceeding is not a user-config write AT THIS GATE: the conflict
    // classifier is read-only, so the bytes stay identical whether the install
    // proceeds or not here (the test asserts the sha256). A separate,
    // ownership-proven legacy cleanup (step 3c, `removeLegacyPdOwnedUserMcpEntry`)
    // may later strip a PD-owned `pd-recall` entry — never another server's.
    const pdMcpBindingPresent = existsSync(path.join(p.marketplaceRoot, WORKBUDDY_PLUGIN_NAME, 'mcp-binding.json'));
    const pdAlreadyInstalledForHost = pdMcpBindingPresent || details.registered;
    const mcpRegistration = checkMcpRegistrationConflict('workbuddy', {
      homeDir: this.deps.homeDir(),
      workbuddyConfigDir: p.configDir,
      // Ownership is proven by the payload PD ships OR by launcher content
      // stamps — never by the `mcp/launcher.cjs` file NAME alone.
      pdLauncherRoots: [payload.pluginDir],
    });
    if (!mcpRegistration.ok && (mcpRegistration.kind === 'conflict' || !pdAlreadyInstalledForHost)) {
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: mcpRegistration.reason,
        nextAction: mcpRegistration.nextAction,
      };
    }
    // Not a failure: this host already carries a PD MCP payload, and PD writes
    // none of that user file. The Owner still needs the exact path and the
    // recovery step (rc-9: reason + nextAction, never a bare "something was odd").
    const mcpRegistrationWarning = mcpRegistration.ok
      ? undefined
      : `${mcpRegistration.reason} PD left that entry untouched and continued so this host is not left bound to the previous MCP server version. ${mcpRegistration.nextAction}`;

    // 3c. Legacy USER-level entry migration runs POST-COMMIT (step 9, review
    //    2026-11-22): deleting the entry here would leave it unrestored when a
    //    later stage fails — the install transaction only snapshots PD-owned
    //    targets — and would strip the only working pd-recall on a host whose
    //    plugin ends up disabled. The read-only ownership gate above stays the
    //    precondition; the deletion itself belongs to the commit-aftermath
    //    stage, next to the legacy skill cleanup.

    // 4. Materialize the PD-owned marketplace (source stays inside its root).
    try {
      materializeMarketplace(p.marketplaceRoot, payload.pluginDir);
    } catch (error) {
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: `workbuddy_marketplace_write_failed: ${error instanceof Error ? error.message : String(error)}`,
        nextAction: `Check permissions under ${path.dirname(p.marketplaceRoot)} and re-run the installer.`,
      };
    }

    // 4b. Gate 4 (PRI-1071): bind the pd-recall MCP launcher to the frozen
    // governance workspace. Degrades to a note — the host install itself is
    // unaffected when the MCP component is missing or the write fails.
    const mcpBinding = writeWorkbuddyMcpBinding(p.marketplaceRoot, this.deps.homeDir());

    // 5. Register: engine commands first; observable direct-write fallback.
    //    2026-11-07: before this FIRST host-visible mutation the install
    //    transaction snapshots every PD-owned mutation target; a failure in
    //    any LATER stage compensates in reverse order (see
    //    compensateWorkbuddyInstall). Registration-internal failures keep
    //    their own established rollback (directWriteRegistration).
    //    2026-11-08 P1: opening the transaction can itself refuse the
    //    upgrade — a pre-existing cache whose backup cannot be proven
    //    restorable aborts the install BEFORE any cache replacement.
    const atomicReplaceConfig = this.deps.atomicReplaceConfig ?? atomicReplaceTextFile;
    const opened = openWorkbuddyInstallTxn(p, payload.version, {
      copyDir: this.deps.backupCopyDir,
      atomicReplace: atomicReplaceConfig,
      cacheOps: this.deps.cacheRollbackOps,
    });
    if (!opened.ok) {
      // Zero mutations so far (snapshots are read-only; the unusable backup
      // copy was already cleaned up inside the opener) — report and stop.
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: opened.reason,
        nextAction: opened.nextAction,
      };
    }
    const { txn } = opened;

    // Compensated failure: roll this transaction back, then report the
    // original cause TOGETHER WITH the verified rollback outcome (rc-9:
    // "restored" is only claimed after real state verification).
    // `unprovenRegistration` forces an honest partial-rollback verdict when
    // the post-registration baselines could not be pinned.
    const compensated = (
      cause: { reason: string; nextAction: string },
      settingsAction: 'created' | 'updated' | 'preserved',
      unprovenRegistration?: string,
    ): HostInstallResult => {
      // Deterministic non-cooperating host/Owner write seam: lands AFTER the
      // install stages and BEFORE the first rollback read (concurrency tests).
      try { this.deps.beforeCompensation?.(); } catch { /* seam must not mask the real rollback */ }
      const rollback = compensateWorkbuddyInstall(txn, unprovenRegistration);
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: settingsAction,
        reason: cause.reason + ' ' + rollback.summary + ' ' + rollback.governanceNote,
        nextAction: rollback.complete ? cause.nextAction : rollback.nextAction,
      };
    };

    const registration = this.registerPlugin(details, payload.version, payload.defaultEnabled);
    if (!registration.ok) {
      if (registration.committed === true) {
        // Engine registration already COMMITTED before a later engine-stage
        // read/write failed (review #13). Pin what is on disk, then run the
        // protected compensation instead of keeping a half-installed plugin.
        let unproven: string | undefined;
        try { captureWorkbuddyPostRegistration(txn, p, 'engine'); }
        catch { unproven = 'engine registration committed but its post-registration state could not be pinned; manual reconciliation is required'; }
        return compensated(registration, registration.settingsAction ?? 'updated', unproven);
      }
      // Registration-internal failures ran their own established rollback
      // (directWriteRegistration). The transaction never started mutating —
      // discard the evidence copy so this attempt leaves no residue.
      if (txn.cacheBackupDir !== undefined) {
        try { rmSync(txn.cacheBackupDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
      return {
        success: false,
        hostId: this.hostId,
        configPath: p.settingsPath,
        configAction: 'skipped',
        reason: registration.reason,
        nextAction: registration.nextAction,
      };
    }
    try {
      captureWorkbuddyPostRegistration(txn, p, registration.mode);
    } catch (error) {
      // Missing/opaque post-registration evidence must not silently proceed:
      // registration may have changed files but their new ownership is unproven.
      // Force an incomplete verdict (which KEEPS all recovery evidence).
      return compensated({
        reason: 'workbuddy_registration_snapshot_failed: could not verify post-registration state (' +
          (error instanceof Error ? error.message : String(error)) + ').',
        nextAction: 'Inspect WorkBuddy settings, registry and plugin cache; do not assume registration was rolled back.',
      }, registration.settingsAction,
        'post-registration state could not be pinned; registration rollback is UNPROVEN');
    }

    // 6. Initialize the governance workspace (OD-07 explicit creation) with
    //    the FULL loader-valid state the hook/console/worker chain reads:
    //    .pd/config.yaml, .pd/state.db and the canonical .state/trajectory.db
    //    schema. Review 2026-10-13 R1: this step previously only mkdir'd the
    //    directory, so install reported success while the hook chain saw an
    //    uninitialized workspace.
    const governanceConfigPath = path.join(p.governanceDir, '.pd', 'config.yaml');
    // A governance workspace that existed BEFORE this install but had no
    // config.yaml gets one created here. That file is a real PD write and MUST
    // enter the transaction: otherwise a later-stage failure leaves it behind
    // while the report claims the workspace was untouched (review #14).
    const recordGovernanceInitWrite = (): void => {
      const before = txn.fileSnapshots.get(governanceConfigPath);
      if (before === undefined || before.existed) return;
      const after = snapshotWorkbuddyFile(governanceConfigPath);
      if (after.existed && after.bytes !== undefined) {
        recordWorkbuddyTxnWrite(txn, governanceConfigPath, after.bytes);
      }
    };
    const governance = this.initializeGovernanceWorkspace(p.governanceDir, atomicReplaceConfig);
    if (!governance.ok) {
      // B2 row 2: a governance-init failure must not strand the just-completed
      // registration — restore the pre-registration host state. Even a failed
      // initializer may have created the config before failing on the DB step.
      recordGovernanceInitWrite();
      return compensated(governance, registration.settingsAction);
    }
    recordGovernanceInitWrite();

    // 6.5 Round-3 remediation P1: the install-collected LLM runtime profile
    //     (--provider/--api-key-env/--model) is GOVERNANCE state for this
    //     host — it must land in the governance workspace config the
    //     worker/console/hook chain actually reads. (The main installer no
    //     longer writes it into the project config.yaml for this host, so
    //     this is the single writer — no second truth.) Without a profile the
    //     governance config keeps its runtime-init default untouched.
    //     Round-4 S1/S2: the applied result carries the model actually
    //     written (explicit / preserved / per-provider default) and the
    //     agents whose explicit bindings still resolve elsewhere — both are
    //     reported on the installer result surface, never silently smoothed.
    let profileNote = '';
    let profilePendingAgents: string[] = [];
    if (ctx.runtimeProfile) {
      const applied = applyWorkbuddyGovernanceRuntimeProfile(p.governanceDir, ctx.runtimeProfile, atomicReplaceConfig);
      if (!applied.ok) {
        // A committed rename + failed temp cleanup IS a write. Register the
        // bytes that are already live BEFORE compensating (P1: never let a
        // changed config be missing from the transaction record).
        if (applied.committed === true && applied.configPath !== undefined && applied.writtenContent !== undefined) {
          recordWorkbuddyTxnWrite(txn, applied.configPath, applied.writtenContent);
        }
        return compensated(applied, registration.settingsAction);
      }
      recordWorkbuddyTxnWrite(txn, applied.configPath, snapshotWorkbuddyFile(applied.configPath).bytes ?? applied.writtenContent);
      profileNote = ` LLM runtime profile '${applied.profileId}' (provider ${ctx.runtimeProfile.provider}, model ${applied.model}) written to ${applied.configPath}.`;
      if (applied.pendingAgents.length > 0) {
        profilePendingAgents = applied.pendingAgents;
        profileNote += ` Learning agent(s) ${applied.pendingAgents.join(', ')} still bound to their explicit runtime profiles — they keep resolving to their current runtime, not '${applied.profileId}'.`;
      }
    }

    // 7. Record host + governance workspace in the install manifest (set union).
    const manifest = mergeWorkbuddyIntoInstallManifest(p.installManifestPath, p.governanceDir, atomicReplaceConfig);
    if (!manifest.ok) {
      // The rename may have committed while temp-dir cleanup failed. Those
      // bytes ARE live: register them so the reverse-order restore removes
      // the new manifest instead of reporting a clean rollback (review #12).
      if (manifest.committed === true && manifest.writtenContent !== undefined) {
        recordWorkbuddyTxnWrite(txn, p.installManifestPath, manifest.writtenContent);
      }
      return compensated(manifest, registration.settingsAction);
    }
    recordWorkbuddyTxnWrite(txn, p.installManifestPath, snapshotWorkbuddyFile(p.installManifestPath).bytes ?? manifest.writtenContent);

    // 8. Install ⇒ governance ON by default (PRI-1064, Owner directive
    //    2026-10-31): the ONLY preserved-off state is an explicit opt-out the
    //    Owner wrote (enabled: false). Sparse/legacy configs left OFF by a
    //    failed install round are turned ON here — an install that ends with
    //    every hook skipping (host.workbuddy_disabled) is the P1 defect this
    //    replaces. The summary line below always states the effective state.
    const governanceConfigExists = existsSync(governanceConfigPath);
    const governanceDefaults = governanceConfigExists
      ? ensureWorkbuddyGovernanceEnabled(p.governanceDir, { atomicReplace: atomicReplaceConfig })
      : null;
    if (governanceDefaults !== null && !governanceDefaults.ok) {
      // B2 row 5: a governance-flag failure compensates EVERYTHING this
      // transaction changed, in reverse order. A committed-cleanup failure is
      // a real write and must be registered first.
      if (governanceDefaults.committed === true && governanceDefaults.configPath !== undefined && governanceDefaults.writtenContent !== undefined) {
        recordWorkbuddyTxnWrite(txn, governanceDefaults.configPath, governanceDefaults.writtenContent);
      }
      return compensated(governanceDefaults, registration.settingsAction);
    }
    // Only an ACTUAL change enters the transaction. An already-correct config
    // is byte-identical and must never be attributed to PD (an Owner edit in
    // the meantime would otherwise be clobbered by the rollback).
    if (governanceDefaults !== null && governanceDefaults.changed && governanceDefaults.configPath !== undefined) {
      recordWorkbuddyTxnWrite(txn, governanceDefaults.configPath, snapshotWorkbuddyFile(governanceDefaults.configPath).bytes ?? governanceDefaults.writtenContent ?? '');
    }
    // The install has committed: the transaction evidence copy is stale —
    // discard it so a successful install leaves no residue.
    if (txn.cacheBackupDir !== undefined) {
      try { rmSync(txn.cacheBackupDir, { recursive: true, force: true }); } catch { /* best effort; a locked copy is inert */ }
    }
    const governanceDefaultsNote = describeGovernanceDefaults(governanceDefaults, p.governanceDir);
    const effectiveNote = 'Registration takes effect in NEW WorkBuddy sessions (or /reload-plugins in a running CLI session).';
    // Round-4 S1: honest pending-config surface — legacy init rows and Owner
    // rows are kept (no silent override); the rebind path is stated, never
    // executed behind the Owner's back.
    const pendingRebindNote = profilePendingAgents.length > 0
      ? ` Pending config: agent(s) ${profilePendingAgents.join(', ')} still bind to their explicit runtime profiles; to rebind them to the install profile, set internalAgents.agents.<name>.runtimeProfile to '${GOVERNANCE_PROFILE_ID}' (or remove the per-agent runtimeProfile row so they inherit internalAgents.defaultRuntime) in ${path.join(p.governanceDir, '.pd', 'config.yaml')}.`
      : '';
    // 9. Legacy USER-level entry migration — POST-COMMIT (review 2026-11-22
    //    R1/R2). Before the plugin-bundled `.mcp.json` became the only source,
    //    PD also registered a USER-level `<config>/mcp.json` entry. That origin
    //    is a DIFFERENT MCP origin: it requires a manual trust decision and
    //    duplicates the plugin's own server in the MCP list, so an upgraded
    //    machine would still look broken. The removal runs only here — never
    //    inside the transaction — so a rolled-back install keeps the file
    //    byte-identical, and only when the plugin-side replacement is PROVEN
    //    usable; otherwise the old entry stays and the reason is reported (PD
    //    never flips the Owner's enablement behind their back).
    let legacyUserMcpCleanup: string | undefined;
    if (mcpRegistration.ok && mcpRegistration.state === 'pd_owned') {
      const substituteBlocker = this.recallSubstituteBlocker(mcpBinding);
      if (substituteBlocker === undefined) {
        const cleanup = this.removeLegacyPdOwnedUserMcpEntry([payload.pluginDir]);
        if (cleanup.ok) {
          if (cleanup.removed) {
            legacyUserMcpCleanup =
              `Removed the legacy user-level "${PD_MCP_SERVER_NAME}" entry from ${path.join(p.configDir, 'mcp.json')} ` +
              `(backup: ${cleanup.backupPath}). The plugin's bundled .mcp.json is the single MCP source now.`;
          }
        } else {
          legacyUserMcpCleanup = `${cleanup.reason} ${cleanup.nextAction}`;
        }
      } else {
        legacyUserMcpCleanup = substituteBlocker;
      }
    }
    // SPEC-PD-AGENT-PAIN-INGRESS-001 §5.5 / TD §7.4: retire every old
    // user-level PD skill once per install/upgrade (`pd-record-pain` plus the
    // Codex-era pd-status/pd-setup/pd-disable and the pre-unification
    // pd-review). Idempotent and preservation-first: a copy that is not
    // provably a published payload is reported, never overwritten or deleted.
    const legacySkill = deprecateAllLegacyWorkbuddySkills({ configDir: p.configDir });
    const installWarnings = [
      ...legacySkill.warnings,
      ...(mcpRegistrationWarning === undefined ? [] : [mcpRegistrationWarning]),
      ...(legacyUserMcpCleanup === undefined ? [] : [legacyUserMcpCleanup]),
    ];
    return {
      success: true,
      hostId: this.hostId,
      workspaceDir: p.governanceDir,
      configPath: p.settingsPath,
      configAction: registration.settingsAction,
      warnings: installWarnings.length > 0 ? installWarnings : undefined,
      pluginState: this.readInstalledPluginState(),
      governance: governanceDefaults === null
        ? undefined
        : {
            enabled: !governanceDefaults.hostExplicitOff,
            explicitOptOut: governanceDefaults.hostExplicitOff,
            // Read back from the config after the migration (OFF by contract),
            // never inferred from the Owner opt-out flag.
            keywordPainEnabled: governanceDefaults.keywordPainEnabled,
            configPath: governanceDefaults.configPath,
          },
      reason: `Registered ${WORKBUDDY_PLUGIN_KEY} via ${registration.mode}${registration.mode === 'engine' ? '' : ` (engine unreachable: ${registration.engineNote})`}. Governance workspace initialized at ${p.governanceDir}${governance.dbInit === 'skipped' ? ` (${governance.note})` : ''}.${profileNote}${governanceDefaultsNote}${mcpBinding.ok ? ' pd-recall MCP binding written.' : ` pd-recall MCP binding skipped (${mcpBinding.reason ?? 'unknown'}).`}`,
      // PRI-1063 copy (single-line flat-key flow mapping) carried over from
      // main; the "Existing workspaces retain their prior settings" sentence is
      // deliberately dropped — PRI-1064 turns governance ON for those
      // workspaces, so keeping it would state the opposite of what happens.
      nextAction: `${effectiveNote}${governance.dbInit === 'skipped' ? ` After the install, run "pd runtime init --workspace ${p.governanceDir}" to create the governance databases.` : ''} To disable, edit ${path.join(p.governanceDir, '.pd', 'config.yaml')} — each flag id is ONE flat key (not nested). In the existing "features:" block set host.workbuddy: {enabled: false} to disable all WorkBuddy governance. Automatic Pain detection is unavailable in WorkBuddy; record pain only through the explicit "PD记录痛苦：" prefix.${pendingRebindNote}`,
    };
  }

  /**
   * Initialize the OD-07 governance workspace with the FULL state the
   * hook/console/worker chain reads (review 2026-10-13 R1).
   *
   * Preferred path: the SHARED initializer — `pd-cli runtime init --confirm
   * --workspace <governanceDir>` — the exact entry the main installer runs for
   * the generic workspace. It generates .pd/config.yaml from the core default
   * config authority, .pd/state.db, and .state/trajectory.db with the
   * canonical schema (idempotent; an existing config.yaml is never
   * overwritten). Failure is a LOUD install failure — a registration without
   * working governance state is exactly the R1 defect.
   *
   * Degraded path (pd-cli entry not resolvable — standalone host-installer
   * use): the installer lays down the loader-valid default config from its own
   * authority (generateConfigYamlContent, the same content the main installer
   * writes for other hosts) so the hook CONFIG chain works, and reports the
   * database initialization as an observable skip with an explicit next
   * action — never a silent mkdir-only "success".
   */
  private initializeGovernanceWorkspace(governanceDir: string, atomicReplace: typeof atomicReplaceTextFile = atomicReplaceTextFile): { ok: true; dbInit: 'initialized' | 'skipped'; note?: string } | { ok: false; reason: string; nextAction: string } {
    try {
      mkdirSync(governanceDir, { recursive: true });
    } catch (error) {
      return {
        ok: false,
        reason: `workbuddy_governance_dir_failed: could not create ${governanceDir} (${error instanceof Error ? error.message : String(error)}). The plugin is registered but governance state has no home.`,
        nextAction: `Create ${governanceDir} manually (or free the parent directory) and re-run the installer.`,
      };
    }

    const configPath = path.join(governanceDir, '.pd', 'config.yaml');
    const pdCli = this.deps.pdCliEntry();
    if (pdCli !== undefined) {
      const init = this.deps.runCommand(process.execPath, [pdCli, 'runtime', 'init', '--confirm', '--workspace', governanceDir], { timeoutMs: GOVERNANCE_INIT_TIMEOUT_MS });
      if (init.status !== 0) {
        return {
          ok: false,
          reason: `workbuddy_governance_init_failed: pd runtime init exited ${init.status}: ${(init.stderr || init.stdout).trim().slice(0, 300)}`,
          nextAction: `Run "node ${pdCli} runtime init --confirm --workspace ${governanceDir}" manually to see the full error, fix it, then re-run the installer.`,
        };
      }
      // Evidence over assumption: the artifacts the hook chain requires must
      // actually exist after the initializer reported success.
      if (!existsSync(configPath) || !existsSync(path.join(governanceDir, '.state', 'trajectory.db'))) {
        return {
          ok: false,
          reason: `workbuddy_governance_init_incomplete: runtime init reported success but ${configPath} or ${path.join(governanceDir, '.state', 'trajectory.db')} is missing.`,
          nextAction: 'Re-run the installer; if it repeats, report the pd runtime init output.',
        };
      }
      return { ok: true, dbInit: 'initialized' };
    }

    // Degraded path: no pd-cli runtime entry. Lay down the loader-valid
    // default config from the installer's own authority; never overwrite an
    // existing config (preservation — the runtime init contract matches).
    if (!existsSync(configPath)) {
      try {
        mkdirSync(path.dirname(configPath), { recursive: true });
        atomicReplace(configPath, generateConfigYamlContent());
      } catch (error) {
        return {
          ok: false,
          reason: `workbuddy_governance_config_failed: could not write ${configPath} (${error instanceof Error ? error.message : String(error)}).`,
          nextAction: `Check permissions under ${governanceDir} and re-run the installer.`,
        };
      }
    }
    return {
      ok: true,
      dbInit: 'skipped',
      note: `governance database initialization SKIPPED: pd-cli runtime entry not found — run "pd runtime init --workspace ${governanceDir}" after the install; until then pain evidence degrades with an explicit trajectory_db_not_found note.`,
    };
  }

  private registerPlugin(
    details: WorkbuddyDetectDetails,
    version: string,
    declaredDefaultEnabled: boolean,
  ): { ok: true; mode: 'engine' | 'direct-write' | 'already-registered'; settingsAction: 'created' | 'updated' | 'preserved'; engineNote?: string }
  | { ok: false; reason: string; nextAction: string; /** Engine registration already committed before a later stage failed. */ committed?: boolean; settingsAction?: 'created' | 'updated' | 'preserved' } {
    const p = this.paths();

    // A registered old plugin can still be hook-only, even at the same
    // manifest version. Reuse the installer-owned registration/cache writer
    // rather than reporting a stale cache as an idempotent successful install.
    if (details.registered && !this.pluginCacheMatchesPayload(version)) {
      return this.directWriteRegistration(details, version, {
        declaredDefaultEnabled,
        engineNote: 'registered plugin cache differs from the current bundled payload; refreshed by installer',
      });
    }

    // Idempotent fast path: already registered AND cached. The installed
    // enabled state is the OWNER's choice — install/upgrade/reinstall must not
    // flip it in either direction (install ≠ enable, SPEC §6.4).
    if (details.registered && existsSync(p.cachePluginRoot)) {
      return { ok: true, mode: 'already-registered', settingsAction: 'preserved' };
    }

    // Engine path (preferred — real marketplace/cache/settings chain).
    if (details.engineFound) {
      // Resolve the installed enabled value BEFORE the engine runs: an engine
      // install must not enable the plugin, and a pre-existing Owner choice
      // (true or false) must survive the install.
      const installedEnabled = this.resolveInstalledEnabledValue(declaredDefaultEnabled);
      if (!installedEnabled.ok) {
        return { ok: false, reason: installedEnabled.reason, nextAction: installedEnabled.nextAction };
      }
      const add = this.runEngine(['plugin', 'marketplace', 'add', p.marketplaceRoot]);
      if (add !== undefined && add.status === 0 && MARKETPLACE_ADD_OK.test(add.stdout + add.stderr)) {
        if (details.registered) {
          // Already installed: engine marketplace re-add is enough; installing
          // again is not idempotent-tested, so preserve the existing entry.
          return { ok: true, mode: 'engine', settingsAction: 'preserved' };
        }
        const install = this.runEngine(['plugin', 'install', WORKBUDDY_PLUGIN_KEY]);
        if (install !== undefined && install.status === 0 && PLUGIN_INSTALL_OK.test(install.stdout + install.stderr)) {
          const after = this.detectDetails();
          if (after.registered) {
            // Converge the settings entry onto the resolved value. This covers
            // engines that would force-enable on install while still preserving
            // an Owner-chosen true/false from before the install.
            const applied = this.applyInstalledEnabledValue(installedEnabled.value);
            if (!applied.ok) {
              // Engine registration (marketplace add + plugin install) already
              // COMMITTED. A failure here must not leave it installed; flag it
              // so install() runs protected compensation instead of just
              // discarding the transaction evidence (review #13).
              return { ok: false, reason: applied.reason, nextAction: applied.nextAction, committed: true, settingsAction: 'updated' };
            }
            return {
              ok: true,
              mode: 'engine',
              settingsAction: details.settingsExisted
                ? (installedEnabled.fromOwnerChoice ? 'preserved' : 'updated')
                : 'created',
            };
          }
          return {
            ok: false,
            reason: `workbuddy_engine_install_unverified: engine reported success but installed_plugins.json does not carry ${WORKBUDDY_PLUGIN_KEY} afterwards.`,
            nextAction: `Run "node <engine> plugin list" to inspect the host state, then re-run the installer.`,
          };
        }
        return {
          ok: false,
          reason: `workbuddy_engine_install_failed: ${install !== undefined ? (install.stderr || install.stdout).trim().slice(0, 300) || `exit ${install.status}` : 'engine invocation failed'}.`,
          nextAction: `Resolve the engine error above (run "node <engine> plugin install ${WORKBUDDY_PLUGIN_KEY}" manually to see full output), then re-run the installer.`,
        };
      }
      // Engine present but the command failed → direct-write fallback with an
      // observable note (rc-9). Fall through.
      const note = add !== undefined
        ? `engine marketplace add failed: ${((add.stderr || add.stdout).trim().slice(0, 200) || `exit ${add.status}`)}`
        : 'engine invocation failed';
      const direct = this.directWriteRegistration(details, version, { declaredDefaultEnabled, engineNote: note });
      if (direct.ok) return direct;
      return { ok: false, reason: direct.reason, nextAction: direct.nextAction };
    }

    // Engine unreachable: direct-write path, strictly aligned with the frozen
    // formats, and always reported as a distinct mode.
    const direct = this.directWriteRegistration(details, version, {
      declaredDefaultEnabled,
      engineNote: 'engine binary not found',
    });
    if (direct.ok) return direct;
    return { ok: false, reason: direct.reason, nextAction: direct.nextAction };
  }

  private pluginCacheMatchesPayload(version: string): boolean {
    const p = this.paths();
    const registry = readHostJsonFile(p.registryPath);
    const rawEntry = registry.ok && isRecord(registry.value?.plugins)
      ? registry.value.plugins[WORKBUDDY_PLUGIN_KEY] : undefined;
    const entry = userInstalledPluginRecord(rawEntry);
    const cacheDir = workbuddyCacheVersionDir(p.cachePluginRoot, version);
    if (cacheDir === undefined) return false;
    // The host may write the same install path in a different (but equivalent)
    // textual form; comparing raw strings would re-register on every run.
    const entryInstallPath = typeof entry?.installPath === 'string' ? path.resolve(entry.installPath) : undefined;
    if (!isRecord(entry) || entry.version !== version || entryInstallPath !== path.resolve(cacheDir)) return false;
    const sourceDir = path.join(p.marketplaceRoot, WORKBUDDY_PLUGIN_NAME);
    try {
      const filesMatch = WORKBUDDY_PAYLOAD_FILES.every((file) => readFileSync(path.join(sourceDir, file)).equals(readFileSync(path.join(cacheDir, file))));
      return filesMatch && mcpBindingMatches(sourceDir, cacheDir);
    } catch {
      return false;
    }
  }

  /**
   * The value an install should leave behind: an explicit boolean already in
   * settings.json is the Owner's choice and always wins; otherwise the plugin
   * manifest's `defaultEnabled` applies. PD ships `true`, so a fresh WorkBuddy
   * install is enabled (and its bundled pd-recall MCP server loads) without a
   * manual plugin-manager step.
   */
  private resolveInstalledEnabledValue(declaredDefaultEnabled: boolean):
    { ok: true; value: boolean; fromOwnerChoice: boolean } | { ok: false; reason: string; nextAction: string } {
    const p = this.paths();
    const settings = readHostJsonFile(p.settingsPath);
    if (!settings.ok) return { ok: false, reason: settings.reason, nextAction: settings.nextAction };
    const current = isRecord(settings.value?.enabledPlugins)
      ? settings.value.enabledPlugins[WORKBUDDY_PLUGIN_KEY]
      : undefined;
    if (typeof current === 'boolean') return { ok: true, value: current, fromOwnerChoice: true };
    return { ok: true, value: declaredDefaultEnabled, fromOwnerChoice: false };
  }

  /**
   * Is the plugin-side replacement for the legacy user-level `pd-recall`
   * proven usable? Returns a keep-and-report message when it is NOT, else
   * undefined — the migration may then delete the old entry.
   *
   * Three independent proofs, all read from post-install state:
   *   1. enablement — the host's `enabledPlugins[key]` ended TRUE (an
   *      explicit Owner false survives registration, so a preserved-disable
   *      host must keep its trusted user-level entry or lose pd-recall
   *      entirely — the plugin's bundled .mcp.json never loads while
   *      disabled);
   *   2. payload — the INSTALLED marketplace payload still declares
   *      `mcpServers["pd-recall"]` in its .mcp.json;
   *   3. binding — writeWorkbuddyMcpBinding landed (a failed binding leaves
   *      the launcher fail-closed; enablement alone proves nothing).
   */
  private recallSubstituteBlocker(mcpBinding: { ok: boolean; reason?: string }): string | undefined {
    const p = this.paths();
    const mcpPath = path.join(p.configDir, 'mcp.json');
    const state = this.readInstalledPluginState();
    if (state.enabled !== true) {
      return `Kept the legacy user-level "${PD_MCP_SERVER_NAME}" entry in ${mcpPath}: the plugin is not enabled (an explicit enabledPlugins choice wins over the shipped default), so its bundled pd-recall will not load and removing this entry would leave no usable recall service. Enable the plugin in WorkBuddy's plugin manager, then re-run the installer to finish the migration.`;
    }
    let declaresRecall = false;
    try {
      const manifest: unknown = JSON.parse(readFileSync(path.join(p.marketplaceRoot, WORKBUDDY_PLUGIN_NAME, '.mcp.json'), 'utf-8'));
      const servers = isRecord(manifest) && isRecord(manifest.mcpServers) ? manifest.mcpServers : undefined;
      declaresRecall = servers !== undefined && Object.hasOwn(servers, PD_MCP_SERVER_NAME);
    } catch { /* unreadable/unparsable payload manifest → not proven */ }
    if (!declaresRecall) {
      return `Kept the legacy user-level "${PD_MCP_SERVER_NAME}" entry in ${mcpPath}: the installed plugin payload does not declare a "${PD_MCP_SERVER_NAME}" server in its .mcp.json, so removing this entry could leave no usable recall service. Re-run the installer after restoring a complete plugin payload.`;
    }
    if (!mcpBinding.ok) {
      return `Kept the legacy user-level "${PD_MCP_SERVER_NAME}" entry in ${mcpPath}: the pd-recall launcher binding could not be written (${mcpBinding.reason ?? 'unknown'}), so the plugin's bundled server is not proven usable. Resolve the binding problem and re-run the installer to finish the migration.`;
    }
    return undefined;
  }

  /**
   * Remove the LEGACY user-level `pd-recall` entry from `<config>/mcp.json`.
   *
   * ONE raw-bytes read drives the parse, the ownership verdict
   * (`classifyWorkbuddyMcpJsonObject` on that same parsed object — never a
   * second file read) and the backup; the same bytes are then passed to the
   * atomic replace as `expectedCurrentBytes`, so a host save landing between
   * the read and the rename is refused instead of silently overwritten
   * (review 2026-11-22: the stale-snapshot rewrite could drop an MCP server
   * WorkBuddy saved concurrently). On `AtomicReplaceConflictError` the file
   * is left exactly as the host wrote it and the backup is kept as evidence.
   *
   * Ownership still comes from the launcher bytes, never the key name: only a
   * `pd_owned` verdict may be deleted. The backup is a `copyFileSync` of the
   * source, so its permission bits match the original (CWE-732: a fresh 0644
   * backup of a private mcp.json would expose MCP credentials to other local
   * users). The caller turns the outcome into a warning, so a cleanup failure
   * can never fail the install.
   */
  private removeLegacyPdOwnedUserMcpEntry(pdLauncherRoots: string[]):
    | { ok: true; removed: boolean; backupPath?: string }
    | { ok: false; reason: string; nextAction: string } {
    const mcpPath = path.join(this.paths().configDir, 'mcp.json');
    let rawBytes: Buffer;
    try {
      rawBytes = readFileSync(mcpPath);
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return { ok: true, removed: false };
      return {
        ok: false,
        reason: `workbuddy_legacy_mcp_unreadable: cannot read ${mcpPath} (${error instanceof Error ? error.message : String(error)}). The legacy entry was left untouched.`,
        nextAction: 'Restore read access to the file, then re-run the installer.',
      };
    }
    let root: unknown;
    try {
      root = JSON.parse(rawBytes.toString('utf-8'));
    } catch (error) {
      return {
        ok: false,
        reason: `workbuddy_legacy_mcp_unparsable: ${mcpPath} is not valid JSON (${error instanceof Error ? error.message : String(error)}). The legacy entry was left untouched.`,
        nextAction: 'Fix or remove the malformed file manually, then re-run the installer. PD never merges into a config it cannot parse.',
      };
    }
    if (!isRecord(root)) {
      return {
        ok: false,
        reason: `workbuddy_legacy_mcp_unparsable: ${mcpPath} parsed to ${Array.isArray(root) ? 'an array' : typeof root}, expected an object. The legacy entry was left untouched.`,
        nextAction: 'Fix or remove the malformed file manually, then re-run the installer.',
      };
    }
    const servers = isRecord(root.mcpServers) ? root.mcpServers : undefined;
    if (servers === undefined || !Object.hasOwn(servers, PD_MCP_SERVER_NAME)) return { ok: true, removed: false };
    const verdict = classifyWorkbuddyMcpJsonObject(root, mcpPath, {
      homeDir: this.deps.homeDir(),
      workbuddyConfigDir: this.paths().configDir,
      pdLauncherRoots,
    });
    // Only a PROVEN PD-owned entry may be removed. `conflict`, `unverifiable`
    // and an unreadable config keep the existing read-only gate semantics.
    if (!verdict.ok || verdict.state !== 'pd_owned') return { ok: true, removed: false };
    const nextServers: Record<string, unknown> = { ...servers };
    delete nextServers[PD_MCP_SERVER_NAME];
    const nextRoot: Record<string, unknown> = { ...root };
    if (Object.keys(nextServers).length === 0) delete nextRoot.mcpServers;
    else nextRoot.mcpServers = nextServers;
    const backupPath = `${mcpPath}.pd-legacy-${Date.now()}.bak`;
    try {
      // copyFileSync preserves the source mode — mcp.json may carry
      // credentials behind private permissions the backup must keep.
      copyFileSync(mcpPath, backupPath);
    } catch (error) {
      return {
        ok: false,
        reason: `workbuddy_legacy_mcp_backup_failed: ${error instanceof Error ? error.message : String(error)}. The legacy entry was left untouched.`,
        nextAction: `Check write permissions beside ${mcpPath}, then re-run the installer.`,
      };
    }
    try {
      this.deps.atomicReplaceConfig(mcpPath, JSON.stringify(nextRoot, null, 2) + '\n', undefined, undefined, rawBytes);
    } catch (error) {
      if (error instanceof AtomicReplaceConflictError) {
        // The host saved this file between our read and the rename: PD's
        // replacement never committed, the newer content wins, and the
        // byte-backup stays as recovery evidence.
        return {
          ok: false,
          reason: `workbuddy_legacy_mcp_concurrent_edit: ${mcpPath} changed between inspection and replacement, so the legacy entry was kept rather than overwriting the newer save (byte backup preserved at ${backupPath}).`,
          nextAction: 'Re-run the installer after WorkBuddy has finished writing, or remove the entry manually.',
        };
      }
      return {
        ok: false,
        reason: `workbuddy_legacy_mcp_write_failed: atomic replace of ${mcpPath} failed (${error instanceof Error ? error.message : String(error)}). The previous content is preserved at ${backupPath}.`,
        nextAction: `Manually restore ${backupPath} to ${mcpPath} if the file was left modified, then re-run the installer.`,
      };
    }
    return { ok: true, removed: true, backupPath };
  }

  /** Write enabledPlugins[OUR_KEY]=value, preserving every other key. */
  private applyInstalledEnabledValue(value: boolean): { ok: true; changed: boolean } | { ok: false; reason: string; nextAction: string } {
    const p = this.paths();
    const settings = readHostJsonFile(p.settingsPath);
    if (!settings.ok) return { ok: false, reason: settings.reason, nextAction: settings.nextAction };
    const current = isRecord(settings.value?.enabledPlugins)
      ? settings.value.enabledPlugins[WORKBUDDY_PLUGIN_KEY]
      : undefined;
    if (typeof current === 'boolean' && current === value) return { ok: true, changed: false };
    const nextSettings: Record<string, unknown> = { ...(settings.value ?? {}) };
    const enabledPlugins = isRecord(nextSettings.enabledPlugins) ? { ...nextSettings.enabledPlugins } : {};
    enabledPlugins[WORKBUDDY_PLUGIN_KEY] = value;
    nextSettings.enabledPlugins = enabledPlugins;
    const write = writeHostJsonFileProtected(p.settingsPath, JSON.stringify(nextSettings, null, 2) + '\n');
    if (!write.ok) return { ok: false, reason: write.reason, nextAction: write.nextAction };
    return { ok: true, changed: true };
  }

  /**
   * Read the two INDEPENDENT post-install facts straight from the host:
   *   - registration  → installed_plugins.json (host registry);
   *   - enablement    → settings.json enabledPlugins[our key].
   * Neither may be inferred from the other, from the governance flag, or from
   * the engine's exit status. An unreadable registry must NOT be reported as
   * "installed" (rc-9).
   */
  private readInstalledPluginState(): HostPluginStateSummary {
    return readWorkbuddyPluginState(this.paths());
  }

  /**
   * Direct-write registration for engine-unreachable machines, aligned with the
   * frozen P01 formats: enabledPlugins[key] carries the manifest default (PD
   * ships `true`, so a fresh install is enabled out of the box) or the Owner's
   * existing choice (other keys and other plugins preserved), installed_plugins.json v2 user registration
   * (native scope array or legacy object), and the versioned cache
   * copy under plugins/cache/<marketplace>/<plugin>/<version>/.
   */
  private directWriteRegistration(
    details: WorkbuddyDetectDetails,
    version: string,
    options: { declaredDefaultEnabled: boolean; engineNote: string },
  ): { ok: true; mode: 'direct-write'; settingsAction: 'created' | 'updated' | 'preserved'; engineNote: string } | { ok: false; reason: string; nextAction: string } {
    const { declaredDefaultEnabled, engineNote } = options;
    const p = this.paths();
    const cacheVersionDir = workbuddyCacheVersionDir(p.cachePluginRoot, version);
    if (cacheVersionDir === undefined) {
      return { ok: false, reason: 'workbuddy_cache_path_invalid: version must resolve strictly inside the PD plugin cache root. No registration/cache write was performed.', nextAction: 'Reinstall with a valid WorkBuddy plugin payload.' };
    }
    const settings = readHostJsonFile(p.settingsPath);
    if (!settings.ok) return { ok: false, reason: settings.reason, nextAction: settings.nextAction };
    const registry = readHostJsonFile(p.registryPath);
    if (!registry.ok) return { ok: false, reason: registry.reason, nextAction: registry.nextAction };
    // Capture exact pre-install bytes so a later JSON commit failure can undo
    // *both* host settings and the cache swap, including original formatting.
    let originalSettingsBytes: string | undefined;
    let originalRegistryBytes: string | undefined;
    try {
      if (settings.existed) originalSettingsBytes = readFileSync(p.settingsPath, 'utf-8');
      if (registry.existed) originalRegistryBytes = readFileSync(p.registryPath, 'utf-8');
    } catch (error) {
      return { ok: false, reason: `workbuddy_registration_snapshot_failed: ${error instanceof Error ? error.message : String(error)}. No change was made.`, nextAction: 'Check host registry/settings permissions, then retry.' };
    }

    // settings.json merge — computed here, WRITTEN after the cache lands (see
    // below): a failed payload must leave no registration state behind.
    // An explicit Owner choice is preserved; otherwise the manifest's
    // defaultEnabled applies (PD ships true: enabled out of the box).
    const currentEnabled = isRecord(settings.value?.enabledPlugins)
      ? settings.value.enabledPlugins[WORKBUDDY_PLUGIN_KEY]
      : undefined;
    const installedEnabled = typeof currentEnabled === 'boolean' ? currentEnabled : declaredDefaultEnabled;
    const nextSettings: Record<string, unknown> = { ...(settings.value ?? {}) };
    const enabledPlugins = isRecord(nextSettings.enabledPlugins) ? { ...nextSettings.enabledPlugins } : {};
    enabledPlugins[WORKBUDDY_PLUGIN_KEY] = installedEnabled;
    nextSettings.enabledPlugins = enabledPlugins;
    const settingsAction = settings.existed ? 'updated' : 'created';

    // installed_plugins.json v2 merge (create with version 2 when absent)
    const nextRegistry: Record<string, unknown> = { ...(registry.value ?? {}) };
    if (typeof nextRegistry.version !== 'number') nextRegistry.version = 2;
    const plugins = isRecord(nextRegistry.plugins) ? { ...nextRegistry.plugins } : {};
    const existingEntry = plugins[WORKBUDDY_PLUGIN_KEY];
    const previousUser = userInstalledPluginRecord(existingEntry);
    const now = new Date().toISOString();
    const userEntry = {
      ...previousUser,
      scope: 'user',
      installPath: cacheVersionDir,
      version,
      installedAt: typeof previousUser?.installedAt === 'string' ? previousUser.installedAt : now,
      lastUpdated: now,
    };
    // Update only the user registration. Project/local/managed records and
    // unknown fields remain owned by the host, even under the same plugin key.
    plugins[WORKBUDDY_PLUGIN_KEY] = Array.isArray(existingEntry)
      ? previousUser !== undefined
        ? existingEntry.map((record) => record === previousUser ? userEntry : record)
        : [...existingEntry, userEntry]
      : isRecord(existingEntry) && previousUser === undefined
        ? [existingEntry, userEntry]
        : userEntry;
    nextRegistry.plugins = plugins;
    // The registry write is DEFERRED until the cache payload is proven in place:
    // pointing the host at a version whose directory was never materialized
    // would turn a failed upgrade into an unloadable plugin.

    // Versioned cache copy from our marketplace source.
    //
    // A same-version refresh REPLACES the payload the host is currently loading,
    // so the copy never targets the live directory: build it in a staging
    // sibling, prove it complete, and only then swap. A failure (ENOSPC, EPERM
    // on a locked file, a partial cpSync) must leave the previous cache intact —
    // otherwise a failed upgrade trades a working old plugin for a broken one.
    const previousCacheExisted = existsSync(cacheVersionDir);
    const cacheParent = path.resolve(path.dirname(p.cachePluginRoot));
    const stagingDir = path.join(cacheParent, `.pd-staging-${process.pid}-${Date.now()}`);
    const backupDir = path.join(cacheParent, `.pd-backup-${process.pid}-${Date.now()}`);
    const swapFailedReason = (error: unknown): string =>
      `workbuddy_cache_write_failed: ${error instanceof Error ? error.message : String(error)}`;
    let restoreFailure: string | undefined;
    try {
      if (workbuddyCacheVersionDir(p.cachePluginRoot, version) !== cacheVersionDir) throw new Error('workbuddy_cache_path_invalid');
      // Both temp paths are derived locally, but a future refactor must not be
      // able to point them outside the marketplace cache parent.
      if (path.dirname(path.resolve(stagingDir)) !== cacheParent || path.dirname(path.resolve(backupDir)) !== cacheParent) {
        throw new Error('workbuddy_cache_path_invalid');
      }
      rmSync(stagingDir, { recursive: true, force: true });
      rmSync(backupDir, { recursive: true, force: true });
      cpSync(path.join(p.marketplaceRoot, WORKBUDDY_PLUGIN_NAME), stagingDir, { recursive: true });
      const missing = missingWorkbuddyPayloadFile(stagingDir);
      if (missing !== undefined) throw new Error(`staged payload is incomplete (missing or empty ${missing})`);
      // Swap: move the live dir aside, move the verified payload in, drop the backup.
      if (existsSync(cacheVersionDir)) renameSync(cacheVersionDir, backupDir);
      try {
        mkdirSync(path.dirname(cacheVersionDir), { recursive: true });
        renameSync(stagingDir, cacheVersionDir);
      } catch (swapError) {
        // Never leave the host without a payload: put the previous one back.
        try {
          if (existsSync(backupDir)) renameSync(backupDir, cacheVersionDir);
        } catch (restoreError) {
          restoreFailure = restoreError instanceof Error ? restoreError.message : String(restoreError);
          throw new Error(`workbuddy_cache_swap_failed: ${swapError instanceof Error ? swapError.message : String(swapError)}; restoring the previous cache also failed`, { cause: restoreError });
        }
        throw swapError;
      }
      // Do not discard the old cache until *both* JSON files are committed.
      // A registry/settings write can still fail after a successful swap.
    } catch (error) {
      // The live cache is untouched (or restored); only our temp dir may remain.
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* reported below */ }
      const cacheState = restoreFailure === undefined
        ? 'the previous cache payload was left in place'
        : `the previous cache payload is preserved at ${backupDir} but could NOT be restored in place (${restoreFailure})`;
      return {
        ok: false,
        reason: `${swapFailedReason(error)}. No registration state was changed; ${cacheState}.`,
        nextAction: `Re-run the installer (idempotent), or run the engine command manually: node <engine> plugin install ${WORKBUDDY_PLUGIN_KEY}.`,
      };
    }

    // Cache is verified and in place. Commit the two host files, retaining
    // the old cache until they both succeed; failures restore all three.
    const rollbackCommit = (failedWrite: { reason: string; nextAction: string }) => {
      const rollbackErrors: string[] = [];
      try {
        if (previousCacheExisted) {
          if (!existsSync(backupDir)) throw new Error('previous cache backup missing');
          rmSync(cacheVersionDir, { recursive: true, force: true });
          renameSync(backupDir, cacheVersionDir);
        } else {
          rmSync(cacheVersionDir, { recursive: true, force: true });
        }
      } catch (error) {
        rollbackErrors.push(`cache: ${error instanceof Error ? error.message : String(error)} (backup: ${backupDir})`);
      }
      const restoreJson = (file: string, original: string | undefined) => {
        try {
          if (original === undefined) {
            rmSync(file, { force: true });
          } else if (readFileSync(file, 'utf-8') !== original) {
            const restored = writeHostJsonFileProtected(file, original);
            if (!restored.ok) throw new Error(restored.reason);
          }
        } catch (error) {
          rollbackErrors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      restoreJson(p.settingsPath, originalSettingsBytes);
      restoreJson(p.registryPath, originalRegistryBytes);
      return {
        ok: false as const,
        reason: `workbuddy_registration_commit_failed: ${failedWrite.reason}. ${rollbackErrors.length === 0 ? 'Previous cache and registration state restored.' : `Rollback incomplete: ${rollbackErrors.join('; ')}`}`,
        nextAction: rollbackErrors.length === 0 ? failedWrite.nextAction : 'Preserve the reported backup and repair the host registration before retrying.',
      };
    };
    const settingsWrite = writeHostJsonFileProtected(p.settingsPath, JSON.stringify(nextSettings, null, 2) + '\n');
    if (!settingsWrite.ok) return rollbackCommit(settingsWrite);
    const registryWrite = writeHostJsonFileProtected(p.registryPath, JSON.stringify(nextRegistry, null, 2) + '\n');
    if (!registryWrite.ok) return rollbackCommit(registryWrite);
    // The new installation is now committed; cleanup must not invalidate it.
    try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* orphan backup is recoverable, not a failed registration */ }
    return { ok: true, mode: 'direct-write', settingsAction, engineNote };
  }

  // ─── enable / disable (explicit, user-visible — OD-03) ─────────────────────

  /** Human-readable preview of exactly what enabling will change (shown BEFORE any write). */
  describeGovernanceEnable(): { flag: 'host.workbuddy'; configPath: string; value: boolean; takesEffect: string } {
    const p = this.paths();
    return {
      flag: 'host.workbuddy',
      configPath: path.join(p.governanceDir, '.pd', 'config.yaml'),
      value: true,
      takesEffect: 'next hook invocation (hooks read the flag fresh per event)',
    };
  }

  /** Explicit enable of PD governance (install never calls this). */
  enableGovernance(): FlagOverrideResult {
    const p = this.paths();
    return setWorkbuddyGovernanceFlag(p.governanceDir, true);
  }

  /** Explicit disable of PD governance (reversible rollback path). */
  disableGovernance(): FlagOverrideResult {
    const p = this.paths();
    return setWorkbuddyGovernanceFlag(p.governanceDir, false);
  }

  // ─── uninstall ────────────────────────────────────────────────────────────

  async uninstall(_ctx: HostUninstallContext): Promise<HostUninstallResult> {
    const p = this.paths();
    const details = this.detectDetails();
    const removedPaths: string[] = [];
    const preservedPaths: string[] = [];
    const failedPaths: string[] = [];
    const notes: string[] = [];

    // Fail before ANY destructive operation when the native registry cannot be
    // read. Treating an unreadable registry as "no references" risks deleting
    // caches still owned by another scope.
    const registryPreflight = readHostJsonFile(p.registryPath);
    if (!registryPreflight.ok) {
      return {
        success: false, hostId: this.hostId, removedPaths,
        preservedPaths: [p.registryPath, p.cachePluginRoot, p.marketplaceRoot],
        reason: registryPreflight.reason, nextAction: registryPreflight.nextAction,
      };
    }
    const settingsPreflight = readHostJsonFile(p.settingsPath);
    if (!settingsPreflight.ok) {
      return {
        success: false, hostId: this.hostId, removedPaths,
        preservedPaths: [p.settingsPath, p.registryPath, p.cachePluginRoot],
        reason: settingsPreflight.reason, nextAction: settingsPreflight.nextAction,
      };
    }
    const registeredEntry = isRecord(registryPreflight.value?.plugins)
      ? registryPreflight.value.plugins[WORKBUDDY_PLUGIN_KEY] : undefined;
    const otherScopesPresent = installedPluginRecords(registeredEntry)
      .some((record) => !(record.scope === 'user' && record.projectPath === undefined));

    // The native engine's disable/uninstall commands affect the entire plugin
    // key (all scopes). They must not be used for a USER-only uninstall when
    // project/local/managed registrations coexist.
    if (otherScopesPresent) notes.push('other scopes remain: bypassed host-wide engine commands and preserved their registrations');
    // 1. Disable first only if this key has no other scope owners.
    if (details.pluginEnabled && !otherScopesPresent) {
      const disable = details.engineFound
        ? this.runEngine(['plugin', 'disable', WORKBUDDY_PLUGIN_KEY])
        : undefined;
      if (disable === undefined || disable.status !== 0) {
        notes.push('engine disable command unavailable or failed — proceeding to full uninstall/removal.');
      }
    }

    // 2. Unregister via the engine when possible.
    if (details.registered && details.engineFound && !otherScopesPresent) {
      const uninstall = this.runEngine(['plugin', 'uninstall', WORKBUDDY_PLUGIN_KEY]);
      const engineUninstalled = uninstall !== undefined && uninstall.status === 0 && PLUGIN_UNINSTALL_OK.test(uninstall.stdout + uninstall.stderr);
      if (!engineUninstalled && uninstall !== undefined) {
        notes.push(`engine uninstall did not confirm success (${(uninstall.stderr || uninstall.stdout).trim().slice(0, 200) || `exit ${uninstall.status}`}).`);
      }
    }

    // 3. Direct-write removal of the frozen-format entries when the engine did
    //    not (or could not) remove them. Only OUR key is touched, and only the
    //    USER scope: a project/local/managed record under the same key owns its
    //    own installPath and survives this uninstall.
    const afterEngine = this.detectDetails();
    if (afterEngine.registered || afterEngine.pluginEnabled) {
      const removal = this.directWriteRemoval();
      if (!removal.ok) {
        failedPaths.push(p.settingsPath, p.registryPath);
        preservedPaths.push(p.settingsPath, p.registryPath);
        return {
          success: false,
          hostId: this.hostId,
          removedPaths,
          preservedPaths,
          reason: removal.reason,
          nextAction: removal.nextAction,
        };
      }
      if (removal.wroteSettings) removedPaths.push(p.settingsPath);
      if (removal.wroteRegistry) removedPaths.push(p.registryPath);
      if (removal.preservedScopes.length > 0) {
        preservedPaths.push(p.registryPath);
        notes.push(`preserved ${removal.preservedScopes.join('/')} scope registration(s) under ${WORKBUDDY_PLUGIN_KEY}; only the user scope was uninstalled.`);
      }
    }

    // 4. Remove only cache versions that no surviving scope record references.
    //    Another scope may still load an older version from this same root, so
    //    the version dirs are swept individually instead of deleting the root.
    if (existsSync(p.cachePluginRoot)) {
      const references = this.referencedCacheDirs();
      if (!references.ok) {
        return {
          success: false, hostId: this.hostId, removedPaths,
          preservedPaths: [...preservedPaths, p.cachePluginRoot, p.marketplaceRoot],
          reason: references.reason, nextAction: references.nextAction,
        };
      }
      const referenced = references.directories;
      let entries: string[] = [];
      try {
        entries = readdirSync(p.cachePluginRoot);
      } catch (error) {
        failedPaths.push(p.cachePluginRoot);
        preservedPaths.push(p.cachePluginRoot);
        notes.push(`cache listing failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      for (const name of entries) {
        const versionDir = workbuddyCacheVersionDir(p.cachePluginRoot, name);
        // Preserve unexpected/unknown cache children; only validated version
        // directories may be removed by a user-scope uninstall.
        if (versionDir === undefined) {
          preservedPaths.push(path.join(p.cachePluginRoot, name));
          continue;
        }
        if (referenced.has(path.resolve(versionDir))) {
          preservedPaths.push(versionDir);
          continue;
        }
        try {
          rmSync(versionDir, { recursive: true, force: true });
          removedPaths.push(versionDir);
        } catch (error) {
          failedPaths.push(versionDir);
          preservedPaths.push(versionDir);
          notes.push(`cache removal failed for ${versionDir}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // Drop the root itself only once nothing survives inside it.
      try {
        if (existsSync(p.cachePluginRoot) && readdirSync(p.cachePluginRoot).length === 0) {
          rmSync(p.cachePluginRoot, { recursive: true, force: true });
          removedPaths.push(p.cachePluginRoot);
        }
      } catch {
        notes.push(`cache root cleanup skipped: ${p.cachePluginRoot} is not removable yet.`);
      }
    }

    // 5. Remove the PD-owned marketplace dir.
    if (otherScopesPresent) {
      preservedPaths.push(p.marketplaceRoot);
      notes.push('preserved marketplace and host manifest for remaining non-user scopes');
    } else if (existsSync(p.marketplaceRoot)) {
      try {
        rmSync(p.marketplaceRoot, { recursive: true, force: true });
        removedPaths.push(p.marketplaceRoot);
      } catch (error) {
        failedPaths.push(p.marketplaceRoot);
        preservedPaths.push(p.marketplaceRoot);
        notes.push(`marketplace removal failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // 6. Manifest bookkeeping: drop 'workbuddy' from hosts. The governance
    //    workspace entry and ALL governance data are preserved (§18 default).
    const manifestBookkeeping = !otherScopesPresent
      ? removeWorkbuddyFromInstallManifestHosts(p.installManifestPath)
      : { ok: true as const };
    if (!manifestBookkeeping.ok) {
      failedPaths.push(p.installManifestPath);
      preservedPaths.push(p.installManifestPath);
      notes.push(`${manifestBookkeeping.reason} ${manifestBookkeeping.nextAction}`);
    }
    const governancePreservedByDesign = existsSync(p.governanceDir);
    if (governancePreservedByDesign) {
      preservedPaths.push(p.governanceDir);
    }

    // Success = every INTENDED removal happened. The governance database is
    // preserved BY DESIGN (never a failure); only failed removals fail.
    return {
      success: failedPaths.length === 0,
      hostId: this.hostId,
      removedPaths,
      preservedPaths,
      reason: failedPaths.length > 0
        ? `Partially uninstalled: ${failedPaths.join(', ')} could not be removed. ${notes.join(' ')}`
        : `Uninstalled ${WORKBUDDY_PLUGIN_KEY}. ${notes.join(' ')}`.trim(),
      nextAction: [
        ...(!manifestBookkeeping.ok ? [manifestBookkeeping.nextAction] : []),
        'Registration removal takes effect in NEW WorkBuddy sessions (or /reload-plugins in a running CLI session).',
        governancePreservedByDesign
          ? `The governance database at ${p.governanceDir} is PRESERVED by design — delete it manually only after exporting what you need.`
          : '',
      ].filter(Boolean).join(' '),
    };
  }

  /**
   * Remove the USER-scope registration only (frozen formats). Other scopes of
   * the same key are host-owned: dropping the whole key would delete a
   * project/local/managed install PD never owned.
   */
  private directWriteRemoval():
    | { ok: true; wroteSettings: boolean; wroteRegistry: boolean; preservedScopes: string[] }
    | { ok: false; reason: string; nextAction: string } {
    const p = this.paths();
    const settings = readHostJsonFile(p.settingsPath);
    if (!settings.ok) return { ok: false, reason: settings.reason, nextAction: settings.nextAction };
    const registry = readHostJsonFile(p.registryPath);
    if (!registry.ok) return { ok: false, reason: registry.reason, nextAction: registry.nextAction };

    const registered = registry.existed && isRecord(registry.value?.plugins)
      ? registry.value.plugins[WORKBUDDY_PLUGIN_KEY] : undefined;
    const allRecords = installedPluginRecords(registered);
    const remaining = allRecords.filter((record) => !(record.scope === 'user' && record.projectPath === undefined));
    const preservedScopes = [...new Set(remaining
      .map((record) => (typeof record.scope === 'string' && record.scope.length > 0 ? record.scope : 'unknown')))];
    const removedUserRecord = remaining.length !== allRecords.length;

    // enabledPlugins is a single host-level value for the key: clear it only
    // when no scope remains installed.
    let wroteSettings = false;
    if (remaining.length === 0
      && settings.existed && isRecord(settings.value?.enabledPlugins)
      && Object.hasOwn(settings.value.enabledPlugins, WORKBUDDY_PLUGIN_KEY)) {
      const nextSettings: Record<string, unknown> = { ...settings.value };
      const enabledPlugins = { ...nextSettings.enabledPlugins as Record<string, unknown> };
      delete enabledPlugins[WORKBUDDY_PLUGIN_KEY];
      nextSettings.enabledPlugins = enabledPlugins;
      const write = writeHostJsonFileProtected(p.settingsPath, JSON.stringify(nextSettings, null, 2) + '\n');
      if (!write.ok) return { ok: false, reason: write.reason, nextAction: write.nextAction };
      wroteSettings = true;
    }

    let wroteRegistry = false;
    if (removedUserRecord) {
      const nextRegistry: Record<string, unknown> = { ...registry.value };
      const plugins = { ...nextRegistry.plugins as Record<string, unknown> };
      if (remaining.length === 0) delete plugins[WORKBUDDY_PLUGIN_KEY];
      else plugins[WORKBUDDY_PLUGIN_KEY] = Array.isArray(registered) ? remaining : remaining[0];
      nextRegistry.plugins = plugins;
      const write = writeHostJsonFileProtected(p.registryPath, JSON.stringify(nextRegistry, null, 2) + '\n');
      if (!write.ok) return { ok: false, reason: write.reason, nextAction: write.nextAction };
      wroteRegistry = true;
    }
    return { ok: true, wroteSettings, wroteRegistry, preservedScopes };
  }

  /** installPaths still referenced by ANY surviving scope record of our key. */
  private referencedCacheDirs():
    | { ok: true; directories: Set<string> }
    | { ok: false; reason: string; nextAction: string } {
    const p = this.paths();
    const registry = readHostJsonFile(p.registryPath);
    if (!registry.ok) return { ok: false, reason: registry.reason, nextAction: registry.nextAction };
    const referenced = new Set<string>();
    if (isRecord(registry.value?.plugins)) {
      for (const record of installedPluginRecords(registry.value.plugins[WORKBUDDY_PLUGIN_KEY])) {
        if (typeof record.installPath === 'string' && record.installPath.length > 0) {
          referenced.add(path.resolve(record.installPath));
        }
      }
    }
    return { ok: true, directories: referenced };
  }

  // ─── detect ───────────────────────────────────────────────────────────────

  detect(): HostDetectResult {
    return this.detectDetails();
  }

  /** Detailed detect: install presence vs host discovery vs registration vs enablement vs runtime reachability. */
  detectDetails(): WorkbuddyDetectDetails {
    const p = this.paths();
    const enginePath = this.deps.enginePath();
    const hostFound = existsSync(p.configDir);
    const engineFound = enginePath !== undefined;
    const settings = readHostJsonFile(p.settingsPath);
    const registry = readHostJsonFile(p.registryPath);
    let registered = false;
    if (registry.ok && registry.existed && isRecord(registry.value?.plugins)) {
      registered = Object.hasOwn(registry.value.plugins, WORKBUDDY_PLUGIN_KEY);
    }
    let pluginEnabled = false;
    if (settings.ok && settings.existed && isRecord(settings.value?.enabledPlugins)) {
      pluginEnabled = settings.value.enabledPlugins[WORKBUDDY_PLUGIN_KEY] === true;
    }
    const runtimeReachable = existsSync(path.join(p.runtimeAdapterDir, 'package.json')) && existsSync(path.join(p.runtimeAdapterDir, 'dist'));
    const governanceInitialized = existsSync(p.governanceDir);
    const installed = existsSync(p.marketplaceRoot) || registered || pluginEnabled;

    const result: WorkbuddyDetectDetails = {
      installed,
      hostFound,
      engineFound,
      ...(enginePath !== undefined ? { enginePath } : {}),
      registered,
      pluginEnabled,
      flagOverride: readWorkbuddyGovernanceFlagOverride(p.governanceDir),
      runtimeReachable,
      governanceInitialized,
      settingsExisted: settings.ok && settings.existed,
      paths: [
        { exists: hostFound, path: p.configDir, name: 'WorkBuddy config dir', type: 'dir' as const },
        { exists: engineFound, path: enginePath ?? '(engine not found)', name: 'WorkBuddy engine CLI', type: 'file' as const },
        { exists: existsSync(p.marketplaceRoot), path: p.marketplaceRoot, name: 'PD WorkBuddy marketplace (PD-owned)', type: 'dir' as const },
        { exists: registered, path: p.registryPath, name: 'installed_plugins.json carries PD registration', type: 'file' as const },
        { exists: pluginEnabled, path: p.settingsPath, name: 'settings.json enabledPlugins entry', type: 'file' as const },
        { exists: runtimeReachable, path: p.runtimeAdapterDir, name: 'PD runtime workbuddy-adapter', type: 'dir' as const },
        { exists: governanceInitialized, path: p.governanceDir, name: 'Governance workspace (OD-07)', type: 'dir' as const },
      ],
    };
    return result;
  }
}
