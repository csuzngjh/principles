import { ADAPTIVE_SELECTION_LIMITS, boundText, type AdaptiveFailureCode } from './adaptive-selection.js';
import type { BatchScoringOutcome, ScoreCandidatesInBatchesInput } from './session-async-principle-selection.js';

export function prepareScoringInstruction(input: ScoreCandidatesInBatchesInput): string | BatchScoringOutcome {
  const text = input.currentInstruction.trim();
  const reason = !text ? 'empty_instruction' : input.signal?.aborted ? 'aborted'
    : input.candidates.length === 0 ? 'no_candidates' : undefined;
  if (!reason) return boundText(text, ADAPTIVE_SELECTION_LIMITS.maxInputChars);
  return { status: reason === 'no_candidates' ? 'ok' : 'degraded', reason, scores: new Map(),
    batchesTotal: 0, batchesSucceeded: 0, batchesFailed: 0, insufficientContextBatches: 0, failureCodes: [] };
}

// Each transport owns its payload, cancellation and validation. Only complete
// responses can contribute scores. A cancelled wave never publishes its map.
export async function scoreBatches<T>(
  input: ScoreCandidatesInBatchesInput,
  {batches, skippedCount, concurrency, successReason}: {
    batches: readonly T[];
    skippedCount: number;
    concurrency: number;
    successReason: string;
  },
  score: (batch: T, scores: Map<string, number>) => Promise<'ok' | 'insufficient' | AdaptiveFailureCode | undefined>,
): Promise<BatchScoringOutcome> {
  const scores = new Map<string, number>();
  const failureCodes: AdaptiveFailureCode[] = [];
  const batchesTotal = batches.length + skippedCount;
  let batchesSucceeded = 0;
  let insufficientContextBatches = 0;
  let next = 0;
  async function worker() {
    while (next < batches.length && !input.signal?.aborted) {
      const batch = batches[next++];
      if (!batch) continue;
      const result = await score(batch, scores);
      if (result === 'ok') batchesSucceeded++;
      else if (result === 'insufficient') insufficientContextBatches++;
      else if (result) failureCodes.push(result);
    }
  }
  await Promise.all(Array.from({length:concurrency},worker));
  if (skippedCount) failureCodes.push('INPUT_REFUSED');
  const batchesFailed = batchesTotal - batchesSucceeded - insufficientContextBatches;
  const counts = {batchesTotal, batchesSucceeded, batchesFailed, insufficientContextBatches, failureCodes};
  if (!batches.length || input.signal?.aborted || !batchesSucceeded) {
    const reason = !batches.length ? 'payload_refused_all_batches' : input.signal?.aborted ? 'aborted'
      : insufficientContextBatches ? 'insufficient_context' : failureCodes[0] ?? 'all_batches_failed';
    return {...counts, scores:new Map(), status:reason === 'insufficient_context' ? 'insufficient_context' : 'degraded', reason};
  }
  if (batchesFailed || insufficientContextBatches) {
    return {...counts, scores, status:'partial', reason:batchesFailed ? 'partial_batch_failures' : 'partial_insufficient_context'};
  }
  return {...counts, scores, status:'ok', reason:successReason};
}
