import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fc from 'fast-check';
import type { UnifiedKeywordStore, SignalCollectorConfig } from '@principles/core/runtime';

const mockEmitPainDetectedEvent = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockUpdateSignalHealth = vi.hoisted(() => vi.fn());
const captureAuthState = vi.hoisted(() => ({ authorized: true }));

vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: mockEmitPainDetectedEvent,
}));
vi.mock('../../src/core/session-tracker.js', () => ({
  trackFriction: vi.fn(),
  getSession: vi.fn(() => ({ currentGfi: 0 })),
}));
vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: vi.fn() },
}));
vi.mock('../../src/utils/trace-id.js', () => ({
  createTraceId: vi.fn(() => 'trace-prop'),
}));
vi.mock('../../src/core/signal-health.js', () => ({
  updateSignalHealth: mockUpdateSignalHealth,
}));
vi.mock('../../src/core/conversation-capture-auth.js', () => ({
  isConversationCaptureAuthorized: vi.fn(() =>
    captureAuthState.authorized
      ? { authorized: true }
      : { authorized: false, reason: 'consent:consent_revoked' },
  ),
}));

import { SignalCollectorHost } from '../../src/core/signal-collector-host.js';

const testStore: UnifiedKeywordStore = {
  version: 1,
  terms: {
    '这是错的': { term: '这是错的', weight: 0.9, precision: 'high', source: 'seed' },
    '不对': { term: '不对', weight: 0.5, precision: 'ambiguous', source: 'seed' },
  },
};

const testConfig: SignalCollectorConfig = {
  enableLlmStage: true,
  llmTimeoutMs: 30_000,
  promptTemplate: '',
  strongPainScore: 70,
  strongRateLimitPerHour: 1000,
};

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushAsync(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeMockWctx(opts?: { storedTurn?: { turnIndex: number; text: string; referencesAssistantTurnId: number | null; occurredAt: string } }) {
  const trajectory = {
    recordUserTurn: vi.fn().mockReturnValue(42),
    markUserTurnCorrection: vi.fn().mockReturnValue(true),
    enqueueSignalConfirmation: vi.fn().mockReturnValue('sq_prop'),
    markSignalConfirmationInboxCandidate: vi.fn().mockReturnValue(true),
    confirmSignalAndMarkTurn: vi.fn().mockReturnValue({ signalCommitted: true, turnUpdated: true }),
    getCorrectionTurnByRowid: vi.fn(() => opts?.storedTurn),
    getAssistantTurnContext: vi.fn(() => ({ priorTurnCount: 1, recentTurns: [], anchorTurn: undefined })),
  };
  return {
    workspaceDir: '/tmp/pd-prop-ws',
    stateDir: '/tmp/pd-prop-ws/.state',
    trajectory,
  };
}

describe('W2-1 SignalCollectorHost property invariants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    captureAuthState.authorized = true;
  });

  // ── Bug 1: Realtime Stage-2 STRONG drops turnProvenance ──────────────────
  it('Bug 1: all 3 routing paths preserve correctionEvidence.{turnIndex, referencesAssistantTurnId}', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'direct_high' | 'async_stage2' | 'batch_confirm'>('direct_high', 'async_stage2', 'batch_confirm'),
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.option(fc.integer({ min: 1, max: 1_000_000 }), { nil: null }),
        async (pathKind, turnIndex, referencesAssistantTurnId) => {
          vi.clearAllMocks();
          captureAuthState.authorized = true;

          const wctx = makeMockWctx({
            storedTurn: {
              turnIndex,
              text: '不对，请改掉',
              referencesAssistantTurnId,
              occurredAt: '2026-12-19T00:00:00.000Z',
            },
          });

          const strongVerdict = {
            is_feedback: true,
            type: 'correction' as const,
            confidence: 0.95,
            reason: 'confirmed correction',
          };

          const host = new SignalCollectorHost(wctx as never, {
            keywordStore: testStore,
            config: testConfig,
            isAutoPainAuthorized: () => true,
            llmClassifier: async () => strongVerdict,
          });

          if (pathKind === 'direct_high') {
            host.detectSync('这是错的', `sess-${turnIndex}`, 'user', {
              captureAuthorized: true,
              turnIndex,
              referencesAssistantTurnId,
              pluginEntry: { hooks: { allowConversationAccess: true } },
            });
          } else if (pathKind === 'async_stage2') {
            host.detectSync('不对', `sess-${turnIndex}`, 'user', {
              captureAuthorized: true,
              turnIndex,
              referencesAssistantTurnId,
              pluginEntry: { hooks: { allowConversationAccess: true } },
            });
          } else {
            await host.confirmPendingSignal(
              {
                id: `sq-${turnIndex}`,
                sessionId: `sess-${turnIndex}`,
                userTurnRowid: 42,
                occurrenceId: String(turnIndex),
                excerpt: '不对',
                terms: ['不对'],
                termsVerified: true,
                pluginEntry: { hooks: { allowConversationAccess: true } },
                contextSnapshot: { priorAssistantTurnCount: 1, recentAssistantTurns: [] },
              },
              async () => strongVerdict,
            );
          }

          await flushAsync();

          expect(mockEmitPainDetectedEvent).toHaveBeenCalledTimes(1);
          const emitted = mockEmitPainDetectedEvent.mock.calls[0]?.[1] as {
            data?: {
              correctionEvidence?: {
                turnIndex?: number;
                referencesAssistantTurnId?: number | null;
              };
            };
          };
          expect(emitted.data?.correctionEvidence?.turnIndex).toBe(turnIndex);
          expect(emitted.data?.correctionEvidence?.referencesAssistantTurnId).toBe(
            referencesAssistantTurnId ?? undefined,
          );
        },
      ),
      { numRuns: 30 },
    );
  });

  // ── Bug 2: Missing live consent & auto-pain re-check after async LLM await ─
  it('Bug 2: flipping captureAuthorized or autoPainAuthorized true→false during LLM await causes 0 writes/feedback/emits on both realtime and batch paths', async () => {
    type VerdictKind = 'correction_strong' | 'inbox_candidate' | 'none' | 'threw';
    type RevokeTarget = 'capture' | 'autoPain' | 'both';

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'realtime' | 'batch'>('realtime', 'batch'),
        fc.constantFrom<RevokeTarget>('capture', 'autoPain', 'both'),
        fc.constantFrom<VerdictKind>('correction_strong', 'inbox_candidate', 'none', 'threw'),
        fc.integer({ min: 1, max: 100_000 }),
        async (routePath, revokeTarget, verdictKind, turnIndex) => {
          vi.clearAllMocks();
          captureAuthState.authorized = true;
          let autoPainAuthorized = true;

          const cueFeedbackRecorder = vi.fn();
          const wctx = makeMockWctx({
            storedTurn: {
              turnIndex,
              text: '不对，重新写',
              referencesAssistantTurnId: turnIndex,
              occurredAt: '2026-12-19T00:00:00.000Z',
            },
          });

          const deferred = makeDeferred<{
            is_feedback: boolean;
            type: 'correction' | 'none';
            confidence: number;
            reason: string;
          } | null>();

          const classifier = vi.fn(() => deferred.promise);
          const host = new SignalCollectorHost(wctx as never, {
            keywordStore: testStore,
            config: testConfig,
            cueFeedbackRecorder,
            isAutoPainAuthorized: () => autoPainAuthorized,
            llmClassifier: classifier,
          });

          let batchPromise: Promise<unknown> | undefined;
          if (routePath === 'realtime') {
            host.detectSync('不对', `sess-rt-${turnIndex}`, 'user', {
              captureAuthorized: true,
              turnIndex,
              referencesAssistantTurnId: turnIndex,
              pluginEntry: { hooks: { allowConversationAccess: true } },
            });
          } else {
            batchPromise = host.confirmPendingSignal(
              {
                id: `sq-b-${turnIndex}`,
                sessionId: `sess-b-${turnIndex}`,
                userTurnRowid: 42,
                occurrenceId: String(turnIndex),
                excerpt: '不对',
                terms: ['不对'],
                termsVerified: true,
                pluginEntry: { hooks: { allowConversationAccess: true } },
                contextSnapshot: { priorAssistantTurnCount: 1, recentAssistantTurns: [] },
              },
              classifier,
            );
          }

          // Snapshot pre-await calls (detectSync records user_turn and queues stage2Invocation before await).
          await Promise.resolve();
          const healthCallsBeforeResolve = mockUpdateSignalHealth.mock.calls.length;
          expect(classifier).toHaveBeenCalledTimes(1);

          // Flip authorization true → false WHILE the LLM await is in flight.
          if (revokeTarget === 'capture' || revokeTarget === 'both') {
            captureAuthState.authorized = false;
          }
          if (revokeTarget === 'autoPain' || revokeTarget === 'both') {
            autoPainAuthorized = false;
          }

          if (verdictKind === 'correction_strong') {
            deferred.resolve({
              is_feedback: true,
              type: 'correction',
              confidence: 0.95,
              reason: 'confirmed correction',
            });
          } else if (verdictKind === 'inbox_candidate') {
            deferred.resolve({
              is_feedback: true,
              type: 'correction',
              confidence: 0.6,
              reason: 'ambiguous candidate',
            });
          } else if (verdictKind === 'none') {
            deferred.resolve({
              is_feedback: false,
              type: 'none',
              confidence: 0.95,
              reason: 'plain chat',
            });
          } else {
            deferred.reject(new Error('llm failure'));
          }

          if (batchPromise) {
            const batchResult = (await batchPromise) as {
              disposition: string;
              detail: string;
              authDenied?: boolean;
            };
            expect(batchResult.disposition).toBe('failed');
            expect(batchResult.authDenied).toBe(true);
            if (revokeTarget === 'autoPain' || revokeTarget === 'both') {
              expect(batchResult.detail).toBe('auto_pain_unauthorized');
            } else {
              expect(batchResult.detail).toMatch(/^capture_not_authorized:/);
            }
          }
          await flushAsync();

          expect(wctx.trajectory.markUserTurnCorrection).not.toHaveBeenCalled();
          expect(wctx.trajectory.enqueueSignalConfirmation).not.toHaveBeenCalled();
          expect(wctx.trajectory.markSignalConfirmationInboxCandidate).not.toHaveBeenCalled();
          expect(wctx.trajectory.confirmSignalAndMarkTurn).not.toHaveBeenCalled();
          expect(cueFeedbackRecorder).not.toHaveBeenCalled();
          expect(mockEmitPainDetectedEvent).not.toHaveBeenCalled();
          expect(mockUpdateSignalHealth.mock.calls.length).toBe(healthCallsBeforeResolve);
        },
      ),
      { numRuns: 48 },
    );
  });
});
