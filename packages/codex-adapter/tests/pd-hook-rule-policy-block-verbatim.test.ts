/**
 * SPEC-PD-RULE-POLICY-001 task 23.4: Codex passes the policy block text verbatim.
 *
 * A live RulePolicyV2 rule at block enforcement is armed through real state.db
 * rows and triggered through the REAL executable hook (`dist/pd-hook.js`). The
 * hook's `permissionDecisionReason` must be the rule's own rendered text — the
 * renderer's `[PD 规则]` header is the very first character (no host-added
 * wrapper precedes it) and the fixed structural phrases of the P-text survive
 * unmodified.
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

const SESSION = 'codex-session-2304';
const LIVE: SeedAction = 'code_tool_hook_live_activate';
const BLOCK = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } as const;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-block-verbatim-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features['host.codex'].enabled = true;
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  initializeCodexRuntimeBaseline(root);
  return root;
}

function afterEarlierWrites(content: Record<string, unknown>): Record<string, unknown> {
  const policy = content.rulePolicy;
  if (typeof policy !== 'object' || policy === null) throw new Error('fixture policy missing');
  return { ...content, rulePolicy: { ...policy, trigger: { fact: 'session.hasWrites' } } };
}

async function arm(root: string, ruleId: string): Promise<void> {
  const connection = new SqliteConnection(root);
  try {
    await seedPolicy(connection, { ruleId, action: LIVE, enforcement: BLOCK, rewriteContent: afterEarlierWrites });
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

function preToolUse(root: string, toolUseId: string) {
  const hookEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'pd-hook.js');
  const home = path.join(root, '.test-home');
  const shimDir = path.join(home, '.pd', 'runtime', 'bin');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, process.platform === 'win32' ? 'pd.cmd' : 'pd'), '#!/bin/sh\n', 'utf8');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CODEX_HOME;
  delete env.PD_EXPERIMENT_ROOT;
  const payload = {
    session_id: SESSION,
    turn_id: 'codex-turn-2304',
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

describe('Codex policy block verbatim passthrough (task 23.4)', () => {
  it('hands the rule\'s own rendered block text to the host unmodified', async () => {
    const root = workspace();
    await arm(root, 'rule-codex-block-verbatim');
    recordEarlierWrite(root);

    const result = preToolUse(root, 'call-block');

    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
    const reason = output.hookSpecificOutput?.permissionDecisionReason ?? '';
    // Verbatim lock: the renderer's own header is the FIRST content — any
    // host-added wrapper would precede it — and the P-text structure survives.
    expect(reason.startsWith('[PD 规则]')).toBe(true);
    expect(reason).toContain(LABEL);
    expect(reason).toContain('还缺这些步骤');
  });
});
