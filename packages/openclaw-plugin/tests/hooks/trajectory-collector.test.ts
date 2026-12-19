/**
 * Trajectory Collector — before_message_write hook tests (PRI-346, remediated)
 *
 * P0 consent re-audit remediation (Fix-A/B/C): the fallback BODY capture is
 * REMOVED. The hook is now observation-only:
 *  A: hook registration via api.on('before_message_write', ...)
 *  B: unauthorized (flag absent) → NO trajectory writes, structured
 *     CONVERSATION_HOOK_BLOCKED log, self-report scan still runs (own flag)
 *  C: explicit false → silent skip (no log, no writes)
 *  D: authorized → no-op (de-dup, llm_output is the capture path)
 *  E: role filter still applies
 *  F: no SQLite writes in ANY mode (the async queue is gone)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { OpenClawPluginApi, PluginHookBeforeMessageWriteEvent, PluginHookAgentContext } from '../../src/openclaw-sdk.js';

// Mock heavy dependencies before importing the module under test
const mockRecordAssistantTurn = vi.fn(() => 42);
const mockRecordUserTurn = vi.fn(() => 1);
// vi.hoisted: the principle-application-ledger factory dereferences this at
// factory-execution time (post-hoisting), so a plain const would be TDZ-dead.
const mockRecordSelfReport = vi.hoisted(() => vi.fn());

vi.mock('../../src/core/workspace-context.js', () => {
  return {
    WorkspaceContext: {
      fromHookContext: vi.fn(() => ({
        trajectory: {
          recordAssistantTurn: mockRecordAssistantTurn,
          recordUserTurn: mockRecordUserTurn,
        },
        workspaceDir: '/mock/workspace',
        stateDir: '/mock/workspace/.state',
      })),
    },
  };
});

vi.mock('../../src/core/system-logger.js', () => ({
  SystemLogger: {
    log: vi.fn(),
  },
}));

vi.mock('../../src/core/principle-application-ledger.js', () => ({
  recordSelfReportFromText: mockRecordSelfReport,
}));

vi.mock('@principles/host-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@principles/host-runtime')>()),
  loadFeatureFlagFromConfig: vi.fn(() => ({ enabled: false, source: 'default' })),
}));

import { handleBeforeMessageWrite } from '../../src/hooks/trajectory-collector.js';
import { SystemLogger } from '../../src/core/system-logger.js';
import plugin from '../../src/index.js';

function makeEvent(role: string, content: string | unknown[]): PluginHookBeforeMessageWriteEvent {
  return {
    message: { role, content },
    sessionKey: 'sess-001',
    sessionId: 'sess-001',
    agentId: 'main',
  };
}

const unauthorizedConfig = { hooks: {} };
const explicitOptOutConfig = { hooks: { allowConversationAccess: false } };
const authorizedConfig = { hooks: { allowConversationAccess: true } };

function makeCtx(pluginConfig: unknown, workspaceDir: string | null = '/mock/workspace') {
  return {
    workspaceDir: workspaceDir === null ? undefined : workspaceDir,
    pluginConfig,
    sessionId: 'sess-001',
    agentId: 'main',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as PluginHookAgentContext & { workspaceDir?: string; pluginConfig?: unknown };
}

describe('PRI-346 remediated: before_message_write hook is observation-only', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ── Case A: hook registration ──────────────────────────────────────────────
  describe('Case A — hook is registered', () => {
    it('calls api.on with "before_message_write"', () => {
      const onSpy = vi.fn();
      const mockApi = {
        rootDir: '/mock',
        pluginConfig: { language: 'en' },
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        config: {},
        registerCommand: vi.fn(),
        registerService: vi.fn(),
        registerTool: vi.fn(),
        registerHttpRoute: vi.fn(),
        on: onSpy,
      } as unknown as OpenClawPluginApi;

      plugin.register(mockApi);

      const registeredEvents = onSpy.mock.calls.map((c: unknown[]) => c[0]);
      expect(registeredEvents).toContain('before_message_write');
    });
  });

  // ── Case B: unauthorized → NO body writes, observability kept ─────────────
  describe('Case B — unauthorized flag-absent persists NOTHING (Fix-A)', () => {
    it('does NOT call recordAssistantTurn/recordUserTurn for assistant messages', () => {
      handleBeforeMessageWrite(makeEvent('assistant', 'Hello, how can I help?'), makeCtx(unauthorizedConfig));
      expect(mockRecordAssistantTurn).not.toHaveBeenCalled();
      expect(mockRecordUserTurn).not.toHaveBeenCalled();
    });

    it('does NOT call recordUserTurn for user messages (old fallback gone)', () => {
      handleBeforeMessageWrite(makeEvent('user', 'Fix this bug please'), makeCtx(unauthorizedConfig));
      expect(mockRecordUserTurn).not.toHaveBeenCalled();
      expect(mockRecordAssistantTurn).not.toHaveBeenCalled();
    });

    it('still logs CONVERSATION_HOOK_BLOCKED with reason + nextAction', () => {
      handleBeforeMessageWrite(makeEvent('assistant', 'Some response'), makeCtx(unauthorizedConfig));
      expect(SystemLogger.log).toHaveBeenCalledWith(
        '/mock/workspace',
        'CONVERSATION_HOOK_BLOCKED',
        expect.any(String),
      );
      const payload = JSON.parse(
        (SystemLogger.log as ReturnType<typeof vi.fn>).mock.calls[0][2] as string
      );
      expect(payload.reason).toBeDefined();
      expect(payload.nextAction).toBeDefined();
      expect(payload.hook).toBe('llm_output');
      // the fallback marker is gone with the fallback writer
      expect(payload.fallback).toBeUndefined();
      expect(payload.role).toBe('assistant');
    });

    it('does NOT write for multipart content either', () => {
      const content = [
        { type: 'text', text: 'Part one' },
        { type: 'text', text: 'Part two' },
      ];
      handleBeforeMessageWrite(makeEvent('assistant', content), makeCtx(unauthorizedConfig));
      expect(mockRecordAssistantTurn).not.toHaveBeenCalled();
      expect(mockRecordUserTurn).not.toHaveBeenCalled();
    });
  });

  // ── Case C: explicit opt-out — silent skip ─────────────────────────────────
  describe('Owner opt-out — explicit false disables every capture path', () => {
    it('does NOT write user or assistant turns and does NOT log', () => {
      for (const role of ['user', 'assistant']) {
        handleBeforeMessageWrite(makeEvent(role, `${role} private text`), makeCtx(explicitOptOutConfig));
      }
      expect(mockRecordAssistantTurn).not.toHaveBeenCalled();
      expect(mockRecordUserTurn).not.toHaveBeenCalled();
      expect(SystemLogger.log).not.toHaveBeenCalled();
    });
  });

  // ── Case D: authorized → no-op (de-dup with llm_output) ────────────────────
  describe('Case D — authorized config stays a no-op', () => {
    it('does NOT call any trajectory writer when authorized', () => {
      handleBeforeMessageWrite(makeEvent('assistant', 'Normal response'), makeCtx(authorizedConfig));
      expect(mockRecordAssistantTurn).not.toHaveBeenCalled();
      expect(mockRecordUserTurn).not.toHaveBeenCalled();
    });

    it('does NOT log CONVERSATION_HOOK_BLOCKED when authorized', () => {
      handleBeforeMessageWrite(makeEvent('assistant', 'Normal response'), makeCtx(authorizedConfig));
      expect(SystemLogger.log).not.toHaveBeenCalled();
    });
  });

  // ── Case E: role filter ─────────────────────────────────────────────────────
  describe('role filter still applies', () => {
    it('skips tool messages entirely', () => {
      handleBeforeMessageWrite(makeEvent('tool', 'tool output'), makeCtx(unauthorizedConfig));
      expect(SystemLogger.log).not.toHaveBeenCalled();
      expect(mockRecordAssistantTurn).not.toHaveBeenCalled();
      expect(mockRecordUserTurn).not.toHaveBeenCalled();
    });
  });

  // ── Edge cases ─────────────────────────────────────────────────────────────
  describe('Edge cases', () => {
    it('returns early when workspaceDir is missing', () => {
      handleBeforeMessageWrite(makeEvent('assistant', 'Hello'), makeCtx(unauthorizedConfig, null));
      expect(SystemLogger.log).not.toHaveBeenCalled();
      expect(mockRecordAssistantTurn).not.toHaveBeenCalled();
    });

    it('returns early when message is null/undefined', () => {
      handleBeforeMessageWrite(
        { message: null as unknown as { role?: string }, sessionKey: 's' } as PluginHookBeforeMessageWriteEvent,
        makeCtx(unauthorizedConfig),
      );
      expect(SystemLogger.log).not.toHaveBeenCalled();
    });
  });

  // ── Case J: hook timeouts unchanged ─────────────────────────────────────────
  describe('hook timeouts registered', () => {
    it('registers llm_output with timeoutMs', () => {
      const onSpy = vi.fn();
      const mockApi = {
        rootDir: '/mock',
        pluginConfig: { language: 'en' },
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        config: {},
        registerCommand: vi.fn(),
        registerService: vi.fn(),
        registerTool: vi.fn(),
        registerHttpRoute: vi.fn(),
        on: onSpy,
      } as unknown as OpenClawPluginApi;

      plugin.register(mockApi);

      const llmOutputCall = onSpy.mock.calls.find((c: unknown[]) => c[0] === 'llm_output');
      expect(llmOutputCall).toBeDefined();
      const opts = llmOutputCall?.[2] as { timeoutMs?: number } | undefined;
      expect(opts?.timeoutMs).toBe(10_000);
    });
  });
});
