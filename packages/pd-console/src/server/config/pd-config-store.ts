/**
 * PD Config Store — PRI-309
 *
 * I/O boundary for reading and writing `.pd/config.yaml`.
 * Uses core validation and effective config computation.
 * Safe partial writes: validate before write, preserve unrelated sections,
 * reject malformed existing file.
 *
 * ERR entries:
 * - ERR-001/ERR-005: No `as` bypasses on untrusted parsed YAML
 * - ERR-002: Graceful degradation includes reason
 * - ERR-009/ERR-010: Required fields fail loud
 * - ERR-013: Object.hasOwn() for untrusted keys
 * - ERR-045: ANY-segment redaction for sensitive keys
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  RuntimeStateManager,
  validatePdConfig,
  computeEffectivePdConfig,
  computeFeatureFlagsFromConfig,
  getDefaultPdConfig,
  redactPdConfig,
  checkAgentRuntimeReadiness,
  resolveAgentRuntimeBinding,
  INTERNAL_AGENT_NAMES,
  VALID_PROFILE_TYPES,
  VALID_PI_AI_OUTPUT_PATH_STRATEGIES,
  PD_CONFIG_DANGEROUS_KEYS,
  pdProviderCatalog,
} from '@principles/core/runtime';
import type {
  EffectivePdConfig,
  PdConfig,
  PdConfigValidationResult,
  RedactedPdConfigSummary,
  InternalAgentName,
  AgentRuntimeReadinessResult,
  RuntimeProfile,
  FeatureFlagsResult,
  PiAiOutputPathStrategy,
} from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { bindSharedDecisionModel, decisionServiceId, decisionServiceOf, readSharedDecisionModel, saveSharedDecisionModel, type DecisionService, resolveAdaptiveSelectionModel, type AdaptiveActivationFlag } from '@principles/host-runtime';
import { errorMessage } from '../utils/response.js';

// ── Constants ────────────────────────────────────────────────────────────────

const PD_CONFIG_DIR = '.pd';
const PD_CONFIG_FILENAME = 'config.yaml';

/** Allowed top-level keys in PATCH /agents/:name/binding payload */
const ALLOWED_PAYLOAD_KEYS = new Set(['runtimeProfile', 'enabled']);

/** Secret-like key segments for ANY-segment detection (ERR-045) */
const SECRET_KEY_SEGMENTS = [
  'apikey', 'api_key', 'key', 'token', 'secret', 'password', 'auth',
  'credential', 'gatewaytoken', 'gateway_token', 'accesstoken', 'access_token',
];

// ── Types ────────────────────────────────────────────────────────────────────

export interface ConfigLoadResultOk {
  ok: true;
  effective: EffectivePdConfig;
  source: 'defaults' | 'user_config';
  configPath: string;
  warnings: string[];
}

export interface ConfigLoadResultErr {
  ok: false;
  source: 'malformed';
  configPath: string;
  errors: { path: string; reason: string; nextAction: string }[];
  defaults: EffectivePdConfig;
  warnings: string[];
}

export type ConfigLoadResult = ConfigLoadResultOk | ConfigLoadResultErr;

export interface AgentBindingUpdate {
  runtimeProfile: string;
  enabled: boolean;
}

export interface AgentBindingUpdateResultOk {
  ok: true;
  agent: InternalAgentName;
  runtimeProfile: string;
  enabled: boolean;
}

export interface AgentBindingUpdateResultErr {
  ok: false;
  statusCode: number;
  error: string;
  message: string;
}

export type AgentBindingUpdateResult = AgentBindingUpdateResultOk | AgentBindingUpdateResultErr;

export interface ReadinessError {
  ok: false;
  statusCode: number;
  error: string;
  message: string;
}

export interface ReadinessResult {
  ok: true;
  agent: InternalAgentName;
  readiness: 'ready' | 'not_ready' | 'needs_setup' | 'disabled' | 'unknown';
  profileId: string;
  profileLabel: string;
  reason?: string;
  nextAction?: string;
}

// ── Private Helpers (defined before public functions) ────────────────────────

function buildProfileLabel(_id: string, profile: RuntimeProfile): string {
  if (profile.type === 'openclaw') {
    const parts: string[] = ['openclaw'];
    if (profile.provider) parts.push(profile.provider);
    if (profile.model) parts.push(profile.model);
    if (profile.source && !profile.provider && !profile.model) parts.push(profile.source);
    return parts.join(': ');
  }
  return `pi-ai: ${profile.provider}/${profile.model}`;
}

interface AgentBindingEntry {
  enabled: boolean;
  runtimeProfile?: string;
}

function writeConfigAtomic(configPath: string, config: Record<string, unknown>): void {
  // Ensure directory exists
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });

  // Serialize to YAML
  const content = yaml.dump(config, {
    lineWidth: 120,
    noRefs: true,
    sortKeys: false,
  });

  // Atomic write: tmp → rename
  const tmpPath = configPath + '.tmp';
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, configPath);
}

function isValidAgentName(name: string): name is InternalAgentName {
  return (INTERNAL_AGENT_NAMES as readonly string[]).includes(name);
}

/**
 * Type guard: is `value` a plain Record<string, unknown>?
 * Replaces `payload as Record<string, unknown>` (ERR-001/ERR-005).
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * ANY-segment secret key detection (ERR-045).
 * Checks if any segment of a dotted key path matches a secret-like pattern.
 * E.g. "provider.api_key" → detected; "runtimeProfile" → not detected.
 */
function containsSecretSegment(key: string): boolean {
  const lower = key.toLowerCase();
  const segments = lower.split(/[._-]/);
  return segments.some(seg => SECRET_KEY_SEGMENTS.includes(seg));
}

/**
 * Recursively scan an object for secret-like keys at any depth (ERR-045).
 */
function hasSecretLikeKeyDeep(obj: Record<string, unknown>, prefix = ''): string | null {
  for (const key of Object.keys(obj)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (containsSecretSegment(key)) {
      return fullPath;
    }
    const val = obj[key];
    if (isRecord(val)) {
      const nested = hasSecretLikeKeyDeep(val, fullPath);
      if (nested) return nested;
    }
  }
  return null;
}

export function validateBindingPayload(payload: unknown): { ok: true; value: AgentBindingUpdate } | { ok: false; error: string; message: string } {
  // Use isRecord() type guard instead of `as` (ERR-001/ERR-005)
  if (!isRecord(payload)) {
    return { ok: false, error: 'bad_request', message: 'Payload must be a JSON object with runtimeProfile and enabled fields' };
  }

  // Strict whitelist: reject unknown top-level keys
  const payloadKeys = Object.keys(payload);
  for (const key of payloadKeys) {
    if (!ALLOWED_PAYLOAD_KEYS.has(key)) {
      return { ok: false, error: 'bad_request', message: `Payload contains unknown field '${key}'. Only 'runtimeProfile' and 'enabled' are allowed.` };
    }
  }

  // ANY-segment secret key detection on nested values (ERR-045)
  for (const key of payloadKeys) {
    const val = payload[key];
    if (isRecord(val)) {
      const secretPath = hasSecretLikeKeyDeep(val, key);
      if (secretPath) {
        return { ok: false, error: 'bad_request', message: `Payload contains secret-like field '${secretPath}'. Remove secret fields from the request.` };
      }
    }
  }

  const runtimeProfileRaw = Object.hasOwn(payload, 'runtimeProfile') ? payload.runtimeProfile : undefined;
  if (runtimeProfileRaw === undefined) {
    return { ok: false, error: 'bad_request', message: 'Missing required field: runtimeProfile' };
  }
  if (typeof runtimeProfileRaw !== 'string' || runtimeProfileRaw.length === 0) {
    return { ok: false, error: 'bad_request', message: 'runtimeProfile must be a non-empty string' };
  }

  const enabledRaw = Object.hasOwn(payload, 'enabled') ? payload.enabled : undefined;
  if (enabledRaw === undefined) {
    return { ok: false, error: 'bad_request', message: 'Missing required field: enabled' };
  }
  if (typeof enabledRaw !== 'boolean') {
    return { ok: false, error: 'bad_request', message: 'enabled must be a boolean' };
  }

  return { ok: true, value: { runtimeProfile: runtimeProfileRaw, enabled: enabledRaw } };
}

// ── Config Path ──────────────────────────────────────────────────────────────

export function getPdConfigPath(workspaceDir: string): string {
  return path.join(workspaceDir, PD_CONFIG_DIR, PD_CONFIG_FILENAME);
}

// ── Load Config ──────────────────────────────────────────────────────────────

export function loadPdConfig(workspaceDir: string): ConfigLoadResult {
  const configPath = getPdConfigPath(workspaceDir);

  // Missing file → defaults
  if (!fs.existsSync(configPath)) {
    const effective = computeEffectivePdConfig(null);
    return {
      ok: true,
      effective,
      source: 'defaults',
      configPath,
      warnings: effective.warnings,
    };
  }

  // Read
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    const message = errorMessage(err);
    const defaults = computeEffectivePdConfig(null);
    return {
      ok: false,
      source: 'malformed',
      configPath,
      errors: [{ path: '', reason: `Failed to read .pd/config.yaml: ${message}`, nextAction: 'Check file permissions for .pd/config.yaml' }],
      defaults,
      warnings: [],
    };
  }

  // Parse YAML — treat as unknown (ERR-001)
  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    const message = errorMessage(err);
    const defaults = computeEffectivePdConfig(null);
    return {
      ok: false,
      source: 'malformed',
      configPath,
      errors: [{ path: '', reason: `YAML parse error: ${message}`, nextAction: 'Fix YAML syntax in .pd/config.yaml' }],
      defaults,
      warnings: [],
    };
  }

  // Validate via core (ERR-001, ERR-005)
  const validationResult: PdConfigValidationResult = validatePdConfig(parsed);

  if (!validationResult.ok) {
    const defaults = computeEffectivePdConfig(null);
    return {
      ok: false,
      source: 'malformed',
      configPath,
      errors: validationResult.errors.map(e => ({
        path: e.path,
        reason: e.reason,
        nextAction: e.nextAction,
      })),
      defaults,
      warnings: [],
    };
  }

  // Compute effective config
  const effective = computeEffectivePdConfig(validationResult.value);
  return {
    ok: true,
    effective,
    source: 'user_config',
    configPath,
    warnings: [...effective.warnings, ...validationResult.warnings],
  };
}

// ── Feature Flags from Config ────────────────────────────────────────────────

/**
 * Compute feature flags from the loaded PD config (PRI-460).
 * Works with both ok and error results (uses defaults for errors).
 * Replaces the legacy `loadWorkspaceFeatureFlags` + `buildFeedbackChannelFlags` path.
 */
export function computeFlagsFromLoadResult(result: ConfigLoadResult): FeatureFlagsResult {
  const effective = result.ok ? result.effective : result.defaults;
  return computeFeatureFlagsFromConfig(effective);
}

// ── Get Redacted Summary ─────────────────────────────────────────────────────

export function getConfigSummary(workspaceDir: string): {
  summary: RedactedPdConfigSummary;
  errors?: { path: string; reason: string; nextAction: string }[];
} {
  const result = loadPdConfig(workspaceDir);
  const effective = result.ok ? result.effective : result.defaults;
  const summary = redactPdConfig(effective);

  if (!result.ok) {
    return { summary, errors: result.errors };
  }
  return { summary };
}

// ── Get Catalog ──────────────────────────────────────────────────────────────

export function getConfigCatalog(workspaceDir: string): {
  profiles: RedactedPdConfigSummary['runtimeProfiles'];
  errors?: { path: string; reason: string; nextAction: string }[];
} {
  const result = loadPdConfig(workspaceDir);
  if (!result.ok) {
    // Surface malformed config errors instead of silently using defaults
    return {
      profiles: [],
      errors: result.errors,
    };
  }
  const summary = redactPdConfig(result.effective);
  return { profiles: summary.runtimeProfiles };
}

// ── Update Agent Binding ─────────────────────────────────────────────────────

export function updateAgentBinding(
  workspaceDir: string,
  agentName: string,
  payload: unknown,
): AgentBindingUpdateResult {
  // 1. Validate agent name
  if (!isValidAgentName(agentName)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Unknown agent name '${agentName}'. Valid agents: ${INTERNAL_AGENT_NAMES.join(', ')}`,
    };
  }

  // 2. Validate payload
  const payloadResult = validateBindingPayload(payload);
  if (!payloadResult.ok) {
    return { ok: false, statusCode: 400, error: payloadResult.error, message: payloadResult.message };
  }
  const { runtimeProfile, enabled } = payloadResult.value;

  // 3. Load existing config
  const loadResult = loadPdConfig(workspaceDir);

  // 4. If malformed, refuse to write (AC: malformed existing config 拒绝写入)
  if (!loadResult.ok) {
    return {
      ok: false,
      statusCode: 409,
      error: 'conflict',
      message: `Cannot update agent binding: existing .pd/config.yaml is malformed. Fix config errors first. Errors: ${loadResult.errors.map(e => e.reason).join('; ')}`,
    };
  }

  const { effective } = loadResult;

  // 5. Validate runtime profile reference exists
  if (!Object.hasOwn(effective.config.runtimeProfiles, runtimeProfile)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Runtime profile '${runtimeProfile}' does not exist. Available profiles: ${Object.keys(effective.config.runtimeProfiles).join(', ')}`,
    };
  }

  // 6. Build updated config — read original file to preserve unknown root entries
  const configPath = getPdConfigPath(workspaceDir);
  let rawConfig: Record<string, unknown>;
  if (fs.existsSync(configPath)) {
    const rawContent = fs.readFileSync(configPath, 'utf8');
    const rawParsed = yaml.load(rawContent, { schema: yaml.JSON_SCHEMA });
    if (isRecord(rawParsed)) {
      rawConfig = { ...rawParsed };
    } else {
      rawConfig = {};
    }
  } else {
    rawConfig = {};
  }

  // PRI-638 (reviewer P1 #2): rebuild only what the Owner explicitly changed.
  // Untouched agents keep their RAW binding from the config file verbatim.
  // Defaults / inheritance resolution / compatibility transforms (e.g. the
  // legacy split=false shim folding effective diagnostician to false) belong
  // to the resolver — materializing them back into config would turn the
  // documented read-time cutover into an implicit persistent migration.
  const rawInternalAgents = isRecord(rawConfig.internalAgents) ? rawConfig.internalAgents : {};
  const rawAgents = isRecord(rawInternalAgents.agents) ? rawInternalAgents.agents : {};

  // Update only the agent binding section
  const agentsMap: Record<string, AgentBindingEntry> = {};
  for (const name of INTERNAL_AGENT_NAMES) {
    if (name === agentName) {
      agentsMap[name] = { enabled, runtimeProfile };
      continue;
    }
    const rawEntry = rawAgents[name];
    if (isRecord(rawEntry) && typeof rawEntry.enabled === 'boolean') {
      agentsMap[name] = {
        enabled: rawEntry.enabled,
        ...(typeof rawEntry.runtimeProfile === 'string' ? { runtimeProfile: rawEntry.runtimeProfile } : {}),
      };
    }
    // Agent absent from raw config → keep it absent (defaults belong to the
    // resolver, never snapshot into config).
  }

  // Merge: start from raw config, overlay known sections, update internalAgents.agents.
  // PRI-637: preserve the file's own `features:` section instead of re-writing
  // the merged effective map. Defaults belong in the registry, not in config —
  // snapshotting `effective.config.features` here would materialize every
  // missing default flag into an immortal override on any agent-binding change.
  // PRI-645: the only reachable fallback is "config file absent" (a malformed
  // features section was already rejected by loadPdConfig above) — an empty
  // map keeps the newly created config sparse; the resolver fills defaults.
  const updatedConfig: Record<string, unknown> = {
    ...rawConfig,
    version: effective.config.version,
    features: isRecord(rawConfig.features) ? rawConfig.features : {},
    runtimeProfiles: { ...effective.config.runtimeProfiles },
    internalAgents: {
      ...rawInternalAgents,
      defaultRuntime: effective.config.internalAgents.defaultRuntime,
      agents: agentsMap,
    },
    ui: { ...effective.config.ui },
  };

  // 7. Validate the updated config before writing
  const validation = validatePdConfig(updatedConfig);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Updated config would be invalid: ${validation.errors.map(e => e.reason).join('; ')}`,
    };
  }

  // 8. Write to disk (atomic: write to tmp, then rename)
  writeConfigAtomic(configPath, updatedConfig);

  return {
    ok: true,
    agent: agentName,
    runtimeProfile,
    enabled,
  };
}

// ── Update Default Runtime ───────────────────────────────────────────────────

export interface DefaultRuntimeUpdateResultOk {
  ok: true;
  defaultRuntime: string;
}

export interface DefaultRuntimeUpdateResultErr {
  ok: false;
  statusCode: number;
  error: string;
  message: string;
}

export type DefaultRuntimeUpdateResult = DefaultRuntimeUpdateResultOk | DefaultRuntimeUpdateResultErr;

export function updateDefaultRuntime(
  workspaceDir: string,
  payload: unknown,
): DefaultRuntimeUpdateResult {
  // 1. Validate payload
  if (!isRecord(payload)) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'Payload must be a JSON object with a defaultRuntime field' };
  }

  const defaultRuntimeRaw = Object.hasOwn(payload, 'defaultRuntime') ? payload.defaultRuntime : undefined;
  if (defaultRuntimeRaw === undefined) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'Missing required field: defaultRuntime' };
  }
  if (typeof defaultRuntimeRaw !== 'string' || defaultRuntimeRaw.length === 0) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'defaultRuntime must be a non-empty string' };
  }

  // ANY-segment secret key detection (ERR-045)
  const secretPath = hasSecretLikeKeyDeep(payload);
  if (secretPath) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: `Payload contains secret-like field '${secretPath}'. Remove secret fields from the request.` };
  }

  // 2. Load existing config
  const loadResult = loadPdConfig(workspaceDir);

  // 3. If malformed, refuse to write
  if (!loadResult.ok) {
    return {
      ok: false,
      statusCode: 409,
      error: 'conflict',
      message: `Cannot update default runtime: existing .pd/config.yaml is malformed. Fix config errors first. Errors: ${loadResult.errors.map(e => e.reason).join('; ')}`,
    };
  }

  const { effective } = loadResult;

  // 4. Validate runtime profile reference exists
  if (!Object.hasOwn(effective.config.runtimeProfiles, defaultRuntimeRaw)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Runtime profile '${defaultRuntimeRaw}' does not exist. Available profiles: ${Object.keys(effective.config.runtimeProfiles).join(', ')}`,
    };
  }

  // 5. Build updated config — read original file to preserve unknown root entries
  //    and preserve agent inheritance (agents without explicit runtimeProfile
  //    should NOT get one written back — they inherit defaultRuntime)
  const configPath = getPdConfigPath(workspaceDir);
  let rawConfig: Record<string, unknown>;
  let rawAgentsMap: Record<string, unknown> | undefined;
  if (fs.existsSync(configPath)) {
    const rawContent = fs.readFileSync(configPath, 'utf8');
    const rawParsed = yaml.load(rawContent, { schema: yaml.JSON_SCHEMA });
    if (isRecord(rawParsed)) {
      rawConfig = { ...rawParsed };
      // Extract the raw agents map from the file to preserve inheritance
      const rawInternalAgents = rawParsed.internalAgents;
      if (isRecord(rawInternalAgents) && Object.hasOwn(rawInternalAgents, 'agents')) {
        const rawAgents = rawInternalAgents.agents;
        if (isRecord(rawAgents)) {
          rawAgentsMap = rawAgents;
        }
      }
    } else {
      rawConfig = {};
    }
  } else {
    rawConfig = {};
  }

  // Build agents map preserving ONLY explicit overrides from the original file.
  // Agents that omit runtimeProfile in the file should continue to inherit
  // defaultRuntime — we must NOT write back the effective (resolved) value.
  // Only write agents that already exist in the file — do not add new ones.
  const agentsMap: Record<string, AgentBindingEntry> = {};
  if (rawAgentsMap) {
    for (const name of Object.keys(rawAgentsMap)) {
      const rawEntry = rawAgentsMap[name];
      if (!isRecord(rawEntry)) continue;

      // Preserve enabled if present, default to true
      const enabledRaw = Object.hasOwn(rawEntry, 'enabled') ? rawEntry.enabled : undefined;
      const enabled = typeof enabledRaw === 'boolean' ? enabledRaw : true;

      // Only include runtimeProfile if the original file had an explicit one
      const hasExplicitProfile = Object.hasOwn(rawEntry, 'runtimeProfile')
        && typeof rawEntry.runtimeProfile === 'string'
        && (rawEntry.runtimeProfile).length > 0;

      agentsMap[name] = {
        enabled,
        ...(hasExplicitProfile ? { runtimeProfile: rawEntry.runtimeProfile as string } : {}),
      };
    }
  } else {
    // No agents in file — write nothing (all agents inherit default)
  }

  // Merge: update only defaultRuntime, preserve agent overrides.
  // PRI-637: preserve the file's own `features:` section (same rationale as
  // updateAgentBinding — never re-snapshot merged defaults into config).
  // PRI-645: config-absent fallback writes an empty map, not a default
  // snapshot — the resolver owns defaults.
  const updatedConfig: Record<string, unknown> = {
    ...rawConfig,
    version: effective.config.version,
    features: isRecord(rawConfig.features) ? rawConfig.features : {},
    runtimeProfiles: { ...effective.config.runtimeProfiles },
    internalAgents: {
      ...(isRecord(rawConfig.internalAgents) ? rawConfig.internalAgents : {}),
      defaultRuntime: defaultRuntimeRaw,
      ...(effective.config.internalAgents.fallbackRuntimeProfiles !== undefined &&
        effective.config.internalAgents.fallbackRuntimeProfiles.includes(defaultRuntimeRaw)
        ? { fallbackRuntimeProfiles: effective.config.internalAgents.fallbackRuntimeProfiles.filter(id => id !== defaultRuntimeRaw) }
        : {}),
      agents: agentsMap,
    },
    ui: { ...effective.config.ui },
  };

  // 6. Validate the updated config before writing
  const validation = validatePdConfig(updatedConfig);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Updated config would be invalid: ${validation.errors.map(e => e.reason).join('; ')}`,
    };
  }

  // 7. Write to disk (atomic)
  writeConfigAtomic(configPath, updatedConfig);

  return {
    ok: true,
    defaultRuntime: defaultRuntimeRaw,
  };
}

// ── Workspace RulePolicy strictness (PRI-1338) ─────────────────────────────

export type WorkspaceStrictnessWriteLevel = 'loose' | 'medium' | 'strict';

export interface WorkspaceStrictnessUpdateResultOk {
  ok: true;
  strictness: WorkspaceStrictnessWriteLevel;
}

export interface WorkspaceStrictnessUpdateResultErr {
  ok: false;
  error: string;
  statusCode: number;
  message: string;
  nextAction: string;
}

export type WorkspaceStrictnessUpdateResult = WorkspaceStrictnessUpdateResultOk | WorkspaceStrictnessUpdateResultErr;

/**
 * Update the existing `workspace.strictness` key through the canonical config
 * store path: validate the current config, preserve unrelated raw sections,
 * revalidate the complete document, then write atomically.
 */
export function updateWorkspaceStrictness(
  workspaceDir: string,
  value: unknown,
): WorkspaceStrictnessUpdateResult {
  if (value !== 'loose' && value !== 'medium' && value !== 'strict') {
    return {
      ok: false,
      error: 'strictness_invalid',
      statusCode: 400,
      message: `workspace.strictness must be one of loose|medium|strict, got ${String(value)}`,
      nextAction: 'Choose loose, medium or strict.',
    };
  }

  const loadResult = loadPdConfig(workspaceDir);
  if (!loadResult.ok) {
    return {
      ok: false,
      error: 'config_malformed',
      statusCode: 409,
      message: `Cannot update workspace.strictness because existing .pd/config.yaml is malformed: ${loadResult.errors.map(e => e.reason).join('; ')}`,
      nextAction: 'Fix .pd/config.yaml manually before changing strictness.',
    };
  }

  const configPath = getPdConfigPath(workspaceDir);
  let rawConfig: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    let rawParsed: unknown;
    try {
      rawParsed = yaml.load(fs.readFileSync(configPath, 'utf8'), { schema: yaml.JSON_SCHEMA });
    } catch (err) {
      const message = errorMessage(err);
      return {
        ok: false,
        error: 'config_read_failed',
        statusCode: 500,
        message: `Failed to read .pd/config.yaml for strictness update: ${message}`,
        nextAction: 'Check file permissions and YAML syntax, then retry.',
      };
    }
    if (!isRecord(rawParsed)) {
      return {
        ok: false,
        error: 'config_malformed',
        statusCode: 409,
        message: 'Cannot update workspace.strictness because .pd/config.yaml is not a YAML object',
        nextAction: 'Fix .pd/config.yaml manually before changing strictness.',
      };
    }
    rawConfig = { ...rawParsed };
  }

  const workspace = isRecord(rawConfig.workspace) ? { ...rawConfig.workspace } : {};
  workspace.strictness = value;
  rawConfig.workspace = workspace;

  const validation = validatePdConfig(rawConfig);
  if (!validation.ok) {
    return {
      ok: false,
      error: 'validation_error',
      statusCode: 400,
      message: `Updated config would be invalid: ${validation.errors.map(e => e.reason).join('; ')}`,
      nextAction: 'Fix the reported .pd/config.yaml validation errors before retrying.',
    };
  }

  try {
    writeConfigAtomic(configPath, rawConfig);
  } catch (err) {
    const message = errorMessage(err);
    return {
      ok: false,
      error: 'strictness_write_failed',
      statusCode: 500,
      message: `Failed to write .pd/config.yaml: ${message}`,
      nextAction: 'Inspect .pd/config.yaml permissions and integrity before retrying.',
    };
  }

  return { ok: true, strictness: value };
}

// ── Principles Output Language (PRI-332 P1-1) ─────────────────────────────

// PRI-611: the output-language contract derives from the canonical core
// authority (runtime/language-directive.ts). Do NOT re-declare the value
// list or default here — a drift guard test fails on local re-declaration.
import { VALID_OUTPUT_LANGUAGES, DEFAULT_OUTPUT_LANGUAGE } from '@principles/core/runtime';
import type { OutputLanguage } from '@principles/core/runtime';

function isValidOutputLanguage(value: unknown): value is OutputLanguage {
  return typeof value === 'string' && (VALID_OUTPUT_LANGUAGES as readonly string[]).includes(value);
}

export interface OutputLanguageResultOk {
  ok: true;
  outputLanguage: OutputLanguage;
  source: 'user_config' | 'default';
}

export interface OutputLanguageResultErr {
  ok: false;
  error: string;
  statusCode: number;
  message: string;
  nextAction: string;
}

export type OutputLanguageResult = OutputLanguageResultOk | OutputLanguageResultErr;

/**
 * Read principles.outputLanguage from config.yaml.
 * Returns default ('zh-CN') when not set.
 * Fail loud if set to an invalid value (ERR-009).
 */
export function getPrinciplesOutputLanguage(workspaceDir: string): OutputLanguageResult {
  const configPath = getPdConfigPath(workspaceDir);

  if (!fs.existsSync(configPath)) {
    return { ok: true, outputLanguage: DEFAULT_OUTPUT_LANGUAGE, source: 'default' };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    const message = errorMessage(err);
    return { ok: false, error: 'read_error', statusCode: 500, message: `Failed to read config: ${message}`, nextAction: 'Check file permissions for .pd/config.yaml' };
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    const message = errorMessage(err);
    return { ok: false, error: 'yaml_error', statusCode: 500, message: `YAML parse error: ${message}`, nextAction: 'Fix YAML syntax in .pd/config.yaml' };
  }

  if (!isRecord(parsed)) {
    return { ok: true, outputLanguage: DEFAULT_OUTPUT_LANGUAGE, source: 'default' };
  }

  // Extract principles section — unknown-first, no `as` bypass (ERR-001)
  const principlesRaw = Object.hasOwn(parsed, 'principles') ? parsed.principles : undefined;
  if (principlesRaw === undefined) {
    return { ok: true, outputLanguage: DEFAULT_OUTPUT_LANGUAGE, source: 'default' };
  }

  if (!isRecord(principlesRaw)) {
    return {
      ok: false,
      error: 'invalid_config',
      statusCode: 500,
      message: 'principles section must be a mapping',
      nextAction: 'Fix principles section in .pd/config.yaml to be a YAML mapping',
    };
  }

  const outputLangRaw = Object.hasOwn(principlesRaw, 'outputLanguage') ? principlesRaw.outputLanguage : undefined;
  if (outputLangRaw === undefined) {
    return { ok: true, outputLanguage: DEFAULT_OUTPUT_LANGUAGE, source: 'default' };
  }

  if (!isValidOutputLanguage(outputLangRaw)) {
    return {
      ok: false,
      error: 'invalid_output_language',
      statusCode: 500,
      message: `principles.outputLanguage must be one of: ${VALID_OUTPUT_LANGUAGES.join(', ')}. Got: ${String(outputLangRaw)}`,
      nextAction: `Set principles.outputLanguage to one of: ${VALID_OUTPUT_LANGUAGES.join(', ')}`,
    };
  }

  return { ok: true, outputLanguage: outputLangRaw, source: 'user_config' };
}

// ── Feedback Maintainer Email ───────────────────────────────────────────────

/**
 * Default maintainer email placeholder when .pd/config.yaml does not set
 * feedback.maintainer_email. Callers MUST surface a clear warning when this
 * default is used instead of silently emitting a mailto link — a real-looking
 * default would leak a placeholder into feedback reports.
 */
const DEFAULT_FEEDBACK_MAINTAINER_EMAIL = 'maintainer@example.com';

/**
 * Read `feedback.maintainer_email` from .pd/config.yaml.
 * Returns the default when the field is absent, empty, or the config is
 * missing/malformed. Treats parsed YAML as unknown (ERR-001/005): no `as`
 * bypasses; uses Object.hasOwn for untrusted key checks (ERR-013).
 */
export function getFeedbackMaintainerEmail(workspaceDir: string): string {
  const configPath = getPdConfigPath(workspaceDir);

  if (!fs.existsSync(configPath)) {
    return DEFAULT_FEEDBACK_MAINTAINER_EMAIL;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    return DEFAULT_FEEDBACK_MAINTAINER_EMAIL;
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  } catch {
    return DEFAULT_FEEDBACK_MAINTAINER_EMAIL;
  }

  if (!isRecord(parsed)) {
    return DEFAULT_FEEDBACK_MAINTAINER_EMAIL;
  }

  // Extract feedback section — unknown-first, no `as` bypass (ERR-001)
  const feedbackRaw = Object.hasOwn(parsed, 'feedback') ? parsed.feedback : undefined;
  if (feedbackRaw === undefined) {
    return DEFAULT_FEEDBACK_MAINTAINER_EMAIL;
  }

  if (!isRecord(feedbackRaw)) {
    return DEFAULT_FEEDBACK_MAINTAINER_EMAIL;
  }

  const emailRaw = Object.hasOwn(feedbackRaw, 'maintainer_email') ? feedbackRaw.maintainer_email : undefined;
  if (typeof emailRaw !== 'string' || emailRaw.length === 0) {
    return DEFAULT_FEEDBACK_MAINTAINER_EMAIL;
  }

  return emailRaw;
}

// ── Feedback Channel Config (feedback-submit, PRI-543) ──────────────────────

/**
 * Channel-side parameters for the feedback submit ladder (§4 / §10 of
 * docs/archive/superpowers/specs/2026-08-17-feedback-last-mile-submit-design.md).
 *
 * All values are optional-from-config: an empty string means "key not set or
 * not a string" → the corresponding channel reports unavailable. Presence of
 * `ingest_url` enables the primary channel; presence of `github_repo` enables
 * the gh CLI channel.
 *
 * Reads parse YAML as unknown (ERR-001/005: no `as` bypasses) and uses
 * Object.hasOwn for untrusted key checks (ERR-013). Mirrors the
 * `getFeedbackMaintainerEmail` pattern.
 */
export type FeedbackChannelConfig = {
  ingestUrl: string;
  ingestToken: string;
  githubRepo: string;
  githubProxy: string;
};

const EMPTY_FEEDBACK_CHANNEL: FeedbackChannelConfig = {
  ingestUrl: '',
  ingestToken: '',
  githubRepo: '',
  githubProxy: '',
};

/** Read a known string key from an already-validated record, or '' when absent/non-string. */
function readConfigString(record: Record<string, unknown>, key: string): string {
  if (!Object.hasOwn(record, key)) return '';
  const v = record[key];
  return typeof v === 'string' ? v : '';
}

/**
 * Read `feedback.ingest_url` / `ingest_token` / `github_repo` / `github_proxy`
 * from `.pd/config.yaml`. Missing/malformed config falls back to all-empty.
 *
 * NOTE: `ingest_token` is returned here but MUST NOT be serialised to any
 * client-facing payload (channels endpoint omits it; only the server submit
 * path uses it). It ships in the release and is an anti-abuse boundary, not a
 * security boundary (spec §9.2).
 */
export function getFeedbackChannelConfig(workspaceDir: string): FeedbackChannelConfig {
  const configPath = getPdConfigPath(workspaceDir);

  if (!fs.existsSync(configPath)) {
    return { ...EMPTY_FEEDBACK_CHANNEL };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    return { ...EMPTY_FEEDBACK_CHANNEL };
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  } catch {
    return { ...EMPTY_FEEDBACK_CHANNEL };
  }

  if (!isRecord(parsed)) {
    return { ...EMPTY_FEEDBACK_CHANNEL };
  }

  const feedbackRaw = Object.hasOwn(parsed, 'feedback') ? parsed.feedback : undefined;
  if (feedbackRaw === undefined || !isRecord(feedbackRaw)) {
    return { ...EMPTY_FEEDBACK_CHANNEL };
  }

  return {
    ingestUrl: readConfigString(feedbackRaw, 'ingest_url'),
    ingestToken: readConfigString(feedbackRaw, 'ingest_token'),
    githubRepo: readConfigString(feedbackRaw, 'github_repo'),
    githubProxy: readConfigString(feedbackRaw, 'github_proxy'),
  };
}

/**
 * Update principles.outputLanguage in config.yaml.
 * Safe partial write: preserves unknown sections, validates before write.
 */
export function updatePrinciplesOutputLanguage(
  workspaceDir: string,
  payload: unknown,
): OutputLanguageResult {
  // 1. Validate payload
  if (!isRecord(payload)) {
    return { ok: false, error: 'bad_request', statusCode: 400, message: 'Payload must be a JSON object with an outputLanguage field', nextAction: 'Send { outputLanguage: "zh-CN" } or { outputLanguage: "en" }' };
  }

  const outputLangRaw = Object.hasOwn(payload, 'outputLanguage') ? payload.outputLanguage : undefined;
  if (outputLangRaw === undefined) {
    return { ok: false, error: 'bad_request', statusCode: 400, message: 'Missing required field: outputLanguage', nextAction: `Send { outputLanguage: "${DEFAULT_OUTPUT_LANGUAGE}" }` };
  }
  if (!isValidOutputLanguage(outputLangRaw)) {
    return {
      ok: false,
      error: 'bad_request',
      statusCode: 400,
      message: `outputLanguage must be one of: ${VALID_OUTPUT_LANGUAGES.join(', ')}. Got: ${String(outputLangRaw)}`,
      nextAction: `Set outputLanguage to one of: ${VALID_OUTPUT_LANGUAGES.join(', ')}`,
    };
  }

  // 2. Read raw config to preserve unknown sections
  const configPath = getPdConfigPath(workspaceDir);
  let rawConfig: Record<string, unknown>;
  if (fs.existsSync(configPath)) {
    let rawContent: string;
    try {
      rawContent = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      const message = errorMessage(err);
      return { ok: false, error: 'read_error', statusCode: 500, message: `Failed to read config for update: ${message}`, nextAction: 'Check file permissions for .pd/config.yaml' };
    }
    let rawParsed: unknown;
    try {
      rawParsed = yaml.load(rawContent, { schema: yaml.JSON_SCHEMA });
    } catch (err) {
      const message = errorMessage(err);
      return { ok: false, error: 'yaml_error', statusCode: 500, message: `YAML parse error during update: ${message}`, nextAction: 'Fix YAML syntax in .pd/config.yaml' };
    }
    if (isRecord(rawParsed)) {
      rawConfig = { ...rawParsed };
    } else {
      rawConfig = {};
    }
  } else {
    rawConfig = {};
  }

  // 3. Update principles.outputLanguage
  const existingPrinciples = isRecord(rawConfig.principles) ? { ...rawConfig.principles } : {};
  existingPrinciples.outputLanguage = outputLangRaw;
  rawConfig.principles = existingPrinciples;

  // 4. Validate via core (principles is an unknown section — safe to pass through)
  const validation = validatePdConfig(rawConfig);
  if (!validation.ok) {
    return {
      ok: false,
      error: 'validation_error',
      statusCode: 500,
      message: `Updated config would be invalid: ${validation.errors.map(e => e.reason).join('; ')}`,
      nextAction: 'Fix config validation errors before retrying',
    };
  }

  // 5. Atomic write
  try {
    writeConfigAtomic(configPath, rawConfig);
  } catch (err) {
    const message = errorMessage(err);
    return { ok: false, error: 'write_error', statusCode: 500, message: `Failed to write config: ${message}`, nextAction: 'Check disk space and file permissions for .pd/config.yaml' };
  }

  return { ok: true, outputLanguage: outputLangRaw, source: 'user_config' };
}

// ── Update Feature Flag (spec 2026-06-27 §13.4) ────────────────────────────

/**
 * Whitelist of registered feature flag names. A PATCH request may only
 * toggle flags that already exist in the registry. Built from the default
 * effective config's computed flags — this is the authoritative source of
 * registered flag IDs (avoids ambiguity between the array and Record
 * forms of DEFAULT_FEATURE_FLAGS in the core barrel).
 */
const _DEFAULT_FLAGS_RESULT = computeFeatureFlagsFromConfig(
  computeEffectivePdConfig(null),
);
const REGISTERED_FEATURE_FLAG_NAMES: ReadonlySet<string> = new Set(
  Object.keys(_DEFAULT_FLAGS_RESULT.flags),
);
/** Map of flag ID → category, for preserving category when writing. */
const DEFAULT_FLAG_CATEGORY: ReadonlyMap<string, string> = new Map(
  Object.entries(_DEFAULT_FLAGS_RESULT.flags).map(([id, flag]) => [id, flag.category]),
);

// ── Adaptive Activation (Codex desktop, append-only v1) ──────────────────────

/** Hosts that can run Adaptive scoring from this workspace's config. */
const ADAPTIVE_ACTIVATION_FLAG_NAMES: ReadonlySet<string> = new Set([
  'host.codex.adaptive_activation',
  'host.openclaw.adaptive_activation',
  'host.workbuddy.adaptive_activation',
]);

/**
 * Console-selectable Adaptive hosts (PRI-1127). The SAME append-only entry now
 * serves WorkBuddy: a write touches ONLY the selected host's EXISTING flag.
 * `codex` remains the default so the original card, its API contract and the
 * parallel PRI-1196 Codex work stay untouched.
 */
export type AdaptiveActivationHost = 'codex' | 'workbuddy' | 'openclaw';

export const ADAPTIVE_ACTIVATION_HOST_FLAGS: Readonly<Record<AdaptiveActivationHost, AdaptiveActivationFlag>> = {
  codex: 'host.codex.adaptive_activation',
  workbuddy: 'host.workbuddy.adaptive_activation',
  openclaw: 'host.openclaw.adaptive_activation',
};

export function isAdaptiveActivationHost(value: unknown): value is AdaptiveActivationHost {
  return value === 'codex' || value === 'workbuddy' || value === 'openclaw';
}

/**
 * The ONE team-confirmed Decisions combination the Console offers on first
 * setup. The endpoint/model/provider/credential-variable are frozen: the entry
 * does not accept arbitrary addresses or arbitrary environment variable names.
 */
export const ADAPTIVE_ACTIVATION_SERVICE_PRESET = {
  id: 'decisions-openrouter-respan',
  label: 'Decisions (OpenRouter / Respan)',
  endpoint: 'https://openrouter.ai/api/v1/systemone',
  model: 'respan/span-01-lite:free',
  provider: 'Respan',
  apiKeyEnv: 'OPENROUTER_API_KEY',
  /** Frozen EXACT response-model allowlist from the accepted real runs. */
  responseModels: ['respan/span-01-lite:free', 'respan/span-01-lite-20260925'],
} as const;

export type AdaptiveServicePresetId = typeof ADAPTIVE_ACTIVATION_SERVICE_PRESET.id;

const ADAPTIVE_ACTIVATION_UPDATE_KEYS: ReadonlySet<string> = new Set(['enabled', 'service', 'host', 'timing', 'catalogProvider', 'model', 'sendPrincipleContext', 'sharedModelId', 'contextServiceId']);

export interface AdaptiveActivationUpdateResultOk {
  ok: true;
  /** The ONE host whose existing switch was written. */
  host: AdaptiveActivationHost;
  enabled: boolean;
  serviceConfigured: boolean;
}

export interface AdaptiveActivationUpdateResultErr extends ConfigUpdateFailure {
  ok: false;
}

export type AdaptiveActivationUpdateResult =
  | AdaptiveActivationUpdateResultOk
  | AdaptiveActivationUpdateResultErr;

function isConfiguredSection(
  section:
    | { endpoint?: string; model?: string; apiKeyEnv?: string; catalogProvider?: string }
    | undefined,
): boolean {
  if (section === undefined) return false;
  if (typeof section.model !== 'string' || section.model.length === 0) return false;
  // Catalog mode: catalogProvider + model must hit the pi-ai classifier catalog
  // (matching AdaptiveActivationConsoleModel's serviceConfigured bar) and resolve
  // a credential env either explicitly or via the catalog default.
  if (typeof section.catalogProvider === 'string' && section.catalogProvider.trim() !== '') {
    const catalogProvider = section.catalogProvider.trim();
    if (pdProviderCatalog.findClassifier(catalogProvider, section.model) === undefined) {
      return false;
    }
    const apiKeyEnv =
      typeof section.apiKeyEnv === 'string' && section.apiKeyEnv.trim() !== ''
        ? section.apiKeyEnv
        : pdProviderCatalog.classifierDefaultApiKeyEnv(catalogProvider);
    return typeof apiKeyEnv === 'string' && apiKeyEnv.length > 0;
  }
  // Legacy mode: the historical endpoint/model/apiKeyEnv triple.
  return typeof section.endpoint === 'string' && section.endpoint.length > 0
    && typeof section.apiKeyEnv === 'string' && section.apiKeyEnv.length > 0;
}

/**
 * Read + structurally validate the raw config for a partial write, creating an
 * EMPTY `features:` map only when the key is absent (PRI-477). A `features:`
 * value that exists but is not a map is a user error and is never reset
 * (rc-9). Shared by the feature-flag write and the Adaptive Activation entry
 * so both have IDENTICAL malformed-config behaviour.
 */
function readRawConfigForUpdate(
  workspaceDir: string,
): RawConfigUpdateRead | { ok: false; failure: ConfigUpdateFailure } {
  const configPath = getPdConfigPath(workspaceDir);
  let rawConfig: Record<string, unknown>;
  if (fs.existsSync(configPath)) {
    let rawContent: string;
    try {
      rawContent = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      const message = errorMessage(err);
      return { ok: false, failure: { statusCode: 500, error: 'read_error', message: `Failed to read config for update: ${message}` } };
    }
    let rawParsed: unknown;
    try {
      rawParsed = yaml.load(rawContent, { schema: yaml.JSON_SCHEMA });
    } catch (err) {
      const message = errorMessage(err);
      return { ok: false, failure: { statusCode: 409, error: 'conflict', message: `Cannot update feature flag: existing .pd/config.yaml is malformed. YAML parse error: ${message}` } };
    }
    rawConfig = isRecord(rawParsed) ? { ...rawParsed } : {};
  } else {
    rawConfig = {};
  }

  let featuresSection: Record<string, unknown>;
  if (!Object.hasOwn(rawConfig, 'features')) {
    featuresSection = {};
    rawConfig.features = featuresSection;
  } else if (isRecord(rawConfig.features)) {
    featuresSection = rawConfig.features;
  } else {
    const gotType = rawConfig.features === null ? 'null' : typeof rawConfig.features;
    return {
      ok: false,
      failure: {
        statusCode: 409,
        error: 'conflict',
        message:
          `Cannot update feature flag: .pd/config.yaml has a 'features:' section that ` +
          `is not an object/map (got ${gotType}). Fix the config file so 'features:' ` +
          `is a map of flag objects before retrying, or remove the 'features:' key ` +
          `entirely so PD can seed registered-flag defaults.`,
        nextAction:
          "Open .pd/config.yaml and set 'features: {}' (or remove the 'features:' line).",
      },
    };
  }

  const existingConfigValidation = validatePdConfig(rawConfig);
  if (!existingConfigValidation.ok) {
    return {
      ok: false,
      failure: {
        statusCode: 409,
        error: 'conflict',
        message: `Cannot update feature flag: existing .pd/config.yaml is malformed. Fix config errors first. Errors: ${existingConfigValidation.errors.map(e => e.reason).join('; ')}`,
      },
    };
  }
  return { ok: true, configPath, rawConfig, featuresSection, config: existingConfigValidation.value };
}

/**
 * Write the workspace's Adaptive Activation settings.
 *
 * Supported payload (at least one of enabled/service required):
 *   { enabled?: boolean; service?: 'decisions-openrouter-respan';
 *     host?: 'codex' | 'workbuddy' }
 *
 * Guarantees:
 * - ZERO network: saving a configuration never sends a scoring request;
 * - append-only v1: a non-empty `replaceableActivationIds` refuses BOTH a
 *   service write and `enabled: true`, while `enabled: false` always works;
 * - the service section is workspace-scoped and shared with the other hosts,
 *   so it is not rewritten while ANOTHER host (relative to `host`) has
 *   Adaptive enabled;
 * - `host` selects ONE existing switch; enabling never touches a second one.
 *   Omitting it keeps the original Codex behaviour (PRI-1196 compatible).
 * - enable accepts a saved section or the runtime's existing local
 *   auto-discovery; timing and context writes keep their section requirements.
 */
function workbuddyIntegrationDisabled(): AdaptiveActivationUpdateResultErr {
  return {
    ok: false,
    statusCode: 409,
    error: 'adaptive_workbuddy_host_disabled',
    message: 'WorkBuddy integration is disabled for this workspace.',
    nextAction: 'Enable the WorkBuddy host integration before enabling Adaptive Activation.',
  };
}

export function updateAdaptiveActivationSettings(
  workspaceDir: string,
  payload: unknown,
): AdaptiveActivationUpdateResult {
  if (!isRecord(payload)) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'Body must be a JSON object with enabled, service and/or timing fields' };
  }
  for (const key of Object.keys(payload)) {
    if (!ADAPTIVE_ACTIVATION_UPDATE_KEYS.has(key)) {
      return { ok: false, statusCode: 400, error: 'unknown_field', message: `Unknown field '${key}'. Supported fields: enabled, service, host, timing` };
    }
  }
  const requestedHost = payload.host;
  if (requestedHost !== undefined && !isAdaptiveActivationHost(requestedHost)) {
    return { ok: false, statusCode: 400, error: 'unknown_host', message: `Unknown Adaptive host '${String(requestedHost)}'. Supported hosts: codex, workbuddy, openclaw` };
  }
  const host: AdaptiveActivationHost = isAdaptiveActivationHost(requestedHost) ? requestedHost : 'codex';
  const hostFlag = ADAPTIVE_ACTIVATION_HOST_FLAGS[host];
  const hasEnabled = Object.hasOwn(payload, 'enabled');
  const hasService = Object.hasOwn(payload, 'service');
  const hasCatalogProvider = Object.hasOwn(payload, 'catalogProvider');
  const hasModel = Object.hasOwn(payload, 'model');
  const hasCatalogService = hasCatalogProvider || hasModel;
  const hasTiming = Object.hasOwn(payload, 'timing');
  const hasSendPrincipleContext = Object.hasOwn(payload, 'sendPrincipleContext');
  if (hasTiming && host !== 'codex') {
    return {ok: false, statusCode: 400, error: 'adaptive_timing_unsupported_host', message: 'Selection timing is configurable only for Codex.'};
  }
  if (Object.hasOwn(payload, 'contextServiceId') && payload.sendPrincipleContext !== true) {
    return { ok: false, statusCode: 400, error: 'invalid_context_binding', message: 'A service binding applies only when enabling additional project context.' };
  }
  const hasShared = Object.hasOwn(payload, 'sharedModelId');
  if (hasShared) {
    if (typeof payload.sharedModelId !== 'string' || Object.keys(payload).some(k => k !== 'sharedModelId' && k !== 'host'))
      return { ok: false, statusCode: 400, error: 'invalid_shared_model', message: 'Choose one shared decision model separately from workspace settings.' };
    const loaded = loadPdConfig(workspaceDir);
    if (!loaded.ok) return { ok: false, statusCode: 409, error: 'invalid_workspace_config', message: 'Repair the workspace configuration before saving.' };
    const local = loaded.effective.config.adaptiveActivation;
    const id = payload.sharedModelId;
    let service: DecisionService | undefined;
    if (local && id === 'workspace:' + decisionServiceId(local)) service = decisionServiceOf(local);
    else if (id === ADAPTIVE_ACTIVATION_SERVICE_PRESET.id) {
      const { model, endpoint, apiKeyEnv, provider, responseModels } = ADAPTIVE_ACTIVATION_SERVICE_PRESET;
      service = { model, endpoint, apiKeyEnv, provider, responseModels: [...responseModels] };
    } else {
      const catalog = pdProviderCatalog.listClassifiers().find(c => 'catalog:' + c.provider + ':' + c.id === id);
      if (catalog) service = { catalogProvider: catalog.provider, model: catalog.id };
    }
    if (!service) return { ok: false, statusCode: 409, error: 'stale_shared_model', message: 'The displayed model changed or is unavailable. Refresh and choose again.' };
    try { saveSharedDecisionModel(service); }
    catch { return { ok: false, statusCode: 500, error: 'shared_model_not_saved', message: 'The shared decision model could not be saved.' }; }
    return { ok: true, host, enabled: loaded.effective.config.features[hostFlag]?.enabled === true, serviceConfigured: true };
  }
  if (!hasEnabled && !hasService && !hasCatalogService && !hasTiming && !hasSendPrincipleContext) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'Nothing to update: send enabled, service, catalogProvider+model, timing and/or sendPrincipleContext' };
  }
  if (hasEnabled && typeof payload.enabled !== 'boolean') {
    return { ok: false, statusCode: 400, error: 'bad_request', message: `enabled must be a boolean. Got: ${typeof payload.enabled}` };
  }
  if (hasSendPrincipleContext && typeof payload.sendPrincipleContext !== 'boolean') {
    return { ok: false, statusCode: 400, error: 'bad_request', message: `sendPrincipleContext must be a boolean. Got: ${typeof payload.sendPrincipleContext}` };
  }
  if (hasTiming && payload.timing !== 'sync' && payload.timing !== 'background') {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `timing must be 'sync' or 'background'. Got: ${String(payload.timing)}`,
      nextAction: "Send { timing: 'sync' } (decide before the first request) or { timing: 'background' } (send Native first, append later in the turn)",
    };
  }
  if (hasService && hasCatalogService) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: 'Send either service preset id OR catalogProvider + model, not both.',
    };
  }
  if (hasService && payload.service !== ADAPTIVE_ACTIVATION_SERVICE_PRESET.id) {
    return {
      ok: false,
      statusCode: 400,
      error: 'unknown_service',
      message: `Unknown service '${String(payload.service)}'. Supported preset: '${ADAPTIVE_ACTIVATION_SERVICE_PRESET.id}', or pass { catalogProvider, model }.`,
      nextAction: 'Send { service: "decisions-openrouter-respan" } or { catalogProvider, model }',
    };
  }
  let catalogProviderValue: string | undefined;
  let catalogModelValue: string | undefined;
  if (hasCatalogService) {
    if (typeof payload.catalogProvider !== 'string' || !payload.catalogProvider.trim()
      || typeof payload.model !== 'string' || !payload.model.trim()) {
      return {
        ok: false,
        statusCode: 400,
        error: 'bad_request',
        message: 'Both catalogProvider and model must be non-empty strings.',
      };
    }
    catalogProviderValue = payload.catalogProvider.trim();
    catalogModelValue = payload.model.trim();
    const hit = pdProviderCatalog.findClassifier(catalogProviderValue, catalogModelValue);
    if (!hit) {
      return {
        ok: false,
        statusCode: 400,
        error: 'unknown_service',
        message: `Classifier model '${catalogProviderValue}/${catalogModelValue}' is not in the supported catalog.`,
      };
    }
    catalogProviderValue = hit.provider;
    catalogModelValue = hit.id;
  }
  const hasAnyServiceWrite = hasService || hasCatalogService;
  const enableRequested = hasEnabled && payload.enabled === true;

  const rawRead = readRawConfigForUpdate(workspaceDir);
  if (!rawRead.ok) {
    return { ok: false, ...rawRead.failure };
  }
  const { configPath, rawConfig, featuresSection, config } = rawRead;

  if (host === 'workbuddy' && enableRequested && config.features['host.workbuddy']?.enabled !== true) {
    return workbuddyIntegrationDisabled();
  }

  const shared = readSharedDecisionModel();
  if (payload.sendPrincipleContext === true && shared.state !== 'unselected'
    && (shared.state !== 'selected' || payload.contextServiceId !== 'shared:' + decisionServiceId(shared.service))) {
    return { ok: false, statusCode: 409, error: 'stale_shared_model', message: 'The decision service changed. Refresh before allowing additional project context.' };
  }
  if (hasAnyServiceWrite && shared.state !== 'unselected')
    return { ok: false, statusCode: 409, error: 'shared_model_required', message: 'Change the shared decision model for all hosts in Settings.' };
  const currentSection = bindSharedDecisionModel(config, shared).adaptiveActivation;
  const replaceableIds = currentSection?.replaceableActivationIds ?? [];
  if (replaceableIds.length > 0 && (hasAnyServiceWrite || enableRequested)) {
    // Replacement mode is an existing Owner decision: preserve it untouched and
    // offer the disable path rather than silently changing its semantics.
    return {
      ok: false,
      statusCode: 409,
      error: 'append_only_conflict',
      message: `This workspace configures adaptiveActivation.replaceableActivationIds (${replaceableIds.join(', ')}), which runs REPLACEMENT mode. The Console entry ships append-only and will not ${hasAnyServiceWrite ? 'rewrite the shared service configuration' : 'enable this mode'}.`,
      nextAction: 'Keep the existing configuration unchanged (disable is still allowed), or remove adaptiveActivation.replaceableActivationIds in .pd/config.yaml to switch to append-only.',
    };
  }

  // "Other host" is relative to the SELECTED entry: a WorkBuddy save must not
  // be blocked by its own flag, but must still be blocked by Codex/OpenClaw.
  const otherHostAaEnabled = (['host.codex.adaptive_activation', 'host.openclaw.adaptive_activation', 'host.workbuddy.adaptive_activation'] as const)
    .filter((name) => name !== hostFlag && config.features[name]?.enabled === true);
  if (hasAnyServiceWrite && isConfiguredSection(currentSection) && otherHostAaEnabled.length > 0) {
    return {
      ok: false,
      statusCode: 409,
      error: 'shared_service_config_locked',
      message: `Another host in this workspace already has Adaptive enabled (${otherHostAaEnabled.join(', ')}). The Decisions service configuration is shared per workspace and cannot be rewritten from the ${host} entry.`,
      nextAction: 'Disable the other host Adaptive flag in .pd/config.yaml first, then save the service configuration here.',
    };
  }

  const effectiveSection = hasService
    ? {
        endpoint: ADAPTIVE_ACTIVATION_SERVICE_PRESET.endpoint,
        model: ADAPTIVE_ACTIVATION_SERVICE_PRESET.model,
        apiKeyEnv: ADAPTIVE_ACTIVATION_SERVICE_PRESET.apiKeyEnv,
      }
    : hasCatalogService && catalogProviderValue && catalogModelValue
      ? {
          catalogProvider: catalogProviderValue,
          model: catalogModelValue,
        }
      : currentSection;
  if (enableRequested && !isConfiguredSection(effectiveSection)) {
    // Re-enable a default-on workspace the same way its runtime discovered
    // the service before it was disabled. Probe only the selected host's
    // post-toggle configuration, never pin a service or send a request.
    const discovered = effectiveSection === undefined && !hasTiming && !hasSendPrincipleContext
      && resolveAdaptiveSelectionModel({
        ...config,
        features: { ...config.features, [hostFlag]: { category: 'quiet', enabled: true } },
      }, process.env, hostFlag).ok;
    if (!discovered) {
      return {
        ok: false,
        statusCode: 400,
        error: 'adaptive_activation_not_configured',
        message: 'Cannot enable Adaptive Activation: no complete adaptiveActivation section (endpoint, model, apiKeyEnv — or catalogProvider, model) is configured in this workspace.',
        nextAction: `Save the '${ADAPTIVE_ACTIVATION_SERVICE_PRESET.id}' service preset first, or add adaptiveActivation: {endpoint, model, apiKeyEnv} (or {catalogProvider, model}) to .pd/config.yaml.`,
      };
    }
  }
  // PRI-1196: selection timing belongs to the SAME section as the service.
  // Writing it without a usable service would create an invalid section, and
  // 'background' with a replacement configuration would contradict the
  // append-only guarantee of the async mode.
  if (hasTiming && !isConfiguredSection(effectiveSection)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'adaptive_activation_not_configured',
      message: 'Cannot save the selection timing: no complete adaptiveActivation section (endpoint, model, apiKeyEnv — or catalogProvider, model) is configured in this workspace.',
      nextAction: `Save the '${ADAPTIVE_ACTIVATION_SERVICE_PRESET.id}' service preset first, then choose the timing.`,
    };
  }
  if (hasTiming && payload.timing === 'background' && replaceableIds.length > 0) {
    return {
      ok: false,
      statusCode: 409,
      error: 'append_only_conflict',
      message: `Background timing is append-only and cannot be combined with adaptiveActivation.replaceableActivationIds (${replaceableIds.join(', ')}).`,
      nextAction: 'Remove adaptiveActivation.replaceableActivationIds in .pd/config.yaml to use background timing, or keep the synchronous timing.',
    };
  }

  // Merge — preserve unrelated sections and every other feature entry.
  const nextFeatures = { ...featuresSection };
  if (hasEnabled) {
    const existingEntry = Object.hasOwn(nextFeatures, hostFlag)
      ? nextFeatures[hostFlag]
      : undefined;
    const category = (isRecord(existingEntry) && Object.hasOwn(existingEntry, 'category') && typeof existingEntry.category === 'string')
      ? existingEntry.category
      : (DEFAULT_FLAG_CATEGORY.get(hostFlag) ?? 'quiet');
    nextFeatures[hostFlag] = { category, enabled: payload.enabled === true, source: 'owner' };
  }
  rawConfig.features = nextFeatures;
  if (hasService) {
    const existingSectionRaw = Object.hasOwn(rawConfig, 'adaptiveActivation') && isRecord(rawConfig.adaptiveActivation)
      ? rawConfig.adaptiveActivation
      : {};
    // The service preset writes the LEGACY triplet (endpoint + model +
    // apiKeyEnv). `catalogProvider` must not survive this write: endpoint +
    // catalogProvider is a hard validation conflict, which would strand
    // catalog-mode workspaces with a permanent 400 from the Console.
    const legacyBase = Object.fromEntries(
      Object.entries(existingSectionRaw).filter(([key]) => key !== 'catalogProvider'),
    );
    rawConfig.adaptiveActivation = {
      ...legacyBase,
      endpoint: ADAPTIVE_ACTIVATION_SERVICE_PRESET.endpoint,
      model: ADAPTIVE_ACTIVATION_SERVICE_PRESET.model,
      apiKeyEnv: ADAPTIVE_ACTIVATION_SERVICE_PRESET.apiKeyEnv,
      provider: ADAPTIVE_ACTIVATION_SERVICE_PRESET.provider,
      responseModels: [...ADAPTIVE_ACTIVATION_SERVICE_PRESET.responseModels],
    };
  }
  if (hasCatalogService && catalogProviderValue && catalogModelValue) {
    const existingSectionRaw = Object.hasOwn(rawConfig, 'adaptiveActivation') && isRecord(rawConfig.adaptiveActivation)
      ? rawConfig.adaptiveActivation
      : {};
    const catalogBase = Object.fromEntries(
      Object.entries(existingSectionRaw).filter(([key]) =>
        key !== 'endpoint' && key !== 'provider' && key !== 'responseModels' && key !== 'apiKeyEnv'),
    );
    rawConfig.adaptiveActivation = {
      ...catalogBase,
      catalogProvider: catalogProviderValue,
      model: catalogModelValue,
    };
  }
  if (hasTiming) {
    // Merge into whatever section the service write (if any) just produced.
    const existingSectionRaw = Object.hasOwn(rawConfig, 'adaptiveActivation') && isRecord(rawConfig.adaptiveActivation)
      ? rawConfig.adaptiveActivation
      : {};
    rawConfig.adaptiveActivation = { ...(config.adaptiveActivation || shared.state !== 'selected' ? existingSectionRaw : decisionServiceOf(shared.service)), timing: payload.timing };
  }
  if (hasSendPrincipleContext) {
    if (!isConfiguredSection(effectiveSection)) {
      return {
        ok: false,
        statusCode: 400,
        error: 'adaptive_activation_not_configured',
        message: 'Cannot save sendPrincipleContext: no complete adaptiveActivation section is configured in this workspace.',
        nextAction: `Save a Decisions service preset first, then toggle project context.`,
      };
    }
    const existingSectionRaw = Object.hasOwn(rawConfig, 'adaptiveActivation') && isRecord(rawConfig.adaptiveActivation)
      ? rawConfig.adaptiveActivation
      : {};
    rawConfig.adaptiveActivation = { ...(shared.state === 'selected' && (payload.sendPrincipleContext === true || !config.adaptiveActivation) ? currentSection : existingSectionRaw), sendPrincipleContext: payload.sendPrincipleContext === true };
  }

  const validation = validatePdConfig(rawConfig);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: 400,
      error: 'validation_error',
      message: `Updated config would be invalid: ${validation.errors.map(e => e.reason).join('; ')}`,
      nextAction: 'Fix config validation errors before retrying',
    };
  }

  try {
    writeConfigAtomic(configPath, rawConfig);
  } catch (err) {
    const message = errorMessage(err);
    return { ok: false, statusCode: 500, error: 'write_error', message: `Failed to write config: ${message}`, nextAction: 'Check disk space and file permissions for .pd/config.yaml' };
  }

  const confirmResult = loadPdConfig(workspaceDir);
  if (!confirmResult.ok) {
    return {
      ok: false,
      statusCode: 500,
      error: 'confirm_read_failed',
      message: 'Write succeeded but re-read failed: config is now malformed',
      nextAction: 'Inspect .pd/config.yaml manually for corruption',
    };
  }
  const confirmed = confirmResult.effective.config;
  return {
    ok: true,
    host,
    enabled: confirmed.features[hostFlag]?.enabled === true,
    serviceConfigured: isConfiguredSection(bindSharedDecisionModel(confirmed, shared).adaptiveActivation),
  };
}

export interface FeatureFlagUpdateResultOk {
  ok: true;
  feature: string;
  enabled: boolean;
}

export interface FeatureFlagUpdateResultErr {
  ok: false;
  statusCode: number;
  error: string;
  message: string;
  nextAction?: string;
}

export type FeatureFlagUpdateResult =
  | FeatureFlagUpdateResultOk
  | FeatureFlagUpdateResultErr;

/** Shared failure shape for config write operations (route layer maps statusCode). */
export interface ConfigUpdateFailure {
  statusCode: number;
  error: string;
  message: string;
  nextAction?: string;
}

interface RawConfigUpdateRead {
  ok: true;
  configPath: string;
  rawConfig: Record<string, unknown>;
  featuresSection: Record<string, unknown>;
  config: PdConfig;
}

/**
 * Update a feature flag's `enabled` field in .pd/config.yaml.
 *
 * Safe partial write: preserves unknown sections, validates before write.
 * Follows the load → validate → merge → atomic write pattern of
 * updateAgentBinding / updatePrinciplesOutputLanguage.
 *
 * Constraints (spec §13.4):
 * - featureName must be in the registered flag set (DEFAULT_FEATURE_FLAGS)
 * - Does NOT create a new `features:` section if absent (rejects)
 * - Atomic write + validates merged yaml can be re-parsed by loadPdConfig
 *
 * ERR entries (spec §13.9):
 * - ERR-001/ERR-005: enabled strictly typeof === 'boolean'; featureName
 *   strictly checked against whitelist
 * - ERR-009: unknown featureName → ok:false with reason
 * - ERR-013: Object.hasOwn for features section existence check
 * - ERR-015/018/019: load-validate-merge-write-reload, no stale cache
 */
export function updateFeatureFlag(
  workspaceDir: string,
  featureName: string,
  enabled: boolean,
): FeatureFlagUpdateResult {
  // 1. Validate featureName against the registered whitelist
  if (!REGISTERED_FEATURE_FLAG_NAMES.has(featureName)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'unknown_feature',
      message: `Unknown feature flag '${featureName}'. Registered flags: ${Array.from(REGISTERED_FEATURE_FLAG_NAMES).join(', ')}`,
      nextAction: `Use one of: ${Array.from(REGISTERED_FEATURE_FLAG_NAMES).join(', ')}`,
    };
  }

  // 2. Validate enabled is boolean (typeof check, no `as` — ERR-001)
  if (typeof enabled !== 'boolean') {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `enabled must be a boolean. Got: ${typeof enabled}`,
      nextAction: 'Send { enabled: true } or { enabled: false }',
    };
  }

  // 3–5. Read raw config, seed an empty `features:` map when absent, reject a
  //      malformed one, and validate the in-memory result. Shared with the
  //      Adaptive Activation write (identical malformed-config behaviour).
  const rawRead = readRawConfigForUpdate(workspaceDir);
  if (!rawRead.ok) {
    return { ok: false, ...rawRead.failure };
  }
  const { configPath, rawConfig, featuresSection } = rawRead;

  // 5b. Append-only v1 boundary: enabling an Adaptive host while the shared
  //     `replaceableActivationIds` opt-in is non-empty would run REPLACEMENT
  //     mode. The generic toggle must not be able to cross that boundary
  //     (the dedicated Adaptive entry refuses the same combination).
  if (enabled === true && ADAPTIVE_ACTIVATION_FLAG_NAMES.has(featureName)) {
    if (featureName === ADAPTIVE_ACTIVATION_HOST_FLAGS.workbuddy && rawRead.config.features['host.workbuddy']?.enabled !== true) {
      return workbuddyIntegrationDisabled();
    }
    const replaceableIds = rawRead.config.adaptiveActivation?.replaceableActivationIds ?? [];
    if (replaceableIds.length > 0) {
      return {
        ok: false,
        statusCode: 409,
        error: 'append_only_conflict',
        message: `Cannot enable '${featureName}': this workspace configures adaptiveActivation.replaceableActivationIds (${replaceableIds.join(', ')}), which runs REPLACEMENT mode.`,
        nextAction: 'Remove adaptiveActivation.replaceableActivationIds in .pd/config.yaml to use append-only, or leave the existing configuration unchanged.',
      };
    }
  }

  // 5c. SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §3.2 / M1: enabling WorkBuddy
  //     live keyword recognition while its host integration is off would be an
  //     inert write the runtime's one predicate refuses anyway — refuse it here
  //     with the reason (the Adaptive entry's precedent, its own error code).
  if (featureName === 'workbuddy_live_keyword_pain' && enabled === true
      && computeFeatureFlagsFromConfig(computeEffectivePdConfig(rawRead.config)).flags['host.workbuddy']?.enabled !== true) {
    return {
      ok: false,
      statusCode: 409,
      error: 'workbuddy_host_disabled',
      message: 'WorkBuddy integration is disabled for this workspace, so live keyword recognition cannot be turned on.',
      nextAction: 'Enable the WorkBuddy host integration (host.workbuddy) first, then turn on live keyword recognition.',
    };
  }

  // 6. Merge: update features[featureName].enabled, preserving other flags
  const existingFeatures = { ...featuresSection };
  const existingEntry = Object.hasOwn(existingFeatures, featureName)
    ? existingFeatures[featureName]
    : undefined;
  // Preserve existing category if present; otherwise use the registered default
  const category = (isRecord(existingEntry) && Object.hasOwn(existingEntry, 'category') && typeof existingEntry.category === 'string')
    ? existingEntry.category
    : (DEFAULT_FLAG_CATEGORY.get(featureName) ?? 'quiet');
  // PRI-637: the Console toggle is a local settings action, so the existing
  // override records `source: 'owner'` (OWNER_PIN). That label is not a
  // durable managed-delivery authorization. This also upgrades a source-less
  // LEGACY_UNKNOWN or system override: an explicit Owner action converts it to
  // OWNER_PIN, which graduation must forever respect.
  existingFeatures[featureName] = { category, enabled, source: 'owner' };
  rawConfig.features = existingFeatures;

  // 7. Validate the updated config before writing
  const validation = validatePdConfig(rawConfig);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: 400,
      error: 'validation_error',
      message: `Updated config would be invalid: ${validation.errors.map(e => e.reason).join('; ')}`,
      nextAction: 'Fix config validation errors before retrying',
    };
  }

  // 8. Atomic write
  try {
    writeConfigAtomic(configPath, rawConfig);
  } catch (err) {
    const message = errorMessage(err);
    return { ok: false, statusCode: 500, error: 'write_error', message: `Failed to write config: ${message}`, nextAction: 'Check disk space and file permissions for .pd/config.yaml' };
  }

  // 9. Re-read to confirm actual persisted state (ERR-002: fail loud on re-read failure)
  const confirmResult = loadPdConfig(workspaceDir);
  if (!confirmResult.ok) {
    return {
      ok: false,
      statusCode: 500,
      error: 'confirm_read_failed',
      message: `Write succeeded but re-read failed: config is now malformed`,
      nextAction: 'Inspect .pd/config.yaml manually for corruption',
    };
  }
  // Use computeFlagsFromLoadResult (not computeFeatureFlagsFromConfig) because
  // confirmResult is a ConfigLoadResult, not an EffectivePdConfig.
  const confirmFlags = computeFlagsFromLoadResult(confirmResult);
  const confirmedEnabled = confirmFlags.flags[featureName]?.enabled === true;

  return {
    ok: true,
    feature: featureName,
    enabled: confirmedEnabled,
  };
}

/**
 * Only the configured local Owner's normal setting can advance the native
 * metadata epoch. The generic/raw flag continues to control legacy behavior.
 * An on mirror is published before its grant; an off grant commits before its
 * mirror. This biases every partial write towards withholding managed work.
 */
export async function updateManagedNativePainMetadataSetting(
  workspaceDir: string,
  enabled: boolean,
  owner: { readonly ownerId: string; readonly credentialId: string },
): Promise<FeatureFlagUpdateResult> {
  const feature = 'host_identity_minimal_metadata';
  if (!fs.existsSync(resolveStateDbPath(workspaceDir))) return updateFeatureFlag(workspaceDir, feature, enabled);
  const state = new RuntimeStateManager({ workspaceDir, bootstrapIfMissing: false });
  try {
    await state.initialize();
    if (!enabled) {
      const revoked = await state.withWriteTransaction(async () => state.recordNativePainMetadataAuthority(owner, false));
      return await state.withWriteTransaction(async () => {
        // A later real Owner decision must not be overwritten by this mirror.
        if (state.readNativePainMetadataAuthority()?.epoch !== revoked.epoch) {
          return {
            ok: false, statusCode: 409, error: 'native_pain_metadata_setting_changed',
            message: 'The setting changed again. Refresh before retrying.',
          };
        }
        return updateFeatureFlag(workspaceDir, feature, false);
      });
    }
    return await state.withWriteTransaction(async () => {
      const saved = updateFeatureFlag(workspaceDir, feature, true);
      if (!saved.ok) return saved;
      if (!saved.enabled) {
        return { ok: false, statusCode: 409, error: 'native_pain_metadata_setting_changed', message: 'The setting changed before it could be confirmed.' };
      }
      state.recordNativePainMetadataAuthority(owner, true);
      return saved;
    });
  } catch {
    return {
      ok: false, statusCode: 503, error: 'native_pain_metadata_authority_unavailable',
      message: 'The authorization change could not be confirmed.',
      nextAction: 'Refresh this workspace setting before retrying.',
    };
  } finally {
    await state.close().catch(() => undefined);
  }
}

// ── Runtime Profile CRUD ─────────────────────────────────────────────────────

export interface RuntimeProfileCrudResultOk {
  ok: true;
  profileId: string;
  profile: RuntimeProfile;
}

export interface RuntimeProfileCrudResultErr {
  ok: false;
  statusCode: number;
  error: string;
  message: string;
  nextAction?: string;
}

export type RuntimeProfileCrudResult = RuntimeProfileCrudResultOk | RuntimeProfileCrudResultErr;

/**
 * Validate the basic structure of a runtime profile payload (type field).
 * Full field validation is delegated to validatePdConfig after merge.
 * Uses Object.hasOwn() for untrusted key checks (ERR-013).
 */
function validateProfileStructure(
  payload: unknown,
): { ok: true; type: string } | { ok: false; error: string; message: string } {
  if (!isRecord(payload)) {
    return { ok: false, error: 'bad_request', message: 'Profile must be a JSON object with a type field' };
  }
  const typeRaw = Object.hasOwn(payload, 'type') ? payload.type : undefined;
  if (typeRaw === undefined) {
    return { ok: false, error: 'bad_request', message: `Profile missing required field: type (must be one of: ${VALID_PROFILE_TYPES.join(', ')})` };
  }
  if (typeof typeRaw !== 'string' || !(VALID_PROFILE_TYPES as readonly string[]).includes(typeRaw)) {
    return { ok: false, error: 'bad_request', message: `Profile type must be one of: ${VALID_PROFILE_TYPES.join(', ')}. Got: ${String(typeRaw)}` };
  }
  return { ok: true, type: typeRaw };
}

// PRI-758: valid pi-ai reasoning levels (mirrors PdLocalRuntimeProfile.reasoning).
const VALID_REASONING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;

function isReasoningLevel(value: unknown): boolean {
  return value === false || (typeof value === 'string' && (VALID_REASONING_LEVELS as readonly string[]).includes(value));
}

function isPiAiOutputPathStrategy(value: unknown): value is PiAiOutputPathStrategy {
  return typeof value === 'string'
    && VALID_PI_AI_OUTPUT_PATH_STRATEGIES.some((strategy) => strategy === value);
}

/**
 * Extract only known, correctly-typed fields from a profile payload.
 * Prevents unknown fields from being persisted to .pd/config.yaml.
 * Uses Object.hasOwn() for untrusted key checks (ERR-013).
 */
function extractProfileFields(
  payload: Record<string, unknown>,
  type: string,
): Record<string, unknown> {
  const result: Record<string, unknown> = { type };
  if (Object.hasOwn(payload, 'provider') && typeof payload.provider === 'string') {
    result.provider = payload.provider;
  }
  if (Object.hasOwn(payload, 'model') && typeof payload.model === 'string') {
    result.model = payload.model;
  }
  if (type === 'openclaw') {
    if (Object.hasOwn(payload, 'source') && typeof payload.source === 'string') {
      result.source = payload.source;
    }
  } else {
    // pi-ai
    if (Object.hasOwn(payload, 'apiKeyEnv') && typeof payload.apiKeyEnv === 'string') {
      result.apiKeyEnv = payload.apiKeyEnv;
    }
    if (Object.hasOwn(payload, 'baseUrl') && typeof payload.baseUrl === 'string') {
      result.baseUrl = payload.baseUrl;
    }
    if (Object.hasOwn(payload, 'timeoutMs') && typeof payload.timeoutMs === 'number') {
      result.timeoutMs = payload.timeoutMs;
    }
    if (Object.hasOwn(payload, 'maxRetries') && typeof payload.maxRetries === 'number') {
      result.maxRetries = payload.maxRetries;
    }
    if (Object.hasOwn(payload, 'maxTokens')) {
      result.maxTokens = payload.maxTokens;
    }
    if (Object.hasOwn(payload, 'reasoning') && isReasoningLevel(payload.reasoning)) {
      result.reasoning = payload.reasoning;
    }
    if (Object.hasOwn(payload, 'outputPathStrategy') && isPiAiOutputPathStrategy(payload.outputPathStrategy)) {
      result.outputPathStrategy = payload.outputPathStrategy;
    }
  }
  return result;
}

/**
 * Read raw config file preserving unknown root sections.
 *
 * A missing file is seeded with the complete default config, not `{}`:
 * `validatePdConfig` requires `version`, `features` and `internalAgents`, so a
 * profile write to a fresh workspace must start from defaults. Writing an empty
 * record failed with "missing required field version/features/internalAgents".
 *
 * Treats parsed YAML as unknown (ERR-001).
 */
function readRawConfig(configPath: string): Record<string, unknown> {
  if (!fs.existsSync(configPath)) {
    return Object.fromEntries(Object.entries(computeEffectivePdConfig(null).config));
  }
  const rawContent = fs.readFileSync(configPath, 'utf8');
  const rawParsed = yaml.load(rawContent, { schema: yaml.JSON_SCHEMA });
  if (isRecord(rawParsed)) {
    return { ...rawParsed };
  }
  return {};
}

export type FallbackRuntimeProfilesUpdateResult =
  | { ok: true; fallbackRuntimeProfiles: string[] }
  | { ok: false; statusCode: number; error: string; message: string };

/** Saving an ordered backup list does not rebind agents or mutate credentials. */
export function updateFallbackRuntimeProfiles(
  workspaceDir: string,
  payload: unknown,
): FallbackRuntimeProfilesUpdateResult {
  if (!isRecord(payload) || !Object.hasOwn(payload, 'fallbackRuntimeProfiles') || !Array.isArray(payload.fallbackRuntimeProfiles)) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'fallbackRuntimeProfiles must be an array of profile IDs' };
  }
  const list: string[] = [];
  for (const item of payload.fallbackRuntimeProfiles) {
    if (typeof item !== 'string' || item.length === 0 || list.includes(item)) {
      return { ok: false, statusCode: 400, error: 'bad_request', message: 'fallbackRuntimeProfiles must contain unique, non-empty profile IDs' };
    }
    list.push(item);
  }
  if (list.length > 3) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'At most three fallback runtime profiles are supported' };
  }
  const loaded = loadPdConfig(workspaceDir);
  if (!loaded.ok) {
    return { ok: false, statusCode: 409, error: 'conflict', message: 'Existing config is malformed; fix it before changing backup models' };
  }
  const { effective, configPath } = loaded;
  for (const id of list) {
    if (id === effective.config.internalAgents.defaultRuntime ||
        !Object.hasOwn(effective.config.runtimeProfiles, id) ||
        effective.config.runtimeProfiles[id]?.type !== 'pi-ai') {
      return { ok: false, statusCode: 400, error: 'bad_request', message: 'Each backup must be an existing pi-ai profile other than the default' };
    }
  }
  const raw = readRawConfig(configPath);
  const internalAgents = isRecord(raw.internalAgents) ? raw.internalAgents : {};
  const updated = {
    ...raw,
    internalAgents: { ...internalAgents, fallbackRuntimeProfiles: list },
  };
  const validation = validatePdConfig(updated);
  if (!validation.ok) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: validation.errors.map(e => e.reason).join('; ') };
  }
  try {
    writeConfigAtomic(configPath, updated);
  } catch (err) {
    return { ok: false, statusCode: 500, error: 'write_error', message: errorMessage(err) };
  }
  return { ok: true, fallbackRuntimeProfiles: list };
}

// Keys that resolve through the object prototype chain instead of the profile
// map: assigning `profilesMap['__proto__']` would replace the map's prototype
// rather than add a profile.
const RESERVED_PROFILE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Create a new runtime profile in .pd/config.yaml.
 *
 * - Rejects duplicate profile IDs (400 bad_request)
 * - Validates profile structure (type + required fields via validatePdConfig)
 * - Persists atomically, preserving unknown config sections
 *
 * ERR entries:
 * - ERR-001/ERR-005: No `as` bypasses; payload validated as unknown
 * - ERR-002: Graceful degradation includes reason + nextAction
 * - ERR-009/ERR-010: Required fields fail loud
 * - ERR-013: Object.hasOwn() for untrusted keys
 */
export function createRuntimeProfile(
  workspaceDir: string,
  profileId: string,
  payload: unknown,
): RuntimeProfileCrudResult {
  // 1. Validate profileId
  if (typeof profileId !== 'string' || profileId.length === 0) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'profileId must be a non-empty string' };
  }
  if (RESERVED_PROFILE_KEYS.has(profileId)) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: `profileId '${profileId}' is reserved and cannot be used` };
  }

  // 2. Validate profile structure (type field)
  const structResult = validateProfileStructure(payload);
  if (!structResult.ok) {
    return { ok: false, statusCode: 400, error: structResult.error, message: structResult.message };
  }

  // ADR-0029: the 'openclaw' profile type is read-only legacy. Existing legacy
  // profiles keep parsing and stay listed, but PD must never write a new one.
  if (structResult.type === 'openclaw') {
    return {
      ok: false,
      statusCode: 400,
      error: 'retired_profile_type',
      message: `Runtime profile type 'openclaw' is retired (ADR-0029) and cannot be created.`,
      nextAction: 'Create a pi-ai profile instead (provider + model + apiKeyEnv).',
    };
  }

  // 3. Load existing config — refuse to write on malformed (rc-9)
  const loadResult = loadPdConfig(workspaceDir);
  if (!loadResult.ok) {
    return {
      ok: false,
      statusCode: 409,
      error: 'conflict',
      message: `Cannot create runtime profile: existing .pd/config.yaml is malformed. Fix config errors first. Errors: ${loadResult.errors.map(e => e.reason).join('; ')}`,
    };
  }

  const { effective } = loadResult;

  // 4. Reject duplicate profile ID
  if (Object.hasOwn(effective.config.runtimeProfiles, profileId)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Runtime profile '${profileId}' already exists. Use PATCH to update it.`,
      nextAction: `Use PATCH /api/config/profiles/${encodeURIComponent(profileId)} to update the existing profile`,
    };
  }

  // 5. Extract only known fields from payload (prevents unknown field persistence)
  const profileRecord = extractProfileFields(payload as Record<string, unknown>, structResult.type);

  // 6. Read raw config to preserve unknown sections, add new profile
  const configPath = getPdConfigPath(workspaceDir);
  const rawConfig = readRawConfig(configPath);
  const profilesBase = isRecord(rawConfig.runtimeProfiles)
    ? rawConfig.runtimeProfiles
    : effective.config.runtimeProfiles;
  // PRI-1136: the profile id comes from the request body, so it must never
  // reach a property-write sink. Object.fromEntries builds the map without
  // naming a property per key; last-wins ordering matches the old assignment.
  const profilesMap: Record<string, unknown> = Object.fromEntries([
    ...Object.entries(profilesBase),
    [profileId, profileRecord],
  ]);
  rawConfig.runtimeProfiles = profilesMap;

  // 7. Validate the full updated config (catches missing required fields etc.)
  const validation = validatePdConfig(rawConfig);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Profile validation failed: ${validation.errors.map(e => e.reason).join('; ')}`,
      nextAction: 'Fix profile fields and retry',
    };
  }

  // 8. Atomic write
  try {
    writeConfigAtomic(configPath, rawConfig);
  } catch (err) {
    const message = errorMessage(err);
    return { ok: false, statusCode: 500, error: 'write_error', message: `Failed to write config: ${message}`, nextAction: 'Check disk space and file permissions for .pd/config.yaml' };
  }

  // 9. Return the validated profile from the config
  // Defensive guard: Object.hasOwn() doesn't narrow TS type, so extract and verify.
  const createdProfile = validation.value.runtimeProfiles[profileId];
  if (!createdProfile) {
    return { ok: false, statusCode: 500, error: 'internal_error',
      message: `Profile '${profileId}' was written but could not be read back from config.`,
      nextAction: 'This is a bug in PD config persistence. Please report it.' };
  }
  return {
    ok: true,
    profileId,
    profile: createdProfile,
  };
}

/**
 * Update an existing runtime profile in .pd/config.yaml.
 *
 * - Rejects non-existent profile (404 not_found)
 * - Rejects retired legacy profiles (400 retired_profile_type — read-only per ADR-0029)
 * - Rejects type changes (400 bad_request — type change = delete + create)
 * - Merges patch into existing profile, only known fields are persisted
 * - Persists atomically, preserving unknown config sections
 *
 * ERR entries: same as createRuntimeProfile.
 */
export function updateRuntimeProfile(
  workspaceDir: string,
  profileId: string,
  patch: unknown,
): RuntimeProfileCrudResult {
  // 1. Validate profileId
  if (typeof profileId !== 'string' || profileId.length === 0) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'profileId must be a non-empty string' };
  }

  // 2. Validate patch is a record
  if (!isRecord(patch)) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'Patch payload must be a JSON object' };
  }

  // 3. Load existing config — refuse to write on malformed (rc-9)
  const loadResult = loadPdConfig(workspaceDir);
  if (!loadResult.ok) {
    return {
      ok: false,
      statusCode: 409,
      error: 'conflict',
      message: `Cannot update runtime profile: existing .pd/config.yaml is malformed. Fix config errors first. Errors: ${loadResult.errors.map(e => e.reason).join('; ')}`,
    };
  }

  const { effective } = loadResult;

  // 4. Reject if profile doesn't exist (404)
  if (!Object.hasOwn(effective.config.runtimeProfiles, profileId)) {
    return {
      ok: false,
      statusCode: 404,
      error: 'not_found',
      message: `Runtime profile '${profileId}' does not exist. Available profiles: ${Object.keys(effective.config.runtimeProfiles).join(', ')}`,
      nextAction: 'Use POST /api/config/profiles to create a new profile',
    };
  }

  const existingProfile = effective.config.runtimeProfiles[profileId];
  // Defensive guard: Object.hasOwn() above doesn't narrow TS type.
  if (!existingProfile) {
    return { ok: false, statusCode: 500, error: 'internal_error',
      message: `Profile '${profileId}' existence check passed but value is undefined.`,
      nextAction: 'This is a bug in PD config resolution. Please report it.' };
  }

  // 5. Reject retired legacy profiles — ADR-0029: accepted on read, never written by PD
  if (existingProfile.type === 'openclaw') {
    return {
      ok: false,
      statusCode: 400,
      error: 'retired_profile_type',
      message: `Runtime profile type 'openclaw' is retired (ADR-0029) and cannot be updated. The profile stays readable for legacy compatibility only.`,
      nextAction: `DELETE /api/config/profiles/${encodeURIComponent(profileId)} and create a pi-ai profile instead (provider + model + apiKeyEnv)`,
    };
  }

  // 6. Reject type change (type change = delete + create)
  if (Object.hasOwn(patch, 'type')) {
    const patchType = patch.type;
    if (typeof patchType !== 'string' || patchType !== existingProfile.type) {
      return {
        ok: false,
        statusCode: 400,
        error: 'bad_request',
        message: `Cannot change profile type (existing: '${existingProfile.type}', requested: '${String(patchType)}'). Type change equals delete + create. Delete this profile and create a new one instead.`,
        nextAction: `DELETE /api/config/profiles/${encodeURIComponent(profileId)} then POST /api/config/profiles with the new type`,
      };
    }
  }

  // 7. Merge patch into existing profile, then extract only known fields
  const mergedSource: Record<string, unknown> = { ...existingProfile, ...patch };
  const mergedRecord = extractProfileFields(mergedSource, existingProfile.type);

  // 8. Read raw config to preserve unknown sections, update the profile
  const configPath = getPdConfigPath(workspaceDir);
  const rawConfig = readRawConfig(configPath);
  const profilesMap = isRecord(rawConfig.runtimeProfiles)
    ? { ...rawConfig.runtimeProfiles }
    : { ...effective.config.runtimeProfiles };
  profilesMap[profileId] = mergedRecord;
  rawConfig.runtimeProfiles = profilesMap;

  // 9. Validate the full updated config
  const validation = validatePdConfig(rawConfig);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Profile validation failed: ${validation.errors.map(e => e.reason).join('; ')}`,
      nextAction: 'Fix profile fields and retry',
    };
  }

  // 10. Atomic write
  try {
    writeConfigAtomic(configPath, rawConfig);
  } catch (err) {
    const message = errorMessage(err);
    return { ok: false, statusCode: 500, error: 'write_error', message: `Failed to write config: ${message}`, nextAction: 'Check disk space and file permissions for .pd/config.yaml' };
  }

  // 11. Return the validated updated profile
  // Defensive guard: Object.hasOwn() doesn't narrow TS type.
  const updatedProfile = validation.value.runtimeProfiles[profileId];
  if (!updatedProfile) {
    return { ok: false, statusCode: 500, error: 'internal_error',
      message: `Profile '${profileId}' was updated but could not be read back from config.`,
      nextAction: 'This is a bug in PD config persistence. Please report it.' };
  }
  return {
    ok: true,
    profileId,
    profile: updatedProfile,
  };
}

/**
 * Delete a runtime profile from .pd/config.yaml.
 *
 * - Rejects non-existent profile (404 not_found)
 * - Rejects if profile is the defaultRuntime (400 bad_request)
 * - Rejects if any agent binding references the profile (400 bad_request, lists agents)
 * - Persists atomically, preserving unknown config sections
 *
 * ERR entries: same as createRuntimeProfile.
 */
export function deleteRuntimeProfile(
  workspaceDir: string,
  profileId: string,
): RuntimeProfileCrudResult {
  // 1. Validate profileId
  if (typeof profileId !== 'string' || profileId.length === 0) {
    return { ok: false, statusCode: 400, error: 'bad_request', message: 'profileId must be a non-empty string' };
  }

  // 2. Load existing config — refuse to write on malformed (rc-9)
  const loadResult = loadPdConfig(workspaceDir);
  if (!loadResult.ok) {
    return {
      ok: false,
      statusCode: 409,
      error: 'conflict',
      message: `Cannot delete runtime profile: existing .pd/config.yaml is malformed. Fix config errors first. Errors: ${loadResult.errors.map(e => e.reason).join('; ')}`,
    };
  }

  const { effective } = loadResult;

  // 3. Reject if profile doesn't exist (404)
  if (!Object.hasOwn(effective.config.runtimeProfiles, profileId)) {
    return {
      ok: false,
      statusCode: 404,
      error: 'not_found',
      message: `Runtime profile '${profileId}' does not exist. Available profiles: ${Object.keys(effective.config.runtimeProfiles).join(', ')}`,
    };
  }

  // Capture the profile snapshot BEFORE deletion (for return value).
  // Defensive guard: Object.hasOwn() doesn't narrow TS type.
  const deletedProfile = effective.config.runtimeProfiles[profileId];
  if (!deletedProfile) {
    return { ok: false, statusCode: 500, error: 'internal_error',
      message: `Profile '${profileId}' existence check passed but value is undefined.`,
      nextAction: 'This is a bug in PD config resolution. Please report it.' };
  }

  // 4. Reject if profile is the defaultRuntime
  if (effective.config.internalAgents.defaultRuntime === profileId) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Cannot delete runtime profile '${profileId}' because it is the default runtime. Change the default runtime first.`,
      nextAction: 'Use PATCH /api/config/default-runtime to change the default to another profile before deleting',
    };
  }

  if (effective.config.internalAgents.fallbackRuntimeProfiles?.includes(profileId)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: 'This profile is a backup runtime. Remove it from the backup list before deleting.',
      nextAction: 'Use PATCH /api/config/fallback-runtime-profiles to remove the backup profile first',
    };
  }

  // 5. Reject if any agent binding references this profile (list the agents)
  const referencingAgents: string[] = [];
  for (const agentName of INTERNAL_AGENT_NAMES) {
    const binding = effective.config.internalAgents.agents[agentName];
    if (binding && binding.runtimeProfile === profileId) {
      referencingAgents.push(agentName);
    }
  }
  if (referencingAgents.length > 0) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Cannot delete runtime profile '${profileId}' because it is referenced by agents: ${referencingAgents.join(', ')}. Update their bindings first.`,
      nextAction: `Use PATCH /api/config/agents/:agentName/binding to reassign: ${referencingAgents.join(', ')}`,
    };
  }

  // 6. Read raw config to preserve unknown sections, remove the profile
  const configPath = getPdConfigPath(workspaceDir);
  const rawConfig = readRawConfig(configPath);
  const profilesMap = isRecord(rawConfig.runtimeProfiles)
    ? { ...rawConfig.runtimeProfiles }
    : {};
  delete profilesMap[profileId];
  rawConfig.runtimeProfiles = profilesMap;

  // 7. Validate the updated config
  const validation = validatePdConfig(rawConfig);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: `Updated config would be invalid after deletion: ${validation.errors.map(e => e.reason).join('; ')}`,
    };
  }

  // 8. Atomic write
  try {
    writeConfigAtomic(configPath, rawConfig);
  } catch (err) {
    const message = errorMessage(err);
    return { ok: false, statusCode: 500, error: 'write_error', message: `Failed to write config: ${message}`, nextAction: 'Check disk space and file permissions for .pd/config.yaml' };
  }

  // 9. Return the deleted profile snapshot for client confirmation
  return {
    ok: true,
    profileId,
    profile: deletedProfile,
  };
}

// ── Check Readiness ──────────────────────────────────────────────────────────

export function checkReadiness(
  workspaceDir: string,
  agentName: string,
  getEnvVar: (name: string) => string | undefined = (name: string) => process.env[name],
): ReadinessResult | ReadinessError {
  // 1. Validate agent name
  if (!isValidAgentName(agentName)) {
    return {
      ok: false,
      statusCode: 404,
      error: 'not_found',
      message: `Unknown agent name '${agentName}'. Valid agents: ${INTERNAL_AGENT_NAMES.join(', ')}`,
    };
  }

  // 2. Load config — if malformed, return unknown (not defaults pretending normal)
  const loadResult = loadPdConfig(workspaceDir);
  if (!loadResult.ok) {
    return {
      ok: true,
      agent: agentName,
      readiness: 'unknown',
      profileId: '',
      profileLabel: '',
      reason: `Config file is malformed: ${loadResult.errors[0]?.reason ?? 'unknown error'}`,
      nextAction: 'Fix .pd/config.yaml errors before checking readiness',
    };
  }

  const { effective } = loadResult;

  // 3. Resolve agent binding
  const bindingResult = resolveAgentRuntimeBinding(effective, agentName);

  if (!bindingResult.ok) {
    // Agent is disabled or profile not found
    // Use the agent's override profile id if present, otherwise default
    const unresolvedProfileId = effective.config.internalAgents.agents[agentName]?.runtimeProfile
      ?? effective.config.internalAgents.defaultRuntime;
    const resolvedProfileId = bindingResult.readiness === 'disabled'
      ? effective.config.internalAgents.defaultRuntime
      : unresolvedProfileId;
    const resolvedProfile = effective.config.runtimeProfiles[resolvedProfileId];
    // If profile not found, label must clearly indicate the missing profile
    const profileLabel = resolvedProfile
      ? buildProfileLabel(resolvedProfileId, resolvedProfile)
      : `unknown:${resolvedProfileId}`;
    return {
      ok: true,
      agent: agentName,
      readiness: bindingResult.readiness,
      profileId: resolvedProfileId,
      profileLabel,
      reason: bindingResult.reason,
      nextAction: bindingResult.nextAction,
    };
  }

  // 4. Check runtime readiness
  const readinessResult: AgentRuntimeReadinessResult = checkAgentRuntimeReadiness(
    bindingResult.profile,
    getEnvVar,
  );

  return {
    ok: true,
    agent: agentName,
    readiness: readinessResult.readiness,
    profileId: bindingResult.profileId,
    profileLabel: buildProfileLabel(bindingResult.profileId, bindingResult.profile),
    reason: readinessResult.reason,
    nextAction: readinessResult.nextAction,
  };
}

// ── Session Selection Always-On Pins (SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 §6.3) ──

export const ALWAYS_ON_PIN_SOFT_LIMIT = 8;

const ALLOWED_ALWAYS_ON_PIN_KEYS = new Set(['pinned']);

/** Process-local per-workspace write queue to prevent lost updates on concurrent PUTs. */
const alwaysOnPinWriteQueues = new Map<string, Promise<unknown>>();

export interface AlwaysOnPinsResultOk {
  ok: true;
  alwaysOnPrincipleIds: string[];
  softLimit: number;
}

export interface AlwaysOnPinsResultErr {
  ok: false;
  statusCode: number;
  error: string;
  message: string;
}

export type AlwaysOnPinsResult = AlwaysOnPinsResultOk | AlwaysOnPinsResultErr;

export interface AlwaysOnPinMutationResultOk {
  ok: true;
  principleId: string;
  pinned: boolean;
  alwaysOnPrincipleIds: string[];
  softLimit: number;
  softLimitExceeded: boolean;
}

export interface AlwaysOnPinMutationResultErr {
  ok: false;
  statusCode: number;
  error: string;
  message: string;
}

export type AlwaysOnPinMutationResult = AlwaysOnPinMutationResultOk | AlwaysOnPinMutationResultErr;

function normalizeAlwaysOnIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length > 0 && !PD_CONFIG_DANGEROUS_KEYS.has(trimmed)) {
      seen.add(trimmed);
    }
  }
  return Array.from(seen).sort();
}

function isValidPrinciplePinId(principleId: unknown): principleId is string {
  if (typeof principleId !== 'string') return false;
  const trimmed = principleId.trim();
  return trimmed.length > 0 && !PD_CONFIG_DANGEROUS_KEYS.has(trimmed);
}

/**
 * Validate PUT /api/config/session-selection/always-on/:principleId JSON body.
 * Rejects non-objects, secret-like keys at any depth (ERR-045), unknown keys,
 * and missing or non-boolean `pinned`.
 */
export function validateAlwaysOnPinPayload(
  payload: unknown,
): { ok: true; pinned: boolean } | { ok: false; error: string; message: string } {
  if (!isRecord(payload)) {
    return {
      ok: false,
      error: 'bad_request',
      message: 'Body must be a JSON object with a boolean pinned field',
    };
  }
  const secretPath = hasSecretLikeKeyDeep(payload);
  if (secretPath !== null) {
    return {
      ok: false,
      error: 'bad_request',
      message: `Payload contains secret-like field '${secretPath}'. Remove secret fields from the request.`,
    };
  }
  for (const key of Object.keys(payload)) {
    if (!ALLOWED_ALWAYS_ON_PIN_KEYS.has(key)) {
      return {
        ok: false,
        error: 'bad_request',
        message: `Payload contains unknown field '${key}'. Only 'pinned' is allowed.`,
      };
    }
  }
  if (!Object.hasOwn(payload, 'pinned')) {
    return { ok: false, error: 'bad_request', message: 'Missing required field: pinned' };
  }
  if (typeof payload.pinned !== 'boolean') {
    return { ok: false, error: 'bad_request', message: 'pinned must be a boolean' };
  }
  return { ok: true, pinned: payload.pinned };
}

/**
 * Read `sessionSelection.alwaysOnPrincipleIds` from `.pd/config.yaml`.
 * Fail-closed with 422 when an existing config file cannot be read, parsed, or validated.
 */
export function getSessionSelectionAlwaysOnPins(workspaceDir: string): AlwaysOnPinsResult {
  const loadResult = loadPdConfig(workspaceDir);
  if (!loadResult.ok) {
    return {
      ok: false,
      statusCode: 422,
      error: 'config_malformed',
      message: `Cannot read always-on pins: existing .pd/config.yaml is invalid. ${loadResult.errors.map(e => e.reason).join('; ')}`,
    };
  }
  const alwaysOnPrincipleIds = normalizeAlwaysOnIds(
    loadResult.effective.config.sessionSelection?.alwaysOnPrincipleIds,
  );
  return {
    ok: true,
    alwaysOnPrincipleIds,
    softLimit: ALWAYS_ON_PIN_SOFT_LIMIT,
  };
}

function enqueueAlwaysOnWrite<T>(workspaceDir: string, task: () => T): Promise<T> {
  const key = path.resolve(workspaceDir);
  const previous = alwaysOnPinWriteQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => task());
  alwaysOnPinWriteQueues.set(key, next);
  void next.finally(() => {
    if (alwaysOnPinWriteQueues.get(key) === next) {
      alwaysOnPinWriteQueues.delete(key);
    }
  });
  return next;
}

function writePrincipleAlwaysOnPinSync(
  workspaceDir: string,
  principleId: string,
  pinned: boolean,
): AlwaysOnPinMutationResult {
  const configPath = getPdConfigPath(workspaceDir);
  let rawConfig: Record<string, unknown>;

  if (fs.existsSync(configPath)) {
    let rawContent: string;
    try {
      rawContent = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      const message = errorMessage(err);
      return {
        ok: false,
        statusCode: 422,
        error: 'config_malformed',
        message: `Failed to read .pd/config.yaml: ${message}`,
      };
    }
    let rawParsed: unknown;
    try {
      rawParsed = yaml.load(rawContent, { schema: yaml.JSON_SCHEMA });
    } catch (err) {
      const message = errorMessage(err);
      return {
        ok: false,
        statusCode: 422,
        error: 'config_malformed',
        message: `Cannot update always-on pins: YAML parse error in .pd/config.yaml: ${message}`,
      };
    }
    if (!isRecord(rawParsed)) {
      return {
        ok: false,
        statusCode: 422,
        error: 'config_malformed',
        message: 'Cannot update always-on pins: .pd/config.yaml must be a YAML object',
      };
    }
    const existingValidation = validatePdConfig(rawParsed);
    if (!existingValidation.ok) {
      return {
        ok: false,
        statusCode: 422,
        error: 'config_malformed',
        message: `Cannot update always-on pins: existing .pd/config.yaml is invalid. ${existingValidation.errors.map(e => e.reason).join('; ')}`,
      };
    }
    rawConfig = { ...rawParsed };
  } else {
    const defaults = getDefaultPdConfig();
    rawConfig = {
      version: defaults.version,
      features: {},
      runtimeProfiles: { ...defaults.runtimeProfiles },
      internalAgents: {
        defaultRuntime: defaults.internalAgents.defaultRuntime,
        agents: {},
      },
      ui: { diagnostics: { mode: defaults.ui.diagnostics.mode } },
    };
  }

  const nextSessionSelection = isRecord(rawConfig.sessionSelection)
    ? { ...rawConfig.sessionSelection }
    : {};
  const nextIdsSet = new Set<string>(normalizeAlwaysOnIds(nextSessionSelection.alwaysOnPrincipleIds));
  if (pinned) {
    nextIdsSet.add(principleId);
  } else {
    nextIdsSet.delete(principleId);
  }
  const alwaysOnPrincipleIds = Array.from(nextIdsSet).sort();
  nextSessionSelection.alwaysOnPrincipleIds = alwaysOnPrincipleIds;
  rawConfig.sessionSelection = nextSessionSelection;

  const validation = validatePdConfig(rawConfig);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: 422,
      error: 'validation_error',
      message: `Updated config failed validation: ${validation.errors.map(e => e.reason).join('; ')}`,
    };
  }

  try {
    writeConfigAtomic(configPath, rawConfig);
  } catch (err) {
    const message = errorMessage(err);
    return {
      ok: false,
      statusCode: 500,
      error: 'write_error',
      message: `Failed to write .pd/config.yaml: ${message}`,
    };
  }

  return {
    ok: true,
    principleId,
    pinned,
    alwaysOnPrincipleIds,
    softLimit: ALWAYS_ON_PIN_SOFT_LIMIT,
    softLimitExceeded: alwaysOnPrincipleIds.length > ALWAYS_ON_PIN_SOFT_LIMIT,
  };
}

/**
 * Atomically add or remove a principle ID in `sessionSelection.alwaysOnPrincipleIds`.
 * Serialized per `workspaceDir` within the current process to prevent concurrent PUT lost updates.
 */
export function setPrincipleAlwaysOnPin(
  workspaceDir: string,
  principleId: string,
  pinned: boolean,
): Promise<AlwaysOnPinMutationResult> {
  if (!isValidPrinciplePinId(principleId)) {
    return Promise.resolve({
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: 'principleId must be a non-empty string and must not be a reserved key',
    });
  }
  if (typeof pinned !== 'boolean') {
    return Promise.resolve({
      ok: false,
      statusCode: 400,
      error: 'bad_request',
      message: 'pinned must be a boolean',
    });
  }
  const trimmedId = principleId.trim();
  return enqueueAlwaysOnWrite(workspaceDir, () =>
    writePrincipleAlwaysOnPinSync(workspaceDir, trimmedId, pinned),
  );
}
