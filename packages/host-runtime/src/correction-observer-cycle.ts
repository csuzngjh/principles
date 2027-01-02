import { createHash } from 'node:crypto';
import { PiAiRuntimeAdapter, CorrectionObserver, AgentScheduler } from '@principles/core/runtime';
import { hasValidationCoverage, readCorrectionHoldout } from './correction-cue-holdout.js';
import { CorrectionCueLearner } from './correction-cue-learner.js';
import { readActiveCueFeedbackStats, consumeObservedCorrectionMisses } from './cue-feedback.js';
import { CORRECTION_CUE_DOMAIN_ID, CORRECTION_CUE_TARGET_ID } from './shared-correction-keyword-store.js';
import { resolveObserverConfig } from './correction-observer-config.js';
import { openCorrectionTrajectory, type CorrectionTrajectoryReader } from './correction-trajectory-reader.js';
import {
    KeywordOptimizationService,
    type CorrectionObserverLogger,
    type KeywordOptimizationPorts,
} from './keyword-optimization-service.js';
import { readSignalHealth, updateSignalHealth, type CorrectionObserverHostKind, type SignalHealthWriteError, type ObserverFailureCode } from './signal-health.js';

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
 * - disabled: internalAgents.agents.correctionObserver.enabled is false → return null, no noisy logs
 * - needs_setup: enabled but missing API key or profile → return null with structured reason
 * - ready/not_ready: enabled and configured → return observer instance
 */
export function resolveCorrectionObserver(workspaceDir: string, logger?: CorrectionObserverLogger, resolveConfig = resolveObserverConfig): CorrectionObserver | null {
    try {
        const observerConfig = resolveConfig(
            workspaceDir,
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
            runtimeProfileId: observerConfig.runtimeProfileId ?? undefined,
            fallbackProfiles: observerConfig.fallbackProfiles,
            onProfileFailover: (event) => logger?.info?.('[PD:CorrectionObserver] Runtime profile attempt: ' + JSON.stringify(event)),
        });
        return new CorrectionObserver({ runtimeAdapter: adapter }, { timeoutMs: observerConfig.timeoutMs ?? undefined });
    } catch {
        logger?.warn?.('[PD:CorrectionObserver] Failed to resolve CorrectionObserver: configuration_error');
        return null;
    }
}

/** Store the cooldown clock and host-specific consumed input atomically. */
function recordObserverCycleSuccess(input: CorrectionObserverCycleInput, digest: string): void {
    updateSignalHealth(input.stateDir, (state) => {
        state.observerLastSuccessAt = (input.now?.() ?? new Date()).toISOString();
        state.observerInputDigests = { ...state.observerInputDigests, [input.hostKind ?? 'openclaw']: digest };
        state.observerConsecutiveFailures = 0;
        if (state.observerLastFailureCodes) delete state.observerLastFailureCodes[input.hostKind ?? 'openclaw'];
    }, input.onHealthWriteError);
}

export interface CorrectionObserverCycleInput extends KeywordOptimizationPorts {
    workspaceDir: string;
    stateDir: string;
    /** Identity for the input snapshot; independent from the shared workspace cooldown. */
    hostKind?: CorrectionObserverHostKind;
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

class CorrectionObserverDispatchTimeout extends Error {}

/** Real adapter timeout uses the same cap as this tail's independent deadline.
 * A late resolution is observed by Promise.race but cannot commit any state. */
async function withDispatchDeadline<T>(operation: () => Promise<T>, timeoutMs?: number): Promise<T> {
    if (timeoutMs === undefined) return operation();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const deadline = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new CorrectionObserverDispatchTimeout()), timeoutMs);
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
    let withConsentGeneration: CorrectionTrajectoryReader['withConsentGeneration'];
    let sourceGeneration: string | null = null;
    let withFeedbackConsentGeneration: CorrectionTrajectoryReader['withFeedbackConsentGeneration'];
    let feedbackGeneration: string | null;
    // Stable, safe diagnostic categories; never stringify exception messages.
    let phase:ObserverFailureCode = 'configuration_error';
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
            return;
        }

        logger?.info?.('[PD:CorrectionObserver] Observer resolved. Initiating periodic optimization...');

        phase = 'trajectory_read_failed';
        let recentSessionIds: string[];
        let confirmedMissExcerpts: readonly {excerpt:string; evidenceKey:string; feedbackVersion?:string}[] = [];
        const recentTurns: { sessionId: string; observedAt: string; excerpt: string }[] = [];
        const db = openTrajectory();
        const governanceSource = db.sourceKind === 'governance-observations';
        isSourceAuthorized = db.isSourceAuthorized?.bind(db);
        withConsentGeneration = db.withConsentGeneration?.bind(db);
        withFeedbackConsentGeneration = db.withFeedbackConsentGeneration?.bind(db);
        try {
            if (withConsentGeneration !== undefined) {
                sourceGeneration = withConsentGeneration(value => value);
                if (sourceGeneration === null) return;
            }
            feedbackGeneration = withFeedbackConsentGeneration?.(value => value) ?? null;
            if (withFeedbackConsentGeneration === undefined || feedbackGeneration !== null) {
                confirmedMissExcerpts = db.listConfirmedMissExcerpts?.() ?? [];
            }
            const recentSessions = db.listRecentSessions({ limit: CORRECTION_OBSERVER_MAX_RECENT_SESSIONS });
            recentSessionIds = recentSessions.map(s => s.sessionId);

            for (const sId of recentSessionIds.slice(0, CORRECTION_OBSERVER_MAX_PAYLOAD_SESSIONS)) {
                try {
                    const turns = db.listUserTurnsForSession(sId);
                    for (const t of turns) {
                        if (t.rawExcerpt) {
                            recentTurns.push({
                                sessionId: sId,
                                observedAt: t.createdAt,
                                excerpt: t.rawExcerpt.length > CORRECTION_OBSERVER_MAX_MESSAGE_CHARS
                                    ? `${t.rawExcerpt.slice(0, CORRECTION_OBSERVER_MAX_MESSAGE_CHARS)}…`
                                    : t.rawExcerpt,
                            });
                        }
                    }
                } catch (turnErr) {
                    // A partial authorized window is not evidence of silence.
                    // OpenClaw keeps its existing per-session tolerance.
                    if (governanceSource) throw turnErr;
                    logger?.warn?.('[PD:CorrectionObserver] Failed to load user turns: trajectory_read_failed');
                }
            }
            if (recentTurns.length > CORRECTION_OBSERVER_MAX_PAYLOAD_MESSAGES) {
                recentTurns.splice(0, recentTurns.length - CORRECTION_OBSERVER_MAX_PAYLOAD_MESSAGES);
            }
        } finally {
            db.close?.();
        }

        const recentMessages = recentTurns.map((turn) => turn.excerpt);
        // A retention sweep can remove the rows between the session list and
        // the per-session read. Do not send a governed store-only prompt.
        if (isSourceAuthorized?.() === false) return;
        const ports = { logger, openTrajectory, audit: input.audit };
        // A singleton captures its reader. Sharing a captured Codex reader
        // with WorkBuddy in the same process would defeat exact-host consent.
        const optimizationService = governanceSource
            ? new KeywordOptimizationService(stateDir, workspaceDir, ports)
            : KeywordOptimizationService.get(stateDir, workspaceDir, ports);
        phase = 'trajectory_read_failed';
        const trajectoryHistory = await optimizationService.buildTrajectoryHistory(recentSessionIds);
        phase = 'keyword_store_failed';
        // Historical JSON counters are not current feedback. Only an
        // authorized, active cue UUID supplies a count; missing evidence is
        // deliberately omitted, never inferred from the lexicon or another host.
        const scoped = withFeedbackConsentGeneration !== undefined && feedbackGeneration === null
            ? undefined : readActiveCueFeedbackStats({
            workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID,
            hostKind: input.hostKind ?? 'openclaw',
        });
        // Additional native-host ledger material is permissioned separately
        // from the historical native trajectory; without a valid scoped read
        // don't consume or disclose a supposedly confirmed MISS.
        if (!scoped?.ok) confirmedMissExcerpts = [];
        const usesFeedback = scoped?.ok === true;
        const dispatchFence = withConsentGeneration ?? (usesFeedback ? withFeedbackConsentGeneration : undefined);
        const dispatchGeneration = withConsentGeneration !== undefined ? sourceGeneration : feedbackGeneration;
        const host = input.hostKind ?? 'openclaw';
        const originalMissKeys = confirmedMissExcerpts.map(row => row.evidenceKey);
        const readHoldout = (generation:string) => readCorrectionHoldout({workspaceDir,host,originalKeys:originalMissKeys,generation});
        const validation = dispatchFence && originalMissKeys.length
            ? dispatchFence(generation => generation===dispatchGeneration ? readHoldout(generation) : null) : null;
        if (validation?.trainingKeys.length) {
            const keys=new Set(validation.trainingKeys);
            confirmedMissExcerpts=confirmedMissExcerpts.filter(row=>keys.has(row.evidenceKey));
        }
        const trainingSources=confirmedMissExcerpts.map(row=>row.excerpt);
        const hasTraining=trainingSources.length>0;
        const ready=validation !== null && hasValidationCoverage(validation.heldout,trainingSources);
        const counts = scoped?.ok ? scoped.counts : undefined;
        const feedbackCounts = counts === undefined ? undefined : { tp: counts.tp, fp: counts.fp, miss: counts.miss, tn: counts.tn };
        if (recentMessages.length === 0 && confirmedMissExcerpts.length === 0) {
            logger?.info?.('[PD:CorrectionObserver] No recent sessions found with usable input or feedback. Skipping correction optimization.');
            return;
        }
        // The aggregate input digest does not consume the MISS queue:
        // individual contributions are acknowledged in the original ledger
        // only after valid application. Other MISS rows remain pending.
        const digest = createHash('sha256').update(JSON.stringify([
            recentTurns, trajectoryHistory, scoped?.ok ? scoped.verdictDigest : null,
            ...(hasTraining && !ready ? [confirmedMissExcerpts.map(row=>[row.evidenceKey,row.feedbackVersion]),validation] : []),
        ])).digest('hex');
        if (confirmedCount === 0 && !(hasTraining && ready) && readSignalHealth(stateDir)?.observerInputDigests?.[input.hostKind ?? 'openclaw'] === digest) {
            logger?.debug?.('[PD:CorrectionObserver] No new evidence: input snapshot unchanged.');
            return;
        }
        const learner = CorrectionCueLearner.get(stateDir);
        const {keywords} = learner.getStore();
        const keywordStoreSummary = {
            totalKeywords: keywords.length,
            terms: keywords.map(k => {
                const cueId = scoped?.ok ? scoped.activeCueIds[k.term.trim().toLowerCase()] : undefined;
                const cueCounts = scoped?.ok && cueId !== undefined ? scoped.cues[cueId] : undefined;
                return { term: k.term, weight: k.weight,
                    ...(cueCounts ? { truePositiveCount: cueCounts.tp, falsePositiveCount: cueCounts.fp } : {}) };
            }),
        };

        const payload = {
            parentSessionId: 'correction-observer-service',
            workspaceDir,
            keywordStoreSummary,
            ...(feedbackCounts ? { feedbackCounts } : {}),
            confirmedMissMessages: confirmedMissExcerpts.map(row => row.excerpt),
            // Validation sessions must never be exposed in the proposal prompt.
            recentMessages: hasTraining ? [] : recentMessages,
            trajectoryHistory: hasTraining ? [] : trajectoryHistory,
        };

        const scheduler = new AgentScheduler();
        scheduler.register({
            agentId: 'correction-observer',
            mode: 'realtime',
            runner: observer,
        });

        logger?.info?.(`[PD:CorrectionObserver] Dispatching with ${trajectoryHistory.length} trajectory events, ${recentMessages.length} recent messages.`);
        if (isSourceAuthorized?.() === false || (dispatchFence !== undefined && dispatchFence(value => value) !== dispatchGeneration)) return;
        phase = 'model_dispatch_failed';
        const result = await withDispatchDeadline(() => scheduler.dispatch('correction-observer', payload), timeoutMs);
        if (isSourceAuthorized?.() === false) return;
        // A model summary can quote Owner text. Only report the outcome flag.
        logger?.info?.(`[PD:CorrectionObserver] Completed: updated=${result.updated}`);

        // dispatch 期间可能被 stop/重启 ⇒ 不再写 keyword store / 健康度。
        if (isStale?.() || isSourceAuthorized?.() === false) return;
        // Deliver FP-only results as review hints too, but they carry no
        // stable detection identity and the service cannot count them as
        // feedback (§4.1). A governed reader has no attested correction hits.
        const verdict = governanceSource && trajectoryHistory.length === 0
            ? { ...result, fpTerms: [], fpAnalysisStatus: 'skipped' as const }
            : result;
        phase = 'keyword_store_failed';
        // Feedback-derived decisions must remain authorized; re-read the same
        // scope instead of trusting the pre-await snapshot after a revocation.
        if (scoped?.ok) {
            const current = readActiveCueFeedbackStats({
                workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID,
                hostKind: input.hostKind ?? 'openclaw',
            });
            if (!current.ok || current.verdictDigest !== scoped.verdictDigest) return;
        }
        if (confirmedMissExcerpts.length > 0) {
            const latestReader = openTrajectory();
            try {
                const current=new Map((latestReader.listConfirmedMissExcerpts?.() ?? []).map(row=>[row.evidenceKey,row]));
                if (confirmedMissExcerpts.some(row=>{const fresh=current.get(row.evidenceKey);return !fresh || fresh.feedbackVersion!==row.feedbackVersion || fresh.excerpt!==row.excerpt;})) return;
            } finally { latestReader.close?.(); }
        }
        // All hosts use the same persisted ADD criterion: exact independently
        // confirmed previously missed turns, not arbitrary conversation.
        const positiveSources = confirmedMissExcerpts.map(row => row.excerpt);
        const apply = () => {
            // The local hold-out is reread under the original permission immediately
            // before the active vocabulary could change. A new/changed label
            // invalidates the comparison rather than authorizing a stale ADD.
            const current = ready && dispatchGeneration ? readHoldout(dispatchGeneration) : null;
            const stable = current !== null && JSON.stringify(current)===JSON.stringify(validation);
            const application = optimizationService.applyResult(verdict, positiveSources, stable ? current.heldout : []);
            if (application.failed === 0 && stable && confirmedMissExcerpts.length > 0) {
                const samples = confirmedMissExcerpts.flatMap(row => row.feedbackVersion === undefined ? [] :
                    [{evidenceKey:row.evidenceKey,feedbackVersion:row.feedbackVersion}]);
                if (samples.length !== confirmedMissExcerpts.length || !consumeObservedCorrectionMisses({
                    workspaceDir,hostKind:input.hostKind ?? 'openclaw',samples,nowIso:(input.now?.() ?? new Date()).toISOString(),
                })) throw new Error('miss_feedback_consumption_failed');
            }
            return application;
        };
        const application = dispatchFence === undefined ? apply() :
            dispatchFence(generation => generation === dispatchGeneration ? apply() : null);
        if (application === null) return;
        logger?.info?.(`[PD:CorrectionObserver] Applied=${application.applied}, rejected=${application.rejected}, failed=${application.failed}`);
        if (application.failed > 0) throw new Error('keyword_store_write_failed');
        recordObserverCycleSuccess(input, digest);
    } catch (err) {
        if (isSourceAuthorized?.() === false) return;
        const category:ObserverFailureCode = err instanceof CorrectionObserverDispatchTimeout ? 'model_timeout' : phase;
        const errMsg = `Correction observer cycle failed: ${category}`;
        logger?.warn?.(`[PD:CorrectionObserver] ${errMsg}`);
        input.onCycleError?.(errMsg);
        // PRI-788 G4: 失败计数上浮到健康产物（doctor 呈现 degraded）。
        // 若本轮已因 stop/重启失效，则不再把失败记到新一代的计数上。
        if (!isStale?.()) {
            updateSignalHealth(stateDir, (state) => {
                state.observerConsecutiveFailures += 1;
                state.observerLastFailureCodes = {...state.observerLastFailureCodes,[input.hostKind ?? 'openclaw']:category};
            }, input.onHealthWriteError);
        }
    }
}
