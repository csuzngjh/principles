import type { OpenClawPluginServiceContext, PluginLogger } from '../openclaw-sdk.js';
import { WorkspaceContext } from '../core/workspace-context.js';
import {
    resolveCorrectionObserver as resolveSharedCorrectionObserver,
    createConsentLedgerSourceMaterialAuthorization,
    runCorrectionObserverOptimizationCycle,
    resolveObserverConfig,
    projectSettledVerdictsToCueFeedback,
    CORRECTION_CUE_DOMAIN_ID,
    CORRECTION_CUE_TARGET_ID,
} from '@principles/host-runtime';
import { openClawKeywordOptimizationPorts } from './keyword-optimization-service.js';
import { SystemLogger } from '../core/system-logger.js';
import { getPluginEntry } from '../core/config-health.js';
import { createSignalLlmClassifierFromConfig } from '../core/signal-collector-host.js';
import { getSignalCollectorHost } from '../hooks/prompt.js';
import { hasBackReference } from '../core/correction-anchor.js';
import type { Stage2ConversationContext } from '@principles/core/runtime';
import { reportSignalHealthWriteError, updateSignalHealth } from '../core/signal-health.js';
import { describeExperimentWorkspaceViolation } from '../core/experiment-workspace-guard.js';

export interface CorrectionObserverServiceShape {
    id: string;
    start: (ctx: OpenClawPluginServiceContext) => void;
    stop?: (ctx: OpenClawPluginServiceContext) => void;
}

let correctionObserverTimeoutId: ReturnType<typeof setTimeout> | null = null;
let correctionObserverStopped = false;
/**
 * PRI-788 G2: 单消费者边界——同一进程内任意时刻只允许一个周期在跑。
 * `runCycle` 会等上一周期结束再调度下一周期，但 `stop` 只清定时器、不取消
 * 正在 await classifier 的周期；随后 `start` 又把 `correctionObserverStopped`
 * 置回 false。没有这道闸，stop→start 后新旧周期会同时读到同一批 pending，
 * 两边都执行 emitCueFeedback / routeStrong，而 markSignalConfirmationResult
 * 只对 pending 生效，于是关键词 TP/FP 与 STRONG 路由被记录两次。
 *
 * 取"单消费者边界"而不是 DB 层 `pending → processing` 认领：审查意见本身允许
 * 二者等价（"或使用等价的单消费者边界"）。被描述的竞态是**进程内**的
 * （stop 不取消在途周期 → start 复活），边界 + epoch 已完整覆盖；而给
 * `signal_confirmations.status` 增加 'processing' 需要改 CHECK 约束，该表由
 * PRI-790/791/792 三个并行 PR 共同创建，只有其中一个改 CHECK 会让另一个建的
 * 库拒绝 'processing'（`CREATE TABLE IF NOT EXISTS` 不会迁移既有表），
 * 反而引入更危险的静默失效。
 */
let correctionObserverCycleRunning = false;
/**
 * PRI-788 G2: 每次 start/stop 递增。周期在开始时捕获自己的 epoch；一旦 epoch
 * 变化（服务被 stop 或 stop→start 重启过），旧周期不再继续写任何状态。
 * 与单消费者边界互补：边界防并发，epoch 防"停顿后复活"的旧周期。
 */
let correctionObserverEpoch = 0;
const startedWorkspaces = new Set<string>();

const CORRECTION_OBSERVER_INTERVAL_MS = 15 * 60 * 1000;
const CORRECTION_OBSERVER_INITIAL_DELAY_MS = 10_000;
/** PRI-788 G2: 每周期批量确认的待确认信号条数上限。 */
const SIGNAL_CONFIRM_BATCH_LIMIT = 20;
/** PRI-788 G2: 单条候选确认失败次数上限，超过转 abandoned（不再重试）。 */
const SIGNAL_CONFIRM_MAX_ATTEMPTS = 5;
/** Bounded context backfill at batch confirmation: only turns BEFORE the original user turn. */
const CONTEXT_BACKFILL_RECENT_LIMIT = 4;
const CONTEXT_BACKFILL_MAX_CHARS = 240;

function boundedContextSummary(text: string): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    return collapsed.length <= CONTEXT_BACKFILL_MAX_CHARS
        ? collapsed
        : `${collapsed.slice(0, CONTEXT_BACKFILL_MAX_CHARS - 1)}…`;
}

/**
 * PRI-788 G2: 批量确认 signal_confirmations 里的 pending 候选。
 *
 * 用每周期新鲜解析的 signal classifier 重新分类——检测时 LLM 不可用而入队的
 * 候选，在通道恢复后由这里补确认：correction → 回写标志位 + 复用 realtime
 * STRONG 分流（同一限流桶/pain 身份派生）；none → rejected；连续失败达上限
 * → abandoned。classifier 本身不可用（通道仍死）时整批跳过、不计失败次数。
 *
 * @returns 本轮 resolved（confirmed/rejected/abandoned，含 TTL 过期放弃）条数。
 * @param isStale 可选：返回 true 时停止继续处理（服务已 stop / 已重启），
 *   用于让旧周期在 stop→start 之后不再写状态（单消费者边界的第二道闸）。
 */
export async function batchConfirmPendingSignals(
    wctx: WorkspaceContext,
    logger: PluginLogger,
    isStale?: () => boolean,
    pluginEntry?: unknown,
): Promise<number> {
    const trajectory = wctx.trajectory;
    if (!trajectory?.listPendingSignalConfirmations) return 0;
    // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.5: align the durable confirmation
    // queue with the shared Stage-2 72h candidate TTL. Stale rows are closed
    // BEFORE listing, so they never consume batch slots and cannot stay
    // pending forever while no model is configured. No model call, no attempts.
    const expired = typeof trajectory.expireStaleSignalConfirmations === 'function'
        ? trajectory.expireStaleSignalConfirmations()
        : 0;
    if (expired > 0) {
        SystemLogger.log(
            wctx.workspaceDir,
            'SIGNAL_CONFIRMATION_TTL_EXPIRED',
            `${expired} pending confirmation(s) abandoned after TTL`,
        );
    }
    const pending = trajectory.listPendingSignalConfirmations(SIGNAL_CONFIRM_BATCH_LIMIT);
    if (pending.length === 0) return expired;

    const classifier = createSignalLlmClassifierFromConfig(wctx, logger);
    if (!classifier) {
        // AUDIT-P2-02: 有积压但 classifier 不可用 → 可见跳过计数（doctor 呈现
        // degraded：队列站桩 + 分类器配置失效）。不 bump attempts——通道死≠候选
        // 失败，记录原样保留等待通道恢复。TTL 过期行不依赖模型，已在上方终结。
        updateSignalHealth(wctx.stateDir, (s) => { s.stage2BatchSkipped += 1; });
        logger?.debug?.('[PD:CorrectionObserver] batch confirm skipped: signal classifier unavailable');
        return expired;
    }
    // 共享 realtime host：确认补发 pain 走同一限流桶与身份派生（ADR-0020 §11.4）。
    const host = getSignalCollectorHost(wctx, logger);

    let resolved = expired;
    let outage: string | undefined;

    /**
     * 单条候选确认失败一次：attempts++，达上限转 abandoned。
     * `failed` disposition 与"抛异常"共用同一套计数/终止规则——确定性失败
     * （classifier 每次都抛）也必须能走到 abandoned，否则它会以最低 attempts
     * 永久留在队首，反复占用批次容量并阻塞后续候选。
     */
    const recordFailedAttempt = (id: string, detail: string): void => {
        const attempts = trajectory.bumpSignalConfirmationAttempt(id);
        if (attempts >= SIGNAL_CONFIRM_MAX_ATTEMPTS) {
            trajectory.markSignalConfirmationResult(id, 'abandoned', `attempts exhausted (${attempts}): ${detail}`);
            resolved++;
            SystemLogger.log(wctx.workspaceDir, 'SIGNAL_CONFIRMATION_ABANDONED', `${id} after ${attempts} attempts`);
        }
    };

    for (const item of pending) {
        // 服务已 stop / 已重启 ⇒ 旧周期立即停手，不与新周期争同一批 pending。
        if (isStale?.()) break;
        try {
            let contextSnapshot: Stage2ConversationContext = {
                priorAssistantTurnCount: item.assistantTurnCountKnown
                    ? item.priorAssistantTurnCount
                    : null,
                recentAssistantTurns: item.recentAssistantTurns,
                ...(item.referencesAssistantTurnId !== null
                    ? { referencedAssistantTurnId: item.referencesAssistantTurnId }
                    : {}),
            };
            // Enqueue snapshot unknown (legacy row or transient read failure):
            // backfill from durable rows bounded to the ORIGINAL user turn, so
            // later assistant replies are never pulled into this decision.
            if ((item.assistantTurnCountKnown !== true || item.priorAssistantTurnCount === null)
                && typeof trajectory.getAssistantTurnContextBeforeUserTurn === 'function') {
                // F5: the anchor kind is re-derivable from the SAME message the
                // anchor was resolved from — `hasBackReference` is deterministic
                // on the text, and a non-null anchor id means the detection-time
                // resolution returned latest_turn (no back-reference) or
                // back_reference_tool_evidence (back-reference words present).
                const anchorReason = item.referencesAssistantTurnId !== null && hasBackReference(item.excerpt)
                    ? 'back_reference_tool_evidence' as const
                    : 'latest_turn' as const;
                try {
                    const before = trajectory.getAssistantTurnContextBeforeUserTurn(
                        item.sessionId,
                        item.userTurnRowid,
                        {
                            recentLimit: CONTEXT_BACKFILL_RECENT_LIMIT,
                            ...(item.referencesAssistantTurnId !== null
                                ? { anchorTurnId: item.referencesAssistantTurnId }
                                : {}),
                        },
                    );
                    if (before !== null && before.priorTurnCount !== null) {
                        const recent = before.recentTurns.map((turn) => ({
                            summary: boundedContextSummary(turn.sanitizedText),
                            referenced: item.referencesAssistantTurnId !== null && turn.id === item.referencesAssistantTurnId,
                            ...(item.referencesAssistantTurnId !== null && turn.id === item.referencesAssistantTurnId
                                ? { anchorReason }
                                : {}),
                        }));
                        if (before.anchorTurn !== null && !before.recentTurns.some((turn) => turn.id === before.anchorTurn?.id)) {
                            recent.unshift({
                                summary: boundedContextSummary(before.anchorTurn.sanitizedText),
                                referenced: true,
                                ...(item.referencesAssistantTurnId !== null ? { anchorReason } : {}),
                            });
                        }
                        const snapshotCapturedAt = new Date().toISOString();
                        contextSnapshot = {
                            priorAssistantTurnCount: before.priorTurnCount,
                            recentAssistantTurns: recent,
                            snapshotCapturedAt,
                            ...(item.referencesAssistantTurnId !== null
                                ? { referencedAssistantTurnId: item.referencesAssistantTurnId }
                                : {}),
                        };
                        let saved = false;
                        if (typeof trajectory.updateSignalConfirmationContext === 'function') {
                            saved = trajectory.updateSignalConfirmationContext(item.id, {
                                priorAssistantTurnCount: before.priorTurnCount,
                                recentAssistantTurns: recent,
                                snapshotCapturedAt,
                                ...(item.referencesAssistantTurnId !== null
                                    ? { referencesAssistantTurnId: item.referencesAssistantTurnId }
                                    : {}),
                            });
                        }
                        SystemLogger.log(
                            wctx.workspaceDir,
                            'SIGNAL_CONFIRMATION_CONTEXT_BACKFILLED',
                            `${item.id}: prior=${before.priorTurnCount} persisted=${saved}`,
                        );
                    } else {
                        SystemLogger.log(
                            wctx.workspaceDir,
                            'SIGNAL_CONFIRMATION_CONTEXT_UNAVAILABLE',
                            `${item.id}: no bounded pre-turn context`,
                        );
                    }
                } catch (backfillError) {
                    SystemLogger.log(
                        wctx.workspaceDir,
                        'SIGNAL_CONFIRMATION_CONTEXT_UNAVAILABLE',
                        `${item.id}: backfill threw: ${String(backfillError)}`,
                    );
                }
            }
            const result = await host.confirmPendingSignal(
                {
                    // Review round 3: the queue-row id enables the transactional
                    // pending-guarded commit inside the host — verdict and
                    // turn write-back must not straddle a revocation sweep.
                    id: item.id,
                    sessionId: item.sessionId,
                    userTurnRowid: item.userTurnRowid,
                    occurrenceId: item.occurrenceId,
                    excerpt: item.excerpt,
                    terms: item.terms,
                    // PRI-2053: 归因证据是否已验证（旧格式行 → false → 保守降级）。
                    termsVerified: item.termsVerified,
                    // SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §6.3:
                    // decision context comes from the ENQUEUE snapshot, not from
                    // a session that has moved on. Legacy rows have no snapshot
                    // and are passed through as UNKNOWN (count = null); when it
                    // is unknown, the bounded pre-turn backfill above fills it.
                    contextSnapshot,
                    pluginEntry,
                },
                classifier,
            );
            if (result.disposition === 'failed') {
                if (result.emptyFeedback === true) {
                    // Unrecoverable excerpt (legacy row truncated inside an
                    // attachment envelope, no matching turn left). Not an
                    // outage and not an authorization problem, so the REST of
                    // the batch keeps processing — but the row is charged like
                    // any other failed attempt: a row that never advances would
                    // sit at the head of the `attempts ASC` queue for its whole
                    // TTL and starve newer candidates, which is exactly what
                    // recordFailedAttempt exists to prevent. The bounded
                    // retries also cover a transient turn-read failure; after
                    // the last attempt the row is abandoned WITH this reason.
                    SystemLogger.log(
                        wctx.workspaceDir,
                        'SIGNAL_CONFIRMATION_FEEDBACK_UNRECOVERABLE',
                        `${item.id}: ${result.detail}; attempt charged`,
                    );
                    recordFailedAttempt(item.id, result.detail);
                    continue;
                }
                if (result.authDenied === true) {
                    // Authorization denial / in-flight revocation must produce
                    // zero DB writes: do not bump attempts or abandon pending
                    // rows, and stop the batch cleanly (rc-9 observable).
                    SystemLogger.log(
                        wctx.workspaceDir,
                        'SIGNAL_CONFIRMATION_BATCH_SKIPPED_UNAUTHORIZED',
                        `${item.id}: ${result.detail}`,
                    );
                    break;
                }
                if (result.unavailable) {
                    // Stop until the next scheduled cycle. TTL remains authoritative.
                    outage = result.unavailable;
                    break;
                }
                recordFailedAttempt(item.id, result.detail);
                continue;
            }
            if (result.disposition === 'inbox_candidate') {
                if (result.terminalCommitted !== true) {
                    trajectory.markSignalConfirmationInboxCandidate(item.id);
                }
                resolved++;
                SystemLogger.log(wctx.workspaceDir, 'SIGNAL_CONFIRMATION_INBOX_CANDIDATE',
                    `${item.id} -> inbox_candidate (${result.detail.slice(0, 80)})`);
                continue;
            }
            // Review round 4: when the host committed the terminal state
            // inside its own pending-guarded transaction (queue-row id was
            // passed), this duplicate write would be a guaranteed no-op that
            // still takes the trajectory write lock — skip it.
            if (result.terminalCommitted !== true) {
                trajectory.markSignalConfirmationResult(item.id, result.disposition, result.detail);
            }
            resolved++;
            if (result.disposition === 'confirmed') {
                updateSignalHealth(wctx.stateDir, (s) => {
                    s.stage2Confirmed += 1;
                    s.lastStage2SuccessAt = new Date().toISOString();
                });
            }
            SystemLogger.log(wctx.workspaceDir, 'SIGNAL_CONFIRMATION_RESOLVED',
                `${item.id} -> ${result.disposition} (${result.detail.slice(0, 80)})`);
        } catch (err) {
            // 单条失败不中断整批（rc-9）；该条仍 pending，下一周期重试，
            // 但必须累加 attempts 才能最终 abandoned。
            logger?.warn?.(`[PD:CorrectionObserver] confirm failed for ${item.id}: ${String(err)}`);
            recordFailedAttempt(item.id, `threw: ${String(err)}`);
        }
    }
    // Keep telemetry outside the per-item catch: a health write cannot charge a candidate.
    if (outage) {
        SystemLogger.log(wctx.workspaceDir, 'SIGNAL_CONFIRMATION_BATCH_UNAVAILABLE', outage);
        updateSignalHealth(wctx.stateDir, (s) => { s.stage2BatchSkipped += 1; });
    }
    return resolved;
}

export function resolveCorrectionObserver(
    wctx: WorkspaceContext,
    logger?: Pick<PluginLogger, 'info' | 'warn' | 'error' | 'debug'>,
) {
    return resolveSharedCorrectionObserver(wctx.workspaceDir, logger, resolveObserverConfig);
}

export async function runCorrectionObserverCycle(
    wctx: WorkspaceContext,
    logger: PluginLogger,
    isStale?: () => boolean,
    pluginEntry?: unknown,
): Promise<void> {
    try {
        // PRI-788 G2: 先批量确认持久化的待确认信号——独立于 observer 本身的
        // 解析结果（observer 未就绪时，信号补确认仍应进行）。
        const confirmedCount = await batchConfirmPendingSignals(wctx, logger, isStale, pluginEntry);
        if (confirmedCount > 0) {
            logger?.info?.(`[PD:CorrectionObserver] batch-confirmed ${confirmedCount} pending signals`);
        }
        // 服务在等待 classifier 期间被 stop/重启 ⇒ 本轮其余（会写 keyword store
        // 与 signal-health）不再执行，也不计成功/失败轮。
        if (isStale?.()) return;
        // PRI-788 G4: 刷新队列深度快照
        updateSignalHealth(wctx.stateDir, (s) => {
            s.pendingCount = wctx.trajectory?.countPendingSignalConfirmations?.() ?? s.pendingCount;
        });

        // The default-on feature is not an authorization grant. Leave the
        // independent confirmation consumer above alone; only gate optimization.
        const authorization = createConsentLedgerSourceMaterialAuthorization(wctx.workspaceDir);
        const isSourceAuthorized = () => authorization.isHostSourceMaterialAuthorized('openclaw').authorized;
        // Reuse the existing bounded replay even with no pending confirmations
        // or an unavailable/disabled model. Its current host is the only
        // authorized scope; a failed replay must not block ordinary detection.
        if (isSourceAuthorized()) {
            const projected = projectSettledVerdictsToCueFeedback({
                workspaceDir: wctx.workspaceDir,
                domain: CORRECTION_CUE_DOMAIN_ID,
                targetId: CORRECTION_CUE_TARGET_ID,
                openClawOnly: true,
            });
            if (!projected.ok) logger?.warn?.('[PD:CorrectionObserver] cue feedback recovery unavailable');
        }
        await runCorrectionObserverOptimizationCycle({
            workspaceDir: wctx.workspaceDir,
            stateDir: wctx.stateDir,
            hostKind: 'openclaw',
            logger,
            confirmedCount,
            isStale,
            ...openClawKeywordOptimizationPorts(wctx.workspaceDir, isSourceAuthorized),
            resolveConfig: resolveObserverConfig,
            onHealthWriteError: reportSignalHealthWriteError,
            onCycleError: (message) => SystemLogger.log(wctx.workspaceDir, 'CORRECTION_OBSERVER_CYCLE_FAILED', message),
        });
    } catch {
        const errMsg = 'Correction observer cycle failed: host_cycle_failed';
        logger?.warn?.(`[PD:CorrectionObserver] ${errMsg}`);
        SystemLogger.log(wctx.workspaceDir, 'CORRECTION_OBSERVER_CYCLE_FAILED', errMsg);
        if (!isStale?.()) {
            updateSignalHealth(wctx.stateDir, (s) => { s.observerConsecutiveFailures += 1; });
        }
    }
}

export const CorrectionObserverService: CorrectionObserverServiceShape = {
    id: 'principles-correction-observer',

    start(ctx: OpenClawPluginServiceContext): void {
        const workspaceDir = ctx?.workspaceDir;
        const logger = ctx?.logger || console;

        if (!workspaceDir) {
            if (logger) logger.warn('[PD:CorrectionObserver] workspaceDir not found in service config. Correction observer disabled.');
            return;
        }

        // P0-1 round 3: this service is ALSO registered with the host, which
        // calls start() with its own resolved workspace — not the hook resolver.
        // The periodic cycle writes signal/keyword state (and, via the shared
        // host, pain rows), so a production pointer must be refused before the
        // first timer or config read.
        const isolationViolation = describeExperimentWorkspaceViolation(workspaceDir);
        if (isolationViolation) {
            logger?.error?.(
                `[PD:CorrectionObserver] Experiment isolation refused workspace ${workspaceDir}: reason=${isolationViolation.reason} ${isolationViolation.message} ${isolationViolation.nextAction}`,
            );
            return;
        }

        if (startedWorkspaces.has(workspaceDir)) {
            if (logger) logger.info(`[PD:CorrectionObserver] Already started for workspace: ${workspaceDir}. Skipping duplicate start.`);
            return;
        }

        // PRI-307 + AUDIT-P2-04: 本周期承载两个能力，各自的门是独立的：
        //  ① signal_confirmations 批量确认 —— 归属 signalCollector agent 能力域；
        //  ② 关键词优化 dispatch —— 由 correctionObserver agent 门控
        //     （resolveCorrectionObserver 在其关闭时每轮返回 null，
        //      周期对优化部分退化为 no-op）。
        // 解耦消除审计发现的 permanent-pending 失效模式：correctionObserver
        // 显式关闭而 signalCollector 开启时，队列仍被每周期消费。
        // 关闭该项仍不会做周期性词库优化；实际运行必须另有对话授权。
        const observerConfig = resolveObserverConfig(
            workspaceDir,
            'correctionObserver',
        );
        const consumerConfig = resolveObserverConfig(
            workspaceDir,
            'signalCollector',
        );
        const confirmConsumerEnabled = consumerConfig.enabled;

        if (!observerConfig.enabled && !confirmConsumerEnabled) {
            // 两者皆关 → 不启动周期（结构化单条日志，不刷屏）。
            logger?.info?.(
                `[PD:CorrectionObserver] internalAgents.agents.correctionObserver and internalAgents.agents.signalCollector disabled — periodic cycle (batch confirmation + optimization) not started. ${observerConfig.nextAction}`,
            );
            return;
        }

        if (observerConfig.enabled && observerConfig.readiness === 'needs_setup' && !confirmConsumerEnabled) {
            // 旧行为保留：observer 启用但未配置且消费者无门可依 → 不启动。
            logger?.info?.(`[PD:CorrectionObserver] ${observerConfig.reason}. ${observerConfig.nextAction}`);
            return;
        }

        const observerModeActive = observerConfig.enabled && observerConfig.readiness !== 'needs_setup';
        if (!observerModeActive) {
            logger?.info?.(
                `[PD:CorrectionObserver] confirmation-consumer-only mode: batch-confirming persisted signal_confirmations every cycle; keyword optimization observer is ${observerConfig.enabled ? 'needs_setup' : 'disabled'}. ${observerConfig.nextAction}`,
            );
        }

        startedWorkspaces.add(workspaceDir);
        correctionObserverStopped = false;
        // 新一代 epoch：任何仍在 await 的旧周期（来自上一次 start）就此失效。
        correctionObserverEpoch += 1;
        const myEpoch = correctionObserverEpoch;

        const wctx = WorkspaceContext.fromHookContext({ workspaceDir, ...ctx.config });
        const resolvePluginEntry = () =>
            (ctx.api as { pluginEntry?: unknown } | undefined)?.pluginEntry
            ?? getPluginEntry(ctx.api?.config, 'principles-disciple')
            ?? getPluginEntry(ctx.config, 'principles-disciple');
        if (logger) logger.info(`[PD:CorrectionObserver] Starting with workspaceDir=${wctx.workspaceDir}, stateDir=${wctx.stateDir}`);

        const interval = CORRECTION_OBSERVER_INTERVAL_MS;

        /** 本轮（或本代服务）是否已失效：被 stop 过，或已 stop→start 换过代。 */
        const isStale = () => correctionObserverStopped || myEpoch !== correctionObserverEpoch;

        async function runCycle(): Promise<void> {
            if (isStale()) return;
            // 单消费者边界：上一周期（可能来自 stop 之前的旧 start）尚未结束时不重入。
            if (correctionObserverCycleRunning) return;
            correctionObserverCycleRunning = true;
            try {
                await runCorrectionObserverCycle(wctx, logger, isStale, resolvePluginEntry());
            } finally {
                correctionObserverCycleRunning = false;
            }
            if (isStale()) return;
            correctionObserverTimeoutId = setTimeout(runCycle, interval);
            correctionObserverTimeoutId.unref();
        }

        correctionObserverTimeoutId = setTimeout(() => {
            void runCycle().catch((err) => {
                if (logger) logger.error(`[PD:CorrectionObserver] Startup cycle failed: ${String(err)}`);
                if (isStale()) return;
                correctionObserverTimeoutId = setTimeout(runCycle, interval);
                correctionObserverTimeoutId.unref();
            });
        }, CORRECTION_OBSERVER_INITIAL_DELAY_MS);
        correctionObserverTimeoutId.unref();
    },

    stop(_ctx: OpenClawPluginServiceContext): void {
        correctionObserverStopped = true;
        // 使在途周期失效：它可能在 classifier await 期间观察到 stopped=false（若
        // 期间发生过 start），epoch 递增保证它不会继续写状态。
        correctionObserverEpoch += 1;
        startedWorkspaces.clear();
        if (correctionObserverTimeoutId) clearTimeout(correctionObserverTimeoutId);
        correctionObserverTimeoutId = null;
    },
};
