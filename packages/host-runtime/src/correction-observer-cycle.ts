import { PiAiRuntimeAdapter, CorrectionObserver, AgentScheduler } from '@principles/core/runtime';
import { CorrectionCueLearner } from './correction-cue-learner.js';
import { resolveObserverConfig } from './correction-observer-config.js';
import { openCorrectionTrajectory } from './correction-trajectory-reader.js';
import {
    KeywordOptimizationService,
    type CorrectionObserverLogger,
    type KeywordOptimizationPorts,
} from './keyword-optimization-service.js';
import { readSignalHealth, updateSignalHealth, type SignalHealthWriteError } from './signal-health.js';

const CORRECTION_OBSERVER_MAX_RECENT_SESSIONS = 20;
// PRI-823: aligned with buildTrajectoryHistory's 10-session window — the FP
// counter-evidence surface (recentMessages excerpts) must cover the same
// sessions the correction-hit history (trajectoryHistory) reports on,
// otherwise hits outside the text window are unjudgeable for the observer.
const CORRECTION_OBSERVER_MAX_PAYLOAD_SESSIONS = 10;
/**
 * payload 体积上限：recentMessages 是"反证素材"，不是全量审计。观测到的真实
 * 语料里 10 个会话可拼出 25KB（最坏 48KB）的 user 回合正文；这些文本全部塞进
 * prompt 只换来更强的上下文，代价是每次调用都变慢。封顶保留最近的 40 条，每条
 * 截断到 400 字符（足够判断是否同一主题）。
 */
const CORRECTION_OBSERVER_MAX_PAYLOAD_MESSAGES = 40;
const CORRECTION_OBSERVER_MAX_MESSAGE_CHARS = 400;

/**
 * PRI-307: Resolve CorrectionObserver from .pd/config.yaml.
 *
 * States:
 * - disabled: feature flag off → return null, no noisy logs
 * - needs_setup: enabled but missing API key or profile → return null with structured reason
 * - ready/not_ready: enabled and configured → return observer instance
 */
export function resolveCorrectionObserver(workspaceDir: string, logger?: CorrectionObserverLogger, resolveConfig = resolveObserverConfig): CorrectionObserver | null {
    try {
        const observerConfig = resolveConfig(
            workspaceDir,
            'correction_observer',
            'correctionObserver',
        );

        if (!observerConfig.enabled) {
            if (observerConfig.readiness === 'config_malformed') {
                logger?.warn?.(`[PD:CorrectionObserver] Config malformed: ${observerConfig.reason}. ${observerConfig.nextAction}`);
            } else {
                logger?.debug?.(`[PD:CorrectionObserver] ${observerConfig.reason}`);
            }
            return null;
        }

        if (observerConfig.readiness === 'needs_setup') {
            logger?.info?.(`[PD:CorrectionObserver] ${observerConfig.reason}. ${observerConfig.nextAction}`);
            return null;
        }

        // ADR-0029: pi-ai is the only internal-agent backend. The loader already
        // reports needs_setup for a retired profile; fail closed here too so no
        // future loader change can silently route an observer through anything else.
        if (observerConfig.runtimeProfileType !== 'pi-ai') {
            logger?.warn?.(`[PD:CorrectionObserver] Runtime profile type '${String(observerConfig.runtimeProfileType)}' is not supported (ADR-0029: pi-ai only). Skipping.`);
            return null;
        }

        const adapter = new PiAiRuntimeAdapter({
            provider: observerConfig.provider ?? 'anthropic',
            model: observerConfig.model ?? 'anthropic/claude-3-5-sonnet',
            apiKeyEnv: observerConfig.apiKeyEnv ?? 'ANTHROPIC_API_KEY',
            timeoutMs: observerConfig.timeoutMs ?? undefined,
            // PRI-788 G3: profile 的 maxTokens 透传（思考型本地模型小 token 预算会返回空）
            maxTokens: observerConfig.maxTokens ?? undefined,
            baseUrl: observerConfig.baseUrl ?? undefined,
            workspace: workspaceDir,
        });
        return new CorrectionObserver({ runtimeAdapter: adapter }, { timeoutMs: observerConfig.timeoutMs ?? undefined });
    } catch (err) {
        logger?.warn?.(`[PD:CorrectionObserver] Failed to resolve CorrectionObserver: ${String(err)}`);
        return null;
    }
}

/** PRI-788 G4: 周期成功/失败计数（旁路；成功归零连续失败计数）。 */
function recordObserverCycleOutcome(input: CorrectionObserverCycleInput, ok: boolean): void {
    updateSignalHealth(input.stateDir, (s) => {
        if (ok) {
            s.observerLastSuccessAt = (input.now?.() ?? new Date()).toISOString();
            s.observerConsecutiveFailures = 0;
        } else {
            s.observerConsecutiveFailures += 1;
        }
    }, input.onHealthWriteError);
}

export interface CorrectionObserverCycleInput extends KeywordOptimizationPorts {
    workspaceDir: string;
    stateDir: string;
    /** New evidence from a host-owned confirmation queue bypasses the no-new-turn gate. */
    confirmedCount?: number;
    /** Stop/restart invalidates writes after the model await. */
    isStale?: () => boolean;
    onHealthWriteError?: SignalHealthWriteError;
    minIntervalMs?: number;
    now?: () => Date;
    /** Optional bound on model dispatch. Omit to preserve OpenClaw's profile-only budget. */
    timeoutMs?: number;
    onCycleError?: (message: string) => void;
    /** Same shared loader by default; adapters may supply their config-resolution facade. */
    resolveConfig?: typeof resolveObserverConfig;
}

/** Real adapter timeout uses the same cap as this tail's independent deadline.
 * A late resolution is observed by Promise.race but cannot commit any state. */
async function withDispatchDeadline<T>(operation: () => Promise<T>, timeoutMs?: number): Promise<T> {
    if (timeoutMs === undefined) return operation();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const deadline = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Correction observer dispatch timed out after ${timeoutMs}ms`)), timeoutMs);
        });
        return await Promise.race([operation(), deadline]);
    } finally {
        clearTimeout(timer);
    }
}

/** Run one optimization cycle. Hosts own scheduling and any confirmation queue. */
export async function runCorrectionObserverOptimizationCycle(input: CorrectionObserverCycleInput): Promise<void> {
    const { workspaceDir, stateDir, logger, confirmedCount = 0, isStale, minIntervalMs = 0 } = input;
    if (isStale?.()) return;
    const openTrajectory = input.openTrajectory ?? (() => openCorrectionTrajectory(workspaceDir));
    let isSourceAuthorized: (() => boolean) | undefined;
    try {
        if (minIntervalMs > 0 && confirmedCount === 0) {
            const last = readSignalHealth(stateDir)?.observerLastSuccessAt;
            const elapsed = last ? (input.now?.() ?? new Date()).getTime() - Date.parse(last) : NaN;
            if (elapsed >= 0 && elapsed < minIntervalMs) return;
        }
        const timeoutMs = input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
            ? Math.max(1, Math.min(Math.trunc(input.timeoutMs), 2_147_483_647))
            : undefined;
        const resolveConfig = input.resolveConfig ?? resolveObserverConfig;
        const observer = resolveCorrectionObserver(workspaceDir, logger, timeoutMs === undefined ? resolveConfig : (...args) => {
            const config = resolveConfig(...args);
            return { ...config, timeoutMs: Math.min(config.timeoutMs ?? timeoutMs, timeoutMs) };
        });
        if (!observer) {
            // PRI-307: No noisy "no API key" cycling. Only log at debug level.
            logger?.debug?.(`[PD:CorrectionObserver] Observer not resolved. Skipping cycle.`);
            // G4: 周期正常完成（observer 未配置不是失败）
            if (minIntervalMs <= 0) recordObserverCycleOutcome(input, true);
            return;
        }

        logger?.info?.('[PD:CorrectionObserver] Observer resolved. Initiating periodic optimization...');

        let recentSessionIds: string[];
        const recentMessages: string[] = [];
        const db = openTrajectory();
        const governanceSource = db.sourceKind === 'governance-observations';
        isSourceAuthorized = db.isSourceAuthorized?.bind(db);
        try {
            const recentSessions = db.listRecentSessions({ limit: CORRECTION_OBSERVER_MAX_RECENT_SESSIONS });
            recentSessionIds = recentSessions.map(s => s.sessionId);

            if (recentSessionIds.length === 0) {
                logger?.info?.('[PD:CorrectionObserver] No recent sessions found. Skipping correction optimization.');
                return;
            }

            // 无新增回合就跳过：observer 只看最近的 user 回合，若最新会话的
            // updated_at 不晚于上次成功的周期，本轮输入与上轮完全相同，重跑只会
            // 重复消耗一次调用。`updated_at` 由 recordUserTurn / recordAssistantTurn
            // 在同一把写锁内刷新，因此这是"有没有新内容"的可靠判据。
            // 例外：本轮刚确认了队列里的候选信号 ⇒ payload 里的 TP/FP 计数变了，
            // 必须投递一次让 observer 看到新证据。
            const health = readSignalHealth(stateDir);
            const newestActivity = recentSessions[0]?.updatedAt ?? null;
            if (
                confirmedCount === 0 &&
                health?.observerLastSuccessAt &&
                newestActivity &&
                newestActivity <= health.observerLastSuccessAt
            ) {
                logger?.debug?.(
                    `[PD:CorrectionObserver] No new turns since ${health.observerLastSuccessAt}. Skipping optimization cycle.`,
                );
                if (minIntervalMs <= 0) recordObserverCycleOutcome(input, true);
                return;
            }

            for (const sId of recentSessionIds.slice(0, CORRECTION_OBSERVER_MAX_PAYLOAD_SESSIONS)) {
                try {
                    const turns = db.listUserTurnsForSession(sId);
                    for (const t of turns) {
                        if (t.rawExcerpt) {
                            recentMessages.push(
                                t.rawExcerpt.length > CORRECTION_OBSERVER_MAX_MESSAGE_CHARS
                                    ? `${t.rawExcerpt.slice(0, CORRECTION_OBSERVER_MAX_MESSAGE_CHARS)}…`
                                    : t.rawExcerpt,
                            );
                        }
                    }
                } catch (turnErr) {
                    // A partial authorized window is not evidence of silence.
                    // OpenClaw keeps its existing per-session tolerance.
                    if (governanceSource) throw turnErr;
                    logger?.warn?.(`[PD:CorrectionObserver] Failed to load user turns for session ${sId}: ${String(turnErr)}`);
                }
            }
            if (recentMessages.length > CORRECTION_OBSERVER_MAX_PAYLOAD_MESSAGES) {
                recentMessages.splice(0, recentMessages.length - CORRECTION_OBSERVER_MAX_PAYLOAD_MESSAGES);
            }
        } finally {
            db.close?.();
        }

        // A retention sweep can remove the rows between the session list and
        // the per-session read. Do not send a governed store-only prompt.
        if (isSourceAuthorized !== undefined && (!isSourceAuthorized() || recentMessages.length === 0)) return;
        const learner = CorrectionCueLearner.get(stateDir);
        const {keywords} = learner.getStore();
        // PRI-812: hitCount 不再投影——recordHits 已删除（死写者），该字段在
        // payload 里结构性恒 0，只会喂养 prompt 里失真的 REMOVE 判据。
        const keywordStoreSummary = {
            totalKeywords: keywords.length,
            terms: keywords.map(k => ({
                term: k.term,
                weight: k.weight,
                truePositiveCount: k.truePositiveCount ?? 0,
                falsePositiveCount: k.falsePositiveCount ?? 0,
            })),
        };

        const ports = { logger, openTrajectory, audit: input.audit };
        // A singleton captures its reader. Sharing a captured Codex reader
        // with WorkBuddy in the same process would defeat exact-host consent.
        const optimizationService = governanceSource
            ? new KeywordOptimizationService(stateDir, workspaceDir, ports)
            : KeywordOptimizationService.get(stateDir, workspaceDir, ports);
        const trajectoryHistory = await optimizationService.buildTrajectoryHistory(recentSessionIds);

        const payload = {
            parentSessionId: 'correction-observer-service',
            workspaceDir,
            keywordStoreSummary,
            recentMessages,
            trajectoryHistory,
        };

        const scheduler = new AgentScheduler();
        scheduler.register({
            agentId: 'correction-observer',
            mode: 'realtime',
            runner: observer,
        });

        logger?.info?.(`[PD:CorrectionObserver] Dispatching with ${trajectoryHistory.length} trajectory events, ${recentMessages.length} recent messages.`);
        if (isSourceAuthorized?.() === false) return;
        const result = await withDispatchDeadline(() => scheduler.dispatch('correction-observer', payload), timeoutMs);
        if (isSourceAuthorized?.() === false) return;
        // Do not copy a governed model summary (which can quote Owner text)
        // into the host log; OpenClaw keeps its existing audit format.
        const completion = `[PD:CorrectionObserver] Completed: updated=${result.updated}`;
        logger?.info?.(isSourceAuthorized === undefined ? `${completion}, summary="${result.summary}"` : completion);

        // dispatch 期间可能被 stop/重启 ⇒ 不再写 keyword store / 健康度。
        if (isStale?.() || isSourceAuthorized?.() === false) return;
        // PRI-812: 无条件投递——FP-only 裁决（updated=false 但 fpTerms 非空）
        // 是 earned-high 降级闭环的唯一自动反证来源，applyResult 内部把
        // store mutations 与 FP 记录分开处理，空结果只记 info 不产生变更。
        // A governed reader does not supply attested correction hits. A
        // hallucinated FP verdict must not demote one of the shared terms.
        // Preserve OpenClaw's existing FP-only feedback path.
        const verdict = governanceSource && trajectoryHistory.length === 0
            ? { ...result, fpTerms: [], fpAnalysisStatus: 'skipped' as const }
            : result;
        optimizationService.applyResult(verdict);
        // PRI-788 G4: 整个周期成功（含 observer 未配置的 no-op 轮）
        recordObserverCycleOutcome(input, true);
    } catch (err) {
        if (isSourceAuthorized?.() === false) return;
        const errMsg = `Correction observer cycle failed: ${String(err)}`;
        logger?.warn?.(`[PD:CorrectionObserver] ${errMsg}`);
        input.onCycleError?.(errMsg);
        // PRI-788 G4: 失败计数上浮到健康产物（doctor 呈现 degraded）。
        // 若本轮已因 stop/重启失效，则不再把失败记到新一代的计数上。
        if (!isStale?.()) {
            recordObserverCycleOutcome(input, false);
        }
    }
}
