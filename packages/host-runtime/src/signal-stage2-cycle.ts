/**
 * Bounded Stage-2 correction review step shared by the Codex and WorkBuddy
 * workers (SPEC v0.3 §4.4.7 / v0.3.1 §2).
 *
 * Contract:
 * - runs at the END of the worker cycle (never ahead of the Diagnostician);
 * - at most 2 candidates per cycle;
 * - one aggregate wall-clock budget (default 60s), checked before each
 *   candidate and clamped into the single classification timeout;
 * - serial, CAS-claimed candidates; no new worker process, no new flag.
 *
 * The classifier itself comes from `createSignalClassifierForWorkspace`
 * (B4). A missing classifier does NOT fail the cycle: candidates with a
 * durable review result are still settled without any LLM call.
 */
import type { SignalClassifierOutage, SignalLlmClassifier } from './signal-classifier.js';
import { hydrateStage2ContextWithStatus } from './stage2-context-hydrator.js';
import { scanWorkspaceTrajectoryStalls } from './trajectory-stall-detector.js';
import {
  claimPendingCorrectionCandidates,
  claimSpareCorrectionDiscovery,
  deferPendingCorrectionForContext,
  recordPendingCorrectionReview,
  releasePendingCorrectionClaim,
  settlePendingCorrection,
  verifyPendingClaimForClassification,
  type PendingCorrectionCandidate,
  type PendingReviewResult,
  CORRECTION_CUE_DOMAIN_ID,
  CORRECTION_CUE_TARGET_ID,
} from './governance-signal-admission.js';
import { projectSettledVerdictsToCueFeedback, removeCueFeedbackByHosts } from './cue-feedback.js';
import { readConversationIngestionConsent } from './conversation-ingestion/consent.js';

const DEFAULT_MAX_CANDIDATES = 2;
const DEFAULT_AGGREGATE_BUDGET_MS = 60_000;
const DEFAULT_CLASSIFICATION_TIMEOUT_MS = 60_000;
/** Context backfill wait (SPEC §6.2.5 follow-up): bounded, no model attempt consumed. */
const DEFAULT_CONTEXT_DEFER_MAX = 5;
const DEFAULT_CONTEXT_DEFER_DEADLINE_MS = 10 * 60_000;
const DEFAULT_CONTEXT_DEFER_BACKOFF_MS = [30_000, 120_000, 300_000] as const;

export interface Stage2CorrectionCycleReport {
  readonly ok: boolean;
  readonly classifier: 'used' | 'unavailable' | 'disabled';
  readonly claimed: number;
  readonly admitted: number;
  readonly inboxCandidates?: number;
  readonly stallInboxCandidates?: number;
  readonly resolvedNone: number;
  readonly abandoned: number;
  readonly stillPending: number;
  readonly skipped: number;
  readonly expired: number;
  readonly contextDeferred?: number;
  readonly durationMs: number;
  readonly reason?: string;
  readonly nextAction?: string;
  readonly degradations: readonly string[];
}

export interface Stage2CorrectionCycleInput {
  readonly discoveryHost?: 'codex' | 'workbuddy';
  readonly workspaceDir: string;
  readonly classifier: SignalLlmClassifier | null;
  readonly classifierState?: 'used' | 'unavailable' | 'disabled';
  readonly maxCandidates?: number;
  readonly aggregateBudgetMs?: number;
  readonly classificationTimeoutMs?: number;
  readonly now?: Date;
  /**
   * Opt-in waiting policy for transiently unavailable Stage-2 context.
   * Omitting it classifies immediately with the unknown-context snapshot
   * (pre-deferral behavior); production workers enable it only when
   * transcript catch-up is enabled for that host, because only then can a
   * later worker cycle hydrate the missing ordering metadata.
   */
  readonly contextDeferral?: {
    readonly maxDeferrals?: number;
    readonly deadlineMs?: number;
    readonly backoffMs?: readonly number[];
  };
  readonly onEvent?: (event: string, payloadJson: string) => void;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<{ value: T | null; timedOut: boolean }> {
  if (timeoutMs <= 0) return Promise.resolve({ value: null, timedOut: true });
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ value: null, timedOut: true }), timeoutMs);
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ value, timedOut: false });
      },
      () => {
        clearTimeout(timer);
        resolve({ value: null, timedOut: false });
      },
    );
  });
}

function emptyReport(
  classifier: Stage2CorrectionCycleReport['classifier'],
  reason?: string,
  nextAction?: string,
): Stage2CorrectionCycleReport {
  return {
    ok: reason === undefined,
    classifier,
    claimed: 0,
    admitted: 0,
    resolvedNone: 0,
    abandoned: 0,
    stillPending: 0,
    skipped: 0,
    expired: 0,
    durationMs: 0,
    ...(reason !== undefined ? { reason } : {}),
    ...(nextAction !== undefined ? { nextAction } : {}),
    degradations: [],
  };
}

export async function runStage2CorrectionCycle(input: Stage2CorrectionCycleInput): Promise<Stage2CorrectionCycleReport> {
  const classifierState = input.classifierState ?? (input.classifier === null ? 'unavailable' : 'used');
  // Monotonic clock for the aggregate budget; wall clock stays for DB/TTL.
  const startedAt = performance.now();
  const now = input.now ?? new Date();
  const maxCandidates = Math.min(Math.max(input.maxCandidates ?? DEFAULT_MAX_CANDIDATES, 1), DEFAULT_MAX_CANDIDATES);
  const budgetMs = Math.max(0, input.aggregateBudgetMs ?? DEFAULT_AGGREGATE_BUDGET_MS);
  const classificationTimeoutMs = Math.max(0, input.classificationTimeoutMs ?? DEFAULT_CLASSIFICATION_TIMEOUT_MS);

  const discover = input.discoveryHost !== undefined && input.classifier !== null && budgetMs > 0;
  const reserved = discover && input.discoveryHost !== undefined
    ? claimSpareCorrectionDiscovery({ workspaceDir:input.workspaceDir,host:input.discoveryHost,now,reserved:true }) : null;
  const reservedClaims = reserved?.ok === true ? reserved.candidates : [];
  const ordinarySlots = maxCandidates-reservedClaims.length;
  const claimedResult = ordinarySlots > 0 ? claimPendingCorrectionCandidates({ workspaceDir: input.workspaceDir, limit: ordinarySlots, now })
    : {ok:true as const,candidates:[],revoked:0,expired:0};

  let admitted = 0;
  let inboxCandidates = 0;
  let resolvedNone = 0;
  let abandoned = 0;
  let stillPending = 0;
  let skipped = 0;
  let contextDeferred = 0;
  const degradations: string[] = [];
  let classifierPaused = false;

  /**
   * Release our claim when no verdict should be charged (no dispatch or a
   * known service outage). The release is
   * guarded inside gsa (never clears a durable reviewResult, CAS on the
   * fencing token), so a concurrent worker's state cannot be touched.
   */
  const releaseClaim = (candidate: PendingCorrectionCandidate): void => {
    if (candidate.claimToken === null) return;
    const released = releasePendingCorrectionClaim({
      workspaceDir: input.workspaceDir,
      logicalObservationKey: candidate.logicalObservationKey,
      claimToken: candidate.claimToken,
    });
    if (!released.ok) {
      degradations.push(`${candidate.logicalObservationKey}:claim_release_failed:${released.reason}`);
    }
  };

  if (!claimedResult.ok) {
    for (const candidate of reservedClaims) releaseClaim(candidate);
    return {
      ...emptyReport(classifierState, claimedResult.reason, claimedResult.nextAction),
      durationMs: Math.round(performance.now() - startedAt),
      degradations: [claimedResult.reason, ...degradations],
    };
  }

  const tally = (outcome: PendingReviewResult): void => {
    if (outcome.disposition === 'admitted') admitted += 1;
    else if (outcome.disposition === 'inbox_candidate') inboxCandidates += 1;
    else if (outcome.disposition === 'resolved_none') resolvedNone += 1;
    else if (outcome.disposition === 'abandoned') abandoned += 1;
    else if (outcome.disposition === 'pending') stillPending += 1;
    else skipped += 1;
  };

  if (reserved && !reserved.ok) degradations.push(reserved.reason);
  const work = [...reservedClaims, ...claimedResult.candidates];
  // An overdue discovery receives the first slot, before the ordinary queue
  // can spend the remaining wall-clock budget. Otherwise use spare capacity.
  if (reservedClaims.length === 0 && input.discoveryHost !== undefined && input.classifier !== null
      && work.length < maxCandidates && performance.now() - startedAt < budgetMs) {
    const extra = claimSpareCorrectionDiscovery({ workspaceDir: input.workspaceDir, host: input.discoveryHost, now });
    if (extra.ok) work.push(...extra.candidates);
    else degradations.push(extra.reason);
  }
  for (const candidate of work) {
    const elapsed = performance.now() - startedAt;
    const remaining = budgetMs - elapsed;
    if (remaining <= 0) {
      releaseClaim(candidate);
      skipped += 1;
      continue;
    }
    try {
      let review = candidate.reviewResult;
      if (review === null) {
        if (input.classifier === null || classifierPaused) {
          // No LLM configured/available, or a known outage paused this cycle.
          // Release without consuming an attempt. NOT a verdict.
          releaseClaim(candidate);
          skipped += 1;
          continue;
        }
        // PRI-1283 review round 2 (directive A5): the LAST authorization gate
        // before the model request starts. Re-verifies claim ownership AND the
        // row's live consent in one fresh read — after a revocation completes,
        // no new classifier request may be started on the revoked source's
        // text. The result of a request already in flight is fenced by
        // recordPendingCorrectionReview (decision + claimToken CAS).
        if (candidate.claimToken !== null) {
          const verified = verifyPendingClaimForClassification({
            workspaceDir: input.workspaceDir,
            logicalObservationKey: candidate.logicalObservationKey,
            claimToken: candidate.claimToken,
          });
          if (!verified.ok) {
            degradations.push(`${candidate.logicalObservationKey}:claim_verify_failed:${verified.reason}`);
            releaseClaim(candidate);
            skipped += 1;
            continue;
          }
          if (!verified.allowed) {
            // Never start the model call; release so the next cycle's claim
            // path terminates the row (A4) instead of re-claiming it.
            releaseClaim(candidate);
            degradations.push(`${candidate.logicalObservationKey}:classification_blocked:${verified.reason}`);
            skipped += 1;
            continue;
          }
        }
        // AbortSignal.timeout (pi-ai-runtime-adapter startRun) rejects
        // fractional delays with ERR_OUT_OF_RANGE, and `remaining` is a
        // performance.now() float — under the default 60s budget it is
        // virtually always fractional, which made every classification fail
        // before any network I/O (PRI-1147 real-LLM BDD, ERR-PRI-1147-D1).
        // Clamp to whole milliseconds so the remaining budget reaches the
        // adapter request itself instead of throwing.
        const timeoutMs = Math.max(1, Math.floor(Math.min(classificationTimeoutMs, remaining)));
        // The remaining budget goes INTO the adapter request as well as the
        // outer race (v0.3.1 §2.2); an outer timeout does not cancel a
        // provider request that the adapter does not support cancelling.
        const hydration = hydrateStage2ContextWithStatus({
          workspaceDir: input.workspaceDir,
          candidate,
          now,
        });
        if (
          input.contextDeferral !== undefined
          && hydration.status === 'unavailable'
          && hydration.retryable
        ) {
          const maxDeferrals = Math.min(100, Math.max(0, input.contextDeferral.maxDeferrals ?? DEFAULT_CONTEXT_DEFER_MAX));
          const deadlineMs = Math.max(0, input.contextDeferral.deadlineMs ?? DEFAULT_CONTEXT_DEFER_DEADLINE_MS);
          const backoff = input.contextDeferral.backoffMs ?? DEFAULT_CONTEXT_DEFER_BACKOFF_MS;
          const deferral = candidate.contextDeferral;
          const deferrals = deferral?.deferrals ?? 0;
          const firstMs = deferral ? Date.parse(deferral.firstDeferredAt) : NaN;
          const waitExpired = deferrals >= maxDeferrals
            || (Number.isFinite(firstMs) && now.getTime() - firstMs >= deadlineMs);
          if (!waitExpired && candidate.claimToken !== null) {
            const delay = backoff[Math.min(deferrals, Math.max(0, backoff.length - 1))] ?? 30_000;
            const nextRetryAt = new Date(now.getTime() + Math.max(0, delay)).toISOString();
            const deferred = deferPendingCorrectionForContext({
              workspaceDir: input.workspaceDir,
              logicalObservationKey: candidate.logicalObservationKey,
              claimToken: candidate.claimToken,
              reason: hydration.reason,
              nextRetryAt,
              now,
            });
            if (deferred.ok && deferred.disposition === 'deferred') {
              contextDeferred += 1;
              input.onEvent?.('SIGNAL_STAGE2_CONTEXT_DEFERRED', JSON.stringify({
                logicalObservationKey: candidate.logicalObservationKey,
                reason: hydration.reason,
                deferrals: deferred.deferrals,
                nextRetryAt,
              }));
              continue;
            }
            if (!deferred.ok) {
              releaseClaim(candidate);
              degradations.push(`${candidate.logicalObservationKey}:context_defer_failed:${deferred.reason}`);
            }
            // Claim loss / already-persisted review: this worker must not call
            // the model or overwrite another owner's state.
            skipped += 1;
            continue;
          }
          input.onEvent?.('SIGNAL_STAGE2_CONTEXT_FALLBACK', JSON.stringify({
            logicalObservationKey: candidate.logicalObservationKey,
            reason: hydration.reason,
            deferrals,
            waitExpired,
          }));
        }
        if (candidate.discovery === true && (hydration.status !== 'hydrated' || hydration.context.priorAssistantTurnCount === null)) {
          // Discovery with missing authority/ordering is unevaluated, never
          // evidence for a negative result. TTL and durable context deferral
          // bound the waiting period without charging a model attempt.
          if (candidate.claimToken !== null) {
            const deferred = deferPendingCorrectionForContext({
              workspaceDir: input.workspaceDir,
              logicalObservationKey: candidate.logicalObservationKey,
              claimToken: candidate.claimToken,
              reason: 'discovery_context_unavailable',
              nextRetryAt: new Date(now.getTime() + 300_000).toISOString(),
              now,
            });
            if (!deferred.ok) releaseClaim(candidate);
          }
          skipped += 1;
          degradations.push('discovery_context_unavailable'); continue;
        }
        const stage2Context = hydration.context;
        const outage: { reason?: SignalClassifierOutage } = {};
        const { value: llm, timedOut } = await withTimeout(
          input.classifier(candidate.text, {
            timeoutMs, context: stage2Context,
            onUnavailable: (reason) => { outage.reason = reason; },
          }),
          timeoutMs,
        );
        // The outer deadline may win just before the adapter reports its
        // own timeout. Do not mistake that known deadline for an untyped null.
        const unavailable = outage.reason ?? (timedOut ? 'timeout' : undefined);
        if (llm === null && unavailable !== undefined) {
          // A known service outage is not a semantic classification attempt.
          // Match OpenClaw batch confirmation (#3222): keep the same candidate,
          // release our claim, and pause new dispatch for this cycle. Existing
          // durable verdicts can still settle below on later candidates.
          classifierPaused = true;
          releaseClaim(candidate);
          degradations.push(`${candidate.logicalObservationKey}:classifier_unavailable:${unavailable}`);
          skipped += 1;
          continue;
        }
        const { claimToken } = candidate;
        if (claimToken === null) {
          // A freshly claimed candidate always carries a token; its absence
          // means the claim was consumed elsewhere — do not write without it.
          degradations.push(`${candidate.logicalObservationKey}:claim_token_missing`);
          skipped += 1;
          continue;
        }
        const recorded = recordPendingCorrectionReview({
          workspaceDir: input.workspaceDir,
          logicalObservationKey: candidate.logicalObservationKey,
          claimToken,
          llmResult: llm,
          priorAssistantTurnCount: stage2Context.priorAssistantTurnCount,
          now,
        });
        if (!recorded.ok) {
          // Nothing durable was written; release so the next cycle retries
          // instead of waiting out the claim TTL.
          releaseClaim(candidate);
          degradations.push(`${candidate.logicalObservationKey}:${recorded.reason}`);
          skipped += 1;
          continue;
        }
        if (recorded.disposition === 'concurrent_loss') {
          skipped += 1;
          continue;
        }
        // Read the freshly persisted verdict through the settle step; the
        // recorded verdict is durable even if a later step throws.
      }
      const settled = await settlePendingCorrection({
        workspaceDir: input.workspaceDir,
        logicalObservationKey: candidate.logicalObservationKey,
        // Fencing token only when this cycle holds the claim; crash recovery
        // of an already durable reviewResult settles without one.
        ...(candidate.claimToken !== null ? { claimToken: candidate.claimToken } : {}),
        now,
      });
      if (!settled.ok) {
        degradations.push(`${candidate.logicalObservationKey}:${settled.reason}`);
        skipped += 1;
        continue;
      }
      tally(settled);
      input.onEvent?.('SIGNAL_STAGE2_SETTLED', JSON.stringify({
        logicalObservationKey: candidate.logicalObservationKey,
        disposition: settled.disposition,
        reason: settled.reason,
      }));
    } catch (error) {
      // Guarded release: a durable reviewResult is never cleared here.
      releaseClaim(candidate);
      const detail = error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160);
      degradations.push(`${candidate.logicalObservationKey}:stage2_failed:${detail}`);
      skipped += 1;
    }
  }

  // SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1: complete cue-feedback applications a
  // crash left behind (bounded and idempotent; the verdicts are already durable).
  try {
    // §5.3 self-healing: a detection-fact write that raced a revocation sweep
    // must not outlive it by more than one cycle. Only an explicitly revoked
    // host is purged here (the sweep owns the full revocation).
    const revokedHosts: string[] = [];
    for (const hostKind of ['codex', 'workbuddy', 'openclaw'] as const) {
      const read = readConversationIngestionConsent(input.workspaceDir, hostKind);
      if (read.ok && read.record !== null && read.record.decision === 'revoked') revokedHosts.push(hostKind);
    }
    if (revokedHosts.length > 0) {
      const purged = removeCueFeedbackByHosts({ workspaceDir: input.workspaceDir, hostKinds: revokedHosts });
      if (!purged.ok) degradations.push('cue_feedback_revoked_host_purge:' + purged.reason);
    }
  } catch (error) {
    degradations.push('cue_feedback_revoked_host_purge:' + (error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)));
  }
  try {
    const projected = projectSettledVerdictsToCueFeedback({
      workspaceDir: input.workspaceDir,
      domain: CORRECTION_CUE_DOMAIN_ID,
      targetId: CORRECTION_CUE_TARGET_ID,
      now,
    });
    if (!projected.ok) degradations.push('cue_feedback_projection:' + projected.reason);
  } catch (error) {
    degradations.push('cue_feedback_projection:' + (error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)));
  }

  // SPEC-PD-PAIN-DETECTION-UPGRADE-001 R4 (W5): bounded trajectory stall scan
  // inside the existing worker cycle (zero new background services).
  let stallInboxCandidates = 0;
  try {
    const stallReport = scanWorkspaceTrajectoryStalls({
      workspaceDir: input.workspaceDir,
      now,
    });
    stallInboxCandidates = stallReport.admittedInboxCandidates;
    if (stallReport.scanError !== undefined) {
      degradations.push(`trajectory_stall_scan:${stallReport.scanError}`);
    }
  } catch (error) {
    degradations.push(`trajectory_stall_scan:${error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)}`);
  }

  return {
    ok: degradations.length === 0,
    classifier: classifierState,
    claimed: work.length,
    admitted,
    inboxCandidates,
    ...(stallInboxCandidates > 0 ? { stallInboxCandidates } : {}),
    resolvedNone,
    abandoned,
    stillPending,
    skipped,
    expired: claimedResult.expired,
    ...(contextDeferred > 0 ? { contextDeferred } : {}),
    durationMs: Math.round(performance.now() - startedAt),
    ...(degradations.length > 0
      ? { reason: 'stage2_correction_degradations', nextAction: 'Inspect the per-candidate degradations; pending candidates remain durable and retry next cycle.' }
      : {}),
    degradations: degradations.slice(0, 10),
  };
}
