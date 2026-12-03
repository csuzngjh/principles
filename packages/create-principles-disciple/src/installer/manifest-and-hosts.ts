import { existsSync, realpathSync, readFileSync, mkdirSync } from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { getPdDir, getInstallManifestPath, getHomeDir } from '../mvp-config.js';
import { type DetectedHost, type HostSelection, type HostTarget } from '../installers/index.js';
import { atomicReplaceTextFile } from '../utils/config-file-io.js';
import * as installLayoutModule from '@principles/install-layout';
import { INSTALL_LAYOUT_VERSION, getWorkbuddyWorkspaceDir, installManifestHostsForPersist, mergeInstallManifestWorkspaces, parseInstallManifest } from '@principles/install-layout';
import { type ServiceHostProvisioningOutcome } from '../service-host-provisioning.js';
import { mergeIntoInstallJson, readInstallConfig, readInstallJsonRecord, resolvePdHomePaths } from '../update/install-layout.js';
import { RELEASE_METADATA_URL_ENV, normalizeReleaseMetadataUrl } from '../update/release-metadata-source.js';
import { readActiveRecord, writeActiveRecord, type ActiveRecord } from '../update/transaction-journal.js';
import { isRecord } from './primitives.js';
import type { InstallerJournal } from './journal.js';

/** PRI-343: Keep in sync with @principles/core CONVERSATION_ACCESS_CONFIG_KEY */
export const CONVERSATION_ACCESS_CONFIG_KEY = 'allowConversationAccess' as const;

/** PRI-853: the maintained official signed-release metadata repository.
 * Served from the repo's GitHub Pages (gh-pages branch, enabled 2026-09-19). */
export const DEFAULT_RELEASE_METADATA_URL = 'https://csuzngjh.github.io/principles';

/**
 * PRI-343: Pure function — deep-merges allowConversationAccess: true into
 * the openclaw.json config without mutating the input.
 *
 * Ensures plugins.entries['principles-disciple'].hooks.allowConversationAccess
 * is set to true, creating intermediate objects if missing.
 * Preserves all other fields.
 */
export function ensureConversationAccess(config: Record<string, unknown>): Record<string, unknown> {
  const result = { ...config };

  // Guard: plugins must be a non-null object
  if (!isRecord(result.plugins)) {
    return result;
  }
  const plugins = { ...result.plugins };

  // Guard: plugins.entries must be a non-null object
  if (!isRecord(plugins.entries)) {
    return result;
  }
  const entries = { ...plugins.entries };

  // Guard: principles-disciple entry must be a non-null object (or missing)
  const rawEntry = entries['principles-disciple'];
  const entry: Record<string, unknown> = isRecord(rawEntry)
    ? { ...rawEntry }
    : { enabled: true };

  // Guard: hooks must be a non-null object (or missing)
  const rawHooks = entry.hooks;
  const hooks = isRecord(rawHooks)
    ? { ...rawHooks }
    : {};

  // Set allowConversationAccess: true (idempotent)
  hooks[CONVERSATION_ACCESS_CONFIG_KEY] = true;
  entry.hooks = hooks;
  entries['principles-disciple'] = entry;
  plugins.entries = entries;
  result.plugins = plugins;

  return result;
}

/**
 * PRI-1278 Phase 5 review: when may THIS run (re)initialize ownership?
 *
 *  - a fresh install always records the attempt (a pending marker on failure);
 *  - an existing install resumes ONLY with explicit enable consent for a
 *    workspace registered in the authoritative install manifest. A pending
 *    marker is resume evidence, not migration eligibility: historical
 *    workspaces never wrote that marker and must still migrate when the Owner
 *    explicitly authorizes it.
 */
export function shouldProvisionOnInstall(input: {
  freshInstall: boolean;
  consentIntent: string;
  consentSource: string;
  schedulerState: string;
  workspaceRegistered: boolean;
  alreadyOwned: boolean;
}): boolean {
  if (input.freshInstall) return true;
  return input.consentIntent === 'enable'
    && input.consentSource === 'explicit_flag'
    && input.schedulerState === 'enabled'
    && input.workspaceRegistered
    && !input.alreadyOwned;
}

/** PRI-1278 Phase 5: one REAL host binding this install verified. */
export interface ProvisioningTarget {
  readonly host: 'none' | 'openclaw' | 'codex' | 'workbuddy';
  readonly workspaceDir: string;
}

export interface ServiceHostProvisioningReport {
  readonly targets: readonly {
    host: HostSelection;
    workspaceDir: string;
    outcome: ServiceHostProvisioningOutcome;
  }[];
  readonly pending: boolean;
  readonly nextAction: string;
}

/** Stable identity for a workspace directory (real path, case-insensitive on Windows). */
export function workspaceKey(workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir);
  let real: string;
  try {
    const candidate = realpathSync.native(resolved);
    real = typeof candidate === 'string' && candidate.length > 0 ? candidate : resolved;
  } catch {
    real = resolved;
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * The ACTUAL workspaces this install bound — not the requested host list.
 * WorkBuddy binds its own governance directory, and Codex may be redirected
 * by materialization. Provisioning the requested project dir alone left the
 * real host workspace in legacy ownership.
 */
export function resolveProvisioningTargets(options: {
  host: HostSelection;
  workspaceDir: string;
  codexWorkspaceDir?: string;
}): ProvisioningTarget[] {
  const targets: ProvisioningTarget[] = [];
  if (options.host === 'none' || options.host === 'openclaw' || options.host === 'all') {
    targets.push({ host: options.host === 'none' ? 'none' : 'openclaw', workspaceDir: options.workspaceDir });
  }
  if (options.host === 'codex' || options.host === 'all') {
    targets.push({ host: 'codex', workspaceDir: options.codexWorkspaceDir ?? options.workspaceDir });
  }
  if (options.host === 'workbuddy') {
    targets.push({
      host: 'workbuddy',
      workspaceDir: getWorkbuddyWorkspaceDir(getHomeDir(), process.env.WORKBUDDY_CONFIG_DIR),
    });
  }
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = workspaceKey(target.workspaceDir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Merge the authoritative install-manifest workspaces into an explicitly
 * authorized existing-install migration. Manifest entries carry no host bias:
 * the per-target binding resolver below proves which host (if any) owns the
 * workspace NOW. This deliberately does not infer targets from cwd or HOME.
 */
export function mergeManifestProvisioningTargets(
  targets: readonly ProvisioningTarget[],
  manifestWorkspaces: readonly string[],
): ProvisioningTarget[] {
  const merged = [...targets];
  const seen = new Set(targets.map((target) => workspaceKey(target.workspaceDir)));
  for (const workspaceDir of manifestWorkspaces) {
    const key = workspaceKey(workspaceDir);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ host: 'none', workspaceDir });
  }
  return merged;
}

/** Read authoritative workspace registrations for explicit migration; malformed means none are eligible. */
export function readManifestWorkspacesForProvisioning(): { workspaces: readonly string[]; warning?: string } {
  const manifestPath = getInstallManifestPath();
  try {
    const parsed = parseInstallManifest(readInstallJsonRecord(manifestPath));
    if (!parsed.manifest) return { workspaces: [], warning: `install manifest could not be validated (${parsed.error ?? 'unknown'}); historical workspace migration is fail-closed.` };
    return { workspaces: parsed.manifest.workspaces ?? [] };
  } catch (error) {
    return { workspaces: [], warning: `install manifest could not be read (${error instanceof Error ? error.message : String(error)}); historical workspace migration is fail-closed.` };
  }
}

/**
 * Whether this run actually serves Codex — as the requested install target or
 * as a persisted sibling host being refreshed. The Codex workspace is
 * materialized ONLY then (review 2026-11-18): an OpenClaw-only run must not
 * be rolled back by an unwritable CODEX_HOME it never asked to touch.
 */
export function installRunServesCodex(host: HostSelection, refreshTargets: readonly HostTarget[]): boolean {
  return host === 'codex' || host === 'all' || refreshTargets.includes('codex');
}

export function mergeInstallManifestHosts(current: unknown, host: HostSelection): string[] {
  const hosts = new Set<string>();
  const parsed = parseInstallManifest(current);
  if (current !== undefined && !parsed.manifest) {
    throw new Error(parsed.error ?? 'install_manifest_malformed');
  }
  // Persisted hosts must carry forward registrations this reader does not
  // know (installManifestHostsForPersist) — rebuilding from manifest.hosts
  // alone would silently unregister a newer host on every re-install.
  for (const existingHost of installManifestHostsForPersist(parsed.manifest)) hosts.add(existingHost);
  if (host === 'all' || host === 'codex') hosts.add('codex');
  if (host === 'all' || host === 'openclaw') hosts.add('openclaw');
  // WorkBuddy is its own explicit target — 'all' must not attach a third host
  // the operator never asked for (SPEC workbuddy-host-adapter §6, OD-03).
  if (host === 'workbuddy') hosts.add('workbuddy');
  return [...hosts];
}

export function resolveInstallManifestHosts(host: HostSelection): string[] {
  let current: unknown;
  try {
    current = JSON.parse(readFileSync(getInstallManifestPath(), 'utf8')) as unknown;
  } catch (error) {
    if (existsSync(getInstallManifestPath())) throw error;
  }
  return mergeInstallManifestHosts(current, host);
}

/** Hosts the install manifest already records BEFORE this run attaches its own. */
export function readPersistedInstallHosts(): string[] {
  try {
    const parsed = parseInstallManifest(JSON.parse(readFileSync(getInstallManifestPath(), 'utf8')) as unknown);
    return parsed.manifest ? installManifestHostsForPersist(parsed.manifest) : [];
  } catch {
    // Malformed manifests are rejected later by resolveInstallManifestHosts;
    // an unreadable record must never be treated as "this host was installed".
    return [];
  }
}

/**
 * Hosts PD already serves whose artifacts this run does NOT touch.
 *
 * The runtime directory (`~/.pd/runtime`) is shared across hosts, but each
 * host's `mcp-binding.json` pins the MCP server version it launches. An
 * install/update scoped to ONE host (`--host openclaw` is the default) replaces
 * that shared runtime and silently leaves every other installed host bound to
 * the previous MCP server version — the host then fails closed at launch with
 * `binding_version_mismatch`. Those previously installed hosts must be
 * refreshed in the same run, otherwise a routine update breaks them until the
 * operator happens to re-run the installer for each one.
 *
 * WorkBuddy stays opt-in (OD-03): 'all' never attaches it here, but a manifest
 * that ALREADY records it must be refreshed like any other served host.
 */
export function resolveHostRefreshTargets(persistedHosts: readonly string[], host: HostSelection): HostTarget[] {
  const covered = new Set<string>(host === 'all' ? ['openclaw', 'codex'] : host === 'none' ? [] : [host]);
  const targets: HostTarget[] = [];
  for (const persisted of persistedHosts) {
    if (persisted !== 'openclaw' && persisted !== 'codex' && persisted !== 'workbuddy') continue;
    if (covered.has(persisted) || targets.includes(persisted)) continue;
    targets.push(persisted);
  }
  return targets;
}

/** Union the detected (already-installed) hosts into the manifest host list. */
export function withDetectedHosts(hosts: readonly string[], detected: readonly DetectedHost[]): string[] {
  const merged = [...hosts];
  for (const host of detected) {
    if (!merged.includes(host.hostId)) merged.push(host.hostId);
  }
  return merged;
}

export interface UpgradeHostPlan {
  /** Hosts refreshed in this upgrade (requested + already-installed others). */
  readonly refreshTargets: HostTarget[];
  /** Installed hosts PD had not recorded before — the silent-skip case. */
  readonly newlyCovered: DetectedHost[];
}

/**
 * One upgrade must cover every host that already carries PD (2026-11-11).
 * Pure so the coverage rule is testable without running a whole install.
 */
export function planUpgradeHosts(
  requested: HostSelection,
  persistedHosts: readonly string[],
  detected: readonly DetectedHost[],
): UpgradeHostPlan {
  return {
    refreshTargets: resolveHostRefreshTargets(
      [...persistedHosts, ...detected.map((host) => host.hostId)],
      requested,
    ),
    newlyCovered: detected.filter((host) => !persistedHosts.includes(host.hostId)),
  };
}

/**
 * PRI-624 Slice C: the install manifest records every Workspace this install
 * serves so the PD Service Host — the only background runtime — can discover
 * the workspaces it owns and dispatches bounded worker cycles for (SPEC §13
 * "canonical install manifest"). Idempotent by canonical path.
 *
 * WorkBuddy (SPEC workbuddy-host-adapter §6): when the run targets workbuddy,
 * the OD-07 governance workspace (~/.workbuddy/pd-workspace) is registered the
 * same way — derived from install-layout, never hand-joined, never reused from
 * another host's state.
 *
 * Merge the install's workspace registrations into a manifest read INSIDE
 * the manifest write lock (PRI-1282 review, ERR-168 follow-up): computing
 * the merge from a pre-lock read let an interleaved §8.4 ownership write be
 * silently dropped — a handover that registered a workspace + its record
 * between the read and the locked write lost the workspaces[] entry, making
 * the manifest fail validation (ownership key not in the declared list).
 */
export function mergeInstallManifestWorkspacesFor(
  current: ReturnType<typeof parseInstallManifest>['manifest'],
  workspaceDirs: readonly string[],
): string[] {
  let workspaces = [...(current?.workspaces ?? [])];
  for (const workspaceDir of workspaceDirs) {
    // Set-union via the same authority helper — order of existing entries is
    // preserved, each real workspace is appended when absent (idempotent).
    workspaces = mergeInstallManifestWorkspaces(
      { layoutVersion: current?.layoutVersion ?? INSTALL_LAYOUT_VERSION, mode: current?.mode ?? 'canonical', hosts: current?.hosts ?? [], workspaces },
      path.resolve(workspaceDir),
    );
  }
  return workspaces;
}

export function writeInstallManifest(write: {
  /**
   * Workspaces/hosts merges are evaluated INSIDE the manifest write lock
   * against the freshly-read manifest — never from a pre-lock snapshot.
   */
  readonly hosts: readonly string[] | ((current: ReturnType<typeof parseInstallManifest>['manifest']) => readonly string[]);
  readonly workspaces: (current: ReturnType<typeof parseInstallManifest>['manifest']) => readonly string[];
}): void {
  const manifestPath = getInstallManifestPath();
  mkdirSync(getPdDir(), { recursive: true });
  // install.json is shared with the update executor and the ownership CAS
  // writer. A missing lock export is an incompatible runtime cohort, never
  // permission to fall back to an unlocked read-modify-write.
  const lock = installLayoutModule.withInstallManifestWriteLock;
  if (typeof lock !== 'function') {
    throw new Error('install_manifest_lock_unavailable: the installed @principles/install-layout does not expose the shared manifest lock; no write was performed. Update the installer/runtime cohort and retry.');
  }
  const writeRecord = (): void => {
    const existing = readInstallJsonRecord(manifestPath);
    const parsedCurrent = parseInstallManifest(existing);
    if (existing !== undefined && !parsedCurrent.manifest) {
      throw new Error(parsedCurrent.error ?? 'install_manifest_malformed');
    }
    const payload: Record<string, unknown> = {
      ...(existing ?? {}),
      layoutVersion: 1,
      mode: 'canonical',
      hosts: [...(typeof write.hosts === 'function' ? write.hosts(parsedCurrent.manifest) : write.hosts)],
      workspaces: [...write.workspaces(parsedCurrent.manifest)],
    };
    const revalidated = parseInstallManifest(payload);
    if (!revalidated.manifest) {
      throw new Error(`install_manifest_write_refused: ${revalidated.error ?? 'post-merge validation failed'}`);
    }
    // Same-directory flushed temp + atomic replace: readers see old or new JSON,
    // never a truncated manifest if the installer is interrupted.
    atomicReplaceTextFile(manifestPath, JSON.stringify(payload, null, 2) + '\n');
  };
  const locked = lock(
    { manifestPath, operation: 'installer.writeInstallManifest', context: getPdDir() },
    writeRecord,
  );
  if (!locked.ok) {
    throw new Error(`could not acquire the install manifest write lock (installer.writeInstallManifest): ${locked.message}`);
  }
}

/**
 * PRI-709 P0-2 — active record commit point (ADR-0024 D-2).
 *
 * `~/.pd/active.json` is the deployment identity source: it records WHAT is
 * actually deployed, keyed to the transaction that deployed it. Before PRI-709
 * the installer never wrote it (the only writer was legacy-migration.ts), so
 * every real install and every ReleaseManager apply left active.json absent or
 * stale — the PRI-698 audit finding F-2.
 *
 * Identity is taken from the transaction, never recomputed here: the journal
 * was opened with the payload's own identity (`_release/manifest.json` digest
 * when the self-contained asset ships one), and active.json must agree with
 * the journal of the transaction that produced it. A divergent second
 * computation would break the audit trail.
 *
 * Ordering: journal-first. The caller appends `confirmed` and only then calls
 * this, so a crash between the two is recoverable from the journal (the
 * reverse order would leave an unjournaled active.json).
 *
 * Failure policy — Tier 2: this runs AFTER the backup was discarded, so the
 * install is already committed and must not be failed here. A write failure is
 * reported loud (rc-9) and returned to the caller; it never bricks the
 * installation.
 */
export interface ActiveRecordCommitResult {
  readonly written: boolean;
  readonly activeRecordPath: string;
  readonly generation: number;
  readonly previousReleaseId: string | null;
  /** Set when the record could not be written or the previous one was unreadable. */
  readonly reason?: string;
}

export function commitInstallerActiveRecord(journal: InstallerJournal): ActiveRecordCommitResult {
  const paths = resolvePdHomePaths(getPdDir());

  let previous: ActiveRecord | null = null;
  let previousWarning: string | null = null;
  try {
    previous = readActiveRecord(paths.activeRecordPath);
  } catch (error) {
    // A corrupt previous record must not block committing the new identity —
    // overwriting it with a valid record is strictly an improvement.
    previousWarning = error instanceof Error ? error.message : String(error);
    logger.warn(`active.json was unreadable and is being replaced (${paths.activeRecordPath}): ${previousWarning}`);
  }

  // Generation continuity: never move backwards. A standalone install already
  // carries generation 1, but re-installing over an existing deployment must
  // advance past it — otherwise the deployment identity source would regress.
  const generation = Math.max(journal.generation, previous === null ? 1 : previous.generation + 1);

  try {
    writeActiveRecord(paths.activeRecordPath, {
      generation,
      releaseId: journal.releaseId,
      releaseMetadataDigest: journal.releaseMetadataDigest,
      previousReleaseId: previous?.releaseId ?? null,
      transactionId: journal.transactionId,
      productVersion: journal.productVersion,
      // Embedded provenance only — absent (not faked) for legacy payloads.
      ...(journal.sourceCommit !== null ? { sourceCommit: journal.sourceCommit } : {}),
    });
    return {
      written: true,
      activeRecordPath: paths.activeRecordPath,
      generation,
      previousReleaseId: previous?.releaseId ?? null,
      ...(previousWarning !== null ? { reason: `previous_record_unreadable: ${previousWarning}` } : {}),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.error(
      `active.json could not be written after a committed install (${paths.activeRecordPath}): ${reason}. `
      + `Deployment identity is out of sync with the transaction ${journal.transactionId}; re-run the installer to repair it.`,
    );
    return {
      written: false,
      activeRecordPath: paths.activeRecordPath,
      generation,
      previousReleaseId: previous?.releaseId ?? null,
      reason,
    };
  }
}

/**
 * PRI-709 P0-1 — installer supply path for the release metadata source.
 *
 * The installer is the only component that legitimately knows the metadata
 * repository at install time, so it persists `PD_RELEASE_METADATA_URL` into
 * `~/.pd/install.json` (the durable `install_config` tier). Without this the
 * variable had to be exported in every shell that wanted a governed update
 * check (PRI-698 audit F-4).
 *
 * Absent env is a no-op — an install with no metadata source stays
 * unconfigured rather than persisting a guessed URL. A malformed env value is
 * reported and skipped: it must never be written into install.json, where the
 * strict reader would then fail loud and mark the install corrupt.
 */
export function persistReleaseMetadataSource(): void {
  // PRI-853 review fix (precedence): explicit env wins → an EXISTING persisted
  // source (e.g. the Owner's custom source) is preserved → the maintained
  // official default is written only when neither exists. The trust root
  // stays a separate anchor: a changed URL never changes who is trusted.
  const envValue = process.env[RELEASE_METADATA_URL_ENV];
  const existingPath = getInstallManifestPath();
  let existing: string | undefined;
  try {
    existing = readInstallConfig(resolvePdHomePaths(getPdDir())).releaseMetadataUrl;
  } catch {
    existing = undefined;
  }
  const candidate = envValue !== undefined && envValue.trim().length > 0
    ? envValue
    : existing !== undefined
      ? existing
      : DEFAULT_RELEASE_METADATA_URL;
  const normalized = normalizeReleaseMetadataUrl(candidate);
  if (normalized === null) {
    logger.warn(
      `Release metadata source candidate is not a valid http(s) URL and was not persisted to install.json: ${JSON.stringify(candidate)}. Release metadata source stays unconfigured.`,
    );
    return;
  }
  mergeIntoInstallJson(existingPath, { releaseMetadataUrl: normalized });
}
