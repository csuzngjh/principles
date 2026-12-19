/**
 * PR 2A anti-regression contract — retired static prompt blocks.
 *
 * The production prompt hook must not resurrect the four legacy OpenClaw-only
 * static injection surfaces: HEARTBEAT.md, THINKING_OS.md, the fixed
 * PD GOVERNANCE CONTEXT header, or static <core_principles>. Existing legacy
 * files and the deprecated contextInjection.thinkingOs config key remain
 * parseable, but they must have zero runtime prompt effect.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const ORIGINAL_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = 'true';
});

afterEach(() => {
  if (ORIGINAL_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED === undefined) {
    delete process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED;
  } else {
    process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = ORIGINAL_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED;
  }
});

vi.mock('../../src/core/diagnostician-task-store.js', async () => ({
  getPendingDiagnosticianTasks: vi.fn().mockReturnValue([]),
}));

vi.mock('../../src/core/event-log.js', () => ({
  EventLogService: {
    get: vi.fn().mockReturnValue({
      recordHeartbeatDiagnosis: vi.fn(),
      recordRuntimeActivationsInjected: vi.fn(),
      recordPainSignal: vi.fn(),
    }),
  },
}));

vi.mock('../../src/core/session-tracker.js', () => ({
  getSession: vi.fn().mockReturnValue({ currentGfi: 20 }),
  resetFriction: vi.fn(),
  trackFriction: vi.fn(),
  decayGfi: vi.fn(),
  getGfiDecayElapsed: vi.fn().mockReturnValue(0),
}));

vi.mock('../../src/core/path-resolver.js', () => {
  const MockPathResolver = vi.fn().mockImplementation(() => ({}));
  MockPathResolver.getExtensionRoot = vi.fn().mockReturnValue('/fake/extension');
  return { PathResolver: MockPathResolver, __esModule: true };
});

vi.mock('../../src/core/workspace-context.js', () => {
  const mockWctx = {
    workspaceDir: '/fake/workspace',
    stateDir: '/fake/state',
    resolve: (key: string) => `/fake/${key}`,
    trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn(), listAssistantTurns: vi.fn().mockReturnValue([]), recordPainEvent: vi.fn() },
    config: { get: vi.fn() },
    eventLog: {
      recordPainSignal: vi.fn(),
      recordRuntimeActivationsInjected: vi.fn(),
      recordHeartbeatDiagnosis: vi.fn(),
    },
  };
  return {
    WorkspaceContext: {
      fromHookContext: vi.fn().mockReturnValue(mockWctx),
      fromHookContextExplicit: vi.fn().mockReturnValue(mockWctx),
    },
  };
});

vi.mock('@principles/host-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@principles/host-runtime')>()),
  CorrectionCueLearner: {
    get: vi.fn().mockReturnValue({ recordTruePositive: vi.fn(), flush: vi.fn() }),
  },
}));

vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/hooks/message-sanitize.js', () => ({
  sanitizeForEvidence: vi.fn().mockReturnValue(''),
}));

function makeEvent(trigger: 'heartbeat' | 'user' = 'heartbeat') {
  return {
    prompt: 'hello world',
    messages: [],
    trigger,
    sessionId: 'test-session-pr2a',
  } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[0];
}

function makeCtx(workspaceDir: string, trigger: 'heartbeat' | 'user') {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    logger,
    ctx: {
      workspaceDir,
      trigger,
      sessionId: 'test-session-pr2a',
      api: { logger, runtime: {}, config: {} },
    } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1],
  };
}

async function installWorkspaceContextMock(workspaceDir: string): Promise<void> {
  const wctx = {
    workspaceDir,
    stateDir: path.join(workspaceDir, '.state'),
    resolve: (key: string) => {
      if (key === 'THINKING_OS') return path.join(workspaceDir, '.principles', 'THINKING_OS.md');
      if (key === 'HEARTBEAT') return path.join(workspaceDir, 'HEARTBEAT.md');
      return path.join(workspaceDir, key);
    },
    trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn(), listAssistantTurns: vi.fn().mockReturnValue([]), recordPainEvent: vi.fn() },
    config: { get: vi.fn() },
    eventLog: {
      recordPainSignal: vi.fn(),
      recordRuntimeActivationsInjected: vi.fn(),
      recordHeartbeatDiagnosis: vi.fn(),
    },
  };
  const { WorkspaceContext } = await import('../../src/core/workspace-context.js');
  (WorkspaceContext.fromHookContext as ReturnType<typeof vi.fn>).mockReturnValueOnce(wctx);
}

function makeLegacyWorkspace(): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pr2a-retired-static-'));
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.principles'), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, '.pd', 'config.yaml'),
    [
      'version: 1',
      'features:',
      '  prompt: { category: core, enabled: true }',
      '  code_tool_hook: { category: core, enabled: true }',
      '  defer_archive: { category: core, enabled: true }',
      'runtimeProfiles:',
      "  'openclaw.default': { type: openclaw, source: default }",
      'internalAgents:',
      "  defaultRuntime: 'openclaw.default'",
      '  agents:',
      '    diagnostician: { enabled: true }',
      '    dreamer: { enabled: true }',
      '    scribe: { enabled: true }',
      '    artificer: { enabled: true }',
      '    philosopher: { enabled: false }',
      '    evaluator: { enabled: false }',
      '    rolloutReviewer: { enabled: false }',
      '    correctionObserver: { enabled: false }',
      'contextInjection:',
      '  thinkingOs: true',
      '  projectFocus: full',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(workspaceDir, 'HEARTBEAT.md'), 'LEGACY_HEARTBEAT_MARKER', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, '.principles', 'THINKING_OS.md'), 'LEGACY_THINKING_OS_MARKER', 'utf8');
  return workspaceDir;
}

describe('PR 2A retired static prompt injection anti-regression', () => {
  it.each(['heartbeat', 'cron', 'user'] as const)('legacy HEARTBEAT/THINKING_OS files and thinkingOs=true have no prompt effect (%s)', async (trigger) => {
    const workspaceDir = makeLegacyWorkspace();
    try {
      await installWorkspaceContextMock(workspaceDir);
      const { handleBeforePromptBuild, resetPromptStateForTest } = await import('../../src/hooks/prompt.js');
      const { loadPdConfigForPlugin } = await import('@principles/host-runtime');
      resetPromptStateForTest(workspaceDir);

      expect(loadPdConfigForPlugin(workspaceDir).effective.resolvedContextInjection.thinkingOs).toBe(true);
      const { ctx, logger } = makeCtx(workspaceDir, trigger);
      const result = await handleBeforePromptBuild(makeEvent(trigger), ctx);

      expect(result).toBeDefined();
      const combined = [result?.prependSystemContext, result?.prependContext, result?.appendSystemContext].join('\n');
      for (const forbidden of [
        '<heartbeat_checklist>',
        '<thinking_os>',
        '<core_principles>',
        'PD GOVERNANCE CONTEXT',
        'LEGACY_HEARTBEAT_MARKER',
        'LEGACY_THINKING_OS_MARKER',
      ]) {
        expect(combined, `${forbidden} must not be injected`).not.toContain(forbidden);
      }
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('returns the empty three-part contract when no Runtime directives and no enabled INTENT block exist', async () => {
    const workspaceDir = makeLegacyWorkspace();
    try {
      await installWorkspaceContextMock(workspaceDir);
      const { handleBeforePromptBuild, resetPromptStateForTest } = await import('../../src/hooks/prompt.js');
      resetPromptStateForTest(workspaceDir);
      const { ctx } = makeCtx(workspaceDir, 'user');
      const result = await handleBeforePromptBuild(makeEvent('user'), ctx);

      expect(result?.prependSystemContext ?? '').toBe('');
      expect(result?.prependContext ?? '').toBe('');
      expect(result?.appendSystemContext ?? '').toBe('');
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
