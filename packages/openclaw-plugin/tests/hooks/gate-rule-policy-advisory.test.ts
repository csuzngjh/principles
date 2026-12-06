/**
 * SPEC-PD-RULE-POLICY-001 task 18.4 (Requirement 12.5, V13): OpenClaw reminder delivery through the
 * REAL plugin registration.
 *
 * V13 finding (OpenClaw src/plugins/hook-types.ts, src/agents/session-tool-result-guard.ts): the
 * synchronous `tool_result_persist` hook receives the toolResult message of a call before it is appended
 * to the session and may return a replacement `{ message }`; it carries the same `toolCallId` as
 * `before_tool_call`, which always runs first. So the gate's reminder is staged by `toolCallId` and
 * appended to that call's own result.
 *
 * The rule reads `session.hasWrites`, so it can only be judged when the session-activity reader is wired
 * into this host's gate (`createOpenClawPolicyActivityReader` over the plugin's trajectory database).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, SqliteConnection } from '@principles/core/runtime';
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
  PluginHookToolResultPersistContext,
  PluginHookToolResultPersistEvent,
  PluginHookToolResultPersistResult,
} from '../../src/openclaw-sdk.js';

const SESSION = 'oc-session-1842';
const LIVE: SeedAction = 'code_tool_hook_live_activate';
const SHADOW: SeedAction = 'code_tool_hook_shadow_activate';
const REMIND = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } as const;
const priorWorkspaceDir = process.env.PD_WORKSPACE_DIR;

interface Harness {
  workspaceDir: string;
  beforeToolCall: (event: PluginHookBeforeToolCallEvent, ctx: PluginHookToolContext) => unknown;
  toolResultPersist: (event: PluginHookToolResultPersistEvent, ctx: PluginHookToolResultPersistContext) => PluginHookToolResultPersistResult | undefined;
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
  const workspaceDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-advisory-')));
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
  const toolResultPersist = handlers.get('tool_result_persist');
  if (beforeToolCall === undefined) throw new Error('before_tool_call handler was not registered');
  if (toolResultPersist === undefined) throw new Error('tool_result_persist handler was not registered');
  return {
    workspaceDir,
    warnings,
    beforeToolCall: (event, ctx) => Reflect.apply(beforeToolCall, undefined, [event, ctx]),
    toolResultPersist: (event, ctx) => {
      const out: unknown = Reflect.apply(toolResultPersist, undefined, [event, ctx]);
      return typeof out === 'object' && out !== null ? out : undefined;
    },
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
  return typeof out === 'object' && out !== null ? out : undefined;
}

function persist(harness: Harness, toolCallId: string): PluginHookToolResultPersistResult | undefined {
  const message = { role: 'toolResult', toolCallId, toolName: 'write', content: [{ type: 'text', text: 'wrote next.txt' }], isError: false };
  return harness.toolResultPersist(
    { toolName: 'write', toolCallId, message },
    { agentId: 'main', sessionKey: SESSION, toolName: 'write', toolCallId },
  );
}

function contentTexts(result: PluginHookToolResultPersistResult | undefined): string[] {
  const message = result?.message;
  const content = typeof message === 'object' && message !== null ? Reflect.get(message, 'content') : undefined;
  if (!Array.isArray(content)) throw new Error('persist result carries no content blocks');
  return content.map((block: unknown) => {
    const text = typeof block === 'object' && block !== null ? Reflect.get(block, 'text') : undefined;
    return typeof text === 'string' ? text : '';
  });
}

describe('OpenClaw tool_result_persist reminder delivery (task 18.4, V13)', () => {
  it('allows the call and appends the live reminder to that call\'s own toolResult, once', async () => {
    const workspaceDir = await workspaceWithRule('rule-oc-remind', LIVE);
    recordEarlierWrite(workspaceDir);
    const harness = register(workspaceDir);

    const gate = await runGate(harness, 'call-remind');
    expect(gate?.block, 'a reminder never blocks the call').not.toBe(true);

    const other = persist(harness, 'call-someone-else');
    expect(other, 'another call\'s result is untouched').toBeUndefined();

    const delivered = persist(harness, 'call-remind');
    const texts = contentTexts(delivered);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toBe('wrote next.txt');
    expect(texts[1]).toContain(LABEL);
    expect(texts[1].length).toBeLessThanOrEqual(3000);
    expect(persist(harness, 'call-remind'), 'a reminder is delivered once').toBeUndefined();
  });

  it('delivers nothing when the session has written nothing yet', async () => {
    const workspaceDir = await workspaceWithRule('rule-oc-quiet', LIVE);
    const harness = register(workspaceDir);

    await runGate(harness, 'call-quiet');

    expect(persist(harness, 'call-quiet')).toBeUndefined();
  });

  it('never delivers the reminder of a shadow rule', async () => {
    const workspaceDir = await workspaceWithRule('rule-oc-shadow', SHADOW);
    recordEarlierWrite(workspaceDir);
    const harness = register(workspaceDir);

    await runGate(harness, 'call-shadow');

    expect(persist(harness, 'call-shadow')).toBeUndefined();
  });

  it('degrades observably when the result is not a toolResult it can append to', async () => {
    const workspaceDir = await workspaceWithRule('rule-oc-shape', LIVE);
    recordEarlierWrite(workspaceDir);
    const harness = register(workspaceDir);
    await runGate(harness, 'call-shape');

    const result = harness.toolResultPersist(
      { toolName: 'write', toolCallId: 'call-shape', message: { role: 'toolResult', content: 'plain string' } },
      { toolName: 'write', toolCallId: 'call-shape' },
    );

    expect(result).toBeUndefined();
    expect(harness.warnings.join('\n')).toContain('advisory_delivery_unavailable');
    expect(harness.warnings.join('\n')).toContain('nextAction=');
  });
});
