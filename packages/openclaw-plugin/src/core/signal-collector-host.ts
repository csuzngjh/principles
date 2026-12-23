/**
 * SignalCollectorHost — plugin I/O 外壳 (design spec §4.2)
 *
 * 把 core 的纯逻辑 (collectSync / mapLlmResultToOutput) 接进 openclaw 运行时。
 *
 * 同步路径 (prompt.ts before_prompt_build 钩子调用,绝不阻塞):
 *   - trigger 门控 (user/api/undefined 视为用户交互,其余跳过)
 *   - Stage1 关键词快扫 (零成本)
 *   - 写 user_turns (复用 recordUserTurn)
 *   - 高精度短语命中 (high) → 直接走 STRONG 分流 (同步,纯内存)
 *   - 普通歧义词 / 未命中 → 入队异步 LLM 确认 (不阻塞)
 *
 * 异步路径 (fire-and-forget):
 *   - Stage2 LLM 确认 (后台,不阻塞 prompt hook)
 *   - LLM 不可用 → 降级:丢弃 ambiguous 候选 (不触发 STRONG,避免误判泛滥)
 *   - 按 strength 分流:STRONG → emitPainDetectedEvent (修断裂 ③)
 *
 * 降级不静默 (rc-9):所有降级路径走 SystemLogger。
 */

import {
  collectSync,
  mapLlmResultToOutput,
  evaluateStage2ConfidenceGate,
  type UnifiedKeywordStore,
  type SignalCollectorConfig,
  type SignalCollectorOutput,
  type Stage2ConversationContext,
} from '@principles/core/runtime';
import { isConversationCaptureAuthorized } from './conversation-capture-auth.js';
import {
  openClawFeedback,
  GOVERNANCE_STRONG_PAIN_SCORE,
  GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
  SignalRateLimiter,
  buildSharedSeedKeywordStore,
  createSignalClassifierForWorkspace,
  deriveProductionCorrectionPainIdentity,
  type SignalClassifierOutage,
  type CueAttributedMatch,
} from '@principles/host-runtime';
import { createHash } from 'node:crypto';
import { emitPainDetectedEvent } from '../hooks/pain.js';
import { SystemLogger } from './system-logger.js';
import { createTraceId } from '../utils/trace-id.js';
import { normalizeWorkspaceKey } from '../utils/io.js';
import { updateSignalHealth } from './signal-health.js';
import type { PluginLogger } from '../openclaw-sdk.js';
import type { WorkspaceContext } from './workspace-context.js';
import type { TrajectoryUserTurnInput } from '@principles/core/trajectory-types';

/**
 * `anchorReason` of a referenced snapshot entry (core `Stage2AssistantTurnSummary`).
 * Derived from the already-exported `Stage2ConversationContext` rather than a
 * new core export: core's public export surface is a frozen baseline.
 */
type Stage2AnchorReason = NonNullable<Stage2ConversationContext['recentAssistantTurns'][number]['anchorReason']>;

// ── 默认配置 / 内置 seed 词库 ─────────────────────────────────────────────────
//
// 注意:完整的 <stateDir>/signal_keywords.json 加载 + 旧词库合并迁移 (spec §5.1)
// 属于另一项工作,这里先用内置 seed 保证 host 可独立工作。host 接口预留了
// keywordStore / config 的注入点,plugin 层接入真实文件 store 时无需改逻辑。

export const DEFAULT_SIGNAL_CONFIG: SignalCollectorConfig = {
  enableLlmStage: true,
  llmTimeoutMs: 30_000,
  promptTemplate: '',
  // Shared with the host-neutral governance admission constants (SPEC §12):
  // one score/rate-limit truth for OpenClaw and Codex.
  strongPainScore: GOVERNANCE_STRONG_PAIN_SCORE,
  strongRateLimitPerHour: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
  // 零命中的「发现」调用按小时限量（见 SignalCollectorConfig 注释）：
  // 实测 live 语料约九成（不同时间窗 90–93%）消息零命中，全量发起等于把普通消息也送去分类。
  discoveryRateLimitPerHour: 6,
  // 同一预算的 session 维度：全局上限之外再给每个 session 一个上限，避免一个
  // 闲聊会话耗尽所有发现额度，把其它 session 的明确纠正挡在 LLM 确认之外。
  discoveryRateLimitPerSessionPerHour: 2,
};

/**
 * PD-BEHAVIOR-FIDELITY-001 Gate 3: bounded size of the conversation facts
 * handed to Stage-2. The classifier needs enough to tell "the user is
 * correcting what the assistant just did" from "the user is issuing the first
 * instruction of the session"; it does not need a transcript.
 */
const STAGE2_CONTEXT_TURN_LIMIT = 3;
const STAGE2_CONTEXT_TURN_MAX_CHARS = 240;

/**
 * 判定 trigger 是否代表真实用户交互。
 *
 * `user` / `api` / `undefined` 均视为用户交互(prompt.ts 与 detectSync 共享同一判定,
 * 避免两处门控不一致导致 api/undefined 触发的纠正信号丢失)。
 * `heartbeat` / `cron` / `subagent` 等系统触发不视为用户交互。
 */
export function isUserInteractionTrigger(trigger: string | undefined): boolean {
  return trigger === 'user' || trigger === 'api' || trigger === undefined;
}

/**
 * Machine-generated pseudo-user turns (production incident 2026-12-15).
 *
 * OpenClaw delivers host-composed notices through the SAME user-role admission
 * as Owner speech: `[System] …` delivery/plan notices, `Exec completed (…)`
 * command-completion notifications and the gateway's continuation injection.
 * They are not Owner speech — they can never be a correction — but before
 * this filter they consumed the SAME hourly discovery budget as real Owner
 * messages and could push genuine Owner corrections past the per-session
 * budget into a silent skip.
 *
 * The predicate is deliberately exact-prefix only: a false negative (noise
 * passes through) costs one cheap classification, while a false positive
 * (real Owner speech filtered out) is the catastrophic direction this fix
 * exists to prevent.
 */
const MACHINE_USER_TURN_PREFIXES = [
  '[System] ',
  '[Subagent Context] ',
  'Exec completed (',
  'Continue the current task from the existing transcript',
] as const;

export function isMachineGeneratedUserTurn(text: string): boolean {
  return MACHINE_USER_TURN_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/** Detection output shape for a turn that is never scanned: no signal, no
 * candidate, no LLM confirmation — while the user_turns row still persists
 * normally (round machinery and target-turn correlation depend on it). */
function zeroSignalOutput(detectedAt: string): SignalCollectorOutput {
  return {
    isSignal: false,
    type: null,
    strength: null,
    matchedTerms: [],
    matchedPrecision: null,
    detectionSource: 'none',
    needsLlmConfirmation: false,
    evidence: { excerpt: '', detectedAt },
  };
}

// ── STRONG 信号 rate limit 门控 (spec §7.2) ──────────────────────────────────
// 单个 session 每小时最多触发 N 次 STRONG → emitPainDetectedEvent (防泛滥,N 可配,默认 5)。
// 纯内存计数,不引入新子系统。

// ── 异步 LLM 候选队列 (来自 detectSync 入队) ─────────────────────────────────

interface PendingSignal {
  output: SignalCollectorOutput;   // Stage1 待 LLM 确认的候选 (needsLlmConfirmation=true)
  sessionId: string;
  text: string;
  /** Stable occurrence identity for correction dedup (ADR-0020 §11.4). */
  occurrenceId: string;
  traceId: string;
  /** PRI-844: 回合锚点,确认后随 correctionEvidence 一起进 Pain 证据。 */
  turnIndex?: number;
  referencesAssistantTurnId?: number | null;
  /**
   * PRI-788 G1: Stage1 写入 user_turns 返回的 rowid。Stage2 确认为纠正后据此
   * 回写 correction_detected 标志（recordUserTurn 当时只写了 Stage1 的 0）。
   * recordUserTurn 不可用时为 undefined → 回写跳过（可观测降级）。
   */
  userTurnRowid?: number;
  /**
   * SPEC §6.3: conversation facts captured ONCE at detection time (on the
   * before_prompt_build stack, before any async classification). Every
   * downstream consumer — realtime classifier, confidence gate, batch
   * confirmation enqueue — must use THIS object, never a re-read.
   */
  stage2Context: Stage2ConversationContext;
  /**
   * F11: caller's plugin entry snapshot — enables the LIVE capture-authority
   * re-check at the excerpt write point (see queueUnconfirmedForBatch).
   */
  pluginEntry?: unknown;
  /** Same-run state for deferring batch enqueue / correction write-back until a retry persists userTurnRowid. */
  runState?: ProcessedSignalRun;
}

/**
 * Same-run signal state retained across retries of a transient user_turn write.
 * This keeps classification and signal-routing side effects idempotent.
 */
interface ProcessedSignalRun {
  userMessageDigest: string;
  output: SignalCollectorOutput;
  occurrenceId: string;
  userTurnRowid?: number;
  pendingSignal?: PendingSignal;
  /** Unqueued batch confirmation candidate waiting for a retry to persist userTurnRowid. */
  deferredBatchQueue?: {
    reason: string;
    options?: { allowKeywordless?: boolean; verdict?: { confidence: number; reason: string } };
  };
  /** Positive LLM confirmation that finished before userTurnRowid was persisted on retry. */
  deferredConfirmedWriteBack?: {
    confirmed: SignalCollectorOutput;
    correctionTerms: readonly string[];
  };
}

const MAX_PROCESSED_SIGNAL_RUNS = 512;

/**
 * Adapter abstraction for Stage-2 LLM classification. The plugin may inject
 * a real provider; null/unavailable keeps the host on keyword-only fallback.
 */
/**
 * PD-BEHAVIOR-FIDELITY-001 Gate 3: the second argument is host-owned
 * conversation facts, not a prompt template. It used to carry
 * `config.promptTemplate`, which the factory ignored; every caller either
 * passed `''` or the unused template. Passing real context is what the R3
 * misclassification was missing.
 */
export type SignalLlmClassifier = (
  text: string,
  context?: Stage2ConversationContext,
  onUnavailable?: (reason: SignalClassifierOutage) => void,
) =>
  Promise<{ is_feedback: boolean; type: 'correction' | 'none'; confidence: number; reason: string } | null>;

/**
 * PRI-1137: `detectSync` must report whether THIS invocation's `user_turns`
 * row was actually persisted. A `void` return made a swallowed write failure
 * indistinguishable from success, so the shared round-key provider could read
 * a PREVIOUS ordinal and claim fair rotation for a round that was never
 * recorded. Only `user_turn_persisted` authorises a round key / run claim.
 */
export type SignalSyncOutcome =
  | { readonly status: 'not_user_interaction' }
  | { readonly status: 'user_turn_persisted'; readonly userTurnRowid: number }
  | { readonly status: 'user_turn_persist_failed'; readonly reason: string };

/** One Stage-2 verdict together with the detection it belongs to (§6.1). */
export interface CueVerdictDelivery {
  readonly sessionId: string;
  /** The persisted user_turns row of the original input; undefined = nothing to bind to. */
  readonly userTurnRowid: number | undefined;
  readonly occurrenceId: string;
  readonly verdict: 'positive' | 'negative';
  /** Detection facts of the correction target; null when the original attribution is unavailable. */
  readonly detection: {
    readonly storeRevision: number;
    readonly recalled: boolean;
    readonly attribution: readonly CueAttributedMatch[];
  } | null;
}

export interface SignalCollectorHostOptions {
  keywordStore?: UnifiedKeywordStore;
  /**
   * Live store provider (P0-B Learn→Detect 闭环): 每次检测调用,mtime 变化时
   * 重载 learned correction cues。设置后优先于 keywordStore 静态快照——
   * optimizer 学到的词无需重启 OpenClaw 即进入下一次检测。
   */
  keywordStoreProvider?: () => UnifiedKeywordStore;
  config?: SignalCollectorConfig;
  /** Stage2 LLM 分类器。null/undefined → 降级纯关键词。 */
  llmClassifier?: SignalLlmClassifier | null;
  /**
   * PRI-788 G3: 关键词确认反馈（earned precision 的证据源）。LLM 确认 verdict
   * 出现时以命中的词回调——wasCorrection=true 记 TP（LLM 确认是纠正），
   * false 记 FP（命中但不是纠正）。由 prompt.ts 接线到 CorrectionCueLearner；
   * 未注入时为 no-op（earned 永不升级，行为=G3 之前）。
   */
  cueFeedbackRecorder?: (terms: readonly string[], wasCorrection: boolean) => void;
  /**
   * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.2 / §4.1: the same Stage-2 verdict as ONE
   * contribution bound to the original turn (shared write path, idempotent).
   * Independent of the legacy per-term recorder above, which stays until the
   * lexicon readers switch (phase 2C).
   */
  cueVerdictRecorder?: (delivery: CueVerdictDelivery) => void;
  /**
   * A candidate queued for batch confirmation hands out the facts of its
   * ORIGINAL scan, so the later batch verdict can be bound to them (the queue
   * row itself carries no attribution).
   */
  cueDetectionRecorder?: (recorded: {
    sessionId: string;
    userTurnRowid: number;
    occurrenceId: string;
    detection: NonNullable<CueVerdictDelivery['detection']>;
  }) => void;
  /**
   * B-class automatic Pain submission authorization probe (Pain Ingress SPEC
   * §9.6): consulted lazily ONLY when a signal is about to trigger an LLM
   * classification or an automatic submission — never on the plain-message
   * fast path (no per-message config I/O). Default: NOT authorized, so the
   * B-class path is off unless the Workspace opts in via
   * features.automatic_pain_submission. prompt.ts wires it to the Workspace
   * `.pd/config.yaml` flag; detection bookkeeping (user_turns, keyword
   * feedback) is unaffected.
   */
  isAutoPainAuthorized?: () => boolean;
}

export class SignalCollectorHost {
  private readonly wctx: WorkspaceContext;
  private readonly storeProvider: () => UnifiedKeywordStore;
  private readonly config: SignalCollectorConfig;
  private readonly llmClassifier: SignalLlmClassifier | null;
  private readonly cueFeedbackRecorder?: (terms: readonly string[], wasCorrection: boolean) => void;
  private readonly cueVerdictRecorder?: (delivery: CueVerdictDelivery) => void;
  private readonly cueDetectionRecorder?: SignalCollectorHostOptions['cueDetectionRecorder'];
  private readonly isAutoPainAuthorized: () => boolean;

  private readonly rateLimiter: SignalRateLimiter;

  /**
   * Same-run retry cache. A failed user_turn persistence may be retried, but
   * Stage-1 classification, discovery-budget consumption and signal routing
   * are one-shot for that host run.
   */
  private readonly processedRuns = new Map<string, ProcessedSignalRun>();

  constructor(wctx: WorkspaceContext, options: SignalCollectorHostOptions = {}) {
    this.wctx = wctx;
    this.storeProvider = options.keywordStoreProvider
      ?? (options.keywordStore ? () => options.keywordStore as UnifiedKeywordStore : () => buildSharedSeedKeywordStore());
    this.config = options.config ?? DEFAULT_SIGNAL_CONFIG;
    this.llmClassifier = options.llmClassifier ?? null;
    this.cueFeedbackRecorder = options.cueFeedbackRecorder;
    this.cueVerdictRecorder = options.cueVerdictRecorder;
    this.cueDetectionRecorder = options.cueDetectionRecorder;
    this.isAutoPainAuthorized = options.isAutoPainAuthorized ?? (() => false);
    this.rateLimiter = new SignalRateLimiter({
      strongRateLimitPerHour: this.config.strongRateLimitPerHour,
      discoveryRateLimitPerHour: this.config.discoveryRateLimitPerHour ?? 0,
      discoveryRateLimitPerSessionPerHour: this.config.discoveryRateLimitPerSessionPerHour ?? 0,
      onDiscoveryExhausted: (event) => {
        SystemLogger.log(
          this.wctx.workspaceDir,
          'SIGNAL_DISCOVERY_BUDGET_EXHAUSTED',
          JSON.stringify({
            scope: event.scope,
            sessionDigest: event.sessionDigest,
            limit: event.limit,
            windowMs: event.windowMs,
          }),
        );
      },
    });
  }

  private lookupOrConflictRun(
    idempotencyKey: string | undefined,
    userMessage: string,
  ): {
    readonly userMessageDigest: string;
    readonly cachedRun?: ProcessedSignalRun;
    readonly shortCircuit?: SignalSyncOutcome;
  } {
    const userMessageDigest = createHash('sha256').update(userMessage, 'utf8').digest('hex');
    const cachedRun = idempotencyKey ? this.processedRuns.get(idempotencyKey) : undefined;
    if (cachedRun && cachedRun.userMessageDigest !== userMessageDigest) {
      const reason = 'run_id_reused_with_different_message';
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_RUN_ID_CONFLICT', reason);
      return { userMessageDigest, shortCircuit: { status: 'user_turn_persist_failed', reason } };
    }
    if (cachedRun?.userTurnRowid !== undefined) {
      return {
        userMessageDigest,
        cachedRun,
        shortCircuit: { status: 'user_turn_persisted', userTurnRowid: cachedRun.userTurnRowid },
      };
    }
    return { userMessageDigest, cachedRun };
  }

  private rememberRun(idempotencyKey: string, runState: ProcessedSignalRun): void {
    this.processedRuns.set(idempotencyKey, runState);
    if (this.processedRuns.size > MAX_PROCESSED_SIGNAL_RUNS) {
      const oldestKey = this.processedRuns.keys().next().value;
      if (typeof oldestKey === 'string') this.processedRuns.delete(oldestKey);
    }
  }

  /**
   * ★ 同步路径 (prompt.ts before_prompt_build 钩子里调用,绝不能阻塞)。
   *
   * 只做:trigger 门控 + Stage1 关键词快扫 + 写 user_turns。
   * 高精度短语命中 (high) → 直接走 STRONG 分流 (同步,纯内存)。
   * 普通歧义词 / 未命中 → 入队异步 LLM 确认 (不阻塞)。
   */
  /**
   * 可选入参:lineage 字段(由调用方算好传入,host 不感知 trajectory 结构)。
   * referencesAssistantTurnId 让诊断 evidence 能 JOIN 到前置 assistant turn。
   */
  detectSync(
    userMessage: string,
    sessionId: string,
    trigger: string,
    options?: {
      referencesAssistantTurnId?: number | null;
      /**
       * F5: how the anchor above was resolved — Owner back-reference words +
       * executed-tool evidence (`back_reference_tool_evidence`) or an inferred
       * latest turn (`latest_turn`). Recorded on the referenced snapshot entry
       * so the Pain Inbox can label explicit vs inferred references.
       * Presentation-only: Stage-2 classification inputs are unchanged.
       */
      anchorReason?: Stage2AnchorReason;
      turnIndex?: number;
      idempotencyKey?: string;
      /**
       * Fix-A (P0 consent re-audit 2026-11-29): conversation-capture
       * authorization, resolved by the caller via
       * core/conversation-capture-auth.ts (host flag true AND consent ledger
       * granted). When false, this method persists a FACT-ONLY user_turns row
       * (empty body, no cues, no detection, no LLM routing) so the PRI-1137
       * round-identity machinery keeps working while ZERO body text or
       * body-derived fields persist. Callers that do not pass the flag are
       * treated as UNAUTHORIZED (fail-closed).
       */
      captureAuthorized?: boolean;
      /** Structured denial reason for the fact-only observability line. */
      captureDenyReason?: string;
      /**
       * F11 (2026-11-29 review): the caller's plugin entry (full entry incl.
       * hooks config). Carried on the pending signal so the batch-confirmation
       * enqueue — the FINAL write point of the async classification window —
       * can re-verify authorization against the LIVE ledger before persisting
       * the ≤400-char excerpt. Absent = treated as unauthorized there.
       */
      pluginEntry?: unknown;
    },
  ): SignalSyncOutcome {
    // 1. trigger 门控:仅处理真实用户交互(user/api/undefined)。
    //    与 prompt.ts 共享 isUserInteractionTrigger,避免两处门控不一致导致
    //    api/undefined 触发的纠正信号在 detectSync 内部被静默丢弃。
    if (!isUserInteractionTrigger(trigger)) {
      return { status: 'not_user_interaction' };
    }

    // 1b. Fix-A: unauthorized capture → fact-only row (body never persists).
    if (options?.captureAuthorized === false || options?.captureAuthorized === undefined) {
      return this.persistFactOnlyTurn(userMessage, sessionId, options);
    }

    // 2. Stage1 关键词快扫 (同步,零成本)。The first invocation snapshots
    // the live keyword store; a retry reuses that exact classification.
    const idempotencyKey = options?.idempotencyKey;
    const { userMessageDigest, cachedRun, shortCircuit } = this.lookupOrConflictRun(idempotencyKey, userMessage);
    if (shortCircuit) return shortCircuit;
    const feedback = openClawFeedback(userMessage);
    const output = cachedRun?.output ?? (!feedback || isMachineGeneratedUserTurn(userMessage)
      // Machine-composed pseudo-user turns are persisted but never scanned:
      // they cannot be Owner corrections, and letting them hit Stage1/the
      // discovery budget crowds out real Owner speech (incident 2026-12-15).
      ? zeroSignalOutput(new Date().toISOString())
      : collectSync(
        feedback, sessionId, this.storeProvider(), this.config, new Date().toISOString(),
      ));
    const occurrenceId = cachedRun?.occurrenceId ?? this.resolveOccurrenceId(sessionId, userMessage, options);
    const runState: ProcessedSignalRun | undefined = cachedRun ?? (idempotencyKey
      ? { userMessageDigest, output, occurrenceId }
      : undefined);
    if (!cachedRun && idempotencyKey && runState) {
      this.rememberRun(idempotencyKey, runState);
    }

    // 3. 写 user_turns (复用 recordUserTurn)
    //    correctionDetected 含义扩展:isSignal && strength=STRONG (spec §5.2)
    const turnInput: TrajectoryUserTurnInput = {
      sessionId,
      // turnIndex 由调用方传入(基于 event.messages 的真实计数);未传则用时间戳递增避免冲突。
      turnIndex: options?.turnIndex ?? Date.now(),
      rawText: userMessage,
      correctionDetected: output.isSignal && output.strength === 'STRONG',
      correctionCue: output.matchedTerms.length > 0 ? output.matchedTerms.join(', ') : null,
      referencesAssistantTurnId: options?.referencesAssistantTurnId ?? null,
    };
    let userTurnRowid: number | undefined;
    let persistFailureReason: string | undefined;
    try {
      const rowid = this.wctx.trajectory?.recordUserTurn?.(turnInput);
      if (typeof rowid === 'number' && Number.isInteger(rowid)) {
        userTurnRowid = rowid;
        if (runState) {
          runState.userTurnRowid = rowid;
          // The first LLM attempt may still be awaiting its verdict. Updating
          // the shared pending object lets that verdict attach to the row
          // created by a successful retry instead of losing its write-back.
          if (runState.pendingSignal) {
            runState.pendingSignal.userTurnRowid = rowid;
            if (runState.deferredBatchQueue) {
              const deferred = runState.deferredBatchQueue;
              runState.deferredBatchQueue = undefined;
              const queued = this.queueUnconfirmedForBatch(runState.pendingSignal, deferred.reason, deferred.options);
              if (deferred.reason === 'inbox_candidate' && queued.confirmationId) {
                this.wctx.trajectory?.markSignalConfirmationInboxCandidate?.(queued.confirmationId, deferred.options?.verdict);
              }
            }
            if (runState.deferredConfirmedWriteBack) {
              const deferred = runState.deferredConfirmedWriteBack;
              runState.deferredConfirmedWriteBack = undefined;
              this.writeBackConfirmedCorrection(rowid, deferred.confirmed, deferred.correctionTerms);
            }
          }
        }
      } else {
        // No writer / no rowid is a persistence FAILURE, never a silent success.
        persistFailureReason = 'trajectory_writer_unavailable';
      }
    } catch (e) {
      persistFailureReason = `record_user_turn_threw: ${String(e)}`;
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_TRAJECTORY_FAIL', `recordUserTurn threw: ${String(e)}`);
    }
    const persistence: SignalSyncOutcome = userTurnRowid !== undefined
      ? { status: 'user_turn_persisted', userTurnRowid }
      : { status: 'user_turn_persist_failed', reason: persistFailureReason ?? 'record_user_turn_returned_no_rowid' };

    // 5. SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 切换：高精度直达 STRONG 分支
    // 已移除——所有命中现在流入第 6 步确认路径（实时分类器，或持久批量
    // 确认队列）。STRONG 结果只来自 LLM 确认的裁决（下方确认路径调用
    // routeStrong）。stage1Strong 健康计数随直通路径一并退役（字段保留在
    // 持久化形状里，恒为 0）。

    // 6. 所有命中 / 未命中 → 入队异步 LLM 确认 (不阻塞 prompt hook)
    // B-class authorization (SPEC §9.6): the LLM classification call exists
    // ONLY to route automatic Pain submissions — unauthorized workspaces do
    // not spend it and do not persist pain-routing candidates. The
    // user_turns interaction record above is unaffected.
    if (!cachedRun && output.needsLlmConfirmation && this.isAutoPainAuthorized()) {
      // 零命中(Stage1 没有任何候选词)只有「发现新纠正词」这一种价值,不是确认:
      // 按小时配额放行实时分类。歧义命中是确认调用,不受限。
      // 分类器不可用时本来就不会发生 LLM 调用,不消耗配额(降级语义保持原样)。
      const willCallLlm = this.llmClassifier !== null && this.config.enableLlmStage;
      const willQueueWithoutLlm = output.matchedPrecision === 'ambiguous' && output.matchedTerms.length > 0;
      const stage2Context: Stage2ConversationContext = willCallLlm || willQueueWithoutLlm
        ? this.buildStage2Context(
            sessionId,
            options?.referencesAssistantTurnId,
            options?.anchorReason,
          )
        : { priorAssistantTurnCount: null, recentAssistantTurns: [], snapshotCapturedAt: new Date().toISOString() };
      const pending: PendingSignal = {
        output,
        sessionId,
        text: feedback,
        occurrenceId,
        traceId: createTraceId(),
        userTurnRowid,
        turnIndex: options?.turnIndex,
        referencesAssistantTurnId: options?.referencesAssistantTurnId ?? undefined,
        pluginEntry: options?.pluginEntry,
        // SPEC §6.3: capture the facts HERE — on the synchronous detect stack,
        // before the classifier await and before the assistant replies — and
        // build it exactly once for every downstream consumer.
        stage2Context,
        ...(runState ? { runState } : {}),
      };
      // Track the pending signal BEFORE any early return below: the budget-
      // exhaustion branch defers its queue entry onto runState and returns, so
      // a retry can only flush it when pendingSignal was recorded here.
      if (runState) runState.pendingSignal = pending;
      if (willCallLlm && output.matchedTerms.length === 0) {
        if (!this.rateLimiter.tryConsumeDiscoveryBudget(sessionId)) {
          this.countStage2DiscoverySkipped();
          // Production incident 2026-12-15 / PR review P1-B: budget exhaustion
          // used to DROP the message here — an Owner correction phrased in
          // words the seed store has not learned yet died silently with nothing
          // but a health counter. The hard rule is that Owner speech is never
          // silently discarded: the candidate instead goes into the SAME
          // durable batch-confirmation queue the LLM-outage paths already use,
          // and the CorrectionObserver classifies it in a later cycle
          // (bounded: 20/cycle, 5 attempts then abandoned — the budget now
          // shapes realtime latency, never permanence).
          this.queueUnconfirmedForBatch(pending, 'discovery_budget_exhausted', { allowKeywordless: true });
          return persistence;
        }
      }
      // fire-and-forget,失败不影响用户消息处理 (spec §4.2)
      void this.detectAsyncAndRoute(pending);
    }
    return persistence;
  }

  /**
   * Fix-A fact-only path: persist a user_turns row with EMPTY body and no
   * body-derived fields, keeping the round-identity/ordinal machinery alive
   * (PRI-1137) while honoring the fail-closed consent rule. Idempotency is
   * preserved on the same key so replays do not multiply rows.
   */
  private persistFactOnlyTurn(
    userMessage: string,
    sessionId: string,
    options?: { referencesAssistantTurnId?: number | null; turnIndex?: number; idempotencyKey?: string; captureDenyReason?: string },
  ): SignalSyncOutcome {
    const idempotencyKey = options?.idempotencyKey;
    const { userMessageDigest, shortCircuit } = this.lookupOrConflictRun(idempotencyKey, userMessage);
    if (shortCircuit) return shortCircuit;
    const turnInput: TrajectoryUserTurnInput = {
      sessionId,
      turnIndex: options?.turnIndex ?? Date.now(),
      rawText: '',
      correctionDetected: false,
      correctionCue: null,
      referencesAssistantTurnId: options?.referencesAssistantTurnId ?? null,
    };
    try {
      const rowid = this.wctx.trajectory?.recordUserTurn?.(turnInput);
      if (typeof rowid === 'number' && Number.isInteger(rowid)) {
        if (idempotencyKey) {
          this.rememberRun(idempotencyKey, {
            userMessageDigest,
            // A fact-only run has no classification output; a zero output
            // keeps the ProcessedSignalRun shape without ever carrying body.
            output: zeroSignalOutput(new Date().toISOString()),
            occurrenceId: `fact-only:${rowid}`,
            userTurnRowid: rowid,
          });
        }
        SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CAPTURE_FACT_ONLY', JSON.stringify({
          reason: options?.captureDenyReason ?? 'capture_unauthorized',
          sessionId,
          userTurnRowid: rowid,
        }));
        return { status: 'user_turn_persisted', userTurnRowid: rowid };
      }
      return { status: 'user_turn_persist_failed', reason: 'trajectory_writer_unavailable' };
    } catch (e) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_TRAJECTORY_FAIL', `fact-only recordUserTurn threw: ${String(e)}`);
      return { status: 'user_turn_persist_failed', reason: `record_user_turn_threw: ${String(e)}` };
    }
  }

  /**
   * ★ 异步路径 (fire-and-forget)。
   *
   * 1. Stage2 LLM 确认 (后台,不阻塞用户)
   * 2. LLM 不可用 → 降级:ambiguous / 未命中候选丢弃(不触发 STRONG,避免误判泛滥)
   * 3. 按 strength 分流:STRONG → emitPainDetectedEvent;none → 仅记录
   */
  private async detectAsyncAndRoute(pending: PendingSignal): Promise<void> {
    // Authorization re-check at call time: a candidate queued while
    // authorized must not classify after the Owner revokes the flag.
    if (!this.isAutoPainAuthorized()) return;
    // 1. Stage2 LLM 确认
    let confirmed: SignalCollectorOutput;
    if (this.llmClassifier && this.config.enableLlmStage) {
      // AUDIT-P2-02: 实际发起的分类调用计数。注意：本分支位于 detectSync 的
      // 同步调用栈上（async 函数体在首个 await 前同步执行），计数写入必须推迟
      // 到微任务，否则会把健康文件读改写带回 before_prompt_build（AUDIT-P2-01
      // 的同族问题）。
      this.countStage2Invocation();
      let llmResult = null;
      // Gate 3: snapshot the conversation facts BEFORE the await. This runs on
      // the detectSync stack (before the assistant replies), so the count is
      // "prior assistant turns", not "including the current reply".
      // SPEC §6.3: the snapshot was captured once at detection time — reuse it
      // rather than re-reading a session that may have moved on.
      const stage2Context = pending.stage2Context;
      try {
        llmResult = await this.llmClassifier(pending.text, stage2Context);
      } catch (e) {
        const postAwaitAuth = this.checkLiveAuthorization(pending.pluginEntry);
        if (!postAwaitAuth.authorized) {
          SystemLogger.log(
            this.wctx.workspaceDir,
            'SIGNAL_CONFIRMATION_REVOKED_IN_FLIGHT',
            `${pending.occurrenceId}: ${postAwaitAuth.reason} (classifier threw)`,
          );
          return;
        }
        SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_LLM_PARSE_FAIL', `LLM classifier threw: ${String(e)}`);
        // PRI-788 G2: 异常不再静默丢候选——持久化待确认（通道恢复后批量确认）。
        // 无 verdict ⇒ 立即结束：绝不能落到下方"当 none 处理"分支，否则通道故障
        // 会被当成"LLM 判为普通消息"并 emitCueFeedback(false)，把通道故障记成
        // 关键词 FP、拉低权重并撤销 earned precision（CodeRabbit G3 review）。
        this.queueUnconfirmedForBatch(pending, 'llm_classifier_threw', { allowKeywordless: true });
        return;
      }
      // Post-await live re-check (Bug 2): consent or automatic_pain_submission
      // may have been revoked while the classifier call was in flight. Abort
      // before any inbox mark, turn write-back, cue feedback, health write,
      // batch enqueue, or pain emission.
      const postAwaitAuth = this.checkLiveAuthorization(pending.pluginEntry);
      if (!postAwaitAuth.authorized) {
        SystemLogger.log(
          this.wctx.workspaceDir,
          'SIGNAL_CONFIRMATION_REVOKED_IN_FLIGHT',
          `${pending.occurrenceId}: ${postAwaitAuth.reason}`,
        );
        return;
      }
      const llmDetectedAt = new Date().toISOString();
      if (llmResult) {
        // SPEC v0.3 §3.3 P-3：低置信度结果既不能准入，也不能当 NONE 结论。
        // Gate 3: pass the host-observed behavior fact — a correction with no
        // prior assistant turn in this session must clear the higher bar.
        const gate = evaluateStage2ConfidenceGate(llmResult, undefined, {
          priorAssistantTurnCount: stage2Context.priorAssistantTurnCount,
        });
        if (gate.verdict === 'inbox_candidate') {
          SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_INBOX_CANDIDATE',
            `confidence=${String(gate.confidence)} routed to Pain Inbox (OpenClaw inline Stage-2)`);
          const queued = this.queueUnconfirmedForBatch(pending, 'inbox_candidate', { allowKeywordless: true, verdict: llmResult });
          if (queued.confirmationId) {
            this.wctx.trajectory.markSignalConfirmationInboxCandidate(queued.confirmationId, llmResult);
          }
          return;
        }
        if (gate.verdict === 'pending_low_confidence') {
          // Gate 3 review P1: this only records the gate verdict. "Queued" is
          // logged by the queue path itself, after the row actually lands —
          // otherwise a dropped candidate would log "queued for batch
          // confirmation" it never received (rc-9).
          SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_LOW_CONFIDENCE_PENDING',
            `confidence=${String(gate.confidence)} below threshold; routing to batch confirmation`);
          this.queueUnconfirmedForBatch(pending, 'low_confidence', { allowKeywordless: true });
          return;
        }
        confirmed = mapLlmResultToOutput(llmResult, pending.text, pending.sessionId, this.config, llmDetectedAt);
      } else {
        // 超时/不可用返回 null 同样没有 verdict —— 路由到批量确认后结束（rc-1，降级不静默）。
        // Gate 3 review P2: 这里只写"routing"，入队是否成功由 queueUnconfirmedForBatch
        // 自己记（QUEUED / NOT_QUEUED）——否则 no_user_turn_rowid 等分支又会出现
        // "日志说已入队、实际没入队"。
        SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_LLM_PARSE_FAIL', 'LLM returned invalid result; routing to batch confirmation');
        // PRI-788 G2: 同上——超时/不可用返回 null 的候选持久化，不丢。
        this.queueUnconfirmedForBatch(pending, 'llm_result_unavailable', { allowKeywordless: true });
        return;
      }
    } else {
      // LLM 不可用 → 降级:丢弃 ambiguous 候选 (不触发 STRONG,避免误判泛滥)。
      // AUDIT-P2-01: 本降级分支没有执行任何 await —— async 函数体在首个 await 前
      // 同步执行，因此这里到达 queueUnconfirmedForBatch / countStage2Dropped 时仍在
      // detectSync（before_prompt_build）的同步调用栈上。健康计数写入已统一推迟到
      // 微任务；enqueueSignalConfirmation 的 SQLite 持久化保持同步（可靠性优先：
      // 候选落库不能被进程事件循环淘汰，AUDIT 整改明确禁止异步化队列记录）。
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_LLM_DEGRADED',
        'LLM unavailable, dropping candidate (no STRONG trigger)');
      // PRI-788 G2: 丢弃改持久化——通道恢复后批量确认，不再"通道死=信号丢"。
      this.queueUnconfirmedForBatch(pending, 'llm_unavailable');
      return;
    }

    // 3. 按 strength 分流
    const correctionTerms = pending.output.matchedTerms;
    const cueDetection = this.detectionFactsOf(pending.output);
    if (confirmed.isSignal && confirmed.strength === 'STRONG') {
      this.emitCueVerdict(pending, 'positive', cueDetection);
      // PRI-788 G3: LLM 确认是纠正 → 命中词记 TP（earned precision 证据）
      this.emitCueFeedback(correctionTerms, true);
      // PRI-788 G1: LLM 确认的纠正回写标志位。Stage1 写入时歧义候选置 0，若不
      // 回写，证据构建器与 correction_samples 闭环永远看不到这条纠正。标志位
      // 陈述"这条消息是纠正"的事实，独立于 pain 事件的 rate limit，故先于
      // routeStrong 执行。correctionTerms 为空时 cue 落 llm: 判词——保留
      // "消息经 LLM 确认为纠正"的事实，但不伪造关键词。
      if (pending.userTurnRowid === undefined && pending.runState) {
        pending.runState.deferredConfirmedWriteBack = { confirmed, correctionTerms };
      }
      this.writeBackConfirmedCorrection(pending.userTurnRowid, confirmed, correctionTerms);
      // PRI-788 G4: 健康度计数
      updateSignalHealth(this.wctx.stateDir, (s) => {
        s.stage2Confirmed += 1;
        s.lastStage2SuccessAt = new Date().toISOString();
      });
      this.routeStrong(confirmed, pending.sessionId, pending.text, pending.occurrenceId, {
        turnIndex: pending.turnIndex,
        referencesAssistantTurnId: pending.referencesAssistantTurnId ?? undefined,
      });
    } else {
      // LLM 判为普通消息 → 命中词记 FP
      this.emitCueVerdict(pending, 'negative', cueDetection);
      this.emitCueFeedback(correctionTerms, false);
    }
  }

  /**
   * PRI-788 G3: 把 LLM 确认 verdict 转成关键词 TP/FP 反馈（earned precision 的
   * 证据源）。recorder 未注入或抛错均不阻塞路由（rc-9：抛错记结构化日志）。
   */
  private checkLiveAuthorization(pluginEntry: unknown): { authorized: true } | { authorized: false; reason: string } {
    if (!this.isAutoPainAuthorized()) {
      return { authorized: false, reason: 'auto_pain_unauthorized' };
    }
    const liveAuth = isConversationCaptureAuthorized(this.wctx.workspaceDir, pluginEntry);
    if (!liveAuth.authorized) {
      return { authorized: false, reason: `capture_not_authorized:${liveAuth.reason ?? 'unauthorized'}` };
    }
    return { authorized: true };
  }

  /** §3.1 facts of the correction target as this scan produced them; null when absent. */
  private detectionFactsOf(output: SignalCollectorOutput): CueVerdictDelivery['detection'] {
    const matches = output.candidates?.find((entry) => entry.targetId === 'correction')?.matches;
    if (matches === undefined || output.storeRevision === undefined) return null;
    return { storeRevision: output.storeRevision, recalled: matches.length > 0, attribution: matches };
  }

  /** Hand one verdict + its detection to the shared feedback path. Never routes anything. */
  private emitCueVerdict(pending: PendingSignal, verdict: 'positive' | 'negative', detection: CueVerdictDelivery['detection']): void {
    if (!this.cueVerdictRecorder) return;
    try {
      this.cueVerdictRecorder({
        sessionId: pending.sessionId,
        userTurnRowid: pending.userTurnRowid,
        occurrenceId: pending.occurrenceId,
        verdict,
        detection,
      });
    } catch (e) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CUE_VERDICT_FAIL', String(e));
    }
  }

  /**
   * Batch confirmation: the detection facts were recorded when the candidate
   * was queued, so the verdict travels by its original identity only.
   */
  private emitQueuedCueVerdict(item: { sessionId: string; userTurnRowid: number; occurrenceId: string }, verdict: 'positive' | 'negative'): void {
    if (!this.cueVerdictRecorder) return;
    try {
      this.cueVerdictRecorder({ sessionId: item.sessionId, userTurnRowid: item.userTurnRowid, occurrenceId: item.occurrenceId, verdict, detection: null });
    } catch (e) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CUE_VERDICT_FAIL', String(e));
    }
  }

  private emitCueFeedback(terms: readonly string[] | undefined, wasCorrection: boolean): void {
    if (!terms || terms.length === 0 || !this.cueFeedbackRecorder) return;
    try {
      this.cueFeedbackRecorder(terms, wasCorrection);
    } catch (e) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CUE_FEEDBACK_FAIL', String(e));
    }
  }

  /**
   * PRI-788 G2: Stage2 不可用时的持久化兜底。LLM 不可用/超时/解析失败的丢弃
   * 分支改为落库 signal_confirmations（pending），由 CorrectionObserverService
   * 每周期批量确认——通道恢复后信号可补确认，不再"通道死=信号丢"。
   *
   * 只入队"词库命中过的歧义候选"：零命中的普通消息体量与噪声不可控，其纠正
   * 语义覆盖由 G3 的词库扩充/earned 解锁承担。
   *
   * Gate 3 review P1：零命中候选有一个例外——它已经作为 discovery 候选真实
   * 调用过 Stage-2（消费了 discovery 配额）。此时若 LLM 判为 correction、只是
   * 置信度没过 0.9 门槛，丢弃就等于把"保持 pending"偷偷变成"删除真纠正"。
   * 因此 LLM 已表态的路径传入 `allowKeywordless`；没有 LLM 的降级路径
   * （`llm_unavailable`）仍维持原过滤，避免普通消息无界入队。
   *
   * AUDIT-P2-01: stage2Queued 计数推迟到微任务执行（本方法可从无 await 的
   * 降级分支同步到达）；SQLite 入队本身保持同步——它是可靠性要求，不是旁路
   * 观测，微任务/事件循环淘汰不能承担丢候选的风险。
   */
  private queueUnconfirmedForBatch(
    pending: PendingSignal,
    reason: string,
    options: { allowKeywordless?: boolean; verdict?: { confidence: number; reason: string } } = {},
  ): { queued: boolean; confirmationId?: string } {
    // B-class authorization (SPEC §9.6): an unauthorized workspace never
    // persists a Pain-routing candidate. Re-checked here because a deferred
    // same-run enqueue executes on a later retry, after the original
    // authorization snapshot (detection time / classifier return) may have
    // been revoked while capture consent stays granted.
    if (!this.isAutoPainAuthorized()) {
      this.countStage2Dropped();
      this.logConfirmationNotQueued(reason, 'auto_pain_unauthorized');
      return { queued: false };
    }
    const terms = pending.output.matchedTerms;
    const keywordCandidate = pending.output.matchedPrecision === 'ambiguous' && terms.length > 0;
    const keywordlessDiscovery = options.allowKeywordless === true
      && pending.output.needsLlmConfirmation
      && !keywordCandidate
      && terms.length === 0;
    if (pending.userTurnRowid === undefined) { // 无行可回写，持久化无意义
      if ((keywordCandidate || keywordlessDiscovery) && pending.runState) {
        pending.runState.deferredBatchQueue = { reason, options };
      }
      this.countStage2Dropped();
      this.logConfirmationNotQueued(reason, 'no_user_turn_rowid');
      return { queued: false };
    }
    if (!keywordCandidate && !keywordlessDiscovery) {
      this.countStage2Dropped();
      this.logConfirmationNotQueued(reason, 'keywordless_not_admitted');
      return { queued: false };
    }
    const trajectory = this.wctx.trajectory;
    if (typeof trajectory?.enqueueSignalConfirmation !== 'function') {
      // 没有 writer 时静默"入队"会让日志与事实不符（rc-9）。
      this.countStage2Dropped();
      this.logConfirmationNotQueued(reason, 'no_confirmation_writer');
      return { queued: false };
    }
    // F11 (2026-11-29 review): this enqueue persists a ≤400-char body excerpt
    // — the FINAL write point of the async classification window. The
    // detection-time captureAuthorized flag was a snapshot; re-verify against
    // the LIVE authority so a consent revocation during the window cannot
    // produce new body rows (directive §五A3). Absent pluginEntry = denied.
    const liveAuth = isConversationCaptureAuthorized(this.wctx.workspaceDir, pending.pluginEntry);
    if (!liveAuth.authorized) {
      this.countStage2Dropped();
      this.logConfirmationNotQueued(reason, `capture_not_authorized:${liveAuth.reason}`);
      return { queued: false };
    }
    // PRI-2053: 归因必须在 Stage1 快照仍有效的此刻完成——批量恢复时 terms_json
    // 只有词、没有当时的类别。持久化命中词，suggestedType 恒为 correction。
    const correctionTerms = terms;
    const suggestedType = 'correction';
    // §6.3: capture the same conversation facts the realtime path would use,
    // NOW (before the assistant replies), and persist them with the candidate.
    // Batch confirmation must decide from this snapshot, not from a session
    // that may have moved on. `priorAssistantTurnCount === null` is persisted as
    // UNKNOWN, never as 0.
    // The snapshot was built once at detection time; this path may run at T1
    // (after the LLM call or its timeout), so it must NOT re-read the session.
    const stage2Context = pending.stage2Context;
    const capturedAt = new Date().toISOString();
    try {
      const confirmationId = trajectory.enqueueSignalConfirmation({
        sessionId: pending.sessionId,
        userTurnRowid: pending.userTurnRowid,
        occurrenceId: pending.occurrenceId,
        excerpt: Array.from(pending.text).slice(0, 400).join(''),
        terms: correctionTerms,
        suggestedType,
        createdAt: capturedAt,
        referencesAssistantTurnId: stage2Context.referencedAssistantTurnId ?? null,
        priorAssistantTurnCount: stage2Context.priorAssistantTurnCount,
        assistantTurnCountKnown: stage2Context.priorAssistantTurnCount !== null,
        recentAssistantTurns: stage2Context.recentAssistantTurns,
        snapshotCapturedAt: stage2Context.snapshotCapturedAt ?? capturedAt,
        contextVersion: 'stage2-snapshot-v1',
      });
      this.countStage2Queued();
      // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1: the queue row carries no
      // attribution, so the facts of the original scan are recorded now; the
      // batch verdict is applied to that record later. Additive, never routes.
      if (this.cueDetectionRecorder && pending.userTurnRowid !== undefined) {
        const queuedDetection = this.detectionFactsOf(pending.output);
        if (queuedDetection !== null) {
          try {
            this.cueDetectionRecorder({
              sessionId: pending.sessionId,
              userTurnRowid: pending.userTurnRowid,
              occurrenceId: pending.occurrenceId,
              detection: queuedDetection,
            });
          } catch (e) {
            SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CUE_DETECTION_FAIL', String(e));
          }
        }
      }
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CONFIRMATION_QUEUED',
        `${reason}; queued for batch confirmation (suggested=${suggestedType})`);
      return { queued: true, confirmationId };
    } catch (e) {
      this.countStage2Dropped();
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CONFIRMATION_QUEUE_FAIL',
        `enqueueSignalConfirmation threw: ${String(e)}`);
      return { queued: false };
    }
  }

  /**
   * Gate 3 review P1: 候选未入队时留下结构化原因。此前该分支只做计数，
   * 日志仍写着"queued for batch confirmation"，线上无法区分"入队成功"与
   * "被过滤/无 writer 丢弃"（rc-9）。
   */
  private logConfirmationNotQueued(reason: string, dropReason: string): void {
    SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CONFIRMATION_NOT_QUEUED',
      `${reason}; not queued (${dropReason})`);
  }

  /**
   * PRI-788 G4: 未经确认就消失的候选计数（旁路，失败不阻塞）。
   * AUDIT-P2-01: 推迟到微任务——本计数可从无 await 的降级分支同步到达，
   * 不能把健康文件读改写留在 before_prompt_build 的同步调用栈上。
   */
  private countStage2Dropped(): void {
    const stateDir = this.wctx.stateDir;
    queueMicrotask(() => {
      updateSignalHealth(stateDir, (s) => { s.stage2Dropped += 1; });
    });
  }

  /** AUDIT-P2-02: 入队计数（旁路），与 countStage2Dropped 同理推迟到微任务。 */
  private countStage2Queued(): void {
    const stateDir = this.wctx.stateDir;
    queueMicrotask(() => {
      updateSignalHealth(stateDir, (s) => { s.stage2Queued += 1; });
    });
  }

  /**
   * AUDIT-P2-02: Stage2 分类调用计数（旁路）。realtime 路径的调用点位于
   * detectSync 的同步调用栈上（async 函数体首个 await 前同步执行），批量路径
   * 虽在后台周期内，也复用同一惯例推迟到微任务，保证两种路径计数语义一致。
   */
  private countStage2Invocation(): void {
    const stateDir = this.wctx.stateDir;
    queueMicrotask(() => {
      updateSignalHealth(stateDir, (s) => { s.stage2Invocations += 1; });
    });
  }

  /** 被配额挡下的零命中发现计数（旁路，同 countStage2* 推迟到微任务）。 */
  private countStage2DiscoverySkipped(): void {
    const stateDir = this.wctx.stateDir;
    queueMicrotask(() => {
      updateSignalHealth(stateDir, (s) => { s.stage2DiscoverySkipped += 1; });
    });
  }

  /**
   * PRI-788 G2: 批量确认一条持久化的待确认信号（CorrectionObserverService 每
   * 周期调用）。用调用方提供的 classifier（每 cycle 新鲜解析）重新分类：
   * correction → 回写标志 + 复用 realtime STRONG 分流（限流/身份派生一致）；
   * none → rejected；classifier 失败 → failed（调用方
   * attempts++，达上限转 abandoned）。
   */
  async confirmPendingSignal(
    item: {
      /** Queue-row id — the pending guard key for the transactional commit (review round 3). */
      id?: string;
      sessionId: string;
      userTurnRowid: number;
      occurrenceId: string;
      excerpt: string;
      terms?: readonly string[];
      /**
       * PRI-2053: `terms` 是否为「enqueue 时按 Stage1 快照筛出的 correction 类
       * 命中词」。缺省 / false ⇒ 归因不可信（旧格式队列项），保守降级为无关键词
       * 证据（rc-9：降级可见，不伪造）。
       */
      termsVerified?: boolean;
      /**
       * §6.3: detection-time snapshot reconstructed from the queue row. Batch
       * confirmation must use this, never re-read the live session.
       */
      contextSnapshot?: Stage2ConversationContext;
      /**
       * Live host plugin entry (incl. hooks.allowConversationAccess) for the
       * fail-closed capture authorization check (Bug 2). Absent = denied.
       */
      pluginEntry?: unknown;
    },
    classifier: SignalLlmClassifier,
  ): Promise<{ disposition: 'confirmed' | 'rejected' | 'failed' | 'inbox_candidate'; detail: string; terminalCommitted?: boolean; authDenied?: boolean; unavailable?: SignalClassifierOutage; emptyFeedback?: boolean }> {
    // B-class authorization (SPEC §9.6) and live capture consent: batch
    // confirmation is the same automatic-submission path — no LLM call while
    // unauthorized; the item stays pending without consuming retry attempts
    // so a later authorization can still confirm it.
    const preAwaitAuth = this.checkLiveAuthorization(item.pluginEntry);
    if (!preAwaitAuth.authorized) {
      return { disposition: 'failed', detail: preAwaitAuth.reason, authDenied: true };
    }
    // Legacy queue rows store the RAW 400-char message prefix. When truncation
    // cut an attachment envelope in half, openClawFeedback(excerpt) yields ''
    // and a blind classifier call turned host noise into a terminal `rejected`
    // verdict plus false-positive keyword feedback. Recover the real Owner
    // turn the same way the Pain Inbox recovery path does (same rowid, text
    // must still start with the stored excerpt), and when no Owner text is
    // recoverable make no classifier call, no terminal state and no keyword
    // feedback for this attempt — the caller is told why (rc-9) and decides
    // how the row is retried or retired.
    let recoverableFeedback = item.excerpt;
    try {
      const storedTurn = this.wctx.trajectory?.getCorrectionTurnByRowid?.(item.userTurnRowid);
      if (storedTurn && storedTurn.text.startsWith(item.excerpt)) recoverableFeedback = storedTurn.text;
    } catch {
      // Recovery is best-effort; the excerpt remains the fallback.
    }
    const feedback = openClawFeedback(recoverableFeedback);
    if (!feedback) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CONFIRMATION_FEEDBACK_UNRECOVERABLE',
        `${item.id ?? item.occurrenceId}: excerpt carries no recoverable Owner text; no classifier call or verdict for this attempt`);
      return { disposition: 'failed', detail: 'feedback_text_unrecoverable', emptyFeedback: true };
    }
    // AUDIT-P2-02: 批量确认的补跑同样是一次真实的 Stage2 分类调用（花钱），
    // 与 realtime 路径共用 stage2Invocations 计数。
    this.countStage2Invocation();
    let unavailable: SignalClassifierOutage | undefined;
    let llmResult: Awaited<ReturnType<SignalLlmClassifier>> = null;
    try {
      // §6.3: pass the enqueue-time snapshot. Legacy rows (no snapshot) omit it,
      // so the prompt keeps saying "facts unavailable" instead of implying
      // prior assistant behavior — the pre-snapshot behaviour, unchanged.
      llmResult = await classifier(feedback, item.contextSnapshot, (reason) => { unavailable = reason; });
    } catch (e) {
      const postAwaitAuth = this.checkLiveAuthorization(item.pluginEntry);
      if (!postAwaitAuth.authorized) {
        SystemLogger.log(
          this.wctx.workspaceDir,
          'SIGNAL_CONFIRMATION_REVOKED_IN_FLIGHT',
          `${item.id ?? item.occurrenceId}: ${postAwaitAuth.reason} (classifier threw)`,
        );
        return { disposition: 'failed', detail: postAwaitAuth.reason, authDenied: true };
      }
      return { disposition: 'failed', detail: `classifier threw: ${String(e)}` };
    }
    // Post-await live re-check (Bug 2): consent or automatic_pain_submission
    // may have been revoked while the classifier call was in flight. Abort
    // before mutating signal_confirmations, user_turns, cue feedback, health,
    // or emitting pain.
    const postAwaitAuth = this.checkLiveAuthorization(item.pluginEntry);
    if (!postAwaitAuth.authorized) {
      SystemLogger.log(
        this.wctx.workspaceDir,
        'SIGNAL_CONFIRMATION_REVOKED_IN_FLIGHT',
        `${item.id ?? item.occurrenceId}: ${postAwaitAuth.reason}`,
      );
      return { disposition: 'failed', detail: postAwaitAuth.reason, authDenied: true };
    }
    if (!llmResult) return { disposition: 'failed', detail: 'classifier unavailable', ...(unavailable ? { unavailable } : {}) };
    // SPEC v0.3 §3.3 P-3：低置信度不是终态——failed 让调用方 attempts++，
    // 达上限转 abandoned；不确定性的保留与 LLM 通道故障使用同一状态机。
    // §6.3: apply the same Gate-3 bar the realtime path uses, but ONLY when the
    // snapshot actually measured the count. UNKNOWN (legacy) keeps the old
    // contract rather than silently relaxing or tightening it.
    const gateContext = typeof item.contextSnapshot?.priorAssistantTurnCount === 'number'
      ? { priorAssistantTurnCount: item.contextSnapshot.priorAssistantTurnCount }
      : undefined;
    const gate = evaluateStage2ConfidenceGate(llmResult, undefined, gateContext);
    if (gate.verdict === 'inbox_candidate') {
      const committed = item.id !== undefined
        ? this.wctx.trajectory.markSignalConfirmationInboxCandidate(item.id, llmResult)
        : false;
      return {
        disposition: 'inbox_candidate',
        detail: `inbox_candidate (${String(gate.confidence)}): ${gate.reason}`,
        terminalCommitted: committed,
      };
    }
    if (gate.verdict === 'pending_low_confidence') {
      return { disposition: 'failed', detail: `low_confidence (${String(gate.confidence)})` };
    }
    const confirmed = mapLlmResultToOutput(llmResult, feedback, item.sessionId, this.config, new Date().toISOString());
    // PRI-2053 归因边界：恢复侧没有 Stage1 快照，只能使用入队时已验证的词集。
    // 旧格式队列项无法恢复当时的类别 → 保守降级为空集：不把推测类别当作事实，
    // 但消息级纠正事实照常保留（llm: 判词 + routeStrong）。
    const correctionTerms = item.termsVerified ? (item.terms ?? []) : [];
    if (item.termsVerified !== true && (item.terms?.length ?? 0) > 0) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CONFIRMATION_ATTRIBUTION_UNVERIFIED',
        'queued signal carries unclassified Stage1 hits (pre-PRI-2053 row); correction-word attribution skipped, message-level correction preserved');
    }
    if (confirmed.isSignal && confirmed.strength === 'STRONG') {
      // Review round 3 (2026-11-29): the verdict and its write side-effects
      // must not straddle a revocation sweep. The sweep can abandon this
      // signal AND clear the turn's correction cue WHILE the classifier await
      // is in flight; a verdict committed without the pending guard used to
      // re-write the purged cue onto the turn (turn id was the only check) —
      // revoked material resurrected. Commit the signal terminal state AND
      // the turn cue in ONE pending-guarded transaction; keyword feedback and
      // STRONG routing fire only after that commit succeeded. A swept signal
      // is a fact-only verdict loss (rc-9 observable): the cleared state
      // stands.
      const cue = correctionTerms.length > 0
        ? correctionTerms.join(', ')
        : (confirmed.llmReason ? `llm:${confirmed.llmReason.slice(0, 120)}` : null);
      const commit = item.id !== undefined
        ? this.wctx.trajectory.confirmSignalAndMarkTurn({
            id: item.id,
            status: 'confirmed',
            resolution: confirmed.llmReason ?? 'confirmed correction',
            userTurnRowid: item.userTurnRowid,
            cue,
          })
        : { signalCommitted: true as const, turnUpdated: this.writeBackConfirmedCorrection(item.userTurnRowid, confirmed, correctionTerms) };
      if (!commit.signalCommitted) {
        SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CONFIRMATION_LOST_RACE',
          `${item.id} no longer pending after revocation purge — strong verdict dropped fact-only, purged state stands`);
        // terminalCommitted: the sweep owns the terminal state now — the
        // observer must not take the write lock for a guaranteed no-op.
        return { disposition: 'rejected', detail: 'signal_no_longer_pending_after_revocation', terminalCommitted: true };
      }
      if (!commit.turnUpdated) {
        SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_WRITEBACK_MISS',
          `user_turn rowid ${item.userTurnRowid} no longer exists; correction flag write-back skipped`);
      }
      this.emitCueFeedback(correctionTerms, true);
      // PRI-844: recover the Owner's VERBATIM turn — the persisted queue only
      // stores a 400-char excerpt. turnIndex comes from the numeric
      // occurrenceId; the full text comes from the user_turns row via rowid.
      // Both degrade gracefully: no row → the excerpt is the honest fallback.
      this.emitQueuedCueVerdict(item, 'positive');
      const turnIndexFromOccurrence = /^\d+$/.test(item.occurrenceId) ? Number(item.occurrenceId) : undefined;
      let storedTurn: { turnIndex: number; text: string; referencesAssistantTurnId: number | null; occurredAt: string } | undefined;
      try {
        storedTurn = this.wctx.trajectory.getCorrectionTurnByRowid(item.userTurnRowid);
      } catch {
        storedTurn = undefined;
      }
      this.routeStrong(confirmed, item.sessionId, openClawFeedback(storedTurn?.text ?? item.excerpt), item.occurrenceId, {
        turnIndex: storedTurn?.turnIndex ?? turnIndexFromOccurrence,
        referencesAssistantTurnId: storedTurn?.referencesAssistantTurnId ?? undefined,
        occurredAt: storedTurn?.occurredAt,
      });
      // Review round 4: the terminal state is ALREADY committed inside the
      // transaction above — tell the observer so it skips its (pending-guarded
      // but lock-taking) duplicate write.
      return { disposition: 'confirmed', detail: confirmed.llmReason ?? 'confirmed correction', terminalCommitted: item.id !== undefined };
    }
    // Review round 3: keyword-negative feedback is likewise a side-effect of
    // the verdict — commit the rejected terminal state behind the same
    // pending guard first, and only then feed the keyword store.
    if (item.id !== undefined) {
      const commitRejection = this.wctx.trajectory.confirmSignalAndMarkTurn({
        id: item.id,
        status: 'rejected',
        resolution: confirmed.llmReason ?? 'classified none',
      });
      if (!commitRejection.signalCommitted) {
        SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_CONFIRMATION_LOST_RACE',
          `${item.id} no longer pending after revocation purge — rejected verdict dropped fact-only`);
        return { disposition: 'rejected', detail: 'signal_no_longer_pending_after_revocation', terminalCommitted: true };
      }
      // See round 4 note above: the terminal state is already committed.
      // Review round 5: the FALSE-POSITIVE feedback must still fire — the
      // early return here used to skip it, so a batch-rejected signal with
      // verified keywords never reached recordFalsePositive and the keyword
      // kept its stale FP count/weight forever (the row never re-enters the
      // queue). The commit FAILURE (lost-race) branch above stays
      // feedback-free: purged material must not feed keyword statistics.
      this.emitQueuedCueVerdict(item, 'negative');
      this.emitCueFeedback(correctionTerms, false);
      return { disposition: 'rejected', detail: confirmed.llmReason ?? 'classified none', terminalCommitted: true };
    }
    this.emitQueuedCueVerdict(item, 'negative');
    this.emitCueFeedback(correctionTerms, false);
    return { disposition: 'rejected', detail: confirmed.llmReason ?? 'classified none' };
  }

  /**
   * PRI-788 G1: Stage2 确认为纠正后回写 user_turns.correction_detected（G1）。
   * 以 Stage1 写入返回的 rowid 精确寻址（rc-7）；rowid 缺失/行已不存在均为
   * 可观测降级，不阻塞路由。
   */
  private writeBackConfirmedCorrection(
    userTurnRowid: number | undefined,
    confirmed: SignalCollectorOutput,
    matchedTerms: readonly string[],
  ): boolean {
    if (userTurnRowid === undefined) return false;
    // correction_cue means "which keyword fired". Overwriting it with the
    // Stage2 verdict prose destroyed exactly the evidence the keyword optimizer
    // needs to attribute a correction to a term, and the prose was then echoed
    // back into correction_keywords.json as a whole-sentence "term". Verdict
    // prose is only used when no keyword fired at all.
    // matchedTerms is required, not defaulted from `confirmed`: the Stage2
    // verdict object always carries an empty list, so reading it back would
    // silently fall into the prose branch for every keyword hit.
    const cue = matchedTerms.length > 0
      ? matchedTerms.join(', ')
      : (confirmed.llmReason ? `llm:${confirmed.llmReason.slice(0, 120)}` : null);
    try {
      const updated = this.wctx.trajectory?.markUserTurnCorrection(userTurnRowid, cue);
      if (updated === false) {
        SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_WRITEBACK_MISS',
          `user_turn rowid ${userTurnRowid} no longer exists; correction flag write-back skipped`);
      }
      return updated === true;
    } catch (e) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_WRITEBACK_FAIL',
        `markUserTurnCorrection threw: ${String(e)}`);
      return false;
    }
  }

  /**
   * Stable occurrence identity for correction dedup (ADR-0020 §11.4): the real
   * per-session turn index when the caller supplies one (parity with
   * recordUserTurn), otherwise a content-derived legacy fallback. The fallback
   * is a degradation — never silent (rc-9).
   */
  private resolveOccurrenceId(
    sessionId: string,
    userMessage: string,
    options?: { referencesAssistantTurnId?: number | null; turnIndex?: number },
  ): string {
    if (options?.turnIndex !== undefined) {
      return String(options.turnIndex);
    }
    SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_OCCURRENCE_ID_LEGACY',
      'turnIndex not provided; correction occurrence identity degraded to content hash');
    return 'legacy:' + createHash('sha256').update(sessionId + ':' + userMessage).digest('hex').slice(0, 16);
  }

  /**
   * STRONG 分流 → emitPainDetectedEvent (修断裂 ③)。
   * 带 STRONG rate limit 门控 (spec §7.2):单 session 每小时上限 strongRateLimitPerHour。
   *
   * Codex Governance Closure Slice B 收敛 (ADR-0020 §11.4):pain id 走
   * production-pain-evidence 的内容派生 canonicalization(同一 pain identity
   * 权威),不再铸造随机 `correction_<traceId>`;trace id 降级为 correlation 字段。
   */
  /**
   * PD-BEHAVIOR-FIDELITY-001 Gate 3: assemble the conversation facts Stage-2
   * was missing.
   *
   * Read-only and bounded. Two contract points:
   * - `priorAssistantTurnCount: null` means UNKNOWN (no trajectory writer or a
   *   failed read), never 0. A read failure must not be reported as "this
   *   session had no assistant behavior".
   * - The snapshot is taken before the classifier await, i.e. before the
   *   assistant replies to this message, so it is exactly "prior turns".
   */
  private buildStage2Context(
    sessionId: string,
    referencesAssistantTurnId?: number | null,
    anchorReason?: Stage2AnchorReason,
  ): Stage2ConversationContext {
    const trajectory = this.wctx.trajectory;
    if (!trajectory) {
      // Distinguishable from "this session had no assistant behavior": ops must
      // be able to tell a host without a trajectory writer from a genuine
      // first message (Gate 3 review P2).
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_STAGE2_CONTEXT_UNAVAILABLE', 'no_trajectory_writer');
      return { priorAssistantTurnCount: null, recentAssistantTurns: [], snapshotCapturedAt: new Date().toISOString() };
    }
    if (typeof trajectory.getAssistantTurnContext !== 'function') {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_STAGE2_CONTEXT_UNAVAILABLE',
        'no_assistant_turn_context_reader');
      return { priorAssistantTurnCount: null, recentAssistantTurns: [], snapshotCapturedAt: new Date().toISOString() };
    }
    try {
      const anchorId = typeof referencesAssistantTurnId === 'number' ? referencesAssistantTurnId : undefined;
      // Narrow read: count + last N sanitized summaries + optional anchor. The
      // analytics reader (`listAssistantTurns`) fetches every turn including
      // raw_text, which is both unbounded and unnecessary on this synchronous
      // before_prompt_build stack (Gate 3 review P2).
      const context = trajectory.getAssistantTurnContext(sessionId, {
        recentLimit: STAGE2_CONTEXT_TURN_LIMIT,
        ...(anchorId !== undefined ? { anchorTurnId: anchorId } : {}),
      });
      if (context.priorTurnCount === null) {
        // Review P2: a failed/shape-broken COUNT is UNKNOWN, not "zero prior
        // turns". Returning the recent snippets without an authoritative count
        // would let the prompt imply "no prior behavior" while showing turns.
        SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_STAGE2_CONTEXT_UNAVAILABLE',
          'assistant_turn_count_unavailable');
        return { priorAssistantTurnCount: null, recentAssistantTurns: [], snapshotCapturedAt: new Date().toISOString() };
      }
      const bounded = (text: string): string =>
        text.replace(/\s+/g, ' ').trim().slice(0, STAGE2_CONTEXT_TURN_MAX_CHARS);
      // F5: the referenced entry carries HOW it was anchored so the Pain Inbox
      // can tell an Owner back-reference from an inferred latest turn. The
      // Stage-2 prompt never reads this field — classification inputs unchanged.
      const recent = context.recentTurns.map((turn) => ({
        summary: bounded(turn.sanitizedText),
        referenced: anchorId !== undefined && turn.id === anchorId,
        ...(anchorId !== undefined && turn.id === anchorId && anchorReason !== undefined
          ? { anchorReason }
          : {}),
      }));
      if (context.anchorTurn) {
        recent.unshift({
          summary: bounded(context.anchorTurn.sanitizedText),
          referenced: true,
          ...(anchorId !== undefined && anchorReason !== undefined ? { anchorReason } : {}),
        });
      }
      return {
        priorAssistantTurnCount: context.priorTurnCount,
        recentAssistantTurns: recent,
        snapshotCapturedAt: new Date().toISOString(),
        ...(anchorId !== undefined ? { referencedAssistantTurnId: anchorId } : {}),
      };
    } catch (e) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_STAGE2_CONTEXT_UNAVAILABLE', String(e));
      return { priorAssistantTurnCount: null, recentAssistantTurns: [], snapshotCapturedAt: new Date().toISOString() };
    }
  }

  private routeStrong(
    output: SignalCollectorOutput,
    sessionId: string,
    text: string,
    occurrenceId: string,
    turnProvenance?: { turnIndex?: number; referencesAssistantTurnId?: number | null; occurredAt?: string },
  ): void {
    // B-class authorization (SPEC §9.6) — the single choke point every
    // automatic route converges on (direct STRONG, async LLM-confirmed,
    // batch-confirmed). Unauthorized ⇒ observation only: no pain emit, no
    // submission chain, no diagnostician task.
    if (!this.isAutoPainAuthorized()) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_AUTO_PAIN_UNAUTHORIZED',
        'STRONG signal suppressed: features.automatic_pain_submission is not enabled for this workspace');
      return;
    }
    if (!this.rateLimiter.tryConsumeStrongSignal(sessionId)) {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_STRONG_RATE_LIMITED',
        'STRONG signal suppressed by rate limit');  // 不记录 sessionId(隐私,CodeRabbit #2)
      return;
    }

    const reason = output.llmReason
      || (output.matchedTerms.length > 0
        ? `User correction detected: ${output.matchedTerms.join(', ')}`
        : 'User correction detected');

    // 内容派生 canonical pain id:同一 workspace+session 的同一 occurrence
    // (turnIndex / legacy 内容哈希)重试/重投递只会得到同一个 id,由
    // pain_events.canonical_pain_id 唯一索引兜底;同一段文本的后续真实 turn
    // 因 occurrenceId 不同而成为新的 pain。
    const { painId } = deriveProductionCorrectionPainIdentity({
      workspaceDir: this.wctx.workspaceDir,
      sessionId,
      occurrenceId,
      text,
    });

    // emitPainDetectedEvent 是 async,但同步路径不能 await (会阻塞 prompt hook)。
    // 这里 fire-and-forget,失败 catch (不 throw,不阻断用户消息处理)。
    void emitPainDetectedEvent(
      this.wctx,
      {
        ts: new Date().toISOString(),
        type: 'pain_detected',
        data: {
          painId,
          painType: 'user_frustration',
          source: 'user_correction',          // Layer 2 强信号 (spec §6.1)
          reason,
          score: this.config.strongPainScore, // STRONG_PAIN_SCORE 默认 70
          sessionId,
          agentId: 'main',
          traceId: createTraceId(),           // correlation only — never dedup identity (ADR-0020 §11.4)
          evidence: [
            { sourceRef: 'signal_collector', note: output.evidence.excerpt },
          ],
          // PRI-844: the Owner's verbatim message as FIRST-CLASS evidence —
          // the 200-char excerpt above stays for compatibility, but the
          // diagnosis prompt now sees the full original sentence.
          correctionEvidence: {
            text,
            sessionId,
            turnIndex: turnProvenance?.turnIndex,
            referencesAssistantTurnId: turnProvenance?.referencesAssistantTurnId ?? undefined,
            occurredAt: turnProvenance?.occurredAt ?? new Date().toISOString(),
          },
        },
      },
      { recordObservability: true },
    ).catch((e) => {
      SystemLogger.log(this.wctx.workspaceDir, 'SIGNAL_EMIT_FAIL',
        `emitPainDetectedEvent failed: ${String(e)}`);
    });
  }
}

/**
 * 从 .pd/config.yaml 的 signalCollector runtimeProfile 构造 SignalLlmClassifier。
 * 完成配置单轨化(spec §3.3 决策3):统一走 .pd/config.yaml,移除 empathy 的 workflows.yaml 双轨。
 *
 * 返回 null 的情况(走纯关键词降级):
 * - feature flag signal_collector 关闭（Owner 刻意关闭 → debug 级，不算告警）
 * - runtimeProfile 未配置 / apiKeyEnv 缺失 / profile 是 openclaw 类型
 *   → PRI-797: **WARN 级显性提醒**（每 workspace 一次，rc-9 不静默）——
 *     语义确认链（歧义词纠正判定/批量确认/TP 记录）此刻全部停摆，
 *     Owner 必须可感知，而不是翻 7 天滚动日志才能发现。
 *
 * 这是 Task 11 的最后一块:让本地 LLM(LMStudio)真正参与检测。
 */

/** 每个 workspace 只告警一次（进程生命周期内），避免每次构建 host 都刷屏。 */
const signalClassifierWarnedWorkspaces = new Set<string>();

/** 测试专用：清空告警去重状态。 */
export function _resetSignalClassifierWarnState(): void {
  signalClassifierWarnedWorkspaces.clear();
}

export function createSignalLlmClassifierFromConfig(
  wctx: WorkspaceContext,
  logger?: Pick<PluginLogger, 'info' | 'warn' | 'error' | 'debug'>,
): SignalLlmClassifier | null {
  try {
    const resolution = createSignalClassifierForWorkspace(wctx.workspaceDir, {
      defaultTimeoutMs: 30_000,
      log: (event, detail) => SystemLogger.log(wctx.workspaceDir, event, detail),
    });

    if (!resolution.ok) {
      if (resolution.readiness === 'disabled') {
        logger?.debug?.(`[PD:Signal] LLM classifier disabled: ${resolution.reason}`);
        return null;
      }
      // PRI-797: needs_setup / config_malformed = 配置不完整，语义确认链停摆——
      // 这是 Owner 必须看见的状态（ERR-101 静默失败家族），升 WARN 并去重。
      const message = `[PD:Signal] 语义纠正检测降级为关键词-only (${resolution.readiness}): ${resolution.reason}. ${resolution.nextAction}`;
      const warnKey = `${normalizeWorkspaceKey(wctx.workspaceDir)}:${resolution.readiness}`;
      if (!signalClassifierWarnedWorkspaces.has(warnKey)) {
        signalClassifierWarnedWorkspaces.add(warnKey);
        logger?.warn?.(message);
        SystemLogger.log(wctx.workspaceDir, 'SIGNAL_CLASSIFIER_NEEDS_SETUP', message);
      }
      return null;
    }

    // Gate 3: forward the host-owned conversation facts into the ONE shared
    // Stage-2 implementation (no second classifier).
    return (text, context, onUnavailable) =>
      resolution.classifier(text, onUnavailable ? { context, onUnavailable } : context ? { context } : undefined);
  } catch (e) {
    logger?.warn?.(`[PD:Signal] createSignalLlmClassifierFromConfig failed: ${String(e)}`);
    return null;
  }
}

