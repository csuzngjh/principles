import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import {
  attestHostDecisionInvocation,
  digestDecisionRegistrationInput,
  PENDING_DECISION_PROTOCOL,
  readHostDecisionAttestation,
} from '@principles/host-runtime';
import { isDecisionRegisterWorkbuddyToolName } from '../src/codec/input-decoder.js';
import { runEntry } from './helpers/hook-runner.js';
import { cleanupTempDirs, fixturePayload, makeGovernance, makeHome, makeProjectDir, makeTrajectory } from './helpers/workbench.js';

afterAll(cleanupTempDirs);

const VALID_INPUT = {
  situation: 'substantial',
  goal: 'Commit WorkBuddy pending decision synchronously',
  doneWhen: 'PostToolUse writes one revision and returns final receipt',
  decision: 'Verify PreToolUse attestation before committing PostToolUse pending confirmation',
};

function setupWorkbuddy(options: { enableDecisionHost?: boolean; enableMetadata?: boolean } = {}) {
  const home = makeHome();
  const workspace = makeGovernance(home, { workbuddyFlag: true, readyRuntime: true });
  makeTrajectory(workspace);
  const configPath = path.join(workspace, '.pd', 'config.yaml');
  const config = getDefaultPdConfig();
  config.features['host.workbuddy'].enabled = true;
  config.features.host_identity_minimal_metadata = {
    ...config.features.host_identity_minimal_metadata,
    enabled: options.enableMetadata ?? true,
  };
  if (options.enableDecisionHost ?? true) delete config.decisionRegistration;
  else config.decisionRegistration = { enabledHosts: [] };
  fs.writeFileSync(configPath, JSON.stringify(config));
  const conn = new SqliteConnection({ workspaceDir: workspace, readonly: false, bootstrapIfMissing: true });
  conn.getDb();
  conn.close();
  const projectDir = makeProjectDir(home, 'wb-decision');
  return { home, workspace, projectDir };
}

function countModeDeclarations(workspace: string): number {
  const conn = new SqliteConnection({ workspaceDir: workspace, readonly: true, bootstrapIfMissing: false });
  try {
    const row = conn.getDb().prepare('SELECT COUNT(*) AS count FROM mode_declarations').get() as { count: number };
    return row.count;
  } finally {
    conn.close();
  }
}

function pendingEnvelope(input: unknown, ttlMs = 30_000) {
  return [{
    type: 'text',
    text: JSON.stringify({
      status: 'pending_host_confirmation',
      protocol: PENDING_DECISION_PROTOCOL,
      inputDigest: digestDecisionRegistrationInput(input),
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      nextAction: 'waiting for host confirmation',
    }),
  }];
}

describe('WorkBuddy decision registration adapter (M6)', () => {
  it('accepts only mcp__pd-recall__pd_register_decision and rejects pd_recall', () => {
    expect(isDecisionRegisterWorkbuddyToolName('mcp__pd-recall__pd_register_decision')).toBe(true);
    expect(isDecisionRegisterWorkbuddyToolName('mcp__pd_recall__pd_register_decision')).toBe(false);
    expect(isDecisionRegisterWorkbuddyToolName('pd_register_decision')).toBe(false);
    expect(isDecisionRegisterWorkbuddyToolName('mcp__other__pd_register_decision')).toBe(false);
    expect(isDecisionRegisterWorkbuddyToolName('mcp__pd-recall__pd_submit_pain')).toBe(false);
  });

  it('writes PreToolUse attestation without emitting permissionDecision allow', () => {
    const { home, workspace, projectDir } = setupWorkbuddy();
    const payload = fixturePayload('pre-tool-use-read.json', {
      cwd: projectDir,
      session_id: 'wb-sess-m6-pre',
      call_id: 'wb-call-m6-pre',
      tool_name: 'mcp__pd-recall__pd_register_decision',
      tool_input: VALID_INPUT,
    });

    const result = runEntry(home, JSON.stringify(payload), 'PreToolUse');
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('');

    const attested = readHostDecisionAttestation({
      governanceWorkspace: workspace,
      host: 'workbuddy',
      sessionId: 'wb-sess-m6-pre',
      callId: 'wb-call-m6-pre',
      request: VALID_INPUT,
    });
    expect(attested.status).toBe('attested');
  });

  it('commits pending_host_confirmation on PostToolUse and emits final receipt in additionalContext', () => {
    const { home, workspace, projectDir } = setupWorkbuddy();
    const pre = fixturePayload('pre-tool-use-read.json', {
      cwd: projectDir,
      session_id: 'wb-sess-m6-commit',
      call_id: 'wb-call-m6-commit',
      tool_name: 'mcp__pd-recall__pd_register_decision',
      tool_input: VALID_INPUT,
    });
    expect(runEntry(home, JSON.stringify(pre), 'PreToolUse').status).toBe(0);

    const post = fixturePayload('post-tool-use-mcp-echo.json', {
      cwd: projectDir,
      session_id: 'wb-sess-m6-commit',
      call_id: 'wb-call-m6-commit',
      tool_name: 'mcp__pd-recall__pd_register_decision',
      tool_input: VALID_INPUT,
      tool_response: pendingEnvelope(VALID_INPUT),
    });
    const postResult = runEntry(home, JSON.stringify(post), 'PostToolUse');
    expect(postResult.status).toBe(0);
    const parsed = JSON.parse(postResult.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
    expect(parsed.hookSpecificOutput?.hookEventName).toBe('PostToolUse');
    const receipt = JSON.parse(parsed.hookSpecificOutput?.additionalContext ?? '{}') as { status?: string; revision?: number };
    expect(receipt.status).toBe('registered');
    expect(receipt.revision).toBe(1);
    expect(countModeDeclarations(workspace)).toBe(1);
    expect(postResult.stderr).not.toContain('pain_receipt_');
  });

  it('does not double-write when tool_response already has status=registered', () => {
    const { home, workspace, projectDir } = setupWorkbuddy();
    const post = fixturePayload('post-tool-use-mcp-echo.json', {
      cwd: projectDir,
      session_id: 'wb-sess-m6-dup',
      call_id: 'wb-call-m6-dup',
      tool_name: 'mcp__pd-recall__pd_register_decision',
      tool_input: VALID_INPUT,
      tool_response: [{ type: 'text', text: JSON.stringify({ status: 'registered', revision: 1 }) }],
    });
    const result = runEntry(home, JSON.stringify(post), 'PostToolUse');
    expect(result.status).toBe(0);
    expect(countModeDeclarations(workspace)).toBe(0);
  });

  it('refuses PostToolUseFailure with zero writes', () => {
    const { home, workspace, projectDir } = setupWorkbuddy();
    attestHostDecisionInvocation({
      governanceWorkspace: workspace,
      host: 'workbuddy',
      sessionId: 'wb-sess-m6-fail',
      callId: 'wb-call-m6-fail',
      projectRoot: projectDir,
      request: VALID_INPUT,
    });
    const failure = fixturePayload('post-tool-use-failure-write-notread.json', {
      cwd: projectDir,
      session_id: 'wb-sess-m6-fail',
      call_id: 'wb-call-m6-fail',
      tool_name: 'mcp__pd-recall__pd_register_decision',
      tool_input: VALID_INPUT,
      error: JSON.stringify({
        status: 'pending_host_confirmation',
        protocol: PENDING_DECISION_PROTOCOL,
        inputDigest: digestDecisionRegistrationInput(VALID_INPUT),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      }),
    });
    const result = runEntry(home, JSON.stringify(failure), 'PostToolUseFailure');
    expect(result.status).toBe(0);
    expect(countModeDeclarations(workspace)).toBe(0);
  });

  it('refuses PostToolUse commit when PreToolUse attestation conflicts', () => {
    const { home, workspace, projectDir } = setupWorkbuddy();
    attestHostDecisionInvocation({
      governanceWorkspace: workspace,
      host: 'workbuddy',
      sessionId: 'wb-sess-m6-conflict',
      callId: 'wb-call-m6-conflict',
      projectRoot: projectDir,
      request: { ...VALID_INPUT, decision: 'Different original request body at PreToolUse time' },
    });
    const post = fixturePayload('post-tool-use-mcp-echo.json', {
      cwd: projectDir,
      session_id: 'wb-sess-m6-conflict',
      call_id: 'wb-call-m6-conflict',
      tool_name: 'mcp__pd-recall__pd_register_decision',
      tool_input: VALID_INPUT,
      tool_response: pendingEnvelope(VALID_INPUT),
    });
    const result = runEntry(home, JSON.stringify(post), 'PostToolUse');
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('decision_attestation_rejected:conflict');
    expect(countModeDeclarations(workspace)).toBe(0);
  });
});
