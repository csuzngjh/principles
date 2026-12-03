import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, cpSync } from 'node:fs';
import * as path from 'node:path';
import type { HostUninstallContext, HostUninstallResult } from '@principles/core/host';
import { atomicReplaceTextFile } from '../../utils/config-file-io.js';
import { generateConfigYamlContent } from '../../mvp-config.js';
import type { HostPluginStateSummary } from '../../install-summary.js';
import {
  GOVERNANCE_INIT_TIMEOUT_MS,
  MARKETPLACE_ADD_OK,
  PLUGIN_INSTALL_OK,
  PLUGIN_UNINSTALL_OK,
  WORKBUDDY_PAYLOAD_FILES,
  WORKBUDDY_PLUGIN_KEY,
  WORKBUDDY_PLUGIN_NAME,
  installedPluginRecords,
  isRecord,
  mcpBindingMatches,
  missingWorkbuddyPayloadFile,
  readHostJsonFile,
  userInstalledPluginRecord,
  workbuddyCacheVersionDir,
  writeHostJsonFileProtected,
  type WorkbuddyCommandResult,
  type WorkbuddyHostInstallerDeps,
  type WorkbuddyPaths,
} from './paths-and-json.js';
import { removeWorkbuddyFromInstallManifestHosts } from './payload-and-manifest.js';
import type { WorkbuddyDetectDetails } from './preflight-and-registration.js';

export interface WorkbuddyInstallerOperationContext {
  readonly hostId: 'workbuddy';
  readonly deps: Required<WorkbuddyHostInstallerDeps>;
  paths(): WorkbuddyPaths;
  detectDetails(): WorkbuddyDetectDetails;
  runEngine(args: readonly string[]): (WorkbuddyCommandResult & { engine: string }) | undefined;
  readInstalledPluginState(): HostPluginStateSummary;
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
export function initializeWorkbuddyGovernanceWorkspace(
  ops: WorkbuddyInstallerOperationContext,
  governanceDir: string,
  atomicReplace: typeof atomicReplaceTextFile = atomicReplaceTextFile,
): { ok: true; dbInit: 'initialized' | 'skipped'; note?: string } | { ok: false; reason: string; nextAction: string } {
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
  const pdCli = ops.deps.pdCliEntry();
  if (pdCli !== undefined) {
    const init = ops.deps.runCommand(process.execPath, [pdCli, 'runtime', 'init', '--confirm', '--workspace', governanceDir], { timeoutMs: GOVERNANCE_INIT_TIMEOUT_MS });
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

export function workbuddyPluginCacheMatchesPayload(ops: WorkbuddyInstallerOperationContext, version: string): boolean {
  const p = ops.paths();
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
export function resolveWorkbuddyInstalledEnabledValue(
  ops: WorkbuddyInstallerOperationContext,
  declaredDefaultEnabled: boolean,
):
  { ok: true; value: boolean; fromOwnerChoice: boolean } | { ok: false; reason: string; nextAction: string } {
  const p = ops.paths();
  const settings = readHostJsonFile(p.settingsPath);
  if (!settings.ok) return { ok: false, reason: settings.reason, nextAction: settings.nextAction };
  const current = isRecord(settings.value?.enabledPlugins)
    ? settings.value.enabledPlugins[WORKBUDDY_PLUGIN_KEY]
    : undefined;
  if (typeof current === 'boolean') return { ok: true, value: current, fromOwnerChoice: true };
  return { ok: true, value: declaredDefaultEnabled, fromOwnerChoice: false };
}

/** Write enabledPlugins[OUR_KEY]=value, preserving every other key. */
export function applyWorkbuddyInstalledEnabledValue(ops: WorkbuddyInstallerOperationContext, value: boolean): { ok: true; changed: boolean } | { ok: false; reason: string; nextAction: string } {
  const p = ops.paths();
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
 * Direct-write registration for engine-unreachable machines, aligned with the
 * frozen P01 formats: enabledPlugins[key] carries the manifest default (PD
 * ships `true`, so a fresh install is enabled out of the box) or the Owner's
 * existing choice (other keys and other plugins preserved), installed_plugins.json v2 user registration
 * (native scope array or legacy object), and the versioned cache
 * copy under plugins/cache/<marketplace>/<plugin>/<version>/.
 */
export function directWriteWorkbuddyRegistration(
  ops: WorkbuddyInstallerOperationContext,
  version: string,
  options: { declaredDefaultEnabled: boolean; engineNote: string },
): { ok: true; mode: 'direct-write'; settingsAction: 'created' | 'updated' | 'preserved'; engineNote: string } | { ok: false; reason: string; nextAction: string } {
  const { declaredDefaultEnabled, engineNote } = options;
  const p = ops.paths();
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

export function registerWorkbuddyPlugin(
  ops: WorkbuddyInstallerOperationContext,
  details: WorkbuddyDetectDetails,
  plugin: { version: string; defaultEnabled: boolean },
): { ok: true; mode: 'engine' | 'direct-write' | 'already-registered'; settingsAction: 'created' | 'updated' | 'preserved'; engineNote?: string }
| { ok: false; reason: string; nextAction: string; /** Engine registration already committed before a later stage failed. */ committed?: boolean; settingsAction?: 'created' | 'updated' | 'preserved' } {
  const { version, defaultEnabled: declaredDefaultEnabled } = plugin;
  const p = ops.paths();

  // A registered old plugin can still be hook-only, even at the same
  // manifest version. Reuse the installer-owned registration/cache writer
  // rather than reporting a stale cache as an idempotent successful install.
  if (details.registered && !workbuddyPluginCacheMatchesPayload(ops, version)) {
    return directWriteWorkbuddyRegistration(ops, version, {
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
    const installedEnabled = resolveWorkbuddyInstalledEnabledValue(ops, declaredDefaultEnabled);
    if (!installedEnabled.ok) {
      return { ok: false, reason: installedEnabled.reason, nextAction: installedEnabled.nextAction };
    }
    const add = ops.runEngine(['plugin', 'marketplace', 'add', p.marketplaceRoot]);
    if (add !== undefined && add.status === 0 && MARKETPLACE_ADD_OK.test(add.stdout + add.stderr)) {
      if (details.registered) {
        // Already installed: engine marketplace re-add is enough; installing
        // again is not idempotent-tested, so preserve the existing entry.
        return { ok: true, mode: 'engine', settingsAction: 'preserved' };
      }
      const install = ops.runEngine(['plugin', 'install', WORKBUDDY_PLUGIN_KEY]);
      if (install !== undefined && install.status === 0 && PLUGIN_INSTALL_OK.test(install.stdout + install.stderr)) {
        const after = ops.detectDetails();
        if (after.registered) {
          // Converge the settings entry onto the resolved value. This covers
          // engines that would force-enable on install while still preserving
          // an Owner-chosen true/false from before the install.
          const applied = applyWorkbuddyInstalledEnabledValue(ops, installedEnabled.value);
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
    const direct = directWriteWorkbuddyRegistration(ops, version, { declaredDefaultEnabled, engineNote: note });
    if (direct.ok) return direct;
    return { ok: false, reason: direct.reason, nextAction: direct.nextAction };
  }

  // Engine unreachable: direct-write path, strictly aligned with the frozen
  // formats, and always reported as a distinct mode.
  const direct = directWriteWorkbuddyRegistration(ops, version, {
    declaredDefaultEnabled,
    engineNote: 'engine binary not found',
  });
  if (direct.ok) return direct;
  return { ok: false, reason: direct.reason, nextAction: direct.nextAction };
}

/**
 * Remove the USER-scope registration only (frozen formats). Other scopes of
 * the same key are host-owned: dropping the whole key would delete a
 * project/local/managed install PD never owned.
 */
export function directWriteWorkbuddyRemoval(ops: WorkbuddyInstallerOperationContext):
  | { ok: true; wroteSettings: boolean; wroteRegistry: boolean; preservedScopes: string[] }
  | { ok: false; reason: string; nextAction: string } {
  const p = ops.paths();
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
export function referencedWorkbuddyCacheDirs(ops: WorkbuddyInstallerOperationContext):
  | { ok: true; directories: Set<string> }
  | { ok: false; reason: string; nextAction: string } {
  const p = ops.paths();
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

// ─── uninstall ────────────────────────────────────────────────────────────

export async function uninstallWorkbuddyHost(ops: WorkbuddyInstallerOperationContext, _ctx: HostUninstallContext): Promise<HostUninstallResult> {
  const p = ops.paths();
  const details = ops.detectDetails();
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
      success: false, hostId: ops.hostId, removedPaths,
      preservedPaths: [p.registryPath, p.cachePluginRoot, p.marketplaceRoot],
      reason: registryPreflight.reason, nextAction: registryPreflight.nextAction,
    };
  }
  const settingsPreflight = readHostJsonFile(p.settingsPath);
  if (!settingsPreflight.ok) {
    return {
      success: false, hostId: ops.hostId, removedPaths,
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
      ? ops.runEngine(['plugin', 'disable', WORKBUDDY_PLUGIN_KEY])
      : undefined;
    if (disable === undefined || disable.status !== 0) {
      notes.push('engine disable command unavailable or failed — proceeding to full uninstall/removal.');
    }
  }

  // 2. Unregister via the engine when possible.
  if (details.registered && details.engineFound && !otherScopesPresent) {
    const uninstall = ops.runEngine(['plugin', 'uninstall', WORKBUDDY_PLUGIN_KEY]);
    const engineUninstalled = uninstall !== undefined && uninstall.status === 0 && PLUGIN_UNINSTALL_OK.test(uninstall.stdout + uninstall.stderr);
    if (!engineUninstalled && uninstall !== undefined) {
      notes.push(`engine uninstall did not confirm success (${(uninstall.stderr || uninstall.stdout).trim().slice(0, 200) || `exit ${uninstall.status}`}).`);
    }
  }

  // 3. Direct-write removal of the frozen-format entries when the engine did
  //    not (or could not) remove them. Only OUR key is touched, and only the
  //    USER scope: a project/local/managed record under the same key owns its
  //    own installPath and survives this uninstall.
  const afterEngine = ops.detectDetails();
  if (afterEngine.registered || afterEngine.pluginEnabled) {
    const removal = directWriteWorkbuddyRemoval(ops);
    if (!removal.ok) {
      failedPaths.push(p.settingsPath, p.registryPath);
      preservedPaths.push(p.settingsPath, p.registryPath);
      return {
        success: false,
        hostId: ops.hostId,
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
    const references = referencedWorkbuddyCacheDirs(ops);
    if (!references.ok) {
      return {
        success: false, hostId: ops.hostId, removedPaths,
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
    hostId: ops.hostId,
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
