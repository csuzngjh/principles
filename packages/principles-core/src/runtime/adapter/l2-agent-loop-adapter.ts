import { CORE_DISPLAY } from '../core-principles/core-display-policy.js';
/**
 * PRI-419 §M2+§M3 — L2AgentLoopAdapter.
 *
 * A PDRuntimeAdapter that runs the dreamer through a multi-turn agent loop
 * (@earendil-works/pi-agent-core) with read-only tools, instead of the one-shot
 * completeSimple path in PiAiRuntimeAdapter.
 *
 * Why the low-level runAgentLoop() and not the Agent class (review P0-1):
 *   Agent.createLoopConfig() does NOT forward the turn-stop hook (agent.ts,
 *   shouldStopAfterTurn in Pi 0.85 / finishTurn in Pi 1.2), which is exactly
 *   the hook we need to (a) cap turns and (b) terminate the loop when
 *   submit_output captures output. runAgentLoop gives us finishTurn +
 *   beforeToolCall + tools + abort signal in one config, and returns the final
 *   transcript directly. The Agent class adds steering/followup/session machinery the
 *   headless dreamer runner does not need.
 *
 * Why submit_output termination is NOT left to terminate: (review P0-2)
 *   agent-loop's shouldTerminateToolBatch uses .every(r => r.result.terminate) over the
 *   whole batch (agent-loop.ts:544). If the model calls read_principles + submit_output
 *   in the same turn, the batch does not terminate. We instead stop via
 *   finishTurn checking the L2OutputCapture, which is turn-granular.
 *
 * Output extraction:
 *   1. Primary: the params captured by the submit_output tool (deterministic, the
 *      model called the tool with raw Dreamer candidates and contextRefs).
 *   2. Fallback: if the loop ends without a capture, walk the transcript backwards to
 *      the last assistant message containing text content, then extract JSON via the
 *      same extractJsonObject used by the L1 path. This preserves behaviour when a
 *      model emits free text instead of calling submit_output.
 *
 * Boundary: this adapter lives in core (it is pure orchestration of pi-agent-core +
 * the in-process tool contract from §M1; no node:* imports, no fs). The injected
 * readers (PdL2ArtifactReader / PdL2PrincipleReader) are supplied by the factory with
 * concrete stores that satisfy them structurally.
 */
import { runAgentLoop } from '@earendil-works/pi-agent-core';
import type { AgentMessage, AgentLoopConfig, AgentEvent } from '@earendil-works/pi-agent-core';
import { getModel, getProviders, completeSimple, streamSimple } from '@earendil-works/pi-ai/compat';
import type { Model, Message, KnownProvider, Context } from '@earendil-works/pi-ai/compat';
import type { Api, SimpleStreamOptions, FetchFunction } from '@earendil-works/pi-ai';
import type { StoreEventEmitter } from '../store/event-emitter.js';
import { storeEmitter } from '../store/event-emitter.js';
import { PDRuntimeError } from '../error-categories.js';
import { providerContentFiltered, providerQuotaRefusal, runConfiguredProfileFailover, transportAvailability, type RuntimeFallbackProfile, type ProfileFailoverEvent, type ProfileAvailabilityFailure } from './profile-failover.js';
import { extractJsonObject } from './json-extractor.js';
import { safeStringifyPreview } from './output-repair-contract.js';
import { getPiAiFetchForApi } from './pi-ai-http-transport.js';
import { resolveProviderApiKey } from '../config/pd-credentials.js';
import { mergeSystemPromptLayers } from '../system-prompt-merge.js';
import type {
  PDRuntimeAdapter,
  RuntimeKind,
  RuntimeCapabilities,
  RuntimeHealth,
  RunHandle,
  RunStatus,
  StartRunInput,
  StructuredRunOutput,
  RuntimeArtifactRef,
} from '../runtime-protocol.js';
import {
  buildDreamerL2Tools,
  DREAMER_L2_TOOL_WHITELIST,
  type PdL2ToolContext,
  type PdL2ArtifactReader,
  type PdL2PrincipleReader,
  type L2OutputCapture,
} from '../tools/agent-tool-contract.js';

/** Configuration for L2AgentLoopAdapter. */
export interface L2AgentLoopAdapterConfig {
  runtimeProfileId?: string;
  fallbackProfiles?: readonly RuntimeFallbackProfile[];
  onProfileFailover?: (event: ProfileFailoverEvent) => void;
  /** Provider id (e.g. 'openai', 'anthropic'). */
  provider: string;
  /** Model id. */
  model: string;
  /** Env var name holding the API key. */
  apiKeyEnv: string;
  /** Optional custom base URL (OpenAI-compatible endpoints). */
  baseUrl?: string;
  /** Optional workspace path (for diagnostics only). */
  workspace?: string;
  /** Optional event emitter; defaults to the shared singleton. */
  eventEmitter?: StoreEventEmitter;
  maxTokens?: number;
  maxRetries?: number;
  reasoning?: RuntimeFallbackProfile['reasoning'];
  /** Max agent-loop turns before forced stop (default 5). */
  maxTurns?: number;
  /** Total wall-clock budget for the whole loop in ms (default 300_000). */
  totalBudgetMs?: number;
  /**
   * PRI-420: max auto-retries when the agent loop returns an empty response (no submit_output
   * capture and no parseable text). The model API occasionally returns content=[] on long prompts;
   * retrying with fresh state recovers ~100%. Default 2. Set to 0 to disable.
   */
  maxEmptyRetries?: number;
  /**
   * PRI-420: when true (default), if all L2 attempts fail, fall back to a one-shot completeSimple
   * call (L1 equivalent) so the dreamer still produces output. Emits dreamer_l2_fallback_to_l1.
   * Set to false to fail loud without fallback.
   */
  l2FallbackToL1?: boolean;
  /**
   * PRI-633: optional profile-level system prompt (append layer, DPB-07).
   * Appended AFTER the run's base-layer systemPrompt and the L2 tool protocol
   * in agentContext.systemPrompt. Omitted when unset.
   */
  systemPrompt?: string;
  /**
   * SPEC-PD-LAB-CORE-10 v0.3 §6.2: optional research transport override —
   * applied at EVERY L2 outbound boundary (each agent-loop turn via
   * pdStreamSimple and the L1 fallback completeSimple), mirroring the
   * PiAiRuntimeAdapter's config.fetch seam (PRI-966 G2 P1-01). Production
   * default is unchanged: when unset the per-API PRI-683 transport is used
   * exactly as before. Constructed only by research callers (send gate).
   */
  fetch?: FetchFunction;
}

/**
 * Resolve a pi-ai Model from provider/model/baseUrl config (L2 variant of
 * PiAiRuntimeAdapter's internal resolveModel — kept separate because L2 runs
 * on a streaming agent loop rather than one-shot completeSimple; both now live
 * on the single @earendil-works scope, so the historical "no cross-import"
 * reason for full duplication is gone and a dedupe is planned as PR3 follow-up).
 *
 * PRI-795 r2 — catalog-first for custom endpoints, mirroring
 * PiAiRuntimeAdapter.resolveModel: a custom baseUrl relaying a catalog-known
 * model keeps the catalog's authoritative metadata (reasoning, contextWindow,
 * maxTokens, thinkingLevelMap, compat incl. thinkingFormat/supportsReasoningEffort)
 * with only the transport (provider name + baseUrl) overridden. The previous
 * hand-built literal hardcoded `reasoning:false`, `contextWindow:128000`,
 * `maxTokens:32000`, and a compat that could not send `reasoning_effort` —
 * EP002-R3 live evidence: for glm-5.3-flash (catalog: 1M context / 131072
 * output / zai thinking / effort-capable) the profile's `reasoning:low` never
 * reached the wire, so the model thought at default strength and burned the
 * entire 16000-token response budget before emitting a tool call. The literal
 * remains only as the fallback for model ids absent from every catalog.
 * (The original "deliberately NOT catalog-first" caution is superseded by
 * EP002-R3: the PiAi path has run catalog-borrowed entries in production
 * since PRI-758, and the L2 loop ran 25 live model calls against this exact
 * model without shape issues.)
 */
// eslint-disable-next-line @typescript-eslint/max-params -- 4th param is an optional opts bag; keeping (provider, modelId, baseUrl?) positional preserves the existing exported signature and all call sites
export function resolveL2Model(
  provider: string,
  modelId: string,
  baseUrl?: string,
  opts?: { reasoning?: boolean; maxTokens?: number },
): Model<string> {
  const knownProviders = getProviders();
  if ((knownProviders as string[]).includes(provider) && !baseUrl) {
    // @ts-expect-error — getModel requires literal model ID types; runtime strings from config are acceptable
    return getModel(provider as KnownProvider, modelId);
  }
  if (!baseUrl) {
    throw new PDRuntimeError(
      'runtime_unavailable',
      `Provider '${provider}' is not a built-in pi-ai provider and requires a custom baseUrl.`,
    );
  }
  // PRI-795 r2: catalog-first — same rationale and openai-completions guard
  // as PiAiRuntimeAdapter.resolveModel. Lookup order matters because several
  // catalog namespaces carry entries for the SAME model id with semantically
  // different gateway compat (e.g. 'opencode-go' relaying 'glm-5.3-flash'
  // without the zai thinking format):
  //   1. the configured provider's own namespace — highest authority when the
  //      configured name IS a catalog namespace;
  //   2. other namespaces, preferring entries that DECLARE a thinkingFormat
  //      (protocol-complete provider entries over relay/gateway variants);
  //   3. any openai-completions entry at all.
  // A total miss falls through to the literal.
  // @ts-expect-error — runtime strings are acceptable against the literal-typed signature
  const configuredHit = getModel(provider as KnownProvider, modelId);
  if (configuredHit && configuredHit.api === 'openai-completions') {
    return { ...configuredHit, provider, baseUrl };
  }
  const isProtocolComplete = (m: Model<string>): boolean => {
    const compat = m.compat as Record<string, unknown> | undefined;
    return !!compat && compat.thinkingFormat !== undefined;
  };
  let anyHit: Model<string> | undefined;
  for (const catalogProvider of knownProviders) {
    if (catalogProvider === provider) continue;
    // @ts-expect-error — runtime strings are acceptable against the literal-typed signature
    const catalogModel = getModel(catalogProvider, modelId);
    if (!catalogModel || catalogModel.api !== 'openai-completions') continue;
    if (isProtocolComplete(catalogModel)) {
      return { ...catalogModel, provider, baseUrl };
    }
    anyHit ??= catalogModel;
  }
  if (anyHit) {
    return { ...anyHit, provider, baseUrl };
  }
  // Custom model unknown to every catalog — construct a Model object directly
  // (openai-completions API). The literal object doesn't fully satisfy
  // Model<string>'s discriminant union, so narrow via unknown.
  const customModel = {
    id: modelId,
    name: modelId,
    api: 'openai-completions' as const,
    provider,
    baseUrl,
    reasoning: opts?.reasoning ?? false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: opts?.maxTokens ?? 32000,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsUsageInStreaming: true,
      maxTokensField: 'max_tokens',
      requiresToolResultName: false,
      requiresAssistantAfterToolResult: false,
      requiresThinkingAsText: false,
      requiresReasoningContentOnAssistantMessages: false,
      thinkingFormat: 'deepseek',
      supportsStrictMode: false,
    },
  };
  // RUNTIME_CONTRACT: this double-assertion narrows a literal object to Model<string>'s
  // discriminant union (the literal doesn't fully satisfy every union arm). If pi-agent-core
  // changes Model's shape after an upgrade, this will NOT be caught at compile time — re-verify
  // resolveL2Model's return against the live provider path after any @earendil-works/pi-ai bump.
  return customModel as unknown as Model<string>;
}

/** Read-only readers injected by the factory (bound to the dreamer's task + stores). */
export interface L2AgentLoopAdapterDeps {
  artifactReader: PdL2ArtifactReader;
  principleReader: PdL2PrincipleReader;
}

interface L2RunState {
  runId: string;
  startedAt: string;
  endedAt: string;
  status: 'succeeded' | 'failed' | 'timed_out';
  reason?: string;
  output?: StructuredRunOutput;
}

const DEFAULT_MAX_TURNS = 5;
const DEFAULT_TOTAL_BUDGET_MS = 300_000;
const DEFAULT_MAX_EMPTY_RETRIES = 2;

/**
 * PRI-420: result of a single agentLoop attempt. The `status` field discriminates the
 * three outcomes: 'ok' (output extracted), 'empty' (no output — retry or fallback),
 * 'error' (loop threw — stop retrying).
 */
type L2AttemptResult =
  | { status: 'ok'; output: unknown; usedTextFallback: boolean }
  | { status: 'empty' }
  | { status: 'error'; reason: string; timedOut: boolean; cancelled?: boolean; availability?: ProfileAvailabilityFailure; quotaRefusal?: boolean; contentFiltered?: boolean };
/**
 * Maximum number of completed run records retained in memory. The runs Map is bounded to
 * prevent unbounded growth in long-running services (e.g. the auto-consumer wakes every 120s).
 * When exceeded, the oldest entries are evicted. fetchOutput/pollRun only need recent runs.
 */
const MAX_RETAINED_RUNS = 100;

/** Walk the transcript backwards to the last assistant message containing text content. */
function extractLastAssistantText(messages: AgentMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant') continue;
    const content: unknown = (msg as { content?: unknown }).content;
    if (typeof content === 'string' && content.trim().length > 0) {
      return content;
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object' && Object.hasOwn(part, 'type')) {
          const typeValue = Reflect.get(part, 'type');
          if (typeValue === 'text') {
            const textValue = Reflect.get(part, 'text');
            if (typeof textValue === 'string' && textValue.trim().length > 0) return textValue;
          }
        }
      }
    }
  }
  return null;
}

/**
 * PRI-683: streamSimple bound to a transport whose undici idle caps are
 * disabled, so agent-loop LLM calls are not silently aborted at Node fetch's
 * implicit 300s boundary before the configured budget fires.
 * PR #1524 review follow-up: the fetch is resolved per model API — the
 * google-generative-ai / google-vertex adapters reject any non-globalThis
 * fetch at entry, so those APIs keep Node's global fetch instead of failing
 * every L2 call.
 */
// eslint-disable-next-line @typescript-eslint/max-params -- 4th param is the optional research fetch override (v0.3 §6.2); keeping (model, context, options) positional preserves the existing exported signature and all call sites
export function pdStreamSimple(
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
  fetchOverride?: FetchFunction,
) {
  return streamSimple(model, context, { ...options, fetch: fetchOverride ?? getPiAiFetchForApi(model.api) });
}

export class L2AgentLoopAdapter implements PDRuntimeAdapter {
  private readonly config: L2AgentLoopAdapterConfig;
  private readonly deps: L2AgentLoopAdapterDeps;
  private readonly eventEmitter: StoreEventEmitter;
  private readonly runs = new Map<string, L2RunState>();
  private readonly abortControllers = new Map<string, AbortController>();

  constructor(config: L2AgentLoopAdapterConfig, deps: L2AgentLoopAdapterDeps, private readonly profileFailoverAttempt = false) {
    this.config = config;
    this.deps = deps;
    this.eventEmitter = config.eventEmitter ?? storeEmitter;
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this -- required by PDRuntimeAdapter interface
  kind(): RuntimeKind {
    return 'pi-ai-l2';
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this -- required by PDRuntimeAdapter interface
  async getCapabilities(): Promise<RuntimeCapabilities> {
    return {
      supportsStructuredJsonOutput: true,
      supportsToolUse: true, // L2 is defined by tool use
      supportsWorkingDirectory: false,
      supportsModelSelection: true,
      supportsLongRunningSessions: false,
      supportsCancellation: true,
      supportsArtifactWriteBack: false,
      supportsConcurrentRuns: false,
      supportsStreaming: false,
    };
  }

  async refreshCapabilities(): Promise<RuntimeCapabilities> {
    return this.getCapabilities();
  }

  async healthCheck(): Promise<RuntimeHealth> {
    const lastCheckedAt = new Date().toISOString();
    const resolvedApiKey = resolveProviderApiKey(this.config.apiKeyEnv);
    const apiKey = resolvedApiKey.value;
    if (!apiKey) {
      const detail = resolvedApiKey.error !== undefined ? ` (${resolvedApiKey.error})` : '';
      return {
        healthy: false,
        degraded: false,
        warnings: [
          `API key not found for ${this.config.apiKeyEnv} in env or ~/.pd/credentials.yaml${detail}`,
        ],
        lastCheckedAt,
      };
    }
    return {
      healthy: true,
      degraded: false,
      warnings: [],
      lastCheckedAt,
    };
  }

  async startRun(input: StartRunInput): Promise<RunHandle> {
    const { fallbackProfiles, fetch } = this.config;
    if (!fallbackProfiles?.length || fetch) return this.startRunSingle(input);
    return runConfiguredProfileFailover({
      input, primary: this.config, backups: fallbackProfiles,
      timeoutMs: Math.min(input.timeoutMs ?? Infinity, this.config.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS),
      observe: this.config.onProfileFailover,
      invoke: async (backup, totalBudgetMs) => {
        const child = new L2AgentLoopAdapter({
          ...this.config, ...(backup ? {
            ...backup, baseUrl: backup.baseUrl, maxRetries: backup.maxRetries, reasoning: backup.reasoning,
            maxTokens: this.config.maxTokens === undefined ? backup.maxTokens
              : Math.min(this.config.maxTokens, backup.maxTokens ?? this.config.maxTokens),
          } : {}),
          totalBudgetMs, fallbackProfiles: undefined, onProfileFailover: undefined,
        }, this.deps, true);
        const handle = await child.startRunSingle({ ...input, timeoutMs: totalBudgetMs });
        const state = child.runs.get(handle.runId);
        if (state) this.runs.set(handle.runId, state);
        this.evictOldRuns();
        return handle;
      },
    });
  }

  private async startRunSingle(input: StartRunInput): Promise<RunHandle> {
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const resolvedApiKey = resolveProviderApiKey(this.config.apiKeyEnv);
    const apiKey = resolvedApiKey.value;
    if (!apiKey) {
      const detail = resolvedApiKey.error !== undefined ? ` (${resolvedApiKey.error})` : '';
      throw new PDRuntimeError(
        this.profileFailoverAttempt && resolvedApiKey.error === 'credentials_home_invalid' ? 'input_invalid' : 'runtime_unavailable',
        `API key not found for ${this.config.apiKeyEnv} in env or ~/.pd/credentials.yaml${detail}`,
      );
    }

    const taskId = input.taskRef?.taskId ?? runId;
    const runState: L2RunState = { runId, startedAt, endedAt: startedAt, status: 'failed' };
    this.runs.set(runId, runState);
    this.evictOldRuns();

    const totalBudgetMs = this.config.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
    const maxTurns = this.config.maxTurns ?? DEFAULT_MAX_TURNS;
    const maxEmptyRetries = this.config.maxEmptyRetries ?? DEFAULT_MAX_EMPTY_RETRIES;
    const l2FallbackToL1 = this.config.l2FallbackToL1 ?? true;
    // PRI-966 G2 P2 contract: StartRunInput.maxTokens is the per-request hard
    // cap for this run's model requests — every agent-loop turn AND the L1
    // fallback. Validated fail-loud; capped by the model output ceiling;
    // absent = unchanged pi-ai native defaulting.
    const perRequestMaxTokens = this.resolvePerRequestMaxTokens(input);
    const abortController = new AbortController();
    this.abortControllers.set(runId, abortController);
    let budgetTimedOut = false;
    const budgetTimer = setTimeout(() => {
      budgetTimedOut = true;
      abortController.abort();
    }, totalBudgetMs);
    const ownerCancelled = (): boolean =>
      abortController.signal.aborted && abortController.signal.reason === 'cancelled';

    // Build the prompt message (the dreamer prompt builder already produces one JSON-string message).
    // Serialized before the try block: if inputPayload is non-serializable (circular/BigInt),
    // fail loud with cleanup so budgetTimer/abortController don't leak.
    let messageContent: string;
    try {
      messageContent = typeof input.inputPayload === 'string'
        ? input.inputPayload
        : JSON.stringify(input.inputPayload);
    } catch (err) {
      clearTimeout(budgetTimer);
      this.abortControllers.delete(runId);
      const reason = err instanceof Error ? err.message : String(err);
      runState.status = 'failed';
      runState.reason = `inputPayload not serializable: ${reason}`;
      runState.endedAt = new Date().toISOString();
      throw new PDRuntimeError(
        'input_invalid',
        `L2 inputPayload is not serializable: ${reason}`,
        { nextAction: 'ensure StartRunInput.inputPayload is a string or JSON-serializable object' },
      );
    }

    // PRI-633: the tool usage protocol is standing behavior contract, so it
    // moved from the tail of the user message into the system prompt — the
    // user message now carries only task data, and the stable system prefix
    // keeps every loop turn cache-friendly.
    const toolInstruction =
      '--- Tool protocol (L2 mode) ---\n' +
      'You have read-only tools to ground your output:\n' +
      (CORE_DISPLAY.early
        ? '  - read_principles: read the core axioms (T-01..T-10) + already-internalized principles. Call BEFORE proposing candidates.\n'
        : '  - read_principles: read already-internalized principles. Call BEFORE proposing candidates.\n') +
      '  - read_artifact: read a predecessor pipeline artifact by artifactId or sourceTaskId to verify the evidence chain.\n' +
      '  - submit_output: submit your final candidates and contextRefs. The runner supplies the envelope. You MUST call this exactly once; the loop stops after you call it.\n' +
      'Do not emit your final answer as free text — call submit_output.';

    // Layered system prompt (PRI-633): base layer (prompt-builder role +
    // protocol, via StartRunInput.systemPrompt) → tool protocol → profile
    // append layer (config). Undefined when every layer is absent.
    const systemPrompt = mergeSystemPromptLayers(input.systemPrompt, toolInstruction, this.config.systemPrompt);
    // L1 fallback variant: base + profile append, NO tool protocol (no tools there).
    const baseSystemPrompt = mergeSystemPromptLayers(input.systemPrompt, this.config.systemPrompt);

    // Pi 1.2 (agent-core 0.86+): AgentContext.systemPrompt is gone — the system
    // prompt rides the transcript as a leading SystemMessage, and runAgentLoop
    // merges the tool declarations into it (declareToolChanges). Seeding it here
    // keeps the PRI-633 layered prompt on the 1.2 loop.
    const prompts: AgentMessage[] = [
      ...(systemPrompt !== undefined && systemPrompt.length > 0
        ? [{ role: 'system' as const, content: systemPrompt, timestamp: 0 }]
        : []),
      { role: 'user', content: messageContent, timestamp: Date.now() },
    ];

    // Telemetry accumulator shared across all L2 attempts (PRI-420 retry loop).
    const toolsInvoked: Record<string, number> = {};
    const toolDurationsMs: Record<string, number> = {};
    let totalRetryCount = 0;
    let totalTurnCount = 0;
    let modelResponseObserved = false;
    const profileDeadline = performance.now() + totalBudgetMs;

    const emitLoopStarted = (): void => {
      this.eventEmitter.emitTelemetry({
        eventType: 'dreamer_l2_turn',
        traceId: taskId,
        timestamp: new Date().toISOString(),
        sessionId: 'l2-adapter',
        agentId: 'dreamer-l2',
        payload: { runId, phase: 'loop_started', maxTurns, totalBudgetMs, maxEmptyRetries },
      });
    };

    /**
     * PRI-420: run a single agentLoop attempt with fresh state (EP-05: each retry uses fresh
     * outputCapture/turnCount, never stale loop state).
     * Returns a result with a `status` discriminator: 'ok' (output extracted), 'empty'
     * (no output — triggers retry/fallback), or 'error' (loop threw).
     */
    const runSingleAttempt = async (): Promise<L2AttemptResult> => {
      // Fresh capture + turn counter per attempt (EP-05 loop-state freshness).
      const outputCapture: L2OutputCapture = { output: null };
      let turnCount = 0;
      const attemptState: { hardStop: { stopReason: 'error' | 'aborted'; errorMessage?: string } | null } = { hardStop: null };
      let sawToolCall = false;
      let didFinalizationNudge = false;
      let pendingFinalizationNudge = false;

      const toolContext: PdL2ToolContext = {
        artifactReader: this.deps.artifactReader,
        principleReader: this.deps.principleReader,
        outputCapture,
        onToolExecution: (info) => {
          toolsInvoked[info.toolName] = (toolsInvoked[info.toolName] ?? 0) + 1;
          this.eventEmitter.emitTelemetry({
            eventType: 'dreamer_l2_turn',
            traceId: taskId,
            timestamp: new Date().toISOString(),
            sessionId: 'l2-adapter',
            agentId: 'dreamer-l2',
            payload: { runId, toolName: info.toolName, ok: info.ok, error: info.error, turn: turnCount },
          });
        },
      };

      const tools = buildDreamerL2Tools(toolContext);
      // Pi 1.2: prompts carry the full input (system + user). context.messages
      // MUST stay empty — runAgentLoop builds [...context.messages, ...prompts],
      // so passing prompts here (the 0.85 shape) duplicated the user message in
      // every LLM request.
      const agentContext = {
        messages: [] as AgentMessage[],
        tools,
      };

      const loopConfig: AgentLoopConfig = {
        model: resolveL2Model(this.config.provider, this.config.model, this.config.baseUrl,
          perRequestMaxTokens !== undefined ? { maxTokens: perRequestMaxTokens } : undefined),
        // PRI-966 G2 P2: per-request output budget for every loop turn.
        ...(perRequestMaxTokens !== undefined ? { maxTokens: perRequestMaxTokens } : {}),
        apiKey,
        ...(this.config.maxRetries !== undefined ? { maxRetries: this.config.maxRetries } : {}),
        ...(this.config.reasoning ? { reasoning: this.config.reasoning } : {}),
        convertToLlm: (msgs: AgentMessage[]): Message[] => msgs.map((m): Message => {
          if (m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult' || m.role === 'system') {
            return m;
          }
          throw new PDRuntimeError('output_invalid', `L2 convertToLlm encountered an unsupported message role: ${String((m as { role?: string }).role)}`);
        }),
        beforeToolCall: async (ctx) => {
          if (!DREAMER_L2_TOOL_WHITELIST.has(ctx.toolCall.name)) {
            return { block: true, reason: `tool '${ctx.toolCall.name}' is not in the dreamer L2 whitelist` };
          }
          return undefined;
        },
        // Pi 1.2 (0.87): finishTurn replaces shouldStopAfterTurn. Semantics that
        // matter here: it ALSO fires on error/aborted turns (0.85 never called
        // the hook there), so guard those first — before turnCount increments —
        // to keep the 0.85 turn accounting and the hard-exit behavior intact.
        prepareNextTurn: () => {
          if (!pendingFinalizationNudge) return undefined;
          pendingFinalizationNudge = false;
          return {
            messages: [
              {
                role: 'user' as const,
                content: 'You ended the previous turn without calling submit_output. Using the tool results already gathered above, call submit_output now with your complete candidates and contextRefs. The runner supplies the envelope.',
                timestamp: Date.now(),
              },
            ],
          };
        },
        finishTurn: (turn) => {
          if (turn.message.stopReason === 'error' || turn.message.stopReason === 'aborted') {
            if (turn.message.content?.some(block => block.type === 'toolCall' || block.type === 'text' && !!block.text || block.type === 'thinking' && !!block.thinking)) modelResponseObserved = true;
            attemptState.hardStop = {
              stopReason: turn.message.stopReason,
              errorMessage: turn.message.errorMessage,
            };
            return undefined;
          }
          modelResponseObserved = true;
          turnCount += 1;
          if (outputCapture.output !== null || turnCount >= maxTurns) {
            return { action: 'end' };
          }
          const toolResultCount = Array.isArray(turn.toolResults) ? turn.toolResults.length : 0;
          if (toolResultCount > 0) {
            sawToolCall = true;
          }
          // In-place finalization nudge: if the model already gathered tool results
          // and then tried to stop without calling submit_output, request one more
          // turn to preserve those results instead of discarding the entire loop.
          if (sawToolCall && toolResultCount === 0 && !didFinalizationNudge) {
            didFinalizationNudge = true;
            pendingFinalizationNudge = true;
            return { action: 'continue' };
          }
          return undefined;
        },
      };

      let transcript: AgentMessage[];
      try {
        transcript = await runAgentLoop(
          prompts,
          agentContext,
          loopConfig,
          async (event: AgentEvent) => {
            if (event.type === 'tool_execution_end' && typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)) {
              toolDurationsMs[event.toolName] = (toolDurationsMs[event.toolName] ?? 0) + event.durationMs;
            }
          },
          abortController.signal,
          // v0.3 §6.2: thread the research fetch override (if any) through
          // every turn; when unset this resolves to the same PRI-683
          // transport pdStreamSimple has always used.
          (model, context, options) => pdStreamSimple(model, context, options, this.config.fetch),
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return {
          status: 'error',
          reason,
          availability: transportAvailability(reason),
          quotaRefusal: providerQuotaRefusal(reason),
          contentFiltered: providerContentFiltered(reason),
          timedOut: budgetTimedOut,
          ...(ownerCancelled() ? { cancelled: true } : {}),
        };
      }

      totalTurnCount += turnCount;

      // Extract output: primary = submit_output capture; secondary = last text-bearing assistant message.
      if (outputCapture.output !== null) {
        return { status: 'ok', output: outputCapture.output, usedTextFallback: false };
      }
      // Surface hard provider errors / aborts instead of misclassifying them as empty responses and retrying.
      if (attemptState.hardStop !== null) {
        const { stopReason, errorMessage } = attemptState.hardStop;
        const detail = errorMessage?.trim();
        return {
          status: 'error',
          reason: detail ? `L2 turn ended with ${stopReason}: ${detail}` : `L2 turn ended with ${stopReason}`,
          availability: transportAvailability(detail ?? ''),
          quotaRefusal: providerQuotaRefusal(detail ?? ''),
          contentFiltered: providerContentFiltered(detail ?? ''),
          timedOut: budgetTimedOut,
          ...(ownerCancelled() ? { cancelled: true } : {}),
        };
      }
      const fallbackText = extractLastAssistantText(transcript);
      const extracted = fallbackText ? extractJsonObject(fallbackText) : null;
      if (extracted) {
        return { status: 'ok', output: extracted, usedTextFallback: true };
      }
      return { status: 'empty' };
    };

    emitLoopStarted();

    // PRI-420: retry loop — attempt the agent loop up to 1 + maxEmptyRetries times.
    // Each retry uses fresh state (EP-05). Empty responses (no submit_output, no parseable
    // text) trigger a retry; the model API returns content=[] ~57% of the time on long prompts.
    let l2Result: L2AttemptResult | null = null;
    let lastError: { reason: string; timedOut: boolean; cancelled?: boolean; availability?: ProfileAvailabilityFailure; quotaRefusal?: boolean; contentFiltered?: boolean } | null = null;
    const maxAttempts = 1 + maxEmptyRetries;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        totalRetryCount += 1;
        this.eventEmitter.emitTelemetry({
          eventType: 'dreamer_l2_turn',
          traceId: taskId,
          timestamp: new Date().toISOString(),
          sessionId: 'l2-adapter',
          agentId: 'dreamer-l2',
          payload: { runId, phase: 'empty_response_retry', attempt },
        });
      }

      l2Result = await runSingleAttempt();

      if (l2Result.status === 'ok') {
        break; // Success — output extracted.
      }
      if (l2Result.status === 'error') {
        // Loop threw (timeout or execution error). Stop retrying — retrying a timeout wastes budget.
        lastError = {
          reason: l2Result.reason,
          availability: l2Result.availability,
          quotaRefusal: l2Result.quotaRefusal,
          contentFiltered: l2Result.contentFiltered,
          timedOut: l2Result.timedOut,
          ...(l2Result.cancelled === true ? { cancelled: true } : {}),
        };
        break;
      }
      // status === 'empty' → retry if attempts remain (loop continues).
    }

    clearTimeout(budgetTimer);
    this.abortControllers.delete(runId);

    // Handle the L2 result.
    if (l2Result?.status === 'ok') {
      // L2 succeeded (possibly after retries).
      runState.status = 'succeeded';
      runState.endedAt = new Date().toISOString();
      runState.output = { runId, payload: l2Result.output };
      this.emitComplete({ taskId, runId, turnCount: totalTurnCount, toolsInvoked, toolDurationsMs, usedFallback: l2Result.usedTextFallback, timedOut: false, retryCount: totalRetryCount });
      return { runId, runtimeKind: 'pi-ai-l2', startedAt };
    }

    // L2 failed (empty response on all attempts, or a throw). Try L1 fallback if enabled.
    const failureReason = lastError ? lastError.reason : 'L2 loop produced empty response on all attempts (no submit_output, no parseable JSON)';
    const failureTimedOut = lastError ? lastError.timedOut : false;
    const failureCancelled = lastError?.cancelled === true;

    if (this.profileFailoverAttempt && !failureCancelled && lastError?.contentFiltered) {
      throw new PDRuntimeError('output_invalid', 'Provider explicitly content-filtered the response', { providerContentFiltered: true });
    }
    if (this.profileFailoverAttempt && !failureCancelled && lastError?.quotaRefusal) {
      throw new PDRuntimeError('input_invalid', 'Provider billing or account quota refused the request', { providerErrorClass: 'provider_quota' });
    }
    if (this.profileFailoverAttempt && !failureCancelled && !modelResponseObserved && (failureTimedOut || lastError?.availability)) {
      const reason = failureTimedOut ? 'timeout' : lastError?.availability;
      throw new PDRuntimeError(reason === 'timeout' ? 'timeout' : reason === 'rate_limit' ? 'rate_limit' : 'execution_failed',
        'Configured L2 runtime unavailable before a model response', { profileAvailabilityFailure: reason });
    }
    if (l2FallbackToL1 && !failureCancelled) {
      this.eventEmitter.emitTelemetry({
        eventType: 'dreamer_l2_fallback_to_l1',
        traceId: taskId,
        timestamp: new Date().toISOString(),
        sessionId: 'l2-adapter',
        agentId: 'dreamer-l2',
        payload: { runId, reason: failureReason, retryCount: totalRetryCount, timedOut: failureTimedOut },
      });

      // L1 one-shot fallback: same prompt, single completeSimple call, JSON extraction.
      // PRI-633: the fallback carries the layered base + profile system prompt
      // (no tool protocol — the L1 path has no tools).
      try {
        const remaining = Math.floor(profileDeadline - performance.now());
        if (this.profileFailoverAttempt && remaining <= 0) throw new PDRuntimeError('timeout', 'L2 attempt budget exhausted');
        const l1Output = await this.runL1Fallback(messageContent, apiKey, {
          systemPrompt: baseSystemPrompt, maxTokens: perRequestMaxTokens,
          ...(this.profileFailoverAttempt ? { timeoutMs: Math.min(remaining, 120_000) } : {}),
        });
        runState.status = 'succeeded';
        runState.endedAt = new Date().toISOString();
        runState.output = { runId, payload: l1Output };
        this.emitComplete({ taskId, runId, turnCount: totalTurnCount, toolsInvoked, toolDurationsMs, usedFallback: true, timedOut: false, retryCount: totalRetryCount });
        return { runId, runtimeKind: 'pi-ai-l2', startedAt };
      } catch (l1Err) {
        // Both L2 and L1 failed — fail loud with both reasons (R9: observable degradation).
        const l1Reason = l1Err instanceof Error ? l1Err.message : String(l1Err);
        runState.status = 'failed';
        runState.reason = `L2 failed (${failureReason}); L1 fallback also failed (${l1Reason})`;
        runState.endedAt = new Date().toISOString();
        this.emitComplete({ taskId, runId, turnCount: totalTurnCount, toolsInvoked, toolDurationsMs, usedFallback: false, timedOut: failureTimedOut, retryCount: totalRetryCount });
        throw new PDRuntimeError(
          'execution_failed',
          `L2 dreamer failed and L1 fallback also failed. L2: ${failureReason}. L1: ${l1Reason}`,
          { nextAction: 'check model availability and API key; review telemetry for retry/fallback details' },
        );
      }
    }

    // No fallback — fail loud (R9).
    runState.status = failureTimedOut ? 'timed_out' : 'failed';
    runState.reason = failureReason;
    runState.endedAt = new Date().toISOString();
    this.emitComplete({ taskId, runId, turnCount: totalTurnCount, toolsInvoked, toolDurationsMs, usedFallback: false, timedOut: failureTimedOut, retryCount: totalRetryCount });
    throw new PDRuntimeError(
      failureCancelled ? 'cancelled' : failureTimedOut ? 'timeout' : 'output_invalid',
      `L2 dreamer failed after ${totalRetryCount} retries: ${failureReason}`,
      {
        modelResponseObserved,
        nextAction: failureCancelled
          ? 'rerun the task if the cancellation was unintended'
          : failureTimedOut ? 'increase totalBudgetMs or use a faster model' : 'check model tool-use support or enable l2FallbackToL1',
      },
    );
  }

  /**
   * PRI-966 G2 P2 contract: resolve StartRunInput.maxTokens for this run.
   * Present: validated (positive finite integer, fail loud) and capped by the
   * model's output ceiling — never raised above it. Absent: undefined (the
   * run keeps pi-ai native defaulting — legacy behavior byte-identical).
   */
  private resolvePerRequestMaxTokens(input: StartRunInput): number | undefined {
    const requested = input.maxTokens === undefined ? this.config.maxTokens
      : Math.min(input.maxTokens, this.config.maxTokens ?? input.maxTokens);
    if (input.maxTokens !== undefined && (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1)) {
      throw new PDRuntimeError('input_invalid', 'StartRunInput.maxTokens must be a positive finite integer');
    }
    if (requested === undefined) return undefined;
    if (typeof requested !== 'number' || !Number.isFinite(requested) || !Number.isInteger(requested) || requested < 1) {
      throw new PDRuntimeError(
        'input_invalid',
        `StartRunInput.maxTokens must be a positive finite integer, got ${String(requested)}`,
        { nextAction: 'Pass a positive integer output-token budget, or omit maxTokens to use the runtime default.' },
      );
    }
    const ceiling = resolveL2Model(this.config.provider, this.config.model, this.config.baseUrl).maxTokens;
    if (typeof ceiling === 'number' && Number.isFinite(ceiling) && ceiling >= 1 && ceiling < requested) {
      return ceiling;
    }
    return requested;
  }

  /**
   * PRI-420: L1 one-shot fallback. Runs a single completeSimple call with the same prompt
   * (without tool instructions) and extracts JSON from the response. This is the safety net
   * when all L2 attempts fail — it ensures the dreamer still produces output.
   * PRI-966 G2 P2: the per-request output budget applies here too (contract:
   * no request path may bypass StartRunInput.maxTokens).
   */
  private async runL1Fallback(
    messageContent: string,
    apiKey: string,
    options: { systemPrompt?: string; maxTokens?: number; timeoutMs?: number } = {},
  ): Promise<unknown> {
    const { systemPrompt, maxTokens } = options;
    const model = resolveL2Model(this.config.provider, this.config.model, this.config.baseUrl,
      maxTokens !== undefined ? { maxTokens } : undefined);
    const userMessage = { role: 'user' as const, content: messageContent, timestamp: Date.now() };
    const context: Context = {
      messages: [userMessage],
      ...(systemPrompt ? { systemPrompt } : {}),
    };
    const response = await completeSimple(model, context, {
      apiKey,
      ...(this.config.maxRetries !== undefined ? { maxRetries: this.config.maxRetries } : {}),
      ...(this.config.reasoning ? { reasoning: this.config.reasoning } : {}),
      signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      // v0.3 §6.2: the research fetch override (if any) governs the L1
      // fallback too — no L2 outbound path may bypass the send gate.
      fetch: this.config.fetch ?? getPiAiFetchForApi(model.api),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    });
    // Extract the text content from the response and parse JSON.
    let text: string | null = null;
    if (typeof response.content === 'string') {
      text = response.content;
    } else if (Array.isArray(response.content)) {
      const textPart = (response.content as unknown[]).find(
        (c): c is { type: 'text'; text: string } =>
          typeof c === 'object' && c !== null && Object.hasOwn(c, 'type') && Reflect.get(c, 'type') === 'text',
      );
      text = textPart?.text ?? null;
    }
    if (!text) {
      throw new Error('L1 fallback response had no text content');
    }
    const extracted = extractJsonObject(text);
    if (!extracted) {
      throw new Error('L1 fallback response had no parseable JSON');
    }
    return extracted;
  }

  async pollRun(runId: string): Promise<RunStatus> {
    const state = this.runs.get(runId);
    if (!state) {
      return { runId, status: 'failed', reason: 'unknown runId' };
    }
    // L2RunState.status values ('succeeded'|'failed'|'timed_out') are already valid RunExecutionStatus.
    return {
      runId,
      status: state.status,
      startedAt: state.startedAt,
      endedAt: state.endedAt,
      reason: state.reason,
    };
  }

  async cancelRun(runId: string): Promise<void> {
    const controller = this.abortControllers.get(runId);
    if (controller) {
      controller.abort('cancelled');
    }
  }

  async fetchOutput(runId: string): Promise<StructuredRunOutput | null> {
    const state = this.runs.get(runId);
    return state?.output ?? null;
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this -- required by PDRuntimeAdapter interface
  async fetchArtifacts(_runId: string): Promise<RuntimeArtifactRef[]> {
    // L2 produces no separate runtime artifacts; output is in fetchOutput.
    return [];
  }

  /**
   * Bound the runs Map to MAX_RETAINED_RUNS to prevent unbounded memory growth in
   * long-running services (the auto-consumer wakes every 120s). Evicts the oldest
   * entries by insertion order (Map preserves it). Called at the start of each run.
   */
  private evictOldRuns(): void {
    if (this.runs.size <= MAX_RETAINED_RUNS) return;
    const excess = this.runs.size - MAX_RETAINED_RUNS;
    let evicted = 0;
    for (const runId of this.runs.keys()) {
      if (evicted >= excess) break;
      this.runs.delete(runId);
      evicted++;
    }
  }

  private emitComplete(opts: {
    taskId: string;
    runId: string;
    turnCount: number;
    toolsInvoked: Record<string, number>;
    toolDurationsMs?: Record<string, number>;
    usedFallback: boolean;
    timedOut: boolean;
    retryCount: number;
  }): void {
    this.eventEmitter.emitTelemetry({
      eventType: 'dreamer_l2_complete',
      traceId: opts.taskId,
      timestamp: new Date().toISOString(),
      sessionId: 'l2-adapter',
      agentId: 'dreamer-l2',
      payload: {
        runId: opts.runId,
        turnCount: opts.turnCount,
        toolsInvoked: opts.toolsInvoked,
        ...(opts.toolDurationsMs && Object.keys(opts.toolDurationsMs).length > 0 ? { toolDurationsMs: opts.toolDurationsMs } : {}),
        usedFallback: opts.usedFallback,
        timedOut: opts.timedOut,
        retryCount: opts.retryCount,
        outputPreview: safeStringifyPreview(this.runs.get(opts.runId)?.output?.payload, 300),
      },
    });
  }
}

