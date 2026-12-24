/**
 * Phase 2 — Session-level asynchronous Decisions semantic principle selection.
 *
 * Keeps `before_prompt_build` strictly synchronous (<50ms) and preserves LLM
 * prompt-prefix KV caching across follow-up turns:
 *   - Synchronous hot-path read (`getCachedScoresForTurn`) costs ~0ms with
 *     zero I/O and plugs directly into `selectPromptDirectivesByTier`.
 *   - Asynchronous background refresh (`scheduleBackgroundRefresh`) runs off
 *     the hot path at session cold-start, corpus change, TTL/turn expiry, a
 *     partial entry older than `partialRetryMs`, or detected topic shift —
 *     never on short continuations ("继续", "好的") and never within
 *     `failureBackoffMs` of a failed wave on the same session + corpus.
 *   - A wave fired by expiry or retry rather than by a new task keeps the task
 *     context: on a short continuation it scores against the session's last
 *     substantive instruction (kept in memory only — bounded to 6,000 chars
 *     and `maxSessions` entries — and never diagnosed).
 *   - Cached scores are reused only while they cover what this turn could
 *     select; a directive that became placeable later is rescored
 *     (`coverage_gap`). A wave still running for a topic the user has left is
 *     cancelled when the already-cached topic is requested again, so it cannot
 *     overwrite the cache.
 *   - A wave is registered before it starts and is cancellable from its first
 *     moment; a cancelled wave commits nothing.
 *   - Reuses the single verified Decisions transport & protocol
 *     (`createDecisionSelector`, `buildDecisionRequest`, `ADAPTIVE_SELECTION_LIMITS`)
 *     in bounded parallel batches (<=12 candidates, <=20,000 chars each,
 *     auto-bisecting oversized batches).
 *   - A wave scores `scoringCandidates` only — the directives a score can
 *     change the fate of (never an Always-On principle, never a directive that
 *     cannot fit) — while `candidates` stays the cache identity. When nothing
 *     needs a score there is no wave (`nothing_to_score`).
 *   - Every failure or partial batch result is surfaced explicitly (rc-9);
 *     diagnostics never carry raw prompt text or credentials (rc-8).
 *
 * Data sent to Decisions — one JSON POST per batch, to the operator-configured
 * `model.endpoint`; the API key (value of the env var named by
 * `model.apiKeyEnv`) travels in the `Authorization: Bearer` header only:
 *   - `state.currentInstruction`: the instruction the wave scores against —
 *     the prompt text of THIS turn as the host forwarded it (`promptContent`),
 *     whitespace-normalized, cut at 6,000 chars. On an expiry/retry-driven
 *     refresh triggered by a bare continuation this is the session's last
 *     substantive instruction instead (see `resolveScoringInstruction`).
 *   - `state.candidates[]`: one `{ ref: "c<n>", text, digest }` per scored
 *     directive. `text` is the principle's directive text plus its
 *     applicability (` [适用场景: …]`), whitespace-normalized, cut at 600
 *     chars; `digest` is the artifact content sha256 (the sha256 of that text
 *     when the artifact has none).
 *   - `questions`: the fixed per-candidate relevance instructions and one
 *     "insufficient context" question; `model`, and `provider: { only:
 *     [provider], allow_fallbacks: false }` when a provider is configured.
 * Bounds: <=12 candidates and <=20,000 chars of `{ state, questions }` per
 * request; a larger batch is bisected and an instruction that overflows alone
 * is refused (`INPUT_REFUSED`).
 *
 * What the PUBLIC scorer can send beyond that: `priorMessages` and
 * `principleContext` when the caller passes them (the scorer forwards both).
 * What the production session-selection caller omits — i.e. what actually
 * leaves this host: the workspace path, session / turn ids, principle ids and
 * titles, activation metadata, prior conversation messages and
 * `principleContext`. Nothing is sent at all unless a caller opts in through
 * `sessionSelection` — no host adapter enables it.
 */
import type { ActivatedPrinciple } from '@principles/core/runtime';
import {
  ADAPTIVE_DECISION_CRITERIA,
  ADAPTIVE_DECISION_INSUFFICIENT_QUESTION,
  buildDecisionRequest,
  candidateQuestionId,
} from './adaptive-decision-protocol.js';
import {
  ADAPTIVE_SELECTION_LIMITS,
  boundText,
  createDecisionSelector,
  hash,
  type AdaptiveCandidate,
  type AdaptiveFailureCode,
  type AdaptiveSelectionModel,
} from './adaptive-selection.js';
import { isTrivialConfirmation } from './adaptive-skip-decision.js';
import {
  scoreCandidatesHierarchically,
  type HierarchicalRoutingMetrics,
  type HierarchicalRoutingOptions,
} from './hierarchical-principle-routing.js';
import { scoreCandidatesWithLocalLlm } from './local-llm-principle-scorer.js';
import {
  createSqliteSessionSelectionCacheStore,
  type SessionSelectionCacheStore,
} from './session-selection-cache-store.js';

export const SESSION_SELECTION_DEFAULTS = {
  /** Max concurrent Decisions POSTs per background refresh wave. */
  maxConcurrency: 4,
  /** Max cached sessions kept in memory (LRU eviction). */
  maxSessions: 64,
  /** Re-score after this many turns even without a topic shift. */
  maxTurnsPerCache: 10,
  /** Re-score after this wall-clock TTL even without a topic shift. */
  cacheTtlMs: 30 * 60 * 1000,
  /**
   * Prompts shorter than this count as continuations. The length is WEIGHTED: each Han / Kana /
   * Hangul character counts 2, every other character 1 (whitespace is ignored) — so the default
   * 12 is about 6 CJK characters or 12 Latin characters, not 12 characters of every script.
   */
  minTopicShiftPromptChars: 12,
  /** Default wall-clock budget for a full background batch wave. */
  backgroundWaveTimeoutMs: 6000,
  /**
   * A failed wave writes nothing to the cache, so every later turn would decide to refresh again.
   * After a failure on the same session + corpus, hold it for this long ("继续" included).
   */
  failureBackoffMs: 60 * 1000,
  /**
   * A partial entry keeps serving, but principles in the failed batches are withheld for as long
   * as it does (`unscored_while_scored_active`); let it be retried after this age instead of
   * waiting for the TTL or the turn cap.
   */
  partialRetryMs: 2 * 60 * 1000,
} as const;

const CONTINUATION_PHRASES: ReadonlySet<string> = new Set([
  '继续',
  '接着',
  '接着做',
  '按这个改',
  '按这个来',
  '按上面来',
  '确认',
  '同意',
  '可以',
  '行',
  '好',
  '好的',
  '没问题',
  '开始吧',
  '直接开始',
  'ok',
  'okay',
  'yes',
  'yep',
  'sure',
  'continue',
  'go ahead',
  'proceed',
  'do it',
  'looks good',
  'lgtm',
]);

/** The exact normalized candidate text the Decisions scorer sees (applicability included). */
function formatCandidateForScoring(principle: ActivatedPrinciple): string {
  const baseText = principle.text.replace(/\s+/gu, ' ').trim();
  const applicability = principle.applicability && principle.applicability.length > 0
    ? ` [适用场景: ${principle.applicability.join('; ')}]`
    : '';
  const combined = `${baseText}${applicability}`;
  if (combined.length <= ADAPTIVE_SELECTION_LIMITS.maxCandidateChars) {
    return combined;
  }
  if (baseText.length <= ADAPTIVE_SELECTION_LIMITS.maxCandidateChars) {
    return baseText;
  }
  return `${baseText.slice(0, ADAPTIVE_SELECTION_LIMITS.maxCandidateChars - 1)}…`;
}

/**
 * Deterministic fingerprint of the active candidate set (id + content sha). When an
 * artifact sha is absent, the hash covers the EXACT normalized text the scorer will
 * see (formatCandidateForScoring, applicability included), so a metadata-only change
 * invalidates the cache instead of serving stale scores.
 */
export function computePrincipleCorpusFingerprint(
  candidates: readonly ActivatedPrinciple[],
): string {
  const canonical = candidates
    .map((p) => `${p.activationId}:${p.principleId}:${p.artifactContentSha256 ?? hash(formatCandidateForScoring(p))}`)
    .sort()
    .join('\n');
  return hash(canonical);
}

/** Han / Kana / Hangul — scripts written without spaces between words (weighted 2x for structural length). */
const UNSEGMENTED_SCRIPT_CHAR_PATTERN = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/u;

export function isShortContinuation(prompt: string, minTopicChars: number = SESSION_SELECTION_DEFAULTS.minTopicShiftPromptChars): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return true;
  if (isTrivialConfirmation(trimmed)) return true;
  const normalized = trimmed
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim();
  if (CONTINUATION_PHRASES.has(normalized)) return true;
  // Purely structural check: punctuation/symbol-only inputs carry no substantive task.
  const withoutPunctuationOrWhitespace = trimmed.replace(/[\p{P}\p{S}\s]+/gu, '');
  if (withoutPunctuationOrWhitespace.length === 0) return true;
  // Length is weighted by script: an unsegmented-script character carries about twice the
  // information, so "修复登录页的样式问题" (10 chars) is a new task, not a continuation.
  const weightedLength = [...withoutPunctuationOrWhitespace].reduce(
    (sum, char) => sum + (UNSEGMENTED_SCRIPT_CHAR_PATTERN.test(char) ? 2 : 1),
    0,
  );
  return weightedLength < minTopicChars;
}

export interface SessionSelectionCacheEntry {
  readonly sessionKey: string;
  readonly corpusFingerprint: string;
  /**
   * Identity of the instruction these scores were produced against: the hash of the bounded
   * scoring instruction. Zero bag-of-words / keyword tokenization: cache identity and topic
   * shift detection rely strictly on structural length/continuation checks + instruction digest.
   */
  readonly anchorInstructionDigest: string;
  /** Activation ids this wave attempted; a missing score for one of them is a failure, not a gap. */
  readonly attemptedIds: ReadonlySet<string>;
  readonly anchorTurnId: string;
  readonly scores: ReadonlyMap<string, number>;
  readonly updatedAt: number;
  /**
   * Timestamp of the earliest unresolved partial gap still present in `attemptedIds \ scores`.
   * Preserved across same-anchor coverage-gap commits so scoring newcomers does not push back
   * `partialRetryMs` for candidates that already failed.
   */
  readonly partialSince?: number;
  readonly turnsServed: number;
  readonly status: 'ok' | 'partial';
}

export type SessionRefreshDecision =
  | { readonly refresh: true; readonly reason: 'cold_start' | 'corpus_changed' | 'ttl_expired' | 'turn_cap_reached' | 'partial_retry' | 'topic_shift' }
  | { readonly refresh: false; readonly reason: 'short_continuation' | 'same_topic_cached' | 'topic_shift_cooldown' | 'empty_prompt' };

export function shouldRefreshSessionSelection(input: {
  readonly currentInstruction: string;
  readonly corpusFingerprint: string;
  readonly cached?: SessionSelectionCacheEntry;
  readonly nowMs: number;
  readonly cacheTtlMs?: number;
  readonly maxTurnsPerCache?: number;
  readonly partialRetryMs?: number;
  readonly minTopicShiftPromptChars?: number;
  readonly topicShiftCooldownMs?: number;
}): SessionRefreshDecision {
  const trimmed = input.currentInstruction.trim();
  if (!trimmed) {
    return { refresh: false, reason: 'empty_prompt' };
  }
  const {cached} = input;
  if (!cached) {
    return { refresh: true, reason: 'cold_start' };
  }
  if (cached.corpusFingerprint !== input.corpusFingerprint) {
    return { refresh: true, reason: 'corpus_changed' };
  }
  const ttlMs = input.cacheTtlMs ?? SESSION_SELECTION_DEFAULTS.cacheTtlMs;
  if (input.nowMs - cached.updatedAt >= ttlMs) {
    return { refresh: true, reason: 'ttl_expired' };
  }
  const maxTurns = input.maxTurnsPerCache ?? SESSION_SELECTION_DEFAULTS.maxTurnsPerCache;
  if (cached.turnsServed >= maxTurns) {
    return { refresh: true, reason: 'turn_cap_reached' };
  }
  // A partial entry is served meanwhile, but its unscored principles stay withheld; retry it
  // once it is older than `partialRetryMs` — even on a short continuation, because the gap is
  // this session's own missing scores rather than anything the new prompt says.
  const partialRetryMs = input.partialRetryMs ?? SESSION_SELECTION_DEFAULTS.partialRetryMs;
  const partialAnchorAt = cached.partialSince ?? cached.updatedAt;
  if (cached.status === 'partial' && input.nowMs - partialAnchorAt >= partialRetryMs) {
    return { refresh: true, reason: 'partial_retry' };
  }
  const minTopicChars = input.minTopicShiftPromptChars ?? SESSION_SELECTION_DEFAULTS.minTopicShiftPromptChars;
  if (isShortContinuation(trimmed, minTopicChars)) {
    return { refresh: false, reason: 'short_continuation' };
  }
  // Zero-keyword, zero-embedding instruction identity comparison: same normalized bounded
  // instruction reuses cache; a distinct substantive instruction triggers async background
  // re-scoring while the current turn still serves cached scores synchronously in 0ms.
  const currentDigest = hash(boundText(trimmed, ADAPTIVE_SELECTION_LIMITS.maxInputChars));
  if (currentDigest === cached.anchorInstructionDigest) {
    return { refresh: false, reason: 'same_topic_cached' };
  }
  const cooldownMs = input.topicShiftCooldownMs ?? 0;
  if (cooldownMs > 0 && input.nowMs - cached.updatedAt < cooldownMs) {
    return { refresh: false, reason: 'topic_shift_cooldown' };
  }
  return { refresh: true, reason: 'topic_shift' };
}

function toAdaptiveCandidates(principles: readonly ActivatedPrinciple[]): AdaptiveCandidate[] {
  return principles.map((principle, index) => {
    const text = formatCandidateForScoring(principle);
    return {
      ref: `c${index + 1}`,
      text,
      digest: principle.artifactContentSha256 ?? hash(text),
      principle,
    };
  });
}

export interface ScoreCandidatesInBatchesInput {
  readonly candidates: readonly ActivatedPrinciple[];
  readonly currentInstruction: string;
  readonly priorMessages?: readonly { readonly text: string; readonly source: string; readonly index: number }[];
  readonly principleContext?: string;
  readonly model: AdaptiveSelectionModel;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  /**
   * Cancels the wave. It is observed directly — before a batch is claimed and before a batch
   * result is accepted — so it holds without `outerDeadlineAt` and against a transport that
   * answers with a valid body after the abort. A cancelled wave resolves `degraded` / `aborted`.
   */
  readonly signal?: AbortSignal;
  readonly outerDeadlineAt?: number;
  readonly requestTimeoutMs?: number;
  readonly maxConcurrency?: number;
}

export interface BatchScoringOutcome {
  /** `degraded` with reason `aborted` = the wave was cancelled: no batch result is committed. */
  readonly status: 'ok' | 'partial' | 'insufficient_context' | 'degraded';
  readonly reason: string;
  readonly scores: ReadonlyMap<string, number>;
  readonly batchesTotal: number;
  readonly batchesSucceeded: number;
  readonly batchesFailed: number;
  readonly insufficientContextBatches: number;
  readonly failureCodes: readonly AdaptiveFailureCode[];
  readonly routing?: HierarchicalRoutingMetrics;
}

interface PreparedBatch {
  readonly entries: readonly AdaptiveCandidate[];
  readonly body: ReturnType<typeof buildDecisionRequest> & { readonly ok: true };
}

/**
 * Splits candidates into Decisions-compliant batches (<= maxCandidates AND
 * <= maxPayloadChars). If a chunk still exceeds maxPayloadChars, recursively
 * bisects it until it fits or reaches size 1.
 */
function buildCompliantBatches(input: {
  readonly candidates: readonly ActivatedPrinciple[];
  readonly currentInstruction: string;
  readonly priorMessages: readonly { readonly text: string; readonly source: string; readonly index: number }[];
  readonly principleContext?: string;
  readonly model: AdaptiveSelectionModel;
}): { readonly batches: PreparedBatch[]; readonly skippedCount: number } {
  const batches: PreparedBatch[] = [];
  let skippedCount = 0;

  const packChunk = (slice: readonly ActivatedPrinciple[]): void => {
    if (slice.length === 0) return;
    const entries = toAdaptiveCandidates(slice);
    const buildWith = (withContext: boolean) => buildDecisionRequest({
      model: input.model.model,
      ...(input.model.provider !== undefined ? { provider: input.model.provider } : {}),
      currentInstruction: input.currentInstruction,
      priorMessages: input.priorMessages,
      candidates: entries.map(({ ref, text, digest }) => ({ ref, text, digest })),
      ...(withContext && input.principleContext !== undefined ? { principleContext: input.principleContext } : {}),
      maxPayloadChars: ADAPTIVE_SELECTION_LIMITS.maxPayloadChars,
    });
    let built = buildWith(true);
    // SPEC v1.1 §5.3 budget rule (same as the adaptive-selection production path): a
    // shared principleContext that alone overflows the payload cannot be fixed by
    // bisecting candidates — drop the WHOLE field and rebuild before splitting.
    if (!built.ok && input.principleContext !== undefined) {
      built = buildWith(false);
    }
    if (built.ok) {
      batches.push({ entries, body: built });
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
 * Scores an arbitrary number of situational principles (e.g. 20–300) against
 * the current task by running compliant Decisions batches with bounded
 * concurrency. Reuses `createDecisionSelector` for transport, credentials,
 * deadlines, and response validation.
 */
export async function scoreCandidatesInBatches(
  input: ScoreCandidatesInBatchesInput,
): Promise<BatchScoringOutcome> {
  const now = input.now ?? Date.now;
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

  // Same single source as the coordinator's remembered anchor: whitespace-normalized, cut at
  // maxInputChars — the documented shape of `state.currentInstruction`.
  const boundedInstruction = boundText(trimmedInstruction, ADAPTIVE_SELECTION_LIMITS.maxInputChars);
  // Bound EACH prior message like the adaptive-selection production path does: four
  // 6,000-char messages would otherwise refuse every batch on payload size alone.
  const priorMessages = (input.priorMessages ?? [])
    .slice(-ADAPTIVE_SELECTION_LIMITS.maxPriorMessages)
    .map((message) => ({
      ...message,
      text: boundText(message.text, ADAPTIVE_SELECTION_LIMITS.maxPriorMessageChars),
    }));

  const { batches, skippedCount } = buildCompliantBatches({
    candidates: input.candidates,
    currentInstruction: boundedInstruction,
    priorMessages,
    principleContext: input.principleContext,
    model: input.model,
  });

  if (batches.length === 0) {
    return {
      status: 'degraded',
      reason: 'payload_refused_all_batches',
      scores: new Map(),
      // Same accounting rule as the normal path: refused batches ARE batches.
      batchesTotal: batches.length + skippedCount,
      batchesSucceeded: 0,
      batchesFailed: skippedCount,
      insufficientContextBatches: 0,
      failureCodes: ['INPUT_REFUSED'],
    };
  }

  const concurrency = Math.max(1, Math.min(input.maxConcurrency ?? SESSION_SELECTION_DEFAULTS.maxConcurrency, batches.length));
  const scores = new Map<string, number>();
  const failureCodes: AdaptiveFailureCode[] = [];
  let batchesSucceeded = 0;
  let batchesFailed = skippedCount;
  let insufficientContextBatches = 0;
  let nextIndex = 0;
  let cancelled = false;
  // The selector only reads a caller signal through its deadline check, which needs
  // `outerDeadlineAt`; a plain signal must stop the wave here instead.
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
      const selector = createDecisionSelector({
        model: input.model,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
        now,
        ...(input.requestTimeoutMs !== undefined ? { requestTimeoutMs: input.requestTimeoutMs } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        ...(input.outerDeadlineAt !== undefined ? { outerDeadlineAt: input.outerDeadlineAt } : {}),
      });
      try {
        await selector.select({
          body: batch.body.body,
          questionIds: batch.body.questionIds,
          candidates: batch.entries,
        });
      } catch {
        const rep = selector.report();
        batchesFailed += 1;
        if (rep.failure) failureCodes.push(rep.failure);
        continue;
      }

      // A valid response that raced the abort is not a result of this wave any more.
      if (aborted()) {
        cancelled = true;
        batchesFailed += 1;
        break;
      }

      const rep = selector.report();
      const rawScores = rep.diagnostics.decision?.scores;
      if (!rawScores) {
        batchesFailed += 1;
        failureCodes.push('SELECTION_OUTPUT_INVALID');
        continue;
      }
      const insufficientScore = rawScores[ADAPTIVE_DECISION_INSUFFICIENT_QUESTION];
      if (
        typeof insufficientScore === 'number'
        && insufficientScore >= ADAPTIVE_DECISION_CRITERIA.insufficientThreshold
      ) {
        insufficientContextBatches += 1;
        continue;
      }
      batchesSucceeded += 1;
      for (const entry of batch.entries) {
        const score = rawScores[candidateQuestionId(entry.ref)];
        if (typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1) {
          scores.set(entry.principle.activationId, score);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

  // The signal can abort after the LAST batch: the per-iteration checks would not run again,
  // and the caller would get a transport code where the API promises `degraded` / `aborted`.
  if (aborted()) cancelled = true;

  // Skipped (payload-refused) candidates are failures too: record the code so a
  // partial result can distinguish them from transport/HTTP failures downstream.
  if (skippedCount > 0) failureCodes.push('INPUT_REFUSED');

  const batchesTotal = batches.length + skippedCount;
  if (cancelled) {
    // Nothing is committed for a cancelled wave; the batches it never got to are "not run",
    // reported as failed so the totals still add up — without double-counting the batches
    // already counted as `insufficientContextBatches`.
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
    reason: 'scored',
    scores,
    batchesTotal,
    batchesSucceeded,
    batchesFailed,
    insufficientContextBatches,
    failureCodes,
  };
}

export interface SessionSelectionDiagnostic {
  readonly sessionKey: string;
  readonly refreshReason: string;
  /**
   * `'discarded_*'` marks a wave whose result was thrown away: `shutdown` when `abortAll()`
   * cancelled it and nothing took its place, `corpus_drift` when a later scheduling decision
   * superseded it (a newer refresh on another corpus / topic, or the user returning to the
   * already-cached topic while it ran — told apart by `outcomeReason`).
   */
  readonly outcomeStatus:
    | BatchScoringOutcome['status']
    | 'discarded_corpus_drift'
    | 'discarded_shutdown';
  readonly outcomeReason: string;
  readonly batchesTotal: number;
  readonly batchesSucceeded: number;
  readonly batchesFailed: number;
  readonly scoredCount: number;
  /** Structured failure codes from the wave (payload-refused / transport / output-invalid)
   *  so subscribers can distinguish refusal classes without parsing reason strings. */
  readonly failureCodes: readonly AdaptiveFailureCode[];
  readonly durationMs: number;
  readonly routing?: HierarchicalRoutingMetrics;
}

export type CachedScoreLookupResult =
  | {
      readonly hit: true;
      readonly scores: ReadonlyMap<string, number>;
      readonly status: 'ok' | 'partial';
      readonly anchorTurnId: string;
    }
  | {
      readonly hit: false;
      readonly reason: 'cold_start' | 'corpus_changed' | 'expired';
    };

export interface SessionCoordinatorOptions {
  readonly now?: () => number;
  readonly maxSessions?: number;
  readonly cacheTtlMs?: number;
  readonly maxTurnsPerCache?: number;
  readonly minTopicShiftPromptChars?: number;
  readonly backgroundWaveTimeoutMs?: number;
  readonly maxConcurrency?: number;
  readonly failureBackoffMs?: number;
  readonly partialRetryMs?: number;
  /** Minimum elapsed ms before a distinct instruction triggers a topic_shift refresh (0 = disabled). */
  readonly topicShiftCooldownMs?: number;
  /** Opaque scorer identity (backend + model + endpoint) mixed into the cache corpus fingerprint. */
  readonly scorerIdentity?: string;
  /**
   * Optional cross-process SQLite persistence for short-lived host hook
   * subprocesses (Codex, WorkBuddy). Pass `true` to use the canonical
   * `<workspaceDir>/.state/session-selection-cache.db` store, or pass a
   * custom `SessionSelectionCacheStore` instance.
   */
  readonly persistentCache?: SessionSelectionCacheStore | boolean;
  /** Optional 2-stage hierarchical routing parameters for large (500–1000+) principle corpora. */
  readonly routing?: HierarchicalRoutingOptions;
  /**
   * Scoring backend: `'decisions'` (cloud Decisions API, default) or `'local_llm'`
   * (pure local OpenAI-compatible / Ollama small LLM). Both share the exact same
   * 2-stage hierarchical routing and SQLite session cache.
   */
  readonly scorerBackend?: 'decisions' | 'local_llm';
  readonly onDiagnostic?: (diagnostic: SessionSelectionDiagnostic) => void;
}

/** A wave cancelled before it started: nothing was built, sent or scored. */
const NOT_STARTED_OUTCOME: BatchScoringOutcome = {
  status: 'degraded',
  reason: 'aborted_before_start',
  scores: new Map(),
  batchesTotal: 0,
  batchesSucceeded: 0,
  batchesFailed: 0,
  insufficientContextBatches: 0,
  failureCodes: [],
};

/**
 * Bounded in-memory coordinator for session-level asynchronous Decisions
 * scoring. Synchronous lookups take <1ms; background refreshes coalesce only
 * same-topic in-flight waves per `(sessionKey, corpusFingerprint)` (a diverged
 * topic replaces the wave instead of piggybacking on it) and never block
 * `before_prompt_build`.
 */
export class SessionPrincipleSelectionCoordinator {
  private readonly cache = new Map<string, SessionSelectionCacheEntry>();
  private readonly inflight = new Map<string, {
    readonly corpusFingerprint: string;
    /** Digest of the wave's bounded anchor instruction, for same-corpus coalescing checks. */
    readonly anchorInstructionDigest: string;
    /** Activation ids the wave is scoring: a request coalesces only if they cover its candidates. */
    readonly scoredIds: ReadonlySet<string>;
    readonly controller: AbortController;
    readonly promise: Promise<void>;
  }>();
  /** Last FAILED wave per session key: a failed wave caches nothing, so without this every turn re-fires it. */
  private readonly failures = new Map<string, { readonly corpusFingerprint: string; readonly at: number }>();
  /** Controllers aborted by abortAll(): their discard diagnostics say "shutdown", not "newer refresh". */
  private readonly shutdownAborts = new WeakSet<AbortController>();
  /** Controllers aborted because a later turn asked for the already-cached topic instead. */
  private readonly cacheHitAborts = new WeakSet<AbortController>();
  /** Monotonic counter bumped by abortAll() so a shutdown inside an abort listener stops replacement registration. */
  private shutdownEpoch = 0;
  /**
   * Last substantive instruction per session key (bounded like the cache, never
   * diagnosed): a wave fired by expiry or retry on a bare continuation scores against it. It is
   * the user's task, not a property of the principle corpus, so it outlives a corpus change.
   */
  private readonly anchors = new Map<string, string>();
  private readonly now: () => number;
  private readonly maxSessions: number;
  private readonly cacheTtlMs: number;
  private readonly maxTurnsPerCache: number;
  private readonly minTopicShiftPromptChars: number;
  private readonly backgroundWaveTimeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly failureBackoffMs: number;
  private readonly partialRetryMs: number;
  private readonly topicShiftCooldownMs: number;
  private readonly scorerIdentity?: string;
  private readonly cacheStore?: SessionSelectionCacheStore;
  private readonly routing?: HierarchicalRoutingOptions;
  private readonly scorerBackend: 'decisions' | 'local_llm';
  private readonly onDiagnostic?: (diagnostic: SessionSelectionDiagnostic) => void;

  constructor(options: SessionCoordinatorOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxSessions = Math.max(1, options.maxSessions ?? SESSION_SELECTION_DEFAULTS.maxSessions);
    this.cacheTtlMs = options.cacheTtlMs ?? SESSION_SELECTION_DEFAULTS.cacheTtlMs;
    this.maxTurnsPerCache = options.maxTurnsPerCache ?? SESSION_SELECTION_DEFAULTS.maxTurnsPerCache;
    this.minTopicShiftPromptChars = options.minTopicShiftPromptChars ?? SESSION_SELECTION_DEFAULTS.minTopicShiftPromptChars;
    this.backgroundWaveTimeoutMs = options.backgroundWaveTimeoutMs ?? SESSION_SELECTION_DEFAULTS.backgroundWaveTimeoutMs;
    this.maxConcurrency = options.maxConcurrency ?? SESSION_SELECTION_DEFAULTS.maxConcurrency;
    this.failureBackoffMs = options.failureBackoffMs ?? SESSION_SELECTION_DEFAULTS.failureBackoffMs;
    this.partialRetryMs = options.partialRetryMs ?? SESSION_SELECTION_DEFAULTS.partialRetryMs;
    this.topicShiftCooldownMs = Math.max(0, options.topicShiftCooldownMs ?? 0);
    this.scorerIdentity = options.scorerIdentity;
    this.cacheStore = options.persistentCache === true
      ? createSqliteSessionSelectionCacheStore()
      : options.persistentCache && typeof options.persistentCache === 'object'
        ? options.persistentCache
        : undefined;
    this.routing = options.routing;
    this.scorerBackend = options.scorerBackend ?? 'decisions';
    this.onDiagnostic = options.onDiagnostic;
  }

  static makeSessionKey(workspaceDir: string, sessionId: string): string {
    // Unambiguous two-field encoding: a '::'-joined string collides when a POSIX
    // workspace path itself contains '::' (('/work::archive','s1') and
    // ('/work','archive::s1') would share one cache entry and leak scores).
    return JSON.stringify([workspaceDir, sessionId]);
  }

  private effectiveCorpusFingerprint(rawFingerprint: string): string {
    return this.scorerIdentity ? hash(`${rawFingerprint}\0${this.scorerIdentity}`) : rawFingerprint;
  }

  private hydrateFromStore(workspaceDir: string, sessionId: string, key: string): SessionSelectionCacheEntry | undefined {
    const existing = this.cache.get(key);
    if (existing) return existing;
    if (!this.cacheStore) return undefined;
    const persisted = this.cacheStore.read(workspaceDir, sessionId);
    if (!persisted) return undefined;
    const hydrated: SessionSelectionCacheEntry = {
      sessionKey: key,
      corpusFingerprint: persisted.corpusFingerprint,
      anchorInstructionDigest: persisted.anchorInstructionDigest,
      attemptedIds: persisted.attemptedIds,
      anchorTurnId: persisted.anchorTurnId,
      scores: persisted.scores,
      updatedAt: persisted.updatedAt,
      ...(persisted.partialSince !== undefined ? { partialSince: persisted.partialSince } : {}),
      turnsServed: persisted.turnsServed,
      status: persisted.status,
    };
    this.putCacheEntry(hydrated);
    if (persisted.anchorInstruction && !this.anchors.has(key)) {
      this.rememberAnchor(key, persisted.anchorInstruction);
    }
    return hydrated;
  }

  /**
   * Synchronous hot-path lookup (L1 RAM ~0ms, optional L2 SQLite <2ms on cross-process
   * miss). Increments `turnsServed` on hit and enforces LRU ordering. Never returns scores
   * for a drifted corpus.
   */
  getCachedScoresForTurn(input: {
    readonly workspaceDir: string;
    readonly sessionId: string;
    readonly corpusFingerprint: string;
  }): CachedScoreLookupResult {
    const key = SessionPrincipleSelectionCoordinator.makeSessionKey(input.workspaceDir, input.sessionId);
    const entry = this.hydrateFromStore(input.workspaceDir, input.sessionId, key);
    if (!entry) return { hit: false, reason: 'cold_start' };
    if (entry.corpusFingerprint !== this.effectiveCorpusFingerprint(input.corpusFingerprint)) {
      this.cache.delete(key);
      this.cacheStore?.delete(input.workspaceDir, input.sessionId);
      return { hit: false, reason: 'corpus_changed' };
    }
    if (this.now() - entry.updatedAt >= this.cacheTtlMs) {
      this.cache.delete(key);
      this.cacheStore?.delete(input.workspaceDir, input.sessionId);
      return { hit: false, reason: 'expired' };
    }
    // Refresh LRU position + bump turnsServed.
    this.cache.delete(key);
    this.cache.set(key, { ...entry, turnsServed: entry.turnsServed + 1 });
    this.cacheStore?.incrementTurnsServed(input.workspaceDir, input.sessionId);
    return {
      hit: true,
      scores: entry.scores,
      status: entry.status,
      anchorTurnId: entry.anchorTurnId,
    };
  }

  /**
   * Decides whether a background refresh is needed and, if so, starts ONE
   * non-blocking batch scoring wave (coalescing duplicate in-flight requests
   * for the same session + corpus).
   */
  scheduleBackgroundRefresh(input: {
    readonly workspaceDir: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly currentInstruction: string;
    readonly priorMessages?: readonly { readonly text: string; readonly source: string; readonly index: number }[];
    readonly principleContext?: string;
    /** The whole active corpus. It is the cache identity (fingerprint, backoff scope) whether or not it is scored. */
    readonly candidates: readonly ActivatedPrinciple[];
    /**
     * The candidates a score can change the fate of. Defaults to `candidates`. Only these are
     * SENT to Decisions; `candidates` still keys the cache.
     */
    readonly scoringCandidates?: readonly ActivatedPrinciple[];
    readonly model: AdaptiveSelectionModel;
    readonly fetchImpl?: typeof fetch;
    readonly requestTimeoutMs?: number;
    /** Absolute deadline supplied by a synchronous subprocess host, if any. */
    readonly outerDeadlineAt?: number;
  }): { readonly scheduled: boolean; readonly reason: string } {
    const key = SessionPrincipleSelectionCoordinator.makeSessionKey(input.workspaceDir, input.sessionId);
    const existing = this.hydrateFromStore(input.workspaceDir, input.sessionId, key);
    const corpusFingerprint = this.effectiveCorpusFingerprint(computePrincipleCorpusFingerprint(input.candidates));
    const isSubstantiveInstruction = !isShortContinuation(input.currentInstruction, this.minTopicShiftPromptChars);
    const rememberedBeforeSchedule = this.anchors.get(key);
    // Record the session's substantive task BEFORE any early return: a turn with nothing
    // scoreable (all Always-On, or nothing that fits) still tells the session what the user
    // is doing, and a later continuation must not score against an older task.
    const scoringInstruction = this.resolveScoringInstruction(key, input.currentInstruction);
    const instructionDigest = hash(scoringInstruction);
    // Nothing a score could change → no wave: never a request, never an empty "ok" cache entry,
    // and never a reason to cancel a wave that IS scoring something for this session.
    const scoringCandidates = input.scoringCandidates ?? input.candidates;
    if (scoringCandidates.length === 0) {
      return { scheduled: false, reason: 'nothing_to_score' };
    }
    // One snapshot for the whole turn: the in-flight coverage record and the request must be
    // built from the same array, or a caller that mutates its own array between schedule and
    // the microtask would desynchronise them.
    const snapshot = [...scoringCandidates];
    const decision = shouldRefreshSessionSelection({
      currentInstruction: input.currentInstruction,
      corpusFingerprint,
      cached: existing,
      nowMs: this.now(),
      cacheTtlMs: this.cacheTtlMs,
      maxTurnsPerCache: this.maxTurnsPerCache,
      partialRetryMs: this.partialRetryMs,
      minTopicShiftPromptChars: this.minTopicShiftPromptChars,
      topicShiftCooldownMs: this.topicShiftCooldownMs,
    });

    // Scores are reused only while they COVER what this turn could select. A directive that
    // became placeable after the cache was written has no score and would stay withheld until
    // the TTL; rescore instead — the new entry is a superset, so this costs one wave, not one
    // per turn. A short continuation is checked too (the remembered task is there to score
    // against). For a PARTIAL entry only the never-attempted candidates are a gap: candidates
    // the wave did ask for are failures, and re-firing them every turn is what `partialRetryMs`
    // / the backoff exist to hold.
    const coverageGap = !decision.refresh
      && (decision.reason === 'same_topic_cached' || decision.reason === 'short_continuation')
      && existing !== undefined
      && snapshot.some((principle) => !existing.scores.has(principle.activationId)
        && !existing.attemptedIds.has(principle.activationId));
    const reason = coverageGap ? 'coverage_gap' : decision.reason;

    if (!decision.refresh && !coverageGap) {
      // The cache already serves this prompt's topic. A wave still running for a DIFFERENT topic
      // (the user turned away and came back before it landed) must not overwrite it: cancel that
      // wave and keep the cached scores — nothing is re-sent.
      if (decision.reason === 'same_topic_cached') {
        this.cancelDivergedInflight(key, corpusFingerprint, instructionDigest);
      }
      return { scheduled: false, reason };
    }

    // A short-lived host can already have spent its remaining budget on Native work.
    // Keep existing scores, and never start a transport or cancel a running wave merely
    // to register an already-expired replacement.
    if (input.outerDeadlineAt !== undefined && input.outerDeadlineAt <= this.now()) {
      return { scheduled: false, reason: 'host_deadline_exceeded' };
    }

    // A failed (or fully failed retry) wave left no cache entry behind, so the decision above is
    // the same "refresh" on every turn. Hold the session for a while instead of re-firing it —
    // observable through the receipt's `refreshReason`. A different corpus never failed.
    const failed = this.failures.get(key);
    if (failed !== undefined && failed.corpusFingerprint === corpusFingerprint
      && this.now() - failed.at < this.failureBackoffMs) {
      return { scheduled: false, reason: 'failure_backoff' };
    }

    const currentInflight = this.inflight.get(key);
    if (currentInflight) {
      const sameCorpus = currentInflight.corpusFingerprint === corpusFingerprint;
      const sameTopic = currentInflight.anchorInstructionDigest === instructionDigest;
      // …And only when the wave scores every directive this turn could select: one that started
      // with a smaller placeable set would land without this turn's newcomer. A wave's anchor is
      // always the session's remembered task, so "continue" after a topic move re-scores that
      // topic with the fuller set instead of piggybacking on a wave that misses it.
      const coversRequest = snapshot.every((principle) => currentInflight.scoredIds.has(principle.activationId));
      if (sameCorpus && sameTopic && coversRequest) {
        return { scheduled: false, reason: 'inflight_coalesced' };
      }
      // Unregister BEFORE notifying: a transport that re-schedules from its abort listener must
      // register its own wave instead of being deleted by the outer cancel. If the abort
      // listener registered a wave during the abort, cancel THAT wave instead of overwriting
      // its registration with the replacement.
      const epochBeforeAbort = this.shutdownEpoch;
      this.inflight.delete(key);
      currentInflight.controller.abort();
      let hadReentrantRegistration = false;
      for (let guard = 0; guard < 8; guard += 1) {
        const registeredDuringAbort = this.inflight.get(key);
        if (registeredDuringAbort === undefined) break;
        hadReentrantRegistration = true;
        this.inflight.delete(key);
        registeredDuringAbort.controller.abort();
      }
      if (this.shutdownEpoch !== epochBeforeAbort) {
        return { scheduled: false, reason: 'aborted_by_shutdown' };
      }
      if (hadReentrantRegistration) {
        if (isSubstantiveInstruction) {
          this.rememberAnchor(key, scoringInstruction);
        } else if (rememberedBeforeSchedule !== undefined) {
          this.rememberAnchor(key, rememberedBeforeSchedule);
        } else {
          this.anchors.delete(key);
        }
      }
    }

    const startedAt = this.now();
    const sameAnchorAtSchedule = existing !== undefined
      && existing.corpusFingerprint === corpusFingerprint
      && existing.anchorInstructionDigest === instructionDigest
      && startedAt - existing.updatedAt < this.cacheTtlMs;
    // On a same-anchor coverage gap, send only the never-attempted newcomers so failed
    // candidates from a partial entry still wait for `partialRetryMs` instead of re-firing early.
    const candidatesToScore = coverageGap && sameAnchorAtSchedule
      ? snapshot.filter((principle) =>
        !existing.scores.has(principle.activationId)
        && !existing.attemptedIds.has(principle.activationId))
      : snapshot;
    const inflightCoveredIds = coverageGap && sameAnchorAtSchedule
      ? new Set([
        ...existing.scores.keys(),
        ...existing.attemptedIds,
        ...candidatesToScore.map((principle) => principle.activationId),
      ])
      : new Set(snapshot.map((principle) => principle.activationId));

    const controller = new AbortController();
    const outerDeadlineAt = Math.min(startedAt + this.backgroundWaveTimeoutMs, input.outerDeadlineAt ?? Infinity);

    // Register the wave BEFORE anything can run, and start it in a microtask.
    // scoreCandidatesInBatches works synchronously up to its first await (batch building, the
    // first fetch): called inline, a request would leave — and a synchronously re-entrant
    // abortAll() would find nothing to cancel — before this.inflight knows about the wave.
    const promise = Promise.resolve()
      .then(() => (controller.signal.aborted ? NOT_STARTED_OUTCOME : scoreCandidatesHierarchically({
        candidates: candidatesToScore,
        currentInstruction: scoringInstruction,
        priorMessages: input.priorMessages,
        principleContext: input.principleContext,
        model: input.model,
        fetchImpl: input.fetchImpl,
        now: this.now,
        signal: controller.signal,
        outerDeadlineAt,
        requestTimeoutMs: input.requestTimeoutMs,
        maxConcurrency: this.maxConcurrency,
        routing: this.routing,
        scoreFlat: this.scorerBackend === 'local_llm' ? scoreCandidatesWithLocalLlm : scoreCandidatesInBatches,
      })))
      .then((outcome) => {
        const finishedAt = this.now();
        const active = this.inflight.get(key);
        // Ownership is read BEFORE the registration is removed: a wave whose slot was replaced
        // while it ran (a transport re-scheduling from its own abort listener) must not commit.
        const ownsRegistration = active !== undefined && active.controller === controller;
        if (ownsRegistration) {
          this.inflight.delete(key);
        }
        if (controller.signal.aborted) {
          // Three ways a wave is thrown away, told apart by its reason: a clean shutdown, the
          // user returning to the already-cached topic, a newer refresh on another corpus/topic.
          const byShutdown = this.shutdownAborts.has(controller);
          this.emitDiagnostic({
            sessionKey: key,
            refreshReason: reason,
            outcomeStatus: byShutdown ? 'discarded_shutdown' : 'discarded_corpus_drift',
            outcomeReason: byShutdown
              ? 'aborted_by_shutdown'
              : this.cacheHitAborts.has(controller) ? 'aborted_by_cached_topic' : 'aborted_by_newer_refresh',
            batchesTotal: outcome.batchesTotal,
            batchesSucceeded: outcome.batchesSucceeded,
            batchesFailed: outcome.batchesFailed,
            scoredCount: outcome.scores.size,
            failureCodes: outcome.failureCodes,
            durationMs: Math.max(0, finishedAt - startedAt),
          });
          return;
        }
        // A wave whose registration was replaced while it ran (a transport re-scheduling from
        // its own abort listener) must not commit: the registration, not the promise, is what
        // says this wave is still the session's wave.
        if (!ownsRegistration) {
          this.emitDiagnostic({
            sessionKey: key,
            refreshReason: reason,
            outcomeStatus: 'discarded_corpus_drift',
            outcomeReason: 'aborted_by_newer_refresh',
            batchesTotal: outcome.batchesTotal,
            batchesSucceeded: outcome.batchesSucceeded,
            batchesFailed: outcome.batchesFailed,
            scoredCount: outcome.scores.size,
            failureCodes: outcome.failureCodes,
            durationMs: Math.max(0, finishedAt - startedAt),
          });
          return;
        }
        if (outcome.status === 'ok' || outcome.status === 'partial') {
          // A usable result ends any backoff for this session (a later corpus flip back must
          // not be held by a failure that no longer describes reality).
          this.failures.delete(key);
          // Same anchor identity (same corpus, same scoring instruction, and previous entry
          // still within TTL) → keep the scores AND attempt records already held for directives
          // this wave did not re-score; an expired entry or a new anchor is never resurrected.
          const previous = this.cache.get(key);
          const previousStillFresh = previous !== undefined
            && startedAt - previous.updatedAt < this.cacheTtlMs
            && finishedAt - previous.updatedAt < this.cacheTtlMs;
          const sameAnchor = previousStillFresh
            && previous.corpusFingerprint === corpusFingerprint
            && previous.anchorInstructionDigest === instructionDigest
            && reason !== 'ttl_expired';
          const scores = sameAnchor ? new Map([...previous.scores, ...outcome.scores]) : outcome.scores;
          const attemptedIds = sameAnchor
            ? new Set([...previous.attemptedIds, ...candidatesToScore.map((p) => p.activationId)])
            : new Set(candidatesToScore.map((p) => p.activationId));
          let hasUnscoredAttempted = false;
          for (const id of attemptedIds) {
            if (!scores.has(id)) {
              hasUnscoredAttempted = true;
              break;
            }
          }
          const mergedStatus: 'ok' | 'partial' =
            outcome.status === 'partial' || hasUnscoredAttempted ? 'partial' : 'ok';
          const preservePreviousPartialSince = sameAnchor
            && previous.status === 'partial'
            && reason !== 'partial_retry';
          const partialSince = mergedStatus === 'partial'
            ? (preservePreviousPartialSince ? (previous.partialSince ?? previous.updatedAt) : finishedAt)
            : undefined;
          const nextEntry: SessionSelectionCacheEntry = {
            sessionKey: key,
            corpusFingerprint,
            anchorInstructionDigest: instructionDigest,
            attemptedIds,
            anchorTurnId: input.turnId,
            scores,
            updatedAt: finishedAt,
            ...(partialSince !== undefined ? { partialSince } : {}),
            turnsServed: 0,
            status: mergedStatus,
          };
          this.putCacheEntry(nextEntry);
          this.cacheStore?.write({
            workspaceDir: input.workspaceDir,
            sessionId: input.sessionId,
            record: {
              corpusFingerprint: nextEntry.corpusFingerprint,
              anchorInstructionDigest: nextEntry.anchorInstructionDigest,
              anchorTurnId: nextEntry.anchorTurnId,
              scores: nextEntry.scores,
              attemptedIds: nextEntry.attemptedIds,
              updatedAt: nextEntry.updatedAt,
              ...(nextEntry.partialSince !== undefined ? { partialSince: nextEntry.partialSince } : {}),
              turnsServed: nextEntry.turnsServed,
              status: nextEntry.status,
              ...(this.anchors.get(key) !== undefined ? { anchorInstruction: this.anchors.get(key) } : {}),
            },
            maxSessions: this.maxSessions,
            // The host may be about to terminate its synchronous hook. A locked cache
            // is best-effort: do not spend the remaining Native reserve on SQLite.
            ...(input.outerDeadlineAt !== undefined ? { busyTimeoutMs: 0 } : {}),
          });
        } else {
          this.recordFailure(key, corpusFingerprint, finishedAt);
        }
        this.emitDiagnostic({
          sessionKey: key,
          refreshReason: reason,
          outcomeStatus: outcome.status,
          outcomeReason: outcome.reason,
          batchesTotal: outcome.batchesTotal,
          batchesSucceeded: outcome.batchesSucceeded,
          batchesFailed: outcome.batchesFailed,
          scoredCount: outcome.scores.size,
          failureCodes: outcome.failureCodes,
          durationMs: Math.max(0, finishedAt - startedAt),
          ...(outcome.routing !== undefined ? { routing: outcome.routing } : {}),
        });
      })
      .catch(() => {
        const active = this.inflight.get(key);
        if (active?.controller === controller) {
          this.inflight.delete(key);
        }
        // A wave that was cancelled (newer corpus, shutdown) says nothing about the endpoint.
        if (!controller.signal.aborted) this.recordFailure(key, corpusFingerprint, this.now());
        this.emitDiagnostic({
          sessionKey: key,
          refreshReason: reason,
          outcomeStatus: 'degraded',
          outcomeReason: 'unexpected_background_error',
          batchesTotal: 0,
          batchesSucceeded: 0,
          batchesFailed: 0,
          scoredCount: 0,
          failureCodes: [],
          durationMs: Math.max(0, this.now() - startedAt),
        });
      });

    this.inflight.set(key, {
      corpusFingerprint,
      anchorInstructionDigest: instructionDigest,
      scoredIds: inflightCoveredIds,
      controller,
      promise,
    });
    return { scheduled: true, reason };
  }

  /** Wait for an in-flight refresh on a session (primarily for deterministic tests). */
  async flush(workspaceDir: string, sessionId: string): Promise<void> {
    const key = SessionPrincipleSelectionCoordinator.makeSessionKey(workspaceDir, sessionId);
    const active = this.inflight.get(key);
    if (active) await active.promise;
  }

  /** Cancel all in-flight background refreshes (clean shutdown). */
  abortAll(): void {
    this.shutdownEpoch += 1;
    for (const active of this.inflight.values()) {
      this.shutdownAborts.add(active.controller);
      active.controller.abort();
    }
    this.inflight.clear();
    this.failures.clear();
  }

  private putCacheEntry(entry: SessionSelectionCacheEntry): void {
    this.cache.delete(entry.sessionKey);
    this.cache.set(entry.sessionKey, entry);
    while (this.cache.size > this.maxSessions) {
      const oldestKey = this.cache.keys().next().value;
      if (typeof oldestKey === 'string') {
        this.cache.delete(oldestKey);
      } else {
        break;
      }
    }
  }

  /**
   * Diagnostic emission is contained: a throwing subscriber must never turn a
   * completed wave into a reported failure, re-emit a second outcome, or reject
   * flush() after the cache was already written.
   */
  private emitDiagnostic(diagnostic: SessionSelectionDiagnostic): void {
    try {
      const returned: unknown = this.onDiagnostic?.(diagnostic);
      // An `async` subscriber is assignable to the `=> void` option type, but its rejection is
      // not caught by this try/catch and would surface as an unhandledRejection. Contain it
      // without waiting for the subscriber: flush() tracks the wave, not its observers.
      if (returned !== undefined) void Promise.resolve(returned).catch(() => undefined);
    } catch {
      // Contained by design; the wave's own outcome stays authoritative.
    }
  }

  /**
   * Cancels the session's running wave when it serves another topic than the one being served
   * from cache; a wave on the same topic is left alone.
   */
  private cancelDivergedInflight(
    key: string,
    corpusFingerprint: string,
    anchorInstructionDigest: string,
  ): boolean {
    const currentInflight = this.inflight.get(key);
    if (
      !currentInflight
      || (currentInflight.corpusFingerprint === corpusFingerprint
        && currentInflight.anchorInstructionDigest === anchorInstructionDigest)
    ) {
      return false;
    }
    this.cacheHitAborts.add(currentInflight.controller);
    // Unregister BEFORE notifying: a transport that re-schedules from its abort listener must
    // register its own wave instead of being deleted by the outer cancel.
    this.inflight.delete(key);
    currentInflight.controller.abort();
    return true;
  }

  /**
   * The instruction a wave scores against. A substantive prompt is the anchor and is remembered
   * for the session; a short continuation ("继续") reuses the remembered anchor of the same
   * corpus, because on its own it carries no task to score against.
   */
  private resolveScoringInstruction(key: string, currentInstruction: string): string {
    if (isShortContinuation(currentInstruction, this.minTopicShiftPromptChars)) {
      return this.anchors.get(key) ?? currentInstruction;
    }
    const instruction = boundText(currentInstruction, ADAPTIVE_SELECTION_LIMITS.maxInputChars);
    this.rememberAnchor(key, instruction);
    return instruction;
  }

  private rememberAnchor(key: string, instruction: string): void {
    // Re-insert so the bound below evicts the least recently anchored session first.
    this.anchors.delete(key);
    this.anchors.set(key, instruction);
    while (this.anchors.size > this.maxSessions) {
      const oldestKey = this.anchors.keys().next().value;
      if (typeof oldestKey === 'string') {
        this.anchors.delete(oldestKey);
      } else {
        break;
      }
    }
  }

  private recordFailure(key: string, corpusFingerprint: string, at: number): void {
    // Re-insert so Map order stays "least recently failed first" for the bound below.
    this.failures.delete(key);
    this.failures.set(key, { corpusFingerprint, at });
    while (this.failures.size > this.maxSessions) {
      const oldestKey = this.failures.keys().next().value;
      if (typeof oldestKey === 'string') {
        this.failures.delete(oldestKey);
      } else {
        break;
      }
    }
  }
}
