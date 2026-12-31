import { snapshotDecisionConfig } from './shared-decision-model.js';
import fs from 'node:fs';
import path from 'node:path';
import * as yaml from 'js-yaml';
import {
  computeEffectivePdConfig,
  computeFeatureFlagsFromConfig,
  validatePdConfig,
  type EffectivePdConfig,
  type PdConfigValidationResult,
} from '@principles/core/runtime';

export const PD_CONFIG_DIR = '.pd';
export const PD_CONFIG_FILENAME = 'config.yaml';

export interface PluginConfigLoadResult {
  ok: boolean;
  effective: EffectivePdConfig;
  source: 'defaults' | 'user_config' | 'malformed';
  configPath: string;
  warnings: string[];
  errors: { path: string; reason: string; nextAction: string }[];
}

export type PdWorkspaceResolution =
  | { ok: true; workspaceDir: string; configPath: string; source: 'nearest' | 'legacy_fallback' }
  | { ok: false; cwd: string; reason: 'cwd_not_absolute' | 'config_not_found'; nextAction: string };

export function getPdConfigPath(workspaceDir: string): string {
  return path.join(workspaceDir, PD_CONFIG_DIR, PD_CONFIG_FILENAME);
}

/**
 * A config candidate counts only when stat still sees a regular file.
 * stat alone (no existsSync+stat pair) closes the TOCTOU window: the
 * installer replaces .pd/config.yaml via atomic rename, and a hook that
 * resolves the workspace mid-replacement would otherwise see exists=true
 * then throw from statSync — crashing the hook before its fail-open
 * handling instead of returning a structured resolution result.
 */
function isConfigFileAt(dir: string): boolean {
  try {
    return fs.statSync(getPdConfigPath(dir)).isFile();
  } catch {
    return false;
  }
}

export function resolveNearestPdWorkspace(cwd: string, legacyFallback?: string): PdWorkspaceResolution {
  if (!path.isAbsolute(cwd)) {
    return { ok: false, cwd, reason: 'cwd_not_absolute', nextAction: 'Provide an absolute cwd before resolving the PD Workspace' };
  }
  let current = path.resolve(cwd);
  while (true) {
    if (isConfigFileAt(current)) {
      return { ok: true, workspaceDir: current, configPath: getPdConfigPath(current), source: 'nearest' };
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (legacyFallback && path.isAbsolute(legacyFallback)) {
    const workspaceDir = path.resolve(legacyFallback);
    if (isConfigFileAt(workspaceDir)) {
      return { ok: true, workspaceDir, configPath: getPdConfigPath(workspaceDir), source: 'legacy_fallback' };
    }
  }
  return {
    ok: false,
    cwd,
    reason: 'config_not_found',
    nextAction: 'Create .pd/config.yaml in the Workspace or provide an absolute legacy fallback containing it',
  };
}

export function loadPdConfigForPlugin(workspaceDir: string, env: Readonly<Record<string, string | undefined>> = process.env): PluginConfigLoadResult {
  const configPath = getPdConfigPath(workspaceDir);
  if (!fs.existsSync(configPath)) {
    const raw = computeEffectivePdConfig(null);
    const effective = { ...raw, config: snapshotDecisionConfig(raw.config, env) };
    return { ok: true, effective, source: 'defaults', configPath, warnings: effective.warnings, errors: [] };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false, effective: computeEffectivePdConfig(null), source: 'malformed', configPath, warnings: [],
      errors: [{ path: '', reason: `Failed to read .pd/config.yaml: ${message}`, nextAction: 'Check file permissions for .pd/config.yaml' }],
    };
  }
  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false, effective: computeEffectivePdConfig(null), source: 'malformed', configPath, warnings: [],
      errors: [{ path: '', reason: `YAML parse error in .pd/config.yaml: ${message}`, nextAction: 'Fix YAML syntax in .pd/config.yaml' }],
    };
  }
  const validation: PdConfigValidationResult = validatePdConfig(parsed);
  if (!validation.ok) {
    return {
      ok: false, effective: computeEffectivePdConfig(null), source: 'malformed', configPath, warnings: [],
      errors: validation.errors.map(({ path: errorPath, reason, nextAction }) => ({ path: errorPath, reason, nextAction })),
    };
  }
  const parsedEffective = computeEffectivePdConfig(validation.value);
  const effective = { ...parsedEffective, config: snapshotDecisionConfig(parsedEffective.config, env) };
  return { ok: true, effective, source: 'user_config', configPath, warnings: [...effective.warnings, ...validation.warnings], errors: [] };
}

export function loadFeatureFlagFromConfig(
  workspaceDir: string,
  flagId: string,
  logger?: { warn?: (message: string) => void; info?: (message: string) => void },
): { enabled: boolean; source: string } {
  const result = loadPdConfigForPlugin(workspaceDir);
  const flag = computeFeatureFlagsFromConfig(result.effective).flags[flagId];
  if (!result.ok) {
    logger?.warn?.(`[PD:Config] Config validation failed: ${result.errors.map((error) => error.reason).join('; ')} — using defaults`);
  }
  return { enabled: flag?.enabled ?? false, source: result.source };
}

/**
 * Env-var NAMES the workspace's runtime profiles reference for credentials
 * (`runtimeProfiles.*.apiKeyEnv`). One collector for every consumer that
 * must know which env names are credential-bearing (the Service Host worker
 * environment allowlist, PRI-1280 Phase 2; the OpenClaw worker readiness
 * credential check, PRI-1282 Phase 4). Names only — values never pass
 * through here. Unreadable/malformed config yields [] and the caller's own
 * degraded path reports the config problem (never a guess).
 */
export function collectWorkspaceCredentialEnvNames(effective: unknown): readonly string[] {
  if (typeof effective !== 'object' || effective === null || Array.isArray(effective)) return [];
  const record = effective as Record<string, unknown>;
  const candidates: unknown[] = [
    record.config,
    record.runtimeProfiles !== undefined ? { runtimeProfiles: record.runtimeProfiles } : undefined,
  ];
  const names = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue;
    const profiles: unknown = (candidate as Record<string, unknown>).runtimeProfiles;
    if (typeof profiles !== 'object' || profiles === null || Array.isArray(profiles)) continue;
    for (const profile of Object.values(profiles as Record<string, unknown>)) {
      if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) continue;
      const apiKeyEnv: unknown = (profile as Record<string, unknown>).apiKeyEnv;
      if (typeof apiKeyEnv !== 'string' || apiKeyEnv.length === 0 || apiKeyEnv.length > 64) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) continue;
      names.add(apiKeyEnv);
    }
  }
  return [...names];
}
