import { existsSync, lstatSync, readdirSync, realpathSync, statSync, readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, cpSync, chmodSync, type Stats } from 'fs';
import fse from 'fs-extra';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { logger } from '../utils/logger.js';
import { getPdDir, getPdRuntimeDir, getPluginExtDir, getInstalledPluginDir, getInstalledPdCliDir, getInstalledBinDir, getInstalledConsoleDir, isWindows } from '../mvp-config.js';
import { applySkillLanguageSelection, type SkillLanguage } from '../skill-language.js';
import { deploysOpenClawPayload, pluginInstallDirs } from './host-target.js';
import { execNpm, legacyNpmInstallEnabled, activePayloadMode, prepareComponentDependencies } from './payload-dependencies.js';
import { isRecord } from './primitives.js';

// 超时常量
const PD_CLI_VERIFICATION_TIMEOUT_MS = 30_000;

export async function checkBuiltPlugin(pluginDir: string): Promise<void> {
  const distDir = path.join(pluginDir, 'plugin', 'dist');
  const pluginJson = path.join(pluginDir, 'plugin', 'openclaw.plugin.json');

  if (!existsSync(distDir) || !existsSync(pluginJson)) {
    throw new Error(`Built plugin files missing at ${distDir}. Package may be corrupted.`);
  }

  const manifestRaw: unknown = JSON.parse(readFileSync(pluginJson, 'utf-8'));
  if (!isRecord(manifestRaw)) {
    throw new Error('openclaw.plugin.json is not a valid object');
  }
  const { activation } = manifestRaw;
  if (!isRecord(activation)) {
    throw new Error('openclaw.plugin.json is missing activation object — PD hooks will not execute via gateway');
  }
  const activationObj = activation;
  const { onCapabilities } = activationObj;
  if (!Array.isArray(onCapabilities) || !(onCapabilities as unknown[]).includes('hook')) {
    throw new Error('openclaw.plugin.json.activation.onCapabilities does not include "hook" — PD hooks will not execute via gateway. Re-bundle after PR #725 is merged.');
  }

  const pkgJsonPath = path.join(pluginDir, 'plugin', 'package.json');
  if (existsSync(pkgJsonPath)) {
    const pkgRaw: unknown = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));
    if (isRecord(pkgRaw)) {
      const { openclaw } = pkgRaw;
      if (isRecord(openclaw)) {
        const openclawObj = openclaw;
        if (openclawObj.setupEntry !== './dist/bundle.js') {
          throw new Error(`plugin package.json openclaw.setupEntry is "${String(openclawObj.setupEntry)}" (expected "./dist/bundle.js") — gateway will not load PD hooks. Re-bundle after PR #725 is merged.`);
        }
      }
    }
  }
}

function filesystemErrorCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null || !Object.hasOwn(error, 'code')) return undefined;
  return (error as Record<string, unknown>).code;
}

/**
 * PRI-1102: a target that exists as a DANGLING link (an interrupted install
 * left a reparse point whose target is gone) is not a directory the installer
 * can copy into. `existsSync` follows the link and reports "missing", so the
 * backup step never moves it, and `ensureDir` then treats it as present —
 * the follow-up mkdir fails with ENOENT and aborts the whole install.
 *
 * Absent targets are created. A dangling link is removed (the link itself only,
 * never a target), and the caller recreates the real directory. Everything
 * else — a real directory, or a link that still resolves — is left untouched,
 * so an existing install is never destroyed by this step.
 */
export async function preparePluginInstallTarget(targetDir: string): Promise<void> {
  let stats: Stats | undefined;
  try {
    stats = lstatSync(targetDir, { throwIfNoEntry: false });
  } catch (error) {
    throw new Error(`Cannot inspect plugin install target ${targetDir}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (stats !== undefined && stats.isSymbolicLink()) {
    let targetAbsent = false;
    try {
      realpathSync(targetDir);
    } catch (error) {
      const code = filesystemErrorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        // EACCES/EPERM/... means the link target may still be a live install
        // this process cannot read. Removing the link would destroy it, so
        // fail closed and let the caller report the refusal.
        throw new Error(
          `Cannot resolve plugin install target ${targetDir}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      // Confirmed absent target (ENOENT/ENOTDIR) — the link itself is the
      // residue of an interrupted install.
      targetAbsent = true;
    }
    if (targetAbsent) {
      // fs-extra's remove unlinks the reparse point instead of traversing it.
      await fse.remove(targetDir);
      logger.warn(`Removed dangling link at ${targetDir} (target missing) — rebuilding the plugin install directory.`);
    }
  }
  await fse.ensureDir(targetDir);
}

/**
 * PRI-1102: a rollback is only as good as the state it returns to. The
 * pre-run state can itself be incomplete (a component the previous run never
 * finished, a link whose target is gone), so "restored" must not be reported
 * as a healthy install without checking what the restored tree actually
 * contains.
 *
 * A directory merely existing is not enough: every executable entry the
 * Console/CLI/gateway consumes at runtime must resolve, and a directory that
 * is a link must still resolve. Only then is the restored state usable.
 */
interface RestoredTreeRequirement {
  readonly dir: string;
  readonly entries: readonly string[];
  /** OpenClaw-only tree: a Codex-only install legitimately has no copy. */
  readonly openClawOnly: boolean;
}

function restoredTreeRequirements(): RestoredTreeRequirement[] {
  return [
    // The runtime root itself (type + link resolution only).
    { dir: getPdRuntimeDir(), entries: [], openClawOnly: false },
    {
      dir: getInstalledConsoleDir(),
      entries: [path.join('dist', 'server.js'), path.join('dist', 'web', 'index.html')],
      openClawOnly: false,
    },
    { dir: getInstalledPdCliDir(), entries: [path.join('dist', 'index.js')], openClawOnly: false },
    { dir: getInstalledPluginDir(), entries: [path.join('dist', 'bundle.js'), 'openclaw.plugin.json'], openClawOnly: false },
    {
      dir: getPluginExtDir(),
      entries: [path.join('dist', 'bundle.js'), 'openclaw.plugin.json', 'package.json'],
      openClawOnly: true,
    },
  ];
}

function describeRestoredDirGap(dir: string, gaps: string[]): boolean {
  let stats: Stats | undefined;
  try {
    stats = lstatSync(dir, { throwIfNoEntry: false });
  } catch (error) {
    gaps.push(`${dir} (unreadable: ${error instanceof Error ? error.message : String(error)})`);
    return false;
  }
  if (stats === undefined) {
    gaps.push(`${dir} (missing)`);
    return false;
  }
  if (stats.isSymbolicLink()) {
    try {
      realpathSync(dir);
    } catch (error) {
      const code = filesystemErrorCode(error);
      gaps.push(`${dir} (${code === 'ENOENT' || code === 'ENOTDIR' ? 'dangling link' : 'unresolvable link'})`);
      return false;
    }
  } else if (!stats.isDirectory()) {
    gaps.push(`${dir} (not a directory)`);
    return false;
  }
  return true;
}

function describeRestoredEntryGap(entry: string, gaps: string[]): void {
  let stats: Stats | undefined;
  try {
    stats = lstatSync(entry, { throwIfNoEntry: false });
  } catch (error) {
    gaps.push(`${entry} (unreadable: ${error instanceof Error ? error.message : String(error)})`);
    return;
  }
  if (stats === undefined) {
    gaps.push(`${entry} (missing)`);
    return;
  }
  if (stats.isSymbolicLink()) {
    try {
      realpathSync(entry);
    } catch (error) {
      const code = filesystemErrorCode(error);
      gaps.push(`${entry} (${code === 'ENOENT' || code === 'ENOTDIR' ? 'dangling link' : 'unresolvable link'})`);
      return;
    }
    // realpath only proves the target EXISTS. The entry is consumed as a file
    // at runtime, so a link to a directory is just as unusable as a missing
    // file path. stat follows the link and reports the target type.
    let targetStats: Stats;
    try {
      targetStats = statSync(entry);
    } catch (error) {
      const code = filesystemErrorCode(error);
      gaps.push(`${entry} (${code === 'ENOENT' || code === 'ENOTDIR' ? 'dangling link' : 'unresolvable link'})`);
      return;
    }
    if (!targetStats.isFile()) {
      gaps.push(`${entry} (not a file)`);
    }
    return;
  }
  if (!stats.isFile()) {
    gaps.push(`${entry} (not a file)`);
  }
}

export function describeRestoredStateGaps(): string[] {
  const gaps: string[] = [];
  for (const requirement of restoredTreeRequirements()) {
    if (requirement.openClawOnly && !deploysOpenClawPayload()) continue;
    if (!describeRestoredDirGap(requirement.dir, gaps)) continue;
    for (const entry of requirement.entries) {
      describeRestoredEntryGap(path.join(requirement.dir, entry), gaps);
    }
  }
  return gaps;
}

export async function installPluginToStaging(pluginDir: string, language: SkillLanguage, backupDir: string | null = null): Promise<void> {
  const builtPluginDir = path.join(pluginDir, 'plugin');
  for (const targetDir of pluginInstallDirs()) {
    await preparePluginInstallTarget(targetDir);
    // PRI-1037 payload fix: npm-era payloads carried a ~16k-file node_modules
    // (the whole pi-ai/openai/anthropic tree, dragged in through the plugin's
    // historical file:./core dependency) plus a `core` junction, in BOTH plugin
    // install dirs. fse.copy(overwrite) never deletes extraneous entries, so
    // that payload survived every upgrade — and OpenClaw's workspace-plugin
    // capture copies plugin files package-by-package into each `agent exec`
    // state under a hard 120s publication budget, timing out every exec. The
    // shipped plugin now declares better-sqlite3 as its only runtime dependency
    // (dist/bundle.js imports it statically; everything else is inlined at
    // build time), so prune the stale trees before the copy and let the
    // installed payload converge to the lean shape.
    // Unconditional removes: fse.remove is a no-op on a missing path, and an
    // existsSync guard would skip dangling `core` links (existsSync follows the
    // link, so it reports false once the link target is gone) and leave the
    // retired surface behind.
    await fse.remove(path.join(targetDir, 'node_modules'));
    await fse.remove(path.join(targetDir, 'core'));
    await fse.copy(builtPluginDir, targetDir, { overwrite: true });

    // OpenClaw publishes skills by name with no locale mechanism. Applying the
    // same selected language to both copies also keeps the canonical package
    // ready if another host is attached later.
    const selection = applySkillLanguageSelection(targetDir, language);
    if (!selection.applied) {
      logger.warn(`Skill language "${language}" not applied at ${targetDir} (${selection.note ?? 'unknown'}) — published skills stay at the manifest default`);
    }
  }
  // A successful host-config refresh is not proof its physical plugin was
  // updated. Compare the two entry-point files before the runtime can commit.
  if (deploysOpenClawPayload()) {
    for (const entry of ['package.json', path.join('dist', 'bundle.js')]) {
      const shared = await fse.readFile(path.join(getInstalledPluginDir(), entry));
      const extension = await fse.readFile(path.join(getPluginExtDir(), entry));
      if (!shared.equals(extension)) throw new Error(`OpenClaw extension payload does not match the deployed runtime plugin: ${entry}`);
    }
    // The replacement payload omits the machine-local binding.
    if (backupDir !== null) {
      const previousBinding = path.join(backupDir, 'mcp-binding.json');
      const nextBinding = path.join(getPluginExtDir(), 'mcp-binding.json');
      if (existsSync(previousBinding) && !existsSync(nextBinding)) {
        copyFileSync(previousBinding, nextBinding);
      }
    }
  }
}

// ADR-0020 §2.3: The OpenClaw config write logic previously lived here as
// `updateOpenClawConfig()`. It has been extracted to OpenClawHostInstaller
// (./installers/openclaw-host-installer.ts) and is invoked via
// `runHostInstallers()` below. This file no longer writes openclaw.json
// directly — the HostInstaller interface keeps install/uninstall host-agnostic.

export async function installPluginDependencies(): Promise<void> {
  for (const extDir of pluginInstallDirs()) {
    await prepareComponentDependencies(extDir, 'Plugin');
  }
}

function getNpmGlobalBinDir(): string | null {
  try {
    const prefix = execNpm(['prefix', '-g']).trim();
    if (!prefix) return null;
    return process.platform === 'win32' ? prefix : path.join(prefix, 'bin');
  } catch {
    return null;
  }
}

/** Outcome of one global-shim discovery/install attempt (PRI-697 review P1). */
export interface GlobalPdShimResult {
  /** true when PD-owned shim files are in place in the npm global bin dir. */
  installed: boolean;
  /** Shim files this run CREATED (absent before) — the rollback set. */
  createdPaths: string[];
  /** PD-owned shim files that already existed and were overwritten in place. */
  replacedPaths: string[];
  /** Foreign-owned `pd` entries found — never written, never rolled back. */
  skippedForeignPaths: string[];
}

/** Fixed filename whitelist for global-shim targets (no caller input). */
// PRI-898 SP1: win32 also carries an extensionless `pd`. cmd.exe/PowerShell
// resolve bare `pd` via PATHEXT to pd.cmd / pd.ps1, but Git Bash (MSYS sh)
// does NOT append PATHEXT — it only finds an exact-named executable. Without
// the extensionless shim, a Git Bash host agent gets command-not-found even
// though the .cmd shim is on PATH (empirically probed: `zzpd.cmd` present,
// bare `zzpd` -> not found). The three files are the full coverage set:
// pd.cmd (cmd), pd.ps1 (PowerShell), pd (Git Bash / MSYS).
const GLOBAL_PD_SHIM_BASENAMES: readonly string[] = isWindows() ? ['pd.cmd', 'pd.ps1', 'pd'] : ['pd'];

/**
 * Render the POSIX-sh forwarding script that exposes a global `pd`.
 *
 * The target goes in SINGLE quotes. Inside `"…"` the shell still expands `$`
 * and backticks and treats `\` as an escape character — and a Windows path is
 * nothing but backslashes — so no complete escape set exists there short of
 * quoting per-character. Single quotes are literal except for `'` itself,
 * which is emitted as the close-escape-reopen idiom. Exported because the
 * win32 write branch is platform-gated while this escaping contract has to be
 * assertable on every runner.
 */
function shSingleQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

export function renderShForwardingShim(targetPath: string): string {
  return `#!/usr/bin/env sh\nexec ${shSingleQuote(targetPath)} "$@"\n`;
}

/**
 * Render the POSIX-sh local pd shim. The node entry path uses the same
 * single-quote contract as the global forwarding shim: double quotes would
 * still expand `$` and backticks.
 */
export function renderLocalPdShim(entryPath: string): string {
  return `#!/usr/bin/env sh\nexec node ${shSingleQuote(entryPath)} "$@"\n`;
}

/** Resolve a whitelisted shim basename under the npm global bin dir. */
function globalShimPath(globalBin: string, basename: string): string {
  if (!GLOBAL_PD_SHIM_BASENAMES.includes(basename)) {
    throw new Error(`Refusing to touch non-whitelisted global shim name: ${basename}`);
  }
  const target = path.resolve(globalBin, basename);
  if (path.dirname(target) !== path.resolve(globalBin)) {
    throw new Error(`Global shim path escaped the npm global bin dir: ${target}`);
  }
  return target;
}

// A legacy path mentioned in a comment is not proof of ownership. Only
// complete known forwarding scripts may be migrated when their target is gone.
// The substitutions below REPLICATE the historical writers' exact byte output
// (format parity, not output escaping): none of the writers escape backslashes
// in Windows paths, so detection must not add escaping either — split/join is
// used instead of String.replace to keep that intent explicit.
function duplicateDoubleQuotes(value: string): string {
  return value.split('"').join('""');
}

function doubleBackticksThenBacktickQuotes(value: string): string {
  return value.split('`').join('``').split('"').join('`"');
}

function backslashQuote(value: string): string {
  return value.split('"').join('\\"');
}

function isLegacyPdShim(content: string): boolean {
  const scripts: string[] = [];
  const bin = path.join(getPluginExtDir(), 'bin');
  const cmd = duplicateDoubleQuotes(path.join(bin, 'pd.cmd'));
  const ps = doubleBackticksThenBacktickQuotes(path.join(bin, 'pd.ps1'));
  scripts.push(`@echo off\ncall "${cmd}" %*`);
  scripts.push(`$shim = "${ps}"\n& $shim @args\nexit $LASTEXITCODE`);
  scripts.push(`#!/usr/bin/env sh\nexec "${backslashQuote(path.join(bin, 'pd'))}" "$@"`);
  for (const root of [getPdRuntimeDir(), getPluginExtDir()]) {
    const entry = path.join(root, 'pd-cli', 'dist', 'index.js');
    scripts.push(`@echo off\nnode "${duplicateDoubleQuotes(entry)}" %*`);
    scripts.push(`$ErrorActionPreference = "Stop"\n$entry = "${doubleBackticksThenBacktickQuotes(entry)}"\n& node $entry @args\nexit $LASTEXITCODE`);
    scripts.push(`#!/usr/bin/env sh\nexec node "${backslashQuote(entry)}" "$@"`);
  }
  return scripts.includes(content.replace(/\r\n/g, '\n').trim());
}

function classifyGlobalPdShim(globalBin: string, installedBinDir: string): { foreignPaths: string[]; existingPdOwned: boolean } {
  const foreignPaths: string[] = [];
  let existingPdOwned = false;
  for (const shim of GLOBAL_PD_SHIM_BASENAMES) {
    const shimPath = globalShimPath(globalBin, shim);
    if (!existsSync(shimPath)) continue;
    let content: string;
    try {
      content = readFileSync(shimPath, 'utf-8');
    } catch {
      foreignPaths.push(shimPath); // unreadable → do not touch
      continue;
    }
    if (content.includes(installedBinDir) || isLegacyPdShim(content)) {
      existingPdOwned = true;
    } else {
      foreignPaths.push(shimPath);
    }
  }
  return { foreignPaths, existingPdOwned };
}

export function installGlobalPdShim(): GlobalPdShimResult | boolean {
  // PRI-898: global-`pd` exposure is decoupled from the payload/dependency
  // mode. The shim is a forwarding script written into the npm global bin —
  // a PATH-managed directory that exists independently of how PD resolves
  // its own dependencies — so it does not belong to the npm-distributed
  // shape only. Gating this on the payload mode skipped it for the
  // self-contained release asset, which is the recommended channel, leaving
  // every self-contained install without a `pd` command (verifyPdCliShim
  // only downgraded to verified_local_only + a stderr warn afterward). The
  // dependency-resolution gate stays where it
  // belongs: installReleaseManagerDependencies / codex-host-installer.
  //
  // Allow skipping global shim installation in smoke tests to avoid
  // polluting the host's npm global bin dir. The bundled pd-cli is
  // still installed locally (getInstalledBinDir); only the global
  // symlink/shim is skipped. Mirrors PD_SKIP_NPM_UPGRADE pattern.
  if (process.env.PD_SKIP_GLOBAL_SHIM === '1' || process.env.PD_SKIP_GLOBAL_SHIM === 'true') {
    logger.info('Skipping global pd shim installation (PD_SKIP_GLOBAL_SHIM set).');
    return false;
  }
  const globalBin = getNpmGlobalBinDir();
  if (!globalBin) return false;
  const installedBinDir = getInstalledBinDir();

  // Ownership gate before ANY write: foreign `pd` entries are never
  // overwritten (uninstaller's isPdOwnedShim discipline, write side).
  const { foreignPaths, existingPdOwned } = classifyGlobalPdShim(globalBin, installedBinDir);
  if (foreignPaths.length > 0) {
    const foreignList = foreignPaths.join(', ');
    logger.warn(`A non-PD "pd" command already exists in the npm global bin dir (${foreignList}) — not overwriting it.`);
    logger.warn(`The bundled PD CLI stays available at "${path.join(installedBinDir, isWindows() ? 'pd.cmd' : 'pd')}". Remove the foreign "pd" yourself if you want the global name.`);
    if (existingPdOwned) {
      logger.warn('PD-owned shim files in the same dir were left untouched to keep the existing installation consistent.');
    }
    return { installed: false, createdPaths: [], replacedPaths: [], skippedForeignPaths: foreignPaths };
  }

  // Rollback bookkeeping: which shim targets already existed (PD-owned)?
  // preExisting drives the replaced-list and the partial-failure residue
  // computation below.
  const preExisting = new Set<string>(
    GLOBAL_PD_SHIM_BASENAMES
      .map((shim) => globalShimPath(globalBin, shim))
      .filter((shimPath) => existsSync(shimPath)),
  );
  const createdPaths: string[] = [];
  const replacedPaths: string[] = [...preExisting];

  try {
    mkdirSync(globalBin, { recursive: true });

    if (isWindows()) {
      const pluginCmd = path.join(installedBinDir, 'pd.cmd');
      const globalCmdPath = globalShimPath(globalBin, 'pd.cmd');
      writeFileSync(globalCmdPath, `@echo off\r\ncall "${pluginCmd.replace(/"/g, '""')}" %*\r\n`, 'utf-8');
      const pluginPs = path.join(installedBinDir, 'pd.ps1');
      const globalPsPath = globalShimPath(globalBin, 'pd.ps1');
      writeFileSync(
        globalPsPath,
        `$shim = "${pluginPs.replace(/`/g, '``').replace(/"/g, '`"')}"\r\n& $shim @args\r\nexit $LASTEXITCODE\r\n`,
        'utf-8',
      );
      // PRI-898 SP1: extensionless POSIX-sh shim forwarding to pd.cmd — the
      // only form Git Bash resolves for a bare `pd`. LF newlines (an MSYS sh
      // rejects CRLF shebang lines), so it shares the POSIX branch's renderer.
      const globalSh = globalShimPath(globalBin, 'pd');
      writeFileSync(globalSh, renderShForwardingShim(pluginCmd), 'utf-8');
      chmodSync(globalSh, 0o755);
    } else {
      const pluginSh = path.join(installedBinDir, 'pd');
      const globalSh = globalShimPath(globalBin, 'pd');
      writeFileSync(globalSh, renderShForwardingShim(pluginSh), 'utf-8');
      chmodSync(globalSh, 0o755);
    }
    // PRI-697 review P1: the success path MUST record which targets are new
    // (created) vs pre-existing PD-owned (replaced) — rollbackGlobalPdShim
    // removes exactly createdPaths when a LATER install step fails. The
    // pre-fix success path left createdPaths empty, silently no-op'ing the
    // rollback while the failure message claimed a clean cleanup.
    for (const shim of GLOBAL_PD_SHIM_BASENAMES) {
      const shimPath = globalShimPath(globalBin, shim);
      if (!preExisting.has(shimPath)) createdPaths.push(shimPath);
    }
    return { installed: true, createdPaths, replacedPaths, skippedForeignPaths: [] };
  } catch (e) {
    logger.warn(`Global pd shim installation failed: ${e instanceof Error ? e.message : String(e)}`);
    // Partial writes may have landed before the failure — hand the raw
    // targets to the caller as createdPaths so the rollback can remove
    // exactly this run's residue.
    const landed = GLOBAL_PD_SHIM_BASENAMES
      .map((shim) => globalShimPath(globalBin, shim))
      .filter((shimPath) => existsSync(shimPath) && !preExisting.has(shimPath));
    return { installed: false, createdPaths: landed, replacedPaths: [], skippedForeignPaths: [] };
  }
}

export function tryUpgradePdCliFromNpm(installedPdCliDir: string): void {
  // The npm upgrade stays gated on the legacy env var (PRI-697 keeps the
  // behavior): a registry pd-cli version can import exports the bundled
  // core no longer has, so upgrading is only for the explicit recovery
  // path where the whole shape is registry-resolved anyway. The skip
  // message reports the ACTUAL payload mode — it used to claim
  // "self-contained release asset" even in npm-distributed installs.
  if (!legacyNpmInstallEnabled()) {
    if (activePayloadMode === 'npm-distributed') {
      logger.info('Skipping npm pd-cli upgrade (bundled pd-cli is authoritative; set PD_ALLOW_LEGACY_NPM_INSTALL to enable registry upgrades).');
    } else {
      logger.info('Skipping npm pd-cli upgrade for the self-contained release asset.');
    }
    return;
  }
  // Allow skipping the npm upgrade in smoke tests / offline environments.
  // The bundled pd-cli is built from the current repo state and is the
  // authoritative version for testing. Upgrading to an npm-published version
  // can introduce incompatibilities (e.g., when local core has removed
  // exports that the npm pd-cli still imports).
  if (process.env.PD_SKIP_NPM_UPGRADE === '1' || process.env.PD_SKIP_NPM_UPGRADE === 'true') {
    logger.info('Skipping pd-cli npm upgrade (PD_SKIP_NPM_UPGRADE set).');
    return;
  }
  try {
    const npmVersion = execNpm(['view', '@principles/pd-cli', 'version'], undefined, 15_000).trim();

    // Fully anchored semver: this value is interpolated into a cmd.exe
    // command line below, so a registry response carrying shell
    // metacharacters after a valid-looking prefix must be rejected outright.
    if (!npmVersion || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(npmVersion)) return;

    const localPkgPath = path.join(installedPdCliDir, 'package.json');
    const localPkg = JSON.parse(readFileSync(localPkgPath, 'utf-8')) as { version: string };
    const localVersion = localPkg.version;

    if (npmVersion === localVersion) return;

    logger.info(`Upgrading pd-cli from bundled v${localVersion} to npm v${npmVersion}...`);

    const tmpDir = path.join(installedPdCliDir, '__npm_upgrade_tmp');
    try {
      mkdirSync(tmpDir, { recursive: true });
      // Platform dispatch (CodeRabbit review): cmd.exe does not exist on
      // POSIX, where npm is a real executable and can be spawned directly.
      // Keep tmpDir out of the shell-visible command line: cmd.exe reparses
      // it, and valid Windows path characters such as `&`/`%` would alter the
      // command. npm maps npm_config_pack_destination to --pack-destination,
      // so the destination travels through process environment instead. The
      // only registry-derived argv value remains the charset-restricted semver.
      const packArgs = ['pack', `@principles/pd-cli@${npmVersion}`];
      const packEnv = { ...process.env, npm_config_pack_destination: tmpDir };
      if (process.platform === 'win32') {
        execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm', ...packArgs], {
          encoding: 'utf-8',
          timeout: 30_000,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: packEnv,
        });
      } else {
        execFileSync('npm', packArgs, {
          encoding: 'utf-8',
          timeout: 30_000,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: packEnv,
        });
      }

      const tgzFiles = readdirSync(tmpDir).filter(f => f.endsWith('.tgz'));
      const [tgzFile] = tgzFiles;
      if (!tgzFile) {
        logger.info('No npm tarball found, keeping bundled version.');
        return;
      }

      const extractDir = path.join(tmpDir, 'extracted');
      mkdirSync(extractDir, { recursive: true });
      execFileSync('tar', ['-xzf', path.join(tmpDir, tgzFile), '-C', extractDir], {
        encoding: 'utf-8',
        timeout: 15_000,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const packageDir = path.join(extractDir, 'package');
      if (!existsSync(path.join(packageDir, 'dist', 'index.js'))) {
        logger.info('Npm package structure unexpected, keeping bundled version.');
        return;
      }

      rmSync(path.join(installedPdCliDir, 'dist'), { recursive: true, force: true });
      cpSync(path.join(packageDir, 'dist'), path.join(installedPdCliDir, 'dist'), { recursive: true });
      if (existsSync(path.join(packageDir, 'package.json'))) {
        copyFileSync(path.join(packageDir, 'package.json'), localPkgPath);
      }

      logger.success(`pd-cli upgraded to v${npmVersion}`);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.info(`pd-cli npm upgrade skipped (${msg}). Bundled version is functional.`);
  }
}

/**
 * Deploy the bundled pd-cli into the runtime + local bin shims + (npm-
 * distributed payload only) the global `pd` shim. Returns the global-shim
 * transaction bookkeeping so install() can roll the global side effect back
 * on failure (PRI-697 review P1): globalShim is null when no global write
 * was attempted (skip gates / payload mode), otherwise it records which
 * shim files this run CREATED (rollback removes them) vs which PD-owned
 * files it replaced in place (rollback keeps them — a pre-existing PD
 * install keeps its global command).
 */
export function syncPdCli(pluginDir: string): { ok: boolean; globalShim: GlobalPdShimResult | null } {
  const pdCliSourceDir = path.join(pluginDir, 'pd-cli');
  const distDir = path.join(pdCliSourceDir, 'dist');

  if (!existsSync(path.join(distDir, 'index.js'))) {
    throw new Error('PD CLI dist/index.js not found in package. Cannot install pd command.');
  }

  const installedPdCliDir = getInstalledPdCliDir();
  rmSync(installedPdCliDir, { recursive: true, force: true });
  mkdirSync(installedPdCliDir, { recursive: true });
  cpSync(distDir, path.join(installedPdCliDir, 'dist'), { recursive: true });
  copyFileSync(path.join(pdCliSourceDir, 'package.json'), path.join(installedPdCliDir, 'package.json'));
  const bundledNodeModules = path.join(pdCliSourceDir, 'node_modules');
  if (existsSync(bundledNodeModules)) {
    cpSync(bundledNodeModules, path.join(installedPdCliDir, 'node_modules'), { recursive: true });
  }

  // G3 §10.5: the pd-cli sibling links (core / host-runtime / codex-adapter /
  // workbuddy-adapter / install-layout / principles-disciple) are NO LONGER
  // hand-rolled here. install() materializes them via
  // ensurePdCliResolution() AFTER installPdCliDependencies(), so a physical
  // copy produced by the dependency stage can never be silently kept — this
  // block used to short-circuit on existsSync() and leave npm-materialized
  // copies in place.
  tryUpgradePdCliFromNpm(installedPdCliDir);

  const installedBinDir = getInstalledBinDir();
  mkdirSync(installedBinDir, { recursive: true });
  const installedEntry = path.join(installedPdCliDir, 'dist', 'index.js');

  if (isWindows()) {
    const cmdShim = [
      '@echo off',
      `node "${installedEntry.replace(/"/g, '""')}" %*`,
      '',
    ].join('\r\n');
    writeFileSync(path.join(installedBinDir, 'pd.cmd'), cmdShim, 'utf-8');
    const psShim = [
      '$ErrorActionPreference = "Stop"',
      `$entry = "${installedEntry.replace(/`/g, '``').replace(/"/g, '`"')}"`,
      '& node $entry @args',
      'exit $LASTEXITCODE',
      '',
    ].join('\r\n');
    writeFileSync(path.join(installedBinDir, 'pd.ps1'), psShim, 'utf-8');
  } else {
    const shShim = renderLocalPdShim(installedEntry);
    const target = path.join(installedBinDir, 'pd');
    writeFileSync(target, shShim, 'utf-8');
    chmodSync(target, 0o755);
  }

  // PRI-697 review P1: propagate the structured global-shim outcome so the
  // install transaction can roll the global side effect back on failure.
  // Plain false (smoke-env skip gate, or an unresolvable npm global bin)
  // carries no residue.
  const shimResult = installGlobalPdShim();
  if (typeof shimResult === 'boolean') return { ok: shimResult, globalShim: null };
  return { ok: shimResult.installed, globalShim: shimResult };
}

export function verifyPdCliShim(): { localOk: boolean; globalOk: boolean; localPath: string; localError?: string } {
  const localShim = path.join(getInstalledBinDir(), isWindows() ? 'pd.cmd' : 'pd');
  let localOk = false;
  let localError: string | undefined;
  try {
    const installedEntry = path.join(getInstalledPdCliDir(), 'dist', 'index.js');
    execFileSync(process.execPath, [installedEntry, '--version'], { stdio: 'pipe', timeout: PD_CLI_VERIFICATION_TIMEOUT_MS, windowsHide: true, env: { ...process.env, PD_INVOCATION_SOURCE: 'installer' } });
    localOk = true;
  } catch (e: unknown) {
    let detail = 'unknown error';
    if (typeof e === 'object' && e !== null) {
      const stderr = Object.hasOwn(e, 'stderr') ? Reflect.get(e, 'stderr') : undefined;
      const message = Object.hasOwn(e, 'message') ? Reflect.get(e, 'message') : undefined;
      const stderrText = Buffer.isBuffer(stderr) ? stderr.toString().trim().slice(0, 500) : '';
      if (stderrText.length > 0) detail = stderrText;
      else if (typeof message === 'string' && message.trim().length > 0) detail = message.trim().slice(0, 500);
    } else if (typeof e === 'string' && e.trim().length > 0) {
      detail = e.trim().slice(0, 500);
    }
    localError = detail;
    logger.warn(`PD CLI local verification failed: ${detail}`);
    // First-install sequencing (WorkBuddy remediation): on a fresh home the
    // ~/.pd active record is written only at commit (AFTER this verify), and
    // host targets that deploy no OpenClaw legacy overlay (--host workbuddy)
    // have no fallback branch in the version report — so the version probe
    // legitimately reports active_record_missing here. That exact shape
    // proves the deployed CLI EXECUTES (entry reachable, imports resolved);
    // activation arrives at commit. Strict behavior is preserved whenever an
    // active record already exists (upgrades).
    const activeRecordPath = path.join(getPdDir(), 'active.json');
    if (detail.includes('no active release record') && !existsSync(activeRecordPath)) {
      localOk = true;
      localError = undefined;
      logger.info('PD CLI executed without an activation record (first install); the record is written at commit.');
    }
  }

  const globalOk = (() => {
    try {
      if (isWindows()) {
        // 'pd' is an npm .cmd shim on Windows — resolve via cmd.exe with a
        // constant argv array (no shell string, no interpolation).
        execFileSync('cmd.exe', ['/c', 'pd', '--version'], { stdio: 'pipe', timeout: PD_CLI_VERIFICATION_TIMEOUT_MS, windowsHide: true, env: { ...process.env, PD_INVOCATION_SOURCE: 'installer' } });
      } else {
        execFileSync('pd', ['--version'], { stdio: 'pipe', timeout: PD_CLI_VERIFICATION_TIMEOUT_MS, windowsHide: true, env: { ...process.env, PD_INVOCATION_SOURCE: 'installer' } });
      }
      return true;
    } catch {
      return false;
    }
  })();

  return { localOk, globalOk, localPath: localShim, localError };
}
