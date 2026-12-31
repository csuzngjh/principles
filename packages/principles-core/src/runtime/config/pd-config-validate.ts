/**
 * PD Config Validation — PRI-304
 *
 * Runtime validation from `unknown` (parsed YAML/JSON).
 * No `as` bypasses on untrusted input (ERR-001, ERR-005).
 * Uses `Object.hasOwn()` for key checks (ERR-013).
 * Missing/malformed required fields fail loud (ERR-009, ERR-010).
 * Non-boolean enabled fields fail loud (ERR-047).
 */

import {
  type PdConfig,
  type PdConfigValidationResult,
  type PdConfigValidationError,
  type FeatureFlagEntry,
  type FeatureCategory,
  type RuntimeProfile,
  type RuntimeProfileType,
  type OpenClawRuntimeProfile,
  type PdLocalRuntimeProfile,
  type InternalAgentBinding,
  type InternalAgentName,
  type InternalAgentsConfig,
  type UiConfig,
  type DiagnosticsMode,
  type WorkspaceConfig,
  type WorkspaceEnvironment,
  type PrinciplesConfig,
  type ReuseEvaluationConfig,
  type AdaptiveActivationConfig,
  WORKSPACE_ENVIRONMENTS,
  WORKSPACE_STRICTNESS_LEVELS,
  type ProfileConfig,
  type ContextInjectionConfig,
  type ProjectFocusMode,
  PD_CONFIG_VERSION,
  VALID_FEATURE_CATEGORIES,
  FEATURE_FLAG_SOURCES,
  type FeatureFlagSource,
  VALID_PROFILE_TYPES,
  INTERNAL_AGENT_NAMES,
  VALID_DIAGNOSTICS_MODES,
  VALID_PROJECT_FOCUS_MODES,
  DANGEROUS_KEYS,
  PROMPT_BUDGET_HOST_KINDS,
  type PromptBudgetConfig,
  type TrajectoryRetentionConfig,
  type IdleAuditConfig,
  type PdSpiralBrakeConfig,
  VALID_SPIRAL_BRAKE_MODES,
  VALID_PI_AI_OUTPUT_PATH_STRATEGIES,
} from './pd-config-types.js';
import { MIN_PLAUSIBLE_CONTEXT_WINDOW_TOKENS, MAX_PLAUSIBLE_CONTEXT_WINDOW_TOKENS } from '../activation/prompt-budget-policy.js';
import { findClassifierModel, classifierDefaultApiKeyEnv } from '../adapter/pi-ai-catalog.js';
import { validateProfileConfig } from './pd-validate-profile.js';
import { VALID_OUTPUT_LANGUAGES, isValidOutputLanguage } from '../language-directive.js';

/**
 * PRI-917 v0.3.2 §8 — the dedicated `reuseEvaluation` section's closed key set.
 * A key outside this set is a config error (fail loud), NOT a silently
 * ignored key: a config key that looks valid while nothing reads it is how
 * ghost configuration starts (the feature-flag lesson, generalized).
 */
const REUSE_EVALUATION_KEYS: ReadonlySet<string> = new Set(['enabled', 'runtimeProfile', 'timeoutMs']);

/**
 * PRI-1020 — the dedicated `promptBudget` section's closed key set. Same
 * fail-loud posture as reuseEvaluation: a key nothing reads is ghost
 * configuration.
 */
const PROMPT_BUDGET_KEYS: ReadonlySet<string> = new Set(['declaredContextWindowTokens', 'hosts']);

/**
 * SPEC-PD-TR-001 — `trajectoryRetention` closed key set. Ghost configuration
 * fails loud, same posture as every other section.
 */
const TRAJECTORY_RETENTION_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'retentionDays',
  'intervalHours',
  'batchSize',
  'runBudgetMs',
]);

/**
 * Closed-world key set for the Adaptive Activation decision endpoint
 * (PRI-1182). Ghost configuration fails loud, like every other section.
 */
const ADAPTIVE_ACTIVATION_KEYS: ReadonlySet<string> = new Set(['endpoint', 'model', 'apiKeyEnv', 'catalogProvider', 'provider', 'responseModels', 'replaceableActivationIds', 'timing', 'sendPrincipleContext']);

/** R5 Idle Turn Audit optional tuning section — closed key set, numeric values only. */
const IDLE_AUDIT_KEYS: ReadonlySet<string> = new Set([
  'dailyLimit',
  'minTurns',
  'idleThresholdMs',
  'auditTimeoutMs',
  'maxSessionsPerCycle',
]);

/** Opt-in session-level async principle selection — closed key set. */
const SESSION_SELECTION_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'backend',
  'endpoint',
  'model',
  'apiKeyEnv',
  'provider',
  'alwaysOnPrincipleIds',
  'relevanceThreshold',
  'passthroughMaxItems',
  'maxDynamicItems',
  'persistentCache',
  'requestTimeoutMs',
  'backgroundWaveTimeoutMs',
]);

/** 43% tool-failure spiral risk brake — closed key set (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2). */
const SPIRAL_BRAKE_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'riskThreshold',
  'cooldownCalls',
]);

/**
 * Closed-world key set for `runtimeProfiles.*` pi-ai profiles.
 *
 * This is a compile-time exhaustive table (`Record<keyof PdLocalRuntimeProfile, true>`),
 * not a hand-maintained string list: adding a field to `PdLocalRuntimeProfile`
 * fails typechecking until the field is registered here. The validator then
 * self-checks "every supplied field is present in the validated result", so a
 * field that is registered but not copied into the constructor fails LOUD
 * instead of disappearing (incident 2026-11-10: `systemPrompt` was declared and
 * consumed downstream but silently dropped by the validator).
 */
const PROFILE_FIELDS: Record<keyof PdLocalRuntimeProfile, true> = {
  type: true,
  provider: true,
  model: true,
  apiKeyEnv: true,
  baseUrl: true,
  timeoutMs: true,
  maxRetries: true,
  maxTokens: true,
  reasoning: true,
  outputPathStrategy: true,
  systemPrompt: true,
};

function isPiAiOutputPathStrategy(value: unknown): value is NonNullable<PdLocalRuntimeProfile['outputPathStrategy']> {
  return typeof value === 'string' && VALID_PI_AI_OUTPUT_PATH_STRATEGIES.some((strategy) => strategy === value);
}

/**
 * Fields intentionally NOT copied from the raw profile into the validated one.
 *
 * MUST stay empty. Every entry is a sanctioned silent drop, and each entry is
 * exactly the kind of hiding place this self-check exists to eliminate — a
 * non-empty exclusion set is the next silent-leak surface. Adding an entry
 * requires a test proving the drop is intended.
 */
const PROFILE_FIELD_EXCLUSIONS: ReadonlySet<keyof PdLocalRuntimeProfile> =
  new Set<keyof PdLocalRuntimeProfile>();

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Closed-world key set for the optional `principles` section.
 *
 * `Record<keyof PrinciplesConfig, true>` is the compile-time exhaustiveness
 * check used for profiles: adding a field to `PrinciplesConfig` fails
 * typechecking until it is registered here.
 */
const PRINCIPLES_FIELDS: Record<keyof PrinciplesConfig, true> = {
  outputLanguage: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function err(path: string, reason: string, nextAction: string): PdConfigValidationError {
  return { path, reason, nextAction };
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  if (DANGEROUS_KEYS.has(key)) return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * PRI-1020 — declared-window value guard. Bounds come from the budget policy
 * (single authority) so config and policy can never disagree about what a
 * plausible declared window is.
 */
function isValidDeclaredWindowValue(value: unknown): value is number {
  return (
    isNumber(value) &&
    Number.isInteger(value) &&
    value >= MIN_PLAUSIBLE_CONTEXT_WINDOW_TOKENS &&
    value <= MAX_PLAUSIBLE_CONTEXT_WINDOW_TOKENS
  );
}

// ── Safe Preview ────────────────────────────────────────────────────────────

/** True only for an absolute https URL (the Decisions endpoint allowlist). */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function safePreview(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const t = typeof value;
  if (t === 'string') {
    const s = value as string;
    return s.length > 50 ? `"${s.slice(0, 50)}…"` : `"${s}"`;
  }
  if (t === 'number' || t === 'boolean') return String(value);
  if (Array.isArray(value)) return `array(${value.length})`;
  if (t === 'object') return 'object';
  return t;
}

// ── Feature Flag Validation ─────────────────────────────────────────────────

function validateFeatureFlagEntry(
  raw: unknown,
  path: string,
  flagId: string,
): { ok: true; value: FeatureFlagEntry } | { ok: false; errors: PdConfigValidationError[] } {
  const errors: PdConfigValidationError[] = [];

  if (!isRecord(raw)) {
    return { ok: false, errors: [err(path, `feature '${flagId}' must be an object, got ${typeof raw}`, `Fix feature '${flagId}' to be an object with category and enabled fields`)] };
  }

  const categoryRaw = readOwn(raw, 'category');
  if (categoryRaw === undefined) {
    errors.push(err(`${path}.category`, `feature '${flagId}' missing required field 'category'`, `Add 'category' to feature '${flagId}' (one of: ${VALID_FEATURE_CATEGORIES.join(', ')})`));
  } else if (!isString(categoryRaw) || !VALID_FEATURE_CATEGORIES.includes(categoryRaw as FeatureCategory)) {
    errors.push(err(`${path}.category`, `feature '${flagId}' category must be one of: ${VALID_FEATURE_CATEGORIES.join(', ')}, got ${safePreview(categoryRaw)}`, `Change category of feature '${flagId}' to one of: ${VALID_FEATURE_CATEGORIES.join(', ')}`));
  }

  const enabledRaw = readOwn(raw, 'enabled');
  if (enabledRaw === undefined) {
    errors.push(err(`${path}.enabled`, `feature '${flagId}' missing required field 'enabled'`, `Add 'enabled' (boolean) to feature '${flagId}'`));
  } else if (!isBoolean(enabledRaw)) {
    errors.push(err(`${path}.enabled`, `feature '${flagId}' enabled must be boolean, got ${typeof enabledRaw}`, `Change enabled of feature '${flagId}' to true or false`));
  }

  // PRI-637: optional provenance. Absent is legal (LEGACY_UNKNOWN); a present
  // value must be a registered source so typos fail loud instead of silently
  // creating an unclassifiable override.
  const sourceRaw = readOwn(raw, 'source');
  if (
    sourceRaw !== undefined
    && (typeof sourceRaw !== 'string' || !FEATURE_FLAG_SOURCES.includes(sourceRaw as FeatureFlagSource))
  ) {
    errors.push(err(`${path}.source`, `feature '${flagId}' source must be one of: ${FEATURE_FLAG_SOURCES.join(', ')}, got ${safePreview(sourceRaw)}`, `Set source to one of: ${FEATURE_FLAG_SOURCES.join(', ')}, or remove it (legacy override)`));
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      category: categoryRaw as FeatureCategory,
      enabled: enabledRaw as boolean,
      ...(sourceRaw !== undefined && typeof sourceRaw === 'string' && FEATURE_FLAG_SOURCES.includes(sourceRaw as FeatureFlagSource)
        ? { source: sourceRaw as FeatureFlagSource }
        : {}),
    },
  };
}

// ── Runtime Profile Validation ──────────────────────────────────────────────

function validateOpenClawProfile(
  raw: Record<string, unknown>,
  path: string,
  profileId: string,
): { ok: true; value: OpenClawRuntimeProfile } | { ok: false; errors: PdConfigValidationError[] } {
  const errors: PdConfigValidationError[] = [];

  const provider = readOwn(raw, 'provider');
  if (provider !== undefined && !isString(provider)) {
    errors.push(err(`${path}.provider`, `profile '${profileId}' provider must be a string, got ${typeof provider}`, `Fix provider in profile '${profileId}'`));
  }

  const model = readOwn(raw, 'model');
  if (model !== undefined && !isString(model)) {
    errors.push(err(`${path}.model`, `profile '${profileId}' model must be a string, got ${typeof model}`, `Fix model in profile '${profileId}'`));
  }

  const source = readOwn(raw, 'source');
  if (source !== undefined && !isString(source)) {
    errors.push(err(`${path}.source`, `profile '${profileId}' source must be a string, got ${typeof source}`, `Fix source in profile '${profileId}'`));
  }

  // Reject secret-like fields (ADR-0016 §2.3)
  const forbiddenKeys = ['apiKey', 'api_key', 'token', 'gatewayToken', 'gateway_token', 'secret', 'password', 'auth'];
  for (const fk of forbiddenKeys) {
    if (Object.hasOwn(raw, fk)) {
      errors.push(err(`${path}.${fk}`, `profile '${profileId}' contains forbidden secret field '${fk}'`, `Remove '${fk}' from profile '${profileId}' — PD does not store provider credentials (ADR-0016 §2.2)`));
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const result: OpenClawRuntimeProfile = { type: 'openclaw' };
  if (isString(provider)) result.provider = provider;
  if (isString(model)) result.model = model;
  if (isString(source)) result.source = source;
  return { ok: true, value: result };
}

function validatePdLocalProfile(
  raw: Record<string, unknown>,
  path: string,
  profileId: string,
): { ok: true; value: PdLocalRuntimeProfile } | { ok: false; errors: PdConfigValidationError[] } {
  const errors: PdConfigValidationError[] = [];

  // Presence + type required; empty string is ALLOWED as a "needs_setup"
  // placeholder (e.g. the default `pd.default` profile ships with empty
  // provider/model/apiKeyEnv that the user fills in via web console).
  // Semantic completeness (non-empty values) is enforced by
  // assessProfileReadiness → 'needs_setup', not by the structural validator.
  const provider = readOwn(raw, 'provider');
  if (provider === undefined) {
    errors.push(err(`${path}.provider`, `profile '${profileId}' missing required field 'provider'`, `Add 'provider' to profile '${profileId}' (e.g. "anthropic", "openai")`));
  } else if (!isString(provider)) {
    errors.push(err(`${path}.provider`, `profile '${profileId}' provider must be a string, got ${safePreview(provider)}`, `Fix provider in profile '${profileId}'`));
  }

  const model = readOwn(raw, 'model');
  if (model === undefined) {
    errors.push(err(`${path}.model`, `profile '${profileId}' missing required field 'model'`, `Add 'model' to profile '${profileId}' (e.g. "claude-3-5-sonnet")`));
  } else if (!isString(model)) {
    errors.push(err(`${path}.model`, `profile '${profileId}' model must be a string, got ${safePreview(model)}`, `Fix model in profile '${profileId}'`));
  }

  const apiKeyEnv = readOwn(raw, 'apiKeyEnv');
  if (apiKeyEnv === undefined) {
    errors.push(err(`${path}.apiKeyEnv`, `profile '${profileId}' missing required field 'apiKeyEnv'`, `Add 'apiKeyEnv' to profile '${profileId}' (e.g. "ANTHROPIC_API_KEY")`));
  } else if (!isString(apiKeyEnv)) {
    errors.push(err(`${path}.apiKeyEnv`, `profile '${profileId}' apiKeyEnv must be a string (env var name), got ${safePreview(apiKeyEnv)}`, `Fix apiKeyEnv in profile '${profileId}' to be an environment variable name`));
  }

  const baseUrl = readOwn(raw, 'baseUrl');
  if (baseUrl !== undefined && !isString(baseUrl)) {
    errors.push(err(`${path}.baseUrl`, `profile '${profileId}' baseUrl must be a string, got ${typeof baseUrl}`, `Fix baseUrl in profile '${profileId}'`));
  }

  const timeoutMs = readOwn(raw, 'timeoutMs');
  if (timeoutMs !== undefined && !isNumber(timeoutMs)) {
    errors.push(err(`${path}.timeoutMs`, `profile '${profileId}' timeoutMs must be a finite number, got ${safePreview(timeoutMs)}`, `Fix timeoutMs in profile '${profileId}'`));
  }
  if (isNumber(timeoutMs) && timeoutMs <= 0) {
    errors.push(err(`${path}.timeoutMs`, `profile '${profileId}' timeoutMs must be positive, got ${timeoutMs}`, `Set timeoutMs in profile '${profileId}' to a positive number`));
  }

  const maxRetries = readOwn(raw, 'maxRetries');
  if (maxRetries !== undefined && !isNumber(maxRetries)) {
    errors.push(err(`${path}.maxRetries`, `profile '${profileId}' maxRetries must be a finite number, got ${safePreview(maxRetries)}`, `Fix maxRetries in profile '${profileId}'`));
  }
  if (isNumber(maxRetries) && maxRetries < 0) {
    errors.push(err(`${path}.maxRetries`, `profile '${profileId}' maxRetries must be non-negative, got ${maxRetries}`, `Set maxRetries in profile '${profileId}' to a non-negative integer`));
  }
  if (isNumber(maxRetries) && !Number.isInteger(maxRetries)) {
    errors.push(err(`${path}.maxRetries`, `profile '${profileId}' maxRetries must be an integer, got ${maxRetries}`, `Set maxRetries in profile '${profileId}' to a non-negative integer`));
  }

  const maxTokens = readOwn(raw, 'maxTokens');
  if (maxTokens !== undefined && !isNumber(maxTokens)) {
    errors.push(err(`${path}.maxTokens`, `profile '${profileId}' maxTokens must be a finite number, got ${safePreview(maxTokens)}`, `Fix maxTokens in profile '${profileId}'`));
  }
  if (isNumber(maxTokens) && maxTokens <= 0) {
    errors.push(err(`${path}.maxTokens`, `profile '${profileId}' maxTokens must be positive, got ${maxTokens}`, `Set maxTokens in profile '${profileId}' to a positive number`));
  }

  // PRI-758: optional pi-ai reasoning level (union of levels, or false to
  // explicitly disable on models that support it). Absent = pi-ai model default.
  const VALID_REASONING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
  const reasoning = readOwn(raw, 'reasoning');
  if (reasoning !== undefined && reasoning !== false
    && !(isString(reasoning) && VALID_REASONING_LEVELS.includes(reasoning))) {
    errors.push(err(`${path}.reasoning`, `profile '${profileId}' reasoning must be one of: ${VALID_REASONING_LEVELS.join(', ')} or false, got ${safePreview(reasoning)}`, `Fix reasoning in profile '${profileId}'`));
  }

  // Optional structured-output path. The values are exactly the
  // PiAiRuntimeAdapter strategies; absent preserves the adapter default.
  const outputPathStrategy = readOwn(raw, 'outputPathStrategy');
  if (outputPathStrategy !== undefined && !isPiAiOutputPathStrategy(outputPathStrategy)) {
    errors.push(err(`${path}.outputPathStrategy`, `profile '${profileId}' outputPathStrategy must be one of: ${VALID_PI_AI_OUTPUT_PATH_STRATEGIES.join(', ')}, got ${safePreview(outputPathStrategy)}`, `Fix outputPathStrategy in profile '${profileId}'`));
  }

  // Optional profile-level system prompt (DPB-07: the system prompt belongs to
  // the agent profile). Consumed by createAdapterConfigFromProfile → adapter
  // config, so it must survive validation (incident 2026-11-10: it did not).
  const systemPrompt = readOwn(raw, 'systemPrompt');
  if (systemPrompt !== undefined && !isString(systemPrompt)) {
    errors.push(err(`${path}.systemPrompt`, `profile '${profileId}' systemPrompt must be a string, got ${safePreview(systemPrompt)}`, `Fix systemPrompt in profile '${profileId}'`));
  }

  // Reject raw secret values
  const forbiddenValueKeys = ['apiKey', 'api_key', 'token', 'gatewayToken', 'gateway_token', 'secret', 'password', 'auth'];
  for (const fk of forbiddenValueKeys) {
    if (Object.hasOwn(raw, fk)) {
      errors.push(err(`${path}.${fk}`, `profile '${profileId}' contains forbidden secret field '${fk}'`, `Remove '${fk}' from profile '${profileId}' — use 'apiKeyEnv' for env var name reference (ADR-0016 §2.2)`));
    }
  }

  // Closed-world keys: an unrecognized key is a config error, not a silent drop
  // (rc-3). Without this, a misspelled field looks configured while nothing
  // reads it. Forbidden secret keys already reported above are skipped so the
  // operator sees the precise reason instead of a duplicate "unknown field".
  for (const key of Object.keys(raw)) {
    if (Object.hasOwn(PROFILE_FIELDS, key)) continue;
    if (forbiddenValueKeys.includes(key)) continue;
    errors.push(err(`${path}.${key}`, `profile '${profileId}' has unknown field '${key}'`, `Remove '${key}' from profile '${profileId}', or fix its spelling`));
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const result: PdLocalRuntimeProfile = {
    type: 'pi-ai',
    provider: provider as string,
    model: model as string,
    apiKeyEnv: apiKeyEnv as string,
  };
  if (isString(baseUrl)) result.baseUrl = baseUrl;
  if (isNumber(timeoutMs)) result.timeoutMs = timeoutMs;
  if (isNumber(maxRetries)) result.maxRetries = maxRetries;
  if (isNumber(maxTokens)) result.maxTokens = maxTokens;
  if (reasoning !== undefined) result.reasoning = reasoning as PdLocalRuntimeProfile['reasoning'];
  if (isPiAiOutputPathStrategy(outputPathStrategy)) result.outputPathStrategy = outputPathStrategy;
  if (isString(systemPrompt)) result.systemPrompt = systemPrompt;

  // "Supplied ⊆ result" self-check. PROFILE_FIELDS is exhaustive over
  // `keyof PdLocalRuntimeProfile`, so a field added to the interface cannot be
  // forgotten here: it either typechecks in the table and is copied above, or
  // this check fails loud for any config that supplies it.
  const dropped = Object.keys(raw).filter(
    (key) =>
      Object.hasOwn(PROFILE_FIELDS, key) &&
      raw[key] !== undefined &&
      !PROFILE_FIELD_EXCLUSIONS.has(key as keyof PdLocalRuntimeProfile) &&
      !Object.hasOwn(result, key),
  );
  if (dropped.length > 0) {
    return {
      ok: false,
      errors: dropped.map((key) =>
        err(`${path}.${key}`, `profile '${profileId}' field '${key}' was read but not copied into the validated result`, `Fix validatePdLocalProfile: copy '${key}' into the result (see PROFILE_FIELDS)`)),
    };
  }
  return { ok: true, value: result };
}

function validateRuntimeProfile(
  raw: unknown,
  path: string,
  profileId: string,
): { ok: true; value: RuntimeProfile } | { ok: false; errors: PdConfigValidationError[] } {
  if (!isRecord(raw)) {
    return { ok: false, errors: [err(path, `profile '${profileId}' must be an object, got ${typeof raw}`, `Fix profile '${profileId}' to be an object with type, provider, model fields`)] };
  }

  // Reject dangerous keys
  for (const dk of DANGEROUS_KEYS) {
    if (Object.hasOwn(raw, dk)) {
      return { ok: false, errors: [err(`${path}.${dk}`, `profile '${profileId}' contains dangerous key '${dk}'`, `Remove '${dk}' from profile '${profileId}'`)] };
    }
  }

  const typeRaw = readOwn(raw, 'type');
  if (typeRaw === undefined) {
    return { ok: false, errors: [err(`${path}.type`, `profile '${profileId}' missing required field 'type'`, `Add 'type' to profile '${profileId}' (one of: ${VALID_PROFILE_TYPES.join(', ')})`)] };
  }
  if (!isString(typeRaw) || !VALID_PROFILE_TYPES.includes(typeRaw as RuntimeProfileType)) {
    return { ok: false, errors: [err(`${path}.type`, `profile '${profileId}' type must be one of: ${VALID_PROFILE_TYPES.join(', ')}, got ${safePreview(typeRaw)}`, `Fix type in profile '${profileId}'`)] };
  }

  if (typeRaw === 'openclaw') {
    return validateOpenClawProfile(raw, path, profileId);
  }
  return validatePdLocalProfile(raw, path, profileId);
}

// ── Internal Agent Binding Validation ───────────────────────────────────────

/**
 * Closed-world key set for `internalAgents.agents.<name>` bindings.
 * Compile-time exhaustive (same reason as PROFILE_FIELDS): a field added to
 * `InternalAgentBinding` cannot be forgotten here.
 */
const INTERNAL_AGENT_BINDING_FIELDS: Record<keyof InternalAgentBinding, true> = {
  enabled: true,
  runtimeProfile: true,
};

function validateInternalAgentBinding(
  raw: unknown,
  path: string,
  agentName: string,
): { ok: true; value: InternalAgentBinding } | { ok: false; errors: PdConfigValidationError[] } {
  const errors: PdConfigValidationError[] = [];

  if (!isRecord(raw)) {
    return { ok: false, errors: [err(path, `agent '${agentName}' must be an object, got ${typeof raw}`, `Fix agent '${agentName}' to be an object with enabled and optional runtimeProfile fields`)] };
  }

  const enabledRaw = readOwn(raw, 'enabled');
  if (enabledRaw === undefined) {
    errors.push(err(`${path}.enabled`, `agent '${agentName}' missing required field 'enabled'`, `Add 'enabled' (boolean) to agent '${agentName}'`));
  } else if (!isBoolean(enabledRaw)) {
    errors.push(err(`${path}.enabled`, `agent '${agentName}' enabled must be boolean, got ${typeof enabledRaw}`, `Change enabled of agent '${agentName}' to true or false`));
  }

  const runtimeProfileRaw = readOwn(raw, 'runtimeProfile');
  if (runtimeProfileRaw !== undefined && !isString(runtimeProfileRaw)) {
    errors.push(err(`${path}.runtimeProfile`, `agent '${agentName}' runtimeProfile must be a string, got ${typeof runtimeProfileRaw}`, `Fix runtimeProfile of agent '${agentName}' to a profile ID`));
  }

  // Closed-world keys (same posture as profiles, reuseEvaluation and
  // promptBudget): a key nothing reads is ghost configuration, not a no-op.
  for (const key of Object.keys(raw)) {
    if (Object.hasOwn(INTERNAL_AGENT_BINDING_FIELDS, key)) continue;
    errors.push(err(`${path}.${key}`, `agent '${agentName}' has unknown field '${key}'`, `Remove '${key}' from agent '${agentName}', or fix its spelling`));
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const result: InternalAgentBinding = {
    enabled: enabledRaw as boolean,
  };
  if (isString(runtimeProfileRaw)) {
    result.runtimeProfile = runtimeProfileRaw;
  }
  return { ok: true, value: result };
}

// ── Internal Agents Config Validation ───────────────────────────────────────

// Retired internal-agent keys tolerated as no-ops in `internalAgents.agents`
// (each entry must have had its runtime consumer physically removed; see the
// agent's retirement note in docs/architecture/feature-flag-governance.md).
const RETIRED_AGENT_NOOP_KEYS: ReadonlySet<string> = new Set(['empathyObserver']);

function validateInternalAgents(raw: unknown, path: string): { ok: true; value: InternalAgentsConfig; warnings: string[] } | { ok: false; errors: PdConfigValidationError[] } {
  const errors: PdConfigValidationError[] = [];
  const warnings: string[] = [];

  if (!isRecord(raw)) {
    return { ok: false, errors: [err(path, `internalAgents must be an object, got ${typeof raw}`, 'Fix internalAgents to be an object with defaultRuntime and agents')] };
  }

  const defaultRuntimeRaw = readOwn(raw, 'defaultRuntime');
  if (defaultRuntimeRaw === undefined) {
    errors.push(err(`${path}.defaultRuntime`, 'missing required field defaultRuntime', 'Add defaultRuntime with a runtime profile ID'));
  } else if (!isString(defaultRuntimeRaw) || defaultRuntimeRaw.length === 0) {
    errors.push(err(`${path}.defaultRuntime`, `defaultRuntime must be a non-empty string, got ${safePreview(defaultRuntimeRaw)}`, 'Fix defaultRuntime to a valid runtime profile ID'));
  }

  // The backup list is explicit authorization to send the same internal
  // task context to these existing profiles. It is not the provider catalog.
  const fallbacksRaw = readOwn(raw, 'fallbackRuntimeProfiles');
  let fallbackRuntimeProfiles: string[] | undefined;
  if (fallbacksRaw !== undefined) {
    if (!Array.isArray(fallbacksRaw) || fallbacksRaw.length > 3 ||
        !fallbacksRaw.every((id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.trim() === id)) {
      errors.push(err(`${path}.fallbackRuntimeProfiles`, 'fallbackRuntimeProfiles must contain at most 3 non-empty profile IDs', 'Select up to three existing runtime profiles in order'));
    } else if (new Set(fallbacksRaw).size !== fallbacksRaw.length || typeof defaultRuntimeRaw === 'string' && fallbacksRaw.includes(defaultRuntimeRaw)) {
      errors.push(err(`${path}.fallbackRuntimeProfiles`, 'fallbackRuntimeProfiles must be unique and exclude defaultRuntime', 'Remove duplicate entries and the default runtime'));
    } else {
      fallbackRuntimeProfiles = [...fallbacksRaw];
    }
  }

  // agents sub-object
  const agentsRaw = readOwn(raw, 'agents');
  const agents: Record<string, InternalAgentBinding> = {};

  if (agentsRaw === undefined) {
    errors.push(err(`${path}.agents`, 'missing required field agents', `Add agents section with per-agent bindings: ${INTERNAL_AGENT_NAMES.join(', ')}`));
  } else if (!isRecord(agentsRaw)) {
    errors.push(err(`${path}.agents`, `agents must be an object, got ${typeof agentsRaw}`, 'Fix agents to be an object mapping agent names to bindings'));
  } else {
    for (const name of INTERNAL_AGENT_NAMES) {
      const agentRaw = readOwn(agentsRaw, name);
      if (agentRaw === undefined) {
        // Missing agents get defaults later in effective config
        continue;
      }
      const result = validateInternalAgentBinding(agentRaw, `${path}.agents.${name}`, name);
      if (result.ok) {
        agents[name] = result.value;
      } else {
        errors.push(...result.errors);
      }
    }

    // Reject unknown agent keys in agents sub-object. Keys in
    // RETIRED_AGENT_NOOP_KEYS stay tolerated as retired no-ops (PRI-819, same
    // pattern as evolutionContext): the agent had no runtime consumer, but
    // installed workspaces carry the key written by older installers —
    // accepting it keeps old configs loading and the warning keeps the
    // tolerance observable (rc-9).
    for (const key of Object.keys(agentsRaw)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      if (RETIRED_AGENT_NOOP_KEYS.has(key)) continue;
      if (!INTERNAL_AGENT_NAMES.includes(key as InternalAgentName)) {
        errors.push(err(`${path}.agents.${key}`, `unknown agent key '${key}'`, `Remove unknown agent '${key}' or use a known agent name: ${INTERNAL_AGENT_NAMES.join(', ')}`));
      }
    }
    for (const key of RETIRED_AGENT_NOOP_KEYS) {
      if (Object.hasOwn(agentsRaw, key)) {
        warnings.push(
          `${path}.agents.${key} is a retired no-op (the agent had no runtime consumer and has been removed) and is now ignored — remove it from .pd/config.yaml`,
        );
      }
    }
  }

  // Reject unknown keys at internalAgents level
  const knownTopKeys = new Set<string>(['defaultRuntime', 'agents', 'fallbackRuntimeProfiles']);
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (!knownTopKeys.has(key)) {
      errors.push(err(`${path}.${key}`, `unknown key '${key}' in internalAgents`, `Remove unknown key '${key}' from internalAgents`));
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    warnings,
    value: {
      defaultRuntime: defaultRuntimeRaw as string,
      ...(fallbackRuntimeProfiles === undefined ? {} : { fallbackRuntimeProfiles }),
      agents: agents,
    },
  };
}

// ── UI Config Validation ────────────────────────────────────────────────────

function validateUiConfig(raw: unknown, path: string): { ok: true; value: UiConfig } | { ok: false; errors: PdConfigValidationError[] } {
  const errors: PdConfigValidationError[] = [];

  if (!isRecord(raw)) {
    return { ok: false, errors: [err(path, `ui must be an object, got ${typeof raw}`, 'Fix ui to be an object with diagnostics settings')] };
  }

  const diagnosticsRaw = readOwn(raw, 'diagnostics');
  if (!isRecord(diagnosticsRaw)) {
    return { ok: false, errors: [err(`${path}.diagnostics`, `ui.diagnostics must be an object, got ${typeof diagnosticsRaw}`, 'Fix ui.diagnostics to be an object with mode field')] };
  }

  const modeRaw = readOwn(diagnosticsRaw, 'mode');
  if (modeRaw === undefined) {
    errors.push(err(`${path}.diagnostics.mode`, 'missing required field mode', `Add mode to ui.diagnostics (one of: ${VALID_DIAGNOSTICS_MODES.join(', ')})`));
  } else if (!isString(modeRaw) || !VALID_DIAGNOSTICS_MODES.includes(modeRaw as DiagnosticsMode)) {
    errors.push(err(`${path}.diagnostics.mode`, `mode must be one of: ${VALID_DIAGNOSTICS_MODES.join(', ')}, got ${safePreview(modeRaw)}`, `Fix mode to one of: ${VALID_DIAGNOSTICS_MODES.join(', ')}`));
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      diagnostics: {
        mode: modeRaw as DiagnosticsMode,
      },
    },
  };
}

// ── Workspace Config Validation ─────────────────────────────────────────────

function isAbsolutePath(p: string): boolean {
  // Windows: C:\ or C:/ or \\unc
  // POSIX: /...
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/');
}

function isWorkspaceEnvironment(value: string): value is WorkspaceEnvironment {
  return WORKSPACE_ENVIRONMENTS.some(environment => environment === value);
}

function isWorkspaceStrictness(value: string): value is NonNullable<WorkspaceConfig['strictness']> {
  return WORKSPACE_STRICTNESS_LEVELS.some(strictness => strictness === value);
}

function validateWorkspaceConfig(
  raw: unknown,
  path: string,
): { ok: true; value: WorkspaceConfig } | { ok: false; errors: PdConfigValidationError[] } {
  const errors: PdConfigValidationError[] = [];

  if (!isRecord(raw)) {
    return { ok: false, errors: [err(path, `workspace must be an object, got ${typeof raw}`, 'Fix workspace to be an object with a default field')] };
  }

  // Reject dangerous keys
  for (const dk of DANGEROUS_KEYS) {
    if (Object.hasOwn(raw, dk)) {
      return { ok: false, errors: [err(`${path}.${dk}`, `workspace contains dangerous key '${dk}'`, `Remove '${dk}' from workspace`)] };
    }
  }

  const defaultRaw = readOwn(raw, 'default');
  if (defaultRaw === undefined) {
    errors.push(err(`${path}.default`, 'workspace missing required field default', 'Add default path to workspace section (must be an absolute path)'));
  } else if (!isString(defaultRaw) || defaultRaw.length === 0) {
    errors.push(err(`${path}.default`, `workspace.default must be a non-empty string, got ${safePreview(defaultRaw)}`, 'Set workspace.default to an absolute directory path'));
  } else if (!isAbsolutePath(defaultRaw)) {
    errors.push(err(`${path}.default`, `workspace.default must be an absolute path, got "${defaultRaw}"`, 'Use an absolute path like "D:\\.openclaw\\workspace" or "/home/user/.openclaw/workspace"'));
  }

  // PRI-587: optional workspace environment classification. Absent is legal
  // (means unknown); a present value must be one of the legal enum members.
  const environmentRaw = readOwn(raw, 'environment');
  let environment: WorkspaceConfig['environment'];
  if (environmentRaw !== undefined) {
    if (isString(environmentRaw) && isWorkspaceEnvironment(environmentRaw)) {
      environment = environmentRaw;
    } else {
      errors.push(err(`${path}.environment`, `workspace.environment must be one of ${WORKSPACE_ENVIRONMENTS.join('|')}, got ${safePreview(environmentRaw)}`, `Set workspace.environment to one of ${WORKSPACE_ENVIRONMENTS.join(', ')}, or remove the key to leave the environment unknown`));
    }
  }

  const strictnessRaw = readOwn(raw, 'strictness');
  let strictness: WorkspaceConfig['strictness'];
  if (strictnessRaw !== undefined) {
    if (isString(strictnessRaw) && isWorkspaceStrictness(strictnessRaw)) {
      strictness = strictnessRaw;
    } else {
      errors.push(err(`${path}.strictness`, `workspace.strictness must be one of ${WORKSPACE_STRICTNESS_LEVELS.join('|')}, got ${safePreview(strictnessRaw)}`, `Set workspace.strictness to one of ${WORKSPACE_STRICTNESS_LEVELS.join(', ')}, or remove the key to use medium`));
    }
  }

  const auditRatioRaw = readOwn(raw, 'declarationAuditSampleRatio');
  let declarationAuditSampleRatio: WorkspaceConfig['declarationAuditSampleRatio'];
  if (auditRatioRaw !== undefined) {
    if (typeof auditRatioRaw === 'number' && Number.isFinite(auditRatioRaw) && auditRatioRaw >= 0 && auditRatioRaw <= 1) {
      declarationAuditSampleRatio = auditRatioRaw;
    } else {
      errors.push(err(`${path}.declarationAuditSampleRatio`, `workspace.declarationAuditSampleRatio must be a number from 0 to 1, got ${safePreview(auditRatioRaw)}`, 'Set workspace.declarationAuditSampleRatio to a number from 0 to 1, or remove the key to keep offline declaration audit disabled'));
    }
  }

  // Reject unknown keys in workspace section
  const knownWorkspaceKeys = new Set(['default', 'environment', 'strictness', 'declarationAuditSampleRatio']);
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (!knownWorkspaceKeys.has(key)) {
      errors.push(err(`${path}.${key}`, `unknown key '${key}' in workspace`, `Remove unknown key '${key}' from workspace`));
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // No `as` bypass (rc-2): narrow through the guard instead. Unreachable when
  // errors is empty — kept as a loud invariant rather than a cast.
  if (!isString(defaultRaw) || defaultRaw.length === 0) {
    return { ok: false, errors: [err(`${path}.default`, 'workspace.default validation invariant failed', 'Re-validate the workspace section; this error indicates a validator bug — please report it')] };
  }

  return {
    ok: true,
    value: { default: defaultRaw, ...(environment !== undefined ? { environment } : {}), ...(strictness !== undefined ? { strictness } : {}), ...(declarationAuditSampleRatio !== undefined ? { declarationAuditSampleRatio } : {}) },
  };
}

// ── Context Injection Validation ────────────────────────────────────────────

function validateContextInjectionConfig(
  raw: unknown,
  path: string,
): { ok: true; value: Partial<ContextInjectionConfig>; warnings: string[] } | { ok: false; errors: PdConfigValidationError[] } {
  const errors: PdConfigValidationError[] = [];
  const warnings: string[] = [];

  if (!isRecord(raw)) {
    return { ok: false, errors: [err(path, 'contextInjection must be an object', 'Fix contextInjection to be an object with optional thinkingOs and projectFocus fields')] };
  }

  // Reject dangerous keys
  for (const dk of DANGEROUS_KEYS) {
    if (Object.hasOwn(raw, dk)) {
      return { ok: false, errors: [err(`${path}.${dk}`, `contextInjection contains dangerous key '${dk}'`, `Remove '${dk}' from contextInjection`)] };
    }
  }

  const result: Partial<ContextInjectionConfig> = {};

  const thinkingOs = readOwn(raw, 'thinkingOs');
  if (thinkingOs !== undefined) {
    if (!isBoolean(thinkingOs)) {
      errors.push(err(`${path}.thinkingOs`, 'contextInjection.thinkingOs must be a boolean', 'Set contextInjection.thinkingOs to true or false'));
    } else {
      result.thinkingOs = thinkingOs;
    }
  }

  const projectFocus = readOwn(raw, 'projectFocus');
  if (projectFocus !== undefined) {
    if (!isString(projectFocus) || !VALID_PROJECT_FOCUS_MODES.includes(projectFocus as ProjectFocusMode)) {
      errors.push(err(`${path}.projectFocus`, `contextInjection.projectFocus must be one of: ${VALID_PROJECT_FOCUS_MODES.join(', ')}, got ${safePreview(projectFocus)}`, `Set contextInjection.projectFocus to one of: ${VALID_PROJECT_FOCUS_MODES.join(', ')}`));
    } else {
      result.projectFocus = projectFocus as ProjectFocusMode;
    }
  }

  const dualSlotAppendContext = readOwn(raw, 'dualSlotAppendContext');
  if (dualSlotAppendContext !== undefined) {
    if (
      dualSlotAppendContext !== 'off' &&
      dualSlotAppendContext !== 'shadow' &&
      dualSlotAppendContext !== 'on'
    ) {
      errors.push(err(
        `${path}.dualSlotAppendContext`,
        `contextInjection.dualSlotAppendContext must be one of: off, shadow, on, got ${safePreview(dualSlotAppendContext)}`,
        'Set contextInjection.dualSlotAppendContext to one of: off, shadow, on',
      ));
    } else {
      result.dualSlotAppendContext = dualSlotAppendContext;
    }
  }

  // Reject unknown keys. `evolutionContext` stays a known key only as a
  // tolerated legacy no-op (PRI-772): prompt assembly never consumed it, so
  // accepting it keeps old configs loading — the warning keeps the tolerance
  // observable (rc-9) instead of letting a dead key look live.
  const knownKeys = new Set(['thinkingOs', 'projectFocus', 'dualSlotAppendContext', 'evolutionContext']);
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (knownKeys.has(key)) continue;
    errors.push(err(`${path}.${key}`, `unknown key '${key}' in contextInjection`, `Remove unknown key '${key}' from contextInjection`));
  }
  if (Object.hasOwn(raw, 'evolutionContext')) {
    warnings.push(
      `${path}.evolutionContext is a retired no-op (no runtime consumer ever read it) and is now ignored — remove it from .pd/config.yaml`,
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value: result, warnings };
}

// ── Top-Level Validation ────────────────────────────────────────────────────

/**
 * Validate a parsed `.pd/config.yaml` value from unknown input.
 * Returns structured result — never throws on malformed input.
 */
export function validatePdConfig(raw: unknown): PdConfigValidationResult {
  const errors: PdConfigValidationError[] = [];
  const warnings: string[] = [];

  if (raw === null || raw === undefined) {
    return {
      ok: false,
      errors: [err('', 'config is null or undefined', 'Provide a valid .pd/config.yaml file or use defaults')],
    };
  }

  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: [err('', `config root must be an object, got ${typeof raw}`, 'Fix .pd/config.yaml to be a YAML object')],
    };
  }

  const registration = readOwn(raw, 'decisionRegistration');
  let decisionRegistration: { enabledHosts: ('codex' | 'openclaw' | 'workbuddy')[] } | undefined;
  if (Object.hasOwn(raw, 'decisionRegistration')) {
    const hosts = isRecord(registration) ? readOwn(registration, 'enabledHosts') : undefined;
    const enabledHosts: ('codex' | 'openclaw' | 'workbuddy')[] = [];
    if (isRecord(registration) && Object.keys(registration).length === 1 && Array.isArray(hosts) && hosts.length <= 3) {
      for (const host of hosts) {
        if ((host === 'codex' || host === 'openclaw' || host === 'workbuddy') && !enabledHosts.includes(host)) enabledHosts.push(host);
      }
      if (enabledHosts.length === hosts.length) decisionRegistration = { enabledHosts };
    }
    if (!decisionRegistration) {
      errors.push(err('decisionRegistration.enabledHosts', 'Invalid decision registration host list',
        'Use a unique list of codex, openclaw or workbuddy. Use [] to disable registration.'));
    }
  }

  // Reject dangerous keys at root
  for (const dk of DANGEROUS_KEYS) {
    if (Object.hasOwn(raw, dk)) {
      errors.push(err(dk, `root contains dangerous key '${dk}'`, `Remove '${dk}' from config root`));
    }
  }

  // version
  const versionRaw = readOwn(raw, 'version');
  if (versionRaw === undefined) {
    errors.push(err('version', 'missing required field version', `Add version: ${PD_CONFIG_VERSION} to config`));
  } else if (!isNumber(versionRaw) || versionRaw !== PD_CONFIG_VERSION) {
    errors.push(err('version', `version must be ${PD_CONFIG_VERSION}, got ${safePreview(versionRaw)}`, `Set version to ${PD_CONFIG_VERSION}`));
  }

  // workspace (optional)
  const workspaceRaw = readOwn(raw, 'workspace');
  let workspace: WorkspaceConfig | undefined;
  if (workspaceRaw !== undefined) {
    const wsResult = validateWorkspaceConfig(workspaceRaw, 'workspace');
    if (wsResult.ok) {
      workspace = wsResult.value;
    } else {
      errors.push(...wsResult.errors);
    }
  }

  // features
  const featuresRaw = readOwn(raw, 'features');
  const features: Record<string, FeatureFlagEntry> = {};
  if (featuresRaw === undefined) {
    errors.push(err('features', 'missing required field features', 'Add features section with prompt, code_tool_hook, defer_archive entries'));
  } else if (!isRecord(featuresRaw)) {
    errors.push(err('features', `features must be an object, got ${typeof featuresRaw}`, 'Fix features to be an object mapping flag names to {category, enabled}'));
  } else {
    for (const key of Object.keys(featuresRaw)) {
      if (DANGEROUS_KEYS.has(key)) {
        errors.push(err(`features.${key}`, `dangerous key '${key}' rejected`, `Remove '${key}' from features`));
        continue;
      }
      const flagResult = validateFeatureFlagEntry(featuresRaw[key], `features.${key}`, key);
      if (flagResult.ok) {
        features[key] = flagResult.value;
      } else {
        errors.push(...flagResult.errors);
      }
    }
  }

  // runtimeProfiles
  const profilesRaw = readOwn(raw, 'runtimeProfiles');
  const runtimeProfiles: Record<string, RuntimeProfile> = {};
  if (profilesRaw === undefined) {
    errors.push(err('runtimeProfiles', 'missing required field runtimeProfiles', 'Add runtimeProfiles section with at least one profile'));
  } else if (!isRecord(profilesRaw)) {
    errors.push(err('runtimeProfiles', `runtimeProfiles must be an object, got ${typeof profilesRaw}`, 'Fix runtimeProfiles to be an object mapping profile IDs to profile definitions'));
  } else {
    for (const key of Object.keys(profilesRaw)) {
      if (DANGEROUS_KEYS.has(key)) {
        errors.push(err(`runtimeProfiles.${key}`, `dangerous key '${key}' rejected`, `Remove '${key}' from runtimeProfiles`));
        continue;
      }
      const profileResult = validateRuntimeProfile(profilesRaw[key], `runtimeProfiles.${key}`, key);
      if (profileResult.ok) {
        runtimeProfiles[key] = profileResult.value;
        // ADR-0029: the openclaw backend is retired but still readable, so a
        // legacy profile must NOT invalidate the config. It is accepted with an
        // observable warning (rc-9) and its agents resolve to needs_setup.
        if (profileResult.value.type === 'openclaw') {
          warnings.push(`runtime profile '${key}' uses the retired 'openclaw' backend (ADR-0029): PD no longer runs internal agents through a host CLI session, so agents bound to it report needs_setup until a pi-ai profile is configured`);
        }
      } else {
        errors.push(...profileResult.errors);
      }
    }
  }

  // internalAgents
  const agentsRaw = readOwn(raw, 'internalAgents');
  let internalAgents: InternalAgentsConfig | undefined;
  if (agentsRaw === undefined) {
    errors.push(err('internalAgents', 'missing required field internalAgents', 'Add internalAgents section with defaultRuntime'));
  } else {
    const agentsResult = validateInternalAgents(agentsRaw, 'internalAgents');
    if (agentsResult.ok) {
      internalAgents = agentsResult.value;
      warnings.push(...agentsResult.warnings);
    } else {
      errors.push(...agentsResult.errors);
    }
  }

  for (const id of internalAgents?.fallbackRuntimeProfiles ?? []) {
    if (!Object.hasOwn(runtimeProfiles, id) || runtimeProfiles[id]?.type !== 'pi-ai') {
      errors.push(err('internalAgents.fallbackRuntimeProfiles', `backup profile '${id}' does not exist or is not an executable pi-ai profile`, 'Select an existing pi-ai runtime profile'));
    }
  }

  // ui
  const uiRaw = readOwn(raw, 'ui');
  let ui: UiConfig | undefined;
  if (uiRaw === undefined) {
    // ui is optional — defaults applied later
  } else {
    const uiResult = validateUiConfig(uiRaw, 'ui');
    if (uiResult.ok) {
      ui = uiResult.value;
    } else {
      errors.push(...uiResult.errors);
    }
  }

  // profile (optional — PRI-304/PRI-466)
  const profileRaw = readOwn(raw, 'profile');
  let profile: Partial<ProfileConfig> | undefined;
  if (profileRaw !== undefined) {
    const profileResult = validateProfileConfig(profileRaw);
    if (profileResult.ok) {
      profile = profileResult.value;
    } else {
      for (const pe of profileResult.errors) {
        errors.push(err(pe.path, pe.message, 'Fix profile section in .pd/config.yaml'));
      }
    }
  }

  // contextInjection (optional — PRI-xxx)
  const contextInjectionRaw = readOwn(raw, 'contextInjection');
  let contextInjection: Partial<ContextInjectionConfig> | undefined;
  if (contextInjectionRaw !== undefined) {
    const ciResult = validateContextInjectionConfig(contextInjectionRaw, 'contextInjection');
    if (ciResult.ok) {
      contextInjection = ciResult.value;
      warnings.push(...ciResult.warnings);
    } else {
      errors.push(...ciResult.errors);
    }
  }

  // reuseEvaluation (optional — PRI-917 v0.3.2 §8). Legacy configs have no
  // such section and must keep loading unchanged (zero migration); a present
  // but malformed section is a hard error, never a silent drop (rc-3).
  const reuseEvaluationRaw = readOwn(raw, 'reuseEvaluation');
  let reuseEvaluation: ReuseEvaluationConfig | undefined;
  if (reuseEvaluationRaw !== undefined) {
    if (!isRecord(reuseEvaluationRaw)) {
      errors.push(err('reuseEvaluation', `reuseEvaluation must be an object, got ${safePreview(reuseEvaluationRaw)}`, 'Set reuseEvaluation to a mapping (e.g. reuseEvaluation: { enabled: true })'));
    } else {
      for (const key of Object.keys(reuseEvaluationRaw)) {
        if (!REUSE_EVALUATION_KEYS.has(key)) {
          errors.push(err(`reuseEvaluation.${key}`, `unknown key '${key}' in reuseEvaluation`, `Remove '${key}'; only ${[...REUSE_EVALUATION_KEYS].join(', ')} are supported`));
        }
      }
      const enabledRaw = readOwn(reuseEvaluationRaw, 'enabled');
      if (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') {
        errors.push(err('reuseEvaluation.enabled', `enabled must be a boolean, got ${safePreview(enabledRaw)}`, 'Set reuseEvaluation.enabled to true or false'));
      }
      const reuseProfileRaw = readOwn(reuseEvaluationRaw, 'runtimeProfile');
      if (reuseProfileRaw !== undefined && (typeof reuseProfileRaw !== 'string' || reuseProfileRaw.trim() === '')) {
        errors.push(err('reuseEvaluation.runtimeProfile', `runtimeProfile must be a non-empty string, got ${safePreview(reuseProfileRaw)}`, 'Set reuseEvaluation.runtimeProfile to a runtimeProfiles id, or remove the key to fall back to internalAgents.defaultRuntime'));
      }
      const timeoutRaw = readOwn(reuseEvaluationRaw, 'timeoutMs');
      if (timeoutRaw !== undefined && (!isNumber(timeoutRaw) || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0)) {
        errors.push(err('reuseEvaluation.timeoutMs', `timeoutMs must be a positive number of milliseconds, got ${safePreview(timeoutRaw)}`, 'Set reuseEvaluation.timeoutMs to a positive integer (e.g. 60000), or remove the key to use the profile timeout'));
      }
      if (errors.every((e) => !e.path.startsWith('reuseEvaluation'))) {
        reuseEvaluation = {
          enabled: enabledRaw === undefined ? true : enabledRaw as boolean,
          ...(typeof reuseProfileRaw === 'string' && reuseProfileRaw.trim() !== '' ? { runtimeProfile: reuseProfileRaw } : {}),
          ...(isNumber(timeoutRaw) && timeoutRaw > 0 ? { timeoutMs: timeoutRaw } : {}),
        };
      }
    }
  }

  // promptBudget (optional — PRI-1020). Legacy configs have no such section
  // and must keep loading unchanged (zero migration); a present but malformed
  // section is a hard error, never a silent drop (rc-3). Values reuse the
  // budget policy's plausibility bounds so a declared window can never look
  // confirmed here while the policy would reject it.
  const promptBudgetRaw = readOwn(raw, 'promptBudget');
  let promptBudget: PromptBudgetConfig | undefined;
  if (promptBudgetRaw !== undefined) {
    if (!isRecord(promptBudgetRaw)) {
      errors.push(err('promptBudget', `promptBudget must be an object, got ${safePreview(promptBudgetRaw)}`, 'Set promptBudget to a mapping (e.g. promptBudget: { declaredContextWindowTokens: 262144 })'));
    } else {
      for (const key of Object.keys(promptBudgetRaw)) {
        if (!PROMPT_BUDGET_KEYS.has(key)) {
          errors.push(err(`promptBudget.${key}`, `unknown key '${key}' in promptBudget`, `Remove '${key}'; only ${[...PROMPT_BUDGET_KEYS].join(', ')} are supported`));
        }
      }
      const declaredWindowRaw = readOwn(promptBudgetRaw, 'declaredContextWindowTokens');
      if (declaredWindowRaw !== undefined && !isValidDeclaredWindowValue(declaredWindowRaw)) {
        errors.push(err('promptBudget.declaredContextWindowTokens', `declaredContextWindowTokens must be an integer between ${MIN_PLAUSIBLE_CONTEXT_WINDOW_TOKENS} and ${MAX_PLAUSIBLE_CONTEXT_WINDOW_TOKENS}, got ${safePreview(declaredWindowRaw)}`, 'Set promptBudget.declaredContextWindowTokens to the model context window in tokens (e.g. 262144), or remove the key'));
      }
      const hostsRaw = readOwn(promptBudgetRaw, 'hosts');
      if (hostsRaw !== undefined) {
        if (!isRecord(hostsRaw)) {
          errors.push(err('promptBudget.hosts', `hosts must be an object, got ${safePreview(hostsRaw)}`, `Set promptBudget.hosts to a mapping keyed by ${PROMPT_BUDGET_HOST_KINDS.join(', ')}`));
        } else {
          for (const [hostKey, hostValue] of Object.entries(hostsRaw)) {
            if (!(PROMPT_BUDGET_HOST_KINDS as readonly string[]).includes(hostKey)) {
              errors.push(err(`promptBudget.hosts.${hostKey}`, `unknown host '${hostKey}' in promptBudget.hosts`, `Only ${PROMPT_BUDGET_HOST_KINDS.join(', ')} are supported`));
            } else if (!isValidDeclaredWindowValue(hostValue)) {
              errors.push(err(`promptBudget.hosts.${hostKey}`, `host window must be an integer between ${MIN_PLAUSIBLE_CONTEXT_WINDOW_TOKENS} and ${MAX_PLAUSIBLE_CONTEXT_WINDOW_TOKENS}, got ${safePreview(hostValue)}`, `Set promptBudget.hosts.${hostKey} to the model context window in tokens (e.g. 262144), or remove the key`));
            }
          }
        }
      }
      if (errors.every((e) => !e.path.startsWith('promptBudget'))) {
        promptBudget = {
          ...(isValidDeclaredWindowValue(declaredWindowRaw) ? { declaredContextWindowTokens: declaredWindowRaw } : {}),
          ...(isRecord(hostsRaw) && Object.keys(hostsRaw).length > 0
            ? { hosts: Object.fromEntries(Object.entries(hostsRaw).filter(([k, v]) => (PROMPT_BUDGET_HOST_KINDS as readonly string[]).includes(k) && isValidDeclaredWindowValue(v))) }
            : {}),
        };
      }
    }
  }

  // trajectoryRetention (optional — SPEC-PD-TR-001). Shape only: types and the
  // closed key set. Range policy (e.g. retentionDays 1..6 ⇒ delete nothing) is
  // resolved by `resolveTrajectoryRetentionPolicy`, because a well-typed but
  // dangerous value must degrade the sweep, not invalidate the whole config.
  const trajectoryRetentionRaw = readOwn(raw, 'trajectoryRetention');
  let trajectoryRetention: TrajectoryRetentionConfig | undefined;
  if (trajectoryRetentionRaw !== undefined) {
    if (!isRecord(trajectoryRetentionRaw)) {
      errors.push(err('trajectoryRetention', `trajectoryRetention must be an object, got ${safePreview(trajectoryRetentionRaw)}`, 'Set trajectoryRetention to a mapping (e.g. trajectoryRetention: { retentionDays: 90 })'));
    } else {
      for (const key of Object.keys(trajectoryRetentionRaw)) {
        if (!TRAJECTORY_RETENTION_KEYS.has(key)) {
          errors.push(err(`trajectoryRetention.${key}`, `unknown key '${key}' in trajectoryRetention`, `Remove '${key}'; only ${[...TRAJECTORY_RETENTION_KEYS].join(', ')} are supported`));
        }
      }
      const enabledRaw = readOwn(trajectoryRetentionRaw, 'enabled');
      if (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') {
        errors.push(err('trajectoryRetention.enabled', `enabled must be a boolean, got ${safePreview(enabledRaw)}`, 'Set trajectoryRetention.enabled to true or false'));
      }
      const integerFields = ['retentionDays', 'intervalHours', 'batchSize', 'runBudgetMs'] as const;
      const integers: Partial<Record<(typeof integerFields)[number], number>> = {};
      for (const field of integerFields) {
        const value = readOwn(trajectoryRetentionRaw, field);
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isInteger(value)) {
          errors.push(err(`trajectoryRetention.${field}`, `${field} must be an integer, got ${safePreview(value)}`, `Set trajectoryRetention.${field} to a whole number, or remove the key`));
          continue;
        }
        integers[field] = value;
      }
      if (errors.every((error) => !error.path.startsWith('trajectoryRetention'))) {
        trajectoryRetention = {
          ...(typeof enabledRaw === 'boolean' ? { enabled: enabledRaw } : {}),
          ...(integers.retentionDays === undefined ? {} : { retentionDays: integers.retentionDays }),
          ...(integers.intervalHours === undefined ? {} : { intervalHours: integers.intervalHours }),
          ...(integers.batchSize === undefined ? {} : { batchSize: integers.batchSize }),
          ...(integers.runBudgetMs === undefined ? {} : { runBudgetMs: integers.runBudgetMs }),
        };
      }
    }
  }

  // principles (optional — PRI-336). Must survive validation into the returned
  // PdConfig: `principles.outputLanguage` is the canonical language SSOT that
  // loadPdConfigForPlugin consumers (prompt injection, principle generation)
  // read from effective config. Dropping it here silently disabled the SSOT.
  const principlesRaw = readOwn(raw, 'principles');
  let principles: PrinciplesConfig | undefined;
  if (principlesRaw !== undefined) {
    if (!isRecord(principlesRaw)) {
      errors.push(err('principles', `principles must be an object, got ${safePreview(principlesRaw)}`, 'Set principles to a mapping (e.g. principles: { outputLanguage: zh-CN })'));
    } else {
      // Closed-world section: a key nothing reads must fail loud, not vanish.
      for (const key of Object.keys(principlesRaw)) {
        if (DANGEROUS_KEYS.has(key)) continue;
        if (!Object.hasOwn(PRINCIPLES_FIELDS, key)) {
          errors.push(err(`principles.${key}`, `unknown key '${key}' in principles`, `Remove unknown key '${key}' from principles; only ${Object.keys(PRINCIPLES_FIELDS).join(', ')} is supported`));
        }
      }
      const outputLanguageRaw = Object.hasOwn(principlesRaw, 'outputLanguage') ? principlesRaw.outputLanguage : undefined;
      if (outputLanguageRaw === undefined) {
        principles = {};
      } else if (isValidOutputLanguage(outputLanguageRaw)) {
        principles = { outputLanguage: outputLanguageRaw };
      } else {
        errors.push(err('principles.outputLanguage', `outputLanguage must be one of ${VALID_OUTPUT_LANGUAGES.join(', ')}, got ${safePreview(outputLanguageRaw)}`, `Set principles.outputLanguage to one of: ${VALID_OUTPUT_LANGUAGES.join(', ')}`));
      }
    }
  }

  // adaptiveActivation (optional — PRI-1182). Absent keeps the Adaptive path
  // at `needs_setup` and Native unchanged. A present but malformed section is
  // a hard error (rc-3), never a silent Native fallback with a misleading
  // "ready" config.
  const adaptiveRaw = readOwn(raw, 'adaptiveActivation');
  let adaptiveActivation: AdaptiveActivationConfig | undefined;
  if (adaptiveRaw !== undefined) {
    if (!isRecord(adaptiveRaw)) {
      errors.push(err('adaptiveActivation', `adaptiveActivation must be an object, got ${safePreview(adaptiveRaw)}`, 'Set adaptiveActivation to a mapping (e.g. adaptiveActivation: { endpoint: https://…, model: …, apiKeyEnv: … })'));
    } else {
      for (const key of Object.keys(adaptiveRaw)) {
        if (!ADAPTIVE_ACTIVATION_KEYS.has(key)) {
          errors.push(err(`adaptiveActivation.${key}`, `unknown key '${key}' in adaptiveActivation`, `Remove '${key}'; only ${[...ADAPTIVE_ACTIVATION_KEYS].join(', ')} are supported`));
        }
      }
      // Catalog mode (pi-ai catalog borrowing): `catalogProvider` selects a
      // pi-ai builtin provider whose classifier catalog ships the decision
      // model. It is ORTHOGONAL to `provider` (the OpenRouter upstream-routing
      // lock label) and replaces the endpoint/apiKeyEnv pair: the endpoint is
      // derived from the catalog (`${baseUrl}/systemone`) and the credential
      // env falls back to the catalog's default variable. Legacy mode (no
      // catalogProvider) keeps the exact historical contract: endpoint +
      // model + apiKeyEnv required, https-only, fail loud.
      const catalogProviderRaw = readOwn(adaptiveRaw, 'catalogProvider');
      const catalogProviderIsString = typeof catalogProviderRaw === 'string' && catalogProviderRaw.trim() !== '';
      const catalogProviderValid = catalogProviderRaw === undefined || catalogProviderIsString;
      if (catalogProviderRaw !== undefined && !catalogProviderValid) {
        errors.push(err('adaptiveActivation.catalogProvider', `catalogProvider must be a non-empty string when present, got ${safePreview(catalogProviderRaw)}`, 'Set adaptiveActivation.catalogProvider to a pi-ai builtin provider id that ships a decision-model catalog (e.g. openrouter), or remove it and use the legacy endpoint form'));
      }
      const catalogMode = catalogProviderIsString;
      const endpointRaw = readOwn(adaptiveRaw, 'endpoint');
      const endpointIsHttpsString = typeof endpointRaw === 'string' && isHttpsUrl(endpointRaw);
      // One source of truth per mode: catalog mode derives the endpoint and
      // REJECTS a hand-written one (conflict); legacy mode requires https.
      const endpointValid = catalogMode ? endpointRaw === undefined : endpointIsHttpsString;
      if (catalogMode && !endpointValid) {
        errors.push(err('adaptiveActivation.endpoint', 'endpoint cannot be combined with catalogProvider — the endpoint is derived from the pi-ai classifier catalog; keep only one of the two', 'Remove adaptiveActivation.endpoint (catalog mode derives it) or remove adaptiveActivation.catalogProvider (legacy mode)'));
      } else if (!catalogMode && !endpointValid) {
        errors.push(err('adaptiveActivation.endpoint', `endpoint must be an https URL, got ${safePreview(endpointRaw)}`, 'Set adaptiveActivation.endpoint to the Decisions endpoint URL (https://…)'));
      }
      const modelRaw = readOwn(adaptiveRaw, 'model');
      const modelIsString = typeof modelRaw === 'string' && modelRaw.trim() !== '';
      const modelValid = modelIsString;
      if (!modelValid) {
        errors.push(err('adaptiveActivation.model', `model must be a non-empty string, got ${safePreview(modelRaw)}`, 'Set adaptiveActivation.model to the decision model id'));
      }
      // Catalog hit: a catalogProvider that does not ship this model in the
      // pi-ai classifier catalog fails loud — never a silent pass-through.
      const catalogHitValid =
        !catalogMode ||
        (modelValid && findClassifierModel(catalogProviderRaw, (modelRaw).trim()) !== undefined);
      if (catalogMode && modelValid && !catalogHitValid) {
        errors.push(err('adaptiveActivation.catalogProvider', `catalogProvider ${safePreview(catalogProviderRaw)} does not ship decision model ${safePreview(modelRaw)} in the pi-ai classifier catalog`, 'Use a provider/model pair that exists in the catalog, or switch to the legacy endpoint form'));
      }
      const apiKeyEnvRaw = readOwn(adaptiveRaw, 'apiKeyEnv');
      const apiKeyEnvIsString = typeof apiKeyEnvRaw === 'string' && apiKeyEnvRaw.trim() !== '';
      let apiKeyEnvValid: boolean;
      let resolvedApiKeyEnv: string | undefined;
      if (catalogMode) {
        // Explicit env name wins; an ABSENT apiKeyEnv falls back to the
        // catalog default; a PRESENT-but-invalid one is a hard error —
        // silently substituting the default would violate the fail-loud
        // bar this validator applies everywhere else (and in legacy mode).
        if (apiKeyEnvRaw !== undefined && !apiKeyEnvIsString) {
          apiKeyEnvValid = false;
          errors.push(err('adaptiveActivation.apiKeyEnv', `apiKeyEnv must be a non-empty string when present, got ${safePreview(apiKeyEnvRaw)}; omit it to use the pi-ai catalog default for this provider`, 'Set adaptiveActivation.apiKeyEnv to the environment VARIABLE NAME holding the key, or remove it to use the catalog default'));
        } else if (apiKeyEnvIsString) {
          resolvedApiKeyEnv = apiKeyEnvRaw;
          apiKeyEnvValid = true;
        } else {
          const catalogDefaultEnv = classifierDefaultApiKeyEnv(catalogProviderRaw);
          if (catalogDefaultEnv === undefined) {
            apiKeyEnvValid = false;
            errors.push(err('adaptiveActivation.apiKeyEnv', `apiKeyEnv is required for catalogProvider ${safePreview(catalogProviderRaw)}: the pi-ai catalog declares no default credential variable for this provider`, 'Set adaptiveActivation.apiKeyEnv to the environment VARIABLE NAME holding the key'));
          } else {
            resolvedApiKeyEnv = catalogDefaultEnv;
            apiKeyEnvValid = true;
          }
        }
      } else {
        if (apiKeyEnvIsString) {
          apiKeyEnvValid = true;
          // Alias-narrowed to string by the apiKeyEnvIsString typeof check;
          // no cast needed (review P3-3).
          resolvedApiKeyEnv = apiKeyEnvRaw;
        } else {
          apiKeyEnvValid = false;
          errors.push(err('adaptiveActivation.apiKeyEnv', `apiKeyEnv must be a non-empty string, got ${safePreview(apiKeyEnvRaw)}`, 'Set adaptiveActivation.apiKeyEnv to the environment VARIABLE NAME holding the key'));
        }
      }
      const providerRaw = readOwn(adaptiveRaw, 'provider');
      const providerValid = providerRaw === undefined
        || (typeof providerRaw === 'string' && providerRaw.trim() !== '');
      if (!providerValid) {
        errors.push(err('adaptiveActivation.provider', `provider must be a non-empty string when present, got ${safePreview(providerRaw)}`, 'Remove adaptiveActivation.provider or set it to the provider label (e.g. Respan)'));
      }
      // Exact response-model allowlist. Present = an answer whose `model` is not
      // one of these exact strings is rejected, so a same-prefix slug with an
      // unregistered date never passes.
      const responseModelsRaw = readOwn(adaptiveRaw, 'responseModels');
      let responseModelsValid = true;
      if (responseModelsRaw !== undefined) {
        responseModelsValid = Array.isArray(responseModelsRaw)
          && responseModelsRaw.length > 0
          && responseModelsRaw.every((item) => typeof item === 'string' && item.trim() !== '');
        if (!responseModelsValid) {
          errors.push(err('adaptiveActivation.responseModels', `responseModels must be a non-empty array of non-empty strings, got ${safePreview(responseModelsRaw)}`, 'Set adaptiveActivation.responseModels to the exact response model ids the endpoint may return'));
        }
      }
      const replaceableRaw = readOwn(adaptiveRaw, 'replaceableActivationIds');
      const replaceableIds = Array.isArray(replaceableRaw)
        ? replaceableRaw.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.trim() === id)
        : [];
      if (replaceableRaw !== undefined && (!Array.isArray(replaceableRaw)
        || replaceableIds.length !== replaceableRaw.length || new Set(replaceableIds).size !== replaceableIds.length)) {
        errors.push(err('adaptiveActivation.replaceableActivationIds', 'replaceableActivationIds must be an array of distinct, non-empty activation IDs', 'Use exact prompt activation IDs or remove the field to keep additive-only assembly'));
      }
      // PRI-1196: selection timing is a closed enum. Absent = 'sync' (the
      // historical behavior), so every existing workspace keeps its mode.
      const timingRaw = readOwn(adaptiveRaw, 'timing');
      const timingValid = timingRaw === undefined || timingRaw === 'sync' || timingRaw === 'background';
      if (!timingValid) {
        errors.push(err('adaptiveActivation.timing', `timing must be 'sync' or 'background' when present, got ${safePreview(timingRaw)}`, "Set adaptiveActivation.timing to 'sync' (decide before the first request) or 'background' (send Native first, append at a later in-turn request)"));
      }
      // Principle Context egress consent (SPEC v1.1 §9.1): a plain boolean.
      // Absent keeps the default (false — nothing is read or sent); a present
      // non-boolean is a hard config error, never a silent false.
      const sendPrincipleContextRaw = readOwn(adaptiveRaw, 'sendPrincipleContext');
      const sendPrincipleContextValid = sendPrincipleContextRaw === undefined
        || typeof sendPrincipleContextRaw === 'boolean';
      if (!sendPrincipleContextValid) {
        errors.push(err('adaptiveActivation.sendPrincipleContext', `sendPrincipleContext must be a boolean (true/false) when present, got ${safePreview(sendPrincipleContextRaw)}`, 'Set adaptiveActivation.sendPrincipleContext to true to authorize sending the Principle Context to the Decisions endpoint, or remove it / set false to keep it local (default)'));
      }
      const timingValue: 'sync' | 'background' | undefined =
        timingRaw === 'sync' || timingRaw === 'background'
          ? (timingRaw)
          : undefined;
      const sharedExtras = {
        ...(replaceableIds.length > 0 ? { replaceableActivationIds: replaceableIds } : {}),
        ...(typeof providerRaw === 'string' ? { provider: providerRaw.trim() } : {}),
        ...(Array.isArray(responseModelsRaw) && responseModelsValid
          ? { responseModels: responseModelsRaw.map((item) => (item as string).trim()) }
          : {}),
        ...(timingValue !== undefined ? { timing: timingValue } : {}),
        ...(typeof sendPrincipleContextRaw === 'boolean' ? { sendPrincipleContext: sendPrincipleContextRaw } : {}),
      };
      const sectionCommonValid =
        providerValid && responseModelsValid && timingValid && sendPrincipleContextValid
        && errors.every((e) => !e.path.startsWith('adaptiveActivation'));
      if (catalogMode) {
        const catalogProviderValue = catalogProviderIsString ? (catalogProviderRaw).trim() : undefined;
        const modelValue = modelIsString ? (modelRaw).trim() : undefined;
        const apiKeyEnvValue = apiKeyEnvValid && resolvedApiKeyEnv !== undefined ? resolvedApiKeyEnv.trim() : undefined;
        if (catalogProviderValue !== undefined && modelValue !== undefined && apiKeyEnvValue !== undefined
          && catalogHitValid && sectionCommonValid) {
          adaptiveActivation = {
            catalogProvider: catalogProviderValue,
            model: modelValue,
            apiKeyEnv: apiKeyEnvValue,
            ...sharedExtras,
          };
        }
      } else if (sectionCommonValid && endpointValid && modelValid && apiKeyEnvValid) {
        const endpointValue = endpointIsHttpsString ? (endpointRaw).trim() : undefined;
        const modelValue = modelIsString ? (modelRaw).trim() : undefined;
        const apiKeyEnvValue = apiKeyEnvIsString ? (apiKeyEnvRaw).trim() : undefined;
        if (endpointValue !== undefined && modelValue !== undefined && apiKeyEnvValue !== undefined) {
          adaptiveActivation = {
            endpoint: endpointValue,
            model: modelValue,
            apiKeyEnv: apiKeyEnvValue,
            ...sharedExtras,
          };
        }
      }
    }
  }

  // idleAudit (optional — R5 Idle Turn Audit tuning). Shape only: numeric
  // fields are passed through and host-runtime clamps them to safe ranges.
  const idleAuditRaw = readOwn(raw, 'idleAudit');
  let idleAudit: IdleAuditConfig | undefined;
  if (idleAuditRaw !== undefined) {
    if (!isRecord(idleAuditRaw)) {
      errors.push(err('idleAudit', `idleAudit must be an object, got ${safePreview(idleAuditRaw)}`, 'Set idleAudit to a mapping of numeric tuning fields, or remove it'));
    } else {
      for (const key of Object.keys(idleAuditRaw)) {
        if (!IDLE_AUDIT_KEYS.has(key)) {
          errors.push(err(`idleAudit.${key}`, `unknown key '${key}' in idleAudit`, `Remove '${key}'; only ${[...IDLE_AUDIT_KEYS].join(', ')} are supported`));
        }
      }
      const values: IdleAuditConfig = {};
      for (const field of IDLE_AUDIT_KEYS) {
        const value = readOwn(idleAuditRaw, field);
        if (value === undefined) continue;
        if (!isNumber(value) || !Number.isFinite(value)) {
          errors.push(err(`idleAudit.${field}`, `${field} must be a finite number, got ${safePreview(value)}`, `Set idleAudit.${field} to a number, or remove the key`));
          continue;
        }
        (values as Record<string, number>)[field] = value;
      }
      if (errors.every((e) => !e.path.startsWith('idleAudit'))) {
        idleAudit = values;
      }
    }
  }

  // sessionSelection (optional — opt-in session-level async principle selection).
  const sessionSelectionRaw = readOwn(raw, 'sessionSelection');
  let sessionSelection: PdConfig['sessionSelection'];
  if (sessionSelectionRaw !== undefined) {
    if (!isRecord(sessionSelectionRaw)) {
      errors.push(err('sessionSelection', `sessionSelection must be an object, got ${safePreview(sessionSelectionRaw)}`, 'Set sessionSelection to a configuration object, or remove it'));
    } else {
      for (const key of Object.keys(sessionSelectionRaw)) {
        if (!SESSION_SELECTION_KEYS.has(key)) {
          errors.push(err(`sessionSelection.${key}`, `unknown key '${key}' in sessionSelection`, `Remove '${key}'; only ${[...SESSION_SELECTION_KEYS].join(', ')} are supported`));
        }
      }
      const next: NonNullable<PdConfig['sessionSelection']> = {};
      const enabledVal = readOwn(sessionSelectionRaw, 'enabled');
      if (enabledVal !== undefined) {
        if (typeof enabledVal !== 'boolean') {
          errors.push(err('sessionSelection.enabled', `enabled must be a boolean, got ${safePreview(enabledVal)}`, 'Set sessionSelection.enabled to true or false'));
        } else {
          next.enabled = enabledVal;
        }
      }
      const backendVal = readOwn(sessionSelectionRaw, 'backend');
      if (backendVal !== undefined) {
        if (
          backendVal !== 'decisions'
          && backendVal !== 'local_llm'
          && backendVal !== 'local_lexical'
          && backendVal !== 'local_symbolic'
        ) {
          errors.push(err('sessionSelection.backend', `backend must be 'decisions', 'local_llm', 'local_lexical', or 'local_symbolic', got ${safePreview(backendVal)}`, "Set sessionSelection.backend to 'decisions', 'local_llm', 'local_lexical', or 'local_symbolic'"));
        } else {
          next.backend = backendVal;
        }
      }
      for (const strField of ['endpoint', 'model', 'apiKeyEnv', 'provider'] as const) {
        const val = readOwn(sessionSelectionRaw, strField);
        if (val === undefined) continue;
        if (typeof val !== 'string' || val.trim().length === 0) {
          errors.push(err(`sessionSelection.${strField}`, `${strField} must be a non-empty string, got ${safePreview(val)}`, `Set sessionSelection.${strField} to a non-empty string, or remove it`));
        } else if (strField === 'endpoint') {
          const trimmed = val.trim();
          let validHttpUrl: boolean;
          try {
            const parsed = new URL(trimmed);
            validHttpUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
          } catch {
            validHttpUrl = false;
          }
          if (!validHttpUrl) {
            errors.push(err('sessionSelection.endpoint', `endpoint must be a valid http:// or https:// URL, got ${safePreview(val)}`, 'Set sessionSelection.endpoint to a valid http:// or https:// URL, or remove it'));
          } else {
            next.endpoint = trimmed;
          }
        } else {
          next[strField] = val.trim();
        }
      }
      const alwaysOnVal = readOwn(sessionSelectionRaw, 'alwaysOnPrincipleIds');
      if (alwaysOnVal !== undefined) {
        if (!Array.isArray(alwaysOnVal) || !alwaysOnVal.every((item) => typeof item === 'string' && item.trim().length > 0)) {
          errors.push(err('sessionSelection.alwaysOnPrincipleIds', 'alwaysOnPrincipleIds must be an array of non-empty strings', 'Set sessionSelection.alwaysOnPrincipleIds to a list of principle IDs, or remove it'));
        } else {
          next.alwaysOnPrincipleIds = alwaysOnVal.map((item) => item.trim());
        }
      }
      const thresholdVal = readOwn(sessionSelectionRaw, 'relevanceThreshold');
      if (thresholdVal !== undefined) {
        if (!isNumber(thresholdVal) || !Number.isFinite(thresholdVal) || thresholdVal < 0 || thresholdVal > 1) {
          errors.push(err('sessionSelection.relevanceThreshold', `relevanceThreshold must be a number in [0, 1], got ${safePreview(thresholdVal)}`, 'Set sessionSelection.relevanceThreshold between 0 and 1'));
        } else {
          next.relevanceThreshold = thresholdVal;
        }
      }
      const passthroughVal = readOwn(sessionSelectionRaw, 'passthroughMaxItems');
      if (passthroughVal !== undefined) {
        if (!isNumber(passthroughVal) || !Number.isInteger(passthroughVal) || passthroughVal < 0) {
          errors.push(err('sessionSelection.passthroughMaxItems', `passthroughMaxItems must be a non-negative integer, got ${safePreview(passthroughVal)}`, 'Set sessionSelection.passthroughMaxItems to an integer >= 0'));
        } else {
          next.passthroughMaxItems = passthroughVal;
        }
      }
      const maxDynamicItemsVal = readOwn(sessionSelectionRaw, 'maxDynamicItems');
      if (maxDynamicItemsVal !== undefined) {
        if (!isNumber(maxDynamicItemsVal) || !Number.isInteger(maxDynamicItemsVal) || maxDynamicItemsVal < 1 || maxDynamicItemsVal > 20) {
          errors.push(err('sessionSelection.maxDynamicItems', `maxDynamicItems must be an integer in [1, 20], got ${safePreview(maxDynamicItemsVal)}`, 'Set sessionSelection.maxDynamicItems to an integer between 1 and 20'));
        } else {
          next.maxDynamicItems = maxDynamicItemsVal;
        }
      }
      const persistentVal = readOwn(sessionSelectionRaw, 'persistentCache');
      if (persistentVal !== undefined) {
        if (typeof persistentVal !== 'boolean') {
          errors.push(err('sessionSelection.persistentCache', `persistentCache must be a boolean, got ${safePreview(persistentVal)}`, 'Set sessionSelection.persistentCache to true or false'));
        } else {
          next.persistentCache = persistentVal;
        }
      }
      for (const msField of ['requestTimeoutMs', 'backgroundWaveTimeoutMs'] as const) {
        const val = readOwn(sessionSelectionRaw, msField);
        if (val === undefined) continue;
        if (!isNumber(val) || !Number.isInteger(val) || val < 100) {
          errors.push(err(`sessionSelection.${msField}`, `${msField} must be an integer >= 100, got ${safePreview(val)}`, `Set sessionSelection.${msField} to an integer >= 100`));
        } else {
          next[msField] = val;
        }
      }
      if (errors.every((e) => !e.path.startsWith('sessionSelection'))) {
        sessionSelection = next;
      }
    }
  }

  // spiralBrake (optional — SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2).
  const spiralBrakeRaw = readOwn(raw, 'spiralBrake');
  let spiralBrake: PdSpiralBrakeConfig | undefined;
  if (spiralBrakeRaw !== undefined) {
    if (!isRecord(spiralBrakeRaw)) {
      errors.push(err('spiralBrake', `spiralBrake must be an object, got ${safePreview(spiralBrakeRaw)}`, 'Set spiralBrake to a mapping (e.g. spiralBrake: { mode: shadow })'));
    } else {
      for (const key of Object.keys(spiralBrakeRaw)) {
        if (!SPIRAL_BRAKE_KEYS.has(key)) {
          errors.push(err(`spiralBrake.${key}`, `unknown key '${key}' in spiralBrake`, `Remove '${key}'; only ${[...SPIRAL_BRAKE_KEYS].join(', ')} are supported`));
        }
      }
      const next: PdSpiralBrakeConfig = {};
      const modeVal = readOwn(spiralBrakeRaw, 'mode');
      if (modeVal !== undefined) {
        if (modeVal !== 'off' && modeVal !== 'shadow' && modeVal !== 'remind') {
          errors.push(err('spiralBrake.mode', `mode must be one of ${VALID_SPIRAL_BRAKE_MODES.join(', ')}, got ${safePreview(modeVal)}`, `Set spiralBrake.mode to one of: ${VALID_SPIRAL_BRAKE_MODES.join(', ')} ('block' is not permitted)`));
        } else {
          next.mode = modeVal;
        }
      }
      const riskThresholdVal = readOwn(spiralBrakeRaw, 'riskThreshold');
      if (riskThresholdVal !== undefined) {
        if (!isNumber(riskThresholdVal) || !Number.isFinite(riskThresholdVal) || riskThresholdVal < -1 || riskThresholdVal > 5) {
          errors.push(err('spiralBrake.riskThreshold', `riskThreshold must be a finite number in [-1, 5], got ${safePreview(riskThresholdVal)}`, 'Set spiralBrake.riskThreshold between -1 and 5 (default 0)'));
        } else {
          next.riskThreshold = riskThresholdVal;
        }
      }
      const cooldownVal = readOwn(spiralBrakeRaw, 'cooldownCalls');
      if (cooldownVal !== undefined) {
        if (!isNumber(cooldownVal) || !Number.isInteger(cooldownVal) || cooldownVal < 1 || cooldownVal > 50) {
          errors.push(err('spiralBrake.cooldownCalls', `cooldownCalls must be an integer in [1, 50], got ${safePreview(cooldownVal)}`, 'Set spiralBrake.cooldownCalls to an integer between 1 and 50 (default 5)'));
        } else {
          next.cooldownCalls = cooldownVal;
        }
      }
      if (errors.every((e) => !e.path.startsWith('spiralBrake'))) {
        spiralBrake = next;
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  if (!internalAgents) {
    return { ok: false, errors: [err('internalAgents', 'internalAgents validation unexpectedly failed', 'Check internalAgents configuration')] };
  }

  const config: PdConfig = {
    version: PD_CONFIG_VERSION,
    ...(workspace ? { workspace } : {}),
    features,
    runtimeProfiles,
    internalAgents,
    ui: ui ?? { diagnostics: { mode: 'simple' } },
    ...(principles ? { principles } : {}),
    ...(reuseEvaluation ? { reuseEvaluation } : {}),
    ...(adaptiveActivation ? { adaptiveActivation } : {}),
    ...(decisionRegistration ? { decisionRegistration } : {}),
    ...(promptBudget ? { promptBudget } : {}),
    ...(trajectoryRetention ? { trajectoryRetention } : {}),
    ...(profile ? { profile } : {}),
    ...(contextInjection ? { contextInjection } : {}),
    ...(idleAudit ? { idleAudit } : {}),
    ...(sessionSelection ? { sessionSelection } : {}),
    ...(spiralBrake ? { spiralBrake } : {}),
  };

  return { ok: true, value: config, warnings };
}
