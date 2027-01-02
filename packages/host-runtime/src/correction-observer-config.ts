import {
  INTERNAL_AGENT_NAMES,
  resolveRuntimeConfigForAgent,
  isRuntimeConfigError,
  pdProviderCredentials,
  type RuntimeConfig,
  type InternalAgentName,
} from '@principles/core/runtime';
import {
  loadPdConfigForPlugin,
  type PluginConfigLoadResult,
} from './pd-config.js';

export type ObserverReadiness = 'disabled' | 'needs_setup' | 'ready' | 'not_ready' | 'config_malformed';

export interface ObserverConfigResult {
  enabled: boolean;
  readiness: ObserverReadiness;
  source: string;
  reason: string;
  nextAction: string;
  runtimeProfileId: string | null;
  runtimeProfileType: string | null;
  apiKeyEnv: string | null;
  apiKeyPresent: boolean;
  provider: string | null;
  model: string | null;
  timeoutMs: number | null;
  /** PRI-788 G3: profile 的 maxTokens（思考型本地模型需要显式大 token 预算） */
  maxTokens: number | null;
  baseUrl: string | null;
  fallbackProfiles?: RuntimeConfig['fallbackProfiles'];
  configErrors?: PluginConfigLoadResult['errors'];
}

function base(result: PluginConfigLoadResult): Pick<ObserverConfigResult, 'source'> {
  return { source: result.source };
}

function emptyRuntime(): Pick<ObserverConfigResult, 'runtimeProfileId' | 'runtimeProfileType' | 'apiKeyEnv' | 'apiKeyPresent' | 'provider' | 'model' | 'timeoutMs' | 'maxTokens' | 'baseUrl'> {
  return { runtimeProfileId: null, runtimeProfileType: null, apiKeyEnv: null, apiKeyPresent: false, provider: null, model: null, timeoutMs: null, maxTokens: null, baseUrl: null };
}

function isInternalAgentName(value: string): value is InternalAgentName {
  return INTERNAL_AGENT_NAMES.some((name) => name === value);
}

export function resolveObserverConfig(
  workspaceDir: string,
  observerAgentName: string,
): ObserverConfigResult {
  const result = loadPdConfigForPlugin(workspaceDir);
  if (!result.ok) {
    return {
      enabled: false, readiness: 'config_malformed', ...base(result), ...emptyRuntime(),
      reason: `Config validation failed: ${result.errors.map((error) => error.reason).join('; ')}`,
      nextAction: result.errors[0]?.nextAction ?? 'Fix .pd/config.yaml and retry', configErrors: result.errors,
    };
  }
  const {config} = result.effective;
  if (!isInternalAgentName(observerAgentName)) {
    return { enabled: false, readiness: 'needs_setup', ...base(result), ...emptyRuntime(), reason: `Unknown agent name '${observerAgentName}'`, nextAction: `Use one of the known agent names: ${INTERNAL_AGENT_NAMES.join(', ')}` };
  }
  const agent = config.internalAgents.agents[observerAgentName];
  if (!agent?.enabled) {
    return { enabled: false, readiness: 'disabled', ...base(result), ...emptyRuntime(), reason: `internalAgents.agents.${observerAgentName}.enabled is false`, nextAction: `Enable the agent in .pd/config.yaml — internalAgents > agents > ${observerAgentName} > enabled: true` };
  }
  const runtimeProfileId = agent.runtimeProfile ?? config.internalAgents.defaultRuntime;
  const profile = config.runtimeProfiles[runtimeProfileId];
  if (!profile) {
    return { enabled: true, readiness: 'needs_setup', ...base(result), ...emptyRuntime(), runtimeProfileId, reason: `Runtime profile '${runtimeProfileId}' not found in .pd/config.yaml`, nextAction: `Add runtime profile '${runtimeProfileId}' to .pd/config.yaml runtimeProfiles` };
  }
  if (profile.type !== 'pi-ai') {
    return { enabled: true, readiness: 'needs_setup', ...base(result), ...emptyRuntime(), runtimeProfileId, runtimeProfileType: profile.type, provider: profile.provider ?? null, model: profile.model ?? null, reason: `Runtime profile '${runtimeProfileId}' has retired type '${profile.type}' (ADR-0029: pi-ai only). Observers require a pi-ai profile with an API key.`, nextAction: `Configure a pi-ai runtime profile for ${observerAgentName} in .pd/config.yaml (e.g., add a pi-ai profile with provider, model, and apiKeyEnv)` };
  }
  const apiKeyEnv = profile.apiKeyEnv ?? null;
  if (!apiKeyEnv) {
    return { enabled: true, readiness: 'needs_setup', ...base(result), ...emptyRuntime(), runtimeProfileId, runtimeProfileType: profile.type, provider: profile.provider ?? null, model: profile.model ?? null, timeoutMs: profile.timeoutMs ?? null, maxTokens: profile.maxTokens ?? null, baseUrl: profile.baseUrl ?? null, reason: `pi-ai profile '${runtimeProfileId}' missing apiKeyEnv`, nextAction: `Add apiKeyEnv to runtime profile '${runtimeProfileId}' in .pd/config.yaml` };
  }
  // Same env-first/file-second lookup as the PiAi adapter. Keep only presence;
  // the adapter independently resolves the current secret at dispatch time.
  const apiKeyPresent = pdProviderCredentials.resolve(apiKeyEnv).value !== null;
  const resolved = resolveRuntimeConfigForAgent(result.effective, observerAgentName, { getEnvVar: name => process.env[name] });
  if (isRuntimeConfigError(resolved)) {
    return { enabled: true, readiness: 'needs_setup', ...base(result), runtimeProfileId, runtimeProfileType: profile.type, apiKeyEnv, apiKeyPresent, provider: profile.provider ?? null, model: profile.model ?? null, timeoutMs: profile.timeoutMs ?? null, maxTokens: profile.maxTokens ?? null, baseUrl: profile.baseUrl ?? null, reason: resolved.message, nextAction: resolved.nextAction };
  }
  const { fallbackProfiles } = resolved;
  if (!apiKeyPresent && !fallbackProfiles?.length) {
    // A key could be removed between the two reads. Do not pretend readiness.
    return { enabled: true, readiness: 'needs_setup', ...base(result), runtimeProfileId, runtimeProfileType: profile.type, apiKeyEnv, apiKeyPresent, provider: profile.provider ?? null, model: profile.model ?? null, timeoutMs: profile.timeoutMs ?? null, maxTokens: profile.maxTokens ?? null, baseUrl: profile.baseUrl ?? null, reason: `No API key for '${apiKeyEnv}' in env or ~/.pd/credentials.yaml`, nextAction: `Save an API key for '${apiKeyEnv}' in the PD Console, or set the environment variable` };
  }
  return { enabled: true, readiness: 'not_ready', ...base(result), runtimeProfileId, runtimeProfileType: profile.type, apiKeyEnv, apiKeyPresent, ...(fallbackProfiles?.length ? { fallbackProfiles } : {}), provider: profile.provider ?? null, model: profile.model ?? null, timeoutMs: profile.timeoutMs ?? null, maxTokens: profile.maxTokens ?? null, baseUrl: profile.baseUrl ?? null, reason: `pi-ai profile configured with apiKeyEnv='${apiKeyEnv}' (${apiKeyPresent ? 'key present' : 'backup route configured'}); runtime availability unknown`, nextAction: 'Run pd runtime probe to verify end-to-end connectivity' };
}
