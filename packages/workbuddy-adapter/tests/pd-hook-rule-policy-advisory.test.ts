/**
 * SPEC-PD-RULE-POLICY-001 task 18.4 (Requirement 12.5, V14): WorkBuddy reminder delivery through the
 * real built hook entry.
 *
 * V14 finding (tests/fixtures/host-contract/hook-runtime-contract.json): a PreToolUse allow has no
 * verified non-blocking text channel. `permissionDecision: "allow"` bypasses the host permission ask
 * (P02) and PreToolUse additionalContext was never probed, so the stdout of an allowing PreToolUse
 * must stay empty. The reminder is therefore judged as `observe`: no reminder is counted, nothing is
 * escalated, and the hook says on stderr why and what to do next (rc-9, no silent fallback).
 *
 * The rule reads `session.hasWrites`, so it can only be judged when the session-activity reader is
 * wired into this host's gate.
 */
import Database from 'better-sqlite3';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SqliteConnection } from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { LABEL, seedPolicy, type SeedAction } from '../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';
import { runEntry } from './helpers/hook-runner.js';
import { cleanupTempDirs, fixturePayload, makeGovernance, makeHome, makeProjectDir, makeTrajectory } from './helpers/workbench.js';

afterAll(() => { cleanupTempDirs(); });

const SESSION = 'wb-session-1842';
const LIVE: SeedAction = 'code_tool_hook_live_activate';
const REMIND = { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 } as const;

interface Armed {
  home: string;
  governance: string;
  project: string;
}

/** The rule fires only when the session already modified files, a fact only the activity reader can supply. */
function afterEarlierWrites(content: Record<string, unknown>): Record<string, unknown> {
  const policy = content.rulePolicy;
  if (typeof policy !== 'object' || policy === null) throw new Error('fixture policy missing');
  return { ...content, rulePolicy: { ...policy, trigger: { fact: 'session.hasWrites' } } };
}

async function armed(ruleId: string): Promise<Armed> {
  const home = makeHome();
  const governance = makeGovernance(home, { workbuddyFlag: true });
  makeTrajectory(governance);
  const project = makeProjectDir(home, 'advisory');
  const connection = new SqliteConnection(governance);
  try {
    await seedPolicy(connection, { ruleId, action: LIVE, enforcement: REMIND, rewriteContent: afterEarlierWrites });
  } finally {
    connection.close();
  }
  return { home, governance, project };
}

function recordEarlierWrite({ governance, project }: Armed): void {
  const db = new Database(path.join(governance, '.state', 'trajectory.db'));
  try {
    db.prepare(`INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind, tool_use_id)
      VALUES (?, 'Write', 'success', ?, ?, ?, 'workbuddy', 'earlier-write')`)
      .run(SESSION, JSON.stringify({ file_path: path.join(project, 'earlier.txt') }), new Date(Date.now() - 60_000).toISOString(), project);
  } finally {
    db.close();
  }
}

function preToolUse({ home, project }: Armed, callId: string) {
  const payload = fixturePayload('pre-tool-use-write.json', {
    cwd: project,
    session_id: SESSION,
    call_id: callId,
    tool_use_id: callId,
    tool_input: { file_path: path.join(project, 'next.txt'), content: 'x' },
  });
  return runEntry(home, JSON.stringify(payload), 'PreToolUse');
}

function ledgerRows({ governance, project }: Armed) {
  const connection = new SqliteConnection(governance);
  try {
    return new SqliteDecisionLedgerStore(connection).listDecisionsForSession(project, SESSION, 100);
  } finally {
    connection.close();
  }
}

describe('WorkBuddy PreToolUse reminder (task 18.4, V14)', () => {
  it('has no PreToolUse channel: the call proceeds with empty stdout and the degradation says why and what to do', async () => {
    const setup = await armed('rule-wb-remind');
    recordEarlierWrite(setup);

    const result = preToolUse(setup, 'call-remind');

    expect(result.status).toBe(0);
    expect(result.stdout, 'a PreToolUse allow must stay silent: allow-JSON bypasses the permission ask (P02)').toBe('');
    expect(result.stderr).toContain('advisory_channel_unavailable');
    expect(result.stderr).toContain('rule-wb-remind');
    expect(result.stderr).toContain('nextAction=');
    expect(result.stderr, 'the reminder text itself is never delivered or echoed').not.toContain(LABEL);
    // Judged as observe: the rule was applicable and recorded, but no reminder was counted toward escalation.
    expect(ledgerRows(setup)).toMatchObject([{ exprResult: 'true', conclusion: 'observe', advisoryDelivered: false }]);
  });

  it('keeps judging the rule on the session facts: no earlier write means no degradation to report', async () => {
    const setup = await armed('rule-wb-quiet');

    const result = preToolUse(setup, 'call-quiet');

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain('advisory_channel_unavailable');
    expect(ledgerRows(setup)).toMatchObject([{
      exprResult: 'false', conclusion: 'observe', advisoryDelivered: false,
      trace: { notes: expect.arrayContaining(['policy_conclusion:not_triggered']) },
    }]);
  });
});
