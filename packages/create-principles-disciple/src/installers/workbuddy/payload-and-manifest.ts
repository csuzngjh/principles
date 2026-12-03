import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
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
import { atomicReplaceTextFile, AtomicReplaceCleanupError, errnoCode } from '../../utils/config-file-io.js';
import { getHomeDir } from '../../mvp-config.js';
import {
  WORKBUDDY_PLUGIN_NAME,
  WORKBUDDY_REQUIRED_SKILLS,
  isRecord,
  isSafePluginVersion,
} from './paths-and-json.js';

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
export function removeWorkbuddyFromInstallManifestHosts(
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
