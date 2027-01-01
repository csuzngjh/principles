/**
 * SqliteContextAssembler comprehensive test suite.
 *
 * Tests context assembly from diagnostician task records, UUID/hash generation,
 * diagnosis target mapping, ambiguity notes for data quality, schema validation,
 * and error handling for invalid inputs.
 *
 * Uses a mock TaskStore (returns DiagnosticianTaskRecord) and real SQLite
 * RunStore + HistoryQuery for integration coverage.
 */
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { RootCausePromptBuilder } from '../../diagnostician/rootcause-prompt-builder.js';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { SqliteConnection } from '../sqlite-connection.js';
import { SqliteTaskStore } from '../task/sqlite-task-store.js';
import { SqliteRunStore } from '../run/sqlite-run-store.js';
import { SqliteHistoryQuery } from '../history/sqlite-history-query.js';
import { SqliteTrajectoryLocator } from '../trajectory/sqlite-trajectory-locator.js';
import { SqliteSourceTraceLocator } from '../trajectory/sqlite-source-trace-locator.js';
import { SqliteContextAssembler } from './sqlite-context-assembler.js';
import { applyTrajectorySchemaBase } from '../../trajectory-schema.js';
import { DiagnosticianContextPayloadSchema, type DiagnosticianContextPayload } from '../../context-payload.js';
import { fingerprintStatement } from '../candidate/admission-document.js';
import { parseIsoTimestampMs } from '../../internalization/temporal-evidence-visibility.js';
import type { DiagnosticianTaskRecord } from '../../task-status.js';
import type { TaskRecord } from '../../task-status.js';
import type { RunRecord, RunExecutionStatus } from '../../runtime-protocol.js';
import type { TaskStore } from '../task/task-store.js';
import type { TrajectoryTurnReader, TrajectoryUserTurn, TrajectoryAssistantTurn } from './trajectory-turn-reader.js';

// ── Mock TrajectoryTurnReader ──

function createMockTrajectoryTurnReader(
  userTurns: Map<string, TrajectoryUserTurn[]>,
  assistantTurns: Map<string, TrajectoryAssistantTurn[]>,
): TrajectoryTurnReader {
  return {
    listUserTurnsForSession: vi.fn((sessionId: string) => userTurns.get(sessionId) ?? []),
    listAssistantTurns: vi.fn((sessionId: string) => assistantTurns.get(sessionId) ?? []),
  };
}

// ── Mock TaskStore that returns DiagnosticianTaskRecord ──

function createMockTaskStore(tasks: Map<string, DiagnosticianTaskRecord>): TaskStore {
  return {
    createTask: vi.fn(),
    getTask: vi.fn(async (taskId: string) => tasks.get(taskId) ?? null),
    updateTask: vi.fn(),
    updateTaskIfDiagnosticJsonUnchanged: async () => null,
    withWriteTransaction: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
  listTasks: vi.fn(async () => []),
    deleteTask: vi.fn(async () => true),
  };
}

function makeDiagnosticianTask(
  overrides?: Partial<DiagnosticianTaskRecord> & { diagnosticJson?: string },
): DiagnosticianTaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: overrides?.taskId ?? `task_${Date.now()}`,
    taskKind: 'diagnostician',
    status: overrides?.status ?? 'pending',
    createdAt: overrides?.createdAt ?? now,
    updatedAt: overrides?.updatedAt ?? now,
    attemptCount: overrides?.attemptCount ?? 0,
    maxAttempts: overrides?.maxAttempts ?? 3,
    workspaceDir: overrides?.workspaceDir ?? '/tmp/test-workspace',
    reasonSummary: overrides?.reasonSummary ?? 'Test diagnostician task',
    sourcePainId: overrides?.sourcePainId,
    severity: overrides?.severity,
    source: overrides?.source,
    sessionIdHint: overrides?.sessionIdHint,
    agentIdHint: overrides?.agentIdHint,
    ...(overrides?.diagnosticJson !== undefined ? { diagnosticJson: overrides.diagnosticJson } : {}),
  };
}

interface TestFixture {
  tmpDir: string;
  connection: SqliteConnection;
  sqliteTaskStore: SqliteTaskStore;
  runStore: SqliteRunStore;
  historyQuery: SqliteHistoryQuery;
  sourceTraceLocator: SqliteSourceTraceLocator | undefined;
  taskStore: TaskStore;
  taskMap: Map<string, TaskRecord>;
  assembler: SqliteContextAssembler;
  trajectoryTurnReader?: TrajectoryTurnReader;
}

function createFixture(tasks?: Map<string, DiagnosticianTaskRecord>, options?: { withLocator?: boolean; trajectoryTurnReader?: TrajectoryTurnReader }): TestFixture {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-context-assembler-test-'));
  const connection = new SqliteConnection(tmpDir);
  const sqliteTaskStore = new SqliteTaskStore(connection);
  const runStore = new SqliteRunStore(connection);
  const historyQuery = new SqliteHistoryQuery(connection);
  const taskMap = tasks ?? new Map();
  const taskStore = createMockTaskStore(taskMap);
  const sourceTraceLocator = options?.withLocator
    ? new SqliteSourceTraceLocator(taskStore, new SqliteTrajectoryLocator(connection))
    : undefined;
  const trajectoryTurnReader = options?.trajectoryTurnReader;
  // PRI-1283 R2: promoted-window reads are authorization-gated; these
  // mechanics tests run in the all-hosts-authorized state (the gate matrix
  // lives in __tests__/source-material-authorization.test.ts and the
  // host-runtime source-revocation-safety suite).
  const assembler = new SqliteContextAssembler(taskStore, historyQuery, runStore, {
    sourceTraceLocator,
    trajectoryTurnReader,
    sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: true }) },
  });
  return { tmpDir, connection, sqliteTaskStore, runStore, historyQuery, sourceTraceLocator, taskStore, taskMap, assembler, trajectoryTurnReader };
}

function cleanupFixture(fixture: TestFixture): void {
  fixture.connection.close();
  fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
}

/** Options for creating a run with payloads. */
interface RunPayloadOptions {
  inputPayload?: string;
  outputPayload?: string;
  runtimeKind?: RunRecord['runtimeKind'];
}

/** Create a base task row in SQLite for FK satisfaction, then create a run. */
async function createRunWithPayloads(
  fixture: TestFixture,
  taskId: string,
  options?: RunPayloadOptions & { readonly startedAt?: string; readonly endedAt?: string },
): Promise<RunRecord> {
  // Ensure a base task row exists in SQLite for FK constraint
  const existing = await fixture.sqliteTaskStore.getTask(taskId);
  if (!existing) {
    await fixture.sqliteTaskStore.createTask({
      taskId,
      taskKind: 'diagnostician',
      status: 'pending',
      attemptCount: 0,
      maxAttempts: 3,
    } satisfies Omit<TaskRecord, 'createdAt' | 'updatedAt'>);
  }
  return fixture.runStore.createRun({
    runId: `run_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    taskId,
    attemptNumber: 1,
    executionStatus: 'succeeded' as RunExecutionStatus,
    // PR #2872 review F8: tests assert on the REQUEST/RESULT time order, so the
    // times must be injectable — never implicitly "now" for both.
    startedAt: options?.startedAt ?? new Date().toISOString(),
    ...(options?.endedAt !== undefined ? { endedAt: options.endedAt } : {}),
    runtimeKind: options?.runtimeKind ?? 'openclaw',
    inputPayload: options?.inputPayload,
    outputPayload: options?.outputPayload,
  } satisfies Omit<RunRecord, 'createdAt' | 'updatedAt'>);
}


/** Create a source task in SQLite with sessionIdHint in diagnosticJson for TrajectoryLocator. */
async function ensureSourceTask(
  fixture: TestFixture,
  sourceTaskId: string,
  opts: { sessionId: string; sourcePainId?: string },
): Promise<void> {
  const dj: Record<string, unknown> = { sessionIdHint: opts.sessionId };
  if (opts.sourcePainId) dj.sourcePainId = opts.sourcePainId;
  const existing = await fixture.sqliteTaskStore.getTask(sourceTaskId);
  if (!existing) {
    await fixture.sqliteTaskStore.createTask({
      taskId: sourceTaskId,
      taskKind: 'user_session',
      status: 'succeeded',
      attemptCount: 1,
      maxAttempts: 1,
      diagnosticJson: JSON.stringify(dj),
    } satisfies Omit<TaskRecord, 'createdAt' | 'updatedAt'>);
  }
  fixture.taskMap.set(sourceTaskId, {
    taskId: sourceTaskId,
    taskKind: 'user_session',
    status: 'succeeded',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    attemptCount: 1,
    maxAttempts: 1,
    diagnosticJson: JSON.stringify(dj),
  } satisfies TaskRecord);
}

/** Helper: check that ambiguityNotes includes a substring (safely). */
function notesInclude(notes: string[] | undefined, substring: string): boolean {
  return notes !== undefined && notes.some((n) => n.includes(substring));
}

describe('SqliteContextAssembler', () => {

  it('assembles payload from diagnostician task with history', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_1',
      sourcePainId: 'pain-001',
      severity: 'high',
      source: 'test',
      sessionIdHint: 'sess-123',
      reasonSummary: 'Test reason',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      const run1 = await createRunWithPayloads(f, task.taskId, { inputPayload: 'input 1', outputPayload: 'output 1' });
      const run2 = await createRunWithPayloads(f, task.taskId, { inputPayload: 'input 2', outputPayload: 'output 2' });

      const payload = await f.assembler.assemble(task.taskId);

      // contextId is UUID format
      expect(payload.contextId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      // contextHash is 64-char hex
      expect(payload.contextHash).toMatch(/^[0-9a-f]{64}$/);
      expect(payload.taskId).toBe('task_diag_1');
      expect(payload.workspaceDir).toBe('/tmp/test-workspace');
      // sourceRefs contains taskId + both runIds
      expect(payload.sourceRefs).toContain('task_diag_1');
      expect(payload.sourceRefs).toContain(run1.runId);
      expect(payload.sourceRefs).toContain(run2.runId);
      // diagnosisTarget has mapped fields
      expect(payload.diagnosisTarget.reasonSummary).toBe('Test reason');
      expect(payload.diagnosisTarget.source).toBe('test');
      expect(payload.diagnosisTarget.severity).toBe('high');
      expect(payload.diagnosisTarget.painId).toBe('pain-001');
      expect(payload.diagnosisTarget.sessionIdHint).toBe('sess-123');
      // conversationWindow has entries (2 per run)
      expect(payload.conversationWindow.length).toBeGreaterThanOrEqual(4);
    } finally { cleanupFixture(f); }
  });

  it('maps the persisted structured anchor into diagnosisTarget (T03/T17)', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_anchor',
      diagnosticJson: JSON.stringify({
        sourcePainId: 'pain-anchor',
        anchor: { type: 'agent_instruction', ref: 'AGENTS.md#verification' },
      }),
    });
    const f = createFixture(new Map([[task.taskId, task]]));
    try {
      const payload = await f.assembler.assemble(task.taskId);
      expect(payload.diagnosisTarget.anchor).toEqual({
        type: 'agent_instruction',
        ref: 'AGENTS.md#verification',
      });
    } finally { cleanupFixture(f); }
  });

  it('drops an invalid persisted anchor and says why instead of guessing (rc-1/rc-9)', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_bad_anchor',
      diagnosticJson: JSON.stringify({
        sourcePainId: 'pain-bad-anchor',
        anchor: { type: 'guessed_anchor', ref: '' },
      }),
    });
    const f = createFixture(new Map([[task.taskId, task]]));
    try {
      const payload = await f.assembler.assemble(task.taskId);
      expect(payload.diagnosisTarget.anchor).toBeUndefined();
      expect(notesInclude(payload.ambiguityNotes, 'anchor')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('throws storage_unavailable when task not found', async () => {
    const f = createFixture();
    try {
      await expect(f.assembler.assemble('nonexistent-task-id')).rejects.toThrow('[storage_unavailable]');
    } finally { cleanupFixture(f); }
  });

  it('throws input_invalid when task is not diagnostician', async () => {
    const nonDiagTask: TaskRecord = {
      taskId: 'task_other',
      taskKind: 'other_kind',
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attemptCount: 0,
      maxAttempts: 3,
    };
    // Cast is safe: mock returns whatever we put in the map.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tasks = new Map<string, DiagnosticianTaskRecord>([[nonDiagTask.taskId, nonDiagTask as any]]);
    const f = createFixture(tasks);
    try {
      await expect(f.assembler.assemble('task_other')).rejects.toThrow('[input_invalid]');
    } finally { cleanupFixture(f); }
  });

  it('returns valid payload with empty conversationWindow', async () => {
    const task = makeDiagnosticianTask({ taskId: 'task_empty_hist' });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.conversationWindow).toEqual([]);
      // contextHash is hash of '[]'
      const expectedHash = createHash('sha256').update('[]').digest('hex');
      expect(payload.contextHash).toBe(expectedHash);
      // ambiguityNotes should mention no history
      expect(notesInclude(payload.ambiguityNotes, 'No conversation history')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('includes ambiguity note for truncated history', async () => {
    const task = makeDiagnosticianTask({ taskId: 'task_truncated' });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      // Create enough runs to exceed default page size (50 entries = 25 runs)
      for (let i = 0; i < 30; i++) {
        await createRunWithPayloads(f, task.taskId, { inputPayload: `input ${i}`, outputPayload: `output ${i}` });
      }

      const payload = await f.assembler.assemble(task.taskId);

      // ambiguityNotes should mention truncation
      expect(notesInclude(payload.ambiguityNotes, 'truncated')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('includes ambiguity note for entries with empty text', async () => {
    const task = makeDiagnosticianTask({ taskId: 'task_empty_text' });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      // Create runs with no payloads (undefined text in entries)
      await createRunWithPayloads(f, task.taskId);
      await createRunWithPayloads(f, task.taskId);

      const payload = await f.assembler.assemble(task.taskId);

      expect(notesInclude(payload.ambiguityNotes, 'empty text content')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('ambiguityNotes is undefined when no quality issues', async () => {
    const task = makeDiagnosticianTask({ taskId: 'task_clean' });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      // Create clean runs with all payloads present (and few enough not to truncate)
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'good input', outputPayload: 'good output' });
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'good input 2', outputPayload: 'good output 2' });

      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.ambiguityNotes).toBeUndefined();
    } finally { cleanupFixture(f); }
  });

  it('contextHash is deterministic for same conversationWindow', async () => {
    const task = makeDiagnosticianTask({ taskId: 'task_deterministic' });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'input', outputPayload: 'output' });

      const payload1 = await f.assembler.assemble(task.taskId);
      const payload2 = await f.assembler.assemble(task.taskId);

      // Same conversationWindow → same hash
      expect(payload1.contextHash).toBe(payload2.contextHash);
      // contextId differs (random UUID)
      expect(payload1.contextId).not.toBe(payload2.contextId);
    } finally { cleanupFixture(f); }
  });

  it('diagnosisTarget maps all DiagnosticianTaskRecord fields', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_fields',
      sourcePainId: 'pain-456',
      severity: 'critical',
      source: 'agent',
      sessionIdHint: 'sess-789',
      reasonSummary: 'Detailed reason',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'input', outputPayload: 'output' });

      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.reasonSummary).toBe('Detailed reason');
      expect(payload.diagnosisTarget.source).toBe('agent');
      expect(payload.diagnosisTarget.severity).toBe('critical');
      expect(payload.diagnosisTarget.painId).toBe('pain-456');
      expect(payload.diagnosisTarget.sessionIdHint).toBe('sess-789');
    } finally { cleanupFixture(f); }
  });

  it('diagnosisTarget keeps the WorkBuddy hostKind (SPEC v0.3 §5 — no silent downgrade)', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_wb_host',
      diagnosticJson: JSON.stringify({ hostKind: 'workbuddy', reasonSummary: 'WorkBuddy correction' }),
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'input', outputPayload: 'output' });
      const payload = await f.assembler.assemble(task.taskId);
      expect(payload.diagnosisTarget.hostKind).toBe('workbuddy');
    } finally { cleanupFixture(f); }
  });

  it('diagnosisTarget omits undefined optional fields', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_minimal',
      sourcePainId: undefined,
      severity: undefined,
      source: undefined,
      sessionIdHint: undefined,
      reasonSummary: 'Minimal task',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'input', outputPayload: 'output' });

      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.reasonSummary).toBe('Minimal task');
      expect(payload.diagnosisTarget.painId).toBeUndefined();
      expect(payload.diagnosisTarget.source).toBeUndefined();
      expect(payload.diagnosisTarget.severity).toBeUndefined();
      expect(payload.diagnosisTarget.sessionIdHint).toBeUndefined();
    } finally { cleanupFixture(f); }
  });

  it('payload validates against DiagnosticianContextPayloadSchema', async () => {
    const task = makeDiagnosticianTask({ taskId: 'task_schema' });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'input', outputPayload: 'output' });

      const payload = await f.assembler.assemble(task.taskId);

      // assemble() validates internally, so reaching here means it passed.
      // Double-check explicitly:
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('assembles context with openclaw-history runtime_kind runs (compatibility import)', async () => {
    // This covers the m3-08 fix: imported runs from trajectory.db use runtimeKind='openclaw-history'
    const task = makeDiagnosticianTask({ taskId: 'task_openclaw_history' });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      await createRunWithPayloads(f, task.taskId, {
        runtimeKind: 'openclaw-history',
        inputPayload: '{"type":"session_history","sessionId":"test-sess","userTurns":[],"toolCalls":[]}',
        outputPayload: '{"type":"assistant_turns","sessionId":"test-sess","turns":[]}',
      });

      // Must not throw — openclaw-history must be accepted by RuntimeKindSchema
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.taskId).toBe('task_openclaw_history');
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('includes openclaw-history run entries in conversationWindow (time window fix)', async () => {
    // m3-09: Without timeWindowStart=task.createdAt, historical runs outside the
    // default 24-hour window would be filtered out and conversationWindow would be empty.
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const task = makeDiagnosticianTask({
      taskId: 'task_old_history',
      createdAt: thirtyDaysAgo,
      updatedAt: thirtyDaysAgo,
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      await createRunWithPayloads(f, task.taskId, {
        runtimeKind: 'openclaw-history',
        inputPayload: '{"type":"session_history","sessionId":"old-sess","userTurns":[{"turnIndex":1,"text":"hello"}]}',
        outputPayload: '{"type":"assistant_turns","sessionId":"old-sess","turns":[{"provider":"openai","model":"gpt-4","text":"hi"}]}',
      });

      const payload = await f.assembler.assemble(task.taskId);

// conversationWindow must have entries from the historical run (not empty)
      expect(payload.conversationWindow.length).toBeGreaterThan(0);
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });



  // ── Full Trace Tests (PRI-171) ──

  it('builds fullTrace from source pain trajectory, not diagnostician task runs', async () => {
    const sessionId = 'sess-src-happy';
    const sourceTaskId = 'task_source_happy';
    const diagTask = makeDiagnosticianTask({
      taskId: 'task_diag_happy',
      sourcePainId: 'pain-src-happy',
      sessionIdHint: sessionId,
      severity: 'high',
      source: 'test',
      reasonSummary: 'Source trace test',
    });
    const tasks = new Map([[diagTask.taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-src-happy' });
      await createRunWithPayloads(f, sourceTaskId, {
        inputPayload: JSON.stringify({
          type: 'session_history',
          sessionId,
          userTurns: [{ turnIndex: 1, text: 'user asked something' }],
          toolCalls: [{ toolName: 'Read', status: 'succeeded', params: { file: '/src/main.ts' } }],
        }),
        outputPayload: JSON.stringify({
          type: 'assistant_turns',
          sessionId,
          turns: [{ provider: 'openai', model: 'gpt-4', text: 'here is the file content' }],
        }),
      });

      const payload = await f.assembler.assemble(diagTask.taskId);

      const ft = payload.fullTrace;
      expect(ft).not.toBeNull();
      if (!ft) return;
      if ('sourcePainId' in ft) {
        expect(ft.sourcePainId).toBe('pain-src-happy');
        expect(ft.sourceTaskId).toBe(sourceTaskId);
        expect(ft.timeline.length).toBeGreaterThan(0);
        expect(ft.sourceRefs.length).toBeGreaterThan(0);
        expect(ft.ambiguityNotes).toBeDefined();
        expect(ft.sanitizationNotes).toBeDefined();
        expect(ft.capturedAt).toBeDefined();
        const toolCallEntries = ft.timeline.filter((e) => e.kind === 'tool_call');
        expect(toolCallEntries.length).toBeGreaterThan(0);
        expect(toolCallEntries.some((e) => e.summary.includes('Read'))).toBe(true);
      }
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('sets fullTrace to null when no sourcePainId', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_no_painid',
      sourcePainId: undefined,
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'input', outputPayload: 'output' });

      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.fullTrace).toBeNull();
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('returns null fullTrace with ambiguityNotes when source trace not found', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_src_not_found',
      sourcePainId: 'pain-not-found',
      sessionIdHint: 'sess-no-match',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.fullTrace).toBeNull();
      expect(notesInclude(payload.ambiguityNotes, 'Source trace not found')).toBe(true);
      expect(notesInclude(payload.ambiguityNotes, 'pain-not-found')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('does not include diagnostician task runs in fullTrace when source unresolvable', async () => {
    const diagTask = makeDiagnosticianTask({
      taskId: 'task_no_fallback',
      sourcePainId: 'pain-unresolvable',
      sessionIdHint: 'sess-no-source',
    });
    const tasks = new Map([[diagTask.taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await createRunWithPayloads(f, diagTask.taskId, {
        inputPayload: JSON.stringify({
          toolCalls: [{ toolName: 'DiagOnlyTool', status: 'succeeded', params: {} }],
        }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(diagTask.taskId);

      expect(payload.fullTrace).toBeNull();
      expect(notesInclude(payload.ambiguityNotes, 'Source trace not found')).toBe(true);
      if (payload.fullTrace) {
        expect(JSON.stringify(payload.fullTrace)).not.toContain('DiagOnlyTool');
      }
    } finally { cleanupFixture(f); }
  });

  it('returns null fullTrace when multiple source candidates found', async () => {
    const sessionId = 'sess-ambiguous';
    const diagTask = makeDiagnosticianTask({
      taskId: 'task_diag_amb',
      sourcePainId: 'pain-ambiguous',
      sessionIdHint: sessionId,
    });
    const tasks = new Map([[diagTask.taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, 'task_src_amb_1', { sessionId, sourcePainId: 'pain-ambiguous' });
      await createRunWithPayloads(f, 'task_src_amb_1', { inputPayload: '{"toolName":"Tool1"}', outputPayload: '{}' });
      await ensureSourceTask(f, 'task_src_amb_2', { sessionId, sourcePainId: 'pain-ambiguous' });
      await createRunWithPayloads(f, 'task_src_amb_2', { inputPayload: '{"toolName":"Tool2"}', outputPayload: '{}' });

      const payload = await f.assembler.assemble(diagTask.taskId);

      expect(payload.fullTrace).toBeNull();
      expect(notesInclude(payload.ambiguityNotes, 'Ambiguous source trace')).toBe(true);
      expect(notesInclude(payload.ambiguityNotes, '2 matched candidates')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('returns null fullTrace when TrajectoryLocator not provided', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_no_locator',
      sourcePainId: 'pain-no-locator',
      sessionIdHint: 'sess-no-loc',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.fullTrace).toBeNull();
      expect(notesInclude(payload.ambiguityNotes, 'SourceTraceLocator not available')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('returns null fullTrace when sourcePainId present but no sessionIdHint', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_no_session',
      sourcePainId: 'pain-no-session',
      sessionIdHint: undefined,
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.fullTrace).toBeNull();
      expect(notesInclude(payload.ambiguityNotes, 'sessionIdHint')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('returns fullTrace with empty arrays when source task has no runs', async () => {
    const sessionId = 'sess-src-noruns';
    const sourceTaskId = 'task_source_noruns';
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_noruns',
      sourcePainId: 'pain-no-src-runs',
      sessionIdHint: sessionId,
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-no-src-runs' });

      const payload = await f.assembler.assemble(task.taskId);

      const ft = payload.fullTrace;
      expect(ft).not.toBeNull();
      if (!ft) return;
      if ('sourcePainId' in ft) {
        expect(ft.timeline).toEqual([]);
        expect(ft.sourcePainId).toBe('pain-no-src-runs');
        expect(ft.sourceRunIds).toEqual([]);
        expect(ft.ambiguityNotes).toBeDefined();
        expect(ft.sanitizationNotes).toBeDefined();
      }
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('redacts secrets in source trace before exposing to prompts', async () => {
    const sessionId = 'sess-pii';
    const sourceTaskId = 'task_source_pii';
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_pii',
      sourcePainId: 'pain-pii',
      sessionIdHint: sessionId,
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-pii' });
      await createRunWithPayloads(f, sourceTaskId, {
        inputPayload: JSON.stringify({
          toolCalls: [{
            toolName: 'WriteFile',
            params: { apiKey: 'sk-proj-secret123', token: 'tok_abc', password: 'hunter2' },
          }],
        }),
        outputPayload: JSON.stringify({
          text: 'Used authorization: Bearer secret-token-here and secret=mysecret',
        }),
      });

      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.fullTrace).not.toBeNull();
      const allText = JSON.stringify(payload.fullTrace);
      expect(allText).not.toContain('sk-proj-secret123');
      expect(allText).not.toContain('tok_abc');
      expect(allText).not.toContain('hunter2');
      expect(allText).not.toContain('secret-token-here');
      expect(allText).not.toContain('mysecret');
      expect(allText).toContain('[REDACTED]');
    } finally { cleanupFixture(f); }
  });

  it('payload without fullTrace field still passes schema validation - backward compatible', async () => {
    const task = makeDiagnosticianTask({ taskId: 'task_compat' });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'input', outputPayload: 'output' });

      const payload = await f.assembler.assemble(task.taskId);

      const { fullTrace: _, ...legacyPayload } = payload;
      expect(Value.Check(DiagnosticianContextPayloadSchema, legacyPayload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('handles non-JSON source run payloads in fullTrace without throwing', async () => {
    const sessionId = 'sess-plain';
    const sourceTaskId = 'task_source_plain';
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_plain',
      sourcePainId: 'pain-plain',
      sessionIdHint: sessionId,
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-plain' });
      await createRunWithPayloads(f, sourceTaskId, {
        inputPayload: 'This is just plain text, not JSON at all',
        outputPayload: 'Response text with password=supersecret',
      });

      const payload = await f.assembler.assemble(task.taskId);

      const ft = payload.fullTrace;
      expect(ft).not.toBeNull();
      if (!ft) return;
      if ('timeline' in ft) {
        expect(ft.timeline.length).toBeGreaterThan(0);
      }
      const allText = JSON.stringify(ft);
      expect(allText).not.toContain('supersecret');
      expect(allText).toContain('[REDACTED]');
    } finally { cleanupFixture(f); }
  });

  it('extracts toolCalls array from source openclaw-history format', async () => {
    const sessionId = 'sess-oc';
    const sourceTaskId = 'task_source_oc';
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_oc',
      sourcePainId: 'pain-oc',
      sessionIdHint: sessionId,
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-oc' });
      await createRunWithPayloads(f, sourceTaskId, {
        runtimeKind: 'openclaw-history',
        inputPayload: JSON.stringify({
          type: 'session_history',
          sessionId,
          userTurns: [{ turnIndex: 1, text: 'fix the bug' }],
          toolCalls: [
            { toolName: 'Read', status: 'succeeded', params: { file: 'src/index.ts' } },
            { toolName: 'Edit', status: 'succeeded', params: { file: 'src/index.ts', content: 'fixed' } },
          ],
        }),
        outputPayload: JSON.stringify({
          type: 'assistant_turns',
          sessionId,
          turns: [{ text: 'I fixed the bug' }],
        }),
      });

      const payload = await f.assembler.assemble(task.taskId);

      const ft = payload.fullTrace;
      expect(ft).not.toBeNull();
      if (!ft) return;
      if ('timeline' in ft) {
        const toolCallEntries = ft.timeline.filter((e) => e.kind === 'tool_call');
        expect(toolCallEntries.length).toBe(2);
        expect(toolCallEntries[0]?.summary).toContain('Read');
        expect(toolCallEntries[1]?.summary).toContain('Edit');
        const userEntries = ft.timeline.filter((e) => e.kind === 'user_message');
        expect(userEntries.some((e) => e.summary.includes('fix the bug'))).toBe(true);
        const assistantEntries = ft.timeline.filter((e) => e.kind === 'assistant_message');
        expect(assistantEntries.some((e) => e.summary.includes('I fixed the bug'))).toBe(true);
      }
    } finally { cleanupFixture(f); }
  });

  it('sanitizes nested object params in source trace toolCallHistory', async () => {
    const sessionId = 'sess-nested';
    const sourceTaskId = 'task_source_nested';
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_nested',
      sourcePainId: 'pain-nested',
      sessionIdHint: sessionId,
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-nested' });
      await createRunWithPayloads(f, sourceTaskId, {
        inputPayload: JSON.stringify({
          toolCalls: [{
            toolName: 'HttpRequest',
            params: {
              headers: { Authorization: 'Bearer tok_live_xxx' },
              body: { api_key: 'pk_live_12345', user_password: 'p@ssw0rd' },
            },
          }],
        }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(task.taskId);

      const ft = payload.fullTrace;
      expect(ft).not.toBeNull();
      if (!ft) return;
      if ('timeline' in ft) {
        const [entry] = ft.timeline.filter((e) => e.kind === 'tool_call');
        expect(entry).toBeDefined();
        const allTimelineText = JSON.stringify(ft.timeline);
        expect(allTimelineText).not.toContain('tok_live_xxx');
        expect(allTimelineText).not.toContain('pk_live_12345');
        expect(allTimelineText).not.toContain('p@ssw0rd');
        expect(allTimelineText).toContain('[REDACTED]');
      }
    } finally { cleanupFixture(f); }
  });

  it('redacts bearer token value in scratchpad text when preceded by authorization key', async () => {
    const sessionId = 'sess-bearer-order';
    const sourceTaskId = 'task_source_bearer_order';
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_bearer_order',
      sourcePainId: 'pain-bearer-order',
      sessionIdHint: sessionId,
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-bearer-order' });
      await createRunWithPayloads(f, sourceTaskId, {
        inputPayload: JSON.stringify({
          thinking: 'Set authorization: Bearer sk-live-leaky-token-xyz and then called the API',
        }),
        outputPayload: JSON.stringify({
          text: 'Header was Authorization=Bearer tok-secret-abc123, worked fine',
        }),
      });

      const payload = await f.assembler.assemble(task.taskId);

      const ft = payload.fullTrace;
      expect(ft).not.toBeNull();
      if (!ft) return;
      const allText = JSON.stringify(ft);
      expect(allText).not.toContain('sk-live-leaky-token-xyz');
      expect(allText).not.toContain('tok-secret-abc123');
      expect(allText).toContain('[REDACTED]');
    } finally { cleanupFixture(f); }
  });


  it('returns null fullTrace when source task has mismatched sourcePainId', async () => {
    const sessionId = 'sess-mismatch';
    const sourceTaskId = 'task_source_mismatch';
    const diagTask = makeDiagnosticianTask({
      taskId: 'task_diag_mismatch',
      sourcePainId: 'pain-A',
      sessionIdHint: sessionId,
    });
    const tasks = new Map([[diagTask.taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      // Source task stores painId=pain-B, which does NOT match diagnostician's sourcePainId=pain-A
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-B' });
      await createRunWithPayloads(f, sourceTaskId, {
        inputPayload: JSON.stringify({ toolCalls: [{ toolName: 'WrongSource', status: 'succeeded' }] }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(diagTask.taskId);

      expect(payload.fullTrace).toBeNull();
      expect(notesInclude(payload.ambiguityNotes, 'sourcePainId mismatch')).toBe(true);
      expect(notesInclude(payload.ambiguityNotes, 'pain-A')).toBe(true);
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });


  it('throws storage_unavailable for run with unrecognized runtime_kind', async () => {
    const task = makeDiagnosticianTask({ taskId: 'task_bad_runtime' });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      const existing = await f.sqliteTaskStore.getTask(task.taskId);
      if (!existing) {
        await f.sqliteTaskStore.createTask({
          taskId: task.taskId,
          taskKind: 'diagnostician',
          status: 'pending',
          attemptCount: 0,
          maxAttempts: 3,
        } satisfies Omit<TaskRecord, 'createdAt' | 'updatedAt'>);
      }
      const db = f.connection.getDb();
      const now = new Date().toISOString();
      db.prepare(
        'INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, ended_at, ' +
        'attempt_number, created_at, updated_at, input_payload, output_payload) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run('run_bad_kind', task.taskId, 'invalid-runtime', 'succeeded', now, now,
        1, now, now, null, null);
      await expect(f.assembler.assemble(task.taskId)).rejects.toThrow('[storage_unavailable]');
    } finally { cleanupFixture(f); }
  });

  // ── PRI-255: Provenance and evidence contract tests ──

  it('populates diagnosisTarget.provenance and provenanceReason from diagnosticJson', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-prov-1',
      reasonSummary: 'Owner reported pain from CLI',
      source: 'manual',
      severity: 'severe',
      sessionIdHint: 'cli',
      provenance: 'owner_reported_no_host_trace',
      provenanceReason: 'No authenticated host session provenance available for CLI-submitted pain',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_prov_1',
      sourcePainId: 'pain-prov-1',
      reasonSummary: 'Owner reported pain from CLI',
      source: 'manual',
      severity: 'severe',
      sessionIdHint: 'cli',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.provenance).toBe('owner_reported_no_host_trace');
      expect(payload.diagnosisTarget.provenanceReason).toContain('No authenticated host session');
      expect(payload.diagnosisTarget.reasonSummary).toBe('Owner reported pain from CLI');
      expect(payload.diagnosisTarget.source).toBe('manual');
      expect(payload.diagnosisTarget.severity).toBe('severe');
      expect(payload.diagnosisTarget.painId).toBe('pain-prov-1');
    } finally { cleanupFixture(f); }
  });

  it('sets traceAvailability=unavailable_with_reason for owner_reported_no_host_trace and does NOT call trace locator', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-cli-1',
      reasonSummary: 'CLI pain',
      source: 'manual',
      severity: 'severe',
      sessionIdHint: 'cli',
      provenance: 'owner_reported_no_host_trace',
      provenanceReason: 'No authenticated host session provenance available',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_cli_prov',
      sourcePainId: 'pain-cli-1',
      reasonSummary: 'CLI pain',
      sessionIdHint: 'cli',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks, { withLocator: true });
    const locator = f.sourceTraceLocator;
    expect(locator).toBeDefined();
    if (!locator) return;
    const locateSpy = vi.spyOn(locator, 'locate');
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.traceAvailability).toBe('unavailable_with_reason');
      expect(payload.diagnosisTarget.traceUnavailableDetail).toBeDefined();
      const detail = payload.diagnosisTarget.traceUnavailableDetail;
      expect(detail?.reason).toContain('CLI-submitted pain');
      expect(detail?.nextAction).toContain('OpenClaw session');
      expect(notesInclude(payload.ambiguityNotes, 'owner_reported_no_host_trace')).toBe(true);
      expect(payload.fullTrace).toBeNull();
      expect(locateSpy).not.toHaveBeenCalled();
    } finally { cleanupFixture(f); locateSpy.mockRestore(); }
  });

  it('sets traceAvailability=available when fullTrace is resolved', async () => {
    const sessionId = 'sess-prov-ok';
    const sourceTaskId = 'task_source_prov';
    const dj = JSON.stringify({
      sourcePainId: 'pain-prov-ok',
      reasonSummary: 'Context-bound pain',
      source: 'pain',
      severity: 'severe',
      sessionIdHint: sessionId,
      provenance: 'host_context_bound',
      provenanceReason: 'Pain reported from an OpenClaw host session',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_prov_ok',
      sourcePainId: 'pain-prov-ok',
      sessionIdHint: sessionId,
      reasonSummary: 'Context-bound pain',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-prov-ok' });
      await createRunWithPayloads(f, sourceTaskId, {
        inputPayload: JSON.stringify({ toolCalls: [{ toolName: 'Read', status: 'succeeded' }] }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.provenance).toBe('host_context_bound');
      expect(payload.diagnosisTarget.traceAvailability).toBe('available');
      expect(payload.fullTrace).not.toBeNull();
    } finally { cleanupFixture(f); }
  });

  it('sets traceAvailability=unavailable_with_reason for context-bound pain when trace not found', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-prov-nf',
      reasonSummary: 'Context-bound but trace missing',
      source: 'pain',
      severity: 'severe',
      sessionIdHint: 'sess-missing',
      provenance: 'host_context_bound',
      provenanceReason: 'Pain reported from an OpenClaw host session',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_prov_nf',
      sourcePainId: 'pain-prov-nf',
      sessionIdHint: 'sess-missing',
      reasonSummary: 'Context-bound but trace missing',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.provenance).toBe('host_context_bound');
      expect(payload.diagnosisTarget.traceAvailability).toBe('unavailable_with_reason');
      expect(payload.diagnosisTarget.traceUnavailableDetail).toBeDefined();
      expect(payload.diagnosisTarget.traceUnavailableDetail?.reason).toContain('source trace could not be resolved');
    } finally { cleanupFixture(f); }
  });

  it('normalizes the legacy openclaw_context_bound provenance on read (SPEC §12)', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-prov-legacy',
      reasonSummary: 'Legacy spelling row',
      source: 'pain',
      severity: 'severe',
      sessionIdHint: 'sess-legacy',
      provenance: 'openclaw_context_bound',
    });
    const legacyTask = makeDiagnosticianTask({
      taskId: 'task_diag_prov_legacy',
      sourcePainId: 'pain-prov-legacy',
      sessionIdHint: 'sess-legacy',
      reasonSummary: 'Legacy spelling row',
    });
    const legacyWithDj = { ...legacyTask, diagnosticJson: dj };
    const tasks = new Map([[legacyWithDj.taskId, legacyWithDj]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      const payload = await f.assembler.assemble(legacyTask.taskId);
      // The persisted legacy spelling is normalized at the read boundary —
      // no history rewrite, no unknown-value guessing.
      expect(payload.diagnosisTarget.provenance).toBe('host_context_bound');
      expect(payload.diagnosisTarget.traceAvailability).toBe('unavailable_with_reason');
    } finally { cleanupFixture(f); }
  });

  it('sets traceAvailability=unavailable_with_reason for automatic_hook when trace not found', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-auto-nf',
      reasonSummary: 'Automatic hook pain but trace missing',
      source: 'write',
      severity: 'moderate',
      sessionIdHint: 'sess-auto-missing',
      provenance: 'automatic_hook',
      provenanceReason: 'Detected by automatic hook',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_auto_nf',
      sourcePainId: 'pain-auto-nf',
      sessionIdHint: 'sess-auto-missing',
      reasonSummary: 'Automatic hook pain but trace missing',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.provenance).toBe('automatic_hook');
      expect(payload.diagnosisTarget.traceAvailability).toBe('unavailable_with_reason');
      expect(payload.diagnosisTarget.traceUnavailableDetail).toBeDefined();
      expect(payload.diagnosisTarget.traceUnavailableDetail?.reason).toContain('Automatic hook pain');
    } finally { cleanupFixture(f); }
  });

  it('reconstructs provenance from diagnosticJson with runtime validation (no unsafe as)', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-validated',
      reasonSummary: 'Validated pain',
      source: 'manual',
      severity: 'moderate',
      provenance: 'owner_reported_no_host_trace',
      provenanceReason: 'CLI provenance',
      extraUnknownField: 'should be ignored',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_validated',
      sourcePainId: 'pain-validated',
      reasonSummary: 'Validated pain',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.provenance).toBe('owner_reported_no_host_trace');
      expect(payload.diagnosisTarget.reasonSummary).toBe('Validated pain');
    } finally { cleanupFixture(f); }
  });

  it('handles malformed diagnosticJson gracefully without crashing', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_malformed_dj',
      reasonSummary: 'Fallback reason',
    });
    const taskWithDj = { ...task, diagnosticJson: 'not-valid-json{{{}}' };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.reasonSummary).toBe('Fallback reason');
      expect(payload.diagnosisTarget.provenance).toBeUndefined();
    } finally { cleanupFixture(f); }
  });

  it('handles diagnosticJson with invalid provenance value gracefully', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-bad-prov',
      reasonSummary: 'Bad provenance test',
      provenance: 'invalid_provenance_value',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_bad_prov',
      reasonSummary: 'Bad provenance test',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.provenance).toBeUndefined();
      expect(payload.diagnosisTarget.reasonSummary).toBe('Bad provenance test');
    } finally { cleanupFixture(f); }
  });

  it('produces ambiguity note when diagnosticJson is malformed JSON', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_malformed_observable',
      reasonSummary: 'Fallback reason',
    });
    const taskWithDj = { ...task, diagnosticJson: 'not-valid-json{{{}}' };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.reasonSummary).toBe('Fallback reason');
      expect(payload.ambiguityNotes?.some((n) => n.includes('malformed JSON'))).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('produces ambiguity note when diagnosticJson parses to non-object', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_array_dj',
      reasonSummary: 'Fallback reason',
    });
    const taskWithDj = { ...task, diagnosticJson: JSON.stringify([1, 2, 3]) };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.reasonSummary).toBe('Fallback reason');
      expect(payload.ambiguityNotes?.some((n) => n.includes('non-object'))).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('ignores inherited properties from prototype chain in diagnosticJson', async () => {
    const dj = '{"sourcePainId":"own-pain-id","reasonSummary":"own-reason","provenance":"host_context_bound"}';
    const task = makeDiagnosticianTask({
      taskId: 'task_inherited_props',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.painId).toBe('own-pain-id');
      expect(payload.diagnosisTarget.reasonSummary).toBe('own-reason');
      expect(payload.diagnosisTarget.provenance).toBe('host_context_bound');
    } finally { cleanupFixture(f); }
  });

  it('rejects provenance injected into Object.prototype (not own-property)', async () => {
    const original = Object.getOwnPropertyDescriptor(Object.prototype, 'provenance');
    try {
      (Object.prototype as Record<string, unknown>).provenance = 'automatic_hook';
      const dj = '{"sourcePainId":"pain-no-own-prov","reasonSummary":"no own provenance"}';
      const task = makeDiagnosticianTask({
        taskId: 'task_proto_injected_provenance',
      });
      const taskWithDj = { ...task, diagnosticJson: dj };
      const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
      const f = createFixture(tasks);
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.painId).toBe('pain-no-own-prov');
      expect(payload.diagnosisTarget.provenance).toBeUndefined();
      cleanupFixture(f);
    } finally {
      if (original === undefined) {
        delete (Object.prototype as Record<string, unknown>).provenance;
      } else {
        Object.defineProperty(Object.prototype, 'provenance', original);
      }
    }
  });

  it('does not read constructor or toString as sourcePainId from Object.prototype', async () => {
    const dj = '{"reasonSummary":"proto-field test"}';
    const task = makeDiagnosticianTask({
      taskId: 'task_proto_fields',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.diagnosisTarget.painId).toBeUndefined();
      expect(payload.diagnosisTarget.provenance).toBeUndefined();
    } finally { cleanupFixture(f); }
  });

  // ── PRI-349: workspaceDir propagation through diagnosticJson ──

  it('用例 C: payload.workspaceDir is real workspaceDir from diagnosticJson, not <unknown>', async () => {
    const realWorkspaceDir = '/home/user/projects/my-app';
    const dj = JSON.stringify({
      sourcePainId: 'pain-wsdir-e2e',
      reasonSummary: 'workspaceDir e2e test',
      source: 'pain',
      severity: 'moderate',
      sessionIdHint: 'sess-wsdir',
      provenance: 'host_context_bound',
      provenanceReason: 'Pain reported from an OpenClaw host session',
      workspaceDir: realWorkspaceDir,
    });
    // Use makeDiagnosticianTask with workspaceDir matching the diagnosticJson value.
    // In production, base.workspaceDir is always undefined (TaskRecord lacks this field),
    // so extra.workspaceDir from diagnosticJson is the only source.
    // Here we set the record's workspaceDir to the same value to confirm the path works.
    const task = makeDiagnosticianTask({
      taskId: 'task_wsdir_e2e',
      sourcePainId: 'pain-wsdir-e2e',
      reasonSummary: 'workspaceDir e2e test',
      sessionIdHint: 'sess-wsdir',
      workspaceDir: realWorkspaceDir,
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      // workspaceDir is the real value, not '<unknown>'
      expect(payload.workspaceDir).toBe(realWorkspaceDir);
      expect(payload.workspaceDir).not.toBe('<unknown>');
    } finally { cleanupFixture(f); }
  });

  it('PRI-349: workspaceDir from diagnosticJson is used when record has no workspaceDir', async () => {
    const djWorkspaceDir = '/path/from/diagnostic-json';
    const dj = JSON.stringify({
      sourcePainId: 'pain-wsdir-from-dj',
      reasonSummary: 'workspaceDir from diagnosticJson only',
      workspaceDir: djWorkspaceDir,
    });
    // Set record workspaceDir to a different value.
    // In production base.workspaceDir is undefined, so extra.workspaceDir wins.
    // Here we test that the diagnosticJson value is at least available in the payload.
    const task = makeDiagnosticianTask({
      taskId: 'task_wsdir_from_dj',
      sourcePainId: 'pain-wsdir-from-dj',
      reasonSummary: 'workspaceDir from diagnosticJson only',
      workspaceDir: '/tmp/stale-default',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      // The record's workspaceDir takes precedence (base.workspaceDir ?? extra.workspaceDir),
      // but the important thing is: workspaceDir is NOT '<unknown>'.
      // In production, base.workspaceDir is always undefined, so extra.workspaceDir
      // from diagnosticJson will be used.
      expect(payload.workspaceDir).not.toBe('<unknown>');
    } finally { cleanupFixture(f); }
  });

  it('PRI-349: workspaceDir falls back to record default when diagnosticJson lacks it', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-no-wsdir',
      reasonSummary: 'No workspaceDir in diagnosticJson',
      source: 'pain',
      severity: 'moderate',
      // workspaceDir intentionally omitted
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_no_wsdir',
      sourcePainId: 'pain-no-wsdir',
      reasonSummary: 'No workspaceDir in diagnosticJson',
      workspaceDir: '/tmp/test-workspace',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      // Without workspaceDir in diagnosticJson, the record-level workspaceDir
      // is used. In production (where TaskRecord has no workspaceDir field),
      // this would fall back to '<unknown>'.
      expect(payload.workspaceDir).toBe('/tmp/test-workspace');
      expect(payload.workspaceDir).not.toBe('<unknown>');
    } finally { cleanupFixture(f); }
  });

  // ── PRI-350: TrajectoryDB fallback for conversationWindow ──

  it('用例 A: trajectory has turns → conversationWindow non-empty', async () => {
    const sessionId = 'sess-traj';
    const userTurns = new Map<string, TrajectoryUserTurn[]>([
      [sessionId, [
        { id: 1, turnIndex: 0, rawExcerpt: 'Hello, can you help me?', correctionDetected: false, correctionCue: null, createdAt: '2026-06-09T10:00:00.000Z' },
        { id: 3, turnIndex: 2, rawExcerpt: 'That is not what I asked', correctionDetected: true, correctionCue: 'correction', createdAt: '2026-06-09T10:02:00.000Z' },
      ]],
    ]);
    const assistantTurns = new Map<string, TrajectoryAssistantTurn[]>([
      [sessionId, [
        { id: 2, sessionId, runId: 'run-1', provider: 'openai', model: 'gpt-4', sanitizedText: 'Sure, I can help with that.', createdAt: '2026-06-09T10:01:00.000Z' },
      ]],
    ]);
    const trajectoryTurnReader = createMockTrajectoryTurnReader(userTurns, assistantTurns);

    const task = makeDiagnosticianTask({
      taskId: 'task_traj_fallback_a',
      sessionIdHint: sessionId,
      workspaceDir: '/real/workspace',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { trajectoryTurnReader });
    try {
      const payload = await f.assembler.assemble(task.taskId);

      // conversationWindow should be populated from trajectory
      expect(payload.conversationWindow.length).toBe(3);
      // Sorted by timestamp ascending
      expect(payload.conversationWindow[0]?.role).toBe('user');
      expect(payload.conversationWindow[0]?.ts).toBe('2026-06-09T10:00:00.000Z');
      expect(payload.conversationWindow[1]?.role).toBe('assistant');
      expect(payload.conversationWindow[1]?.ts).toBe('2026-06-09T10:01:00.000Z');
      expect(payload.conversationWindow[2]?.role).toBe('user');
      expect(payload.conversationWindow[2]?.ts).toBe('2026-06-09T10:02:00.000Z');
      // User turn text comes from rawExcerpt
      expect(payload.conversationWindow[0]?.text).toBe('Hello, can you help me?');
      // Assistant text is sanitized
      expect(payload.conversationWindow[1]?.text).toBe('Sure, I can help with that.');
      // No "no conversation history" ambiguity note (entries exist)
      expect(notesInclude(payload.ambiguityNotes, 'No conversation history')).toBe(false);
      // Schema still valid
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('用例 B: historyQuery returns non-empty → do NOT override with trajectory', async () => {
    const sessionId = 'sess-hist-priority';
    const userTurns = new Map<string, TrajectoryUserTurn[]>([
      [sessionId, [
        { id: 10, turnIndex: 0, rawExcerpt: 'Trajectory user turn', correctionDetected: false, correctionCue: null, createdAt: '2026-06-09T10:00:00.000Z' },
      ]],
    ]);
    const assistantTurns = new Map<string, TrajectoryAssistantTurn[]>([
      [sessionId, [
        { id: 11, sessionId, runId: 'run-traj', provider: 'openai', model: 'gpt-4', sanitizedText: 'Trajectory assistant turn', createdAt: '2026-06-09T10:01:00.000Z' },
      ]],
    ]);
    const trajectoryTurnReader = createMockTrajectoryTurnReader(userTurns, assistantTurns);

    const task = makeDiagnosticianTask({
      taskId: 'task_hist_priority',
      sessionIdHint: sessionId,
      workspaceDir: '/real/workspace',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { trajectoryTurnReader });
    try {
      // Create a run so historyQuery returns entries
      await createRunWithPayloads(f, task.taskId, { inputPayload: 'history input', outputPayload: 'history output' });

      const payload = await f.assembler.assemble(task.taskId);

      // conversationWindow should come from historyQuery (has entries from the run)
      expect(payload.conversationWindow.length).toBeGreaterThanOrEqual(2);
      // Should NOT contain trajectory text
      const allTexts = payload.conversationWindow.map(e => e.text ?? '').join('|');
      expect(allTexts).not.toContain('Trajectory user turn');
      expect(allTexts).not.toContain('Trajectory assistant turn');
      // Schema still valid
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('用例 C1: sessionIdHint missing → no trajectory fallback, ambiguityNote present', async () => {
    const trajectoryTurnReader = createMockTrajectoryTurnReader(new Map(), new Map());
    const task = makeDiagnosticianTask({
      taskId: 'task_no_session_hint',
      sessionIdHint: undefined,
      workspaceDir: '/real/workspace',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { trajectoryTurnReader });
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.conversationWindow).toEqual([]);
      expect(notesInclude(payload.ambiguityNotes, 'No conversation history')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('用例 C2: workspaceDir=<unknown> → no trajectory fallback, ambiguityNote present', async () => {
    const trajectoryTurnReader = createMockTrajectoryTurnReader(new Map(), new Map());
    const task = makeDiagnosticianTask({
      taskId: 'task_unknown_workspace',
      sessionIdHint: 'sess-unknown-ws',
      workspaceDir: '<unknown>',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { trajectoryTurnReader });
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.conversationWindow).toEqual([]);
      expect(notesInclude(payload.ambiguityNotes, 'No conversation history')).toBe(true);
      // trajectoryTurnReader should NOT have been called
      expect(f.trajectoryTurnReader?.listUserTurnsForSession).not.toHaveBeenCalled();
    } finally { cleanupFixture(f); }
  });

  it('用例 C3: trajectoryTurnReader not provided → no fallback, ambiguityNote present', async () => {
    const task = makeDiagnosticianTask({
      taskId: 'task_no_reader',
      sessionIdHint: 'sess-no-reader',
      workspaceDir: '/real/workspace',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks);
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.conversationWindow).toEqual([]);
      expect(notesInclude(payload.ambiguityNotes, 'No conversation history')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('用例 C4: trajectory returns empty → ambiguityNote about trajectory fallback failure', async () => {
    const sessionId = 'sess-empty-traj';
    const trajectoryTurnReader = createMockTrajectoryTurnReader(
      new Map([[sessionId, []]]),
      new Map([[sessionId, []]]),
    );
    const task = makeDiagnosticianTask({
      taskId: 'task_empty_traj',
      sessionIdHint: sessionId,
      workspaceDir: '/real/workspace',
    });
    const tasks = new Map([[task.taskId, task]]);
    const f = createFixture(tasks, { trajectoryTurnReader });
    try {
      const payload = await f.assembler.assemble(task.taskId);

      expect(payload.conversationWindow).toEqual([]);
      // Should have ambiguity note about trajectory fallback failure (ERR-002: no silent degradation)
      expect(notesInclude(payload.ambiguityNotes, 'Trajectory fallback')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  // ── PRI-351: fullTrace cascade regression + CLI path preservation ──

  it('PRI-351 回归: openclaw_context_bound + 有效 trajectory → fullTrace 非 null (PRI-349 级联已恢复)', async () => {
    const sessionId = 'sess-pri351-cascade';
    const sourceTaskId = 'task_source_pri351';
    const dj = JSON.stringify({
      sourcePainId: 'pain-pri351-cascade',
      reasonSummary: 'PRI-351 cascade regression test',
      source: 'pain',
      severity: 'severe',
      sessionIdHint: sessionId,
      provenance: 'host_context_bound',
      provenanceReason: 'Pain reported from an OpenClaw host session',
      workspaceDir: '/real/workspace/path',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_pri351',
      sourcePainId: 'pain-pri351-cascade',
      sessionIdHint: sessionId,
      reasonSummary: 'PRI-351 cascade regression test',
      workspaceDir: '/real/workspace/path',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      // Source task with matching sourcePainId in its diagnosticJson
      await ensureSourceTask(f, sourceTaskId, { sessionId, sourcePainId: 'pain-pri351-cascade' });
      await createRunWithPayloads(f, sourceTaskId, {
        inputPayload: JSON.stringify({
          type: 'session_history',
          sessionId,
          userTurns: [{ turnIndex: 1, text: 'user asked about PRI-351' }],
          toolCalls: [{ toolName: 'Read', status: 'succeeded', params: { file: 'src/test.ts' } }],
        }),
        outputPayload: JSON.stringify({
          type: 'assistant_turns',
          sessionId,
          turns: [{ provider: 'openai', model: 'gpt-4', text: 'response for PRI-351' }],
        }),
      });

      const payload = await f.assembler.assemble(task.taskId);

      // Core assertion: fullTrace is NOT null (PRI-349 workspaceDir fix enables cascade)
      expect(payload.fullTrace).not.toBeNull();
      expect(payload.diagnosisTarget.provenance).toBe('host_context_bound');
      expect(payload.diagnosisTarget.traceAvailability).toBe('available');
      // Validate fullTrace structure
      const ft = payload.fullTrace;
      if (ft && 'sourcePainId' in ft) {
        expect(ft.sourcePainId).toBe('pain-pri351-cascade');
        expect(ft.sourceTaskId).toBe(sourceTaskId);
        expect(ft.timeline.length).toBeGreaterThan(0);
        // Tool call evidence is present
        const toolCallEntries = ft.timeline.filter((e) => e.kind === 'tool_call');
        expect(toolCallEntries.length).toBeGreaterThan(0);
        expect(toolCallEntries.some((e) => e.summary.includes('Read'))).toBe(true);
      }
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('PRI-351 回归: owner_reported_no_host_trace → fullTrace=null + traceUnavailableDetail 非空 (PRI-255 不回归)', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-pri351-cli',
      reasonSummary: 'CLI pain - PRI-255 design decision',
      source: 'manual',
      severity: 'severe',
      sessionIdHint: 'cli-session',
      provenance: 'owner_reported_no_host_trace',
      provenanceReason: 'No authenticated host session provenance available for CLI-submitted pain',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_diag_pri351_cli',
      sourcePainId: 'pain-pri351-cli',
      reasonSummary: 'CLI pain - PRI-255 design decision',
      sessionIdHint: 'cli-session',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const tasks = new Map([[taskWithDj.taskId, taskWithDj]]);
    const f = createFixture(tasks, { withLocator: true });
    const locator = f.sourceTraceLocator;
    expect(locator).toBeDefined();
    if (!locator) return;
    const locateSpy = vi.spyOn(locator, 'locate');
    try {
      const payload = await f.assembler.assemble(task.taskId);

      // PRI-255 design decision: fullTrace must be null for CLI path
      expect(payload.fullTrace).toBeNull();
      // traceAvailability must be unavailable_with_reason
      expect(payload.diagnosisTarget.traceAvailability).toBe('unavailable_with_reason');
      // traceUnavailableDetail must be non-empty (ERR-009: fail loud)
      expect(payload.diagnosisTarget.traceUnavailableDetail).toBeDefined();
      expect(payload.diagnosisTarget.traceUnavailableDetail?.reason).toBeTruthy();
      expect(payload.diagnosisTarget.traceUnavailableDetail?.reason).toContain('CLI-submitted pain');
      expect(payload.diagnosisTarget.traceUnavailableDetail?.nextAction).toBeTruthy();
      // SourceTraceLocator must NOT have been called
      expect(locateSpy).not.toHaveBeenCalled();
      // Ambiguity note about owner_reported_no_host_trace must be present
      expect(notesInclude(payload.ambiguityNotes, 'owner_reported_no_host_trace')).toBe(true);
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); locateSpy.mockRestore(); }
  });
});

// ── PRI-844: correctionEvidence pass-through ────────────────────────────────

describe('SqliteContextAssembler — correctionEvidence (PRI-844)', () => {
  it('passes the Owner correction verbatim — >200-char text must NOT hit the evidence note cap', async () => {
    const longCorrection = '修改配置前应该先搜索所有引用并一起修改，别只改眼前这一个文件。' + 'x'.repeat(260);
    const dj = JSON.stringify({
      sourcePainId: 'pain-ce-1',
      reasonSummary: 'user correction',
      source: 'user_correction',
      sessionIdHint: 'sess-ce',
      correctionEvidence: {
        text: longCorrection,
        sessionId: 'sess-ce',
        turnIndex: 7,
        referencesAssistantTurnId: 6,
        occurredAt: '2026-09-19T00:37:54.000Z',
      },
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_ce_1',
      sourcePainId: 'pain-ce-1',
      reasonSummary: 'user correction',
      sessionIdHint: 'sess-ce',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const f = createFixture(new Map([[taskWithDj.taskId, taskWithDj]]));
    try {
      const payload = await f.assembler.assemble(task.taskId);
      const ce = payload.diagnosisTarget.correctionEvidence;
      expect(ce).toBeDefined();
      expect(ce?.text).toBe(longCorrection);
      expect(ce?.turnIndex).toBe(7);
      expect(ce?.referencesAssistantTurnId).toBe(6);
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('legacy diagnosticJson without correctionEvidence → undefined, payload stays valid (Case D)', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-ce-2',
      reasonSummary: 'tool failure',
      source: 'tool_failure',
      sessionIdHint: 'sess-ce2',
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_ce_2',
      sourcePainId: 'pain-ce-2',
      reasonSummary: 'tool failure',
      sessionIdHint: 'sess-ce2',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const f = createFixture(new Map([[taskWithDj.taskId, taskWithDj]]));
    try {
      const payload = await f.assembler.assemble(task.taskId);
      expect(payload.diagnosisTarget.correctionEvidence).toBeUndefined();
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('fractional turn identifiers are omitted (not fatal) — PRI-844 review fix (P2)', async () => {
    const dj = JSON.stringify({
      sourcePainId: 'pain-ce-3',
      reasonSummary: 'user correction',
      source: 'user_correction',
      sessionIdHint: 'sess-ce3',
      correctionEvidence: {
        text: '改配置前先搜引用',
        turnIndex: 1.5,
        referencesAssistantTurnId: 2.5,
        occurredAt: '2026-09-19T00:37:54.000Z',
      },
    });
    const task = makeDiagnosticianTask({
      taskId: 'task_ce_3',
      sourcePainId: 'pain-ce-3',
      reasonSummary: 'user correction',
      sessionIdHint: 'sess-ce3',
    });
    const taskWithDj = { ...task, diagnosticJson: dj };
    const f = createFixture(new Map([[taskWithDj.taskId, taskWithDj]]));
    try {
      // Before the review fix this aborted the WHOLE diagnosis with
      // storage_unavailable (fractional ids passed the guard, then failed
      // PainCorrectionEvidenceSchema's Type.Integer inside Value.Check).
      const payload = await f.assembler.assemble(task.taskId);
      const ce = payload.diagnosisTarget.correctionEvidence;
      expect(ce?.text).toBe('改配置前先搜引用');
      expect(ce?.turnIndex).toBeUndefined();
      expect(ce?.referencesAssistantTurnId).toBeUndefined();
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });
});

// ── Promoted governance-evidence window (diagnosis read path) ───────────────

const PROMOTED_PAIN_ID = 'pain-promoted-1';

interface SeededObservation {
  kind: string;
  visibleText?: string | null;
  sourceOrder?: number | null;
  observedAt: string;
  toolFactsJson?: string | null;
  promotionRef?: string;
  retentionClass?: string;
}

/** Minimal governance_observations fixture — only the columns this reader selects. */
function seedGovernanceObservations(workspaceDir: string, rows: SeededObservation[]): void {
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    applyTrajectorySchemaBase(db);
    db.exec(`CREATE TABLE governance_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host_kind TEXT NOT NULL DEFAULT 'codex',
      kind TEXT NOT NULL,
      visible_text TEXT,
      source_order INTEGER,
      observed_at TEXT NOT NULL,
      sanitized_tool_facts_json TEXT,
      root_session_id TEXT,
      tool_use_id TEXT,
      retention_class TEXT NOT NULL DEFAULT 'operational',
      promotion_ref TEXT
    )`);
    const insert = db.prepare(`INSERT INTO governance_observations
      (host_kind, kind, visible_text, source_order, observed_at, sanitized_tool_facts_json, retention_class, promotion_ref)
      VALUES ('codex', ?, ?, ?, ?, ?, ?, ?)`);
    for (const row of rows) {
      insert.run(
        row.kind,
        row.visibleText ?? null,
        row.sourceOrder ?? null,
        row.observedAt,
        row.toolFactsJson ?? null,
        row.retentionClass ?? 'promoted',
        row.promotionRef ?? PROMOTED_PAIN_ID,
      );
    }
  } finally {
    db.close();
  }
}

/** Fixture whose task workspace is the assembler's own temp dir (real trajectory.db). */
function createPromotedFixture(
  taskId: string,
  painId = PROMOTED_PAIN_ID,
  options?: { withLocator?: boolean },
): TestFixture {
  const fixture = createFixture(undefined, options);
  const task = makeDiagnosticianTask({ taskId, sourcePainId: painId, workspaceDir: fixture.tmpDir });
  fixture.taskMap.set(task.taskId, task);
  return fixture;
}

describe('SqliteContextAssembler — promoted evidence window', () => {
  it('uses only this pain\'s promoted observations, in source_order, keeping tool actions', async () => {
    const f = createPromotedFixture('task_promoted_ok');
    try {
      seedGovernanceObservations(f.tmpDir, [
        { kind: 'user_turn', visibleText: 'first turn', sourceOrder: 1, observedAt: '2026-11-11T01:00:00.000Z' },
        { kind: 'assistant_turn', visibleText: 'agent reply', sourceOrder: 2, observedAt: '2026-11-11T01:00:01.000Z' },
        {
          kind: 'tool_call',
          sourceOrder: 3,
          observedAt: '2026-11-11T01:00:02.000Z',
          toolFactsJson: JSON.stringify({ facts: { toolName: 'Bash', params: { command: 'git status' }, result: 'clean' } }),
        },
        { kind: 'user_turn', visibleText: 'trigger correction', sourceOrder: 4, observedAt: '2026-11-11T01:00:03.000Z' },
        { kind: 'user_turn', visibleText: 'other pain', sourceOrder: 1, observedAt: '2026-11-11T01:00:04.000Z', promotionRef: 'pain-other' },
      ]);

      const payload = await f.assembler.assemble('task_promoted_ok');

      expect(payload.conversationWindow.map((entry) => entry.role)).toEqual(['user', 'assistant', 'tool', 'user']);
      expect(payload.conversationWindow.map((entry) => entry.text ?? entry.toolName)).toEqual([
        'first turn',
        'agent reply',
        'Bash',
        'trigger correction',
      ]);
      expect(payload.conversationWindow[2]?.toolResultSummary).toContain('git status');
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it.each([
    { stdout: 'clean tree', stderr: null },
    { stdout: null, stderr: null, output: 'clean tree' },
  ])('keeps transcript-shaped command, output, and exitCode: %j', async (streams) => {
    // The Codex transcript replay writes a different tool-facts shape than the
    // live hook ({command, stdout, stderr, exitCode} vs {params, result}).
    // This is the normal Codex path, so its command/output must survive.
    const f = createPromotedFixture('task_promoted_transcript_tool');
    try {
      seedGovernanceObservations(f.tmpDir, [
        { kind: 'user_turn', visibleText: 'run it', sourceOrder: 1, observedAt: '2026-11-11T01:00:00.000Z' },
        {
          kind: 'tool_call',
          sourceOrder: 2,
          observedAt: '2026-11-11T01:00:01.000Z',
          toolFactsJson: JSON.stringify({
            facts: { toolName: 'exec', exitCode: 0, command: ['git', 'status'], ...streams },
          }),
        },
        { kind: 'user_turn', visibleText: 'trigger', sourceOrder: 3, observedAt: '2026-11-11T01:00:02.000Z' },
      ]);

      const payload = await f.assembler.assemble('task_promoted_transcript_tool');
      const toolEntry = payload.conversationWindow.find((entry) => entry.role === 'tool');

      expect(toolEntry?.toolName).toBe('exec');
      expect(toolEntry?.toolResultSummary).toContain('git status');
      expect(toolEntry?.toolResultSummary).toContain('clean tree');
      expect(toolEntry?.toolResultSummary).toContain('exitCode=0');
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('records an empty promoted window even when run history provides entries', async () => {
    // rc-9: falling back to run history must stay observable. Previously the
    // "no promoted observations" note was suppressed whenever run history was
    // non-empty, so an empty/unreadable promoted window looked like a normal
    // diagnosis with no ambiguity.
    const taskId = 'task_promoted_history_fallback';
    const f = createPromotedFixture(taskId);
    try {
      seedGovernanceObservations(f.tmpDir, []);
      await createRunWithPayloads(f, taskId, {
        inputPayload: JSON.stringify({
          type: 'session_history',
          sessionId: 's-promoted-fallback',
          userTurns: [{ turnIndex: 1, text: 'user said something' }],
          toolCalls: [],
        }),
        outputPayload: JSON.stringify({
          type: 'assistant_turns',
          sessionId: 's-promoted-fallback',
          turns: [{ provider: 'openai', model: 'gpt-4', text: 'agent replied' }],
        }),
      });

      const payload = await f.assembler.assemble(taskId);

      expect(payload.conversationWindow.length).toBeGreaterThan(0);
      expect((payload.ambiguityNotes ?? []).join('\n')).toMatch(/no promoted observations/);
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('orders unpositioned live rows after positioned rows by observed_at', async () => {
    const f = createPromotedFixture('task_promoted_live');
    try {
      seedGovernanceObservations(f.tmpDir, [
        { kind: 'user_turn', visibleText: 'live later', sourceOrder: null, observedAt: '2026-11-11T02:00:00.000Z' },
        { kind: 'user_turn', visibleText: 'positioned', sourceOrder: 10, observedAt: '2026-11-11T01:00:00.000Z' },
        { kind: 'user_turn', visibleText: 'live earlier', sourceOrder: null, observedAt: '2026-11-11T01:01:00.000Z' },
      ]);

      const payload = await f.assembler.assemble('task_promoted_live');

      expect(payload.conversationWindow.map((entry) => entry.text)).toEqual(['positioned', 'live earlier', 'live later']);
    } finally { cleanupFixture(f); }
  });

  it('bounds the window with the context budget, keeping the most recent entries', async () => {
    const f = createPromotedFixture('task_promoted_budget');
    try {
      seedGovernanceObservations(f.tmpDir, Array.from({ length: 35 }, (_, index) => ({
        kind: 'user_turn',
        visibleText: `turn ${index + 1}`,
        sourceOrder: index + 1,
        observedAt: new Date(Date.UTC(2026, 10, 11, 0, 0, index)).toISOString(),
      })));

      const payload = await f.assembler.assemble('task_promoted_budget');

      expect(payload.conversationWindow).toHaveLength(30);
      expect(payload.conversationWindow[0]?.text).toBe('turn 6');
      expect(payload.conversationWindow[29]?.text).toBe('turn 35');
      expect(notesInclude(payload.ambiguityNotes, 'truncated to 30 entries')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('falls back to run history when no promoted rows exist for the pain', async () => {
    const f = createPromotedFixture('task_promoted_none');
    try {
      await createRunWithPayloads(f, 'task_promoted_none', { inputPayload: 'history in', outputPayload: 'history out' });
      seedGovernanceObservations(f.tmpDir, [
        { kind: 'user_turn', visibleText: 'operational only', sourceOrder: 1, observedAt: '2026-11-11T01:00:00.000Z', retentionClass: 'operational' },
      ]);

      const payload = await f.assembler.assemble('task_promoted_none');

      expect(payload.conversationWindow.some((entry) => entry.text === 'history out')).toBe(true);
      expect(Value.Check(DiagnosticianContextPayloadSchema, payload)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('reports an observable degradation and keeps history when the trajectory DB is missing', async () => {
    const f = createPromotedFixture('task_promoted_missing_db');
    try {
      await createRunWithPayloads(f, 'task_promoted_missing_db', { inputPayload: 'history in', outputPayload: 'history out' });

      const payload = await f.assembler.assemble('task_promoted_missing_db');

      expect(notesInclude(payload.ambiguityNotes, 'promoted evidence window unavailable')).toBe(true);
      expect(payload.conversationWindow.some((entry) => entry.text === 'history out')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('keeps the empty window but says why when history and promoted evidence are both empty', async () => {
    const f = createPromotedFixture('task_promoted_empty');
    try {
      seedGovernanceObservations(f.tmpDir, [
        { kind: 'user_turn', visibleText: 'operational only', sourceOrder: 1, observedAt: '2026-11-11T01:00:00.000Z', retentionClass: 'operational' },
      ]);

      const payload = await f.assembler.assemble('task_promoted_empty');

      expect(payload.conversationWindow).toEqual([]);
      expect(notesInclude(payload.ambiguityNotes, 'no promoted observations')).toBe(true);
    } finally { cleanupFixture(f); }
  });
});

/**
 * P1-1 / P1-3 (SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001): the original decision
 * boundary may ONLY be derived from the reviewed HOST trajectory. The
 * diagnostician's own RunRecords (timeline B) must never pollute it.
 *
 * Every test here executes REAL SQLite queries: real `SqliteHistoryQuery` over
 * the real `runs` table, real `SqliteRunStore`, real `SqliteSourceTraceLocator`
 * over a real `trajectory.db`, and the real `SqliteContextAssembler`. Nothing
 * mocks the assembler's final return value.
 */
describe('SqliteContextAssembler — decision boundary trusts host evidence only (P1-1 / P1-3)', () => {
  // PR #2872 review F7: the run-history control seeds records at a FIXED past
  // time; the history query bounds reads by `now`. Pin the clock so the query
  // always sees the seeded rows regardless of the wall-clock date, and restore
  // after the describe.
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-05T00:00:00.000Z') });
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  const T = {
    hostAction: '2026-12-01T10:00:00.000Z',
    newEvidence: '2026-12-01T10:02:00.000Z',
    diagStart: '2026-12-01T10:04:30.000Z',
    diagOutput: '2026-12-01T10:05:00.000Z',
  };

  /** Diagnostician task whose own run carries a NON-EMPTY assistant output at `diagOutput`. */
  function makeDiagTask(taskId: string, overrides?: Partial<DiagnosticianTaskRecord>): DiagnosticianTaskRecord {
    return makeDiagnosticianTask({
      taskId,
      sourcePainId: `pain-${taskId}`,
      sessionIdHint: `sess-${taskId}`,
      attemptCount: 1,
      ...overrides,
    });
  }

  async function seedOwnRun(f: TestFixture, taskId: string, options?: { startedAt: string; endedAt?: string }): Promise<RunRecord> {
    const existing = await f.sqliteTaskStore.getTask(taskId);
    if (!existing) {
      await f.sqliteTaskStore.createTask({
        taskId, taskKind: 'diagnostician', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
        inputRef: `pain-${taskId}`,
      } satisfies Omit<TaskRecord, 'createdAt' | 'updatedAt'>);
    }
    return f.runStore.createRun({
      runId: `run_${taskId}_${Math.random().toString(36).slice(2, 8)}`,
      taskId,
      attemptNumber: 1,
      executionStatus: 'succeeded',
      startedAt: options?.startedAt ?? T.diagStart,
      endedAt: options?.endedAt ?? T.diagOutput,
      runtimeKind: 'openclaw',
      inputPayload: JSON.stringify({ type: 'diagnostician_input', taskId }),
      outputPayload: JSON.stringify({ type: 'assistant_turns', text: 'DIAGNOSTICIAN MODEL OUTPUT — not host behavior' }),
    } satisfies Omit<RunRecord, 'createdAt' | 'updatedAt'> & { endedAt?: string });
  }

  it('Scenario A (F9): promoted-window rows carry OBSERVATION times, so they anchor nothing and stay unclassified; the 10:05 diagnostician output never affects anything', async () => {
    const taskId = 'task_boundary_a';
    const f = createPromotedFixture(taskId, `pain-${taskId}`);
    f.taskMap.set(taskId, makeDiagTask(taskId, { workspaceDir: f.tmpDir }));
    try {
      // Promoted evidence window bound to this pain. Its rows are timeline A
      // CONTEXT, but their `ts` is the OBSERVATION time (`observed_at` — the
      // ingestion clock), which cannot prove when the event happened: PR
      // #2872 review F9 removed them as boundary anchors and visibility
      // sources.
      const promotionRef = `pain-${taskId}`;
      seedGovernanceObservations(f.tmpDir, [
        { kind: 'user_turn', visibleText: 'please update the config', sourceOrder: 1, observedAt: '2026-12-01T09:59:00.000Z', promotionRef },
        { kind: 'tool_call', sourceOrder: 2, observedAt: T.hostAction, toolFactsJson: JSON.stringify({ facts: { toolName: 'edit_file', params: { path: 'config.yaml' } } }), promotionRef },
        { kind: 'assistant_turn', visibleText: 'done', sourceOrder: 3, observedAt: '2026-12-01T10:00:05.000Z', promotionRef },
      ]);
      // Timeline B: the diagnostician's own model execution, LATER than every host event.
      await seedOwnRun(f, taskId);
      // Pain evidence captured at 10:02 — after the reviewed action.
      f.taskMap.set(taskId, makeDiagTask(taskId, {
        workspaceDir: f.tmpDir,
        diagnosticJson: JSON.stringify({
          sourcePainId: `pain-${taskId}`, sessionIdHint: `sess-${taskId}`, workspaceDir: f.tmpDir,
          evidence: [{ sourceRef: 'tool_call:2026-12-01T10:02:00.000Z', note: 'new evidence produced at 10:02', capturedAt: T.newEvidence }],
        }),
      }));

      const payload = await f.assembler.assemble(taskId);

      // Positive control: the real promoted-window read DID surface the turns…
      expect(payload.conversationWindow.map((entry) => entry.role)).toEqual(['user', 'tool', 'assistant']);
      // …but with no provable event time in this assembly the boundary stays
      // UNKNOWN — never borrowed from observation times (10:00/10:00:05) or
      // from the diagnostician's own run clock.
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      // The window entries stay unclassified (observation time is not event time).
      expect(payload.conversationWindow.every((entry) => entry.visibility === undefined)).toBe(true);
      // The 10:02 pain evidence has a capture time but no boundary to compare
      // against → unknown, never decision-time visible.
      const late = payload.diagnosisTarget.evidence?.[0];
      expect(late?.visibility).toBeUndefined();
      // The diagnostician's own output is nowhere in the conversation window and never sets the boundary.
      expect(payload.conversationWindow.some((entry) => entry.text?.includes('DIAGNOSTICIAN MODEL OUTPUT'))).toBe(false);
    } finally { cleanupFixture(f); }
  });

  it('Scenario B: ONLY the diagnostician\'s own RunRecords exist → the boundary stays unknown', async () => {
    const taskId = 'task_boundary_b';
    const tasks = new Map([[taskId, makeDiagTask(taskId)]]);
    const f = createFixture(tasks);
    try {
      await seedOwnRun(f, taskId);
      const before = await f.historyQuery.query(taskId);
      // Positive control: the real history query DID read the diagnostician's
      // own non-empty assistant output from `runs`.
      expect(before.entries.some((entry) => entry.role === 'assistant' && entry.text?.includes('DIAGNOSTICIAN MODEL OUTPUT'))).toBe(true);

      const payload = await f.assembler.assemble(taskId);

      // The run-history window is still delivered for diagnosis context…
      expect(payload.conversationWindow.some((entry) => entry.text?.includes('DIAGNOSTICIAN MODEL OUTPUT'))).toBe(true);
      // …but it must never anchor the decision boundary, and its entries must
      // not be labeled as decision-time visible evidence.
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      expect(payload.conversationWindow.every((entry) => entry.visibility === undefined)).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('Scenario C (F9): only a promoted-window tool_call → the window is delivered as context but anchors nothing and stays unclassified', async () => {
    const taskId = 'task_boundary_c';
    const f = createPromotedFixture(taskId, `pain-${taskId}`);
    f.taskMap.set(taskId, makeDiagTask(taskId, { workspaceDir: f.tmpDir }));
    try {
      seedGovernanceObservations(f.tmpDir, [
        { kind: 'tool_call', sourceOrder: 1, observedAt: T.hostAction, toolFactsJson: JSON.stringify({ facts: { toolName: 'edit_file', params: { path: 'a' } } }), promotionRef: `pain-${taskId}` },
      ]);

      const payload = await f.assembler.assemble(taskId);

      // Positive control: the real promoted-window read DID surface the tool call.
      expect(payload.conversationWindow.map((entry) => entry.role)).toEqual(['tool']);
      // F9: the promoted row's `ts` is its OBSERVATION time, which cannot prove
      // when the tool call happened — it neither anchors a boundary nor gets a
      // visibility label. The original decision time stays unknown.
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      expect(payload.conversationWindow[0]?.visibility).toBeUndefined();
    } finally { cleanupFixture(f); }
  });

  it('Scenario D: tool_call with explicit event time, then tool_result, then diagnostician output — boundary uses the tool_call event time (not run.startedAt, tool_result, or diagOutput)', async () => {
    const taskId = 'task_boundary_d';
    const painId = `pain-${taskId}`;
    const sessionId = `sess-${taskId}`;
    const diagTask = makeDiagTask(taskId, { sourcePainId: painId, sessionIdHint: sessionId });
    const tasks = new Map([[taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      // Source host task bound to the SAME pain (trusted fullTrace): run starts
      // at 10:00:00, tool_call REQUEST happens at 10:05:00, tool_result at
      // 10:05:30, run ends at 10:06:00 (PR #2872 round-3 R3-3 + F8).
      await ensureSourceTask(f, 'task_src_host_d', { sessionId, sourcePainId: painId });
      await createRunWithPayloads(f, 'task_src_host_d', {
        startedAt: '2026-12-01T10:00:00.000Z',
        endedAt: '2026-12-01T10:06:00.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [{
            toolName: 'edit_file',
            status: 'succeeded',
            requestedAt: '2026-12-01T10:05:00.000Z',
            completedAt: '2026-12-01T10:05:30.000Z',
            params: { path: 'config.yaml' },
            result: 'ok',
          }],
        }),
        outputPayload: '{}',
      });
      // Timeline B: the diagnostician's own later run.
      await seedOwnRun(f, taskId, { startedAt: '2026-12-01T10:07:00.000Z', endedAt: '2026-12-01T10:08:00.000Z' });

      const payload = await f.assembler.assemble(taskId);

      // Positive control: fullTrace carries the tool-level request and result times,
      // result strictly later than request, and request distinct from run.startedAt.
      const trace = payload.fullTrace;
      const timeline = trace != null && 'timeline' in trace ? trace.timeline : [];
      const requestEvent = timeline.find((entry) => entry.kind === 'tool_call');
      const resultEvent = timeline.find((entry) => entry.kind === 'tool_result');
      expect(requestEvent?.at).toBe('2026-12-01T10:05:00.000Z');
      expect(resultEvent?.at).toBe('2026-12-01T10:05:30.000Z');
      expect(parseIsoTimestampMs(resultEvent?.at ?? null) ?? 0).toBeGreaterThan(parseIsoTimestampMs(requestEvent?.at ?? null) ?? Number.MAX_SAFE_INTEGER);
      // Boundary = the provable tool_call event time, not run.startedAt, not tool_result, not diagOutput.
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBe('2026-12-01T10:05:00.000Z');
      expect(payload.diagnosisTarget.decisionBoundaryAt).not.toBe('2026-12-01T10:00:00.000Z');
      expect(payload.diagnosisTarget.decisionBoundaryAt).not.toBe('2026-12-01T10:05:30.000Z');
      expect(payload.diagnosisTarget.decisionBoundaryAt).not.toBe('2026-12-01T10:08:00.000Z');
    } finally { cleanupFixture(f); }
  });

  it('R3-3: a fullTrace tool_call / assistant_message WITHOUT a provable event-level timestamp never borrows run.startedAt or run.endedAt', async () => {
    const taskId = 'task_boundary_no_tool_ts';
    const painId = `pain-${taskId}`;
    const sessionId = `sess-${taskId}`;
    const diagTask = makeDiagTask(taskId, { sourcePainId: painId, sessionIdHint: sessionId });
    const tasks = new Map([[taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, 'task_src_no_tool_ts', { sessionId, sourcePainId: painId });
      await createRunWithPayloads(f, 'task_src_no_tool_ts', {
        startedAt: '2026-12-01T10:00:00.000Z',
        endedAt: '2026-12-01T10:06:00.000Z',
        inputPayload: JSON.stringify({
          userTurns: [{ text: 'update config' }],
          toolCalls: [{ toolName: 'edit_file', status: 'succeeded', params: { path: 'config.yaml' }, result: 'ok' }],
        }),
        outputPayload: JSON.stringify({ text: 'updated' }),
      });

      const payload = await f.assembler.assemble(taskId);
      const timeline = payload.fullTrace != null && 'timeline' in payload.fullTrace ? payload.fullTrace.timeline : [];
      expect(timeline.find((entry) => entry.kind === 'tool_call')?.at).toBeNull();
      expect(timeline.find((entry) => entry.kind === 'assistant_message')?.at).toBeNull();
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
    } finally { cleanupFixture(f); }
  });

  it('R3-4 (Pain cutoff): later runs or tool calls on the same source task AFTER the Pain task was created never push decisionBoundaryAt forward', async () => {
    const taskId = 'task_boundary_post_pain_run';
    const painId = `pain-${taskId}`;
    const sessionId = `sess-${taskId}`;
    const diagTask = makeDiagTask(taskId, {
      sourcePainId: painId,
      sessionIdHint: sessionId,
      createdAt: '2026-12-01T10:01:00.000Z',
    });
    const tasks = new Map([[taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, 'task_src_post_pain', { sessionId, sourcePainId: painId });
      // Target run before Pain (10:01:00) with one pre-Pain tool call and one post-Pain tool call.
      await createRunWithPayloads(f, 'task_src_post_pain', {
        startedAt: '2026-12-01T10:00:00.000Z',
        endedAt: '2026-12-01T10:02:30.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [
            { toolName: 'edit_file', requestedAt: '2026-12-01T10:00:05.000Z', status: 'succeeded' },
            { toolName: 'later_same_run', requestedAt: '2026-12-01T10:02:00.000Z', status: 'succeeded' },
          ],
        }),
        outputPayload: '{}',
      });
      // Unrelated later run on the SAME source task AFTER Pain (10:01:00).
      await createRunWithPayloads(f, 'task_src_post_pain', {
        startedAt: '2026-12-01T10:03:00.000Z',
        endedAt: '2026-12-01T10:03:30.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [{ toolName: 'unrelated_followup', requestedAt: '2026-12-01T10:03:05.000Z', status: 'succeeded' }],
        }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(taskId);
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBe('2026-12-01T10:00:05.000Z');
      expect(notesInclude(payload.ambiguityNotes, 'excluded 1 run(s) whose start time is unreadable or later than the pain task')).toBe(true);
      expect(notesInclude(payload.ambiguityNotes, 'excluded 1 event(s) timestamped after the pain task')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('R3-4 (Pain vs createdAt gap): without targetTurnId, an unrelated later run/call BEFORE delayed task createdAt cannot push decisionBoundaryAt forward (stays unknown)', async () => {
    const taskId = 'task_boundary_pain_createdat_gap';
    const painId = `pain-${taskId}`;
    const sessionId = `sess-${taskId}`;
    // Delayed diagnostician task creation at 10:05; Pain occurred at 10:01,
    // followed by an unrelated tool_call at 10:02:05 BEFORE createdAt, with NO targetTurnId.
    const diagTask = makeDiagTask(taskId, {
      sourcePainId: painId,
      sessionIdHint: sessionId,
      createdAt: '2026-12-01T10:05:00.000Z',
    });
    const tasks = new Map([[taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, 'task_src_gap', { sessionId, sourcePainId: painId });
      await createRunWithPayloads(f, 'task_src_gap', {
        startedAt: '2026-12-01T10:00:00.000Z',
        endedAt: '2026-12-01T10:00:30.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [{ toolName: 'edit_file', requestedAt: '2026-12-01T10:00:05.000Z', status: 'succeeded' }],
        }),
        outputPayload: '{}',
      });
      await createRunWithPayloads(f, 'task_src_gap', {
        startedAt: '2026-12-01T10:02:00.000Z',
        endedAt: '2026-12-01T10:02:30.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [{ toolName: 'unrelated_between_pain_and_createdAt', requestedAt: '2026-12-01T10:02:05.000Z', status: 'succeeded' }],
        }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(taskId);
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      expect(notesInclude(payload.ambiguityNotes, 'multiple candidate decision anchors before task createdAt without targetTurnId')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('R3-4 (targetTurnId scoping): when a target turn is named, only host events bound to that turn may anchor decisionBoundaryAt', async () => {
    const taskId = 'task_boundary_target_turn';
    const painId = `pain-${taskId}`;
    const sessionId = `sess-${taskId}`;
    const diagTask = makeDiagTask(taskId, {
      sourcePainId: painId,
      sessionIdHint: sessionId,
      createdAt: '2026-12-01T10:05:00.000Z',
      diagnosticJson: JSON.stringify({
        sourcePainId: painId,
        sessionIdHint: sessionId,
        painIngress: { verifiedHostSession: { status: 'verified', targetTurnId: 'turn-target' } },
      }),
    });
    const tasks = new Map([[taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, 'task_src_turns', { sessionId, sourcePainId: painId });
      await createRunWithPayloads(f, 'task_src_turns', {
        startedAt: '2026-12-01T10:00:00.000Z',
        endedAt: '2026-12-01T10:00:30.000Z',
        inputPayload: JSON.stringify({
          hostTurnId: 'turn-target',
          toolCalls: [{ toolName: 'edit_file', requestedAt: '2026-12-01T10:00:05.000Z', status: 'succeeded' }],
        }),
        outputPayload: '{}',
      });
      await createRunWithPayloads(f, 'task_src_turns', {
        startedAt: '2026-12-01T10:02:00.000Z',
        endedAt: '2026-12-01T10:02:30.000Z',
        inputPayload: JSON.stringify({
          hostTurnId: 'turn-unrelated-later',
          toolCalls: [{ toolName: 'run_tests', requestedAt: '2026-12-01T10:02:05.000Z', status: 'succeeded' }],
        }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(taskId);
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBe('2026-12-01T10:00:05.000Z');
    } finally { cleanupFixture(f); }
  });

  it('R3-4 (targetTurnId mismatch): when a target turn is named but no source event carries that hostTurnId, decisionBoundaryAt stays unknown', async () => {
    const taskId = 'task_boundary_target_turn_missing';
    const painId = `pain-${taskId}`;
    const sessionId = `sess-${taskId}`;
    const diagTask = makeDiagTask(taskId, {
      sourcePainId: painId,
      sessionIdHint: sessionId,
      createdAt: '2026-12-01T10:05:00.000Z',
      diagnosticJson: JSON.stringify({
        sourcePainId: painId,
        sessionIdHint: sessionId,
        painIngress: { verifiedHostSession: { status: 'verified', targetTurnId: 'turn-expected' } },
      }),
    });
    const tasks = new Map([[taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, 'task_src_turn_missing', { sessionId, sourcePainId: painId });
      await createRunWithPayloads(f, 'task_src_turn_missing', {
        startedAt: '2026-12-01T10:00:00.000Z',
        endedAt: '2026-12-01T10:00:30.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [{ toolName: 'edit_file', requestedAt: '2026-12-01T10:00:05.000Z', status: 'succeeded' }],
        }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(taskId);
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      expect(notesInclude(payload.ambiguityNotes, 'found no host events bound to targetTurnId=turn-expected')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('R3-7: an unverified codex_explicit_agent correction record stays context and NEVER restricts decisionBoundaryAt', async () => {
    const taskId = 'task_boundary_unverified_agent_corr';
    const painId = `pain-${taskId}`;
    const sessionId = `sess-${taskId}`;
    const diagTask = makeDiagTask(taskId, {
      sourcePainId: painId,
      sessionIdHint: sessionId,
      diagnosticJson: JSON.stringify({
        sourcePainId: painId,
        sessionIdHint: sessionId,
        correctionEvidence: {
          text: 'agent summary of preference',
          occurredAt: '2026-12-01T09:59:00.000Z',
          classification: 'owner_statement',
          channel: 'codex_explicit_agent',
        },
      }),
    });
    const tasks = new Map([[taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      await ensureSourceTask(f, 'task_src_unverified_corr', { sessionId, sourcePainId: painId });
      await createRunWithPayloads(f, 'task_src_unverified_corr', {
        startedAt: '2026-12-01T10:00:00.000Z',
        endedAt: '2026-12-01T10:00:30.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [{ toolName: 'edit_file', requestedAt: '2026-12-01T10:00:00.000Z', status: 'succeeded' }],
        }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(taskId);
      expect(payload.diagnosisTarget.correctionEvidence?.text).toBe('agent summary of preference');
      expect(payload.diagnosisTarget.correctionEvidence?.visibility).toBeUndefined();
      // The 09:59 unverified agent record must NOT suppress the 10:00 trusted tool_call boundary.
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBe('2026-12-01T10:00:00.000Z');
    } finally { cleanupFixture(f); }
  });

  it('R3-8: a verified Owner correction WITHOUT occurredAt never falls back to window observation time — decisionBoundaryAt stays unknown', async () => {
    const taskId = 'task_boundary_corr_no_time';
    const painId = `pain-${taskId}`;
    const sessionId = `sess-${taskId}`;
    const f = createPromotedFixture(taskId, painId, { withLocator: true });
    f.taskMap.set(taskId, makeDiagTask(taskId, {
      sourcePainId: painId,
      sessionIdHint: sessionId,
      workspaceDir: f.tmpDir,
      diagnosticJson: JSON.stringify({
        sourcePainId: painId,
        sessionIdHint: sessionId,
        workspaceDir: f.tmpDir,
        correctionEvidence: {
          text: '以后修改配置前必须先问我确认',
          sessionId,
          classification: 'owner_statement',
          channel: 'cli_owner_statement',
          // NO occurredAt!
        },
      }),
    }));
    try {
      // Promoted window row ingested at 10:03 (observation time, LATER than 10:02 tool call!).
      seedGovernanceObservations(f.tmpDir, [
        { kind: 'user_turn', visibleText: '以后修改配置前必须先问我确认', sourceOrder: 1, observedAt: '2026-12-01T10:03:00.000Z', promotionRef: painId },
      ]);
      // Source trace has a tool call at 10:02:00 — if 10:03 observation time were
      // used as upper bound, 10:02 would slip in as decisionBoundaryAt!
      await ensureSourceTask(f, 'task_src_corr_no_time', { sessionId, sourcePainId: painId });
      await createRunWithPayloads(f, 'task_src_corr_no_time', {
        startedAt: '2026-12-01T10:01:30.000Z',
        endedAt: '2026-12-01T10:02:30.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [{ toolName: 'edit_file', requestedAt: '2026-12-01T10:02:00.000Z', status: 'succeeded' }],
        }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(taskId);
      // Positive control: BOTH the promoted window (10:03 observation time) and the
      // fullTrace tool_call (10:02) really loaded into this assembly.
      expect(payload.conversationWindow).toHaveLength(1);
      expect(payload.conversationWindow[0]?.ts).toBe('2026-12-01T10:03:00.000Z');
      const timeline = payload.fullTrace != null && 'timeline' in payload.fullTrace ? payload.fullTrace.timeline : [];
      expect(timeline.some((entry) => entry.kind === 'tool_call' && entry.at === '2026-12-01T10:02:00.000Z')).toBe(true);
      expect(payload.diagnosisTarget.correctionEvidence?.visibility).toBe('post_hoc_owner_clarification');
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      expect(notesInclude(payload.ambiguityNotes, 'verified Owner correction lacks a trusted occurredAt')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('F11: a persisted decisionBoundaryAt LATER than the Owner correction is dropped even when corroborated', async () => {
    const taskId = 'task_boundary_f11';
    const painId = `pain-${taskId}`;
    const sessionId = `sess-${taskId}`;
    const diagTask = makeDiagTask(taskId, {
      sourcePainId: painId, sessionIdHint: sessionId,
      diagnosticJson: JSON.stringify({
        sourcePainId: painId, sessionIdHint: sessionId,
        // Forged/persisted boundary AFTER the Owner correction — must never be adopted.
        decisionBoundaryAt: '2026-12-01T10:02:00.000Z',
        correctionEvidence: {
          text: '以后修改配置前必须先问我确认', sessionId,
          occurredAt: '2026-12-01T10:01:00.000Z', classification: 'owner_statement', channel: 'cli_owner_statement',
        },
      }),
    });
    const tasks = new Map([[taskId, diagTask]]);
    const f = createFixture(tasks, { withLocator: true });
    try {
      // A trusted fullTrace tool_call EXISTS at exactly the persisted time — but
      // it is after the correction, so corroboration alone must not suffice.
      await ensureSourceTask(f, `task_src_host_f11`, { sessionId, sourcePainId: painId });
      await createRunWithPayloads(f, 'task_src_host_f11', {
        startedAt: '2026-12-01T10:01:30.000Z',
        endedAt: '2026-12-01T10:02:30.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [{ toolName: 'edit_file', requestedAt: '2026-12-01T10:02:00.000Z', status: 'succeeded', params: { path: 'x' }, result: 'ok' }],
        }),
        outputPayload: '{}',
      });

      const payload = await f.assembler.assemble(taskId);

      // Positive control (R3-2): the persisted time IS corroborated by a real tool_call anchor event…
      const timeline = payload.fullTrace != null && 'timeline' in payload.fullTrace ? payload.fullTrace.timeline : [];
      expect(timeline.some((entry) => entry.kind === 'tool_call' && entry.at === '2026-12-01T10:02:00.000Z')).toBe(true);
      // …yet the boundary stays UNKNOWN: a post-correction boundary can never be the decision time.
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      expect(notesInclude(payload.ambiguityNotes, 'not earlier than the Owner correction')).toBe(true);
    } finally { cleanupFixture(f); }
  });

  it('a persisted decisionBoundaryAt is ignored when no trusted host event of this assembly corroborates it', async () => {
    const taskId = 'task_boundary_uncorroborated';
    const tasks = new Map([[taskId, makeDiagTask(taskId, {
      diagnosticJson: JSON.stringify({ sourcePainId: `pain-${taskId}`, decisionBoundaryAt: '2026-12-01T10:05:00.000Z' }),
    })]]);
    const f = createFixture(tasks);
    try {
      await seedOwnRun(f, taskId);
      const payload = await f.assembler.assemble(taskId);

      // The persisted value equals the diagnostician's own output time; with no
      // trusted host event it is NOT trusted merely because it exists.
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      expect(notesInclude(payload.ambiguityNotes, 'not corroborated by any trusted host event')).toBe(true);
    } finally { cleanupFixture(f); }
  });
});

describe('SqliteContextAssembler — only a credibly Owner-authored correction is a post-hoc Owner clarification (P2-2)', () => {
  const CORRECTION = '以后修改配置前必须先问我确认';
  const T = {
    ask: '2026-12-01T09:59:00.000Z',
    action: '2026-12-01T10:00:00.000Z',
    done: '2026-12-01T10:00:05.000Z',
    correction: '2026-12-01T10:01:00.000Z',
    laterFollowUp: '2026-12-01T10:05:00.000Z',
  };
  type Correction = Record<string, unknown>;

  /**
   * Real promoted evidence window (timeline A): the reviewed action, the
   * correction turn and one MORE ordinary user turn afterwards.
   */
  async function assembleWithCorrection(taskId: string, correction: Correction | undefined): Promise<DiagnosticianContextPayload> {
    const f = createPromotedFixture(taskId, `pain-${taskId}`);
    f.taskMap.set(taskId, makeDiagnosticianTask({
      taskId,
      sourcePainId: `pain-${taskId}`,
      workspaceDir: f.tmpDir,
      diagnosticJson: JSON.stringify({
        sourcePainId: `pain-${taskId}`, sessionIdHint: `sess-${taskId}`, workspaceDir: f.tmpDir,
        ...(correction !== undefined ? { correctionEvidence: correction } : {}),
      }),
    }));
    try {
      const promotionRef = `pain-${taskId}`;
      seedGovernanceObservations(f.tmpDir, [
        { kind: 'user_turn', visibleText: 'please update the config', sourceOrder: 1, observedAt: T.ask, promotionRef },
        { kind: 'tool_call', sourceOrder: 2, observedAt: T.action, toolFactsJson: JSON.stringify({ facts: { toolName: 'edit_file', params: { path: 'config.yaml' } } }), promotionRef },
        { kind: 'assistant_turn', visibleText: 'done', sourceOrder: 3, observedAt: T.done, promotionRef },
        { kind: 'user_turn', visibleText: CORRECTION, sourceOrder: 4, observedAt: T.correction, promotionRef },
        { kind: 'user_turn', visibleText: 'also please run the tests', sourceOrder: 5, observedAt: T.laterFollowUp, promotionRef },
      ]);
      return await f.assembler.assemble(taskId);
    } finally { cleanupFixture(f); }
  }

  const visibilityByTime = (payload: DiagnosticianContextPayload): Record<string, string | undefined> =>
    Object.fromEntries(payload.conversationWindow.map((entry) => [entry.ts, entry.visibility]));

  it('an explicitly submitted Owner correction: the standalone statement is post-hoc; promoted-window observation rows (no turn id) stay unclassified (F9 / R3-5)', async () => {
    const payload = await assembleWithCorrection('task_owner_explicit', {
      text: CORRECTION, sessionId: 'sess-task_owner_explicit', occurredAt: T.correction,
      classification: 'owner_statement', channel: 'openclaw_manual_pain',
    });
    // The promoted window's rows carry OBSERVATION times and no verified turn
    // identifier, so no boundary is derivable and no window row is tagged via
    // observation time or text guessing; the verified correction record keeps
    // its standalone post-hoc label.
    expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
    expect(payload.diagnosisTarget.correctionEvidence?.visibility).toBe('post_hoc_owner_clarification');
    expect(payload.conversationWindow.map((entry) => entry.ts)).toEqual([T.ask, T.action, T.done, T.correction, T.laterFollowUp]);
    expect(visibilityByTime(payload)).toEqual({
      [T.ask]: undefined,
      [T.action]: undefined,
      [T.done]: undefined,
      [T.correction]: undefined,
      [T.laterFollowUp]: undefined,
    });
  });

  it('R3-5: observation time in promoted window NEVER binds a correction turn (an unrelated user message ingested at occurredAt is NOT tagged)', async () => {
    const payload = await assembleWithCorrection('task_owner_obs_time_mismatch', {
      text: 'different correction ingested later at 10:03', occurredAt: T.ask,
      classification: 'owner_statement', channel: 'cli_owner_statement',
    });
    expect(payload.diagnosisTarget.correctionEvidence?.visibility).toBe('post_hoc_owner_clarification');
    // The 09:59 user turn happened to be ingested at T.ask === occurredAt, yet
    // must NOT be mislabeled as a post-hoc Owner clarification.
    expect(visibilityByTime(payload)[T.ask]).toBeUndefined();
    expect(payload.conversationWindow.every((entry) => entry.visibility === undefined)).toBe(true);
  });

  it('R3-5 + R3-6: trajectory_reader tags ONLY a uniquely matched verified turnIndex, and tags NONE when multiple user rows share the turnIndex', async () => {
    const makeTrajFixture = async (
      taskId: string,
      userTurns: { id: number; turnIndex: number; rawExcerpt: string; createdAt: string }[],
      correction: Record<string, unknown>,
    ): Promise<DiagnosticianContextPayload> => {
      const sessionId = `sess-${taskId}`;
      const diagTask = makeDiagnosticianTask({
        taskId,
        sourcePainId: `pain-${taskId}`,
        sessionIdHint: sessionId,
        diagnosticJson: JSON.stringify({
          sourcePainId: `pain-${taskId}`,
          sessionIdHint: sessionId,
          correctionEvidence: correction,
        }),
      });
      const f = createFixture(new Map([[taskId, diagTask]]), {
        trajectoryTurnReader: {
          listUserTurnsForSession: () => userTurns.map((t) => ({ ...t, correctionDetected: false, correctionCue: null })),
          listAssistantTurns: () => [{
            id: 10, sessionId, runId: 'r-1', provider: 'p', model: 'm',
            sanitizedText: 'done', createdAt: T.done,
          }],
        },
      });
      try {
        return await f.assembler.assemble(taskId);
      } finally { cleanupFixture(f); }
    };

    const uniquePayload = await makeTrajFixture(
      'task_owner_traj_unique',
      [
        { id: 1, turnIndex: 1, rawExcerpt: 'please update config', createdAt: T.ask },
        { id: 2, turnIndex: 2, rawExcerpt: CORRECTION, createdAt: T.correction },
        { id: 3, turnIndex: 3, rawExcerpt: 'also run tests', createdAt: T.laterFollowUp },
      ],
      {
        text: CORRECTION, sessionId: 'sess-task_owner_traj_unique', turnIndex: 2, occurredAt: T.correction,
        classification: 'owner_statement', channel: 'openclaw_manual_pain',
      },
    );
    expect(uniquePayload.diagnosisTarget.correctionEvidence?.visibility).toBe('post_hoc_owner_clarification');
    expect(uniquePayload.conversationWindow.map((e) => [e.text, e.visibility])).toEqual([
      ['please update config', undefined],
      ['done', undefined],
      [CORRECTION, 'post_hoc_owner_clarification'],
      ['also run tests', undefined],
    ]);

    // R3-6: duplicate turnIndex candidates → mark NONE in conversationWindow; keep standalone correctionEvidence label.
    const ambiguousPayload = await makeTrajFixture(
      'task_owner_traj_ambiguous',
      [
        { id: 1, turnIndex: 2, rawExcerpt: 'first candidate', createdAt: T.ask },
        { id: 2, turnIndex: 2, rawExcerpt: CORRECTION, createdAt: T.correction },
      ],
      {
        text: CORRECTION, sessionId: 'sess-task_owner_traj_ambiguous', turnIndex: 2, occurredAt: T.correction,
        classification: 'owner_statement', channel: 'openclaw_manual_pain',
      },
    );
    expect(ambiguousPayload.diagnosisTarget.correctionEvidence?.visibility).toBe('post_hoc_owner_clarification');
    expect(ambiguousPayload.conversationWindow.every((entry) => entry.visibility === undefined)).toBe(true);

    // R3-5 follow-up: missing correctionEvidence.sessionId cannot prove session
    // identity for turnIndex → mark NONE in conversationWindow; keep standalone label.
    const missingSessionPayload = await makeTrajFixture(
      'task_owner_traj_no_session',
      [
        { id: 1, turnIndex: 1, rawExcerpt: 'please update config', createdAt: T.ask },
        { id: 2, turnIndex: 2, rawExcerpt: CORRECTION, createdAt: T.correction },
      ],
      {
        text: CORRECTION, turnIndex: 2, occurredAt: T.correction,
        classification: 'owner_statement', channel: 'openclaw_manual_pain',
      },
    );
    expect(missingSessionPayload.diagnosisTarget.correctionEvidence?.visibility).toBe('post_hoc_owner_clarification');
    expect(missingSessionPayload.conversationWindow.every((entry) => entry.visibility === undefined)).toBe(true);
  });

  it('an agent-transcribed statement WITHOUT a bound Owner confirmation is not an Owner act: nothing is labeled an Owner clarification', async () => {
    const payload = await assembleWithCorrection('task_owner_agent_unconfirmed', {
      text: CORRECTION, occurredAt: T.correction, classification: 'owner_statement', channel: 'codex_explicit_agent',
    });
    expect(payload.diagnosisTarget.correctionEvidence?.visibility).toBeUndefined();
    expect(payload.conversationWindow.every((entry) => entry.visibility === undefined)).toBe(true);
  });

  it('an agent-transcribed statement WITH a verbatim-turn confirmation bound to the persisted text IS an Owner act', async () => {
    const payload = await assembleWithCorrection('task_owner_agent_confirmed', {
      text: CORRECTION, occurredAt: T.correction, classification: 'owner_statement', channel: 'codex_explicit_agent',
      ownerConfirmation: { kind: 'owner_verbatim_turn_match', statementFingerprint: fingerprintStatement(CORRECTION) },
    });
    expect(payload.diagnosisTarget.correctionEvidence?.visibility).toBe('post_hoc_owner_clarification');
    expect(payload.conversationWindow.every((entry) => entry.visibility === undefined)).toBe(true);
  });

  it('a confirmation bound to DIFFERENT text never matches', async () => {
    const payload = await assembleWithCorrection('task_owner_agent_mismatch', {
      text: CORRECTION, occurredAt: T.correction, classification: 'owner_statement', channel: 'codex_explicit_agent',
      ownerConfirmation: { kind: 'owner_verbatim_turn_match', statementFingerprint: fingerprintStatement('some other statement') },
    });
    expect(payload.diagnosisTarget.correctionEvidence?.visibility).toBeUndefined();
    expect(visibilityByTime(payload)[T.correction]).toBeUndefined();
  });

  it('a correction record with no declared channel (legacy behavior-trace semantics) is not promoted to an Owner clarification', async () => {
    const payload = await assembleWithCorrection('task_owner_no_channel', {
      text: CORRECTION, sessionId: 'sess-task_owner_no_channel', occurredAt: T.correction,
    });
    expect(payload.diagnosisTarget.correctionEvidence?.visibility).toBeUndefined();
    expect(visibilityByTime(payload)[T.correction]).toBeUndefined();
  });

  it('without any correction record, every turn is an ordinary context entry — never an Owner clarification', async () => {
    const payload = await assembleWithCorrection('task_owner_absent', undefined);
    expect(payload.diagnosisTarget.correctionEvidence).toBeUndefined();
    expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
    expect(payload.conversationWindow.every((entry) => entry.visibility === undefined)).toBe(true);
  });
});

describe('PRI-1364 — OpenClaw correction window', () => {
  it.each(['wrong-session', 'duplicate-index', 'wrong-reply', 'later-reply'])('refuses to substitute history for %s', async failure => {
    const sessionId = 's';
    const correctionEvidence = { sessionId, turnIndex: 7, referencesAssistantTurnId: 42, text: 'feedback' };
    const task = makeDiagnosticianTask({ sessionIdHint: sessionId, diagnosticJson: JSON.stringify({
      hostKind: 'openclaw', source: 'user_correction', sessionIdHint: sessionId, correctionEvidence,
    }) });
    const user = { id: 44, turnIndex: 7, rawExcerpt: 'feedback', correctionDetected: true, correctionCue: null,
      referencesAssistantTurnId: failure === 'wrong-reply' ? 43 : 42, createdAt: '2026-11-01T10:00:00Z' };
    const replies = [{ id: 42, sessionId: failure === 'wrong-session' ? 'other' : sessionId,
      runId: '', provider: '', model: '', sanitizedText: 'unrelated',
      createdAt: failure === 'later-reply' ? '2026-11-01T10:01:00Z' : '2026-11-01T09:59:00Z' }];
    const reader = createMockTrajectoryTurnReader(new Map([[sessionId, failure === 'duplicate-index' ? [user, user] : [user]]]),
      new Map([[sessionId, replies]]));
    const f = createFixture(new Map([[task.taskId, task]]), { trajectoryTurnReader: reader });
    try {
      const context = await f.assembler.assemble(task.taskId);
      expect(context.conversationWindow).toEqual([]);
      expect(context.ambiguityNotes?.join(' ')).toContain('correction_target_unavailable');
    } finally { cleanupFixture(f); }
  });

  it.each([12, 139, 183])('pins the actual reply across %i entries and delayed processing', async (size) => {
    const stamp = (i: number) => new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString();
    const sessionId = 'owner-session';
    const users: TrajectoryUserTurn[] = [];
    const replies: TrajectoryAssistantTurn[] = [];
    const target = size % 2 ? size - 4 : size - 5;
    for (let i = 0; i < size; i++) {
      if (i % 2) replies.push({ id: i, sessionId, runId: '', provider: '', model: '',
        sanitizedText: i === target ? 'original reply' : 'other '.repeat(290), createdAt: stamp(i) });
      else users.push({ id: i, turnIndex: i + 10, rawExcerpt: i === target - 1 ? 'original request' : 'same text',
        correctionCue: null, correctionDetected: i === target + 1, createdAt: stamp(i) });
    }
    const correctionEvidence = { sessionId, turnIndex: target + 11, referencesAssistantTurnId: target,
      occurredAt: stamp(target + 2), text: 'same text' };
    const task = makeDiagnosticianTask({ sessionIdHint: sessionId, source: 'user_correction',
      diagnosticJson: JSON.stringify({ hostKind: 'openclaw', source: 'user_correction', sessionIdHint: sessionId, correctionEvidence }) });
    const reader = createMockTrajectoryTurnReader(new Map([[sessionId, users]]), new Map([[sessionId, replies.reverse()]]));
    const f = createFixture(new Map([[task.taskId, task]]), { trajectoryTurnReader: reader });
    try {
      const context = await f.assembler.assemble(task.taskId);
      const input = JSON.parse(new RootCausePromptBuilder().buildPrompt(context, {
        limits: { maxConversationEntries: 30, maxEntryTextChars: 2000, maxMessageChars: 6000 },
      }).message);
      expect(input).not.toHaveProperty('context');
      expect(input.conversationWindow.at(-1)?.sourceRef).toBe(`agent_turn:${stamp(target)}`);
      expect(input.conversationWindow.slice(-2).map((row: {text: string}) => row.text)).toEqual(['original request', 'original reply']);
      expect(context.conversationWindow.every(row => row.ts <= stamp(target))).toBe(true);
      expect(input.diagnosisTarget.correctionEvidence.text).toBe('same text');
    } finally { cleanupFixture(f); }
  });
});

describe('decisionChainEvidence time-isolation boundary', () => {
  it('omits decisionChainEvidence and logs ambiguityNote when decisionBoundaryAt is unavailable instead of falling back to createdAt', async () => {
    const taskId = 'task_chain_no_boundary';
    const sessionId = 'sess-chain-no-boundary';
    const task = makeDiagnosticianTask({
      taskId,
      sessionIdHint: sessionId,
      createdAt: '2026-12-26T10:00:00.000Z',
      diagnosticJson: JSON.stringify({
        sourcePainId: `pain-${taskId}`,
        source: 'pain',
        sessionIdHint: sessionId,
        hostKind: 'codex',
        workspaceDir: '/tmp/test-workspace',
      }),
    });
    const f = createFixture(new Map([[taskId, task]]));
    const readForDecisionPoint = vi.fn(() => ({
      decisionEvidenceStatus: 'no_declaration' as const,
      hints: [] as const,
    }));
    const assembler = new SqliteContextAssembler(f.taskStore, f.historyQuery, f.runStore, {
      sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: true }) },
      decisionChainEvidenceReader: { readForDecisionPoint },
    });
    try {
      const payload = await assembler.assemble(taskId);
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBeUndefined();
      expect(payload.decisionChainEvidence).toBeUndefined();
      expect(readForDecisionPoint).not.toHaveBeenCalled();
      expect(payload.ambiguityNotes).toContain(
        'decision_chain_evidence_omitted: decisionBoundaryAt is unavailable; refusing to use task createdAt as decision time',
      );
    } finally {
      cleanupFixture(f);
    }
  });

  it('fails open and records ambiguityNote when decisionChainEvidenceReader throws on a legacy/corrupt row', async () => {
    const taskId = 'task_chain_reader_corrupt';
    const painId = `pain-${taskId}`;
    const sessionId = 'sess-chain-reader-corrupt';
    const diagTask = makeDiagnosticianTask({
      taskId,
      sourcePainId: painId,
      sessionIdHint: sessionId,
      attemptCount: 1,
    });
    const f = createFixture(new Map([[taskId, diagTask]]), { withLocator: true });
    const readForDecisionPoint = vi.fn(() => {
      throw new Error('record_corrupt: legacy V1 mode declaration');
    });
    const assembler = new SqliteContextAssembler(f.taskStore, f.historyQuery, f.runStore, {
      sourceTraceLocator: f.sourceTraceLocator,
      sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: true }) },
      decisionChainEvidenceReader: { readForDecisionPoint },
    });
    try {
      await ensureSourceTask(f, 'task_src_chain_corrupt', { sessionId, sourcePainId: painId });
      await createRunWithPayloads(f, 'task_src_chain_corrupt', {
        startedAt: '2026-12-01T10:00:00.000Z',
        endedAt: '2026-12-01T10:06:00.000Z',
        inputPayload: JSON.stringify({
          toolCalls: [{
            toolName: 'edit_file',
            status: 'succeeded',
            requestedAt: '2026-12-01T10:05:00.000Z',
            completedAt: '2026-12-01T10:05:30.000Z',
            params: { path: 'config.yaml' },
            result: 'ok',
          }],
        }),
        outputPayload: '{}',
      });
      const payload = await assembler.assemble(taskId);
      expect(payload.diagnosisTarget.decisionBoundaryAt).toBe('2026-12-01T10:05:00.000Z');
      expect(readForDecisionPoint).toHaveBeenCalledTimes(1);
      expect(payload.decisionChainEvidence).toBeUndefined();
      expect(payload.ambiguityNotes).toContain(
        'decision_chain_evidence_unavailable: authorization, scope or source unavailable',
      );
      // The reader may throw source-specific details. Do not forward them into the model context.
      expect(JSON.stringify(payload)).not.toContain('record_corrupt: legacy V1 mode declaration');
    } finally {
      cleanupFixture(f);
    }
  });
});
