import { existsSync, readFileSync, rmSync, cpSync } from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { t } from '../i18n.js';
import { getInstalledLayoutPackageDir } from '../mvp-config.js';
import { parseReleaseAssetIdentity, parseReleaseAssetManifest, ReleaseAssetManifestError, verifyReleaseAssetManifestAsync, verifyReleaseAssetTarget } from '../update/release-asset-manifest.js';
import { isRecord, INSTALL_TIMEOUT_MS } from './primitives.js';

// 允许的原生模块白名单
const ALLOWED_NATIVE_MODULES = ['better-sqlite3'];

export function installBundledLayoutPackage(pluginDir: string): void {
  const source = path.join(pluginDir, 'install-layout');
  const destination = getInstalledLayoutPackageDir();
  if (!existsSync(path.join(source, 'package.json')) || !existsSync(path.join(source, 'dist'))) {
    throw new Error('Bundled @principles/install-layout is incomplete. Re-run the installer with a current package.');
  }
  rmSync(destination, { recursive: true, force: true });
  cpSync(source, destination, { recursive: true });
}

/**
 * Run npm with array-form argv, no shell (PRI-569 hardening).
 *
 * On Windows `npm` is an npm.cmd shim: Node cannot spawn .cmd without a
 * shell (EINVAL/ENOENT), so win32 routes through cmd.exe with CONSTANT argv
 * elements — args are compile-time literals at every call site; the one
 * external-derived value (registry version) is regex-guarded before use.
 * Returns captured stdout (encoding utf-8).
 */
export function execNpm(args: string[], cwd?: string, timeoutOverride?: number): string {
  // encoding:'utf-8' resolves the string overload of execFileSync (TS-typed);
  // callers and tests must honor that contract (string output).
  return (process.platform === 'win32'
    ? execFileSync('cmd.exe', ['/c', 'npm', ...args], {
        cwd,
        encoding: 'utf-8',
        stdio: 'pipe',
        env: process.env,
        windowsHide: true,
        timeout: timeoutOverride ?? INSTALL_TIMEOUT_MS,
      })
    : execFileSync('npm', args, {
        cwd,
        encoding: 'utf-8',
        stdio: 'pipe',
        env: process.env,
        windowsHide: true,
        timeout: timeoutOverride ?? INSTALL_TIMEOUT_MS,
      })
  ).trim();
}

/**
 * 执行 npm install 并提供友好的错误提示
 */
export async function runNpmInstall(cwd: string, componentName = 'npm'): Promise<void> {
  try {
    execNpm(['install', '--ignore-scripts', '--legacy-peer-deps'], cwd);
  } catch (e) {
    const errorMsg = e instanceof Error ? e.message : String(e);

    // `t` is the module-level i18n translator (imported at top of file).
    // i18n.ts has no imports, so there is no circular dependency.

    const hint = errorMsg.includes('ETIMEDOUT') || errorMsg.includes('network') || errorMsg.includes('timeout')
      ? t('npm_hint_network_timeout').replace('{path}', cwd)
      : errorMsg.includes('EACCES') || errorMsg.includes('permission') || errorMsg.includes('EPERM')
      ? t('npm_hint_permission_denied')
      : errorMsg.includes('ENOSPC')
      ? t('npm_hint_disk_space')
      : t('npm_hint_manual_fix').replace('{path}', cwd);

    throw new Error(`${componentName} npm install failed: ${errorMsg}\n\n${hint}`, { cause: e });
  }
}

/**
 * 验证原生模块：better-sqlite3 随发布资产携带 prebuilt 二进制
 * (prebuilds/*.node)，node-gyp-build 在 require 时解析——无需（也没有）
 * npm rebuild 步骤。本函数的 require 探针就是唯一验证（历史上存在一个
 * 名为 rebuildNativeModules 的空壳函数，已删除以避免误导维护者）。
 */
export function verifyNativeModules(cwd: string, componentName: string): void {
  for (const nativeMod of ALLOWED_NATIVE_MODULES) {
    const nativeModPath = path.join(cwd, 'node_modules', nativeMod);
    if (!existsSync(nativeModPath)) continue;

    try {
      execFileSync(process.execPath, ['-e', `require('${nativeMod}')`], { cwd, stdio: 'pipe', windowsHide: true });
    } catch {
      throw new Error(`${componentName} native module ${nativeMod} failed its require probe: the prebuilt binary for this Node.js ABI is missing or incompatible (no rebuild step exists by design). Install the platform release asset matching this OS, architecture, and ABI.`);
    }
  }
}

export const SELF_CONTAINED_DEPENDENCY_NEXT_ACTION = 'Install a complete platform release asset for this Node.js ABI and re-run the installer.';

const SELF_CONTAINED_NATIVE_NEXT_ACTION = 'Install the platform release asset matching this operating system, architecture, and Node.js ABI.';

export class SelfContainedDependencyError extends Error {
  public readonly reason: string;
  public readonly nextAction: string;
  public readonly component: string;
  public readonly dependency?: string;

  constructor(options: {
    reason: string;
    nextAction: string;
    message: string;
    component: string;
    dependency?: string;
    cause?: unknown;
  }) {
    super(options.message, { cause: options.cause });
    this.name = 'SelfContainedDependencyError';
    this.reason = options.reason;
    this.nextAction = options.nextAction;
    this.component = options.component;
    this.dependency = options.dependency;
  }
}

export function legacyNpmInstallEnabled(): boolean {
  const value = process.env.PD_ALLOW_LEGACY_NPM_INSTALL;
  return value === '1' || value === 'true';
}

/**
 * Installer payload shape, decided once per install run (see
 * `decideInstallPayloadMode` below):
 * - `self-contained` — the package ships the immutable release asset
 *   (`_release/asset.json` + per-component node_modules); the default
 *   for the release-asset publication channel.
 * - `npm-distributed` — the npm registry package ships the bundled
 *   component trees WITHOUT node_modules/_release (the registry package
 *   is ~8MB vs ~792MB for the self-contained payload); dependencies
 *   resolve from the npm registry at install time (the
 *   PD_ALLOW_LEGACY_NPM_INSTALL recovery path).
 */
type InstallerPayloadMode = 'self-contained' | 'npm-distributed';

const NPM_DISTRIBUTED_COMPONENTS = [
  ['Core', 'core'],
  ['Host runtime', 'host-runtime'],
  ['Codex adapter', 'codex-adapter'],
  ['Plugin', 'plugin'],
  ['PD CLI', 'pd-cli'],
  ['Console', 'console'],
  ['Install layout', 'install-layout'],
  ['MCP server', 'pd-mcp-server'],
] as const;

// Components whose install step demands MORE than the generic
// package.json+dist shape check — the per-component extra files are
// preflighted here so the form-gate refusal is exact (a truncated package
// must fail BEFORE any mutation, matching the per-component install
// requirements instead of discovering them mid-deployment).
const NPM_DISTRIBUTED_REQUIRED_FILES: Record<string, string[]> = {
  // console-surface.js is the registered public seam the Console update
  // routes import at runtime (package.json exports["./update-console"]) —
  // a payload without it installs cleanly and only fails when the Owner
  // opens the update page, so it is required HERE (pre-mutation).
  'release-manager': [
    'package.json',
    path.join('dist', 'update', 'release-manager-authority.js'),
    path.join('dist', 'update', 'console-surface.js'),
  ],
  console: ['package.json', path.join('dist', 'server.js'), path.join('dist', 'web', 'index.html')],
};

function releaseAssetPresent(pluginDir: string): boolean {
  return existsSync(path.join(pluginDir, '_release', 'asset.json'));
}

/**
 * Form-gate for the npm-distributed package shape: every bundled component
 * directory must carry its required files. Returns the missing items
 * (empty = complete) so the refusal can name them (rc-3: fail loud with
 * specifics, not a generic "invalid asset"). release-manager and console
 * are checked against their ACTUAL install-time requirements — they are
 * consumed unconditionally during deployment, so a package missing them
 * must be refused before the backup step, not mid-copy (review blocker,
 * PR #1525).
 */
export function missingNpmDistributedComponents(pluginDir: string): string[] {
  const missing: string[] = [];
  // Components with exact install-time file demands replace the generic
  // package.json+dist check (console appears in both lists — the exact list
  // subsumes the generic one, so dedupe to avoid reporting each miss twice).
  const exactShapeComponents = new Set(Object.keys(NPM_DISTRIBUTED_REQUIRED_FILES));
  const componentDirs = [
    ...NPM_DISTRIBUTED_COMPONENTS.map(([, directory]) => directory).filter((directory) => !exactShapeComponents.has(directory)),
    ...exactShapeComponents,
  ];
  for (const componentDirectory of componentDirs) {
    const componentDir = path.join(pluginDir, componentDirectory);
    const requiredFiles = NPM_DISTRIBUTED_REQUIRED_FILES[componentDirectory]
      ?? ['package.json', componentDirectory === 'plugin' ? '' : 'dist'];
    for (const requiredFile of requiredFiles) {
      if (!existsSync(path.join(componentDir, requiredFile))) {
        missing.push(`${componentDirectory}/${requiredFile}`);
      }
    }
  }
  return missing;
}

/**
 * Decide which payload shape this package instance carries and whether
 * registry dependency resolution (npm install) is required. Env override
 * first (explicit operator intent), then the physical shape: a present
 * `_release/asset.json` always takes the self-contained path (a present
 * but CORRUPT asset still fails hard inside the preflight — never
 * silently falling back to registry resolution); a package without the
 * release asset but with complete component trees is the npm-distributed
 * shape and resolves dependencies from the registry.
 */
export function decideInstallPayloadMode(pluginDir: string): InstallerPayloadMode {
  if (legacyNpmInstallEnabled()) return 'npm-distributed';
  if (releaseAssetPresent(pluginDir)) return 'self-contained';
  return 'npm-distributed';
}

// Per-run payload mode, set by install() alongside activeHostTarget (same
// module-level idiom) — prepareComponentDependencies' call sites are the
// per-component wrappers, which have no natural parameter path from install().
export let activePayloadMode: InstallerPayloadMode = 'self-contained';

export function setActivePayloadMode(mode: InstallerPayloadMode): void {
  activePayloadMode = mode;
}

/**
 * Whether registry dependency resolution (npm install / global root
 * discovery) may run: true for the npm-distributed payload shape and the
 * PD_ALLOW_LEGACY_NPM_INSTALL recovery path. Host installers consume this
 * gate instead of re-reading the env (their concern is payload shape, not
 * the specific env var).
 */
export function isNpmDependencyResolutionEnabled(): boolean {
  return activePayloadMode === 'npm-distributed';
}

/**
 * Supported release assets are self-contained: installation validates the
 * copied component and never resolves dependencies or runs lifecycle scripts.
 * The old npm path remains opt-in for development/legacy recovery only.
 */
export async function prepareBundledComponentDependencies(
  cwd: string,
  componentName: string,
): Promise<void> {
  const packageJsonPath = path.join(cwd, 'package.json');
  let packageJsonRaw: unknown;
  try {
    packageJsonRaw = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
  } catch (error) {
    throw new SelfContainedDependencyError({
      reason: 'self_contained_package_manifest_invalid',
      nextAction: SELF_CONTAINED_DEPENDENCY_NEXT_ACTION,
      message: `${componentName} package.json is missing or malformed after copy.`,
      component: componentName,
      cause: error,
    });
  }
  if (!isRecord(packageJsonRaw)) {
    throw new SelfContainedDependencyError({
      reason: 'self_contained_package_manifest_invalid',
      nextAction: SELF_CONTAINED_DEPENDENCY_NEXT_ACTION,
      message: `${componentName} package.json must contain an object.`,
      component: componentName,
    });
  }

  const { dependencies } = packageJsonRaw;
  if (dependencies !== undefined && !isRecord(dependencies)) {
    throw new SelfContainedDependencyError({
      reason: 'self_contained_package_manifest_invalid',
      nextAction: SELF_CONTAINED_DEPENDENCY_NEXT_ACTION,
      message: `${componentName} package.json dependencies must contain an object.`,
      component: componentName,
    });
  }
  for (const dependency of Object.keys(dependencies ?? {})) {
    if (!existsSync(path.join(cwd, 'node_modules', dependency))) {
      throw new SelfContainedDependencyError({
        reason: 'self_contained_runtime_dependency_missing',
        nextAction: SELF_CONTAINED_DEPENDENCY_NEXT_ACTION,
        message: `${componentName} self-contained release asset is missing declared runtime dependency ${dependency}.`,
        component: componentName,
        dependency,
      });
    }
  }

  try {
    verifyNativeModules(cwd, componentName);
  } catch (error) {
    throw new SelfContainedDependencyError({
      reason: 'self_contained_native_module_unloadable',
      nextAction: SELF_CONTAINED_NATIVE_NEXT_ACTION,
      message: `${componentName} bundled better-sqlite3 cannot be loaded by this Node.js runtime.`,
      component: componentName,
      dependency: 'better-sqlite3',
      cause: error,
    });
  }
}

const SELF_CONTAINED_COMPONENTS = [
  ['Core', 'core'],
  ['Host runtime', 'host-runtime'],
  ['Plugin', 'plugin'],
  ['PD CLI', 'pd-cli'],
  ['Console', 'console'],
  ['Install layout', 'install-layout'],
  ['MCP server', 'pd-mcp-server'],
] as const;

export async function preflightSelfContainedReleaseAsset(assetDir: string): Promise<void> {
  const identityPath = path.join(assetDir, '_release', 'asset.json');
  let identityValue: unknown;
  try {
    identityValue = JSON.parse(readFileSync(identityPath, 'utf8')) as unknown;
    const identity = parseReleaseAssetIdentity(identityValue);
    verifyReleaseAssetTarget(identity, {
      platform: process.platform,
      arch: process.arch,
      nodeAbi: process.versions.modules,
    });
  } catch (error) {
    const targetMismatch = error instanceof ReleaseAssetManifestError && error.code === 'asset_target_mismatch';
    throw new SelfContainedDependencyError({
      reason: targetMismatch ? 'self_contained_asset_target_mismatch' : 'self_contained_asset_identity_invalid',
      nextAction: targetMismatch ? SELF_CONTAINED_NATIVE_NEXT_ACTION : SELF_CONTAINED_DEPENDENCY_NEXT_ACTION,
      message: error instanceof Error ? error.message : 'Release asset identity is missing or malformed.',
      component: 'Release asset',
      cause: error,
    });
  }

  try {
    const manifestValue: unknown = JSON.parse(readFileSync(path.join(assetDir, '_release', 'manifest.json'), 'utf8')) as unknown;
    await verifyReleaseAssetManifestAsync(assetDir, parseReleaseAssetManifest(manifestValue));
  } catch (error) {
    throw new SelfContainedDependencyError({
      reason: 'self_contained_asset_integrity_invalid',
      nextAction: SELF_CONTAINED_DEPENDENCY_NEXT_ACTION,
      message: error instanceof Error ? error.message : 'Release asset manifest is missing, malformed, or does not match its files.',
      component: 'Release asset',
      cause: error,
    });
  }

  for (const [componentName, componentDirectory] of SELF_CONTAINED_COMPONENTS) {
    await prepareBundledComponentDependencies(path.join(assetDir, componentDirectory), componentName);
  }
}

export async function prepareComponentDependencies(cwd: string, componentName: string): Promise<void> {
  if (activePayloadMode === 'self-contained') {
    await prepareBundledComponentDependencies(cwd, componentName);
    return;
  }

  await runNpmInstall(cwd, componentName);
  verifyNativeModules(cwd, componentName);
}

/**
 * The canonical install-layout is loaded through the release-manager's
 * @principles/install-layout sibling link. Resolve ITS declared dependencies
 * from its own real path; release-manager's node_modules is not on that
 * resolution path after the link replaces its materialized copy.
 */
export async function installLayoutDependencies(): Promise<void> {
  await prepareComponentDependencies(getInstalledLayoutPackageDir(), 'Install layout');
}
