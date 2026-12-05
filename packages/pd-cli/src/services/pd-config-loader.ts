/**
 * PD Config Loader — PRI-305
 *
 * I/O boundary: reads `.pd/config.yaml`, validates via core, computes effective config.
 * This replaces the old `feature-flag-loader.ts` and `workflows.yaml` reading
 * for CLI production paths.
 *
 * ADR-0016: PD owns exactly one user config file.
 * - Missing config → defaults with nextAction
 * - Malformed config → fail loud with errors and nextAction
 * - No secrets in output
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { resolveNearestPdWorkspace } from '@principles/host-runtime';
import { resolvePdHome } from '@principles/install-layout';
import { canonicalPath, isPathInside } from '../utils/path-security.js';
import {
  validatePdConfig,
  computeEffectivePdConfig,
  computeFeatureFlagsFromConfig,
  isFeatureEnabled,
  redactPdConfig,
} from '@principles/core/runtime';
import { PD_DIRS, PD_FILES, resolvePdPath } from '@principles/core/runtime/storage-paths';
import type {
  EffectivePdConfig,
  PdConfigValidationResult,
  RedactedPdConfigSummary,
  FeatureFlagsResult,
} from '@principles/core/runtime';

// ── Constants ────────────────────────────────────────────────────────────────

export const PD_CONFIG_DIR = PD_DIRS.PD_CONFIG;
export const PD_CONFIG_FILENAME = PD_FILES.CONFIG.slice(PD_FILES.CONFIG.lastIndexOf('/') + 1);

function requirePdHome() {
  const resolution = resolvePdHome();
  if (!resolution.ok) {
    throw new Error(
      `PD home resolution refused (${resolution.reason}): ${resolution.message} Next action: ${resolution.nextAction}`,
    );
  }
  return resolution;
}

// ── Types ────────────────────────────────────────────────────────────────────

export type ConfigSource = 'defaults' | 'user_config' | 'malformed';

export interface PdConfigLoadResultOk {
  ok: true;
  effective: EffectivePdConfig;
  source: ConfigSource;
  configPath: string;
  /** Warnings from config resolution (not errors) */
  warnings: string[];
  /** If legacy files were detected */
  legacyFilesDetected: string[];
  /** PRI-404: Next actions for removing legacy files (empty if none detected) */
  legacyFileNextActions: string[];
}

export interface PdConfigLoadResultErr {
  ok: false;
  source: 'malformed';
  configPath: string;
  errors: { path: string; reason: string; nextAction: string }[];
  /** Fallback defaults are still available */
  defaults: EffectivePdConfig;
  /** Warnings from config resolution */
  warnings: string[];
  legacyFilesDetected: string[];
  /** PRI-404: Next actions for removing legacy files (empty if none detected) */
  legacyFileNextActions: string[];
}

export type PdConfigLoadResult = PdConfigLoadResultOk | PdConfigLoadResultErr;

// ── Config Path ──────────────────────────────────────────────────────────────

export function getPdConfigPath(workspaceDir: string): string {
  return resolvePdPath(workspaceDir, 'CONFIG');
}

// ── Legacy File Detection ────────────────────────────────────────────────────

function detectLegacyFiles(workspaceDir: string): string[] {
  const detected: string[] = [];
  const legacyPaths = [
    resolvePdPath(workspaceDir, 'LEGACY_FEATURE_FLAGS'),
    resolvePdPath(workspaceDir, 'WORKFLOWS_YAML'),
    resolvePdPath(workspaceDir, 'PROFILE'),
    resolvePdPath(workspaceDir, 'PAIN_SETTINGS'),
  ];
  for (const p of legacyPaths) {
    if (fs.existsSync(p)) {
      detected.push(p);
    }
  }
  return detected;
}

/** PRI-404: Generate nextAction suggestions for removing legacy files. */
function buildLegacyFileNextActions(legacyFiles: string[]): string[] {
  return legacyFiles.map(f => {
    const normalizedPath = f.replace(/\\/g, '/');
    if (normalizedPath.endsWith(`/${PD_FILES.PROFILE}`)) {
      return `Legacy profile ${f} is no longer read. Manually migrate supported settings to the profile: section of .pd/config.yaml, then you can remove the old file.`;
    }
    if (normalizedPath.endsWith(`/${PD_FILES.PAIN_SETTINGS}`)) {
      return `Legacy pain settings ${f} are no longer read. OpenClaw uses built-in defaults for these settings; no migration or file removal is required.`;
    }
    return `Run 'rm ${f}' to remove legacy config`;
  });
}

// ── Load PD Config ───────────────────────────────────────────────────────────

/**
 * Load and validate `.pd/config.yaml` from the workspace.
 *
 * - Missing file → returns defaults with source='defaults'
 * - Malformed file → returns error result with defaults fallback
 * - Valid file → returns effective config with source='user_config'
 *
 * Never throws on malformed input. Always provides a usable fallback.
 */
export function loadPdConfig(workspaceDir: string): PdConfigLoadResult {
  const configPath = getPdConfigPath(workspaceDir);
  const legacyFilesDetected = detectLegacyFiles(workspaceDir);
  const legacyFileNextActions = buildLegacyFileNextActions(legacyFilesDetected);

  // 1) Config file missing → use defaults
  if (!fs.existsSync(configPath)) {
    const effective = computeEffectivePdConfig(null);
    return {
      ok: true,
      effective,
      source: 'defaults',
      configPath,
      warnings: [
        ...effective.warnings,
        ...(legacyFilesDetected.length > 0
          ? [`Legacy config files detected (${legacyFilesDetected.length}): ${legacyFilesDetected.join(', ')}. PD now uses .pd/config.yaml.`]
          : []),
      ],
      legacyFilesDetected,
      legacyFileNextActions,
    };
  }

  // 2) Read the file
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const effective = computeEffectivePdConfig(null);
    return {
      ok: false,
      source: 'malformed',
      configPath,
      errors: [{ path: '', reason: `Failed to read .pd/config.yaml: ${message}`, nextAction: 'Check file permissions for .pd/config.yaml' }],
      warnings: [],
      defaults: effective,
      legacyFilesDetected,
      legacyFileNextActions,
    };
  }

  // 3) Parse YAML — treat as unknown (ERR-001)
  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const effective = computeEffectivePdConfig(null);
    return {
      ok: false,
      source: 'malformed',
      configPath,
      errors: [{ path: '', reason: `YAML parse error in .pd/config.yaml: ${message}`, nextAction: 'Fix YAML syntax in .pd/config.yaml' }],
      warnings: [],
      defaults: effective,
      legacyFilesDetected,
      legacyFileNextActions,
    };
  }

  // 4) Validate via core (ERR-001, ERR-005: no `as` bypasses)
  const validationResult: PdConfigValidationResult = validatePdConfig(parsed);

  if (!validationResult.ok) {
    const effective = computeEffectivePdConfig(null);
    return {
      ok: false,
      source: 'malformed',
      configPath,
      errors: validationResult.errors.map(e => ({
        path: e.path,
        reason: e.reason,
        nextAction: e.nextAction,
      })),
      warnings: [],
      defaults: effective,
      legacyFilesDetected,
      legacyFileNextActions,
    };
  }

  // 5) Compute effective config
  const effective = computeEffectivePdConfig(validationResult.value);

  return {
    ok: true,
    effective,
    source: 'user_config',
    configPath,
    warnings: [
      ...effective.warnings,
      ...validationResult.warnings,
      ...(legacyFilesDetected.length > 0
        ? [`Legacy config files detected (${legacyFilesDetected.length}): ${legacyFilesDetected.join(', ')}. PD now uses .pd/config.yaml.`]
        : []),
    ],
    legacyFilesDetected,
    legacyFileNextActions,
  };
}

// ── Feature Flags from Config ────────────────────────────────────────────────

/**
 * Flags whose production gate FAILS CLOSED when the workspace config cannot
 * be loaded: the gate cannot know the flag state, so the gated capability is
 * suspended (OpenClaw `buildRuleContextIfEnabled` returns undefined context on
 * config failure → v2 rules skip). Status derivation must mirror that posture
 * or the CLI would display "active" for rules that are actually not
 * enforcing (PRI-780 review B3).
 */
const CONFIG_FAILURE_FAIL_CLOSED_FLAGS: ReadonlySet<string> = new Set(['rulecode_context_v2']);

/**
 * Compute feature flags from the loaded PD config.
 * Works with both ok and error results (uses defaults for errors).
 *
 * On a failed load, flags whose gate fail-closes on config errors are forced
 * disabled with an observable warning — the registry default (ON for a
 * graduated flag) must never be displayed as enforcing when the workspace
 * config is unreadable.
 */
export function computeFlagsFromLoadResult(result: PdConfigLoadResult): FeatureFlagsResult {
  const effective = result.ok ? result.effective : result.defaults;
  const flags = computeFeatureFlagsFromConfig(effective);
  if (!result.ok) {
    for (const flagId of CONFIG_FAILURE_FAIL_CLOSED_FLAGS) {
      const flag = flags.flags[flagId];
      if (flag?.enabled) {
        flags.flags[flagId] = { ...flag, enabled: false };
        flags.warnings.push(`${flagId}: config load failed — flag treated as disabled (fail-closed, matches the gate's config-failure suspension)`);
      }
    }
  }
  return flags;
}

/**
 * PRI-720: resolve the seed-time full-chain override for prompt/defer_archive
 * internalization chains from the `prompt_full_pipeline` feature flag
 * (Owner switch: Console settings toggle or `.pd/config.yaml` features).
 * Returns undefined (= standard channel-aware topology) when the flag is off
 * or the config is unreadable — absence is the legacy-compatible default.
 * Resolve ONCE per command invocation and pass the value to every seed call.
 */
export function resolvePromptFullPipelineSeedMode(workspaceDir: string): 'full_chain' | undefined {
  const flags = computeFlagsFromLoadResult(loadPdConfig(workspaceDir));
  return isFeatureEnabled(flags, 'prompt_full_pipeline') ? 'full_chain' : undefined;
}

// ── Redacted Summary from Config ─────────────────────────────────────────────

/**
 * Produce a redacted summary of the PD config for CLI/Console display.
 * Never includes token/API key values or raw provider objects.
 */
export function redactLoadResult(result: PdConfigLoadResult): RedactedPdConfigSummary {
  const effective = result.ok ? result.effective : result.defaults;
  return redactPdConfig(effective);
}

// ── Workspace Discovery ──────────────────────────────────────────────────────

/** How a workspace config location was found. */
export type WorkspaceDiscoverySource =
  | 'cwd'
  | 'env_var'
  | 'openclaw_default'
  | 'openclaw_plugin_config'
  | 'workbuddy_default';

/**
 * Result of workspace.default discovery from config files.
 *
 * Discriminated on `kind` because "found a config but could not read it" must not
 * be expressible as a usable path. An unparseable `workspace.default` is UNKNOWN,
 * not absent: the cwd candidate turns "nothing declared" into "this directory IS
 * the workspace", so collapsing the two would hand a write target to a directory
 * whose owner may well have declared a different one (PRI-957 review round 3 P1).
 */
export type WorkspaceDiscoveryResult =
  | {
      kind: 'resolved';
      /**
       * The workspace path this discovery points at. Either a declared
       * `workspace.default` (`declared: true`) or, for a cwd hit only, the
       * discovered directory itself (`declared: false`).
       */
      workspaceDefault: string;
      /** Path to the config file that provided the value. */
      configPath: string;
      /** How the config location was found. */
      source: WorkspaceDiscoverySource;
      /** False when workspaceDefault is a discovered directory, not a declared value. */
      declared: boolean;
    }
  | {
      kind: 'unparseable';
      /** Path to the config file that could not be parsed. */
      configPath: string;
      /** How the config location was found. */
      source: WorkspaceDiscoverySource;
      /** Parser error, surfaced as the operator-facing reason. */
      reason: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value);
}

/** Check if a path is absolute (Windows or POSIX). */
function isAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/');
}

/** Observability channel for workspace discovery (never throws). */
function emitWorkspaceNotice(msg: string): void {
  process.stderr.write(`[PD:workspace] ${msg}\n`);
}

/**
 * Discriminated outcome of reading `workspace.default` out of one config file.
 * An unreadable or rejected value must never be indistinguishable from an absent
 * one: the cwd candidate turns "no declared default" into "this directory IS the
 * workspace", so silently dropping a broken declaration would change which
 * library gets queried without telling the operator (rc-9-no-silent-fallback,
 * ERR-112). `parse_failed` is separate from `rejected` because an unparseable
 * file says nothing about the operator's intent, while a parsed value that fails
 * the shape check was written by them and is being ignored.
 */
type DeclaredWorkspaceDefault =
  | { kind: 'absent' }
  | { kind: 'parse_failed'; reason: string }
  | { kind: 'rejected'; reason: string }
  | { kind: 'declared'; value: string };

/**
 * Lightweight extraction of workspace.default from a config file.
 * Does NOT run full validation — just parses YAML and reads the field.
 * Rejects relative paths to prevent PD from writing to unpredictable locations.
 */
function extractWorkspaceDefault(configPath: string): DeclaredWorkspaceDefault {
  let parsed: unknown;
  try {
    parsed = yaml.load(fs.readFileSync(configPath, 'utf8'), { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    return {
      kind: 'parse_failed',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  if (!isRecord(parsed) || !isRecord(parsed.workspace) || parsed.workspace.default === undefined) {
    return { kind: 'absent' };
  }
  const value: unknown = parsed.workspace.default;
  if (typeof value !== 'string' || value.length === 0) {
    return { kind: 'rejected', reason: 'workspace.default is not a non-empty string' };
  }
  if (!isAbsolutePath(value)) {
    return {
      kind: 'rejected',
      reason: `workspace.default "${value}" is not an absolute path`,
    };
  }
  return { kind: 'declared', value };
}

/**
 * Read the OpenClaw plugin config file for workspace field.
 * Reuses the same search locations as PathResolver.
 * Returns null if no valid config is found (graceful degradation).
 */
function loadOpenClawPluginConfig(
  options: { silent?: boolean } = {},
  homePaths = requirePdHome(),
): { workspace?: string } | null {
  const configLocations = [
    path.join(process.cwd(), 'principles-disciple.json'),
    path.join(homePaths.openclawHome, 'principles-disciple.json'),
    path.join(homePaths.homeDir, '.principles', 'principles-disciple.json'),
  ];
  for (const loc of configLocations) {
    if (fs.existsSync(loc)) {
      try {
        const content = fs.readFileSync(loc, 'utf8');
        const parsed: unknown = JSON.parse(content);
        // Runtime type guard: validate workspace is a non-empty string
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          Object.hasOwn(parsed, 'workspace') &&
          typeof (parsed as Record<string, unknown>).workspace === 'string' &&
          ((parsed as Record<string, unknown>).workspace as string).length > 0
        ) {
          return { workspace: (parsed as Record<string, unknown>).workspace as string };
        }
      } catch (err) {
        // Graceful degradation with observability: log but continue to next
        // location. The quiet recording hook must not replay this warning
        // after the command already produced its output.
        if (!options.silent) {
          emitWorkspaceNotice(
            `WARN: Failed to parse plugin config at ${loc}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }
  return null;
}

/**
 * Validate a candidate config directory before it is joined into a config
 * path for filesystem reads. Candidate dirs are operator-supplied
 * (PD_WORKSPACE_DIR / plugin config / home default), so we normalize with
 * `path.normalize` (pure string, no filesystem access), then reject empty,
 * parent-traversal, or root paths. This keeps the subsequent
 * `path.join(dir, PD_CONFIG_DIR, ...)` inside the intended directory
 * boundary (CWE-22 mitigation).
 *
 * Platform note: no `path.isAbsolute` check — absolute-ness is
 * platform-dependent (a Windows-style path is not absolute on POSIX
 * runners) and relative dirs resolve inside cwd without traversal risk.
 */
function assertConfigDirBoundary(dir: string, source: string): void {
  if (!dir || dir.trim().length === 0) {
    throw new Error(`Invalid config search dir (${source}): path is empty`);
  }
  const normalized = path.normalize(dir);
  if (normalized.split(/[\\/]/).includes('..')) {
    throw new Error(`Invalid config search dir (${source}): "${dir}" contains parent traversal`);
  }
  if (normalized === path.parse(normalized).root) {
    throw new Error(`Invalid config search dir (${source}): "${dir}" resolves to filesystem root`);
  }
}

/**
 * Compare two directory paths for "same place" without touching the filesystem:
 * forward slashes, no trailing separator, case-insensitive on Windows. Used only
 * to decide whether to warn, never to pick a path.
 */
function isSameDirectory(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const sliced = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? sliced.toLowerCase() : sliced;
  };
  return norm(path.normalize(a)) === norm(path.normalize(b));
}

/**
 * Nearest directory at or above cwd that holds a `.pd/config.yaml`, or null.
 * A filesystem-root hit is dropped: the boundary guard below would throw on it,
 * and a root-level workspace is never intended.
 */
function nearestWorkspaceFromCwd(): string | null {
  const resolution = resolveNearestPdWorkspace(process.cwd());
  if (!resolution.ok) return null;
  const normalized = path.normalize(resolution.workspaceDir);
  if (normalized === path.parse(normalized).root) return null;
  return normalized;
}

/**
 * Search known locations for a .pd/config.yaml that contains a workspace.default field.
 * This runs BEFORE workspace resolution and does NOT require knowing the workspace dir.
 *
 * Returns `kind: 'resolved'` for a usable pointer, `kind: 'unparseable'` when the cwd
 * candidate's config exists but cannot be read (the caller must fail closed rather than
 * treat an unknown declaration as an absent one), or null when no candidate resolves.
 * Only the cwd candidate may resolve to a bare directory (`declared: false`); every
 * other candidate must point at a declared workspace.default to count as a hit.
 *
 * Discovery reports findings only. It never states which workspace a command uses —
 * that is resolveWorkspaceDir()'s sole declaration (PRI-957 review round 3 P2).
 */
export function discoverWorkspaceDefault(options: { silent?: boolean } = {}): WorkspaceDiscoveryResult | null {
  // Refuse invalid experiment/host path configuration before considering any
  // fallback. The same PD Home resolver is used by host hooks and installers.
  const homePaths = requirePdHome();
  // A best-effort recording hook replays discovery after the command has
  // already printed its result. Re-emitting the same notice there would
  // duplicate stderr output and break the strict-output contract, so callers
  // can suppress notices while still reusing this exact resolution logic.
  const notice = (msg: string): void => {
    if (!options.silent) emitWorkspaceNotice(msg);
  };
  const candidates: { dir: string; source: WorkspaceDiscoverySource }[] = [];

  // 0. The workspace the operator is standing in (CONFIGURATION_ARCHITECTURE.md §11.2
  //    step 4.a). Multi-host installs keep one .pd/state.db per workspace, so a chain
  //    that never looks at cwd silently queries another host's library and reports
  //    "nothing found".
  const cwdWorkspace = nearestWorkspaceFromCwd();
  if (cwdWorkspace) {
    candidates.push({ dir: cwdWorkspace, source: 'cwd' });
  }

  // 1. If PD_WORKSPACE_DIR is set, check there next
  const envWorkspace = process.env.PD_WORKSPACE_DIR?.trim();
  if (envWorkspace) {
    candidates.push({ dir: envWorkspace, source: 'env_var' });
  }

  // 2. OpenClaw default workspace (respect the same active host state dir
  // that the installer and OpenClaw plugin resolver use).
  candidates.push({
    dir: path.join(homePaths.openclawHome, 'workspace'),
    source: 'openclaw_default',
  });

  // 3. OpenClaw plugin config (principles-disciple.json) may have workspace field
  const pluginConfig = loadOpenClawPluginConfig(options, homePaths);
  if (pluginConfig?.workspace) {
    candidates.push({ dir: pluginConfig.workspace, source: 'openclaw_plugin_config' });
  }

  // 4. WorkBuddy governance workspace — PRI-1064. Resolve through PD Home
  //    so WORKBUDDY_CONFIG_DIR and experiment isolation match the host hook.
  candidates.push({
    dir: homePaths.workbuddyWorkspaceDir,
    source: 'workbuddy_default',
  });

  // Search each candidate for .pd/config.yaml with workspace.default
  for (const { dir, source } of candidates) {
    assertConfigDirBoundary(dir, source);
    // CWE-22: resolve the candidate root once, then verify the joined config
    // path stays inside that root before any filesystem access.
    const candidateRoot = canonicalPath(dir);
    const configPath = getPdConfigPath(candidateRoot);
    if (!isPathInside(candidateRoot, configPath)) {
      throw new Error(`Invalid config search dir (${source}): "${dir}" escapes its boundary`);
    }
    if (fs.existsSync(configPath)) {
      const declared = extractWorkspaceDefault(configPath);
      // Discovery reports the finding and the candidate fallback ONLY — never the
      // resulting target. Which workspace a command uses is stated by
      // resolveWorkspaceDir() and nowhere else: an unparseable or rejected cwd config
      // can still be overridden by --workspace / PD_WORKSPACE_DIR, so a discovery-time
      // target claim would contradict the target actually used (PRI-957 r3 P2).
      const fallbackNote = source === 'cwd' ? '' : ' Trying the next config location.';

      if (declared.kind === 'parse_failed') {
        notice(
          `WARN: Could not parse ${configPath} (${declared.reason}), so its workspace.default ` +
            `is unknown (source: ${source}).${fallbackNote}`,
        );
        // Fail closed rather than guess. Standing in a workspace whose declaration
        // cannot be read means "unknown", not "undeclared": neither this directory nor
        // the next candidate is a safe answer, and this chain feeds write commands
        // (pd pain record) as well as reads (PRI-957 review round 3 P1).
        if (source === 'cwd') {
          return { kind: 'unparseable', configPath, source, reason: declared.reason };
        }
        continue;
      }

      if (declared.kind === 'rejected') {
        // A parsed-but-invalid value WAS written by the operator, so it is ignored
        // loudly (ERR-112) and the cwd fallback below may still apply.
        notice(
          `WARN: Ignoring ${declared.reason} in ${configPath} (source: ${source}).${fallbackNote}`,
        );
      }

      if (declared.kind === 'declared') {
        if (source === 'cwd' && !isSameDirectory(declared.value, candidateRoot)) {
          // ERR-117 / EP-03: the CLI chain follows the declared default while the
          // hook chain follows the nearest directory, so the divergence must be
          // visible. Report the divergence only — which workspace a command ends
          // up using is declared by the resolution stage, never twice from here
          // (PRI-957 review P2: a discovery-time "using" claim contradicts the
          // "using explicit override" line when -w points at this directory).
          notice(
            `WARN: Standing in "${candidateRoot}" but its config declares workspace.default ` +
              `"${declared.value}" (${configPath}): two different directories.`,
          );
        }
        return { kind: 'resolved', workspaceDefault: declared.value, configPath, source, declared: true };
      }

      // A cwd hit IS a workspace when its config is readable and declares no usable
      // workspace.default; the other candidates are mere pointers to a declared
      // default, so they keep requiring the field.
      if (source === 'cwd') {
        return { kind: 'resolved', workspaceDefault: candidateRoot, configPath, source, declared: false };
      }
    }
  }

  return null;
}
