/**
 * PD-Owned Config Contract — PRI-304
 *
 * Pure types and constants for `.pd/config.yaml`.
 * No I/O — YAML loading lives in pd-cli / plugin boundary.
 *
 * ADR-0016: PD owns exactly one user config file.
 * .pd/feature-flags.yaml is retired into this contract.
 * .state/workflows.yaml is not a compatibility input.
 * PD does not own provider secrets.
 */

// ── Config Version ──────────────────────────────────────────────────────────

export const PD_CONFIG_VERSION = 1;
export type PdConfigVersion = 1;

// ── Feature Flag Category ───────────────────────────────────────────────────

export const VALID_FEATURE_CATEGORIES = ['core', 'quiet', 'gone', 'legacy_retire'] as const;
export type FeatureCategory = (typeof VALID_FEATURE_CATEGORIES)[number];

// ── Feature Flag Override Source (PRI-637) ──────────────────────────────────
//
// Provenance of a feature flag override entry in `.pd/config.yaml`. This is
// the minimal fact needed for lifecycle decisions — no setBy/setAt/version.
//
// - `owner`  — an authenticated Owner action created/edited this override
//              (currently the Console feature-flag toggle). STRONG signal: the
//              only value backed by machine evidence of Owner intent.
//              Graduation / cleanup must never remove it.
// - `system` — PD machinery originally created this override (installer
//              template, `pd runtime init`, host-flag migration). It is an
//              ORIGIN HINT ONLY: it does NOT prove the current value was not
//              later edited by an Owner. Direct `.pd/config.yaml` editing is a
//              supported path ("Edit to configure feature flags…"), so a
//              system entry may carry Owner intent by the time it is read.
//              Normalization keyed on this label therefore requires preview /
//              explicit Owner confirmation — it is NEVER an automatic
//              deterministic-delete license.
// - absent   — LEGACY_UNKNOWN. The entry predates provenance. Per PRI-637 it
//              MUST NOT be auto-normalized or guessed from its boolean alone:
//              preserve uncertainty instead of inventing provenance. An
//              explicit future Owner action converts it to `owner`.
export const FEATURE_FLAG_SOURCES = ['owner', 'system'] as const;
export type FeatureFlagSource = (typeof FEATURE_FLAG_SOURCES)[number];

// ── Feature Flag Entry ──────────────────────────────────────────────────────

export interface FeatureFlagEntry {
  category: FeatureCategory;
  enabled: boolean;
  /** PRI-637 override provenance. Absent = LEGACY_UNKNOWN. */
  source?: FeatureFlagSource;
}

// ── Runtime Profile Types ───────────────────────────────────────────────────
//
// 'pi-ai' is the only runtime backend PD selects or writes (ADR-0029).
// 'openclaw' remains in this list as READ-ONLY LEGACY so that an existing
// `.pd/config.yaml` keeps validating instead of being rejected wholesale; a
// profile of this type still parses and still gets redacted, but its agents
// resolve to needs_setup and no PD writer produces new ones.
export const VALID_PROFILE_TYPES = ['openclaw', 'pi-ai'] as const;
export type RuntimeProfileType = (typeof VALID_PROFILE_TYPES)[number];

/**
 * Structured-output path strategies supported by PiAiRuntimeAdapter.
 * This is the single config-side spelling of the adapter contract; the
 * adapter aliases this type rather than maintaining a second union.
 */
export type PiAiOutputPathStrategy = 'tool_call_first' | 'json_mode_first' | 'free_form_only';
export const VALID_PI_AI_OUTPUT_PATH_STRATEGIES: readonly PiAiOutputPathStrategy[] = [
  'tool_call_first',
  'json_mode_first',
  'free_form_only',
];

/**
 * OpenClaw profile: references only, no secrets.
 * READ-ONLY LEGACY (ADR-0029) — retained so persisted configs parse; PD no
 * longer selects, seeds, or runs this profile type.
 */
export interface OpenClawRuntimeProfile {
  type: 'openclaw';
  /** Optional provider label (e.g. "lmstudio") */
  provider?: string;
  /** Optional model label (e.g. "qwen3.6-27b-mtp") */
  model?: string;
  /** Optional source identifier (e.g. "default") */
  source?: string;
}

/** PD-local pi-ai profile: non-secret fields + apiKeyEnv name */
export interface PdLocalRuntimeProfile {
  type: 'pi-ai';
  provider: string;
  model: string;
  /** Environment variable name containing the API key — never the key value itself */
  apiKeyEnv: string;
  /** Optional base URL override */
  baseUrl?: string;
  /** Optional timeout in milliseconds */
  timeoutMs?: number;
  /** Optional maximum number of retries */
  maxRetries?: number;
  /**
   * Optional maximum output tokens for LLM completion (max_tokens).
   * Applies to all pi-ai adapter calls (probe, complete, repair).
   * When unset, the adapter falls back to a safe default.
   * For reasoning/thinking models (e.g. DeepSeek V4), set this high enough
   * to cover chain-of-thought + final output (reasoning_content and content
   * share the same max_tokens budget).
   */
  maxTokens?: number;
  /**
   * Optional pi-ai reasoning/thinking level forwarded to LLM completion calls.
   * Always-thinking zai models (e.g. glm-5.3-flash) reject the
   * `thinking: {type: "disabled"}` request pi-ai sends when no level is set
   * (PRI-758), so such models need an explicit level ('low' is the cheapest).
   * `false` explicitly disables reasoning for models that support it.
   */
  reasoning?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | false;
  /**
   * Optional structured-output path selection for PiAiRuntimeAdapter.
   * Absent preserves the adapter's historical default ('tool_call_first').
   */
  outputPathStrategy?: PiAiOutputPathStrategy;
  /**
   * Optional system prompt passed to pi-ai Context.systemPrompt.
   * Enables Anthropic system-prompt caching and OpenAI developer-role priority.
   * Design intent: "system prompt is agent profile's responsibility" (DPB-07).
   */
  systemPrompt?: string;
}

export type RuntimeProfile = OpenClawRuntimeProfile | PdLocalRuntimeProfile;

// ── Internal Agent Names ────────────────────────────────────────────────────

export const INTERNAL_AGENT_NAMES = [
  'diagnostician',
  'dreamer',
  'philosopher',
  'scribe',
  'artificer',
  'evaluator',
  'rolloutReviewer',
  'correctionObserver',
  'signalCollector',
] as const;

export type InternalAgentName = (typeof INTERNAL_AGENT_NAMES)[number];

// ── Internal Agent Binding ──────────────────────────────────────────────────

export interface InternalAgentBinding {
  enabled: boolean;
  /** Runtime profile ID referencing a profile in runtimeProfiles */
  runtimeProfile?: string;
}

// ── Internal Agents Config ──────────────────────────────────────────────────

export interface InternalAgentsConfig {
  /** Default runtime profile for all agents without explicit override */
  defaultRuntime: string;
  /** Ordered Owner-authorized backup profile IDs; only agents using defaultRuntime participate. */
  fallbackRuntimeProfiles?: string[];
  /** Per-agent overrides */
  agents: Record<InternalAgentName, InternalAgentBinding>;
}

// ── UI Config ───────────────────────────────────────────────────────────────

export const VALID_DIAGNOSTICS_MODES = ['simple', 'advanced'] as const;
export type DiagnosticsMode = (typeof VALID_DIAGNOSTICS_MODES)[number];

export interface UiConfig {
  diagnostics: {
    mode: DiagnosticsMode;
  };
}

// ── Reuse Evaluation Config (PRI-917 v0.3.2 §8) ─────────────────────────────

/**
 * Semantic Reuse Evaluation Capability (SPEC v0.3.2 §8).
 *
 * A DEDICATED, named config section — deliberately NOT a general capability
 * registry: there is exactly one instance, and a generic registry would be a
 * speculative abstraction (P7 / antipattern-future-extensibility). A second
 * real capability earns its own explicit design decision.
 *
 * Legacy configs without this section load unchanged (zero migration): the
 * effective layer resolves it against the defaults below.
 */
export interface ReuseEvaluationConfig {
  /**
   * Whether the evaluation capability is enabled. Default: true (PRI-797
   * precedent — default on; an unconfigured runtime profile degrades
   * observably instead of failing silently). The capability only produces
   * RECOMMENDATIONS; it never decides and never blocks Principle creation.
   */
  enabled: boolean;
  /**
   * Runtime profile id for the evaluation LLM call. Falls back to
   * `internalAgents.defaultRuntime` when unset.
   */
  runtimeProfile?: string;
  /**
   * Per-run timeout override in milliseconds. Same shape and style as
   * `runtimeProfiles.*.timeoutMs`; when unset, the resolved profile's own
   * timeout applies.
   */
  timeoutMs?: number;
}

// ── Prompt Budget Config (PRI-1020 / SPEC-PD-OPERATOR-DECLARED-PROMPT-BUDGET-001) ──

/**
 * Host kinds eligible for a per-host declared context-window override.
 * Closed set — mirrors the runtime hostKind union; an unknown host key in
 * config is a load-time error, not a silently ignored entry.
 */
export const PROMPT_BUDGET_HOST_KINDS = ['openclaw', 'codex', 'workbuddy'] as const;
export type PromptBudgetHostKind = (typeof PROMPT_BUDGET_HOST_KINDS)[number];

/**
 * Owner-declared model capacity (SPEC-PD-OPERATOR-DECLARED-PROMPT-BUDGET-001).
 *
 * An explicit context-window cap authored by the Owner in `.pd/config.yaml` —
 * the workspace's final capacity authority, the same trust class as the
 * upstream `agentContextTokens` explicit cap. It exists for hosts that cannot
 * auto-confirm a window (Codex/WorkBuddy adapters forward model identity
 * only; custom model ids never match the installed catalog), so the real
 * window would otherwise be stuck at the legacy 2000-char fallback forever.
 *
 * The whole section is optional: absent ⇒ the budget chain behaves exactly as
 * before (zero migration). Values are plausibility-validated at load time
 * with the SAME bounds the budget policy enforces, so a declared value can
 * never look confirmed while the policy would reject it.
 */
export interface PromptBudgetConfig {
  /**
   * Global declared context window in tokens — the fallback declaration for
   * every host. Integer within the policy's plausibility bounds.
   */
  declaredContextWindowTokens?: number;
  /** Per-host override over `declaredContextWindowTokens` (hostKind → tokens). */
  hosts?: Partial<Record<PromptBudgetHostKind, number>>;
}

// ── Trajectory Retention Config (SPEC-PD-TR-001) ────────────────────────────

/**
 * `trajectoryRetention` section — partial user input.
 *
 * Shape validation (types, closed key set) happens here in `validatePdConfig`;
 * RANGE policy lives in `resolveTrajectoryRetentionPolicy`, because a
 * dangerous-but-well-typed value (e.g. `retentionDays: 3`) must degrade the
 * sweep to "delete nothing", NOT invalidate the whole PD config.
 */
export interface TrajectoryRetentionConfig {
  /** `false` stops sweeping; existing rows are left untouched. */
  enabled?: boolean;
  /** `0` disables retention; accepted range is 7..3650 days. */
  retentionDays?: number;
  intervalHours?: number;
  batchSize?: number;
  runBudgetMs?: number;
}

// ── Principles Config (PRI-336) ──────────────────────────────────────────────

import type { OutputLanguage } from '../language-directive.js';

/** Configuration for principle generation behavior. */
export interface PrinciplesConfig {
  /** Preferred language for generated principle text. Source of truth for generation. */
  outputLanguage?: OutputLanguage;
}

// ── Workspace Config ────────────────────────────────────────────────────────

/**
 * Workspace path configuration.
 * Declares the single source of truth for the PD home workspace.
 * Optional — unconfigured setups continue to require explicit --workspace or env var.
 */
export const WORKSPACE_STRICTNESS_LEVELS = ['loose', 'medium', 'strict'] as const;
export type WorkspaceStrictnessLevel = (typeof WORKSPACE_STRICTNESS_LEVELS)[number];

export interface WorkspaceConfig {
  /** Absolute path to the default PD workspace directory. */
  default: string;
  /** RulePolicy generation trigger-share strictness. Absent means medium. */
  strictness?: WorkspaceStrictnessLevel;
  /** Stable pseudo-random fraction of mode declarations selected for offline audit. Absent means 0 (disabled). */
  declarationAuditSampleRatio?: number;
  /**
   * Environment classification of this workspace (PRI-587).
   * Absent is legal and means "unknown" — no default is assumed.
   */
  environment?: WorkspaceEnvironment;
}

/** Legal workspace environment values (PRI-587; mirrors WorkspaceEnvironmentSchema in governance-experience-contract.ts). */
export const WORKSPACE_ENVIRONMENTS = ['production', 'development', 'demo', 'test'] as const;
export type WorkspaceEnvironment = (typeof WORKSPACE_ENVIRONMENTS)[number];

// ── Profile Config (PRI-304 / PRI-466) ───────────────────────────────────────

export const PROFILE_AUDIT_LEVELS = ['low', 'medium', 'high'] as const;
export type ProfileAuditLevel = (typeof PROFILE_AUDIT_LEVELS)[number];

export const PROFILE_EVOLUTION_MODES = ['realtime', 'async'] as const;
export type ProfileEvolutionMode = (typeof PROFILE_EVOLUTION_MODES)[number];

export const PROFILE_TEST_LEVELS = ['smoke', 'unit', 'full'] as const;
export type ProfileTestLevel = (typeof PROFILE_TEST_LEVELS)[number];

// PRI-286 retirement cleanup (2026-08-19): ProfileGateConfig,
// ProfilePlanApprovalsConfig, ProfileProgressiveGateConfig, and
// ProfileThinkingCheckpointConfig were removed. The built-in PLAN/
// confirm-first gate and the thinking-checkpoint gate no longer exist in
// the runtime; these keys are accepted as no-op legacy input with a
// deprecation warning (see pd-validate-profile.ts) and are NOT part of
// the canonical profile contract anymore.

export interface ProfileTestsConfig {
  on_change: ProfileTestLevel;
  on_risk_change: ProfileTestLevel;
  commands: Record<string, string>;
}

export interface ProfileAdaptivePainConfig {
  enabled: boolean;
  spiral_boost: number;
  min_threshold: number;
  max_threshold: number;
  backlog_trigger: number;
  hard_failure_trigger: number;
  low_recent_success_boost: number;
  high_recent_pain_boost: number;
}

export interface ProfilePainConfig {
  soft_capture_threshold: number;
  adaptive: ProfileAdaptivePainConfig;
}

export interface ProfileLifecycleConfig {
  enabled: boolean;
  heartbeat_stale_hours: number;
}

export interface ProfileEditVerificationConfig {
  enabled: boolean;
  max_file_size_bytes: number;
  fuzzy_match_enabled: boolean;
  fuzzy_match_threshold: number;
  skip_large_file_action: 'warn' | 'block';
}

export interface ProfileCustomGuard {
  pattern: string;
  message: string;
  severity: string;
}

export interface ProfileConfig {
  audit_level: ProfileAuditLevel;
  risk_paths: string[];
  evolution_mode: ProfileEvolutionMode;
  tests: ProfileTestsConfig;
  pain: ProfilePainConfig;
  lifecycle: ProfileLifecycleConfig;
  edit_verification: ProfileEditVerificationConfig;
  custom_guards: ProfileCustomGuard[];
}

// ── Context Injection Config (PR-xxx) ─────────────────────────────

export const VALID_PROJECT_FOCUS_MODES = ['full', 'summary', 'off'] as const;
export type ProjectFocusMode = (typeof VALID_PROJECT_FOCUS_MODES)[number];

/** Context injection — what runtime content gets injected into the LLM prompt. */
export interface ContextInjectionConfig {
  /** Thinking OS (mental models) injection toggle. */
  thinkingOs: boolean;
  /**
   * Project context (CURRENT_FOCUS.md) injection mode.
   *
   * @deprecated Principle Context SPEC v1.1 §9.2 (OD-C): the projectFocus
   * summary/full injection chain is retired. The key stays loadable for
   * config compatibility (loading never fails, value validated as before)
   * but no longer triggers any CURRENT_FOCUS read or prompt injection —
   * CURRENT_FOCUS.md is now the read-only Principle Context source consumed
   * only by the Adaptive selector after explicit authorization.
   */
  projectFocus: ProjectFocusMode;
  /**
   * OpenClaw dual-slot prompt layering (SPEC-PD-OPENCLAW-DUAL-SLOT-CONTEXT-001):
   * - 'on' (default): keep alwaysOn principles in prependSystemContext and route
   *   per-turn dynamic principles to appendContext to preserve KV-cache prefix.
   * - 'shadow': keep single-slot output while logging dual-slot split telemetry.
   * - 'off': legacy single-slot output in prependSystemContext.
   */
  dualSlotAppendContext?: 'off' | 'shadow' | 'on';
}

/** Partial context injection config — for user input, defaults resolved in effective config. */
export type PartialContextInjectionConfig = {
  thinkingOs?: boolean;
  projectFocus?: ProjectFocusMode;
  dualSlotAppendContext?: 'off' | 'shadow' | 'on';
};

// ── Top-Level Config ────────────────────────────────────────────────────────

/**
 * Adaptive Activation — dedicated Decisions endpoint configuration
 * (PRI-1182). Deliberately its own named section rather than a generic
 * "capability" registry: there is exactly one adaptive decision path, and it
 * needs an exact endpoint + model + credential reference, not a profile
 * abstraction (P7). The enable switch stays the existing
 * `features['host.codex.adaptive_activation']` flag.
 */
export interface AdaptiveActivationConfig {
  /**
   * Exact Decisions endpoint; must be an https URL. Required in LEGACY mode
   * (no `catalogProvider`). In catalog mode it must be ABSENT — the endpoint
   * is derived from the pi-ai classifier catalog (`${baseUrl}/systemone`);
   * supplying both is a validation-time conflict, never a silent override.
   */
  endpoint?: string;
  /** Decision model id, for example respan/span-01-lite:free. Required in both modes. */
  model: string;
  /**
   * Environment variable holding the endpoint API key (never the value).
   * Required in legacy mode; optional in catalog mode, where an omitted value
   * falls back to the pi-ai catalog's default credential variable for
   * `catalogProvider` (resolved at validation time). It is still a hard
   * config error when the catalog declares no default for that provider.
   */
  apiKeyEnv?: string;
  /**
   * Catalog-mode provider selector: a pi-ai builtin provider id whose
   * classifier catalog ships this decision model. ORTHOGONAL to `provider`
   * (the OpenRouter upstream-routing lock label — never derived from, never
   * replaced by, this field). When set, endpoint + credential-env resolution
   * comes from the pi-ai catalog bridge (`pdProviderCatalog` in
   * `@principles/core/runtime`), and `model` must exist in that catalog —
   * a miss fails validation loud, never silently.
   */
  catalogProvider?: string;
  /** Optional provider allowlist label; when set, fallbacks are forbidden. */
  provider?: string;
  /**
   * Frozen EXACT response-model allowlist. When present, an answer whose
   * `model` is not one of these strings is rejected — the alias rule (which
   * accepts any `<base>-YYYYMMDD`) is bypassed, so an unregistered date is a
   * mismatch.
   */
  responseModels?: string[];
  /** Owner opt-in for exact prompt activation revisions that may yield one slot. */
  replaceableActivationIds?: string[];
  /**
   * PRI-1196: when the decision runs relative to the first model request.
   * - `sync` (default when absent): score before the first request; the
   *   historical behavior, so existing workspaces keep their mode;
   * - `background`: send Native immediately, decide in the background, and
   *   append at most one principle at a later read-only tool boundary of the
   *   SAME turn. Append-only: Native items and order are preserved.
   */
  timing?: 'sync' | 'background';
  /**
   * Principle Context egress consent (SPEC v1.1 §6/§9.1, OD-B): explicit
   * Owner authorization to READ the workspace Principle Context file and send
   * its normalized text inside the Decisions request state to
   * `adaptiveActivation.endpoint`. A normal config key, NOT a feature flag.
   * Defaults to false (absent = false; strict `=== true` at the provider).
   * `false` only disables the Context read/send — the Adaptive path itself
   * keeps running without context.
   */
  sendPrincipleContext?: boolean;
}

/**
 * R5 Idle Turn Audit tuning (optional, host-runtime owned). All fields are
 * optional; absent fields use host-runtime defaults. Range clamping lives in
 * the host-runtime consumer so an out-of-range number degrades to the safe
 * bounded value instead of invalidating the whole config file.
 */
export interface IdleAuditConfig {
  dailyLimit?: number;
  minTurns?: number;
  idleThresholdMs?: number;
  auditTimeoutMs?: number;
  maxSessionsPerCycle?: number;
}

/**
 * 43% tool-failure spiral risk brake (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2).
 * Strictly closed mode set — `'block'` is forbidden by design.
 */
export const VALID_SPIRAL_BRAKE_MODES = ['off', 'shadow', 'remind'] as const;
export type SpiralBrakeMode = (typeof VALID_SPIRAL_BRAKE_MODES)[number];

export interface PdSpiralBrakeConfig {
  /** 'off' disables; 'shadow' records ledger only (default); 'remind' emits non-blocking advisory. */
  mode?: SpiralBrakeMode;
  /** Spiral risk trigger threshold in [-1, 5] (default 0.0). */
  riskThreshold?: number;
  /** Minimum executed tool calls between consecutive reminders in [1, 50] (default 5). */
  cooldownCalls?: number;
}

export interface PdConfig {
  version: PdConfigVersion;
  /** Workspace path configuration (optional). */
  workspace?: WorkspaceConfig;
  features: Record<string, FeatureFlagEntry>;
  runtimeProfiles: Record<string, RuntimeProfile>;
  internalAgents: InternalAgentsConfig;
  ui: UiConfig;
  /** Principle generation preferences (PRI-336). */
  principles?: PrinciplesConfig;
  /**
   * Semantic Reuse Evaluation Capability (PRI-917 v0.3.2 §8) — dedicated
   * config section, not a general capability registry. Absent in legacy
   * configs; the effective layer resolves the defaults.
   */
  reuseEvaluation?: ReuseEvaluationConfig;
  /**
   * Adaptive Activation decision endpoint (PRI-1182) — optional; absent ⇒ the
   * Adaptive path reports `needs_setup` and Native remains unchanged.
   */
  adaptiveActivation?: AdaptiveActivationConfig;
  /** Decision registration host list. Absent enables the three supported hosts; [] disables all.
   * Independent identity, metadata consent and other admission checks still apply. Does not authorize Pain or source reads. */
  decisionRegistration?: { enabledHosts: ('codex' | 'openclaw' | 'workbuddy')[] };
  /**
   * Owner-declared model capacity (PRI-1020) — optional; absent ⇒ the
   * injection budget chain is unchanged. Values validated at load with the
   * budget policy's plausibility bounds.
   */
  promptBudget?: PromptBudgetConfig;
  /**
   * Trajectory retention (SPEC-PD-TR-001) — partial user input; the effective
   * policy resolves defaults and every fail-closed rule. Absent ⇒ 90 days.
   */
  trajectoryRetention?: TrajectoryRetentionConfig;
  /** Agent behavioral profile — partial user input; defaults resolved in effective config (PRI-304). */
  profile?: Partial<ProfileConfig>;
  /** Context injection configuration — partial user input; defaults resolved in effective config. */
  contextInjection?: PartialContextInjectionConfig;
  /** R5 Idle Turn Audit tuning — optional; absent fields use host-runtime defaults. */
  idleAudit?: IdleAuditConfig;
  /**
   * Session-level async principle selection (two-stage hierarchical routing +
   * cross-process SQLite cache + Decisions or local small-LLM backend).
   * Default ON whenever `model` (or `PD_SESSION_SELECTION_MODEL`) is configured;
   * set `enabled: false` or leave `model` unset to preserve ordinary Native packing.
   */
  sessionSelection?: {
    enabled?: boolean;
    backend?: 'decisions' | 'local_llm' | 'local_lexical' | 'local_symbolic';
    endpoint?: string;
    model?: string;
    apiKeyEnv?: string;
    provider?: string;
    alwaysOnPrincipleIds?: string[];
    relevanceThreshold?: number;
    passthroughMaxItems?: number;
    maxDynamicItems?: number;
    persistentCache?: boolean;
    requestTimeoutMs?: number;
    backgroundWaveTimeoutMs?: number;
  };
  /** 43% tool-failure spiral risk brake (SPEC-PD-SYMBOLIC-DECISION-LAYER-001 v0.2). */
  spiralBrake?: PdSpiralBrakeConfig;
}

// ── Validation Result ───────────────────────────────────────────────────────

export interface PdConfigValidationError {
  path: string;
  reason: string;
  nextAction: string;
}

export interface PdConfigValidationResultOk {
  ok: true;
  value: PdConfig;
  /** Non-fatal notices (e.g. tolerated legacy keys) — surfaced by config loaders. */
  warnings: string[];
}

export interface PdConfigValidationResultErr {
  ok: false;
  errors: PdConfigValidationError[];
}

export type PdConfigValidationResult =
  | PdConfigValidationResultOk
  | PdConfigValidationResultErr;

// ── Effective Config ────────────────────────────────────────────────────────

export interface EffectivePdConfig {
  config: PdConfig;
  source: 'defaults' | 'user_config';
  warnings: string[];
  featuresChangedFromDefault?: string[];
  /** Fully resolved behavioural profile — always present after effective config computation (PRI-304). */
  resolvedProfile: ProfileConfig;
  /** Fully resolved context injection config — always present after effective config computation. */
  resolvedContextInjection: ContextInjectionConfig;
}

// ── Redacted Summary ────────────────────────────────────────────────────────

export interface RedactedRuntimeProfileSummary {
  id: string;
  type: RuntimeProfileType;
  /** Safe label for display (e.g. "openclaw: lmstudio/qwen3.6-27b-mtp") */
  label: string;
  /** For pi-ai profiles: the env var name, never the value */
  apiKeyEnv?: string;
  /** Provider name (e.g. "lmstudio") — not sensitive, safe to expose */
  provider?: string;
  /** Model ID (e.g. "qwen3.6-27b-mtp") — not sensitive, safe to expose */
  model?: string;
  /**
   * Custom endpoint override. A URL, never a credential: the console needs it
   * to prefill the edit form instead of silently clearing a saved override.
   */
  baseUrl?: string;
  /** Whether the profile appears ready (has required fields) */
  readiness: 'ready' | 'not_ready' | 'needs_setup' | 'disabled' | 'unknown';
}

export interface RedactedAgentSummary {
  name: InternalAgentName;
  enabled: boolean;
  runtimeProfileId: string;
  runtimeProfileLabel: string;
  readiness: 'ready' | 'not_ready' | 'needs_setup' | 'disabled' | 'unknown';
}

export interface RedactedFeatureSummary {
  id: string;
  category: FeatureCategory;
  enabled: boolean;
}

export interface RedactedProfileSummary {
  audit_level: ProfileAuditLevel;
  evolution_mode: ProfileEvolutionMode;
  risk_path_count: number;
  custom_guard_count: number;
}

export interface RedactedPdConfigSummary {
  version: PdConfigVersion;
  source: 'defaults' | 'user_config';
  workspace?: WorkspaceConfig;
  features: RedactedFeatureSummary[];
  runtimeProfiles: RedactedRuntimeProfileSummary[];
  defaultRuntime: string;
  fallbackRuntimeProfiles: string[];
  agents: RedactedAgentSummary[];
  ui: UiConfig;
  profile?: RedactedProfileSummary;
  contextInjection?: ContextInjectionConfig;
  /** PRI-917 v0.3.2 §8 — Semantic Reuse Evaluation Capability (read-only display). */
  reuseEvaluation?: ReuseEvaluationConfig;
  /** PRI-1020 — Owner-declared model capacity (read-only display). */
  promptBudget?: PromptBudgetConfig;
  /** Decision registration host allowlist (no secrets, safe to display). */
  decisionRegistration?: { enabledHosts: ('codex' | 'openclaw' | 'workbuddy')[] };
  /** 43% tool-failure spiral risk brake settings (no secrets, safe to display). */
  spiralBrake?: PdSpiralBrakeConfig;
  warnings: string[];
}

// ── Dangerous Keys ──────────────────────────────────────────────────────────

export const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// ── Conversation Access Config Key (PRI-343) ────────────────────────────────
// Shared constant for the allowConversationAccess field in plugin hooks.
// Used by both the installer and the plugin health check to ensure consistency.
export const CONVERSATION_ACCESS_CONFIG_KEY = 'allowConversationAccess' as const;
