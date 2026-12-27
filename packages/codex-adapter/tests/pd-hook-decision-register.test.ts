import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { readHostDecisionAttestation } from '@principles/host-runtime';
import { seedPolicy, type SeedAction } from '../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';
import { isDecisionRegisterCodexToolName } from '../src/codec/input-decoder.js';
import { processHookInvocation } from '../src/pd-hook.js';
import { initializeCodexRuntimeBaseline } from './helpers/runtime-baseline.js';

const LIVE: SeedAction = 'code_tool_hook_live_activate';
const REMIND = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } as const;
const VALID_INPUT = {
  situation: 'substantial',
  goal: 'Keep decision registration host-bound',
  doneWhen: 'All three host adapters pass tests',
  decision: 'Use PreToolUse attestation for Codex decision registration',
};

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createCodexWorkspace(options: { enableDecisionHost: boolean; enableMetadata: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-decision-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features['host.codex'].enabled = true;
  config.features.host_identity_minimal_metadata = {
    ...config.features.host_identity_minimal_metadata,
    enabled: options.enableMetadata,
  };
  if (options.enableDecisionHost) delete config.decisionRegistration;
  else config.decisionRegistration = { enabledHosts: [] };
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  initializeCodexRuntimeBaseline(root);

  const home = path.join(root, '.test-home');
  const shimDir = path.join(home, '.pd', 'runtime', 'bin');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, process.platform === 'win32' ? 'pd.cmd' : 'pd'), '#!/bin/sh\n', 'utf8');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CODEX_HOME;
  delete env.PD_EXPERIMENT_ROOT;
  return { root, env };
}

function additionalContextOf(output: unknown): string | undefined {
  const specific = typeof output === 'object' && output !== null ? Reflect.get(output, 'hookSpecificOutput') : undefined;
  const context = typeof specific === 'object' && specific !== null ? Reflect.get(specific, 'additionalContext') : undefined;
  return typeof context === 'string' ? context : undefined;
}

describe('Codex decision registration adapter (M4)', () => {
  it('accepts only pd-recall/pd_recall exact pd_register_decision tool names', () => {
    expect(isDecisionRegisterCodexToolName('mcp__pd_recall__pd_register_decision')).toBe(true);
    expect(isDecisionRegisterCodexToolName('mcp__pd-recall__pd_register_decision')).toBe(true);
    expect(isDecisionRegisterCodexToolName('pd_register_decision')).toBe(false);
    expect(isDecisionRegisterCodexToolName('mcp__other__pd_register_decision')).toBe(false);
    expect(isDecisionRegisterCodexToolName('mcp__pd_recall__pd_submit_pain')).toBe(false);
    expect(isDecisionRegisterCodexToolName('mcp__pd-recall__pd_register_decision_extra')).toBe(false);
  });

  it('writes PreToolUse attestation and never self-blocks when enabled', async () => {
    const { root, env } = createCodexWorkspace({ enableDecisionHost: true, enableMetadata: true });
    const payload = {
      session_id: 'codex-sess-m4',
      turn_id: 'codex-turn-m4',
      tool_use_id: 'codex-call-m4',
      transcript_path: null,
      cwd: root,
      model: 'gpt-5.6',
      permission_mode: 'default',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__pd_recall__pd_register_decision',
      tool_input: VALID_INPUT,
    };

    const result = await processHookInvocation(JSON.stringify(payload), env, root);
    expect(result.exitCode).toBe(0);
    const decision = typeof result.stdout === 'object' && result.stdout !== null
      ? Reflect.get(Reflect.get(result.stdout, 'hookSpecificOutput') ?? {}, 'permissionDecision')
      : undefined;
    expect(decision).not.toBe('deny');

    const attested = readHostDecisionAttestation({
      governanceWorkspace: root,
      host: 'codex',
      sessionId: 'codex-sess-m4',
      turnId: 'codex-turn-m4',
      callId: 'codex-call-m4',
      request: VALID_INPUT,
    });
    expect(attested.status).toBe('attested');
  });

  it('does not write attestation when decisionRegistration is disabled for codex', async () => {
    const { root, env } = createCodexWorkspace({ enableDecisionHost: false, enableMetadata: true });
    const payload = {
      session_id: 'codex-sess-m4-off',
      turn_id: 'codex-turn-m4-off',
      tool_use_id: 'codex-call-m4-off',
      transcript_path: null,
      cwd: root,
      model: 'gpt-5.6',
      permission_mode: 'default',
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__pd_recall__pd_register_decision',
      tool_input: VALID_INPUT,
    };

    const result = await processHookInvocation(JSON.stringify(payload), env, root);
    expect(result.exitCode).toBe(0);

    const attested = readHostDecisionAttestation({
      governanceWorkspace: root,
      host: 'codex',
      sessionId: 'codex-sess-m4-off',
      turnId: 'codex-turn-m4-off',
      callId: 'codex-call-m4-off',
      request: VALID_INPUT,
    });
    expect(attested.status).toBe('absent');
  });

  it('never routes pd_register_decision into Pain receipt fallback on PostToolUse', async () => {
    const { root, env } = createCodexWorkspace({ enableDecisionHost: true, enableMetadata: true });
    const payload = {
      session_id: 'codex-sess-m4-post',
      turn_id: 'codex-turn-m4-post',
      tool_use_id: 'codex-call-m4-post',
      transcript_path: null,
      cwd: root,
      model: 'gpt-5.6',
      permission_mode: 'default',
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__pd_recall__pd_register_decision',
      tool_input: VALID_INPUT,
      tool_response: { status: 'registered', revision: 1 },
    };

    const result = await processHookInvocation(JSON.stringify(payload), env, root);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.some((line) => line.includes('pain_receipt_'))).toBe(false);
  });

  it('does not infer tool listing from configuration on UserPromptSubmit', async () => {
    const enabled = createCodexWorkspace({ enableDecisionHost: true, enableMetadata: true });
    const connEnabled = new SqliteConnection(enabled.root);
    try {
      await seedPolicy(connEnabled, { ruleId: 'rule-codex-m4-on', action: LIVE, enforcement: REMIND, label: 'Check before write' });
    } finally {
      connEnabled.close();
    }

    const disabled = createCodexWorkspace({ enableDecisionHost: false, enableMetadata: true });
    const connDisabled = new SqliteConnection(disabled.root);
    try {
      await seedPolicy(connDisabled, { ruleId: 'rule-codex-m4-off', action: LIVE, enforcement: REMIND, label: 'Check before write' });
    } finally {
      connDisabled.close();
    }

    const makePayload = (cwd: string) => JSON.stringify({
      session_id: 'codex-sess-m4-prompt',
      turn_id: 'codex-turn-m4-prompt',
      transcript_path: null,
      cwd,
      model: 'gpt-5.6',
      permission_mode: 'default',
      hook_event_name: 'UserPromptSubmit',
      prompt: 'please refactor carefully',
    });

    const resEnabled = await processHookInvocation(makePayload(enabled.root), enabled.env, enabled.root);
    const resDisabled = await processHookInvocation(makePayload(disabled.root), disabled.env, disabled.root);

    expect(resEnabled.exitCode).toBe(0);
    expect(resDisabled.exitCode).toBe(0);
    const ctxEnabled = additionalContextOf(resEnabled.stdout) ?? '';
    const ctxDisabled = additionalContextOf(resDisabled.stdout) ?? '';
    expect(ctxEnabled).toContain('动手之前，先判断当前情况属于哪一类');
    expect(ctxDisabled).toContain('动手之前，先判断当前情况属于哪一类');
    expect(ctxEnabled).toMatch(/若当前工具列表有决策登记工具|if the PD decision registration tool is available/);
    expect(ctxDisabled).not.toMatch(/若当前工具列表有决策登记工具|if the PD decision registration tool is available/);
    expect(ctxEnabled).not.toContain('pd_register_decision');
    expect(ctxDisabled).not.toContain('pd_register_decision');
  });
});
