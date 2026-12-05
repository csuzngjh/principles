import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CorrectionCueLearner, KeywordOptimizationService, recordConversationIngestionConsent } from '@principles/host-runtime';
import { WorkspaceContext } from '../../src/core/workspace-context.js';

const mockLearner = {
  getStore: vi.fn(() => ({ keywords: [{ term: 'wrong', weight: 0.5, truePositiveCount: 1, falsePositiveCount: 2 }] })),
};

const mockDb = {
  listRecentSessions: vi.fn(() => [{ sessionId: 'session-1' }]),
  listUserTurnsForSession: vi.fn(() => [{ rawExcerpt: 'User said wrong input', correctionDetected: true, correctionCue: 'wrong' }]),
};

const mockOptimizationService = {
  buildTrajectoryHistory: vi.fn(async () => [
    { sessionId: 'session-1', timestamp: 'now', term: 'wrong', userMessage: '' }
  ]),
  applyResult: vi.fn(),
};

vi.mock('../../src/core/trajectory.js', () => ({
  TrajectoryRegistry: {
    get: vi.fn(() => mockDb),
    clear: vi.fn(),
  },
}));

beforeEach(() => {
  vi.spyOn(CorrectionCueLearner, 'get').mockReturnValue(mockLearner as unknown as CorrectionCueLearner);
  vi.spyOn(KeywordOptimizationService, 'get').mockReturnValue(mockOptimizationService as unknown as KeywordOptimizationService);
});
afterEach(() => vi.restoreAllMocks());

// PRI-307: Mock the pd-config-loader instead of @principles/core/runtime
// The service now reads .pd/config.yaml via resolveObserverConfig
vi.mock('../../src/core/pd-config-loader.js', () => {
  return {
    loadPdConfigForPlugin: vi.fn(() => ({
      ok: true,
      effective: {
        config: {
          version: 1,
          features: {
            prompt: { category: 'core', enabled: true },
            code_tool_hook: { category: 'core', enabled: true },
            defer_archive: { category: 'core', enabled: true },
            correction_observer: { category: 'quiet', enabled: true },
            gfi: { category: 'quiet', enabled: false },
          },
          runtimeProfiles: {
            'openclaw.default': { type: 'openclaw', source: 'default' },
            'pd.anthropic-sonnet': { type: 'pi-ai', provider: 'anthropic', model: 'claude-3-5-sonnet', apiKeyEnv: 'ANTHROPIC_API_KEY', timeoutMs: 30000 },
          },
          internalAgents: {
            defaultRuntime: 'openclaw.default',
            agents: {
              diagnostician: { enabled: true },
              dreamer: { enabled: true },
              scribe: { enabled: true },
              artificer: { enabled: true },
              philosopher: { enabled: false },
              evaluator: { enabled: false },
              rolloutReviewer: { enabled: false },
              correctionObserver: { enabled: true, runtimeProfile: 'pd.anthropic-sonnet' },
            },
          },
        },
        warnings: [],
      },
      source: 'defaults',
      configPath: '.pd/config.yaml',
      warnings: [],
      errors: [],
    })),
    loadFeatureFlagFromConfig: vi.fn(() => ({ enabled: true, source: 'defaults' })),
    resolveObserverConfig: vi.fn((_workspaceDir: string, flagId: string, _agentName: string) => {
      // Default: return disabled for correction_observer (no config file in test tmp dirs)
      if (flagId === 'correction_observer') {
        return {
          enabled: true,
          readiness: 'not_ready',
          source: 'defaults',
          reason: 'pi-ai profile configured with apiKeyEnv',
          nextAction: 'Run pd runtime probe',
          runtimeProfileId: 'pd.anthropic-sonnet',
          runtimeProfileType: 'pi-ai',
          apiKeyEnv: 'ANTHROPIC_API_KEY',
          apiKeyPresent: !!process.env.ANTHROPIC_API_KEY,
          provider: 'anthropic',
          model: 'claude-3-5-sonnet',
          timeoutMs: 30000,
          baseUrl: null,
        };
      }
      return {
        enabled: false,
        readiness: 'disabled',
        source: 'defaults',
        reason: `${flagId} is disabled`,
        nextAction: `Set features.${flagId}.enabled=true in .pd/config.yaml`,
        runtimeProfileId: null,
        runtimeProfileType: null,
        apiKeyEnv: null,
        apiKeyPresent: false,
        provider: null,
        model: null,
        timeoutMs: null,
        baseUrl: null,
      };
    }),
    getPdConfigPath: vi.fn((workspaceDir: string) => path.join(workspaceDir, '.pd', 'config.yaml')),
  };
});

const mockDispatch = vi.fn().mockResolvedValue({
  updated: true,
  summary: 'Keyword store optimized',
  updates: { wrong: { action: 'update', weight: 0.4, reasoning: 'slightly high FP' } }
});

const mockRegister = vi.fn();

vi.mock('@principles/core/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@principles/core/runtime')>();
  return {
    ...actual,
    PiAiRuntimeAdapter: class {},
    CorrectionObserver: class {},
    AgentScheduler: class {
      register = mockRegister;
      dispatch = mockDispatch;
    },
  };
});

import { CorrectionObserverService, runCorrectionObserverCycle, resolveCorrectionObserver } from '../../src/service/correction-observer-service.js';
import { readSignalHealth, updateSignalHealth } from '../../src/core/signal-health.js';
import { safeRmDir } from '../test-utils.js';

function changeOpenClawConsent(workspaceDir: string, decision: 'granted' | 'revoked'): void {
  expect(recordConversationIngestionConsent(workspaceDir, 'openclaw', {
    decision, decidedVia: 'owner_directive', disclosureVersion: 'test-v1', evidenceRef: 'openclaw-observer-test',
  }).ok).toBe(true);
}

function makeObserverWorkspace(prefix: string, granted = true): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (granted) changeOpenClawConsent(workspaceDir, 'granted');
  return workspaceDir;
}

describe('CorrectionObserverService — Independent Service (PRI-293)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    CorrectionObserverService.stop?.({} as any);
  });

  it('has correct service id', () => {
    expect(CorrectionObserverService.id).toBe('principles-correction-observer');
  });

  it('starts and schedules periodic cycles', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-obs-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    try {
      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger,
        config: { get: () => undefined },
      } as any);

      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('[PD:CorrectionObserver] Starting')
      );

      await vi.advanceTimersByTimeAsync(10_000);
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }

      expect(mockRegister).toHaveBeenCalled();
      expect(mockDispatch).toHaveBeenCalledWith('correction-observer', expect.objectContaining({
        parentSessionId: 'correction-observer-service',
        workspaceDir,
        recentMessages: ['User said wrong input'],
      }));

      expect(mockOptimizationService.applyResult).toHaveBeenCalledWith(expect.objectContaining({
        updated: true,
        summary: 'Keyword store optimized',
      }));
    } finally {
      CorrectionObserverService.stop?.({} as any);
      safeRmDir(workspaceDir);
    }
  });

  it('PRI-812: delivers FP-only verdicts (updated=false) to the optimization service', async () => {
    // PRI-812 C: observer 只报误报、不建议增删改时（updated=false + fpTerms），
    // 该裁决必须到达 applyResult——它是 earned-high 词项唯一的自动降级证据。
    // 旧实现 `if (result.updated)` 会把它静默吞掉。
    const workspaceDir = makeObserverWorkspace('pd-corr-obs-fponly-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    mockDispatch.mockImplementationOnce(async () => ({
      updated: false,
      fpTerms: ['wrong'],
      fpAnalysisStatus: 'completed',
      summary: 'wrong keeps firing on factual messages, no store mutations',
    }));

    try {
      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger,
        config: { get: () => undefined },
      } as any);

      await vi.advanceTimersByTimeAsync(10_000);
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }

      expect(mockDispatch).toHaveBeenCalled();
      expect(mockOptimizationService.applyResult).toHaveBeenCalledWith(expect.objectContaining({
        updated: false,
        fpTerms: ['wrong'],
        fpAnalysisStatus: 'completed',
      }));
    } finally {
      CorrectionObserverService.stop?.({} as any);
      safeRmDir(workspaceDir);
    }
  });

  it('PRI-823: recentMessages window covers 10 sessions, aligned with trajectoryHistory', async () => {
    // FP 反证证据面（recentMessages 摘录）必须与命中历史（trajectoryHistory，
    // buildTrajectoryHistory 内 slice(0,10)）同宽——超出文本窗口的命中事件
    // 对观察员不可判定。锁定 MAX_PAYLOAD_SESSIONS=10 的对齐关系。
    const workspaceDir = makeObserverWorkspace('pd-corr-obs-window-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    const sessions = Array.from({ length: 12 }, (_, i) => ({ sessionId: `session-${i + 1}` }));
    mockDb.listRecentSessions = vi.fn(() => sessions);
    mockDb.listUserTurnsForSession = vi.fn((sessionId: string) => [
      { rawExcerpt: `excerpt-of-${sessionId}`, correctionDetected: true, correctionCue: 'wrong' },
    ]);

    try {
      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger,
        config: { get: () => undefined },
      } as any);

      await vi.advanceTimersByTimeAsync(10_000);
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }

      expect(mockDispatch).toHaveBeenCalledWith('correction-observer', expect.objectContaining({
        workspaceDir,
      }));
      const payload = mockDispatch.mock.calls.find((c) => c[0] === 'correction-observer')?.[1] as {
        recentMessages: string[];
      };
      // 覆盖最近 10 个会话（session-1..10），不含 11/12
      for (let i = 1; i <= 10; i++) {
        expect(payload.recentMessages).toContain(`excerpt-of-session-${i}`);
      }
      expect(payload.recentMessages).not.toContain('excerpt-of-session-11');
      expect(payload.recentMessages).not.toContain('excerpt-of-session-12');
    } finally {
      CorrectionObserverService.stop?.({} as any);
      mockDb.listRecentSessions = vi.fn(() => [{ sessionId: 'session-1' }]);
      mockDb.listUserTurnsForSession = vi.fn(() => [{ rawExcerpt: 'User said wrong input', correctionDetected: true, correctionCue: 'wrong' }]);
      safeRmDir(workspaceDir);
    }
  });

  it('stops cleanly and cancels pending timer', () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-obs-stop-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    try {
      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger,
        config: { get: () => undefined },
      } as any);

      CorrectionObserverService.stop?.({} as any);

      vi.advanceTimersByTime(30_000);

      expect(mockDispatch).not.toHaveBeenCalled();
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('does not reschedule after stop during active cycle (P2 fix)', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-obs-race-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    let cycleResolve: () => void;
    const cyclePromise = new Promise<void>(r => { cycleResolve = r; });
    mockDispatch.mockImplementationOnce(async () => {
      cycleResolve!();
      return { updated: false, summary: 'in-flight' };
    });

    try {
      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger,
        config: { get: () => undefined },
      } as any);

      await vi.advanceTimersByTimeAsync(10_000);
      await cyclePromise;

      CorrectionObserverService.stop?.({} as any);

      vi.advanceTimersByTime(15 * 60 * 1000 * 2);

      expect(mockDispatch).toHaveBeenCalledTimes(1);
    } finally {
      CorrectionObserverService.stop?.({} as any);
      safeRmDir(workspaceDir);
    }
  });

  it('logs structured reason when workspaceDir is missing (ERR-002)', () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    CorrectionObserverService.start({
      workspaceDir: undefined as any,
      logger,
      config: { get: () => undefined },
    } as any);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('workspaceDir not found')
    );
  });

  it('double start same workspace only dispatches one loop (P1 fix)', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-dbl-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger1 = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const logger2 = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    try {
      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger: logger1,
        config: { get: () => undefined },
      } as any);

      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger: logger2,
        config: { get: () => undefined },
      } as any);

      expect(logger2.info).toHaveBeenCalledWith(
        expect.stringContaining('Already started')
      );

      await vi.advanceTimersByTimeAsync(10_000);
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }

      expect(mockDispatch).toHaveBeenCalledTimes(1);
    } finally {
      CorrectionObserverService.stop?.({} as any);
      safeRmDir(workspaceDir);
    }
  });

  it('stop after double start cancels all timers and allows clean restart', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-stopdbl-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    try {
      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger,
        config: { get: () => undefined },
      } as any);

      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger,
        config: { get: () => undefined },
      } as any);

      CorrectionObserverService.stop?.({} as any);

      vi.advanceTimersByTime(30_000);

      expect(mockDispatch).not.toHaveBeenCalled();

      CorrectionObserverService.start({
        workspaceDir,
        stateDir,
        logger,
        config: { get: () => undefined },
      } as any);

      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('[PD:CorrectionObserver] Starting')
      );
    } finally {
      CorrectionObserverService.stop?.({} as any);
      safeRmDir(workspaceDir);
    }
  });
});

describe('runCorrectionObserverCycle — Independent Execution', () => {
  it.each(['missing', 'revoked'] as const)('does not read optimization turns or call the model with %s consent', async (consent) => {
    const workspaceDir = makeObserverWorkspace('pd-corr-consent-', consent === 'revoked');
    if (consent === 'revoked') changeOpenClawConsent(workspaceDir, 'revoked');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    vi.clearAllMocks();
    try {
      await runCorrectionObserverCycle(WorkspaceContext.fromHookContext({ workspaceDir }), logger as any);
      expect(mockDb.listRecentSessions).not.toHaveBeenCalled();
      expect(mockDb.listUserTurnsForSession).not.toHaveBeenCalled();
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(mockOptimizationService.applyResult).not.toHaveBeenCalled();
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('does not apply a model result after OpenClaw consent is withdrawn during dispatch', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-revoke-during-');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    vi.clearAllMocks();
    mockDispatch.mockImplementationOnce(async () => {
      changeOpenClawConsent(workspaceDir, 'revoked');
      return { updated: true, summary: 'must not persist' };
    });
    try {
      await runCorrectionObserverCycle(WorkspaceContext.fromHookContext({ workspaceDir }), logger as any);
      expect(mockDispatch).toHaveBeenCalledTimes(1);
      expect(mockOptimizationService.applyResult).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('must not persist'));
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('skips cycle when no recent sessions exist', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-cycle-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    mockDb.listRecentSessions.mockReturnValueOnce([]);

    try {
      await runCorrectionObserverCycle(wctx, logger as any);

      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('No recent sessions found')
      );
      expect(mockDispatch).not.toHaveBeenCalled();
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('logs structured error on cycle failure (ERR-002)', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-err-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    mockDb.listRecentSessions.mockImplementationOnce(() => {
      throw new Error('DB connection failed');
    });

    try {
      await runCorrectionObserverCycle(wctx, logger as any);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Correction observer cycle failed')
      );
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  // P2-E: observer 只看最近的 user 回合。若最新会话的 updated_at 不晚于上次成功
  // 的周期，本轮输入与上轮完全相同，重跑只是再花一次调用。
  it('skips the optimization cycle when no new turns arrived since the last success', async () => {
    vi.clearAllMocks();
    const workspaceDir = makeObserverWorkspace('pd-corr-noop-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    updateSignalHealth(stateDir, (s) => { s.observerLastSuccessAt = '2026-01-02T00:00:00.000Z'; });

    const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    mockDb.listRecentSessions.mockReturnValueOnce([
      { sessionId: 'session-1', startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
    ]);

    try {
      await runCorrectionObserverCycle(wctx, logger as any);

      expect(mockDispatch).not.toHaveBeenCalled();
      expect(mockOptimizationService.buildTrajectoryHistory).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('No new turns since'));
      // 跳过也要推进成功时间戳，否则下一轮会重复判定同一份输入
      expect(readSignalHealth(stateDir)?.observerLastSuccessAt).not.toBe('2026-01-02T00:00:00.000Z');
      // 跳过是正常完成，不累计失败
      expect(readSignalHealth(stateDir)?.observerConsecutiveFailures).toBe(0);
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('still runs when a newer turn arrived after the last success', async () => {
    vi.clearAllMocks();
    const workspaceDir = makeObserverWorkspace('pd-corr-newturn-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    updateSignalHealth(stateDir, (s) => { s.observerLastSuccessAt = '2026-01-02T00:00:00.000Z'; });

    const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    mockDb.listRecentSessions.mockReturnValueOnce([
      { sessionId: 'session-1', startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:01.000Z' },
    ]);

    try {
      await runCorrectionObserverCycle(wctx, logger as any);
      expect(mockDispatch).toHaveBeenCalledTimes(1);
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('caps the payload: at most 40 recent messages, each truncated to 400 chars', async () => {
    vi.clearAllMocks();
    const workspaceDir = makeObserverWorkspace('pd-corr-cap-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    mockDb.listRecentSessions.mockReturnValueOnce(
      Array.from({ length: 10 }, (_, i) => ({
        sessionId: `session-${i}`,
        startedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
      })),
    );
    const longExcerpt = `y${'x'.repeat(999)}`;
    mockDb.listUserTurnsForSession.mockReturnValue(
      Array.from({ length: 10 }, () => ({ rawExcerpt: longExcerpt })),
    );

    try {
      await runCorrectionObserverCycle(wctx, logger as any);

      expect(mockDispatch).toHaveBeenCalledTimes(1);
      const payload = mockDispatch.mock.calls[0][1] as { recentMessages: string[]; trajectoryHistory: unknown[] };
      expect(payload.recentMessages.length).toBe(40);
      expect(Math.max(...payload.recentMessages.map((m) => m.length))).toBe(401); // 400 chars + ellipsis
      expect(payload.recentMessages[0].endsWith('…')).toBe(true);
      expect(Array.isArray(payload.trajectoryHistory)).toBe(true);
    } finally {
      mockDb.listUserTurnsForSession.mockReturnValue(
        [{ rawExcerpt: 'User said wrong input', correctionDetected: true, correctionCue: 'wrong' }] as any,
      );
      safeRmDir(workspaceDir);
    }
  });
});

describe('resolveCorrectionObserver — Configuration Resolution (PRI-307)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns observer when API key env is set with pi-ai profile', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-resolve-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    process.env.ANTHROPIC_API_KEY = 'test-key';

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    try {
      const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
      const result = resolveCorrectionObserver(wctx, logger as any);

      // With mocked resolveObserverConfig returning enabled + not_ready, should return observer
      expect(result).not.toBeNull();
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      safeRmDir(workspaceDir);
    }
  });

  it('returns null when observer is disabled in config', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-disabled-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    // Override the mock to return disabled
    const { resolveObserverConfig } = await import('../../src/core/pd-config-loader.js');
    vi.mocked(resolveObserverConfig).mockReturnValueOnce({
      enabled: false,
      readiness: 'disabled',
      source: 'defaults',
      reason: 'correction_observer is disabled in .pd/config.yaml',
      nextAction: 'Set features.correction_observer.enabled=true in .pd/config.yaml to enable',
      runtimeProfileId: null,
      runtimeProfileType: null,
      apiKeyEnv: null,
      apiKeyPresent: false,
      provider: null,
      model: null,
      timeoutMs: null,
      baseUrl: null,
    });

    try {
      const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
      const result = resolveCorrectionObserver(wctx, logger as any);

      expect(result).toBeNull();
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('returns null and warns for a non-pi-ai runtime profile (ADR-0029 fail-closed)', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-retired-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    // Defends the service-level guard even if the loader ever reports a retired
    // profile as ready/not_ready instead of needs_setup.
    const { resolveObserverConfig } = await import('../../src/core/pd-config-loader.js');
    vi.mocked(resolveObserverConfig).mockReturnValueOnce({
      enabled: true,
      readiness: 'not_ready',
      source: 'defaults',
      reason: 'legacy openclaw profile',
      nextAction: 'none',
      runtimeProfileId: 'openclaw.default',
      runtimeProfileType: 'openclaw',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      apiKeyPresent: true,
      provider: 'lmstudio',
      model: 'qwen3',
      timeoutMs: null,
      baseUrl: null,
    });

    try {
      const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
      const result = resolveCorrectionObserver(wctx, logger as any);

      expect(result).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ADR-0029'));
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('returns null when observer needs setup (no API key)', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-needs-setup-');
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    // Override the mock to return needs_setup
    const { resolveObserverConfig } = await import('../../src/core/pd-config-loader.js');
    vi.mocked(resolveObserverConfig).mockReturnValueOnce({
      enabled: true,
      readiness: 'needs_setup',
      source: 'defaults',
      reason: "Environment variable 'ANTHROPIC_API_KEY' is not set or empty",
      nextAction: 'Set the environment variable ANTHROPIC_API_KEY with a valid API key',
      runtimeProfileId: 'pd.anthropic-sonnet',
      runtimeProfileType: 'pi-ai',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      apiKeyPresent: false,
      provider: 'anthropic',
      model: 'claude-3-5-sonnet',
      timeoutMs: 30000,
      baseUrl: null,
    });

    try {
      const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
      const result = resolveCorrectionObserver(wctx, logger as any);

      expect(result).toBeNull();
      // Should log the needs_setup reason, not noisy "no API key" cycling
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('ANTHROPIC_API_KEY')
      );
    } finally {
      safeRmDir(workspaceDir);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// AUDIT-P2-04 (2026-10-21): 批量确认消费者与 correction_observer 解耦。
// 队列（signal_confirmations）的生产者与确认 classifier 都归属 signal_collector
// 能力域；周期启动门改为「correction_observer 或 signal_collector 任一开启」。
// correction_observer 的显式关闭不影响补确认消费者。
// ═══════════════════════════════════════════════════════════════════════════

function configResult(overrides: { enabled: boolean; readiness?: string; reason?: string }) {
  return {
    enabled: overrides.enabled,
    readiness: (overrides.readiness ?? (overrides.enabled ? 'not_ready' : 'disabled')) as never,
    source: 'defaults',
    reason: overrides.reason ?? `flag ${overrides.enabled ? 'enabled' : 'disabled'}`,
    nextAction: 'test',
    runtimeProfileId: overrides.enabled ? 'pd.anthropic-sonnet' : null,
    runtimeProfileType: overrides.enabled ? 'pi-ai' : null,
    apiKeyEnv: overrides.enabled ? 'ANTHROPIC_API_KEY' : null,
    apiKeyPresent: false,
    provider: overrides.enabled ? 'anthropic' : null,
    model: overrides.enabled ? 'claude-3-5-sonnet' : null,
    timeoutMs: null,
    maxTokens: null,
    baseUrl: null,
  };
}

describe('AUDIT-P2-04: 启动门解耦 — correction_observer 关闭时消费者仍运行', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    CorrectionObserverService.stop?.({} as any);
  });

  function overrideGates(corrObserver: ReturnType<typeof configResult>, signalCollector: ReturnType<typeof configResult>) {
    return import('../../src/core/pd-config-loader.js').then(({ resolveObserverConfig }) => {
      vi.mocked(resolveObserverConfig).mockImplementation(
        (_dir: string, flagId: string) => (flagId === 'correction_observer' ? corrObserver : signalCollector) as never,
      );
    });
  }

  // 与服务模块私有常量保持一致（CORRECTION_OBSERVER_INITIAL_DELAY_MS / INTERVAL_MS）。
  const INITIAL_DELAY_MS = 10_000;
  const INTERVAL_MS = 15 * 60 * 1000;

  it('两 flag 全关 → 不启动周期（无 Starting 日志、推进定时器后无健康文件）', async () => {
    const workspaceDir = makeObserverWorkspace('pd-p2-04-both-off-');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    await overrideGates(configResult({ enabled: false }), configResult({ enabled: false }));
    try {
      CorrectionObserverService.start({ workspaceDir, logger, config: { get: () => undefined } } as any);
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('[PD:CorrectionObserver] Starting'));
      await vi.advanceTimersByTimeAsync(INITIAL_DELAY_MS + 5_000);
      expect(fs.existsSync(path.join(workspaceDir, '.state', 'signal-health.json'))).toBe(false);
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('correction_observer 关 + signal_collector 开 → 消费者-only 启动：周期跑但优化 dispatch 不发生', async () => {
    const workspaceDir = makeObserverWorkspace('pd-p2-04-consumer-only-');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    await overrideGates(configResult({ enabled: false }), configResult({ enabled: true }));
    try {
      CorrectionObserverService.start({ workspaceDir, logger, config: { get: () => undefined } } as any);
      // 模式可见：明确告知消费者-only，不静默。
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('confirmation-consumer-only mode'));

      // 推进过初始延迟 → 周期执行：健康文件被写（pendingCount 刷新 + 周期成功标记），
      // 但关键词优化 dispatch 从未发生（correction_observer 仍关）。
      await vi.advanceTimersByTimeAsync(INITIAL_DELAY_MS + 5_000);
      expect(mockDispatch).not.toHaveBeenCalled();
      const healthPath = path.join(workspaceDir, '.state', 'signal-health.json');
      expect(fs.existsSync(healthPath)).toBe(true);
      const health = JSON.parse(fs.readFileSync(healthPath, 'utf-8')) as Record<string, unknown>;
      expect(health['observerLastSuccessAt']).toBeTypeOf('string');
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('correction_observer needs_setup + signal_collector 开 → 消费者-only 启动（旧行为会整体拒绝）', async () => {
    const workspaceDir = makeObserverWorkspace('pd-p2-04-observer-setup-');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    await overrideGates(
      configResult({ enabled: true, readiness: 'needs_setup', reason: "Environment variable 'ANTHROPIC_API_KEY' is not set" }),
      configResult({ enabled: true }),
    );
    try {
      CorrectionObserverService.start({ workspaceDir, logger, config: { get: () => undefined } } as any);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('confirmation-consumer-only mode'));
      await vi.advanceTimersByTimeAsync(INITIAL_DELAY_MS + 5_000);
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(workspaceDir, '.state', 'signal-health.json'))).toBe(true);
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('stop 后无残留定时器：stop→推进时间→不再有新的健康写入', async () => {
    const workspaceDir = makeObserverWorkspace('pd-p2-04-stop-');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    await overrideGates(configResult({ enabled: false }), configResult({ enabled: true }));
    try {
      CorrectionObserverService.start({ workspaceDir, logger, config: { get: () => undefined } } as any);
      await vi.advanceTimersByTimeAsync(INITIAL_DELAY_MS + 5_000);
      const healthPath = path.join(workspaceDir, '.state', 'signal-health.json');
      const before = fs.readFileSync(healthPath, 'utf-8');

      CorrectionObserverService.stop?.({} as any);
      await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
      expect(fs.readFileSync(healthPath, 'utf-8')).toBe(before);
    } finally {
      safeRmDir(workspaceDir);
    }
  });
});
