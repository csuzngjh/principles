#!/usr/bin/env node
/**
 * WorkBuddy pd-hook — the process entry WorkBuddy invokes per hook event
 * (through plugin/scripts/wrapper.cjs, which forwards stdin/stdout/exit code).
 *
 * FAILURE POLICY (SPEC §4.4 / OD-01, frozen by Phase 0 probe P02):
 * WorkBuddy exit codes have PER-EVENT effects, so unlike the Codex belt
 * ("always exit 0") the channel matters:
 *
 *   flag-off / uninitialized / degraded workspace
 *     → EMPTY stdout + exit 0 + observable stderr skip/degrade record
 *       (rc-9; never escalated to blocking — the Owner has not opted in);
 *   PreToolUse INSIDE the supported governance path whose decode/dispatch/
 *   encode/serialization fails
 *     → exit 2 + bounded stderr + EMPTY stdout (P02 verified exit 2 blocks
 *       the tool even when stdout is closed);
 *   UserPromptSubmit failure
 *     → exit 0 + degraded stderr; explicit Owner submissions may also carry
 *       a bounded rejection context (exit 2 would CLEAR the user's prompt);
 *   PostToolUse ANY failure
 *     → EMPTY stdout + exit 0 + evidence-degradation stderr (the tool already
 *       ran; nothing can be blocked, so blocking language is never used);
 *   SessionStart ANY failure
 *     → EMPTY stdout + exit 0 + status stderr (non-blocking for the session).
 *
 * An ALREADY-COMPUTED deny always survives evidence-write failure (encode
 * first, record evidence after — P02: deny is the real blocking signal).
 *
 * OUTPUT: stdout carries AT MOST ONE JSON document (the whitelisted
 * hookSpecificOutput) and ONLY when there is something whitelisted to say —
 * the host injects any raw stdout text into model-visible context (P04), so
 * neutral means EMPTY stdout, never `{}`. Diagnostics go to stderr only.
 */
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { appendEventLogLine, redactTelemetryString, isRuleHostEvaluatedEventData, SqliteConnection } from '@principles/core/runtime';
import type { HostEventEmitter, HostEventResult } from '@principles/core/host';
import { buildActiveIntentPrompt, decideSessionIntentInjection, invalidateFreshSessionIntent, recordSessionIntentInjected, matchesIntentOutputDigest, type RecordSessionIntentInjectedInput, finalizeIntentDeliveryEvent, buildSituationGuidanceInjection, attestHostDecisionInvocation, createAdaptivePriorityProviderForConfig, createProductionHostRuntime, createWorkspaceSessionActivityRowReader, digestDecisionRegistrationInput, isDecisionRegistrationEnabledForHost, observeForwardTurnClose, createWorkbuddyRuleContextProvider, ensureLearningAuthorizationSelfAssembled, environmentFactDigestOrNull, loadPdConfigForPlugin, parseOwnerStatementPrefix, PENDING_DECISION_PROTOCOL, readHostDecisionAttestation, registerModeDeclaration, assessWorkbuddyCorrectionCandidate, resolveSharedCorrectionKeywordStoreForDetection, admitTrustedWorkbuddyLiveCorrection, isWorkbuddyLiveKeywordPainActive, buildWorkbuddyNativeTriggerSessionPrefix, ensureGovernanceDiagnosticianTask, resumeAwaitingEvidenceAdmissions, resolveHostToolSemanticsForHook, recordIdleAuditTurnCompleted } from '@principles/host-runtime';
import { computeFeatureFlagsFromConfig } from '@principles/core/runtime';
import { WorkBuddyHooksHostAdapter } from './host-adapter.js';
import { WORKBUDDY_TOOL_SEMANTIC_MAPPINGS, WORKBUDDY_TOOL_SEMANTICS } from './tool-semantics.js';
import { resolveWorkbuddyWorkspace } from './workspace-resolution.js';
import { WorkBuddyDecoderError, WorkBuddyEncoderError, isWorkBuddyHookOutput, WORKBUDDY_EVENT_PRE_TOOL_USE, type WorkBuddyHookOutput } from './codec/index.js';
import { recordWorkbuddyOwnerStatement } from './explicit-owner-statement.js';
import { recordWorkbuddyPromptDeliveryEvidence, recordWorkbuddyDenyEvidence } from './workbuddy-evidence-recorder.js';
import { ingestWorkbuddyConversation } from './ingestion/ingestion.js';
import { attemptPainReceiptFallback, extractReceiptText, painReceiptFallbackDiagnostic } from './ingestion/pain-receipt-fallback.js';
import { isDecisionRegisterWorkbuddyToolName, isPainSubmitWorkbuddyToolName } from './codec/input-decoder.js';

type EnvMap = Record<string, string | undefined>;
export interface WorkBuddyPdHookResult { stdout: WorkBuddyHookOutput | null; exitCode: number; stderr: string[]; intentWrite?: RecordSessionIntentInjectedInput }

const MAX_DIAGNOSTIC = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bound(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_DIAGNOSTIC);
}

/** rc-8/rc-9: bounded, single-line, machine-greppable diagnostic on stderr. */
function diagnostic(status: 'skipped' | 'degraded', reason: string, nextAction: string): string {
  return `[PD] status=${status} reason=${bound(reason)} nextAction=${bound(nextAction)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, MAX_DIAGNOSTIC) : 'unknown_error';
}

function redactStringFields(data: object): Record<string, unknown> {
  // rc-8: telemetry redacted field by field (same policy as the Codex emitter).
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    redacted[key] = typeof value === 'string' ? redactTelemetryString(value) : value;
  }
  return redacted;
}

/**
 * PRI-1127: one Adaptive Activation turn, captured from the SAME selection
 * diagnostic the Codex hook uses. `targetActivationId` is only a selection
 * target — the emitter reports it as appended ONLY when it really reached the
 * injected `activationIds` of the same event (final assembly, never a claim
 * that the model "chose" it). No new event type, no new subsystem.
 */
interface AdaptiveTurnFact {
  status: string;
  reason: string;
  /** Number of independent decision requests that actually left this process. */
  sends: number;
  targetActivationId: string | null;
  /**
   * Principle Context S-state (SPEC v1.1 sect 5.4.1) projected verbatim from
   * the shared provider line; absent when the turn never reached selection.
   * Bounded enum — never context text, never a file path.
   */
  principleContext?: 'sent' | 'unauthorized' | 'unavailable' | 'dropped_budget';
}

/** Evidence context the emitters need (subprocess-local, best-effort). */
export interface WorkbuddyEvidenceContext {
  workspaceDir: string;
  evidenceEnabled: boolean;
  warn: (diagnosticLine: string) => void;
}

/**
 * Event emitter for the WorkBuddy subprocess: writes the same
 * `events_<date>.jsonl` line shape as the Codex/OpenClaw paths through the
 * core writer, so the WorkBuddy host path carries the host's natural ids
 * (generation_id → runId/turnId, call_id → toolCallId).
 */
function workbuddyEventEmitter(
  stateDir: string,
  evidence?: WorkbuddyEvidenceContext,
  readAdaptiveFact?: () => AdaptiveTurnFact | null,
): HostEventEmitter {
  return {
    recordRuntimeActivationsInjected(data) {
      // PRI-1127: attach the Adaptive turn fact to the SAME injection event the
      // Console already reads. Flag-off / Native turns produce NO fact at all,
      // so `adaptive` stays absent (never a fabricated "no append" record).
      // `appendedActivationId` is the FINAL ASSEMBLY basis: a selected id that
      // did not reach activationIds (budget, dropped, failed packing) is not
      // reported as appended.
      const fact = readAdaptiveFact?.() ?? null;
      const adaptive = fact === null
        ? undefined
        : {
            resultCode: `${fact.status}:${fact.reason}`.slice(0, 240),
            scored: fact.sends > 0,
            // Principle Context S-state (bounded enum): the Console/Owner can
            // tell whether the context actually participated — `sent` only
            // when the request really carried it (SPEC v1.1 sect 5.4.1).
            ...(fact.principleContext !== undefined ? {principleContext: fact.principleContext} : {}),
            ...(fact.targetActivationId !== null && data.activationIds.includes(fact.targetActivationId)
              ? {appendedActivationId: fact.targetActivationId}
              : {}),
          };
      const occurredAt = new Date().toISOString();
      appendEventLogLine(stateDir, {
        ts: occurredAt,
        type: 'runtime_v2_prompt_activations_injected',
        category: 'injected',
        sessionId: data.sessionId,
        data: adaptive === undefined ? data : {...data, adaptive},
      });
      // Delivery evidence AFTER the durable source line exists; degrades to a
      // bounded diagnostic and never affects the hook result.
      if (evidence) {
        try {
          const injected = data.principleIds
            .map((principleId, index) => ({
              principleId,
              activationId: data.activationIds[index] ?? '',
              artifactId: data.artifactIds[index],
            }))
            .filter((entry) => entry.activationId.length > 0);
          recordWorkbuddyPromptDeliveryEvidence({
            workspaceDir: evidence.workspaceDir,
            sessionId: data.sessionId,
            ...(data.runId ? { turnId: data.runId } : {}),
            injected,
            occurredAt,
            evidenceEnabled: evidence.evidenceEnabled,
            warn: evidence.warn,
          });
        } catch (error: unknown) {
          evidence.warn(diagnostic('degraded', `workbuddy_evidence_delivery_failed:${errorMessage(error)}`, 'The raw injected event is durable; replay is safe. The hook result is unaffected.'));
        }
      }
    },
    recordToolCall(sessionId, data) {
      appendEventLogLine(stateDir, {
        ts: new Date().toISOString(),
        type: 'tool_call',
        category: data.error || (data.exitCode !== undefined && data.exitCode !== 0) ? 'failure' : 'success',
        sessionId,
        data: redactStringFields(data),
      });
    },
  };
}

/**
 * Persist the shared gate's per-activation evaluation facts
 * (metadata.evaluations — shadow observations plus the live aggregate) as
 * canonical `rulehost_evaluated` events (PRI-813 pattern). One bounded
 * diagnostic per failure CLASS; never throws into the caller's fail-open /
 * fail-closed handling.
 */
function recordRuleHostEvaluations(stateDir: string, sessionId: string | undefined, evaluations: unknown): string[] {
  if (!Array.isArray(evaluations)) return [];
  const diagnostics: string[] = [];
  let sawInvalidEntry = false;
  let sawPersistFailure = false;
  for (const entry of evaluations) {
    if (!isRuleHostEvaluatedEventData(entry)) {
      // rc-9: a skipped evidence row must be observable, never silent.
      if (!sawInvalidEntry) {
        sawInvalidEntry = true;
        diagnostics.push(diagnostic('degraded', 'rulehost_evaluation_entry_invalid', 'Inspect host-runtime gate metadata contract; the evaluation event was not persisted.'));
      }
      continue;
    }
    try {
      appendEventLogLine(stateDir, {
        ts: new Date().toISOString(),
        type: 'rulehost_evaluated',
        category: 'evaluated',
        sessionId,
        data: redactStringFields(entry),
      });
    } catch (error: unknown) {
      if (!sawPersistFailure) {
        sawPersistFailure = true;
        diagnostics.push(diagnostic('degraded', `rulehost_evaluation_persist_failed:${errorMessage(error)}`, 'Inspect workspace .state/logs writability; the evaluation event was not persisted, the tool decision is unaffected.'));
      }
    }
  }
  return diagnostics;
}

/**
 * SPEC-RULECODE-HOST-PROMOTION-001 C: WorkBuddy now supplies a REAL V2 rule
 * context provider over its own trajectory (see the dispatch wiring below),
 * so the old blanket "host provides no runtime context provider" note no
 * longer applies. The remaining honest boundary: rules whose required facts
 * include design_approval stay suspended on this host (no WorkBuddy
 * design-gate attestation entry exists), and unavailable history still
 * suspends context-dependent rules through the shared-gate contract. The
 * note below annotates exactly that residual state.
 */
const WORKBUDDY_CONTEXT_UNSUPPORTED_NOTE = 'workbuddy_runtime_context_limited: WorkBuddy resolves rule context from its own trajectory only; rules requiring design_approval facts or unavailable history stay suspended on this host';

export function annotateContextWarnings(warnings: readonly string[]): string[] {
  return warnings.map((warning) => warning.startsWith('rule_context_v2_unavailable')
    ? `${warning}; ${WORKBUDDY_CONTEXT_UNSUPPORTED_NOTE}`
    : warning);
}

/** The wrapper's event argument names the registration context; only a
 * PreToolUse registration channel may escalate a failure to a blocking exit 2. */
function channelBlocksOnFailure(channelEventName: string | undefined): boolean {
  return channelEventName === WORKBUDDY_EVENT_PRE_TOOL_USE;
}

function neutralWithDiagnostics(stderr: string[]): WorkBuddyPdHookResult {
  return { stdout: null, exitCode: 0, stderr };
}

/** Pre-decode failures (bad JSON / decode) route per registration channel. */
function channelFailure(channelEventName: string | undefined, reason: string, nextAction: string): WorkBuddyPdHookResult {
  const line = diagnostic('degraded', reason, nextAction);
  if (channelBlocksOnFailure(channelEventName)) {
    // P02: exit 2 blocks the tool even with an empty stdout / closed pipe.
    return { stdout: null, exitCode: 2, stderr: [line] };
  }
  // UserPromptSubmit: exit 2 would clear the user's prompt (P02) — protect it.
  // PostToolUse/SessionStart: nothing blockable exists on those channels.
  return neutralWithDiagnostics([line]);
}

/**
 * Handle one WorkBuddy hook invocation end-to-end: parse stdin, decode the
 * host event, run the PD host adapter, and shape the channel-specific result.
 *
 * Pre-decode failures route through {@link channelFailure} so a blocking
 * channel exits 2 while UserPromptSubmit never clears the user's prompt.
 * A rejected Owner statement never grants authority or bypasses decoding.
 */
export async function processWorkbuddyHookInvocation(rawStdin: string, channelEventName: string | undefined, _env: EnvMap = process.env): Promise<WorkBuddyPdHookResult> {
  let parsed: unknown;
  try { parsed = JSON.parse(rawStdin); }
  catch (error) {
    return channelFailure(channelEventName, `stdin_json_invalid:${errorMessage(error)}`, 'Verify the WorkBuddy hook passes one JSON object on stdin.');
  }

  const adapter = new WorkBuddyHooksHostAdapter();
  let event;
  try { event = adapter.decodeEvent(parsed); }
  catch (error) {    const reason = error instanceof WorkBuddyDecoderError ? error.reason : `decode_threw:${errorMessage(error)}`;
    const nextAction = error instanceof WorkBuddyDecoderError ? error.nextAction : 'Inspect the WorkBuddy hook payload against the Phase 0 host contract.';
    const failure = channelFailure(channelEventName, reason, nextAction);
    // Rejection communicates failure, never grants Owner authority or bypasses
    // decoding. Keep malformed native identity visible to the requesting Owner.
    if (channelEventName === 'UserPromptSubmit' && typeof parsed === 'object' && parsed !== null
      && Object.getOwnPropertyDescriptor(parsed, 'hook_event_name')?.value === 'UserPromptSubmit'
      && parseOwnerStatementPrefix(Object.getOwnPropertyDescriptor(parsed, 'prompt')?.value).matched) {
      const workspace = resolveWorkbuddyWorkspace();
      if (workspace.status === 'ok') {
        const config = loadPdConfigForPlugin(workspace.workspaceDir);
        if (config.ok && computeFeatureFlagsFromConfig(config.effective).flags['host.workbuddy']?.enabled === true) {
          failure.stdout = { hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: '[PD] host=workbuddy status=rejected reason=owner_statement_decode_invalid nextAction=Native hook input is invalid; nothing was recorded. Check PD status and submit a new current-user message.',
          } };
        }
      }
    }
    return failure;
  }

  // Capture the decode boundary before governance or runtime work can consume
  // time; the rule-context history window must never include rows written
  // afterwards (same cutoff discipline as the Codex hook epoch).
  const hookEpoch = new Date();

  // OD-07/P06 governance workspace: explicit, user-level, shared across
  // projects; never auto-created here and never falling back to another host.
  // No os.homedir() injection: the default HOME-first precedence keeps the
  // hook on the SAME host config root the installer used (Devin review
  // #2699-0006 — an explicit OS-home input splits the root when HOME differs).
  const resolution = resolveWorkbuddyWorkspace();
  if (resolution.status === 'uninitialized') {
    return neutralWithDiagnostics([diagnostic('skipped', resolution.reason, resolution.nextAction)]);
  }
  if (resolution.status === 'degraded') {
    return neutralWithDiagnostics([diagnostic('degraded', resolution.reason, resolution.nextAction)]);
  }

  const config = loadPdConfigForPlugin(resolution.workspaceDir);
  if (!config.ok) {
    const [first] = config.errors;
    return neutralWithDiagnostics([diagnostic('degraded', first?.reason ?? 'pd_config_invalid', first?.nextAction ?? 'Repair the governance workspace .pd/config.yaml.')]);
  }
  const { flags } = computeFeatureFlagsFromConfig(config.effective);
  if (flags['host.workbuddy']?.enabled !== true) {
    // OD-03: default OFF; observable skip, no dispatch, no workspace writes.
    // PRI-1063 (review fix): `diagnostic()` collapses every whitespace run,
    // so the hint is a single-line flow mapping; and since every real config
    // already has a `features:` block, it must be ADDED to that block rather
    // than pasted as a second top-level one (that is a duplicate-key error).
    return neutralWithDiagnostics([diagnostic('skipped', 'host.workbuddy_disabled', 'Enable PD for WorkBuddy in the governance workspace config (~/.workbuddy/pd-workspace/.pd/config.yaml) — in the existing "features:" block set host.workbuddy: {enabled: true} (one flat key, not nested).')]);
  }
  const evidenceEnabled = true;

  // projectDir = the host cwd (payload cwd; SessionStart carries none);
  // workspaceDir = the governance directory (OD-07). The decoder placed the
  // payload cwd in context.workspaceDir as the pre-rewrite carrier — capture
  // it before replacing with the governance workspace.
  const projectDir = event.context.workspaceDir.length > 0 ? event.context.workspaceDir : undefined;
  event = { ...event, context: { ...event.context, workspaceDir: resolution.workspaceDir } };

  // SPEC-PD-ZERO-CONFIG-LEARNING-001: using PD in this host IS the learning
  // authorization — first hook invocation with no consent record materializes
  // the default grant once; any existing decision (above all `revoked`) is
  // terminal. Never throws, never blocks the hook. Failure surfacing is
  // inherited: if the grant cannot be written the ledger stays absent and the
  // existing ingestion consent gate emits its structured degradation
  // diagnostic on every turn (fail-loud).
  ensureLearningAuthorizationSelfAssembled(resolution.workspaceDir, 'workbuddy');

  const ownerReceipt = channelEventName === 'UserPromptSubmit'
    ? await recordWorkbuddyOwnerStatement(event, resolution.workspaceDir)
    : undefined;
  // SPEC-PD-CROSS-HOST-KEYWORD-PAIN-001 P0: only a REAL current-user
  // UserPromptSubmit may enter this quiet, default-OFF live keyword path.
  // It does not inspect transcripts or alter normal hook stdout / exit codes.
  const autoDiagnostics: string[] = [];
  if (channelEventName === 'UserPromptSubmit' &&
      event.kind === 'before_prompt_build' &&
      isWorkbuddyLiveKeywordPainActive(flags)) {
    try {
      const raw = parsed as Record<string, unknown>;
      const prompt = event.context.promptContent;
      const fromOwner = Object.getOwnPropertyDescriptor(raw, 'is_internal_continuation')?.value === false;
      const nativeId = event.context.turnId;
      const explicitReserved = typeof prompt === 'string' && prompt.trimStart().startsWith('PD记录痛苦');
      if (fromOwner && nativeId !== undefined && nativeId.trim().length > 0 &&
          typeof prompt === 'string' && !explicitReserved) {
        // AUDIT-P3-01: 预检与 admitTrustedWorkbuddyLiveCorrection 内部使用同一份
        // 共享 live 词库（seed ∪ learned）——预检不会漏掉学习词，也不会比准入
        // 更宽。P-5 退役后不再做句首 startsWith 预过滤，位置安全交给共享守卫
        // （引号 / 第三人称 / 否定 / 条件语境）；歧义候选只落候选，同步 hook
        // 内零 LLM。
        const matched = assessWorkbuddyCorrectionCandidate(
          prompt,
          event.context.sessionId,
          resolveSharedCorrectionKeywordStoreForDetection(resolution.workspaceDir),
        );
        if (matched.kind !== 'none') {
          const admitted = admitTrustedWorkbuddyLiveCorrection({
            workspaceDir: resolution.workspaceDir,
            rawEvent: parsed,
          });
          if (!admitted.ok) {
            autoDiagnostics.push(diagnostic('degraded', 'workbuddy_keyword_admission_' + admitted.reason, admitted.nextAction));
          } else {
            for (const outcome of admitted.outcomes) {
              if (!('disposition' in outcome)) {
                autoDiagnostics.push(diagnostic('degraded', 'workbuddy_keyword_admission_rejected', outcome.reason));
                continue;
              }
              if (outcome.disposition === 'admitted' || outcome.disposition === 'already_admitted') {
                const ensured = await ensureGovernanceDiagnosticianTask({
                  workspaceDir: resolution.workspaceDir,
                  logicalObservationKey: outcome.logicalObservationKey,
                  canonicalPainId: outcome.canonicalPainId,
                });
                if (!ensured.ok) {
                  autoDiagnostics.push(diagnostic('degraded', 'workbuddy_keyword_task_' + ensured.reason, ensured.nextAction));
                } else {
                  // Metadata only: never log the raw prompt or fabricate a
                  // completed diagnosis, approval or activation.
                  try {
                    appendEventLogLine(path.join(resolution.workspaceDir, '.state'), {
                      ts: new Date().toISOString(),
                      type: 'workbuddy_keyword_pain_admitted',
                      category: 'detected',
                      sessionId: event.context.sessionId,
                      data: { hostKind: 'workbuddy', outcome: outcome.disposition,
                        painId: outcome.canonicalPainId, taskId: ensured.taskId },
                    });
                  } catch { /* Evidence-log failure must not block the prompt. */ }
                }
              } else if (outcome.disposition === 'pending_llm_review') {
                // Ambiguous Stage-1 candidate persisted for the worker's
                // bounded Stage-2 step. No Pain, no task, no quota consumed.
                try {
                  appendEventLogLine(path.join(resolution.workspaceDir, '.state'), {
                    ts: new Date().toISOString(),
                    type: 'workbuddy_keyword_pending_review',
                    category: 'detected',
                    sessionId: event.context.sessionId,
                    data: { hostKind: 'workbuddy', outcome: outcome.disposition, duplicate: outcome.duplicate },
                  });
                } catch { /* Evidence-log failure must not block the prompt. */ }
              } else if (outcome.disposition === 'awaiting_evidence') {
                // SPEC §5.1.1 / WB-1: the native trigger identity is proven but
                // the host has not committed this turn's transcript yet. The
                // correction is NOT lost — it waits (no Pain, no task, no
                // quota) and the Stop / worker ingestion re-evaluates it once
                // the user record proves the identity mapping.
                try {
                  appendEventLogLine(path.join(resolution.workspaceDir, '.state'), {
                    ts: new Date().toISOString(),
                    type: 'workbuddy_keyword_awaiting_evidence',
                    category: 'detected',
                    sessionId: event.context.sessionId,
                    data: { hostKind: 'workbuddy', outcome: outcome.disposition, duplicate: outcome.duplicate, reason: outcome.reason },
                  });
                } catch { /* Evidence-log failure must not block the prompt. */ }
              } else if (outcome.disposition === 'abandoned') {
                // An automatic correction that reaches this branch is
                // PERMANENTLY invalid (contradictory identity or a refused
                // ingress) — a merely late observation waits instead (above).
                autoDiagnostics.push(diagnostic(
                  'skipped',
                  'workbuddy_keyword_observation_only:' + outcome.reason,
                  'No persisted behavior evidence exists for this automatic correction; no Pain was created.',
                ));
              } else if (outcome.disposition === 'rate_limited') {
                autoDiagnostics.push(diagnostic('degraded', 'workbuddy_keyword_rate_limited', 'Per-session strong signal limit reached; no new Pain was created.'));
              }
            }
          }
        } else if (matched.reason === 'prompt_too_large' && matched.kind === 'none') {
          autoDiagnostics.push(diagnostic('degraded', 'workbuddy_keyword_prompt_too_large', 'Oversized prompt was not scanned or persisted as a keyword signal.'));
        }
      }
    } catch (error) {
      autoDiagnostics.push(diagnostic('degraded', 'workbuddy_keyword_unexpected:' + errorMessage(error), 'The current prompt was preserved; inspect the governance workspace.'));
    }
  }

  // Situation self-assessment guidance (SPEC-PD-RULE-POLICY-001 Requirement
  // 19.2, 19.3; design.md §19, P-1): while at least one RulePolicyV2 rule is
  // live, the verbatim core-rendered guidance enters every prompt. Shadow-only
  // or empty rule sets inject nothing. The text is rendered solely by core's
  // renderSituationGuidance — this hook adds not a single word of its own.
  let situationGuidanceText: string | undefined;
  if (event.kind === 'before_prompt_build') {
    try {
      situationGuidanceText = buildSituationGuidanceInjection({
        workspaceDir: resolution.workspaceDir,
        hostKind: 'workbuddy',
        locale: 'zh-CN',
        // Configuration cannot attest the model-visible tool list.
        decisionToolCapabilityStage: 'unknown',
        warn: (message) => process.stderr.write(`${message}
`),
      })?.text;
    } catch (guidanceError) {
      // Fail-open; the failure itself stays observable on stderr (rc-9).
      process.stderr.write(`[PD] situation guidance injection failed: ${String(guidanceError)}\n`);
    }
  }

  const receiptOutput = (output: WorkBuddyHookOutput | null): WorkBuddyHookOutput | null => ownerReceipt === undefined && situationGuidanceText === undefined ? output : {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: [ownerReceipt, situationGuidanceText, output?.hookSpecificOutput.additionalContext].filter(Boolean).join('\n\n') },
  };

  try {
    if (event.kind === 'session_start') {
      // Phase 2 (SPEC-PD-INTENT-ACTIVATION-V2-001): health check + verified
      // SessionStart additionalContext injection (P04 contract). Neutral
      // result when no intent is authored remains EMPTY stdout.
      const intentDiagnostics: string[] = [];
      invalidateFreshSessionIntent({
        workspaceDir: resolution.workspaceDir, hostKind: 'workbuddy', sessionId: event.context.sessionId,
        warn: (msg) => intentDiagnostics.push(diagnostic('degraded', msg, 'Inspect the session intent dedup cache.')),
      }, typeof event.context.source === 'string' ? event.context.source : undefined);
      const health = await createProductionHostRuntime({ hostKind: 'workbuddy' }).health(resolution.workspaceDir);
      if (!health.ok) return neutralWithDiagnostics([...intentDiagnostics, diagnostic('degraded', health.reason ?? 'runtime_unhealthy', health.nextAction ?? 'Inspect the governance workspace runtime.')]);
      let sessionStartIntentBlock: string | undefined;
      let intentWrite: RecordSessionIntentInjectedInput | undefined;
      try {
        const intent = buildActiveIntentPrompt(resolution.workspaceDir);
        const decision = decideSessionIntentInjection({
          workspaceDir: resolution.workspaceDir,
          hostKind: 'workbuddy',
          sessionId: event.context.sessionId,
          eventKind: 'session_start',
          ...(typeof event.context.source === 'string' ? { sessionStartSource: event.context.source } : {}),
          intent,
          warn: (msg) => intentDiagnostics.push(diagnostic('degraded', msg, 'Inspect .state/intent-session-injections.json; SessionStart remains non-blocking.')),
        });
        if (decision.shouldInject && intent.contentHash) {
          sessionStartIntentBlock = intent.block;
          intentWrite = {
            workspaceDir: resolution.workspaceDir,
            hostKind: 'workbuddy',
            sessionId: event.context.sessionId,
            contentHash: intent.contentHash,
          };
        }
      } catch (intentErr) {
        intentDiagnostics.push(diagnostic('degraded', `session_start_intent_failed:${errorMessage(intentErr)}`, 'Inspect .principles/INTENT.<lang>.md; SessionStart remains non-blocking.'));
      }
      if (sessionStartIntentBlock === undefined) {
        return neutralWithDiagnostics(intentDiagnostics);
      }
      const encodedUnknown = adapter.encodeOutput({ decision: 'modify', source: event.source, additionalContext: sessionStartIntentBlock }, 'session_start');
      if (encodedUnknown !== null && !isWorkBuddyHookOutput(encodedUnknown)) {
        throw new WorkBuddyEncoderError('encodeOutput produced a non-whitelisted document', 'Encode only the frozen hookSpecificOutput contract.');
      }
      return { stdout: encodedUnknown, exitCode: 0, stderr: intentDiagnostics, ...(intentWrite ? { intentWrite } : {}) };
    }

    if (event.kind === 'turn_complete') {
      const closeDiagnostics = observeForwardTurnClose({
        workspaceDir: resolution.workspaceDir,
        hostKind: 'workbuddy',
        sessionId: event.context.sessionId,
        ...(event.context.turnId !== undefined ? { turnId: event.context.turnId } : {}),
      }).map((warning) => diagnostic('degraded', warning, 'Inspect trajectory.db forward evidence; Stop ingestion remains non-blocking.'));
      // PRI-1171 P2 ticket ⑤: the authenticated Stop hook is the ingestion
      // trigger. Neutral output is MANDATORY — WorkBuddy injects any stdout
      // into model-visible context (P04). Flag-off stays completely silent so
      // the pre-wiring behavior is unchanged; the consent gate and the
      // transcript port are both inside ingestWorkbuddyConversation.
      if (flags.workbuddy_conversation_ingestion?.enabled !== true) {
        return neutralWithDiagnostics(closeDiagnostics);
      }
      recordIdleAuditTurnCompleted({
        workspaceDir: resolution.workspaceDir,
        hostKind: 'workbuddy',
        sessionId: event.context.sessionId,
        turnEndSource: 'stop_hook',
        hasActiveRun: false,
      });
      const ingestion = ingestWorkbuddyConversation({
        workspaceDir: resolution.workspaceDir,
        rawPayload: event.rawPayload,
        sessionId: event.context.sessionId,
        ...(projectDir !== undefined ? { cwd: projectDir } : {}),
        ingestionEnabled: true,
        now: hookEpoch,
      });
      if (ingestion.status === 'ingested') {
        // WB-1 / §5.1.1: the turn's records are committed — wake the live
        // corrections of THIS session that were waiting for their evidence.
        // Event arrival first; the worker's bounded scan covers a missed Stop.
        try {
          const resumed = resumeAwaitingEvidenceAdmissions({
            workspaceDir: resolution.workspaceDir,
            hostKind: 'workbuddy',
            // Every trigger key of this native session shares this prefix.
            nativeTriggerPrefix: buildWorkbuddyNativeTriggerSessionPrefix(event.context.sessionId),
            limit: 8,
          });
          if (!resumed.ok) autoDiagnostics.push(diagnostic('degraded', 'workbuddy_awaiting_evidence_resume:' + String(resumed.reason), resumed.nextAction ?? 'Inspect the governance workspace trajectory database.'));
        } catch (resumeError) {
          autoDiagnostics.push(diagnostic('degraded', 'workbuddy_awaiting_evidence_resume_unexpected:' + errorMessage(resumeError), 'The transcript was ingested; waiting corrections are re-examined by the worker.'));
        }
        // A successful ingestion that skipped routine records is NOT degraded:
        // `wb_skipped:*` is the decoder's normal "this record is not Owner
        // evidence" channel. Only the remaining warnings describe something
        // that needs investigation, so they keep the degraded status (rc-9:
        // every skip stays observable, but the severity must be honest).
        return neutralWithDiagnostics([...autoDiagnostics, ...ingestion.warnings.slice(0, 2).map((warning) =>
          diagnostic(
            warning.startsWith('wb_skipped') ? 'skipped' : 'degraded',
            warning,
            'Inspect the WorkBuddy transcript and the governance trajectory checkpoint; ingestion warnings are bounded and non-blocking.',
          ))]);
      }
      if (ingestion.status === 'skipped') return neutralWithDiagnostics(closeDiagnostics);
      return neutralWithDiagnostics([diagnostic('degraded', ingestion.reason, ingestion.nextAction)]);
    }

    const evidenceDiagnostics: string[] = [];
    const evidenceContext: WorkbuddyEvidenceContext = {
      workspaceDir: resolution.workspaceDir,
      evidenceEnabled,
      warn: (line) => evidenceDiagnostics.push(diagnostic('degraded', line.replace(/^\[PD:Evidence\] /, 'workbuddy_evidence:'), 'Inspect workspace state.db evidence ledger; the durable raw source allows safe replay.')),
    };
    const stateDir = path.join(resolution.workspaceDir, '.state');
    // B3: resolve tool semantics from the workspace declarations — the SAME
    // source replay / evidence / Console read — with the compiled-in
    // WorkBuddy declaration as the fallback. A malformed declaration degrades
    // observably on stderr instead of blocking the tool call (rc-9).
    const toolSemanticsResolution = resolveHostToolSemanticsForHook({
      workspaceDir: resolution.workspaceDir,
      hostKind: 'workbuddy',
      staticMappings: WORKBUDDY_TOOL_SEMANTIC_MAPPINGS,
    });
    const toolSemantics = toolSemanticsResolution.ok
      ? toolSemanticsResolution.registry
      : WORKBUDDY_TOOL_SEMANTICS;
    const toolSemanticsDiagnostics = toolSemanticsResolution.ok
      // ADR-0030: a legacy persisted declaration still loads (degraded to
      // defaults) and must be visible on stderr (rc-9).
      ? toolSemanticsResolution.warnings.map((warning) =>
          diagnostic('degraded', warning, 're-run this host so it refreshes its persisted tool declaration'))
      : [diagnostic('degraded', toolSemanticsResolution.reason, toolSemanticsResolution.nextAction)];
    // PRI-1127: capture the real selection outcome for THIS turn so the same
    // injection event can carry the Adaptive fact the Console reads. Absent
    // (flag off / Native) stays absent — no fabricated record.
    let adaptiveTurnFact: AdaptiveTurnFact | null = null;
    // WorkBuddy's UserPromptSubmit also carries internal continuations. Only
    // the native, explicit current-Owner discriminator authorizes the remote
    // decision task to see the raw instruction; other turns keep Native.
    const adaptive = channelEventName === 'UserPromptSubmit'
      && event.kind === 'before_prompt_build'
      && isRecord(parsed)
      && Object.getOwnPropertyDescriptor(parsed, 'is_internal_continuation')?.value === false
      && flags['host.workbuddy.adaptive_activation']?.enabled === true
      ? createAdaptivePriorityProviderForConfig(config.effective.config, resolution.workspaceDir, {
          flag: 'host.workbuddy.adaptive_activation',
          // UserPromptSubmit supplies the raw instruction; generation_id is optional.
          allowUnidentifiedInstruction: true,
          env: _env,
          // The declared UserPromptSubmit timeout is 15 s. Bound the optional
          // work well inside that budget, including this process's startup.
          outerDeadlineAt: Date.now() + Math.max(0, 5000 - Math.round(process.uptime() * 1000)),
          onDiagnostic: (line) => {
            adaptiveTurnFact = {
              status: line.status,
              reason: line.reason,
              sends: line.sends,
              targetActivationId: line.targetActivationId,
              ...(line.principleContext !== undefined ? {principleContext: line.principleContext} : {}),
            };
            if (line.status !== 'selected') evidenceDiagnostics.push(diagnostic(
              line.status === 'unavailable' ? 'degraded' : 'skipped',
              `adaptive_selection_${line.status}:${line.reason}`,
              'Check Adaptive configuration or use Native assembly.',
            ));
          },
        })
      : undefined;
    if (adaptive && !adaptive.ok && config.effective.config.adaptiveActivation !== undefined) {
      // `sends: 0` is a fact, not an assumption: no request can leave when the
      // effective configuration cannot build a model (Codex precedent).
      adaptiveTurnFact = {
        status: 'needs_setup',
        reason: adaptive.reason,
        sends: 0,
        targetActivationId: null,
      };
      evidenceDiagnostics.push(diagnostic('degraded', `adaptive_activation_${adaptive.readiness}:${adaptive.reason}`, adaptive.nextAction));
    }
    const hostVersionValue = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'version') : undefined;
    const hostVersion = typeof hostVersionValue === 'string' && hostVersionValue.trim().length > 0 ? hostVersionValue : null;
    const baseEmitter = workbuddyEventEmitter(stateDir, evidenceContext, () => adaptiveTurnFact);
    let pendingIntentEvent: Parameters<HostEventEmitter['recordRuntimeActivationsInjected']>[0] | undefined;
    const result: HostEventResult = await createProductionHostRuntime({
      ...(adaptive?.ok ? { adaptiveGapProvider: adaptive.provider } : {}),
      ...(projectDir !== undefined ? { projectDir } : {}),
      hostKind: 'workbuddy',
      toolSemantics,
      afterToolCallEnvironment: {
        hostVersion,
        runtimeVersion: process.version,
        agentConfigDigest: environmentFactDigestOrNull(config.effective),
        modelConfigDigest: environmentFactDigestOrNull(event.context.modelContext),
        featureFlagsDigest: environmentFactDigestOrNull(flags),
      },
      events: { ...baseEmitter, recordRuntimeActivationsInjected(data) { pendingIntentEvent = data; } },
      // SPEC-RULECODE-HOST-PROMOTION-001 C: the V2 rule context provider over
      // WorkBuddy's own observable trajectory (same-session tool_calls rows
      // the shared afterToolCall path records). No designGate fact is
      // supplied — WorkBuddy has no design-gate attestation entry point, so
      // design_approval-dependent rules suspend with the precise
      // `rule_required_fact_unavailable` warning rather than borrowing
      // another host's declaration. Unavailable history (disabled flag, no
      // project scope, first session turn) degrades through the shared
      // suspension contract, observably.
      ruleContextProvider: createWorkbuddyRuleContextProvider({
        workspaceDir: resolution.workspaceDir,
        ...(projectDir !== undefined ? { projectDir } : {}),
        enabled: true,
        cutoffAt: hookEpoch,
        currentToolCallId: event.context.toolCallId ?? '',
        toolSemantics,
      }),
      rulePolicy: {
        // The earlier tool calls of this session feed the `session.*` facts (otherwise all unknown).
        createSessionActivityReader: (request) => createWorkspaceSessionActivityRowReader(request.workspaceDir, {
          projectDir: projectDir ?? '',
          hostKind: 'workbuddy',
          excludeToolUseId: event.context.toolCallId ?? '',
        }),
        // V14 (hook-runtime-contract.json): the only verified non-blocking text channels are UserPromptSubmit,
        // SessionStart and PostToolUse additionalContext. A PreToolUse allow has none (`permissionDecision: "allow"`
        // bypasses the host permission ask, P02; PreToolUse additionalContext was never probed), so a reminder
        // is judged as observe and the gate records `advisory_channel_unavailable` (reason + nextAction).
        advisoryChannelAvailable: false,
      },
    }).dispatch(event);
    const evaluationDiagnostics = recordRuleHostEvaluations(stateDir, event.context.sessionId, result.metadata?.evaluations);
    // Encode BEFORE recording an attributed deny: a runtime_verified
    // application claims only what reached the stdout channel (P02: the
    // encoded permissionDecision is the verified blocking boundary).
    const encodedUnknown = adapter.encodeOutput(result, event.kind);
    if (encodedUnknown !== null && !isWorkBuddyHookOutput(encodedUnknown)) {
      throw new WorkBuddyEncoderError('encodeOutput produced a non-whitelisted document', 'Encode only the frozen hookSpecificOutput contract.');
    }
    let encoded = encodedUnknown;
    if (result.decision === 'deny') {
      try {
        let liveActivationId: string | undefined;
        const evaluations = result.metadata?.evaluations;
        if (Array.isArray(evaluations)) {
          for (const entry of evaluations) {
            if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
            const record = entry as Record<string, unknown>;
            const activationMode = Object.hasOwn(record, 'activationMode') ? record.activationMode : undefined;
            const activationId = Object.hasOwn(record, 'activationId') ? record.activationId : undefined;
            if (activationMode === 'live' && typeof activationId === 'string' && activationId.length > 0) {
              liveActivationId = activationId;
              break;
            }
          }
        }
        const { metadata } = result;
        const principleId = typeof metadata?.principleId === 'string' ? metadata.principleId : undefined;
        const ruleId = typeof metadata?.ruleId === 'string' ? metadata.ruleId : undefined;
        recordWorkbuddyDenyEvidence({
          workspaceDir: resolution.workspaceDir,
          sessionId: event.context.sessionId,
          ...(event.context.toolCallId !== undefined ? { toolCallId: event.context.toolCallId } : {}),
          toolName: event.context.toolName ?? 'unknown-tool',
          activationId: liveActivationId,
          principleId,
          ruleId,
          reason: result.reason,
          evidenceEnabled,
          warn: evidenceContext.warn,
        });
      } catch (error: unknown) {
        // P02: the deny was already encoded — an evidence failure must never
        // turn it into a release.
        evidenceDiagnostics.push(diagnostic('degraded', `workbuddy_evidence_deny_failed:${errorMessage(error)}`, 'The deny decision was already encoded; evidence replay from the durable source is safe.'));
      }
    }
    // PRI-1275 (B2): PostToolUse structured-receipt fallback. When a
    // pd_submit_pain MCP request carried no trusted host `_meta`, its
    // original Pain/Task was legally persisted unbound; the host completion
    // event's own structured receipt + host-authoritative identity now
    // restores the SAME task via the Core CAS recovery. P1-1: the tool name
    // arrives in WorkBuddy's MCP namespace (`mcp__pd-recall__pd_submit_pain`,
    // hyphen preserved — the engine does NOT sanitize) and is gated by the
    // exact codec parser — a bare or foreign-server name never enters.
    // Independent of workbuddy_conversation_ingestion (no
    // transcript read; ids only), gated by the Workspace-level
    // host_identity_minimal_metadata authorization. Fail-open: a fallback
    // failure never changes the host decision.
    const receiptDiagnostics: string[] = [];
    // Each hook invocation resolves the flags from the CURRENT config, so a
    // revoked minimal identity authorization stops binding on the next event.
    const minimalMetadataGranted = flags.host_identity_minimal_metadata?.enabled === true;
    // SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.7 (Path B):
    // 1. PreToolUse: record decision-only attestation (fail-open, never self-block,
    //    never emit permissionDecision: "allow").
    if (event.kind === 'before_tool_call'
      && event.context.toolName !== undefined
      && isDecisionRegisterWorkbuddyToolName(event.context.toolName)
      && isDecisionRegistrationEnabledForHost(resolution.workspaceDir, 'workbuddy')
      && minimalMetadataGranted
      && event.context.toolCallId !== undefined
      && projectDir !== undefined) {
      try {
        const attested = attestHostDecisionInvocation({
          governanceWorkspace: resolution.workspaceDir,
          host: 'workbuddy',
          sessionId: event.context.sessionId,
          callId: event.context.toolCallId,
          projectRoot: projectDir,
          request: result.modifiedInput ?? event.context.toolInput,
        });
        if (attested.status !== 'attested') {
          receiptDiagnostics.push(diagnostic(
            'degraded',
            `decision_attestation:${attested.status}`,
            'The PreToolUse decision attestation was not written; the tool call was not blocked.',
          ));
        }
      } catch (error: unknown) {
        receiptDiagnostics.push(diagnostic(
          'degraded',
          `decision_attestation_failed:${errorMessage(error)}`,
          'The PreToolUse decision attestation failed open; the tool call was not blocked.',
        ));
      }
    }
    // 2. PostToolUse ONLY (NEVER PostToolUseFailure!): commit verified
    //    `pending_host_confirmation` synchronously and emit the final receipt
    //    via PostToolUse `hookSpecificOutput.additionalContext`.
    if (channelEventName === 'PostToolUse'
      && event.source === 'workbuddy:post_tool_use'
      && event.kind === 'after_tool_call'
      && event.context.toolName !== undefined
      && isDecisionRegisterWorkbuddyToolName(event.context.toolName)) {
      const output = event.context.toolOutput;
      let payload: Record<string, unknown> | null = null;
      if (Array.isArray(output)) {
        const extracted = extractReceiptText(output);
        if (extracted.ok) {
          try {
            const parsedOutput: unknown = JSON.parse(extracted.text);
            if (isRecord(parsedOutput)) payload = parsedOutput;
          } catch {
            // Non-JSON text block; ignore.
          }
        }
      } else if (isRecord(output)) {
        payload = output;
      }
      const status = payload && Object.hasOwn(payload, 'status') ? payload.status : undefined;
      if (status === 'registered') {
        // Already committed on main path — never double-write.
      } else if (status === 'pending_host_confirmation' && payload !== null) {
        const protocol = Object.hasOwn(payload, 'protocol') ? payload.protocol : undefined;
        const inputDigest = Object.hasOwn(payload, 'inputDigest') ? payload.inputDigest : undefined;
        const expiresAt = Object.hasOwn(payload, 'expiresAt') ? payload.expiresAt : undefined;
        const expectedDigest = digestDecisionRegistrationInput(event.context.toolInput);
        const expiryMs = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
        if (protocol !== PENDING_DECISION_PROTOCOL
          || typeof inputDigest !== 'string'
          || inputDigest !== expectedDigest
          || !Number.isFinite(expiryMs)
          || expiryMs <= Date.now()) {
          receiptDiagnostics.push(diagnostic('degraded', 'decision_pending_invalid_or_expired', 'The pending decision confirmation did not match this call or expired; nothing was written.'));
        } else if (event.context.toolCallId === undefined || projectDir === undefined) {
          receiptDiagnostics.push(diagnostic('degraded', 'decision_pending_identity_missing', 'Host call identity or project directory is missing; nothing was written.'));
        } else if (!isDecisionRegistrationEnabledForHost(resolution.workspaceDir, 'workbuddy') || !minimalMetadataGranted) {
          receiptDiagnostics.push(diagnostic('degraded', 'decision_pending_not_authorized', 'Decision registration or minimal identity metadata is disabled; nothing was written.'));
        } else {
          const attested = readHostDecisionAttestation({
            governanceWorkspace: resolution.workspaceDir,
            host: 'workbuddy',
            sessionId: event.context.sessionId,
            callId: event.context.toolCallId,
            request: event.context.toolInput,
          });
          if (attested.status !== 'attested') {
            receiptDiagnostics.push(diagnostic('degraded', `decision_attestation_rejected:${attested.status}`, 'The PreToolUse attestation was missing, expired, or conflicted; nothing was written.'));
          } else {
            let canonicalProjectRoot: string | null = null;
            try {
              canonicalProjectRoot = realpathSync.native(projectDir);
            } catch {
              canonicalProjectRoot = null;
            }
            if (canonicalProjectRoot === null || canonicalProjectRoot !== attested.attestation.projectRoot) {
              receiptDiagnostics.push(diagnostic('degraded', 'decision_attestation_rejected:project_mismatch', 'The project directory did not match the PreToolUse attestation; nothing was written.'));
            } else {
              let connection: SqliteConnection | null = null;
              try {
                connection = new SqliteConnection({ workspaceDir: resolution.workspaceDir, readonly: false, bootstrapIfMissing: false });
                const callId = event.context.toolCallId;
                const invocationKey = attested.attestation.key;
                const finalReceipt = await registerModeDeclaration({
                  connection,
                  governanceWorkspace: resolution.workspaceDir,
                  host: 'workbuddy',
                  projectRoot: canonicalProjectRoot,
                  sessionId: event.context.sessionId,
                  input: event.context.toolInput,
                  mode: 'mcp_registration',
                  source: { invocationKey, requestDigest: expectedDigest },
                  stillAuthorized: () => {
                    if (!isDecisionRegistrationEnabledForHost(resolution.workspaceDir, 'workbuddy')) return false;
                    if (Date.now() >= expiryMs) return false;
                    const current = readHostDecisionAttestation({
                      governanceWorkspace: resolution.workspaceDir, host: 'workbuddy',
                      sessionId: event.context.sessionId, callId, request: event.context.toolInput,
                    });
                    if (current.status !== 'attested' || current.attestation.key !== invocationKey
                      || current.attestation.projectRoot !== canonicalProjectRoot) return false;
                    const latest = loadPdConfigForPlugin(resolution.workspaceDir);
                    return latest.ok && computeFeatureFlagsFromConfig(latest.effective).flags.host_identity_minimal_metadata?.enabled === true;
                  },
                });
                const receiptJson = JSON.stringify(finalReceipt);
                encoded = {
                  hookSpecificOutput: {
                    hookEventName: 'PostToolUse',
                    additionalContext: receiptJson,
                  },
                };
                if (finalReceipt.status !== 'registered') {
                  receiptDiagnostics.push(diagnostic('degraded', `decision_post_commit:${finalReceipt.status}`, 'The pending decision confirmation did not register; inspect the PostToolUse receipt.'));
                }
              } catch (error: unknown) {
                receiptDiagnostics.push(diagnostic('degraded', `decision_post_commit_failed:${errorMessage(error)}`, 'The PostToolUse decision commit failed; nothing was fabricated.'));
              } finally {
                connection?.close();
              }
            }
          }
        }
      }
    }
    if (event.kind === 'after_tool_call'
      && event.context.toolName !== undefined
      && isPainSubmitWorkbuddyToolName(event.context.toolName)
      && event.context.toolCallId !== undefined) {
      try {
        const fallback = await attemptPainReceiptFallback({
          workspaceDir: resolution.workspaceDir,
          toolName: event.context.toolName,
          toolResponse: event.context.toolOutput,
          // Identity comes from the EVENT's own session/call ids. The event's
          // `generation_id` (decoder `context.turnId`) is deliberately NOT
          // passed: its equivalence to a PD submission turn is unproven
          // (SPEC TD §1.3 field rules; Devin/CodeRabbit round — mapping it
          // would pin the recovery to a target the trajectory store cannot
          // resolve, wedging the task in waiting_for_target_evidence).
          identity: {
            sessionId: event.context.sessionId,
            toolCallId: event.context.toolCallId,
          },
          minimalMetadataGranted,
        });
        const line = painReceiptFallbackDiagnostic(fallback);
        if (line !== null) {
          const nextAction = fallback.status === 'not_applicable'
            ? undefined
            : fallback.outcome.status === 'recovered'
              ? 'The submission identity was restored on the original task; no resubmission is needed.'
              : fallback.outcome.status === 'already_bound'
                ? 'The original task already carries this identity; nothing to do.'
                : fallback.outcome.status === 'fact_recorded'
                  ? 'The late receipt was recorded separately. It did not change the task or restart diagnosis.'
                  : fallback.outcome.originalTaskAccepted === true
                    ? 'The original report was accepted. This receipt did not add evidence or change the task. No resubmission is needed.'
                    : fallback.outcome.reasonCode === 'late_receipt_observation_conflict'
                      ? 'The late receipt conflicts with the recorded identity. The original task was not changed. Do not resubmit.'
                      : fallback.outcome.reasonCode.startsWith('late_receipt_')
                        ? 'The late receipt did not provide usable evidence. The original task was not changed. Do not resubmit.'
                        : fallback.outcome.reasonCode === 'blocked_by_consent'
                          ? 'The Workspace has not granted minimal identity-metadata collection; enable host_identity_minimal_metadata in .pd/config.yaml if binding is wanted.'
                          : 'The recovery was refused and is not retried automatically; the submission stays legally unbound. Resubmit pd_submit_pain only if the binding is needed.';
          receiptDiagnostics.push(nextAction === undefined
            ? diagnostic('degraded', line, 'The receipt fallback outcome was recorded.')
            : diagnostic('degraded', line, nextAction));
        }
      } catch (error: unknown) {
        receiptDiagnostics.push(diagnostic('degraded', `pain_receipt_fallback_failed:${errorMessage(error)}`, 'The hook decision is unaffected; identity recovery for this call did not complete and is not retried automatically — the submission stays legally unbound.'));
      }
    }
    const finalOutput = receiptOutput(encoded);
    let intentWrite: RecordSessionIntentInjectedInput | undefined;
    if (pendingIntentEvent) {
      const output = finalOutput;
      if (pendingIntentEvent.intentDocHash && matchesIntentOutputDigest(output?.hookSpecificOutput?.additionalContext, pendingIntentEvent.intentDelivery?.blockDigest)) {
        intentWrite = { workspaceDir: resolution.workspaceDir, hostKind: 'workbuddy', sessionId: event.context.sessionId, contentHash: pendingIntentEvent.intentDocHash };
      }
      try { baseEmitter.recordRuntimeActivationsInjected(finalizeIntentDeliveryEvent(pendingIntentEvent, output?.hookSpecificOutput?.additionalContext)); }
      catch (error) { evidenceDiagnostics.push(diagnostic('degraded','intent_delivery_record_failed', errorMessage(error))); }
    }
    const stderr = [
      ...annotateContextWarnings(result.warnings ?? []).slice(0, 16).map((warning) => diagnostic('degraded', warning, 'Inspect the PD governance workspace state and retry; the hook stayed permissive (allow+warnings is degraded health, not fail-closed).')),
      ...evaluationDiagnostics,
      ...evidenceDiagnostics,
      ...autoDiagnostics,
      ...toolSemanticsDiagnostics,
      ...receiptDiagnostics,
    ];
    return { stdout: finalOutput, ...(intentWrite ? { intentWrite } : {}), exitCode: 0, stderr: [...stderr, ...(ownerReceipt === undefined ? [] : [ownerReceipt])] };
  } catch (error) {
    const reason = error instanceof WorkBuddyEncoderError ? error.reason : `runtime_failed:${errorMessage(error)}`;
    const nextAction = error instanceof WorkBuddyEncoderError ? error.nextAction : 'Inspect the PD governance workspace state and retry.';
    if (event.kind === 'before_tool_call') {
      // P02: exit 2 on the PreToolUse channel genuinely blocks the tool —
      // the only honest failure posture inside the supported governance path.
      return { stdout: null, exitCode: 2, stderr: [diagnostic('degraded', reason, `${nextAction} The tool call was blocked because PD could not verify it.`)] };
    }
    // UserPromptSubmit: protect the prompt (exit 2 clears it — P02).
    // after_tool_call: the tool already ran — report evidence degradation only.
    return { stdout: receiptOutput(null), exitCode: 0, stderr: [diagnostic('degraded', reason, nextAction), ...autoDiagnostics, ...(ownerReceipt === undefined ? [] : [ownerReceipt])] };
  }
}

// ─── Process-boundary belt (PRI-943 pattern, WorkBuddy exit-code semantics) ──
// No unrejected promise, unwritable stream, or unserializable result may reach
// node's default handling. Three failure modes (reproduced from spawned
// processes in tests/pd-hook-entry.test.ts):
//   * a write that THROWS synchronously — caught per write below;
//   * the host closing the pipe — an ASYNC 'error' event only a listener can
//     contain (ERR-156);
//   * the stdout JSON failing to SERIALIZE — per SPEC §4.4 never a silent
//     `{} + exit 0`: an undeliverable deny becomes exit 2 (P02: exit 2 blocks
//     even with stdout closed); every other channel keeps its exit code and
//     degrades observably on stderr.
let beltReported = false;
/**
 * Set once main() knows the registration channel: a STDOUT delivery failure
 * on the PreToolUse channel means a computed deny was lost, and P02 proved
 * exit 2 blocks the tool even with a dead stdout — so the belt escalates the
 * exit code instead of letting the tool run unblocked.
 */
let blockingChannelArmed = false;

function writeBeltDiagnostic(reason: string, nextAction: string): void {
  if (beltReported) return;
  beltReported = true;
  try {
    process.stderr.write(`${diagnostic('degraded', reason, nextAction)}\n`);
  } catch {
    // Both streams gone: no channel remains inside the belt's contract.
  }
}

function reportStdoutFailure(error: unknown): void {
  writeBeltDiagnostic(
    `hook_stream_failed:${errorMessage(error)}`,
    'The host closed the pipe; retry the hook invocation.',
  );
  // The deny bytes could not be delivered — the exit code is the only
  // remaining real blocker (P02: stdout-closed exit 2 still blocks).
  if (blockingChannelArmed && (process.exitCode ?? 0) === 0) process.exitCode = 2;
}

function reportStderrFailure(error: unknown): void {
  // stderr loss never loses a decision — stdout remains the contract channel.
  writeBeltDiagnostic(
    `hook_stream_failed:${errorMessage(error)}`,
    'The host closed the pipe; retry the hook invocation.',
  );
}

function writeStream(stream: 'stdout' | 'stderr', line: string, intentWrite?: RecordSessionIntentInjectedInput): boolean {
  try {
    if (stream === 'stdout' && intentWrite && line !== '{}') {
      process.stdout.write(`${line}\n`, (error) => {
        if (!error) recordSessionIntentInjected({ ...intentWrite, warn: (msg) => writeStream('stderr', diagnostic('degraded', msg, 'Inspect the session intent dedup cache.')) });
      });
    } else {
      process[stream].write(`${line}\n`);
    }
    return true;
  } catch (error) {
    if (stream === 'stdout') reportStdoutFailure(error);
    else reportStderrFailure(error);
    return false;
  }
}

function armStreamBelts(): void {
  process.stdout.on('error', reportStdoutFailure);
  process.stderr.on('error', reportStderrFailure);
}

/**
 * rc-8 + SPEC §4.4: serialization failure of the stdout contract is never a
 * silent `{} + exit 0`. Returns the serialized line, or null when nothing can
 * be delivered — plus whether an undeliverable deny must escalate this
 * invocation to a blocking exit 2 (PreToolUse channel only).
 */
function serializeStdout(value: WorkBuddyHookOutput, channelEventName: string | undefined): { line: string | null; escalateToBlocking: boolean } {
  try {
    return { line: JSON.stringify(value), escalateToBlocking: false };
  } catch (error) {
    writeBeltDiagnostic(
      `hook_stdout_serialize_failed:${errorMessage(error)}`,
      'Retry the invocation; the stdout contract could not be serialized.',
    );
    // An undeliverable deny loses the P02-verified blocking channel — the
    // exit code is the only remaining real blocker, so use it (PreToolUse
    // registration channel only; a UserPromptSubmit additionalContext loss
    // degrades without blocking so the prompt is preserved).
    return { line: null, escalateToBlocking: channelBlocksOnFailure(channelEventName) };
  }
}

async function main(): Promise<void> {
  // argv[2] is the wrapper's event argument (argv[0]=node, argv[1]=script).
  // Double-hole destructuring — eslint's member-access fix `[, x]` would
  // silently read argv[1] (the SCRIPT PATH) as the channel.
  const [, , channelEventName] = process.argv;
  blockingChannelArmed = channelBlocksOnFailure(channelEventName);
  let raw: string;
  try { raw = readFileSync(0, 'utf8'); }
  catch (error) {
    writeStream('stderr', diagnostic('degraded', `stdin_read_failed:${errorMessage(error)}`, 'Run the hook from WorkBuddy with JSON stdin.'));
    process.exitCode = 0;
    return;
  }
  let result: WorkBuddyPdHookResult;
  try {
    result = await processWorkbuddyHookInvocation(raw, channelEventName);
  } catch (error) {
    // Belt for an unexpected pre-dispatch throw: the host still gets a clean
    // neutral (empty stdout) instead of a bare crash — never stdout noise.
    writeStream('stderr', diagnostic('degraded', `hook_pipeline_unexpected:${errorMessage(error)}`, 'Retry the hook invocation; if it repeats, inspect PD stderr and the governance workspace config.'));
    result = { stdout: null, exitCode: 0, stderr: [] };
  }
  for (const line of result.stderr) {
    if (!writeStream('stderr', line)) break;
  }
  let {exitCode} = result;
  if (result.stdout !== null) {
    const { line, escalateToBlocking } = serializeStdout(result.stdout, channelEventName);
    const delivered = line !== null && writeStream('stdout', line, result.intentWrite);
    if (escalateToBlocking && exitCode === 0) exitCode = 2;
    // A serialized deny whose bytes could not REACH stdout (sync write throw)
    // must not degrade to exit 0: on the blocking channel the exit code is
    // then the only real blocker left (P02: stdout-closed exit 2 blocks).
    // The belt's reportStdoutFailure covers the ASYNC stream-error variant.
    if (!delivered && blockingChannelArmed && exitCode === 0) exitCode = 2;
  }
  process.exitCode = exitCode;
}

// Node resolves the main module through symlinks/junctions while argv[1]
// keeps the unresolved link path (npm shims, junctioned runtime dirs — the
// install layout junctions ~/.pd/runtime), so compare the raw URL first,
// then canonicalize through realpath (PRI-892 pattern).
function isMainModuleEntry(): boolean {
  const [, entry] = process.argv;
  if (!entry) return false;
  if (pathToFileURL(entry).href === import.meta.url) return true;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch (error) {
    if (path.basename(entry) !== path.basename(fileURLToPath(import.meta.url))) return false;
    writeStream('stderr', diagnostic('degraded', `entry_identity_unverified:${errorMessage(error)}`, 'Reinstall the WorkBuddy adapter; if it repeats, report this line together with the command that invoked the hook.'));
    return true;
  }
}

if (isMainModuleEntry()) {
  armStreamBelts();
  void main().catch((error: unknown) => {
    writeBeltDiagnostic(
      `hook_fatal:${errorMessage(error)}`,
      'Retry the hook invocation; if it repeats, report this line together with the command that invoked the hook.',
    );
    // The WorkBuddy neutral is EMPTY stdout — nothing to write here; the
    // process must terminate with a real exit code on every path.
    if (process.exitCode === undefined) process.exitCode = 0;
  });
}
