import { researchGenerationFetch } from './research-generation.js';
/**
 * PRI-431 Step 3: Shared runtime-adapter resolver.
 *
 * Extracted from duplicated `resolveRuntimeAdapter` in:
 *   - packages/pd-cli/src/commands/runtime-internalization-run-once.ts (L222-551)
 *   - packages/pd-cli/src/commands/diagnose.ts (L186-334, inline)
 *
 * Design decisions:
 * - Test-double payloads stay call-site-specific via `testDoublePayloadBuilder` callback.
 *   The 7 internalization runner payloads (philosopher/scribe/artificer/...) are unique
 *   to run-once.ts; the diagnostician payload is unique to diagnose.ts. Unifying them
 *   would couple unrelated domains.
 * - CLI-gate concerns (process.exit, telemetry, help text) stay at call sites.
 *   This resolver throws structured `ConfigResolutionError` that handlers translate.
 * - Lives in pd-cli/services (NOT core) because it constructs adapters and reads
 *   PD config via `resolveRuntimeFromPdConfig`, which is a pd-cli service.
 *
 * ERR refs:
 * - ERR-001 (no any): all types explicit
 * - ERR-005 (no as bypass): no type casts
 * - ERR-009 (fail-loud): ConfigResolutionError thrown with structured fields
 * - ERR-002 (graceful degradation with reason): structured error includes reason + nextAction
 */

import {
  TestDoubleRuntimeAdapter,
  PiAiRuntimeAdapter,
  L2AgentLoopAdapter,
  buildL2PrincipleReaderFromLedger,
  isRuntimeConfigError,
  validateRuntimeConfig,
  pdProviderCredentials,
} from '@principles/core/runtime';
import type { PDRuntimeAdapter, PdL2ArtifactReader, RuntimeConfig, RuntimeConfigResult, InternalAgentName } from '@principles/core/runtime';
import { loadLedger } from '@principles/core/principle-tree-ledger';
import { resolveRuntimeFromPdConfig } from './resolve-runtime-from-pd-config.js';
import type { ResolvedRuntimeFromPdConfig } from './resolve-runtime-from-pd-config.js';

// ── Error class ────────────────────────────────────────────────────────────

export type ConfigResolutionErrorKind =
  | 'missing-fields'
  | 'invalid-config'
  | 'unsupported-runtime'
  | 'test-double-refused';

export interface ConfigResolutionErrorDetails {
  /** Required fields that are missing (for 'missing-fields' kind). */
  missing?: string[];
  /** Structured next action for the operator (CLI Operator Gate rule #6). */
  nextAction?: string;
}

export class ConfigResolutionError extends Error {
  readonly kind: ConfigResolutionErrorKind;
  readonly missing?: string[];
  readonly nextAction?: string;

  constructor(
    message: string,
    kind: ConfigResolutionErrorKind,
    details?: ConfigResolutionErrorDetails,
  ) {
    super(message);
    this.name = 'ConfigResolutionError';
    this.kind = kind;
    this.missing = details?.missing;
    this.nextAction = details?.nextAction;
  }
}

// ── Options interface ──────────────────────────────────────────────────────

export interface ResolveAdapterOptions {
  /** Runtime kind: 'test-double' | 'pi-ai' | 'config' ('openclaw-cli' is retired, ADR-0029) */
  runtimeKind: string;
  /** Workspace directory (for config resolution + feature flags) */
  workspaceDir: string;
  /** Runner kind (for L2 dreamer routing). Optional. */
  runnerKind?: string;
  /**
   * PRI-719: internal agent whose runtimeProfile binding resolves
   * (default 'diagnostician'). run-once passes the selected runner's agent
   * so each stage executes on its own declared profile.
   */
  agentName?: InternalAgentName;
  /**
   * PRI-917 v0.3.2 §8: resolve the adapter from this explicit profile id
   * instead of an agent binding (the reuse evaluation capability is a
   * dedicated config section, not an agent). Takes precedence when present.
   */
  runtimeProfileId?: string;
  /**
   * PRI-719 review: resolve the binding even when the agent is disabled —
   * peer execution scope is the internalization_full_chain flag (auto-
   * consumer AND explicit run-once), not agents[kind].enabled. Omitted by
   * non-peer callers (probe/diagnose) which keep honoring `enabled`.
   */
  ignoreAgentEnabled?: boolean;
  /** CLI timeout override. Takes precedence over config timeoutMs. */
  timeoutMs?: number;
  /**
   * Whether test-double runtime is allowed. Default: false.
   * When false, 'test-double' runtimeKind throws ConfigResolutionError.
   */
  allowTestDouble?: boolean;
  /**
   * Call-site-specific test-double payload builder.
   * Required when runtimeKind === 'test-double' and allowTestDouble === true.
   * Receives the full opts object so the builder can access taskId, runnerKind, etc.
   */
  testDoublePayloadBuilder?: (opts: ResolveAdapterOptions) => PDRuntimeAdapter;
  /**
   * CLI overrides for pi-ai runtime (from --provider, --model, etc. flags).
   * When provided, these take precedence over config values.
   */
  piAiOverrides?: {
    provider?: string;
    model?: string;
    apiKeyEnv?: string;
    baseUrl?: string;
    maxRetries?: number;
    maxTokens?: number;
  };
  /** PRI-419: L2 artifact reader (used by the dreamer runner). */
  l2ArtifactReader?: PdL2ArtifactReader;
  /** PRI-419: workspace stateDir for L2 principle reader (used by the dreamer runner). */
  l2StateDir?: string;
  /**
   * PRI-431 Step 1d: Whether config resolution errors are tolerated (proceed with CLI overrides alone).
   * When true, pi-ai branch skips validateRuntimeConfig and uses manual missing-field check.
   * Default: false (config errors throw ConfigResolutionError).
   */
  configOptional?: boolean;
  /**
   * PRI-431 Step 1d: Whether to validate that process.env[apiKeyEnv] is set before
   * constructing PiAiRuntimeAdapter. Default: false (env var check stays at call site for backward compat).
   */
  validateApiKeyEnv?: boolean;
  /**
   * PRI-431 Step 1d: Callback invoked with the full resolved config object (including legacyWarnings)
   * after successful config resolution. Useful for telemetry, legacyWarnings printing, etc.
   * NOT called for test-double branch (no config resolution).
   * Called even when config returns error IF configOptional is true.
   */
  onConfigResolved?: (resolved: ResolvedRuntimeFromPdConfig) => void;
}

// ── Resolver function ──────────────────────────────────────────────────────

export function resolveRuntimeAdapterFromConfig(opts: ResolveAdapterOptions): PDRuntimeAdapter {
  // ── test-double branch ──────────────────────────────────────────────────
  if (opts.runtimeKind === 'test-double') {
    if (!opts.allowTestDouble) {
      throw new ConfigResolutionError(
        'runtimeKind "test-double" requires allowTestDouble=true.',
        'test-double-refused',
        { nextAction: 'Pass --allow-test-double or use a production runtime kind.' },
      );
    }
    if (!opts.testDoublePayloadBuilder) {
      throw new ConfigResolutionError(
        'runtimeKind "test-double" requires testDoublePayloadBuilder callback.',
        'missing-fields',
        {
          missing: ['testDoublePayloadBuilder'],
          nextAction:
            'Provide a testDoublePayloadBuilder function that constructs the test-double adapter.',
        },
      );
    }
    return opts.testDoublePayloadBuilder(opts);
  }

  // ── Resolve config from .pd/config.yaml (for pi-ai and config) ──────────
  const resolved = resolveRuntimeFromPdConfig(opts.workspaceDir, {
    agentName: opts.agentName,
    ...(opts.runtimeProfileId !== undefined ? { runtimeProfileId: opts.runtimeProfileId } : {}),
    ignoreAgentEnabled: opts.ignoreAgentEnabled,
  });
  const configResult: RuntimeConfigResult = resolved.result;

  // PRI-431 Step 1d: invoke onConfigResolved callback (for telemetry, legacyWarnings, etc.)
  opts.onConfigResolved?.(resolved);

  // ── Retired backend (ADR-0029) ──────────────────────────────────────────
  // Checked BEFORE the config-error branch: naming the retired backend is a
  // refused request, and a needs_setup/invalid-config result must not mask the
  // retirement reason behind a generic config error (cli-6).
  if (opts.runtimeKind === 'openclaw-cli') {
    throw new ConfigResolutionError(
      "Runtime kind 'openclaw-cli' is retired (ADR-0029): PD runs internal agents " +
      "only on its own pi-ai runtime, never through a host CLI agent session.",
      'unsupported-runtime',
      {
        nextAction:
          'Use --runtime pi-ai, or point the .pd/config.yaml runtime profile at a pi-ai profile (provider + model + apiKeyEnv).',
      },
    );
  }

  if (isRuntimeConfigError(configResult)) {
    if (!opts.configOptional) {
      throw new ConfigResolutionError(
        `Config resolution from .pd/config.yaml failed: ${configResult.reason}. ${configResult.message}`,
        'invalid-config',
        { nextAction: configResult.nextAction },
      );
    }
    // configOptional=true: proceed with CLI overrides alone (pi-ai branch handles missing fields)
  }

  // ── pi-ai branch ────────────────────────────────────────────────────────
  // When runtimeKind === 'config', configResult must be a valid RuntimeConfig
  // (if it were an error and !configOptional, we threw above; if configOptional,
  // the caller passes an explicit runtimeKind, never 'config'). The type guard
  // also narrows for TypeScript.
  const isPiAi =
    opts.runtimeKind === 'pi-ai' ||
    (opts.runtimeKind === 'config' &&
      !isRuntimeConfigError(configResult) &&
      configResult.runtimeKind === 'pi-ai');
  if (isPiAi) {
    // PRI-431 Step 1d + PR review fix: validateRuntimeConfig is only called when
    // config is valid AND configOptional is false. When configOptional=true (diagnose.ts),
    // skip validateRuntimeConfig to match the original diagnose.ts behavior (which never
    // called it — only did a manual missing-field check on merged values). This avoids
    // a behavior change where validateRuntimeConfig would reject configs missing baseUrl
    // for non-built-in providers, even when the user passes --baseUrl on the CLI.
    if (!opts.configOptional && !isRuntimeConfigError(configResult)) {
      try {
        validateRuntimeConfig(configResult);
      } catch (err) {
        throw new ConfigResolutionError(
          err instanceof Error ? err.message : String(err),
          'invalid-config',
        );
      }
    }

    // Merge CLI overrides with config values (overrides take precedence)
    // When configOptional and config failed, configResult fields are unavailable — use empty object
    const configFields: Partial<RuntimeConfig> = isRuntimeConfigError(configResult) ? {} : configResult;
    const provider = opts.piAiOverrides?.provider ?? configFields.provider;
    const model = opts.piAiOverrides?.model ?? configFields.model;
    const apiKeyEnv = opts.piAiOverrides?.apiKeyEnv ?? configFields.apiKeyEnv;
    const baseUrl = opts.piAiOverrides?.baseUrl ?? configFields.baseUrl;
    const maxRetries = opts.piAiOverrides?.maxRetries ?? configFields.maxRetries;
    const maxTokens = opts.piAiOverrides?.maxTokens ?? configFields.maxTokens;
    const adapterTimeoutMs = opts.timeoutMs ?? configFields.timeoutMs;

    // PRI-431 Step 1d + PR review fix: manual missing-field check on MERGED values
    // when configOptional=true. The original diagnose.ts always did this check on merged
    // values (not just when config failed), so we replicate that here. This covers both
    // the "config failed" case and the "config valid but missing fields not in config" case.
    if (opts.configOptional) {
      const missing: string[] = [];
      if (!provider) missing.push('provider');
      if (!model) missing.push('model');
      if (!apiKeyEnv) missing.push('apiKeyEnv');
      if (missing.length > 0) {
        throw new ConfigResolutionError(
          `Missing required pi-ai config: ${missing.join(', ')}.`,
          'missing-fields',
          {
            missing,
            nextAction:
              'Pass --provider, --model, --apiKeyEnv flags or configure .pd/config.yaml runtime profile.',
          },
        );
      }
    }

    // PRI-431 Step 1d / PRI-1213: validate the key resolves (env then credentials file)
    const fallbackProfiles = Object.values(opts.piAiOverrides ?? {}).some(value => value !== undefined)
      ? undefined : configFields.fallbackProfiles;
    if (opts.validateApiKeyEnv && apiKeyEnv && !fallbackProfiles?.length && pdProviderCredentials.resolve(apiKeyEnv).value === null) {
      throw new ConfigResolutionError(
        `No API key for '${apiKeyEnv}' in env or ~/.pd/credentials.yaml.`,
        'invalid-config',
        {
          nextAction:
            'Save the key in the console, or set the env var (e.g., export OPENAI_API_KEY=...).',
        },
      );
    }

    const fetch = researchGenerationFetch({ workspace: opts.workspaceDir, provider, modelId: model, key: apiKeyEnv, baseUrl });

    // PRI-419 (graduated Batch 3): L2 dreamer sub-branch — route the dreamer
    // runner through the L2 multi-turn agent loop adapter unconditionally.
    // Other runners (philosopher/scribe/...) stay on L1.
    if (opts.runnerKind === 'dreamer' && opts.l2ArtifactReader && opts.l2StateDir) {
      return new L2AgentLoopAdapter(
        {
          ...(fetch ? { fetch } : {}),
          provider: String(provider),
          model: String(model),
          apiKeyEnv: String(apiKeyEnv),
          baseUrl,
          workspace: opts.workspaceDir,
          totalBudgetMs: adapterTimeoutMs,
          ...(fallbackProfiles?.length ? { maxTokens, maxRetries, reasoning: configFields.reasoning } : {}),
          runtimeProfileId: configFields.runtimeProfileId, fallbackProfiles,
          onProfileFailover: (event) => process.stderr.write(JSON.stringify({ runtimeProfileAttempt: event }) + '\n'),
          // PRI-633: profile systemPrompt rides as the append layer.
          ...(configFields.systemPrompt ? { systemPrompt: configFields.systemPrompt } : {}),
        },
        {
          artifactReader: opts.l2ArtifactReader,
          principleReader: buildL2PrincipleReaderFromLedger(loadLedger(opts.l2StateDir)),
        },
      );
    }

    return new PiAiRuntimeAdapter({
      ...(fetch ? { fetch } : {}),
      provider: String(provider),
      model: String(model),
      apiKeyEnv: String(apiKeyEnv),
      maxRetries,
      maxTokens,
      runtimeProfileId: configFields.runtimeProfileId, fallbackProfiles,
      onProfileFailover: (event) => process.stderr.write(JSON.stringify({ runtimeProfileAttempt: event }) + '\n'),
      timeoutMs: adapterTimeoutMs,
      baseUrl,
      workspace: opts.workspaceDir,
      // PRI-758: profile reasoning level rides to pi-ai (always-thinking zai models).
      ...(configFields.reasoning !== undefined ? { reasoning: configFields.reasoning } : {}),
      ...(configFields.outputPathStrategy !== undefined ? { outputPathStrategy: configFields.outputPathStrategy } : {}),
      ...(configFields.systemPrompt ? { systemPrompt: configFields.systemPrompt } : {}),
    });
  }

  // ── Unsupported runtime ────────────────────────────────────────────────
  throw new Error(
    `Unsupported runtime kind: ${opts.runtimeKind}. Supported: test-double, pi-ai, config`,
  );
}

// ── Re-exports for call-site convenience ───────────────────────────────────
// These allow call sites to import everything from one module.
export type { RuntimeConfig, RuntimeConfigResult };
export { TestDoubleRuntimeAdapter, isRuntimeConfigError, validateRuntimeConfig };
