/**
 * SPEC-PD-RULE-POLICY-001 task 18.4 (Requirement 12.5): Codex reminder delivery through the real
 * executable hook (`dist/pd-hook.js`, JSON on stdin, JSON on stdout).
 *
 * A live RulePolicyV2 rule that reads `session.hasWrites` is armed through real state.db rows. The
 * PreToolUse allow must carry the reminder as `hookSpecificOutput.additionalContext` and NOTHING that
 * Codex would read as a decision: codex-rs drops the context of `permissionDecision: "allow"`
 * (hooks/src/events/pre_tool_use.rs `permission_decision_allow_without_updated_input_fails_open`).
 * The rule can only fire when the session-activity reader is wired into the host's gate.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { LABEL, seedPolicy, type SeedAction } from '../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';
import { initializeCodexRuntimeBaseline } from './helpers/runtime-baseline.js';

const SESSION = 'codex-session-1842';
const LIVE: SeedAction = 'code_tool_hook_live_activate';
const SHADOW: SeedAction = 'code_tool_hook_shadow_activate';
const REMIND = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } as const;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-advisory-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features['host.codex'].enabled = true;
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  initializeCodexRuntimeBaseline(root);
  return root;
}

/** The rule fires only when the session already modified files, a fact only the activity reader can supply. */
function afterEarlierWrites(content: Record<string, unknown>): Record<string, unknown> {
  const policy = content.rulePolicy;
  if (typeof policy !== 'object' || policy === null) throw new Error('fixture policy missing');
  return { ...content, rulePolicy: { ...policy, trigger: { fact: 'session.hasWrites' } } };
}

async function arm(root: string, ruleId: string, action: SeedAction): Promise<void> {
  const connection = new SqliteConnection(root);
  try {
    await seedPolicy(connection, { ruleId, action, enforcement: REMIND, rewriteContent: afterEarlierWrites });
  } finally {
    connection.close();
  }
}

function recordEarlierWrite(root: string): void {
  const db = new Database(path.join(root, '.state', 'trajectory.db'));
  try {
    db.prepare(`INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind, tool_use_id)
      VALUES (?, 'write_file', 'success', ?, ?, ?, 'codex', 'earlier-write')`)
      .run(SESSION, JSON.stringify({ file_path: path.join(root, 'earlier.txt') }), new Date(Date.now() - 60_000).toISOString(), root);
  } finally {
    db.close();
  }
}

function additionalContextOf(output: unknown): string {
  const specific = typeof output === 'object' && output !== null ? Reflect.get(output, 'hookSpecificOutput') : undefined;
  const context = typeof specific === 'object' && specific !== null ? Reflect.get(specific, 'additionalContext') : undefined;
  if (typeof context !== 'string') throw new Error('hook output has no additionalContext');
  return context;
}

function preToolUse(root: string, toolUseId: string) {
  const hookEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'pd-hook.js');
  // Pin every home-derived root into the fixture so the run never reads or writes the developer's real PD home.
  const home = path.join(root, '.test-home');
  const shimDir = path.join(home, '.pd', 'runtime', 'bin');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, process.platform === 'win32' ? 'pd.cmd' : 'pd'), '#!/bin/sh\n', 'utf8');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CODEX_HOME;
  delete env.PD_EXPERIMENT_ROOT;
  const payload = {
    session_id: SESSION,
    turn_id: 'codex-turn-1842',
    transcript_path: null,
    cwd: root,
    model: 'gpt-5.6',
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: 'write_file',
    tool_input: { file_path: path.join(root, 'src', 'next.txt'), content: 'x' },
    tool_use_id: toolUseId,
  };
  return spawnSync(process.execPath, [hookEntry], { input: JSON.stringify(payload), encoding: 'utf8', env });
}

describe('Codex PreToolUse reminder delivery (task 18.4)', () => {
  it('allows the call and hands the live reminder to the model as additionalContext, with no decision field', async () => {
    const root = workspace();
    await arm(root, 'rule-codex-remind', LIVE);
    recordEarlierWrite(root);

    const result = preToolUse(root, 'call-remind');

    expect(result.status).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    const output: unknown = JSON.parse(result.stdout);
    expect(output).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: expect.stringContaining(LABEL) } });
    const context = additionalContextOf(output);
    expect(context.length).toBeLessThanOrEqual(3000);
    expect(context).toMatch(/pd(?:\.cmd)?"?\s+mode\s+declare/);
    expect(result.stdout).not.toContain('permissionDecision');
  });

  it('stays silent when the session has written nothing yet', async () => {
    const root = workspace();
    await arm(root, 'rule-codex-quiet', LIVE);

    const result = preToolUse(root, 'call-quiet');

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
  });

  it('never delivers the reminder of a shadow rule', async () => {
    const root = workspace();
    await arm(root, 'rule-codex-shadow', SHADOW);
    recordEarlierWrite(root);

    const result = preToolUse(root, 'call-shadow');

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse' } });
  });
});
