import { describe, expect, it, vi } from 'vitest';
import { buildToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';
import { createWorkspace, removeWorkspace, seedPolicy, type Workspace } from './helpers/rule-policy-gate-fixture.js';
import { rewriteTurnEndPushbackPolicy as rewrite, seedTurnEndPushbackPolicy as seedTurnPolicy } from './helpers/turn-end-policy-fixture.js';
import { readDegradedEnforcement } from '../src/degraded-enforcement-marker.js';
import { evaluateTurnEndPolicies, type TurnEndSystemRuntime } from '../src/turn-end-policy.js';

const built = buildToolSemanticRegistry();
if (!built.ok) throw new Error('baseline registry invalid');
const REGISTRY = built.registry;
const SESSION = 'turn-end-session';
const SESSION_KEY = 'agent:main:turn-end-session';
const BASE_MS = Date.UTC(2026, 0, 5, 12, 0, 0);
const P13 = '【PD 审计 · 来自 Principles Disciple，不是 Owner 本人】你本轮写入了交付性文件，但还没有对照 Owner 的验收口径逐项核对。请现在逐项核对后再给出结论：\n- 逐项对照 Owner 验收口径，哪些已覆盖、哪些未覆盖\n- 盘点缺少的前提条件\n- 写明未测范围\n如果本会话里没有明确的验收口径，请写明这一点，并以 Owner 的原始要求为准。这条消息不代表 Owner 的任何批准或新要求。';

function turn(runId: string, options: { userText?: string; write?: boolean; finalToolCall?: boolean; finalError?: boolean; finalAborted?: boolean; success?: boolean } = {}) {
  const write = options.write !== false;
  const name = write ? 'write' : 'read';
  const path = write ? 'deliverable.txt' : 'input.txt';
  const failedTerminal = options.finalError === true || options.finalAborted === true;
  return {
    success: options.success !== false,
    runId,
    messages: [
      { role: 'user', content: [{ type: 'text', text: options.userText ?? `请${write ? '写入' : '读取'} ${path}` }], timestamp: BASE_MS },
      { role: 'assistant', content: [{ type: 'toolCall', id: `call-${name}`, name: 'exec', arguments: { code: `return await ${name}({ path: "${path}"${write ? ', content: "x"' : ''} });` } }], timestamp: BASE_MS + 100 },
      { role: 'toolResult', toolCallId: `call-${name}`, toolName: 'exec', content: [], isError: false, timestamp: BASE_MS + 1000 },
      { role: 'assistant', content: options.finalToolCall === true ? [{ type: 'toolCall', id: 'call-final', name: 'exec', arguments: { code: 'return 1;' } }] : failedTerminal ? [] : [{ type: 'text', text: write ? '已完成' : '已读' }], stopReason: options.finalError === true ? 'error' : options.finalAborted === true ? 'aborted' : 'stop', timestamp: BASE_MS + 1100 },
    ],
  };
}

function fakeRuntime(options: { noSettlement?: boolean; accepted?: boolean; throwInEnqueue?: boolean } = {}) {
  const calls: { text: string; options: Record<string, unknown> }[] = [];
  const events: string[] = [];
  const runtime: TurnEndSystemRuntime = {
    captureSessionEventTarget(agentId, sessionKey) {
      events.push(`capture:${agentId}:${sessionKey}`);
      return { generation: 1 };
    },
    enqueueSessionEvent(text, enqueueOptions) {
      events.push('enqueue');
      calls.push({ text, options: enqueueOptions as Record<string, unknown> });
      if (options.throwInEnqueue === true) throw new Error('enqueue exploded');
      return {
        accepted: Promise.resolve(options.accepted === false ? { ok: false, error: 'admission refused' } : { ok: true }),
        settled: options.noSettlement ? undefined : Promise.resolve({ status: 'completed', terminalOutcome: { status: 'ok' }, executionStarted: true }),
        cancel: () => undefined,
      };
    },
  };
  return { runtime, calls, events };
}

function inputFor(workspace: Workspace, event: unknown, systemRuntime?: TurnEndSystemRuntime) {
  return {
    workspaceDir: workspace.gov,
    projectRoot: workspace.project,
    hostKind: 'openclaw' as const,
    hostSessionId: SESSION,
    agentId: 'main',
    sessionKey: SESSION_KEY,
    event: event as { success?: unknown; messages?: unknown; runId?: unknown },
    toolSemantics: REGISTRY,
    now: () => new Date(BASE_MS + 2000),
    ...(systemRuntime === undefined ? {} : { systemRuntime }),
  };
}

function decisions(workspace: Workspace): Record<string, unknown>[] {
  return workspace.connection.getDb().prepare('SELECT * FROM policy_decisions ORDER BY rowid').all() as Record<string, unknown>[];
}

/** Read through the same receipt projection as the rule activity view, not a mutable raw verdict. */
function evidenceNotes(workspace: Workspace, row: Record<string, unknown>): readonly string[] {
  const decision = workspace.ledger.getDecision(String(row.decision_id));
  if (decision === null) throw new Error('missing decision');
  return decision.trace.notes;
}

function counter(workspace: Workspace, mode = 'live'): number {
  const row = workspace.connection.getDb().prepare('SELECT applicable_count AS n FROM policy_session_counters WHERE rule_id = ? AND mode = ? AND host_session_id = ?').get('rule-turn-end', mode, SESSION) as { n: number } | undefined;
  return row?.n ?? 0;
}

async function evaluateAndSettle(input: Parameters<typeof evaluateTurnEndPolicies>[0]) {
  const result = await evaluateTurnEndPolicies(input);
  await result.background;
  return result;
}

describe('evaluateTurnEndPolicies', () => {
  it('returns without evaluating when no active exact turn_end rule exists', async () => {
    const workspace = createWorkspace();
    try {
      await seedPolicy(workspace.connection, { ruleId: 'rule-write-only', action: 'code_tool_hook_live_activate', enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } });
      const fake = fakeRuntime();
      const result = await evaluateTurnEndPolicies(inputFor(workspace, turn('run-no-rule'), fake.runtime));
      expect(result).toMatchObject({ status: 'skipped', reason: 'no_turn_end_rules', pushback: 'none' });
      expect(fake.calls).toEqual([]);
      expect(decisions(workspace)).toEqual([]);
    } finally { removeWorkspace(workspace); }
  });

  it('does not record or deliver a challenger whose turn-end baseline is unavailable', async () => {
    const workspace = createWorkspace();
    try {
      await seedPolicy(workspace.connection, { ruleId:'rule-turn-end', action:'code_tool_hook_challenger_activate',
        enforcement:{start:'pushback',escalateAfterReminders:null,waiverQuota:0},rewriteContent:rewrite });
      const fake = fakeRuntime();
      const result = await evaluateAndSettle(inputFor(workspace, turn('run-unbound-challenger'), fake.runtime));
      expect(result).toMatchObject({ status:'skipped', pushback:'none' });
      expect(fake.calls).toEqual([]);
      expect(decisions(workspace)).toEqual([]);
      expect(counter(workspace,'challenger')).toBe(0);
    } finally { removeWorkspace(workspace); }
  });

  it('shadow records the pushback it would have sent, but never captures or enqueues', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_shadow_activate');
      const fake = fakeRuntime();
      const result = await evaluateAndSettle(inputFor(workspace, turn('run-shadow'), fake.runtime));
      expect(result).toMatchObject({ status: 'evaluated', pushback: 'would_send' });
      expect(fake.calls).toEqual([]);
      expect(fake.events).toEqual([]);
      const rows = decisions(workspace);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ rule_id: 'rule-turn-end', mode: 'shadow', conclusion: 'observe', expr_result: 'true', tool_call_id: 'turn_end:run-shadow' });
      expect(String(rows[0].trace_json)).toContain('policy_conclusion:pushback');
      expect(String(rows[0].trace_json)).toContain('pushback_shadow_would_send');
      expect(counter(workspace, 'shadow')).toBe(1);
    } finally { removeWorkspace(workspace); }
  });

  it('live captures the target, sends exact P-13 once and records pushback_sent plus the settled result', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const fake = fakeRuntime();
      const result = await evaluateAndSettle(inputFor(workspace, turn('run-live'), fake.runtime));
      expect(result).toMatchObject({ status: 'evaluated', pushback: 'sent' });
      expect(fake.events).toEqual([`capture:main:${SESSION_KEY}`, 'enqueue']);
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.text).toBe(P13);
      expect(fake.calls[0]?.options).toMatchObject({ agentId: 'main', sessionKey: SESSION_KEY, expectedTarget: { generation: 1 } });
      const rows = decisions(workspace);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ mode: 'live', conclusion: 'observe', expr_result: 'true' });
      expect(String(rows[0].trace_json)).not.toContain('pushback_sent');
      expect(evidenceNotes(workspace, rows[0]!)).toEqual(expect.arrayContaining(['pushback_sent', 'pushback_settled:completed:ok']));
      expect(String(rows[0].trace_json)).toContain('pushback_sender:principles-disciple');
      expect(counter(workspace)).toBe(1);
    } finally { removeWorkspace(workspace); }
  });

  it('does not evaluate or send again for the same session and run', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const fake = fakeRuntime();
      await evaluateAndSettle(inputFor(workspace, turn('run-duplicated'), fake.runtime));
      const second = await evaluateAndSettle(inputFor(workspace, turn('run-duplicated'), fake.runtime));
      expect(second).toMatchObject({ status: 'skipped', reason: 'turn_end_run_already_evaluated' });
      expect(fake.calls).toHaveLength(1);
      expect(decisions(workspace)).toHaveLength(1);
    } finally { removeWorkspace(workspace); }
  });

  it('ignores an errored attempt, evaluates the successful retry of the same run once, and keeps later duplicates deduped', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const fake = fakeRuntime();
      const runId = 'run-error-then-success';
      const errorAttempt = {
        success: true,
        runId,
        messages: [
          { role: 'user', content: [{ type: 'text', text: '请写入 deliverable.txt' }], timestamp: BASE_MS },
          { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.', timestamp: BASE_MS + 100 },
        ],
      };
      const first = await evaluateAndSettle(inputFor(workspace, errorAttempt, fake.runtime));
      expect(first).toMatchObject({ status: 'skipped', reason: 'final_assistant_error' });
      expect(decisions(workspace)).toEqual([]);

      const completed = turn(runId);
      completed.messages.splice(1, 0, errorAttempt.messages[1]);
      const second = await evaluateAndSettle(inputFor(workspace, completed, fake.runtime));
      expect(second).toMatchObject({ status: 'evaluated', pushback: 'sent' });
      expect(fake.calls).toHaveLength(1);
      expect(decisions(workspace)).toHaveLength(1);

      const repeatedCompletion = await evaluateAndSettle(inputFor(workspace, completed, fake.runtime));
      expect(repeatedCompletion).toMatchObject({ status: 'skipped', reason: 'turn_end_run_already_evaluated' });
      expect(fake.calls).toHaveLength(1);
      expect(decisions(workspace)).toHaveLength(1);
    } finally { removeWorkspace(workspace); }
  });

  it('writes no evaluation or ledger row for consecutive errored attempts', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const fake = fakeRuntime();
      const runId = 'run-consecutive-errors';
      const errorAttempt = {
        success: true,
        runId,
        messages: [
          { role: 'user', content: [{ type: 'text', text: '请写入 deliverable.txt' }], timestamp: BASE_MS },
          { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.', timestamp: BASE_MS + 100 },
        ],
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await evaluateAndSettle(inputFor(workspace, errorAttempt, fake.runtime));
        expect(result).toMatchObject({ status: 'skipped', reason: 'final_assistant_error' });
      }
      expect(fake.calls).toEqual([]);
      expect(decisions(workspace)).toEqual([]);
      expect(counter(workspace)).toBe(0);
    } finally { removeWorkspace(workspace); }
  });

  it('does not evaluate an aborted run even if the host marks the attempt successful', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const fake = fakeRuntime();
      const result = await evaluateAndSettle(inputFor(workspace, turn('run-aborted', { finalAborted: true, success: true }), fake.runtime));
      expect(result).toMatchObject({ status: 'skipped', reason: 'final_assistant_aborted' });
      expect(fake.calls).toEqual([]);
      expect(decisions(workspace)).toEqual([]);
    } finally { removeWorkspace(workspace); }
  });

  it.each([
    ['event trigger', { trigger: 'event' }, 'pushback_triggered_turn'],
    ['fixed PD audit label', { userText: P13 }, 'pushback_message_present'],
    ['unsuccessful agent end', { success: false }, 'agent_end_not_success'],
    ['final assistant tool call', { finalToolCall: true }, 'final_assistant_has_tool_call'],
    ['final assistant provider error', { finalError: true }, 'final_assistant_error'],
  ] as const)('does not evaluate on %s', async (_name, mutation, reason) => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const fake = fakeRuntime();
      const event = turn(`run-${reason}`, mutation as { userText?: string; success?: boolean; finalToolCall?: boolean });
      const input = inputFor(workspace, event, fake.runtime);
      const result = await evaluateTurnEndPolicies('trigger' in mutation ? { ...input, trigger: mutation.trigger } : input);
      expect(result).toMatchObject({ status: 'skipped', reason });
      expect(fake.calls).toEqual([]);
      expect(decisions(workspace)).toEqual([]);
    } finally { removeWorkspace(workspace); }
  });

  it('refuses dispatch when the original judgment cannot be committed and surfaces the ledger failure', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      workspace.connection.getDb().exec("CREATE TRIGGER fail_pushback BEFORE INSERT ON policy_decisions BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END");
      const fake = fakeRuntime();
      const result = await evaluateAndSettle(inputFor(workspace, turn('write-fails'), fake.runtime));
      expect(result.status).toBe('unavailable');
      expect(fake.calls).toHaveLength(0);
      expect(result.warnings.join(' ')).toContain('policy_ledger_write_failed');
      expect(readDegradedEnforcement(workspace.gov)).toMatchObject({ state: 'degraded', reason: 'turn_end_policy_ledger_write_failed' });
      expect(counter(workspace)).toBe(0);
    } finally { removeWorkspace(workspace); }
  });

  it('times out an unresolved settlement and retains one accepted delivery', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      vi.useFakeTimers();
      const runtime: TurnEndSystemRuntime = {
        captureSessionEventTarget: () => ({}),
        enqueueSessionEvent: () => ({ accepted: { ok: true }, settled: new Promise(() => {}) }),
      };
      const input = inputFor(workspace, turn('never-settles'), runtime);
      const result = await evaluateTurnEndPolicies(input);
      expect(result.pushback).toBe('sent');
      await vi.advanceTimersByTimeAsync(30001);
      await result.background;
      expect(result.warnings).toContain('pushback_settled:timeout');
      expect((await evaluateTurnEndPolicies(input)).reason).toBe('turn_end_run_already_evaluated');
      expect(decisions(workspace)).toHaveLength(1);
    } finally { vi.useRealTimers(); removeWorkspace(workspace); }
  });

  it.each([true, false])('missing settlement %s stops at five sent pushbacks in a session day and records pushback_cap_reached', async (noSettlement) => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const fake = fakeRuntime({ noSettlement });
      for (let index = 1; index <= 5; index += 1) await evaluateAndSettle(inputFor(workspace, turn(`run-cap-${index}`), fake.runtime));
      expect(fake.calls).toHaveLength(5);
      const sixth = await evaluateAndSettle(inputFor(workspace, turn('run-cap-6'), fake.runtime));
      expect(sixth.pushback).toBe('cap_reached');
      expect(fake.calls).toHaveLength(5);
      expect(String(decisions(workspace).at(-1)?.trace_json)).toContain('pushback_cap_reached');
    } finally { removeWorkspace(workspace); }
  });

  it('degrades to pushback_unavailable when runtime event functions are absent', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const result = await evaluateAndSettle(inputFor(workspace, turn('run-unavailable')));
      expect(result).toMatchObject({ status: 'evaluated', pushback: 'unavailable' });
      const rows = decisions(workspace);
      expect(rows).toHaveLength(1);
      expect(String(rows[0].trace_json)).toContain('pushback_unavailable');
      expect(rows[0]).toMatchObject({ conclusion: 'observe' });
    } finally { removeWorkspace(workspace); }
  });

  it.each(['enqueue_throw', 'receipt_missing', 'receipt_rejected'] as const)('retains unconfirmed delivery and quota after %s', async (failure) => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      let calls = 0;
      const runtime: TurnEndSystemRuntime = {
        captureSessionEventTarget: () => ({}),
        enqueueSessionEvent: () => {
          calls += 1;
          if (failure === 'enqueue_throw') throw new Error('enqueue exploded');
          if (failure === 'receipt_missing') return {};
          return { accepted: Promise.reject(new Error('receipt lost')) };
        },
      };
      const event = turn('run-unconfirmed');
      const input = inputFor(workspace, event, runtime);
      const result = await evaluateAndSettle(input);
      expect(result).toMatchObject({ status: 'evaluated', pushback: 'unavailable' });
      expect(result.warnings.join(' ')).toContain('pushback_outcome_unverified');
      const notes = evidenceNotes(workspace, decisions(workspace)[0]!);
      expect(notes).toContain('pushback_send_unverified');
      expect(notes).not.toContain('pushback_sent');
      expect(notes.some((note) => note.startsWith('pushback_failed:'))).toBe(false);
      expect(workspace.ledger.getTurnEndPushbackSend(`pd-pushback:${SESSION_KEY}:run-unconfirmed`)).toMatchObject({ status: 'reserved' });
      const replay = await evaluateAndSettle({ ...input, now: () => new Date(BASE_MS + 122_000) });
      expect(replay.reason).toBe('turn_end_run_already_evaluated');
      expect(workspace.ledger.getTurnEndPushbackSend(`pd-pushback:${SESSION_KEY}:run-unconfirmed`)).toMatchObject({ status: 'pending_verification' });
      expect(calls).toBe(1);
      expect(decisions(workspace)).toHaveLength(1);
    } finally { removeWorkspace(workspace); }
  });

  it('can release the quota when target capture fails before invoking enqueue', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const enqueueSessionEvent = vi.fn(() => ({ accepted: { ok: true } }));
      const runtime: TurnEndSystemRuntime = {
        captureSessionEventTarget: () => { throw new Error('capture failed'); }, enqueueSessionEvent,
      };
      const result = await evaluateAndSettle(inputFor(workspace, turn('run-no-invocation'), runtime));
      expect(result).toMatchObject({ status: 'evaluated', pushback: 'failed' });
      expect(enqueueSessionEvent).not.toHaveBeenCalled();
      expect(evidenceNotes(workspace, decisions(workspace)[0]!)).toContain('pushback_failed:capture failed');
      expect(workspace.ledger.getTurnEndPushbackSend(`pd-pushback:${SESSION_KEY}:run-no-invocation`)).toMatchObject({ status: 'failed' });
    } finally { removeWorkspace(workspace); }
  });

  it('does not send when verify after the last write satisfies the obligation', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      workspace.modeStore.declare({
        hostKind: 'openclaw',
        projectWorkspacePath: workspace.project,
        hostSessionId: SESSION,
        declaration: {
          version: 2,
          situation: { class: 'substantial', reason: 'verified the finished deliverable' },
          mode: 'plan',
          acts: {
            verify: {
              checks: [{ what: 'deliverable', how: 'read it back', result: 'pass' }],
              gaps: [],
              customAnswers: {
                criteria_checked: 'covered and uncovered items checked',
                prerequisites_checked: 'no missing prerequisite',
                untested_scope_stated: 'untested scope written',
              },
            },
          },
          decisionBasis: { principles: [], rationale: 'Verified the deliverable before ending the turn.' },
        },
        requiredCustomCheckIds: { verify: ['criteria_checked', 'prerequisites_checked', 'untested_scope_stated'] },
        now: new Date(BASE_MS + 1500),
      });
      const fake = fakeRuntime();
      const result = await evaluateAndSettle(inputFor(workspace, turn('run-satisfied'), fake.runtime));
      expect(result.pushback).toBe('none');
      expect(fake.calls).toEqual([]);
      expect(decisions(workspace)[0]).toMatchObject({ conclusion: 'satisfied' });
    } finally { removeWorkspace(workspace); }
  });

  it('evaluates but does not send for a read-only turn', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const fake = fakeRuntime();
      const result = await evaluateAndSettle(inputFor(workspace, turn('run-read', { write: false }), fake.runtime));
      expect(result).toMatchObject({ status: 'evaluated', pushback: 'none' });
      expect(fake.calls).toEqual([]);
      const rows = decisions(workspace);
      expect(rows).toHaveLength(1);
      expect(String(rows[0].trace_json)).toContain('policy_conclusion:not_triggered');
    } finally { removeWorkspace(workspace); }
  });

  // SPEC-PD-RULE-POLICY-IMPACT-001 D01/R1: the installed "交付前逐项核对" was a turn_end rule approved
  // with `block`. Its ledger rows said "block" and the Console counted them as intercepted calls, but
  // the hook runs after the reply is out: nothing was or could be intercepted. A level with no
  // execution branch here is not recorded as if it had acted; the rule keeps observing so the Owner
  // still sees the fact, and the row says which level was configured and that nothing was done.
  describe.each(['block', 'remind'] as const)('a turn_end rule approved with %s', (start) => {
    function seedIncompatible(workspace: Workspace) {
      return seedPolicy(workspace.connection, {
        ruleId: 'rule-turn-end', action: 'code_tool_hook_live_activate',
        enforcement: { start, escalateAfterReminders: null, waiverQuota: 0 },
        rewriteContent: rewrite,
      });
    }

    it('records the triggered turn as observe, names the configured level, and sends nothing', async () => {
      const workspace = createWorkspace();
      try {
        await seedIncompatible(workspace);
        const fake = fakeRuntime();
        const result = await evaluateAndSettle(inputFor(workspace, turn(`run-incompatible-${start}`), fake.runtime));
        expect(result).toMatchObject({ status: 'evaluated', pushback: 'none' });
        expect(fake.calls).toEqual([]);
        expect(fake.events).toEqual([]);
        const rows = decisions(workspace);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ rule_id: 'rule-turn-end', mode: 'live', conclusion: 'observe', expr_result: 'true', tool_call_id: `turn_end:run-incompatible-${start}` });
        const notes: unknown = JSON.parse(String(rows[0].trace_json)).notes;
        expect(notes).toEqual(expect.arrayContaining(['evaluation_point:turn_end', `enforcement_incompatible:${start}`, 'effective_action:none']));
        expect(notes).not.toContain('policy_conclusion:pushback');
        expect(String(rows[0].trace_json)).not.toContain('pushback_sent');
      } finally { removeWorkspace(workspace); }
    });

    it('still records a turn that did not trigger, with the same marker', async () => {
      const workspace = createWorkspace();
      try {
        await seedIncompatible(workspace);
        const fake = fakeRuntime();
        await evaluateAndSettle(inputFor(workspace, turn(`run-incompatible-read-${start}`, { write: false }), fake.runtime));
        expect(fake.calls).toEqual([]);
        const rows = decisions(workspace);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ conclusion: 'observe', expr_result: 'false' });
        expect(String(rows[0].trace_json)).toContain(`enforcement_incompatible:${start}`);
      } finally { removeWorkspace(workspace); }
    });
  });

  it('keeps acting on a level that can act: pushback is still sent and recorded as before', async () => {
    const workspace = createWorkspace();
    try {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
      const fake = fakeRuntime();
      const result = await evaluateAndSettle(inputFor(workspace, turn('run-compatible'), fake.runtime));
      expect(result).toMatchObject({ status: 'evaluated', pushback: 'sent' });
      expect(fake.calls).toHaveLength(1);
      const rows = decisions(workspace);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ conclusion: 'observe' });
      expect(String(rows[0].trace_json)).not.toContain('enforcement_incompatible:');
      expect(evidenceNotes(workspace, rows[0]!)).toContain('pushback_sent');
    } finally { removeWorkspace(workspace); }
  });

  // SPEC-PD-RULE-POLICY-IMPACT-001 T04: a pushback is reserved in the state store before it is
  // sent. The reservation holds the day's cap and the one-per-turn rule across processes, and is
  // the durable trace of a send whose ledger row was never written.
  describe('pushback reservations', () => {
    const AT = BASE_MS + 2000;
    const AT_ISO = new Date(AT).toISOString();
    const DAY_START = '2026-01-05T00:00:00.000Z';
    const SETTLED_OK = Promise.resolve({ status: 'completed', terminalOutcome: { status: 'ok' }, executionStarted: true });
    const NEVER = new Promise(() => {});

    /** A runtime whose admission and settlement the test holds in its own hand. */
    function controlledRuntime(options: { admission?: Promise<{ ok: boolean; error?: string }>; settled?: PromiseLike<unknown> } = {}) {
      const calls: string[] = [];
      const runtime: TurnEndSystemRuntime = {
        captureSessionEventTarget: () => ({ generation: 1 }),
        enqueueSessionEvent: () => {
          calls.push('enqueue');
          return { accepted: options.admission ?? Promise.resolve({ ok: true }), settled: options.settled, cancel: () => undefined };
        },
      };
      return { runtime, calls };
    }

    function sends(workspace: Workspace): Record<string, unknown>[] {
      return workspace.connection.getDb().prepare('SELECT * FROM policy_pushback_sends ORDER BY rowid').all() as Record<string, unknown>[];
    }

    function pushbackKeyOf(runId: string): string {
      return `pd-pushback:${SESSION_KEY}:${runId}`;
    }

    function inputAt(workspace: Workspace, event: unknown, systemRuntime: TurnEndSystemRuntime, at: number) {
      return { ...inputFor(workspace, event, systemRuntime), now: () => new Date(at) };
    }

    /** The state a process leaves when it dies after taking a turn's slot. */
    function silentReservation(workspace: Workspace, runId: string, at: number) {
      return workspace.ledger.reserveTurnEndPushback({
        pushbackKey: pushbackKeyOf(runId), hostKind: 'openclaw', projectWorkspacePath: workspace.project, hostSessionId: SESSION,
        dayStart: DAY_START, ruleId: 'rule-turn-end', activationId: 'act-rule-turn-end', cap: 5,
      }, new Date(at));
    }

    async function seedLive(workspace: Workspace) {
      await seedTurnPolicy(workspace, 'code_tool_hook_live_activate');
    }

    async function seedSecondObserve(workspace: Workspace) {
      await seedPolicy(workspace.connection, {
        ruleId: 'rule-second-observe', action: 'code_tool_hook_live_activate',
        enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
        rewriteContent: rewrite,
      });
    }

    it('commits both original judgments and counts before dispatch, even if the accepted send never settles', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        await seedSecondObserve(workspace);
        let beforeSend = false;
        const fake = controlledRuntime({ settled: NEVER });
        const runtime: TurnEndSystemRuntime = {
          ...fake.runtime,
          captureSessionEventTarget: () => {
            const rows = decisions(workspace);
            expect(rows.map((row) => row.rule_id).sort()).toEqual(['rule-second-observe', 'rule-turn-end']);
            expect(workspace.connection.getDb().prepare('SELECT SUM(applicable_count) AS n FROM policy_session_counters').get()).toEqual({ n: 2 });
            expect(sends(workspace)).toMatchObject([{ status: 'reserved' }]);
            beforeSend = true;
            return { generation: 1 };
          },
        };
        const input = inputFor(workspace, turn('run-accepted'), runtime);
        const result = await evaluateTurnEndPolicies(input);
        expect(beforeSend).toBe(true);
        expect(result.pushback).toBe('sent');
        const rows = decisions(workspace);
        expect(rows).toHaveLength(2);
        const sender = rows.find((row) => row.rule_id === 'rule-turn-end')!;
        const observer = rows.find((row) => row.rule_id === 'rule-second-observe')!;
        expect(sends(workspace)).toMatchObject([{
          pushback_key: pushbackKeyOf('run-accepted'), host_kind: 'openclaw', project_workspace_path: workspace.project, host_session_id: SESSION,
          day_start: DAY_START, rule_id: 'rule-turn-end', activation_id: 'act-rule-turn-end', decision_id: sender.decision_id,
          status: 'accepted', detail: null, created_at: AT_ISO, updated_at: AT_ISO,
        }]);
        expect(String(sender.trace_json)).not.toContain('pushback_sent');
        expect(evidenceNotes(workspace, sender)).toContain('pushback_sent');
        expect(evidenceNotes(workspace, observer)).not.toContain('pushback_sent');
        expect((await evaluateTurnEndPolicies(input)).reason).toBe('turn_end_run_already_evaluated');
        expect(fake.calls).toEqual(['enqueue']);
        expect(decisions(workspace)).toEqual(rows);
      } finally { removeWorkspace(workspace); }
    });

    it('rolls back all original judgments, counters and the reservation if another verdict cannot be inserted', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        await seedSecondObserve(workspace);
        workspace.connection.getDb().exec(`CREATE TRIGGER fail_second_verdict BEFORE INSERT ON policy_decisions
          WHEN (SELECT COUNT(*) FROM policy_decisions) = 1
          BEGIN SELECT RAISE(ABORT, 'second verdict unavailable'); END`);
        const fake = controlledRuntime({ settled: SETTLED_OK });
        const result = await evaluateAndSettle(inputFor(workspace, turn('run-partial-failure'), fake.runtime));
        expect(result.status).toBe('unavailable');
        expect(fake.calls).toEqual([]);
        expect(decisions(workspace)).toEqual([]);
        expect(sends(workspace)).toEqual([]);
        expect(workspace.connection.getDb().prepare('SELECT COUNT(*) AS n FROM policy_session_counters').get()).toEqual({ n: 0 });
      } finally { removeWorkspace(workspace); }
    });

    it('records a settled pushback as settled and never repeats it', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        const fake = controlledRuntime({ settled: SETTLED_OK });
        const input = inputFor(workspace, turn('run-settled'), fake.runtime);
        expect((await evaluateAndSettle(input)).pushback).toBe('sent');
        expect(sends(workspace)).toMatchObject([{ status: 'settled', detail: 'pushback_settled:completed:ok' }]);
        const rows = decisions(workspace);
        expect(rows).toHaveLength(1);
        expect(evidenceNotes(workspace, rows[0]!)).toEqual(expect.arrayContaining(['pushback_sent', 'pushback_settled:completed:ok']));
        // A settled pushback says the follow-up turn ended, not that the rule was followed.
        expect(rows[0]).toMatchObject({ conclusion: 'observe' });

        const again = await evaluateAndSettle(input);
        expect(again).toMatchObject({ status: 'skipped', reason: 'turn_end_run_already_evaluated', pushback: 'none' });
        expect(fake.calls).toEqual(['enqueue']);
        expect(decisions(workspace)).toHaveLength(1);
        expect(sends(workspace)).toHaveLength(1);
      } finally { removeWorkspace(workspace); }
    });

    it('keeps an accepted pushback whose receipt has no settlement as accepted', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        const fake = controlledRuntime();
        const result = await evaluateAndSettle(inputFor(workspace, turn('run-no-receipt'), fake.runtime));
        expect(result.pushback).toBe('sent');
        expect(sends(workspace)).toMatchObject([{ status: 'accepted', detail: 'pushback_settled:missing' }]);
        expect(evidenceNotes(workspace, decisions(workspace)[0]!)).toEqual(expect.arrayContaining(['pushback_sent', 'pushback_settled:missing']));
      } finally { removeWorkspace(workspace); }
    });

    it('T24 never infers a follow-up from an unrelated run or a late, unbound settlement', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        vi.useFakeTimers();
        let late!: (value: unknown) => void;
        const first = controlledRuntime({ settled: new Promise(resolve => { late = resolve; }) });
        const second = controlledRuntime({ settled: Promise.resolve({
          status: 'completed', executionStarted: true, terminalOutcome: { status: 'ok' },
          agentId: 'other-agent', runId: 'other-run', result: 'tests passed',
        }) });
        const results = await Promise.all([
          evaluateTurnEndPolicies(inputFor(workspace, turn('run-late'), first.runtime)),
          evaluateTurnEndPolicies(inputFor(workspace, turn('run-second'), second.runtime)),
        ]);
        await vi.advanceTimersByTimeAsync(30001);
        await Promise.all(results.map(r => r.background));
        late({ status: 'completed', executionStarted: true, terminalOutcome: { status: 'ok' }, runId: 'other-run' });
        await vi.advanceTimersByTimeAsync(1);
        await evaluateAndSettle(inputFor(workspace, turn('run-late'), second.runtime));
        expect(first.calls).toEqual(['enqueue']);
        expect(second.calls).toEqual(['enqueue']);
        const rows = sends(workspace);
        expect(rows).toHaveLength(2);
        expect(rows).toEqual(expect.arrayContaining([
          expect.objectContaining({ status: 'accepted', detail: 'pushback_settled:timeout' }),
          expect.objectContaining({ status: 'settled', detail: 'pushback_settled:completed:ok' }),
        ]));
        expect(JSON.stringify(rows)).not.toMatch(/other-agent|other-run|tests passed/);
      } finally { vi.useRealTimers(); removeWorkspace(workspace); }
    });

    it('keeps a timed-out settlement as accepted and names the timeout', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        vi.useFakeTimers();
        const fake = controlledRuntime({ settled: NEVER });
        const result = await evaluateTurnEndPolicies(inputFor(workspace, turn('run-timeout'), fake.runtime));
        expect(sends(workspace)).toMatchObject([{ status: 'accepted', detail: null }]);
        await vi.advanceTimersByTimeAsync(30001);
        await result.background;
        expect(sends(workspace)).toMatchObject([{ status: 'accepted', detail: 'pushback_settled:timeout' }]);
        expect(evidenceNotes(workspace, decisions(workspace)[0]!)).toEqual(expect.arrayContaining(['pushback_sent', 'pushback_settled:timeout']));
      } finally { vi.useRealTimers(); removeWorkspace(workspace); }
    });

    it('frees the slot of a refused send: it is recorded as failed and does not use up the day', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        const refusing = controlledRuntime({ admission: Promise.resolve({ ok: false, error: 'admission refused' }) });
        for (let index = 1; index <= 5; index += 1) {
          expect((await evaluateAndSettle(inputFor(workspace, turn(`run-refused-${index}`), refusing.runtime))).pushback).toBe('failed');
        }
        expect(sends(workspace)).toHaveLength(5);
        expect(sends(workspace).every((send) => send.status === 'failed' && send.detail === 'admission refused')).toBe(true);
        expect(evidenceNotes(workspace, decisions(workspace)[0]!)).toContain('pushback_failed:admission refused');
        expect(evidenceNotes(workspace, decisions(workspace)[0]!)).not.toContain('pushback_sent');

        const accepting = controlledRuntime({ settled: SETTLED_OK });
        expect((await evaluateAndSettle(inputFor(workspace, turn('run-after-refusals'), accepting.runtime))).pushback).toBe('sent');
      } finally { removeWorkspace(workspace); }
    });

    it('counts each accepted but not settled pushback and stops the sixth turn of the day', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        const slow = controlledRuntime({ settled: NEVER });
        for (let index = 1; index <= 5; index += 1) {
          expect((await evaluateTurnEndPolicies(inputFor(workspace, turn(`run-cap-pending-${index}`), slow.runtime))).pushback).toBe('sent');
        }
        // The original rows already exist, and the linked receipts count just once.
        expect(decisions(workspace)).toHaveLength(5);
        const sixth = await evaluateAndSettle(inputFor(workspace, turn('run-cap-pending-6'), slow.runtime));
        expect(sixth.pushback).toBe('cap_reached');
        expect(slow.calls).toHaveLength(5);
        expect(sends(workspace)).toHaveLength(5);
        expect(sends(workspace).at(-1)?.pushback_key).toBe(pushbackKeyOf('run-cap-pending-5'));
      } finally { removeWorkspace(workspace); }
    });

    it('lets a replay inside the sending window stand down without sending or duplicating the judgment', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        const slow = controlledRuntime({ settled: NEVER });
        const input = inputFor(workspace, turn('run-in-flight'), slow.runtime);
        expect((await evaluateTurnEndPolicies(input)).pushback).toBe('sent');

        const replay = await evaluateAndSettle(input);
        expect(replay).toMatchObject({ status: 'skipped', reason: 'turn_end_run_already_evaluated' });
        expect(slow.calls).toEqual(['enqueue']);
        expect(decisions(workspace)).toHaveLength(1);
        expect(sends(workspace)).toMatchObject([{ status: 'accepted', detail: null }]);
      } finally { removeWorkspace(workspace); }
    });

    it('records a pushback whose sender died before reporting as unverified, and keeps it against the cap', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        expect(silentReservation(workspace, 'run-silent', AT - 2 * 60_000)).toEqual({ ok: true });
        const fake = controlledRuntime({ settled: SETTLED_OK });

        const replay = await evaluateAndSettle(inputAt(workspace, turn('run-silent'), fake.runtime, AT));
        expect(replay).toMatchObject({ status: 'skipped', reason: 'turn_end_legacy_reservation', pushback: 'none' });
        expect(replay.warnings).toContain('pushback_original_evaluation_missing');
        expect(fake.calls).toEqual([]);
        expect(sends(workspace)).toMatchObject([{ status: 'pending_verification', detail: null }]);
        // Older interrupted reservations carry no original evaluation. Do not fabricate it.
        expect(decisions(workspace)).toEqual([]);

        // Nobody knows it was not sent, so it still uses up one of the day's five.
        for (let index = 1; index <= 4; index += 1) {
          expect((await evaluateAndSettle(inputAt(workspace, turn(`run-after-silent-${index}`), fake.runtime, AT))).pushback).toBe('sent');
        }
        expect((await evaluateAndSettle(inputAt(workspace, turn('run-after-silent-5'), fake.runtime, AT))).pushback).toBe('cap_reached');
        expect(fake.calls).toHaveLength(4);
      } finally { removeWorkspace(workspace); }
    });

    it('keeps an accepted legacy receipt but never fabricates its missing original judgment', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        const silentAt = new Date(AT - 2 * 60_000);
        silentReservation(workspace, 'run-accepted-silent', AT - 2 * 60_000);
        workspace.ledger.recordTurnEndPushbackOutcome(pushbackKeyOf('run-accepted-silent'), { status: 'accepted', detail: 'pushback_settled:timeout' }, silentAt);
        const fake = controlledRuntime({ settled: SETTLED_OK });

        const replay = await evaluateAndSettle(inputAt(workspace, turn('run-accepted-silent'), fake.runtime, AT));
        expect(replay).toMatchObject({ status: 'skipped', reason: 'turn_end_legacy_reservation', pushback: 'none' });
        expect(replay.warnings).toContain('pushback_original_evaluation_missing');
        expect(fake.calls).toEqual([]);
        expect(decisions(workspace)).toEqual([]);
        expect(sends(workspace)).toMatchObject([{ status: 'accepted', detail: 'pushback_settled:timeout', updated_at: silentAt.toISOString() }]);
      } finally { removeWorkspace(workspace); }
    });

    it('gives each session its own five, and keeps a used-up session capped', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        const fake = controlledRuntime({ settled: SETTLED_OK });
        for (let index = 1; index <= 5; index += 1) {
          expect((await evaluateAndSettle(inputFor(workspace, turn(`run-cap-a-${index}`), fake.runtime))).pushback).toBe('sent');
        }
        const other = { ...inputFor(workspace, turn('run-cap-b-1'), fake.runtime), hostSessionId: 'turn-end-other-session', sessionKey: 'agent:main:turn-end-other-session' };
        expect((await evaluateAndSettle(other)).pushback).toBe('sent');
        expect(sends(workspace).filter((send) => send.host_session_id === 'turn-end-other-session')).toHaveLength(1);
        expect((await evaluateAndSettle(inputFor(workspace, turn('run-cap-a-6'), fake.runtime))).pushback).toBe('cap_reached');
        expect(fake.calls).toHaveLength(6);
      } finally { removeWorkspace(workspace); }
    });

    it('takes no slot for a turn that must not be evaluated, such as the pushback turn itself', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        const fake = controlledRuntime({ settled: SETTLED_OK });
        const input = inputFor(workspace, turn('run-self-triggered'), fake.runtime);
        expect((await evaluateAndSettle({ ...input, trigger: 'event' })).reason).toBe('pushback_triggered_turn');
        expect(fake.calls).toEqual([]);
        expect(sends(workspace)).toEqual([]);
        expect(decisions(workspace)).toEqual([]);
      } finally { removeWorkspace(workspace); }
    });

    it('does not spend quota or send when no original verdict can be written', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        workspace.connection.getDb().exec("CREATE TRIGGER fail_pushback BEFORE INSERT ON policy_decisions BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END");
        const fake = controlledRuntime({ settled: SETTLED_OK });
        const results: string[] = [];
        for (let index = 1; index <= 5; index += 1) {
          results.push((await evaluateAndSettle(inputFor(workspace, turn(`run-no-row-${index}`), fake.runtime))).pushback);
        }
        expect(results).toEqual(['unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable']);
        expect((await evaluateAndSettle(inputFor(workspace, turn('run-no-row-6'), fake.runtime))).pushback).toBe('unavailable');
        expect(fake.calls).toHaveLength(0);
        expect(decisions(workspace)).toEqual([]);
        expect(sends(workspace)).toEqual([]);
      } finally { removeWorkspace(workspace); }
    });

    it('sends nothing when the slot cannot be taken, says so, and still records the verdict', async () => {
      const workspace = createWorkspace();
      try {
        await seedLive(workspace);
        // The table exists once anything reserved; this one failed, so it uses no quota.
        silentReservation(workspace, 'run-warmup', AT - 3 * 60_000);
        workspace.ledger.recordTurnEndPushbackOutcome(pushbackKeyOf('run-warmup'), { status: 'failed' }, new Date(AT - 3 * 60_000));
        workspace.connection.getDb().exec("CREATE TRIGGER fail_reservation BEFORE INSERT ON policy_pushback_sends BEGIN SELECT RAISE(ABORT, 'sends unavailable'); END");
        const fake = controlledRuntime({ settled: SETTLED_OK });

        const result = await evaluateAndSettle(inputFor(workspace, turn('run-no-slot'), fake.runtime));
        expect(result.pushback).toBe('unavailable');
        expect(fake.calls).toEqual([]);
        expect(result.outcomes[0]?.notes).toContain('pushback_reservation_failed:sends unavailable');
        expect(readDegradedEnforcement(workspace.gov)).toMatchObject({ state: 'degraded', reason: 'turn_end_pushback_reservation_failed' });
        expect(decisions(workspace)).toHaveLength(1);
      } finally { removeWorkspace(workspace); }
    });
  });
});
