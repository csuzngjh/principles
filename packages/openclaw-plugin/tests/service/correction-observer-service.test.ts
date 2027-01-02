import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase, correctionCueDetectionFacts } from '@principles/core/runtime';
import {
  CorrectionCueLearner, KeywordOptimizationService, recordConversationIngestionConsent,
  recordCueFeedback, resolveSharedCorrectionKeywordStoreForDetection, evaluateCorrectionSignal,
  CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID,
} from '@principles/host-runtime';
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
  applyResult: vi.fn(() => ({ applied: 0, rejected: 0, failed: 0 })),
};

vi.mock('../../src/core/trajectory.js', () => ({
  TrajectoryRegistry: {
    get: vi.fn(() => mockDb),
    clear: vi.fn(),
  },
}));

beforeEach(() => {
  vi.spyOn(CorrectionCueLearner, 'get').mockReturnValue(mockLearner as unknown as CorrectionCueLearner);
  vi.spyOn(KeywordOptimizationService.prototype, 'applyResult').mockImplementation(mockOptimizationService.applyResult);
});
afterEach(() => vi.restoreAllMocks());

// PRI-307: Mock the pd-config-loader instead of @principles/core/runtime
// The service now reads .pd/config.yaml via resolveObserverConfig
vi.mock('@principles/host-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@principles/host-runtime')>();
  return {
    ...actual,
    loadPdConfigForPlugin: vi.fn(() => ({
      ok: true,
      effective: {
        config: {
          version: 1,
          features: {
            prompt: { category: 'core', enabled: true },
            code_tool_hook: { category: 'core', enabled: true },
            defer_archive: { category: 'core', enabled: true },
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
    resolveObserverConfig: vi.fn((_workspaceDir: string, agentName: string) => {
      if (agentName === 'correctionObserver') {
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
        reason: `${agentName} is disabled`,
        nextAction: `Set internalAgents.agents.${agentName}.enabled=true in .pd/config.yaml`,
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
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try { applyTrajectorySchemaBase(db); } finally { db.close(); }
  return workspaceDir;
}

const trainingExcerpt = 'Our approved work was left undone despite the earlier agreement.';
const validationRows = [
  { excerpt: 'The migration was left undone after our discussion.', positive: true },
  { excerpt: 'The prior repair was left undone overnight.', positive: true },
  { excerpt: 'Please send the status report.', positive: false },
  { excerpt: 'The office opens tomorrow.', positive: false },
];

/** Real retained native rows and independently resolved, disjoint later examples. */
function seedTrainingAndHoldout(workspaceDir: string): void {
  resolveSharedCorrectionKeywordStoreForDetection(workspaceDir);
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  const scope = { workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, target: { id: CORRECTION_CUE_TARGET_ID, active: true } };
  const rows = [{ excerpt: trainingExcerpt, positive: true, session: 'training' },
    ...validationRows.map(row => ({ ...row, session: 'heldout' }))];
  try {
    const t = Date.now() - 120_000;
    const trainingAt = new Date(t).toISOString();
    const heldoutAt = new Date(t + 60_000).toISOString();
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('training', trainingAt, trainingAt);
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('heldout', heldoutAt, heldoutAt);
    for (const [index, row] of rows.entries()) {
      const id = db.prepare(
        'INSERT INTO user_turns(session_id,turn_index,raw_text,raw_excerpt,correction_detected,created_at) VALUES (?,?,?,?,0,?)'
      ).run(row.session, index, row.excerpt, row.excerpt, row.session === 'training' ? trainingAt : heldoutAt).lastInsertRowid;
      expect(recordCueFeedback({
        ...scope, source: { kind: row.session === 'training' ? 'classifier' : 'owner_semantic', evidenceRef: 'native-observer-fixture-' + index },
        verdict: row.positive ? 'positive' : 'negative',
        detection: { hostKind: 'openclaw', detectionKey: `openclaw|${row.session}|user_turn:${id}`, recalled: false, storeRevision: 1, attribution: [] },
      }).ok).toBe(true);
    }
  } finally { db.close(); }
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
    seedTrainingAndHoldout(workspaceDir);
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
        recentMessages: [],
        confirmedMissMessages: [trainingExcerpt],
      }));

      expect(mockOptimizationService.applyResult).toHaveBeenCalledWith(expect.objectContaining({
        updated: true,
        summary: 'Keyword store optimized',
      }), [trainingExcerpt], expect.arrayContaining(validationRows));
    } finally {
      CorrectionObserverService.stop?.({} as any);
      safeRmDir(workspaceDir);
    }
  });

  it('PRI-812: aggregate FP hints never masquerade as independently attributed verdicts', async () => {
    // Aggregate FP hints never supply the independent labels needed for
    // learning; the shared pipeline forwards a non-mutating verdict.
    const workspaceDir = makeObserverWorkspace('pd-corr-obs-fponly-');
    seedTrainingAndHoldout(workspaceDir);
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
        fpTerms: [],
        fpAnalysisStatus: 'skipped',
      }), [trainingExcerpt], expect.arrayContaining(validationRows));
    } finally {
      CorrectionObserverService.stop?.({} as any);
      safeRmDir(workspaceDir);
    }
  });

  it('keeps held-out texts out of proposal dispatch, while preserving them for local validation', async () => {
    const workspaceDir = makeObserverWorkspace('pd-corr-obs-window-');
    seedTrainingAndHoldout(workspaceDir);
    const stateDir = path.join(workspaceDir, '.state');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    try {
      CorrectionObserverService.start({ workspaceDir, stateDir, logger, config: { get: () => undefined } } as any);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockDispatch).toHaveBeenCalledTimes(1);
      expect(mockDispatch).toHaveBeenCalledWith('correction-observer', expect.objectContaining({
        workspaceDir, confirmedMissMessages: [trainingExcerpt], recentMessages: [], trajectoryHistory: [],
      }));
      const payload = JSON.stringify(mockDispatch.mock.calls[0]?.[1]);
      for (const row of validationRows) expect(payload).not.toContain(row.excerpt);
      expect(mockOptimizationService.applyResult).toHaveBeenCalledWith(expect.anything(), [trainingExcerpt], expect.arrayContaining(validationRows));
    } finally {
      CorrectionObserverService.stop?.({} as any);
      safeRmDir(workspaceDir);
    }
  });

  it('activates a validated cue on disk through the actual OpenClaw scheduler and consumes one training MISS', async () => {
    // Restore the actual persistence and matcher; only the model is replaced.
    vi.mocked(CorrectionCueLearner.get).mockRestore();
    vi.mocked(KeywordOptimizationService.prototype.applyResult).mockRestore();
    const workspaceDir = makeObserverWorkspace('pd-corr-obs-real-learning-');
    seedTrainingAndHoldout(workspaceDir);
    const stateDir = path.join(workspaceDir, '.state');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const recall = (text: string) => correctionCueDetectionFacts(evaluateCorrectionSignal({
      workspaceDir, text, sessionId: 'verification', detectedAt: new Date().toISOString(),
    }).output)?.recalled;
    mockDispatch.mockImplementationOnce(async () => ({
      updated: true, summary: 'proposed measured improvement',
      updates: { 'left undone': { action: 'add', weight: 0.6, reasoning: 'Repeatedly unfinished agreed work' } },
    }));
    try {
      expect(recall(validationRows[0]!.excerpt)).toBe(false);
      expect(recall(validationRows[2]!.excerpt)).toBe(false);
      CorrectionObserverService.start({ workspaceDir, stateDir, logger, config: { get: () => undefined } } as any);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockDispatch).toHaveBeenCalledTimes(1);
      const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'correction_keywords.json'), 'utf8'));
      expect(raw.keywords).toContainEqual(expect.objectContaining({ term: 'left undone', source: 'llm' }));
      expect(recall(validationRows[0]!.excerpt)).toBe(true);
      expect(recall(validationRows[2]!.excerpt)).toBe(false);
      expect(recall(validationRows[3]!.excerpt)).toBe(false);
      const db = new Database(path.join(stateDir, 'trajectory.db'), { readonly: true });
      try {
        expect(db.prepare('SELECT COUNT(*) AS count FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL').get()).toEqual({ count: 1 });
      } finally { db.close(); }
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(mockDispatch).toHaveBeenCalledTimes(1);
    } finally {
      CorrectionObserverService.stop?.({} as any);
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
    seedTrainingAndHoldout(workspaceDir);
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
    seedTrainingAndHoldout(workspaceDir);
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
    seedTrainingAndHoldout(workspaceDir);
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

    try {
      await runCorrectionObserverCycle(wctx, logger as any);

      expect(mockOptimizationService.applyResult).not.toHaveBeenCalled();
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

    fs.writeFileSync(path.join(stateDir, 'trajectory.db'), 'not a valid sqlite file');

    try {
      await runCorrectionObserverCycle(wctx, logger as any);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Correction observer cycle failed')
      );
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('skips a previously processed snapshot and does not refresh the shared cooldown', async () => {
    vi.clearAllMocks();
    const workspaceDir = makeObserverWorkspace('pd-corr-noop-');
    seedTrainingAndHoldout(workspaceDir);
    const stateDir = path.join(workspaceDir, '.state');
    const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    try {
      await runCorrectionObserverCycle(wctx, logger as any);
      expect(mockDispatch).toHaveBeenCalledTimes(1);
      const saved = readSignalHealth(stateDir);
      expect(saved?.observerInputDigests?.openclaw, JSON.stringify(logger.warn.mock.calls)).toMatch(/^[a-f0-9]{64}$/);
      const receiptDb = new Database(path.join(stateDir, 'trajectory.db'), { readonly: true });
      try {
        expect(receiptDb.prepare('SELECT COUNT(*) AS count FROM governance_cue_feedback WHERE observer_consumed_at IS NOT NULL').get()).toEqual({ count: 1 });
      } finally { receiptDb.close(); }
      await runCorrectionObserverCycle(wctx, logger as any);
      expect(mockDispatch).toHaveBeenCalledTimes(1);
      expect(readSignalHealth(stateDir)?.observerLastSuccessAt).toBe(saved?.observerLastSuccessAt);
      expect(readSignalHealth(stateDir)?.observerConsecutiveFailures).toBe(0);
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('still runs when a newer turn arrived after the last success', async () => {
    vi.clearAllMocks();
    const workspaceDir = makeObserverWorkspace('pd-corr-newturn-');
    seedTrainingAndHoldout(workspaceDir);
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    updateSignalHealth(stateDir, (s) => { s.observerLastSuccessAt = '2026-01-02T00:00:00.000Z'; });

    const wctx = WorkspaceContext.fromHookContext({ workspaceDir });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    try {
      await runCorrectionObserverCycle(wctx, logger as any);
      expect(mockDispatch).toHaveBeenCalledTimes(1);
    } finally {
      safeRmDir(workspaceDir);
    }
  });

  it('never sends unadjudicated recent conversation, even when the window is full', async () => {
    vi.clearAllMocks();
    const workspaceDir = makeObserverWorkspace('pd-corr-cap-');
    const stateDir = path.join(workspaceDir, '.state');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const db = new Database(path.join(stateDir, 'trajectory.db'));
    try {
      const now = new Date().toISOString();
      db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('routine', now, now);
      const insert = db.prepare('INSERT INTO user_turns(session_id,turn_index,raw_text,raw_excerpt,correction_detected,created_at) VALUES (?,?,?,?,0,?)');
      for (let i = 0; i < 50; i++) insert.run('routine', i, 'ordinary request', 'ordinary request ' + i, now);
    } finally { db.close(); }
    try {
      await runCorrectionObserverCycle(WorkspaceContext.fromHookContext({ workspaceDir }), logger as any);
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(mockOptimizationService.applyResult).not.toHaveBeenCalled();
      expect(readSignalHealth(stateDir)?.observerLastSuccessAt).toBeNull();
    } finally {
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
    const { resolveObserverConfig } = await import('@principles/host-runtime');
    vi.mocked(resolveObserverConfig).mockReturnValueOnce({
      enabled: false,
      readiness: 'disabled',
      source: 'defaults',
      reason: 'correctionObserver is disabled in .pd/config.yaml',
      nextAction: 'Set internalAgents.agents.correctionObserver.enabled=true in .pd/config.yaml to enable',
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
    const { resolveObserverConfig } = await import('@principles/host-runtime');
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
    const { resolveObserverConfig } = await import('@principles/host-runtime');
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
    return import('@principles/host-runtime').then(({ resolveObserverConfig }) => {
      vi.mocked(resolveObserverConfig).mockImplementation(
        (_dir: string, agentName: string) => (agentName === 'correctionObserver' ? corrObserver : signalCollector) as never,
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

      // 推进过初始延迟 → 周期执行：pendingCount 刷新，但优化冷却不启动，
      // 但关键词优化 dispatch 从未发生（correction_observer 仍关）。
      await vi.advanceTimersByTimeAsync(INITIAL_DELAY_MS + 5_000);
      expect(mockDispatch).not.toHaveBeenCalled();
      const healthPath = path.join(workspaceDir, '.state', 'signal-health.json');
      expect(fs.existsSync(healthPath)).toBe(true);
      const health = JSON.parse(fs.readFileSync(healthPath, 'utf-8')) as Record<string, unknown>;
      expect(health['observerLastSuccessAt']).toBeNull();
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
