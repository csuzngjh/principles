import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase, ARTIFICER_EVIDENCE_NHR_SOURCE_RUN_ID } from '@principles/core/runtime';
import { recordConversationIngestionConsent, saveHostToolDeclaration } from '@principles/host-runtime';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  handleFailedTasksRoute,
  disposeFailedTasksModels,
} from '../../../src/server/routes/failed-tasks.js';
import {
  HUMAN_REVIEW_REASON,
  RuntimeStateManager,
  SqliteConnection,
  createPITaskDiagnosticJson,
  hydratePITaskRecord,
  listRecoveryActions,
} from '@principles/core/runtime';
import { PDRuntimeError } from '@principles/core/runtime';
import type { SqliteTaskStore, PITaskMetadata } from '@principles/core/runtime';
import { validateFailedTaskDetail } from '../../../src/ui/utils/validators.js';
import { deriveFailureSummary } from '../../../src/ui/pages/failed-tasks/failure-summary.js';

// ---------------------------------------------------------------------------
// Test utilities
//
// Mock req/res objects are constructed as plain objects and cast via
// `as unknown as T` — this is the standard pattern for mocking Node.js http
// module types (which are classes with internal prototype state that cannot be
// satisfied by a plain object literal). This is test infrastructure only; no
// `as` cast is used to bypass runtime validation of untrusted data (rc-2
// applies to production code paths, not test double construction).
// ---------------------------------------------------------------------------

function createMockRequest(method: string, url: string): IncomingMessage {
  const req = {
    method,
    url,
  };
  return req as unknown as IncomingMessage;
}

function createMockResponse(): ServerResponse {
  const res = {
    headersSent: false,
    statusCode: 200,
    _headers: {} as Record<string, string>,
    _body: '',
    writeHead: vi.fn(function (this: unknown, statusCode: number, headers?: Record<string, string>) {
      (res as unknown as { statusCode: number }).statusCode = statusCode;
      if (headers) {
        Object.assign(res._headers, headers);
      }
      return this;
    }),
    end: vi.fn(function (this: unknown, data?: string) {
      if (data !== undefined) {
        (res as unknown as { _body: string })._body = data;
      }
      return this;
    }),
  };
  return res as unknown as ServerResponse;
}

function parseResponseBody<T>(res: ServerResponse): T {
  const mockRes = res as unknown as { _body: string };
  return JSON.parse(mockRes._body) as T;
}

function okEnvelope<T>(res: ServerResponse): T {
  const body = parseResponseBody<{ success: true; data: T }>(res);
  expect(body.success).toBe(true);
  return body.data;
}

function errorEnvelope(res: ServerResponse): { success: false; error: string; message: string } {
  return parseResponseBody<{ success: false; error: string; message: string }>(res);
}

// ---------------------------------------------------------------------------
// Mock SqliteTaskStore — only the 3 methods the route handler calls
// ---------------------------------------------------------------------------

interface MockStoreOverrides {
  listFailedTasks?: ReturnType<typeof vi.fn>;
  countFailedTasks?: ReturnType<typeof vi.fn>;
  getFailedTaskDetail?: ReturnType<typeof vi.fn>;
  listTasks?: ReturnType<typeof vi.fn>;
  aggregatePipelineHealth?: ReturnType<typeof vi.fn>;
  failedCount?: number;
  needsHumanReviewCount?: number;
  retryWaitCount?: number;
}

function createMockStore(overrides: MockStoreOverrides = {}): SqliteTaskStore {
  const store = {
    listFailedTasks: overrides.listFailedTasks ?? vi.fn().mockResolvedValue([]),
    countFailedTasks: overrides.countFailedTasks ?? vi.fn().mockResolvedValue(0),
    getFailedTaskDetail: overrides.getFailedTaskDetail ?? vi.fn().mockResolvedValue(null),
    // PRI-955: pipeline health derivation reads pending/succeeded tasks; a
    // mock without it exercises the degrade-to-unknown path.
    listTasks: overrides.listTasks ?? vi.fn().mockRejectedValue(new Error('not mocked')),
    aggregatePipelineHealth: overrides.aggregatePipelineHealth ?? vi.fn().mockResolvedValue({ pendingCount: 0, oldestPendingCreatedAt: null, oldestPendingTaskKind: null, lastSucceededAt: new Date().toISOString() }),
  };
  return store as unknown as SqliteTaskStore;
}

// ---------------------------------------------------------------------------
// Setup: temporary workspace with a state.db file (so stateDbExists() returns true)
// ---------------------------------------------------------------------------

let workspaceDir: string;
let tmpDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-failed-tasks-test-'));
  workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  // Initialize the canonical baseline so the route's stateDbExists() check
  // passes without relying on an invalid placeholder database.
  const connection = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  connection.getDb();
  connection.close();
});

afterEach(() => {
  disposeFailedTasksModels();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('handleFailedTasksRoute', () => {
  describe('GET /api/failed-tasks (collection)', () => {
    it('returns failed task list with total', async () => {
      const mockTasks = [
        {
          taskId: 'task-001',
          taskKind: 'diagnostician',
          painId: 'pain-abc',
          status: 'failed' as const,
          lastError: 'runtime_unavailable',
          attemptCount: 3,
          createdAt: '2026-07-01T00:00:00.000Z',
          lastAttemptAt: '2026-07-03T12:00:00.000Z',
        },
        {
          taskId: 'task-002',
          taskKind: 'evaluator',
          painId: null,
          status: 'needs_human_review' as const,
          lastError: null,
          attemptCount: 1,
          createdAt: '2026-07-02T00:00:00.000Z',
          lastAttemptAt: '2026-07-04T08:00:00.000Z',
        },
      ];
      const listFn = vi.fn().mockResolvedValue(mockTasks);
      const countFn = vi.fn().mockResolvedValue(2);
      const store = createMockStore({
        listFailedTasks: listFn,
        countFailedTasks: countFn,
      });

      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ tasks: unknown[]; total: number }>(res);
      expect(data.tasks).toHaveLength(2);
      expect(data.total).toBe(2);

      // Verify the store was called with default limit=50, offset=0, no kind/since
      expect(listFn).toHaveBeenCalledWith({
        kind: undefined,
        since: undefined,
        limit: 50,
        offset: 0,
      });
      expect(countFn).toHaveBeenCalledWith({ kind: undefined, since: undefined });
    });

    it('filters by kind query parameter', async () => {
      const listFn = vi.fn().mockResolvedValue([]);
      const countFn = vi.fn().mockResolvedValue(0);
      const store = createMockStore({
        listFailedTasks: listFn,
        countFailedTasks: countFn,
      });

      const req = createMockRequest('GET', '/api/failed-tasks?kind=diag_router');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });

      expect(res.statusCode).toBe(200);
      expect(listFn).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'diag_router' }),
      );
      expect(countFn).toHaveBeenCalledWith({ kind: 'diag_router', since: undefined });
    });

    it('parses limit and offset pagination parameters', async () => {
      const listFn = vi.fn().mockResolvedValue([]);
      const countFn = vi.fn().mockResolvedValue(0);
      const store = createMockStore({
        listFailedTasks: listFn,
        countFailedTasks: countFn,
      });

      const req = createMockRequest('GET', '/api/failed-tasks?limit=10&offset=20');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });

      expect(res.statusCode).toBe(200);
      expect(listFn).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 10, offset: 20 }),
      );
    });

    it('returns nextAction field when task list is empty', async () => {
      const store = createMockStore({
        listFailedTasks: vi.fn().mockResolvedValue([]),
        countFailedTasks: vi.fn().mockResolvedValue(0),
      });

      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ tasks: unknown[]; total: number; nextAction: string }>(res);
      expect(data.tasks).toEqual([]);
      expect(data.total).toBe(0);
      expect(data.nextAction).toContain('No failed tasks');
    });

    // ── PRI-955 (F11): pipeline health projection — "no failed tasks" ≠ healthy ──
    interface PipelineBlock {
      status: 'healthy' | 'backlogged' | 'stalled' | 'disabled' | 'unknown';
      pendingCount: number | null;
      oldestPendingTaskKind: string | null;
      oldestPendingAgeMinutes: number | null;
      lastProgressAt: string | null;
      note: string;
      nextAction?: string;
    }

    function aggregateMock(overrides: { pendingCount?: number; oldestPendingCreatedAt?: string | null; oldestPendingTaskKind?: string | null; lastSucceededAt?: string | null }) {
      return vi.fn().mockResolvedValue({
        pendingCount: overrides.pendingCount ?? 0,
        oldestPendingCreatedAt: overrides.oldestPendingCreatedAt ?? null,
        oldestPendingTaskKind: overrides.oldestPendingTaskKind ?? null,
        lastSucceededAt: overrides.lastSucceededAt ?? null,
        failedCount: overrides.failedCount ?? 0,
        needsHumanReviewCount: overrides.needsHumanReviewCount ?? 0,
        retryWaitCount: overrides.retryWaitCount ?? 0,
      });
    }

    it('a pending backlog with recent progress reports backlogged with nextAction, never healthy', async () => {
      const now = Date.now();
      const store = createMockStore({
        listFailedTasks: vi.fn().mockResolvedValue([]),
        countFailedTasks: vi.fn().mockResolvedValue(0),
        aggregatePipelineHealth: aggregateMock({ pendingCount: 1, oldestPendingCreatedAt: new Date(now - 10 * 60000).toISOString(), oldestPendingTaskKind: 'philosopher', lastSucceededAt: new Date(now - 2 * 60000).toISOString() }),
      });
      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });
      const data = okEnvelope<{ pipeline: PipelineBlock; nextAction: string }>(res);
      expect(data.pipeline.status).toBe('backlogged');
      expect(data.pipeline.pendingCount).toBe(1);
      expect(data.pipeline.oldestPendingTaskKind).toBe('philosopher');
      expect(data.pipeline.nextAction).toBeTruthy();
      expect(data.nextAction).toContain('backlogged');
      expect(data.nextAction).not.toContain('healthy');
    });

    it('a pending backlog with pendingCount above 200 is reported EXACTLY (no LIMIT truncation)', async () => {
      const now = Date.now();
      const store = createMockStore({
        aggregatePipelineHealth: aggregateMock({ pendingCount: 233, oldestPendingCreatedAt: new Date(now - 5 * 60000).toISOString(), oldestPendingTaskKind: 'dreamer', lastSucceededAt: new Date(now - 60000).toISOString() }),
      });
      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });
      const data = okEnvelope<{ pipeline: PipelineBlock }>(res);
      expect(data.pipeline.pendingCount).toBe(233); // COUNT(*) aggregate, not a LIMIT-200 list length
      expect(data.pipeline.status).toBe('backlogged');
    });

    it('an old pending backlog without progress inside the window reports stalled', async () => {
      const now = Date.now();
      const store = createMockStore({
        aggregatePipelineHealth: aggregateMock({ pendingCount: 1, oldestPendingCreatedAt: new Date(now - 3 * 3600000).toISOString(), oldestPendingTaskKind: 'philosopher', lastSucceededAt: new Date(now - 4 * 3600000).toISOString() }),
      });
      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });
      const data = okEnvelope<{ pipeline: PipelineBlock }>(res);
      expect(data.pipeline.status).toBe('stalled');
      expect(data.pipeline.nextAction).toBeTruthy();
    });

    it('nothing pending plus fresh runner-kind progress reports healthy (evidence-based)', async () => {
      const now = Date.now();
      const store = createMockStore({
        aggregatePipelineHealth: aggregateMock({ pendingCount: 0, lastSucceededAt: new Date(now - 60000).toISOString() }),
      });
      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });
      const data = okEnvelope<{ pipeline: PipelineBlock }>(res);
      expect(data.pipeline.status).toBe('healthy');
    });

    it('review P1: failed+NHR tasks exist but recent success → backlogged, NOT healthy', async () => {
      const now = Date.now();
      const store = createMockStore({
        aggregatePipelineHealth: aggregateMock({
          pendingCount: 0,
          lastSucceededAt: new Date(now - 60000).toISOString(),
          failedCount: 3,
          needsHumanReviewCount: 2,
          retryWaitCount: 1,
        }),
      });
      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });
      const data = okEnvelope<{ pipeline: PipelineBlock; nextAction: string }>(res);
      // Unresolved failed/NHR tasks preclude 'healthy' even with fresh success
      expect(data.pipeline.status).toBe('backlogged');
      expect(data.pipeline.note).toContain('未解决');
      expect(data.pipeline.nextAction).toBeTruthy();
      expect(data.nextAction).not.toContain('healthy');
    });

    it('only retry_wait tasks exist → backlogged (waiting, not healthy)', async () => {
      const now = Date.now();
      const store = createMockStore({
        aggregatePipelineHealth: aggregateMock({
          pendingCount: 0,
          lastSucceededAt: new Date(now - 60000).toISOString(),
          failedCount: 0,
          needsHumanReviewCount: 0,
          retryWaitCount: 4,
        }),
      });
      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });
      const data = okEnvelope<{ pipeline: PipelineBlock }>(res);
      expect(data.pipeline.status).toBe('backlogged');
    });

    it('only NON-runner-kind succeeded tasks recently → unknown, not healthy (C4 scope)', async () => {
      // aggregate scoped to runner kinds returns lastSucceededAt=null even if
      // some other task kind succeeded a minute ago.
      const store = createMockStore({
        aggregatePipelineHealth: aggregateMock({ pendingCount: 0, lastSucceededAt: null }),
      });
      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });
      const data = okEnvelope<{ pipeline: PipelineBlock; nextAction: string }>(res);
      expect(data.pipeline.status).toBe('unknown');
      expect(data.nextAction).not.toContain('healthy');
    });

    it('unreadable pipeline aggregates degrade to unknown instead of claiming health', async () => {
      const store = createMockStore({
        aggregatePipelineHealth: vi.fn().mockRejectedValue(new Error('db locked')),
      });
      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });
      const data = okEnvelope<{ pipeline: PipelineBlock; nextAction: string }>(res);
      expect(data.pipeline.status).toBe('unknown');
      expect(data.nextAction).not.toContain('healthy');
    });

    it('rejects limit > 200 with 400', async () => {
      const store = createMockStore();

      const req = createMockRequest('GET', '/api/failed-tasks?limit=500');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });

      expect(res.statusCode).toBe(400);
      const body = errorEnvelope(res);
      expect(body.error).toBe('bad_request');
      expect(body.message).toContain('limit');
    });

    it('rejects negative offset with 400', async () => {
      const store = createMockStore();

      const req = createMockRequest('GET', '/api/failed-tasks?offset=-5');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });

      expect(res.statusCode).toBe(400);
      const body = errorEnvelope(res);
      expect(body.message).toContain('offset');
    });

    it('returns empty list with nextAction when state.db does not exist', async () => {
      // Remove state.db to simulate a fresh workspace
      fs.unlinkSync(path.join(workspaceDir, '.pd', 'state.db'));
      const store = createMockStore();

      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ tasks: unknown[]; total: number; nextAction: string }>(res);
      expect(data.tasks).toEqual([]);
      expect(data.total).toBe(0);
      expect(data.nextAction).toContain('state.db not yet initialized');
    });

    it('returns 500 when store throws', async () => {
      const store = createMockStore({
        listFailedTasks: vi.fn().mockRejectedValue(new Error('sqlite: disk I/O error')),
      });

      const req = createMockRequest('GET', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });

      expect(res.statusCode).toBe(500);
      const body = errorEnvelope(res);
      expect(body.error).toBe('failed_tasks_list_error');
      expect(body.message).toContain('disk I/O error');
    });
  });

  describe('GET /api/failed-tasks/:id (detail)', () => {
    it('returns task detail with runs and lastError', async () => {
      const mockDetail = {
        task: {
          taskId: 'task-001',
          taskKind: 'diagnostician',
          status: 'failed',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-03T12:00:00.000Z',
          attemptCount: 3,
          maxAttempts: 3,
          lastError: 'runtime_unavailable',
        },
        runs: [
          {
            runId: 'run-001',
            taskId: 'task-001',
            startedAt: '2026-07-03T12:00:00.000Z',
            endedAt: '2026-07-03T12:01:00.000Z',
            status: 'failed',
          },
        ],
        lastError: 'runtime_unavailable',
        pendingAgentDraft: null,
      };
      const store = createMockStore({
        getFailedTaskDetail: vi.fn().mockResolvedValue(mockDetail),
      });

      const req = createMockRequest('GET', '/api/failed-tasks/task-001');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/task-001', sqliteTaskStore: store });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ task: { taskId: string }; runs: unknown[]; lastError: string; pendingAgentDraft: unknown }>(res);
      expect(data.task.taskId).toBe('task-001');
      expect(data.runs).toHaveLength(1);
      expect(data.lastError).toBe('runtime_unavailable');
      expect(data.pendingAgentDraft).toBeNull();
    });

    it('projects structured failure diagnostics (terminal reason + failed stage) without exposing the raw envelope', async () => {
      const mockDetail = {
        task: {
          taskId: 'task-p13',
          taskKind: 'diagnostician',
          status: 'failed',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-03T12:00:00.000Z',
          attemptCount: 1,
          maxAttempts: 3,
          lastError: 'output_invalid',
          diagnosticJson: JSON.stringify({
            pi_metadata: { channel: 'prompt', internal: 'must-not-leak' },
            lastValidatorErrors: {
              errorCategory: 'output_invalid',
              errors: ['recommendations[0].abstractedPrinciple is required when kind is "principle"'],
              sourceAttemptCount: 3,
            },
            terminal_failure: { reason: 'max_attempts_exceeded', errorCategory: 'output_invalid', attemptCount: 3, maxAttempts: 3 },
            failed_stage: {
              stageTaskId: 'diag_router-task-p13',
              stageTaskKind: 'diag_router',
              errorCategory: 'output_invalid',
              terminalReason: 'max_attempts_exceeded',
              attemptCount: 3,
              maxAttempts: 3,
              validatorErrors: ['recommendations[0].abstractedPrinciple is required when kind is "principle"'],
            },
          }),
        },
        runs: [],
        lastError: 'output_invalid',
        pendingAgentDraft: null,
      };
      const store = createMockStore({ getFailedTaskDetail: vi.fn().mockResolvedValue(mockDetail) });

      const req = createMockRequest('GET', '/api/failed-tasks/task-p13');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/task-p13', sqliteTaskStore: store });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{
        task: { diagnosticJson?: string };
        diagnostics?: {
          terminalReason: string | null;
          terminalErrorCategory: string | null;
          validatorErrors: string[];
          failedStage: { stageTaskKind: string; terminalReason: string | null; validatorErrors: string[] } | null;
        };
      }>(res);
      expect(data.diagnostics).toBeDefined();
      expect(data.diagnostics?.terminalReason).toBe('max_attempts_exceeded');
      expect(data.diagnostics?.terminalErrorCategory).toBe('output_invalid');
      expect(data.diagnostics?.validatorErrors[0]).toContain('abstractedPrinciple');
      expect(data.diagnostics?.failedStage).toMatchObject({
        stageTaskKind: 'diag_router',
        terminalReason: 'max_attempts_exceeded',
      });
      // The raw internal envelope must not travel as the projection.
      expect(JSON.stringify(data.diagnostics)).not.toContain('must-not-leak');
    });

    it('omits the diagnostics block when diagnosticJson is unparseable or carries no structured facts', async () => {
      const makeDetail = (diagnosticJson: string) => ({
        task: {
          taskId: 'task-bad-json',
          taskKind: 'diagnostician',
          status: 'failed',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-03T12:00:00.000Z',
          attemptCount: 1,
          maxAttempts: 3,
          lastError: 'output_invalid',
          diagnosticJson,
        },
        runs: [],
        lastError: 'output_invalid',
        pendingAgentDraft: null,
      });

      for (const diagnosticJson of ['{not json', '{}', '{"terminal_failure":"nope"}', '{"failed_stage":{"stageTaskId":"x"}}']) {
        const store = createMockStore({ getFailedTaskDetail: vi.fn().mockResolvedValue(makeDetail(diagnosticJson)) });
        const req = createMockRequest('GET', '/api/failed-tasks/task-bad-json');
        const res = createMockResponse();
        await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/task-bad-json', sqliteTaskStore: store });

        expect(res.statusCode).toBe(200);
        const data = okEnvelope<{ diagnostics?: unknown }>(res);
        expect(data.diagnostics).toBeUndefined();
      }
    });

    it('omits the diagnostics block when nothing structured is persisted', async () => {
      const mockDetail = {
        task: {
          taskId: 'task-legacy',
          taskKind: 'diagnostician',
          status: 'failed',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-03T12:00:00.000Z',
          attemptCount: 3,
          maxAttempts: 3,
          lastError: 'max_attempts_exceeded',
          diagnosticJson: null,
        },
        runs: [],
        lastError: 'max_attempts_exceeded',
        pendingAgentDraft: null,
      };
      const store = createMockStore({ getFailedTaskDetail: vi.fn().mockResolvedValue(mockDetail) });

      const req = createMockRequest('GET', '/api/failed-tasks/task-legacy');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/task-legacy', sqliteTaskStore: store });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ diagnostics?: unknown }>(res);
      expect(data.diagnostics).toBeUndefined();
    });

    describe('capacity failures (pipeline-prompt-capacity 6.3)', () => {
      type OutputFailureWire = {
        finalFailureReason: string | null;
        actualChars: number | null;
        limitChars: number | null;
        capSource: string | null;
        estimatedInputTokens: number | null;
        budgetTokens: number | null;
        recordedAt: string | null;
      };

      async function fetchDiagnostics(outputFailureDetails: unknown): Promise<{ diagnostics?: { outputFailure: OutputFailureWire | null } }> {
        const mockDetail = {
          task: {
            taskId: 'task-cap',
            taskKind: 'evaluator',
            status: 'failed',
            createdAt: '2026-07-01T00:00:00.000Z',
            updatedAt: '2026-07-03T12:00:00.000Z',
            attemptCount: 1,
            maxAttempts: 3,
            lastError: 'x',
            // Permanent failure: output_failure_details only, NO terminal_failure.
            diagnosticJson: JSON.stringify({ output_failure_details: outputFailureDetails }),
          },
          runs: [],
          lastError: 'x',
          pendingAgentDraft: null,
        };
        const store = createMockStore({ getFailedTaskDetail: vi.fn().mockResolvedValue(mockDetail) });
        const res = createMockResponse();
        await handleFailedTasksRoute(createMockRequest('GET', '/api/failed-tasks/task-cap'), res, { workspaceDir, subPath: '/task-cap', sqliteTaskStore: store });
        expect(res.statusCode).toBe(200);
        return okEnvelope(res);
      }

      it('projects prompt_too_large facts from output_failure_details (no terminal_failure present)', async () => {
        const data = await fetchDiagnostics({
          recordedAt: '2026-07-03T12:00:00.000Z',
          errorCategory: 'input_invalid',
          finalFailureReason: 'prompt_too_large',
          actualChars: 251_234,
          limitChars: 200_000,
          capSource: 'runaway_ceiling',
          nextAction: 'x',
        });
        expect(data.diagnostics?.outputFailure).toEqual({
          finalFailureReason: 'prompt_too_large',
          actualChars: 251_234,
          limitChars: 200_000,
          capSource: 'runaway_ceiling',
          estimatedInputTokens: null,
          budgetTokens: null,
          recordedAt: '2026-07-03T12:00:00.000Z',
        });
      });

      it('projects context_overflow facts', async () => {
        const data = await fetchDiagnostics({
          finalFailureReason: 'context_overflow',
          estimatedInputTokens: 910_000,
          budgetTokens: 885_254,
          contextWindowTokens: 1_000_000,
        });
        expect(data.diagnostics?.outputFailure).toMatchObject({
          finalFailureReason: 'context_overflow',
          estimatedInputTokens: 910_000,
          budgetTokens: 885_254,
          actualChars: null,
        });
      });

      it('omits malformed fields (never invents or coerces) and keeps the valid ones', async () => {
        const data = await fetchDiagnostics({
          finalFailureReason: 42,
          actualChars: '251234',
          limitChars: Number.POSITIVE_INFINITY,
          capSource: { nested: true },
          estimatedInputTokens: 1234,
          budgetTokens: null,
        });
        expect(data.diagnostics?.outputFailure).toEqual({
          finalFailureReason: null,
          actualChars: null,
          limitChars: null,
          capSource: null,
          estimatedInputTokens: 1234,
          budgetTokens: null,
          recordedAt: null,
        });
      });

      it('does not create an outputFailure block from recordedAt alone (provenance is not a capacity fact)', async () => {
        const data = await fetchDiagnostics({ recordedAt: '2026-07-03T12:00:00.000Z', errorCategory: 'output_invalid', validatorErrors: [] });
        expect(data.diagnostics).toBeUndefined();
      });

      it('has no outputFailure and no diagnostics block when none of the capacity fields are usable', async () => {
        const data = await fetchDiagnostics({ errorCategory: 'input_invalid', nextAction: 'x', actualChars: 'many' });
        expect(data.diagnostics).toBeUndefined();
      });

      it('carries the real PDRuntimeError details field names end to end (route -> validator -> summary)', async () => {
        // Details exactly as the producers build them (prompt-serializer.ts and
        // pi-ai-runtime-adapter.ts); the base runner persists them as
        // { recordedAt, errorCategory, errorMessage, ...details }.
        const cases: Array<{ error: PDRuntimeError; expected: Record<string, unknown> }> = [
          {
            error: new PDRuntimeError('input_invalid', 'prompt input exceeds 200000 characters', {
              finalFailureReason: 'prompt_too_large',
              actualChars: 312_345,
              limitChars: 200_000,
              capSource: 'runaway_ceiling',
              nextAction: 'Reduce the artifact or evaluator input; this task is not retried automatically.',
            }),
            expected: { kind: 'prompt_too_large', actualChars: 312_345, limitChars: 200_000 },
          },
          {
            error: new PDRuntimeError('input_invalid', 'LLM context overflow (pre-flight estimate)', {
              contextOverflow: true,
              contextWindowTokens: 1_000_000,
              budgetTokens: 885_254,
              reserveOutputTokens: 16_384,
              estimatedInputTokens: 901_000,
              nextAction: 'reduce_context',
              finalFailureReason: 'context_overflow',
            }),
            expected: { kind: 'context_overflow', estimatedInputTokens: 901_000, budgetTokens: 885_254 },
          },
        ];
        for (const { error, expected } of cases) {
          const persisted = { recordedAt: '2026-07-03T12:00:00.000Z', errorCategory: error.category, errorMessage: error.message, ...error.details };
          const mockDetail = {
            task: {
              taskId: 'task-cap', taskKind: 'evaluator', status: 'failed',
              createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-03T12:00:00.000Z',
              attemptCount: 1, maxAttempts: 3, lastError: error.message,
              diagnosticJson: JSON.stringify({ output_failure_details: persisted }),
            },
            runs: [], lastError: error.message, pendingAgentDraft: null,
          };
          const store = createMockStore({ getFailedTaskDetail: vi.fn().mockResolvedValue(mockDetail) });
          const res = createMockResponse();
          await handleFailedTasksRoute(createMockRequest('GET', '/api/failed-tasks/task-cap'), res, { workspaceDir, subPath: '/task-cap', sqliteTaskStore: store });
          const validated = validateFailedTaskDetail(okEnvelope<unknown>(res));
          expect(validated).not.toBeNull();
          if (!validated) return;
          const summary = deriveFailureSummary(validated);
          expect(summary.capacity).toEqual(expected);
          expect(summary.problemClass).toBe('product_defect');
          expect(summary.nextActionCode).toBe('system_fix_in_progress');
        }
      });
    });
    it('returns 404 when task does not exist', async () => {
      const store = createMockStore({
        getFailedTaskDetail: vi.fn().mockResolvedValue(null),
      });

      const req = createMockRequest('GET', '/api/failed-tasks/nonexistent');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/nonexistent', sqliteTaskStore: store });

      expect(res.statusCode).toBe(404);
      const body = errorEnvelope(res);
      expect(body.error).toBe('not_found');
      expect(body.message).toContain('nonexistent');
    });

    it('decodes percent-encoded task ids before the store lookup (client round trip)', async () => {
      // The UI client sends encodeURIComponent(taskId); the store lookup must
      // compare the RAW id, not the encoded segment (review round of
      // PRI-747 F22 — previously 'task%2Fwith%20space' 404'd server-side).
      const getDetail = vi.fn().mockResolvedValue(null);
      const store = createMockStore({ getFailedTaskDetail: getDetail });

      const req = createMockRequest('GET', '/api/failed-tasks/task%2Fwith%20space');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/task%2Fwith%20space', sqliteTaskStore: store });

      expect(getDetail).toHaveBeenCalledWith('task/with space');
      // Mock store returns null → still 404, but for the DECODED id.
      expect(res.statusCode).toBe(404);
      expect(errorEnvelope(res).message).toContain('task/with space');
    });

    it('returns 400 invalid_encoding for a malformed percent-encoded id', async () => {
      const store = createMockStore();
      const getDetailSpy = vi.spyOn(store, 'getFailedTaskDetail');

      const req = createMockRequest('GET', '/api/failed-tasks/%ZZ');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/%ZZ', sqliteTaskStore: store });

      expect(res.statusCode).toBe(400);
      expect(errorEnvelope(res).error).toBe('invalid_encoding');
      // Fail before any store access.
      expect(getDetailSpy).not.toHaveBeenCalled();
    });

    it('returns 500 when detail store throws', async () => {
      const store = createMockStore({
        getFailedTaskDetail: vi.fn().mockRejectedValue(new Error('connection lost')),
      });

      const req = createMockRequest('GET', '/api/failed-tasks/task-001');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/task-001', sqliteTaskStore: store });

      expect(res.statusCode).toBe(500);
      const body = errorEnvelope(res);
      expect(body.error).toBe('failed_tasks_detail_error');
      expect(body.message).toContain('connection lost');
    });
  });

  describe('unsupported methods', () => {
    it('POST / returns 405', async () => {
      const store = createMockStore();

      const req = createMockRequest('POST', '/api/failed-tasks');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '', sqliteTaskStore: store });

      expect(res.statusCode).toBe(405);
      const body = errorEnvelope(res);
      expect(body.error).toBe('method_not_allowed');
    });

    it('PUT /:id returns 405', async () => {
      const store = createMockStore();

      const req = createMockRequest('PUT', '/api/failed-tasks/task-001');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/task-001', sqliteTaskStore: store });

      expect(res.statusCode).toBe(405);
    });

    it('DELETE /:id returns 405', async () => {
      const store = createMockStore();

      const req = createMockRequest('DELETE', '/api/failed-tasks/task-001');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/task-001', sqliteTaskStore: store });

      expect(res.statusCode).toBe(405);
    });
  });

  describe('disposeFailedTasksModels', () => {
    it('clears the per-workspace store cache without throwing', () => {
      expect(typeof disposeFailedTasksModels).toBe('function');
      expect(() => disposeFailedTasksModels()).not.toThrow();
    });
  });

  // ── POST /api/failed-tasks/:id/recover (Governance Recovery Actions v1) ──
  //
  // These tests exercise the REAL recovery path: the route opens a writable
  // RecoverySweepService against the seeded temp workspace (EP-02/EP-09 — no
  // service mocks; assertions are on real DB rows and the real audit log).

  describe('POST /api/failed-tasks/:id/recover', () => {
    let stateManager: RuntimeStateManager;

    const RECOVERY_FLAGS = {};

    /** POST request double whose body stream emits the given JSON body. */
    function createMockPostRequest(url: string, body: string): IncomingMessage {
      const req = new EventEmitter() as unknown as IncomingMessage;
      req.method = 'POST';
      req.url = url;
      setImmediate(() => {
        if (body.length > 0) {
          req.emit('data', Buffer.from(body, 'utf8'));
        }
        req.emit('end');
      });
      return req;
    }

    it('reviews an actual scoped example pair and resumes once without approving anything', async () => {
      const manager = new RuntimeStateManager({ workspaceDir });
      await manager.initialize();
      try {
        const metadata = { channel: 'code_tool_hook' as const, timeoutMs: 300000, inputArtifactRefs: [], outputArtifactRefs: [] };
        await manager.createTask({ taskId: 'origin', taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
          diagnosticJson: JSON.stringify({ sourcePainId: 'p1', pi_metadata: { ...metadata, dependencyTaskIds: [] } }) });
        await manager.createTask({ taskId: 'waiting', taskKind: 'artificer', status: 'needs_human_review', attemptCount: 1, maxAttempts: 3,
          diagnosticJson: createPITaskDiagnosticJson({ ...metadata, dependencyTaskIds: ['origin'], humanReviewContext: {
            reasonCode: 'owner_behavior_examples_required', sourceRunId: ARTIFICER_EVIDENCE_NHR_SOURCE_RUN_ID,
            revisionEpoch: 0, detail: 'missing', createdAt: new Date().toISOString(),
          } }) });
        const now = new Date().toISOString();
        expect(saveHostToolDeclaration(workspaceDir, { version: 1, hostKind: 'codex', mappings: [{ rawToolName: 'Bash', canonicalKind: 'execute' }], declaredAt: now }).ok).toBe(true);
        expect(recordConversationIngestionConsent(workspaceDir, 'codex', { decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'fixture-v1' }).ok).toBe(true);
        fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
        const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
        try {
          applyTrajectorySchemaBase(db);
          db.prepare("INSERT INTO sessions (session_id,started_at,updated_at) VALUES ('s',?,?)").run(now, now);
          db.prepare("INSERT INTO pain_events (session_id,source,score,canonical_pain_id,created_at,host_kind) VALUES ('s','manual',5,'p1',?,'codex')").run(now);
          for (const command of ['git status', 'git commit']) {
            db.prepare("INSERT INTO tool_calls (session_id,tool_name,outcome,params_json,created_at,project_dir,host_kind) VALUES ('s','Bash','success',?,?,?,'codex')")
              .run(JSON.stringify({ command }), now, path.join(workspaceDir, 'project'));
          }
        } finally { db.close(); }
        const subPath = '/waiting/evidence';
        async function call(payload?: object) {
          const res = createMockResponse();
          await handleFailedTasksRoute(payload ? createMockPostRequest(subPath, JSON.stringify(payload)) : createMockRequest('GET', subPath), res, { workspaceDir, subPath });
          return res;
        }
        const view = okEnvelope<{ examples: unknown[] }>(await call());
        expect(view.examples).toHaveLength(2);
        expect(JSON.stringify(view)).not.toContain('git commit');
        const choice = { revision: 0, negative: 2, positives: [1], outcome: 'verify before delivery' };
        const preview = okEnvelope<{ digest: string }>(await call({ ...choice, action: 'preview', confirm: false }));
        const attach = { ...choice, action: 'attach', confirm: true, digest: preview.digest };
        expect((await call({ ...attach, digest: 'changed' })).statusCode).toBe(409);
        expect(okEnvelope(await call(attach))).toMatchObject({ status: 'attached', revision: 1 });
        expect((await call(attach)).statusCode).toBe(409);
        expect((await manager.getTask('waiting'))?.status).toBe('needs_human_review');
        const resume = { action: 'resume', confirm: true, revision: 1 };
        expect(okEnvelope(await call(resume))).toMatchObject({ status: 'resumed' });
        expect((await call(resume)).statusCode).toBe(409);
        expect((await manager.getTask('waiting'))?.status).toBe('pending');
        expect(manager.connection.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 });
      } finally { await manager.close(); }
    });

    async function seedTask(opts: {
      taskId: string;
      taskKind?: string;
      inputRef?: string;
      status: 'pending' | 'leased' | 'succeeded' | 'retry_wait' | 'failed' | 'needs_human_review';
      attemptCount?: number;
      maxAttempts?: number;
      meta?: Partial<PITaskMetadata>;
      diagnosticJson?: string;
    }): Promise<void> {
      await stateManager.createTask({
        taskId: opts.taskId,
        taskKind: opts.taskKind ?? 'artificer',
        inputRef: opts.inputRef,
        status: opts.status,
        attemptCount: opts.attemptCount ?? 1,
        maxAttempts: opts.maxAttempts ?? 3,
        diagnosticJson:
          opts.diagnosticJson ??
          createPITaskDiagnosticJson({
            dependencyTaskIds: [],
            channel: 'prompt',
            timeoutMs: 300_000,
            inputArtifactRefs: [],
            outputArtifactRefs: [],
            correlationId: 'recover-route-test',
            ...opts.meta,
          }),
      });
    }

    beforeEach(async () => {
      // Replace the empty state.db placeholder with a real initialized schema
      // and a writable manager the tests can seed through.
      stateManager = new RuntimeStateManager({ workspaceDir });
      await stateManager.initialize();
    });

    afterEach(async () => {
      await stateManager.close();
    });

    async function seedFailedFamily(parentId: string, childStatus: 'failed' | 'leased' | 'needs_human_review' = 'failed') {
      await seedTask({ taskId: parentId, taskKind: 'diagnostician', status: 'failed', diagnosticJson: '{}' });
      for (const kind of ['diag_rootcause', 'diag_distiller']) {
        await seedTask({ taskId: `${kind}-${parentId}`, taskKind: kind, inputRef: parentId, status: 'succeeded', diagnosticJson: '{}' });
      }
      await seedTask({ taskId: `diag_router-${parentId}`, taskKind: 'diag_router', inputRef: parentId,
        status: childStatus, attemptCount: 3, maxAttempts: 3, diagnosticJson: '{}' });
    }

    async function previewFamilyViaRoute(parentId: string) {
      const req = createMockRequest('GET', `/api/failed-tasks/${parentId}/recover`);
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: `/${parentId}/recover`, featureFlags: RECOVERY_FLAGS });
      return res;
    }

    async function previewedRecoveryRequest(url: string, body: string) {
      const taskPath = url.split('/').at(-2);
      if (!taskPath) return createMockPostRequest(url, body);
      const preview = await previewFamilyViaRoute(taskPath);
      if (preview.statusCode !== 200) return createMockPostRequest(url, body);
      const payload = JSON.parse(body || '{}') as Record<string, unknown>;
      const snapshot = (okEnvelope(preview) as { snapshot: string }).snapshot;
      return createMockPostRequest(url, JSON.stringify({ ...payload, snapshot }));
    }

    async function recoverFamilyViaRoute(parentId: string, force: boolean, snapshot?: string) {
      if (snapshot === undefined) {
        const preview = await previewFamilyViaRoute(parentId);
        if (preview.statusCode === 200) snapshot = (okEnvelope(preview) as { snapshot: string }).snapshot;
      }
      const req = createMockPostRequest(`/api/failed-tasks/${parentId}/recover`, JSON.stringify({ force, snapshot }));
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: `/${parentId}/recover`, featureFlags: RECOVERY_FLAGS });
      return res;
    }

    it('refuses recovery of a decided approval brief, including approval after preview', async () => {
      const taskId = 'owner-brief-case';
      const approvalId = 'owner-brief-approval';
      const db = stateManager.connection.getDb();
      db.prepare("INSERT INTO approvals (approval_id,artifact_id,channel,risk_level,status,requested_at) VALUES (?, 'art', 'prompt', 'low', 'pending', ?)").run(approvalId,new Date().toISOString());
      await seedTask({ taskId, taskKind:'owner_brief', inputRef:approvalId, status:'failed', maxAttempts:1,
        meta:{inputArtifactRefs:[{artifactType:'approval_subject',ref:approvalId}]} });
      const plan = okEnvelope<{snapshot:string}>(await previewFamilyViaRoute(taskId));
      const before = await stateManager.getTask(taskId);
      db.prepare("UPDATE approvals SET status='approved' WHERE approval_id=?").run(approvalId);
      const preview = await previewFamilyViaRoute(taskId);
      expect(preview.statusCode).toBe(409);
      expect(errorEnvelope(preview)).toMatchObject({error:'task_not_recoverable'});
      expect((await recoverFamilyViaRoute(taskId,true,plan.snapshot)).statusCode).toBe(409);
      expect(await stateManager.getTask(taskId)).toEqual(before);
    });

    it('rejects a stale preview after a child budget changes without mutating either task', async () => {
      const id = 'stale_family';
      await seedFailedFamily(id);
      const routerId = `diag_router-${id}`;
      const preview = await previewFamilyViaRoute(id);
      expect(preview.statusCode).toBe(200);
      const plan = okEnvelope(preview) as { snapshot: string };
      await stateManager.updateTask(routerId, { maxAttempts: 4 });
      const before = await stateManager.getTask(id);
      const childBefore = await stateManager.getTask(routerId);
      const refused = await recoverFamilyViaRoute(id, true, plan.snapshot);
      expect(refused.statusCode).toBe(409);
      expect(await stateManager.getTask(id)).toEqual(before);
      expect(await stateManager.getTask(routerId)).toEqual(childBefore);
    });

    it('diagnosis recovery preserves succeeded stages and atomically reopens an exhausted router', async () => {
      const id = 'diagnosis_family';
      await seedFailedFamily(id);
      const rootId = `diag_rootcause-${id}`, distillId = `diag_distiller-${id}`, routerId = `diag_router-${id}`;
      const root = await stateManager.getTask(rootId), distill = await stateManager.getTask(distillId);
      const router = await stateManager.getTask(routerId), parent = await stateManager.getTask(id);
      const refused = await recoverFamilyViaRoute(id, false);
      expect(refused.statusCode).toBe(409);
      expect(await stateManager.getTask(id)).toEqual(parent);
      expect(await stateManager.getTask(routerId)).toEqual(router);
      const responses = await Promise.all([recoverFamilyViaRoute(id, true), recoverFamilyViaRoute(id, true)]);
      expect(responses.map(r => r.statusCode).sort()).toEqual([200, 409]);
      expect(okEnvelope(responses.find(r => r.statusCode === 200)!)).toMatchObject({ forceApplied: true });
      expect(await stateManager.getTask(id)).toMatchObject({ status: 'pending', attemptCount: 0, maxAttempts: 3 });
      expect(await stateManager.getTask(routerId)).toMatchObject({ status: 'pending', attemptCount: 0, maxAttempts: 6 });
      expect(await stateManager.getTask(rootId)).toEqual(root);
      expect(await stateManager.getTask(distillId)).toEqual(distill);
      expect(listRecoveryActions(workspaceDir, { taskId: id })).toHaveLength(1);
    });

    it.each(['leased', 'needs_human_review'] as const)('does not reopen a parent while its router is %s', async status => {
      const id = 'diagnosis_busy';
      await seedFailedFamily(id, status);
      const parent = await stateManager.getTask(id);
      const router = await stateManager.getTask(`diag_router-${id}`);
      expect((await recoverFamilyViaRoute(id, true)).statusCode).toBe(409);
      expect(await stateManager.getTask(id)).toEqual(parent);
      expect(await stateManager.getTask(`diag_router-${id}`)).toEqual(router);
      expect(listRecoveryActions(workspaceDir, { taskId: id })).toEqual([]);
    });

    it('does not fall through to single-row recovery if a diagnosis becomes failed after its first read', async () => {
      const id = 'diagnosis_race';
      await seedFailedFamily(id);
      const parent = await stateManager.getTask(id);
      if (!parent) throw new Error('fixture not seeded');
      // Simulate the first read immediately before the running worker commits
      // failure. Subsequent reads observe the actual durable failed row.
      const spy = vi.spyOn(RuntimeStateManager.prototype, 'getTask').mockResolvedValueOnce({ ...parent, status: 'leased' });
      try {
        expect((await recoverFamilyViaRoute(id, true)).statusCode).toBe(409);
      } finally {
        spy.mockRestore();
      }
      expect(await stateManager.getTask(id)).toEqual(parent);
      expect(await stateManager.getTask(`diag_router-${id}`)).toMatchObject({ status: 'failed', attemptCount: 3, maxAttempts: 3 });
    });

    it('does not reopen a coincidentally named unrelated task', async () => {
      const id = 'diagnosis_mismatch';
      await seedTask({ taskId: id, taskKind: 'diagnostician', status: 'failed' });
      const otherId = `diag_router-${id}`;
      await seedTask({ taskId: otherId, taskKind: 'diag_router', inputRef: 'different-parent', status: 'failed', attemptCount: 3 });
      const before = await stateManager.getTask(otherId);
      expect((await recoverFamilyViaRoute(id, true)).statusCode).toBe(409);
      expect(await stateManager.getTask(otherId)).toEqual(before);
      expect(await stateManager.getTask(id)).toMatchObject({ status: 'failed' });
    });

    it('404 task_not_found for an unknown task id', async () => {
      const req = createMockPostRequest('/api/failed-tasks/does-not-exist/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/does-not-exist/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(404);
      const body = errorEnvelope(res);
      expect(body.error).toBe('task_not_found');
    });

    it('decodes percent-encoded task ids before recovery dispatch (same decode as the detail branch)', async () => {
      await seedTask({ taskId: 'task/with space', status: 'failed', attemptCount: 1, maxAttempts: 3 });

      const req = await previewedRecoveryRequest('/api/failed-tasks/task%2Fwith%20space/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/task%2Fwith%20space/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ taskId: string; result: string }>(res);
      expect(data.taskId).toBe('task/with space');
      expect(data.result).toBe('recovered');
      const row = await stateManager.getTask('task/with space');
      expect(row?.status).toBe('pending');
    });

    it('returns 400 invalid_encoding for a malformed percent-encoded recover id', async () => {
      const req = createMockPostRequest('/api/failed-tasks/%ZZ/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/%ZZ/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(400);
      expect(errorEnvelope(res).error).toBe('invalid_encoding');
    });

    it('409 task_not_recoverable for a leased (in-flight) task, row untouched', async () => {
      await seedTask({ taskId: 'leased-task', status: 'leased' });

      const req = createMockPostRequest('/api/failed-tasks/leased-task/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/leased-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(409);
      const body = errorEnvelope(res);
      expect(body.error).toBe('task_not_recoverable');
      expect(body.message).toContain('leased');
      const row = await stateManager.getTask('leased-task');
      expect(row?.status).toBe('leased');
    });

    it('rejects a failed task confirmation without an explicit preview', async () => {
      await seedTask({ taskId: 'missing-preview', status: 'failed' });
      const req = createMockPostRequest('/api/failed-tasks/missing-preview/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, { workspaceDir, subPath: '/missing-preview/recover', featureFlags: RECOVERY_FLAGS });
      expect(res.statusCode).toBe(409);
      expect((await stateManager.getTask('missing-preview'))?.status).toBe('failed');
    });

    it('recovers failed → pending and appends a RecoveryAction audit record', async () => {
      await seedTask({ taskId: 'failed-task-1', status: 'failed', attemptCount: 1, maxAttempts: 3 });

      const req = await previewedRecoveryRequest(
        '/api/failed-tasks/failed-task-1/recover',
        JSON.stringify({ reason: 'Owner approved retry after reviewing failure' }),
      );
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/failed-task-1/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ taskId: string; previousStatus: string; newStatus: string; result: string; nextAction: string }>(res);
      expect(data.taskId).toBe('failed-task-1');
      expect(data.previousStatus).toBe('failed');
      expect(data.newStatus).toBe('pending');
      expect(data.result).toBe('recovered');
      expect(data.nextAction).toContain('Recovery accepted');

      const row = await stateManager.getTask('failed-task-1');
      expect(row?.status).toBe('pending');
      expect(row?.attemptCount).toBe(0);

      const audit = listRecoveryActions(workspaceDir, { taskId: 'failed-task-1' });
      expect(audit.length).toBe(1);
      expect(audit[0]?.action).toBe('recover');
      expect(audit[0]?.previousStatus).toBe('failed');
      expect(audit[0]?.result).toBe('recovered');
      expect(audit[0]?.operator).toBe('console');
      expect(audit[0]?.reason).toBe('Owner approved retry after reviewing failure');
    });

    it('409 task_attempts_exhausted without force leaves the row untouched', async () => {
      await seedTask({ taskId: 'exhausted-task', status: 'failed', attemptCount: 3, maxAttempts: 3 });

      const req = await previewedRecoveryRequest('/api/failed-tasks/exhausted-task/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/exhausted-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(409);
      const body = errorEnvelope(res) as { success: false; error: string; message: string; nextAction?: string };
      expect(body.error).toBe('task_attempts_exhausted');
      expect(body.nextAction).toContain('same recovery target');
      const row = await stateManager.getTask('exhausted-task');
      expect(row?.status).toBe('failed');
      expect(listRecoveryActions(workspaceDir)).toEqual([]);
    });

    it('force: true recovers an exhausted task, raises maxAttempts, and audits forceApplied', async () => {
      await seedTask({ taskId: 'exhausted-force-task', status: 'failed', attemptCount: 3, maxAttempts: 3 });

      const req = await previewedRecoveryRequest(
        '/api/failed-tasks/exhausted-force-task/recover',
        JSON.stringify({ force: true }),
      );
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/exhausted-force-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ taskId: string; previousStatus: string; newStatus: string; result: string; forceApplied: boolean }>(res);
      expect(data.taskId).toBe('exhausted-force-task');
      expect(data.previousStatus).toBe('failed');
      expect(data.newStatus).toBe('pending');
      expect(data.result).toBe('recovered');
      expect(data.forceApplied).toBe(true);

      // Core force semantics: attempt budget reset, budget raised by +3 (3 → 6)
      const row = await stateManager.getTask('exhausted-force-task');
      expect(row?.status).toBe('pending');
      expect(row?.attemptCount).toBe(0);
      expect(row?.maxAttempts).toBe(6);

      const audit = listRecoveryActions(workspaceDir, { taskId: 'exhausted-force-task' });
      expect(audit.length).toBe(1);
      expect(audit[0]?.result).toBe('recovered');
      expect(audit[0]?.forceApplied).toBe(true);
    });

    it('explicit force: false is refused like an omitted force (409, row untouched)', async () => {
      await seedTask({ taskId: 'exhausted-noforce-task', status: 'failed', attemptCount: 3, maxAttempts: 3 });

      const req = await previewedRecoveryRequest(
        '/api/failed-tasks/exhausted-noforce-task/recover',
        JSON.stringify({ force: false }),
      );
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/exhausted-noforce-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(409);
      const body = errorEnvelope(res) as { success: false; error: string };
      expect(body.error).toBe('task_attempts_exhausted');
      const row = await stateManager.getTask('exhausted-noforce-task');
      expect(row?.status).toBe('failed');
      expect(row?.attemptCount).toBe(3);
      expect(listRecoveryActions(workspaceDir)).toEqual([]);
    });

    it('400 when force is not a boolean (rc-3 fail loud, no silent coercion)', async () => {
      await seedTask({ taskId: 'force-type-task', status: 'failed', attemptCount: 3, maxAttempts: 3 });

      for (const badForce of ['"yes"', 'null', '1']) {
        const req = createMockPostRequest(
          '/api/failed-tasks/force-type-task/recover',
          `{"force": ${badForce}}`,
        );
        const res = createMockResponse();
        await handleFailedTasksRoute(req, res, {
          workspaceDir,
          subPath: '/force-type-task/recover',
          featureFlags: RECOVERY_FLAGS,
        });

        expect(res.statusCode).toBe(400);
        const body = errorEnvelope(res) as { success: false; error: string; message?: string };
        expect(body.error).toBe('bad_request');
        expect(body.message).toBe('force must be a boolean');
      }

      const row = await stateManager.getTask('force-type-task');
      expect(row?.status).toBe('failed');
      expect(listRecoveryActions(workspaceDir)).toEqual([]);
    });

    it('force is ignored for needs_human_review (owner reset path, forceApplied false)', async () => {
      await seedTask({ taskId: 'review-force-task', status: 'needs_human_review', attemptCount: 2, maxAttempts: 3 });

      const req = createMockPostRequest(
        '/api/failed-tasks/review-force-task/recover',
        JSON.stringify({ force: true }),
      );
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/review-force-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ result: string; forceApplied: boolean; newStatus: string }>(res);
      expect(data.result).toBe('requeued');
      expect(data.forceApplied).toBe(false);
      expect(data.newStatus).toBe('pending');

      const audit = listRecoveryActions(workspaceDir, { taskId: 'review-force-task' });
      expect(audit.length).toBe(1);
      expect(audit[0]?.result).toBe('requeued');
      // Non-forced recoveries omit the field entirely (writer only emits it when true)
      expect(audit[0]?.forceApplied).toBeUndefined();
    });

    it('recovers needs_human_review → pending, clears completionIntent/runnerDecision, audits requeued', async () => {
      await seedTask({
        taskId: 'review-task-1',
        taskKind: 'rollout_reviewer',
        status: 'needs_human_review',
        attemptCount: 2,
        meta: {
          runnerDecision: 'needs_revision',
          completionIntent: {
            decision: 'needs_revision',
            sourceRunId: 'run-1',
            revisionEpoch: 1,
            status: 'applied',
            effect: 'needs_human_review',
          },
        },
      });

      const req = createMockPostRequest('/api/failed-tasks/review-task-1/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/review-task-1/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(200);
      const data = okEnvelope<{ taskId: string; previousStatus: string; newStatus: string; result: string }>(res);
      expect(data.previousStatus).toBe('needs_human_review');
      expect(data.newStatus).toBe('pending');
      expect(data.result).toBe('requeued');

      const row = await stateManager.getTask('review-task-1');
      expect(row?.status).toBe('pending');
      expect(row?.attemptCount).toBe(0);
      // Owner authority reset: both intent fields must be gone (SPEC §6.2)
      const meta = row ? hydratePITaskRecord(row) : null;
      expect(meta?.runnerDecision).toBeUndefined();
      expect(meta?.completionIntent).toBeUndefined();

      const audit = listRecoveryActions(workspaceDir, { taskId: 'review-task-1' });
      expect(audit.length).toBe(1);
      expect(audit[0]?.result).toBe('requeued');
      expect(audit[0]?.previousStatus).toBe('needs_human_review');
    });

    it('PRI-629: decision-capable NHR recover → 409 owner_decision_required, task untouched (SPEC §17)', async () => {
      // Decision-capable: recorded review context + durable verdict and artifact.
      // The dep row carries the
      // explicit birth-time repair role required by the modern fail-closed
      // identity contract (seedTask supplies the shared correlationId).
      await seedTask({
        taskId: 'dreamer-recover-route',
        taskKind: 'dreamer',
        status: 'succeeded',
        diagnosticJson: (() => {
          const diagnostic = JSON.parse(createPITaskDiagnosticJson({ dependencyTaskIds: [], channel: 'prompt', timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [], correlationId: 'recover-route-test' })) as Record<string, unknown>;
          diagnostic.candidateId = 'recover-route-test';
          return JSON.stringify(diagnostic);
        })(),
      });
      await seedTask({
        taskId: 'artificer-repair-decision-task-1-r2',
        taskKind: 'artificer',
        status: 'succeeded',
        meta: {
          dependencyTaskIds: [],
          parentTaskId: 'decision-task-1',
          repairTaskRole: 'repair_artificer',
          repairPayload: {
            requiredChanges: ['fix'], concerns: [], previousScore: 0.7, repairIteration: 2,
            sourceArtificerArtifactId: 'pi-art-old', sourceEvaluatorTaskId: 'decision-task-1', sourceEvaluatorRunId: 'run-d1',
          },
        },
      });
      await seedTask({
        taskId: 'decision-task-1',
        taskKind: 'evaluator',
        status: 'needs_human_review',
        meta: {
          dependencyTaskIds: ['artificer-repair-decision-task-1-r2'],
          parentTaskId: 'dreamer-recover-route',
          runnerDecision: 'needs_revision',
          completionIntent: { decision: 'needs_revision', sourceRunId: 'run-d1', revisionEpoch: 0, status: 'pending' },
          humanReviewContext: {
            reasonCode: HUMAN_REVIEW_REASON.evaluatorRepairBudgetExhausted,
            sourceRunId: 'run-d1',
            sourceArtifactId: 'pi-art-decision-task-1-run-d1',
            revisionEpoch: 0,
            createdAt: '2026-08-30T00:00:00.000Z',
          },
        },
      });
      await stateManager.piArtifactStore.upsertArtifact({
        artifactId: 'pi-art-decision-task-1-run-d1',
        artifactKind: 'principle',
        sourceTaskId: 'decision-task-1',
        lineageArtifactIds: [],
        validationStatus: 'pending',
        contentJson: JSON.stringify({ evaluation: { decision: 'needs_revision' } }),
        createdAt: '2026-08-30T00:00:00.000Z',
        updatedAt: '2026-08-30T00:00:00.000Z',
      });

      const req = createMockPostRequest('/api/failed-tasks/decision-task-1/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/decision-task-1/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(409);
      const body = errorEnvelope(res);
      expect(body.error).toBe('owner_decision_required');
      expect(body.nextAction).toContain('governance workbench');
      // core guard: 任务原样保留 — 无 authority reset
      const row = await stateManager.getTask('decision-task-1');
      expect(row?.status).toBe('needs_human_review');
      const meta = row ? hydratePITaskRecord(row) : null;
      expect(meta?.runnerDecision).toBe('needs_revision');
    });

    it('409 metadata_invalid (fail closed) leaves a corrupt-metadata needs_human_review row untouched', async () => {
      await seedTask({
        taskId: 'corrupt-meta-task',
        status: 'needs_human_review',
        diagnosticJson: JSON.stringify({ note: 'not pi metadata' }),
      });

      const req = createMockPostRequest('/api/failed-tasks/corrupt-meta-task/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/corrupt-meta-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(409);
      const body = errorEnvelope(res) as { success: false; error: string; nextAction?: string };
      expect(body.error).toBe('metadata_invalid');
      expect(body.nextAction).toContain('integrity');
      const row = await stateManager.getTask('corrupt-meta-task');
      expect(row?.status).toBe('needs_human_review');
      expect(listRecoveryActions(workspaceDir)).toEqual([]);
    });

    it('400 bad_request when reason is not a string', async () => {
      const req = createMockPostRequest(
        '/api/failed-tasks/some-task/recover',
        JSON.stringify({ reason: 42 }),
      );
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/some-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(400);
      expect(errorEnvelope(res).message).toContain('reason');
    });

    it('400 bad_request for a non-JSON body', async () => {
      const req = createMockPostRequest('/api/failed-tasks/some-task/recover', 'not json');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/some-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(400);
    });

    it('accepts a previewed request without an optional reason', async () => {
      await seedTask({ taskId: 'failed-empty-body', status: 'failed' });

      const req = await previewedRecoveryRequest('/api/failed-tasks/failed-empty-body/recover', '');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/failed-empty-body/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(200);
      const audit = listRecoveryActions(workspaceDir, { taskId: 'failed-empty-body' });
      expect(audit.length).toBe(1);
      expect(audit[0]?.reason).toBeNull();
    });

    it('404 for GET on a missing recover subpath', async () => {
      const req = createMockRequest('GET', '/api/failed-tasks/some-task/recover');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/some-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(404);
    });

    it('400 bad_request when reason exceeds 2000 characters', async () => {
      const req = createMockPostRequest('/api/failed-tasks/x/recover', JSON.stringify({ reason: 'x'.repeat(2001) }));
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/x/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(400);
      expect(errorEnvelope(res).message).toContain('reason must be at most 2000 characters');
    });

    it('405 for a POST with no task id (recover regex requires an id segment)', async () => {
      // The recover matcher /^\/([^/]+)\/recover$/ requires a task id; an
      // empty-id request falls through to the detail route → 405.
      const req = createMockPostRequest('/api/failed-tasks//recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(405);
    });

    it('404 not_found when the workspace has no state.db', async () => {
      const emptyWorkspace = path.join(tmpDir, 'empty-workspace');
      fs.mkdirSync(path.join(emptyWorkspace, '.pd'), { recursive: true });

      const req = createMockPostRequest('/api/failed-tasks/some-task/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir: emptyWorkspace,
        subPath: '/some-task/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(404);
      expect(errorEnvelope(res).error).toBe('not_found');
    });

    it('400 bad_request when the request body stream errors', async () => {
      const req = new EventEmitter() as unknown as IncomingMessage;
      req.method = 'POST';
      req.url = '/api/failed-tasks/x/recover';
      setImmediate(() => req.emit('error', new Error('stream broke')));

      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir,
        subPath: '/x/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(400);
      expect(errorEnvelope(res).message).toContain('stream broke');
    });

    it('500 failed_task_recovery_error when the recovery service fails unexpectedly', async () => {
      const corruptWorkspace = path.join(tmpDir, 'corrupt-workspace');
      fs.mkdirSync(path.join(corruptWorkspace, '.pd'), { recursive: true });
      // state.db exists but is not a valid SQLite database → open/query throws
      fs.writeFileSync(path.join(corruptWorkspace, '.pd', 'state.db'), 'this is not a sqlite database');

      const req = createMockPostRequest('/api/failed-tasks/x/recover', '{}');
      const res = createMockResponse();
      await handleFailedTasksRoute(req, res, {
        workspaceDir: corruptWorkspace,
        subPath: '/x/recover',
        featureFlags: RECOVERY_FLAGS,
      });

      expect(res.statusCode).toBe(500);
      expect(errorEnvelope(res).error).toBe('failed_task_recovery_error');
    });

    it('reports success even when the audit append fails (best-effort, rc-9)', async () => {
      await seedTask({ taskId: 'failed-audit-err', status: 'failed' });
      // `.state` exists as a FILE → appendRecoveryAction fails (ENOTDIR)
      fs.writeFileSync(path.join(workspaceDir, '.state'), 'blocking-file');

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const req = await previewedRecoveryRequest('/api/failed-tasks/failed-audit-err/recover', '{}');
        const res = createMockResponse();
        await handleFailedTasksRoute(req, res, {
          workspaceDir,
          subPath: '/failed-audit-err/recover',
          featureFlags: RECOVERY_FLAGS,
        });

        expect(res.statusCode).toBe(200);
        const body = okEnvelope<{ taskId: string; result: string }>(res);
        expect(body.taskId).toBe('failed-audit-err');
        expect(body.result).toBe('recovered');
        expect(warnSpy).toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
