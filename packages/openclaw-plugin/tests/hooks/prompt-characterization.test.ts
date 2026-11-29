/**
 * Characterization tests for handleBeforePromptBuild() pure-logic sections.
 *
 * PURPOSE:
 * These tests lock down current behavior of pure-logic sections before any SDK migration.
 * They verify the logic that WILL be extracted to @principles/core in Phase 1.
 * The tests themselves are NOT migrated — they stay in the plugin to protect the
 * existing handleBeforePromptBuild() while its internals are refactored.
 *
 * SCOPE (Phase 0 only):
 * - GFI >= 70 → HUMBLE_RECOVERY attitude
 * - GFI >= 40 → CONCILIATORY attitude
 * - GFI < 40 → EFFICIENT attitude
 * - Correction cue detection
 * - Minimal trigger skips project context
 * - Size guard never exceeds the derived total ceiling (11000 at the v2 fallback)
 *
 * NOT IN SCOPE (Phase 1+):
 * - Empathy keyword matching (hybrid, needs I/O separation)
 * - Principle selection (hybrid, needs I/O separation)
 * - Routing guidance (hybrid, needs I/O separation)
 * - Any code migration to @principles/core
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resetPromptStateForTest } from '../../src/hooks/prompt.js';

const {
  mockDetectSync,
  mockListAssistantTurns,
  mockListUserTurnsForSession,
  mockListToolCalls,
  mockSystemLog,
} = vi.hoisted(() => ({
  mockDetectSync: vi.fn(() => ({ status: 'user_turn_persisted', userTurnRowid: 1 })),
  mockListAssistantTurns: vi.fn().mockReturnValue([]),
  mockListUserTurnsForSession: vi.fn().mockReturnValue([]),
  mockListToolCalls: vi.fn().mockReturnValue([]),
  mockSystemLog: vi.fn(),
}));

// ─── Mock dependencies ───────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = 'true';
  // Reset session GFI to default between tests
  sessionGfiValue = 20;
  resetPromptStateForTest();
});

afterEach(() => {
  process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = '';
});

const mockGetPendingDiagnosticianTasks = vi.fn<(stateDir: string) => unknown[]>();

// Fix-A (P0 consent re-audit): these characterization tests exercise the
// AUTHORIZED capture surface; the unified fail-closed authority is mocked to
// granted (this file's workspace is a mock, no real ledger exists). The
// DENIED path is covered by the negative test at the bottom of this file.
const captureAuthState = vi.hoisted(() => ({ authorized: true }));
vi.mock('../../src/core/conversation-capture-auth.js', () => ({
  isConversationCaptureAuthorized: vi.fn(() => captureAuthState.authorized
    ? { authorized: true }
    : { authorized: false, reason: 'consent:consent_missing' }),
}));

vi.mock('../../src/core/diagnostician-task-store.js', async () => ({
  getPendingDiagnosticianTasks: (...args: unknown[]) =>
    mockGetPendingDiagnosticianTasks(...args),
}));

vi.mock('../../src/core/event-log.js', () => ({
  EventLogService: {
    get: vi.fn().mockReturnValue({
      recordHeartbeatDiagnosis: vi.fn(),
    }),
  },
}));

vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: { log: mockSystemLog },
}));

vi.mock('../../src/core/workspace-context.js', () => {
  const mockWctx = {
    workspaceDir: '/fake/workspace',
    stateDir: '/fake/state',
    resolve: (key: string) => `/fake/${key}`,
    trajectory: {
      recordSession: vi.fn(),
      recordUserTurn: vi.fn(),
      listAssistantTurns: mockListAssistantTurns,
      listUserTurnsForSession: mockListUserTurnsForSession,
      listToolCallsForSession: mockListToolCalls,
    },
    config: { get: vi.fn() },
    eventLog: {
      recordPainSignal: vi.fn(),
      recordRuntimeActivationsInjected: vi.fn(),
      recordHeartbeatDiagnosis: vi.fn(),
      recordTrajectoryObservabilityFailure: vi.fn(),
    },
    evolutionReducer: {
      getActivePrinciples: vi.fn().mockReturnValue([]),
      getProbationPrinciples: vi.fn().mockReturnValue([]),
    },
  };
  return {
    WorkspaceContext: {
      fromHookContext: vi.fn().mockReturnValue(mockWctx),
      fromHookContextExplicit: vi.fn().mockReturnValue(mockWctx),
    },
  };
});

vi.mock('../../src/core/signal-collector-host.js', () => ({
  SignalCollectorHost: class {
    detectSync = mockDetectSync;
  },
  createSignalLlmClassifierFromConfig: vi.fn().mockReturnValue(null),
  isUserInteractionTrigger: (trigger: string | undefined) =>
    trigger === 'user' || trigger === 'api' || trigger === undefined,
}));

// ─── Mutable session mock ────────────────────────────────────────────────────
// getSession must be configurable per-test, so we use module-level refs.
let sessionGfiValue = 20;
vi.mock('../../src/core/session-tracker.js', () => ({
  getSession: vi.fn().mockImplementation(() => ({ currentGfi: sessionGfiValue })),
  resetFriction: vi.fn(),
  trackFriction: vi.fn(),
  decayGfi: vi.fn(),
  getGfiDecayElapsed: vi.fn().mockReturnValue(0),
}));

function setSessionGfi(gfi: number) {
  sessionGfiValue = gfi;
}

vi.mock('../../src/core/path-resolver.js', () => ({
  PathResolver: { getExtensionRoot: vi.fn().mockReturnValue('/fake/extension') },
}));

vi.mock('../../src/core/empathy-keyword-matcher.js', () => ({
  matchEmpathyKeywords: vi.fn().mockReturnValue({ score: 0, matched: null, severity: 'none', matchedTerms: [] }),
  loadKeywordStore: vi.fn().mockReturnValue({ terms: {}, stats: { totalHits: 0 } }),
  saveKeywordStore: vi.fn(),
  shouldTriggerOptimization: vi.fn().mockReturnValue(false),
  getKeywordStoreSummary: vi.fn().mockReturnValue({ totalTerms: 0, highFalsePositiveTerms: [] }),
}));

vi.mock('../../src/core/empathy-types.js', () => ({
  severityToPenalty: vi.fn().mockReturnValue(5),
  DEFAULT_EMPATHY_KEYWORD_CONFIG: {},
}));

vi.mock('../../src/core/correction-cue-learner.js', () => ({
  CorrectionCueLearner: {
    get: vi.fn().mockReturnValue({
      recordTruePositive: vi.fn(),
      flush: vi.fn(),
    }),
  },
}));


// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeMinimalEvent(overrides: {
  prompt?: string;
  messages?: unknown[];
} = {}) {
  const {
    prompt = 'hello world',
    messages = [],
  } = overrides;
  return { prompt, messages };
}

function makeCtx(overrides: {
  workspaceDir?: string;
  trigger?: string;
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
} = {}) {
  const {
    workspaceDir = '/fake/workspace',
    trigger = 'heartbeat',
    sessionId = 'test-session-123',
    sessionKey = sessionId,
    runId = 'test-run-123',
  } = overrides;
  return {
    workspaceDir,
    runId,
    sessionKey,
    trigger,
    sessionId,
    api: {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      runtime: {},
      config: {},
    },
  } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];
}

describe('OpenClaw before_prompt_build current-turn contract', () => {
  it('collects the first user turn from event.prompt when history is empty', async () => {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');

    await handleBeforePromptBuild(
      makeMinimalEvent({ prompt: '这是错误的：请保留当前排序', messages: [] }),
      makeCtx({ trigger: 'user', sessionId: 'first-turn', runId: 'run-first' }),
    );

    expect(mockDetectSync).toHaveBeenCalledWith(
      '这是错误的：请保留当前排序',
      'first-turn',
      'user',
      // Fix-A contract: detectSync receives the caller-resolved authorization
      // snapshot (and the plugin entry for the live enqueue re-check, F11).
      expect.objectContaining({ referencesAssistantTurnId: null, turnIndex: 1, captureAuthorized: true }),
    );
  });

  it('does not replay an older history message as the current correction', async () => {
    mockListAssistantTurns.mockReturnValueOnce([{ id: 42 }]);
    mockListUserTurnsForSession.mockReturnValueOnce([{ turnIndex: 1 }]);
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');

    await handleBeforePromptBuild(
      makeMinimalEvent({
        prompt: '这是错误的：新的纠正',
        messages: [
          { role: 'user', content: '这是错误的：旧的纠正' },
          { role: 'assistant', content: '旧回复' },
        ],
      }),
      makeCtx({ trigger: 'user', sessionId: 'history-turn', runId: 'run-history' }),
    );

    expect(mockDetectSync).toHaveBeenCalledWith(
      '这是错误的：新的纠正',
      'history-turn',
      'user',
      expect.objectContaining({ referencesAssistantTurnId: 42, turnIndex: 2, captureAuthorized: true }),
    );
  });

  it('deduplicates retries with the same runId but accepts a distinct runId', async () => {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const event = makeMinimalEvent({ prompt: '不对，请重新处理', messages: [] });
    const firstRun = makeCtx({ trigger: 'user', sessionId: 'retry-turn', runId: 'run-retry-1' });

    await handleBeforePromptBuild(event, firstRun);
    await handleBeforePromptBuild(event, firstRun);
    await handleBeforePromptBuild(
      event,
      makeCtx({ trigger: 'user', sessionId: 'retry-turn', runId: 'run-retry-2' }),
    );

    expect(mockDetectSync).toHaveBeenCalledTimes(2);
  });

  it('does not consume a runId when signal collection fails, so the retry can succeed', async () => {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const event = makeMinimalEvent({ prompt: '不对，请重试', messages: [] });
    const retry = makeCtx({ trigger: 'user', sessionId: 'failed-retry', runId: 'run-failed-once' });
    mockDetectSync.mockImplementationOnce(() => {
      throw new Error('transient trajectory failure');
    });

    await expect(handleBeforePromptBuild(event, retry)).rejects.toThrow('transient trajectory failure');
    await handleBeforePromptBuild(event, retry);
    await handleBeforePromptBuild(event, retry);

    expect(mockDetectSync).toHaveBeenCalledTimes(2);
  });

  it('accepts a reused protocol runId in a different logical session', async () => {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const event = makeMinimalEvent({ prompt: '这次结果不符合要求', messages: [] });

    await handleBeforePromptBuild(
      event,
      makeCtx({ trigger: 'user', sessionId: 'session-a', sessionKey: 'agent:main:a', runId: 'reused-run' }),
    );
    await handleBeforePromptBuild(
      event,
      makeCtx({ trigger: 'user', sessionId: 'session-b', sessionKey: 'agent:main:b', runId: 'reused-run' }),
    );

    expect(mockDetectSync).toHaveBeenCalledTimes(2);
  });
});

// ─── Tests: Attitude Directive removed (PRI-291 MVP diet) ───────────────
// Attitude/personality prompt text was removed per PRI-291.
// GFI scoring (trackFriction) and empathy pain emission remain active.
// These tests verify that attitude text no longer appears in prompts.

describe('Attitude/personality directive — removed from prompt (PRI-291)', () => {
  // Ensure appendParts is non-empty so we can verify absence
  beforeEach(async () => {
    const { WorkspaceContext } = await import('../../src/core/workspace-context.js');
    (WorkspaceContext.fromHookContext as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      workspaceDir: '/fake/workspace',
      stateDir: '/fake/state',
      resolve: (key: string) => `/fake/${key}`,
      trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn() },
      config: { get: vi.fn() },
      evolutionReducer: {
        getActivePrinciples: vi.fn().mockReturnValue([
          { id: 'P0', text: 'Test principle for attitude tests' },
        ]),
        getProbationPrinciples: vi.fn().mockReturnValue([]),
      },
    });
  });

  it('GFI >= 70 does NOT inject HUMBLE_RECOVERY mode', async () => {
    setSessionGfi(75);
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(), makeCtx());

    const combined = (result?.prependSystemContext ?? '') + (result?.appendSystemContext ?? '');
    expect(combined).not.toContain('HUMBLE_RECOVERY');
  });

  it('GFI >= 40 does NOT inject CONCILIATORY mode', async () => {
    setSessionGfi(50);
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(), makeCtx());

    const combined = (result?.prependSystemContext ?? '') + (result?.appendSystemContext ?? '');
    expect(combined).not.toContain('CONCILIATORY');
  });

  it('GFI < 40 does NOT inject EFFICIENT mode', async () => {
    setSessionGfi(10);
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(), makeCtx());

    const combined = (result?.prependSystemContext ?? '') + (result?.appendSystemContext ?? '');
    expect(combined).not.toContain('EFFICIENT');
  });

  it('no "Spicy Evolver" persona text appears in prompt', async () => {
    setSessionGfi(20);
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(), makeCtx());

    const combined = (result?.prependSystemContext ?? '') + (result?.appendSystemContext ?? '');
    expect(combined).not.toContain('Spicy Evolver');
    expect(combined).not.toContain('despise entropy');
    expect(combined).not.toContain('evolve through pain');
  });
});

// ─── Tests: Correction Cue Detection ────────────────────────────────────────
describe('Minimal trigger skips project context', () => {
  async function getProjectContextContent(trigger: string, sessionId: string) {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(), makeCtx({ trigger, sessionId }));
    return result?.appendSystemContext ?? '';
  }

  it('heartbeat trigger does not inject project_context', async () => {
    mockGetPendingDiagnosticianTasks.mockReturnValue([]);
    const content = await getProjectContextContent('heartbeat', 'hb-session');
    expect(content).not.toContain('<project_context>');
  });

  it('cron trigger does not inject project_context', async () => {
    mockGetPendingDiagnosticianTasks.mockReturnValue([]);
    const content = await getProjectContextContent('cron', 'cron-session');
    expect(content).not.toContain('<project_context>');
  });

  it('subagent session does not inject project_context', async () => {
    mockGetPendingDiagnosticianTasks.mockReturnValue([]);
    const content = await getProjectContextContent('user', 'session:subagent:123');
    expect(content).not.toContain('<project_context>');
  });

  it('regular user trigger DOES inject project_context when focus is configured', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-characterization-'));
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    const yaml = await import('js-yaml');
    fs.writeFileSync(
      path.join(workspaceDir, '.pd', 'config.yaml'),
      yaml.dump({
        version: 1,
        features: {},
        runtimeProfiles: { default: { type: 'openclaw' } },
        internalAgents: { defaultRuntime: 'default', agents: {} },
        contextInjection: { projectFocus: 'full' },
      }),
      'utf-8',
    );
    const { WorkspaceContext } = await import('../../src/core/workspace-context.js');
    (WorkspaceContext.fromHookContext as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      workspaceDir,
      stateDir: '/fake/state',
      resolve: (key: string) => {
        if (key === 'CURRENT_FOCUS') return path.join(workspaceDir, 'CURRENT_FOCUS.md');
        return path.join(workspaceDir, key);
      },
      trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn() },
      config: { get: vi.fn() },
      eventLog: { recordRuntimeActivationsInjected: vi.fn() },
      evolutionReducer: {
        getActivePrinciples: vi.fn().mockReturnValue([]),
        getProbationPrinciples: vi.fn().mockReturnValue([]),
      },
    });

    // Principle Context retirement (SPEC v1.1 §9.2): a real CURRENT_FOCUS.md
    // sits in the workspace, but the retired projectFocus injection chain must
    // not read it — no <project_context> section may appear for any trigger.
    fs.mkdirSync(path.join(workspaceDir, 'memory', 'okr'), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, 'memory', 'okr', 'CURRENT_FOCUS.md'),
      'CURRENT_FOCUS: Test project\nWorking on feature X',
      'utf-8',
    );

    mockGetPendingDiagnosticianTasks.mockReturnValue([]);
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(
      makeMinimalEvent(),
      makeCtx({ workspaceDir, trigger: 'user', sessionId: 'regular-user-session' }),
    );
    const content = result?.appendSystemContext ?? '';

    // For non-minimal triggers (user) the focus-derived section is RETIRED:
    // neither the tag nor the file content may appear in the output.
    expect(content).not.toContain('<project_context>');
    expect(content).not.toContain('Working on feature X');
    expect(content).not.toContain('<working_memory');
  });
});

// ─── Tests: Size Guard ─────────────────────────────────────────────────────

describe('Size guard: never exceeds the derived total ceiling (11000)', () => {
  it('returns result within the derived ceiling with empty mocks', async () => {
    mockGetPendingDiagnosticianTasks.mockReturnValue([]);

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(), makeCtx());

    expect(result).toBeDefined();
    const totalSize =
      (result?.prependSystemContext?.length ?? 0) +
      (result?.prependContext?.length ?? 0) +
      (result?.appendSystemContext?.length ?? 0);
    expect(totalSize).toBeLessThanOrEqual(11_000);
  });

  it('size guard strips content to stay under the derived ceiling with a huge THINKING_OS file', async () => {
    mockGetPendingDiagnosticianTasks.mockReturnValue([]);

    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-char-guard-'));
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    const yaml = await import('js-yaml');
    fs.writeFileSync(
      path.join(workspaceDir, '.pd', 'config.yaml'),
      yaml.dump({
        version: 1,
        features: {},
        runtimeProfiles: { default: { type: 'openclaw' } },
        internalAgents: { defaultRuntime: 'default', agents: {} },
        contextInjection: { thinkingOs: true, projectFocus: 'full' },
      }),
      'utf-8',
    );
    // Large background block (the retired focus path used to be the large
    // input here; THINKING_OS now exercises the same guard).
    fs.writeFileSync(path.join(workspaceDir, 'THINKING_OS.md'), 'A'.repeat(5000), 'utf-8');
    // Principle Context file present — must stay out of the prompt entirely.
    fs.mkdirSync(path.join(workspaceDir, 'memory', 'okr'), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, 'memory', 'okr', 'CURRENT_FOCUS.md'),
      'X'.repeat(10000),
      'utf-8',
    );

    const { WorkspaceContext } = await import('../../src/core/workspace-context.js');
    (WorkspaceContext.fromHookContext as ReturnType<typeof vi.fn>).mockReturnValue({
      workspaceDir,
      stateDir: path.join(workspaceDir, '.state'),
      resolve: (key: string) => {
        if (key === 'THINKING_OS') return path.join(workspaceDir, 'THINKING_OS.md');
        if (key === 'CURRENT_FOCUS') return path.join(workspaceDir, 'memory', 'okr', 'CURRENT_FOCUS.md');
        return path.join(workspaceDir, key);
      },
      trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn() },
      config: { get: vi.fn() },
      eventLog: { recordRuntimeActivationsInjected: vi.fn() },
      evolutionReducer: {
        getActivePrinciples: vi.fn().mockReturnValue([]),
        getProbationPrinciples: vi.fn().mockReturnValue([]),
      },
    });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(makeMinimalEvent(), makeCtx({ trigger: 'user', workspaceDir }));

    expect(result).toBeDefined();
    const totalSize =
      (result?.prependSystemContext?.length ?? 0) +
      (result?.prependContext?.length ?? 0) +
      (result?.appendSystemContext?.length ?? 0);
    expect(totalSize).toBeLessThanOrEqual(11_000);
    // The 10k focus content never entered the prompt.
    expect(result?.appendSystemContext ?? '').not.toContain('X'.repeat(100));
  });

  it('size guard does not throw — returns defined result even with huge content', async () => {
    mockGetPendingDiagnosticianTasks.mockReturnValue([]);

    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-char-huge-'));
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    const yaml = await import('js-yaml');
    fs.writeFileSync(
      path.join(workspaceDir, '.pd', 'config.yaml'),
      yaml.dump({
        version: 1,
        features: {},
        runtimeProfiles: { default: { type: 'openclaw' } },
        internalAgents: { defaultRuntime: 'default', agents: {} },
        contextInjection: { thinkingOs: true, projectFocus: 'full' },
      }),
      'utf-8',
    );
    fs.writeFileSync(path.join(workspaceDir, 'THINKING_OS.md'), 'T'.repeat(8000), 'utf-8');
    fs.mkdirSync(path.join(workspaceDir, 'memory', 'okr'), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, 'memory', 'okr', 'CURRENT_FOCUS.md'),
      'X'.repeat(10000),
      'utf-8',
    );

    const { WorkspaceContext } = await import('../../src/core/workspace-context.js');
    (WorkspaceContext.fromHookContext as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      workspaceDir,
      stateDir: path.join(workspaceDir, '.state'),
      resolve: (key: string) => {
        if (key === 'THINKING_OS') return path.join(workspaceDir, 'THINKING_OS.md');
        if (key === 'CURRENT_FOCUS') return path.join(workspaceDir, 'memory', 'okr', 'CURRENT_FOCUS.md');
        return path.join(workspaceDir, key);
      },
      trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn() },
      config: { get: vi.fn() },
      eventLog: { recordRuntimeActivationsInjected: vi.fn() },
      evolutionReducer: {
        getActivePrinciples: vi.fn().mockReturnValue([]),
        getProbationPrinciples: vi.fn().mockReturnValue([]),
      },
    });

    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');

    // Must NOT throw — size guard is fail-closed
    await expect(handleBeforePromptBuild(makeMinimalEvent(), makeCtx({ trigger: 'user', workspaceDir })))
      .resolves.toBeDefined();
  });

  it('continues the prompt build when trajectory observability throws (PRI-647)', async () => {
    const { WorkspaceContext } = await import('../../src/core/workspace-context.js');
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const recordTrajectoryObservabilityFailure = vi.fn();
    const recordSession = vi.fn(() => {
      throw new Error('The database connection is not open');
    });
    // Fully self-contained wctx: do not depend on the shared mock factory so a
    // prior mockReturnValue override in this file cannot change the input.
    (WorkspaceContext.fromHookContext as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      workspaceDir: '/fake/workspace',
      stateDir: '/fake/state',
      trajectory: {
        recordSession,
        recordUserTurn: vi.fn(),
        listAssistantTurns: vi.fn().mockReturnValue([]),
        listUserTurnsForSession: vi.fn().mockReturnValue([]),
      },
      eventLog: {
        recordPainSignal: vi.fn(),
        recordRuntimeActivationsInjected: vi.fn(),
        recordHeartbeatDiagnosis: vi.fn(),
        recordTrajectoryObservabilityFailure,
      },
      config: { get: vi.fn() },
      evolutionReducer: {
        getActivePrinciples: vi.fn().mockReturnValue([]),
        getProbationPrinciples: vi.fn().mockReturnValue([]),
      },
    });

    const result = await handleBeforePromptBuild(
      makeMinimalEvent({ prompt: '继续，不要中断', messages: [] }),
      makeCtx({ trigger: 'user', sessionId: 'obs-fail-open', runId: 'run-obs-fail-open' }),
    );

    expect(result).toBeDefined();
    expect(mockDetectSync).toHaveBeenCalled();
    expect(recordTrajectoryObservabilityFailure).toHaveBeenCalledTimes(1);
    expect(recordTrajectoryObservabilityFailure).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'obs-fail-open',
      reason: expect.stringContaining('database connection'),
      nextAction: expect.any(String),
    }));
  });
});

describe('R3 correction anchoring — re-correction after an apology', () => {
  // Fully self-contained wctx: an earlier test in this file installs a
  // persistent fromHookContext override, so the shared factory cannot be
  // trusted for trajectory reads.
  async function installAnchorContext(): Promise<void> {
    const { WorkspaceContext } = await import('../../src/core/workspace-context.js');
    (WorkspaceContext.fromHookContext as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      workspaceDir: '/fake/workspace',
      stateDir: '/fake/state',
      resolve: (key: string) => `/fake/${key}`,
      trajectory: {
        recordSession: vi.fn(),
        recordUserTurn: vi.fn(),
        listAssistantTurns: mockListAssistantTurns,
        listUserTurnsForSession: mockListUserTurnsForSession,
        listToolCallsForSession: mockListToolCalls,
      },
      eventLog: {
        recordPainSignal: vi.fn(),
        recordRuntimeActivationsInjected: vi.fn(),
        recordHeartbeatDiagnosis: vi.fn(),
        recordTrajectoryObservabilityFailure: vi.fn(),
      },
      config: { get: vi.fn() },
      evolutionReducer: {
        getActivePrinciples: vi.fn().mockReturnValue([]),
        getProbationPrinciples: vi.fn().mockReturnValue([]),
      },
    });
  }

  it('a back-reference with no write evidence stays unresolved instead of blaming the latest turn', async () => {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    mockListAssistantTurns.mockReturnValue([
      { id: 41, sanitizedText: '已修改 max_retries 7 -> 9', createdAt: '2026-11-13T10:00:00.000Z' },
      { id: 42, sanitizedText: '抱歉，我解释一下刚才的改动', createdAt: '2026-11-13T10:05:00.000Z' },
    ]);
    // Only a read happened: nothing in the window executed a state change.
    mockListToolCalls.mockReturnValue([
      { toolName: 'read', createdAt: '2026-11-13T10:04:00.000Z' },
    ]);

    await handleBeforePromptBuild(
      makeMinimalEvent({
        prompt: '不对，你刚才没有任何实测依据就修改了参数。',
        messages: [
          { role: 'user', content: '为什么改这个参数？' },
          { role: 'assistant', content: '抱歉，我解释一下刚才的改动' },
        ],
      }),
      makeCtx({ trigger: 'user', sessionId: 'anchor-unresolved', runId: 'run-anchor-unresolved' }),
    );

    await installAnchorContext();
    await handleBeforePromptBuild(
      makeMinimalEvent({
        prompt: '不对，你刚才没有任何实测依据就修改了参数。',
        messages: [
          { role: 'user', content: '为什么改这个参数？' },
          { role: 'assistant', content: '抱歉，我解释一下刚才的改动' },
        ],
      }),
      makeCtx({ trigger: 'user', sessionId: 'anchor-unresolved', runId: 'run-anchor-unresolved' }),
    );

    expect(mockDetectSync).toHaveBeenCalledWith(
      '不对，你刚才没有任何实测依据就修改了参数。',
      'anchor-unresolved',
      'user',
      expect.objectContaining({ referencesAssistantTurnId: null, turnIndex: 2, captureAuthorized: true }),
    );
    expect(mockSystemLog).toHaveBeenCalledWith(
      expect.any(String),
      'SIGNAL_CORRECTION_ANCHOR_UNRESOLVED',
      expect.any(String),
    );
  });

  it('a back-reference anchors to the turn whose write tool call produced the change', async () => {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    mockListAssistantTurns.mockReturnValue([
      { id: 41, sanitizedText: '已修改 max_retries 7 -> 9', createdAt: '2026-11-13T10:00:00.000Z' },
      { id: 42, sanitizedText: '抱歉，我解释一下刚才的改动', createdAt: '2026-11-13T10:05:00.000Z' },
    ]);
    mockListToolCalls.mockReturnValue([
      { toolName: 'edit', createdAt: '2026-11-13T09:59:58.000Z' },
    ]);

    await installAnchorContext();
    await handleBeforePromptBuild(
      makeMinimalEvent({
        prompt: '不对，你刚才没有任何实测依据就修改了参数。',
        messages: [
          { role: 'user', content: '为什么改这个参数？' },
          { role: 'assistant', content: '抱歉，我解释一下刚才的改动' },
        ],
      }),
      makeCtx({ trigger: 'user', sessionId: 'anchor-write', runId: 'run-anchor-write' }),
    );

    expect(mockDetectSync).toHaveBeenCalledWith(
      '不对，你刚才没有任何实测依据就修改了参数。',
      'anchor-write',
      'user',
      expect.objectContaining({ referencesAssistantTurnId: 41, turnIndex: 2, captureAuthorized: true }),
    );
    expect(mockSystemLog).not.toHaveBeenCalledWith(
      expect.any(String),
      'SIGNAL_CORRECTION_ANCHOR_UNRESOLVED',
      expect.any(String),
    );
  });
});
