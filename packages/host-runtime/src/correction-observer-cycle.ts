import { createHash } from 'node:crypto';
import { PiAiRuntimeAdapter, CorrectionObserver, AgentScheduler, PDRuntimeError } from '@principles/core/runtime';
import { hasActionableHoldout, readCorrectionHoldout } from './correction-cue-holdout.js';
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
import { readSignalHealth, updateSignalHealth, correctionObserverRetryDelayMs, nextCorrectionObserverRetryReceipt, type CorrectionObserverHostKind, type SignalHealthWriteError, type ObserverFailureCode } from './signal-health.js';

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

        const timeoutMs = CorrectionObserver.effectiveTimeoutMs(observerConfig.timeoutMs);
        const adapter = new PiAiRuntimeAdapter({
            provider: observerConfig.provider ?? 'anthropic',
            model: observerConfig.model ?? 'anthropic/claude-3-5-sonnet',
            apiKeyEnv: observerConfig.apiKeyEnv ?? 'ANTHROPIC_API_KEY',
            timeoutMs,
            // PRI-788 G3: profile 的 maxTokens 透传（思考型本地模型小 token 预算会返回空）
            maxTokens: observerConfig.maxTokens ?? undefined,
            baseUrl: observerConfig.baseUrl ?? undefined,
            workspace: workspaceDir,
            runtimeProfileId: observerConfig.runtimeProfileId ?? undefined,
            fallbackProfiles: observerConfig.fallbackProfiles,
            onProfileFailover: (event) => logger?.info?.('[PD:CorrectionObserver] Runtime profile attempt: ' + JSON.stringify(event)),
        });
        return new CorrectionObserver({ runtimeAdapter: adapter }, { timeoutMs });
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
        if (state.observerRetryReceipts) delete state.observerRetryReceipts[input.hostKind ?? 'openclaw'];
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
    /** Optional explicit shorter caller limit; all hosts otherwise use the
     * same bounded runtime profile/default policy. */
    timeoutMs?: number;
    /** Trusted parent's remaining relative budget at cycle entry. */
    remainingParentBudgetMs?: number;
    onCycleError?: (message: string) => void;
    /** Same shared loader by default; adapters may supply their config-resolution facade. */
    resolveConfig?: typeof resolveObserverConfig;
}

class CorrectionObserverDispatchTimeout extends Error {}

function isLengthTruncatedRecord(value: unknown): boolean {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    let truncated = false;
    let stopReason: unknown;
    for (const [key, entry] of Object.entries(value)) {
        if (key === 'truncated' && entry === true) truncated = true;
        if (key === 'stopReason') stopReason = entry;
    }
    return truncated && stopReason === 'length';
}

function isTruncatedOutputErrorDetails(details: Record<string, unknown> | undefined): boolean {
    if (details === undefined) return false;
    if (isLengthTruncatedRecord(details)) return true;
    const { evidencePack } = details;
    return isLengthTruncatedRecord(evidencePack);
}

/** Real adapter timeout uses the same cap as this tail's independent deadline.
 * A late resolution is observed by Promise.race but cannot commit any state. */
async function withDispatchDeadline<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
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
    const startedAt = performance.now();
    // A nearly spent managed allocation cannot support a useful model attempt.
    // Recheck after evidence preparation, without constraining explicit direct callers.
    const remainingParent = () => {
        if (input.remainingParentBudgetMs === undefined) return undefined;
        const remaining = input.remainingParentBudgetMs - (performance.now() - startedAt);
        return Number.isFinite(remaining) && remaining >= 1_000 ? remaining : 0;
    };
    if (CorrectionObserver.effectiveTimeoutMs(null,input.timeoutMs,remainingParent()) <= 0) return;
    const openTrajectory = input.openTrajectory ?? (() => openCorrectionTrajectory(workspaceDir));
    let isSourceAuthorized: (() => boolean) | undefined;
    let withConsentGeneration: CorrectionTrajectoryReader['withConsentGeneration'];
    let sourceGeneration: string | null = null;
    let withFeedbackConsentGeneration: CorrectionTrajectoryReader['withFeedbackConsentGeneration'];
    let feedbackGeneration: string | null;
    // Stable, safe diagnostic categories; never stringify exception messages.
    let phase:ObserverFailureCode = 'configuration_error';
    try {
        const health = readSignalHealth(stateDir);
        const retry = health?.observerRetryReceipts?.[input.hostKind ?? 'openclaw'];
        if (retry) {
            const elapsed = (input.now?.() ?? new Date()).getTime() - Date.parse(retry.failedAt);
            if (elapsed >= 0 && elapsed < correctionObserverRetryDelayMs(retry.attempts)) {
                logger?.debug?.('[PD:CorrectionObserver] Retry deferred by host-local failure backoff');
                return;
            }
        }
        if (minIntervalMs > 0 && confirmedCount === 0) {
            const last = health?.observerLastSuccessAt;
            const elapsed = last ? (input.now?.() ?? new Date()).getTime() - Date.parse(last) : NaN;
            if (elapsed >= 0 && elapsed < minIntervalMs) return;
        }
        const resolveConfig = input.resolveConfig ?? resolveObserverConfig;
        let selectedConfig: ReturnType<typeof resolveObserverConfig> | undefined;
        let effectiveBudget = 0;
        let observer = resolveCorrectionObserver(workspaceDir, logger, (...args) => {
            const config = resolveConfig(...args);
            selectedConfig = config;
            effectiveBudget = CorrectionObserver.effectiveTimeoutMs(config.timeoutMs,input.timeoutMs,remainingParent());
            return {...config,timeoutMs:effectiveBudget};
        });
        if (effectiveBudget <= 0) return;
        if (!observer) {
            // PRI-307: No noisy "no API key" cycling. Only log at debug level.
            logger?.debug?.(`[PD:CorrectionObserver] Observer not resolved. Skipping cycle.`);
            return;
        }

        logger?.info?.('[PD:CorrectionObserver] Observer resolved. Initiating periodic optimization...');

        phase = 'trajectory_read_failed';
        let confirmedMissExcerpts: readonly {excerpt:string; evidenceKey:string; feedbackVersion?:string}[] = [];
        const db = openTrajectory();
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
        } finally {
            db.close?.();
        }

        // Only actual, presently authorized MISS material can drive a proposal.
        // Ordinary excerpts and trajectory-history scans had no actionable
        // consumer and could expose future holdout text; do not even read them.
        if (confirmedMissExcerpts.length === 0 || isSourceAuthorized?.() === false) return;
        const optimizationService = new KeywordOptimizationService(stateDir,workspaceDir,{logger,openTrajectory,audit:input.audit});
        phase = 'keyword_store_failed';
        // Historical JSON counters are not current feedback. Only an
        // authorized, active cue UUID supplies a count; missing evidence is
        // deliberately omitted, never inferred from the lexicon or another host.
        const scoped = withFeedbackConsentGeneration !== undefined && feedbackGeneration === null
            ? undefined : readActiveCueFeedbackStats({
            workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID,
            hostKind: input.hostKind ?? 'openclaw',
        });
        if (!scoped?.ok) return;
        const dispatchFence = withConsentGeneration ?? withFeedbackConsentGeneration;
        const dispatchGeneration = withConsentGeneration !== undefined ? sourceGeneration : feedbackGeneration;
        const host = input.hostKind ?? 'openclaw';
        if (!dispatchFence || !dispatchGeneration) return;
        const originalMissKeys = confirmedMissExcerpts.map(row => row.evidenceKey);
        const readHoldout = (generation:string) => readCorrectionHoldout({workspaceDir,host,originalKeys:originalMissKeys,generation});
        const validation = dispatchFence(generation => generation===dispatchGeneration ? readHoldout(generation) : null);
        if (!validation?.trainingKeys.length) return;
        const keys=new Set(validation.trainingKeys);
        confirmedMissExcerpts=confirmedMissExcerpts.filter(row=>keys.has(row.evidenceKey));
        const trainingSources=confirmedMissExcerpts.map(row=>row.excerpt);
        if (!trainingSources.length || !hasActionableHoldout(workspaceDir,validation.heldout,trainingSources)) {
            logger?.debug?.('[PD:CorrectionObserver] Awaiting independent validation evidence');
            return;
        }
        const samples = confirmedMissExcerpts.flatMap(row => row.feedbackVersion === undefined ? [] :
            [{evidenceKey:row.evidenceKey,feedbackVersion:row.feedbackVersion,excerpt:row.excerpt}]);
        if (samples.length !== confirmedMissExcerpts.length) return;
        const {counts} = scoped;
        const feedbackCounts = {tp:counts.tp,fp:counts.fp,miss:counts.miss,tn:counts.tn};
        const digest = createHash('sha256').update(JSON.stringify(samples.map(row=>[row.evidenceKey,row.feedbackVersion]))).digest('hex');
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
            recentMessages: [],
            trajectoryHistory: [],
        };

        if (isStale?.() || isSourceAuthorized?.() === false || (dispatchFence !== undefined && dispatchFence(value => value) !== dispatchGeneration)) return;
        // The parent's relative allocation also covers evidence/holdout prep.
        // Reuse the already resolved config without another credential lookup;
        // only recreate the adapter if prep consumed part of a tighter budget.
        const timeoutMs = Math.min(effectiveBudget,CorrectionObserver.effectiveTimeoutMs(selectedConfig?.timeoutMs,input.timeoutMs,remainingParent()));
        if (timeoutMs <= 0 || selectedConfig === undefined) return;
        if (timeoutMs !== effectiveBudget) {
            const config = selectedConfig;
            observer = resolveCorrectionObserver(workspaceDir,logger,() => ({...config,timeoutMs}));
            if (!observer) return;
        }
        const scheduler = new AgentScheduler();
        scheduler.register({
            agentId: 'correction-observer',
            mode: 'realtime',
            runner: observer,
        });

        logger?.info?.(`[PD:CorrectionObserver] Dispatching ${trainingSources.length} confirmed MISS examples with bounded budget=${timeoutMs}ms.`);
        phase = 'model_dispatch_failed';
        const result = await withDispatchDeadline(() => scheduler.dispatch('correction-observer', payload), timeoutMs);
        if (isSourceAuthorized?.() === false) return;
        // A model summary can quote Owner text. Only report the outcome flag.
        logger?.info?.(`[PD:CorrectionObserver] Completed: updated=${result.updated}`);

        // dispatch 期间可能被 stop/重启 ⇒ 不再写 keyword store / 健康度。
        if (isStale?.() || isSourceAuthorized?.() === false) return;
        const verdict = {...result,fpTerms:[],fpAnalysisStatus:'skipped' as const};
        phase = 'keyword_store_failed';
        // Unrelated new aggregate feedback must not starve a valid pending
        // batch. Revalidate exact source and verdict versions inside the
        // ledger writer, then reread independent holdout in that short lock.
        const application = dispatchFence(generation => generation !== dispatchGeneration ? null :
            consumeObservedCorrectionMisses({workspaceDir,hostKind:host,generation,samples,
                nowIso:(input.now?.() ?? new Date()).toISOString(),
                apply: () => {
                    const current=readHoldout(generation);
                    if (JSON.stringify(current)!==JSON.stringify(validation)) return null;
                    return optimizationService.applyResult(verdict,trainingSources,current.heldout);
                },
            }));
        if (application===null || application.status==='stale') return;
        if (application.status==='failed') throw new Error('keyword_store_write_failed');
        logger?.info?.(`[PD:CorrectionObserver] Applied=${application.result.applied}, rejected=${application.result.rejected}, failed=${application.result.failed}`);
        recordObserverCycleSuccess(input, digest);
    } catch (err) {
        if (isSourceAuthorized?.() === false) return;
        const category:ObserverFailureCode = err instanceof CorrectionObserverDispatchTimeout
            || phase === 'model_dispatch_failed' && err instanceof PDRuntimeError && err.category === 'timeout' ? 'model_timeout'
            : phase === 'model_dispatch_failed' && err instanceof PDRuntimeError && err.category === 'output_invalid'
                ? isTruncatedOutputErrorDetails(err.details) ? 'model_output_truncated' : 'model_output_invalid'
                : phase;
        const errMsg = `Correction observer cycle failed: ${category}`;
        logger?.warn?.(`[PD:CorrectionObserver] ${errMsg}`);
        input.onCycleError?.(errMsg);
        // PRI-788 G4: 失败计数上浮到健康产物（doctor 呈现 degraded）。
        // 若本轮已因 stop/重启失效，则不再把失败记到新一代的计数上。
        if (!isStale?.()) {
            updateSignalHealth(stateDir, (state) => {
                state.observerConsecutiveFailures += 1;
                const host = input.hostKind ?? 'openclaw';
                state.observerLastFailureCodes = {...state.observerLastFailureCodes,[host]:category};
                state.observerRetryReceipts = {...state.observerRetryReceipts,
                    [host]:nextCorrectionObserverRetryReceipt(state.observerRetryReceipts?.[host],input.now?.() ?? new Date())};

            }, input.onHealthWriteError);
        }
    }
}
