export {
  createDecisionRegistrationCapability,
  decisionRegistrationSchema,
  isDecisionRegistrationEnabledForHost,
  PENDING_DECISION_PROTOCOL,
  registerModeDeclaration,
  validatePendingDecisionRegistration,
  type DecisionCheckStatus,
  type DecisionCoverageSummary,
  type DecisionObligationStatus,
  type DecisionQuestionPrompt,
  type DecisionRegistrationHost,
  type DecisionRegistrationOutcome,
  type DecisionRegistrationSource,
  type DecisionValidationIssue,
  type PendingDecisionValidationOutcome,
  type RegisterModeDeclarationInput,
  type ValidatePendingDecisionRegistrationInput,
  type VerifiedDecisionInvocation,
} from './decision-registration.js';
export {
  attestHostDecisionInvocation,
  DECISION_ATTESTATION_VERSION,
  DEFAULT_DECISION_ATTESTATION_TTL_MS,
  digestDecisionRegistrationInput,
  readHostDecisionAttestation,
  type AttestHostDecisionInvocationInput,
  type DecisionAttestationHost,
  type HostDecisionAttestation,
  type HostDecisionAttestationResult,
  type ReadHostDecisionAttestationInput,
} from './decision-delivery/host-decision-attestation.js';
export {
  computeCrossCheckFromTrajectory,
  computePrincipleCrossCheck,
} from './decision-cross-check.js';
export { isDecisionRegistrationControlTool, parseNativeMcpHookToolName } from './production-policy-gate.js';
import { channel } from 'node:diagnostics_channel';
import {
  isHostEvent,
  isHostEventResult,
  type HostEvent,
  type HostEventResult,
  type HostEventEmitter,
} from '@principles/core/host';
import { loadPdConfigForPlugin } from './pd-config.js';
import { resolveAdaptiveSelectionModel, type AdaptivePriorityProvider } from './adaptive-priority-provider.js';
import { buildActivePrinciplePromptContext, type SessionSelectionOptions } from './active-principle-prompt.js';
import { buildActiveIntentPrompt, type ActiveIntentPromptResult } from './intent-doc-reader.js';
import {
  CODEX_INTENT_SAFE_UTF8_BYTES,
  decideSessionIntentInjection,
  recordSessionIntentInjected,
} from './intent-session-state.js';
import { captureExplicitOwnerIntentProposal } from './intent-proposal-capture.js';
import { getPromptModelCatalog, operatorDeclaredContextWindow, resolvePromptBudget } from '@principles/core/runtime';
import { resolveSessionSelectionFromConfig } from './session-selection-config.js';
import { buildRuntimeActivationsInjectedEvent } from './prompt-activation-event.js';
import { createProductionRuleHostGate, type ProductionRuleHostGateOptions, type RuleContextProvider, type RuleInputEnrichmentProvider } from './production-rulehost-gate.js';
import { createProductionPainEvidenceHandler, type PainDatabaseFactory, type PainEnrichmentProvider } from './production-pain-evidence.js';
import { capturePreGateOpportunity, recordForwardGateDecision } from './forward-observation.js';
import type { AfterToolCallEnvironmentFacts } from './environment-facts.js';
import type { GovernanceHostKind, ToolSemanticRegistry } from '@principles/core/runtime';

export * from './active-principle-prompt.js';
export * from './prompt-activation-event.js';
export * from './prompt-activation-authority.js';
export * from './prompt-injection-projection.js';
// SPEC PD_PROMPT_CAPACITY_V1: route-aware single-artifact deliverability
// precheck (B1 write gate + A candidate fit) and the per-live-activation
// injection status reader (A activation list). ONE implementation shared by
// Console and CLI — no per-entry cost logic in either consumer.
export * from './prompt-activation-deliverability.js';
export * from './prompt-injection-status.js';
// SPEC PD_PROMPT_CAPACITY_V1 Phase C (AC-12): honest read-model over the
// existing injection-event JSONL — unknown vs proven-zero never conflated.
export * from './prompt-injection-event-evidence.js';
// PRI-1371: fail-closed session traffic classification for the
// per-host Principle Usage read model.
export * from './session-traffic-class.js';
// PRI-1017: runtime budget OBSERVATION read model over the SAME injection
// events — console surfaces forecast under the budget the last real
// injection used (SPEC §6.1), labelled with source + observation time.
export * from './prompt-injection-budget-observation.js';
// RuleCode shadow telemetry scan: ONE filesystem reader for CLI promotion
// review and the Console Owner review (5B deduplication).
export * from './rulecode-event-collection.js';
export * from './pd-config.js';
// PD Home path authority is surfaced through host-runtime so host plugins do
// not need a second dependency or a private home-directory resolver.
export { resolvePdHome } from '@principles/install-layout';
export * from './production-rulehost-gate.js';
export * from './rule-policy-safety-circuit.js';
export * from './production-pain-evidence.js';
export * from './environment-facts.js';
export * from './forward-observation.js';
export * from './governance-observation-store.js';
// PRI-1265: the governance-observation-backed TrajectoryTurnReader injected by
// pd-cli diagnose/pain retry and the Codex/WorkBuddy workers.
export * from './governance-trajectory-turn-reader.js';
// PRI-1319: read-only access to the OpenClaw plugin's own user_turns/
// assistant_turns tables (same canonical workspace trajectory.db) — closes
// the audit's B-2 read gap for CLI/worker diagnosis paths.
export * from './plugin-trajectory-turn-store.js';
// SPEC-PD-TR-001: trajectory retention I/O boundary (lock + marker + export
// list + explicit VACUUM). The policy/batch engine is pure and lives in
// `@principles/core/runtime`.
export * from './trajectory-retention.js';
// PRI-1171: unified conversation-ingestion seam — the ONE host-neutral entry
// for transcript trajectory ingestion (source contract + shared pipeline +
// consent ledger v3 + text policy). Host decoders stay in their adapter
// packages; a new host implements TranscriptSourceAdapter with zero changes
// here.
export * from './conversation-ingestion/index.js';
// PRI-1283 R2: consent-ledger-backed source-material authorization port
// implementation (the product adapter for the core port).
export * from './source-material-authorization.js';
// PRI-1283 R3: consent-revocation sweep over persisted source-material excerpts.
export * from './source-revocation-sweep.js';
export * from './governance-signal-admission.js';
export * from './cue-feedback.js';
export { CODEX_NATIVE_PAIN_DELIVERY_ABI, CODEX_NATIVE_PAIN_DELIVERY_ABI_ENV, CODEX_NATIVE_PAIN_DELIVERY_WORKSPACE_ENV, isAdmittedCodexPainReservationCurrent, retireObservedCodexPainReservation, matchesRegisteredCodexPainDelivery, resolveCodexNativePainOwner, readCodexPainInvocation, readCodexPainReservation, reserveCodexPainInvocation } from './pain-delivery/codex-attempt-identity.js';
export * from './signal-classifier.js';
export * from './signal-rate-limiter.js';
export * from './adaptive-selection.js';
export * from './adaptive-priority-provider.js';
export * from './shared-decision-model.js';
// PRI-1196: background (async) Adaptive selection for the Codex host. Reuses
// the same candidates/gate/protocol/revalidation/capacity primitives; the
// first request goes out as Native and one directive may be appended later in
// the same turn.
export * from './adaptive-background-append.js';
export * from './session-async-principle-selection.js';
export * from './session-selection-cache-store.js';
export * from './hierarchical-principle-routing.js';
export * from './local-lexical-principle-scorer.js';
export * from './local-llm-principle-scorer.js';
export * from './session-selection-config.js';
export * from './stage2-context-hydrator.js';
export * from './signal-stage2-cycle.js';
export * from './pain-inbox.js';
export * from './trajectory-stall-detector.js';
export * from './idle-turn-audit.js';
export * from './idle-turn-auditor.js';
export * from './host-liveness-contract.js';
export {
  WORKER_LIVENESS_STAGE_DEADLINE_MS,
  createWorkerLogger,
  directoryExists,
  finalizeWorkerLiveness,
  settleTerminatedWorkerInvocation,
  withWorkerCycleLiveness,
  invocationIdLivenessPatch,
  isPlainRecord,
  readWorkerLiveness,
  resolveWorkerCycleDriver,
  writeWorkerLiveness,
} from './worker-liveness.js';
export type {
  WorkerCycleDriver,
  WorkerCycleLiveness,
  WorkerLivenessMode,
  WorkerLivenessSettlement,
  WorkerLivenessStage,
} from './worker-liveness.js';
// PRI-624 Slice C: shared internalization consumer execution (OpenClaw
// auto-consumer + Service-Host-spawned workspace workers call the same cycle).
export * from './internalization-consumer-governance.js';
// PRI-1293 R3 (export surface tightening): explicit whitelist instead of
// `export *` — the public API is the consumer cycle entry, the selected-task
// executor entry, and their necessary input/output types. The internal
// assembly helper types (SelectedTaskTelemetryEmitter /
// SelectedInternalizationTaskBaseDeps / SelectedEvaluatorRepairDeps /
// SelectedRolloutGovernanceDeps) stay module-exported for in-package wiring
// but are NOT part of the package public API: they are composition details
// of the input union, and callers construct them structurally.
// SelectedInternalizationTaskRunnerOptions IS public — pd-cli run-once
// constructs it directly (verified cross-package consumer).
// PRI-1301: the executor entries re-export from the executor module
// (pure move — identical symbol names/types; the cycle entries stay
// sourced from the consumer cycle module).
export {
  orderKindsByOldestReadyStage,
  oldestReadyAgeMs,
  runInternalizationConsumerCycle,
} from './internalization-consumer-cycle.js';
export type {
  ConsumerCycleLogger,
  ConsumerHostToolCatalog,
  InternalizationConsumerCyclePorts,
  InternalizationConsumerCycleOutcome,
  InternalizationConsumerCycleSignals,
} from './internalization-consumer-cycle.js';
export {
  executeSelectedInternalizationTask,
} from './internalization-task-executor.js';
export type {
  ExecuteSelectedInternalizationTaskInput,
  SelectedInternalizationTaskRunResult,
  SelectedInternalizationTaskRunnerOptions,
} from './internalization-task-executor.js';
// SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §4: pure adaptive schedule
// policy for the existing consumer timer chain (no new background service).
export * from './adaptive-consumer-schedule.js';
export * from './diagnostician-auto-run.js';
export { runSucceededDiagnosisPostProcessing, type DiagnosisPostProcessingReport } from './diagnosis-post-processing.js';
// SPEC-PD-PIPELINE-SPINE-001 §4.2 (PRI-1292 Phase 2A): the single workspace
// pipeline host collaborator assembly point — all five collaborators required,
// one shared consent-ledger authorization instance.
export * from './workspace-pipeline-host-deps.js';
// PRI-634-F R2: durable host-authored tool declaration — hosts persist, host-
// neutral consumers (pd-cli/pd-console) resolve through the ONE resolver.
export * from './host-tool-declaration.js';
export * from './host-tool-semantic-resolver.js';
// SPEC-PD-RULE-POLICY-001 Requirement 14: read-only trajectory timelines and
// production-parity fact reconstruction for offline RulePolicy replay.
export * from './rule-policy-replay-evidence.js';
export * from './rule-policy-production-route.js';
export { createRulePolicyGenerationEvidenceProvider } from './rule-policy-generation-evidence.js';
export { buildSituationGuidanceInjection } from './rule-policy-situation-injection.js';
export type { DecisionToolCapabilityStage, SituationGuidanceInjection } from './rule-policy-situation-injection.js';
// PRI-661: ONE evaluator replay-context builder for host-neutral CLI entries.
export * from './evaluator-runtime-context.js';
// PRI-634 A3: workspace-scoped critical telemetry — canonical implementation
// moved from openclaw-plugin so both hosts share ONE semantics.
export * from './workspace-telemetry-emitter.js';
// Anonymous Product Telemetry v1 (PRI-595~603) — opt-in, default-off,
// read-only with respect to all PD governance facts.
export * from './product-telemetry/consent-store.js';
export * from './product-telemetry/eligibility.js';
export * from './product-telemetry/exporter.js';
export * from './product-telemetry/milestone-readers.js';
export * from './product-telemetry/service.js';
// PRI-625 Slice D: Codex conversation-ingestion consent — G2A frozen
// disclosure SSoT constant + workspace consent record (governance layer; the
// runtime gate remains the feature flag alone).
export * from './codex-disclosure.js';
export * from './codex-ingestion-consent.js';
// PRI-625 Slice D: ONE §15 worker-mode authority, moved from codex-adapter so
// the CLI, the Console, and the worker share the same semantics.
export * from './codex-worker-status.js';
// WorkBuddy third host (SPEC workbuddy-host-adapter §5): the §15 worker-mode
// authority for the WorkBuddy governance workspace — same one-semantics
// placement as the Codex evaluation above, no ingestion step to gate.
export * from './workbuddy-worker-status.js';
// PRI-625 Slice D: transcript locator moved here so the §15 health service
// computes per-rollout lag with the SAME locator the catch-up path uses.
export * from './codex-transcript-locate.js';
export * from './codex-catch-up-warning-window.js';
// PD v2 Phase 1: shared intervention evidence ingress — the ONE validated
// entry point every host source (OpenClaw hooks, Codex pd-hook) uses to
// append normalized evidence. Never throws; never delays a hook.
export * from './intervention-evidence-ingress.js';
// PRI-1210: the durable degraded-enforcement marker was write-only. The reader
// is exported so `pd health`, `pd health --host codex` and the Console report
// the SAME three-state fact (healthy / degraded / unknown) instead of each
// re-deriving the marker path and parse rules.
export * from './degraded-enforcement-marker.js';
export * from './advisory-delivery.js';
export { createWorkspaceSessionActivityRowReader } from './fact-assembler.js';

export const HOST_RUNTIME_ROUTES = [
  'before_prompt_build',
  'before_tool_call',
  'after_tool_call',
] as const;

export type HostRuntimeRoute = (typeof HOST_RUNTIME_ROUTES)[number];
export type HostRuntimePort = (event: HostEvent) => HostEventResult | Promise<HostEventResult>;

export interface HostRuntimeOptions {
  beforePromptBuild: HostRuntimePort;
  beforeToolCall: HostRuntimePort;
  afterToolCall: HostRuntimePort;
}

export interface HostRuntimeHealth {
  ok: boolean;
  workspaceDir: string;
  routes: readonly HostRuntimeRoute[];
  reason?: string;
  nextAction?: string;
}

export interface HostRuntime {
  dispatch(event: HostEvent): Promise<HostEventResult>;
  health(workspaceDir: string): Promise<HostRuntimeHealth>;
}

export class HostRuntimeDispatchError extends Error {
  constructor(
    readonly reason: 'invalid_host_event' | 'unsupported_host_event' | 'invalid_handler_result' | 'lineage_mismatch',
    readonly nextAction: string,
  ) {
    super(`${reason}: ${nextAction}`);
    this.name = 'HostRuntimeDispatchError';
  }
}

function portFor(event: HostEvent, options: HostRuntimeOptions): HostRuntimePort {
  switch (event.kind) {
    case 'before_prompt_build':
      return options.beforePromptBuild;
    case 'before_tool_call':
      return options.beforeToolCall;
    case 'after_tool_call':
      return options.afterToolCall;
    default:
      throw new HostRuntimeDispatchError(
        'unsupported_host_event',
        `Only ${HOST_RUNTIME_ROUTES.join(', ')} are supported by the MVP host runtime`,
      );
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isAbsoluteWorkspace(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(value);
}

function hasValidRouteSemantics(event: HostEvent): boolean {
  if (!isNonEmptyString(event.context.workspaceDir) || !isAbsoluteWorkspace(event.context.workspaceDir)) return false;
  if (!isNonEmptyString(event.context.sessionId) || !isNonEmptyString(event.source)) return false;
  if (event.kind === 'before_tool_call' || event.kind === 'after_tool_call') {
    return isNonEmptyString(event.context.toolName);
  }
  return true;
}

function hasNonEmptyOptionalString(value: string | undefined): boolean {
  return value === undefined || isNonEmptyString(value);
}

function hasValidResultSemantics(event: HostEvent, result: HostEventResult): boolean {
  if (result.warnings !== undefined && (!Array.isArray(result.warnings) || !result.warnings.every(isNonEmptyString))) return false;
  if (result.metadata !== undefined && (typeof result.metadata !== 'object' || result.metadata === null || Array.isArray(result.metadata))) return false;
  if (!isNonEmptyString(result.source) || !hasNonEmptyOptionalString(result.reason) || !hasNonEmptyOptionalString(result.additionalContext)) {
    return false;
  }
  const hasReason = result.reason !== undefined;
  const hasModifiedInput = result.modifiedInput !== undefined;
  const hasAdditionalContext = result.additionalContext !== undefined;

  switch (event.kind) {
    case 'before_prompt_build':
      return (result.decision === 'allow' || result.decision === 'modify') && !hasReason && !hasModifiedInput;
    case 'before_tool_call':
      if (result.decision === 'observe') return false;
      if (result.decision === 'deny') return hasReason && !hasModifiedInput && !hasAdditionalContext;
      if (hasReason) return false;
      return !hasModifiedInput || result.decision === 'modify';
    case 'after_tool_call':
      return result.decision === 'observe' && !hasReason && !hasModifiedInput && !hasAdditionalContext;
    default:
      return false;
  }
}

export function createHostRuntime(options: HostRuntimeOptions): HostRuntime {
  return {
    async dispatch(event: HostEvent): Promise<HostEventResult> {
      if (!isHostEvent(event) || !hasValidRouteSemantics(event)) {
        throw new HostRuntimeDispatchError(
          'invalid_host_event',
          'Decode and validate the host event before dispatch',
        );
      }

      const result: unknown = await portFor(event, options)(event);
      if (!isHostEventResult(result) || !hasValidResultSemantics(event, result)) {
        throw new HostRuntimeDispatchError(
          'invalid_handler_result',
          `Handler for ${event.kind} must return a valid HostEventResult`,
        );
      }
      if (result.source !== event.source) {
        throw new HostRuntimeDispatchError(
          'lineage_mismatch',
          `Handler result source must match event source ${event.source}`,
        );
      }
      return result;
    },

    async health(workspaceDir: string): Promise<HostRuntimeHealth> {
      if (workspaceDir.trim().length === 0) {
        return {
          ok: false,
          workspaceDir,
          routes: HOST_RUNTIME_ROUTES,
          reason: 'workspace_dir_missing',
          nextAction: 'Resolve an absolute workspace directory before probing host runtime health',
        };
      }
      if (!isAbsoluteWorkspace(workspaceDir)) {
        return {
          ok: false,
          workspaceDir,
          routes: HOST_RUNTIME_ROUTES,
          reason: 'workspace_dir_invalid',
          nextAction: 'Resolve an absolute workspace directory before probing host runtime health',
        };
      }
      return { ok: true, workspaceDir, routes: HOST_RUNTIME_ROUTES };
    },
  };
}

export function createProductionHostRuntime(
  options: Partial<Pick<HostRuntimeOptions, 'afterToolCall'>> & {
    beforeToolCall?: HostRuntimePort;
    beforePromptBuild?: (
      event: HostEvent,
      prompt: Awaited<ReturnType<typeof buildActivePrinciplePromptContext>>,
      intent?: ActiveIntentPromptResult,
    ) => HostEventResult | Promise<HostEventResult>;
    ruleContextProvider?: RuleContextProvider;
    ruleInputEnrichmentProvider?: RuleInputEnrichmentProvider;
    painEnrichmentProvider?: PainEnrichmentProvider;
    painDatabaseFactory?: PainDatabaseFactory;
    /** PRI-640: host attribution supplied by the constructing host adapter (OpenClaw / Codex). */
    hostKind?: GovernanceHostKind;
    /** Host project cwd, distinct from the workspace owning shared PD state. */
    projectDir?: string;
    /**
     * Adapter-known environment facts for the event-scoped pre-gate opportunity
     * capture used by authorized E0 synthetic fixtures. PostToolUse no longer
     * writes environment snapshots. Only these allow-listed fields exist — an
     * adapter that does not know a fact omits it and the row records NULL
     * (unknown), never a guess and never a secret-bearing value.
     */
    afterToolCallEnvironment?: AfterToolCallEnvironmentFacts | ((event: HostEvent) => AfterToolCallEnvironmentFacts);
    /** PRI-634-F: host-declared tool semantics supplied by the constructing host adapter. */
    toolSemantics?: ToolSemanticRegistry;
    /**
     * SPEC-PD-RULE-POLICY-001: RulePolicyV2 gate wiring supplied by the host adapter: the reader of the
     * session's earlier tool calls (feeds the `session.*` facts) and whether the host can deliver a reminder.
     */
    rulePolicy?: ProductionRuleHostGateOptions['rulePolicy'];
    /**
     * PRI-1137: optional authoritative session-round key supplied by the host
     * adapter that actually owns an advancing user-turn authority. The
     * OpenClaw adapter forwards the trusted `nextSessionTurnOrdinal` value
     * here; Codex / WorkBuddy supply nothing because they have no user_turns
     * authority (a constant or a synthetic value would be a false fair-rotation
     * claim). Absent / `undefined` → `legacy_fifo_prefix_v1`, exactly as
     * before this convergence. Must be a positive integer when present.
     */
    roundKeyProvider?: (event: HostEvent) => number | undefined | Promise<number | undefined>;
    adaptiveGapProvider?: AdaptivePriorityProvider;
    /** The adapter has an authorized, ready deferred Native-gap delivery path. */
    deferredAdaptiveGap?: true;
    /** Optional, already-scoped single prompt target from the host adapter. Errors fail closed to Native. */
    adaptivePriorityProvider?: (event: HostEvent) => {
      artifactId: string;
      activationId: string;
      /**
       * PRI-1140: true when the provider resolved the target by CURRENT
       * principle identity (revision-resilient selection). The shared
       * assembly then runs its prioritized repack additively — it may place
       * the target first, but must never squeeze out content the native
       * baseline already assembled (otherwise the native baseline is kept and
       * `would_displace_native_assembly` is recorded). Absent/false keeps the
       * legacy pinned-identity semantics untouched.
       */
      additiveOnly?: boolean;
      hookInvocationId?: string;
      signal?: AbortSignal;
      deadlineAt?: number;
    } | undefined | Promise<{
      artifactId: string;
      activationId: string;
      additiveOnly?: boolean;
      hookInvocationId?: string;
      signal?: AbortSignal;
      deadlineAt?: number;
    } | undefined>;
    /**
     * Phase 3: optional opt-in session-level async Decisions tiered selection.
     * When absent, prompt assembly keeps existing fair_rotation_v1 / FIFO behavior.
     */
    sessionSelection?: Omit<SessionSelectionOptions, 'sessionId' | 'turnId' | 'currentInstruction'>;
    /** Optional bounded, read-only host facts; called only by the effective local lexical backend. */
    recentToolNamesProvider?: (event: HostEvent) => readonly string[] | undefined;
    /** Absolute remaining host deadline for short-lived synchronous hook processes. */
    sessionSelectionDeadlineAt?: number;
    /**
     * PRI-750: optional event emission port. When present, the shared-path
     * handlers record injection/tool events carrying the host's natural
     * turn/tool ids (turnId/toolCallId) in the same events_*.jsonl format as
     * the OpenClaw path (whose events additionally bind to
     * assistant_turns.run_id). Only the Codex host adapter wires this; the
     * OpenClaw plugin path owns its own emission.
     */
    events?: HostEventEmitter;
  } = {},
): HostRuntime {
  const productionGate = createProductionRuleHostGate({
    ...(options.hostKind ? { hostKind: options.hostKind } : {}),
    ...(options.projectDir ? { projectDir: options.projectDir } : {}),
    ...(options.ruleContextProvider ? { ruleContextProvider: options.ruleContextProvider } : {}),
    ...(options.ruleInputEnrichmentProvider ? { ruleInputEnrichmentProvider: options.ruleInputEnrichmentProvider } : {}),
    ...(options.toolSemantics ? { toolSemantics: options.toolSemantics } : {}),
    ...(options.rulePolicy ? { rulePolicy: options.rulePolicy } : {}),
  });
  const {afterToolCallEnvironment} = options;
  return createHostRuntime({
    afterToolCall: options.afterToolCall ?? createProductionPainEvidenceHandler({
      ...(options.painEnrichmentProvider ? { painEnrichmentProvider: options.painEnrichmentProvider } : {}),
      ...(options.painDatabaseFactory ? { painDatabaseFactory: options.painDatabaseFactory } : {}),
      ...(options.hostKind ? { hostKind: options.hostKind } : {}),
      ...(options.projectDir ? { projectDir: options.projectDir } : {}),
      ...(options.events ? { events: options.events } : {}),
    }),
    beforeToolCall: (() => {
      const gate = options.beforeToolCall ?? productionGate;
      const environmentProvider = typeof afterToolCallEnvironment === 'function'
        ? afterToolCallEnvironment
        : afterToolCallEnvironment !== undefined
          ? () => afterToolCallEnvironment
          : undefined;
      return async (event: HostEvent): Promise<HostEventResult> => {
        const capture = capturePreGateOpportunity(event, {
          ...(options.hostKind !== undefined ? { hostKind: options.hostKind } : {}),
          ...(environmentProvider !== undefined ? { environmentProvider } : {}),
          ...(options.projectDir ? { projectDir: options.projectDir } : {}),
        });
        // Only a scoped Lab preload subscribes. Freeze after the observation
        // commits and before any gate result or tool effect can enter the DBs.
        if (capture.captureGeneration) {
          const boundary = channel('pd.forward.pre-gate.committed');
          if (boundary.hasSubscribers) {
            const pending: Promise<void>[] = [];
            boundary.publish({workspace:event.context.workspaceDir,host:options.hostKind,
              opportunityId:capture.opportunityId,generation:capture.captureGeneration,pending});
            const outcomes = await Promise.allSettled(pending);
            if (outcomes.some(o=>o.status === 'rejected')) {
              capture.warnings.push('forward_freeze_failed: check Lab approvals, capture quota and snapshot consistency');
            }
          }
        }
        const result = await gate(event);
        const decisionWarnings = capture.opportunityId === null
          ? []
          : recordForwardGateDecision({ event, result, opportunityId: capture.opportunityId, hostKind: options.hostKind });
        const warnings = [...capture.warnings, ...decisionWarnings];
        if (warnings.length === 0) return result;
        return {
          ...result,
          warnings: [...(result.warnings ?? []).slice(0, 15), ...warnings].slice(0, 16),
          metadata: {
            ...(result.metadata ?? {}),
            forwardOpportunity: capture.opportunityId === null
              ? { status: 'write_degraded' }
              : { status: 'persisted', opportunityId: capture.opportunityId },
          },
        };
      };
    })(),
    async beforePromptBuild(event) {
      // PRI-904 Phase-1 (Option 3): Codex never writes
      // trajectory.db::user_turns — its ingestion writes governance_* rows
      // instead. Reading a session turn ordinal there would be a false round
      // authority: either it throws (→ legacy) or returns a constant 1 (→
      // fixed start, a different positional starvation while the event still
      // claimed a fair rotation). PRI-1137: this is now enforced through
      // `roundKeyProvider` — only the host that owns a real advancing
      // user-turn authority (OpenClaw) supplies one, and everything else
      // honestly reports `legacy_fifo_prefix_v1`.
      let roundKey: number | undefined;
      if (options.roundKeyProvider) {
        try {
          // The provider may perform the host's PRE-SELECTION work (OpenClaw:
          // signal collection + user_turns write) before returning the ordinal,
          // so it must run before the prompt context is built.
          const candidate = await options.roundKeyProvider(event);
          if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 1) {
            roundKey = candidate;
          }
        } catch {
          // Degradation is observable through the resulting selectionPolicy
          // (`legacy_fifo_prefix_v1`); the provider logs its own reason.
          roundKey = undefined;
        }
      }
      // PRI-1020: the Owner's declared window (.pd/config.yaml promptBudget)
      // is tier 0 of the budget chain — resolved per host and fed into the
      // SAME single resolver below. One extra sync config read per prompt
      // build (the candidates reader loads it independently): deliberate, so
      // a config flip applies on the next turn with no cache to invalidate.
      // Malformed config degrades to defaults (no declaration) and is already
      // surfaced as config_invalid warnings by readPromptActivationCandidates.
      const promptBudgetHostKind = options.hostKind === 'openclaw' || options.hostKind === 'codex' || options.hostKind === 'workbuddy'
        ? options.hostKind
        : undefined;
      const loadedPromptConfig = loadPdConfigForPlugin(event.context.workspaceDir);
      const declaredWindow = promptBudgetHostKind === undefined
        ? undefined
        : operatorDeclaredContextWindow(loadedPromptConfig.effective.config.promptBudget, promptBudgetHostKind);
      // OpenClaw always wires a gap callback, even when no service is ready. Use
      // the factory's own resolution (including the single free catalog default).
      const hasActiveAdaptiveGap = options.deferredAdaptiveGap === true || (options.adaptiveGapProvider !== undefined
        && (options.hostKind !== 'openclaw' || (loadedPromptConfig.ok
          && loadedPromptConfig.effective.config.features['host.openclaw.adaptive_activation']?.enabled === true
          && (event.context.preparedContextLocalGap === true
            || resolveAdaptiveSelectionModel(loadedPromptConfig.effective.config, process.env, 'host.openclaw.adaptive_activation').ok))));
      const configSessionSelection = resolveSessionSelectionFromConfig(
        event.context.workspaceDir,
        loadedPromptConfig.effective.config,
      );
      const preliminarySessionSelection = options.sessionSelection ?? configSessionSelection;
      const isExplicitLocalScorerBackend =
        !preliminarySessionSelection?.isImplicitDefault
        && (preliminarySessionSelection?.backend === 'local_lexical'
          || preliminarySessionSelection?.backend === 'local_symbolic');
      let adaptivePriority: Awaited<ReturnType<NonNullable<typeof options.adaptivePriorityProvider>>>;
      let skippedPriority: typeof adaptivePriority;
      if (options.adaptivePriorityProvider && !isExplicitLocalScorerBackend) {
        try {
          adaptivePriority = await options.adaptivePriorityProvider(event);
          if (adaptivePriority && (typeof adaptivePriority.artifactId !== 'string' || !adaptivePriority.artifactId.trim()
            || typeof adaptivePriority.activationId !== 'string' || !adaptivePriority.activationId.trim()
            || (adaptivePriority.additiveOnly !== undefined && typeof adaptivePriority.additiveOnly !== 'boolean')
            || (adaptivePriority.deadlineAt !== undefined && !Number.isFinite(adaptivePriority.deadlineAt)))) {
            adaptivePriority = undefined;
          }
          if (adaptivePriority?.signal?.aborted
            || (adaptivePriority?.deadlineAt !== undefined && Date.now() >= adaptivePriority.deadlineAt)) {
            skippedPriority = adaptivePriority;
            adaptivePriority = undefined;
          }
        } catch {
          // An optional adaptive provider can never alter the ordinary Native path on failure.
          adaptivePriority = undefined;
        }
      }
      const adaptiveClaimedTurn =
        adaptivePriority !== undefined || skippedPriority !== undefined || hasActiveAdaptiveGap;
      const effectiveSessionSelection = options.sessionSelection
        ?? (configSessionSelection?.isImplicitDefault && adaptiveClaimedTurn
          ? undefined
          : configSessionSelection);
      const isLocalScorerBackend =
        effectiveSessionSelection?.backend === 'local_lexical'
        || effectiveSessionSelection?.backend === 'local_symbolic';
      let { recentToolNames } = event.context;
      const lazyRecentToolNamesProvider =
        isLocalScorerBackend
        && effectiveSessionSelection?.isImplicitDefault === true
        && recentToolNames === undefined
        && options.recentToolNamesProvider !== undefined
          ? () => options.recentToolNamesProvider?.(event)
          : undefined;
      if (isLocalScorerBackend && !effectiveSessionSelection?.isImplicitDefault && recentToolNames === undefined) {
        try { recentToolNames = options.recentToolNamesProvider?.(event); }
        catch { /* Optional host facts never block prompt assembly. */ }
      }
      const prompt = await buildActivePrinciplePromptContext({
        workspaceDir: event.context.workspaceDir,
        ...(options.hostKind !== undefined ? { hostKind: options.hostKind } : {}),
        ...(roundKey !== undefined ? { roundKey } : {}),
        ...(options.adaptiveGapProvider ? {
          async selectNativeGap(candidates, gapOptions) {
            try { return await options.adaptiveGapProvider?.(event, candidates, gapOptions); }
            catch { return undefined; }
          },
        } : {}),
        ...(adaptivePriority ? {
          adaptivePriority: { artifactId: adaptivePriority.artifactId, activationId: adaptivePriority.activationId },
          ...(adaptivePriority.additiveOnly === true ? { additiveOnly: true } : {}),
          ...(adaptivePriority.signal ? { signal: adaptivePriority.signal } : {}),
          ...(adaptivePriority.deadlineAt !== undefined ? { deadlineAt: adaptivePriority.deadlineAt } : {}),
          ...(adaptivePriority.hookInvocationId ? { hookInvocationId: adaptivePriority.hookInvocationId } : {}),
        } : {}),
        ...(effectiveSessionSelection ? {
          sessionSelection: {
            ...effectiveSessionSelection,
            hostKind: options.hostKind,
            ...(options.sessionSelectionDeadlineAt !== undefined ? { outerDeadlineAt: Math.min(options.sessionSelectionDeadlineAt, options.sessionSelection?.outerDeadlineAt ?? Infinity) } : {}),
            sessionId: event.context.sessionId,
            ...(recentToolNames !== undefined ? { recentToolNames } : {}),
            ...(lazyRecentToolNamesProvider !== undefined ? { recentToolNamesProvider: lazyRecentToolNamesProvider } : {}),
            ...(event.context.transientPromptInput === true || (options.hostKind === 'workbuddy' && !event.context.turnId)
              ? { transientInput: true as const,
                  ...(isLocalScorerBackend && options.hostKind === 'openclaw'
                    && typeof event.context.transientLocalInstruction === 'string'
                    ? { currentInstruction: event.context.transientLocalInstruction } : {}),
                  ...(isLocalScorerBackend && options.hostKind === 'workbuddy'
                    && !event.context.turnId && event.context.transientPromptInput !== true
                    && typeof event.context.promptContent === 'string'
                    ? { currentInstruction: event.context.promptContent } : {}),
                }
              : {
                ...(event.context.turnId !== undefined ? { turnId: event.context.turnId } : {}),
                ...(typeof event.context.promptContent === 'string' ? { currentInstruction: event.context.promptContent } : {}),
              }),
          },
        } : {}),
        promptBudget: resolvePromptBudget({
          // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: resolve ONCE per request
          // from the host's own hook facts (OpenClaw effective window /
          // Codex+WorkBuddy model id) against the installed local Pi AI
          // catalog — no network, no LLM call. Missing/untrusted facts
          // resolve to the legacy fixed budget with an observable reason.
          // PRI-1020: an Owner declaration outranks all of these (tier 0).
          ...(declaredWindow !== undefined ? { operatorDeclared: { contextWindowTokens: declaredWindow } } : {}),
          hostCapacity: event.context.modelContext === undefined
            ? undefined
            : {
              contextTokenBudget: event.context.modelContext.contextTokenBudget,
              contextWindowSource: event.context.modelContext.contextWindowSource,
            },
          modelIdentity: event.context.modelContext === undefined
            ? undefined
            : {
              providerId: event.context.modelContext.modelProviderId,
              modelId: event.context.modelContext.modelId,
            },
          catalog: getPromptModelCatalog(),
        }),
      });
      if (skippedPriority?.hookInvocationId) prompt.adaptivePacking = {
        status: 'unavailable', reason: 'deadline', targetActivationId: skippedPriority.activationId,
        targetArtifactId: skippedPriority.artifactId, hookInvocationId: skippedPriority.hookInvocationId, displacedActivationIds: [],
      };
      // PRI-750: record the injection event on the shared path with the host
      // turn id (Codex turn_id → runId) so receipt events carry a turn-level
      // anchor in the same events_*.jsonl format as the OpenClaw path. The
      // OpenClaw plugin additionally persists these to assistant_turns.run_id;
      // the Codex DB-side anchor is a follow-up. Optional port — absent means
      // no-op (the OpenClaw plugin path emits this event itself). Emission
      // failure must not block the prompt result — it degrades to an
      // observable warning (rc-9).
      const emissionWarnings: string[] = [];
      if (prompt.adaptivePacking?.source === 'native_gap' && prompt.adaptivePacking.status === 'unavailable') {
        emissionWarnings.push(`adaptive_assembly_unavailable:${prompt.adaptivePacking.reason}`);
      }
      // SPEC-PD-INTENT-ACTIVATION-V2-001 §4.3: assemble INTENT independently
      // from principle selection and budgets (never inside additionalContext
      // of buildActivePrinciplePromptContext).
      // §5.2 Channel 1: capture explicit Owner intent command strictly from
      // verified user-turn promptContent (never tool/assistant output).
      if (
        (options.hostKind === 'openclaw' || options.hostKind === 'codex' || options.hostKind === 'workbuddy')
        && typeof event.context.promptContent === 'string'
        && typeof event.context.sessionId === 'string'
        && event.context.sessionId.trim().length > 0
        // OpenClaw marks prepared context, unidentified instructions and
        // non-user triggers transient. These advisory inputs cannot become
        // durable Owner commands. Native Codex/WorkBuddy UserPromptSubmit
        // decoders already supply the current user prompt.
        && event.context.transientPromptInput !== true
        && (options.hostKind !== 'openclaw' || Boolean(event.context.turnId?.trim()))
      ) {
        try {
          const captured = captureExplicitOwnerIntentProposal({
            workspaceDir: event.context.workspaceDir,
            hostKind: options.hostKind,
            sessionId: event.context.sessionId,
            userPrompt: event.context.promptContent,
          });
          if (captured.matched && !captured.captured && captured.reason) {
            emissionWarnings.push(`intent_proposal_skipped:${captured.reason}`);
          }
        } catch (err) {
          emissionWarnings.push(`intent_proposal_capture_failed:${err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)}`);
        }
      }
      // Host slots differ; the Owner-authored document and its render budget do not.
      // Codex enforces a UTF-8 byte ceiling (DEFAULT_HOOK_OUTPUT_TOKEN_LIMIT = 2500 * 4 bytes)
      // so multibyte intent blocks are capped safely before output_spill can truncate them.
      let intent: ActiveIntentPromptResult | undefined;
      try {
        intent = buildActiveIntentPrompt(
          event.context.workspaceDir,
          options.hostKind === 'codex' ? { maxUtf8Bytes: CODEX_INTENT_SAFE_UTF8_BYTES } : undefined,
        );
      } catch (err) {
        emissionWarnings.push(`intent_assembly_failed:${err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)}`);
      }
      // Phase 2 (SPEC-PD-INTENT-ACTIVATION-V2-001): Codex and WorkBuddy persist
      // UserPromptSubmit additionalContext into conversation history. Only attach
      // intent.block on UserPromptSubmit when this session has not received this
      // contentHash yet (SessionStart fallback or mid-session hot-reload).
      const isPersistentCliHost = !options.beforePromptBuild
        && (options.hostKind === 'codex' || options.hostKind === 'workbuddy');
      let shouldEmitIntentOnTurn = Boolean(intent?.injected);
      if (isPersistentCliHost && intent !== undefined && options.hostKind !== undefined) {
        const sessionDecision = decideSessionIntentInjection({
          workspaceDir: event.context.workspaceDir,
          hostKind: options.hostKind,
          sessionId: event.context.sessionId,
          eventKind: 'before_prompt_build',
          intent,
          warn: (msg) => emissionWarnings.push(msg),
        });
        shouldEmitIntentOnTurn = sessionDecision.shouldInject;
      }
      try {
        options.events?.recordRuntimeActivationsInjected(buildRuntimeActivationsInjectedEvent({
          prompt,
          sessionId: event.context.sessionId,
          workspaceDir: event.context.workspaceDir,
          ...(options.hostKind === 'openclaw' || options.hostKind === 'codex' || options.hostKind === 'workbuddy' ? { hostKind: options.hostKind } : {}),
          ...(event.context.turnId !== undefined ? { runId: event.context.turnId } : {}),
          ...(intent !== undefined ? {
            intent: {
              injected: shouldEmitIntentOnTurn,
              ...(shouldEmitIntentOnTurn ? { docHash: intent.contentHash, sectionCount: intent.authoredSectionCount,
                ...(intent.deliveryBasis ? { deliveryBasis: { ...intent.deliveryBasis, final: false } } : {}),
              } : {}),
            },
          } : {}),
        }));
      } catch (err) {
        emissionWarnings.push(`receipt_event_write_failed:${err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200)}`);
      }
      // PRI-750 review: a custom beforePromptBuild must not swallow the
      // receipt-emission warnings captured above (rc-9) — merge them into the
      // handler result instead of replacing the result wholesale.
      if (options.beforePromptBuild) {
        const custom = await options.beforePromptBuild(event, prompt, intent);
        if (emissionWarnings.length === 0) return custom;
        return { ...custom, warnings: [...(custom.warnings ?? []), ...emissionWarnings] };
      }
      if (isPersistentCliHost && shouldEmitIntentOnTurn && intent?.contentHash && options.hostKind !== undefined) {
        recordSessionIntentInjected({
          workspaceDir: event.context.workspaceDir,
          hostKind: options.hostKind,
          sessionId: event.context.sessionId,
          contentHash: intent.contentHash,
          warn: (msg) => emissionWarnings.push(msg),
        });
      }
      const combinedAdditionalContext = [shouldEmitIntentOnTurn ? (intent?.block ?? '') : '', prompt.additionalContext]
        .filter((part) => part.length > 0)
        .join('\n\n');
      return {
        decision: combinedAdditionalContext.length > 0 ? 'modify' : 'allow',
        source: event.source,
        ...(combinedAdditionalContext.length > 0 ? { additionalContext: combinedAdditionalContext } : {}),
        ...(emissionWarnings.length > 0 ? { warnings: emissionWarnings } : {}),
      };
    },
  });
}

export * from './behavior-example-pack-assembler.js';
export * from './behavior-history.js';
export * from './codex-rule-context-provider.js';
export * from './cli-recovery-probe.js';
export * from './workbuddy-rule-context-provider.js';
export { createWorkspaceBehaviorEvidencePort, listWorkspaceBehaviorExamples, readWorkspaceBehaviorExampleDetail, type WorkspaceBehaviorExampleDetail, type WorkspaceBehaviorExampleDetailItem } from './workspace-behavior-evidence.js';

export * from './explicit-owner-statement-prefix.js';

export { listObservedDesignGateSessions } from './workspace-behavior-evidence.js';
export { readDesignGateSpecSnapshot, describeCodexRuleContextFact } from './design-gate-facts.js';
export { createCodexArtificerTrustedFactsPort } from './codex-artificer-trusted-facts.js';

export { revalidateAdaptivePrinciple, createAdaptivePrincipleRevalidator, type AdaptivePrincipleReader, type AdaptiveRevalidationOutcome } from './adaptive-principle-revalidation.js';

export * from './adaptive-journal-reconciliation.js';

// PRI-1114: read-only behavior evidence linkage (no writes, no model runs).
export * from './adaptive-behavior-linkage.js';

// PRI-1229 / SPEC-PD-INTENT-UNIFICATION-001 §9.3: neutral host IntentDocReader
// shared by PD CLI (pain record / diagnose / pain retry) and governance
// admission. Business semantics stay in Core; this is the I/O adapter only.
export * from './intent-doc-reader.js';
export * from './intent-session-state.js';
export {
  SLOW_CHARTER_SECTIONS,
  FAST_TACTICAL_SECTIONS,
  parseExplicitIntentCommand,
  captureExplicitOwnerIntentProposal,
  listPendingIntentProposals,
  getIntentProposalById,
  lookupIntentProposalById,
  markIntentProposalDismissed,
  markIntentProposalApplied,
  detectIntentConflict,
  type IntentProposalRecord,
  type IntentProposalLayer,
  type IntentProposalTriggerKind,
  type IntentProposalStatus,
  type IntentConflictDetection,
  type IntentProposalLookupResult,
} from './intent-proposal-capture.js';
export * from './auto-pain-authorization.js';

// Host-neutral correction learning; adapters own timers and their confirmation queues.
export {
  CorrectionCueLearner,
  loadCorrectionKeywordStore,
  saveCorrectionKeywordStore,
  _resetCorrectionCueCache,
  _resetCorrectionCueLearnerInstance,
} from './correction-cue-learner.js';
export { readSignalHealth, updateSignalHealth, type SignalHealthState, type SignalHealthWriteError } from './signal-health.js';
export {
  recordPainSubmissionRefusal,
  readPainSubmissionRefusals,
  type PainSubmissionRefusalRecord,
  type PainSubmissionRefusalRead,
} from './pain-submission-refusal-witness.js';
export {
  KeywordOptimizationService,
  type CorrectionObserverLogger,
  type KeywordOptimizationPorts,
  type TrajectoryHistoryEntry,
  type CorrectionObserverPayload,
} from './keyword-optimization-service.js';
export { resolveObserverConfig, type ObserverConfigResult, type ObserverReadiness } from './correction-observer-config.js';
export {
  resolveCorrectionObserver,
  runCorrectionObserverOptimizationCycle,
  type CorrectionObserverCycleInput,
} from './correction-observer-cycle.js';
export {
  openGovernanceCorrectionTrajectory,
  type CorrectionTrajectoryReader,
  type GovernanceCorrectionTrajectoryInput,
} from './correction-trajectory-reader.js';
export * from './rule-policy-active.js';
export * from './turn-end-policy.js';
export * from './rule-policy-challenger.js';
export * from './rule-policy-enforcement-host.js';
export { createWorkspaceFactRequestRecorder } from './fact-request-recorder.js';
// Operator view of "would the production gate evaluate this activation?" —
// shares the gate's own decision join and digest check (pd activation list).
export { evaluateRuleActivation, type RuleActivationEvaluability } from './rule-activation-evaluability.js';

export { readOwnerBrief } from './owner-brief.js';
export { createWorkspaceSourceRuleEvidence, createWorkspaceSourceRuleGovernance } from './workspace-source-rule-evidence.js';
export {
  evaluateDecisionConsistency,
  collectDecisionChainEvidenceForDiagnosis,
  resolveApplicableRuleForAction,
  type ApplicableRuleForAction,
  type ChoiceEvidenceStatus,
  resolveAssociatedRuleExemptPrefixes,
  type DerivedPosture,
  type ConsistencyStatus,
  type MismatchReason,
  type MismatchDetail,
  type DecisionConsistencyResult,
  type DecisionChainAttributionHintKind,
  type DecisionChainAttributionHint,
  type DecisionChainDiagnosisEvidence,
  type NormalizedDeclarationWindowAction,
  type DecisionChainDeclarationInput,
  type RegistrationStatus,
  type ResolveApplicableRuleForActionInput,
} from './decision-consistency.js';
export {
  projectWorkspaceEvidenceDisposition,
  type DispositionHostKind,
  type HostAuthorizationSummary,
  type ObservationCoverageSummary,
  type IdleAuditSummary,
  type SignalAdmissionSummary,
  type WorkspaceEvidenceDispositionReport,
  type ProjectWorkspaceEvidenceDispositionInput,
} from './evidence-disposition-projection.js';
