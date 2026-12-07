/**
 * SPEC-PD-RULE-POLICY-001 task 23.3 (Requirement 19.2, 19.3): Codex situation
 * self-assessment injection through the real executable hook (`dist/pd-hook.js`,
 * JSON on stdin, JSON on stdout). While at least one RulePolicyV2 rule is live,
 * the verbatim core-rendered P-1 guidance enters `additionalContext`; shadow-only
 * or empty rule sets inject nothing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { getDefaultPdConfig, SqliteConnection } from '@principles/core/runtime';
import { seedPolicy, type SeedAction } from '../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';
import { initializeCodexRuntimeBaseline } from './helpers/runtime-baseline.js';

const SESSION = 'codex-session-2303';
const LIVE: SeedAction = 'code_tool_hook_live_activate';
const SHADOW: SeedAction = 'code_tool_hook_shadow_activate';
const REMIND = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } as const;
const P1_MARK = '动手之前，先判断当前情况属于哪一类';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-codex-guidance-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, '.pd'), { recursive: true });
  const config = getDefaultPdConfig();
  config.features['host.codex'].enabled = true;
  fs.writeFileSync(path.join(root, '.pd', 'config.yaml'), JSON.stringify(config));
  initializeCodexRuntimeBaseline(root);
  return root;
}

async function arm(root: string, ruleId: string, action: SeedAction, label?: string): Promise<void> {
  const connection = new SqliteConnection(root);
  try {
    await seedPolicy(connection, { ruleId, action, enforcement: REMIND, ...(label !== undefined ? { label } : {}) });
  } finally {
    connection.close();
  }
}

function promptSubmit(root: string) {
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
    turn_id: 'codex-turn-2303',
    transcript_path: null,
    cwd: root,
    model: 'gpt-5.6',
    permission_mode: 'default',
    hook_event_name: 'UserPromptSubmit',
    prompt: 'please refactor the parser',
  };
  return spawnSync(process.execPath, [hookEntry], { input: JSON.stringify(payload), encoding: 'utf8', env });
}

function additionalContextOf(output: unknown): string | undefined {
  const specific = typeof output === 'object' && output !== null ? Reflect.get(output, 'hookSpecificOutput') : undefined;
  const context = typeof specific === 'object' && specific !== null ? Reflect.get(specific, 'additionalContext') : undefined;
  return typeof context === 'string' ? context : undefined;
}

describe('Codex UserPromptSubmit situation guidance (task 23.3)', () => {
  it('injects the verbatim P-1 guidance plus the live rule line when a live rule exists', async () => {
    const root = workspace();
    await arm(root, 'rule-codex-guidance', LIVE, 'Verify before editing');

    const result = promptSubmit(root);

    expect(result.status).toBe(0);
    const context = additionalContextOf(JSON.parse(result.stdout));
    expect(context).toBeDefined();
    expect(context).toContain(P1_MARK);
    expect(context).toContain('Verify before editing');
  });

  it('injects nothing when only a shadow rule exists', async () => {
    const root = workspace();
    await arm(root, 'rule-codex-shadow-only', SHADOW);

    const result = promptSubmit(root);

    expect(result.status).toBe(0);
    expect(additionalContextOf(JSON.parse(result.stdout)) ?? '').not.toContain(P1_MARK);
  });

  it('injects nothing when no rules exist at all', () => {
    const root = workspace();

    const result = promptSubmit(root);

    expect(result.status).toBe(0);
    expect(additionalContextOf(JSON.parse(result.stdout)) ?? '').not.toContain(P1_MARK);
  });
});
