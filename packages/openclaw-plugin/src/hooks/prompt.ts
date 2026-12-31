 
 
import type { PluginHookBeforePromptBuildEvent, PluginHookAgentContext, PluginHookBeforePromptBuildResult, PluginLogger } from '../openclaw-sdk.js';
import { WorkspaceContext } from '../core/workspace-context.js';
import { describeExperimentWorkspaceViolation } from '../core/experiment-workspace-guard.js';
// local-worker-routing module and its routing helpers removed entirely per PRI-448.
// Routing guidance is no longer injected into prompts.
// Principle Context (SPEC v1.1 §8/§9.2, Batch 1): the legacy CURRENT_FOCUS
// read/compress/inject chain was retired — the prompt path performs zero
// Focus file I/O; CURRENT_FOCUS.md is now the Owner-maintained read-only
// Principle Context source consumed (after explicit authorization) by the
// shared Adaptive selector, never by the host prompt.
import { resolveTotalInjectionBudgetChars } from '@principles/core/runtime';
// PRI-1137: the plugin-local injection route (activation list reader + budget
// trimmer + adaptive intervention) is retired; the shared runtime is the only
// ordinary Runtime principle authority.
import type { ActivatedPrinciple, AdaptiveInterventionResult, PromptSelectionPolicy, Stage2ConversationContext } from '@principles/core/runtime';
import type { ControlledAdmissionClaim } from './controlled-admission.js';
import { nextSessionTurnOrdinal } from '@principles/core/trajectory-store';
import { truncateInjectionToBudget } from '@principles/core/prompt-builder';
// PRI-1137 retired the plugin-local activation reader; the shared runtime is
// the only ordinary Runtime principle authority (main's resolution, kept).
import type { ActivePrinciplePromptResult } from '@principles/host-runtime';
import { buildSituationGuidanceInjection, isAutomaticPainSubmissionAuthorized, resolveHostIntentLang, applyCueVerdictToRecordedDetection, openClawBatchCueEvidenceRef, CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID, recordCueFeedback } from '@principles/host-runtime';
import { hasBackReference, resolveCorrectionAnchor, type CorrectionAnchorResult } from '../core/correction-anchor.js';
import { SystemLogger } from '../core/system-logger.js';
import { safeReadIntentDoc, resetIntentDocCacheForTest } from '../core/intent-doc-reader.js';
import { buildIntentFrictionBlock } from '@principles/core/runtime';
import { isMinimalTrigger } from '@principles/core/prompt-builder';
import {
  resolveCurrentUserMessage,
  assembleAppendSystemContext,
  getOwnValue,
} from './prompt-helpers.js';
import { SignalCollectorHost, createSignalLlmClassifierFromConfig, isUserInteractionTrigger } from '../core/signal-collector-host.js';
import { isConversationCaptureAuthorized } from '../core/conversation-capture-auth.js';
import { normalizeWorkspaceKey } from '../utils/io.js';
import { createLiveSignalKeywordStore } from '../core/signal-keyword-store.js';
import { captureOpenclawUserTurnForTargetEvidence } from './openclaw-target-turn-capture.js';
import { confirmOpenclawRunTurnMessage, rememberOpenclawRunTurnCorrelation } from './openclaw-run-turn-correlation.js';
import type { PromptHookApi } from './prompt-types.js';
import {
  appliedPrincipleBudgetChars,
  prepareAdaptiveDelivery,
  resolveAdaptiveDeliveryState,
  finalizeAdaptiveDelivery,
  closeAdaptiveDeliveryJournal,
} from './prompt-adaptive-delivery.js';
import { commitOpenClawRuntimeEvidence } from './prompt-evidence-commit.js';
import {
  resolveDualSlotAppendContextMode,
  splitActivePrinciplesForDualSlot,
  syncPromptAfterDualSlotTruncation,
} from './dual-slot-context.js';

export { beginAdaptivePromptInvocation } from './prompt-adaptive-delivery.js';

// Match OpenClaw's bounded per-run prompt cache. The session identity is part of
// the key because protocol run IDs may be reused after a run terminates.
const MAX_PROCESSED_SIGNAL_RUNS_PER_WORKSPACE = 256;
/**
 * PRI-1137 final review P1-3: run claims now carry the PERSISTED ordinal the
 * claimed write produced. A duplicate callback for the same run reuses THAT
 * ordinal instead of re-reading the global `max(turn_index)+1` — the global
 * value may have advanced because a DIFFERENT run wrote a turn in between, and
 * a retry selecting on a foreign round would mislabel the invocation's window.
 * In-process by design (both callbacks of one run arrive in this plugin
 * process); no new persisted state is introduced.
 */
const _processedSignalRunKeys = new Map<string, Map<string, number | undefined>>();

function hasMessageRole(message: unknown, role: string): boolean {
  if (typeof message !== 'object' || message === null || !Object.hasOwn(message, 'role')) {
    return false;
  }
  return Object.getOwnPropertyDescriptor(message, 'role')?.value === role;
}

/**
 * `anchorReason` of a referenced snapshot entry (core `Stage2AssistantTurnSummary`),
 * derived from the already-exported `Stage2ConversationContext` — core's public
 * export surface is a frozen baseline, so no new core export is added for it.
 */
type Stage2AnchorReason = NonNullable<Stage2ConversationContext['recentAssistantTurns'][number]['anchorReason']>;

/**
 * F5: only a RESOLVED anchor may carry a snapshot kind. Map the full
 * CorrectionAnchorReason vocabulary onto the two snapshot kinds — a non-null
 * turnId is exactly 'latest_turn' (no back-reference) or
 * 'back_reference_tool_evidence' (back-reference words + tool evidence);
 * unresolved/no-turn anchors carry no kind at all.
 */
function snapshotAnchorReason(
  reason: CorrectionAnchorResult['reason'],
  turnId: number | null,
): Stage2AnchorReason | undefined {
  if (turnId === null) return undefined;
  return reason === 'back_reference_tool_evidence' ? 'back_reference_tool_evidence' : 'latest_turn';
}

function resolveSessionCorrectionAnchor(input: {
  wctx: WorkspaceContext;
  sessionId: string;
  messages: readonly unknown[];
  userMessage: string;
}): { turnId: number | null; reason: CorrectionAnchorResult['reason'] } {
  if (!input.messages.some((message) => hasMessageRole(message, 'assistant'))) return { turnId: null, reason: 'no_assistant_turn' };
  const turns = input.wctx.trajectory?.listAssistantTurns?.(input.sessionId) ?? [];
  const correctionThrough = hasBackReference(input.userMessage)
    ? turns.reduce<string | undefined>((latest, turn) =>
      turn.createdAt && (latest === undefined || turn.createdAt > latest) ? turn.createdAt : latest, undefined)
    : undefined;
  const toolCalls = input.wctx.trajectory?.listRecentToolCallSummariesForSession?.(input.sessionId, undefined, correctionThrough) ?? [];
  // R3 attribution: never assume "most recent" is the turn the Owner is
  // objecting to; a re-correction after an apology must skip back.
  const anchor = resolveCorrectionAnchor(
    input.userMessage,
    turns.map((turn) => ({ id: turn.id, text: turn.sanitizedText, createdAt: turn.createdAt })),
    toolCalls.map((call) => ({ toolName: call.toolName, createdAt: call.createdAt })),
  );
  if (anchor.reason === 'unresolved_back_reference') {
    SystemLogger.log(input.wctx.workspaceDir, 'SIGNAL_CORRECTION_ANCHOR_UNRESOLVED', JSON.stringify({
      sessionId: input.sessionId,
      reason: anchor.reason,
      nextAction: 'Ask the Owner which earlier answer the correction refers to; do not treat the latest turn as the target.',
    }));
  }
  // F5: the reason travels with the turn id so the Stage-2 snapshot can record
  // whether the referenced reply was Owner-anchored or inferred.
  return { turnId: anchor.turnId, reason: anchor.reason };
}

function resolveOriginalUserMessageForTargetEvidence(
  event: PluginHookBeforePromptBuildEvent,
  resolvedMessage: string,
): string | undefined {
  // The explicit host field is authoritative, including explicit empty/invalid
  // values (which must not revive prompt-derived history).
  const supplied = Object.getOwnPropertyDescriptor(event, 'currentUserMessage');
  if (supplied !== undefined) {
    return typeof supplied.value === 'string' && supplied.value.length > 0
      ? supplied.value
      : undefined;
  }

  // Embedded OpenClaw omits currentUserMessage/currentUserMessageId. Its
  // messages snapshot is usable only when the last user message is a plain
  // string and byte-for-byte equals the independently extracted prompt
  // message. A rebuilt prompt, history fragment or wrapper mismatch is not
  // promoted into source evidence.
  const messages = getOwnValue(event, 'messages');
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  // Only the final host message can be the turn that triggered this run.
  // Never walk backward to a prior user message if an assistant/tool message
  // follows it in the snapshot.
  const lastMessage = messages[messages.length - 1];
  if (
    typeof lastMessage !== 'object'
    || lastMessage === null
    || Array.isArray(lastMessage)
    || !hasMessageRole(lastMessage, 'user')
  ) {
    return undefined;
  }
  const content = getOwnValue(lastMessage, 'content');
  return typeof content === 'string' && content.length > 0 && content === resolvedMessage
    ? content
    : undefined;
}

function captureOpenclawTargetTurnForRun(input: {
  readonly event: PluginHookBeforePromptBuildEvent;
  readonly workspaceDir: string;
  readonly sessionId: string;
  readonly runId: string | undefined;
  readonly userTurnRowid: number;
  readonly resolvedMessage: string;
  readonly captureAuthorized: boolean;
  readonly logger?: Partial<PluginLogger>;
}): void {
  // F8 (2026-11-29 review): this write lands the ORIGINAL user message into
  // governance_observations — conversation body material. It obeys the ONE
  // fail-closed authority like every other capture surface: without an
  // authorized captureAuth (host flag AND consent ledger) nothing is written.
  if (!input.captureAuthorized) {
    input.logger?.warn?.('[PD:Prompt] target-turn evidence capture denied: conversation capture not authorized (host flag/consent)');
    return;
  }
  const text = resolveOriginalUserMessageForTargetEvidence(input.event, input.resolvedMessage);
  const nativeTurnId = getOwnValue(input.event, 'currentUserMessageId');
  const fallbackHostTurnId = `user-turn-row:${input.userTurnRowid}`;
  const validNativeTurnId = typeof nativeTurnId === 'string'
    && nativeTurnId.length > 0
    && nativeTurnId.length <= 200
    && nativeTurnId.trim() === nativeTurnId
    ? nativeTurnId
    : undefined;

  if (text === undefined) {
    // PRI-1319 follow-through (production incident 2026-12-15): the embedded
    // OpenClaw runtime exposes no byte-exact message snapshot, so the proof
    // above declines — and before this fix the run→turn correlation was never
    // registered either, wedging every MCP-submitted pain of the run into
    // waiting_for_receipt with no exit. The correlation is id-only in-memory
    // metadata, not body material; and `user-turn-row:<rowid>` is exact BY
    // CONSTRUCTION — the row was persisted by detectSync from THIS run's own
    // resolved input on this same hook stack. The governance body capture
    // below remains proof-gated; only the correlation registration is
    // decoupled. A native id is NOT trusted here: without the byte-exact
    // cross-check we cannot prove it names this message, while the rowid
    // always does.
    if (input.runId !== undefined && input.resolvedMessage.length > 0) {
      rememberOpenclawRunTurnCorrelation({
        workspaceDir: input.workspaceDir,
        sessionId: input.sessionId,
        runId: input.runId,
        targetTurnId: fallbackHostTurnId,
        message: input.resolvedMessage,
      });
    }
    return;
  }
  const targetTurnId = validNativeTurnId ?? fallbackHostTurnId;

  captureOpenclawUserTurnForTargetEvidence({
    workspaceDir: input.workspaceDir,
    sessionId: input.sessionId,
    hostTurnId: nativeTurnId,
    fallbackHostTurnId,
    text,
    ...(input.logger !== undefined ? { logger: input.logger } : {}),
  });
  if (input.runId !== undefined) {
    rememberOpenclawRunTurnCorrelation({
      workspaceDir: input.workspaceDir,
      sessionId: input.sessionId,
      runId: input.runId,
      targetTurnId,
      message: input.resolvedMessage,
    });
  }
}

function nextUserTurnIndex(wctx: WorkspaceContext, sessionId: string, messages: readonly unknown[]): number {
  const recordedTurns = wctx.trajectory?.listUserTurnsForSession?.(sessionId) ?? [];
  if (recordedTurns.length > 0) {
    return recordedTurns.reduce((max, turn) => Math.max(max, turn.turnIndex), 0) + 1;
  }
  return messages.filter((message) => hasMessageRole(message, 'user')).length + 1;
}

function claimSignalRun(workspaceDir: string, sessionIdentity: string, runId: string, ordinal?: number): boolean {
  const workspaceKey = normalizeWorkspaceKey(workspaceDir);
  let runKeys = _processedSignalRunKeys.get(workspaceKey);
  if (!runKeys) {
    runKeys = new Map<string, number | undefined>();
    _processedSignalRunKeys.set(workspaceKey, runKeys);
  }
  const runKey = `${sessionIdentity}\u0000${runId}`;
  if (runKeys.has(runKey)) return false;

  runKeys.set(runKey, ordinal);
  if (runKeys.size > MAX_PROCESSED_SIGNAL_RUNS_PER_WORKSPACE) {
    const oldestRunKey = runKeys.keys().next().value;
    if (typeof oldestRunKey === 'string') runKeys.delete(oldestRunKey);
  }
  return true;
}

function hasClaimedSignalRun(workspaceDir: string, sessionIdentity: string, runId: string): boolean {
  return _processedSignalRunKeys.get(normalizeWorkspaceKey(workspaceDir))?.has(`${sessionIdentity}\u0000${runId}`) ?? false;
}

/**
 * PRI-1137 final review P1-3: the ordinal persisted by THIS run's own
 * `user_turns` write (undefined when the claim carries none — e.g. a claim
 * recorded by a code path that did not read the ordinal).
 */
function claimedSignalRunOrdinal(workspaceDir: string, sessionIdentity: string, runId: string): number | undefined {
  return _processedSignalRunKeys.get(normalizeWorkspaceKey(workspaceDir))?.get(`${sessionIdentity}\u0000${runId}`);
}

/**
 * Reset all module-level prompt state for a workspace.
 * Intended for test isolation — call in beforeEach().
 */
export function resetPromptStateForTest(workspaceDir?: string): void {
  if (workspaceDir) {
    _processedSignalRunKeys.delete(normalizeWorkspaceKey(workspaceDir));
    resetIntentDocCacheForTest(workspaceDir);
  } else {
    _processedSignalRunKeys.clear();
    resetIntentDocCacheForTest();
  }
  // CodeRabbit #6: 清理 host 缓存,避免 rate-limit/classifier 状态跨测试泄漏
  _signalCollectorHosts.clear();
}

/**
 * SignalCollectorHost 实例缓存(per-workspace)。
 * 避免每条用户消息 new 一个 host;host 内部有 rate limit 状态需跨消息保留。
 */
const _signalCollectorHosts = new Map<string, SignalCollectorHost>();

export function getSignalCollectorHost(wctx: WorkspaceContext, logger?: PluginLogger): SignalCollectorHost {
  const workspaceKey = normalizeWorkspaceKey(wctx.workspaceDir);
  let host = _signalCollectorHosts.get(workspaceKey);
  if (!host) {
    // 从 .pd/config.yaml 的 signalCollector runtimeProfile 构造 LLM classifier(配置单轨化)。
    // 未配置/降级时返回 null,host 走纯关键词模式(spec §3.3 决策3)。
    const llmClassifier = createSignalLlmClassifierFromConfig(wctx, logger);
    // P0-B: 检测词库走 live provider(learned correction cues 无需重启即生效,
    // optimizer 写 correction_keywords.json 后下一次 detectSync 消费)。
    const liveStore = createLiveSignalKeywordStore(wctx, logger);
    host = new SignalCollectorHost(wctx, {
      llmClassifier,
      keywordStoreProvider: () => liveStore.resolve(),
      // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1 / §6.1: the same verdict as ONE
      // contribution bound to the original turn (shared write path, idempotent).
      // A delivery without a persisted turn row, with a legacy content-hash
      // occurrence id, or without the original attribution has nothing to bind
      // to and is skipped — never learned from.
      cueVerdictRecorder: (delivery) => {
        if (delivery.userTurnRowid === undefined || delivery.occurrenceId.startsWith('legacy:')) return;
        if (delivery.detection === null) {
          // Batch confirmation: the facts were recorded when the candidate was
          // queued; without that record there is nothing to bind the verdict to.
          const detectionKey = `openclaw|${delivery.sessionId}|user_turn:${delivery.userTurnRowid}`;
          const appliedBatch = applyCueVerdictToRecordedDetection({
            workspaceDir: wctx.workspaceDir,
            domain: CORRECTION_CUE_DOMAIN_ID,
            targetId: CORRECTION_CUE_TARGET_ID,
            detectionKey,
            source: { kind: 'classifier', evidenceRef: openClawBatchCueEvidenceRef(detectionKey) },
            verdict: delivery.verdict,
          });
          if (!appliedBatch.ok) logger?.warn?.(`[PD:SignalCollector] batch cue feedback not applied: ${appliedBatch.reason}`);
          return;
        }
        const applied = recordCueFeedback({
          workspaceDir: wctx.workspaceDir,
          domain: CORRECTION_CUE_DOMAIN_ID,
          target: { id: CORRECTION_CUE_TARGET_ID, active: true },
          source: { kind: 'classifier', evidenceRef: `openclaw:${delivery.sessionId}:${delivery.userTurnRowid}` },
          verdict: delivery.verdict,
          detection: {
            detectionKey: `openclaw|${delivery.sessionId}|user_turn:${delivery.userTurnRowid}`,
            hostKind: 'openclaw',
            recalled: delivery.detection.recalled,
            storeRevision: delivery.detection.storeRevision,
            attribution: delivery.detection.attribution,
          },
        });
        if (!applied.ok) logger?.warn?.(`[PD:SignalCollector] cue feedback not recorded: ${applied.reason}`);
      },
      // §4.1: a candidate queued for batch confirmation records the facts of its
      // original scan now (the queue row carries no attribution); the verdict is
      // applied to that record when the batch confirmation settles.
      cueDetectionRecorder: ({ sessionId, userTurnRowid, occurrenceId, detection }) => {
        const recorded = recordCueFeedback({
          workspaceDir: wctx.workspaceDir,
          domain: CORRECTION_CUE_DOMAIN_ID,
          target: { id: CORRECTION_CUE_TARGET_ID, active: true },
          source: { kind: 'classifier', evidenceRef: `openclaw-pending:${occurrenceId}` },
          verdict: 'unknown',
          detection: {
            detectionKey: `openclaw|${sessionId}|user_turn:${userTurnRowid}`,
            hostKind: 'openclaw',
            recalled: detection.recalled,
            storeRevision: detection.storeRevision,
            attribution: detection.attribution,
          },
        });
        if (!recorded.ok) logger?.warn?.(`[PD:SignalCollector] queued cue detection not recorded: ${recorded.reason}`);
      },
      // B-class authorization (Pain Ingress SPEC §9.6): the Workspace's own
      // .pd/config.yaml features.automatic_pain_submission flag — read lazily
      // per signal, so enabling/revoking never needs a host restart.
      isAutoPainAuthorized: () => isAutomaticPainSubmissionAuthorized(wctx.workspaceDir),
    });
    _signalCollectorHosts.set(workspaceKey, host);
  }
  return host;
}

/**
 * OpenClaw API Prompt Hook
 * Constructs the system prompt injected into LLM context for Principles Disciple
 */

/**
 * PRI-1137: native hook events whose PRE-SELECTION round preparation already
 * ran. Keyed on the native event object — the SAME object instance reaches
 * both `prepareOpenClawPromptRound` (through the shared `roundKeyProvider`)
 * and the post-selection `handleBeforePromptBuild` callback. It is the only
 * deduplication signal that also covers a host invocation WITHOUT a runId,
 * where the run-claim key cannot distinguish two hook calls.
 */
const _roundPreparedEvents = new WeakSet<object>();
/**
 * W2-2: native hook events where `prepareOpenClawPromptRound` invoked
 * `SignalCollectorHost.detectSync()` and persisted a `user_turns` row
 * (which already runs anchor resolution and upserts the session via
 * `recordUserTurn`). Kept separate from `_roundPreparedEvents` because
 * `_roundPreparedEvents` is also populated on early returns (idempotent
 * replay, empty message, non-interactive trigger, unresolvable message,
 * agent-to-agent) and failed `user_turns` writes where `handleBeforePromptBuild`
 * must still record the session.
 */
const _roundDetectSyncEvents = new WeakSet<object>();

/**
 * PRI-1137 PRE-SELECTION phase for the OpenClaw shared prompt route.
 *
 * The shared runtime must know the session round BEFORE it selects principles
 * (`buildActivePrinciplePromptContext` → roundKey), but OpenClaw's user-turn
 * record is written by `SignalCollectorHost.detectSync`, which the plugin
 * previously ran inside `handleBeforePromptBuild` — i.e. AFTER the shared
 * selection. Calling `nextSessionTurnOrdinal` before that write would read a
 * PREVIOUS round and shift the rotation by one turn.
 *
 * So the plugin preparation is split in two halves that share ONE write:
 *   - pre-selection (this function): signal collection + user_turns write,
 *     then read the trusted ordinal;
 *   - post-selection (`handleBeforePromptBuild`): skips signal collection for
 *     an event already claimed here and assembles the host context.
 *
 * The returned ordinal is exactly `max(turn_index) + 1` AFTER this turn is
 * persisted — the same derivation the former plugin-local route used, so the
 * two routes agreed turn-for-turn. No unconditional `+1` offset is applied
 * anywhere.
 *
 * PRI-1137 final review P1-3 — a round key is returned ONLY when this
 * invocation has a real, persisted round of its own:
 *   - a run already claimed here reuses ITS OWN persisted ordinal (never the
 *     global counter, which a concurrent run's write may have advanced);
 *   - a fresh user-interaction write that reports `user_turn_persisted`
 *     claims the ordinal it just produced;
 *   - EVERYTHING ELSE — no sessionId, no resolvable user message, a message
 *     resolution failure, a non-interactive trigger (heartbeat/cron), an
 *     agent-to-agent message, a write that did not persist, an unreadable
 *     trajectory DB, a non-integer ordinal — returns `undefined` and the
 *     selection degrades to `legacy_fifo_prefix_v1`. Previously a write-free
 *     invocation still read the global ordinal and claimed fair rotation on a
 *     round it never recorded (a heartbeat could re-present the last window
 *     as a fresh fair rotation, and an empty session yielded a fabricated
 *     round 1). A constant round is never fabricated.
 */
export function prepareOpenClawPromptRound(
  event: PluginHookBeforePromptBuildEvent,
  ctx: PluginHookAgentContext & { api?: PromptHookApi },
): number | undefined {
  const logger = ctx.api?.logger;
  const { workspaceDir, sessionId, trigger, runId, sessionKey } = ctx;
  if (!workspaceDir) return undefined;
  // P0-1 second line of defence: never build or persist a round for a workspace
  // outside the experiment root. Production mode is unaffected.
  const isolationViolation = describeExperimentWorkspaceViolation(workspaceDir);
  if (isolationViolation) {
    logger?.error?.(`[PD:Prompt] Experiment isolation refused workspace ${workspaceDir}: ${isolationViolation.message} ${isolationViolation.nextAction}`);
    return undefined;
  }

  let wctx: WorkspaceContext;
  try {
    wctx = WorkspaceContext.fromHookContext(ctx);
  } catch (error) {
    logger?.warn?.(`[PD:Prompt] pre-selection workspace context unavailable: ${String(error)} → legacy_fifo_prefix_v1`);
    return undefined;
  }

  // ── idempotent replay: reuse THIS run's own persisted ordinal ──
  // P1-3: never re-read the global counter here — a concurrent run may have
  // recorded a further turn since, and the retry must select on the round its
  // own write produced, not on a foreign one.
  const sessionIdentity = sessionKey ?? sessionId;
  if (runId !== undefined && sessionIdentity !== undefined && hasClaimedSignalRun(wctx.workspaceDir, sessionIdentity, runId)) {
    // runId may be reused after a run ends. Confirm that the prompt still
    // resolves to the exact persisted user-turn text before reusing its row id.
    if (sessionId !== undefined) {
      let replayMessage = '';
      try {
        replayMessage = resolveCurrentUserMessage(event, sessionId).message;
      } catch {
        // Empty text intentionally quarantines the mapping below.
      }
      confirmOpenclawRunTurnMessage({
        workspaceDir: wctx.workspaceDir,
        sessionId,
        runId,
        message: replayMessage,
      });
    }
    const replayed = claimedSignalRunOrdinal(wctx.workspaceDir, sessionIdentity, runId);
    if (typeof replayed === 'number' && Number.isInteger(replayed) && replayed >= 1) {
      logger?.info?.(`[PD:Prompt] round key replayed for claimed run: round=${replayed}, sessionId=${sessionId?.substring(0, 20)}`);
      _roundPreparedEvents.add(event);
      return replayed;
    }
    logger?.warn?.('[PD:Prompt] claimed run carries no valid ordinal → legacy_fifo_prefix_v1');
    _roundPreparedEvents.add(event);
    return undefined;
  }

  // ── pre-selection half: the ONE signal-collection write for this invocation ──
  let currentUserMessage = '';
  let isAgentToAgent = false;
  let messageResolvable = true;
  try {
    const resolved = resolveCurrentUserMessage(event, sessionId);
    currentUserMessage = resolved.message;
    isAgentToAgent = resolved.isAgentToAgent;
  } catch (error) {
    // P1-3: an unresolvable message means the round fact for THIS invocation
    // cannot be established — degrade to FIFO instead of reading an ordinal
    // whose owning write never happened.
    messageResolvable = false;
    logger?.warn?.(`[PD:Prompt] pre-selection user message resolution failed: ${String(error)} → legacy_fifo_prefix_v1`);
  }
  const isUserInteraction = isUserInteractionTrigger(trigger);
  _roundPreparedEvents.add(event);

  if (!messageResolvable) return undefined;
  if (!(currentUserMessage && sessionId && isUserInteraction && !isAgentToAgent)) {
    // P1-3: no write will happen for this invocation (empty message,
    // heartbeat/cron trigger, agent-to-agent traffic, missing sessionId) — so
    // it has NO round of its own and must not claim fair rotation on one.
    if (isUserInteraction && !isAgentToAgent && !currentUserMessage) {
      logger?.info?.('[PD:Prompt] no resolvable user message this invocation → no round key (legacy_fifo_prefix_v1)');
    } else if (!isUserInteraction) {
      logger?.info?.(`[PD:Prompt] non-interactive trigger (${trigger ?? 'unknown'}) records no round → legacy_fifo_prefix_v1`);
    }
    return undefined;
  }
  // Fix-A (P0 consent re-audit): resolve capture authorization ONCE per
  // persisting invocation; the signal collector persists body only when
  // authorized, otherwise a fact-only round row.
  const captureAuth = isConversationCaptureAuthorized(workspaceDir, ctx.api?.pluginEntry);
  if (!runId) {
    logger?.warn?.(`[PD:Prompt] runId missing; signal collection cannot be deduplicated: sessionId=${sessionId.substring(0, 20)}`);
  }
  let referencesAssistantTurnId: number | null = null;
  let correctionAnchorReason: Stage2AnchorReason | undefined;
  try {
    const anchor = resolveSessionCorrectionAnchor({
      wctx,
      sessionId,
      messages: event.messages,
      userMessage: currentUserMessage ?? '',
    });
    referencesAssistantTurnId = anchor.turnId;
    correctionAnchorReason = snapshotAnchorReason(anchor.reason, anchor.turnId);
  } catch (error) {
    logger?.warn?.(`[PD:Prompt] pre-selection assistant-turn anchor unavailable: ${String(error)}`);
  }
  try {
    const outcome = getSignalCollectorHost(wctx, logger).detectSync(
      currentUserMessage, sessionId, trigger ?? 'api',
      {
        referencesAssistantTurnId,
        ...(correctionAnchorReason !== undefined ? { anchorReason: correctionAnchorReason } : {}),
        turnIndex: nextUserTurnIndex(wctx, sessionId, event.messages),
        captureAuthorized: captureAuth.authorized,
        ...(captureAuth.authorized ? {} : { captureDenyReason: captureAuth.reason }),
        pluginEntry: ctx.api?.pluginEntry,
        ...(runId ? { idempotencyKey: `${sessionKey ?? sessionId}\u0000${runId}` } : {}),
      },
    );
    if (outcome?.status !== 'user_turn_persisted') {
      // The write did not land (threw / no rowid / stub returned nothing):
      // no new round exists to key on, and the run must NOT be claimed so a
      // later retry can still collect. Do not add to _roundDetectSyncEvents so
      // handleBeforePromptBuild still records the session.
      const reason = outcome?.status === 'user_turn_persist_failed'
        ? outcome.reason
        : `collector_status_${String(outcome?.status ?? 'missing')}`;
      logger?.warn?.(
        `[PD:Prompt] pre-selection user_turns not persisted (${reason}) → legacy_fifo_prefix_v1`,
      );
      return undefined;
    }
    _roundDetectSyncEvents.add(event);
    captureOpenclawTargetTurnForRun({
      event,
      workspaceDir: wctx.workspaceDir,
      sessionId,
      runId,
      userTurnRowid: outcome.userTurnRowid,
      resolvedMessage: currentUserMessage,
      captureAuthorized: captureAuth.authorized,
      ...(logger !== undefined ? { logger } : {}),
    });
  } catch (error) {
    // Detection failure means "no confirmed persistence" — no round key.
    logger?.warn?.(`[PD:Prompt] pre-selection signal collection failed: ${String(error)} → legacy_fifo_prefix_v1`);
    return undefined;
  }

  // ── round authority: only the persisted OpenClaw user_turns counter ──
  try {
    const ordinal = nextSessionTurnOrdinal(wctx.workspaceDir, sessionId);
    if (typeof ordinal === 'number' && Number.isInteger(ordinal) && ordinal >= 1) {
      // Claim with the ordinal THIS write produced — retries of the same run
      // replay exactly this round (P1-3 race fix).
      if (runId) claimSignalRun(wctx.workspaceDir, sessionKey ?? sessionId, runId, ordinal);
      logger?.info?.(`[PD:Prompt] round key resolved: round=${ordinal}, sessionId=${sessionId.substring(0, 20)}`);
      return ordinal;
    }
    logger?.warn?.(`[PD:Prompt] round key invalid (${String(ordinal)}); falling back to legacy_fifo_prefix_v1`);
    return undefined;
  } catch (error) {
    logger?.warn?.(`[PD:Prompt] round key unavailable (trajectory DB unreadable): ${String(error)} → legacy_fifo_prefix_v1`);
    return undefined;
  }
}

export async function handleBeforePromptBuild(
  event: PluginHookBeforePromptBuildEvent,
  ctx: PluginHookAgentContext & { api?: PromptHookApi },
  sharedActivePrinciplePrompt?: ActivePrinciplePromptResult,
): Promise<PluginHookBeforePromptBuildResult | void> {
  const {workspaceDir} = ctx;
  const adaptiveStartedAt = Date.now();
  const logger = ctx.api?.logger;
  logger?.info?.(`[PD:Prompt] handleBeforePromptBuild called: workspaceDir=${!!workspaceDir}, trigger=${ctx.trigger}, sessionId=${ctx.sessionId?.substring(0, 20)}`);
  if (!workspaceDir) {
    logger?.warn?.(`[PD:Prompt] workspaceDir is missing — skipping PD context injection`);
    return;
  }

  // P0-1 second line of defence (same contract as prepareOpenClawPromptRound):
  // an experiment instance must never read or write against a workspace outside
  // its root. Production mode is unaffected.
  const isolationViolation = describeExperimentWorkspaceViolation(workspaceDir);
  if (isolationViolation) {
    logger?.error?.(`[PD:Prompt] Experiment isolation refused workspace ${workspaceDir}: ${isolationViolation.message} ${isolationViolation.nextAction}`);
    return;
  }

  const wctx = WorkspaceContext.fromHookContext(ctx);
  const { runId, sessionKey, trigger, sessionId } = ctx;
  const isUserInteraction = isUserInteractionTrigger(trigger);
  const detectSyncAlreadyRan = _roundDetectSyncEvents.delete(event);
  const roundPrepared = _roundPreparedEvents.delete(event);
  const preparedAdaptive = prepareAdaptiveDelivery({
    ctx,
    wctx,
    workspaceDir,
    adaptiveStartedAt,
    sharedActivePrinciplePrompt,
  });
  if (preparedAdaptive.sharedActivePrinciplePrompt) {
    sharedActivePrinciplePrompt = preparedAdaptive.sharedActivePrinciplePrompt;
  }
  const adaptiveMapping = preparedAdaptive.adaptiveMapping;
  const mappingTarget = preparedAdaptive.mappingTarget;
  const principleMappingChanged = preparedAdaptive.principleMappingChanged;
  const adaptiveInvocationId = preparedAdaptive.adaptiveInvocationId;
  const recordAdaptive = preparedAdaptive.recordAdaptive;
  const adaptiveJournalContext = preparedAdaptive.adaptiveJournalContext;

  // PRI-647: trajectory session recording and assistant-turn anchoring are
  // observability side-effects only. A closed/disposed trajectory connection
  // (plugin service stop during config hot-reload) must never abort the prompt
  // build and drop every injected principle - fail open like the other side
  // channels (evolution, Runtime, INTENT). OpenClaw sends the current
  // model-visible user input in event.prompt; event.messages contains prepared
  // history and must only be used for lineage and turn indexing.
  let correctionReferencesAssistantTurnId: number | null = null;
  let correctionAnchorReason: Stage2AnchorReason | undefined;
  if (!detectSyncAlreadyRan) {
    try {
      if (sessionId) {
        wctx.trajectory?.recordSession?.({ sessionId });
      }
      if (sessionId && isUserInteraction && !roundPrepared) {
        const anchor = resolveSessionCorrectionAnchor({
          wctx,
          sessionId,
          messages: event.messages,
          userMessage: event.prompt ?? '',
        });
        correctionReferencesAssistantTurnId = anchor.turnId;
        correctionAnchorReason = snapshotAnchorReason(anchor.reason, anchor.turnId);
      }
    } catch (trajectoryErr) {
      // PRI-647 observability: record the trajectory side-channel failure as a
      // structured event (never throws) so the state stays observable without
      // changing the fail-open behavior.
      wctx.eventLog.recordTrajectoryObservabilityFailure({
        sessionId,
        reason: String(trajectoryErr).slice(0, 200),
        nextAction: 'Restart the plugin services or repair the trajectory database connection; prompt injection continues without turn anchoring.',
      });
      logger?.warn?.(
        `[PD:Prompt] Trajectory observability unavailable, continuing without turn anchoring: ${String(trajectoryErr)}`
      );
    }
  }

  // Minimal mode: heartbeat and subagents skip most context to reduce tokens
  const isMinimalMode = isMinimalTrigger(trigger as string | undefined, sessionId as string | undefined);

  // ──── STRUCTURE (Optimized for WebUI UX + Prompt Caching) ────
  // prependSystemContext: Owner-approved Runtime behavior directives only.
  // appendSystemContext: INTENT.md reference only when intent_engineering is enabled.
  // prependContext: retained as the host result contract; no legacy static blocks.

   
   
  let prependSystemContext = '';
  let prependContext = '';
  let appendSystemContext = '';

  // ──── 1. prependSystemContext: Runtime behavior directives only ────
  // Static host-independent governance headers were retired in PR 2A. This
  // block remains empty unless validated Owner-approved Runtime principles
  // are selected by the shared host-runtime route below.

  // ─────────────────────────────────────────────────3. User message extraction
  // Extract actual user message from prompt (handles boot checks + Feishu wrappers)
  // and detect agent-to-agent messages.
  // PRI-1137 final review P1-3: a resolution failure must degrade THIS concern
  // (no message-scoped behavior) instead of failing the whole prompt build —
  // the shared selection already degraded to FIFO via the pre-selection phase.
  let currentUserMessage = '';
  // Invariant: stays `false` when `detectSyncAlreadyRan` is true because
  // `prepareOpenClawPromptRound` returns early on agent-to-agent traffic
  // (never adding it to `_roundDetectSyncEvents`), and the branch below skips
  // signal collection whenever `detectSyncAlreadyRan` is true.
  let isAgentToAgent = false;
  if (!detectSyncAlreadyRan) {
    try {
      ({ message: currentUserMessage, isAgentToAgent } = resolveCurrentUserMessage(event, sessionId));
    } catch (error) {
      logger?.warn?.(`[PD:Prompt] post-selection user message resolution failed: ${String(error)} — message-scoped injection skipped`);
    }
  }

  // 在 isAgentToAgent 解析之后调用,避免 agent-to-agent 流量被误当用户纠正(CodeRabbit #7)。
  if (detectSyncAlreadyRan) {
    // PRI-1137 / W2-2: the shared route's pre-selection phase already ran
    // SignalCollectorHost (and anchor resolution, captureAuth, session upsert,
    // and message extraction) for this invocation. Repeating any of them here
    // would duplicate hot-path work and could double-write user_turns.
    logger?.info?.('[PD:Prompt] signal collection already performed by the pre-selection round phase');
  } else if (currentUserMessage && sessionId && isUserInteraction && !isAgentToAgent) {
    if (roundPrepared) {
      // Early-return prepared event (e.g. idempotent replay): still record the
      // session above, but skip captureAuth and avoid re-running detectSync.
      logger?.info?.('[PD:Prompt] signal collection already performed by the pre-selection round phase');
    } else if (runId && hasClaimedSignalRun(wctx.workspaceDir, sessionKey ?? sessionId, runId)) {
      confirmOpenclawRunTurnMessage({
        workspaceDir: wctx.workspaceDir,
        sessionId,
        runId,
        message: currentUserMessage,
      });
      logger?.info?.(`[PD:Prompt] duplicate signal run skipped: runId=${runId}, sessionId=${sessionId.substring(0, 20)}`);
    } else {
      // Fix-A: resolve capture authority only on the non-prepared, unclaimed
      // path that will actually invoke detectSync.
      const captureAuth = isConversationCaptureAuthorized(workspaceDir, ctx.api?.pluginEntry);
      if (!runId) {
        logger?.warn?.(`[PD:Prompt] runId missing; signal collection cannot be deduplicated: sessionId=${sessionId.substring(0, 20)}`);
      }
      // trigger ?? 'api':detectSync 的 trigger 参数必须为具体值(host 内部用
      // isUserInteractionTrigger 判定,undefined 会被接受但下游日志/标签需要具体值)。
      const outcome = getSignalCollectorHost(wctx, logger).detectSync(
        currentUserMessage, sessionId, trigger ?? 'api',
        {
          referencesAssistantTurnId: correctionReferencesAssistantTurnId,
          ...(correctionAnchorReason !== undefined ? { anchorReason: correctionAnchorReason } : {}),
          turnIndex: nextUserTurnIndex(wctx, sessionId, event.messages),
          captureAuthorized: captureAuth.authorized,
          ...(captureAuth.authorized ? {} : { captureDenyReason: captureAuth.reason }),
          pluginEntry: ctx.api?.pluginEntry,
        },
      );
      if (outcome?.status === 'user_turn_persisted') {
        captureOpenclawTargetTurnForRun({
          event,
          workspaceDir: wctx.workspaceDir,
          sessionId,
          runId,
          userTurnRowid: outcome.userTurnRowid,
          resolvedMessage: currentUserMessage,
          captureAuthorized: captureAuth.authorized,
          ...(logger !== undefined ? { logger } : {}),
        });
      }
      // PRI-1137: a run is claimed only when its user_turns row really landed,
      // so a failed write stays retryable instead of looking "already
      // collected". P1-3: the claim carries the ordinal this write produced,
      // so a retry of the same run replays THIS round.
      if (runId && outcome?.status === 'user_turn_persisted') {
        let claimedOrdinal: number | undefined;
        try {
          const ordinal = nextSessionTurnOrdinal(wctx.workspaceDir, sessionId);
          if (typeof ordinal === 'number' && Number.isInteger(ordinal) && ordinal >= 1) claimedOrdinal = ordinal;
        } catch {
          // Claim without an ordinal — a replay of this run then degrades to
          // FIFO rather than selecting on a foreign round (P1-3).
        }
        claimSignalRun(wctx.workspaceDir, sessionKey ?? sessionId, runId, claimedOrdinal);
      }
    }
  }

  // 注:SignalCollectorHost.detectSync 已在上文 correction 段(:259)统一调用一次,
  // 覆盖 correction + empathy 全部检测职责(含 lineage + turnIndex)。
  // 此处不再重复调用,避免同一消息双重写入 user_turns 和重复触发 STRONG 分流。


  // ──── 6. Attitude/personality prompt injection removed per PRI-291 (MVP diet).
  // GFI scoring and its prompt surface were removed in GFI-COMPLETE-REMOVAL-001.

  // Project Context / Working Memory injection retired (SPEC v1.1 §9.2, OD-C):
  // the old projectFocus summary/full chain read, auto-compressed and injected
  // CURRENT_FOCUS.md into the host prompt. CURRENT_FOCUS.md is now the
  // Owner-maintained Principle Context source; it never enters the host prompt
  // and this hook performs zero Focus file I/O. The legacy `projectFocus`
  // config key remains loadable (deprecated, no runtime effect).

  let runtimePrinciplesContent = '';

  let adaptiveDirectiveText: string | undefined;
  let adaptiveOutcome: AdaptiveInterventionResult | undefined;
  let adaptiveAdmissionId: string | undefined;
  let adaptiveOperatorAdmission: (ControlledAdmissionClaim['identity'] & { claimId: string; status: 'claimed' }) | undefined;
  let adaptiveExpectedTarget: ActivatedPrinciple | undefined;
  let adaptiveDisplaced: ActivatedPrinciple | undefined;
  let adaptiveTargetBody: string | undefined;
  let adaptiveDeadlineAt = 0;
  let adaptiveBaseline: { text: string; ids: string[] } | undefined;
  let adaptiveSafeFallback: { text: string; ids: string[] } | undefined;
  let adaptivePrefix = '';
  const runtimePrincipleIds = new Set<string>();
  // PRI-904: fair-rotation selection diagnostics, hoisted for the event below.
  let v2SelectionPolicy: PromptSelectionPolicy | undefined;
  let v2EligibleCount: number | undefined;
  let v2RotationStartIndex: number | undefined;
  // Round provenance: a fair_rotation_v1 selection is only emitted together
  // with the session-turn ordinal that produced it, so every rotating
  // selection is traceable to the round fact that caused it.
  let v2RoundOrdinal: number | undefined;
  let v2DroppedActivationIds: string[] | undefined;
  let v2OversizedActivationIds: string[] | undefined;
  // Owner-approved Runtime principles are the single prompt-injection
  // authority. Hoisted so the owner_approved_behavior_directives section can
  // access them.
  // PRI-1137: the plugin-local injection route is retired — the shared runtime
  // is the ONLY source of ordinary Runtime principles; there is no local fallback.
  let v2ResultWarnings: string[] = [];
  let runtimeSelectionResolved = false;
  try {
    if (sharedActivePrinciplePrompt) {
      v2ResultWarnings = sharedActivePrinciplePrompt.warnings;
      if (v2ResultWarnings.length > 0) {
        // Data-integrity warnings (unreadable artifacts, malformed content,
        // broken config) must stay at warn: they are degradations the Owner
        // must see, not routine info. Benign states (feature disabled, no
        // runtime DB yet) stay at info to avoid per-turn warn spam.
        const integrity = v2ResultWarnings.some((w) =>
          /^(config_invalid|artifact_|activation_db_unreadable|prompt_activation_authority_unavailable)/.test(w));
        const line = `[PD:Runtime] Activation read warnings: ${v2ResultWarnings.join('; ')}`;
        if (integrity) logger?.warn?.(line);
        else logger?.info?.(line);
      }
    } else {
      // Every production OpenClaw prompt arrives through the shared runtime.
      // An absent result is a wiring failure, not a reason to re-run the
      // retired plugin-local reader (rc-9: the absence stays observable).
      logger?.warn?.('[PD:Runtime] shared prompt result missing — no Runtime principles injected on this invocation');
    }

    if (sharedActivePrinciplePrompt) {
      const adaptiveState = resolveAdaptiveDeliveryState({
        event,
        sessionId,
        adaptiveStartedAt,
        isUserInteraction,
        isAgentToAgent,
        isMinimalMode,
        sharedActivePrinciplePrompt,
        adaptiveMapping,
        mappingTarget,
        principleMappingChanged,
      });
      sharedActivePrinciplePrompt = adaptiveState.sharedActivePrinciplePrompt;
      adaptiveDirectiveText = adaptiveState.adaptiveDirectiveText;
      adaptiveOutcome = adaptiveState.adaptiveOutcome;
      adaptiveAdmissionId = adaptiveState.adaptiveAdmissionId;
      adaptiveOperatorAdmission = adaptiveState.adaptiveOperatorAdmission;
      adaptiveExpectedTarget = adaptiveState.adaptiveExpectedTarget;
      adaptiveDisplaced = adaptiveState.adaptiveDisplaced;
      adaptiveTargetBody = adaptiveState.adaptiveTargetBody;
      adaptiveDeadlineAt = adaptiveState.adaptiveDeadlineAt;
      adaptiveBaseline = adaptiveState.adaptiveBaseline;
      adaptiveSafeFallback = adaptiveState.adaptiveSafeFallback;
      runtimePrinciplesContent = sharedActivePrinciplePrompt.additionalContext;
      for (const id of sharedActivePrinciplePrompt.principleIds) runtimePrincipleIds.add(id);
      v2SelectionPolicy = sharedActivePrinciplePrompt.selectionPolicy;
      v2EligibleCount = sharedActivePrinciplePrompt.eligibleCount;
      v2RotationStartIndex = sharedActivePrinciplePrompt.rotationStartIndex;
      // PRI-1137: the shared selection carries the trusted round it advanced
      // on; the injected event records the same fact instead of omitting it.
      v2RoundOrdinal = sharedActivePrinciplePrompt.selectionRoundOrdinal;
      v2DroppedActivationIds = sharedActivePrinciplePrompt.droppedActivationIds;
      v2OversizedActivationIds = sharedActivePrinciplePrompt.oversizedActivationIds;
      runtimeSelectionResolved = true;
    }

  } catch (e) {
    logger?.warn?.(`[PD:Runtime] Failed to read Runtime V2 prompt activations: ${String(e)}`);
  }

  // ── PRI-467: Intent Engineering — INTENT.md friction block injection ──
  // SPEC §13.1: inject when INTENT.md exists and safeReadIntentDoc ok=true.
  // SPEC §14.1 Mode A: prompt-only — no output-hook capture, no check_emitted counter.
  let intentBlockContent: string | undefined;
  try {
    const intentLang = resolveHostIntentLang(workspaceDir);
    const intentResult = safeReadIntentDoc(workspaceDir, intentLang, { logger });
    if (intentResult.ok && intentResult.doc) {
      // Same deterministic section classification as Stage A: template /
      // blank sections never reach the prompt as strategic instructions.
      const block = buildIntentFrictionBlock({ rawIntentMd: intentResult.doc.raw, lang: intentLang });
      if (block.length > 0) {
        intentBlockContent = block;
      }
    } else if (!intentResult.ok && intentResult.reason !== 'not_found') {
      // SPEC §13.1: missing file is silent (no debug noise). Other degraded
      // paths (oversized, read_error) log a debug reason.
      logger?.debug?.(
        `[PD:Intent] INTENT.md injection skipped: reason=${intentResult.reason ?? 'unknown'}, nextAction=${intentResult.nextAction ?? 'none'}`
      );
    }
  } catch (intentErr) {
    // ERR-002 — fail-open: never let INTENT injection break the prompt hook.
    logger?.warn?.(`[PD:Intent] INTENT injection failed, skipping: ${String(intentErr)}`);
  }

  // Build appendSystemContext only for the explicit Intent Engineering surface.
  appendSystemContext = intentBlockContent
    ? assembleAppendSystemContext({ intentBlock: intentBlockContent })
    : '';

  // 3.5. Owner-Approved Behavior Directives (Runtime V2 activated principles)
  // SPEC-PD-OPENCLAW-DUAL-SLOT-CONTEXT-001: keep KV-cache-stable alwaysOn
  // directives in prependSystemContext and route per-turn dynamic directives
  // to appendContext when tiered selection is active and dual-slot is enabled.
  let appendContext = '';
  let dualSlotActive = false;
  if (runtimePrincipleIds.size > 0 && sharedActivePrinciplePrompt) {
    if (adaptiveOutcome) adaptivePrefix = prependSystemContext;
    const directiveText = adaptiveDirectiveText ?? sharedActivePrinciplePrompt.additionalContext;
    const dualSlotMode = resolveDualSlotAppendContextMode(workspaceDir);
    const tieredSelection = sharedActivePrinciplePrompt.tieredSelection;
    if (dualSlotMode !== 'off' && !adaptiveOutcome && tieredSelection !== undefined) {
      // Tier receipts identify activations; rendered directive IDs identify principles.
      const pinnedActivations = new Set(tieredSelection.alwaysOnIncludedIds);
      const { principleIds, activationIds } = sharedActivePrinciplePrompt;
      const pinnedPrinciples = principleIds.filter(
        (_, index) => pinnedActivations.has(activationIds[index]!),
      );
      const split = splitActivePrinciplesForDualSlot({
        directiveText,
        alwaysOnIds: pinnedPrinciples,
        hasTieredSelection: true,
      });
      if (dualSlotMode === 'on' && split.applied) {
        prependSystemContext += split.staticSystemContext;
        appendContext = split.dynamicAppendContext;
        dualSlotActive = true;
      } else {
        if (dualSlotMode === 'shadow' && split.applied) {
          logger?.debug?.(
            `[PD:Prompt] Dual-slot shadow split: staticIds=${split.staticPrincipleIds.length} (${split.staticSystemContext.length} chars), dynamicIds=${split.dynamicPrincipleIds.length} (${split.dynamicAppendContext.length} chars)`
          );
        }
        prependSystemContext += directiveText;
      }
    } else {
      prependSystemContext += directiveText;
    }
  }

  // Routing guidance removed per PRI-291; local-worker-routing module and its
  // routing helpers deleted per PRI-448. No routing-related content is injected.

  // ──── 8. SIZE GUARD ────
  // Delegates to @principles/core/prompt-builder/truncateInjectionToBudget
  // which handles priority stripping for the remaining live blocks before
  // falling back to a bounded empty-safe result.
  // PRI-467: intentBlockContent is passed so the guard can strip INTENT by
  // exact match before falling back to the nuclear option.
  // PRI-1065: the total ceiling is the SAME model-aware principle budget the
  // directives were rendered under plus a fixed background allowance — a
  // large-window model must not have its background blocks squeezed out by a
  // constant total (the former hard-coded 9000 did exactly that).
  const beforeSizeGuard = { prependContext, appendSystemContext };
  const result = truncateInjectionToBudget(
    prependSystemContext,
    prependContext,
    appendSystemContext,
    {
      totalBudgetChars: resolveTotalInjectionBudgetChars(
        appliedPrincipleBudgetChars(sharedActivePrinciplePrompt),
      ),
      blocks: { intentBlockContent },
      ...(dualSlotActive ? { appendContext } : {}),
    }
  );

  prependSystemContext = result.prependSystemContext;
  prependContext = result.prependContext;
  appendSystemContext = result.appendSystemContext;
  if (dualSlotActive && result.appendContext !== undefined) {
    appendContext = result.appendContext;
    if (result.truncated && sharedActivePrinciplePrompt) {
      const synced = syncPromptAfterDualSlotTruncation({
        sharedPrompt: sharedActivePrinciplePrompt,
        runtimePrincipleIds,
        prependSystemContext,
        appendContext,
      });
      if (synced.changed) {
        sharedActivePrinciplePrompt = synced.sharedPrompt;
        runtimePrincipleIds.clear();
        for (const id of synced.runtimePrincipleIds) runtimePrincipleIds.add(id);
        runtimePrinciplesContent = synced.runtimePrinciplesContent;
      }
    }
  }

  if (result.truncated) {
    const logEntry = result.truncationLog.join(', ');
    if (result.appendSystemContext.includes('[WARNING: Context sections stripped')) {
      logger?.error(
        `[PD:Prompt] PROMPT OVER LIMIT AFTER ALL REDUCTIONS — using fallback. Stripped: ${logEntry}.`
      );
    } else {
      logger?.warn(
        `[PD:Prompt] Injection size exceeded budget, truncated: ${logEntry || 'none'}.`
      );
    }
  }

  const finalizedAdaptive = await finalizeAdaptiveDelivery({
    workspaceDir,
    adaptiveOutcome,
    adaptiveExpectedTarget,
    adaptiveDisplaced,
    adaptiveTargetBody,
    adaptiveDeadlineAt,
    adaptiveBaseline,
    adaptiveSafeFallback,
    adaptivePrefix,
    sharedActivePrinciplePrompt,
    runtimePrincipleIds: [...runtimePrincipleIds],
    runtimePrinciplesContent,
    prependSystemContext,
    prependContext,
    appendSystemContext,
    beforeSizeGuard,
    intentBlockContent,
  });
  if (finalizedAdaptive.sharedActivePrinciplePrompt) {
    sharedActivePrinciplePrompt = finalizedAdaptive.sharedActivePrinciplePrompt;
  }
  adaptiveOutcome = finalizedAdaptive.adaptiveOutcome;
  runtimePrincipleIds.clear();
  for (const id of finalizedAdaptive.runtimePrincipleIds) runtimePrincipleIds.add(id);
  runtimePrinciplesContent = finalizedAdaptive.runtimePrinciplesContent;
  prependSystemContext = finalizedAdaptive.prependSystemContext;
  prependContext = finalizedAdaptive.prependContext;
  appendSystemContext = finalizedAdaptive.appendSystemContext;
  if (finalizedAdaptive.selectionMetadataCleared) {
    v2SelectionPolicy = undefined;
    v2RotationStartIndex = undefined;
    v2RoundOrdinal = undefined;
    v2DroppedActivationIds = undefined;
    v2OversizedActivationIds = undefined;
  }

  // Commit only a completed selection after any late fallback. A pre-render
  // failure can leave the original shared candidate populated but unrendered.
  try {
    if (runtimeSelectionResolved) commitOpenClawRuntimeEvidence({
      wctx,
      workspaceDir,
      sessionId,
      runId,
      logger,
      sharedPrompt: sharedActivePrinciplePrompt,
      runtimePrincipleIds,
      runtimePrinciplesContent,
      skippedWarnings: v2ResultWarnings,
      adaptiveInvocationId,
      selection: {
        selectionPolicy: v2SelectionPolicy,
        eligibleCount: v2EligibleCount,
        rotationStartIndex: v2RotationStartIndex,
        selectionRoundOrdinal: v2RoundOrdinal,
        droppedActivationIds: v2DroppedActivationIds,
        oversizedActivationIds: v2OversizedActivationIds,
      },
    });
  } catch (error) {
    logger?.warn?.(`[PD:Runtime] Final prompt evidence unavailable: ${String(error)}`);
  }
  if (adaptiveOutcome) {
    logger?.info?.(`[PD:AA] ${JSON.stringify({
      hookInvocationId: adaptiveInvocationId, sessionId, nativeAdmissionId: adaptiveAdmissionId,
      operatorAdmissionId: adaptiveOperatorAdmission?.admissionId, claimId: adaptiveOperatorAdmission?.claimId,
      reason: adaptiveOutcome.reason, addedTarget: adaptiveOutcome.addedTarget,
      // F1 remediation: name the displacement authority ('listed' /
      // 'openclaw_rotation') on the same outcome line, so an applied automatic
      // rotation swap is Owner-visible even where no invocation journal exists.
      replacementPermission: sharedActivePrinciplePrompt?.adaptivePacking?.replacementPermission,
      payload: adaptiveOutcome.targetBodySha256 ? 'prepared' : 'none',
      targetBodySha256: adaptiveOutcome.targetBodySha256, submission: 'unknown',
    })}`);
  }

  closeAdaptiveDeliveryJournal({
    adaptiveInvocationId,
    adaptiveOutcome,
    adaptiveAdmissionId,
    adaptiveOperatorAdmission,
    // F1 remediation: the terminal receipt names the authority an applied
    // displacement ran under ('listed' / 'openclaw_rotation'), so an automatic
    // rotation swap is Owner-visible governance evidence. Survives a restore:
    // the fallback keeps the original packing report.
    replacementPermission: sharedActivePrinciplePrompt?.adaptivePacking?.replacementPermission,
    adaptiveJournalContext,
    recordAdaptive,
  });

  // Situation self-assessment guidance (SPEC-PD-RULE-POLICY-001 Requirement
  // 19.2, 19.3; design.md §19, P-1): while at least one RulePolicyV2 rule is
  // live, the verbatim core-rendered guidance enters every prompt. Shadow-only
  // or empty rule sets inject nothing. The text is rendered solely by core's
  // renderSituationGuidance — this hook adds not a single word of its own.
  // Appended after adaptive finalization so packing can never drop it.
  try {
    const situationGuidance = buildSituationGuidanceInjection({
      workspaceDir,
      hostKind: 'openclaw',
      locale: 'zh-CN',
      decisionToolCapabilityStage: 'unknown',
      warn: (message) => logger?.warn?.(message),
    });
    if (situationGuidance !== undefined) {
      prependSystemContext += (prependSystemContext.length > 0 ? '\n\n' : '') + situationGuidance.text;
    }
  } catch (guidanceError) {
    // Fail-open like every injection concern in this hook; the failure itself
    // must stay observable (rc-9) — a live rule without guidance is a
    // degradation the Owner must be able to trace.
    logger?.warn?.(`[PD:RulePolicy] situation guidance injection failed: ${String(guidanceError)}`);
  }

  return {
    prependSystemContext,
    prependContext,
    appendSystemContext,
    ...(appendContext.length > 0 ? { appendContext } : {}),
  };
}
