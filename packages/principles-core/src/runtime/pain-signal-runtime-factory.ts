/**
 * PainSignalRuntimeFactory — creates PainSignalBridge for a given workspace.
 *
 * M8 direction: both openclaw-plugin (after_tool_call hook) and pd-cli
 * use the same PainSignalBridge to enter the Runtime v2 pain chain.
 * pd-cli can call this factory without importing openclaw-plugin private code.
 *
 * Usage:
 *   import { createPainSignalBridge } from '@principles/core/runtime';
 *   const bridge = await createPainSignalBridge({ workspaceDir, stateDir, ledgerAdapter });
 *   await bridge.onPainDetected(data);
 */

import { createHash } from 'node:crypto';
import { PainSignalBridge, type DiagnosticianRunnerLike } from './pain-signal-bridge.js';
import type { RunnerResult } from './runner/runner-result.js';
import { RuntimeStateManager, workspaceIdentityForComparison } from './store/runtime-state-manager.js';
import { SplitDiagnosticianRunner } from './internalization/split-diagnostician-runner.js';
import { DiagRootCauseRunner } from './internalization/diag-rootcause-runner.js';
import { DiagDistillerRunner } from './internalization/diag-distiller-runner.js';
import { DiagRouterRunner } from './internalization/diag-router-runner.js';
import { isRouterTrustedPrincipleSource } from './internalization/router-context-evidence.js';
import { DefaultDiagRootCauseValidator } from './diagnostician/diag-rootcause-output.js';
import { DefaultDiagDistillerValidator } from './diagnostician/diag-distiller-output.js';
import { resolveOutputLanguage } from './language-directive.js';
import type { OutputLanguage } from './language-directive.js';
import { computeFeatureFlagsFromConfig, isFeatureEnabled, isIntentAnchoringEnabled } from './config/pd-config-feature-flags.js';
import { resolveExecutionTiming } from './config/execution-timing.js';
import { CandidateIntakeService, type CandidateIntakeServiceOptions, type ReuseRecommendationOutcome } from './candidate-intake-service.js';
import { readReusablePrinciples } from './principle-reuse/reuse-retrieval.js';
import { ReuseEvaluationError, ReuseEvaluationRunner } from './principle-reuse/reuse-evaluation-runner.js';
import { SqliteDiagnosticianCommitter } from './store/commit/diagnostician-committer.js';
import { SqliteContextAssembler } from './store/context/sqlite-context-assembler.js';
import type { TrajectoryTurnReader } from './store/context/trajectory-turn-reader.js';
import { SqliteHistoryQuery } from './store/history/sqlite-history-query.js';
import { SqliteTrajectoryLocator } from './store/trajectory/sqlite-trajectory-locator.js';
import { SqliteSourceTraceLocator } from './store/trajectory/sqlite-source-trace-locator.js';
import { PiAiRuntimeAdapter } from './adapter/pi-ai-runtime-adapter.js';
import { isBuiltinPiAiProvider } from './adapter/pi-ai-catalog.js';
import { storeEmitter } from './store/event-emitter.js';
import type { TelemetryEvent } from '../telemetry-event.js';
import { WorkflowFunnelLoader } from '../workflow-funnel-loader.js';
import type { RuntimeKind, PDRuntimeAdapter } from './runtime-protocol.js';
import type { LedgerAdapter } from './candidate-intake.js';
import type { IntentDocReader } from './intent/intent-doc-reader-port.js';
import type { SourceMaterialAuthorizationPort } from './source-material-authorization.js';
import {
  resolveAgentRuntimeBinding,
  checkAgentRuntimeReadiness,
  createAdapterConfigFromProfile,
} from './config/pd-config-agent-binding.js';
import type { EffectivePdConfig, InternalAgentName, RuntimeProfile } from './config/pd-config-types.js';
import {
  resolveDiagnosticianCapability,
  type DiagnosticianCapability,
} from './diagnostician-capability.js';

/** PRI-638: cache slot for the Owner-disabled bridge (no runtime kind applies). */
const DISABLED_BRIDGE_CACHE_SLOT = 'capability-disabled';

export interface PainSignalRuntimeFactoryOptions {
  workspaceDir: string;
  stateDir: string;
  ledgerAdapter: LedgerAdapter;
  owner?: string;
  autoIntakeEnabled?: boolean;
  /** PRI-306: Effective PD config for config-driven runtime binding.
   *  When provided, takes precedence over WorkflowFunnelLoader. */
  effectiveConfig?: EffectivePdConfig;
  /** PRI-306: Env var accessor for readiness checks. Defaults to process.env. */
  getEnvVar?: (name: string) => string | undefined;
  /**
   * Required INTENT.md reader for the executable Stage A path. Core never
   * performs filesystem I/O — the host injects the port. There is no implicit
   * non-executing runner mode, so this cannot remain optional at construction.
   */
  intentDocReader: IntentDocReader;
  trajectoryTurnReader: TrajectoryTurnReader;
  /**
   * PRI-939 Option A: optional workspace-scoped telemetry sink (host-runtime
   * WorkspaceTelemetryEmitter) for short-lived CLI processes. Bridge telemetry
   * mapped by createBridgeTelemetryEventEmitter forwards here instead of the
   * unsubscribed storeEmitter singleton, so allowlisted events
   * (reuse_gate_triggered / reuse_evaluation_unavailable) persist to
   * critical-events.jsonl. Absent = pre-Option-A behavior (singleton).
   */
  telemetrySink?: { emitTelemetry: (event: TelemetryEvent) => void };
  /**
   * Pain Ingress SPEC §9.6: lazy Workspace-level `automatic_pain_submission`
   * authorization probe, forwarded to PainSignalBridge. Consulted per call
   * so Owner revocation takes effect immediately, including on a cached
   * bridge. Absent = fail-closed for automatic_hook provenance.
   */
  isAutoPainSubmissionAuthorized?: () => boolean;
  /**
   * PRI-1283 R2: latest-consent gate for governance-sourced conversation
   * material. Consulted per assembly / per model invocation — a consent
   * revocation takes effect immediately, including on a cached bridge. ABSENT
   * = fail-closed for governance-sourced material (deny-all): consuming
   * consent-gated excerpts without an authorization check is the R2 gap.
   */
  sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
}

/** Funnel name for the Runtime v2 diagnosis path. */
const DIAGNOSTIC_FUNNEL_ID = 'pd-runtime-v2-diagnosis';

/** Default per-stage timeout (5 min). Same for monolith and split-per-stage. */
const DEFAULT_TIMEOUT_MS = 300_000;

/** Total timeout for the 3-stage split pipeline (3 × 20 min = 60 min).
 *  Local GPU inference (e.g. qwen3.6-27b-mtp with 200K context) needs
 *  10-18 min per stage; 20 min per stage provides headroom.
 *  Shared with pd-cli diagnose command. */
export const SPLIT_PIPELINE_TOTAL_TIMEOUT_MS = 3_600_000;

/**
 * R2 (2026-11-29, real-pipeline acceptance): the router stage's own budget is
 * this multiple of the root-cause/distiller stage budget. Evidence: the
 * router's RAW OUTPUT CONTRACT verbatim-reproduces Stage A rootCause+evidence
 * plus Stage B confidence (≈1.2-1.4× a root-cause payload); on the acceptance
 * endpoint (3.5-4.7 chars/s) that is deterministically over 1× — diag_router
 * attempt 1 timed out at its FULL budget while rootcause succeeded in 451s.
 * 1.5× gives ≈900s at the production-default 600s stage budget.
 */
export const DIAG_ROUTER_STAGE_TIMEOUT_MULTIPLIER = 1.5;

/** Resolved runtime configuration from funnel policy. */
/**
 * ADR-0029: 'pi-ai' is the only kind PD can build a bridge for. The field stays
 * the full RuntimeKind union because persisted run/task rows still carry the
 * historical literals as read-only legacy facts; resolving to anything else is a
 * fail-loud path, never a fallback onto some other runtime.
 */
export interface RuntimeConfig {
  runtimeKind: RuntimeKind;
  timeoutMs: number;
  agentId: string;
  provider?: string;
  model?: string;
  apiKeyEnv?: string;
  maxRetries?: number;
  /** Max output tokens (max_tokens) for pi-ai LLM calls. */
  maxTokens?: number;
  /** Optional reasoning level (flows from profile to PiAiRuntimeAdapter; PRI-758). */
  reasoning?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | false;
  /** Custom base URL for OpenAI-compatible providers not in pi-ai's built-in registry. */
  baseUrl?: string;
  /** Optional system prompt (flows from profile to PiAiRuntimeAdapter). */
  systemPrompt?: string;
  /**
   * PRI-719: the runtimeProfile id this config was resolved FROM (absent on
   * legacy/CLI-override resolutions). Lets run evidence answer
   * "which declared profile actually executed" without a second lookup.
   */
  runtimeProfileId?: string;
}

export interface RuntimeConfigError {
  ok: false;
  reason: string;
  message: string;
  nextAction: string;
}

export type RuntimeConfigResult = RuntimeConfig | RuntimeConfigError;

export function isRuntimeConfigError(result: RuntimeConfigResult): result is RuntimeConfigError {
  // eslint-disable-next-line no-restricted-syntax -- 'in' required for discriminated union narrowing (RuntimeConfig | RuntimeConfigError)
  return 'ok' in result && result.ok === false;
}

export interface ResolveRuntimeConfigOptions {
  requestedRuntimeKind?: string;
}

/** ADR-0029: the single fail-loud shape for a request that names the retired backend. */
function retiredRuntimeKindError(source: string): RuntimeConfigError {
  return {
    ok: false,
    reason: 'retired_runtime_kind',
    message: `The 'openclaw-cli' runtime backend is retired (ADR-0029): ${source}. PD runs internal agents only on its own pi-ai runtime, never through a host CLI agent session.`,
    nextAction: 'Use runtimeKind pi-ai with provider + model + apiKeyEnv in .pd/config.yaml runtimeProfiles',
  };
}

/**
 * Resolve runtime configuration from the pd-runtime-v2-diagnosis funnel policy.
 * Falls back to defaults if no funnel is found.
 *
 * @deprecated PRI-393: This function reads .state/workflows.yaml and MUST NOT be
 * called by production execution paths (probe, run-once, diagnose, pain-retry).
 * Use resolveRuntimeConfigFromPdConfig() with loadPdConfig() instead.
 * Retained only for legacy warning / migration detection.
 *
 * ADR-0029 retired the 'openclaw-cli' backend: requesting it, or finding it in a
 * legacy workflows.yaml policy, fails loud with `retired_runtime_kind` — there is
 * no host CLI agent session left to pick a mode for.
 *
 * When `requestedRuntimeKind === 'config'` (explicit config):
 *   - Config load failure, missing config, or schema error must fail loud.
 *   - Only non-explicit config compatibility paths allow fallback.
 */
export function resolveRuntimeConfig(stateDir: string, explicitConfig?: ResolveRuntimeConfigOptions): RuntimeConfigResult {
  const requestedRuntimeKind = explicitConfig?.requestedRuntimeKind;

  try {
    const loader = new WorkflowFunnelLoader(stateDir);
    const funnel = loader.getFunnel(DIAGNOSTIC_FUNNEL_ID);
    if (!funnel || !funnel.policy) {
      if (requestedRuntimeKind === 'config') {
        return {
          ok: false,
          reason: 'explicit_config_missing',
          message: 'runtime=config requested but no workflows.yaml funnel policy found',
          nextAction: 'Create a pd-runtime-v2-diagnosis funnel policy in workflows.yaml, or configure a pi-ai runtime profile in .pd/config.yaml',
        };
      }

      if (requestedRuntimeKind === 'openclaw-cli') {
        return retiredRuntimeKindError('it was requested explicitly (--runtime openclaw-cli)');
      }

      return {
        runtimeKind: 'pi-ai',
        timeoutMs: DEFAULT_TIMEOUT_MS,
        agentId: 'main',
      };
    }
    const {policy} = funnel;
    if (policy.runtimeKind === 'openclaw-cli') {
      return retiredRuntimeKindError('the workflows.yaml pd-runtime-v2-diagnosis policy sets runtimeKind: openclaw-cli');
    }
    const config: RuntimeConfig = {
      runtimeKind: policy.runtimeKind ?? 'pi-ai',
      timeoutMs: policy.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      agentId: 'main',
      provider: policy.provider,
      model: policy.model,
      apiKeyEnv: policy.apiKeyEnv,
      maxRetries: policy.maxRetries,
      baseUrl: policy.baseUrl,
    };

    return config;
  } catch (err) {
    if (requestedRuntimeKind === 'config') {
      return {
        ok: false,
        reason: 'explicit_config_load_failed',
        message: `runtime=config requested but config load failed: ${err instanceof Error ? err.message : String(err)}`,
        nextAction: 'Fix the workflows.yaml funnel policy, or configure a pi-ai runtime profile in .pd/config.yaml',
      };
    }

    console.warn(`[PainSignalRuntimeFactory] Funnel loading failed for ${DIAGNOSTIC_FUNNEL_ID}, using defaults: ${String(err)}`);
    return {
      runtimeKind: 'pi-ai',
      timeoutMs: DEFAULT_TIMEOUT_MS,
      agentId: 'main',
    };
  }
}

/**
 * Validate runtime configuration before adapter creation (D-02).
 * Throws plain Error (not PDRuntimeError) for config issues (D-06).
 * Includes migration guidance for D-05 breaking change.
 */
export function validateRuntimeConfig(config: RuntimeConfig): void {
  // ADR-0029: pi-ai is the only executable backend. Any other kind that reaches
  // validation is either the retired openclaw-cli or a historical enum member
  // that never had an adapter here — both fail loud (rc-3, rc-9).
  if (config.runtimeKind !== 'pi-ai') {
    throw new Error(
      `[PainSignalRuntimeFactory] runtimeKind '${config.runtimeKind}' is not executable by PD. ` +
      `pi-ai is the only runtime backend for internal agents (ADR-0029). ` +
      `nextAction: set runtimeKind: pi-ai with provider + model + apiKeyEnv in .pd/config.yaml runtimeProfiles.`,
    );
  }

  if (config.runtimeKind === 'pi-ai') {
    const missing: string[] = [];
    if (!config.provider) missing.push('provider');
    if (!config.model) missing.push('model');
    if (!config.apiKeyEnv) missing.push('apiKeyEnv');

    // Non-built-in providers require baseUrl
    if (config.provider) {
      if (!isBuiltinPiAiProvider(config.provider) && !config.baseUrl) {
        missing.push('baseUrl');
      }
    }

    if (missing.length > 0) {
      throw new Error(
        `[PainSignalRuntimeFactory] Missing required fields for runtimeKind 'pi-ai': ${missing.join(', ')}. ` +
        `Add these fields to your workflows.yaml pd-runtime-v2-diagnosis funnel policy. ` +
        `Example:\n` +
        `  policy:\n` +
        `    runtimeKind: pi-ai\n` +
        `    provider: xiaomi-coding\n` +
        `    model: mimo-v2.5-pro\n` +
        `    apiKeyEnv: ANTHROPIC_AUTH_TOKEN\n` +
        `    baseUrl: https://token-plan-cn.xiaomimimo.com/v1\n` +
        `\nnextAction: fill these fields in .pd/config.yaml runtimeProfiles (or Console -> Control Center). pi-ai is the only runtime backend PD runs internal agents on (ADR-0029).`,
      );
    }
  }
}

/**
 * PRI-719: taskKind → internalAgents.agents key for the consumer/run-once
 * peer stages. `rollout_reviewer` maps to the camelCase agent name
 * `rolloutReviewer` (INTERNAL_AGENT_NAMES); diagnostic stages are NOT here —
 * they run through the pain-signal bridge, which owns the diagnostician
 * binding.
 */
export const AGENT_NAME_FOR_TASK_KIND: Readonly<Record<string, InternalAgentName>> = {
  dreamer: 'dreamer',
  philosopher: 'philosopher',
  scribe: 'scribe',
  artificer: 'artificer',
  evaluator: 'evaluator',
  rollout_reviewer: 'rolloutReviewer',
};

interface ResolveRuntimeConfigForAgentOptions {
  /** Env var accessor for readiness checks. */
  readonly getEnvVar: (name: string) => string | undefined;
  /**
   * PRI-719: resolve the binding even when the agent is disabled. The
   * consumer's per-stage scope is governed by the internalization_full_chain
   * FLAG, not by internalAgents.agents[kind].enabled — the shipped default
   * config disables philosopher/evaluator/rolloutReviewer yet the full-chain
   * consumer runs them. `enabled` gates the pain-signal bridge
   * (diagnostician). Lifts only the gate, through the SAME binding
   * authority, via a read-only re-enabled view of the config.
   */
  readonly ignoreAgentEnabled?: boolean;
}

/**
 * PRI-719: per-agent runtime config resolution.
 *
 * Same binding → readiness → adapter-config pipeline as
 * resolveRuntimeConfigFromPdConfig, parameterized by the internal agent name
 * so each peer stage resolves ITS OWN
 * `internalAgents.agents[agent].runtimeProfile` (falling back to
 * defaultRuntime). Consumer/run-once must resolve per leased/selected task
 * kind — sharing one agent's binding across the whole chain silently
 * ignored every other agent's declared profile (EP002-R2 F4).
 */
/**
 * Shared tail of profile resolution: readiness -> adapter config -> RuntimeConfig.
 *
 * Shared by the agent-binding path and the capability-profile path
 * (PRI-917 v0.3.2 §8: the reuse evaluation capability is NOT an agent, so it
 * resolves from its own named config section rather than an agent binding).
 * One implementation so the two paths cannot drift in readiness rules or in
 * the run-evidence profile identity.
 */
function resolveRuntimeConfigForProfileImpl(args: {
  profile: RuntimeProfile;
  profileId: string;
  getEnvVar: (name: string) => string | undefined;
  subject: 'Agent' | 'Capability';
}): RuntimeConfigResult {
  const { profile, profileId, getEnvVar, subject } = args;
  // Check readiness (env vars, provider, etc.)
  const readiness = checkAgentRuntimeReadiness(profile, getEnvVar);
  if (readiness.readiness !== 'ready') {
    return {
      ok: false,
      reason: readiness.readiness,
      message: readiness.reason ?? `${subject} runtime profile '${profileId}' is not ready`,
      nextAction: readiness.nextAction ?? 'Check .pd/config.yaml runtime profile configuration',
    };
  }

  // Convert profile to adapter config. Only a pi-ai profile can reach here:
  // readiness answers needs_setup for the retired 'openclaw' type (ADR-0029)
  // and createAdapterConfigFromProfile throws for anything but pi-ai.
  const adapterConfig = createAdapterConfigFromProfile(profile, '');

  return {
    runtimeKind: 'pi-ai',
    provider: adapterConfig.provider,
    model: adapterConfig.model,
    apiKeyEnv: adapterConfig.apiKeyEnv,
    baseUrl: adapterConfig.baseUrl,
    timeoutMs: adapterConfig.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRetries: adapterConfig.maxRetries,
    maxTokens: adapterConfig.maxTokens,
    agentId: 'main',
    // PRI-719: profile identity for run evidence (declared == executed).
    runtimeProfileId: profileId,
    ...(adapterConfig.reasoning !== undefined ? { reasoning: adapterConfig.reasoning } : {}),
    ...(adapterConfig.systemPrompt ? { systemPrompt: adapterConfig.systemPrompt } : {}),
  };
}

export function resolveRuntimeConfigForAgent(
  effectiveConfig: EffectivePdConfig,
  agentName: InternalAgentName,
  options: ResolveRuntimeConfigForAgentOptions,
): RuntimeConfigResult {
  const { getEnvVar, ignoreAgentEnabled } = options;
  // Resolve binding for the requested agent
  let bindingResult = resolveAgentRuntimeBinding(effectiveConfig, agentName);
  if (!bindingResult.ok && ignoreAgentEnabled === true && bindingResult.readiness === 'disabled') {
    const { agents } = effectiveConfig.config.internalAgents;
    const agentBinding = agents[agentName];
    bindingResult = resolveAgentRuntimeBinding({
      ...effectiveConfig,
      config: {
        ...effectiveConfig.config,
        internalAgents: {
          ...effectiveConfig.config.internalAgents,
          agents: {
            ...agents,
            [agentName]: { ...agentBinding, enabled: true },
          },
        },
      },
    }, agentName);
  }
  if (!bindingResult.ok) {
    return {
      ok: false,
      reason: bindingResult.readiness,
      message: bindingResult.reason,
      nextAction: bindingResult.nextAction,
    };
  }

  return resolveRuntimeConfigForProfileImpl({ profile: bindingResult.profile, profileId: bindingResult.profileId, getEnvVar, subject: 'Agent' });
}

/**
 * Resolve runtime configuration from a NAMED profile id rather than an agent
 * binding (PRI-917 v0.3.2 §8 — the Semantic Reuse Evaluation Capability is a
 * dedicated config section, NOT an internal agent, so it must not acquire an
 * `internalAgents.agents[*]` entry in order to reach a profile).
 *
 * Fail-closed: an unknown profile id is a config error, never a silent
 * fallback onto some other profile's LLM.
 */
export function resolveRuntimeConfigForProfile(
  effectiveConfig: EffectivePdConfig,
  profileId: string,
  getEnvVar: (name: string) => string | undefined,
): RuntimeConfigResult {
  const profile = effectiveConfig.config.runtimeProfiles[profileId];
  if (!profile) {
    return {
      ok: false,
      reason: 'profile_not_found',
      message: `runtime profile '${profileId}' is not defined in runtimeProfiles`,
      nextAction: 'Add the profile to .pd/config.yaml runtimeProfiles, or point reuseEvaluation.runtimeProfile at an existing id',
    };
  }
  return resolveRuntimeConfigForProfileImpl({ profile, profileId, getEnvVar, subject: 'Capability' });
}

/**
 * PRI-917 v0.3.3 (OD-PRI917-05) — build the auto-path Reuse Review Gate
 * recommendation hook from the `reuseEvaluation` config section.
 *
 * Single implementation shared by all three automatic intake construction
 * sites (this factory + `pd diagnose` + `pd pain-retry`). Returns `undefined`
 * when the capability is disabled or no effective config was supplied — the
 * caller then injects nothing and intake behaves EXACTLY as before v0.3.3
 * (SPEC T11: the rollback switch). The returned hook NEVER throws and NEVER
 * returns a decision: every failure degrades to `{ status: 'unavailable' }`
 * so CREATE proceeds (Rule 4). It reads the ledger read-only
 * (readReusablePrinciples) to assemble the proposal texts — the same data the
 * `pd candidate review` surface shows the Owner.
 */
export function createReuseRecommendationHook(args: {
  effectiveConfig?: EffectivePdConfig;
  workspaceDir: string;
  stateDir: string;
  getEnvVar?: (name: string) => string | undefined;
}): CandidateIntakeServiceOptions['reuseRecommendation'] {
  const effective = args.effectiveConfig;
  const capability = effective?.config.reuseEvaluation;
  if (!effective || !capability?.enabled) {
    return undefined;
  }
  const getEnv = args.getEnvVar ?? ((name: string) => process.env[name]);
  return async (claim, proposal) => {
    try {
      const profileId = capability.runtimeProfile ?? effective.config.internalAgents.defaultRuntime;
      const runtimeConfig = resolveRuntimeConfigForProfile(effective, profileId, getEnv);
      if (isRuntimeConfigError(runtimeConfig)) {
        return {
          status: 'unavailable',
          reason: `reuse profile resolution failed (${runtimeConfig.reason}): ${runtimeConfig.message}`,
        };
      }
      if (runtimeConfig.runtimeKind !== 'pi-ai') {
        return {
          status: 'unavailable',
          reason: `reuse evaluation requires a pi-ai runtime profile (profile '${profileId}' resolved to '${runtimeConfig.runtimeKind}')`,
        };
      }
      const byId = new Map(readReusablePrinciples(args.stateDir).map((principle) => [principle.id, principle]));
      const evaluationEntries = proposal.candidates.flatMap((entry) => {
        const principle = byId.get(entry.principleId);
        return principle
          ? [{ principleId: principle.id, text: principle.text, triggerPattern: principle.triggerPattern, action: principle.action }]
          : [];
      });
      if (evaluationEntries.length === 0) {
        return { status: 'unavailable', reason: 'shortlist principles not found in ledger' };
      }
      const adapter = new PiAiRuntimeAdapter({
        provider: String(runtimeConfig.provider),
        model: String(runtimeConfig.model),
        apiKeyEnv: String(runtimeConfig.apiKeyEnv),
        maxRetries: runtimeConfig.maxRetries,
        maxTokens: runtimeConfig.maxTokens,
        timeoutMs: runtimeConfig.timeoutMs,
        baseUrl: runtimeConfig.baseUrl,
        workspace: args.workspaceDir,
        ...(runtimeConfig.reasoning !== undefined ? { reasoning: runtimeConfig.reasoning } : {}),
        ...(runtimeConfig.systemPrompt ? { systemPrompt: runtimeConfig.systemPrompt } : {}),
      });
      const runner = new ReuseEvaluationRunner(
        { runtimeAdapter: adapter },
        { ...(capability.timeoutMs !== undefined ? { timeoutMs: capability.timeoutMs } : { ...(runtimeConfig.timeoutMs !== undefined ? { timeoutMs: runtimeConfig.timeoutMs } : {}) }) },
      );
      const output = await runner.recommend({ candidate: claim, candidates: evaluationEntries });
      const recommended: ReuseRecommendationOutcome = { status: 'recommended', ...output };
      return recommended;
    } catch (err: unknown) {
      const reason = err instanceof ReuseEvaluationError
        ? `${err.reason}: ${err.detail ?? err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
      return { status: 'unavailable', reason };
    }
  };
}

/**
 * PRI-306: Resolve runtime configuration from EffectivePdConfig.
 *
 * Uses resolveAgentRuntimeBinding() to determine which profile the diagnostician
 * should use, then checks readiness and produces adapter config.
 *
 * This is the new config-driven path that replaces WorkflowFunnelLoader.
 * When effectiveConfig is provided, this path takes precedence.
 */
export function resolveRuntimeConfigFromPdConfig(
  effectiveConfig: EffectivePdConfig,
  getEnvVar: (name: string) => string | undefined,
): RuntimeConfigResult {
  return resolveRuntimeConfigForAgent(effectiveConfig, 'diagnostician', { getEnvVar });
}

// Per-workspace+runtime bridge cache — same lifetime as process
// Key format: `${workspaceDir}:${runtimeKind}:...` (D-03). The openclawMode slot
// left with ADR-0029: pi-ai has no mode, so a bridge is keyed by workspace+kind.
const bridgeCache = new Map<string, PainSignalBridge>();
// Retired instances remain discoverable by workspace cleanup until their
// actual close completes, even after removal from the bounded cache.
const retiredBridges = new Map<string, Set<Promise<boolean>>>();
const pendingAcquisitions = new Map<string, Set<Promise<PainSignalBridge>>>();
const closingWorkspaces = new Map<string, Promise<void>>();

type RegisterBridgeBorrow = (release: () => Promise<void>) => void;

function borrowBridge(bridge: PainSignalBridge, registerBorrow?: RegisterBridgeBorrow): PainSignalBridge {
  if (registerBorrow !== undefined) {
    const release = bridge.retainFactoryBorrow();
    try {
      registerBorrow(release);
    } catch (error) {
      void release();
      throw error;
    }
  }
  return bridge;
}

function retireBridge(workspaceDir: string, bridge: PainSignalBridge): void {
  const pending = bridge.disposeWhenIdle();
  const retired = retiredBridges.get(workspaceDir) ?? new Set<Promise<boolean>>();
  retiredBridges.set(workspaceDir, retired);
  retired.add(pending);
  void pending.catch(() => undefined).finally(() => {
    retired.delete(pending);
    if (retired.size === 0 && retiredBridges.get(workspaceDir) === retired) retiredBridges.delete(workspaceDir);
  });
}

// SPEC-PD-PIPELINE-SPINE-001 review round 2 (P1-1): collaborator identity.
//
// Audit of what a bridge CAPTURES at construction, and what therefore belongs
// to its cache identity:
//
//   collaborator                          | captured by            | in the key
//   -------------------------------------- | ---------------------- | -----------
//   intentDocReader                        | Stage A runner         | identity
//   trajectoryTurnReader                   | context assembler      | identity
//   sourceMaterialAuthorization            | assembler + stage runners | identity
//   isAutoPainSubmissionAuthorized (probe) | bridge                 | identity
//   telemetrySink                          | bridge / runners       | identity
//   autoIntakeEnabled                      | bridge + intake        | value
//   workspace, runtime kind, feature toggles, reuse-gate config          | value
//   ledgerAdapter                          | bridge + intake        | NOT keyed:
//     the ledger authority of the workspace — every call site constructs an
//     equivalent instance per call and the existing cache contract reuses a
//     bridge across those calls (pain-signal-factory-intent-reader-wiring).
//
// The key used to encode only whether an intent reader was PRESENT, so a
// second entry calling with its OWN reader / authorization for the same
// workspace got the first entry's bridge and silently ran with the first
// entry's collaborators (e.g. the OpenClaw command's session reader replaced
// by the background auto-run's governance reader, or a sync entry's
// authorization replaced by deny-all).
//
// Identity is OBJECT identity — never presence, which cannot tell two
// different readers apart. The key carries only a process-local counter per
// object: no authorization content, consent state or secret ever reaches it.
// Object identity keeps the Owner's revocation immediate: the consent-ledger
// authorization and the governance reader re-read consent on every call, so a
// cached bridge built with the SAME objects already reflects a revocation.
//
// Bounded: a workspace slot keeps at most COLLABORATOR_VARIANTS_PER_SLOT
// variants (least-recently-used first). A superseded bridge is retired
// idle-safely — it finishes an operation that is already running and then
// releases its SQLite handles — so alternating entries can neither grow the
// cache nor leak handles, and are never interrupted mid-diagnosis.
//
// Cost note: call sites that construct fresh collaborator objects per call
// (the workspace workers, the auto-run) no longer hit the cache across
// calls; a bridge is built per diagnosis — milliseconds against the model
// calls a diagnosis itself takes. Collapsing those per-call constructions
// into stable per-workspace collaborators is the Phase 2A assembly work
// (PRI-1292 `resolveWorkspacePipelineHostDeps`), which restores the hits.
const collaboratorIdentities = new WeakMap<object, number>();
let nextCollaboratorIdentity = 1;

function collaboratorToken(value: object | undefined): string {
  if (value === undefined) return 'none';
  let identity = collaboratorIdentities.get(value);
  if (identity === undefined) {
    identity = nextCollaboratorIdentity;
    nextCollaboratorIdentity += 1;
    collaboratorIdentities.set(value, identity);
  }
  return `k${identity}`;
}

const COLLABORATOR_VARIANTS_PER_SLOT = 2;

/** Retire the least-recently-used collaborator variants of `slotKey` beyond
 * the per-slot bound (the cache's iteration order is insertion/recency). */
function evictSupersededCollaboratorVariants(workspaceDir: string, slotKey: string, keepKey: string): void {
  const prefix = `${slotKey}:`;
  const siblings = [...bridgeCache.keys()].filter((key) => key !== keepKey && key.startsWith(prefix));
  while (siblings.length > COLLABORATOR_VARIANTS_PER_SLOT - 1) {
    const evictedKey = siblings.shift();
    if (evictedKey === undefined) break;
    const evicted = bridgeCache.get(evictedKey);
    bridgeCache.delete(evictedKey);
    if (evicted !== undefined) {
      retireBridge(workspaceDir, evicted);
    }
  }
}

interface DisabledDiagnosticianRunnerOptions {
  /** Human-readable reason. Defaults to the canonical Owner-disable message. */
  readonly failureReason?: string;
  /** Recovery action surfaced to the Owner / CLI operator. */
  readonly nextAction?: string;
}

export const DIAGNOSTICIAN_DISABLED_FAILURE_REASON =
  'Diagnostician capability is disabled by Owner configuration (internalAgents.agents.diagnostician.enabled=false)';

const DIAGNOSTICIAN_DISABLED_NEXT_ACTION =
  'Enable internalAgents.agents.diagnostician.enabled in .pd/config.yaml (or Console → Control Center), then retry.';

/**
 * DisabledDiagnosticianRunner — the single representation of "Diagnostician is
 * not available" (PRI-638).
 *
 * Before PRI-638 this class was selected by the `diagnostician_split_pipeline`
 * feature flag, which made a rollout flag act as a second kill switch. The
 * Owner capability authority (`internalAgents.agents.diagnostician.enabled`) is
 * now the only thing that produces this runner.
 *
 * Contract (identical for every entrypoint):
 *   - status: 'failed'
 *   - errorCategory: 'capability_missing' (existing PDErrorCategory — reuse, do
 *     not invent a new enum)
 *   - zero provider/LLM calls: the runner never touches an adapter
 *   - attemptCount stays informational; the task is not marked failed by this
 *     runner, so no LLM retry budget is consumed (see PainSignalBridge)
 */
export class DisabledDiagnosticianRunner implements DiagnosticianRunnerLike {
  private readonly failureReason: string;
  private readonly nextAction: string;

  constructor(opts: DisabledDiagnosticianRunnerOptions = {}) {
    this.failureReason = opts.failureReason ?? DIAGNOSTICIAN_DISABLED_FAILURE_REASON;
    this.nextAction = opts.nextAction ?? DIAGNOSTICIAN_DISABLED_NEXT_ACTION;
  }

  async run(taskId: string): Promise<RunnerResult> {
    return {
      status: 'failed',
      taskId,
      errorCategory: 'capability_missing',
      failureReason: this.failureReason,
      nextAction: this.nextAction,
      attemptCount: 1,
    };
  }
}

// Pain Diagnosis Persistence: the bridge emits ad-hoc event names that are not
// in the closed TelemetryEventType union, so only the two persistence
// degradation events are mapped onto the registered degradation_triggered
// channel. The bridge's OTHER legacy event names (candidate_admission_decision,
// candidate_dreamer_task_seeded, candidate_dreamer_task_seed_failed,
// candidate_not_internalizable) were dormant on main — no emitter was wired
// there — and must STAY dormant here: forwarding them as degradation_triggered
// would mislabel routine admission decisions as degradations and change
// flag-off behavior (PR contract: flag off = zero effective surface).
const BRIDGE_DEGRADATION_EVENT_TYPES: ReadonlySet<string> = new Set([
  'pain_diagnosis_persist_skipped',
  'pain_diagnosis_persist_failed',
  // SPEC-CODEX-PAIN-CLOSURE-001 CR-03 (SPEC §7.1): a failed disposition
  // persist BLOCKS that candidate's governance writes for the round — a real
  // degradation that must reach the durable workspace sink, not stdout only.
  'admission_persistence_failed',
]);

/**
 * Map a PainSignalBridge telemetry event onto a storable TelemetryEvent.
 * Returns null for bridge events that were not emitted in production before
 * the persistence feature (they keep their pre-main dormant status).
 *
 * PRI-1146 (G6 / P1-01): REGISTERED event types pass through verbatim. The
 * closed union is the registration authority, so an event that is in it is a
 * real, first-class telemetry signal — mapping it to null (the pre-fix fate of
 * replay_review_source_invalid) silently dropped the bridge's skip evidence on
 * the production path.
 */
const BRIDGE_PASSTHROUGH_EVENT_TYPES: ReadonlySet<string> = new Set([
  'reuse_gate_triggered',
  // PRI-939 review fix (Codex P1 / CodeRabbit): the auto-path degradation
  // signal must survive the mapping so an injected workspace sink can persist
  // it (observation only — never decision storage, SPEC v0.3.2 §11).
  'reuse_evaluation_unavailable',
  // PRI-1146 G6 (rc-9): the replay intake review skipped a candidate because
  // its persisted owning payload was unparseable or a retired non-V2 shape —
  // the skip must reach the durable workspace sink, never vanish in mapping.
  'replay_review_source_invalid',
  // SPEC-PD-PIPELINE-SPINE-001 D4: the durable invalid-raw-kind refusal is
  // operator-visible audit telemetry, not a degradation event and must not
  // disappear at the bridge→workspace sink boundary.
  'candidate_seed_refused',
]);

export function mapBridgeTelemetryToStoreEvent(event: {
  eventType: string;
  traceId: string;
  timestamp: string;
  payload: Record<string, unknown>;
}): TelemetryEvent | null {
  // PRI-917 v0.3.3: the Reuse Review Gate's park observation passes through
  // verbatim under its own event type (observation only — it is never
  // decision storage). Everything else stays on the degradation-only allowlist.
  if (BRIDGE_PASSTHROUGH_EVENT_TYPES.has(event.eventType)) {
    return {
      eventType: event.eventType,
      traceId: event.traceId,
      timestamp: event.timestamp,
      sessionId: '',
      payload: event.payload,
    } as TelemetryEvent;
  }
  if (!BRIDGE_DEGRADATION_EVENT_TYPES.has(event.eventType)) return null;
  return {
    eventType: 'degradation_triggered',
    traceId: event.traceId,
    timestamp: event.timestamp,
    sessionId: '',
    payload: { component: 'PainSignalBridge', originalEventType: event.eventType, ...event.payload },
  };
}

/**
 * The single bridge→store telemetry emitter, shared by the factory and the
 * CLI diagnosis paths (PRI-935). Call sites must not re-implement the mapping
 * rule: only persistence-degradation events reach the store emitter, so
 * rc-9 observability stays identical wherever the bridge runs.
 */
export function createBridgeTelemetryEventEmitter(sink?: {
  emitTelemetry: (event: TelemetryEvent) => void;
}): {
  emitTelemetry: (event: Parameters<typeof mapBridgeTelemetryToStoreEvent>[0]) => void;
} {
  return {
    emitTelemetry: (event) => {
      const mapped = mapBridgeTelemetryToStoreEvent(event);
      // PRI-939 Option A: an injected workspace-scoped sink (host-runtime
      // WorkspaceTelemetryEmitter) lets short-lived CLI processes persist the
      // allowlisted events instead of emitting into the unsubscribed
      // singleton. Default stays the bare singleton — zero behavior change
      // for callers that do not opt in.
      if (mapped) (sink ?? storeEmitter).emitTelemetry(mapped);
    },
  };
}

// ── SPEC-PD-PIPELINE-SPINE-001 §4.3 (PRI-1292 Phase 2A) ─────────────────────
// Cache-free diagnostician runner assembly, extracted IN PLACE from
// constructBridge so the cached-bridge path, `pd diagnose run` and
// `pd pain retry` share ONE construction sequence instead of three hand-rolled
// copies (~100 duplicated lines per CLI). This function never touches
// `bridgeCache`: the CLI's `--runtime test-double` / `--no-intake` overrides
// and pain-retry's independent assembly cannot pollute or be swallowed by the
// process-level cache.

export interface CreateDiagnosticianRunnerBundleOptions {
  readonly workspaceDir: string;
  readonly ledgerAdapter: LedgerAdapter;
  readonly owner: string;
  readonly runtimeAdapter: PDRuntimeAdapter;
  /** Resolved runtime kind carried by the stage runners and the parent task. */
  readonly runtimeKind: string;
  /** Max wall clock for ONE stage; parent budget derives as 3× (existing contract). */
  readonly stageTimeoutMs: number;
  readonly effectiveConfig?: EffectivePdConfig;
  /**
   * Externally owned state manager. When provided it MUST already be
   * initialized; the bundle reuses `stateManager.connection` and `dispose()`
   * NEVER closes it — the caller's existing finally (CLI) or the wrapping
   * PainSignalBridge keeps ownership exactly as before.
   * When omitted, the bundle creates and owns one; `dispose()` closes it and
   * is idempotent.
   */
  readonly stateManager?: RuntimeStateManager;
  /**
   * Required executable-runner collaborators. Every production path constructs
   * an executable runner; post-processing-only reuse goes through the same
   * bridge and therefore must not be able to bypass this dependency contract.
   * There is no implicit non-executing runner mode.
   */
  readonly intentDocReader: IntentDocReader;
  readonly trajectoryTurnReader: TrajectoryTurnReader;
  readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
  /** Workspace-scoped sink for runner telemetry; absent = storeEmitter singleton. */
  readonly telemetrySink?: { emitTelemetry: (event: TelemetryEvent) => void };
}

export interface DiagnosticianRunnerBundle {
  readonly stateManager: RuntimeStateManager;
  /** True when the factory created `stateManager` and `dispose()` closes it. */
  readonly ownsStateManager: boolean;
  readonly contextAssembler: SqliteContextAssembler;
  readonly committer: SqliteDiagnosticianCommitter;
  readonly runner: DiagnosticianRunnerLike;
  readonly executionTiming: ReturnType<typeof resolveExecutionTiming>;
  /**
   * Release bundle-owned resources. Idempotent. With an externally provided
   * state manager this is a deliberate no-op: the CLI's existing finally
   * (or the wrapping bridge) closes the connection exactly once.
   */
  readonly dispose: () => Promise<void>;
}

export async function createDiagnosticianRunnerBundle(
  options: CreateDiagnosticianRunnerBundleOptions,
): Promise<DiagnosticianRunnerBundle> {
  const ownsStateManager = options.stateManager === undefined;
  const stateManager = options.stateManager ?? new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir: options.workspaceDir });
  if (workspaceIdentityForComparison(stateManager.workspaceDir) !== workspaceIdentityForComparison(options.workspaceDir)) {
    throw new Error(
      `[PainSignalRuntimeFactory] workspace mismatch: bundle workspaceDir '${options.workspaceDir}' `
      + `but stateManager workspaceDir '${stateManager.workspaceDir}'. Refusing to mix task state, consent, Intent and telemetry across workspaces.`,
    );
  }
  let initializedHere = false;
  try {
    if (ownsStateManager) {
      await stateManager.initialize();
      initializedHere = true;
    }

    // Single-connection topology (the CLI-proven one): every collaborator
    // below shares the state manager's connection. There is no second
    // SqliteConnection to track or mis-close.
    const { connection } = stateManager;
    const historyQuery = new SqliteHistoryQuery(connection);
    const committer = new SqliteDiagnosticianCommitter(connection);
    const trajectoryLocator = new SqliteTrajectoryLocator(connection);
    const sourceTraceLocator = new SqliteSourceTraceLocator(stateManager.taskStore, trajectoryLocator);

    const contextAssembler = new SqliteContextAssembler(
      stateManager.taskStore,
      historyQuery,
      stateManager.runStore,
      {
        sourceTraceLocator,
        trajectoryTurnReader: options.trajectoryTurnReader,
        sourceMaterialAuthorization: options.sourceMaterialAuthorization,
      },
    );

    // PRI-336: resolve outputLanguage from the entry-provided effective config
    // (same resolution authority as the cached-bridge path). Per ERR-002 the
    // degradation is observable, not a silent fallback.
    const resolvedLang = resolveOutputLanguage(options.effectiveConfig?.config.principles?.outputLanguage);
    const outputLanguage: OutputLanguage = resolvedLang.outputLanguage;
    if (resolvedLang.degradationWarning) {
      (options.telemetrySink ?? storeEmitter).emitTelemetry({
        eventType: 'degradation_triggered',
        traceId: `output-language-config-${Date.now()}`,
        timestamp: new Date().toISOString(),
        sessionId: '',
        payload: {
          component: 'DiagnosticianRunnerBundle',
          reason: 'invalid_output_language_config',
          warning: resolvedLang.degradationWarning,
          fallbackValue: resolvedLang.outputLanguage,
        },
      });
    }

    // SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §5.1: resolve the timing
    // contract ONCE and hand it to every stage.
    //
    // R2 (2026-11-29, real-pipeline acceptance): the router stage carries a
    // LARGER own budget than root-cause/distillation. Its RAW OUTPUT CONTRACT
    // makes it verbatim-reproduce Stage A's rootCause + evidence array plus
    // Stage B's confidence before its own recommendations — measured on the
    // acceptance endpoint at 3.5-4.7 chars/s that is 1.2-1.4× a root-cause
    // output, i.e. deterministic under-budgeting at 1× (diag_router attempt
    // 1 timed out at the full 600s while rootcause succeeded in 451s). The
    // multiplier is evidence-derived, not a guess; the parent budget becomes
    // the SUM of the stage needs (2×stage + 1.5×stage) instead of the old
    // flat 3× so "any stage failed once" no longer guarantees a router
    // starved of parent budget.
    const routerStageTimeoutMs = Math.round(options.stageTimeoutMs * DIAG_ROUTER_STAGE_TIMEOUT_MULTIPLIER);
    const executionTiming = resolveExecutionTiming({
      stageTimeoutMs: options.stageTimeoutMs,
      parentBudgetMs: options.stageTimeoutMs * 2 + routerStageTimeoutMs,
    });
    const stageRunnerOptions = {
      owner: options.owner,
      runtimeKind: options.runtimeKind,
      outputLanguage,
      effectiveConfig: options.effectiveConfig,
      timeoutMs: executionTiming.stageTimeoutMs,
      leaseTtlMs: executionTiming.leaseTtlMs,
      heartbeatIntervalMs: executionTiming.heartbeatIntervalMs,
    };
    const routerRunnerOptions = {
      ...stageRunnerOptions,
      timeoutMs: routerStageTimeoutMs,
    };
    const runnerEventEmitter = options.telemetrySink ?? storeEmitter;

    const rootCauseRunner = new DiagRootCauseRunner(
      { stateManager, runtimeAdapter: options.runtimeAdapter, eventEmitter: runnerEventEmitter, artifactStore: stateManager.piArtifactStore, validator: new DefaultDiagRootCauseValidator(), contextAssembler, intentDocReader: options.intentDocReader, sourceMaterialAuthorization: options.sourceMaterialAuthorization },
      stageRunnerOptions,
    );
    const distillerRunner = new DiagDistillerRunner(
      { stateManager, runtimeAdapter: options.runtimeAdapter, eventEmitter: runnerEventEmitter, artifactStore: stateManager.piArtifactStore, validator: new DefaultDiagDistillerValidator(), sourceMaterialAuthorization: options.sourceMaterialAuthorization },
      stageRunnerOptions,
    );
    const routerRunner = new DiagRouterRunner(
      {
        stateManager, runtimeAdapter: options.runtimeAdapter, eventEmitter: runnerEventEmitter, artifactStore: stateManager.piArtifactStore, committer,
        // Same structural detection as the cached-bridge path: a narrow
        // LedgerAdapter double degrades to a typed `source_not_configured`
        // receipt (observable, never a guessed allowlist).
        trustedPrincipleSource: isRouterTrustedPrincipleSource(options.ledgerAdapter)
          ? options.ledgerAdapter
          : { readTrustedPrinciples: () => ({ status: 'unavailable' as const, reason: 'source_not_configured' as const }) },
        sourceMaterialAuthorization: options.sourceMaterialAuthorization,
      },
      routerRunnerOptions,
    );

    const runner: DiagnosticianRunnerLike = new SplitDiagnosticianRunner({
      rootCauseRunner,
      distillerRunner,
      routerRunner,
      stateManager,
      committer,
      runtimeKind: options.runtimeKind,
      perStageTimeoutMs: executionTiming.stageTimeoutMs,
      parentBudgetMs: executionTiming.parentBudgetMs,
      leaseTtlMs: executionTiming.leaseTtlMs,
      heartbeatIntervalMs: executionTiming.heartbeatIntervalMs,
    });

    let disposed = false;
    const dispose = async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      // Externally provided state manager: owned by the caller — never closed
      // here (no double-close; the CLI finally keeps its original duty).
      if (ownsStateManager) {
        await stateManager.close();
      }
    };

    return {
      stateManager,
      ownsStateManager,
      contextAssembler,
      committer,
      runner,
      executionTiming,
      dispose,
    };
  } catch (err) {
    // Construction failure must not leak the manager the bundle created; an
    // externally provided manager stays untouched (rc-9: the caller still
    // owns its cleanup).
    if (initializedHere) {
      await stateManager.close().catch(() => undefined);
    }
    throw err;
  }
}

async function constructBridge(
  opts: PainSignalRuntimeFactoryOptions,
  runtimeConfig: RuntimeConfig,
  // PRI-917 v0.3.3 review fix (P2-1): the reuse-gate hook is built ONCE by
  // createPainSignalBridge so the hook's captured reuseEvaluation config and
  // the cache key can never disagree about whether the gate is on.
  construction: {
    diagnosisPersistenceEnabled: boolean;
    fullPipelinePromptSeeds: boolean;
    reuseRecommendation: CandidateIntakeServiceOptions['reuseRecommendation'];
  },
): Promise<PainSignalBridge> {
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir: opts.workspaceDir });
  await stateManager.initialize();
  // Ownership rule: constructBridge owns this manager until PainSignalBridge
  // construction succeeds. Any adapter/bundle/bridge constructor failure closes
  // it exactly once here; after success the bridge's dispose() is the only owner.
  let bridgeOwnsStateManager = false;
  try {
  // ADR-0029: one adapter, one construction site. validateRuntimeConfig already
  // rejected every other kind before this point.
  const runtimeAdapter: PDRuntimeAdapter = new PiAiRuntimeAdapter({
        provider: String(runtimeConfig.provider),
        model: String(runtimeConfig.model),
        apiKeyEnv: String(runtimeConfig.apiKeyEnv),
        maxRetries: runtimeConfig.maxRetries,
        maxTokens: runtimeConfig.maxTokens,
        timeoutMs: runtimeConfig.timeoutMs,
        baseUrl: runtimeConfig.baseUrl,
        workspace: opts.workspaceDir,
    ...(runtimeConfig.reasoning !== undefined ? { reasoning: runtimeConfig.reasoning } : {}),
    ...(runtimeConfig.systemPrompt ? { systemPrompt: runtimeConfig.systemPrompt } : {}),
  });

  // PRI-1292 Phase 2A: the diagnostician runner chain is assembled by the ONE
  // cache-free bundle (same sequence `pd diagnose run` / `pd pain retry` use).
  // This bridge path passes its own just-created stateManager, so the bundle
  // owns nothing — the bridge's dispose() keeps closing it exactly as before.
  // The bundle resolves outputLanguage (incl. the ERR-002 degradation event),
  // execution timing and the single-connection collaborator topology.
  const bundle = await createDiagnosticianRunnerBundle({
    workspaceDir: opts.workspaceDir,
    ledgerAdapter: opts.ledgerAdapter,
    owner: opts.owner ?? 'pain-signal-bridge',
    runtimeAdapter,
    runtimeKind: runtimeConfig.runtimeKind,
    stageTimeoutMs: runtimeConfig.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    effectiveConfig: opts.effectiveConfig,
    stateManager,
    intentDocReader: opts.intentDocReader,
    trajectoryTurnReader: opts.trajectoryTurnReader,
    sourceMaterialAuthorization: opts.sourceMaterialAuthorization,
    telemetrySink: opts.telemetrySink,
  });

  // PRI-917 v0.3.3 — auto-path Reuse Review Gate: inject the semantic reuse
  // recommendation hook handed down from createPainSignalBridge. `undefined`
  // when reuseEvaluation is disabled or no effective config was supplied →
  // the gate reports 'not_configured' and intake behaves EXACTLY as before
  // v0.3.3 (SPEC T11 rollback switch).
  const intakeService = new CandidateIntakeService({
    stateManager,
    ledgerAdapter: opts.ledgerAdapter,
    ...(construction.reuseRecommendation
      ? { reuseRecommendation: construction.reuseRecommendation, reuseStateDir: opts.stateDir }
      : {}),
  });

  const bridge = new PainSignalBridge({
    stateManager: bundle.stateManager,
    runner: bundle.runner,
    intakeService,
    ledgerAdapter: opts.ledgerAdapter,
    autoIntakeEnabled: opts.autoIntakeEnabled ?? true,
    workspaceDir: opts.workspaceDir,
    diagnosisPersistenceEnabled: construction.diagnosisPersistenceEnabled,
    // PRI-720: seed-time full-chain override for prompt/defer_archive chains
    // (prompt_full_pipeline flag; Owner switch via Console / config file).
    fullPipelinePromptSeeds: construction.fullPipelinePromptSeeds,
    isAutoPainSubmissionAuthorized: opts.isAutoPainSubmissionAuthorized,
    // rc-9: the persistence path must degrade observably in production. Only
    // the persistence degradation events are forwarded (see
    // createBridgeTelemetryEventEmitter); other bridge events stay dormant as on main.
    // PRI-939 Option A: forward into the caller's workspace-scoped sink when
    // provided (CLI short processes) so allowlisted events persist.
    eventEmitter: createBridgeTelemetryEventEmitter(opts.telemetrySink),
    // PRI-1292 Phase 2A: the bundle's single-connection topology removed the
    // extra SqliteConnection — dispose() closes the state manager, whose own
    // connection serves every collaborator.
    ownedResources: [],
  });

  bridgeOwnsStateManager = true;
  return bridge;
  } catch (err) {
    if (!bridgeOwnsStateManager) {
      await stateManager.close().catch(() => undefined);
    }
    throw err;
  }
}

/**
 * PRI-624: dispose + drop every cached bridge for a workspace, releasing
 * their SQLite handles. Per-cycle workers (Companion workspace worker) call
 * this after execution; long-lived hosts that reuse the cached bridge do not.
 */
export async function disposePainSignalBridgesForWorkspace(workspaceDir: string): Promise<void> {
  const existing = closingWorkspaces.get(workspaceDir);
  if (existing !== undefined) return existing;
  const cleanup = (async () => {
    await Promise.allSettled([...(pendingAcquisitions.get(workspaceDir) ?? [])]);
    const prefix = `${workspaceDir}:`;
    for (const [key, bridge] of bridgeCache) {
      if (key.startsWith(prefix)) {
        bridgeCache.delete(key);
        retireBridge(workspaceDir, bridge);
      }
    }
    await Promise.allSettled([...(retiredBridges.get(workspaceDir) ?? [])]);
  })();
  closingWorkspaces.set(workspaceDir, cleanup);
  try {
    await cleanup;
  } finally {
    if (closingWorkspaces.get(workspaceDir) === cleanup) closingWorkspaces.delete(workspaceDir);
  }
}

/**
 * Invalidate the cached bridge for a workspace (for testing).
 * Covers both split and disabled pipeline variants.
 */
/**
 * Create (or return cached) PainSignalBridge for a workspace.
 *
 * Initialization is performed on first call for a workspace (async).
 * Subsequent calls for the same workspace return the cached bridge synchronously.
 *
 * Cache key is workspaceDir — one bridge per workspace per process.
 */

async function createDisabledBridge(
  opts: PainSignalRuntimeFactoryOptions,
  capability: Extract<DiagnosticianCapability, { available: false }>,
  registerBorrow?: RegisterBridgeBorrow,
): Promise<PainSignalBridge> {
  const disabledCacheKey = `${opts.workspaceDir}:${DISABLED_BRIDGE_CACHE_SLOT}`;
  const cached = bridgeCache.get(disabledCacheKey);
  if (cached) {
    return borrowBridge(cached, registerBorrow);
  }

  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir: opts.workspaceDir });
  await stateManager.initialize();

  const intakeService = new CandidateIntakeService({
    stateManager,
    ledgerAdapter: opts.ledgerAdapter,
  });

  const bridge = new PainSignalBridge({
    stateManager,
    runner: new DisabledDiagnosticianRunner({
      failureReason: `${capability.message} (${DIAGNOSTICIAN_DISABLED_FAILURE_REASON})`,
      nextAction: capability.nextAction,
    }),
    intakeService,
    ledgerAdapter: opts.ledgerAdapter,
    autoIntakeEnabled: opts.autoIntakeEnabled ?? true,
    workspaceDir: opts.workspaceDir,
    // No diagnosis runs, so nothing can be persisted by the persistence path.
    diagnosisPersistenceEnabled: false,
    // No diagnosis runs → no candidates → no seeding; the PRI-720 override is
    // irrelevant on the disabled bridge.
    fullPipelinePromptSeeds: false,
    // PRI-638 P1-A: mark this bridge so onPainDetected / executePendingDiagnosis
    // only ENSURE a durable task exists and never reset existing task state.
    capabilityDisabled: { reason: capability.message, nextAction: capability.nextAction },
    isAutoPainSubmissionAuthorized: opts.isAutoPainSubmissionAuthorized,
    ownedResources: [],
  });

  const winner = bridgeCache.get(disabledCacheKey);
  if (winner !== undefined && winner !== bridge) {
    // Borrow the winner before awaiting disposal of the losing constructor.
    const borrowed = borrowBridge(winner, registerBorrow);
    await bridge.dispose().catch(() => undefined);
    return borrowed;
  }
  bridgeCache.set(disabledCacheKey, bridge);
  return borrowBridge(bridge, registerBorrow);
}



async function createPainSignalBridgeInner(
  opts: PainSignalRuntimeFactoryOptions,
  registerBorrow?: RegisterBridgeBorrow,
): Promise<PainSignalBridge> {
  // PRI-638: the capability decision comes FIRST and from ONE authority.
  //
  // Previously an Owner-disabled Diagnostician made this function throw, which
  // (a) was interpreted by every caller as an unexpected runtime failure and
  // (b) destroyed the Pain: `PainToPrincipleService.recordPain` calls this
  // before `onPainDetected`/`submitPainSignal`, and those are the only writers
  // of the durable diagnosis task. Owner-disabling the agent therefore meant
  // the Pain never reached the task store and could never be recovered.
  //
  // The disabled bridge keeps the durable path alive while guaranteeing zero
  // provider calls, so re-enabling the agent is enough to resume.
  const capability = resolveDiagnosticianCapability(opts.effectiveConfig);
  if (!capability.available) {
    return createDisabledBridge(opts, capability, registerBorrow);
  }

  // PRI-306: Prefer config-driven binding when effectiveConfig is provided
  let runtimeConfig: RuntimeConfigResult;
  if (opts.effectiveConfig) {
    const getEnv = opts.getEnvVar ?? ((name: string) => process.env[name]);
    runtimeConfig = resolveRuntimeConfigFromPdConfig(opts.effectiveConfig, getEnv);
  } else {
    runtimeConfig = resolveRuntimeConfig(opts.stateDir);
  }

  if (isRuntimeConfigError(runtimeConfig)) {
    throw new Error(
      `[PainSignalRuntimeFactory] Config resolution failed: ${runtimeConfig.reason}. ` +
      `${runtimeConfig.message}. nextAction: ${runtimeConfig.nextAction}`,
    );
  }
  validateRuntimeConfig(runtimeConfig);

  // Pain Diagnosis Persistence: resolve the flag before the cache key so a
  // later call with the flag toggled cannot collide with a cached bridge.
  let diagnosisPersistenceEnabled = false;
  // PRI-720: same cache-key discipline for the full-prompt-pipeline override —
  // a toggle must never resurrect a bridge cached under the other topology.
  let fullPipelinePromptSeeds = false;
  if (opts.effectiveConfig) {
    const featureFlags = computeFeatureFlagsFromConfig(opts.effectiveConfig);
    diagnosisPersistenceEnabled = isFeatureEnabled(featureFlags, 'pain_diagnosis_persistence');
    fullPipelinePromptSeeds = isFeatureEnabled(featureFlags, 'prompt_full_pipeline');
  }
  // PRI-1229/B-phase: same cache-key discipline for the intent anchoring
  // chain. The Stage A reader is captured at bridge construction; without the
  // flag in the key, a long-lived host (governance worker, OpenClaw plugin)
  // that cached a bridge while intent_engineering was ON would keep reading
  // INTENT.md through the old reader after the Owner switched it OFF — the
  // plugin reader hid this by re-reading config per read, but the neutral
  // host reader (and the SPEC §13.1 flag-first contract) binds to the config
  // the ENTRY provided. The flag therefore participates in the cache key.
  const intentAnchoringEnabled = isIntentAnchoringEnabled(opts.effectiveConfig);

  // PRI-917 v0.3.3 review fix (P2-1): build the reuse-gate hook BEFORE the
  // cache key and fold its presence into the key. A long-lived host (OpenClaw
  // plugin, Codex worker) re-reads config per pain event but reuses the cached
  // bridge, so a hook that captured the OLD reuseEvaluation setting would keep
  // running after the Owner flipped the switch — in BOTH directions — and the
  // T11 rollback would silently require a process restart. Same cache-key
  // discipline as the persistence / prompt-seed toggles below.
  const reuseRecommendation = createReuseRecommendationHook({
    effectiveConfig: opts.effectiveConfig,
    workspaceDir: opts.workspaceDir,
    stateDir: opts.stateDir,
    getEnvVar: opts.getEnvVar,
  });

  let reuseCacheKey = 'no-reuse-gate';
  if (reuseRecommendation && opts.effectiveConfig) {
    const { config } = opts.effectiveConfig;
    const profileId = config.reuseEvaluation?.runtimeProfile ?? config.internalAgents.defaultRuntime;
    const profile = config.runtimeProfiles[profileId];
    // Only validated, non-secret configuration participates. Sorting profile
    // fields keeps identical YAML configurations on the same cache slot.
    reuseCacheKey = createHash('sha256').update(JSON.stringify([
      profileId,
      config.reuseEvaluation?.timeoutMs,
      Object.entries(profile ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    ])).digest('hex');
  }
  // `slotKey` = everything a bridge depends on apart from its per-entry
  // collaborators (workspace, runtime kind, the toggles below, the reuse
  // gate, automatic intake). The collaborator tokens extend it into the
  // full cache key (see "collaborator identity" next to the cache).
  const slotKey = `${opts.workspaceDir}:${runtimeConfig.runtimeKind}:${diagnosisPersistenceEnabled ? 'pdp' : 'nopdp'}:${fullPipelinePromptSeeds ? 'pfp' : 'nopfp'}:${intentAnchoringEnabled ? 'ia' : 'noia'}:${reuseCacheKey}:${opts.autoIntakeEnabled === false ? 'noai' : 'ai'}`;
  const cacheKey = [
    slotKey,
    collaboratorToken(opts.intentDocReader),
    collaboratorToken(opts.trajectoryTurnReader),
    collaboratorToken(opts.sourceMaterialAuthorization),
    collaboratorToken(opts.telemetrySink),
    collaboratorToken(opts.isAutoPainSubmissionAuthorized),
  ].join(':');
  const cached = bridgeCache.get(cacheKey);
  if (cached) {
    // recency refresh for the per-slot bound
    bridgeCache.delete(cacheKey);
    bridgeCache.set(cacheKey, cached);
    return borrowBridge(cached, registerBorrow);
  }

  const bridge = await constructBridge(opts, runtimeConfig, {
    diagnosisPersistenceEnabled,
    fullPipelinePromptSeeds,
    reuseRecommendation,
  });
  // PRI-624: a concurrent constructor may have won the cache slot while we
  // were building — the loser self-disposes so its handles never leak.
  const winner = bridgeCache.get(cacheKey);
  if (winner !== undefined && winner !== bridge) {
    // Borrow the winner before awaiting disposal of the losing constructor.
    const borrowed = borrowBridge(winner, registerBorrow);
    await bridge.dispose().catch(() => undefined);
    return borrowed;
  }
  bridgeCache.set(cacheKey, bridge);
  const borrowed = borrowBridge(bridge, registerBorrow);
  evictSupersededCollaboratorVariants(opts.workspaceDir, slotKey, cacheKey);
  return borrowed;
}

/**
 * PRI-638: bridge for the "Owner disabled the Diagnostician" state.
 *
 * Deliberately built WITHOUT a runtime adapter — there is nothing to call, and
 * constructing one is what previously forced a hard throw. Everything the
 * durable Pain path needs (state manager + intake) is still wired, so pains
 * keep landing and can be diagnosed after the Owner re-enables the agent.
 */
export function invalidatePainSignalBridge(workspaceDir: string, runtimeKind?: string): void {
  // PRI-917 v0.3.3 review fix (P2-1): the cache key also encodes the reuse-gate
  // state now, so exact-key enumeration can miss entries. Drop every cache slot
  // of this workspace+runtime kind by prefix — the same discipline
  // disposePainSignalBridgesForWorkspace uses — instead of enumerating key
  // components by hand.
  const effectiveKind = runtimeKind ?? 'pi-ai';
  const retire = (key: string): void => {
    const bridge = bridgeCache.get(key);
    if (bridge === undefined) return;
    bridgeCache.delete(key);
    // Invalidation removes discoverability immediately but preserves any
    // outstanding factory borrow or operation until it is safe to close.
    retireBridge(workspaceDir, bridge);
  };
  retire(`${workspaceDir}:${DISABLED_BRIDGE_CACHE_SLOT}`);
  const kindPrefix = `${workspaceDir}:${effectiveKind}:`;
  for (const key of [...bridgeCache.keys()]) {
    if (key.startsWith(kindPrefix)) retire(key);
  }
}

/**
 * Supply registerBorrow for use across await or concurrent cleanup/eviction.
 * Release the registered lease in finally, even if no operation is started.
 * The legacy one-argument form is an unleased lookup for callers which
 * externally coordinate the workspace lifetime (including inspection tests).
 */
export async function createPainSignalBridge(
  opts: PainSignalRuntimeFactoryOptions,
  registerBorrow?: RegisterBridgeBorrow,
): Promise<PainSignalBridge> {
  const { workspaceDir } = opts;
  if (closingWorkspaces.has(workspaceDir)) throw new Error('PainSignalBridge workspace cleanup is in progress');
  const acquisition = createPainSignalBridgeInner(opts, registerBorrow);
  const pending = pendingAcquisitions.get(workspaceDir) ?? new Set<Promise<PainSignalBridge>>();
  pendingAcquisitions.set(workspaceDir, pending);
  pending.add(acquisition);
  try {
    return await acquisition;
  } finally {
    pending.delete(acquisition);
    if (pending.size === 0 && pendingAcquisitions.get(workspaceDir) === pending) pendingAcquisitions.delete(workspaceDir);
  }
}

