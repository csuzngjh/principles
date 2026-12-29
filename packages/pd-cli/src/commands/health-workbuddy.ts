/**
 * WorkBuddy host-fact diagnostics for `pd health --host workbuddy`
 * (2026-11-07, install ≠ enable ≠ governance ≠ MCP ≠ runtime).
 *
 * Read-only. It separates FOUR independent facts and never infers one from
 * another (SPEC §6.4):
 *   1. plugin registration  — WorkBuddy installed_plugins.json (the host
 *      registry), via the SHARED install-layout interpreter (same judgment
 *      as the installer summary / `status`);
 *   2. plugin enablement    — settings.json enabledPlugins[key], tri-state;
 *      an unreadable settings file is UNKNOWN, never DISABLED;
 *   3. governance           — the PD feature flag `host.workbuddy` read from
 *      the governance workspace config the same way the production worker
 *      reads it (loadPdConfigForPlugin + computeFeatureFlagsFromConfig);
 *      an explicit Owner opt-out is reported as EXPLICITLY_DISABLED, never
 *      silently folded into a generic OFF;
 *   4. MCP static config    — the existing assessMcpHealth() section is the
 *      single authority for payload/binding/entry/pin/host-config/workspace
 *      integrity (unchanged); a present `pd-recall` MCP entry proves nothing
 *      about plugin registration or enablement.
 *
 * Runtime truthfulness (no probe): this module NEVER starts WorkBuddy, the
 * MCP server, or any tool call. `pd health` stays read-only:
 *   - MCP static config correct ≠ plugin enabled ≠ real host runtime OK
 *     ≠ model actually invoked a PD tool.
 * The facts carry probe.performed=false and modelToolCall=NOT_VERIFIED
 * explicitly instead of implying health from static evidence.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  getWorkbuddyHostConfigPathsFromPdHome,
  interpretWorkbuddyPluginState,
  resolvePdHome,
  type PdHomePaths,
  type WorkbuddyPluginStateView,
} from '@principles/install-layout';
import { stageWalSnapshot } from '@principles/core/runtime/pain-recall';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { loadPdConfigForPlugin, readGovernanceAdmissionCounts } from '@principles/host-runtime';
import { computeFeatureFlagsFromConfig } from '@principles/core/runtime';

export type WorkbuddyGovernanceState = 'ENABLED' | 'EXPLICITLY_DISABLED' | 'DEFAULT_OFF' | 'UNKNOWN';

export interface WorkbuddyHostFacts {
  /** Registry + enablement, interpreted by the shared install-layout judgment. */
  plugin: WorkbuddyPluginStateView;
  governance: {
    state: WorkbuddyGovernanceState;
    /** The governance config file the flag was read from (null when absent/unreadable). */
    configPath: string | null;
    /** Structured reason when state === 'UNKNOWN' (rc-9). */
    reason?: string;
  };
  /** Honest runtime boundary: static health never implies a live host. */
  runtime: {
    /** Always false — pd health never spawns WorkBuddy or the MCP server. */
    probePerformed: false;
    reason: string;
    modelToolCall: 'NOT_VERIFIED';
  };
  paths: {
    registryPath: string;
    settingsPath: string;
    governanceDir: string;
  };
  /**
   * This host's live corrections that are waiting for their behaviour
   * evidence, and those whose wait ran out (SPEC-PD-MULTI-HOST-GOVERNANCE-
   * CONSOLE-001 §5.1.1). Only WorkBuddy rows are counted. `unavailable` when
   * the governance store cannot be read — never a zero.
   */
  admissions:
    | {
        state: 'ok';
        awaitingEvidence: number;
        awaitingEvidenceOldestAt: string | null;
        awaitingEvidenceNextCheckAt: string | null;
        /** Waits whose 24h deadline passed in the last 7 days: evidence never arrived, no Pain was recorded. */
        evidenceWaitExpiredLast7d: number;
      }
    | { state: 'unavailable'; reason: string };
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The RAW user `features:` section of the governance config (rc-1: parsed as
 * unknown, validated). The merged effective config fabricates default entries
 * for every registered flag, so provenance ("did the Owner write this key?")
 * can only come from this raw read. Returns undefined when the file cannot be
 * read/parsed into an object with a features mapping.
 */
function readRawFeaturesSection(configPath: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  } catch {
    return undefined;
  }
  if (!isPlainJsonObject(parsed)) return undefined;
  const features = isPlainJsonObject(parsed.features) ? parsed.features : undefined;
  return features;
}

/** Read + parse a JSON host file. Returns { ok:false } when unreadable/unparsable/non-object. */
function readJsonHostFile(filePath: string): { ok: true; value: Record<string, unknown> | undefined } | { ok: false; reason: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    const { code } = error as { code?: unknown };
    if (code === 'ENOENT') return { ok: true, value: undefined };
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainJsonObject(parsed)) return { ok: false, reason: 'not a JSON object' };
    return { ok: true, value: parsed };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * This host's own waits, read from the workspace-wide admission counts. Only
 * WorkBuddy produces evidence waits today, so the store's oldest / next-check
 * times (minimum over all waits) are WorkBuddy's whenever its count is > 0.
 *
 * Read from a VERIFIED SNAPSHOT of trajectory.db. This assessment's contract is
 * read-only (its tests prove it by a directory snapshot), and the real store
 * is a WAL database whose read-only open can still create workspace sidecars:
 * the workspace original is never opened. It is staged outside the workspace
 * with the recall read models' snapshot rule and read there without any DDL —
 * a store whose schema predates these columns is reported, never upgraded by a
 * health check.
 */
function workbuddyAdmissions(workspaceDir: string): WorkbuddyHostFacts['admissions'] {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return { state: 'unavailable', reason: 'trajectory_db_not_found' };
  const staged = stageWalSnapshot(dbPath, path.relative(workspaceDir, dbPath).split(/[\\/]+/));
  if (!staged.ok) return { state: 'unavailable', reason: `trajectory_snapshot_unavailable:${staged.reason}` };
  try {
    const counts = readGovernanceAdmissionCounts({ workspaceDir: staged.root, readonly: true });
    if (!counts.ok) return { state: 'unavailable', reason: counts.reason };
    const own = counts.counts.awaitingEvidenceByHost.workbuddy;
    return {
      state: 'ok',
      awaitingEvidence: own,
      awaitingEvidenceOldestAt: own > 0 ? counts.counts.awaitingEvidenceOldestAt : null,
      awaitingEvidenceNextCheckAt: own > 0 ? counts.counts.awaitingEvidenceNextCheckAt : null,
      evidenceWaitExpiredLast7d: counts.counts.evidenceWaitExpiredLast7dByHost.workbuddy,
    };
  } finally {
    staged.dispose();
  }
}

export function assessWorkbuddyHostFacts(options: {
  homeDir?: string;
  homePaths?: PdHomePaths;
  configDirOverride?: string;
} = {}): WorkbuddyHostFacts {
  let pdHome = options.homePaths;
  if (pdHome === undefined) {
    const homeDir = options.homeDir ?? os.homedir();
    // Health, installer, worker and hook all consume the same fail-closed
    // PD Home resolution, including PD_EXPERIMENT_ROOT and host overrides.
    const env = { ...process.env };
    if (options.configDirOverride !== undefined) env.WORKBUDDY_CONFIG_DIR = options.configDirOverride;
    const resolution = resolvePdHome({ homeDir, env });
    if (!resolution.ok) {
      throw new Error(`PD home resolution refused (${resolution.reason}): ${resolution.message} Next action: ${resolution.nextAction}`);
    }
    pdHome = resolution;
  }
  const hostPaths = getWorkbuddyHostConfigPathsFromPdHome(pdHome);
  const governanceDir = pdHome.workbuddyWorkspaceDir;

  // Facts 1 + 2 — shared interpretation (rc-1: parsed values stay unknown
  // until the interpreter validates them).
  const registry = readJsonHostFile(hostPaths.registryPath);
  const settings = readJsonHostFile(hostPaths.settingsPath);
  const plugin = interpretWorkbuddyPluginState({
    registryParsed: registry.ok ? registry.value : undefined,
    settingsParsed: settings.ok ? settings.value : undefined,
    registryReadable: registry.ok,
  });

  // Fact 3 — governance flag read the SAME way the production worker reads it.
  const governanceConfigPath = path.join(governanceDir, '.pd', 'config.yaml');
  let governance: WorkbuddyHostFacts['governance'];
  if (!fs.existsSync(governanceConfigPath)) {
    governance = { state: 'UNKNOWN', configPath: null, reason: 'governance workspace config absent (workspace not initialized?)' };
  } else {
    const loaded = loadPdConfigForPlugin(governanceDir);
    if (!loaded.ok || loaded.source === 'malformed') {
      governance = {
        state: 'UNKNOWN',
        configPath: governanceConfigPath,
        reason: loaded.errors[0]?.reason ?? 'the governance config could not be read/parsed',
      };
    } else {
      const flag = computeFeatureFlagsFromConfig(loaded.effective).flags['host.workbuddy'];
      // Explicit-vs-default distinction reads the RAW USER config — the
      // merged effective config fabricates a default entry for EVERY
      // registered flag (computeEffectivePdConfig), so key presence there
      // proves nothing about authorship. This is the one deliberate second
      // YAML read: provenance can only come from the file the Owner wrote.
      const rawFeatures = readRawFeaturesSection(governanceConfigPath);
      if (rawFeatures === undefined) {
        governance = {
          state: 'UNKNOWN',
          configPath: governanceConfigPath,
          reason: 'the governance config could not be re-read for provenance',
        };
      } else {
        const explicitEntry = Object.hasOwn(rawFeatures, 'host.workbuddy') ? rawFeatures['host.workbuddy'] : undefined;
        const explicitOff = explicitEntry !== undefined && isPlainJsonObject(explicitEntry) && explicitEntry.enabled === false;
        if (flag === undefined) {
          governance = { state: 'UNKNOWN', configPath: governanceConfigPath, reason: 'host.workbuddy flag missing from the effective flag set' };
        } else if (flag.enabled === true) {
          governance = { state: 'ENABLED', configPath: governanceConfigPath };
        } else if (explicitOff) {
          // The Owner's config explicitly disables the flag — reported as its
          // own state, never folded into a generic OFF.
          governance = { state: 'EXPLICITLY_DISABLED', configPath: governanceConfigPath };
        } else {
          // Defensive only: with the registry default ON (2026-12-22), the
          // effective flag is OFF exactly when the Owner wrote enabled=false,
          // which the explicitOff branch above already caught. The state string
          // stays in the JSON contract for output stability (review F3).
          governance = { state: 'DEFAULT_OFF', configPath: governanceConfigPath };
        }
      }
    }
  }

  return {
    plugin,
    governance,
    runtime: {
      probePerformed: false,
      reason: 'pd health is read-only: it never starts WorkBuddy or the MCP server, so real runtime health is not probed.',
      modelToolCall: 'NOT_VERIFIED',
    },
    paths: {
      registryPath: hostPaths.registryPath,
      settingsPath: hostPaths.settingsPath,
      governanceDir,
    },
    admissions: workbuddyAdmissions(governanceDir),
  };
}

const LABELS: Record<WorkbuddyGovernanceState, string> = {
  ENABLED: 'ENABLED',
  EXPLICITLY_DISABLED: 'EXPLICITLY_DISABLED (your explicit opt-out was preserved)',
  // The registry default is ON (2026-12-22), so "registry default" no longer
  // means OFF; the state string itself is kept for JSON-contract stability.
  DEFAULT_OFF: 'DEFAULT_OFF (resolved OFF without an explicit opt-out — unreachable while the registry default is ON)',
  UNKNOWN: 'UNKNOWN (config unreadable)',
};

export function formatWorkbuddyHostFactLines(facts: WorkbuddyHostFacts): string[] {
  const lines: string[] = [];
  lines.push('workbuddyPlugin:');
  lines.push(`  registration: ${facts.plugin.registryReadable ? (facts.plugin.registered ? 'REGISTERED' : 'NOT_REGISTERED') : 'UNKNOWN / REGISTRY UNREADABLE'}`);
  lines.push(`  enabled: ${facts.plugin.enabled === true ? 'ENABLED' : facts.plugin.enabled === false ? 'DISABLED' : 'UNKNOWN'}`);
  lines.push(`  governance: ${LABELS[facts.governance.state]}`);
  if (facts.governance.reason !== undefined) {
    lines.push(`  governance.reason: ${facts.governance.reason}`);
  }
  lines.push('  runtime: RUNTIME_PROBE_NOT_PERFORMED (read-only health)');
  lines.push('  modelToolCall: MODEL_TOOL_CALL_NOT_VERIFIED');
  lines.push(`  registryPath: ${facts.paths.registryPath}`);
  lines.push(`  settingsPath: ${facts.paths.settingsPath}`);
  lines.push(`  governanceDir: ${facts.paths.governanceDir}`);
  if (facts.admissions.state === 'ok') {
    // A wait is a legitimate pending state (bounded, re-checked); a wait that
    // ran out is gone from that number, so it is reported apart.
    lines.push(`  awaitingEvidence: ${String(facts.admissions.awaitingEvidence)} (live WorkBuddy corrections whose behaviour evidence is not committed yet; oldest=${facts.admissions.awaitingEvidenceOldestAt ?? 'n/a'} nextCheck=${facts.admissions.awaitingEvidenceNextCheckAt ?? 'n/a'})`);
    lines.push(`  evidenceWaitExpiredLast7d: ${String(facts.admissions.evidenceWaitExpiredLast7d)} (live WorkBuddy corrections whose evidence never arrived within 24h — NOT recorded as pain; re-issue the correction in WorkBuddy)`);
  } else {
    lines.push(`  awaitingEvidence: UNKNOWN (${facts.admissions.reason})`);
  }
  return lines;
}
