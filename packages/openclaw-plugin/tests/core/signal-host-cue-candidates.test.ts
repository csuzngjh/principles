/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 phase 2A — OpenClaw host characterization,
 * re-pinned after the §6.2.2 switch (phase 2C, Owner-approved 2026-12-19).
 *
 * The host's Stage-1 output carries the §3.1 candidates AND the candidate-only
 * routing: every valid hit is a confirmation candidate (the classifier is
 * called for each), event feedback reports the attributed spans on the judge's
 * verdict, and the session STRONG limiter still gates confirmed STRONG
 * emissions. The pre-switch "routing is unchanged" contract is retired by the
 * switch; its history lives in PR #3151 / #3158.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SignalCollectorConfig, UnifiedKeywordStore } from '@principles/core/runtime';

vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/core/session-tracker.js', () => ({
  trackFriction: vi.fn(),
  getSession: vi.fn(() => ({ currentGfi: 0 })),
}));
vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: vi.fn() },
}));
vi.mock('../../src/utils/trace-id.js', () => ({
  createTraceId: vi.fn(() => 'trace-mock'),
}));
vi.mock('../../src/core/conversation-capture-auth.js', () => ({
  isConversationCaptureAuthorized: vi.fn(() => ({ authorized: true })),
}));

import { emitPainDetectedEvent } from '../../src/hooks/pain.js';
import { SignalCollectorHost, type CueVerdictDelivery, type SignalLlmClassifier } from '../../src/core/signal-collector-host.js';

const store: UnifiedKeywordStore = {
  version: 1,
  terms: {
    again: { term: 'again', weight: 0.5, precision: 'ambiguous', source: 'seed' },
    'try again': { term: 'try again', weight: 0.5, precision: 'ambiguous', source: 'seed' },
    'please try again': { term: 'please try again', weight: 0.9, precision: 'high', source: 'seed' },
    'wrong file': { term: 'wrong file', weight: 0.6, precision: 'ambiguous', source: 'seed' },
  },
};

const config: SignalCollectorConfig = {
  enableLlmStage: true,
  llmTimeoutMs: 30_000,
  promptTemplate: '',
  strongPainScore: 70,
  strongRateLimitPerHour: 5,
};

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-signal-2a-cues-'));
  vi.clearAllMocks();
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

type CueFeedback = (delivery: CueVerdictDelivery) => void;

type QueuedDetection = CueVerdictDelivery['detection'];

function makeHost(
  storeOverride: UnifiedKeywordStore,
  classifier: SignalLlmClassifier | null,
  verdictRecorder?: (delivery: CueVerdictDelivery) => void,
  detectionRecorder?: (recorded: { sessionId: string; userTurnRowid: number; occurrenceId: string; detection: NonNullable<QueuedDetection> }) => void,
) {
  const recordUserTurn = vi.fn(() => 101);
  const enqueueSignalConfirmation = vi.fn();
  const wctx = {
    workspaceDir: path.join(tmpRoot, 'ws'),
    stateDir: path.join(tmpRoot, 'state'),
    trajectory: { recordUserTurn, enqueueSignalConfirmation },
  };
  const host = new SignalCollectorHost(wctx as never, {
    keywordStore: storeOverride,
    config,
    isAutoPainAuthorized: () => true,
    llmClassifier: classifier,
    ...(verdictRecorder ? { cueVerdictRecorder: verdictRecorder } : {}),
    ...(detectionRecorder ? { cueDetectionRecorder: detectionRecorder } : {}),
  });
  return { host, recordUserTurn, enqueueSignalConfirmation };
}

/** Let fire-and-forget classification (and its microtask bookkeeping) settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('§3.1 candidates ride along; routing is candidate-only post-switch (§6.2.2)', () => {
  it('nested / repeat / zero-hit inputs follow the candidate routing (every hit is confirmed; zero-hit stays discovery)', async () => {
    const classifier = vi.fn<SignalLlmClassifier>(async () => ({ is_feedback: false, type: 'none' as const, confidence: 0.95, reason: 'ordinary message' }));
    const feedback = vi.fn<CueFeedback>();
    const { host, recordUserTurn, enqueueSignalConfirmation } = makeHost(store, classifier, feedback);

    // 1. Nested high phrase → §6.2.2: it is a candidate now — one confirmation
    //    call (negative verdict here), event feedback reports the longest attributed
    //    term, and Stage-1 no longer claims a STRONG correction.
    host.detectSync('Please try again', 'sess-2a', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(classifier).toHaveBeenCalledTimes(1);
    expect(feedback).toHaveBeenCalledTimes(1);
    expect(feedback.mock.calls[0][0]).toMatchObject({ sessionId: 'sess-2a', userTurnRowid: 101, occurrenceId: '1', verdict: 'negative', detection: { attribution: [{ cueId: 'please try again', start: 0, end: 16 }] } });
    expect(recordUserTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      correctionDetected: false,
      correctionCue: 'again, try again, please try again',
    }));

    // 2. Repeats → every hit is a candidate: one more confirmation call; feedback reports the matched terms.
    host.detectSync('try again. again', 'sess-2a', 'user', { captureAuthorized: true, turnIndex: 2 });
    await settle();
    expect(classifier).toHaveBeenCalledTimes(2);
    expect(feedback).toHaveBeenCalledTimes(2);
    expect(feedback.mock.calls[1][0]).toMatchObject({ sessionId: 'sess-2a', userTurnRowid: 101, occurrenceId: '2', verdict: 'negative', detection: { attribution: [{ cueId: 'try again', start: 0, end: 9 }, { cueId: 'again', start: 11, end: 16 }] } });
    expect(recordUserTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      correctionDetected: false,
      correctionCue: 'again, try again',
    }));

    // 3. Zero-hit → one discovery call; one negative verdict with no attributed cue, nothing queued.
    host.detectSync('请帮我修复 PR', 'sess-2a', 'user', { captureAuthorized: true, turnIndex: 3 });
    await settle();
    expect(classifier).toHaveBeenCalledTimes(3);
    expect(feedback).toHaveBeenCalledTimes(3);
    expect(feedback.mock.calls[2][0]).toMatchObject({ sessionId: 'sess-2a', userTurnRowid: 101, occurrenceId: '3', verdict: 'negative', detection: { recalled: false, attribution: [] } });
    expect(enqueueSignalConfirmation).not.toHaveBeenCalled();
  });

  it('a longer phrase that subsumes shorter cues is confirmed through the judge like every other hit', async () => {
    const classifier = vi.fn<SignalLlmClassifier>(async () => ({ is_feedback: true, type: 'correction' as const, confidence: 0.99, reason: 'real correction' }));
    const feedback = vi.fn<CueFeedback>();
    const { host } = makeHost(store, classifier, feedback);

    // §6.2.2: the subsumed phrase is a candidate — the judge confirms it, then
    // STRONG. The confirmed pain event's reason carries the judge's reasoning
    // (the pre-switch keyword-match reason form is retired with the direct path).
    host.detectSync('please try again, wrong file', 'sess-2a-b', 'user', { captureAuthorized: true, turnIndex: 1 });
    await settle();
    expect(classifier).toHaveBeenCalledTimes(1);
    expect(vi.mocked(emitPainDetectedEvent).mock.calls[0]?.[1]).toMatchObject({
      type: 'pain_detected',
      data: { reason: 'real correction' },
    });

    // Independent ambiguous cue only → one confirmation call, then STRONG via the model verdict.
    host.detectSync('the wrong file again', 'sess-2a-b', 'user', { captureAuthorized: true, turnIndex: 2 });
    await settle();
    expect(classifier).toHaveBeenCalledTimes(2);
    expect(feedback.mock.calls[1][0]).toMatchObject({ sessionId: 'sess-2a-b', userTurnRowid: 101, occurrenceId: '2', verdict: 'positive', detection: { attribution: [{ cueId: 'wrong file', start: 4, end: 14 }, { cueId: 'again', start: 15, end: 20 }] } });
  });

  it('2B · the realtime verdict reaches the shared feedback path with the facts of the ORIGINAL scan', async () => {
    const classifier = vi.fn<SignalLlmClassifier>(async () => ({ is_feedback: false, type: 'none' as const, confidence: 0.95, reason: 'ordinary message' }));
    const verdicts: CueVerdictDelivery[] = [];
    const { host } = makeHost(store, classifier, (delivery) => { verdicts.push(delivery); });

    host.detectSync('try again. again', 'sess-2b', 'user', { captureAuthorized: true, turnIndex: 7 });
    await settle();
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({
      sessionId: 'sess-2b',
      userTurnRowid: 101,
      occurrenceId: '7',
      verdict: 'negative',
      detection: { storeRevision: 1, recalled: true },
    });
    // The attributed hits of the original scan — not the legacy matched-term list.
    expect(verdicts[0]?.detection?.attribution).toEqual([
      { cueId: 'try again', start: 0, end: 9 },
      { cueId: 'again', start: 11, end: 16 },
    ]);

    // §6.2.2: every hit is confirmed — even a previously-direct high phrase now
    // produces a cue verdict carrying the facts of ITS OWN scan.
    host.detectSync('Please try again', 'sess-2b', 'user', { captureAuthorized: true, turnIndex: 8 });
    await settle();
    expect(verdicts).toHaveLength(2);
    expect(verdicts[1]).toMatchObject({
      sessionId: 'sess-2b',
      userTurnRowid: 101,
      occurrenceId: '8',
      verdict: 'negative',
      detection: { storeRevision: 1, recalled: true },
    });
    // The attributed hits of this scan — the longest phrase subsumes the rest.
    expect(verdicts[1]?.detection?.attribution).toEqual([
      { cueId: 'please try again', start: 0, end: 16 },
    ]);
  });

  it('2B · a verdict without a persisted row is not delivered', async () => {
    const classifier = vi.fn<SignalLlmClassifier>(async () => ({ is_feedback: false, type: 'none' as const, confidence: 0.95, reason: 'ordinary message' }));
    const verdicts: CueVerdictDelivery[] = [];
    const wctx = {
      workspaceDir: path.join(tmpRoot, 'ws'),
      stateDir: path.join(tmpRoot, 'state'),
      trajectory: { recordUserTurn: vi.fn(() => undefined), enqueueSignalConfirmation: vi.fn() },
    };
    const host = new SignalCollectorHost(wctx as never, {
      keywordStore: store, config, isAutoPainAuthorized: () => true, llmClassifier: classifier,
      cueVerdictRecorder: (delivery) => { verdicts.push(delivery); },
    });
    host.detectSync('again and again', 'sess-2b', 'user', { captureAuthorized: true, turnIndex: 9 });
    await settle();
    expect(verdicts).toEqual([]);
  });

  it('2B · a candidate queued for batch confirmation records the facts of the original scan (no verdict yet)', async () => {
    const verdicts: CueVerdictDelivery[] = [];
    const recorded: Array<{ sessionId: string; userTurnRowid: number; occurrenceId: string; detection: NonNullable<QueuedDetection> }> = [];
    // LLM unavailable: the ambiguous candidate takes the durable batch queue.
    const { host, enqueueSignalConfirmation } = makeHost(store, null, (d) => { verdicts.push(d); }, (r) => { recorded.push(r); });
    host.detectSync('try again. again', 'sess-queue', 'user', { captureAuthorized: true, turnIndex: 11 });
    await settle();
    expect(enqueueSignalConfirmation).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ sessionId: 'sess-queue', userTurnRowid: 101, occurrenceId: '11', detection: { storeRevision: 1, recalled: true } });
    expect(recorded[0]?.detection.attribution).toEqual([
      { cueId: 'try again', start: 0, end: 9 },
      { cueId: 'again', start: 11, end: 16 },
    ]);
    expect(verdicts).toHaveLength(0);
  });

  it('2B · a batch confirmation verdict travels by the original identity only (facts were recorded at enqueue)', async () => {
    const verdicts: CueVerdictDelivery[] = [];
    const classifier = vi.fn<SignalLlmClassifier>(async () => ({ is_feedback: false, type: 'none' as const, confidence: 0.95, reason: 'ordinary message' }));
    const { host } = makeHost(store, classifier, (d) => { verdicts.push(d); });
    const outcome = await host.confirmPendingSignal({
      sessionId: 'sess-batch', userTurnRowid: 101, occurrenceId: '12', excerpt: 'again and again',
      terms: ['again'], termsVerified: true,
      contextSnapshot: { priorAssistantTurnCount: 1, recentAssistantTurns: [], snapshotCapturedAt: '2026-12-19T00:00:00.000Z' },
    }, classifier);
    expect(outcome.disposition).toBe('rejected');
    expect(verdicts).toEqual([{ sessionId: 'sess-batch', userTurnRowid: 101, occurrenceId: '12', verdict: 'negative', detection: null }]);
  });

  it('detection never rebuilds the session STRONG limiter: the sixth STRONG of a session is still suppressed', async () => {
    const highOnly: UnifiedKeywordStore = {
      version: 1,
      terms: { '这是错的': { term: '这是错的', weight: 0.9, precision: 'high', source: 'seed' } },
    };
    // §6.2.2: STRONG now comes only from the confirming judge — the limiter
    // still gates the session's sixth confirmed STRONG.
    const { host } = makeHost(highOnly, async () => ({ is_feedback: true, type: 'correction' as const, confidence: 0.95, reason: 'confirmed correction' }));
    for (let turnIndex = 1; turnIndex <= 6; turnIndex += 1) {
      host.detectSync('这是错的', 'sess-limit', 'user', { captureAuthorized: true, turnIndex });
    }
    await settle();
    expect(vi.mocked(emitPainDetectedEvent)).toHaveBeenCalledTimes(config.strongRateLimitPerHour);
  });
});
