/**
 * OpenClawHostInstaller — implements HostInstaller for OpenClaw (ADR-0020 §2.3)
 *
 * Wraps the existing OpenClaw config write/cleanup logic that previously lived
 * as private functions in installer.ts and uninstaller.ts. Extracted into a
 * class so the CLI can route install/uninstall by --host (openclaw | codex).
 *
 * The config write/merge logic is otherwise the one extracted from the
 * pre-refactor private functions updateOpenClawConfig() /
 * cleanupOpenClawConfig(); install() / uninstall() delegate to this class.
 * The one intentional divergence is PRI-1021: this class no longer writes
 * ~/.openclaw/plugins/installs.json, which is owned by the OpenClaw host.
 *
 * Runtime Contract Rules:
 * - rc-1-treat-as-unknown: openclaw.json parsed as unknown, validated.
 * - rc-2-no-as-bypass: uses Object.hasOwn + typeof guards, not `as`.
 * - rc-3-fail-loud-missing: malformed openclaw.json throws.
 * - rc-5-object-hasown-not-in: uses Object.hasOwn for untrusted keys.
 * - rc-9-no-silent-fallback: every result includes reason + nextAction.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';
import type {
  HostInstaller,
  HostInstallContext,
  HostInstallResult,
  HostUninstallContext,
  HostUninstallResult,
  HostDetectResult,
} from '@principles/core/host';
import { getOpenClawDir, getPluginExtDir, validateOpenClawConfig } from '../mvp-config.js';
import { classifyOpenClawConfigObject } from './mcp-registration-conflict.js';

// PRI-343: Keep in sync with @principles/core CONVERSATION_ACCESS_CONFIG_KEY
const CONVERSATION_ACCESS_CONFIG_KEY = 'allowConversationAccess';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Type guard: extracts `.code` from a thrown error without `as NodeJS.ErrnoException`.
 * ESLint `no-undef` flags the `NodeJS` namespace; this helper avoids it.
 */
function getErrorCode(err: unknown): string | undefined {
  if (err !== null && typeof err === 'object' && Object.hasOwn(err, 'code')) {
    const { code } = err as { code?: unknown };
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * PRI-343: Pure function — deep-merges allowConversationAccess: true into
 * the openclaw.json config without mutating the input.
 *
 * Ensures plugins.entries['principles-disciple'].hooks.allowConversationAccess
 * is set to true, creating intermediate objects if missing.
 * Preserves all other fields.
 */
function ensureConversationAccess(config: Record<string, unknown>): Record<string, unknown> {
  const result = { ...config };

  if (!isRecord(result.plugins)) return result;
  const plugins = { ...result.plugins };

  if (!isRecord(plugins.entries)) return result;
  const entries = { ...plugins.entries };

  const rawEntry = entries['principles-disciple'];
  const entry: Record<string, unknown> = isRecord(rawEntry)
    ? { ...rawEntry }
    : { enabled: true };

  const rawHooks = entry.hooks;
  const hooks = isRecord(rawHooks) ? { ...rawHooks } : {};

  hooks[CONVERSATION_ACCESS_CONFIG_KEY] = true;
  entry.hooks = hooks;
  entries['principles-disciple'] = entry;
  plugins.entries = entries;
  result.plugins = plugins;

  return result;
}

/**
 * OpenClaw host installer — writes/merges ~/.openclaw/openclaw.json only.
 * Plugin installation records belong to the OpenClaw host; PD must not write
 * them (see PRI-1021). Does NOT install bundled components (core/pd-cli/
 * console) — that's the shared installer's job.
 */
export class OpenClawHostInstaller implements HostInstaller {
  readonly hostId = 'openclaw';

  async install(_ctx: HostInstallContext): Promise<HostInstallResult> {
    // OpenClaw install does not use workspaceDir from ctx — OpenClaw resolves
    // workspace from its own gateway config. The parameter is required by
    // the HostInstaller interface contract.
    void _ctx;
    const configDir = getOpenClawDir();
    const configPath = path.join(configDir, 'openclaw.json');

    // CodeQL TOCTOU fix: use try/catch read instead of existsSync+readFileSync.
    // The OpenClaw gateway creates openclaw.json on first run when no config
    // exists; a fresh PD install must still register its plugin before that
    // first start or the gateway has no reason to load the extension.
    let rawConfig: string;
    let createdConfig = false;
    try {
      rawConfig = readFileSync(configPath, 'utf-8');
    } catch (err) {
      const code = getErrorCode(err);
      if (code === 'ENOENT') {
        // Fresh OpenClaw installs often have never started the gateway, so
        // openclaw.json does not exist yet. The gateway does NOT call back
        // into this installer; treating absence as success therefore leaves
        // the PD extension unregistered forever. Create the minimal partial
        // config the normal merge path already knows how to validate. This is
        // still scoped to openclaw.json only — plugins/installs.json remains
        // owned by OpenClaw and is never written here.
        rawConfig = '{}';
        createdConfig = true;
      } else {
        throw err;
      }
    }

    try {
      const config: unknown = JSON.parse(rawConfig);

      const validation = validateOpenClawConfig(config);
      if (!validation.valid) {
        return {
          success: false,
          hostId: this.hostId,
          configPath,
          configAction: 'skipped',
          reason: `Malformed openclaw.json: ${validation.error}.`,
          nextAction: 'Fix ~/.openclaw/openclaw.json manually, then re-run: npx create-principles-disciple install --host openclaw',
        };
      }

      if (config === null || typeof config !== 'object' || Array.isArray(config)) {
        return {
          success: false,
          hostId: this.hostId,
          configPath,
          configAction: 'skipped',
          reason: 'openclaw.json parsed as non-object.',
          nextAction: 'Fix ~/.openclaw/openclaw.json manually, then re-run installer.',
        };
      }

      // rc-2: isRecord narrows config to Record<string, unknown> without `as` cast.
      const configObj = isRecord(config) ? { ...config } : {};

      // SPEC §7.5/§11.3: the operator `mcp.servers["pd-recall"]` tier overrides
      // plugin-owned MCP servers. A same-name server owned by someone else must
      // STOP the install BEFORE any write — never be overwritten, never be
      // discovered after the fact and "rolled back".
      // Ownership is proven by PD's own extension root OR by the launcher's
      // content stamps — never by the `mcp/launcher.cjs` file NAME alone.
      const mcpConflict = classifyOpenClawConfigObject(configObj, configPath, {
        pdLauncherRoots: [path.join(configDir, 'extensions', 'principles-disciple')],
      });
      if (!mcpConflict.ok) {
        return {
          success: false,
          hostId: this.hostId,
          configPath,
          configAction: 'skipped',
          reason: mcpConflict.reason,
          nextAction: mcpConflict.nextAction,
        };
      }

      // Ensure plugins.allow includes principles-disciple
      if (!configObj.plugins) configObj.plugins = {};
      if (!isRecord(configObj.plugins)) {
        return {
          success: false,
          hostId: this.hostId,
          configPath,
          configAction: 'skipped',
          reason: 'openclaw.json plugins field is malformed (not an object).',
          nextAction: 'Fix ~/.openclaw/openclaw.json plugins field manually, then re-run installer.',
        };
      }
      const plugins = { ...configObj.plugins };

      // plugins.allow: append ONLY when the user already has an allow list —
      // never create one. Once plugins.allow is non-empty, OpenClaw silently
      // disables every discovered non-bundled plugin that is NOT on the list,
      // so creating allow=["principles-disciple"] on a machine that already
      // auto-loads other plugins (e.g. feishu / tavily) would disable those
      // plugins. An absent allow list keeps the previous auto-load behavior
      // (OpenClaw logs an informational notice instead).
      const allowWasAbsent = plugins.allow === undefined || plugins.allow === null;
      if (!allowWasAbsent) {
        if (!Array.isArray(plugins.allow)) {
          return {
            success: false,
            hostId: this.hostId,
            configPath,
            configAction: 'skipped',
            reason: 'openclaw.json plugins.allow is not an array.',
            nextAction: 'Fix ~/.openclaw/openclaw.json plugins.allow manually, then re-run installer.',
          };
        }
        const allow = plugins.allow.filter((a): a is string => typeof a === 'string');
        if (!allow.includes('principles-disciple')) {
          allow.push('principles-disciple');
        }
        plugins.allow = allow;
      }

      if (!plugins.entries) plugins.entries = {};
      if (!isRecord(plugins.entries)) {
        return {
          success: false,
          hostId: this.hostId,
          configPath,
          configAction: 'skipped',
          reason: 'openclaw.json plugins.entries is malformed.',
          nextAction: 'Fix ~/.openclaw/openclaw.json plugins.entries manually, then re-run installer.',
        };
      }
      const entries = { ...plugins.entries };
      const existingEntry = isRecord(entries['principles-disciple'])
        ? { ...entries['principles-disciple'] }
        : {};
      entries['principles-disciple'] = { ...existingEntry, enabled: true };
      plugins.entries = entries;
      configObj.plugins = plugins;

      // PRI-343: deep-merge allowConversationAccess: true
      const mergedConfigObj = ensureConversationAccess(configObj);
      mkdirSync(configDir, { recursive: true });
      writeFileSync(configPath, JSON.stringify(mergedConfigObj, null, 2));

      return {
        success: true,
        hostId: this.hostId,
        configPath,
        configAction: createdConfig ? 'created' : 'updated',
        nextAction: allowWasAbsent
          ? 'Verify: openclaw plugin list. Note: plugins.allow was absent and was deliberately NOT created — a non-empty allow list silently disables every other discovered plugin not on it. To silence OpenClaw\u2019s allow-list notice, add ALL discovered plugin ids (see the gateway log) to plugins.allow yourself.'
          : 'Verify: openclaw plugin list (should show principles-disciple as enabled)',
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        hostId: this.hostId,
        configPath,
        configAction: 'skipped',
        reason: `Failed to update openclaw.json: ${reason}`,
        nextAction: 'Check file permissions on ~/.openclaw/openclaw.json and re-run installer.',
      };
    }
  }

  async uninstall(_ctx: HostUninstallContext): Promise<HostUninstallResult> {
    const configDir = getOpenClawDir();
    const configPath = path.join(configDir, 'openclaw.json');
    const removedPaths: string[] = [];
    const preservedPaths: string[] = [];

    // CodeQL TOCTOU fix: try/catch read instead of existsSync+readFileSync.
    let raw: string;
    try {
      raw = readFileSync(configPath, 'utf-8');
    } catch (err) {
      const code = getErrorCode(err);
      if (code === 'ENOENT') {
        return {
          success: true,
          hostId: this.hostId,
          removedPaths,
          preservedPaths,
          nextAction: 'openclaw.json not found — nothing to clean.',
        };
      }
      throw err;
    }

    try {
      const config: unknown = JSON.parse(raw);

      if (config === null || typeof config !== 'object' || Array.isArray(config)) {
        return {
          success: false,
          hostId: this.hostId,
          removedPaths,
          preservedPaths,
          reason: 'openclaw.json is not an object',
          nextAction: 'Inspect ~/.openclaw/openclaw.json manually; PD entries may still be present.',
        };
      }

      // rc-2: isRecord narrows without `as` cast.
      const configObj = isRecord(config) ? config : {};
      let modified = false;

      if (isRecord(configObj.plugins)) {
        const {plugins} = configObj;

        // Remove from plugins.allow
        if (Array.isArray(plugins.allow)) {
          const before = plugins.allow.length;
          const filtered = (plugins.allow as unknown[]).filter(
            (a): a is string => typeof a === 'string' && a !== 'principles-disciple'
          );
          plugins.allow = filtered;
          if (filtered.length !== before) modified = true;
        }

        // Remove from plugins.entries
        if (isRecord(plugins.entries)) {
          const {entries} = plugins;
          if (Object.hasOwn(entries, 'principles-disciple')) {
            delete entries['principles-disciple'];
            modified = true;
          }
        }

        // Remove from plugins.installs (legacy field)
        if (isRecord(plugins.installs)) {
          const {installs} = plugins;
          if (Object.hasOwn(installs, 'principles-disciple')) {
            delete installs['principles-disciple'];
            modified = true;
          }
        }
      }

      if (modified) {
        writeFileSync(configPath, JSON.stringify(configObj, null, 2) + '\n');
        removedPaths.push(configPath);
        return {
          success: true,
          hostId: this.hostId,
          removedPaths,
          preservedPaths,
          nextAction: 'openclaw.json cleaned — principles-disciple entries removed.',
        };
      }

      return {
        success: true,
        hostId: this.hostId,
        removedPaths,
        preservedPaths,
        nextAction: 'openclaw.json had no principles-disciple entries — nothing to clean.',
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        hostId: this.hostId,
        removedPaths,
        preservedPaths,
        reason,
        nextAction: 'Inspect ~/.openclaw/openclaw.json manually; PD entries may still be present.',
      };
    }
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  detect(): HostDetectResult {
    const configDir = getOpenClawDir();
    // detect() is non-interactive; use English labels (stable, no i18n dep).
    const paths = [
      {
        exists: existsSync(getPluginExtDir()),
        path: getPluginExtDir(),
        name: 'Plugin extension directory',
        type: 'dir' as const,
      },
      {
        exists: existsSync(path.join(configDir, 'principles-disciple.json')),
        path: path.join(configDir, 'principles-disciple.json'),
        name: 'OpenClaw config file',
        type: 'file' as const,
      },
    ];

    return {
      installed: paths.some((p) => p.exists),
      paths,
    };
  }
}
