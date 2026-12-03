import { copyFileSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { AtomicReplaceConflictError, errnoCode } from '../../utils/config-file-io.js';
import { classifyWorkbuddyMcpJsonObject, PD_MCP_SERVER_NAME } from '../mcp-registration-conflict.js';
import { WORKBUDDY_PLUGIN_NAME, isRecord } from './paths-and-json.js';
import type { WorkbuddyInstallerOperationContext } from './registration-ops.js';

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
export function workbuddyRecallSubstituteBlocker(ops: WorkbuddyInstallerOperationContext, mcpBinding: { ok: boolean; reason?: string }): string | undefined {
  const p = ops.paths();
  const mcpPath = path.join(p.configDir, 'mcp.json');
  const state = ops.readInstalledPluginState();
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
export function removeLegacyPdOwnedUserMcpEntry(ops: WorkbuddyInstallerOperationContext, pdLauncherRoots: string[]):
  | { ok: true; removed: boolean; backupPath?: string }
  | { ok: false; reason: string; nextAction: string } {
  const mcpPath = path.join(ops.paths().configDir, 'mcp.json');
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
    homeDir: ops.deps.homeDir(),
    workbuddyConfigDir: ops.paths().configDir,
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
    ops.deps.atomicReplaceConfig(mcpPath, JSON.stringify(nextRoot, null, 2) + '\n', undefined, undefined, rawBytes);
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
