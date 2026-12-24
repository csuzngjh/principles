/**
 * Local Small-LLM Principle Relevance Scorer (OpenAI-compatible / Ollama).
 *
 * Implements the exact same `ScoreCandidatesInBatchesInput -> BatchScoringOutcome`
 * contract as the cloud Decisions batch scorer, so BOTH flat scoring (<= 36) and
 * 2-stage hierarchical domain routing (500–1000+ principles) run 100% locally
 * with zero data leaving the machine, zero keywords, and zero embeddings.
 *
 * Contract:
 *   - Sends OpenAI-compatible `/v1/chat/completions` JSON requests (`temperature: 0`,
 *     `response_format: { type: 'json_object' }`) with bounded candidate batches
 *     (<= 12 candidates, <= 20,000 chars payload).
 *   - Strict runtime validation of `{ insufficient_context: boolean, scores: { c1: 0..1, ... } }`
 *     with zero `as` casts, zero retries, and zero repair loops.
 *   - Strict AbortSignal + integer-clamped `requestTimeoutMs` + `outerDeadlineAt`.
 *   - Surfaces transport failure codes (`ECONNREFUSED` / `ETIMEDOUT` / `ENOTFOUND`)
 *     and partial/degraded batch outcomes honestly (rc-9 / EP-03).
 */
import type { ActivatedPrinciple } from '@principles/core/runtime';
import {
  ADAPTIVE_SELECTION_LIMITS,
  boundText,
  type AdaptiveFailureCode,
} from './adaptive-selection.js';
import type {
  BatchScoringOutcome,
  ScoreCandidatesInBatchesInput,
} from './session-async-principle-selection.js';

export const DEFAULT_LOCAL_LLM_ENDPOINT = 'http://127.0.0.1:11434/v1/chat/completions';
export const DEFAULT_LOCAL_LLM_REQUEST_TIMEOUT_MS = 4000;

const SYSTEM_PROMPT = [
  'You are a strict relevance judge for software-engineering behavioral principles.',
  'Given the user instruction and a list of candidate principles (or domain cards) labeled c1..cN,',
  'return ONLY a JSON object with this exact schema:',
  '{"insufficient_context": boolean, "scores": {"c1": number, ...}}',
  'Rules:',
  '- Each score MUST be a finite number in [0, 1].',
  '- Score >= 0.7 only when the candidate directly prevents a concrete mistake or adds a required step for this task.',
  '- Score <= 0.3 when the candidate is unrelated or merely tangential.',
  '- Set "insufficient_context": true ONLY when the instruction is too vague to judge any candidate.',
  '- Do not include explanations, prose, or extra keys.',
].join('\n');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function formatCandidateText(principle: ActivatedPrinciple): string {
  const baseText = principle.text.replace(/\s+/gu, ' ').trim();
  const applicability = principle.applicability && principle.applicability.length > 0
    ? ` [适用场景: ${principle.applicability.join('; ')}]`
    : '';
  const combined = `${baseText}${applicability}`;
  const chars = Array.from(combined);
  if (chars.length <= ADAPTIVE_SELECTION_LIMITS.maxCandidateChars) return combined;
  return `${chars.slice(0, ADAPTIVE_SELECTION_LIMITS.maxCandidateChars - 1).join('')}…`;
}

function stripThinkAndFences(raw: string): string {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/giu, '').trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(withoutThink);
  return fenceMatch?.[1] ? fenceMatch[1].trim() : withoutThink;
}

interface ParsedLocalLlmBatch {
  readonly insufficientContext: boolean;
  readonly scoresByRef: ReadonlyMap<string, number>;
}

function parseLocalLlmResponse(
  rawBody: string,
  expectedRefs: readonly string[],
): { readonly ok: true; readonly parsed: ParsedLocalLlmBatch } | { readonly ok: false; readonly code: AdaptiveFailureCode } {
  let outer: unknown;
  try {
    outer = JSON.parse(rawBody);
  } catch {
    return { ok: false, code: 'SELECTION_OUTPUT_INVALID' };
  }
  if (!isRecord(outer)) return { ok: false, code: 'SELECTION_OUTPUT_INVALID' };

  // Support OpenAI-compatible `choices[0].message.content` AND Ollama native `message.content`.
  let content: unknown;
  if (Array.isArray(outer.choices) && outer.choices.length > 0) {
    const [firstChoice] = outer.choices;
    if (isRecord(firstChoice) && isRecord(firstChoice.message)) {
      ({ content } = firstChoice.message);
    }
  } else if (isRecord(outer.message)) {
    ({ content } = outer.message);
  }
  if (typeof content !== 'string' || content.trim().length === 0) {
    return { ok: false, code: 'SELECTION_OUTPUT_INVALID' };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(stripThinkAndFences(content));
  } catch {
    return { ok: false, code: 'SELECTION_OUTPUT_INVALID' };
  }
  if (!isRecord(payload)) return { ok: false, code: 'SELECTION_OUTPUT_INVALID' };

  if (typeof payload.insufficient_context !== 'boolean') {
    return { ok: false, code: 'SELECTION_OUTPUT_INVALID' };
  }
  const insufficientContext = payload.insufficient_context;
  if (insufficientContext) {
    return { ok: true, parsed: { insufficientContext: true, scoresByRef: new Map() } };
  }

  if (!isRecord(payload.scores)) {
    return { ok: false, code: 'SELECTION_OUTPUT_INVALID' };
  }

  const scoresByRef = new Map<string, number>();
  for (const ref of expectedRefs) {
    const value = payload.scores[ref];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      return { ok: false, code: 'DECISION_SCORE_INVALID' };
    }
    scoresByRef.set(ref, value);
  }
  return { ok: true, parsed: { insufficientContext: false, scoresByRef } };
}

function resolveBearerHeader(apiKeyEnv: string | undefined): Record<string, string> {
  if (!apiKeyEnv || apiKeyEnv.trim().length === 0) return {};
  const token = process.env[apiKeyEnv.trim()];
  if (!token || token.trim().length === 0) return {};
  return { Authorization: `Bearer ${token.trim()}` };
}

interface PreparedLocalBatch {
  readonly entries: readonly { readonly ref: string; readonly principle: ActivatedPrinciple; readonly text: string }[];
  readonly bodyJson: string;
}

function buildLocalLlmBatches(input: {
  readonly candidates: readonly ActivatedPrinciple[];
  readonly currentInstruction: string;
  readonly model: string;
}): { readonly batches: PreparedLocalBatch[]; readonly skippedCount: number } {
  const batches: PreparedLocalBatch[] = [];
  let skippedCount = 0;

  const packChunk = (slice: readonly ActivatedPrinciple[]): void => {
    if (slice.length === 0) return;
    const entries = slice.map((principle, idx) => ({
      ref: `c${idx + 1}`,
      principle,
      text: formatCandidateText(principle),
    }));
    const userPayload = JSON.stringify({
      currentInstruction: input.currentInstruction,
      candidates: entries.map(({ ref, text }) => ({ ref, text })),
    });
    if (userPayload.length + SYSTEM_PROMPT.length <= ADAPTIVE_SELECTION_LIMITS.maxPayloadChars) {
      const bodyJson = JSON.stringify({
        model: input.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPayload },
        ],
      });
      batches.push({ entries, bodyJson });
      return;
    }
    if (slice.length === 1) {
      skippedCount += 1;
      return;
    }
    const mid = Math.ceil(slice.length / 2);
    packChunk(slice.slice(0, mid));
    packChunk(slice.slice(mid));
  };

  for (let i = 0; i < input.candidates.length; i += ADAPTIVE_SELECTION_LIMITS.maxCandidates) {
    packChunk(input.candidates.slice(i, i + ADAPTIVE_SELECTION_LIMITS.maxCandidates));
  }
  return { batches, skippedCount };
}

/**
 * Scores candidate principles (or Stage 1 Domain Cards) via a local OpenAI-compatible
 * or Ollama small LLM endpoint with bounded concurrency and strict JSON validation.
 */
async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false }> {
  const rawLength = response.headers?.get?.('content-length');
  if (typeof rawLength === 'string') {
    const declaredBytes = Number(rawLength.trim());
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined);
      return { ok: false };
    }
  }
  const { body } = response;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { ok: false };
          }
          chunks.push(value);
        }
      }
      return { ok: true, text: Buffer.concat(chunks, totalBytes).toString('utf8') };
    } finally {
      reader.releaseLock();
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false };
  return { ok: true, text };
}

export async function scoreCandidatesWithLocalLlm(
  input: ScoreCandidatesInBatchesInput,
): Promise<BatchScoringOutcome> {
  const now = input.now ?? Date.now;
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const trimmedInstruction = input.currentInstruction.trim();
  if (!trimmedInstruction) {
    return {
      status: 'degraded',
      reason: 'empty_instruction',
      scores: new Map(),
      batchesTotal: 0,
      batchesSucceeded: 0,
      batchesFailed: 0,
      insufficientContextBatches: 0,
      failureCodes: [],
    };
  }
  if (input.signal?.aborted === true) {
    return {
      status: 'degraded',
      reason: 'aborted',
      scores: new Map(),
      batchesTotal: 0,
      batchesSucceeded: 0,
      batchesFailed: 0,
      insufficientContextBatches: 0,
      failureCodes: [],
    };
  }
  if (input.candidates.length === 0) {
    return {
      status: 'ok',
      reason: 'no_candidates',
      scores: new Map(),
      batchesTotal: 0,
      batchesSucceeded: 0,
      batchesFailed: 0,
      insufficientContextBatches: 0,
      failureCodes: [],
    };
  }

  const boundedInstruction = boundText(trimmedInstruction, ADAPTIVE_SELECTION_LIMITS.maxInputChars);
  const { batches, skippedCount } = buildLocalLlmBatches({
    candidates: input.candidates,
    currentInstruction: boundedInstruction,
    model: input.model.model,
  });

  if (batches.length === 0) {
    return {
      status: 'degraded',
      reason: 'payload_refused_all_batches',
      scores: new Map(),
      batchesTotal: skippedCount,
      batchesSucceeded: 0,
      batchesFailed: skippedCount,
      insufficientContextBatches: 0,
      failureCodes: ['INPUT_REFUSED'],
    };
  }

  const rawTimeout = typeof input.requestTimeoutMs === 'number' && Number.isFinite(input.requestTimeoutMs)
    ? input.requestTimeoutMs
    : DEFAULT_LOCAL_LLM_REQUEST_TIMEOUT_MS;
  const perRequestTimeoutMs = Math.max(100, Math.trunc(rawTimeout));
  const rawConcurrency = typeof input.maxConcurrency === 'number' && Number.isFinite(input.maxConcurrency)
    ? input.maxConcurrency
    : 4;
  const concurrency = Math.max(1, Math.min(Math.trunc(rawConcurrency), batches.length));
  const scores = new Map<string, number>();
  const failureCodes: AdaptiveFailureCode[] = [];
  let batchesSucceeded = 0;
  let batchesFailed = skippedCount;
  let insufficientContextBatches = 0;
  let nextIndex = 0;
  let cancelled = false;
  const aborted = (): boolean => input.signal?.aborted === true;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < batches.length) {
      if (aborted()) {
        cancelled = true;
        break;
      }
      const idx = nextIndex;
      nextIndex += 1;
      const batch = batches[idx];
      if (!batch) continue;

      const remainingOuterMs = input.outerDeadlineAt !== undefined
        ? Math.trunc(input.outerDeadlineAt - now())
        : perRequestTimeoutMs;
      if (remainingOuterMs <= 0) {
        batchesFailed += 1;
        failureCodes.push('TURN_DEADLINE_EXCEEDED');
        continue;
      }
      const effectiveTimeoutMs = Math.max(1, Math.min(perRequestTimeoutMs, remainingOuterMs));
      const controller = new AbortController();
      const onOuterAbort = () => controller.abort();
      input.signal?.addEventListener('abort', onOuterAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

      let bodyText: string;
      try {
        const response = await fetchImpl(input.model.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...resolveBearerHeader(input.model.apiKeyEnv),
          },
          body: batch.bodyJson,
          signal: controller.signal,
        });
        if (!response.ok) {
          await response.body?.cancel?.().catch(() => undefined);
          batchesFailed += 1;
          failureCodes.push('TRANSPORT_HTTP_ERROR');
          continue;
        }
        const boundedBody = await readBoundedResponseText(response, ADAPTIVE_SELECTION_LIMITS.maxResponseBytes);
        if (!boundedBody.ok) {
          batchesFailed += 1;
          failureCodes.push('SELECTION_OUTPUT_INVALID');
          continue;
        }
        bodyText = boundedBody.text;
      } catch {
        if (aborted()) {
          cancelled = true;
          batchesFailed += 1;
          break;
        }
        batchesFailed += 1;
        failureCodes.push(
          input.outerDeadlineAt !== undefined && now() >= input.outerDeadlineAt
            ? 'TURN_DEADLINE_EXCEEDED'
            : controller.signal.aborted
              ? 'SELECTION_EXPIRED'
              : 'TRANSPORT_FAILED',
        );
        continue;
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onOuterAbort);
      }

      if (aborted()) {
        cancelled = true;
        batchesFailed += 1;
        break;
      }
      if (Buffer.byteLength(bodyText, 'utf8') > ADAPTIVE_SELECTION_LIMITS.maxResponseBytes) {
        batchesFailed += 1;
        failureCodes.push('SELECTION_OUTPUT_INVALID');
        continue;
      }

      const parsed = parseLocalLlmResponse(
        bodyText,
        batch.entries.map((entry) => entry.ref),
      );
      if (!parsed.ok) {
        batchesFailed += 1;
        failureCodes.push(parsed.code);
        continue;
      }
      if (parsed.parsed.insufficientContext) {
        insufficientContextBatches += 1;
        continue;
      }
      batchesSucceeded += 1;
      for (const entry of batch.entries) {
        const score = parsed.parsed.scoresByRef.get(entry.ref);
        if (score !== undefined) {
          scores.set(entry.principle.activationId, score);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

  if (aborted()) cancelled = true;
  if (skippedCount > 0) failureCodes.push('INPUT_REFUSED');

  const batchesTotal = batches.length + skippedCount;
  if (cancelled) {
    return {
      status: 'degraded',
      reason: 'aborted',
      scores: new Map(),
      batchesTotal,
      batchesSucceeded,
      batchesFailed: batchesTotal - batchesSucceeded - insufficientContextBatches,
      insufficientContextBatches,
      failureCodes,
    };
  }
  if (insufficientContextBatches > 0 && batchesSucceeded === 0) {
    return {
      status: 'insufficient_context',
      reason: 'insufficient_context',
      scores: new Map(),
      batchesTotal,
      batchesSucceeded,
      batchesFailed,
      insufficientContextBatches,
      failureCodes,
    };
  }
  if (batchesSucceeded === 0) {
    return {
      status: 'degraded',
      reason: failureCodes[0] ?? 'all_batches_failed',
      scores: new Map(),
      batchesTotal,
      batchesSucceeded,
      batchesFailed,
      insufficientContextBatches,
      failureCodes,
    };
  }
  if (batchesFailed > 0 || insufficientContextBatches > 0) {
    return {
      status: 'partial',
      reason: batchesFailed > 0 ? 'partial_batch_failures' : 'partial_insufficient_context',
      scores,
      batchesTotal,
      batchesSucceeded,
      batchesFailed,
      insufficientContextBatches,
      failureCodes,
    };
  }
  return {
    status: 'ok',
    reason: 'scored_local_llm',
    scores,
    batchesTotal,
    batchesSucceeded,
    batchesFailed,
    insufficientContextBatches,
    failureCodes,
  };
}
