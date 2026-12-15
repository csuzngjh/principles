/**
 * SPEC-PD-RULE-POLICY-001 Requirement 12.5 — OpenClaw has NO advisory reminder channel.
 *
 * Owner decision (2026-12-08, audit P0 #6): the retired `tool_result_persist` delivery only
 * rewrote the persisted JSONL (D:\Code\openclaw src/agents/session-tool-result-guard.ts), while the
 * in-memory `state.context.messages` of the same turn (packages/agent-core/src/agent-loop.ts,
 * embedded-agent-runner attempt-session-prepare.ts) never saw the staged reminder. Within one
 * multi-tool turn the model could not see reminders 1..n, yet PD counted `advisory_delivered`
 * and escalated to `block`. Until OpenClaw offers a truly model-visible non-blocking channel,
 * this host is treated like WorkBuddy: a live `remind` rule is judged `observe` with the
 * structured `advisory_channel_unavailable` degradation, no reminder is ever counted, and
 * nothing escalates on an undelivered reminder. `block` enforcement is unaffected
 * (locked separately in gate-rule-policy-block-copy.test.ts).
 *
 * The rule reads `session.hasWrites`, so it can only be judged when the session-activity reader
 * is wired into this host's gate (`createOpenClawPolicyActivityReader` over the trajectory db).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, SqliteConnection } from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { isolatePdCanonicalConfig } from '../utils/isolate-pd-canonical.js';
isolatePdCanonicalConfig();
import plugin from '../../src/index';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { LABEL, seedPolicy, type SeedAction } from '../../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';
import type {
  OpenClawPluginApi,
  PluginHookBeforeToolCallEvent,
  PluginHookBeforeToolCallResult,
  PluginHookToolContext,
} from '../../src/openclaw-sdk.js';

/** Structural shape of the retired host hook, kept only so the test can prove the handler is gone. */
interface RetiredPersistEvent {
  toolName?: string;
  toolCallId?: string;
  message: unknown;
  isSynthetic?: boolean;
}

interface RetiredPersistContext {
  agentId?: string;
  sessionKey?: string;
  toolName?: string;
  toolCallId?: string;
}

const SESSION = 'oc-session-1842';
const LIVE: SeedAction = 'code_tool_hook_live_activate';
const SHADOW: SeedAction = 'code_tool_hook_shadow_activate';
const REMIND = { start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 } as const;
const priorWorkspaceDir = process.env.PD_WORKSPACE_DIR;

interface Harness {
  workspaceDir: string;
  beforeToolCall: (event: PluginHookBeforeToolCallEvent, ctx: PluginHookToolContext) => unknown;
  /** The retired `tool_result_persist` handler; undefined once the channel is removed. */
  toolResultPersist?: (event: RetiredPersistEvent, ctx: RetiredPersistContext) => unknown;
  warnings: string[];
}

afterEach(() => {
  if (priorWorkspaceDir === undefined) delete process.env.PD_WORKSPACE_DIR;
  else process.env.PD_WORKSPACE_DIR = priorWorkspaceDir;
});

/** The rule fires only when the session already modified files, a fact only the activity reader can supply. */
function afterEarlierWrites(content: Record<string, unknown>): Record<string, unknown> {
  const policy = content.rulePolicy;
  if (typeof policy !== 'object' || policy === null) throw new Error('fixture policy missing');
  return { ...content, rulePolicy: { ...policy, trigger: { fact: 'session.hasWrites' } } };
}

async function workspaceWithRule(ruleId: string, action: SeedAction): Promise<string> {
  // Root Vitest confines workspace resolution to its experiment root.
  const root = process.env.PD_EXPERIMENT_ROOT || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  const workspaceDir = fs.realpathSync.native(fs.mkdtempSync(path.join(root, 'pd-oc-advisory-')));
  // The run's temp lifecycle removes the directory: the plugin keeps the trajectory database open, which Windows cannot delete.
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    applyTrajectorySchemaBase(trajectory);
  } finally {
    trajectory.close();
  }
  const connection = new SqliteConnection(workspaceDir);
  try {
    await seedPolicy(connection, { ruleId, action, enforcement: REMIND, rewriteContent: afterEarlierWrites });
  } finally {
    connection.close();
  }
  return workspaceDir;
}

function register(workspaceDir: string): Harness {
  const handlers = new Map<string, (...args: never[]) => unknown>();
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
    on: (name, handler) => { handlers.set(name, handler); },
  };
  plugin.register(api);
  // PD explicit sources win over hook context resolution: pin the env to the fixture workspace.
  process.env.PD_WORKSPACE_DIR = workspaceDir;
  const beforeToolCall = handlers.get('before_tool_call');
  if (beforeToolCall === undefined) throw new Error('before_tool_call handler was not registered');
  const persistHandler = handlers.get('tool_result_persist');
  return {
    workspaceDir,
    warnings,
    beforeToolCall: (event, ctx) => Reflect.apply(beforeToolCall, undefined, [event, ctx]),
    ...(persistHandler !== undefined ? {
      toolResultPersist: (event, ctx) => Reflect.apply(persistHandler, undefined, [event, ctx]),
    } : {}),
  };
}

/** An earlier write of this session, recorded the way the plugin's own after_tool_call records it. */
function recordEarlierWrite(workspaceDir: string): void {
  WorkspaceContext.fromHookContext({ workspaceDir }).trajectory.recordToolCall({
    sessionId: SESSION,
    toolName: 'write',
    outcome: 'success',
    paramsJson: { file_path: path.join(workspaceDir, 'earlier.txt') },
  });
}

async function runGate(harness: Harness, toolCallId: string): Promise<PluginHookBeforeToolCallResult | undefined> {
  const toolName = 'write';
  const event: PluginHookBeforeToolCallEvent = { toolName, params: { file_path: path.join(harness.workspaceDir, 'next.txt'), content: 'x' }, toolCallId };
  const ctx: PluginHookToolContext = { sessionId: SESSION, agentId: 'main', workspaceDir: harness.workspaceDir, toolName, toolCallId };
  const out: unknown = await harness.beforeToolCall(event, ctx);
  // A real OpenClaw turn hands every allowed call's persisted result to tool_result_persist.
  // With the channel retired no handler is registered and this is a no-op.
  if (harness.toolResultPersist !== undefined) {
    harness.toolResultPersist(
      { toolName, toolCallId, message: { role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text: 'wrote next.txt' }], isError: false } },
      { agentId: 'main', sessionKey: SESSION, toolName, toolCallId },
    );
  }
  return typeof out === 'object' && out !== null ? out : undefined;
}

function ledgerRows(workspaceDir: string) {
  const connection = new SqliteConnection(workspaceDir);
  try {
    return new SqliteDecisionLedgerStore(connection)
      .listDecisionsForSession(workspaceDir, SESSION, 100);
  } finally {
    connection.close();
  }
}

describe('OpenClaw has no advisory reminder channel (audit P0 #6, Owner decision)', () => {
  it('judges a remind rule as observe over repeated triggers: never delivered, never escalated, no persist hook', async () => {
    const workspaceDir = await workspaceWithRule('rule-oc-no-channel', LIVE);
    recordEarlierWrite(workspaceDir);
    const harness = register(workspaceDir);

    for (const callId of ['call-1', 'call-2', 'call-3']) {
      const gate = await runGate(harness, callId);
      expect(gate?.block, `call ${callId} must not be blocked: its earlier reminders were never visible to the model`).not.toBe(true);
    }

    expect(harness.toolResultPersist, 'the retired tool_result_persist delivery channel must not be registered anymore').toBeUndefined();

    const rows = ledgerRows(workspaceDir);
    expect(rows.map((row) => row.conclusion), 'every trigger of the remind rule is judged observe on this host').toEqual(['observe', 'observe', 'observe']);
    expect(rows.some((row) => row.advisoryDelivered), 'advisory_delivered must never be set: no reminder reached the model').toBe(false);

    const joined = harness.warnings.join('\n');
    expect(joined).toContain('advisory_channel_unavailable');
    expect(joined).toContain('rule-oc-no-channel');
    expect(joined, 'the reminder text itself is never delivered or echoed').not.toContain(LABEL);
  });

  it('delivers no reminder text into any tool result: the host JSONL stays untouched by PD', async () => {
    const workspaceDir = await workspaceWithRule('rule-oc-jsonl', LIVE);
    recordEarlierWrite(workspaceDir);
    const harness = register(workspaceDir);

    await runGate(harness, 'call-jsonl');

    expect(harness.toolResultPersist).toBeUndefined();
    expect(harness.warnings.join('\n')).not.toContain(LABEL);
    expect(ledgerRows(workspaceDir).some((row) => row.advisoryDelivered)).toBe(false);
  });

  it('records the untriggered opportunity without delivery or degradation noise', async () => {
    const workspaceDir = await workspaceWithRule('rule-oc-quiet', LIVE);
    const harness = register(workspaceDir);

    await runGate(harness, 'call-quiet');

    expect(ledgerRows(workspaceDir)).toMatchObject([{
      exprResult: 'false', conclusion: 'observe', advisoryDelivered: false,
      trace: { notes: expect.arrayContaining(['policy_conclusion:not_triggered']) },
    }]);
    expect(harness.warnings.join('\n')).not.toContain('advisory_channel_unavailable');
  });

  it('keeps shadow reminders undelivered and unblocked', async () => {
    const workspaceDir = await workspaceWithRule('rule-oc-shadow', SHADOW);
    recordEarlierWrite(workspaceDir);
    const harness = register(workspaceDir);

    const gate = await runGate(harness, 'call-shadow');

    expect(gate?.block).not.toBe(true);
    expect(harness.toolResultPersist).toBeUndefined();
    expect(ledgerRows(workspaceDir).some((row) => row.advisoryDelivered)).toBe(false);
    expect(harness.warnings.join('\n')).not.toContain('advisory_channel_unavailable');
  });
});
