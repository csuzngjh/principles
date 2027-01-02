/**
 * PiAiRuntimeAdapter — PDRuntimeAdapter implementation for direct LLM completion.
 *
 * Uses @earendil-works/pi-ai (compat facade) to call LLM providers directly, bypassing the OpenClaw CLI.
 * Solves the m8-03 UAT blocker where the main agent takes >300s.
 *
 * One-shot run: startRun() calls pi-ai complete(), blocks until LLM responds,
 * stores output in memory. pollRun()/fetchOutput() operate on stored state.
 *
 * Error mapping:
 *   AbortError (signal.timeout) → timeout
 *   JSON extraction failure → output_invalid
 *   DiagnosticianOutputV2Schema validation failure → output_invalid
 *   Missing apiKeyEnv → runtime_unavailable
 *   Retries exhausted → execution_failed
 */
// PRI-621 PR2: migrated @mariozechner/pi-ai 0.73.1 → @earendil-works/pi-ai 0.84.2.
// Values come from the /compat facade (getModel is the builtin-catalog read;
// completeSimple unchanged); types come from the root — the root `types.ts`
// remains the unified Model/Context/Message contract in 0.84.
import { createHash } from 'node:crypto';
import { getModel, completeSimple } from '@earendil-works/pi-ai/compat';
import { builtinPiAiProviderIds } from './pi-ai-catalog.js';
import { resolveProviderApiKey } from '../config/pd-credentials.js';
import type { PiAiOutputPathStrategy } from '../config/pd-config-types.js';
import { getPiAiFetchForApi, supportsCustomFetchTransport } from './pi-ai-http-transport.js';
import type { Context, UserMessage, AssistantMessage, Model, SimpleStreamOptions, ToolCall, FetchFunction } from '@earendil-works/pi-ai';
import { Value } from '@sinclair/typebox/value';
import type { TSchema } from '@sinclair/typebox';
import { PDRuntimeError } from '../error-categories.js';
import { profileAvailabilityFailure, providerContentFiltered, providerQuotaRefusal, runConfiguredProfileFailover, transportAvailability, type RuntimeFallbackProfile, type ProfileFailoverEvent } from './profile-failover.js';
import { extractJsonObject, extractJsonObjectForSchema, extractJsonObjects, selectBestJsonObject } from './json-extractor.js';
import { resolveOutputSchema } from './output-schema-registry.js';
import type { StoreEventEmitter } from '../store/event-emitter.js';
import { storeEmitter } from '../store/event-emitter.js';
import { attemptStructuredOutputRepair, DEFAULT_REPAIR_CONFIG, deriveSchemaSummary, type RepairLLMResponse } from './structured-output-repair.js';
import { typeboxToOpenAIJsonSchema, sanitizeSchemaName } from './schema-json-converter.js';
import type { OutputEvidencePack, OutputValidationErrorEntry } from './output-repair-contract.js';
import { formatValidationErrorEntry, explainUnionValidationFailure, safeStringifyPreview, stripLineageFields } from './output-repair-contract.js';
import { buildSchemaToolDefinition } from './tools/diagnostician-tool.js';
import { DefaultSchemaPromptAdapter } from './schema-prompt-adapter.js';
import { mergeSystemPromptLayers } from '../system-prompt-merge.js';
// S4: pi-ai's own overflow-pattern authority + one shared budget derivation.
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow';
import { estimateRequestTokens, resolveContextBudget } from './context-budget.js';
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
  RuntimeModelInfo,
} from '../runtime-protocol.js';

/** Output path strategy for structured output (PRI-271 B3). */
export type OutputPathStrategy = PiAiOutputPathStrategy;

/**
 * PRI-1011: ceiling pi-ai applies itself when no explicit max_tokens is sent
 * (`options.maxTokens ?? min(model.maxTokens, 32000)`). A downshift must start
 * from this number when the profile leaves the budget to native defaulting,
 * otherwise the next attempt would send `undefined` again — the exact value the
 * provider just rejected.
 */
const PI_AI_NATIVE_MAX_TOKENS_CAP = 32_000;

/**
 * PRI-1011: floor for the downshift ladder. Below this a structured answer is
 * routinely cut off (finish_reason=length), so continuing to halve would trade
 * a provider rejection for a truncation instead of recovering.
 */
const MIN_MAX_TOKENS_BUDGET = 4_096;

/**
 * PRI-1011: provider signatures that mean "the output budget you asked for is
 * above what this deployment allows right now" — a *parameter* rejection, not a
 * transport failure. Deliberately narrow: rate limits, timeouts and generic 4xx
 * must keep their existing classification and must not trigger a downshift.
 */
const MAX_TOKENS_REJECTED_PATTERN =
  /max[_ ]?tokens\b[^\n]{0,120}exceed|[Ee]xceeds the maximum output tokens/;

/**
 * S1: abort reason set by cancelRun(). Node surfaces it through
 * `AbortSignal.reason`, which lets every classification site tell a caller
 * cancellation apart from the run's own time budget expiring — both leave
 * `signal.aborted === true`, so `aborted` alone cannot distinguish them.
 */
const CANCEL_ABORT_REASON = 'pd_cancelled_by_caller';

/**
 * S1: upper bound for one repair call. The repair call now inherits the run's
 * remaining budget (see repairLLMCall) instead of always getting this much.
 */
const REPAIR_TIMEOUT_MS_CEILING = 60_000;

/**
 * S1: a repair call is pointless when less than this remains in the run's
 * budget — the attempt would be aborted mid-flight. Skipping it keeps the
 * already-obtained schema error instead of turning it into a timeout.
 */
const MIN_REPAIR_BUDGET_MS = 1_000;

/**
 * S6: one request budget per logical run. A run may attempt at most this many
 * provider requests in total, across the three output paths, the PRI-1011
 * downshift retries and the schema repair loop. pi-ai's own transport retries
 * (S2) happen inside a single PD request and are deliberately not counted —
 * they are not requests PD decided to send.
 *
 * The budget lives in startRun's local scope: no adapter config key, no new
 * public interface. Reverting the change restores the previous unbounded
 * worst case.
 */
const RUN_REQUEST_BUDGET = 3;

/**
 * D-01 (PD-NATIVE-STRICT-PRINCIPLE-CLOSURE-001): one request reserved for the
 * schema repair loop, *outside* the output-path budget.
 *
 * S6 capped the whole run at three requests because the previous worst case was
 * six (three output paths + three repairs). The cap had an unintended side
 * effect: when all three output paths were used — which is exactly what happens
 * when the model gets a shape wrong consistently — the repair loop received
 * `requestsLeft === 0` and never ran. The field-level repair prompt (which
 * carries `/field/path` + expected + actual previews) was therefore
 * unreachable, and the failure record said `repair_exhausted` even though
 * repair was skipped.
 *
 * This reserve is a separate counter, not a bigger shared budget: the
 * output-path ladder (including the PRI-1011 downshift) keeps its S6 ceiling,
 * and at most one extra provider request can be spent on repair, so the worst
 * case is bounded at 4 instead of 6.
 */
const REPAIR_REQUEST_RESERVE = 1;

/** S6: mutable counter shared by every request a single run sends. */
interface RunRequestBudget {
  requestsLeft: number;
}

/** S6: claim one request from the run budget, or report exhaustion. */
function consumeRunRequest(budget: RunRequestBudget): boolean {
  if (budget.requestsLeft <= 0) return false;
  budget.requestsLeft -= 1;
  return true;
}

/**
 * S2: cap on the wait pi-ai may take between its own transport retries.
 * pi-ai defaults to 60s per wait; 30s keeps the worst-case wait no worse than
 * PD's previous capped backoff. A provider that asks for longer fails fast
 * with its original message instead of parking the run.
 */
const PI_AI_MAX_RETRY_DELAY_MS = 30_000;

/** PRI-966 G2 P1-03: bounded usage summary from an AssistantMessage. Fields
 * stay null when the provider did not surface a count — never guessed. An
 * all-zero usage object is pi-ai's "provider surfaced nothing" placeholder
 * (stream outputs initialize usage at 0 and only overwrite it when the
 * provider sends usage), so {0,0} is reported as null: understating beats
 * fabricating. */
function usageSummaryOf(usage: AssistantMessage['usage'] | undefined): { inputTokens: number | null; outputTokens: number | null; source: string } | null {
  if (usage === undefined || usage === null || typeof usage !== 'object') return null;
  const input = typeof usage.input === 'number' && Number.isFinite(usage.input) ? usage.input : null;
  const output = typeof usage.output === 'number' && Number.isFinite(usage.output) ? usage.output : null;
  if ((input === null || input === 0) && (output === null || output === 0)) return null;
  return { inputTokens: input, outputTokens: output, source: 'adapter_response_usage' };
}

/**
 * PRI-1011: next budget for a retry after a max_tokens rejection. Halves the
 * budget the provider just rejected (materialising pi-ai's native ceiling when
 * the profile set none) and never goes below MIN_MAX_TOKENS_BUDGET.
 * Returns the `from`/`to` pair, or `undefined` when no smaller budget is
 * available — the ladder reached its floor, or the ceiling is already below it.
 */
function nextMaxTokensBudget(
  current: number | undefined,
  modelMaxTokens: number | undefined,
): { from: number; to: number } | undefined {
  const from = current
    ?? Math.min(modelMaxTokens ?? PI_AI_NATIVE_MAX_TOKENS_CAP, PI_AI_NATIVE_MAX_TOKENS_CAP);
  const to = Math.max(MIN_MAX_TOKENS_BUDGET, Math.floor(from / 2));
  return to < from ? { from, to } : undefined;
}

/** Result of a specific output path attempt (PRI-271 B3). */
type OutputPathLabel = 'tool_call' | 'tool_call_text' | 'json_object_mode' | 'free_form_with_repair';

/**
 * Configuration for PiAiRuntimeAdapter.
 *
 * provider, model, apiKeyEnv — required, resolved from .pd/config.yaml runtimeProfiles.
 * maxRetries, timeoutMs — optional overrides with sensible defaults.
 */
export interface PiAiRuntimeAdapterConfig {
  runtimeProfileId?: string;
  fallbackProfiles?: readonly RuntimeFallbackProfile[];
  onProfileFailover?: (event: ProfileFailoverEvent) => void;
  /** LLM provider name (e.g., 'openrouter', 'anthropic'). Must be a valid KnownProvider. */
  provider: string;
  /** Model ID (e.g., 'anthropic/claude-sonnet-4'). */
  model: string;
  /** Name of the environment variable containing the API key. */
  apiKeyEnv: string;
  /** Maximum retry attempts for transient LLM failures. Default: 2. */
  maxRetries?: number;
  /** Timeout in milliseconds for LLM completion. Default: 300_000 (5 min). */
  timeoutMs?: number;
  /** Custom base URL for OpenAI-compatible providers not in pi-ai's built-in registry. */
  baseUrl?: string;
  /** Optional workspace directory (reserved for future use). */
  workspace?: string;
  /** Optional StoreEventEmitter for telemetry. Falls back to global storeEmitter. */
  eventEmitter?: StoreEventEmitter;
  /** Reasoning/thinking level. Set to false to disable thinking for models that enable it by default. Default: undefined (use model default). */
  reasoning?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | false;
  /**
   * Output path strategy for structured output (PRI-271 B3).
   * - 'tool_call_first': Try tool calling → JSON mode → free-form + repair (default)
   * - 'json_mode_first': Try JSON mode → free-form + repair (skip tool calling)
   * - 'free_form_only': Only use current free-form + repair path
   */
  outputPathStrategy?: OutputPathStrategy;
  /** Maximum repair attempts for structured output repair loop (PRI-271 A1). Default: 3. */
  maxRepairAttempts?: number;
  /** For pipelines that manage their own retries, cap the adapter at a single wire request. */
  singleRequest?: boolean;
  /**
   * Explicit profile-level completion budget override (PRI-621).
   * When unset, the budget is delegated to pi-ai's native defaulting
   * (`min(model.maxTokens, 32000)` + thinking-budget management) instead of
   * a PD-side heuristic cap.
   */
  maxTokens?: number;
  /**
   * Optional profile-level system prompt (append layer, PRI-633).
   * Appended AFTER the run's base-layer systemPrompt (from
   * `StartRunInput.systemPrompt`, produced by the run's prompt builder) and
   * sent via pi-ai Context.systemPrompt — enabling Anthropic system-prompt
   * caching and OpenAI developer-role priority. When neither layer is present,
   * behavior is unchanged (no systemPrompt field in Context). Semantics per
   * DPB-07 as revised by PRI-633: the profile remains the owner of this
   * append-only configuration surface.
   */
  systemPrompt?: string;
  /**
   * Optional outbound HTTP fetch override applied at EVERY completeSimple
   * boundary (PRI-966 G2 P1-01): callers that must enforce a request budget at
   * the actual HTTP wire (e.g. the Learning Lab's fail-closed budget ledger)
   * wrap the base fetch and pass it here — the override runs BEFORE each send,
   * so an exhausted budget refuses the request before it leaves the process.
   * Default (absent): getPiAiFetchForApi(model.api) — identical legacy
   * transport behavior.
   */
  fetch?: FetchFunction;
  /** Optional metadata-only observer; observes actual fetch boundary calls,
   * including SDK retries. A provider with no custom fetch seam is unknown,
   * never incorrectly counted as zero. Does not alter configured failover. */
  onTransportAttempt?: (event: 'attempt' | 'unobservable') => void;
}

/**
 * Resolve a pi-ai Model from dynamic config values.
 *
 * Catalog-first resolution (PRI-621):
 * 1. Built-in provider (no baseUrl) — getModel(), fail loud when the model id
 *    is unknown to the catalog (getModel returns undefined; downstream
 *    resolveApiProvider would TypeError on an undefined Model).
 * 2. Custom provider with baseUrl — look the model id up across ALL built-in
 *    provider catalogs. A hit means the endpoint serves a catalog-known model
 *    (e.g. Bai relaying deepseek-v4-flash), so reuse the catalog metadata
 *    (reasoning, contextWindow, maxTokens, compat, thinkingFormat) and only
 *    override provider (keep the configured name for auth/telemetry) and
 *    baseUrl. This prevents hardcoded fallback metadata from silently
 *    misclassifying reasoning models.
 * 3. Unknown model id anywhere — conservative hardcoded fallback (unchanged).
 */
export function resolveModel(provider: string, modelId: string, baseUrl?: string) {
  const knownProviders = builtinPiAiProviderIds();
  if (knownProviders.includes(provider) && !baseUrl) {
    // Built-in provider — use getModel()
    // @ts-expect-error — getModel requires literal provider/model ID types; runtime strings from config are acceptable
    const builtin = getModel(provider, modelId);
    if (!builtin) {
      throw new PDRuntimeError(
        'runtime_unavailable',
        `Model '${modelId}' is not in the pi-ai catalog for provider '${provider}'. ` +
        `Check the model id, or configure a baseUrl to use a custom OpenAI-compatible endpoint.`,
      );
    }
    return builtin;
  }

  // Custom provider — baseUrl is required
  if (!baseUrl) {
    throw new PDRuntimeError(
      'runtime_unavailable',
      `Provider '${provider}' is not a built-in pi-ai provider and requires a custom baseUrl. ` +
      `Pass --baseUrl <url> or add 'baseUrl' to your runtime profile in .pd/config.yaml.`,
    );
  }

  // Catalog-first: a custom endpoint relaying a catalog-known model keeps the
  // catalog's metadata (reasoning/maxTokens/compat) with only the transport
  // (provider name + baseUrl) overridden. getModel is a Map lookup per
  // provider, so scanning the registry is cheap. Guard: only openai-completions
  // catalog entries are adopted — a custom baseUrl is assumed OpenAI-compatible,
  // and reusing e.g. an anthropic-messages entry against it would send the
  // wrong protocol.
  for (const catalogProvider of knownProviders) {
    // @ts-expect-error — runtime strings from config are acceptable against the literal-typed signature
    const catalogModel = getModel(catalogProvider, modelId);
    if (catalogModel && catalogModel.api === 'openai-completions') {
      return { ...catalogModel, provider, baseUrl };
    }
  }

  // Unknown model id — construct a conservative Model object directly
  // Default to openai-completions API for custom OpenAI-compatible endpoints
  const model: Model<'openai-completions'> = {
    id: modelId,
    name: modelId,
    api: 'openai-completions',
    provider,
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 32000,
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
  return model;
}

/**
 * Required top-level keys of a registry TypeBox object schema, for
 * schema-aware JSON candidate selection (PRI-621 RC3). Registry schemas are
 * internal trusted definitions (not untrusted runtime data), so a plain
 * structural read is sufficient — no schema validation needed here.
 */
function schemaRequiredKeys(schema: TSchema | undefined): readonly string[] | undefined {
  if (!schema || typeof schema !== 'object' || !Object.hasOwn(schema, 'required')) return undefined;
  const { required } = schema as { required?: unknown };
  if (!Array.isArray(required)) return undefined;
  const keys = required.filter((k): k is string => typeof k === 'string');
  return keys.length > 0 ? keys : undefined;
}

/**
 * Detection for abort/timeout errors from provider SDKs.
 *
 * Checks:
 *   1. AbortSignal already aborted
 *   2. DOMException AbortError (native fetch/Node abort)
 *   3. Error objects with name === 'AbortError' (some SDKs)
 *   4. Non-PDRuntimeError Error with "timeout" or "abort" in message
 *      (provider SDKs that throw plain Error on timeout)
 *
 * Excludes PDRuntimeError to avoid false positives from our own wrapped
 * error messages that may contain "timed out".
 */
function isObjectWithKey<K extends string>(obj: unknown, key: K): obj is Record<K, unknown> {
  return typeof obj === 'object' && obj !== null && Object.hasOwn(obj, key);
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (isObjectWithKey(err, 'name')) {
    const rawName = err.name;
    if (typeof rawName === 'string' && rawName === 'AbortError') {
      return true;
    }
  }
  if (err instanceof Error && !(err instanceof PDRuntimeError) && (/abort/i.test(err.message) || /timeout/i.test(err.message))) return true;
  return false;
}

/**
 * S1: true only when the run was aborted by an explicit caller cancel, never
 * when the run's own time budget expired. Both leave `signal.aborted === true`,
 * so the abort reason is the only reliable discriminator.
 */
function isCancelledSignal(signal?: AbortSignal): boolean {
  return signal?.aborted === true && signal.reason === CANCEL_ABORT_REASON;
}

interface ProviderStatusClassification {
  category: 'input_invalid' | 'rate_limit' | 'timeout' | 'execution_failed';
  /** Machine-readable sub-class recorded in error details. */
  label: 'provider_auth' | 'provider_request' | 'provider_quota' | 'provider_rate_limit' | 'provider_timeout' | 'provider_upstream';
}

/**
 * S3: recover the HTTP status from pi-ai's composed provider error message.
 *
 * pi-ai stops carrying the structured status once a failure becomes
 * `AssistantMessage{stopReason:'error'}`, but `formatProviderError` builds the
 * message as `<status>: <body>` (or `<prefix> (<status>): <body>`), so the
 * status is still available without wrapping `fetch` and without inventing a
 * second HTTP observation channel.
 */
export function extractProviderHttpStatus(rawMessage: string): number | undefined {
  const leading = /^\s*(\d{3})(?:\s|:|$)/.exec(rawMessage);
  // Only `<prefix> (<status>): <body>` carries a status in parentheses; an
  // arbitrary `(123)` in a message with no such shape is free-form text, not a
  // provider status (rc-2: do not present a guess as authoritative evidence).
  const parenthesized = /^[^:]*?\((\d{3})\)\s*:/.exec(rawMessage);
  const status = Number(leading?.[1] ?? parenthesized?.[1]);
  if (!Number.isInteger(status) || status < 100 || status > 599) return undefined;
  return status;
}

/**
 * S3: status-code-first classification. Returns `undefined` for codes PD has no
 * specific meaning for (404, 409, …) so the caller keeps the text fallback and
 * can mark the evidence `status_unknown`/`text_fallback` instead of guessing.
 */
function observedHttpStatus(rawMessage: string, sdkError?: unknown): number | undefined {
  const status = isObjectWithKey(sdkError, 'status') ? sdkError.status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status : extractProviderHttpStatus(rawMessage);
}

function classifyProviderFailure(rawMessage: string, sdkError?: unknown): ProviderStatusClassification | undefined {
  const status = observedHttpStatus(rawMessage, sdkError);
  // An explicit billing/account refusal cannot recover during the task's backoff.
  // A bare "quota exceeded" may mean a per-minute limit: do not guess.
  if (status === undefined || status === 429) {
    const code = isObjectWithKey(sdkError, 'code') && typeof sdkError.code === 'string' ? sdkError.code : '';
    if (providerQuotaRefusal(rawMessage + ' ' + code)) {
      return { category: 'input_invalid', label: 'provider_quota' };
    }
  }
  if (status === 401 || status === 403) return { category: 'input_invalid', label: 'provider_auth' };
  if (status === 400 || status === 422) return { category: 'input_invalid', label: 'provider_request' };
  if (status === 408) return { category: 'timeout', label: 'provider_timeout' };
  if (status === 429) return { category: 'rate_limit', label: 'provider_rate_limit' };
  if (status !== undefined && status >= 500 && status <= 599) return { category: 'execution_failed', label: 'provider_upstream' };
  return undefined;
}

/** S3: evidence attached to every provider failure so the classification is auditable. */
function providerStatusEvidence(rawMessage: string, sdkError?: unknown): Record<string, unknown> {
  const httpStatus = observedHttpStatus(rawMessage, sdkError);
  const classification = classifyProviderFailure(rawMessage, sdkError);
  if (httpStatus === undefined) {
    return { errorClassificationSource: 'text_fallback', statusUnknown: true, ...(classification ? { providerErrorClass: classification.label } : {}) };
  }
  return {
    httpStatus,
    errorClassificationSource: classification?.label === 'provider_quota' ? 'provider_evidence' : classification ? 'status_code' : 'text_fallback',
    ...(classification ? { providerErrorClass: classification.label } : {}),
  };
}


interface TimeoutClassificationResult {
  category: 'timeout' | 'execution_failed';
  classification: 'provider_transient_timeout' | 'client_timeout_budget_exhausted' | 'timeout_unclassified' | 'not_applicable';
}

function classifyFailure(
  err: unknown,
  signal?: AbortSignal,
): TimeoutClassificationResult {
  if (signal?.aborted) {
    return {
      category: 'timeout',
      classification: 'client_timeout_budget_exhausted',
    };
  }

  let errorMsg = '';
  let name = '';
  if (err instanceof Error) {
    const { message, name: errName } = err;
    errorMsg = message;
    name = errName;
  } else if (typeof err === 'object' && err !== null) {
    if (isObjectWithKey(err, 'message')) {
      const rawMessage = err.message;
      if (typeof rawMessage === 'string') {
        errorMsg = rawMessage;
      }
    }
    if (isObjectWithKey(err, 'name')) {
      const rawName = err.name;
      if (typeof rawName === 'string') {
        name = rawName;
      }
    }
  } else {
    errorMsg = String(err);
  }

  const isAbort = name === 'AbortError' || (err instanceof DOMException && err.name === 'AbortError');
  const hasTimeoutKeywords = /timeout|timed\s*out/i.test(errorMsg) || /abort/i.test(errorMsg);

  if (isAbort || hasTimeoutKeywords) {
    return {
      category: 'timeout',
      classification: 'provider_transient_timeout',
    };
  }

  return {
    category: 'execution_failed',
    classification: 'not_applicable',
  };
}

// Produced only by local extraction on a resolved, normally terminated reply.
// "Model response observed" is weaker: it may mean partial text on an error.
class TerminalResponseOutputError extends PDRuntimeError {}

function rejectedResponseOutput(stopReason: string | undefined, message: string, details?: Record<string, unknown>): PDRuntimeError {
  const ErrorType = stopReason === 'stop' || stopReason === 'length' ? TerminalResponseOutputError : PDRuntimeError;
  return new ErrorType('output_invalid', message, details);
}

/**
 * Extract text content from an AssistantMessage, or throw PDRuntimeError.
 *
 * pi-ai complete() may RESOLVE (not reject) with stopReason:'error' when
 * the provider returns an error response (e.g., 401, rate limit).
 * This helper normalizes those resolved-error responses into PDRuntimeError
 * so downstream code never sees a "successful" response that is actually broken.
 *
 * Error classification:
 *   recovered HTTP status                          → S3 status-code mapping
 *   stopReason:'aborted'                           → timeout
 *   stopReason:'error' + timeout/abort in message  → timeout
 *   stopReason:'error' + other                     → execution_failed
 *   stopReason:'length' + no extractable content   → output_invalid (truncated)
 *   no text or thinking content block              → output_invalid
 *
 * Reasoning-model fallback (BUG-007a):
 *   When all content blocks have empty text (common with reasoning models that
 *   spend the entire token budget on thinking), extract JSON from ThinkingContent
 *   blocks. The thinking text is treated as untrusted (EP-01) and must go through
 *   the same extractJsonObject → schema validation path as normal text.
 */
function extractAssistantTextOrThrow(
  response: { content: { type: string; text?: string; thinking?: string }[]; stopReason?: string; errorMessage?: string; usage?: { output?: number } },
  signal?: AbortSignal,
): string {
  // Handle resolved-error responses from pi-ai
  if (response.stopReason === 'error' || response.stopReason === 'aborted') {
    const rawMessage = response.errorMessage ?? 'unknown provider error';
    // Truncate to 300 chars to avoid leaking huge payloads into logs/telemetry
    const boundedMessage = rawMessage.length > 300 ? rawMessage.substring(0, 300) + '...' : rawMessage;

    // S3: status code first; text heuristics only when no status is recoverable.
    const statusClassification = classifyProviderFailure(rawMessage);
    const isTimeout = statusClassification
      ? statusClassification.category === 'timeout'
      : response.stopReason === 'aborted'
        || signal?.aborted
        || /timeout|timed\s*out/i.test(rawMessage)
        || /abort/i.test(rawMessage);
    const category = statusClassification && statusClassification.category !== 'timeout'
      ? statusClassification.category
      : isTimeout
        ? 'timeout'
        : 'execution_failed';

    throw new PDRuntimeError(
      category,
      isTimeout
        ? `LLM request timed out: ${boundedMessage}`
        : `LLM execution failed: ${boundedMessage}`,
      {
        ...(isTimeout ? { timeoutClassification: 'provider_transient_timeout' } : {}),
        ...providerStatusEvidence(rawMessage),
      },
    );
  }

  // Find text content (may be mixed with thinking content from reasoning-enabled models)
  const textContent = response.content.find(c => c.type === 'text' && c.text && c.text.trim().length > 0);
  if (textContent && textContent.type === 'text' && textContent.text) {
    return textContent.text;
  }

  // BUG-007a: Reasoning-model fallback — extract from ThinkingContent blocks
  // When reasoning models spend all token budget on thinking, content is empty
  // but thinking (reasoning_content) may contain the structured output.
  // EP-01: thinking field is untrusted LLM output — validate type before use.
  const thinkingBlock = response.content.find(c => c.type === 'thinking' && typeof c.thinking === 'string' && c.thinking.trim().length > 0);
  if (thinkingBlock && thinkingBlock.type === 'thinking' && typeof thinkingBlock.thinking === 'string' && thinkingBlock.thinking.trim().length > 0) {
    return thinkingBlock.thinking;
  }

  // BUG-007b: finish_reason=length with no extractable content → fail-loud (EP-03)
  if (response.stopReason === 'length') {
    throw rejectedResponseOutput(
      response.stopReason,
      'LLM response truncated (finish_reason=length); no extractable content',
      {
        // PRI-707: same truncation evidence shape as the extraction-failure
        // path, so diagnosticJson.output_failure_details is uniform.
        truncated: true,
        stopReason: response.stopReason,
        outputTokens: typeof response.usage?.output === 'number' && Number.isFinite(response.usage.output)
          ? response.usage.output
          : undefined,
        nextAction: 'reduce input size or increase maxTokens in .pd/config.yaml',
      },
    );
  }

  throw rejectedResponseOutput(
    response.stopReason,
    `No text or reasoning content in LLM response. Content types: ${response.content.map(c => c.type).join(', ')}`,
    { nextAction: 'check if the model supports structured output or increase maxTokens' },
  );
}

/** Internal run state for one-shot pattern. */
interface RunState {
  runId: string;
  startedAt: string;
  endedAt: string;
  status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  reason?: string;
  output?: StructuredRunOutput;
}

export class PiAiRuntimeAdapter implements PDRuntimeAdapter {
  /** Proof about the final reply only, not any earlier transport attempt. */
  static rejectedTerminalResponse(error: unknown): boolean {
    return error instanceof TerminalResponseOutputError;
  }

  private readonly config: PiAiRuntimeAdapterConfig;
  private readonly runs = new Map<string, RunState>();
  /**
   * S1: one controller per in-flight run. cancelRun() aborts it; startRun()
   * clears it in `finally` so a finished run can never be aborted afterwards.
   */
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly eventEmitter: StoreEventEmitter;
  private readonly runtimeKind: RuntimeKind = 'pi-ai';
  private readonly defaultCapabilities: RuntimeCapabilities = {
    supportsStructuredJsonOutput: true,
    supportsToolUse: false,
    supportsWorkingDirectory: false,
    supportsModelSelection: true,
    supportsLongRunningSessions: false,
    supportsCancellation: true,
    supportsArtifactWriteBack: false,
    supportsConcurrentRuns: false,
    supportsStreaming: false,
  };

  // A failover attempt is a private single-invocation adapter.
  private modelResponseObserved = false;
  private requestDispatched = false;
  private fetchForApi(api: string | undefined): FetchFunction {
    const transport = this.config.fetch ?? getPiAiFetchForApi(api);
    const observe = this.config.onTransportAttempt;
    if (!observe) return transport;
    const emit = (event: 'attempt' | 'unobservable') => {
      try { observe(event); } catch { /* diagnostics never alter the request */ }
    };
    if (!supportsCustomFetchTransport(api)) {
      emit('unobservable');
      return transport;
    }
    return (input, init) => {
      emit('attempt');
      return transport(input, init);
    };
  }

  constructor(config: PiAiRuntimeAdapterConfig, private readonly profileFailoverAttempt = false) {
    this.config = config.singleRequest ? { ...config, maxRetries: 0, maxRepairAttempts: 0, outputPathStrategy:'free_form_only' } : config;
    this.eventEmitter = config.eventEmitter ?? storeEmitter;
  }

  kind(): RuntimeKind {
    return this.runtimeKind;
  }

  /**
   * SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §6.1: expose the model
   * window this adapter will actually use, from the SAME catalog lookup as
   * `startRun`. When the catalog cannot resolve the model, no window is
   * reported (callers record `contextWindowSource: 'unknown'`) instead of
   * inventing a limit.
   */
  getModelInfo(): RuntimeModelInfo {
    const base = { provider: this.config.provider, model: this.config.model };
    try {
      const model = resolveModel(this.config.provider, this.config.model, this.config.baseUrl);
      return {
        ...base,
        contextWindowTokens: typeof model?.contextWindow === 'number' ? model.contextWindow : undefined,
        maxOutputTokens: this.config.maxTokens ?? (typeof model?.maxTokens === 'number' ? model.maxTokens : undefined),
      };
    } catch {
      return base;
    }
  }

  /**
   * Resolve the effective max_tokens budget for LLM calls.
   *
   * PRI-621: pass through ONLY the explicit profile config. When unset, the
   * budget is left to pi-ai's native defaulting — `options.maxTokens ??
   * min(model.maxTokens, 32000)` with thinking-budget management that keeps
   * answer tokens available when chain-of-thought shares the ceiling. The old
   * heuristic (forced 4096, or 16K when `/deepseek/i` matched the PROVIDER
   * name) misfired on relays (provider "Bai" serving deepseek-v4-flash got
   * the 4096 cap that BUG-007a was written to prevent) and bypassed pi-ai's
   * catalog metadata entirely. Catalog-first resolveModel() now supplies the
   * correct per-model ceiling, so the heuristic is retired.
   */
  private resolveMaxTokens(): number | undefined {
    return this.config.maxTokens;
  }

  /**
   * Effective per-run output budget: StartRunInput.maxTokens (PRI-966 G2 lab
   * actor / I0) when the caller supplies one, else exactly the pre-existing
   * resolveMaxTokens() behavior (profile value or pi-ai native defaulting —
   * byte-identical legacy behavior for callers that do not pass the field).
   *
   * A present per-request budget is a HARD cap for this run's requests, but it
   * can never RAISE the budget above an existing authority: effective =
   * min(per-request, profile config.maxTokens, model ceiling). Bogus
   * non-positive profile values are ignored as ceilings (they were never
   * honored budgets); the per-request value itself must be a positive finite
   * integer — anything else fails loud (input_invalid) BEFORE any request is
   * built (rc-3), so a broken budget can never silently disable budgeting.
   */
  private resolveEffectiveMaxTokens(input: StartRunInput, model: ReturnType<typeof resolveModel>): number | undefined {
    const perRequest = input.maxTokens;
    if (perRequest === undefined) {
      return this.resolveMaxTokens();
    }
    if (typeof perRequest !== 'number' || !Number.isFinite(perRequest) || !Number.isInteger(perRequest) || perRequest < 1) {
      throw new PDRuntimeError(
        'input_invalid',
        `StartRunInput.maxTokens must be a positive finite integer, got ${String(perRequest)}`,
        {
          maxTokens: perRequest,
          nextAction: 'Pass a positive integer output-token budget, or omit maxTokens to use the profile default.',
        },
      );
    }
    let effective = perRequest;
    const profile = this.config.maxTokens;
    if (typeof profile === 'number' && Number.isFinite(profile) && profile >= 1 && profile < effective) {
      effective = profile;
    }
    const modelCeiling = model.maxTokens;
    if (typeof modelCeiling === 'number' && Number.isFinite(modelCeiling) && modelCeiling >= 1 && modelCeiling < effective) {
      effective = modelCeiling;
    }
    return effective;
  }

  async getCapabilities(): Promise<RuntimeCapabilities> {
    return this.defaultCapabilities;
  }

  /**
   * Three-stage health probe (per M6 lesson: binary/list-only checks are fake probes).
   *
   * 1. apiKey exists in environment
   * 2. getModel validates without throwing
   * 3. Minimal complete probe with {"ok":true} verification
   */
  async healthCheck(): Promise<RuntimeHealth> {
    const lastCheckedAt = new Date().toISOString();

    // Stage 1: apiKey resolves (env first, then ~/.pd/credentials.yaml)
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

    // Stage 2+3: getModel valid + minimal complete probe
    try {
      const model = resolveModel(this.config.provider, this.config.model, this.config.baseUrl);
      const timeoutMs = this.config.timeoutMs ?? 120_000;
      const signal = AbortSignal.timeout(timeoutMs);
      const probeContext: Context = {
        messages: [{
          role: 'user',
          content: 'Reply with {"ok":true} only.',
          timestamp: Date.now(),
        }],
      };

      const response = await completeSimple(model, probeContext, {
        signal,
        apiKey,
        timeoutMs,
        maxRetries: 0,
        maxTokens: this.resolveMaxTokens(),
        fetch: this.fetchForApi(model.api),
      });

      // extractAssistantTextOrThrow normalizes resolved-error responses
      const text = extractAssistantTextOrThrow(response, signal);
      const parsed = extractJsonObject(text);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !Object.hasOwn(parsed, 'ok') ||
        (parsed as { ok?: unknown }).ok !== true
      ) {
        return {
          healthy: false,
          degraded: true,
          warnings: [`probe returned unexpected result: ${text.substring(0, 200)}`],
          lastCheckedAt,
        };
      }
    } catch (err) {
      // PDRuntimeError from extractAssistantTextOrThrow (timeout/execution_failed)
      // or thrown errors from complete() (AbortError, network, etc.)
      if (err instanceof PDRuntimeError && err.category === 'timeout') {
        return {
          healthy: false,
          degraded: true,
          warnings: [`probe timed out: ${err.message}`],
          lastCheckedAt,
        };
      }
      if (err instanceof PDRuntimeError) {
        return {
          healthy: false,
          degraded: err.category === 'output_invalid',
          warnings: [`probe failed: ${err.message}`],
          lastCheckedAt,
        };
      }
      if (isAbortError(err)) {
        return {
          healthy: false,
          degraded: true,
          warnings: ['probe timed out'],
          lastCheckedAt,
        };
      }
      return {
        healthy: false,
        degraded: false,
        warnings: [`probe failed: ${err instanceof Error ? err.message : String(err)}`],
        lastCheckedAt,
      };
    }

    return { healthy: true, degraded: false, warnings: [], lastCheckedAt };
  }

  /**
   * One-shot run: call LLM via pi-ai complete(), parse and validate output.
   * Blocks until LLM responds (or times out). Run is terminal on return.
   *
   * Timeout priority: input.timeoutMs (from runner) > this.config.timeoutMs (from .pd/config.yaml) > 300_000 (default)
   * The resolved effectiveTimeoutMs is passed through to completeWithRetry and pi-ai complete()
   * so that the provider request timeout always matches the runner's intent.
   */
  async startRun(input: StartRunInput): Promise<RunHandle> {
    const { fallbackProfiles, fetch } = this.config;
    // The research fetch gate is scoped to its explicitly selected transport.
    if (!fallbackProfiles?.length || fetch) return this.startRunSingle(input);
    return runConfiguredProfileFailover({
      input, primary: this.config, backups: fallbackProfiles,
      timeoutMs: input.timeoutMs ?? this.config.timeoutMs ?? 300_000,
      observe: this.config.onProfileFailover,
      invoke: async (backup, timeoutMs) => {
        const target = backup ? {
          ...this.config, ...backup,
          // Explicitly clear transport settings that the backup does not own.
          baseUrl: backup.baseUrl, maxRetries: backup.maxRetries, reasoning: backup.reasoning,
          maxTokens: this.config.maxTokens === undefined ? backup.maxTokens
            : Math.min(this.config.maxTokens, backup.maxTokens ?? this.config.maxTokens),
        } : this.config;
        const child = new PiAiRuntimeAdapter({ ...target, fallbackProfiles: undefined, onProfileFailover: undefined }, true);
        try {
          const handle = await child.startRunSingle({ ...input, timeoutMs });
          const state = child.runs.get(handle.runId);
          if (state) this.runs.set(handle.runId, state);
          return handle;
        } catch (error) {
          if ((child.modelResponseObserved || this.config.singleRequest && child.requestDispatched) && error instanceof PDRuntimeError) {
            const ErrorType = error instanceof TerminalResponseOutputError ? TerminalResponseOutputError : PDRuntimeError;
            throw new ErrorType(error.category, error.message.replace(/^\[[^\]]+\] /, ''), { ...error.details, ...(child.modelResponseObserved ? { modelResponseObserved: true } : {}), ...(this.config.singleRequest && child.requestDispatched ? { singleRequestBudgetExhausted: true } : {}) });
          }
          throw error;
        }
      },
    });
  }

  private observeProfileResponse(response: AssistantMessage, signal?: AbortSignal): void {
    if (!this.profileFailoverAttempt) return;
    if (response.stopReason === 'error' && providerContentFiltered(response.errorMessage ?? '')) {
      this.modelResponseObserved = true;
      throw new PDRuntimeError('output_invalid', 'Provider explicitly content-filtered the response', { providerContentFiltered: true });
    }
    if (response.stopReason !== 'error' && response.stopReason !== 'aborted'
      || response.content?.some(block => block.type === 'toolCall' || block.type === 'text' && !!block.text || block.type === 'thinking' && !!block.thinking)) {
      this.modelResponseObserved = true;
    }
    if (this.modelResponseObserved || response.stopReason !== 'error' && response.stopReason !== 'aborted') return;
    const message = response.errorMessage ?? '';
    const evidence = providerStatusEvidence(message);
    if (evidence.providerErrorClass === 'provider_quota') throw new PDRuntimeError('input_invalid', 'Provider billing or account quota refused the request', evidence);
    if (isCancelledSignal(signal) || isContextOverflow(response, undefined)) return;
    const reason = signal?.aborted || response.stopReason === 'aborted' ? 'timeout' : transportAvailability(message, evidence.httpStatus);
    if (reason) throw new PDRuntimeError(reason === 'timeout' ? 'timeout' : reason === 'rate_limit' ? 'rate_limit' : 'execution_failed',
      'Configured runtime unavailable before a model response', { ...evidence, profileAvailabilityFailure: reason });
  }

  /**
   * SDKs can throw before producing an AssistantMessage. Use the same explicit
   * transport authority as observeProfileResponse before the structured-output
   * ladder treats that failure as a format fallback or serializes the error.
   */
  private throwProfileTransportException(error: unknown, signal?: AbortSignal, statusEvidence?: Record<string, unknown>): void {
    if (!this.profileFailoverAttempt || this.modelResponseObserved || signal?.aborted
      || (this.config.singleRequest && this.requestDispatched) || error instanceof PDRuntimeError) return;
    const message = error instanceof Error ? error.message : String(error);
    const evidence = statusEvidence ?? providerStatusEvidence(message, error);
    if (evidence.providerErrorClass === 'provider_quota') return;
    const reason = transportAvailability(message, evidence.httpStatus);
    if (reason) throw new PDRuntimeError(
      reason === 'timeout' ? 'timeout' : reason === 'rate_limit' ? 'rate_limit' : 'execution_failed',
      'Configured runtime unavailable before a model response', { ...evidence, profileAvailabilityFailure: reason },
    );
  }

  private async startRunSingle(input: StartRunInput): Promise<RunHandle> {
    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();

    // Read API key — env first, then the local credentials file
    const resolvedApiKey = resolveProviderApiKey(this.config.apiKeyEnv);
    const apiKey = resolvedApiKey.value;
    if (!apiKey) {
      const detail = resolvedApiKey.error !== undefined ? ` (${resolvedApiKey.error})` : '';
      throw new PDRuntimeError(
        this.profileFailoverAttempt && resolvedApiKey.error === 'credentials_home_invalid' ? 'input_invalid' : 'runtime_unavailable',
        `API key not found for ${this.config.apiKeyEnv} in env or ~/.pd/credentials.yaml${detail}`,
      );
    }

    // Create run state immediately — failed runs are always trackable
    const runState: RunState = {
      runId,
      startedAt,
      endedAt: startedAt, // will be updated on completion
      status: 'failed', // default until succeeded
    };
    this.runs.set(runId, runState);

    // S6: every provider request this run sends draws from one local budget.
    const requestBudget: RunRequestBudget = { requestsLeft: this.config.singleRequest ? 1 : RUN_REQUEST_BUDGET };
    // D-01: a repair request that the three output paths cannot consume. It is
    // used only after the shared output budget is empty, so the output-path
    // ladder (and the PRI-1011 downshift) keeps its S6 ceiling unchanged.
    const repairRequestReserve: RunRequestBudget = { requestsLeft: REPAIR_REQUEST_RESERVE };

    // AbortSignal.timeout for clean timeout control
    // Priority: input.timeoutMs (runner) > config.timeoutMs (.pd/config.yaml) > 300_000 (default)
    // Boundary defense (incident 2026-12-07): pi-ai forwards this value verbatim
    // into the OpenAI SDK `timeout` option, which throws synchronously unless it
    // is an integer — crashing the call before any network I/O with a message
    // that text-classifies as a provider timeout. Producers are fixed at their
    // own root, but this boundary is the last PD-controlled point before the
    // SDK: a fractional input must never cross it.
    const effectiveTimeoutMs = Math.floor(input.timeoutMs ?? this.config.timeoutMs ?? 300_000);
    const timeoutSource: 'runner_input' | 'adapter_config' | 'default' =
      input.timeoutMs !== undefined ? 'runner_input'
        : this.config.timeoutMs !== undefined ? 'adapter_config'
        : 'default';
    // PRI-633: layered system prompt — base layer from the run's prompt
    // builder (input.systemPrompt: agent role + protocol) + append layer from
    // the profile config (this.config.systemPrompt). When both are absent the
    // Context keeps its pre-PRI-633 shape (no systemPrompt field).
    // Declared outside the try because the run handle returned afterwards
    // reports its digest (PRI-1146 P1-02).
    const systemPrompt = mergeSystemPromptLayers(input.systemPrompt, this.config.systemPrompt);
    const systemPromptDigest = systemPrompt === undefined
      ? undefined
      : createHash('sha256').update(systemPrompt, 'utf8').digest('hex');

    // S1: one AbortController per run, owning BOTH stop paths:
    //   - cancelRun() aborts it with CANCEL_ABORT_REASON;
    //   - the timer below aborts it when the run's time budget expires.
    // A single controller means every request in the run (all three output
    // paths + repair calls) shares one deadline, and a real cancel propagates
    // to the in-flight HTTP request instead of being a documented no-op.
    // Registered immediately before the first await so the cleanup in `finally`
    // always pairs with it.
    const abortController = new AbortController();
    this.abortControllers.set(runId, abortController);
    const { signal } = abortController;
    const runDeadlineAt = Date.now() + effectiveTimeoutMs;
    const budgetTimer = setTimeout(() => {
      if (!signal.aborted) abortController.abort();
    }, effectiveTimeoutMs);

    try {
    const messageContent = typeof input.inputPayload === 'string'
      ? input.inputPayload
      : JSON.stringify(input.inputPayload);
    const userMessage: UserMessage = {
      role: 'user',
      content: messageContent,
      timestamp: Date.now(),
    };
    // PRI-633: layered system prompt — base layer from the run's prompt
    // builder (input.systemPrompt: agent role + protocol) + append layer from
    // the profile config (this.config.systemPrompt). When both are absent the
    // Context keeps its pre-PRI-633 shape (no systemPrompt field).
    const context: Context = {
      messages: [userMessage],
      ...(systemPrompt ? { systemPrompt } : {}),
    };

    // Get model
    const model = resolveModel(this.config.provider, this.config.model, this.config.baseUrl);
    // Per-run output budget: each output path below resolves it through
    // resolveEffectiveMaxTokens(input, model) — validating an explicit
    // per-request budget BEFORE its first request is built, and applying the
    // min(per-request, profile, model-ceiling) hard cap.

    // Emit runtime_invocation_started telemetry
    this.eventEmitter.emitTelemetry({
      eventType: 'runtime_invocation_started',
      traceId: input.taskRef?.taskId ?? runId,
      timestamp: startedAt,
      sessionId: 'pi-ai-adapter',
      agentId: 'pi-ai-adapter',
      payload: {
        runId,
        runtimeKind: 'pi-ai',
        runnerKind: input.agentSpec.agentId,
        provider: this.config.provider,
        model: this.config.model,
        timeoutMs: effectiveTimeoutMs,
        timeoutSource,
        outputSchemaRef: input.outputSchemaRef ?? 'unknown',
      },
    });

      // S4: estimate the assembled request against the model's own context
      // window before spending a request. An oversized request fails loud with a
      // structured overflow reason (and a next action) rather than being sent,
      // rejected by the provider, and reported as a generic failure.
      const contextBudget = resolveContextBudget(
        model.contextWindow,
        this.resolveEffectiveMaxTokens(input, model) ?? 0,
      );
      const estimatedInputTokens = estimateRequestTokens({
        systemPrompt,
        texts: [messageContent],
      });
      if (estimatedInputTokens > contextBudget.budgetTokens) {
        throw new PDRuntimeError(
          'input_invalid',
          `LLM context overflow (pre-flight estimate): ~${estimatedInputTokens} input tokens > ${contextBudget.budgetTokens} budget`,
          {
            contextOverflow: true,
            contextWindowTokens: contextBudget.contextWindowTokens,
            budgetTokens: contextBudget.budgetTokens,
            reserveOutputTokens: contextBudget.reserveOutputTokens,
            estimatedInputTokens,
            nextAction: 'reduce_context',
            finalFailureReason: 'context_overflow',
          },
        );
      }

      // PRI-271 B3: Three-path fallback chain for structured output
      const schemaRef = input.outputSchemaRef;
      const schema = resolveOutputSchema(schemaRef);
      // rc-3-fail-loud-missing: a non-empty outputSchemaRef that cannot be
      // resolved is a bug (typo or unregistered schema). Fail loud instead of
      // silently skipping schema-gated validation paths.
      if (schemaRef && !schema) {
        throw new PDRuntimeError(
          'output_invalid',
          `Unknown outputSchemaRef: ${schemaRef}`,
          {
            parseFailureReason: 'unknown_output_schema_ref',
            outputSchemaRef: schemaRef,
            nextAction: `Register the schema in OUTPUT_SCHEMA_REGISTRY or pass a known ref (e.g. 'diag-rootcause-output')`,
          },
        );
      }
      const strategy = this.config.outputPathStrategy ?? 'tool_call_first';

      let validatedOutput: unknown = undefined;
      let responseUsage: { inputTokens: number | null; outputTokens: number | null; source: string } | null = null;
      const schemaSummary = (schema && schemaRef) ? deriveSchemaSummary(schema) : undefined;
      // PRI-621 RC2: full serialized schema for the repair loop — the summary
      // alone leaves nested enums/constraints invisible to the repair LLM.
      // Serialization is defensive: if it ever fails, the repair loop falls
      // back to the summary instead of losing the repair path entirely.
      let schemaJson: string | undefined;
      if (schema && schemaRef) {
        try {
          schemaJson = JSON.stringify(typeboxToOpenAIJsonSchema(schema));
        } catch {
          schemaJson = undefined;
        }
      }

      // ── Path 1: Tool calling (PRI-271 B2) ──
      if (strategy === 'tool_call_first' && schema && schemaRef) {
        const toolResult = await this.tryToolCallPath({ model, baseContext: context, schemaRef, schema, signal, apiKey, effectiveTimeoutMs, input, runId, requestBudget });
        if (toolResult.success && toolResult.output !== undefined) {
          validatedOutput = toolResult.output;
          responseUsage = toolResult.usage ?? null;
          this.emitOutputPathTelemetry({ runId, input, path: toolResult.outputPath ?? 'tool_call', fallbackReason: null });
        } else {
          this.emitOutputPathTelemetry({ runId, input, path: null, fallbackReason: toolResult.fallbackReason ?? 'provider_no_tool_use' });
        }
      }

      // ── Path 2: JSON mode (PRI-271 B1) ──
      if (!validatedOutput && (strategy === 'tool_call_first' || strategy === 'json_mode_first') && schema && schemaRef) {
        const jsonResult = await this.tryJsonModePath({ model, baseContext: context, schemaRef, schema, signal, apiKey, effectiveTimeoutMs, input, runId, requestBudget });
        if (jsonResult.success && jsonResult.output !== undefined) {
          validatedOutput = jsonResult.output;
          responseUsage = jsonResult.usage ?? null;
          this.emitOutputPathTelemetry({ runId, input, path: 'json_object_mode', fallbackReason: null });
        } else {
          this.emitOutputPathTelemetry({ runId, input, path: null, fallbackReason: jsonResult.fallbackReason ?? 'json_parse_failed' });
        }
      }

      // ── Path 3: Free-form + repair (current behavior, enhanced) ──
      if (!validatedOutput) {
        const response = await this.completeWithRetry(model, context, { signal, apiKey, effectiveTimeoutMs, timeoutSource, input, runId, requestBudget });
        const text = extractAssistantTextOrThrow(response, signal);
        // PRI-707: preserve what the provider actually told us about how the
        // response ended. Before this, finish metadata (stopReason/usage) was
        // read only for the error/aborted/no-text branches and silently
        // dropped whenever any text was extractable — so a token-limit cut
        // was indistinguishable from a true format error ("No valid JSON").
        // Fields are kept undefined when the provider did not supply them
        // (rc-3: no fabrication; rc-9: degradation stays observable).
        responseUsage = usageSummaryOf(response.usage);
        const finishStopReason = typeof response.stopReason === 'string' ? response.stopReason : undefined;
        const finishOutputTokens = typeof response.usage?.output === 'number' && Number.isFinite(response.usage.output)
          ? response.usage.output
          : undefined;
        const truncatedByProvider = finishStopReason === 'length';
        // PRI-621 RC3: schema-aware selection — when the answer contains
        // several complete objects (truncated outer answer + parseable inner
        // fragment), pick the one matching the schema's required keys instead
        // of whichever balanced brace came first.
        const extractionCandidates = extractJsonObjects(text);
        const requiredKeys = schemaRequiredKeys(schema);
        let parsedOutput = selectBestJsonObject(extractionCandidates, requiredKeys);
        const extractionCandidateCount = extractionCandidates.length;
        // Classic truncation signature: the selected object carries NONE of
        // the schema's required top-level keys.
        const truncationSuspected = requiredKeys !== undefined
          && parsedOutput !== null
          && !requiredKeys.some((key) => Object.hasOwn(parsedOutput as Record<string, unknown>, key));

        if (!parsedOutput) {
          this.eventEmitter.emitTelemetry({
            eventType: 'output_extraction_failed',
            traceId: input.taskRef?.taskId ?? runId,
            timestamp: new Date().toISOString(),
            sessionId: 'pi-ai-adapter',
            agentId: 'pi-ai-adapter',
            payload: {
              runId,
              runtimeKind: 'pi-ai',
              provider: this.config.provider,
              model: this.config.model,
              outputSchemaRef: input.outputSchemaRef ?? 'unknown',
              rawOutputPreview: text.slice(0, 500),
              // PRI-707: finish metadata travels with the failure evidence.
              stopReason: finishStopReason,
              outputTokens: finishOutputTokens,
              truncated: truncatedByProvider || undefined,
            },
          });
          if (truncatedByProvider) {
            throw rejectedResponseOutput(
              finishStopReason,
              'LLM response truncated (finish_reason=length); no valid JSON could be extracted',
              {
                truncated: true,
                stopReason: finishStopReason,
                outputTokens: finishOutputTokens,
                rawOutputPreview: text.slice(0, 500),
                nextAction: 'The output hit the token limit, it is not a format error: shorten the expected output (split the task, reduce payload) or increase maxTokens in the runtime profile config.',
              },
            );
          }
          throw rejectedResponseOutput(finishStopReason, 'No valid JSON found in LLM response');
        }

        if (schema && !Value.Check(schema, parsedOutput)) {
          // Schema validation failed — attempt repair with enhanced config (PRI-271 A1/A2/A3)
          const schemaErrors = [...Value.Errors(schema, parsedOutput)]
            .map(e => ({ path: e.path, message: e.message, value: e.value }));

          const validationErrorEntries: OutputValidationErrorEntry[] = schemaErrors
            .slice(0, 10)
            .map(e => formatValidationErrorEntry(
              e.path,
              // P1-3: name the missing per-kind field instead of the opaque
              // "Expected union value" (that text fed the repair prompt).
              explainUnionValidationFailure({ schema, rootValue: parsedOutput, path: e.path, message: e.message }),
              e.value,
            ));

          const rawOutputPreview = safeStringifyPreview(parsedOutput);

          this.eventEmitter.emitTelemetry({
            eventType: 'output_schema_invalid',
            traceId: input.taskRef?.taskId ?? runId,
            timestamp: new Date().toISOString(),
            sessionId: 'pi-ai-adapter',
            agentId: 'pi-ai-adapter',
            payload: {
              runId,
              runtimeKind: 'pi-ai',
              outputSchemaRef: schemaRef ?? 'unknown',
              provider: this.config.provider,
              model: this.config.model,
              rawOutputPreview,
              validationErrors: validationErrorEntries,
            },
          });

          const originalOutput = typeof parsedOutput === 'object'
            ? parsedOutput as Record<string, unknown>
            : undefined;

          // S1: a repair attempt costs another round trip. When the run budget
          // is almost gone it can only be aborted mid-flight, replacing a
          // precise schema error with a vague timeout — so skip it and report
          // the schema error we already have. attemptsUsed=0 in the telemetry
          // below is the observable record of the skip.
          const repairBudgetExhausted = runDeadlineAt - Date.now() < MIN_REPAIR_BUDGET_MS;
          // S6: repair attempts are provider requests too, so they draw from the
          // same run budget. When the three output paths already spent it, the
          // schema error we have is returned instead of starting a repair loop
          // that cannot send anything.
          const configuredRepairAttempts = this.config.maxRepairAttempts ?? DEFAULT_REPAIR_CONFIG.maxRepairAttempts;
          const repairAttemptsAllowed = Math.min(
            configuredRepairAttempts,
            Math.max(0, requestBudget.requestsLeft) + Math.max(0, repairRequestReserve.requestsLeft),
          );
          // S1: time-budget skip is decided before the loop (a repair that
          // cannot finish inside the deadline is not started at all).
          const repairTimeBudgetSkipEvidence = repairBudgetExhausted
            ? { repairSkipped: true, repairSkipReason: 'budget_exhausted' as const, remainingBudgetMs: Math.max(0, runDeadlineAt - Date.now()) }
            : {};

          const repairResult = await attemptStructuredOutputRepair<Record<string, unknown>>(
            parsedOutput,
            schemaErrors,
            {
              llmCaller: (prompt: string) => {
                // S6/PRI-1189: the budget is consumed by repairLLMCall right
                // before the request is sent. Consuming here meant a skipped
                // call (remaining time below the repair threshold) still cost
                // one request that never left the process.
                return this.repairLLMCall(model, prompt, {
                  signal, apiKey, systemPrompt, input, runDeadlineAt,
                  beforeSend: () =>
                    consumeRunRequest(requestBudget) || consumeRunRequest(repairRequestReserve),
                });
              },
              schemaCheck: (value: unknown) => Value.Check(schema, value),
              schemaErrors: (value: unknown) =>
                [...Value.Errors(schema, value)].map(e => ({ path: e.path, message: e.message, value: e.value })),
            },
            {
              schemaRef: schemaRef ?? 'unknown',
              originalOutput,
              schemaSummary,
              schemaJson,
              requiredKeys,
              maxRepairAttempts: repairBudgetExhausted ? 0 : repairAttemptsAllowed,

              // PRI-707: when finish metadata proves the output was cut by the
              // token limit, the repair LLM must know — repairing a truncated
              // fragment like a schema misunderstanding produced blind fixes.
              truncationNotice: truncatedByProvider
                ? `The previous output was cut off by the token limit (finish_reason=length${finishOutputTokens !== undefined ? `, ${finishOutputTokens} output tokens` : ''}). It is incomplete, not misunderstood. Do NOT invent missing content beyond the schema; produce the SHORTEST complete JSON object that satisfies the schema.`
                : undefined,
            },
          );

          // S6: the run budget can run out *during* the repair loop, not only
          // before it. The loop can start at most `repairAttemptsAllowed`
          // attempts, so every configured attempt above that cap had no request
          // left. Report them by count — otherwise a partially truncated repair
          // (configured 3, budget 3, 1 path spent → only 2 repair attempts) looks
          // identical to a loop that simply used everything it was given.
          // A successful repair ended the loop deliberately and skipped nothing.
          const repairAttemptsSkippedByRequestBudget =
            !repairBudgetExhausted && !repairResult.repaired
              ? Math.max(0, configuredRepairAttempts - repairAttemptsAllowed)
              : 0;
          const repairRequestBudgetSkipEvidence = repairAttemptsSkippedByRequestBudget > 0
            ? {
                // `repairSkipped` keeps its S1 meaning: the loop never ran.
                ...(repairAttemptsAllowed === 0 ? { repairSkipped: true } : {}),
                repairSkipReason: 'request_budget_exhausted' as const,
                repairAttemptsConfigured: configuredRepairAttempts,
                repairAttemptsSkippedByRequestBudget,
              }
            : {};
          // PRI-1189: the loop can also stop mid-flight because the remaining
          // time no longer allows a repair request. That is a skip of a
          // request that was never sent, so surface it with the same reason
          // code instead of leaving only "repair_exhausted".
          const repairTimeBudgetMidLoopEvidence = repairResult.stoppedBeforeSend
            ? { repairSkipReason: 'budget_exhausted' as const, repairStoppedBeforeSend: true }
            : {};
          const repairSkipEvidence = {
            ...repairTimeBudgetSkipEvidence,
            ...repairRequestBudgetSkipEvidence,
            ...repairTimeBudgetMidLoopEvidence,
          };

          this.eventEmitter.emitTelemetry({
            eventType: 'output_repair_attempted',
            traceId: input.taskRef?.taskId ?? runId,
            timestamp: new Date().toISOString(),
            sessionId: 'pi-ai-adapter',
            agentId: 'pi-ai-adapter',
            payload: {
              runId,
              runtimeKind: 'pi-ai',
              outputSchemaRef: schemaRef ?? 'unknown',
              repaired: repairResult.repaired,
              attemptsUsed: repairResult.attemptsUsed,
              repairSummary: repairResult.repairSummary,
              repairAttempts: repairResult.repairAttempts,
              outputPath: 'free_form_with_repair',
              // S1/S6: never truncate silently — when repair was skipped
              // because the time budget or the run's request budget was spent,
              // say which one in the event.
              ...repairSkipEvidence,
            },
          });

          // S1: an abort during repair must surface as the real stop reason
          // (caller cancel or budget expiry). The repair loop treats a throwing
          // llmCaller as "attempt failed", which would otherwise disguise a
          // stopped run as a schema mismatch.
          if (isCancelledSignal(signal)) {
            throw new PDRuntimeError('cancelled', 'LLM run cancelled by caller during output repair', {
              cancelled: true,
            });
          }
          if (signal.aborted) {
            throw new PDRuntimeError('timeout', 'LLM run budget exhausted during output repair', {
              timeoutClassification: 'client_timeout_budget_exhausted',
            });
          }

          if (repairResult.repaired && repairResult.output) {
            parsedOutput = repairResult.output;
          } else {
            const evidencePack: OutputEvidencePack = {
              schemaRef: schemaRef ?? 'unknown',
              provider: this.config.provider,
              model: this.config.model,
              rawOutputPreview,
              validationErrors: validationErrorEntries,
              repairAttempts: repairResult.repairAttempts,
              // D-01: "repair never ran" is not "repair ran and failed". The
              // skip evidence used to exist only in telemetry, so the persisted
              // record claimed `repair_exhausted` with an empty attempt list and
              // no way for an operator to tell the two apart (rc-9). The
              // attempt list — not the allowed count — decides: the time-budget
              // skip passes `maxRepairAttempts: 0` while `repairAttemptsAllowed`
              // still reflects the configured ladder.
              finalFailureReason:
                repairResult.repairAttempts.length === 0 && repairSkipEvidence.repairSkipReason !== undefined
                  ? 'repair_skipped'
                  : 'repair_exhausted',
              ...repairSkipEvidence,
              // PRI-621 RC3 diagnostics: how many complete objects the answer
              // contained, and whether the selected one matches none of the
              // schema's required keys (classic truncation signature).
              extractionCandidateCount,
              truncationSuspected: truncationSuspected || undefined,
              // PRI-707: definitive truncation evidence comes from provider
              // finish metadata — kept only when the response carried it.
              stopReason: finishStopReason,
              truncated: truncatedByProvider || undefined,
              outputTokens: finishOutputTokens,
            };

            this.eventEmitter.emitTelemetry({
              eventType: 'output_repair_exhausted',
              traceId: input.taskRef?.taskId ?? runId,
              timestamp: new Date().toISOString(),
              sessionId: 'pi-ai-adapter',
              agentId: 'pi-ai-adapter',
              payload: {
                runId,
                runtimeKind: 'pi-ai',
                outputSchemaRef: schemaRef ?? 'unknown',
                provider: this.config.provider,
                model: this.config.model,
                rawOutputPreview,
                validationErrors: validationErrorEntries,
                repairAttempts: evidencePack.repairAttempts,
                finalFailureReason: evidencePack.finalFailureReason,
                ...repairSkipEvidence,
                // PRI-707: keep the terminal repair-exhausted event able to
                // distinguish a token-limit cut from an ordinary schema
                // failure — mirror the evidencePack finish metadata (PR #1574
                // review finding).
                stopReason: finishStopReason,
                truncated: truncatedByProvider || undefined,
                outputTokens: finishOutputTokens,
              },
            });

            throw new PDRuntimeError(
              'output_invalid',
              `LLM output does not match ${schemaRef ?? 'unknown'} schema`,
              { evidencePack },
            );
          }
        }

        // Lineage fields (taskId/sourcePainId/sourceTaskId/etc.) are
        // intentionally stripped from LLM output. Downstream consumers
        // (DiagnosticianRunner, committer) MUST get these values from
        // RunnerContext / TaskRecord, never from validated output.
        // This prevents LLM-supplied lineage from poisoning downstream
        // commits (ERR-008 family). See PRI-272.
        const protectedFreeForm = typeof parsedOutput === 'object' && parsedOutput !== null
          ? stripLineageFields(parsedOutput)
          : parsedOutput;

        validatedOutput = protectedFreeForm;
        this.emitOutputPathTelemetry({ runId, input, path: 'free_form_with_repair', fallbackReason: null });
      }

      // Update run state to succeeded
      const endedAt = new Date().toISOString();
      runState.status = 'succeeded';
      runState.endedAt = endedAt;
      runState.output = { runId, payload: validatedOutput };

      // Emit runtime_invocation_succeeded telemetry
      this.eventEmitter.emitTelemetry({
        eventType: 'runtime_invocation_succeeded',
        traceId: input.taskRef?.taskId ?? runId,
        timestamp: endedAt,
        sessionId: 'pi-ai-adapter',
        agentId: 'pi-ai-adapter',
        payload: {
          runId,
          runtimeKind: 'pi-ai',
          // PRI-966 G2 P1-03: actual usage from the provider response that
          // produced the run's output (null fields when the provider did not
          // surface counts — never guessed). Repair/retry attempts are
          // accounted separately at the HTTP ledger layer.
          usage: responseUsage,
        },
      });
    } catch (err) {
      // Update run state to failed
      const endedAt = new Date().toISOString();
      runState.endedAt = endedAt;

      const elapsedMs = Date.now() - Date.parse(startedAt);
      const maxRetries = this.config.maxRetries ?? 2;
      let timeoutClassification = 'not_applicable';
      let providerEvidence = '';
      let retryAttempt = 0;
      // S3: carry the status-code evidence into the terminal failure event so
      // "why was this classified this way" stays auditable.
      let httpStatus: number | undefined;
      let errorClassificationSource: string | undefined;

      if (err instanceof PDRuntimeError && err.details) {
        const { details } = err;
        if (isObjectWithKey(details, 'timeoutClassification')) {
          const { timeoutClassification: tc } = details;
          if (typeof tc === 'string') timeoutClassification = tc;
        }
        if (isObjectWithKey(details, 'providerEvidence')) {
          const { providerEvidence: pe } = details;
          if (typeof pe === 'string') providerEvidence = pe;
        }
        if (isObjectWithKey(details, 'retryAttempt')) {
          const { retryAttempt: ra } = details;
          if (typeof ra === 'number') retryAttempt = ra;
        }
        if (isObjectWithKey(details, 'httpStatus')) {
          const { httpStatus: hs } = details;
          if (typeof hs === 'number') httpStatus = hs;
        }
        if (isObjectWithKey(details, 'errorClassificationSource')) {
          const { errorClassificationSource: ecs } = details;
          if (typeof ecs === 'string') errorClassificationSource = ecs;
        }
      }

      if (isCancelledSignal(signal)) {
        // S1: a caller cancel is terminal and must never be retried, wrapped
        // as a generic failure, or reported as a timeout — the run did not run
        // out of time, the Owner withdrew it.
        runState.status = 'cancelled';
        runState.reason = 'cancelled: run stopped by caller';
        timeoutClassification = 'cancelled';
        if (!providerEvidence) {
          providerEvidence = safeStringifyPreview(err, 300);
        }
      } else if (isAbortError(err, signal)) {
        runState.status = 'timed_out';
        runState.reason = `[timeout] LLM request timed out after ${effectiveTimeoutMs}ms (timeoutSource=${timeoutSource})`;
        if (timeoutClassification === 'not_applicable') {
          timeoutClassification = signal?.aborted ? 'client_timeout_budget_exhausted' : 'provider_transient_timeout';
        }
        if (!providerEvidence) {
          providerEvidence = safeStringifyPreview(err, 300);
        }
      } else if (err instanceof PDRuntimeError) {
        runState.status = 'failed';
        runState.reason = err.message;
        if (err.category === 'timeout') {
          runState.status = 'timed_out';
          if (timeoutClassification === 'not_applicable') {
            timeoutClassification = 'provider_transient_timeout';
          }
        }
        if (!providerEvidence) {
          providerEvidence = safeStringifyPreview(err, 300);
        }
      } else {
        runState.status = 'failed';
        runState.reason = err instanceof Error ? err.message : String(err);
        providerEvidence = safeStringifyPreview(err, 300);
      }

      // Emit runtime_invocation_failed telemetry
      const errorCategory = err instanceof PDRuntimeError ? err.category : 'execution_failed';
      this.eventEmitter.emitTelemetry({
        eventType: 'runtime_invocation_failed',
        traceId: input.taskRef?.taskId ?? runId,
        timestamp: endedAt,
        sessionId: 'pi-ai-adapter',
        agentId: 'pi-ai-adapter',
        payload: {
          runId,
          runtimeKind: 'pi-ai',
          runnerKind: input.agentSpec.agentId,
          provider: this.config.provider,
          model: this.config.model,
          effectiveTimeoutMs,
          timeoutSource,
          elapsedMs,
          timeoutClassification,
          retryAttempt,
          maxRetries,
          providerEvidence,
          errorMessage: runState.reason,
          errorCategory,
          finalFailure: true,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(errorClassificationSource ? { errorClassificationSource } : {}),
        },
      });

      // S1: cancellation wins over the generic wrapping below — the category
      // must be `cancelled` whether the abort surfaced as a thrown AbortError,
      // a PDRuntimeError from a lower layer, or a provider "aborted" result.
      if (isCancelledSignal(signal)) {
        throw new PDRuntimeError('cancelled', 'LLM run cancelled by caller', {
          elapsedMs,
          cancelled: true,
          providerEvidence,
        });
      }

      // Re-throw PDRuntimeError as-is, wrap others
      if (err instanceof PDRuntimeError) {
        throw err;
      }
      throw new PDRuntimeError(
        'execution_failed',
        `LLM completion failed: ${err instanceof Error ? err.message : String(err)}`,
        {
          elapsedMs,
          providerEvidence,
        }
      );
    } finally {
      // S1: the run is terminal — release the abort handle and the budget timer
      // so a finished run can never be aborted and the timer cannot keep the
      // process alive.
      clearTimeout(budgetTimer);
      this.abortControllers.delete(runId);
    }

    return { runId, runtimeKind: 'pi-ai', startedAt, ...(systemPromptDigest === undefined ? {} : { systemPromptDigest }) };
  }

  async pollRun(runId: string): Promise<RunStatus> {
    const state = this.runs.get(runId);
    if (!state) {
      throw new PDRuntimeError('input_invalid', `Run ${runId} not found`);
    }

    return {
      runId,
      status: state.status,
      startedAt: state.startedAt,
      endedAt: state.endedAt,
      reason: state.reason,
    };
  }

  async cancelRun(runId: string): Promise<void> {
    // S1: abort the in-flight request. The abort reason is what lets the run
    // be classified as `cancelled` instead of `timeout` downstream.
    const controller = this.abortControllers.get(runId);
    if (!controller) {
      // Terminal or unknown run: nothing is in flight to stop.
      return;
    }
    if (!controller.signal.aborted) {
      controller.abort(CANCEL_ABORT_REASON);
    }
    // The run's catch block performs the authoritative status transition; this
    // keeps pollRun() truthful even if the provider ignores the abort.
    const state = this.runs.get(runId);
    if (state && state.status !== 'succeeded') {
      state.status = 'cancelled';
      state.reason = 'cancelled: run stopped by caller';
    }
  }

  async fetchOutput(runId: string): Promise<StructuredRunOutput | null> {
    const state = this.runs.get(runId);
    if (!state || !state.output) {
      return null;
    }
    return state.output;
  }

  async fetchArtifacts(runId: string): Promise<RuntimeArtifactRef[]> {
    // Artifact refs are not yet exposed by the pi-ai adapter.
    // The DiagnosticianRunner stores artifacts via committer.writeArtifact() directly.
    // Validate runId exists for API consistency with other methods.
    if (!this.runs.has(runId)) {
      throw new PDRuntimeError('input_invalid', `Run '${runId}' not found`);
    }
    return [];
  }

  // ── Private helpers ──

  // ── PRI-271: Three-path output extraction ──

  /**
   * Path 1: Tool calling (PRI-271 B2).
   *
   * Passes a schema-derived tool definition via context.tools and injects
   * `tool_choice: 'required'` via onPayload. If the provider supports tool
   * calling, the response contains ToolCall content blocks with pre-parsed
   * arguments that we validate against the schema.
   *
   * PRI-284: Tool definition uses params.schema (per-runner) instead of
   * a hardcoded stage schema.
   */
   
  private async tryToolCallPath(
    params: {
      model: ReturnType<typeof resolveModel>;
      baseContext: Context;
      schemaRef: string;
      schema: TSchema;
      signal: AbortSignal;
      apiKey: string;
      effectiveTimeoutMs: number;
      input: StartRunInput;
      runId: string;
      requestBudget: RunRequestBudget;
    },
  ): Promise<{ success: boolean; output?: unknown; outputPath?: 'tool_call_text'; fallbackReason?: string; usage?: { inputTokens: number | null; outputTokens: number | null; source: string } | null }> {
    try {
      const toolContext: Context = {
        ...params.baseContext,
        tools: [buildSchemaToolDefinition(params.schemaRef, params.schema, new DefaultSchemaPromptAdapter())],
      };

      // S6: spend from the run's shared budget. The tool path is always the
      // first of the three budgeted output paths, so with the budget set to
      // the path count it cannot find itself exhausted; the checks that can
      // actually fire live in completeWithRetry's downshift loop and in the
      // repair loop.
      consumeRunRequest(params.requestBudget);

      const completeOptions: SimpleStreamOptions = {
        signal: params.signal,
        apiKey: params.apiKey,
        timeoutMs: params.effectiveTimeoutMs,
        maxRetries: 0,
        maxTokens: this.resolveEffectiveMaxTokens(params.input, params.model),
        fetch: this.fetchForApi(params.model.api),
        onPayload: (payload: unknown) => {
          if (typeof payload === 'object' && payload !== null) {
            const p = payload as Record<string, unknown>;
            p.tool_choice = 'required';
          }
          return payload;
        },
      };

      const response = await completeSimple(params.model, toolContext, completeOptions);
      this.observeProfileResponse(response, params.signal);

      if (response.stopReason !== 'toolUse') {
        // Some providers ignore required tool_choice but already return the
        // complete answer. Reuse only one final text block (optional preceding
        // thinking), never a partial, mixed-tool, failed or ambiguous response.
        // JSON.parse requires the whole text to be one JSON value; the normal
        // extraction/repair paths still own all other cases.
        const finalBlock = response.content.at(-1);
        if (response.stopReason === 'stop' && !params.signal.aborted && response.errorMessage === undefined
          && finalBlock?.type === 'text'
          && response.content.slice(0, -1).every(block => block.type === 'thinking')) {
          const parsed: unknown = JSON.parse(finalBlock.text);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && Value.Check(params.schema, parsed)) {
            return {
              success: true, output: stripLineageFields({ ...parsed }), outputPath: 'tool_call_text',
              usage: usageSummaryOf(response.usage),
            };
          }
        }
        return { success: false, fallbackReason: 'provider_no_tool_use' };
      }

      // Pi 1.2 (pi-ai 0.86): ToolCall.arguments narrowed to JsonObject —
      // narrow with the SDK's own ToolCall type instead of a widened literal.
      const toolCallBlock = response.content.find(
        (block): block is ToolCall =>
          typeof block === 'object' && block !== null && Object.hasOwn(block, 'type') && block.type === 'toolCall',
      );

      if (!toolCallBlock) {
        return { success: false, fallbackReason: 'tool_call_extraction_failed' };
      }

      const toolArgs = toolCallBlock.arguments;

      if (!Value.Check(params.schema, toolArgs)) {
        return { success: false, fallbackReason: 'tool_call_schema_invalid' };
      }

      // Lineage fields (taskId/sourcePainId/sourceTaskId/etc.) are
      // intentionally stripped from LLM output. Downstream consumers
      // (DiagnosticianRunner, committer) MUST get these values from
      // RunnerContext / TaskRecord, never from validated output.
      // This prevents LLM-supplied lineage from poisoning downstream
      // commits (ERR-008 family). See PRI-271 D4 in PR description.
      const protectedArgs = typeof toolArgs === 'object' && toolArgs !== null
        ? stripLineageFields(toolArgs)
        : toolArgs;

      return { success: true, output: protectedArgs, usage: usageSummaryOf(response.usage) };
    } catch (err) {
      this.throwProfileTransportException(err, params.signal);
      if (err instanceof PDRuntimeError && (err.category === 'timeout' || err.category === 'runtime_unavailable' || this.profileFailoverAttempt && (profileAvailabilityFailure(err) || err.details?.providerErrorClass === 'provider_quota' || err.details?.providerContentFiltered === true))) {
        throw err;
      }
      const reason = err instanceof PDRuntimeError && err.category === 'output_invalid'
        ? 'tool_call_extraction_failed'
        : 'provider_no_tool_use';
      return { success: false, fallbackReason: reason };
    }
  }

  /**
   * Path 2: JSON mode (PRI-271 B1).
   *
   * Injects `response_format: { type: 'json_object' }` via onPayload
   * to force the provider to output valid JSON. Then parses and validates.
   */
   
  private async tryJsonModePath(
    params: {
      model: ReturnType<typeof resolveModel>;
      baseContext: Context;
      schemaRef: string;
      schema: TSchema;
      signal: AbortSignal;
      apiKey: string;
      effectiveTimeoutMs: number;
      input: StartRunInput;
      runId: string;
      requestBudget: RunRequestBudget;
    },
  ): Promise<{ success: boolean; output?: unknown; fallbackReason?: string; usage?: { inputTokens: number | null; outputTokens: number | null; source: string } | null }> {
    try {
      // S6: spend from the run's shared budget. The JSON path is at most the
      // second of the three budgeted output paths, so it cannot find itself
      // exhausted; the checks that can fire live in completeWithRetry's
      // downshift loop and in the repair loop.
      consumeRunRequest(params.requestBudget);

      const completeOptions: SimpleStreamOptions = {
        signal: params.signal,
        apiKey: params.apiKey,
        timeoutMs: params.effectiveTimeoutMs,
        maxRetries: 0,
        maxTokens: this.resolveEffectiveMaxTokens(params.input, params.model),
        fetch: this.fetchForApi(params.model.api),
        onPayload: (payload: unknown) => {
          if (typeof payload === 'object' && payload !== null) {
            const p = payload as Record<string, unknown>;
            // PRI-559: json_object 只保证“是 JSON”，不保证符合 schema（实测丢字段）。
            // 升级为 json_schema 约束：llamacpp / OpenAI 兼容端点原生支持，
            // 由模型侧约束解码，输出直接符合 schema。
            p.response_format = {
              type: 'json_schema',
              json_schema: {
                name: sanitizeSchemaName(params.schemaRef),
                schema: typeboxToOpenAIJsonSchema(params.schema),
              },
            };
          }
          return payload;
        },
      };

      const response = await completeSimple(params.model, params.baseContext, completeOptions);
      this.observeProfileResponse(response, params.signal);
      const text = extractAssistantTextOrThrow(response, params.signal);

      // PRI-621 RC3: schema-aware selection (same rationale as Path 3).
      const parsed = extractJsonObjectForSchema(text, schemaRequiredKeys(params.schema));
      if (!parsed) {
        return { success: false, fallbackReason: 'json_parse_failed' };
      }

      if (!Value.Check(params.schema, parsed)) {
        return { success: false, fallbackReason: 'json_schema_invalid' };
      }

      // Lineage fields (taskId/sourcePainId/sourceTaskId/etc.) are
      // intentionally stripped from LLM output. Downstream consumers
      // (DiagnosticianRunner, committer) MUST get these values from
      // RunnerContext / TaskRecord, never from validated output.
      // This prevents LLM-supplied lineage from poisoning downstream
      // commits (ERR-008 family). See PRI-271 D4 in PR description.
      const protectedParsed = typeof parsed === 'object'
        ? stripLineageFields(parsed)
        : parsed;

      return { success: true, output: protectedParsed, usage: usageSummaryOf(response.usage) };
    } catch (err) {
      this.throwProfileTransportException(err, params.signal);
      if (err instanceof PDRuntimeError && (err.category === 'timeout' || err.category === 'runtime_unavailable' || this.profileFailoverAttempt && (profileAvailabilityFailure(err) || err.details?.providerErrorClass === 'provider_quota' || err.details?.providerContentFiltered === true))) {
        throw err;
      }
      if (err instanceof PDRuntimeError && err.category === 'output_invalid') {
        return { success: false, fallbackReason: 'json_parse_failed' };
      }
      return { success: false, fallbackReason: 'provider_no_json_mode' };
    }
  }

  /**
   * Emit output_path_chosen telemetry (PRI-271 B3).
   *
   * Every path selection and fallback emits structured telemetry.
   * `path` is set when a path succeeds; null when recording a fallback reason.
   */
  private emitOutputPathTelemetry(
    params: {
      runId: string;
      input: StartRunInput;
      path: OutputPathLabel | null;
      fallbackReason: string | null;
    },
  ): void {
    this.eventEmitter.emitTelemetry({
      eventType: params.path ? 'output_path_chosen' : 'output_path_fallback',
      traceId: params.input.taskRef?.taskId ?? params.runId,
      timestamp: new Date().toISOString(),
      sessionId: 'pi-ai-adapter',
      agentId: 'pi-ai-adapter',
      payload: {
        runId: params.runId,
        runtimeKind: 'pi-ai',
        provider: this.config.provider,
        model: this.config.model,
        outputSchemaRef: params.input.outputSchemaRef ?? 'unknown',
        outputPath: params.path,
        fallbackReason: params.fallbackReason,
      },
    });
  }

  /**
   * Make a single LLM call for output repair (PRI-71).
   * Returns extracted text response or null if no content.
   * Reuses same provider/model/apiKey as the original call.
   *
   * S1: the repair call inherits the run's REMAINING time budget instead of a
   * fresh fixed 60s allowance. Before this, a repair request could outlive the
   * run's own deadline by up to a minute, so the run "timed out" long after the
   * caller stopped waiting for it.
   */
   
  private async repairLLMCall(
    model: ReturnType<typeof resolveModel>,
    prompt: string,
    options: {
      signal: AbortSignal;
      apiKey: string;
      systemPrompt?: string;
      input: StartRunInput;
      runDeadlineAt: number;
      /** PRI-1189: consume the shared request budget only when a request is
       * actually sent. */
      beforeSend: () => void;
    },
  ): Promise<RepairLLMResponse> {
    const remainingMs = options.runDeadlineAt - Date.now();
    // Defensive: the call site already skips repair when the budget is nearly
    // spent. If it still happens (clock skew between the two checks), do not
    // send a request that cannot finish — and do not consume a request that
    // was never sent.
    if (remainingMs < MIN_REPAIR_BUDGET_MS) return { sent: false, text: null };
    const repairTimeoutMs = Math.min(REPAIR_TIMEOUT_MS_CEILING, remainingMs);
    options.beforeSend();

    const repairMessage: UserMessage = {
      role: 'user',
      content: prompt,
      timestamp: Date.now(),
    };
    // PRI-633: repair calls keep the run's layered system prompt so the role/
    // protocol contract holds across repair attempts too.
    const repairContext: Context = {
      messages: [repairMessage],
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
    };

    const response = await completeSimple(model, repairContext, {
      // The run signal already carries the shared deadline (and any caller
      // cancel); the per-attempt timeout mirrors what is left of it.
      signal: options.signal,
      apiKey: options.apiKey,
      timeoutMs: repairTimeoutMs,
      maxRetries: 0,
      maxTokens: this.resolveEffectiveMaxTokens(options.input, model),
      // PRI-683 transport ownership: repair calls ride the same dedicated PD
      // undici transport as every other path. This was the only completeSimple
      // call site missing `fetch` — repair requests silently bypassed the PD
      // transport (300s-cap bypass fix) AND the AC-6 wire recorder could not
      // count them, so an authorized request budget was not enforceable on
      // the repair path.
      fetch: this.fetchForApi(model.api),
    });

    // extractAssistantTextOrThrow throws:
    //   - output_invalid: no text content in response
    //   - timeout: aborted/timed out (caller's signal or pi-ai internal)
    //   - execution_failed: provider error (non-timeout)
    // We only swallow output_invalid, letting timeout/execution_failed propagate.
    try {
      return { sent: true, text: extractAssistantTextOrThrow(response, options.signal) };
    } catch (err) {
      if (err instanceof PDRuntimeError && err.category === 'output_invalid') {
        return { sent: true, text: null };
      }
      throw err;
    }
  }

  /**
   * Call pi-ai complete().
   *
   * S2: transport retries belong to pi-ai. It already knows which failures are
   * retryable (408/409/429/5xx, `x-should-retry`, `retry-after`) and how long
   * to wait, and its wait is abortable. PD therefore passes `maxRetries` /
   * `maxRetryDelayMs` instead of running its own loop, so one logical failure
   * can no longer cost both layers' retries.
   *
   * The only PD-side retry left is the PRI-1011 output-budget downshift: that
   * is a parameter fix pi-ai cannot infer, and each step strictly shrinks the
   * budget, so the ladder terminates by construction.
   */
  private async completeWithRetry(
    model: ReturnType<typeof resolveModel>,
    context: Context,
    options: {
      signal: AbortSignal;
      apiKey: string;
      effectiveTimeoutMs?: number;
      timeoutSource?: string;
      input?: StartRunInput;
      runId?: string;
      /** S6: the run's shared request budget (paths 1/2 and repair draw from it too). */
      requestBudget: RunRequestBudget;
    },
  ): Promise<AssistantMessage> {
    const {
      effectiveTimeoutMs = this.config.timeoutMs ?? 300_000,
      timeoutSource = 'default',
      input,
      runId = crypto.randomUUID(),
      requestBudget,
    } = options;
    // S2: the retry budget handed to pi-ai. It is recorded on every failure so
    // the final reason is auditable ("who retried, how many times").
    const transportMaxRetries = this.config.maxRetries ?? 2;
    const overallStartTime = Date.now();
    // PRI-1011: the output budget actually sent for THIS invocation. It starts at
    // the per-run effective value (min of the per-request StartRunInput.maxTokens,
    // profile config, model ceiling when the caller supplies one; otherwise the
    // legacy profile value) and only shrinks when a provider rejects it, so a
    // config that was never rejected keeps its exact previous behavior.
    let maxTokensBudget = input !== undefined
      ? this.resolveEffectiveMaxTokens(input, model)
      : this.resolveMaxTokens();
    // Number of requests PD itself sent for this logical call. Transport
    // retries inside pi-ai are invisible here by design (they are pi-ai's).
    let attemptsSent = 0;
    // S6: evidence from the previous attempt, carried into the error raised
    // when the run's shared budget cannot fund another attempt.
    let lastFailureEvidence: string | undefined;

    while (true) {
      attemptsSent += 1;
      const attempt = attemptsSent - 1;
      const elapsedMs = Date.now() - overallStartTime;
      const remainingMs = effectiveTimeoutMs - elapsedMs;

      // Fail fast if overall budget signal is aborted, or if we have already run out of budget time
      if (options.signal?.aborted || remainingMs <= 0) {
        const errorDetails = {
          timeoutClassification: 'client_timeout_budget_exhausted',
          effectiveTimeoutMs,
          timeoutSource,
          elapsedMs,
          retryAttempt: attempt,
          transportMaxRetries,
          retryOwnership: 'pi-ai',
          providerEvidence: options.signal?.aborted
            ? 'Client budget signal aborted'
            : `Overall timeout budget exhausted (elapsed ${elapsedMs}ms of ${effectiveTimeoutMs}ms)`,
        };
        throw new PDRuntimeError(
          'timeout',
          `LLM request timed out after ${effectiveTimeoutMs}ms (timeoutSource=client_budget_exhausted)`,
          errorDetails,
        );
      }

      // Cap the individual attempt timeout to the remaining budget to honor the timeout budget contract
      const currentTimeoutMs = Math.min(effectiveTimeoutMs, remainingMs);

      try {
        const completeOptions: SimpleStreamOptions = {
          signal: options.signal,
          apiKey: options.apiKey,
          timeoutMs: currentTimeoutMs,
          // S2: pi-ai owns transport retry/backoff (it knows retryable status
          // codes, honors retry-after, and its sleep is abortable). Keeping this
          // at 0 would silently disable every transient retry.
          maxRetries: transportMaxRetries,
          // Locked at 30s so the worst-case single wait never grows past what
          // PD's own capped backoff allowed; a provider asking for longer fails
          // immediately and PD records the original message.
          maxRetryDelayMs: PI_AI_MAX_RETRY_DELAY_MS,
          maxTokens: maxTokensBudget, // PRI-621: undefined = pi-ai native model ceiling; PRI-1011: shrinks on rejection
          fetch: this.fetchForApi(model.api),
        };
        if (this.config.reasoning !== undefined && this.config.reasoning !== false) {
          completeOptions.reasoning = this.config.reasoning;
        }
        // S6: no attempt may exceed the run's shared request budget. This also
        // bounds the PRI-1011 downshift ladder, which is the only reason this
        // loop can iterate after S2 moved transport retries into pi-ai.
        if (!consumeRunRequest(requestBudget)) {
          const limit = this.config.singleRequest ? 1 : RUN_REQUEST_BUDGET;
          const requestsSent = limit - requestBudget.requestsLeft;
          throw new PDRuntimeError(
            'execution_failed',
            `LLM request budget exhausted after ${requestsSent}/${limit} requests for this run`,
            {
              finalFailureReason: 'request_budget_exhausted',
              requestBudget: limit,
              requestsSent,
              retryAttempt: attempt,
              transportMaxRetries,
              retryOwnership: 'pi-ai',
              ...(lastFailureEvidence !== undefined
                ? { providerEvidence: lastFailureEvidence }
                : {}),
              nextAction: 'The run already spent its request budget on other output paths; inspect the earlier output_path_fallback events before increasing it.',
            },
          );
        }
        this.requestDispatched = true;
        const response = await completeSimple(model, context, completeOptions);
        this.observeProfileResponse(response, options.signal);

        // If provider resolved with an error response, classify and decide.
        // S2: no transport retry happens here — pi-ai already retried every
        // failure it considers retryable before handing this back.
        if (response.stopReason === 'error' || response.stopReason === 'aborted') {
          const rawMessage = response.errorMessage ?? 'unknown provider error';
          const elapsedMsAfter = Date.now() - overallStartTime;
          // S3: a recovered HTTP status is authoritative; only the codes PD has
          // no specific meaning for fall back to the legacy text heuristics.
          const statusClassification = classifyProviderFailure(rawMessage);
          const statusEvidence = providerStatusEvidence(rawMessage);

          const isTimeout = statusClassification
            ? statusClassification.category === 'timeout'
            : response.stopReason === 'aborted'
              || options.signal?.aborted
              || /timeout|timed\s*out/i.test(rawMessage)
              || /abort/i.test(rawMessage);

          const classification = (options.signal?.aborted || elapsedMsAfter >= effectiveTimeoutMs)
            ? 'client_timeout_budget_exhausted'
            : isTimeout
              ? 'provider_transient_timeout'
              : 'not_applicable';

          if (isTimeout) {
            throw new PDRuntimeError(
              'timeout',
              `[timeout] LLM request timed out after ${effectiveTimeoutMs}ms (timeoutSource=provider_request)`,
              {
                timeoutClassification: classification,
                effectiveTimeoutMs,
                timeoutSource,
                elapsedMs: elapsedMsAfter,
                retryAttempt: attempt,
                transportMaxRetries,
                retryOwnership: 'pi-ai',
                providerEvidence: safeStringifyPreview(rawMessage, 300),
                ...statusEvidence,
              },
            );
          }

          // S4: a context overflow is an input-size problem, not a transient or
          // upstream one. pi-ai owns the provider-specific overflow patterns, so
          // reuse them instead of letting a "prompt is too long" rejection fall
          // through to rate_limit/execution_failed.
          if (isContextOverflow(response, model.contextWindow)) {
            throw new PDRuntimeError(
              'input_invalid',
              `LLM context overflow: ${rawMessage.substring(0, 300)}`,
              {
                contextOverflow: true,
                contextWindowTokens: model.contextWindow,
                nextAction: 'reduce_context',
                retryAttempt: attempt,
                transportMaxRetries,
                retryOwnership: 'pi-ai',
                elapsedMs: elapsedMsAfter,
                providerEvidence: safeStringifyPreview(rawMessage, 300),
                finalFailureReason: 'context_overflow',
                ...statusEvidence,
              },
            );
          }

          // ADR-0019: rate-limit signatures stay a distinct category so
          // downstream degradation can recognise them.
          const isRateLimit = statusClassification
            ? statusClassification.category === 'rate_limit'
            : /rate.?limit|429|quota|too many requests/i.test(rawMessage);
          // PRI-1011: a rejected output budget is a parameter problem, not a
          // transport one — resending the identical rejected value can only fail
          // the same way, so the next attempt goes out with a smaller budget.
          const isBudgetRejection = statusClassification?.label !== 'provider_quota' && !isRateLimit && MAX_TOKENS_REJECTED_PATTERN.test(rawMessage);

          if (isBudgetRejection) {
            const next = this.downshiftMaxTokensBudget({
              model,
              currentMaxTokens: maxTokensBudget,
              providerEvidence: rawMessage,
              input,
              runId,
              attempt,
            });
            if (next !== undefined) {
              if (input) {
                this.emitAttemptTelemetry({
                  input,
                  runId,
                  attempt,
                  maxRetries: transportMaxRetries,
                  err: new PDRuntimeError('output_invalid', 'output budget rejected by provider', {
                    providerEvidence: safeStringifyPreview(rawMessage, 300),
                  }),
                  elapsedMs: elapsedMsAfter,
                  timeoutSource,
                  effectiveTimeoutMs,
                });
              }
              maxTokensBudget = next;
              lastFailureEvidence = safeStringifyPreview(rawMessage, 300);
              continue;
            }
          }

          const errorCategory = statusClassification && statusClassification.category !== 'rate_limit'
            ? statusClassification.category
            : isRateLimit
              ? 'rate_limit'
              : 'execution_failed';
          throw new PDRuntimeError(
            errorCategory,
            `${isRateLimit ? 'LLM rate limit hit' : 'LLM execution failed'}: ${rawMessage.substring(0, 300)}`,
            {
              retryAttempt: attempt,
              transportMaxRetries,
              retryOwnership: 'pi-ai',
              elapsedMs: elapsedMsAfter,
              providerEvidence: safeStringifyPreview(rawMessage, 300),
              finalFailureReason: 'pi_ai_retries_exhausted',
              ...statusEvidence,
            },
          );
        }

        return response;
      } catch (err) {
        const elapsedMsAfter = Date.now() - overallStartTime;
        const errMsg = err instanceof Error ? err.message : String(err);
        // An error that left this function's try block as a PDRuntimeError has
        // already been classified (status code, context overflow, timeout
        // budget). Re-running `classifyFailure`'s text heuristics over its
        // composed message would overwrite that category — e.g. a 400 whose
        // body says "invalid parameter: timeout" would become `timeout`.
        if (err instanceof PDRuntimeError) {
          throw err;
        }
        // S3: a recovered HTTP status is authoritative; text heuristics only
        // apply when the status is absent or has no PD-specific meaning.
        const statusClassification = classifyProviderFailure(errMsg, err);
        const statusEvidence = providerStatusEvidence(errMsg, err);
        let classificationResult = classifyFailure(err, options.signal);

        if (statusClassification?.category === 'timeout') {
          classificationResult = { category: 'timeout', classification: 'provider_transient_timeout' };
        }

        if (options.signal?.aborted || elapsedMsAfter >= effectiveTimeoutMs) {
          classificationResult = {
            category: 'timeout',
            classification: 'client_timeout_budget_exhausted',
          };
        }

        // The run's own deadline is authoritative: stop immediately.
        if (classificationResult.classification === 'client_timeout_budget_exhausted') {
          throw new PDRuntimeError('timeout', `LLM request timed out after ${effectiveTimeoutMs}ms`, {
            timeoutClassification: 'client_timeout_budget_exhausted',
            effectiveTimeoutMs,
            timeoutSource,
            elapsedMs: elapsedMsAfter,
            retryAttempt: attempt,
            transportMaxRetries,
            retryOwnership: 'pi-ai',
            providerEvidence: safeStringifyPreview(err, 300),
            ...statusEvidence,
          });
        }

        if (classificationResult.category === 'timeout' && statusClassification?.label !== 'provider_quota') {
          // S2: a transient provider timeout is no longer retried here — pi-ai
          // already spent its retry budget before surfacing it.
          throw new PDRuntimeError('timeout', `LLM request timed out after ${effectiveTimeoutMs}ms`, {
            timeoutClassification: 'provider_transient_timeout',
            effectiveTimeoutMs,
            timeoutSource,
            elapsedMs: elapsedMsAfter,
            retryAttempt: attempt,
            transportMaxRetries,
            retryOwnership: 'pi-ai',
            providerEvidence: safeStringifyPreview(err, 300),
            finalFailureReason: 'pi_ai_retries_exhausted',
            ...statusEvidence,
          });
        }

        // ADR-0019: keep rate-limit signatures a distinct category.
        const isRateLimitCatch = statusClassification
          ? statusClassification.category === 'rate_limit'
          : /rate.?limit|429|quota|too many requests/i.test(errMsg);
        // PRI-1011: SDKs may throw the budget rejection instead of resolving it.
        const isBudgetRejectionCatch = statusClassification?.label !== 'provider_quota' && !isRateLimitCatch && MAX_TOKENS_REJECTED_PATTERN.test(errMsg);

        if (isBudgetRejectionCatch) {
          const next = this.downshiftMaxTokensBudget({
            model,
            currentMaxTokens: maxTokensBudget,
            providerEvidence: errMsg,
            input,
            runId,
            attempt,
          });
          if (next !== undefined) {
            if (input) {
              this.emitAttemptTelemetry({
                input,
                runId,
                attempt,
                maxRetries: transportMaxRetries,
                err: new PDRuntimeError('output_invalid', 'output budget rejected by provider', {
                  providerEvidence: safeStringifyPreview(errMsg, 300),
                }),
                elapsedMs: elapsedMsAfter,
                timeoutSource,
                effectiveTimeoutMs,
              });
            }
            maxTokensBudget = next;
            lastFailureEvidence = safeStringifyPreview(errMsg, 300);
            continue;
          }
        }

        this.throwProfileTransportException(err, options.signal, {
          retryAttempt: attempt,
          transportMaxRetries,
          retryOwnership: 'pi-ai',
          elapsedMs: elapsedMsAfter,
          providerEvidence: safeStringifyPreview(err, 300),
          finalFailureReason: 'pi_ai_retries_exhausted',
          ...statusEvidence,
        });
        const catchCategory = statusClassification && statusClassification.category !== 'rate_limit'
          ? statusClassification.category
          : isRateLimitCatch
            ? 'rate_limit'
            : 'execution_failed';
        throw new PDRuntimeError(
          catchCategory,
          `${isRateLimitCatch ? 'LLM rate limit hit' : 'LLM completion failed'}: ${errMsg.substring(0, 300)}`,
          {
            retryAttempt: attempt,
            transportMaxRetries,
            retryOwnership: 'pi-ai',
            elapsedMs: elapsedMsAfter,
            providerEvidence: safeStringifyPreview(err, 300),
            finalFailureReason: 'pi_ai_retries_exhausted',
            ...statusEvidence,
          },
        );
      }
    }
  }

  /**
   * PRI-1011: move one step down the output-budget ladder and record it.
   * Returns the budget the next attempt should send, or `undefined` when the
   * ladder has nothing smaller to try.
   */
  private downshiftMaxTokensBudget(params: {
    model: ReturnType<typeof resolveModel>;
    currentMaxTokens: number | undefined;
    providerEvidence: string;
    input?: StartRunInput;
    runId: string;
    attempt: number;
  }): number | undefined {
    const { model, currentMaxTokens, providerEvidence, input, runId, attempt } = params;
    const step = nextMaxTokensBudget(currentMaxTokens, model.maxTokens);
    if (!step) return undefined;

    this.eventEmitter.emitTelemetry({
      eventType: 'llm_max_tokens_downshift',
      traceId: input?.taskRef?.taskId ?? runId,
      timestamp: new Date().toISOString(),
      sessionId: 'pi-ai-adapter',
      agentId: 'pi-ai-adapter',
      payload: {
        runId,
        runtimeKind: 'pi-ai',
        runnerKind: input?.agentSpec.agentId,
        provider: this.config.provider,
        model: this.config.model,
        retryAttempt: attempt,
        fromMaxTokens: step.from,
        toMaxTokens: step.to,
        providerEvidence: safeStringifyPreview(providerEvidence, 300),
      },
    });
    return step.to;
  }

  private emitAttemptTelemetry(params: {
    input: StartRunInput;
    runId: string;
    attempt: number;
    maxRetries: number;
    err: PDRuntimeError;
    elapsedMs: number;
    timeoutSource: string;
    effectiveTimeoutMs: number;
  }) {
    const {
      input,
      runId,
      attempt,
      maxRetries,
      err,
      elapsedMs,
      timeoutSource,
      effectiveTimeoutMs,
    } = params;
    const endedAt = new Date().toISOString();
    const { details } = err;
    let timeoutClassification = 'not_applicable';
    let providerEvidence = '';
    if (details && typeof details === 'object') {
      if (isObjectWithKey(details, 'timeoutClassification')) {
        const { timeoutClassification: tc } = details;
        if (typeof tc === 'string') timeoutClassification = tc;
      }
      if (isObjectWithKey(details, 'providerEvidence')) {
        const { providerEvidence: pe } = details;
        if (typeof pe === 'string') providerEvidence = pe;
      }
    }

    this.eventEmitter.emitTelemetry({
      eventType: 'runtime_invocation_failed',
      traceId: input.taskRef?.taskId ?? runId,
      timestamp: endedAt,
      sessionId: 'pi-ai-adapter',
      agentId: 'pi-ai-adapter',
      payload: {
        runId,
        runtimeKind: 'pi-ai',
        runnerKind: input.agentSpec.agentId,
        provider: this.config.provider,
        model: this.config.model,
        effectiveTimeoutMs,
        timeoutSource,
        elapsedMs,
        timeoutClassification,
        retryAttempt: attempt,
        maxRetries,
        providerEvidence,
        errorMessage: err.message,
        isRetryAttempt: true,
      },
    });
  }
}
