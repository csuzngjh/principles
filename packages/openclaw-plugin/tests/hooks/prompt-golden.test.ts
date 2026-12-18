/**
 * Golden fixture tests for handleBeforePromptBuild().
 *
 * PURPOSE:
 * Lock down the full prompt output text across key scenarios. Any change to
 * prompt structure, section ordering, or content will be caught here.
 *
 * HOW TO UPDATE FIXTURES:
 * Set env var UPDATE_GOLDEN=1 and run this test file. It will write the
 * current output to the fixture files. Review the diff before committing.
 *
 * SCENARIOS:
 * 1. Default (empty state, no principles, no focus) — heartbeat trigger
 * 2. Legacy evolution principles are not injected (Runtime is the single authority)
 * 3. Minimal heartbeat (no project context)
 * 4. With project context + thinking OS
 * 5. Section ordering verification
 * 6. Idempotency (no duplicate directives)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// ─── Mock dependencies (same pattern as prompt-characterization.test.ts) ─────

const ORIGINAL_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = 'true';
  sessionGfiValue = 20;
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

// Mutable session mock
let sessionGfiValue = 20;
vi.mock('../../src/core/session-tracker.js', () => ({
  getSession: vi.fn().mockImplementation(() => ({ currentGfi: sessionGfiValue })),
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
    get: vi.fn().mockReturnValue({
      recordTruePositive: vi.fn(),
      flush: vi.fn(),
    }),
  },
}));


vi.mock('../../src/hooks/pain.js', () => ({
  emitPainDetectedEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/hooks/message-sanitize.js', () => ({
  sanitizeForEvidence: vi.fn().mockReturnValue(''),
}));


// ─── Helpers ─────────────────────────────────────────────────────────────────

const FIXTURES_DIR = path.join(__dirname, '__fixtures__');

function makeEvent(overrides: {
  prompt?: string;
  messages?: unknown[];
  trigger?: string;
  sessionId?: string;
} = {}) {
  return {
    prompt: overrides.prompt ?? 'hello world',
    messages: overrides.messages ?? [],
    trigger: overrides.trigger ?? 'heartbeat',
    sessionId: overrides.sessionId ?? 'test-session-123',
  } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[0];
}

function makeCtx(overrides: {
  workspaceDir?: string;
  sessionGfi?: number;
  trigger?: string;
  sessionId?: string;
} = {}) {
  const {
    workspaceDir = '/fake/workspace',
    trigger = 'heartbeat',
    sessionId = 'test-session-123',
  } = overrides;

  return {
    workspaceDir,
    trigger,
    sessionId,
    api: {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      runtime: {},
      config: {},
    },
  } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];
}

function fixturePath(name: string): string {
  return path.join(FIXTURES_DIR, name);
}

function readFixture(name: string): string {
  return fs.readFileSync(fixturePath(name), 'utf-8');
}

function writeFixture(name: string, content: string): void {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  fs.writeFileSync(fixturePath(name), content, 'utf-8');
}

function formatResult(result: {
  prependSystemContext?: string;
  prependContext?: string;
  appendSystemContext?: string;
}): string {
  const parts: string[] = [];
  if (result.prependSystemContext) {
    parts.push('=== prependSystemContext ===');
    parts.push(result.prependSystemContext);
  }
  if (result.prependContext) {
    parts.push('=== prependContext ===');
    parts.push(result.prependContext);
  }
  if (result.appendSystemContext) {
    parts.push('=== appendSystemContext ===');
    parts.push(result.appendSystemContext);
  }
  return parts.join('\n');
}

const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === '1';

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('Golden fixture: prompt output', () => {
  async function getPromptOutput(
    eventOverrides: Parameters<typeof makeEvent>[0],
    ctxOverrides: Parameters<typeof makeCtx>[0] = {},
  ) {
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const { resetPromptStateForTest } = await import('../../src/hooks/prompt.js');
    resetPromptStateForTest(ctxOverrides.workspaceDir);

    const event = makeEvent(eventOverrides);
    const ctx = makeCtx(ctxOverrides);
    const result = await handleBeforePromptBuild(event, ctx);
    return result ?? { prependSystemContext: '', prependContext: '', appendSystemContext: '' };
  }

  it('1. Default empty state (heartbeat, no principles) renders no prompt injection', async () => {
    const result = await getPromptOutput({ trigger: 'heartbeat' });
    const output = formatResult(result as Record<string, string>);

    if (UPDATE_GOLDEN) {
      writeFixture('prompt-default.txt', output);
    }

    expect(result.prependSystemContext ?? '').toBe('');
    expect(result.prependContext ?? '').toBe('');
    expect(result.appendSystemContext ?? '').toBe('');
    expect(output).toBe('');

    if (!UPDATE_GOLDEN && fs.existsSync(fixturePath('prompt-default.txt'))) {
      expect(output).toBe(readFixture('prompt-default.txt'));
    }
  });

  it('2. Legacy evolution principles and static core axioms are NOT injected (Runtime V2 is the single authority)', async () => {
    const result = await getPromptOutput({ trigger: 'user' });

    expect(result.prependSystemContext ?? '').toBe('');
    expect(result.appendSystemContext ?? '').not.toContain('<evolution_principles>');
    expect(result.appendSystemContext ?? '').not.toContain('Probation principles');
    expect(result.appendSystemContext ?? '').not.toContain('[P-001]');
    expect(result.appendSystemContext ?? '').not.toContain('[PB-001]');
    expect(result.appendSystemContext ?? '').not.toContain('<core_principles>');
  });

  it('3. Minimal heartbeat has no project context or legacy static sections', async () => {
    const result = await getPromptOutput({ trigger: 'heartbeat' });
    const output = formatResult(result as Record<string, string>);

    if (UPDATE_GOLDEN) {
      writeFixture('prompt-minimal-heartbeat.txt', output);
    }

    expect(result.appendSystemContext ?? '').not.toContain('<project_context>');
    expect(result.appendSystemContext ?? '').not.toContain('<thinking_os>');
    expect(result.appendSystemContext ?? '').not.toContain('<core_principles>');
    expect(result.prependSystemContext ?? '').not.toContain('PD GOVERNANCE CONTEXT');

    if (!UPDATE_GOLDEN && fs.existsSync(fixturePath('prompt-minimal-heartbeat.txt'))) {
      expect(output).toBe(readFixture('prompt-minimal-heartbeat.txt'));
    }
  });

  it('rejects malformed contextInjection fields from .pd/config.yaml', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-profile-'));
    try {
      fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
      const yaml = await import('js-yaml');
      fs.writeFileSync(
        path.join(workspaceDir, '.pd', 'config.yaml'),
        yaml.dump({
          contextInjection: {
            thinkingOs: 'true',
            projectFocus: 'full',
          },
        }),
        'utf-8',
      );

      const { loadContextInjectionConfig, resetPromptStateForTest } = await import('../../src/hooks/prompt.js');
      resetPromptStateForTest(workspaceDir);
      const config = loadContextInjectionConfig(workspaceDir);

      expect(config.thinkingOs).toBe(false);
      expect(config.projectFocus).toBe('off');
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('4. deprecated thinkingOs/projectFocus config plus real files produce zero legacy injection', async () => {
    const { WorkspaceContext } = await import('../../src/core/workspace-context.js');
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-golden-'));
    try {
      fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
      fs.mkdirSync(path.join(workspaceDir, '.principles'), { recursive: true });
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
      fs.writeFileSync(path.join(workspaceDir, '.principles', 'THINKING_OS.md'), 'Think step by step before acting.', 'utf-8');
      fs.mkdirSync(path.join(workspaceDir, 'memory', 'okr'), { recursive: true });
      fs.writeFileSync(
        path.join(workspaceDir, 'memory', 'okr', 'CURRENT_FOCUS.md'),
        '# Principle Context\n\n## Long-term Background\n- Fix authentication bug\n- Update API docs',
        'utf-8',
      );

      const mockWctx = {
        workspaceDir,
        stateDir: '/fake/state',
        resolve: (key: string) => {
          if (key === 'THINKING_OS') return path.join(workspaceDir, '.principles', 'THINKING_OS.md');
          if (key === 'CURRENT_FOCUS') return path.join(workspaceDir, 'memory', 'okr', 'CURRENT_FOCUS.md');
          return path.join(workspaceDir, key);
        },
        trajectory: { recordSession: vi.fn(), recordUserTurn: vi.fn() },
        config: { get: vi.fn() },
        eventLog: {
          recordPainSignal: vi.fn(),
          recordRuntimeActivationsInjected: vi.fn(),
        },
      };
      (WorkspaceContext.fromHookContext as ReturnType<typeof vi.fn>).mockReturnValueOnce(mockWctx);

      const result = await getPromptOutput(
        { trigger: 'user' },
        { workspaceDir, trigger: 'user' },
      );

      const combined = [result.prependSystemContext, result.prependContext, result.appendSystemContext].join('\n');
      for (const forbidden of [
        '<project_context>',
        'Fix authentication bug',
        '<working_memory',
        '<thinking_os>',
        'Think step by step before acting.',
        '<core_principles>',
        'PD GOVERNANCE CONTEXT',
      ]) {
        expect(combined, forbidden).not.toContain(forbidden);
      }
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('5. Idempotency: repeated empty prompt builds do not accumulate static context', async () => {
    const { handleBeforePromptBuild, resetPromptStateForTest } = await import('../../src/hooks/prompt.js');

    resetPromptStateForTest('/fake/workspace');

    const result1 = await handleBeforePromptBuild(
      makeEvent({ trigger: 'heartbeat' }),
      makeCtx({ trigger: 'heartbeat' }),
    );

    const result2 = await handleBeforePromptBuild(
      makeEvent({ trigger: 'heartbeat' }),
      makeCtx({ trigger: 'heartbeat' }),
    );

    expect(result1?.prependSystemContext ?? '').toBe('');
    expect(result2?.prependSystemContext ?? '').toBe('');
    expect(result1?.prependSystemContext).toBe(result2?.prependSystemContext);
    expect(result1?.appendSystemContext).toBe(result2?.appendSystemContext);
  });
});
