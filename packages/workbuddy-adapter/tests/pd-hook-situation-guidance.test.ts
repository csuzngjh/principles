/**
 * SPEC-PD-RULE-POLICY-001 task 23.3 (Requirement 19.2, 19.3): WorkBuddy situation
 * self-assessment injection through the real built hook entry. While at least one
 * RulePolicyV2 rule is live, the verbatim core-rendered P-1 guidance enters the
 * UserPromptSubmit additionalContext; shadow-only or empty rule sets inject nothing.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { SqliteConnection } from '@principles/core/runtime';
import { seedPolicy, type SeedAction } from '../../host-runtime/tests/helpers/rule-policy-gate-fixture.js';
import { runEntry } from './helpers/hook-runner.js';
import { cleanupTempDirs, fixturePayload, makeGovernance, makeHome, makeProjectDir, makeTrajectory } from './helpers/workbench.js';

afterAll(cleanupTempDirs);

const LIVE: SeedAction = 'code_tool_hook_live_activate';
const SHADOW: SeedAction = 'code_tool_hook_shadow_activate';
const REMIND = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 } as const;
const P1_MARK = '动手之前，先判断当前情况属于哪一类';

async function setup(ruleId: string, action: SeedAction, label?: string) {
  const home = makeHome();
  const workspace = makeGovernance(home, { workbuddyFlag: true, readyRuntime: true });
  makeTrajectory(workspace);
  const connection = new SqliteConnection(workspace);
  try {
    await seedPolicy(connection, { ruleId, action, enforcement: REMIND, ...(label !== undefined ? { label } : {}) });
  } finally {
    connection.close();
  }
  const payload = fixturePayload('user-prompt-submit.json', { cwd: makeProjectDir(home, 'guidance'), prompt: 'please refactor the parser' });
  return { home, payload };
}

function contextOf(stdout: string): string {
  // Empty stdout is the host contract for "nothing to inject" on this event.
  if (stdout.trim().length === 0) return '';
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: unknown } };
  return typeof parsed.hookSpecificOutput?.additionalContext === 'string' ? parsed.hookSpecificOutput.additionalContext : '';
}

describe('WorkBuddy UserPromptSubmit situation guidance (task 23.3)', () => {
  it('injects the verbatim P-1 guidance plus the live rule line when a live rule exists', async () => {
    const ws = await setup('rule-wb-guidance', LIVE, 'Verify before editing');

    const result = runEntry(ws.home, JSON.stringify(ws.payload), 'UserPromptSubmit');

    expect(result.status).toBe(0);
    const context = contextOf(result.stdout);
    expect(context).toContain(P1_MARK);
    expect(context).toContain('Verify before editing');
  });

  it('injects nothing when only a shadow rule exists', async () => {
    const ws = await setup('rule-wb-shadow-only', SHADOW);

    const result = runEntry(ws.home, JSON.stringify(ws.payload), 'UserPromptSubmit');

    expect(result.status).toBe(0);
    expect(contextOf(result.stdout)).not.toContain(P1_MARK);
  });

  it('injects nothing when no rules exist at all', () => {
    const home = makeHome();
    makeGovernance(home, { workbuddyFlag: true, readyRuntime: true });
    const payload = fixturePayload('user-prompt-submit.json', { cwd: makeProjectDir(home, 'guidance-empty'), prompt: 'hello' });

    const result = runEntry(home, JSON.stringify(payload), 'UserPromptSubmit');

    expect(result.status).toBe(0);
    expect(contextOf(result.stdout)).not.toContain(P1_MARK);
  });
});
