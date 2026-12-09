/**
 * Phase A (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 v0.3) —
 * DEFAULT production path regression.
 *
 * `abstraction_layer_v1` is a gone tombstone (PRI-1137), so EVERY production
 * after_tool_call route is `src/index.ts` → registered `after_tool_call`
 * handler → the shared production pain-evidence kernel. This suite drives that
 * route end to end through the REAL plugin registration (no handler-level
 * shortcut, no mocked kernel, no mocked SQLite) against a temporary workspace
 * whose only state is a real canonical `trajectory.db`.
 *
 * Contract pinned here:
 *   A. a real failed tool call is trajectory evidence — `tool_calls` gains a
 *      failure row with error attribution and GFI before/after — and produces
 *      NO Pain and NO Diagnostician task;
 *   B. a real successful tool call is recorded as success evidence with no
 *      extra Pain;
 *   C. the Owner manual `pain` tool path persists an admit-able Pain for this host
 *      (canonical identity + host kind + Owner's own words) and create the
 *      Diagnostician work — the positive control proving Phase A did not turn
 *      all Pain off.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { isolatePdCanonicalConfig } from '../utils/isolate-pd-canonical.js';
isolatePdCanonicalConfig();
import plugin from '../../src/index';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { handleAfterToolCall } from '../../src/hooks/pain.js';
import type {
  OpenClawPluginApi,
  PluginHookAfterToolCallEvent,
  PluginHookBeforeToolCallEvent,
  PluginHookToolContext,
} from '../../src/openclaw-sdk.js';

type AfterToolCallHandler = (
  event: PluginHookAfterToolCallEvent,
  ctx: PluginHookToolContext,
) => void | Promise<void>;
type BeforeToolCallHandler = (
  event: PluginHookBeforeToolCallEvent,
  ctx: PluginHookToolContext,
) => unknown | Promise<unknown>;

interface Harness {
  readonly workspaceDir: string;
  readonly beforeToolCall: BeforeToolCallHandler;
  readonly afterToolCall: AfterToolCallHandler;
  readonly warnings: string[];
}

const tempDirs: string[] = [];
const priorWorkspaceDir = process.env.PD_WORKSPACE_DIR;

function createWorkspace(options: { initializeTrajectory?: boolean } = {}): string {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-phase-a-default-'));
  tempDirs.push(workspaceDir);
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  if (options.initializeTrajectory !== false) {
    // Existing production-path fixtures model a workspace already initialized
    // by normal startup. The fresh-workspace case below deliberately omits it.
    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      applyTrajectorySchemaBase(db);
    } finally {
      db.close();
    }
  }
  return workspaceDir;
}

function registerPlugin(workspaceDir: string): Harness {
  let beforeToolCall: BeforeToolCallHandler | undefined;
  let afterToolCall: AfterToolCallHandler | undefined;
  const warnings: string[] = [];
  const api: OpenClawPluginApi = {
    id: 'principles-disciple',
    rootDir: workspaceDir,
    pluginConfig: { language: 'en', workspaceDir },
    logger: { debug: () => {}, info: () => {}, warn: (message) => { warnings.push(String(message)); }, error: () => {} },
    config: {},
    registerCommand: () => {},
    registerService: () => {},
    registerTool: () => {},
    registerHttpRoute: () => {},
    on: (name, handler) => {
      if (name === 'before_tool_call') beforeToolCall = handler as BeforeToolCallHandler;
      if (name === 'after_tool_call') afterToolCall = handler as AfterToolCallHandler;
    },
  };
  plugin.register(api);
  // PD explicit sources win over hook context resolution: pin the env to the
  // fixture workspace so a machine-level config can never redirect the test.
  process.env.PD_WORKSPACE_DIR = workspaceDir;
  if (!beforeToolCall) throw new Error('before_tool_call handler was not registered');
  if (!afterToolCall) throw new Error('after_tool_call handler was not registered');
  return { workspaceDir, beforeToolCall, afterToolCall, warnings };
}

function toolContext(workspaceDir: string, sessionId: string): PluginHookToolContext {
  return {
    sessionId,
    agentId: 'main',
    workspaceDir,
  };
}

function openDb(workspaceDir: string): Database.Database {
  return new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
}

function tableExists(db: Database.Database, table: string): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function countRows(db: Database.Database, table: string, where = ''): number {
  if (!tableExists(db, table)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}${where}`).get();
  return typeof row?.n === 'number' ? row.n : 0;
}

afterEach(() => {
  if (priorWorkspaceDir === undefined) delete process.env.PD_WORKSPACE_DIR;
  else process.env.PD_WORKSPACE_DIR = priorWorkspaceDir;
  tempDirs.length = 0;
});

describe('Phase A default production path (unified shared runtime)', () => {
  it('does not implicitly bootstrap the canonical trajectory store on a fresh workspace', async () => {
    const workspaceDir = createWorkspace({ initializeTrajectory: false });
    const trajectoryPath = path.join(workspaceDir, '.state', 'trajectory.db');
    expect(fs.existsSync(trajectoryPath)).toBe(false);
    const { afterToolCall } = registerPlugin(workspaceDir);
    const sessionId = 'phase-a-default-first-tool';

    try {
      await afterToolCall(
        {
          toolName: 'Bash',
          toolArgs: { command: 'echo first' },
          result: { exitCode: 0, stdout: 'first' },
          sessionId,
          agentId: 'main',
          durationMs: 12,
          toolCallId: 'call_first_1',
        },
        toolContext(workspaceDir, sessionId),
      );

      expect(fs.existsSync(trajectoryPath)).toBe(false);
    } finally {
      WorkspaceContext.dispose(workspaceDir);
    }
  });

  it('PRI-1329 native identity contract (registered route): event toolCallId persists as tool_use_id and runId persists as turn_id', async () => {
    const workspaceDir = createWorkspace();
    const { afterToolCall } = registerPlugin(workspaceDir);
    const sessionId = 'phase-a-identity-characterization';

    await afterToolCall(
      {
        toolName: 'exec',
        params: { command: 'echo identity' },
        result: { exitCode: 0, stdout: 'identity' },
        sessionId,
        agentId: 'main',
        durationMs: 9,
        runId: 'run_registered_identity_not_a_turn_or_call',
        toolCallId: 'call_registered_identity_1',
      },
      {
        ...toolContext(workspaceDir, sessionId),
        // Distinct ctx value: if either native surface were converted into
        // shared tool_use_id, the durable row would expose which one.
        toolCallId: 'ctx_registered_identity_1',
      },
    );

    const db = openDb(workspaceDir);
    try {
      const rows = db.prepare(
        'SELECT tool_name, outcome, exit_code, params_json, result_preview, tool_use_id, turn_id, host_kind FROM tool_calls',
      ).all() as Array<{
        tool_name: string;
        outcome: string;
        exit_code: number;
        params_json: string;
        result_preview: string | null;
        tool_use_id: string | null;
        turn_id: string | null;
        host_kind: string | null;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tool_name: 'exec',
        outcome: 'success',
        exit_code: 0,
        tool_use_id: 'call_registered_identity_1',
        turn_id: 'run_registered_identity_not_a_turn_or_call',
        host_kind: 'openclaw',
      });
      expect(rows[0]!.tool_use_id).not.toBe('ctx_registered_identity_1');
      expect(rows[0]!.tool_use_id).not.toBe(rows[0]!.turn_id);
      expect(JSON.parse(rows[0]!.params_json)).toMatchObject({ command: 'echo identity' });
      expect(typeof rows[0]!.result_preview).toBe('string');
    } finally {
      db.close();
      WorkspaceContext.dispose(workspaceDir);
    }
  });

  it('registered route surfaces same-call identity conflicts without overwriting the original evidence', async () => {
    const workspaceDir = createWorkspace();
    const harness = registerPlugin(workspaceDir);
    const sessionId = 'phase-a-identity-conflict';
    const event = (result: unknown): PluginHookAfterToolCallEvent => ({
      toolName: 'exec',
      params: { command: 'echo identity' },
      result,
      sessionId,
      agentId: 'main',
      durationMs: 9,
      runId: 'run_registered_identity_conflict',
      toolCallId: 'call_registered_identity_conflict',
    });

    try {
      await harness.afterToolCall(event({ exitCode: 0, stdout: 'original output' }), toolContext(workspaceDir, sessionId));
      await harness.afterToolCall(event({ exitCode: 0, stdout: 'conflicting replacement output' }), toolContext(workspaceDir, sessionId));

      expect(harness.warnings.some((warning) => warning.includes('tool_call_identity_conflict:'))).toBe(true);
      const db = openDb(workspaceDir);
      try {
        const rows = db.prepare('SELECT tool_use_id, turn_id, result_preview FROM tool_calls').all() as Array<{ tool_use_id: string | null; turn_id: string | null; result_preview: string | null }>;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          tool_use_id: 'call_registered_identity_conflict',
          turn_id: 'run_registered_identity_conflict',
        });
        expect(rows[0]?.result_preview).toContain('original output');
        expect(rows[0]?.result_preview).not.toContain('conflicting replacement output');
      } finally {
        db.close();
      }
    } finally {
      WorkspaceContext.dispose(workspaceDir);
    }
  });

  it('preserves explicit legacy params and falls back to native toolArgs', async () => {
    const workspaceDir = createWorkspace();
    const { afterToolCall } = registerPlugin(workspaceDir);
    const sessionId = 'phase-a-params-priority';

    await afterToolCall(
      {
        toolName: 'Bash',
        params: { command: 'explicit-params' },
        toolArgs: { command: 'native-tool-args' },
        result: { exitCode: 0, stdout: 'ok' },
        sessionId,
        agentId: 'main',
        durationMs: 12,
        toolCallId: 'call_params_priority',
      },
      toolContext(workspaceDir, sessionId),
    );

    const db = openDb(workspaceDir);
    try {
      const row = db.prepare('SELECT params_json FROM tool_calls').get() as { params_json: string } | undefined;
      expect(row).toBeDefined();
      expect(JSON.parse(row!.params_json)).toMatchObject({ command: 'explicit-params' });
    } finally {
      db.close();
      WorkspaceContext.dispose(workspaceDir);
    }
  });

  it('A: a real failed tool call is trajectory evidence only — no Pain, no task', async () => {
    const workspaceDir = createWorkspace();
    const { afterToolCall } = registerPlugin(workspaceDir);
    const sessionId = 'phase-a-default-failure';

    await afterToolCall(
      {
        toolName: 'Bash',
        toolArgs: { command: 'false' },
        result: { exitCode: 7, stderr: 'boom' },
        error: 'boom',
        sessionId,
        agentId: 'main',
        durationMs: 42,
        toolCallId: 'call_fail_1',
      },
      toolContext(workspaceDir, sessionId),
    );

    const db = openDb(workspaceDir);
    try {
      expect(tableExists(db, 'tool_calls')).toBe(true);
      const rows = db.prepare(
        'SELECT tool_name, outcome, exit_code, error_message FROM tool_calls',
      ).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tool_name: 'Bash',
        outcome: 'failure',
        exit_code: 7,
        error_message: 'boom',
      });

      expect(countRows(db, 'pain_events')).toBe(0);
    } finally {
      db.close();
    }

    // No Diagnostician work is seeded for a technical failure: the evolution
    // stream (which is what hands work to the bridge) carries no pain event.
    const streamDir = path.join(workspaceDir, '.state');
    const streamLines = fs.readdirSync(streamDir)
      .filter((file) => file.endsWith('.jsonl'))
      .flatMap((file) => fs.readFileSync(path.join(streamDir, file), 'utf8').split('\n').filter(Boolean));
    expect(streamLines.some((line) => line.includes('pain_detected'))).toBe(false);
    const stateDbPath = path.join(workspaceDir, '.pd', 'state.db');
    if (fs.existsSync(stateDbPath)) {
      const stateDb = new Database(stateDbPath, { readonly: true });
      try {
        expect(countRows(stateDb, 'tasks', " WHERE task_kind = 'diagnostician'")).toBe(0);
      } finally {
        stateDb.close();
      }
    }

    const logsDir = path.join(workspaceDir, '.state', 'logs');
    const eventLines = fs.existsSync(logsDir)
      ? fs.readdirSync(logsDir)
        .filter((file) => file.startsWith('events_') && file.endsWith('.jsonl'))
        .flatMap((file) => fs.readFileSync(path.join(logsDir, file), 'utf8').split('\n').filter(Boolean))
      : [];
    expect(eventLines.some((line) => line.includes('tool_failure') || line.includes('tool_call'))).toBe(true);
  });

  it('B: a real successful tool call is success evidence with no extra Pain', async () => {
    const workspaceDir = createWorkspace();
    const { afterToolCall } = registerPlugin(workspaceDir);
    const sessionId = 'phase-a-default-success';

    await afterToolCall(
      {
        toolName: 'Bash',
        toolArgs: { command: 'echo ok' },
        result: { exitCode: 0, stdout: 'ok' },
        sessionId,
        agentId: 'main',
        durationMs: 12,
        toolCallId: 'call_ok_1',
      },
      toolContext(workspaceDir, sessionId),
    );

    const db = openDb(workspaceDir);
    try {
      const rows = db.prepare('SELECT tool_name, outcome, exit_code FROM tool_calls').all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ tool_name: 'Bash', outcome: 'success', exit_code: 0 });
      expect(countRows(db, 'pain_events')).toBe(0);
    } finally {
      db.close();
    }
  });

  it('PR-A probe: communication evidence is written by after_tool_call, while before_tool_call only evaluates', async () => {
    const workspaceDir = createWorkspace();
    const { beforeToolCall, afterToolCall } = registerPlugin(workspaceDir);
    const sessionId = 'phase-a-communication-hook-attribution';
    const calls = [
      {
        toolName: 'message',
        params: { body: 'synthetic completion checkpoint' },
        result: { status: 'sent' },
      },
      {
        toolName: 'progress_card',
        params: { markdown: 'synthetic progress checkpoint' },
        result: { revision: 1 },
      },
    ] as const;

    try {
      for (const [index, call] of calls.entries()) {
        await beforeToolCall(
          {
            toolName: call.toolName,
            params: call.params,
            sessionId,
            agentId: 'main',
            runId: `run_communication_${index + 1}`,
            toolCallId: `call_communication_${index + 1}`,
          },
          toolContext(workspaceDir, sessionId),
        );
      }

      const beforeDb = openDb(workspaceDir);
      try {
        expect(countRows(beforeDb, 'tool_calls')).toBe(0);
      } finally {
        beforeDb.close();
      }

      for (const [index, call] of calls.entries()) {
        await afterToolCall(
          {
            toolName: call.toolName,
            params: call.params,
            result: call.result,
            sessionId,
            agentId: 'main',
            durationMs: 3,
            runId: `run_communication_${index + 1}`,
            toolCallId: `call_communication_${index + 1}`,
          },
          toolContext(workspaceDir, sessionId),
        );
      }

      const db = openDb(workspaceDir);
      try {
        const rows = db.prepare(
          'SELECT tool_name, outcome, params_json, tool_use_id, turn_id, host_kind FROM tool_calls ORDER BY id',
        ).all() as Array<{
          tool_name: string;
          outcome: string;
          params_json: string;
          tool_use_id: string | null;
          turn_id: string | null;
          host_kind: string | null;
        }>;
        expect(rows).toHaveLength(2);
        expect(rows.map((row) => row.tool_name)).toEqual(['message', 'progress_card']);
        expect(rows.map((row) => row.tool_use_id)).toEqual(['call_communication_1', 'call_communication_2']);
        expect(rows.map((row) => row.turn_id)).toEqual(['run_communication_1', 'run_communication_2']);
        expect(rows.every((row) => row.outcome === 'success' && row.host_kind === 'openclaw')).toBe(true);
        expect(JSON.parse(rows[0]!.params_json)).toMatchObject({ body: 'synthetic completion checkpoint' });
        expect(JSON.parse(rows[1]!.params_json)).toMatchObject({ markdown: 'synthetic progress checkpoint' });
      } finally {
        db.close();
      }
    } finally {
      WorkspaceContext.dispose(workspaceDir);
    }
  });

  it.each(['registered', 'legacy'] as const)(
    '%s after-tool route retains persistence-tool evidence without exporting hygiene statistics',
    async (route) => {
      const workspaceDir = createWorkspace();
      const { afterToolCall } = registerPlugin(workspaceDir);
      const sessionId = `pd-hygiene-retired-${route}`;
      const calls = [
        { toolName: 'write', params: { path: 'MEMORY.md', content: 'test memory' } },
        { toolName: 'write', params: { path: 'PLAN.md', content: 'test plan' } },
        { toolName: 'memory_store', params: { text: 'test store' } },
      ];

      for (const [i, call] of calls.entries()) {
        const event = {
          ...call, sessionId, agentId: 'main', toolCallId: `call_persistence_${i + 1}`,
          result: { exitCode: 0 },
        };
        if (route === 'registered') await afterToolCall(event, toolContext(workspaceDir, sessionId));
        else handleAfterToolCall(event, toolContext(workspaceDir, sessionId));
      }

      const db = openDb(workspaceDir);
      try {
        const rows = db.prepare('SELECT tool_name, outcome FROM tool_calls ORDER BY id').all();
        expect(rows).toEqual(calls.map(({ toolName }) => ({ tool_name: toolName, outcome: 'success' })));
        expect(countRows(db, 'pain_events')).toBe(0);
        expect(fs.existsSync(path.join(workspaceDir, '.state', 'hygiene-stats.json'))).toBe(false);
      } finally {
        db.close();
        WorkspaceContext.dispose(workspaceDir);
      }
    },
  );

  it('C1: the Owner `pain` tool path still persists an admit-able Pain for this host', async () => {
    const workspaceDir = createWorkspace();
    const { afterToolCall } = registerPlugin(workspaceDir);
    const sessionId = 'phase-a-owner-tool';
    const ownerWords = 'OWNER_MANUAL_PAIN_PHASE_A_TOOL';

    await afterToolCall(
      {
        toolName: 'pain',
        params: { input: ownerWords },
        result: { ok: true },
        sessionId,
        agentId: 'main',
      },
      toolContext(workspaceDir, sessionId),
    );

    const db = openDb(workspaceDir);
    try {
      const rows = db.prepare(
        'SELECT source, score, canonical_pain_id, host_kind, text FROM pain_events',
      ).all() as Array<{
        source: string;
        score: number;
        canonical_pain_id: string | null;
        host_kind: string | null;
        text: string | null;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0].source).toBe('manual');
      expect(rows[0].score).toBe(100);
      expect(rows[0].host_kind).toBe('openclaw');
      expect(rows[0].canonical_pain_id).toMatch(/^pain_\d+_[\da-f]{8}$/);
      expect(rows[0].text).toBe(ownerWords);
    } finally {
      db.close();
    }

    // Manual Pain has its own durable trajectory + event-log writers. It
    // must not switch on the shared observer and write a second projection.
    expect(fs.existsSync(path.join(workspaceDir, 'memory', 'evolution.jsonl'))).toBe(false);

    // Positive control: Owner-submitted Pain is admitted through the same
    // hook route that no longer admits tool failures. Downstream Diagnostician
    // execution requires an Owner-configured LLM runtime, exercised by the
    // hook canary and service suites instead of this hook-path suite.
  });
});
