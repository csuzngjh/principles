/**
 * PD Config Module — PRI-304
 *
 * Public API for the PD-owned config contract.
 */

// Types
export type {
  PdConfigVersion,
  FeatureCategory,
  FeatureFlagEntry,
  FeatureFlagSource,
  RuntimeProfileType,
  OpenClawRuntimeProfile,
  PdLocalRuntimeProfile,
  RuntimeProfile,
  PiAiOutputPathStrategy,
  InternalAgentName,
  InternalAgentBinding,
  InternalAgentsConfig,
  DiagnosticsMode,
  UiConfig,
  WorkspaceConfig,
  WorkspaceEnvironment,
  IdleAuditConfig,
  ReuseEvaluationConfig,
  PromptBudgetConfig,
  PromptBudgetHostKind,
  PdConfig,
  PdConfigValidationError,
  PdConfigValidationResultOk,
  PdConfigValidationResultErr,
  PdConfigValidationResult,
  EffectivePdConfig,
  RedactedRuntimeProfileSummary,
  RedactedAgentSummary,
  RedactedFeatureSummary,
  RedactedPdConfigSummary,
  // PRI-304 Profile types
  
  // Context Injection types
  ProjectFocusMode,
  ContextInjectionConfig,
  // SPEC-PD-SYMBOLIC-DECISION-LAYER-001 spiralBrake
  SpiralBrakeMode,
  PdSpiralBrakeConfig,
} from './pd-config-types.js';

export {
  PD_CONFIG_VERSION,
  VALID_FEATURE_CATEGORIES,
  VALID_PROFILE_TYPES,
  VALID_PI_AI_OUTPUT_PATH_STRATEGIES,
  INTERNAL_AGENT_NAMES,
  VALID_DIAGNOSTICS_MODES,
  DANGEROUS_KEYS,
  // PRI-587 Workspace environment enum
  WORKSPACE_ENVIRONMENTS,
  // PRI-1020 prompt-budget host kinds
  PROMPT_BUDGET_HOST_KINDS,
  // PRI-304 Enums
  
} from './pd-config-types.js';

// Validation
export {
  validatePdConfig,
} from './pd-config-validate.js';

// Profile validation — PRI-304
export {
  validateProfileConfig,
} from './pd-validate-profile.js';

// Profile defaults — PRI-304
export {
  PROFILE_DEFAULTS,
  resolveProfile,
} from './pd-profile-constants.js';

// Defaults
export {
  DEFAULT_FEATURE_FLAGS,
  DEFAULT_RUNTIME_PROFILE_ID,
  DEFAULT_RUNTIME_PROFILE,
  DEFAULT_UI,
  DEFAULT_REUSE_EVALUATION,
  DEFAULT_CONTEXT_INJECTION,
  getDefaultInternalAgents,
  getDefaultPdConfig,
} from './pd-config-defaults.js';

// Effective config
export {
  computeEffectivePdConfig,
  operatorDeclaredContextWindow,
} from './pd-config-effective.js';

// Redaction
export {
  redactPdConfig,
  redactConfigValue,
} from './pd-config-redaction.js';

// Feature flags
export type {
  EffectiveFeatureFlag,
  FeatureFlagsResult,
} from './pd-config-feature-flags.js';

export {
  MVP_CHANNEL_IDS,
  computeFeatureFlagsFromConfig,
  isFeatureEnabled,
  getEnabledFlagIds,
} from './pd-config-feature-flags.js';

// Agent runtime binding — PRI-306
export type {
  AgentRuntimeBindingOk,
  AgentRuntimeBindingErr,
  AgentRuntimeBindingResult,
  AgentRuntimeReadinessResult,
  PiAiAdapterConfigResult,
} from './pd-config-agent-binding.js';

export {
  resolveAgentRuntimeBinding,
  checkAgentRuntimeReadiness,
  createAdapterConfigFromProfile,
} from './pd-config-agent-binding.js';

// Provider credentials — PRI-1213 (local file + env-first resolution)
export type {
  CredentialSource,
  CredentialFilePermissions,
  CredentialEntry,
  ResolvedCredential,
  CredentialStatus,
  CredentialWriteResult,
  CredentialDeleteResult,
} from './pd-credentials.js';

export {
  PD_CREDENTIALS_SCHEMA_VERSION,
  PD_CREDENTIALS_DIR_NAME,
  PD_CREDENTIALS_FILE_NAME,
  defaultCredentialsHomeDir,
  credentialsFilePath,
  isValidCredentialEnvName,
  maskCredentialValue,
  resolveProviderApiKey,
  getCredentialStatus,
  saveProviderApiKey,
  deleteProviderApiKey,
  redactSecretsFromText,
  pdProviderCredentials,
} from './pd-credentials.js';

// Execution timing contract — SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §5.1
export type { ExecutionTiming, ExecutionTimingInput } from './execution-timing.js';
export {
  DEFAULT_EXECUTION_TIMING,
  deriveHeartbeatIntervalMs,
  resolveExecutionTiming,
} from './execution-timing.js';
