/**
 * Workspace entries, readiness, runtime profiles, feature flags, provider presets and credentials.
 *
 * One domain slice of the validators barrel: ../validators.ts owns the module's
 * Runtime Contract rules and re-exports everything here, so consumers keep
 * importing from `../validators.js`.
 */

import { isBoolean, isNumber, isObject, isString, readNullableString, validateArray } from './primitives.js';

// ── Workspace validators ──────────────────────────────────────────────────────

interface WorkspaceConfigData {
  workspaceName: string;
  enabled: boolean;
  displayName: string | null;
  syncEnabled: boolean;
}

function validateWorkspaceConfig(v: unknown): WorkspaceConfigData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'workspaceName') || !isString(v.workspaceName)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  const displayName = readNullableString(v, 'displayName');
  if (!displayName.valid) return null;
  if (!Object.hasOwn(v, 'syncEnabled') || !isBoolean(v.syncEnabled)) return null;
  return {
    workspaceName: v.workspaceName,
    enabled: v.enabled,
    displayName: displayName.value,
    syncEnabled: v.syncEnabled,
  };
}

export interface WorkspaceEntryData {
  name: string;
  path: string;
  lastSync: string | null;
  config: WorkspaceConfigData | null;
}

export function validateWorkspaceEntry(v: unknown): WorkspaceEntryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'name') || !isString(v.name)) return null;
  if (!Object.hasOwn(v, 'path') || !isString(v.path)) return null;
  const lastSync = readNullableString(v, 'lastSync');
  if (!lastSync.valid) return null;

  let config: WorkspaceConfigData | null = null;
  if (Object.hasOwn(v, 'config') && v.config !== null) {
    config = validateWorkspaceConfig(v.config);
    if (config === null) return null;
  }

  return {
    name: v.name,
    path: v.path,
    lastSync: lastSync.value,
    config,
  };
}

export function validateWorkspaceList(v: unknown): WorkspaceEntryData[] | null {
  return validateArray(v, validateWorkspaceEntry);
}

export interface RemovedEnvelopeData {
  removed: string;
}

export function validateRemovedEnvelope(v: unknown): RemovedEnvelopeData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'removed') || !isString(v.removed)) return null;
  return { removed: v.removed };
}

export interface SyncResultData {
  success: boolean;
  syncedAt: string;
}

export function validateSyncResult(v: unknown): SyncResultData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'success') || !isBoolean(v.success)) return null;
  if (!Object.hasOwn(v, 'syncedAt') || !isString(v.syncedAt)) return null;
  return { success: v.success, syncedAt: v.syncedAt };
}

// ── Config / Control Center validators ────────────────────────────────────────

export type ReadinessStatus = 'ready' | 'not_ready' | 'needs_setup' | 'disabled' | 'unknown';

function validateReadinessStatus(v: unknown): ReadinessStatus | null {
  switch (v) {
    case 'ready': case 'not_ready': case 'needs_setup': case 'disabled': case 'unknown':
      return v;
    default:
      return null;
  }
}

export interface RedactedRuntimeProfileSummaryData {
  id: string;
  type: string;
  label: string;
  apiKeyEnv?: string;
  provider?: string;
  model?: string;
  /** Custom endpoint override (a URL, never a credential). */
  baseUrl?: string;
  readiness: ReadinessStatus;
}

function validateRuntimeProfileSummary(v: unknown): RedactedRuntimeProfileSummaryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'type') || !isString(v.type)) return null;
  if (!Object.hasOwn(v, 'label') || !isString(v.label)) return null;
  if (Object.hasOwn(v, 'apiKeyEnv') && !isString(v.apiKeyEnv)) return null;
  if (Object.hasOwn(v, 'provider') && !isString(v.provider)) return null;
  if (Object.hasOwn(v, 'model') && !isString(v.model)) return null;
  if (Object.hasOwn(v, 'baseUrl') && !isString(v.baseUrl)) return null;
  if (!Object.hasOwn(v, 'readiness')) return null;
  const readiness = validateReadinessStatus(v.readiness);
  if (readiness === null) return null;
  return {
    id: v.id, type: v.type, label: v.label,
    ...(Object.hasOwn(v, 'apiKeyEnv') && isString(v.apiKeyEnv) ? { apiKeyEnv: v.apiKeyEnv } : {}),
    ...(Object.hasOwn(v, 'provider') && isString(v.provider) ? { provider: v.provider } : {}),
    ...(Object.hasOwn(v, 'model') && isString(v.model) ? { model: v.model } : {}),
    ...(Object.hasOwn(v, 'baseUrl') && isString(v.baseUrl) ? { baseUrl: v.baseUrl } : {}),
    readiness,
  };
}

export interface RedactedFeatureSummaryData {
  id: string;
  category: string;
  enabled: boolean;
}

function validateFeatureSummary(v: unknown): RedactedFeatureSummaryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'category') || !isString(v.category)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  return { id: v.id, category: v.category, enabled: v.enabled };
}

export interface RedactedAgentSummaryData {
  name: string;
  enabled: boolean;
  runtimeProfileId: string;
  runtimeProfileLabel: string;
  readiness: ReadinessStatus;
}

function validateAgentSummary(v: unknown): RedactedAgentSummaryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'name') || !isString(v.name)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  if (!Object.hasOwn(v, 'runtimeProfileId') || !isString(v.runtimeProfileId)) return null;
  if (!Object.hasOwn(v, 'runtimeProfileLabel') || !isString(v.runtimeProfileLabel)) return null;
  if (!Object.hasOwn(v, 'readiness')) return null;
  const readiness = validateReadinessStatus(v.readiness);
  if (readiness === null) return null;
  return { name: v.name, enabled: v.enabled, runtimeProfileId: v.runtimeProfileId, runtimeProfileLabel: v.runtimeProfileLabel, readiness };
}

interface ConfigErrorData {
  path: string;
  reason: string;
  nextAction: string;
}

function validateConfigError(v: unknown): ConfigErrorData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'path') || !isString(v.path)) return null;
  if (!Object.hasOwn(v, 'reason') || !isString(v.reason)) return null;
  if (!Object.hasOwn(v, 'nextAction') || !isString(v.nextAction)) return null;
  return { path: v.path, reason: v.reason, nextAction: v.nextAction };
}

export type ConfigSource = 'defaults' | 'user_config';

function validateConfigSource(v: unknown): ConfigSource | null {
  switch (v) {
    case 'defaults': case 'user_config':
      return v;
    default:
      return null;
  }
}

export interface ConfigSummaryWorkspaceIdentity {
  /** Absolute path of the workspace this console is bound to — the answer to
   * "which room am I in" (incident 2026-12-15). */
  dir: string;
  name: string;
  /** true = conversations observed; false = provably none; null = cannot tell. */
  hasConversationActivity: boolean | null;
}

export interface FallbackRuntimeProfilesUpdateData {
  fallbackRuntimeProfiles: string[];
}

export function validateFallbackRuntimeProfilesUpdate(v: unknown): FallbackRuntimeProfilesUpdateData | null {
  if (!isObject(v) || !Object.hasOwn(v, 'fallbackRuntimeProfiles') || !Array.isArray(v.fallbackRuntimeProfiles)) return null;
  const ids = validateArray(v.fallbackRuntimeProfiles, (item): string | null => typeof item === 'string' && item.length > 0 ? item : null);
  if (ids === null || ids.length > 3 || new Set(ids).size !== ids.length) return null;
  return { fallbackRuntimeProfiles: ids };
}

export interface ConfigSummaryData {
  version: number;
  source: ConfigSource;
  features: RedactedFeatureSummaryData[];
  runtimeProfiles: RedactedRuntimeProfileSummaryData[];
  defaultRuntime: string;
  fallbackRuntimeProfiles: string[];
  agents: RedactedAgentSummaryData[];
  ui: { diagnostics: { mode: string } };
  warnings: string[];
  errors?: ConfigErrorData[];
  workspace?: ConfigSummaryWorkspaceIdentity;
}

export function validateConfigSummary(v: unknown): ConfigSummaryData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'version') || !isNumber(v.version)) return null;
  if (!Object.hasOwn(v, 'source')) return null;
  const source = validateConfigSource(v.source);
  if (source === null) return null;
  if (!Object.hasOwn(v, 'features') || !Array.isArray(v.features)) return null;
  if (!Object.hasOwn(v, 'runtimeProfiles') || !Array.isArray(v.runtimeProfiles)) return null;
  if (!Object.hasOwn(v, 'defaultRuntime') || !isString(v.defaultRuntime)) return null;
  if (!Object.hasOwn(v, 'agents') || !Array.isArray(v.agents)) return null;
  if (!Object.hasOwn(v, 'ui') || !isObject(v.ui)) return null;
  if (!Object.hasOwn(v, 'warnings') || !Array.isArray(v.warnings)) return null;

  const features = validateArray(v.features, validateFeatureSummary);
  if (features === null) return null;
  const runtimeProfiles = validateArray(v.runtimeProfiles, validateRuntimeProfileSummary);
  if (runtimeProfiles === null) return null;
  const fallbackRuntimeProfiles = validateFallbackRuntimeProfilesUpdate({
    fallbackRuntimeProfiles: Object.hasOwn(v, 'fallbackRuntimeProfiles') ? v.fallbackRuntimeProfiles : [],
  });
  if (fallbackRuntimeProfiles === null) return null;
  const agents = validateArray(v.agents, validateAgentSummary);
  if (agents === null) return null;
  const warnings = validateArray(v.warnings, (el): string | null => isString(el) ? el : null);
  if (warnings === null) return null;

  // ui.diagnostics.mode
  const { ui } = v;
  if (!Object.hasOwn(ui, 'diagnostics') || !isObject(ui.diagnostics)) return null;
  if (!Object.hasOwn(ui.diagnostics, 'mode') || !isString(ui.diagnostics.mode)) return null;

  let errors: ConfigErrorData[] | undefined;
  if (Object.hasOwn(v, 'errors') && Array.isArray(v.errors)) {
    errors = validateArray(v.errors, validateConfigError) ?? undefined;
  }

  // Workspace identity is optional on the wire: the field was added after the
  // summary contract and a degraded identity read must never take the whole
  // summary (and with it feature flags) down — the shell degrades to hiding
  // the badge instead.
  let workspace: ConfigSummaryWorkspaceIdentity | undefined;
  if (Object.hasOwn(v, 'workspace') && isObject(v.workspace)) {
    const w = v.workspace;
    const activity: unknown = w.hasConversationActivity;
    if (
      Object.hasOwn(w, 'dir') && isString(w.dir) &&
      Object.hasOwn(w, 'name') && isString(w.name) &&
      (isBoolean(activity) || activity === null)
    ) {
      workspace = {
        dir: w.dir,
        name: w.name,
        hasConversationActivity: activity,
      };
    }
  }

  return {
    version: v.version, source, features, runtimeProfiles,
    defaultRuntime: v.defaultRuntime, fallbackRuntimeProfiles: fallbackRuntimeProfiles.fallbackRuntimeProfiles, agents,
    ui: { diagnostics: { mode: ui.diagnostics.mode } },
    warnings, errors,
    ...(workspace !== undefined ? { workspace } : {}),
  };
}

export interface ConfigCatalogData {
  profiles: RedactedRuntimeProfileSummaryData[];
  errors?: ConfigErrorData[];
}

export function validateConfigCatalog(v: unknown): ConfigCatalogData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'profiles') || !Array.isArray(v.profiles)) return null;
  const profiles = validateArray(v.profiles, validateRuntimeProfileSummary);
  if (profiles === null) return null;

  let errors: ConfigErrorData[] | undefined;
  if (Object.hasOwn(v, 'errors') && Array.isArray(v.errors)) {
    errors = validateArray(v.errors, validateConfigError) ?? undefined;
  }

  return { profiles, errors };
}

export interface AgentBindingUpdateData {
  agent: string;
  runtimeProfile: string;
  enabled: boolean;
}

export function validateAgentBindingUpdate(v: unknown): AgentBindingUpdateData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'agent') || !isString(v.agent)) return null;
  if (!Object.hasOwn(v, 'runtimeProfile') || !isString(v.runtimeProfile)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  return { agent: v.agent, runtimeProfile: v.runtimeProfile, enabled: v.enabled };
}

// ── Feature Flag Update (spec 2026-06-27 §13.5) ──────────────────────────────

export interface FeatureFlagUpdateData {
  feature: string;
  enabled: boolean;
}

export function validateFeatureFlagUpdate(v: unknown): FeatureFlagUpdateData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'feature') || !isString(v.feature)) return null;
  if (!Object.hasOwn(v, 'enabled') || !isBoolean(v.enabled)) return null;
  return { feature: v.feature, enabled: v.enabled };
}

export interface ReadinessCheckData {
  agent: string;
  readiness: ReadinessStatus;
  profileId: string;
  profileLabel: string;
  reason?: string;
  nextAction?: string;
}

export function validateReadinessCheck(v: unknown): ReadinessCheckData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'agent') || !isString(v.agent)) return null;
  if (!Object.hasOwn(v, 'readiness')) return null;
  const readiness = validateReadinessStatus(v.readiness);
  if (readiness === null) return null;
  if (!Object.hasOwn(v, 'profileId') || !isString(v.profileId)) return null;
  if (!Object.hasOwn(v, 'profileLabel') || !isString(v.profileLabel)) return null;

  const result: ReadinessCheckData = { agent: v.agent, readiness, profileId: v.profileId, profileLabel: v.profileLabel };
  if (Object.hasOwn(v, 'reason') && isString(v.reason)) result.reason = v.reason;
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) result.nextAction = v.nextAction;
  return result;
}

export interface DefaultRuntimeUpdateData {
  defaultRuntime: string;
}

export function validateDefaultRuntimeUpdate(v: unknown): DefaultRuntimeUpdateData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'defaultRuntime') || !isString(v.defaultRuntime)) return null;
  return { defaultRuntime: v.defaultRuntime };
}

// ── Runtime Profile mutation (POST/PATCH/DELETE /api/config/profiles) ──────

/**
 * Response shape for create/update/delete runtime profile endpoints.
 *
 * Server returns `{ profileId: string, profile: { type, provider?, model?, ... } }`.
 * We validate the contract fields (profileId + profile.type) loudly and accept
 * the rest of the profile object as a string-indexed record, since the patch
 * surface is open (timeoutMs, maxRetries, baseUrl, source, etc.). The page only
 * needs profileId to confirm the target; it re-fetches the catalog for display.
 *
 * rc-1: input treated as unknown.
 * rc-2: no `as` bypass — uses Object.hasOwn + typeof guards.
 * rc-3: profileId + profile.type are required and fail loud.
 * rc-5: Object.hasOwn for untrusted keys.
 */
export interface RuntimeProfileMutationData {
  profileId: string;
  profile: {
    type: string;
    [key: string]: unknown;
  };
}

export function validateRuntimeProfileMutation(v: unknown): RuntimeProfileMutationData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'profileId') || !isString(v.profileId)) return null;
  if (!Object.hasOwn(v, 'profile') || !isObject(v.profile)) return null;
  const {profile} = v;
  if (!Object.hasOwn(profile, 'type') || !isString(profile.type)) return null;
  // Bind narrowed string to a local so the return literal keeps `type: string`
  // (spreading a Record<string, unknown> alone would widen `type` back to unknown).
  const profileType: string = profile.type;
  return { profileId: v.profileId, profile: { ...profile, type: profileType } };
}

// ── Provider presets / local credentials (PRI-1213) ──────────────────────────

export interface ProviderModelPresetData {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
}

function validateProviderModelPreset(v: unknown): ProviderModelPresetData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'name') || !isString(v.name)) return null;
  if (!Object.hasOwn(v, 'api') || !isString(v.api)) return null;
  if (!Object.hasOwn(v, 'baseUrl') || !isString(v.baseUrl)) return null;
  if (!Object.hasOwn(v, 'contextWindow') || !isNumber(v.contextWindow)) return null;
  if (!Object.hasOwn(v, 'maxTokens') || !isNumber(v.maxTokens)) return null;
  if (!Object.hasOwn(v, 'reasoning') || !isBoolean(v.reasoning)) return null;
  return {
    id: v.id,
    name: v.name,
    api: v.api,
    baseUrl: v.baseUrl,
    contextWindow: v.contextWindow,
    maxTokens: v.maxTokens,
    reasoning: v.reasoning,
  };
}

export interface ProviderPresetData {
  id: string;
  api: string;
  baseUrl: string;
  models: ProviderModelPresetData[];
}

function validateProviderPreset(v: unknown): ProviderPresetData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'api') || !isString(v.api)) return null;
  if (!Object.hasOwn(v, 'baseUrl') || !isString(v.baseUrl)) return null;
  if (!Object.hasOwn(v, 'models') || !Array.isArray(v.models)) return null;
  const models = validateArray(v.models, validateProviderModelPreset);
  if (models === null) return null;
  return { id: v.id, api: v.api, baseUrl: v.baseUrl, models };
}

export interface ProviderCatalogData {
  providers: ProviderPresetData[];
}

export function validateProviderCatalog(v: unknown): ProviderCatalogData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'providers') || !Array.isArray(v.providers)) return null;
  const providers = validateArray(v.providers, validateProviderPreset);
  if (providers === null) return null;
  return { providers };
}

export type CredentialSourceData = 'env' | 'file' | 'none';

export interface CredentialStatusData {
  envName: string;
  configured: boolean;
  source: CredentialSourceData;
  /** Server-computed last four characters. The key itself never reaches the UI. */
  last4?: string;
  error?: string;
  filePermissions?: 'restricted' | 'best_effort';
  /** Malformed entries ignored when the server read the file. */
  skippedMalformedEntries?: number;
  envOverridesFile?: boolean;
  removed?: boolean;
}

function validateCredentialSource(v: unknown): CredentialSourceData | null {
  switch (v) {
    case 'env':
    case 'file':
    case 'none':
      return v;
    default:
      return null;
  }
}

export function validateCredentialStatus(v: unknown): CredentialStatusData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'envName') || !isString(v.envName)) return null;
  if (!Object.hasOwn(v, 'configured') || !isBoolean(v.configured)) return null;
  if (!Object.hasOwn(v, 'source')) return null;
  const source = validateCredentialSource(v.source);
  if (source === null) return null;
  const result: CredentialStatusData = {
    envName: v.envName,
    configured: v.configured,
    source,
  };
  if (Object.hasOwn(v, 'last4') && isString(v.last4)) result.last4 = v.last4;
  if (Object.hasOwn(v, 'error') && isString(v.error)) result.error = v.error;
  if (Object.hasOwn(v, 'envOverridesFile') && isBoolean(v.envOverridesFile)) {
    result.envOverridesFile = v.envOverridesFile;
  }
  if (Object.hasOwn(v, 'removed') && isBoolean(v.removed)) result.removed = v.removed;
  if (v.filePermissions === 'restricted' || v.filePermissions === 'best_effort') {
    result.filePermissions = v.filePermissions;
  }
  if (
    Object.hasOwn(v, 'skippedMalformedEntries') &&
    typeof v.skippedMalformedEntries === 'number' &&
    Number.isInteger(v.skippedMalformedEntries) &&
    v.skippedMalformedEntries >= 0
  ) {
    result.skippedMalformedEntries = v.skippedMalformedEntries;
  }
  return result;
}

export type ConnectionProbeKindData =
  | 'ok'
  | 'missing_credential'
  | 'invalid_target'
  | 'invalid_credential'
  | 'network'
  | 'upstream';

export interface ConnectionProbeData {
  ok: boolean;
  kind: ConnectionProbeKindData;
  stage: 'target' | 'credential' | 'models' | 'chat';
  httpStatus?: number;
  message: string;
  nextAction?: string;
  latencyMs: number;
}

function validateProbeKind(v: unknown): ConnectionProbeKindData | null {
  switch (v) {
    case 'ok':
    case 'missing_credential':
    case 'invalid_target':
    case 'invalid_credential':
    case 'network':
    case 'upstream':
      return v;
    default:
      return null;
  }
}

function validateProbeStage(v: unknown): ConnectionProbeData['stage'] | null {
  switch (v) {
    case 'target':
    case 'credential':
    case 'models':
    case 'chat':
      return v;
    default:
      return null;
  }
}

export function validateConnectionProbe(v: unknown): ConnectionProbeData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'ok') || !isBoolean(v.ok)) return null;
  if (!Object.hasOwn(v, 'kind')) return null;
  const kind = validateProbeKind(v.kind);
  if (kind === null) return null;
  if (!Object.hasOwn(v, 'stage')) return null;
  const stage = validateProbeStage(v.stage);
  if (stage === null) return null;
  if (!Object.hasOwn(v, 'message') || !isString(v.message)) return null;
  if (!Object.hasOwn(v, 'latencyMs') || !isNumber(v.latencyMs)) return null;
  const result: ConnectionProbeData = {
    ok: v.ok,
    kind,
    stage,
    message: v.message,
    latencyMs: v.latencyMs,
  };
  if (Object.hasOwn(v, 'httpStatus') && isNumber(v.httpStatus)) result.httpStatus = v.httpStatus;
  if (Object.hasOwn(v, 'nextAction') && isString(v.nextAction)) result.nextAction = v.nextAction;
  return result;
}

// ── Health check validator ────────────────────────────────────────────────────

interface HealthCheckItemData {
  id: string;
  name: string;
  status: string;
  message: string;
  lastCheck: string;
}

function validateHealthCheckItem(v: unknown): HealthCheckItemData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'id') || !isString(v.id)) return null;
  if (!Object.hasOwn(v, 'name') || !isString(v.name)) return null;
  if (!Object.hasOwn(v, 'status') || !isString(v.status)) return null;
  if (!Object.hasOwn(v, 'message') || !isString(v.message)) return null;
  if (!Object.hasOwn(v, 'lastCheck') || !isString(v.lastCheck)) return null;
  return { id: v.id, name: v.name, status: v.status, message: v.message, lastCheck: v.lastCheck };
}

export interface ConfigReadinessData {
  checks: HealthCheckItemData[];
  generatedAt: string;
}

export function validateConfigReadiness(v: unknown): ConfigReadinessData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'checks') || !Array.isArray(v.checks)) return null;
  if (!Object.hasOwn(v, 'generatedAt') || !isString(v.generatedAt)) return null;
  const checks = validateArray(v.checks, validateHealthCheckItem);
  if (checks === null) return null;
  return { checks, generatedAt: v.generatedAt };
}

// ── Session Selection Always-On Pins (SPEC-PD-EVOLUTIONARY-PRINCIPLE-DELIVERY-001 §6.3) ──

export interface AlwaysOnPinsViewData {
  alwaysOnPrincipleIds: string[];
  softLimit: number;
}

export function validateAlwaysOnPinsView(v: unknown): AlwaysOnPinsViewData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'alwaysOnPrincipleIds') || !Array.isArray(v.alwaysOnPrincipleIds)) return null;
  const alwaysOnPrincipleIds = validateArray(v.alwaysOnPrincipleIds, (el): string | null =>
    isString(el) && el.trim().length > 0 ? el.trim() : null,
  );
  if (alwaysOnPrincipleIds === null) return null;
  if (!Object.hasOwn(v, 'softLimit') || !isNumber(v.softLimit) || !Number.isInteger(v.softLimit) || v.softLimit < 1) {
    return null;
  }
  return { alwaysOnPrincipleIds, softLimit: v.softLimit };
}

export interface AlwaysOnPinMutationData {
  principleId: string;
  pinned: boolean;
  alwaysOnPrincipleIds: string[];
  softLimit: number;
  softLimitExceeded: boolean;
}

export function validateAlwaysOnPinMutation(v: unknown): AlwaysOnPinMutationData | null {
  if (!isObject(v)) return null;
  if (!Object.hasOwn(v, 'principleId') || !isString(v.principleId) || v.principleId.trim().length === 0) return null;
  if (!Object.hasOwn(v, 'pinned') || !isBoolean(v.pinned)) return null;
  if (!Object.hasOwn(v, 'alwaysOnPrincipleIds') || !Array.isArray(v.alwaysOnPrincipleIds)) return null;
  const alwaysOnPrincipleIds = validateArray(v.alwaysOnPrincipleIds, (el): string | null =>
    isString(el) && el.trim().length > 0 ? el.trim() : null,
  );
  if (alwaysOnPrincipleIds === null) return null;
  if (!Object.hasOwn(v, 'softLimit') || !isNumber(v.softLimit) || !Number.isInteger(v.softLimit) || v.softLimit < 1) {
    return null;
  }
  if (!Object.hasOwn(v, 'softLimitExceeded') || !isBoolean(v.softLimitExceeded)) return null;
  return {
    principleId: v.principleId.trim(),
    pinned: v.pinned,
    alwaysOnPrincipleIds,
    softLimit: v.softLimit,
    softLimitExceeded: v.softLimitExceeded,
  };
}
