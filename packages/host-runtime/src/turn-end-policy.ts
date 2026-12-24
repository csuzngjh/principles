/**
 * OpenClaw turn_end RulePolicy evaluation and pushback delivery.
 *
 * The original agent turn has already ended when this runs. The hook may wait
 * for event admission (`accepted`) because that is normally immediate, but it
 * must never wait for the pushed turn's settlement (`settled`). Settlement is
 * observed on the returned background promise. The complete immutable evaluation
 * batch is committed before dispatch; the receipt evolves independently.
 *
 * A pushback is reserved in the state store before it is sent. The reservation
 * is what holds the day's cap and the one-pushback-per-turn rule, so they hold
 * across processes; nothing is counted in memory. From the reservation on, a
 * crash leaves a durable trace of the pushback instead of losing it.
 */
import { SqliteActivationSafetyStore, SqliteConnection, type GovernanceHostKind } from '@principles/core/runtime';
import {
  analyzeTurnEndMessages,
  checkPolicyEnforcementCompatibility,
  effectiveExemptPrefixes,
  evaluateTurnEndPolicy,
  referencedFactIds,
  renderTurnEndPushbackMessage,
  turnHasWritesFactValue,
  type PolicyEvaluation,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import type { ToolSemanticRegistry } from '@principles/core/runtime/internalization/tool-semantic-registry';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { recordDegradedEnforcement } from './degraded-enforcement-marker.js';
import { effectiveChallengerSourceStatus, loadActivePolicies, type ActivePolicy } from './rule-policy-active.js';
import { evaluateRuleActivation } from './rule-activation-evaluability.js';
import { BUILTIN_EXEMPT_PREFIXES, defaultExemptPrefixes } from './rule-policy-host-defaults.js';
import { loadModeStateFact } from './mode-state-facts.js';
import { recognizeCodeModeWriteCalls } from './turn-end-code-mode-write-recognizer.js';

const PUSHBACK_LABEL_PREFIX = '【PD 审计 · 来自 Principles Disciple';
const DAILY_PUSHBACK_CAP = 5;
const MAX_REASON = 300;

type Recognizer = typeof recognizeCodeModeWriteCalls;
type LedgerConclusion = 'unknown' | 'satisfied' | 'waived' | 'observe' | 'remind' | 'block';

export interface TurnEndAgentEndEvent {
  readonly success?: unknown;
  readonly messages?: unknown;
  readonly runId?: unknown;
}

export interface TurnEndEnqueueReceipt {
  readonly accepted?: PromiseLike<{ readonly ok: boolean; readonly error?: string }> | { readonly ok: boolean; readonly error?: string };
  readonly settled?: PromiseLike<unknown> | unknown;
  readonly cancel?: unknown;
}

export interface TurnEndSystemRuntime {
  readonly captureSessionEventTarget?: (agentId: string, sessionKey: string) => Promise<unknown> | unknown;
  readonly enqueueSessionEvent?: (text: string, options: {
    readonly agentId: string;
    readonly sessionKey: string;
    readonly expectedTarget?: unknown;
  }) => TurnEndEnqueueReceipt;
}

export interface EvaluateTurnEndPoliciesInput {
  /** Governance workspace directory (the directory whose `.pd/state.db` is authoritative). */
  readonly workspaceDir: string;
  /** Host project workspace used for path normalization and decision attribution. */
  readonly projectRoot?: string;
  readonly hostKind?: GovernanceHostKind;
  readonly hostSessionId: string;
  readonly agentId: string;
  readonly sessionKey: string;
  readonly event: TurnEndAgentEndEvent;
  readonly trigger?: unknown;
  readonly toolSemantics: ToolSemanticRegistry;
  readonly systemRuntime?: TurnEndSystemRuntime;
  readonly locale?: 'zh-CN' | 'en';
  readonly platform?: string;
  readonly now?: () => Date;
  readonly recognizeCodeModeWrite?: Recognizer;
}

export interface TurnEndPolicyOutcome {
  readonly ruleId: string;
  readonly activationId: string;
  readonly mode: ActivePolicy['mode'];
  readonly conclusion: PolicyEvaluation['conclusion'];
  readonly reason: string;
  readonly notes: readonly string[];
}

export interface TurnEndPolicyRun {
  readonly status: 'evaluated' | 'skipped' | 'unavailable';
  readonly reason?: string;
  readonly outcomes: readonly TurnEndPolicyOutcome[];
  readonly warnings: readonly string[];
  readonly pushback: 'none' | 'would_send' | 'sent' | 'failed' | 'cap_reached' | 'unavailable';
  /** Test/producer visibility only. Production callers deliberately do not await it. */
  readonly background: Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bounded(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value);
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON) || 'unknown';
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('\n');
}

function lastUserText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isRecord(message) && message.role === 'user') return textOfContent(message.content);
  }
  return '';
}

function finalAssistant(messages: readonly unknown[]): Record<string, unknown> | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isRecord(message) && message.role === 'assistant') return message;
  }
  return null;
}

function finalAssistantHasToolCall(messages: readonly unknown[]): boolean {
  const message = finalAssistant(messages);
  return message !== null && Array.isArray(message.content) && message.content.some((block) => isRecord(block) && block.type === 'toolCall');
}

function finalAssistantHasError(messages: readonly unknown[]): boolean {
  return finalAssistant(messages)?.stopReason === 'error';
}

function finalAssistantWasAborted(messages: readonly unknown[]): boolean {
  return finalAssistant(messages)?.stopReason === 'aborted';
}

function exactTurnEndPolicy(active: ActivePolicy): boolean {
  return active.policy.appliesTo.length === 1 && active.policy.appliesTo[0] === 'turn_end';
}

function factsSnapshot(active: ActivePolicy, facts: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const id of referencedFactIds(active.policy)) {
    if (Object.hasOwn(facts, id)) snapshot[id] = facts[id];
  }
  // `freshAfter` is not part of the boolean trigger expression, but it is the
  // decisive timebase of this evaluation point and is a catalog fact. Keeping
  // it in the snapshot makes later ledger review self-contained.
  if (Object.hasOwn(facts, 'session.lastWriteAt')) snapshot['session.lastWriteAt'] = facts['session.lastWriteAt'];
  return snapshot;
}

function storedConclusion(conclusion: PolicyEvaluation['conclusion']): LedgerConclusion {
  // The ledger CHECK has no turn_end-specific conclusions. The real conclusion
  // is preserved in trace notes; observe is the closest non-enforcing value.
  if (conclusion === 'pushback' || conclusion === 'not_triggered') return 'observe';
  return conclusion;
}

function dayStartIso(now: Date): string {
  return `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
}

type PushbackOutcome = Parameters<SqliteDecisionLedgerStore['recordTurnEndPushbackOutcome']>[1];

/**
 * How long a pushback reservation belongs to the invocation that took it. It covers the
 * admission wait and the settlement wait. A replay can mark an expired, still
 * silent reservation as unverified, without writing or rewriting a verdict.
 */
const PUSHBACK_SEND_IN_FLIGHT_MS = 60_000;

/** Runs one ledger step on a short-lived writable connection. A failure is returned, never thrown. */
function withLedger<T>(
  workspaceDir: string,
  body: (ledger: SqliteDecisionLedgerStore) => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string } {
  let connection: SqliteConnection | null = null;
  try {
    connection = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: false });
    return { ok: true, value: body(new SqliteDecisionLedgerStore(connection)) };
  } catch (error: unknown) {
    return { ok: false, reason: bounded(error) };
  } finally {
    try {
      connection?.close();
    } catch {
      // Ledger close failure cannot affect the already-finished agent turn.
    }
  }
}

function decisionInput(input: {
  readonly active: ActivePolicy;
  readonly evaluation: PolicyEvaluation;
  readonly hostKind: GovernanceHostKind;
  readonly projectRoot: string;
  readonly hostSessionId: string;
  readonly toolCallId: string;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly notes: readonly string[];
}): Parameters<SqliteDecisionLedgerStore['recordApplicable']>[0] {
  return {
    ruleId: input.active.ruleId,
    ruleLineageId: input.active.ruleLineageId,
    artifactId: input.active.artifactId,
    activationId: input.active.activationId,
    mode: input.active.mode,
    hostKind: input.hostKind,
    projectWorkspacePath: input.projectRoot,
    hostSessionId: input.hostSessionId,
    toolCallId: input.toolCallId,
    exprResult: input.evaluation.exprResult,
    conclusion: storedConclusion(input.evaluation.conclusion),
    missing: { acts: [...input.evaluation.missing.acts], customChecks: [...input.evaluation.missing.customChecks] },
    trace: {
      ...input.evaluation.trace,
      notes: [...input.evaluation.trace.notes, ...input.notes],
    },
    facts: factsSnapshot(input.active, input.facts),
    advisoryDelivered: false,
  };
}

/** The turn's slot and the clock its records are written under. */
interface PushbackSlotContext {
  readonly workspaceDir: string;
  readonly pushbackKey: string;
  readonly now: Date;
}

/** Returns the reason when the outcome could not be recorded; the reservation then still counts. */
function recordPushbackOutcome(
  context: PushbackSlotContext,
  outcome: { readonly status: PushbackOutcome['status']; readonly detail?: string | null },
): string | null {
  const recorded = withLedger(context.workspaceDir, (ledger) => ledger.recordTurnEndPushbackOutcome(context.pushbackKey, outcome, context.now));
  if (!recorded.ok) return recorded.reason;
  return recorded.value ? null : 'reservation_missing';
}

function flagPushbackUnverified(context: PushbackSlotContext): string | null {
  const reservedBefore = new Date(context.now.getTime() - PUSHBACK_SEND_IN_FLIGHT_MS).toISOString();
  const flagged = withLedger(context.workspaceDir, (ledger) => ledger.flagTurnEndPushbackUnverified(context.pushbackKey, reservedBefore, context.now));
  return flagged.ok ? null : flagged.reason;
}

function settledNote(settled: unknown): string {
  if (!isRecord(settled)) return 'pushback_settled:unparseable';
  const status = typeof settled.status === 'string' && /^[a-z_]{1,40}$/.test(settled.status) ? settled.status : 'unknown';
  const terminal = isRecord(settled.terminalOutcome) && typeof settled.terminalOutcome.status === 'string' ? settled.terminalOutcome.status : undefined;
  if (terminal !== undefined && !/^[a-z_]{1,40}$/.test(terminal)) return 'pushback_settled:unparseable';
  if (settled.executionStarted === false) return 'pushback_settled:not_started';
  const error = typeof settled.error === 'string' ? ':error' : '';
  return `pushback_settled:${status}${terminal === undefined ? '' : `:${terminal}`}${error}`.slice(0, MAX_REASON);
}

// A host may accept without ever settling. Close the in-flight slot while
// retaining the accepted send as a single, explicitly unverified outcome.
interface SettlementRead {
  /** `settled` when the host reported how the pushed turn ended; else the send is only known as accepted. */
  readonly status: 'settled' | 'accepted';
  readonly note: string;
}

async function settlementRead(receipt: TurnEndEnqueueReceipt): Promise<SettlementRead> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsettled = (note: string): SettlementRead => ({ status: 'accepted', note });
  try {
    return await Promise.race([
      Promise.resolve(receipt.settled).then(
        (value): SettlementRead => {
          const note = settledNote(value);
          return { status: note === 'pushback_settled:unparseable' ? 'accepted' : 'settled', note };
        },
        (error: unknown): SettlementRead => unsettled(`pushback_settled:failed:${bounded(error)}`.slice(0, MAX_REASON)),
      ),
      new Promise<SettlementRead>((resolve) => {
        timer = setTimeout(() => resolve(unsettled('pushback_settled:timeout')), 30000);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function skipped(reason: string, warnings: readonly string[] = []): TurnEndPolicyRun {
  return { status: 'skipped', reason, outcomes: [], warnings, pushback: 'none', background: Promise.resolve() };
}

/** Evaluate active exact turn_end rules for one OpenClaw agent_end payload. Never throws for host/data failures. */
export async function evaluateTurnEndPolicies(input: EvaluateTurnEndPoliciesInput): Promise<TurnEndPolicyRun> {
  const warnings: string[] = [];
  const outcomes: TurnEndPolicyOutcome[] = [];
  const clockNow = (): Date => input.now?.() ?? new Date();
  const now = clockNow();
  const hostKind = input.hostKind ?? 'openclaw';
  const projectRoot = input.projectRoot ?? input.workspaceDir;
  const backgroundTasks: Promise<void>[] = [];

  let connection: SqliteConnection | null = null;
  let candidates: ActivePolicy[];
  try {
    connection = new SqliteConnection({ workspaceDir: input.workspaceDir, readonly: true, bootstrapIfMissing: false });
    // Cheap existence probe only: it is never a trust decision. The candidate
    // below still goes through loadActivePolicies, whose activation-decision
    // binding, digest verification and policy validation are the enforcement path.
    const possible: unknown = connection.getDb().prepare(`
      SELECT 1
      FROM activations a
      JOIN pi_artifacts p ON p.artifact_id = a.artifact_id
      WHERE a.channel = 'code_tool_hook' AND a.deactivated_at IS NULL
        AND a.action IN ('code_tool_hook_live_activate', 'code_tool_hook_shadow_activate', 'code_tool_hook_challenger_activate')
        AND p.content_json LIKE '%turn_end%'
      LIMIT 1
    `).get();
    if (possible === undefined) {
      try {
        connection.close();
      } catch {
        // Non-fatal by design.
      }
      return skipped('no_turn_end_rules', warnings);
    }
    const loaded = loadActivePolicies(connection);
    const challengerSafety = new SqliteActivationSafetyStore(connection);
    for (const fault of loaded.faults) warnings.push(`turn_end_policy_load_fault:${fault.activationId}:${fault.reason}`);
    candidates = loaded.active.filter((active) => {
      if (!exactTurnEndPolicy(active)) return false;
      if (active.mode === 'challenger' && effectiveChallengerSourceStatus(challengerSafety, active.activationId) !== 'current') return false;
      // Do not create a second trust decision: reuse the operator/production
      // digest-binding evaluator before this activation can influence a turn.
      const evaluable = evaluateRuleActivation((connection as SqliteConnection).getDb(), active.activationId, active.artifactId);
      if (!evaluable.evaluable) warnings.push(`turn_end_activation_not_evaluable:${active.activationId}:${evaluable.reason}`);
      return evaluable.evaluable;
    });
  } catch (error: unknown) {
    try {
      connection?.close();
    } catch {
      // Non-fatal by design.
    }
    return { status: 'unavailable', reason: `turn_end_policy_load_failed:${bounded(error)}`, outcomes, warnings, pushback: 'none', background: Promise.resolve() };
  }

  if (candidates.length === 0) {
    try {
      connection.close();
    } catch {
      // Non-fatal by design.
    }
    return skipped('no_turn_end_rules', warnings);
  }

  try {
    if (input.event.success !== true) return skipped('agent_end_not_success', warnings);
    if (input.trigger === 'event') return skipped('pushback_triggered_turn', warnings);
    const messages = Array.isArray(input.event.messages) ? input.event.messages : [];
    if (lastUserText(messages).includes(PUSHBACK_LABEL_PREFIX)) return skipped('pushback_message_present', warnings);
    if (finalAssistantHasError(messages)) return skipped('final_assistant_error', warnings);
    if (finalAssistantWasAborted(messages)) return skipped('final_assistant_aborted', warnings);
    if (finalAssistantHasToolCall(messages)) return skipped('final_assistant_has_tool_call', warnings);
    if (typeof input.event.runId !== 'string' || input.event.runId.trim().length === 0) return skipped('turn_end_run_id_missing', warnings);

    const {runId} = input.event;
    const toolCallId = `turn_end:${runId}`;
    const modeState = loadModeStateFact({
      governanceDb: connection,
      projectRoot,
      hostKind,
      hostSessionId: input.hostSessionId,
      governanceWorkspaceDir: input.workspaceDir,
      pdBin: null,
      ruleIds: candidates.map((candidate) => candidate.ruleId),
      platform: input.platform ?? process.platform,
    });

    let pushback: TurnEndPolicyRun['pushback'] = 'none';
    const pushbackKey = `pd-pushback:${input.sessionKey}:${runId}`;
    const decisions: ReturnType<typeof decisionInput>[] = [];
    const system = input.systemRuntime;
    let selected: { index: number; active: ActivePolicy; notes: string[] } | null = null;

    for (const active of candidates) {
      const exemptions = effectiveExemptPrefixes(active.policy, {
        builtin: BUILTIN_EXEMPT_PREFIXES,
        hostDefault: defaultExemptPrefixes(hostKind),
      });
      const analysis = analyzeTurnEndMessages({
        messages,
        toolSemantics: input.toolSemantics,
        projectRoot,
        platform: input.platform ?? process.platform,
        effectiveExemptPrefixes: exemptions,
        recognizeCodeModeWrite: input.recognizeCodeModeWrite ?? recognizeCodeModeWriteCalls,
      });
      const facts: Record<string, unknown> = {
        'turn.hasWrites': turnHasWritesFactValue(analysis),
        'session.lastWriteAt': analysis.latestWriteCompletedAt ?? { unknown: true, reason: 'write_completion_time_unavailable' },
      };
      // A level with no execution branch once the turn has ended (block, remind) is refused
      // instead of being recorded as if it had acted: the reply is already out and nothing can
      // be intercepted. The rule keeps observing, so the Owner sees the fact and what to change.
      const configuredStart = active.enforcement.start;
      const incompatible = !checkPolicyEnforcementCompatibility(configuredStart, active.policy.appliesTo).ok;
      const evaluation = evaluateTurnEndPolicy({
        policy: active.policy,
        enforcement: incompatible ? { ...active.enforcement, start: 'observe', escalateAfterReminders: null } : active.enforcement,
        facts,
        modeState,
        env: {
          locale: input.locale ?? 'zh-CN',
          platform: input.platform ?? process.platform,
          ruleId: active.ruleId,
          effectiveExemptPrefixes: exemptions,
        },
        turn: {
          success: true,
          finalAssistantHasToolCall: analysis.finalAssistantHasToolCall,
          triggeredByPushback: false,
        },
      });

      const notes = [
        'evaluation_point:turn_end',
        `policy_reason:${evaluation.reason}`,
        `pushback_key:${pushbackKey}`,
        'pushback_sender:principles-disciple',
        ...(incompatible ? [`enforcement_incompatible:${configuredStart}`, 'effective_action:none'] : []),
      ];
      if (evaluation.conclusion === 'pushback') notes.push('policy_conclusion:pushback');
      if (evaluation.conclusion === 'not_triggered') notes.push('policy_conclusion:not_triggered');

      if (evaluation.conclusion === 'pushback') {
        if (active.mode !== 'live') {
          notes.push('pushback_shadow_would_send');
          if (pushback === 'none') pushback = 'would_send';
        } else if (selected !== null) {
          notes.push('pushback_suppressed_already_sent_this_turn');
        } else if (system?.captureSessionEventTarget === undefined || system.enqueueSessionEvent === undefined) {
          notes.push('pushback_unavailable');
          if (pushback === 'none') pushback = 'unavailable';
        } else {
          selected = { index: decisions.length, active, notes };
        }
      }

      outcomes.push({
        ruleId: active.ruleId,
        activationId: active.activationId,
        mode: active.mode,
        conclusion: evaluation.conclusion,
        reason: evaluation.reason,
        notes,
      });

      decisions.push(decisionInput({
        active, evaluation, hostKind, projectRoot, hostSessionId: input.hostSessionId, toolCallId, facts, notes,
      }));
    }

    const slotContext: PushbackSlotContext = { workspaceDir: input.workspaceDir, pushbackKey, now };
    const written = withLedger(input.workspaceDir, (ledger) => ledger.recordTurnEndEvaluations(
      {
        decisions, pushbackKey, selected: selected === null ? null : {
          index: selected.index,
          reservation: {
            pushbackKey, hostKind, projectWorkspacePath: projectRoot, hostSessionId: input.hostSessionId,
            dayStart: dayStartIso(now), ruleId: selected.active.ruleId, activationId: selected.active.activationId, cap: DAILY_PUSHBACK_CAP,
          },
        },
      }, now,
    ));
    if (!written.ok) {
      warnings.push(`policy_ledger_write_failed:${written.reason}`);
      recordDegradedEnforcement(input.workspaceDir, 'turn_end_policy_ledger_write_failed');
      return { status: 'unavailable', reason: 'turn_end_policy_ledger_write_failed', outcomes: [], warnings, pushback: 'unavailable', background: Promise.resolve() };
    }
    if (written.value.kind !== 'recorded') {
      // A stale receipt can become unverified, but never create the missing historical
      // judgment from current rules. A committed turn is always a no-op on replay.
      const existing = withLedger(input.workspaceDir, (ledger) => ledger.getTurnEndPushbackSend(pushbackKey));
      if (existing.ok && existing.value?.status === 'reserved') {
        const failure = flagPushbackUnverified(slotContext);
        if (failure !== null) warnings.push(`pushback_unverified_record_failed:${failure}`);
      }
      if (written.value.kind === 'legacy_reservation') warnings.push('pushback_original_evaluation_missing');
      return skipped(written.value.kind === 'duplicate' ? 'turn_end_run_already_evaluated' : 'turn_end_legacy_reservation', warnings);
    }

    if (selected !== null && written.value.note !== null) selected.notes.push(written.value.note);
    if (written.value.slot === 'cap_reached') pushback = 'cap_reached';
    if (written.value.slot === 'unavailable') {
      recordDegradedEnforcement(input.workspaceDir, 'turn_end_pushback_reservation_failed');
      pushback = 'unavailable';
    }

    // External host I/O happens only after every original judgment and the selected
    // send slot committed. Nothing below writes a new judgment or changes its facts.
    if (written.value.slot === 'reserved' && selected !== null
      && system?.captureSessionEventTarget !== undefined && system.enqueueSessionEvent !== undefined) {
      const sender = selected;
      const record = (outcome: PushbackOutcome): void => {
        const failure = recordPushbackOutcome({ ...slotContext, now: clockNow() }, outcome);
        if (failure !== null) warnings.push(`pushback_outcome_record_failed:${sender.active.ruleId}:${failure}`);
      };
      let sendInvoked = false;
      const unverified = (reason: string): void => {
        // A missing receipt after invocation proves neither refusal nor acceptance.
        // Keep the existing reservation against the cap; no replay can send again.
        sender.notes.push('pushback_send_unverified');
        warnings.push(`pushback_outcome_unverified:${sender.active.ruleId}:${reason}`);
        pushback = 'unavailable';
      };
      try {
        const expectedTarget = await system.captureSessionEventTarget(input.agentId, input.sessionKey);
        const text = renderTurnEndPushbackMessage({ policy: sender.active.policy, locale: input.locale ?? 'zh-CN' });
        sendInvoked = true;
        const receipt = system.enqueueSessionEvent(text, { agentId: input.agentId, sessionKey: input.sessionKey, expectedTarget });
        const accepted = await Promise.resolve(receipt.accepted);
        if (accepted?.ok === false) {
          const reason = bounded(accepted.error ?? 'accepted_not_ok');
          sender.notes.push(`pushback_failed:${reason}`);
          pushback = 'failed';
          record({ status: 'failed', detail: reason });
        } else if (accepted?.ok !== true) {
          unverified('accepted_receipt_missing');
        } else {
          sender.notes.push('pushback_sent');
          pushback = 'sent';
          record({ status: 'accepted' });
          if (receipt.settled === undefined) {
            sender.notes.push('pushback_settled:missing');
            record({ status: 'accepted', detail: 'pushback_settled:missing' });
          } else {
            backgroundTasks.push((async () => {
              const read = await settlementRead(receipt);
              if (read.note === 'pushback_settled:timeout') warnings.push(read.note);
              record({ status: read.status, detail: read.note });
            })());
          }
        }
      } catch (error: unknown) {
        const reason = bounded(error);
        if (sendInvoked) unverified(reason);
        else {
          // The host could not even be invoked, so this is a proven non-send.
          sender.notes.push(`pushback_failed:${reason}`);
          pushback = 'failed';
          record({ status: 'failed', detail: reason });
        }
      }
    }

    const background = Promise.all(backgroundTasks).then(() => undefined);
    return { status: 'evaluated', outcomes, warnings, pushback, background };
  } catch (error: unknown) {
    return { status: 'unavailable', reason: `turn_end_evaluation_failed:${bounded(error)}`, outcomes, warnings, pushback: 'none', background: Promise.all(backgroundTasks).then(() => undefined) };
  } finally {
    try {
      connection.close();
    } catch {
      // A close failure cannot affect the already-finished agent turn.
    }
  }
}
