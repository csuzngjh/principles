import { trackLlmOutput } from '../../src/core/session-tracker.js';
/**
 * Pain Phase 0 — retired llm_output pain sources (behavioral regression).
 *
 * SPEC PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3 §6/§9:
 * - Semantic Confusion (DetectionService funnel) no longer creates Pain.
 * - LLM Paralysis (stuckLoops) no longer creates Pain.
 * - The GFI health-side branch that used to feed the shared write points
 *   (eventLog.recordPainSignal + trajectory recordPainEvent) was deleted by
 *   GFI-COMPLETE-REMOVAL-001 (SPEC §3.5/§7.1), so its differential pin is
 *   removed along with the mechanism it froze.
 *
 * ERR checklist:
 * - ERR-009: fail-loud assertions on every retired write point.
 * - ERR-025: exercises the real handleLlmOutput path (module-level mocks only
 *   for I/O owners: workspace-context, session-tracker state, pain emitter).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Module mocks (I/O owners only; triage/trigger policy stays REAL) ────────

const mockRecordPainSignal = vi.fn();
const mockRecordPainEvent = vi.fn();
const mockRecordAssistantTurn = vi.fn();
const mockRecordTaskOutcome = vi.fn();
// F12 negative test observes the rollback CONTROL operation independently of
// the capture gate (vi.hoisted: referenced inside the hoisted mock factory).
const mockRollbackEmpathyEvent = vi.hoisted(() => vi.fn(() => 0));

vi.mock('../../src/core/workspace-context.js', () => ({
  WorkspaceContext: {
    fromHookContext: vi.fn(() => ({
      workspaceDir: '/mock/workspace',
      stateDir: '/mock/workspace/.state',
      eventLog: {
        recordPainSignal: mockRecordPainSignal,
        getLastEmpathyEventId: vi.fn(() => 4242),
        rollbackEmpathyEvent: mockRollbackEmpathyEvent,
      },
      trajectory: {
        recordAssistantTurn: mockRecordAssistantTurn,
        recordTaskOutcome: mockRecordTaskOutcome,
        recordPainEvent: mockRecordPainEvent,
        getLatestCorrectionTurn: vi.fn(() => null),
      },
    })),
  },
}));

let mockSessionState = {
  stuckLoops: 0,
  totalInputTokens: 0,
};

vi.mock('../../src/core/session-tracker.js', () => ({
  trackLlmOutput: vi.fn(() => mockSessionState),
  resetFriction: vi.fn(),
  getInjectedPrincipleIds: vi.fn(() => []),
}));

vi.mock('../../src/core/principle-application-ledger.js', () => ({
  recordSelfReportFromText: vi.fn(),
}));

// Fix-A (P0 consent re-audit): handleLlmOutput persists the assistant body
// only through the unified fail-closed authority. This file's workspace is a
// fake '/mock/workspace' (no real ledger possible), so the AUTHORIZED surface
// is modeled by mocking the authority; the DENIED path has its own negative
// test below (zero trajectory body writes + observable warn).
const captureAuthState = vi.hoisted(() => ({ authorized: true }));
vi.mock('../../src/core/conversation-capture-auth.js', () => ({
  isConversationCaptureAuthorized: vi.fn(() => captureAuthState.authorized
    ? { authorized: true }
    : { authorized: false, reason: 'consent:consent_missing' }),
}));

vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: vi.fn(),
}));

vi.mock('../../src/hooks/trigger-cooldown-tracker.js', () => ({
  isSharedCooldownActive: vi.fn(() => false),
  markSharedEpisodeAsDiagnosed: vi.fn(),
}));

import { handleLlmOutput } from '../../src/hooks/llm.js';
import { emitPainDetectedEvent } from '../../src/hooks/pain.js';

function makeEvent(text: string) {
  return {
    assistantTexts: [text],
    runId: 'run-1',
    provider: 'test',
    model: 'test-model',
    usage: { input: 100, output: 50 },
    lastAssistant: null,
  };
}

function makeCtx() {
  return {
    workspaceDir: '/mock/workspace',
    sessionId: 'sess-retire',
    sessionKey: 'sess-retire',
    agentId: 'main',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSessionState = { stuckLoops: 0, totalInputTokens: 0 };
});

describe('Pain Phase 0: Semantic Confusion text no longer creates Pain', () => {
  it('old semantic-confusion phrasing produces zero pain writes', () => {
    handleLlmOutput(makeEvent("I'm sorry, but I'm still getting an error. I apologize for the confusion."), makeCtx());

    expect(mockRecordPainSignal).not.toHaveBeenCalled();
    expect(mockRecordPainEvent).not.toHaveBeenCalled();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  it.each([
    '[EMOTIONAL_DAMAGE_DETECTED:severe]',
    '<empathy signal="damage" severity="severe" />',
    '{"empathy":{"damageDetected":true,"severity":"severe"}}',
  ])('retired marker %s produces no evidence signal or pain writes', (marker) => {
    handleLlmOutput(makeEvent(marker), makeCtx());
    expect(mockRecordAssistantTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ empathySignalJson: {} }));

    expect(mockRecordPainSignal).not.toHaveBeenCalled();
    expect(mockRecordPainEvent).not.toHaveBeenCalled();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
  });

  it('passes workspace and session metadata without a config argument', () => {
    const ctx = { ...makeCtx(), sessionKey: 'agent:main:cron:job' };
    const event = { ...makeEvent('answer'), trigger: 'cron' };
    handleLlmOutput(event, ctx);

    expect(trackLlmOutput).toHaveBeenCalledExactlyOnceWith(ctx.sessionId, event.usage, ctx.workspaceDir, ctx.sessionKey, 'cron');
  });

  it('assistant turn + task outcome keep recording (trajectory decoupled)', () => {
    handleLlmOutput(makeEvent('plain helpful answer'), makeCtx());

    expect(mockRecordAssistantTurn).toHaveBeenCalledTimes(1);
    expect(mockRecordTaskOutcome).toHaveBeenCalledTimes(1);
    expect(mockRecordAssistantTurn.mock.calls[0][0].empathySignalJson).toEqual({});
  });
});

describe('Pain Phase 0: LLM Paralysis state no longer creates Pain', () => {
  it('stuck loops + huge input tokens produce zero pain writes', () => {
    // Pre-Phase-0 this state assigned score 40 / source llm_paralysis.
    mockSessionState = { stuckLoops: 99, totalInputTokens: 9_999_999 };

    handleLlmOutput(makeEvent('tiny output'), makeCtx());

    expect(mockRecordPainSignal).not.toHaveBeenCalled();
    expect(mockRecordPainEvent).not.toHaveBeenCalled();
    expect(emitPainDetectedEvent).not.toHaveBeenCalled();
    // Assistant turn evidence still captured for the degraded episode.
    expect(mockRecordAssistantTurn).toHaveBeenCalledTimes(1);
  });
});

describe('Fix-A: unauthorized capture skips the assistant body (rc-9 observable)', () => {
  it('denied authority → no recordAssistantTurn, structured warn, rollback control still honored', () => {
    captureAuthState.authorized = false;
    try {
      const ctx = makeCtx();
      handleLlmOutput(makeEvent('[EMPATHY_ROLLBACK_REQUEST]'), ctx);

      // No body persistence this turn.
      expect(mockRecordAssistantTurn).not.toHaveBeenCalled();
      expect(mockRecordTaskOutcome).not.toHaveBeenCalled();
      // rc-9: the structured denial is observable …
      expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('[PD:LLM] assistant body capture denied: consent:consent_missing'));
      // The retired natural-language rollback token must never become a
      // control operation, even when body capture is denied. Negative control:
      // the pre-retirement implementation called rollbackEmpathyEvent here.
      expect(mockRollbackEmpathyEvent).not.toHaveBeenCalled();
    } finally {
      captureAuthState.authorized = true;
    }
  });
});
