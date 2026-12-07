/**
 * SPEC-PD-RULE-POLICY-001 task 23.4: OpenClaw block copy routing.
 *
 * A block whose winner is a RulePolicyV2 rule surfaces the rule's own rendered
 * text VERBATIM as `blockReason` — it already says what is missing, how to
 * continue and whether a waiver exists; the receipt/generic wrappers would
 * double-narrate and give wrong unblocking guidance. Blocks of any other
 * source keep the existing copy. Locked through the REAL plugin registration
 * (same harness as task 18.4) plus the routing unit matrix of
 * `buildGateBlockReason`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTrajectorySchemaBase, SqliteConnection } from '@principles/core/runtime';
import { isolatePdCanonicalConfig } from '../utils/isolate-pd-canonical.js';
isolatePdCanonicalConfig();
import plugin from '../../src/index';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { buildGateBlockReason } from '../../src/hooks/gate-block-helper.js';
import { LABEL, seedPolicy, type SeedAction } from '../../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';
import type {
  OpenClawPluginApi,
  PluginHookBeforeToolCallEvent,
  PluginHookBeforeToolCallResult,
  PluginHookToolContext,
} from '../../src/openclaw-sdk.js';

const SESSION = 'oc-session-2304';
const LIVE: SeedAction = 'code_tool_hook_live_activate';
const BLOCK = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } as const;
const priorWorkspaceDir = process.env.PD_WORKSPACE_DIR;

afterEach(() => {
  if (priorWorkspaceDir === undefined) delete process.env.PD_WORKSPACE_DIR;
  else process.env.PD_WORKSPACE_DIR = priorWorkspaceDir;
});

function afterEarlierWrites(content: Record<string, unknown>): Record<string, unknown> {
  const policy = content.rulePolicy;
  if (typeof policy !== 'object' || policy === null) throw new Error('fixture policy missing');
  return { ...content, rulePolicy: { ...policy, trigger: { fact: 'session.hasWrites' } } };
}

async function workspaceWithBlockingRule(ruleId: string): Promise<string> {
  const workspaceDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-block-copy-')));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    applyTrajectorySchemaBase(trajectory);
  } finally {
    trajectory.close();
  }
  const connection = new SqliteConnection(workspaceDir);
  try {
    await seedPolicy(connection, { ruleId, action: LIVE, enforcement: BLOCK, rewriteContent: afterEarlierWrites });
  } finally {
    connection.close();
  }
  return workspaceDir;
}

function register(workspaceDir: string) {
  const handlers = new Map<string, (...args: never[]) => unknown>();
  const api: OpenClawPluginApi = {
    id: 'principles-disciple',
    rootDir: workspaceDir,
    pluginConfig: { language: 'en', workspaceDir },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    config: {},
    registerCommand: () => {},
    registerService: () => {},
    registerTool: () => {},
    registerHttpRoute: () => {},
    on: (name, handler) => { handlers.set(name, handler); },
  };
  plugin.register(api);
  process.env.PD_WORKSPACE_DIR = workspaceDir;
  const beforeToolCall = handlers.get('before_tool_call');
  if (beforeToolCall === undefined) throw new Error('before_tool_call handler was not registered');
  return {
    workspaceDir,
    beforeToolCall: (event: PluginHookBeforeToolCallEvent, ctx: PluginHookToolContext) =>
      Reflect.apply(beforeToolCall, undefined, [event, ctx]) as Promise<PluginHookBeforeToolCallResult | undefined>,
  };
}

function recordEarlierWrite(workspaceDir: string): void {
  WorkspaceContext.fromHookContext({ workspaceDir }).trajectory.recordToolCall({
    sessionId: SESSION,
    toolName: 'write',
    outcome: 'success',
    paramsJson: { file_path: path.join(workspaceDir, 'earlier.txt') },
  });
}

describe('OpenClaw policy block copy routing (task 23.4)', () => {
  it('surfaces the blocking policy rule\'s own rendered text verbatim, without receipt or generic wrappers', async () => {
    const workspaceDir = await workspaceWithBlockingRule('rule-oc-block-copy');
    recordEarlierWrite(workspaceDir);
    const harness = register(workspaceDir);
    const toolName = 'write';
    const event: PluginHookBeforeToolCallEvent = { toolName, params: { file_path: path.join(workspaceDir, 'next.txt'), content: 'x' }, toolCallId: 'call-block' };
    const ctx: PluginHookToolContext = { sessionId: SESSION, agentId: 'main', workspaceDir, toolName, toolCallId: 'call-block' };

    const gate = await harness.beforeToolCall(event, ctx);

    expect(gate?.block).toBe(true);
    const reason = gate?.blockReason ?? '';
    // The verbatim policy text: the rule label and the policy-rendered
    // unblock guidance (declare/waiver path), which only the policy renderer writes.
    expect(reason).toContain(LABEL);
    // Fixed structural phrases only the policy renderer writes (P-text).
    expect(reason).toContain('[PD 规则]');
    expect(reason).toContain('还缺这些步骤');
    // None of the non-policy wrappers: no receipt copy, no generic Rule Host boilerplate.
    expect(reason).not.toContain('⛔ [PD 原则]');
    expect(reason).not.toContain('如何解除拦截');
    expect(reason).not.toContain('请求 Owner 明确确认后再继续');
  });
});

describe('buildGateBlockReason routing matrix (task 23.4)', () => {
  const wctx = { workspaceDir: '/fake/workspace' } as Parameters<typeof buildGateBlockReason>[0];
  const logger = { warn: vi.fn() };

  it('returns the reason verbatim when the block winner is a RulePolicyV2 rule', () => {
    const verbatim = 'verbatim policy block text with pd mode declare instructions';
    const out = buildGateBlockReason(wctx, {
      filePath: 'src/a.ts',
      reason: verbatim,
      toolName: 'write',
      blockSource: 'rule-host',
      ruleId: 'rule-1',
      principleId: 'P-1',
      policyEvaluated: true,
    }, logger);
    expect(out).toBe(verbatim);
  });

  it('keeps the generic contextual copy for a non-policy rule-host block without receipt metadata', () => {
    const out = buildGateBlockReason(wctx, {
      filePath: 'src/a.ts',
      reason: 'legacy rule reason',
      toolName: 'write',
      blockSource: 'rule-host',
      ruleId: 'rule-legacy',
      principleId: 'P-legacy',
    }, logger);
    expect(out).not.toBe('legacy rule reason');
    expect(out).toContain('legacy rule reason');
  });
});
