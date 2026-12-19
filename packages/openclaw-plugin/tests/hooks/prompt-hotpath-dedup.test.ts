import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const captureAuthSpy = vi.hoisted(() =>
  vi.fn(() => ({ authorized: true as const })),
);

vi.mock('../../src/core/conversation-capture-auth.js', () => ({
  isConversationCaptureAuthorized: captureAuthSpy,
}));

const resolveUserMessageSpy = vi.hoisted(() => vi.fn());
vi.mock('../../src/hooks/prompt-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hooks/prompt-helpers.js')>();
  resolveUserMessageSpy.mockImplementation(actual.resolveCurrentUserMessage);
  return {
    ...actual,
    resolveCurrentUserMessage: resolveUserMessageSpy,
  };
});

vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: vi.fn() },
}));

vi.mock('../../src/core/intent-doc-reader.js', () => ({
  safeReadIntentDoc: vi.fn(() => ({ ok: false, reason: 'not_found' })),
  resetIntentDocCacheForTest: vi.fn(),
}));

import {
  handleBeforePromptBuild,
  prepareOpenClawPromptRound,
  resetPromptStateForTest,
} from '../../src/hooks/prompt.js';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { TrajectoryRegistry } from '../../src/core/trajectory.js';

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

function makeEvent(overrides: Partial<{
  prompt: string;
  messages: unknown[];
}> = {}) {
  return {
    prompt: 'hello world',
    messages: [
      { role: 'assistant', content: 'previous reply' },
      { role: 'user', content: 'hello world' },
    ],
    ...overrides,
  } as unknown as Parameters<typeof prepareOpenClawPromptRound>[0];
}

function makeCtx(workspaceDir: string, overrides: Record<string, unknown> = {}) {
  return {
    workspaceDir,
    sessionId: 'sess-w2-2',
    trigger: 'user',
    runId: 'run-w2-2',
    api: { logger: makeLogger() },
    ...overrides,
  } as unknown as Parameters<typeof prepareOpenClawPromptRound>[1];
}

describe('W2-2 prompt hot-path deduplication', () => {
  let workspaceDir: string;
  let originalFromHookContext: typeof WorkspaceContext.fromHookContext;
  let spyTrajectory: {
    recordSession: ReturnType<typeof vi.fn>;
    recordUserTurn: ReturnType<typeof vi.fn>;
    listAssistantTurns: ReturnType<typeof vi.fn>;
    listToolCallsForSession: ReturnType<typeof vi.fn>;
    listRecentToolCallSummariesForSession: ReturnType<typeof vi.fn>;
    listUserTurnsForSession: ReturnType<typeof vi.fn>;
    getAssistantTurnContext: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-w2-2-'));
    resetPromptStateForTest();
    captureAuthSpy.mockClear();
    captureAuthSpy.mockReturnValue({ authorized: true });
    resolveUserMessageSpy.mockClear();

    // Shared spy so assertions hold both before and after #3131 switched
    // resolveSessionCorrectionAnchor to listRecentToolCallSummariesForSession.
    const listToolCallsSpy = vi.fn(() => []);
    spyTrajectory = {
      recordSession: vi.fn(),
      recordUserTurn: vi.fn(() => 1),
      listAssistantTurns: vi.fn(() => []),
      listToolCallsForSession: listToolCallsSpy,
      listRecentToolCallSummariesForSession: listToolCallsSpy,
      listUserTurnsForSession: vi.fn(() => []),
      getAssistantTurnContext: vi.fn(() => ({
        priorTurnCount: 0,
        recentTurns: [],
        anchorTurn: null,
      })),
    };

    originalFromHookContext = WorkspaceContext.fromHookContext.bind(WorkspaceContext);
    vi.spyOn(WorkspaceContext, 'fromHookContext').mockImplementation((ctx) => {
      const realWctx = originalFromHookContext(ctx);
      Object.defineProperty(realWctx, 'trajectory', {
        value: spyTrajectory,
        configurable: true,
      });
      return realWctx;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetPromptStateForTest();
    TrajectoryRegistry.dispose(workspaceDir);
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('skips duplicate recordSession, anchor resolution, captureAuth, and user-message parsing when detectSync already ran', async () => {
    const event = makeEvent();
    const ctx = makeCtx(workspaceDir);

    prepareOpenClawPromptRound(event, ctx);
    expect(spyTrajectory.recordUserTurn).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.listAssistantTurns).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.listToolCallsForSession).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.recordSession).toHaveBeenCalledTimes(0);
    expect(captureAuthSpy).toHaveBeenCalledTimes(1);
    expect(resolveUserMessageSpy).toHaveBeenCalledTimes(1);

    await handleBeforePromptBuild(event, ctx);

    // No duplicate hot-path work in handleBeforePromptBuild
    expect(spyTrajectory.recordUserTurn).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.recordSession).toHaveBeenCalledTimes(0);
    expect(spyTrajectory.listAssistantTurns).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.listToolCallsForSession).toHaveBeenCalledTimes(1);
    expect(captureAuthSpy).toHaveBeenCalledTimes(1);
    expect(resolveUserMessageSpy).toHaveBeenCalledTimes(1);
  });

  it('still records session on early-return prepared turns where detectSync never ran (empty message)', async () => {
    const event = makeEvent({ prompt: '' });
    const ctx = makeCtx(workspaceDir, { runId: 'run-empty' });

    expect(prepareOpenClawPromptRound(event, ctx)).toBeUndefined();
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();

    await handleBeforePromptBuild(event, ctx);

    expect(spyTrajectory.recordSession).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.recordSession).toHaveBeenCalledWith({ sessionId: 'sess-w2-2' });
    expect(spyTrajectory.listAssistantTurns).toHaveBeenCalledTimes(0);
    expect(spyTrajectory.listToolCallsForSession).toHaveBeenCalledTimes(0);
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();
    expect(captureAuthSpy).toHaveBeenCalledTimes(0);
  });

  it('still records session on early-return prepared turns where detectSync never ran (non-interactive trigger)', async () => {
    const event = makeEvent();
    const ctx = makeCtx(workspaceDir, { trigger: 'heartbeat', runId: 'run-hb' });

    expect(prepareOpenClawPromptRound(event, ctx)).toBeUndefined();
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();

    await handleBeforePromptBuild(event, ctx);

    expect(spyTrajectory.recordSession).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.recordSession).toHaveBeenCalledWith({ sessionId: 'sess-w2-2' });
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();
    expect(captureAuthSpy).toHaveBeenCalledTimes(0);
  });

  it('still records session on early-return prepared turns where detectSync never ran (unresolvable message)', async () => {
    const event = makeEvent();
    const ctx = makeCtx(workspaceDir, { runId: 'run-unresolvable' });

    resolveUserMessageSpy.mockImplementationOnce(() => {
      throw new Error('unresolvable prompt');
    });
    expect(prepareOpenClawPromptRound(event, ctx)).toBeUndefined();
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();

    await handleBeforePromptBuild(event, ctx);

    expect(spyTrajectory.recordSession).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.recordSession).toHaveBeenCalledWith({ sessionId: 'sess-w2-2' });
    expect(spyTrajectory.listAssistantTurns).toHaveBeenCalledTimes(0);
    expect(spyTrajectory.listToolCallsForSession).toHaveBeenCalledTimes(0);
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();
    // Early-return prepared event must skip captureAuth completely
    expect(captureAuthSpy).toHaveBeenCalledTimes(0);
  });

  it('still records session on early-return prepared turns where detectSync never ran (agent-to-agent)', async () => {
    const event = makeEvent({ prompt: 'sourceSession=agent:other hello' });
    const ctx = makeCtx(workspaceDir, { runId: 'run-a2a' });

    expect(prepareOpenClawPromptRound(event, ctx)).toBeUndefined();
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();

    await handleBeforePromptBuild(event, ctx);

    expect(spyTrajectory.recordSession).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.recordSession).toHaveBeenCalledWith({ sessionId: 'sess-w2-2' });
    expect(spyTrajectory.listAssistantTurns).toHaveBeenCalledTimes(0);
    expect(spyTrajectory.listToolCallsForSession).toHaveBeenCalledTimes(0);
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();
    expect(captureAuthSpy).toHaveBeenCalledTimes(0);
  });

  it('still runs recordSession, anchor resolution, captureAuth, and detectSync on unprepared direct dispatch', async () => {
    const event = makeEvent();
    const ctx = makeCtx(workspaceDir, { runId: 'run-direct' });

    await handleBeforePromptBuild(event, ctx);

    expect(spyTrajectory.recordSession).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.listAssistantTurns).toHaveBeenCalledTimes(1);
    expect(captureAuthSpy).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.recordUserTurn).toHaveBeenCalledTimes(1);
  });

  it('still records session on idempotent replay of an already-claimed run where detectSync did not re-run', async () => {
    // Seed a real user_turns row so nextSessionTurnOrdinal succeeds and claims run-replay.
    const realDb = TrajectoryRegistry.get(workspaceDir);
    realDb.recordUserTurn({
      sessionId: 'sess-w2-2',
      turnIndex: 1,
      rawText: 'hello world',
      correctionDetected: false,
      correctionCue: null,
      referencesAssistantTurnId: null,
    });

    const firstEvent = makeEvent();
    const ctx = makeCtx(workspaceDir, { runId: 'run-replay' });
    const ordinal = prepareOpenClawPromptRound(firstEvent, ctx);
    expect(ordinal).toBeGreaterThanOrEqual(1);

    // Clear counts before replaying the same run with a fresh event object.
    spyTrajectory.recordSession.mockClear();
    spyTrajectory.recordUserTurn.mockClear();
    spyTrajectory.listAssistantTurns.mockClear();
    spyTrajectory.listToolCallsForSession.mockClear();
    captureAuthSpy.mockClear();

    const replayEvent = makeEvent();
    const replayed = prepareOpenClawPromptRound(replayEvent, ctx);
    expect(replayed).toBe(ordinal);
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();

    await handleBeforePromptBuild(replayEvent, ctx);

    expect(spyTrajectory.recordSession).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.listAssistantTurns).toHaveBeenCalledTimes(0);
    expect(spyTrajectory.listToolCallsForSession).toHaveBeenCalledTimes(0);
    expect(spyTrajectory.recordUserTurn).not.toHaveBeenCalled();
    expect(captureAuthSpy).not.toHaveBeenCalled();
  });

  it('still records session and skips duplicate anchor/detectSync when detectSync returned user_turn_persist_failed', async () => {
    const event = makeEvent();
    const ctx = makeCtx(workspaceDir, { runId: 'run-persist-failed' });
    spyTrajectory.recordUserTurn.mockReturnValueOnce(undefined);

    expect(prepareOpenClawPromptRound(event, ctx)).toBeUndefined();
    expect(spyTrajectory.recordUserTurn).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.listAssistantTurns).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.listToolCallsForSession).toHaveBeenCalledTimes(1);
    expect(captureAuthSpy).toHaveBeenCalledTimes(1);

    await handleBeforePromptBuild(event, ctx);

    // No user_turns row persisted → session upsert must still run in handleBeforePromptBuild,
    // while dead anchor resolution, captureAuth, and detectSync are skipped.
    expect(spyTrajectory.recordSession).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.recordSession).toHaveBeenCalledWith({ sessionId: 'sess-w2-2' });
    expect(spyTrajectory.listAssistantTurns).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.listToolCallsForSession).toHaveBeenCalledTimes(1);
    expect(captureAuthSpy).toHaveBeenCalledTimes(1);
    expect(spyTrajectory.recordUserTurn).toHaveBeenCalledTimes(1);
  });
});
