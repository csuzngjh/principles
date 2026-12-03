import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, cpSync, renameSync } from 'fs';
import { tmpdir } from 'os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { getPdDir, getInstallManifestPath, getPdRuntimeBackupsDir, getHomeDir } from '../mvp-config.js';
import { evaluateRecordedHostPresence, isRecordedHost } from '../installers/index.js';
import { installManifestHostsForPersist, parseInstallManifest } from '@principles/install-layout';
import { digestDirectory, ensurePdHomeLayout, readBootstrapManifest, readInstallConfig, resolvePdHomePaths } from '../update/install-layout.js';
import { RELEASE_METADATA_URL_ENV } from '../update/release-metadata-source.js';
import { readActiveRecord } from '../update/transaction-journal.js';
import { writeInstallManifest, persistReleaseMetadataSource } from './manifest-and-hosts.js';

/**
 * PRI-850 (SPEC v0.3 §6.1, ADR-0024 §6): stage, probe, and register the
 * bootstrap update executor under `~/.pd/bootstrap/`.
 *
 * The executor is the installer's own compiled package (dist + package.json) —
 * self-contained ESM, no runtime dependency resolution on the Owner machine.
 * Delivery order: stage → probe the staged bytes through the strict JSON
 * protocol → activate by rename-swap → register in bootstrap.json with a
 * digest of the deployed tree. The previous executor is kept until the new
 * registration is written, then removed.
 */
export interface BootstrapDeliveryResult {
  readonly bootstrapVersion: string;
  readonly executorDigest: string;
  readonly executorDir: string;
}

/**
 * PRI-850: the staged executor must be SELF-CONTAINED — the Owner machine
 * performs no dependency resolution (SPEC §7). This walks the installer
 * package's declared dependency closure, resolves each package root the same
 * way Node would from the installer package, and copies the real files into
 * the staged tree's node_modules (dereferencing workspace symlinks).
 */
/** Walks node_modules directories upward from fromDir, mirroring Node module resolution. */
function resolvePackageDir(name: string, fromDir: string): string {
  const segments = name.split('/');
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', ...segments);
    if (existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not locate the package root of dependency "${name}" for the bootstrap executor bundle`);
}

function copyExecutorDependencyClosure(sourcePackageDir: string, stagingDir: string): void {
  const stagedModulesDir = path.join(stagingDir, 'node_modules');
  const manifest = JSON.parse(readFileSync(path.join(sourcePackageDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  // Two separate dedup keys, because they guard different things:
  // - `copied` dedups the FLAT staged name (first resolution wins, mirroring
  //   the npm hoisted winner at top level).
  // - `expanded` dedups by RESOLVED package root, so every distinct version
  //   still gets its dependency list walked. Name-only dedup here dropped
  //   transitive deps of version-conflicted packages: minimatch resolved to
  //   the hoisted copy first, so the tuf-js-nested minimatch's own deps
  //   (@isaacs/nonrecursive-glob-match) were never staged, while the
  //   wholesale cpSync still carried that nested copy into tuf-js — where
  //   its require then failed (PR #2767 CI).
  const copied = new Set<string>();
  const expanded = new Set<string>();
  // Each queued dependency resolves from the package that DECLARES it —
  // nested/deduped layouts mean chownr resolves from tar, not from the
  // installer package root. The directory walk mirrors Node's own
  // node_modules resolution, so no exports-map cooperation is required.
  const queue: { name: string; fromDir: string }[] = Object.keys(manifest.dependencies ?? {}).map((name) => ({ name, fromDir: sourcePackageDir }));
  while (queue.length > 0) {
    const item = queue.shift() as { name: string; fromDir: string };
    const packageRoot = resolvePackageDir(item.name, item.fromDir);
    if (expanded.has(packageRoot)) continue;
    expanded.add(packageRoot);
    if (!copied.has(item.name)) {
      copied.add(item.name);
      cpSync(packageRoot, path.join(stagedModulesDir, item.name), { recursive: true, dereference: true });
    }
    const dependencyManifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    for (const dependencyName of Object.keys(dependencyManifest.dependencies ?? {})) {
      queue.push({ name: dependencyName, fromDir: packageRoot });
    }
  }
}

/**
 * Resolve which installer bytes the bootstrap executor should be deployed
 * from. The deployed executor is what RUNS an update, so delivering it from
 * "whichever installer is executing" pins that old code forever: the executor
 * re-delivers itself, its same-version fast path matches, and every later
 * update keeps running retired behavior. That is how the PRI-1021 legacy
 * `~/.openclaw/plugins/installs.json` writer came back on 2026-10-28 — a
 * 1.145.1 executor deployed 2026-10-15 applied release 2.4.0 using its own
 * pre-PRI-1021 host installer while the release shipped the fixed one.
 *
 * The payload's `release-manager` component is the installer this transaction
 * deploys, so it is the authority for the NEXT executor. Fall back to the
 * executing package only when the payload carries no installer component
 * (npm-distributed legacy shape).
 */
export function resolveBootstrapExecutorSourceDir(payloadRoot: string): string {
  const shipped = path.join(payloadRoot, 'release-manager');
  try {
    const manifest = JSON.parse(readFileSync(path.join(shipped, 'package.json'), 'utf8')) as { name?: unknown };
    if (manifest.name === 'create-principles-disciple' && existsSync(path.join(shipped, 'dist', 'update', 'bootstrap-executor.js'))) {
      return shipped;
    }
  } catch {
    // Absent or unreadable component — the executing package is the only source.
  }
  return path.resolve(fileURLToPath(import.meta.url), '../../..');
}

export async function deliverBootstrapExecutor(input: {
  pdHome: string;
  /** The installer package's own root (contains dist/ and package.json). */
  sourcePackageDir: string;
}): Promise<BootstrapDeliveryResult> {
  const paths = resolvePdHomePaths(input.pdHome);
  const stagingDir = path.join(paths.bootstrapDir, 'executor.staging');
  const previousDir = path.join(paths.bootstrapDir, 'executor.previous');

  // Same-version fast path (PRI-850 review fix): skipping is only safe when
  // the deployed bytes RE-VERIFY against the registration AND still match
  // what the CURRENT installer would deploy — the source dist digest is
  // recomputed and compared against the deployed dist subtree. Version match
  // alone is not enough: changed bytes under the same version must
  // re-deliver. Corrupt or mismatched state falls through to full
  // re-delivery, which is how repair actually heals a broken executor.
  try {
    const existing = readBootstrapManifest(paths);
    const packageManifest = JSON.parse(readFileSync(path.join(input.sourcePackageDir, 'package.json'), 'utf8')) as { version?: unknown };
    const currentVersion = typeof packageManifest.version === 'string' && packageManifest.version.length > 0 ? packageManifest.version : '0.0.0';
    if (existing !== null && existing.bootstrapVersion === currentVersion && existing.executorDigest !== undefined && existsSync(paths.bootstrapExecutorDir)) {
      const actualDigest = digestDirectory(paths.bootstrapExecutorDir);
      if (actualDigest === existing.executorDigest) {
        const sourceDistDigest = digestDirectory(path.join(input.sourcePackageDir, 'dist'));
        const deployedDistDigest = digestDirectory(path.join(paths.bootstrapExecutorDir, 'dist'));
        if (sourceDistDigest === deployedDistDigest) {
          logger.info(`Bootstrap update executor already at ${currentVersion} — skipping re-delivery.`);
          return { bootstrapVersion: existing.bootstrapVersion, executorDigest: existing.executorDigest, executorDir: paths.bootstrapExecutorDir };
        }
        logger.warn('Bootstrap executor dist drifted from the current installer build — re-deploying.');
      } else {
        logger.warn(`Bootstrap executor digest mismatch (${actualDigest.slice(0, 12)} ≠ ${existing.executorDigest.slice(0, 12)}) — re-deploying.`);
      }
    }
  } catch {
    // Corrupt registration falls through to full re-delivery (which rewrites it).
  }

  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });
  cpSync(path.join(input.sourcePackageDir, 'dist'), path.join(stagingDir, 'dist'), { recursive: true });
  copyFileSync(path.join(input.sourcePackageDir, 'package.json'), path.join(stagingDir, 'package.json'));
  copyExecutorDependencyClosure(input.sourcePackageDir, stagingDir);

  const packageManifest = JSON.parse(readFileSync(path.join(input.sourcePackageDir, 'package.json'), 'utf8')) as { version?: unknown };
  const bootstrapVersion = typeof packageManifest.version === 'string' && packageManifest.version.length > 0 ? packageManifest.version : '0.0.0';

  // Probe: import the STAGED executor module and run one `inspect` round-trip
  // through the strict JSON protocol. This proves the staged bytes parse, the
  // module graph resolves from the staged layout, and the protocol answers —
  // before anything is activated. (The executor's detached process startup
  // happens on first use; a broken entry there fails loud with spawn detail.)
  try {
    const executorModuleUrl = pathToFileURL(path.join(stagingDir, 'dist', 'update', 'bootstrap-executor.js')).href;
    const staged = await import(executorModuleUrl) as {
      runBootstrapExecutor: (options: { rawRequest: string; resultFile?: string }) => Promise<{ response: { ok: boolean } }>;
    };
    const probeDir = mkdtempSync(path.join(tmpdir(), 'pd-bootstrap-probe-'));
    try {
      const resultFile = path.join(probeDir, 'result.json');
      // Ping, not inspect: the probe verifies the STAGED PROGRAM loads and
      // answers the protocol — it must stay independent of the installation
      // state being repaired (review P1-2).
      const probe = await staged.runBootstrapExecutor({ rawRequest: `${JSON.stringify({ op: 'ping' })}\n`, resultFile });
      if (!probe.response.ok) {
        throw new Error(`probe response not ok: ${readFileSync(resultFile, 'utf8').slice(0, 200)}`, { cause: new Error('bootstrap executor answered ok:false') });
      }
      if (!existsSync(resultFile)) {
        throw new Error('probe produced no result file');
      }
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  } catch (probeError) {
    rmSync(stagingDir, { recursive: true, force: true });
    const detail = probeError instanceof Error ? probeError.message : String(probeError);
    throw new Error(`bootstrap executor probe failed: ${detail}`, { cause: probeError });
  }

  const executorDigest = digestDirectory(stagingDir);

  // Activate by rename-swap; the previous executor survives until the new
  // registration is on disk (a crash between the two steps leaves
  // executor.previous recoverable by the installer).
  rmSync(previousDir, { recursive: true, force: true });
  if (existsSync(paths.bootstrapExecutorDir)) {
    renameSync(paths.bootstrapExecutorDir, previousDir);
  }
  renameSync(stagingDir, paths.bootstrapExecutorDir);
  const registration = {
    schemaVersion: 1,
    bootstrapVersion,
    executorDigest,
    installedAt: new Date().toISOString(),
  };
  writeFileSync(paths.bootstrapManifestPath, `${JSON.stringify(registration, null, 2)}\n`, 'utf8');
  rmSync(previousDir, { recursive: true, force: true });
  logger.info(`Bootstrap update executor deployed: version=${bootstrapVersion} digest=${executorDigest.slice(0, 12)}`);
  return { bootstrapVersion, executorDigest, executorDir: paths.bootstrapExecutorDir };
}

/**
 * PRI-850: the official repair path for installations whose update chain is
 * broken or pre-bootstrap (ADR-0024 §6.5). It NEVER deploys a product release
 * and NEVER touches active.json — the installed product version is not this
 * command's authority. It repairs the update capability itself: bootstrap
 * delivery + update-source registration + install-state report.
 */
export interface RepairUpdateChainResult {
  readonly success: boolean;
  readonly installedProductVersion: string | null;
  readonly bootstrap: BootstrapDeliveryResult | null;
  readonly metadataSourceRegistered: boolean;
  readonly needsFullInstall: boolean;
  readonly notes: readonly string[];
  readonly error?: string;
}

/** Reads the persisted release metadata URL, tolerating absent/corrupt state. */
function readInstallConfigSafeReleaseMetadataUrl(pdHome: string): string | undefined {
  try {
    return readInstallConfig(resolvePdHomePaths(pdHome)).releaseMetadataUrl;
  } catch {
    return undefined;
  }
}

export async function repairUpdateChain(input: { sourcePackageDir: string }): Promise<RepairUpdateChainResult> {
  const notes: string[] = [];
  const pdHome = getPdDir();
  ensurePdHomeLayout(resolvePdHomePaths(pdHome));

  // Install identity report: never guessed. A corrupt/absent active.json marks
  // a historical install that needs the full installer (migration); the
  // product version stays whatever it verifiably was.
  let installedProductVersion: string | null = null;
  let needsFullInstall = false;
  const activePath = resolvePdHomePaths(pdHome).activeRecordPath;
  try {
    const active = readActiveRecord(activePath);
    if (active === null) {
      needsFullInstall = true;
      notes.push('No active release record found — treating this as a historical install that needs the full official installer for product deployment.');
    } else {
      installedProductVersion = active.productVersion;
      notes.push(`Verified active release record: productVersion=${active.productVersion} generation=${String(active.generation)}.`);
    }
  } catch (error) {
    needsFullInstall = true;
    notes.push(`Active release record unreadable (${error instanceof Error ? error.message : String(error)}) — needs the full official installer.`);
  }

  // Bootstrap delivery: the core of the repair.
  let bootstrap: BootstrapDeliveryResult;
  try {
    bootstrap = await deliverBootstrapExecutor({ pdHome, sourcePackageDir: input.sourcePackageDir });
  } catch (error) {
    return {
      success: false,
      installedProductVersion,
      bootstrap: null,
      metadataSourceRegistered: false,
      needsFullInstall,
      notes,
      error: `bootstrap delivery failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  // Update-source registration: the official default applies when the env is
  // absent (PRI-853); an explicit env value still wins; a malformed env value
  // is reported and left unconfigured (never persisted, PRI-709).
  const envValue = process.env[RELEASE_METADATA_URL_ENV];
  const metadataUrlBefore = readInstallConfigSafeReleaseMetadataUrl(pdHome);
  persistReleaseMetadataSource();
  const metadataSourceRegistered = readInstallConfigSafeReleaseMetadataUrl(pdHome) !== undefined;
  if (metadataSourceRegistered && metadataUrlBefore === undefined) {
    notes.push(envValue === undefined
      ? 'Official update source registered into install.json (maintained default).'
      : 'Update source registered into install.json from the environment.');
  } else if (!metadataSourceRegistered) {
    notes.push(`${RELEASE_METADATA_URL_ENV} is not a valid http(s) URL — the release metadata source stays unconfigured. Re-run with a valid URL.`);
  }

  // Trust root: report-only in repair mode. First provisioning happens with a
  // real payload transaction (the repair deploys no payload).
  const trustRootPath = path.join(pdHome, 'trust', 'root.json');
  notes.push(existsSync(trustRootPath)
    ? 'Release trust root already pinned.'
    : 'No release trust root pinned — the full official installer will provision it from the payload.');

  return {
    success: true,
    installedProductVersion,
    bootstrap,
    metadataSourceRegistered,
    needsFullInstall,
    notes,
  };
}

/**
 * PRI-1204 follow-up — repair historical `hosts` pollution.
 *
 * `ReleaseManager.apply()` used to deploy every update as `host: 'openclaw'`,
 * so a WorkBuddy-only (or Codex-only) installation ended up recording hosts it
 * does not serve. This routine removes such a host ONLY when absence is proven
 * by reading that host's own evidence surface; an unreadable surface is
 * `undecidable` and the host stays. Unknown host ids are never judged.
 *
 * The installer owns `~/.pd/install.json`, so the repair lives here and writes
 * through the same `writeInstallManifest` path as a normal install. Nothing is
 * written in dry-run mode, and every apply first copies the current file into
 * the existing backups directory so the original value is recoverable verbatim.
 */
export interface InstallManifestHostRepairEntry {
  readonly host: string;
  readonly verdict: 'installed' | 'absent' | 'undecidable' | 'not-judged';
  readonly detail: string;
}

export interface InstallManifestHostRepairResult {
  readonly success: boolean;
  readonly applied: boolean;
  readonly manifestPath: string;
  readonly before: readonly string[];
  readonly after: readonly string[];
  readonly removed: readonly string[];
  readonly entries: readonly InstallManifestHostRepairEntry[];
  readonly backupPath?: string;
  readonly restoreCommand?: string;
  readonly reason?: string;
  readonly nextAction: string;
}

export function repairInstallManifestHosts(options: { apply?: boolean } = {}): InstallManifestHostRepairResult {
  const manifestPath = getInstallManifestPath();
  const refuse = (reason: string, nextAction: string): InstallManifestHostRepairResult => ({
    success: false,
    applied: false,
    manifestPath,
    before: [],
    after: [],
    removed: [],
    entries: [],
    reason,
    nextAction,
  });

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return refuse(
      `install_manifest_unreadable: ${detail}`,
      `Inspect ${manifestPath} and re-run the official installer once it is valid JSON.`,
    );
  }
  const parsed = parseInstallManifest(raw);
  if (parsed.manifest === undefined) {
    return refuse(
      parsed.error ?? 'install_manifest_malformed',
      `Inspect ${manifestPath}; the host record cannot be judged safely.`,
    );
  }

  const before = installManifestHostsForPersist(parsed.manifest);
  const entries: InstallManifestHostRepairEntry[] = before.map((host) => {
    if (!isRecordedHost(host)) {
      return { host, verdict: 'not-judged', detail: 'unknown host id — never removed by this repair' };
    }
    const presence = evaluateRecordedHostPresence(host, getHomeDir());
    return presence.status === 'undecidable'
      ? { host, verdict: 'undecidable', detail: presence.reason }
      : { host, verdict: presence.status, detail: presence.evidence };
  });
  const removed = entries.filter((entry) => entry.verdict === 'absent').map((entry) => entry.host);
  const after = before.filter((host) => !removed.includes(host));

  if (removed.length === 0) {
    return {
      success: true,
      applied: false,
      manifestPath,
      before,
      after,
      removed,
      entries,
      nextAction: 'Nothing to repair: every recorded host is installed or cannot be judged safely.',
    };
  }
  if (after.length === 0) {
    return refuse(
      'manifest_would_be_empty: every recorded host is provably absent, so no host installer would serve this installation',
      `Re-run the official installer to register a host before repairing ${manifestPath}.`,
    );
  }
  if (options.apply !== true) {
    return {
      success: true,
      applied: false,
      manifestPath,
      before,
      after,
      removed,
      entries,
      nextAction: 'Dry run — re-run with --apply to write the repair (the current file is backed up first).',
    };
  }

  const backupPath = path.join(getPdRuntimeBackupsDir(), `install-manifest.backup.${Date.now()}.json`);
  mkdirSync(getPdRuntimeBackupsDir(), { recursive: true });
  writeFileSync(backupPath, readFileSync(manifestPath));
  // Hosts too are re-derived INSIDE the lock from the freshly-read manifest
  // (persisted set minus the provably-absent entries), and workspaces are
  // carried verbatim from the same locked read.
  writeInstallManifest({
    hosts: (current) => installManifestHostsForPersist(current).filter((host) => !removed.includes(host)),
    workspaces: (current) => [...(current?.workspaces ?? [])],
  });

  return {
    success: true,
    applied: true,
    manifestPath,
    before,
    after,
    removed,
    entries,
    backupPath,
    restoreCommand: `cp "${backupPath}" "${manifestPath}"`,
    nextAction: `Removed ${removed.join(', ')} from the host record. Restore the previous value with: cp "${backupPath}" "${manifestPath}"`,
  };
}
