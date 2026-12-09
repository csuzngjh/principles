/**
 * RulePolicy audit R1 (P0): a rule's block message tells the host to run a `pd mode` command,
 * and the same gate must later let that exact text through. Before R1 the hint was spelled in
 * host-runtime and read back in core with two different sets of quoting rules, so on Windows
 * the gate printed a backslash path its own recogniser refused: following the instructions
 * verbatim was blocked again (a deadlock), and `--reason "\"; <statement>; \""` was read as one
 * quoted word although PowerShell runs it as two statements.
 *
 * ERR-180: the command under test is extracted from the EMITTED block message, never rebuilt
 * beside it, and judged by the production gate through the real action builder.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostEventResult } from '@principles/core/host';
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
import type { RuleBatchEvaluation, RuleImplementationRuntime } from '../src/rule-implementation-runtime.js';
import {
  SESSION,
  bashEvent,
  createWorkspace,
  removeWorkspace,
  seedPolicy,
  type PolicySeed,
  type Workspace,
} from './helpers/rule-policy-gate-fixture.js';

/** Every shell call must be verified first: nothing gets through unless it is a recovery control. */
const CATCH_ALL_EXECUTE: PolicySeed = { ruleId: 'rule-catch-all', action: 'code_tool_hook_live_activate', enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 }, triggerKind: 'execute' };
const POSIX_SHIM = '/opt/principles-disciple/bin/pd';
/** Installer shims as `path.resolve` spells them on Windows; the second sits under a profile with a space. */
const WINDOWS_SHIM = 'C:\\Users\\Me\\.pd\\runtime\\bin\\pd.cmd';
const WINDOWS_SPACED_SHIM = 'C:\\Program Files\\Principles Disciple\\.pd\\runtime\\bin\\pd.cmd';

let workspace: Workspace;

beforeEach(() => {
  workspace = createWorkspace();
});

afterEach(() => {
  removeWorkspace(workspace);
});

/** No RuleCode is armed in this file; a policy-only gate must never need a RuleCode verdict. */
function policyOnlyRuntime(): RuleImplementationRuntime {
  return {
    evaluateBatch(rules): RuleBatchEvaluation {
      return { ok: true, results: rules.map(() => ({ ok: true, result: { decision: 'allow', matched: false, reason: 'unreachable in this file' } })) };
    },
  };
}

function gateFor(shim: string) {
  return createProductionRuleHostGate({
    hostKind: 'codex',
    projectDir: workspace.project,
    implementationRuntime: policyOnlyRuntime(),
    rulePolicy: { pdBinary: { trusted: [shim], source: 'path_lookup' } },
  });
}

/** The line that follows `prefix` in a block message. */
function lineAfter(reason: string, prefix: string): string {
  const lines = reason.split('\n');
  const at = lines.findIndex((line) => line.startsWith(prefix));
  if (at < 0) throw new Error(`no line starting with ${JSON.stringify(prefix)} in:\n${reason}`);
  const line = lines[at + 1];
  if (line === undefined || line.trim() === '') throw new Error(`nothing follows ${JSON.stringify(prefix)} in:\n${reason}`);
  return line.trim();
}

/** The rest of the line that starts with `prefix`. */
function textAfter(reason: string, prefix: string): string {
  const line = reason.split('\n').find((candidate) => candidate.startsWith(prefix));
  if (line === undefined) throw new Error(`no line starting with ${JSON.stringify(prefix)} in:\n${reason}`);
  const text = line.slice(prefix.length).trim();
  if (text === '') throw new Error(`nothing follows ${JSON.stringify(prefix)} in:\n${reason}`);
  return text;
}

/** What a host does with a block message: runs the commands it is told to run, as written. */
function commandsOf(result: HostEventResult): { declare: string; waive: string } {
  const reason = String(result.reason);
  return {
    declare: textAfter(reason, '3. 运行：'),
    // The waiver command stands on its own line after the sentence introducing it.
    waive: lineAfter(reason, '如果你确定这次触发不适用于当前情况'),
  };
}

describe('the recovery commands a block message prints are recovery controls for the same gate', () => {
  it.each([
    ['a POSIX shim', POSIX_SHIM],
    ['a Windows shim', WINDOWS_SHIM],
    ['a Windows shim under a profile with a space', WINDOWS_SPACED_SHIM],
  ])('blocks a shell call, then lets the declare and waive commands it printed through, with %s', async (_label, shim) => {
    await seedPolicy(workspace.connection, CATCH_ALL_EXECUTE);
    const gate = gateFor(shim);
    const control = await gate(bashEvent(workspace, 'npm test'));
    expect(control.decision, String(control.reason)).toBe('deny');
    const { declare, waive } = commandsOf(control);
    expect(declare).toContain(' mode declare ');
    expect(waive).toContain(' mode waive ');
    // The message names the rule that blocked; the placeholder never reaches the agent.
    expect(waive).toContain('--rule "rule-catch-all"');
    expect(waive).not.toContain('__RULE_ID__');
    // Free text never travels on the command line: the waiver names the file the reason goes into.
    expect(waive).toContain('--reason-file ".principles/modes/waive-verify-before-editing-policy-s.txt"');
    expect(waive).not.toContain('--reason ');

    const declared = await gate(bashEvent(workspace, declare));
    expect(declared.decision, declare).toBe('allow');
    const waived = await gate(bashEvent(workspace, waive));
    expect(waived.decision, waive).toBe('allow');
  });

  /**
   * The audit's exploit: the recogniser read `\"` as an escaped quote, so this was one quoted
   * reason — while PowerShell runs the waiver, then `Write-Output`, then an empty string.
   */
  const quoteBreak = (shim: string): string => `${shim} mode waive --workspace "${workspace.gov}" --project "${workspace.project}" --session ${SESSION} --rule rule-catch-all --reason "\\"; Write-Output PWNED; \\""`;

  it.each([
    ['a forward-slash Windows shim (the spelling the audit exploited)', 'C:/tools/pd.cmd'],
    ['a backslash Windows shim', 'C:\\tools\\pd.cmd'],
    ['a Windows shim under a profile with a space', 'C:\\Program Files\\Principles Disciple\\pd.cmd'],
  ])('still blocks the quote-break payload written on %s', async (_label, shim) => {
    await seedPolicy(workspace.connection, CATCH_ALL_EXECUTE);
    const gate = gateFor(shim);
    const bare = quoteBreak(shim);
    expect((await gate(bashEvent(workspace, bare))).decision, bare).toBe('deny');
    const called = quoteBreak(shim).replace(/^([^ ]+)/, `& "$1"`);
    expect((await gate(bashEvent(workspace, called))).decision, called).toBe('deny');
  });

  it('reads the same text behind a POSIX shim as what a POSIX shell runs: one literal argument to pd', async () => {
    await seedPolicy(workspace.connection, CATCH_ALL_EXECUTE);
    const gate = gateFor(POSIX_SHIM);
    // In POSIX quoting the backslashes keep both quotes literal: the reason is `"; Write-Output PWNED; "`.
    expect((await gate(bashEvent(workspace, quoteBreak(POSIX_SHIM)))).decision).toBe('allow');
    // What a POSIX shell does act on is still refused: expansion inside double quotes.
    const attack = `${POSIX_SHIM} mode waive --workspace "${workspace.gov}" --project "${workspace.project}" --session ${SESSION} --rule rule-catch-all --reason "$(Write-Output PWNED)"`;
    expect((await gate(bashEvent(workspace, attack))).decision).toBe('deny');
  });

  it('does not exempt a bare pd just because a shim is trusted', async () => {
    await seedPolicy(workspace.connection, CATCH_ALL_EXECUTE);
    const gate = gateFor(POSIX_SHIM);
    const bare = await gate(bashEvent(workspace, 'pd mode declare --workspace w --project p --session s --file .principles/modes/m.json'));
    expect(bare.decision).toBe('deny');
    expect((await gate(bashEvent(workspace, `${POSIX_SHIM} activation list --json`))).decision).toBe('allow');
    expect((await gate(bashEvent(workspace, 'pd activation list --json'))).decision).toBe('deny');
  });
});
