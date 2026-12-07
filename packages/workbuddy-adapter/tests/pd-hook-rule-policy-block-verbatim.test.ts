/**
 * SPEC-PD-RULE-POLICY-001 task 23.4: WorkBuddy passes the policy block text verbatim.
 *
 * A live RulePolicyV2 rule at block enforcement is armed through real state.db
 * rows and triggered through the REAL built hook entry. The hook's
 * `permissionDecisionReason` must be the rule's own rendered text — the
 * renderer's `[PD 规则]` header is the very first character (no host-added
 * wrapper precedes it) and the fixed structural phrases of the P-text survive
 * unmodified.
 */
import Database from 'better-sqlite3';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SqliteConnection } from '@principles/core/runtime';
import { LABEL, seedPolicy, type SeedAction } from '../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';
import { runEntry } from './helpers/hook-runner.js';
import { cleanupTempDirs, fixturePayload, makeGovernance, makeHome, makeProjectDir, makeTrajectory } from './helpers/workbench.js';

afterAll(() => { cleanupTempDirs(); });

const SESSION = 'wb-session-2304';
const LIVE: SeedAction = 'code_tool_hook_live_activate';
const BLOCK = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } as const;

function afterEarlierWrites(content: Record<string, unknown>): Record<string, unknown> {
  const policy = content.rulePolicy;
  if (typeof policy !== 'object' || policy === null) throw new Error('fixture policy missing');
  return { ...content, rulePolicy: { ...policy, trigger: { fact: 'session.hasWrites' } } };
}

async function armed(ruleId: string) {
  const home = makeHome();
  const governance = makeGovernance(home, { workbuddyFlag: true });
  makeTrajectory(governance);
  const project = makeProjectDir(home, 'block-verbatim');
  const connection = new SqliteConnection(governance);
  try {
    await seedPolicy(connection, { ruleId, action: LIVE, enforcement: BLOCK, rewriteContent: afterEarlierWrites });
  } finally {
    connection.close();
  }
  return { home, governance, project };
}

function recordEarlierWrite({ governance, project }: { governance: string; project: string }): void {
  const db = new Database(path.join(governance, '.state', 'trajectory.db'));
  try {
    db.prepare(`INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind, tool_use_id)
      VALUES (?, 'Write', 'success', ?, ?, ?, 'workbuddy', 'earlier-write')`)
      .run(SESSION, JSON.stringify({ file_path: path.join(project, 'earlier.txt') }), new Date(Date.now() - 60_000).toISOString(), project);
  } finally {
    db.close();
  }
}

describe('WorkBuddy policy block verbatim passthrough (task 23.4)', () => {
  it('hands the rule\'s own rendered block text to the host unmodified', async () => {
    const setup = await armed('rule-wb-block-verbatim');
    recordEarlierWrite(setup);
    const payload = fixturePayload('pre-tool-use-write.json', {
      cwd: setup.project,
      session_id: SESSION,
      call_id: 'call-block',
      tool_use_id: 'call-block',
      tool_input: { file_path: path.join(setup.project, 'next.txt'), content: 'x' },
    });

    const result = runEntry(setup.home, JSON.stringify(payload), 'PreToolUse');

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
