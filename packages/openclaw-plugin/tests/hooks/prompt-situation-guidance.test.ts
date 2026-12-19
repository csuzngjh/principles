/**
 * SPEC-PD-RULE-POLICY-001 task 23.3 (Requirement 19.2, 19.3): OpenClaw situation
 * self-assessment injection through the real hook entry `handleBeforePromptBuild`.
 *
 * The injection path under test is fully real: a real workspace directory with a
 * real seeded state.db (live/shadow RulePolicyV2 activations), read by the shared
 * host-runtime assembly. Only the unrelated peripherals (pain detection, event
 * log, session friction) are mocked — the same posture as every prompt-hook test
 * in this package.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resetPromptStateForTest } from '../../src/hooks/prompt.js';
import { SqliteConnection } from '@principles/core/runtime';
import { seedPolicy, type SeedAction } from '../../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';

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

const captureAuthState = vi.hoisted(() => ({ authorized: true }));
vi.mock('../../src/core/conversation-capture-auth.js', () => ({
  isConversationCaptureAuthorized: vi.fn(() => captureAuthState.authorized
    ? { authorized: true }
    : { authorized: false, reason: 'consent:consent_missing' }),
}));
vi.mock('../../src/core/diagnostician-task-store.js', async () => ({
  getPendingDiagnosticianTasks: vi.fn().mockReturnValue([]),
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
      listRecentToolCallSummariesForSession: mockListToolCalls,
    },
    config: { get: vi.fn() },
    eventLog: {
      recordPainSignal: vi.fn(),
      recordRuntimeActivationsInjected: vi.fn(),
      recordHeartbeatDiagnosis: vi.fn(),
      recordTrajectoryObservabilityFailure: vi.fn(),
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
vi.mock('../../src/core/session-tracker.js', () => ({
  getSession: vi.fn().mockImplementation(() => ({ currentGfi: 20 })),
  resetFriction: vi.fn(),
  trackFriction: vi.fn(),
  decayGfi: vi.fn(),
  getGfiDecayElapsed: vi.fn().mockReturnValue(0),
}));
vi.mock('../../src/core/path-resolver.js', () => ({
  PathResolver: { getExtensionRoot: vi.fn().mockReturnValue('/fake/extension') },
}));
vi.mock('@principles/host-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@principles/host-runtime')>()),
  CorrectionCueLearner: {
    get: vi.fn().mockReturnValue({
      recordTruePositive: vi.fn(),
      flush: vi.fn(),
    }),
  },
}));

const LIVE: SeedAction = 'code_tool_hook_live_activate';
const SHADOW: SeedAction = 'code_tool_hook_shadow_activate';
const REMIND = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } as const;
const P1_MARK = '动手之前，先判断当前情况属于哪一类';
const dirs: string[] = [];

const ORIGINAL_FLAG = process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = 'true';
});

afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED;
  else process.env.PD_LEGACY_PROMPT_DIAGNOSTICIAN_ENABLED = ORIGINAL_FLAG;
  for (const dir of dirs.splice(0)) {
    resetPromptStateForTest(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function realWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-guidance-'));
  dirs.push(dir);
  return dir;
}

async function arm(workspaceDir: string, ruleId: string, action: SeedAction, label?: string): Promise<void> {
  const connection = new SqliteConnection(workspaceDir);
  try {
    await seedPolicy(connection, { ruleId, action, enforcement: REMIND, ...(label !== undefined ? { label } : {}) });
  } finally {
    connection.close();
  }
}

function makeCtx(workspaceDir: string) {
  return {
    workspaceDir,
    runId: 'run-guidance',
    sessionKey: 'session-guidance',
    trigger: 'user',
    sessionId: 'session-guidance',
    api: {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      runtime: {},
      config: {},
    },
  } as unknown as Parameters<typeof import('../../src/hooks/prompt.js').handleBeforePromptBuild>[1];
}

async function buildPrompt(workspaceDir: string) {
  const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
  return handleBeforePromptBuild({ prompt: 'please refactor the parser', messages: [] }, makeCtx(workspaceDir));
}

describe('OpenClaw before_prompt_build situation guidance (task 23.3)', () => {
  it('injects the verbatim P-1 guidance plus the live rule line when a live rule exists', async () => {
    const workspaceDir = realWorkspace();
    await arm(workspaceDir, 'rule-oc-guidance', LIVE, 'Verify before editing');

    const result = await buildPrompt(workspaceDir);

    const prepend = (result as { prependSystemContext?: string }).prependSystemContext ?? '';
    expect(prepend).toContain(P1_MARK);
    expect(prepend).toContain('Verify before editing');
  });

  it('injects nothing when only a shadow rule exists', async () => {
    const workspaceDir = realWorkspace();
    await arm(workspaceDir, 'rule-oc-shadow-only', SHADOW);

    const result = await buildPrompt(workspaceDir);

    const prepend = (result as { prependSystemContext?: string }).prependSystemContext ?? '';
    expect(prepend).not.toContain(P1_MARK);
  });

  it('injects nothing when no rules exist at all', async () => {
    const workspaceDir = realWorkspace();

    const result = await buildPrompt(workspaceDir);

    const prepend = (result as { prependSystemContext?: string }).prependSystemContext ?? '';
    expect(prepend).not.toContain(P1_MARK);
  });
});
