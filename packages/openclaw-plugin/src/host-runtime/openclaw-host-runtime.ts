import fs from 'node:fs';
import { inspectForwardObservationAuthorization } from '@principles/core/runtime/forward-observation-scope';
import { resolvePdPath } from '@principles/core/runtime/storage-paths';
import { createProductionHostRuntime, environmentFactDigestOrNull, loadPdConfigForPlugin, type ActiveIntentPromptResult, type ActivePrinciplePromptResult, type AfterToolCallEnvironmentFacts, type HostRuntime, type ProductionRuleContextRequest, type ProductionRuleHostGateOptions, type ProductionPainEnrichment } from '@principles/host-runtime';
import { computeFeatureFlagsFromConfig } from '@principles/core/runtime';
import type { HostEvent, HostEventContext, HostEventResult, HostModelContext } from '@principles/core/host';
import { openWorkspaceTrajectoryDatabase, safeCloseSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { classifyAdaptivePromptInput } from '../hooks/adaptive-prompt-input.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../constants/tool-semantics.js';
import type {
  PluginHookAgentContext,
  PluginHookLlmOutputEvent,
  PluginHookAfterToolCallEvent,
  PluginHookBeforePromptBuildEvent,
  PluginHookBeforePromptBuildResult,
  PluginHookBeforeToolCallEvent,
  PluginHookBeforeToolCallResult,
  PluginHookToolContext,
} from '../openclaw-sdk.js';

type NativePayload =
  | { kind: 'before_prompt_build'; event: PluginHookBeforePromptBuildEvent; context: PluginHookAgentContext }
  | { kind: 'before_tool_call'; event: PluginHookBeforeToolCallEvent; context: PluginHookToolContext }
  | { kind: 'after_tool_call'; event: PluginHookAfterToolCallEvent; context: PluginHookToolContext };

type NativeResult =
  | { kind: 'before_prompt_build'; value: PluginHookBeforePromptBuildResult | void }
  | { kind: 'before_tool_call'; value: PluginHookBeforeToolCallResult | void }
  | { kind: 'after_tool_call'; value: void; hostResult?: AfterToolCallDispatch };

export interface OpenClawHostRuntimeOptions {
  hostVersion?: string;
  toolModels?: ReturnType<typeof toolModelEvidence>;
  adaptiveGapProvider?(
    event: PluginHookBeforePromptBuildEvent,
    context: PluginHookAgentContext,
    ...args: Parameters<import('@principles/host-runtime').AdaptivePriorityProvider>
  ): ReturnType<import('@principles/host-runtime').AdaptivePriorityProvider>;
  beforePromptBuild(event: PluginHookBeforePromptBuildEvent, context: PluginHookAgentContext, prompt: ActivePrinciplePromptResult, intent?: ActiveIntentPromptResult): Promise<PluginHookBeforePromptBuildResult | void>;
  /**
   * PRI-1137: the OpenClaw prompt ROUND authority, supplied by the plugin
   * adapter (`nextSessionTurnOrdinal` after its pre-selection signal
   * collection). Runs before the shared prompt context is built; returning
   * `undefined` (missing sessionId / unreadable trajectory DB / failed
   * ordinal read) is the observable degraded case and selects
   * `legacy_fifo_prefix_v1`. Never fabricate a round here.
   */
  roundKeyProvider?(event: PluginHookBeforePromptBuildEvent, context: PluginHookAgentContext): number | undefined | Promise<number | undefined>;
  adaptivePriorityProvider?(event: PluginHookBeforePromptBuildEvent, context: PluginHookAgentContext): {
    artifactId: string;
    activationId: string;
    /** PRI-1140: true for principle-identity resolution (additive-only packing). */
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
  ruleContextProvider?(event: PluginHookBeforeToolCallEvent, context: PluginHookToolContext, request: ProductionRuleContextRequest): unknown | Promise<unknown>;
  ruleInputEnrichmentProvider?(event: PluginHookBeforeToolCallEvent, context: PluginHookToolContext, request: ProductionRuleContextRequest): unknown | Promise<unknown>;
  /** RulePolicyV2 gate wiring: the reader of the session's earlier tool calls (feeds the `session.*` facts). */
  rulePolicy?: ProductionRuleHostGateOptions['rulePolicy'];
  onBeforeToolResult?(event: PluginHookBeforeToolCallEvent, context: PluginHookToolContext, result: HostEventResult): PluginHookBeforeToolCallResult | void;
  painEnrichmentProvider?(event: PluginHookAfterToolCallEvent, context: PluginHookToolContext): ProductionPainEnrichment | Promise<ProductionPainEnrichment>;
  /** Phase 3: optional opt-in session-level async Decisions tiered selection. */
  sessionSelection?: NonNullable<Parameters<typeof createProductionHostRuntime>[0]>['sessionSelection'];
}

export interface OpenClawHostRuntime {
  readonly runtime: HostRuntime;
  dispatchBeforePromptBuild(event: PluginHookBeforePromptBuildEvent, context: PluginHookAgentContext): Promise<PluginHookBeforePromptBuildResult | void>;
  dispatchBeforeToolCall(event: PluginHookBeforeToolCallEvent, context: PluginHookToolContext): Promise<PluginHookBeforeToolCallResult | void>;
  /**
   * PRI-1137 final review P1-4: after_tool_call dispatches return the shared
   * runtime's degradation facts (e.g. `trajectory_db_not_found`) instead of an
   * opaque void — evidence that failed to persist must be observable to the
   * operator, never silently recorded as a successful hook execution.
   */
  dispatchAfterToolCall(event: PluginHookAfterToolCallEvent, context: PluginHookToolContext): Promise<AfterToolCallDispatch>;
}

/** Degradation facts surfaced by one after_tool_call dispatch (P1-4). */
export interface AfterToolCallDispatch {
  /** Shared-runtime warnings (bounded); empty when the evidence path was healthy. */
  warnings: readonly string[];
  /** `unavailable` when the technical evidence could not be persisted. */
  outcome?: 'unavailable' | string;
  nextAction?: string;
}

function contextFor(workspaceDir: string, sessionId: string | undefined, toolName?: string): HostEventContext {
  return { workspaceDir, sessionId: sessionId ?? 'openclaw:session-unavailable', toolName };
}

/**
 * Read one fact of the host payload fail-open: a throwing accessor (malformed
 * event) yields "absent" instead of rejecting the dispatch (PRI-1137 P1-3).
 */
function failOpenHostFact<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

const MAX_RECENT_TOOL_NAMES = 5;

function readRecentToolNamesFailOpen(workspaceDir: string, sessionId: string | undefined): readonly string[] | undefined {
  if (!sessionId || sessionId.trim().length === 0 || sessionId === 'openclaw:session-unavailable') {
    return undefined;
  }
  let db: ReturnType<typeof openWorkspaceTrajectoryDatabase> | undefined;
  try {
    const trajectoryDbPath = resolvePdPath(workspaceDir, 'TRAJECTORY_DB');
    if (!fs.existsSync(trajectoryDbPath)) return undefined;
    db = openWorkspaceTrajectoryDatabase(workspaceDir, {
      readonly: true, fileMustExist: true, busyTimeoutMs: 0,
    });
    const rows: unknown[] = db.prepare(
      "SELECT tool_name FROM tool_calls WHERE session_id = ? AND (host_kind = 'openclaw' OR host_kind IS NULL) ORDER BY id DESC LIMIT ?",
    ).all(sessionId, MAX_RECENT_TOOL_NAMES);
    const names: string[] = [];
    for (const row of rows.reverse()) {
      if (row === null || typeof row !== 'object') continue;
      const name: unknown = Object.getOwnPropertyDescriptor(row, 'tool_name')?.value;
      if (typeof name === 'string' && name.trim()) names.push(name.trim());
    }
    return names.length > 0 ? names : undefined;
  } catch {
    return undefined;
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

/**
 * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: forward the hook context's model
 * facts (untrusted until the budget resolver validates them) so the shared
 * path resolves the injection budget from the SAME host facts the
 * plugin-local route sees. Fields are copied only when present — a host
 * context without model identity stays without model identity (WorkBuddy
 * semantics), never a guessed default.
 */
function modelContextFor(context: PluginHookAgentContext | PluginHookToolContext): HostModelContext | undefined {
  const modelContext: { modelProviderId?: string; modelId?: string; contextTokenBudget?: unknown; contextWindowSource?: unknown } = {};
  if (typeof context.modelProviderId === 'string' && context.modelProviderId.length > 0) {
    modelContext.modelProviderId = context.modelProviderId;
  }
  if (typeof context.modelId === 'string' && context.modelId.length > 0) {
    modelContext.modelId = context.modelId;
  }
  if (context.contextTokenBudget !== undefined) {
    modelContext.contextTokenBudget = context.contextTokenBudget;
  }
  if (context.contextWindowSource !== undefined) {
    modelContext.contextWindowSource = context.contextWindowSource;
  }
  return Object.keys(modelContext).length > 0 ? (modelContext as HostModelContext) : undefined;
}

function environmentFactsFor(context: PluginHookAgentContext | PluginHookToolContext, workspaceDir: string): AfterToolCallEnvironmentFacts {
  let agentConfigDigest: string | null = null;
  let featureFlagsDigest: string | null = null;
  const config = loadPdConfigForPlugin(workspaceDir);
  if (config.ok) {
    agentConfigDigest = environmentFactDigestOrNull(config.effective);
    featureFlagsDigest = environmentFactDigestOrNull(computeFeatureFlagsFromConfig(config.effective).flags);
  }
  const modelContext = modelContextFor(context);
  return {
    runtimeVersion: process.version,
    agentConfigDigest,
    modelConfigDigest: modelContext?.modelId?.trim() ? environmentFactDigestOrNull(modelContext) : null,
    featureFlagsDigest,
  };
}


// Only the exact assistant tool call can supply missing native model facts.
// No prompts, arguments or result bodies are retained. A reused id is ambiguous.
export function toolModelEvidence() {
  const pending = new Map<string, { at: number; runId: string; digest: string | null }>();
  const valid = (s: unknown): s is string => typeof s === 'string' && s.length <= 512 && s.trim().length > 0;
  function prune() {
    for (const [key, row] of pending) if (Date.now() - row.at > 120000) pending.delete(key);
  }
  return {
    observe(event: PluginHookLlmOutputEvent, context: PluginHookAgentContext, workspace: string) {
      prune();
      const session = context.sessionId;
      if (!valid(session) || (event.sessionId && event.sessionId !== session) ||
          !valid(event.runId) || !valid(event.model) || !valid(event.provider)) return;
      const assistant = event.lastAssistant;
      if (!assistant || typeof assistant !== 'object') return;
      const grant = inspectForwardObservationAuthorization(workspace, 'openclaw');
      if (!grant.ok || !grant.generationDigest) return;
      const content: unknown = Reflect.get(assistant, 'content');
      if (!Array.isArray(content)) return;
      for (const item of content) {
        if (!item || typeof item !== 'object' || item.type !== 'toolCall' || !valid(item.id) || !valid(item.name)) continue;
        const key = JSON.stringify([grant.generationDigest, workspace, session, item.name, item.id]);
        const digest = environmentFactDigestOrNull({ modelProviderId: event.provider, modelId: event.model });
        pending.set(key, { at: Date.now(), runId: event.runId, digest: pending.has(key) ? null : digest });
        if (pending.size > 256) pending.delete(pending.keys().next().value ?? '');
      }
    },
    read(context: HostEventContext) {
      prune();
      if (!valid(context.sessionId) || !valid(context.toolCallId)) return;
      if (!pending.size) return;
      const grant = inspectForwardObservationAuthorization(context.workspaceDir, 'openclaw');
      if (!grant.ok || !grant.generationDigest) return;
      const key = JSON.stringify([grant.generationDigest, context.workspaceDir, context.sessionId, context.toolName, context.toolCallId]);
      const row = pending.get(key);
      if (!row?.digest || (context.turnId && row.runId !== context.turnId)) return;
      return row;
    },
  };
}

export function createOpenClawHostRuntime(options: OpenClawHostRuntimeOptions): OpenClawHostRuntime {
  const payloads = new WeakMap<object, NativePayload>();
  const results = new WeakMap<HostEventResult, NativeResult>();

  function payloadFor(event: HostEvent): NativePayload {
    if (typeof event.rawPayload !== 'object' || event.rawPayload === null) {
      throw new Error(`OpenClaw ${event.kind} dispatch is missing its native payload token`);
    }
    const token = Object.hasOwn(event.rawPayload, 'nativeToken')
      ? Reflect.get(event.rawPayload, 'nativeToken')
      : event.rawPayload;
    if (typeof token !== 'object' || token === null) throw new Error(`OpenClaw ${event.kind} dispatch has an invalid native payload token`);
    const payload = payloads.get(token);
    if (!payload || payload.kind !== event.kind) {
      throw new Error(`OpenClaw ${event.kind} dispatch has a mismatched native payload`);
    }
    return payload;
  }

  function recordResult(
    event: HostEvent,
    native: NativeResult,
    decision: HostEventResult['decision'],
    reason?: string,
  ): HostEventResult {
    const result: HostEventResult = { decision, source: event.source, ...(reason ? { reason } : {}) };
    results.set(result, native);
    return result;
  }

  const runtime = createProductionHostRuntime({
    // PRI-634-F R2: the shared production gate resolves tool semantics through
    // the OpenClaw registry (not the core baseline) — production hints and
    // action.canonicalKind then agree with the plugin hook path and replay.
    toolSemantics: OPENCLAW_TOOL_SEMANTICS,
    ...(options.rulePolicy ? { rulePolicy: options.rulePolicy } : {}),
    ...(options.sessionSelection ? { sessionSelection: options.sessionSelection } : {}),
    recentToolNamesProvider(event) {
      return readRecentToolNamesFailOpen(event.context.workspaceDir, event.context.sessionId);
    },
    ...(options.roundKeyProvider ? {
      roundKeyProvider(event: HostEvent) {
        const payload = payloadFor(event);
        if (payload.kind !== 'before_prompt_build') return undefined;
        return options.roundKeyProvider?.(payload.event, payload.context);
      },
    } : {}),
    ...(options.adaptiveGapProvider ? {
      adaptiveGapProvider(event, candidates, gapOptions) {
        const payload = payloadFor(event);
        if (payload.kind !== 'before_prompt_build') return Promise.resolve(undefined);
        return options.adaptiveGapProvider!(payload.event, payload.context, event, candidates, gapOptions);
      },
    } : {}),
    ...(options.adaptivePriorityProvider ? {
      adaptivePriorityProvider(event: HostEvent) {
        const payload = payloadFor(event);
        if (payload.kind !== 'before_prompt_build') return undefined;
        return options.adaptivePriorityProvider?.(payload.event, payload.context);
      },
    } : {}),
    ruleContextProvider(request) {
      if (typeof request.rawPayload !== 'object' || request.rawPayload === null) throw new Error('OpenClaw rule context request is missing its native payload');
      const token = Reflect.get(request.rawPayload, 'nativeToken');
      if (typeof token !== 'object' || token === null) throw new Error('OpenClaw rule context request has an invalid native token');
      const payload = payloads.get(token);
      if (!payload || payload.kind !== 'before_tool_call') throw new Error('OpenClaw rule context request has a mismatched native payload');
      return options.ruleContextProvider?.(payload.event, payload.context, request);
    },
    ruleInputEnrichmentProvider(request) {
      if (typeof request.rawPayload !== 'object' || request.rawPayload === null) throw new Error('OpenClaw rule enrichment request is missing its native payload');
      const token = Reflect.get(request.rawPayload, 'nativeToken');
      if (typeof token !== 'object' || token === null) throw new Error('OpenClaw rule enrichment request has an invalid native token');
      const payload = payloads.get(token);
      if (!payload || payload.kind !== 'before_tool_call') throw new Error('OpenClaw rule enrichment request has a mismatched native payload');
      return options.ruleInputEnrichmentProvider?.(payload.event, payload.context, request);
    },
    async beforePromptBuild(event, prompt, intent) {
      const payload = payloadFor(event);
      if (payload.kind !== 'before_prompt_build') throw new Error('OpenClaw prompt payload mismatch');
      const value = await options.beforePromptBuild(payload.event, payload.context, prompt, intent);
      return recordResult(event, { kind: payload.kind, value }, value ? 'modify' : 'allow');
    },
    painEnrichmentProvider(event) {
      const payload = payloadFor(event);
      if (payload.kind !== 'after_tool_call') throw new Error('OpenClaw pain payload mismatch');
      return options.painEnrichmentProvider?.(payload.event, payload.context);
    },
    // PRI-640: this adapter IS the OpenClaw host boundary — it owns host truth.
    hostKind: 'openclaw',
    afterToolCallEnvironment(event) {
      const payload = payloadFor(event);
      const workspaceDir = typeof payload.context.workspaceDir === 'string' && payload.context.workspaceDir.length > 0
        ? payload.context.workspaceDir
        : event.context.workspaceDir;
      const facts = environmentFactsFor(payload.context, workspaceDir);
      const version = options.hostVersion;
      return {
        ...facts,
        hostVersion: typeof version === 'string' && /^[0-9][0-9A-Za-z.+_-]{0,79}$/.test(version) ? version : null,
        modelConfigDigest: facts.modelConfigDigest ?? options.toolModels?.read(event.context)?.digest ?? null,
      };
    },
  });

  async function dispatch(payload: NativePayload, workspaceDir: string, sessionId: string | undefined): Promise<NativeResult> {
    const token = {};
    payloads.set(token, payload);
    const modelContext = modelContextFor(payload.context);
    // PRI-1137 final review P1-4: the SDK's native after-tool field is
    // `toolArgs`; parity/legacy hosts may still supply `params`. Preserve an
    // explicitly supplied params object as the authoritative legacy payload,
    // and use toolArgs only when params is absent/invalid. Both paths are
    // runtime-guarded before the shared evidence sanitizer receives them.
    const afterEvent = payload.kind === 'after_tool_call' ? payload.event : undefined;
    const legacyAfterParams: unknown = afterEvent !== undefined ? afterEvent.params : undefined;
    const isRecordValue = (value: unknown): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null && !Array.isArray(value);
    const afterToolInput = isRecordValue(legacyAfterParams)
      ? legacyAfterParams
      : isRecordValue(afterEvent?.toolArgs) ? afterEvent.toolArgs : {};
    const hostToolCallId = typeof afterEvent?.toolCallId === 'string' && afterEvent.toolCallId.trim().length > 0
      ? afterEvent.toolCallId
      : typeof afterEvent?.toolUseId === 'string' && afterEvent.toolUseId.trim().length > 0
        ? afterEvent.toolUseId
        : undefined;
    const promptEvent = payload.kind === 'before_prompt_build' ? payload.event : undefined;
    // PRI-1137 P1-3 (fail-open): the hook's own user-message resolution degrades a
    // malformed payload to "no message-scoped behavior". This forwarding sits on the
    // same payload and must degrade the same way — to "absent" — instead of failing
    // the whole prompt build and losing the shared injection for the turn. The
    // degradation stays observable: FIFO selection, `refreshReason: instruction_absent`.
    const promptContent = promptEvent !== undefined
      ? failOpenHostFact(() => (
          typeof promptEvent.currentUserMessage === 'string' && promptEvent.currentUserMessage.trim().length > 0
            ? promptEvent.currentUserMessage
            : typeof promptEvent.prompt === 'string' && promptEvent.prompt.trim().length > 0
              ? promptEvent.prompt
              : undefined
        ))
      : undefined;
    const promptTurnId = promptEvent !== undefined
      ? failOpenHostFact(() => (
          typeof promptEvent.currentUserMessageId === 'string' && promptEvent.currentUserMessageId.trim().length > 0
            ? promptEvent.currentUserMessageId
            : typeof payload.context.runId === 'string' && payload.context.runId.trim().length > 0
              ? payload.context.runId
              : undefined
        ))
      : undefined;
    // OpenClaw 2026.12.10 runBeforeToolCall supplies both from the native
    // invocation. Neither a cached assistant turn nor params prove this pair.
    const pre = payload.kind === 'before_tool_call' ? payload : undefined;
    const openClawPre = pre && pre.context.toolName === pre.event.toolName &&
      typeof pre.context.sessionId === 'string' && pre.context.sessionId.trim() &&
      (!pre.event.sessionId || pre.event.sessionId === pre.context.sessionId) &&
      typeof pre.context.runId === 'string' && pre.context.runId.trim() && pre.context.runId === pre.event.runId &&
      typeof pre.context.toolCallId === 'string' && pre.context.toolCallId.trim() && pre.context.toolCallId === pre.event.toolCallId
      ? {sessionId:pre.context.sessionId,runId:pre.context.runId,toolCallId:pre.context.toolCallId} : undefined;
    const adaptiveInput = promptEvent === undefined ? undefined : classifyAdaptivePromptInput(promptEvent, payload.context);
    const promptContextFields: Partial<HostEventContext> = promptEvent !== undefined
      ? {
          ...(promptContent !== undefined ? { promptContent } : {}),
          ...(promptTurnId !== undefined ? { turnId: promptTurnId } : {}),
          ...(adaptiveInput?.kind === 'unidentified_instruction' ? { transientLocalInstruction: adaptiveInput.text } : {}),
          ...(adaptiveInput?.kind === 'prepared_context' ? { preparedContextLocalGap: true as const } : {}),
          ...(adaptiveInput?.kind !== 'identified_instruction'
            ? { transientPromptInput: true as const } : {}),
        }
      : {};
    const event: HostEvent = {
      kind: payload.kind,
      context: {
        ...contextFor(workspaceDir, sessionId, payload.kind === 'before_prompt_build' ? undefined : payload.event.toolName),
        ...(openClawPre ? {openClawPre,turnId:openClawPre.runId} : {}),
        ...promptContextFields,
        ...(payload.kind === 'before_tool_call' ? {
          ...(typeof payload.event.toolCallId === 'string' && payload.event.toolCallId.trim().length > 0
            ? { toolCallId: payload.event.toolCallId }
            : typeof payload.context.toolCallId === 'string' && payload.context.toolCallId.trim().length > 0
              ? { toolCallId: payload.context.toolCallId }
              : {}),
          // The normalized context is the only business-evidence input. Keep
          // the untrusted PreToolUse params there as well as in rawPayload:
          // forward opportunity evidence must record the real decision input,
          // not an empty object reconstructed from the adapter token.
          toolInput: payload.event.params ?? {},
        } : {}),
        ...(afterEvent !== undefined ? {
          toolInput: afterToolInput,
          toolOutput: { error: afterEvent.error, result: afterEvent.result, durationMs: afterEvent.durationMs },
          // PD Phase 1.5 (review round 2): forward the host's agent run id so
          // the shared evidence writer persists tool_calls.turn_id — the same
          // value the assistant turn records in assistant_turns.run_id. The
          // plugin-local trajectory path is disabled for the formal hook
          // (pain.ts), so without this forwarding the column stays NULL and
          // the exact Turn→ToolCall join never lands for formal-hook runs.
          // Absent/blank host id → no turnId (unknown stays unknown, never
          // synthesized), same discipline as the HostEventContext contract.
          ...(typeof afterEvent.runId === 'string' && afterEvent.runId.trim().length > 0 ? { turnId: afterEvent.runId } : {}),
          ...(hostToolCallId !== undefined ? { toolCallId: hostToolCallId } : {}),
        } : {}),
        ...(modelContext !== undefined ? { modelContext } : {}),
      },
      rawPayload: payload.kind === 'before_tool_call'
        ? { nativeToken: token, toolInput: { toolName: payload.event.toolName, params: payload.event.params ?? {} } }
        : { nativeToken: token },
      source: `openclaw:${payload.kind}`,
    };
    const matched = payload.kind === 'before_tool_call' ? options.toolModels?.read(event.context) : undefined;
    const result = await runtime.dispatch(matched ? { ...event, context: { ...event.context, turnId: matched.runId } } : event);
    const native = results.get(result);
    if (payload.kind === 'before_tool_call' && !native) {
      const enrichedValue = options.onBeforeToolResult?.(payload.event, payload.context, result);
      if (result.decision === 'deny') {
        // PRI-1184 / F4: a deny must never be downgraded to allow, but the
        // plugin DOES own the owner-facing copy (PRI-530 receipt). Before this,
        // the enriched value was discarded here, so the shared production path
        // had no producer for `principle_receipt_block_copy` and every shared
        // deny surfaced the raw gate reason only. Honour a returned block
        // result; anything else keeps the gate's reason verbatim.
        return { kind: payload.kind, value: enrichedValue && typeof enrichedValue === 'object' && enrichedValue.block === true
          ? enrichedValue
          : { block: true, blockReason: result.reason } };
      }
      return { kind: payload.kind, value: enrichedValue };
    }
    if (payload.kind === 'after_tool_call' && !native) {
      // Phase A: the shared after-tool kernel only records technical evidence
      // now; no pain result needs a host-side continuation. P1-4: surface the
      // kernel's degradation facts (warnings / unavailable outcome) so the
      // caller can record an HONEST hook execution instead of a blind success.
      const metadata = (result as { metadata?: { outcome?: unknown; nextAction?: unknown } }).metadata;
      const outcome = typeof (metadata?.outcome) === 'string' ? metadata.outcome : undefined;
      const nextAction = typeof (metadata?.nextAction) === 'string' ? metadata.nextAction : undefined;
      return {
        kind: payload.kind,
        value: undefined,
        hostResult: { warnings: result.warnings ?? [], ...(outcome !== undefined ? { outcome } : {}), ...(nextAction !== undefined ? { nextAction } : {}) },
      };
    }
    if (!native || native.kind !== payload.kind) {
      throw new Error(`OpenClaw ${payload.kind} result mapping is missing`);
    }
    return native;
  }

  return {
    runtime,
    async dispatchBeforePromptBuild(event, context) {
      if (!context.workspaceDir) throw new Error('OpenClaw before_prompt_build requires workspaceDir');
      const native = await dispatch({ kind: 'before_prompt_build', event, context }, context.workspaceDir, context.sessionId);
      if (native.kind !== 'before_prompt_build') throw new Error('OpenClaw prompt result mismatch');
      return native.value;
    },
    async dispatchBeforeToolCall(event, context) {
      if (!context.workspaceDir) throw new Error('OpenClaw before_tool_call requires workspaceDir');
      const native = await dispatch({ kind: 'before_tool_call', event, context }, context.workspaceDir, context.sessionId);
      if (native.kind !== 'before_tool_call') throw new Error('OpenClaw gate result mismatch');
      return native.value;
    },
    async dispatchAfterToolCall(event, context): Promise<AfterToolCallDispatch> {
      if (!context.workspaceDir) throw new Error('OpenClaw after_tool_call requires workspaceDir');
      const native = await dispatch({ kind: 'after_tool_call', event, context }, context.workspaceDir, context.sessionId);
      if (native.kind !== 'after_tool_call') throw new Error('OpenClaw after_tool_call result mismatch');
      return native.hostResult ?? { warnings: [] };
    },
  };
}
