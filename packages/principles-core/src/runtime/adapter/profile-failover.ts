import { PDRuntimeError } from '../error-categories.js';
import type { RunHandle, StartRunInput } from '../runtime-protocol.js';

/** Existing profile transport settings only. No resolved credential values. */
export interface RuntimeFallbackProfile {
  runtimeProfileId: string;
  provider: string;
  model: string;
  apiKeyEnv: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  maxTokens?: number;
  reasoning?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | false;
}

export type ProfileAvailabilityFailure = 'runtime_unavailable' | 'timeout' | 'network_unavailable' | 'endpoint_unavailable' | 'provider_unavailable' | 'rate_limit';

/** Shared with Pi L1's existing status evidence. Bare "quota exceeded" can
 * be a short per-minute throttle; only explicit billing/account refusal is terminal. */
export function providerQuotaRefusal(message: string): boolean {
  return /\b(?:insufficient_quota|billing_hard_limit_reached|insufficient balance|check your plan and billing details)\b/i.test(message);
}

/** Explicit Pi OpenAI-completions finish reason, not a transport outage. */
export function providerContentFiltered(message: string): boolean {
  return message.trim() === 'Provider finish_reason: content_filter';
}

/** Status/code evidence, not a broad substring match on arbitrary model output. */
export function transportAvailability(message: string, status?: unknown): ProfileAvailabilityFailure | undefined {
  const observed = typeof status === 'number' ? status : Number(/^\s*(\d{3})(?:\s|:|$)/.exec(message)?.[1] ?? /^[^:]*?\((\d{3})\):/.exec(message)?.[1]);
  if (observed === 404) return 'endpoint_unavailable';
  if (observed === 408) return 'timeout';
  if (observed === 429) return providerQuotaRefusal(message) ? undefined : 'rate_limit';
  if (observed >= 500 && observed <= 599) return 'provider_unavailable';
  if (Number.isFinite(observed)) return undefined; // auth, billing, malformed input, etc.
  // Node/Undici may append the known socket-closure cause to the SDK's
  // connection-error envelope. Accept this observed full shape, not arbitrary
  // mentions of UND_ERR_SOCKET within model text or provider responses.
  if (/^Connection error\.: other side closed \(UND_ERR_SOCKET\)$/i.test(message.trim()) ||
      /^(?:Connection error\.?|fetch failed|Failed to fetch|Network request failed|Provider finish_reason: network_error)$/i.test(message.trim()) ||
      /^(?:connect |getaddrinfo )?(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT)\b/.test(message.trim())) return 'network_unavailable';
  return undefined;
}

export function profileAvailabilityFailure(error: unknown): ProfileAvailabilityFailure | undefined {
  if (!(error instanceof PDRuntimeError) || (error.details?.modelResponseObserved === true || error.details?.singleRequestBudgetExhausted === true)) return undefined;
  if (error.details?.providerErrorClass === 'provider_quota') return undefined;
  if (error.category === 'runtime_unavailable') return 'runtime_unavailable';
  if (error.category === 'timeout') return 'timeout';
  if (error.category !== 'execution_failed' && error.category !== 'rate_limit') return undefined;
  if (error.details?.profileAvailabilityFailure === 'network_unavailable') return 'network_unavailable';
  if (error.details?.profileAvailabilityFailure === 'endpoint_unavailable') return 'endpoint_unavailable';
  if (error.details?.profileAvailabilityFailure === 'provider_unavailable') return 'provider_unavailable';
  if (error.details?.profileAvailabilityFailure === 'rate_limit') return 'rate_limit';
  if (error.category === 'rate_limit' && error.details?.httpStatus !== undefined && error.details.httpStatus !== 429) return undefined;
  const evidence = typeof error.details?.providerEvidence === 'string' ? error.details.providerEvidence : '';
  return transportAvailability(evidence.replace(/^"|"$/g, ''), error.details?.httpStatus) ??
    (error.category === 'rate_limit' && error.details?.providerErrorClass === 'provider_rate_limit' ? 'rate_limit' : undefined);
}

export interface ProfileFailoverEvent {
  status: 'unavailable' | 'selected';
  taskId?: string;
  runnerKind: string;
  profileId?: string;
  provider: string;
  model: string;
  reason?: ProfileAvailabilityFailure;
  runId?: string;
}

/** The ONE attempt loop sits inside the adapter, before any runner validation or
 * durable commit. Each attempt owns a child adapter and a slice of the same
 * invocation deadline. The primary always goes first on the next invocation.
 */
export async function runConfiguredProfileFailover(args: {
  input: StartRunInput;
  primary: { runtimeProfileId?: string; provider: string; model: string };
  backups: readonly RuntimeFallbackProfile[];
  timeoutMs: number;
  invoke: (backup: RuntimeFallbackProfile | undefined, timeoutMs: number) => Promise<RunHandle>;
  observe?: (event: ProfileFailoverEvent) => void;
}): Promise<RunHandle> {
  const backups = args.backups.slice(0, 3);
  const deadline = performance.now() + Math.floor(args.timeoutMs);
  // Reserve at most 25% (and no more than 60 seconds for each backup) of the
  // original invocation budget. Healthy local models retain most of their time.
  const reserve = Math.min(Math.floor(args.timeoutMs / 4), backups.length * 60_000);
  let lastFailure: PDRuntimeError | undefined;
  for (let i = 0; i <= backups.length; i++) {
    const backup = i === 0 ? undefined : backups[i - 1];
    const target = backup ?? args.primary;
    const remaining = Math.floor(deadline - performance.now());
    const attemptBudget = i === 0
      ? remaining - reserve
      : Math.min(backup?.timeoutMs ?? remaining, Math.floor(remaining / (backups.length - i + 1)));
    if (attemptBudget <= 0) break;
    const event = {
      ...(args.input.taskRef ? { taskId: args.input.taskRef.taskId } : {}),
      runnerKind: args.input.agentSpec.agentId,
      ...(target.runtimeProfileId ? { profileId: target.runtimeProfileId } : {}),
      provider: target.provider, model: target.model,
    };
    const observe = (detail: ProfileFailoverEvent) => {
      // Diagnostics must not turn a successful model invocation into a failure.
      try { args.observe?.(detail); } catch { /* optional observer */ }
    };
    try {
      const handle = await args.invoke(backup, attemptBudget);
      observe({ ...event, status: 'selected', runId: handle.runId });
      return handle;
    } catch (error) {
      const reason = profileAvailabilityFailure(error);
      if (!reason || !(error instanceof PDRuntimeError)) throw error;
      lastFailure = error;
      observe({ ...event, status: 'unavailable', reason });
    }
  }
  if (lastFailure !== undefined) throw lastFailure;
  throw new PDRuntimeError('timeout', 'No time left for configured runtime profiles', { nextAction: 'Review primary runtime timeout and backup configuration' });
}
