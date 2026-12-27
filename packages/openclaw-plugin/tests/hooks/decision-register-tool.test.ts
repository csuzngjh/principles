import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { readHostDecisionAttestation } from '@principles/host-runtime';
import { seedPolicy, type SeedAction } from '../../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';
import { isDecisionRegisterOpenclawToolName, OPENCLAW_DECISION_REGISTER_TOOL_NAME } from '../../src/hooks/pain-receipt-fallback.js';
import { resetPromptStateForTest } from '../../src/hooks/prompt.js';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';
import { WorkspaceContext } from '../../src/core/workspace-context.js';

const LIVE: SeedAction = 'code_tool_hook_live_activate';
const REMIND = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } as const;
const VALID_INPUT = {
  situation: 'substantial',
  goal: 'Verify OpenClaw decision tool gating',
  doneWhen: 'Exact match, attestation, and no Pain fallback verified',
  decision: 'Attest on before_tool_call without fabricating post-hoc writes',
};

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    resetPromptStateForTest(dir);
    try {
      WorkspaceContext.fromHookContext({ workspaceDir: dir }).trajectory.dispose();
    } catch {
      // Ignore if trajectory wasn't cached for this temp dir.
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may briefly hold an unclosed SQLite handle until GC.
    }
  }
});

function createWorkspace(enableDecisionHost = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-decision-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features.host_identity_minimal_metadata = {
    ...config.features.host_identity_minimal_metadata,
    enabled: true,
  };
  if (enableDecisionHost) delete config.decisionRegistration;
  else config.decisionRegistration = { enabledHosts: [] };
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), JSON.stringify(config));
  const conn = new SqliteConnection({ workspaceDir: dir, readonly: false, bootstrapIfMissing: true });
  conn.getDb();
  conn.close();
  const traj = new TrajectoryDatabase({ workspaceDir: dir, bootstrapIfMissing: true });
  traj.dispose();
  return dir;
}

describe('OpenClaw decision registration adapter (M7)', () => {
  it('uses exact equality for pd-recall__pd_register_decision', () => {
    expect(OPENCLAW_DECISION_REGISTER_TOOL_NAME).toBe('pd-recall__pd_register_decision');
    expect(isDecisionRegisterOpenclawToolName('pd-recall__pd_register_decision')).toBe(true);
    expect(isDecisionRegisterOpenclawToolName('pd_register_decision')).toBe(false);
    expect(isDecisionRegisterOpenclawToolName('mcp__pd-recall__pd_register_decision')).toBe(false);
    expect(isDecisionRegisterOpenclawToolName('pd_recall__pd_register_decision')).toBe(false);
    expect(isDecisionRegisterOpenclawToolName('pd-recall__pd_submit_pain')).toBe(false);
    expect(isDecisionRegisterOpenclawToolName('other__pd_register_decision')).toBe(false);
  });

  it('registers before_tool_call attestation and skips after_tool_call Pain fallback', async () => {
    const workspaceDir = createWorkspace(true);
    const pluginModule = await import('../../src/index.js');
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const api = {
      id: 'principles-disciple',
      rootDir: workspaceDir,
      pluginConfig: {},
      config: {},
      runtime: { version: 'test' },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      on: (name: string, handler: (...args: unknown[]) => unknown) => { handlers.set(name, handler); },
      registerService: vi.fn(),
      registerCommand: vi.fn(),
      registerTool: vi.fn(),
    };
    pluginModule.default.register(api as never);

    const beforeToolCall = handlers.get('before_tool_call');
    const afterToolCall = handlers.get('after_tool_call');
    expect(beforeToolCall).toBeDefined();
    expect(afterToolCall).toBeDefined();

    const beforeResult = await beforeToolCall?.(
      { toolName: 'pd-recall__pd_register_decision', toolCallId: 'oc-call-m7', params: VALID_INPUT },
      { workspaceDir, sessionId: 'oc-sess-m7', agentId: 'main' },
    );
    expect(beforeResult).toBeUndefined();

    const attested = readHostDecisionAttestation({
      governanceWorkspace: workspaceDir,
      host: 'openclaw',
      sessionId: 'oc-sess-m7',
      callId: 'oc-call-m7',
      request: VALID_INPUT,
    });
    expect(attested.status).toBe('attested');
    expect(api.registerTool).toHaveBeenCalledTimes(1);
    const factory = api.registerTool.mock.calls[0][0];
    expect(factory({ workspaceDir })).toBeNull();
    const tool = factory({ workspaceDir, sessionId: 'oc-sess-m7' });
    expect(tool.name).toBe(OPENCLAW_DECISION_REGISTER_TOOL_NAME);
    const manifest = JSON.parse(fs.readFileSync(new URL('../../openclaw.plugin.json', import.meta.url), 'utf8'));
    expect(manifest.contracts.tools).toEqual([tool.name]);
    const other = factory({ workspaceDir, sessionId: 'oc-other' });
    expect((await other.execute('oc-call-m7', VALID_INPUT)).details.status).toBe('refused');
    expect((await tool.execute('oc-call-m7', { ...VALID_INPUT, goal: 'changed' })).details.status).toBe('refused');
    const wrong = await tool.execute('oc-wrong', VALID_INPUT);
    expect(wrong.details.status).toBe('refused');

    await afterToolCall?.(
      {
        toolName: 'pd-recall__pd_register_decision',
        toolCallId: 'oc-call-m7',
        params: VALID_INPUT,
        result: { content: [{ type: 'text', text: JSON.stringify({ status: 'refused', reason: 'identity_unverified' }) }] },
      },
      { workspaceDir, sessionId: 'oc-sess-m7', agentId: 'main' },
    );
    const warnings = api.logger.warn.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((line) => line.includes('pain_receipt_'))).toBe(false);
    const conn = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const row = conn.getDb().prepare('SELECT COUNT(*) AS count FROM mode_declarations').get() as { count: number };
      expect(row.count).toBe(0);
      const first = await tool.execute('oc-call-m7', VALID_INPUT);
      expect(first.details).toMatchObject({ status: 'registered', revision: 1, replayed: false });
      const again = await tool.execute('oc-call-m7', VALID_INPUT);
      expect(again.details).toMatchObject({ status: 'registered', revision: 1, replayed: true });
      const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      config.features.host_identity_minimal_metadata.enabled = false;
      fs.writeFileSync(configPath, JSON.stringify(config));
      expect(factory({ workspaceDir, sessionId: 'oc-sess-m7' })).toBeNull();
      expect((await tool.execute('oc-call-m7', VALID_INPUT)).details.status).toBe('refused');
      expect(conn.getDb().prepare('SELECT COUNT(*) AS count FROM mode_declarations').get()).toEqual({ count: 1 });
    } finally {
      conn.close();
    }
  });

  it.each([true, false])('passes honest unknown availability through the real OpenClaw prompt (enabled=%s)', async (enabled) => {
    const workspaceDir = createWorkspace(true);
    if (!enabled) {
      const configPath = path.join(workspaceDir, '.pd', 'config.yaml');
      const config = { ...getDefaultPdConfig(), decisionRegistration: { enabledHosts: [] } };
      fs.writeFileSync(configPath, JSON.stringify(config));
    }
    const conn = new SqliteConnection(workspaceDir);
    try {
      await seedPolicy(conn, { ruleId: 'rule-oc-m7', action: LIVE, enforcement: REMIND, label: 'Verify before write' });
    } finally {
      conn.close();
    }
    const { handleBeforePromptBuild } = await import('../../src/hooks/prompt.js');
    const result = await handleBeforePromptBuild(
      { prompt: 'please refactor carefully', messages: [] },
      {
        workspaceDir,
        runId: 'run-m7',
        sessionKey: 'sess-m7',
        trigger: 'user',
        sessionId: 'sess-m7',
        api: {
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          runtime: {},
          config: {},
        },
      } as never,
    );
    const prepend = (result as { prependSystemContext?: string })?.prependSystemContext ?? '';
    expect(prepend).toContain('动手之前，先判断当前情况属于哪一类');
    expect(prepend).not.toContain('pd_register_decision');
    if (enabled) {
      expect(prepend).toContain('若当前工具列表有决策登记工具');
      expect(prepend).toContain('遇到影响下一步的取舍或确有登记要求时');
      expect(prepend).toContain('例行任务无需登记');
      expect(prepend).toContain('登记不授予权限');
    } else {
      expect(prepend).not.toContain('若当前工具列表有决策登记工具');
    }
  });
});
