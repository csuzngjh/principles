import { existsSync, lstatSync, realpathSync, readFileSync, mkdirSync, rmSync, cpSync, renameSync, symlinkSync, type Stats } from 'fs';
import { pathToFileURL } from 'node:url';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { t } from '../i18n.js';
import { getPdRuntimeDir, getInstalledPdCliDir, getInstalledConsoleDir, getHomeDir, isWindows } from '../mvp-config.js';
import { getInstallLayoutPaths } from '@principles/install-layout';
import { digestDirectory } from '../update/install-layout.js';
import { pluginInstallDirs } from './host-target.js';
import { isRecord } from './primitives.js';
import { runNpmInstall, isNpmDependencyResolutionEnabled, prepareComponentDependencies } from './payload-dependencies.js';

/**
 * PRI-672: the ReleaseManager authority module ships as the release-manager/
 * payload component (package name create-principles-disciple). Installed to
 * ~/.pd/runtime so the console's rewritten `create-principles-disciple`
 * dependency resolves; installConsole creates the resolution link.
 */
function getInstalledReleaseManagerDir(): string {
  return path.join(getPdRuntimeDir(), 'release-manager');
}

export function installBundledReleaseManagerPackage(pluginDir: string): void {
  const source = path.join(pluginDir, 'release-manager');
  const destination = getInstalledReleaseManagerDir();
  if (!existsSync(path.join(source, 'package.json')) || !existsSync(path.join(source, 'dist', 'update', 'release-manager-authority.js'))) {
    throw new Error('Bundled release-manager component is incomplete (missing package.json or dist/update/release-manager-authority.js). Re-run the installer with a current package.');
  }
  rmSync(destination, { recursive: true, force: true });
  cpSync(source, destination, { recursive: true });
}

/**
 * PR #1525 review: the npm-distributed payload ships release-manager/ as
 * package.json + dist only — no node_modules. Without its own dependencies
 * (tuf-js / @tufjs/models) the authority module's static import chain
 * (release-manager → trust-metadata → tuf-js) cannot resolve, and the gap
 * would only surface later as `installer_missing` in the console. The
 * self-contained payload ships the bundle-time npm ci node_modules, so
 * registry resolution runs for the npm-distributed shape only.
 */
export async function installReleaseManagerDependencies(): Promise<void> {
  if (!isNpmDependencyResolutionEnabled()) return;
  await runNpmInstall(getInstalledReleaseManagerDir(), 'ReleaseManager');
}

/**
 * PR #1525 review smoke: import the REAL authority module from the installed
 * tree so a dependency gap fails the install loudly here with a structured
 * message instead of surfacing as `installer_missing` at console runtime.
 * Mode-independent — the self-contained payload's shipped node_modules is
 * proven the same way.
 */
export async function verifyReleaseManagerAuthorityImports(): Promise<void> {
  const installedDir = getInstalledReleaseManagerDir();
  // The Console reaches the authority through the registered public seam
  // (`create-principles-disciple/update-console` → dist/update/console-surface.js),
  // so that entry is what this probe loads when present: it proves the seam
  // file deployed AND that its sibling re-exports (authority / journal /
  // layout / manager) resolve with the installed dependencies. Self-contained
  // assets published BEFORE the seam shipped carry no console-surface.js and
  // are still installable — their co-installed Console imports the authority
  // entry, so that stays the fallback rather than turning an older asset into
  // an install failure.
  const seamPath = path.join(installedDir, 'dist', 'update', 'console-surface.js');
  const authorityPath = path.join(installedDir, 'dist', 'update', 'release-manager-authority.js');
  const entryPath = existsSync(seamPath) ? seamPath : authorityPath;
  if (!existsSync(entryPath)) {
    throw new Error('Installed release-manager authority module not found — installation is incomplete.');
  }
  try {
    await import(pathToFileURL(entryPath).href);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `ReleaseManager authority module failed to load — its runtime dependencies are incomplete. Re-run the installer to repair the installation. (${detail})`,
      { cause: error },
    );
  }
}

export function installConsole(consoleDir: string): void {
  const consoleSrc = path.join(consoleDir, 'console');
  const consoleDest = getInstalledConsoleDir();

  if (!existsSync(consoleSrc)) {
    throw new Error('Console bundle not found in package. Cannot install pd-console.');
  }

  const serverJs = path.join(consoleSrc, 'dist', 'server.js');
  const webIndex = path.join(consoleSrc, 'dist', 'web', 'index.html');
  if (!existsSync(serverJs)) {
    throw new Error('Console dist/server.js not found in bundle. Package may be corrupted.');
  }
  if (!existsSync(webIndex)) {
    throw new Error('Console dist/web/index.html not found in bundle. Package may be corrupted.');
  }

  rmSync(consoleDest, { recursive: true, force: true });
  cpSync(consoleSrc, consoleDest, { recursive: true });

  // G3 §10.5: the console's sibling links (core / host-runtime / install-layout
  // / principles-disciple / create-principles-disciple) are materialized by
  // ensureConsoleResolution() AFTER installConsoleDependencies() — see
  // ensurePdCliResolution() for why the old existsSync() short-circuit was
  // removed instead of kept.
}

function getInstalledCoreDir(): string {
  return path.join(getPdRuntimeDir(), 'core');
}

function getInstalledHostRuntimeDir(): string {
  return path.join(getPdRuntimeDir(), 'host-runtime');
}

function getInstalledCodexAdapterDir(): string {
  return path.join(getPdRuntimeDir(), 'codex-adapter');
}

function getInstalledWorkbuddyAdapterDir(): string {
  return path.join(getPdRuntimeDir(), 'workbuddy-adapter');
}

/**
 * Gate 4 (PRI-1071): the shared MCP server installs as a runtime sibling so
 * the three host launchers can point their PD-owned bindings at one canonical
 * entry (~/.pd/runtime/pd-mcp-server/dist/index.js).
 */
export function getInstalledMcpServerDir(): string {
  return getInstallLayoutPaths(getHomeDir()).mcpServerDir;
}

/**
 * Gate 4 (PRI-1071): deploy the bundled @principles/pd-mcp-server the same
 * way as the codex/workbuddy adapters. Observable skip (not a failure) for
 * installer builds older than the component — the host launchers then fail
 * closed at launch with the honest "server entry missing" state (SPEC §3.5).
 * Link materialization happens via ensureComponentFileDependencyLinks AFTER
 * all siblings exist (same ordering contract as the codex adapter).
 */
export function installBundledMcpServer(pluginDir: string): boolean {
  const mcpServerSrc = path.join(pluginDir, 'pd-mcp-server');
  const mcpServerDest = getInstalledMcpServerDir();

  if (!existsSync(mcpServerSrc)) {
    logger.warn(
      `Bundled @principles/pd-mcp-server not found in this installer package (${mcpServerSrc}) — the pd-recall MCP tool stays unavailable in this deployment. Hook/CLI/Console installation is unaffected.`,
    );
    return false;
  }

  const mcpServerPkgJson = path.join(mcpServerSrc, 'package.json');
  const mcpServerDistEntry = path.join(mcpServerSrc, 'dist', 'index.js');
  if (!existsSync(mcpServerPkgJson) || !existsSync(mcpServerDistEntry)) {
    throw new Error('Bundled @principles/pd-mcp-server is incomplete (missing package.json / dist/index.js). Package may be corrupted.');
  }

  rmSync(mcpServerDest, { recursive: true, force: true });
  cpSync(mcpServerSrc, mcpServerDest, { recursive: true });
  return true;
}

export function installBundledCore(pluginDir: string): void {
  const coreSrc = path.join(pluginDir, 'core');
  const coreDest = getInstalledCoreDir();

  if (!existsSync(coreSrc)) {
    throw new Error('Bundled @principles/core not found in package. Cannot resolve runtime dependencies.');
  }

  const corePkgJson = path.join(coreSrc, 'package.json');
  const coreDist = path.join(coreSrc, 'dist');
  if (!existsSync(corePkgJson) || !existsSync(coreDist)) {
    throw new Error('Bundled @principles/core is incomplete (missing package.json or dist). Package may be corrupted.');
  }

  rmSync(coreDest, { recursive: true, force: true });
  cpSync(coreSrc, coreDest, { recursive: true });
}

export function installBundledHostRuntime(pluginDir: string): void {
  const hostRuntimeSrc = path.join(pluginDir, 'host-runtime');
  const hostRuntimeDest = getInstalledHostRuntimeDir();

  if (!existsSync(hostRuntimeSrc)) {
    throw new Error('Bundled @principles/host-runtime not found in package. Cannot resolve runtime dependencies.');
  }

  const hostRuntimePkgJson = path.join(hostRuntimeSrc, 'package.json');
  const hostRuntimeDist = path.join(hostRuntimeSrc, 'dist');
  if (!existsSync(hostRuntimePkgJson) || !existsSync(hostRuntimeDist)) {
    throw new Error('Bundled @principles/host-runtime is incomplete (missing package.json or dist). Package may be corrupted.');
  }

  rmSync(hostRuntimeDest, { recursive: true, force: true });
  cpSync(hostRuntimeSrc, hostRuntimeDest, { recursive: true });
}

/**
 * PRI-624: pd-cli's `codex worker` / `codex ingest catch-up` commands import
 * the workspace worker cycle from @principles/codex-adapter, so the bundled
 * package is installed as a runtime sibling exactly like host-runtime.
 */
export function installBundledCodexAdapter(pluginDir: string): void {
  const codexAdapterSrc = path.join(pluginDir, 'codex-adapter');
  const codexAdapterDest = getInstalledCodexAdapterDir();

  if (!existsSync(codexAdapterSrc)) {
    throw new Error('Bundled @principles/codex-adapter not found in package. Cannot resolve runtime dependencies.');
  }

  const codexAdapterPkgJson = path.join(codexAdapterSrc, 'package.json');
  const codexAdapterDist = path.join(codexAdapterSrc, 'dist');
  if (!existsSync(codexAdapterPkgJson) || !existsSync(codexAdapterDist)) {
    throw new Error('Bundled @principles/codex-adapter is incomplete (missing package.json or dist). Package may be corrupted.');
  }

  rmSync(codexAdapterDest, { recursive: true, force: true });
  cpSync(codexAdapterSrc, codexAdapterDest, { recursive: true });
}

/**
 * P1: structural package-name validation. Unscoped names have exactly one
 * segment; scoped names exactly `@scope/pkg`. This is deliberately NOT one
 * regex: "." / ".." pass a character-class test, yet path.join() normalizes
 * them onto node_modules / the scope parent / the component root.
 */
function isSafeNameSegment(segment: string): boolean {
  return segment.length > 0 && segment !== '.' && segment !== '..' && /^[A-Za-z0-9._-]+$/.test(segment);
}

function parseDependencyName(name: string): string[] | undefined {
  const scoped = name.startsWith('@');
  const raw = (scoped ? name.slice(1) : name).split('/');
  if (scoped ? raw.length !== 2 : raw.length !== 1) return undefined;
  if (!raw.every(isSafeNameSegment)) return undefined;
  if (!scoped) return raw;
  const [scope, packageName] = raw;
  return scope !== undefined && packageName !== undefined ? [`@${scope}`, packageName] : undefined;
}

/**
 * P1: `target` must be a STRICT descendant of `root` (never root itself, never
 * `..`, never an absolute escape). Applied to the lexical link path, the real
 * node_modules directory (which must stay inside the component) and any
 * symlinked ancestor we are about to create or delete through.
 */
function assertStrictlyInside(root: string, target: string, componentLabel: string): void {
  const relative = path.relative(root, target);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(
      `Installed ${componentLabel} dependency link path escapes the install tree (${target} is not strictly inside ${root}).`,
    );
  }
}

/** P1: an existing path used as a link parent must be a real directory, not a symlink. */
function assertRealParentDirectory(dir: string, componentLabel: string): void {
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    throw new Error(
      `Installed ${componentLabel} dependency link parent is missing (${dir}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Installed ${componentLabel} dependency link parent must not be a symbolic link (${dir}).`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Installed ${componentLabel} dependency link parent must be a directory (${dir}).`);
  }
}

interface ComponentFileDependencyLink {
  segments: string[];
  siblingReal: string;
  linkPath: string;
}

/**
 * P1 two-phase planning: resolve + validate every `file:../` dependency and
 * its final link path without mutating anything. Only a fully valid plan is
 * returned, so an invalid later entry cannot leave earlier links half-applied.
 */
function planComponentFileDependencyLinks(
  componentDir: string,
  componentLabel: string,
  dependencies: Record<string, unknown>,
): ComponentFileDependencyLink[] {
  const runtimeDir = getPdRuntimeDir();
  const runtimeDirReal = realpathSync(runtimeDir);
  const nodeModulesDir = path.join(componentDir, 'node_modules');
  const operations: ComponentFileDependencyLink[] = [];

  for (const [name, ref] of Object.entries(dependencies)) {
    if (typeof ref !== 'string' || !ref.startsWith('file:../')) continue;
    const siblingName = ref.slice('file:../'.length);
    // rc-1: only a single ordinary sibling segment; "." / ".." and separators
    // must not resolve the ref outside the runtime dir.
    if (!isSafeNameSegment(siblingName)) {
      throw new Error(`Installed ${componentLabel} declares an unsupported file dependency ref "${ref}" for ${name}.`);
    }
    const segments = parseDependencyName(name);
    if (segments === undefined) {
      throw new Error(`Installed ${componentLabel} declares an unsupported dependency name "${name}".`);
    }

    const siblingDir = path.join(runtimeDir, siblingName);
    if (!existsSync(siblingDir)) {
      throw new Error(`${componentLabel} depends on ${ref} but the sibling runtime component is missing: ${siblingDir}`);
    }
    const siblingReal = realpathSync(siblingDir);
    // The sibling must resolve to exactly <runtime>/<siblingName>: a symlink
    // that redirects the link target outside the runtime is not a sibling.
    if (path.relative(runtimeDirReal, siblingReal) !== siblingName) {
      throw new Error(`Installed ${componentLabel} declares a file dependency ref that resolves outside the runtime dir: "${ref}".`);
    }

    const linkPath = path.join(nodeModulesDir, ...segments);
    // Lexical boundary + segment-count: path.join() collapses "." / ".." and
    // repeated separators, so the normalized path must still have exactly the
    // declared number of segments and be a strict descendant of node_modules.
    const relative = path.relative(nodeModulesDir, linkPath);
    if (relative.split(path.sep).length !== segments.length) {
      throw new Error(`Installed ${componentLabel} declares an unsupported dependency name "${name}".`);
    }
    assertStrictlyInside(nodeModulesDir, linkPath, componentLabel);
    operations.push({ segments, siblingReal, linkPath });
  }
  return operations;
}

/**
 * PRI-711 (generalized for ADR-0020 host adapters): materialize node_modules
 * links for an INSTALLED runtime component so its declared `file:../<component>`
 * dependencies resolve under ESM realpath rules. Data-driven from the deployed
 * manifest: every dependency whose ref starts with `file:../` names a sibling
 * runtime component directory. An existing correct link is kept; a stale
 * physical copy or a wrong-target link is replaced with the canonical
 * junction/symlink. Idempotent. MUST run after the component AND all its
 * file:../ siblings are installed — a missing sibling means a corrupted
 * payload or a call-order regression, which fails the install loudly.
 */
export function ensureComponentFileDependencyLinks(componentDir: string, componentLabel: string): void {
  const manifestPath = path.join(componentDir, 'package.json');
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  } catch (error) {
    throw new Error(
      `Installed ${componentLabel} package.json is missing or malformed (${manifestPath}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isRecord(manifest)) {
    throw new Error(`Installed ${componentLabel} package.json must contain an object (${manifestPath}).`);
  }
  if (manifest.dependencies !== undefined && !isRecord(manifest.dependencies)) {
    throw new Error(`Installed ${componentLabel} package.json dependencies must be an object (${manifestPath}).`);
  }
  // P1: validate EVERYTHING before touching the filesystem. A manifest is
  // untrusted input, and a name that normalizes to node_modules / the scope
  // parent / the component root must never reach a recursive delete.
  const operations = planComponentFileDependencyLinks(componentDir, componentLabel, manifest.dependencies ?? {});
  if (operations.length === 0) return;

  const componentDirReal = realpathSync(componentDir);
  const nodeModulesDir = path.join(componentDir, 'node_modules');
  // P1: node_modules itself must be a real directory inside the component —
  // a symlinked parent would redirect every link/delete outside the install.
  mkdirSync(nodeModulesDir, { recursive: true });
  assertRealParentDirectory(nodeModulesDir, componentLabel);
  const nodeModulesReal = realpathSync(nodeModulesDir);
  assertStrictlyInside(componentDirReal, nodeModulesReal, componentLabel);

  for (const operation of operations) {
    const { segments, siblingReal, linkPath } = operation;
    if (segments.length === 2) {
      // scoped parent: create only when absent; never replace an existing
      // real directory (npm may legitimately share it) and never follow a
      // symlinked parent.
      const scopeSegment = segments[0] as string;
      const scopeDir = path.join(nodeModulesDir, scopeSegment);
      let scopeStat: Stats | undefined;
      try {
        scopeStat = lstatSync(scopeDir);
      } catch {
        scopeStat = undefined;
      }
      if (scopeStat === undefined) mkdirSync(scopeDir);
      assertRealParentDirectory(scopeDir, componentLabel);
      assertStrictlyInside(nodeModulesReal, realpathSync(scopeDir), componentLabel);
    }

    let stat: Stats | undefined;
    try {
      stat = lstatSync(linkPath);
    } catch {
      stat = undefined; // ENOENT — create below
    }
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) {
        try {
          if (realpathSync(linkPath) === siblingReal) continue;
        } catch {
          // Unreadable link target — fall through to replace.
        }
      }
      // linkPath was proven to be a strict descendant of node_modules during
      // planning, and both parent levels were re-verified as real directories
      // above, so the only recursive delete stays inside the component tree.
      rmSync(linkPath, { recursive: stat.isDirectory() && !stat.isSymbolicLink(), force: true });
    }
    if (isWindows()) {
      symlinkSync(siblingReal, linkPath, 'junction');
    } else {
      symlinkSync(path.relative(path.dirname(linkPath), siblingReal), linkPath, 'dir');
    }
  }
}

/**
 * G3 §10.5: materialize the INSTALLED pd-cli's `file:../` sibling links
 * (core / host-runtime / codex-adapter / workbuddy-adapter / install-layout /
 * principles-disciple) through the shared helper. Replaces the hand-rolled
 * per-dependency blocks that used to live in syncPdCli(): those short-circuited
 * on existsSync(), so an npm-materialized physical copy silently won over the
 * intended runtime sibling.
 *
 * Ordering contract: MUST run after installPdCliDependencies() (the dependency
 * stage is what can (re)materialize node_modules) AND after every sibling is
 * deployed. A missing sibling fails the install loud (the helper).
 */
export function ensurePdCliResolution(): void {
  ensureComponentFileDependencyLinks(getInstalledPdCliDir(), '@principles/pd-cli');
}

/**
 * G3 §10.5: same contract for the INSTALLED pd-console (core / host-runtime /
 * install-layout / principles-disciple / create-principles-disciple). Runs
 * after installConsoleDependencies() so npm-materialized copies are corrected
 * instead of silently kept.
 */
export function ensureConsoleResolution(): void {
  ensureComponentFileDependencyLinks(getInstalledConsoleDir(), '@principles/pd-console');
}

/**
 * PRI-711: materialize node_modules links for the INSTALLED codex-adapter so
 * its declared `file:../<component>` dependencies resolve under ESM realpath
 * rules. The adapter's dist imports @principles/host-runtime and
 * @principles/core, and pd-cli's eager import graph (health-codex) statically
 * imports the adapter — without these links every pd command dies with
 * ERR_MODULE_NOT_FOUND at startup (observed 2026-09-09: the 1.231.2 full
 * update swapped in Slice-D pd-cli while the deployed adapter, laid down by
 * older installers, had no node_modules at all).
 */
export function ensureCodexAdapterResolution(): void {
  ensureComponentFileDependencyLinks(getInstalledCodexAdapterDir(), '@principles/codex-adapter');
}

/**
 * PRI-1145: the INSTALLED host-runtime declares the same `file:../<component>`
 * siblings as the other runtime components (core / install-layout), but it was
 * the only one with no `ensure*Resolution()` caller. `installBundledHostRuntime`
 * therefore left the npm-materialized `node_modules/@principles/core` physical
 * copy in place, so a second core byte lived on the machine outside the
 * "every component resolves the canonical runtime core" invariant. Reuses the
 * shared helper (Connection Before Creation) instead of a new mechanism.
 *
 * Ordering contract: MUST run after installBundledHostRuntime() AND after every
 * `file:../` sibling it declares is deployed (core, install-layout). A missing
 * sibling fails the install loud (the helper).
 */
export function ensureHostRuntimeResolution(): void {
  ensureComponentFileDependencyLinks(getInstalledHostRuntimeDir(), '@principles/host-runtime');
}

/**
 * PRI-1201: the INSTALLED release-manager component declares the same
 * `file:../<component>` sibling contract as every other runtime component
 * (@principles/install-layout), but — exactly like host-runtime before
 * PRI-1145 — it had no `ensure*Resolution()` caller. `installBundledReleaseManagerPackage`
 * + `installReleaseManagerDependencies` (and the self-contained payload's
 * build-time npm ci) therefore left a physical `node_modules/@principles/
 * install-layout` copy behind: a second install-layout byte that never
 * refreshes with the canonical sibling. Reuses the shared helper
 * (Connection Before Creation) instead of a new mechanism.
 *
 * Ordering contract: MUST run after installReleaseManagerDependencies() (that
 * stage is what can materialize node_modules) AND after installBundledLayoutPackage()
 * deployed the install-layout sibling. It also precedes
 * verifyReleaseManagerAuthorityImports() so the probe loads the module through
 * the canonical sibling. A missing sibling fails the install loud (the helper).
 */
export function ensureReleaseManagerResolution(): void {
  ensureComponentFileDependencyLinks(getInstalledReleaseManagerDir(), '@principles/release-manager');
}

/**
 * SPEC workbuddy-host-adapter §4.1/§5: the bundled @principles/workbuddy-adapter
 * payload installs as a runtime sibling exactly like codex-adapter, and its
 * `file:../<component>` dependency links are materialized the same way so the
 * plugin wrapper resolves core/host-runtime/install-layout under ESM realpath
 * rules.
 *
 * Unlike codex-adapter, the payload's ABSENCE is an observable skip, not a
 * failure: installer builds published before the adapter component landed (or
 * cut from a tree where it is not yet bundled) still deploy OpenClaw/Codex
 * untouched; the WorkBuddy host installer then reports
 * workbuddy_adapter_payload_missing for --host workbuddy (rc-9).
 */
export function installBundledWorkbuddyAdapter(pluginDir: string): boolean {
  const workbuddyAdapterSrc = path.join(pluginDir, 'workbuddy-adapter');
  const workbuddyAdapterDest = getInstalledWorkbuddyAdapterDir();

  if (!existsSync(workbuddyAdapterSrc)) {
    logger.warn(
      `Bundled @principles/workbuddy-adapter not found in this installer package (${workbuddyAdapterSrc}) — the WorkBuddy host stays unavailable in this deployment. OpenClaw/Codex installation is unaffected.`,
    );
    return false;
  }

  const workbuddyAdapterPkgJson = path.join(workbuddyAdapterSrc, 'package.json');
  const workbuddyAdapterDist = path.join(workbuddyAdapterSrc, 'dist');
  if (!existsSync(workbuddyAdapterPkgJson) || !existsSync(workbuddyAdapterDist)) {
    throw new Error('Bundled @principles/workbuddy-adapter is incomplete (missing package.json or dist). Package may be corrupted.');
  }

  rmSync(workbuddyAdapterDest, { recursive: true, force: true });
  cpSync(workbuddyAdapterSrc, workbuddyAdapterDest, { recursive: true });
  return true;
}

/**
 * Materialize the resolution links for the INSTALLED workbuddy-adapter.
 * Mirrors ensureCodexAdapterResolution; tolerates the component's absence
 * (observable skip — see installBundledWorkbuddyAdapter).
 */
export function ensureWorkbuddyAdapterResolution(): { installed: boolean; skipReason?: string } {
  const workbuddyAdapterDir = getInstalledWorkbuddyAdapterDir();
  if (!existsSync(workbuddyAdapterDir)) {
    return { installed: false, skipReason: 'workbuddy_adapter_not_installed' };
  }
  ensureComponentFileDependencyLinks(workbuddyAdapterDir, '@principles/workbuddy-adapter');
  return { installed: true };
}

/**
 * PRI-912 (SPEC-P1′-A): canonical junction reconciliation for the plugin's
 * bundled @principles/core copy. The self-contained release asset must ship
 * node_modules materialized (the asset builder refuses symlinks), so every
 * deployed plugin carries a full physical duplicate of the runtime root core
 * (~119MB / 17k files on a real install). This pass runs once ALL components
 * are deployed and BEFORE the journal 'staged' transition — a conversion that
 * breaks runtime resolution must surface through the EXISTING console-probe →
 * rollback channel, not a new one.
 *
 * The ONLY candidate is <pluginDir>/node_modules/@principles/core with the
 * runtime root core (<runtime>/core) as canonical source. A materialized copy
 * is converted to a junction (Windows) / relative symlink (Unix) only when
 * ALL three gates hold:
 *   1. package identity — the copy's and the source's package.json `name`
 *      agree (evidence-based; never name-matching alone),
 *   2. declared relationship — the plugin manifest declares
 *      `@principles/core` as a `file:` dependency whose declared path stays
 *      inside the plugin dir (rc-1) and RESOLVES to the canonical runtime
 *      core (the <plugin>/core slot installPluginToStaging creates),
 *   3. content digest — digestDirectory(copy) === digestDirectory(source).
 * Any gate failure (or an unreadable/partial state) SKIPS the copy with a
 * structured reason (rc-9) and never mutates it — dedup must never make an
 * install worse. Conversion is rename-swap with verification and restore:
 * a failed link creation/verification puts the materialized copy back; only
 * a restore failure (which WOULD break resolution) fails the install loud
 * into the existing fail → rollback channel. Idempotent: an existing link
 * that already resolves to the canonical core is a no-op. The canonical
 * target itself is never deleted: removing a converted tree unlinks the
 * junction, it does not follow it (rmSync/fse.remove symlink semantics).
 */
export interface CoreJunctionReconciliation {
  /** Materialized copies replaced by a verified canonical junction. */
  readonly converted: readonly string[];
  /** Existing links already resolving to the canonical core (idempotent no-op). */
  readonly alreadyCanonical: readonly string[];
  /** Structured skip records — every non-conversion carries a reason (rc-9). */
  readonly skipped: readonly { dir: string; reason: string }[];
}

const CORE_JUNCTION_PACKAGE = '@principles/core';

/** Reads a package.json `name` as untrusted input (rc-1); null when absent/malformed. */
function readPackageJsonName(manifestPath: string): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!isRecord(parsed)) return null;
    const {name} = parsed;
    return typeof name === 'string' && name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

function reportCoreJunctionSkip(skip: { dir: string; reason: string }): void {
  // No materialized copy is a normal layout, not a warning. The diagnostic
  // record is still returned to callers just as before.
  if (skip.reason === 'copy_absent') return;
  logger.warn(`${t('core_optimization_skipped')} ${t('install_detail')}: ${skip.reason} (${skip.dir})`);
}

export function reconcilePluginCoreCanonicalJunction(): CoreJunctionReconciliation {
  const converted: string[] = [];
  const alreadyCanonical: string[] = [];
  const skipped: { dir: string; reason: string }[] = [];
  const runtimeCoreDir = getInstalledCoreDir();
  const runtimeCoreReal = (() => {
    try {
      return realpathSync(runtimeCoreDir);
    } catch {
      return null;
    }
  })();
  if (runtimeCoreReal === null) {
    // No canonical source → nothing safe to link to; the copies still work.
    for (const pluginDir of pluginInstallDirs()) {
      skipped.push({ dir: path.join(pluginDir, 'node_modules', CORE_JUNCTION_PACKAGE), reason: 'canonical_runtime_core_missing' });
    }
    skipped.forEach(reportCoreJunctionSkip);
    return { converted, alreadyCanonical, skipped };
  }
  // Computed at most once, only when a materialized candidate reaches gate 3.
  let runtimeCoreDigest: string | null = null;

  for (const pluginDir of pluginInstallDirs()) {
    const coreSlot = path.join(pluginDir, 'node_modules', CORE_JUNCTION_PACKAGE);
    // lstat (never existsSync): a dangling link must be reported as a link
    // problem, not misread as an absent copy.
    let slotStat: Stats;
    try {
      slotStat = lstatSync(coreSlot);
    } catch (error) {
      const code: unknown = isRecord(error) ? error.code : undefined;
      const reason = code === 'ENOENT' || code === 'ENOTDIR'
        ? 'copy_absent'
        : `copy_unreadable: ${typeof code === 'string' ? code + ': ' : ''}${error instanceof Error ? error.message : String(error)}`;
      skipped.push({ dir: coreSlot, reason });
      continue;
    }
    try {
      if (slotStat.isSymbolicLink()) {
        try {
          if (realpathSync(coreSlot) === runtimeCoreReal) {
            alreadyCanonical.push(coreSlot);
          } else {
            skipped.push({ dir: coreSlot, reason: 'existing_link_resolves_elsewhere' });
          }
        } catch {
          skipped.push({ dir: coreSlot, reason: 'existing_link_target_unreadable' });
        }
        continue;
      }
      if (!slotStat.isDirectory()) {
        skipped.push({ dir: coreSlot, reason: 'copy_not_a_directory' });
        continue;
      }
    } catch (error) {
      // An unreadable/partial slot state is never mutated and never fails
      // the install — dedup is an optimization over a working copy (rc-9).
      skipped.push({ dir: coreSlot, reason: `copy_unreadable: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }

    // Gate 1 — package identity from both manifests.
    const copyName = readPackageJsonName(path.join(coreSlot, 'package.json'));
    const sourceName = readPackageJsonName(path.join(runtimeCoreDir, 'package.json'));
    if (copyName === null || sourceName === null || copyName !== sourceName) {
      skipped.push({ dir: coreSlot, reason: `package_identity_mismatch: copy=${JSON.stringify(copyName)} source=${JSON.stringify(sourceName)}` });
      continue;
    }

    // Gate 2 — the declared file: dependency binds the copy slot to the
    // canonical core. The ref is untrusted (rc-1): only relative refs that
    // stay inside the plugin dir are considered.
    const pluginManifestPath = path.join(pluginDir, 'package.json');
    let declaredRef: unknown;
    try {
      const parsed: unknown = JSON.parse(readFileSync(pluginManifestPath, 'utf8'));
      if (!isRecord(parsed) || !isRecord(parsed.dependencies)) {
        skipped.push({ dir: coreSlot, reason: 'plugin_manifest_dependencies_unreadable' });
        continue;
      }
      declaredRef = parsed.dependencies[CORE_JUNCTION_PACKAGE];
    } catch (error) {
      skipped.push({ dir: coreSlot, reason: `plugin_manifest_unreadable: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (typeof declaredRef !== 'string' || !declaredRef.startsWith('file:')) {
      skipped.push({ dir: coreSlot, reason: `declared_dependency_not_file_ref: ${JSON.stringify(declaredRef ?? null)}` });
      continue;
    }
    const declaredDir = path.resolve(pluginDir, declaredRef.slice('file:'.length));
    if (declaredDir !== pluginDir && !declaredDir.startsWith(pluginDir + path.sep)) {
      skipped.push({ dir: coreSlot, reason: `declared_dependency_escapes_plugin_dir: ${declaredRef}` });
      continue;
    }
    let declaredResolvesToCore: boolean;
    try {
      declaredResolvesToCore = existsSync(declaredDir) && realpathSync(declaredDir) === runtimeCoreReal;
    } catch {
      // Unreadable declared slot — treat as not resolving to the canonical core.
      declaredResolvesToCore = false;
    }
    if (!declaredResolvesToCore) {
      skipped.push({ dir: coreSlot, reason: `declared_file_dep_does_not_resolve_to_runtime_core: ${declaredRef}` });
      continue;
    }

    // Gate 3 — content digest equality. Either side failing to digest is a
    // skip (rc-9), never an install failure.
    if (runtimeCoreDigest === null) {
      try {
        runtimeCoreDigest = digestDirectory(runtimeCoreDir);
      } catch (error) {
        skipped.push({ dir: coreSlot, reason: `canonical_core_unreadable: ${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
    }
    let copyDigest: string;
    try {
      copyDigest = digestDirectory(coreSlot);
    } catch (error) {
      skipped.push({ dir: coreSlot, reason: `copy_unreadable: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (copyDigest !== runtimeCoreDigest) {
      skipped.push({ dir: coreSlot, reason: 'content_digest_mismatch' });
      continue;
    }

    // All gates hold: rename-swap the materialized copy for a canonical link.
    const backupPath = `${coreSlot}.pri912-materialized`;
    // The backup name is reserved by this pass; clear our own stale residue
    // so the swap below can never collide with it. If the residue cannot be
    // removed (e.g. Windows EBUSY from an AV scan holding the ~17k-file tree),
    // the swap would collide anyway — skip with the working copy intact
    // rather than throw out of the pass and fail a healthy install (rc-9).
    try {
      rmSync(backupPath, { recursive: true, force: true });
    } catch (error) {
      skipped.push({ dir: coreSlot, reason: `stale_backup_unremovable: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    try {
      renameSync(coreSlot, backupPath);
    } catch (error) {
      skipped.push({ dir: coreSlot, reason: `rename_aside_failed: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    try {
      if (isWindows()) {
        symlinkSync(runtimeCoreDir, coreSlot, 'junction');
      } else {
        symlinkSync(path.relative(path.dirname(coreSlot), runtimeCoreDir), coreSlot, 'dir');
      }
      if (realpathSync(coreSlot) !== runtimeCoreReal) {
        throw new Error('fresh link does not resolve to the canonical core');
      }
    } catch (error) {
      // Conversion failed — put the proven-identical copy back. The slot must
      // never be left empty or dangling; only a failed RESTORE breaks
      // resolution and deserves the fail → rollback channel. Remove the slot
      // unconditionally (force handles absent, lstat semantics unlinks a
      // dangling link without following it); guarding on existsSync would MISS
      // a dangling link — existsSync follows it to a missing target and returns
      // false — leaving it to make the restore renameSync fail.
      try {
        rmSync(coreSlot, { recursive: true, force: true });
        renameSync(backupPath, coreSlot);
      } catch (restoreError) {
        throw new Error(
          `${t('core_optimization_restore_failed')} ${t('install_detail')}: core_junction_restore_failed at ${coreSlot}: `
          + `${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
          + ` (original conversion failure: ${error instanceof Error ? error.message : String(error)})`,
          { cause: restoreError },
        );
      }
      skipped.push({ dir: coreSlot, reason: `conversion_failed_restored: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    // The link is created and verified — the conversion is a success. Removing
    // the now-redundant materialized backup is only disk reclamation; if it
    // fails (Windows EBUSY/EPERM on ~17k files) we must NOT roll back a
    // working install. Leave the residue, warn, and keep the converted slot.
    try {
      rmSync(backupPath, { recursive: true, force: true });
    } catch (error) {
      logger.warn(
        `${t('core_optimization_cleanup')} ${t('install_detail')}: backup_cleanup_failed at ${backupPath}: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    converted.push(coreSlot);
  }

  if (converted.length > 0) {
    logger.info(t('core_optimization_converted'));
  }
  skipped.forEach(reportCoreJunctionSkip);
  return { converted, alreadyCanonical, skipped };
}

export function ensureCoreDependency(_targetDir: string): void {
  const coreDir = getInstalledCoreDir();
  if (!existsSync(coreDir)) {
    throw new Error('Installed @principles/core not found. Run installBundledCore first.');
  }
}

export async function installCoreDependencies(): Promise<void> {
  const coreDir = getInstalledCoreDir();
  await prepareComponentDependencies(coreDir, 'Core');
}

export async function installHostRuntimeDependencies(): Promise<void> {
  const hostRuntimeDir = getInstalledHostRuntimeDir();
  await prepareComponentDependencies(hostRuntimeDir, 'Host runtime');
}

export async function installPdCliDependencies(): Promise<void> {
  const pdCliDir = getInstalledPdCliDir();
  await prepareComponentDependencies(pdCliDir, 'PD CLI');
}

export async function installConsoleDependencies(): Promise<void> {
  const consoleDest = getInstalledConsoleDir();
  await prepareComponentDependencies(consoleDest, 'Console');
}

export async function installMcpServerDependencies(): Promise<void> {
  await prepareComponentDependencies(getInstalledMcpServerDir(), 'MCP server');
}
