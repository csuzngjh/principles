import { finishOwnerCreateTail } from './owner-create-tail.js';
import { missingBehaviorProof, resolvePersistedBehaviorTarget } from './behavior-target-provenance.js';
import type { RuntimeStateManager, CandidateRecord } from './store/runtime-state-manager.js';
import type { CandidateIntakeService, ReuseRecommendationOutcome } from './candidate-intake-service.js';
import type { LedgerAdapter } from './candidate-intake.js';
import type { CandidateAdmissionResult, AdmissionDecision, PainProvenance } from './admission-gate.js';
import type { DiagnosticianOutputV2 } from './diagnostician-output.js';
import { DiagnosticianOutputV2Schema } from './diagnostician-output.js';
import { Value } from '@sinclair/typebox/value';
import { evaluateCandidateAdmissions } from './admission-gate.js';
import { shouldShortCircuitEmptyEvidence, isOwnerStatementEvidence } from './evidence-guards.js';
import {
  isOwnerManualCorrectionEvidence,
  type SourceMaterialAuthorizationPort,
} from './source-material-authorization.js';
import type { ClaimAwareEvidenceAssessment } from './claim-aware-evidence-assessment.js';
import type { PainCorrectionEvidence } from './context-payload.js';
import {
  ADMISSION_POLICY_VERSION,
  currentEvaluation,
  fingerprintMaterial,
  fingerprintStatement,
  pendingOwnerDecision,
  type AdmissionEvaluationRecord,
  computeCandidateEvidenceFingerprint,
  diagnosisSourceDigests,
  isAdmissionProcessingRetryDeferred,
  type AdmissionProcessingRecord,
} from './store/candidate/admission-document.js';
import { evaluateDreamerSeedSuppression } from './candidate-seed-suppression.js';
import type { DreamerSeedSuppression } from './candidate-seed-suppression.js';
import { buildDreamerSeedFromCandidate, findExistingDreamerTask, ROUTE_CHANNEL_MAP, CANDIDATE_KIND_TO_ROUTE, MVP_ENABLED_CHANNELS } from './internalization/intake-to-internalization-bridge.js';
import { isRetryWaitBackoffElapsed } from './internalization/internalization-task-guards.js';
import { shapeBridgeResult } from './bridge-result-shaper.js';
import { recordSourceRuleAssociationFact } from './store/candidate/sqlite-source-rule-association.js';
import { isPrincipleLedgerEligibleKind, validateRecommendationKind } from './store/candidate/recommendation-kind-resolver.js';
import { isRecord } from './pain-ingress-payload.js';
import {
  MAX_POST_PROCESSING_ATTEMPTS,
  seedRefusalFor,
  createDiagnosticianTaskId,
  type SeedRefusal,
  type DiagnosticianRunnerLike,
  type PainDetectedData,
  type NotInternalizableCandidate,
  type PainFurthestStage,
  type PainCandidateOutcome,
  type PainSignalBridgeResult,
  type PainSignalBridgeOptions,
} from './pain-signal-bridge-types.js';
import {
  inferProvenance,
  validatePersistedIngressFacts,
  readRecoveryState,
  buildClaimAssessmentForAdmission,
  buildDiagnosticJson,
  persistPendingPainSignal,
} from './pain-signal-ingress-helpers.js';
import {
  persistPainDiagnosis,
  resolveCandidateRunOutput,
  type CandidateRunResolution,
} from './pain-signal-admission-persistence.js';

// Verbatim re-exports preserve @principles/core public export surface (PRI-1359 P2-3).
export type {
  PainProvenance,
  DiagnosticianRunnerLike,
  PainEvidenceEntry,
  GovernanceHostKind,
  PainDetectedData,
  PainSignalBridgeStatus,
  NotInternalizableCandidate,
  PainFurthestStage,
  PainProgressReport,
  PainCandidateOutcome,
  ReuseEvaluationOutcomeSignal,
  PainSignalBridgeResult,
  PainSignalBridgeOptions,
} from './pain-signal-bridge-types.js';
export {
  MAX_EVIDENCE_ENTRIES,
  MAX_EVIDENCE_NOTE_CHARS,
  MAX_CORRECTION_EVIDENCE_TEXT_CHARS,
  boundCorrectionEvidenceText,
  createDiagnosticianTaskId,
} from './pain-signal-bridge-types.js';
export {
  inferProvenance,
  mcpOriginalProjectionFingerprint,
  persistPendingPainSignal,
} from './pain-signal-ingress-helpers.js';
export {
  persistPainDiagnosis,
  evaluateAndPersistAdmissionFromStore,
} from './pain-signal-admission-persistence.js';

export class PainSignalBridge {
  private readonly stateManager: RuntimeStateManager;
  private readonly runner: DiagnosticianRunnerLike;
  private readonly intakeService: CandidateIntakeService;
  private readonly ledgerAdapter: LedgerAdapter;
  private readonly owner: string;
  private readonly autoIntakeEnabled: boolean;
  private readonly diagnosisPersistenceEnabled: boolean;
  private readonly fullPipelinePromptSeeds: boolean;
  private readonly workspaceDir: string | undefined;
  private readonly eventEmitter?: PainSignalBridgeOptions['eventEmitter'];
  private readonly ownedResources: readonly { close: () => void | Promise<void> }[];
  /** Bridge-level operations in flight (see trackOperation / disposeWhenIdle). */
  private activeOperations = 0;
  // Each scoped factory caller owns its own idempotent release closure.
  private outstandingFactoryBorrows = 0;
  private disposeRequested = false;
  private disposed = false;
  private closePromise: Promise<void> | undefined;
  private retirementPromise: Promise<boolean> | undefined;
  private notifyIdle: (() => void) | undefined;
  private readonly capabilityDisabled: PainSignalBridgeOptions['capabilityDisabled'];
  private readonly isAutoPainSubmissionAuthorized: PainSignalBridgeOptions['isAutoPainSubmissionAuthorized'];
  private readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;

  constructor(opts: PainSignalBridgeOptions) {
    this.stateManager = opts.stateManager;
    this.runner = opts.runner;
    this.intakeService = opts.intakeService;
    this.ledgerAdapter = opts.ledgerAdapter;
    this.owner = opts.owner ?? 'pain-signal-bridge';
    this.autoIntakeEnabled = opts.autoIntakeEnabled ?? true;
    this.diagnosisPersistenceEnabled = opts.diagnosisPersistenceEnabled ?? false;
    this.fullPipelinePromptSeeds = opts.fullPipelinePromptSeeds ?? false;
    this.workspaceDir = opts.workspaceDir;
    // Telemetry is an observer (SPEC-PD-PIPELINE-SPINE-001 review round 2,
    // P1-2): a throwing sink must never abort post-processing. Uncontained,
    // the throw left a seeded task unconsumed and the rest of the batch
    // unprocessed. Normal emissions are unchanged; only the throw is
    // contained, at the single point where the emitter enters the bridge.
    this.eventEmitter = opts.eventEmitter === undefined
      ? undefined
      : {
          emitTelemetry: (event: Parameters<NonNullable<PainSignalBridgeOptions['eventEmitter']>['emitTelemetry']>[0]) => {
            try {
              opts.eventEmitter?.emitTelemetry(event);
            } catch {
              // the sink is broken; the core state writes stay authoritative
            }
          },
        };
    this.ownedResources = opts.ownedResources ?? [];
    this.capabilityDisabled = opts.capabilityDisabled;
    this.isAutoPainSubmissionAuthorized = opts.isAutoPainSubmissionAuthorized;
    this.sourceMaterialAuthorization = opts.sourceMaterialAuthorization;
  }

  /**
   * SPEC §9.6: automatic_hook provenance requires the Workspace's explicit
   * automatic_pain_submission authorization — checked lazily so Owner
   * revocation takes effect on the very next call. Fail-closed when no
   * probe is wired.
   */
  private autoPainUnauthorized(): boolean {
    return !(this.isAutoPainSubmissionAuthorized?.() ?? false);
  }

  /**
   * PRI-638 P1-A: the unified disabled outcome. `status: 'failed'` is kept
   * (existing RunnerResult vocabulary) but carries `capability_missing` +
   * `nextAction`, so no caller can mistake it for a provider/runtime fault.
   */
  private disabledResult(input: { painId: string; taskId: string }): PainSignalBridgeResult {
    return {
      status: 'failed',
      painId: input.painId,
      taskId: input.taskId,
      candidateIds: [],
      ledgerEntryIds: [],
      errorCategory: 'capability_missing',
      message: this.capabilityDisabled?.reason ?? 'Diagnostician capability is disabled by Owner configuration',
      nextAction: this.capabilityDisabled?.nextAction,
    };
  }

  /**
   * PRI-624: release every handle this bridge holds (state manager + the
   * factory-owned connection). Callers that keep the cached bridge (plugin
   * host process) may skip this; per-cycle workers MUST dispose to avoid
   * pinning the workspace SQLite files.
   */
  /**
   * SPEC-CODEX-PAIN-CLOSURE-001 CR-05 (SPEC §9.1): continue the post-processing
   * of a SUCCEEDED diagnosis whose candidates never finished admission /
   * intake / seeding (crash between router `markTaskSucceeded` and this
   * bridge's post-processing, intake/seed exceptions, consumed-but-unseeded
   * orphans, pre-CR-03 rows with no persisted disposition).
   *
   * Hard guarantees:
   *   - NEVER re-runs the diagnosis LLM (materials come from the persisted
   *     run output + diagnosticJson);
   *   - idempotent (Ledger writes dedup via existsForCandidate, seeds dedup
   *     via findExistingDreamerTask, admission appends dedup by material
   *     fingerprint);
   *   - bounded (candidates whose processing state is terminal — complete /
   *     awaiting_owner / exhausted — are skipped and reported, not rescanned);
   *   - read/CLI paths never call this; only the worker continuation does.
   */
  private async resumeSucceededDiagnosisPostProcessingInner(input: { taskId: string }): Promise<{
    status: 'resumed' | 'not_applicable' | 'blocked';
    reason?: string;
    nextAction?: string;
    result?: PainSignalBridgeResult;
    processedCandidateIds?: string[];
    skipped?: { candidateId: string; reason: string }[];
    remainingCount?: number;
  }> {
    const task = await this.stateManager.getTask(input.taskId);
    if (task === null) return { status: 'not_applicable', reason: 'task_missing' };
    if (task.status !== 'succeeded') return { status: 'not_applicable', reason: `task_not_succeeded:${task.status}` };

    if (missingBehaviorProof(task, this.stateManager.workspaceDir ?? this.workspaceDir)) {
      return { status: 'blocked', reason: 'target_identity_unverified' };
    }
    const candidates = await this.stateManager.getCandidatesByTaskId(input.taskId);
    if (candidates.length === 0) return { status: 'not_applicable', reason: 'no_candidates' };

    // Reconstruct the persisted diagnosis materials (output + ingress facts +
    // correction evidence) — exactly what a fresh post-processing round sees.
    const reentry = validatePersistedIngressFacts(task.diagnosticJson);
    // SPEC §9.6: post-processing resume is an automatic_hook recovery path —
    // honor the same Workspace authorization; a blocked resume keeps the
    // backlog scannable for the next cycle instead of consuming budget.
    if (reentry.errorCode === null && reentry.provenance === 'automatic_hook'
        && this.autoPainUnauthorized()) {
      return { status: 'blocked', reason: 'auto_pain_unauthorized', nextAction: 'enable features.automatic_pain_submission in this workspace .pd/config.yaml to resume automatic_hook post-processing' };
    }
    if (reentry.errorCode !== null) {
      // SPEC §9.2 (review round-3 P1):确定无效材料不得每周期反复占预算。每个
      // 候选持久化一条 needs_evidence 处置（材料不可解析）+ exhausted 终态，
      // backlog 不再返回；原因与恢复入口（修复诊断）可查、可恢复。
      const blockedAt = new Date().toISOString();
      for (const candidate of candidates) {
        try {
          await this.withCandidateCoordination(candidate.candidateId, async () => {
            if (await this.automaticProcessingProtected(candidate.candidateId, { protectAllOwnerParks: true })) return;
            const appended = await this.stateManager.appendAdmissionEvaluation(candidate.candidateId, {
              evaluationId: `ae_blocked_${fingerprintMaterial([candidate.candidateId, reentry.errorCode]).slice(0, 16)}`,
              decision: 'needs_evidence',
              reason: `diagnostic_material_unusable:${reentry.errorCode}`,
              nextAction: 'repair or re-run the diagnosis via the supported CLI command; the candidate resumes automatically afterwards',
              evaluatedAt: blockedAt,
              policyVersion: ADMISSION_POLICY_VERSION,
              provenance: 'automatic_hook',
              inputEvidenceCount: 0,
              ownerStatementPresent: false,
              recommendationKind: candidate.rawRecommendationKind,
              confidence: null,
              materialFingerprint: fingerprintMaterial(['unusable', reentry.errorCode]),
              materialSummary: { inputEvidenceCount: 0, outputEvidenceCount: 0, ownerStatementPresent: false },
            });
            if (appended.status === 'refused') return;
            await this.stateManager.updateAdmissionProcessing(candidate.candidateId, {
              state: 'exhausted',
              attempts: MAX_POST_PROCESSING_ATTEMPTS,
              blockedReason: `diagnostic_material_unusable:${reentry.errorCode}`,
            });
          });
        } catch {
          // persistence of the terminal state itself failed → stay scannable
          // (rc-9: the next cycle retries this bookkeeping)
        }
      }
      return { status: 'blocked', reason: reentry.errorCode, nextAction: 'the persisted diagnosis payload is unusable; repair or re-run the diagnosis via the supported CLI command (candidates recorded terminal manual_action_required states)' };
    }
    const runs = await this.stateManager.getRunsByTask(input.taskId);
    let output: DiagnosticianOutputV2 | undefined;
    const parseV2 = (payload: string | undefined | null): DiagnosticianOutputV2 | undefined => {
      if (typeof payload !== 'string' || payload.length === 0) return undefined;
      try {
        const parsedOutput: unknown = JSON.parse(payload);
        return Value.Check(DiagnosticianOutputV2Schema, parsedOutput) ? parsedOutput : undefined;
      } catch {
        return undefined;
      }
    };
    // SPEC §9.1 (review P1): the split pipeline commits candidates from the
    // diag_router SUBTASK — the router's latest run output is the authoritative
    // diagnostician output for continuation. The parent task's own run output
    // is only a fallback for legacy flat pipelines (never a cache bypass: both
    // sources are validated DiagnosticianOutputV2 persisted by the real run;
    // a retired V1 payload fails the check and is never silently accepted).
    const routerRuns = await this.stateManager.getRunsByTask(`diag_router-${input.taskId}`);
    for (let i = routerRuns.length - 1; i >= 0 && output === undefined; i -= 1) {
      output = parseV2(routerRuns[i]?.outputPayload);
    }
    if (output === undefined) {
      const latestRun = runs.at(-1);
      output = parseV2(latestRun?.outputPayload);
    }

    // Skip candidates whose processing domain says the work is finished or
    // blocked-with-budget-spent; they stay visible in `skipped`.
    const skipped: { candidateId: string; reason: string }[] = [];
    const eligible: typeof candidates = [];
    const finishedCreates: string[] = [];
    for (const candidate of candidates) {
      const admission = await this.stateManager.getAdmissionDocument(candidate.candidateId);
      if (!admission.ok) {
        skipped.push({ candidateId: candidate.candidateId, reason: `admission_document_unreadable:${admission.reason}` });
        continue;
      }
      const processingState = admission.document?.processing?.state;
      if (processingState === 'complete' || processingState === 'awaiting_owner' || processingState === 'waiting_for_evidence' || processingState === 'exhausted') {
        // A raw-kind repair is not itself Owner authorization to resume. Only
        // the explicit audited recovery transition may move this row from
        // awaiting_owner to the existing in_progress worker backlog;
        // waiting_for_evidence is released only by evidence-change reconcile.
        skipped.push({ candidateId: candidate.candidateId, reason: `processing_${processingState}` });
        continue;
      }
      if (isAdmissionProcessingRetryDeferred(admission.document?.processing)) {
        skipped.push({ candidateId: candidate.candidateId, reason: 'processing_retry_wait' });
        continue;
      }
      const decisionId = admission.document?.processing?.ownerCreateTailDecisionId;
      if (decisionId !== undefined) {
        try {
          const finished = await finishOwnerCreateTail({ stateManager: this.stateManager, ledgerAdapter: this.ledgerAdapter,
            candidateId: candidate.candidateId, decisionId, sourceMaterialAuthorization: this.sourceMaterialAuthorization,
            pipelineMode: this.fullPipelinePromptSeeds ? 'full_chain' : undefined });
          if (finished) finishedCreates.push(candidate.candidateId);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          await this.recordPostProcessingFailure(candidate.candidateId, reason);
          skipped.push({ candidateId: candidate.candidateId, reason });
        }
        continue; // Never re-admit or re-run the Owner verdict.
      }
      eligible.push(candidate);
    }
    if (eligible.length === 0) {
      if (finishedCreates.length) return { status: 'resumed', processedCandidateIds: finishedCreates, skipped, remainingCount: 0 };
      return { status: 'not_applicable', reason: 'no_eligible_candidates', skipped, remainingCount: 0 };
    }

    const result = await this.onDiagnosisComplete({
      taskId: input.taskId,
      diagnosticianOutput: output,
      painId: typeof task.inputRef === 'string' && task.inputRef.length > 0 ? task.inputRef : `diagnosis-source:${input.taskId}`,
      provenance: reentry.provenance,
      inputEvidenceCount: reentry.evidenceCount,
      candidateIds: eligible.map((candidate) => candidate.candidateId),
      ...(reentry.correctionEvidence !== undefined ? { correctionEvidence: reentry.correctionEvidence } : {}),
    });
    return {
      status: 'resumed',
      result,
      processedCandidateIds: [...finishedCreates, ...result.candidateIds],
      skipped,
      remainingCount: 0,
    };
  }

  async dispose(): Promise<void> {
    // Direct owners use dispose; the factory retires shared bridges via
    // disposeWhenIdle. Concurrent close callers share the actual close.
    this.closePromise ??= (async () => {
      this.disposed = true;
      for (const resource of this.ownedResources) {
        try { await resource.close(); } catch { /* best-effort cleanup */ }
      }
      await this.stateManager.close();
    })();
    return this.closePromise;
  }

  /** Acquire a distinct factory borrow; only its owner can release it. */
  retainFactoryBorrow(): () => Promise<void> {
    if (this.disposed || this.disposeRequested) throw new Error('Cannot borrow a retired PainSignalBridge');
    this.outstandingFactoryBorrows += 1;
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      this.outstandingFactoryBorrows -= 1;
      await this.notifyRetirementIfIdle();
    };
  }

  private async notifyRetirementIfIdle(): Promise<void> {
    if (this.activeOperations === 0 && this.outstandingFactoryBorrows === 0 && this.disposeRequested) {
      const notify = this.notifyIdle;
      this.notifyIdle = undefined;
      notify?.();
      await this.retirementPromise?.catch(() => undefined);
    }
  }

  private async trackOperation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new Error('PainSignalBridge has been disposed');
    this.activeOperations += 1;
    try {
      return await operation();
    } finally {
      this.activeOperations -= 1;
      await this.notifyRetirementIfIdle();
    }
  }

  /** Retire once; resolve only after every borrower and operation has drained. */
  async disposeWhenIdle(): Promise<boolean> {
    if (this.retirementPromise === undefined) {
      this.disposeRequested = true;
      this.retirementPromise = (async () => {
        if (this.activeOperations > 0 || this.outstandingFactoryBorrows > 0) {
          await new Promise<void>((resolve) => { this.notifyIdle = resolve; });
        }
        await this.dispose();
        return true;
      })();
    }
    return this.retirementPromise;
  }

  async resumeSucceededDiagnosisPostProcessing(input: { taskId: string }): ReturnType<PainSignalBridge['resumeSucceededDiagnosisPostProcessingInner']> {
    return this.trackOperation(() => this.resumeSucceededDiagnosisPostProcessingInner(input));
  }

  async onPainDetected(data: PainDetectedData): Promise<PainSignalBridgeResult> {
    return this.trackOperation(() => this.onPainDetectedInner(data));
  }

  async executePendingDiagnosis(input: {
    taskId: string;
    provenance?: PainProvenance;
  }): Promise<PainSignalBridgeResult> {
    return this.trackOperation(() => this.executePendingDiagnosisInner(input));
  }

  private emitAdmissionEvent(
    candidateId: string,
    admission: { decision: AdmissionDecision; reason: string; nextAction: string },
  ): void {
    if (!this.eventEmitter) return;
    this.eventEmitter.emitTelemetry({
      eventType: 'candidate_admission_decision',
      traceId: candidateId,
      timestamp: new Date().toISOString(),
      payload: { decision: admission.decision, reason: admission.reason, nextAction: admission.nextAction },
    });
  }

  /**
   * Submit a pain signal without running diagnosis.
   * Creates the task as 'pending' for later execution by orchestrator wakeOnce/recovery-sweep.
   * Returns the taskId for progress tracking.
   * PRI-369: async pain-record CLI — fire-and-forget submission.
   */
  async submitPainSignal(data: PainDetectedData): Promise<{ taskId: string }> {
    return this.trackOperation(() => persistPendingPainSignal(this.stateManager, data, this.workspaceDir));
  }

  private async onPainDetectedInner(data: PainDetectedData): Promise<PainSignalBridgeResult> {
    const { painId } = data;
    const acceptedAt = data.triggerBoundaryAt ?? new Date().toISOString();
    const taskId = data.taskId ?? createDiagnosticianTaskId(painId);
    const provenance = data.provenance ?? inferProvenance(data);

    // SPEC §9.6: entry-level authorization for B-class automatic Pain —
    // before ANY task I/O. This precedes the capabilityDisabled ensure (a
    // disabled bridge must not create tasks for unauthorized signals), the
    // empty-evidence short-circuit (authorization is not delegated to
    // `evidence=[]`), and every existing-task path (an unauthorized signal
    // must never reset, re-lease or re-trigger a task that already exists).
    if (provenance === 'automatic_hook' && this.autoPainUnauthorized()) {
      return {
        status: 'skipped',
        painId,
        taskId,
        candidateIds: [],
        ledgerEntryIds: [],
        message: 'auto_pain_unauthorized',
      };
    }

    // PRI-638 P1-A: while the Owner has disabled the Diagnostician, this call
    // only ENSURES a durable diagnosis task exists for new Pain. It must NOT
    // reuse the re-trigger semantics below — an existing retry_wait / failed /
    // needs_human_review task keeps its status, attemptCount, lastError and
    // lease untouched (durable history preserved, retry budget preserved), and
    // the disabled runner is never invoked (provider calls stay 0).
    if (this.capabilityDisabled !== undefined) {
      const existing = await this.stateManager.getTask(taskId);
      if (existing === null) {
        await this.submitPainSignal({ ...data, triggerBoundaryAt: acceptedAt });
      } else if (existing.status === 'succeeded') {
        return this.buildExistingResult({ painId, taskId });
      }
      return this.disabledResult({ painId, taskId });
    }

    // Check for existing task FIRST — idempotency takes priority over short-circuit
    const existingTask = await this.stateManager.getTask(taskId);

    // PRI-345: short-circuit before any I/O when input evidence is empty
    // and source is not owner-initiated (manual/pain/skill:pain).
    // Zero side effects: no task creation, no runner call, no ledger writes.
    // IMPORTANT: Only short-circuit when there is NO existing task — idempotency must work.
    if (!existingTask && !isOwnerStatementEvidence(data.correctionEvidence)
        && shouldShortCircuitEmptyEvidence(data.evidence?.length ?? 0, data.source)) {
      return {
        status: 'skipped',
        painId,
        taskId,
        candidateIds: [],
        ledgerEntryIds: [],
        message: 'short_circuited: input evidence empty; re-trigger after evidence collected',
      };
    }

    if (existingTask) {
      const { status, leaseExpiresAt } = existingTask;
      const LEASE_TTL_MS = 300_000;
      const leaseExpired = leaseExpiresAt && (Date.now() - new Date(leaseExpiresAt).getTime()) > LEASE_TTL_MS;
      if (status === 'succeeded') {
        return this.buildExistingResult({ painId, taskId });
      }
      if (status === 'leased' && !leaseExpired) {
        return {
          status: 'skipped',
          painId,
          taskId,
          candidateIds: [],
          ledgerEntryIds: [],
          message: 'Task is already leased',
        };
      }
      if (status === 'needs_human_review') {
        return {
          status: 'skipped',
          painId,
          taskId,
          candidateIds: [],
          ledgerEntryIds: [],
          message: 'Task requires human review',
        };
      }
      if (status === 'leased' && leaseExpired) {
        // fall through
      } else {
        await this.stateManager.updateTask(taskId, {
          status: 'pending',
          attemptCount: 0,
          lastError: null,
          resultRef: null,
        }, { transitionAuthority: 'pain_retrigger' });
      }
    } else {
      const diagnosticJson = buildDiagnosticJson(
        { ...data, triggerBoundaryAt: acceptedAt },
        this.workspaceDir,
      );
      await this.stateManager.createTask({
        taskId,
        taskKind: 'diagnostician',
        inputRef: painId,
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson,
      });
    }

    const result = await this.runner.run(taskId);

    if (result.status !== 'succeeded') {
      // PRI-638: the task is deliberately left in its prior state (pending /
      // retry_wait) with its attemptCount untouched. A capability-disabled run
      // is not a failed attempt, so it must never consume LLM retry budget.
      return {
        status: result.status === 'retried' ? 'retried' : 'failed',
        painId,
        taskId,
        runnerStatus: result.status,
        candidateIds: [],
        ledgerEntryIds: [],
        errorCategory: result.errorCategory,
        message: result.failureReason,
        ...(result.nextAction !== undefined ? { nextAction: result.nextAction } : {}),
      };
    }

    return this.onDiagnosisComplete({
      taskId,
      diagnosticianOutput: result.output,
      painId,
      provenance,
      inputEvidenceCount: data.evidence?.length ?? 0,
      ...(data.correctionEvidence !== undefined ? { correctionEvidence: data.correctionEvidence } : {}),
    });
  }

  /**
   * PRI-624 (Codex Closure Slice C): execute one already-submitted
   * Diagnostician task — the async counterpart of `submitPainSignal`. A
   * worker (Companion) or CLI uses this to advance a task that Slice B
   * admission enqueued without running an LLM in the hook.
   *
   * Unlike `onPainDetected` this NEVER resets task state: a worker retry
   * loop must preserve the retry budget (attemptCount/maxAttempts) exactly
   * like the peer-runner consumers do. The lease is acquired inside
   * `runner.run` via the existing Runtime lease manager.
   *
   * Eligibility: 'pending', or 'retry_wait' whose backoff deadline
   * (lease_expires_at) has elapsed (isRetryWaitBackoffElapsed — the same
   * guard wakeOnce applies). 'leased' is skipped — the existing lease wins;
   * expired leases are the recovery sweep's job, not ours. 'succeeded'
   * returns the existing result (idempotent). 'failed' /
   * 'needs_human_review' are skipped: terminal states need explicit
   * Owner/manual action, never silent worker retries.
   */
  private async executePendingDiagnosisInner(input: {
    taskId: string;
    /**
     * @deprecated PRI-642 SPEC §9: re-entry reads the provenance from the
     * persisted task payload; a caller-supplied value no longer overrides
     * it (no host-binding defaults, single authority).
     */
    provenance?: PainProvenance;
  }): Promise<PainSignalBridgeResult> {
    const { taskId } = input;
    // PRI-638 P1-A: on a capability-disabled bridge execution is paused, never
    // failed. The task keeps its exact durable state (including retry budget);
    // no runner invocation, so provider calls stay 0. Callers should normally
    // gate on the canonical capability before reaching here (Codex worker
    // does), this is the defensive seam.
    if (this.capabilityDisabled !== undefined) {
      const task = await this.stateManager.getTask(taskId);
      if (task === null) {
        return { status: 'failed', painId: '', taskId, candidateIds: [], ledgerEntryIds: [], errorCategory: 'input_invalid', message: 'task_not_found' };
      }
      const painId = typeof task.inputRef === 'string' && task.inputRef.length > 0 ? task.inputRef : taskId;
      if (task.status === 'succeeded') {
        return this.buildExistingResult({ painId, taskId });
      }
      return this.disabledResult({ painId, taskId });
    }
    const task = await this.stateManager.getTask(taskId);
    if (task === null) {
      return { status: 'failed', painId: '', taskId, candidateIds: [], ledgerEntryIds: [], errorCategory: 'input_invalid', message: 'task_not_found' };
    }
    const painId = typeof task.inputRef === 'string' && task.inputRef.length > 0 ? task.inputRef : taskId;
    if (task.status === 'succeeded') {
      return this.buildExistingResult({ painId, taskId });
    }
    if (task.status === 'leased') {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'task_already_leased' };
    }
    if (task.status === 'failed' || task.status === 'needs_human_review') {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: `task_${task.status}` };
    }
    if (!isRetryWaitBackoffElapsed(task.status, task.leaseExpiresAt)) {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'retry_wait_pending' };
    }

    // PRI-1274 (B1 / P1-3): a task explicitly waiting for its target turn's
    // text is not admissible yet — neither the worker's picker (SQL gate) nor
    // a manual run may diagnose it on OTHER turns' text. The worker
    // reconcile flips the disposition once the authorized target evidence
    // exists; until then this is a skip, never a failure.
    const recoveryState = readRecoveryState(task.diagnosticJson);
    if (recoveryState === 'waiting_for_target_evidence') {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'target_evidence_pending' };
    }
    // Consent-blocked tasks are not worker-reconciled: only a newly authorized
    // target turn may replace the denied source material.
    if (recoveryState === 'blocked_by_source_material_consent') {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'target_evidence_blocked_by_consent' };
    }

    if (recoveryState === 'waiting_for_receipt' || missingBehaviorProof(task, this.stateManager.workspaceDir ?? this.workspaceDir)) {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'target_identity_unverified' };
    }

    // PRI-642 SPEC §9: re-entry validates the persisted rev-2 facts BEFORE
    // any LLM run — the payload is the authority for provenance/correlation
    // (never a host_context_bound default), and a nested/top-level
    // contradiction is rejected instead of silently resolved.
    const reentry = validatePersistedIngressFacts(task.diagnosticJson);
    if (reentry.errorCode !== null) {
      // Deterministic-invalid persisted facts can NEVER succeed on retry —
      // the payload does not change between cycles. Leaving the task pending
      // makes every worker cycle fail invisibly forever (incident 2026-12-07:
      // ingress_payload_mismatch spun 50+ cycles with empty last_error, zero
      // attempt increments, zero observability). The honest state is the
      // terminal, scannable, recoverable one: needs_human_review with the
      // failure recorded durably. A CAS failure (concurrent state change)
      // must never throw out of the execution path — the skip/failed result
      // is unchanged either way.
      try {
        const failureRecord = {
          code: reentry.errorCode,
          recordedAt: new Date().toISOString(),
          nextAction: 'Repair the persisted payload facts (or re-run evidence recovery); an explicit recovery authority reopens the family.',
        };
        let detailJson: string | null = task.diagnosticJson ?? null;
        if (typeof task.diagnosticJson === 'string' && task.diagnosticJson.length > 0) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(task.diagnosticJson);
          } catch {
            // Unparseable JSON must still transition to needs_human_review rather
            // than throwing into the outer catch and leaving the task spinning.
            parsed = undefined;
            detailJson = JSON.stringify({
              rawInvalidDiagnosticJson: task.diagnosticJson.slice(0, 500),
              validationFailure: failureRecord,
            });
          }
          if (isRecord(parsed)) {
            detailJson = JSON.stringify({
              ...parsed,
              validationFailure: failureRecord,
            });
          }
        } else {
          detailJson = JSON.stringify({ validationFailure: failureRecord });
        }
        await this.stateManager.updateTaskIfDiagnosticJsonUnchanged(taskId, task.diagnosticJson ?? null, {
          status: 'needs_human_review',
          lastError: 'input_invalid',
          diagnosticJson: detailJson ?? null,
        }, {
          expectedStatus: task.status,
          expectedAttemptCount: task.attemptCount,
          expectedLeaseOwner: null,
          expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
          expectedLeaseGeneration: task.leaseGeneration ?? 0,
          transitionAuthority: 'owner_attention_park',
        });
      } catch {
        // The visibility write is best-effort; the deterministic refusal below
        // is unchanged either way and the next cycle can retry the transition.
      }
      return {
        status: 'failed',
        painId,
        taskId,
        candidateIds: [],
        ledgerEntryIds: [],
        errorCategory: 'input_invalid',
        message: reentry.errorCode,
        nextAction: 'Persisted ingress facts are deterministic-invalid; the task was moved to needs_human_review. Repair the payload (or re-run evidence recovery) and reopen the family.',
      };
    }

    // SPEC §9.6: recovery/retry is an execution path too — a persisted
    // automatic_hook task must not run while the Workspace authorization
    // is off (flag revocation stops queued work immediately). The task
    // keeps its durable state untouched.
    if (reentry.provenance === 'automatic_hook' && this.autoPainUnauthorized()) {
      return {
        status: 'skipped',
        painId,
        taskId,
        candidateIds: [],
        ledgerEntryIds: [],
        message: 'auto_pain_unauthorized',
      };
    }

    const result = await this.runner.run(taskId);
    if (result.status !== 'succeeded') {
      // PRI-638: the task is deliberately left in its prior state (pending /
      // retry_wait) with its attemptCount untouched. A capability-disabled run
      // is not a failed attempt, so it must never consume LLM retry budget.
      return {
        status: result.status === 'retried' ? 'retried' : 'failed',
        painId,
        taskId,
        runnerStatus: result.status,
        candidateIds: [],
        ledgerEntryIds: [],
        errorCategory: result.errorCategory,
        message: result.failureReason,
        ...(result.nextAction !== undefined ? { nextAction: result.nextAction } : {}),
      };
    }
    return this.onDiagnosisComplete({
      taskId,
      diagnosticianOutput: result.output,
      painId,
      provenance: reentry.provenance,
      inputEvidenceCount: reentry.evidenceCount,
      ...(reentry.correctionEvidence !== undefined ? { correctionEvidence: reentry.correctionEvidence } : {}),
    });
  }

  /** Fire-and-forget processing-domain update that must never break the loop (sync-safe). */
  /**
   * Serialize admission writes with Owner decisions and candidate internalize.
   * Production LedgerAdapter supplies the cross-process candidate lock;
   * narrow test doubles may omit it and exercise the same state-store path.
   */
  private async withCandidateCoordination<T>(candidateId: string, operation: () => Promise<T>): Promise<T> {
    if (typeof this.ledgerAdapter.withCandidateCoordination === 'function') {
      return this.ledgerAdapter.withCandidateCoordination(candidateId, operation);
    }
    return operation();
  }

  /** Check durable governance inside the same lock as any automatic write. */
  private async automaticProcessingProtected(
    candidateId: string,
    options: { protectAllOwnerParks?: boolean; finishingOwnSeedFailure?: boolean } = {},
  ): Promise<boolean> {
    if (typeof this.stateManager.getAdmissionDocument !== 'function') {
      // Only narrow legacy test doubles lack the production read seam.
      return typeof this.ledgerAdapter.withCandidateCoordination === 'function';
    }
    const read = await this.stateManager.getAdmissionDocument(candidateId);
    if (!read.ok) return true;
    const processing = read.document?.processing;
    const blocker = processing?.blockedReason ?? '';
    return processing?.ownerCreateTailDecisionId !== undefined || pendingOwnerDecision(read.document ?? null) !== null
      || processing?.state === 'complete'
      || processing?.state === 'exhausted'
      || processing?.state === 'waiting_for_evidence'
      || (options.finishingOwnSeedFailure !== true && isAdmissionProcessingRetryDeferred(processing))
      || (processing?.state === 'awaiting_owner' && (
        options.protectAllOwnerParks === true || blocker === 'reuse_pending_owner'
        || blocker.startsWith('candidate_kind_invalid') || blocker.startsWith('candidate_identity_')
      ));
  }

  private async safeUpdateAdmissionProcessing(
    candidateId: string,
    processing: AdmissionProcessingRecord,
    recovery?: { evaluated?: { reopenedForFingerprint?: string } },
  ): Promise<void> {
    try {
      await this.withCandidateCoordination(candidateId, async () => {
        if (await this.automaticProcessingProtected(candidateId)) return;
        let nextProcessing = processing;
        if (recovery !== undefined) {
          const doc = await this.stateManager.getAdmissionDocument(candidateId);
          if (!doc.ok) return;
          const current = doc.document?.processing;
          // A new recovery round supersedes any stale verdict from the old
          // round, even if its source snapshot was internally consistent.
          if (recovery.evaluated !== undefined
            && current?.reopenedForFingerprint !== recovery.evaluated.reopenedForFingerprint) return;
          nextProcessing = {
            ...processing,
            ...(processing.lastObservedEvidenceFingerprint === undefined && current?.lastObservedEvidenceFingerprint !== undefined
              ? { lastObservedEvidenceFingerprint: current.lastObservedEvidenceFingerprint } : {}),
            ...(current?.reopenedForFingerprint !== undefined
              ? { reopenedForFingerprint: current.reopenedForFingerprint } : {}),
          };
        }
        await this.stateManager.updateAdmissionProcessing(candidateId, nextProcessing);
      });
    } catch {
      // Failed coordination or persistence never falls back to an unlocked write.
    }
  }

  private async consumeCandidateIfUnblocked(candidateId: string, finishingOwnSeedFailure = false): Promise<void> {
    await this.withCandidateCoordination(candidateId, async () => {
      if (await this.automaticProcessingProtected(candidateId, { finishingOwnSeedFailure })) return;
      await this.stateManager.updateCandidateStatus(candidateId, { status: 'consumed' });
    });
  }

  /**
   * SPEC-CODEX-PAIN-CLOSURE-001 CR-05 (§9.2): bounded post-processing
   * failure bookkeeping in the independent processing domain. Default budget
   * is 3 automatic continuation attempts; exhaustion is a saved, readable
   * terminal state (manual_action_required), never a silent loop. The
   * diagnosis task's own attemptCount is never consumed by this.
   */
  private async recordPostProcessingFailure(candidateId: string, rawReason: string): Promise<void> {
    try {
      await this.withCandidateCoordination(candidateId, () => this.recordPostProcessingFailureUnderLock(candidateId, rawReason));
    } catch {
      // A competing Owner operation or failed lock must not cause an unlocked write.
    }
  }

  /** Caller already owns the candidate coordination lock. Never re-enter it. */
  private async recordPostProcessingFailureUnderLock(candidateId: string, rawReason: string): Promise<void> {
    try {
      const read = await this.stateManager.getAdmissionDocument(candidateId);
      if (!read.ok) return;
      const current = read.document?.processing;
      if (current?.state === 'awaiting_owner' || current?.state === 'waiting_for_evidence' || current?.state === 'complete' || current?.state === 'exhausted'
        || isAdmissionProcessingRetryDeferred(current)
        || pendingOwnerDecision(read.document ?? null) !== null) return;
      const attempts = (current?.attempts ?? 0) + 1;
      const nowIso = new Date().toISOString();
      const reason = rawReason.slice(0, 300);
      const processing: AdmissionProcessingRecord = attempts >= MAX_POST_PROCESSING_ATTEMPTS
        ? {
          state: 'exhausted',
          attempts,
          lastAttemptAt: nowIso,
          lastFailure: { reason, nextAction: current?.ownerCreateTailDecisionId
            ? 'Correct the reported cause, then repeat the same pd candidate review --decide create command as the original Owner; the approved decision will not be repeated.'
            : 'manual_action_required: post-processing retry budget exhausted; inspect state.db principle_candidates and telemetry, then use the supported recovery command', at: nowIso },
          blockedReason: `post_processing_attempts_exhausted:${rawReason.slice(0, 120)}`,
        }
        : {
          state: 'in_progress',
          attempts,
          lastAttemptAt: nowIso,
          lastFailure: { reason, nextAction: 'the workspace worker continuation retries this candidate automatically', at: nowIso },
          nextRetryAt: new Date(Date.now() + Math.min(60_000 * 2 ** attempts, 15 * 60_000)).toISOString(),
        };
      await this.stateManager.updateAdmissionProcessing(candidateId, { ...processing, ...(current?.ownerCreateTailDecisionId ? { ownerCreateTailDecisionId: current.ownerCreateTailDecisionId } : {}) });
    } catch {
      // telemetry for the failure itself was already emitted by the caller;
      // this bookkeeping must never mask the original processing result.
    }
  }

  /**
   * PRI-372 (T-G): Post-diagnosis processing extracted from onPainDetected().
   * Handles admission → intake → seedDreamer after a successful diagnosis.
   * Reached only via onPainDetected / re-run above — DiagRouterRunner does
   * NOT call it (INF-9, PRI-857): the router only commits stage output.
   */
  async onDiagnosisComplete(opts: {
    taskId: string;
    diagnosticianOutput: DiagnosticianOutputV2 | undefined;
    painId: string;
    provenance: PainProvenance;
    inputEvidenceCount?: number;
    /** Restrict worker continuation to the candidate ids proven eligible by its durable backlog scan. */
    candidateIds?: readonly string[];
    /** SPEC-CODEX-PAIN-CLOSURE-001 CR-02: the pain's correction evidence, when one was submitted. */
    correctionEvidence?: PainCorrectionEvidence;
  }): Promise<PainSignalBridgeResult> {
    return this.trackOperation(() => this.onDiagnosisCompleteInner(opts));
  }

  private async onDiagnosisCompleteInner(opts: Parameters<PainSignalBridge['onDiagnosisComplete']>[0]): Promise<PainSignalBridgeResult> {
    const { taskId, diagnosticianOutput, painId, provenance } = opts;
    const targetTask = await this.stateManager.getTask(taskId);
    let admissionTask = targetTask;
    if (admissionTask && (admissionTask.taskKind === 'diag_router' || admissionTask.taskKind === 'diag_distiller' || admissionTask.taskKind === 'diag_rootcause') && admissionTask.inputRef) {
      admissionTask = await this.stateManager.getTask(admissionTask.inputRef) ?? admissionTask;
    }
    const target = targetTask && resolvePersistedBehaviorTarget(targetTask, this.stateManager.workspaceDir ?? this.workspaceDir);
    if (target?.status === 'unverified' && !target.independentOwner) {
      return { status: 'skipped', taskId, painId, candidateIds: [], ledgerEntryIds: [], message: 'target_identity_unverified' };
    }
    const independent = target?.status === 'unverified';
    const inputEvidenceCount = independent ? 0 : opts.inputEvidenceCount ?? 0;
    const correctionEvidence = independent && !isOwnerManualCorrectionEvidence(opts.correctionEvidence) ? undefined : opts.correctionEvidence;
    const ownerStatementPresent = isOwnerStatementEvidence(correctionEvidence);
    const statementFingerprint = ownerStatementPresent && correctionEvidence ? fingerprintStatement(correctionEvidence.text) : undefined;
    const allCandidates: CandidateRecord[] = await this.stateManager.getCandidatesByTaskId(taskId);
    // The post-processing worker has already classified every row in the
    // batch. Re-read the task's candidates but only admit the exact eligible
    // ids; otherwise one authorized in_progress candidate could accidentally
    // pull an awaiting_owner sibling through this batch-wide entry point.
    const candidateFilter = opts.candidateIds === undefined ? null : new Set(opts.candidateIds);
    const candidates: CandidateRecord[] = candidateFilter === null
      ? allCandidates
      : allCandidates.filter((candidate) => candidateFilter.has(candidate.candidateId));
    const ledgerEntryIds: string[] = [];

    if (this.diagnosisPersistenceEnabled && diagnosticianOutput) {
      await persistPainDiagnosis(
        { stateManager: this.stateManager, eventEmitter: this.eventEmitter },
        {
          painId,
          taskId,
          diagnosticianOutput,
          artifactId: candidates[0]?.artifactId ?? null,
        },
      );
    }

    // Fresh completion and worker resume share the same per-candidate round
    // resolver as CLI writes. Never apply the in-memory/latest task output to
    // candidates minted by other runs of that task.
    const candidateRounds = new Map<string, Extract<CandidateRunResolution, { ok: true }>>();
    const assessmentsByCandidate = new Map<string, ClaimAwareEvidenceAssessment>();
    const admissionResults: CandidateAdmissionResult[] = [];
    const evaluatedWaitFingerprints = new Map<string, { fingerprint: string; reopenedForFingerprint?: string; observedSourceDigests?: string[] }>();
    // PRI-1319: the parent task's own lineage ids — evidence citing them is
    // self-reference (lineage metadata), never behavior evidence.
    let parentRunIds: string[];
    try {
      parentRunIds = (await this.stateManager.getRunsByTask(taskId)).map((run: { runId: string }) => run.runId);
    } catch {
      parentRunIds = [];
    }
    for (const candidate of candidates) {
      const resolved = await resolveCandidateRunOutput(this.stateManager, candidate);
      if (!resolved.ok) {
        admissionResults.push({
          candidateId: candidate.candidateId,
          recommendationKind: candidate.recommendationKind,
          admission: {
            decision: 'needs_evidence',
            reason: resolved.reason,
            nextAction: 're-run the diagnosis that produced this candidate or send it for manual review',
            evidenceStatus: provenance,
          },
        });
        continue;
      }
      candidateRounds.set(candidate.candidateId, resolved);
      const docAtEvaluation = await this.stateManager.getAdmissionDocument(candidate.candidateId);
      const reopenedAtEvaluation = docAtEvaluation.ok ? docAtEvaluation.document?.processing?.reopenedForFingerprint : undefined;
      const evidenceAssessment = buildClaimAssessmentForAdmission({
        diagnosticJson: independent ? undefined : admissionTask?.diagnosticJson,
        outputEvidence: Array.isArray(resolved.output.evidence) ? resolved.output.evidence : [],
        correctionEvidence,
        provenance,
        selfRefs: [taskId, ...parentRunIds, candidate.taskId, resolved.sourceRunId],
      });
      assessmentsByCandidate.set(candidate.candidateId, evidenceAssessment);
      const [admission] = evaluateCandidateAdmissions([candidate], resolved.output, {
        provenance,
        inputEvidenceCount,
        ...(ownerStatementPresent ? { ownerStatementPresent } : {}),
        evidenceAssessment,
      });
      if (admission !== undefined) {
        admissionResults.push(admission);
        // Capture the same source snapshot used above for claim assessment.
        // Reading the task again after persisting the verdict can swallow
        // evidence arriving between evaluation and the waiting-state write.
        const lowConfidence = admission.admission.reason.startsWith('confidence_below_threshold');
        const mechanicalEvidenceWait = admission.admission.decision === 'needs_evidence'
          && (
            lowConfidence || admission.admission.reason.startsWith('claim_evidence_insufficient')
            || admission.admission.reason.startsWith('input_evidence_empty')
            || admission.admission.reason.startsWith('evidence_array_empty')
          );
        if (mechanicalEvidenceWait) {
          let resolvedPrincipleId: string | null = null;
          let resolvedPrincipleEligible = false;
          const adapterWithCheck: {
            isAvailable?: () => boolean;
            resolveCandidatePrincipleIdentity?: (id: string, kind: string) => { status: string; principleId?: string };
            getCanonicalPrincipleEligibility?: (id: string) => { eligible: boolean };
          } = this.ledgerAdapter;
          const available = typeof adapterWithCheck.isAvailable === 'function' ? adapterWithCheck.isAvailable() : true;
          if (available && typeof adapterWithCheck.resolveCandidatePrincipleIdentity === 'function') {
            const resolvedIdentity = adapterWithCheck.resolveCandidatePrincipleIdentity(candidate.candidateId, candidate.recommendationKind);
            if (resolvedIdentity.status === 'resolved' && typeof resolvedIdentity.principleId === 'string') {
              resolvedPrincipleId = resolvedIdentity.principleId;
              resolvedPrincipleEligible = typeof adapterWithCheck.getCanonicalPrincipleEligibility === 'function'
                ? adapterWithCheck.getCanonicalPrincipleEligibility(resolvedIdentity.principleId).eligible
                : false;
            }
          }
          evaluatedWaitFingerprints.set(candidate.candidateId, { fingerprint: computeCandidateEvidenceFingerprint({
            sourceTaskDiagnosticJson: admissionTask?.diagnosticJson ?? null,
            sourceTaskStatus: admissionTask?.status ?? null,
            resolvedPrincipleId,
            resolvedPrincipleEligible,
          }),
            ...(reopenedAtEvaluation !== undefined ? { reopenedForFingerprint: reopenedAtEvaluation } : {}),
            ...(lowConfidence ? { observedSourceDigests: diagnosisSourceDigests(admissionTask?.diagnosticJson) } : {}),
          });
        }
      }
    }

    // SPEC-CODEX-PAIN-CLOSURE-001 CR-03 (PRI-958): persist every full-gate
    // disposition on the candidate row BEFORE any intake/seed/consume write.
    // A persistence failure must block this candidate's governance writes for
    // the round (SPEC §7.1) — the diagnosis-success fact itself is untouched.
    const admissionPersistBlocked = new Set<string>();
    if (candidates.length > 0) {
      const evaluatedAt = new Date().toISOString();
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const admission = admissionResults[i];
        if (!candidate || !admission) continue;
        const round = candidateRounds.get(candidate.candidateId);
        const materialFingerprint = round
          ? fingerprintMaterial([
              JSON.stringify(round.output),
              provenance,
              String(inputEvidenceCount),
              statementFingerprint ?? 'no-owner-statement',
              round.sourceRunId,
              candidate.candidateId,
            ])
          : fingerprintMaterial([
              'candidate-round-unresolved',
              admission.admission.reason,
              provenance,
              String(inputEvidenceCount),
              candidate.candidateId,
            ]);
        const evaluation: AdmissionEvaluationRecord = {
          evaluationId: `ae_${fingerprintMaterial([candidate.candidateId, materialFingerprint, ADMISSION_POLICY_VERSION]).slice(0, 16)}`,
          decision: admission.admission.decision,
          reason: admission.admission.reason,
          nextAction: admission.admission.nextAction,
          evaluatedAt,
          policyVersion: ADMISSION_POLICY_VERSION,
          provenance,
          inputEvidenceCount,
          ownerStatementPresent,
          recommendationKind: candidate.rawRecommendationKind,
          confidence: round?.output.confidence ?? null,
          materialFingerprint,
          materialSummary: {
            inputEvidenceCount,
            outputEvidenceCount: round?.output.evidence.length ?? 0,
            ownerStatementPresent,
            ...(statementFingerprint !== undefined ? { statementFingerprint } : {}),
          },
          // PRI-1319 (SPEC §5.4): persist the full check trail so Owner Review
          // sees exempt/not_evaluated states, not just the primary reason.
          ...(admission.admission.checks !== undefined ? { checks: admission.admission.checks } : {}),
          ...(assessmentsByCandidate.get(candidate.candidateId) !== undefined
            ? { claimAssessment: assessmentsByCandidate.get(candidate.candidateId)?.summary }
            : {}),
        };
        try {
          if (typeof this.stateManager.appendAdmissionEvaluation !== 'function') {
            throw new Error('state_manager_admission_persistence_unavailable');
          }
          const persisted = await this.withCandidateCoordination(candidate.candidateId, async () => {
            const evaluated = evaluatedWaitFingerprints.get(candidate.candidateId);
            if ((opts.candidateIds !== undefined || evaluated !== undefined)
              && typeof this.stateManager.getAdmissionDocument === 'function') {
              const current = await this.stateManager.getAdmissionDocument(candidate.candidateId);
              if (current.ok && isAdmissionProcessingRetryDeferred(current.document?.processing)) return null;
              if (evaluated !== undefined && (!current.ok
                || current.document?.processing?.reopenedForFingerprint !== evaluated.reopenedForFingerprint)) return null;
            }
            return this.stateManager.appendAdmissionEvaluation(candidate.candidateId, evaluation);
          });
          if (persisted === null) {
            admissionPersistBlocked.add(candidate.candidateId);
            continue;
          }
          if (persisted.status === 'refused') {
            admissionPersistBlocked.add(candidate.candidateId);
            this.eventEmitter?.emitTelemetry({
              eventType: 'admission_persistence_failed',
              traceId: candidate.candidateId,
              timestamp: evaluatedAt,
              payload: { reason: persisted.reason, nextAction: 'inspect state.db principle_candidates; the disposition was not saved and intake is blocked for this candidate this round' },
            });
          }
        } catch (persistErr) {
          admissionPersistBlocked.add(candidate.candidateId);
          this.eventEmitter?.emitTelemetry({
            eventType: 'admission_persistence_failed',
            traceId: candidate.candidateId,
            timestamp: evaluatedAt,
            payload: { reason: persistErr instanceof Error ? persistErr.message : String(persistErr), nextAction: 'inspect state.db principle_candidates; the disposition was not saved and intake is blocked for this candidate this round' },
          });
        }
      }
    }

    const seedFailureCandidateIds: string[] = [];
    const notInternalizable: NotInternalizableCandidate[] = [];
    // PRI-642 §10: per-candidate ledger/seed linkage for outcome reporting.
    const ledgerEntryByCandidate = new Map<string, string>();
    const seededTaskByCandidate = new Map<string, string>();
    // PRI-917 v0.3.3: candidates parked by the Reuse Review Gate (suspected
    // duplicates awaiting the Owner) — kept OUT of seeding/consumption.
    const reuseReviewRequiredByCandidate = new Map<string, { selectedPrincipleId?: string; confidence?: number }>();
    // Phase 7.2 B2.5: candidates whose Dreamer seed was SUPPRESSED because
    // they are already resolved onto an existing principle (or still parked).
    const seedSuppressedByCandidate = new Map<string, DreamerSeedSuppression>();
    // Phase 7.2 P1-01/P1-03: candidates carrying a PENDING typed Owner
    // decision — kept OUT of seeding/consumption/completion; the decision
    // lifecycle (Phase B/C re-run) owns their terminal state.
    const ownerDecisionPendingByCandidate = new Set<string>();
    // SPEC-PD-PIPELINE-SPINE-001 D4 (review round 2, P1-2): candidates whose
    // RAW persisted kind is invalid or missing — refused at the seed gate
    // with a SAVED state (see seedRefusalFor); kept OUT of seeding, consumption
    // and completion.
    const seedRefusedByCandidate = new Map<string, SeedRefusal>();
    // PRI-939 Option A: auto-path hook outcomes for CREATE dispositions —
    // `unavailable` must reach the Owner's output, not die at the gate.
    const reuseRecommendationByCandidate = new Map<string, ReuseRecommendationOutcome>();

    if (this.autoIntakeEnabled) {
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const admission = admissionResults[i];
        if (!candidate || !admission) continue;

        if (admissionPersistBlocked.has(candidate.candidateId)) continue;
        if (admission.admission.decision !== 'admitted') {
          this.emitAdmissionEvent(candidate.candidateId, admission.admission);
          // Mechanical gaps can re-evaluate in place; low confidence waits
          // for a genuinely new source and reopens the existing diagnosis family.
          // Both baselines describe the exact source evaluated in this round.
          const evaluated = evaluatedWaitFingerprints.get(candidate.candidateId);
          await this.safeUpdateAdmissionProcessing(candidate.candidateId, {
            state: evaluated !== undefined ? 'waiting_for_evidence' : 'awaiting_owner',
            attempts: 0,
            blockedReason: `${admission.admission.decision}:${admission.admission.reason}`,
            ...(evaluated !== undefined ? { lastObservedEvidenceFingerprint: evaluated.fingerprint } : {}),
            ...(evaluated?.observedSourceDigests !== undefined ? { observedSourceDigests: evaluated.observedSourceDigests } : {}),
          }, { evaluated });
          continue;
        }

        // CR-05 (SPEC §9.1): resume idempotency — when a previous round already
        // wrote this candidate's Ledger entry, skip intake (no duplicate
        // writes) and fall through to seed/link recovery below.
        // CR-05 resume idempotency (guarded for adapters whose seam returns
        // undefined instead of null): only a REAL persisted entry short-circuits.
        const existingLedgerEntry = this.ledgerAdapter.existsForCandidate(candidate.candidateId) ?? null;
        if (existingLedgerEntry !== null && typeof existingLedgerEntry.id === 'string') {
          ledgerEntryIds.push(existingLedgerEntry.id);
          ledgerEntryByCandidate.set(candidate.candidateId, existingLedgerEntry.id);
        }

        // sibling 隔离：一个 candidate 的 intake 失败不应中止整批（ERR-089 模式）
        let intakeResult;
        try {
          if (existingLedgerEntry !== null && typeof existingLedgerEntry.id === 'string') {
            intakeResult = { outcome: 'ledger_entry' as const, written: false, entry: existingLedgerEntry };
          } else {
            // Phase 7.2 P2-01 review fix: pass this diagnosis's authoritative
            // pain as the hint the B1 exact-duplicate audit uses when the
            // flag-gated pain_diagnoses store has no row for the task —
            // without it, a workspace with pain-diagnosis persistence off
            // would fail every dedup resolution as reuse_pain_unresolvable.
            intakeResult = await this.intakeService.intake(candidate.candidateId, {
              painIdHint: painId,
              ...(opts.candidateIds === undefined ? {} : { respectPostProcessingBackoff: true }),
            });
          }
        } catch (intakeErr) {
          this.eventEmitter?.emitTelemetry({
            eventType: 'candidate_intake_failed',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: { reason: intakeErr instanceof Error ? intakeErr.message : String(intakeErr) },
          });
          // CR-05 (SPEC §9.1): the succeeded diagnosis with an unfinished
          // intake is an orphan the worker continuation must pick up — record
          // the attempt in the independent processing domain.
          await this.recordPostProcessingFailure(candidate.candidateId, `intake_failed:${intakeErr instanceof Error ? intakeErr.message : String(intakeErr)}`);
          admissionPersistBlocked.add(candidate.candidateId);
          continue;
        }
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'post_processing_retry_wait') {
          admissionPersistBlocked.add(candidate.candidateId);
          continue;
        }
        // Phase 1 / PR1 (Principle Ledger write boundary): the intake service only
        // writes the ledger when the candidate's persisted recommendation_kind is
        // a validated 'principle'. A refusal is an explicit disposition, not a
        // drop — the kind-aware routing below still runs, so rule/prompt
        // candidates keep their existing channel handling and
        // implementation/defer candidates keep their existing
        // not_internalizable reporting.
        if (intakeResult.outcome === 'ledger_entry') {
          ledgerEntryIds.push(intakeResult.entry.id);
          ledgerEntryByCandidate.set(candidate.candidateId, intakeResult.entry.id);
          // PRI-939 Option A: keep the auto-path hook outcome (if any) so the
          // outcome loop can surface an `unavailable` degradation on the
          // CREATE disposition instead of silently dropping the reason here.
          if (intakeResult.reuseRecommendation !== undefined) {
            reuseRecommendationByCandidate.set(candidate.candidateId, intakeResult.reuseRecommendation);
          }
        }

        // PRI-917 v0.3.3 — Reuse Review Gate: a parked candidate is a suspected
        // duplicate awaiting the Owner. It must stay PENDING: skip the
        // kind-aware dreamer seeding below AND the consumed marking at loop
        // end, and make the park observable (telemetry + outcome reporting).
        // The park writes NOTHING (no ledger entry, no evidence — T7).
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'reuse_pending_owner') {
          const recommendation = intakeResult.reuseRecommendation;
          const recommended = recommendation?.status === 'recommended' ? recommendation : undefined;
          this.eventEmitter?.emitTelemetry({
            eventType: 'reuse_gate_triggered',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: {
              candidateId: candidate.candidateId,
              ...(recommended?.selectedPrincipleId !== undefined
                ? { selectedPrincipleId: recommended.selectedPrincipleId }
                : {}),
              ...(recommended ? { confidence: recommended.confidence, recommendation: recommended.recommendation } : {}),
            },
          });
          reuseReviewRequiredByCandidate.set(candidate.candidateId, {
            selectedPrincipleId: recommended?.selectedPrincipleId,
            confidence: recommended?.confidence,
          });
          // CR-05: waiting for the Owner's reuse decision is a saved
          // awaiting-owner state, not a technical retry.
          await this.safeUpdateAdmissionProcessing(candidate.candidateId, {
            state: 'awaiting_owner',
            attempts: 0,
            blockedReason: 'reuse_pending_owner',
          });
          continue;
        }

        // Phase 7.2 P1-01/P1-03 — a PENDING typed Owner decision whose
        // execution has not completed. The automatic path must not override
        // it: no consumption, no seed, no processing completion, and the
        // pending verdict stays visible in the report (same channel as the
        // park) with the resume nextAction. The decision lifecycle owns the
        // candidate's terminal state from here — Phase C completes it.
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'owner_decision_pending') {
          this.eventEmitter?.emitTelemetry({
            eventType: 'owner_decision_pending_skipped',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: { candidateId: candidate.candidateId, message: intakeResult.message },
          });
          ownerDecisionPendingByCandidate.add(candidate.candidateId);
          continue;
        }

        // An invalid-kind park remains authoritative after the raw row is
        // repaired. Intake returns this refusal before ledger replay; never
        // turn a valid-looking current kind into an implicit recovery.
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'candidate_kind_recovery_required') {
          const refusal: SeedRefusal = {
            reason: 'candidate_kind_recovery_required',
            nextAction: `After repairing the persisted RAW kind, run pd candidate resume-post-processing --candidate-id ${candidate.candidateId} --workspace "${this.workspaceDir}" --reason "<why this repair is safe>" --confirm.`,
          };
          seedRefusedByCandidate.set(candidate.candidateId, refusal);
          this.eventEmitter?.emitTelemetry({
            eventType: 'candidate_seed_refused',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: { candidateId: candidate.candidateId, reason: refusal.reason, nextAction: refusal.nextAction },
          });
          continue;
        }
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'admission_document_unreadable') {
          const refusal: SeedRefusal = {
            reason: 'admission_document_unreadable',
            nextAction: 'Inspect and repair the persisted admission_json. Automatic Dreamer seeding failed closed; no candidate consumption or processing completion occurred.',
          };
          seedRefusedByCandidate.set(candidate.candidateId, refusal);
          this.eventEmitter?.emitTelemetry({
            eventType: 'candidate_seed_refused',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: { candidateId: candidate.candidateId, reason: refusal.reason, nextAction: refusal.nextAction },
          });
          continue;
        }

        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'candidate_changed_during_intake') {
          seedRefusedByCandidate.set(candidate.candidateId, {
            reason: 'candidate_seed_authority_unavailable',
            nextAction: 'Candidate changed during intake. No Dreamer task was created. Inspect the current persisted candidate and retry post-processing.',
          });
          await this.recordPostProcessingFailure(candidate.candidateId, 'candidate_changed_during_intake');
          continue;
        }

        // Final seed authorization, identity and task creation share the
        // candidate coordination lock used by Owner reuse and CLI
        // internalization. Only bounded SQLite/ledger work is performed here;
        // no LLM or network call is permitted inside this critical section.
        const seedUnderCandidateLock = async (): Promise<void> => {
          const currentCandidate = await this.stateManager.getCandidate(candidate.candidateId);
          if (currentCandidate === null) {
            seedRefusedByCandidate.set(candidate.candidateId, {
              reason: 'candidate_seed_authority_unavailable',
              nextAction: 'Candidate disappeared before Dreamer seeding. Re-run diagnosis after verifying candidate lineage.',
            });
            return;
          }

          const admissionDoc = await this.stateManager.getAdmissionDocument(candidate.candidateId);
          if (!admissionDoc.ok) {
            seedRefusedByCandidate.set(candidate.candidateId, {
              reason: 'admission_document_unreadable',
              nextAction: 'Inspect and repair the persisted admission_json. No Dreamer task was created.',
            });
            return;
          }
          const processing = admissionDoc.document?.processing;
          if (processing?.ownerCreateTailDecisionId !== undefined) {
            ownerDecisionPendingByCandidate.add(candidate.candidateId);
            return;
          }
          if (opts.candidateIds !== undefined && isAdmissionProcessingRetryDeferred(processing)) {
            admissionPersistBlocked.add(candidate.candidateId);
            return;
          }
          if (processing?.state === 'awaiting_owner' && processing.blockedReason === 'reuse_pending_owner') {
            seedSuppressedByCandidate.set(candidate.candidateId, { suppress: true, reason: 'reuse_park_pending_owner' });
            return;
          }
          if (processing?.state === 'awaiting_owner'
            && typeof processing.blockedReason === 'string'
            && processing.blockedReason.startsWith('candidate_kind_invalid')
            && validateRecommendationKind(currentCandidate.rawRecommendationKind) !== null) {
            seedRefusedByCandidate.set(candidate.candidateId, {
              reason: 'candidate_kind_recovery_required',
              nextAction: `After repairing the persisted RAW kind, run pd candidate resume-post-processing --candidate-id ${candidate.candidateId} --workspace "${this.workspaceDir}" --reason "<why this repair is safe>" --confirm.`,
            });
            return;
          }
          const pending = pendingOwnerDecision(admissionDoc.document ?? null);
          if (pending !== null) {
            ownerDecisionPendingByCandidate.add(candidate.candidateId);
            return;
          }

          // Validate the latest persisted RAW kind, not the earlier task
          // snapshot. The normalized recommendationKind folds invalid values
          // to 'principle' and is never a write-boundary authority.
          const rawKind = validateRecommendationKind(currentCandidate.rawRecommendationKind);
          if (rawKind === null) {
            const refusal = seedRefusalFor(currentCandidate, this.workspaceDir);
            seedRefusedByCandidate.set(candidate.candidateId, refusal);
            // Intake may already have persisted the same invalid-kind park.
            // Do not replace the original blocker timestamp on replay.
            const alreadyParked = processing?.state === 'awaiting_owner'
              && typeof processing.blockedReason === 'string'
              && processing.blockedReason.startsWith('candidate_kind_invalid');
            const persisted = alreadyParked || await this.stateManager.updateAdmissionProcessing(candidate.candidateId, {
              state: 'awaiting_owner',
              attempts: processing?.attempts ?? 0,
              lastFailure: { reason: refusal.reason, nextAction: refusal.nextAction, at: new Date().toISOString() },
              blockedReason: refusal.blockedReason ?? 'candidate_kind_invalid',
            });
            if (!persisted) {
              seedRefusedByCandidate.set(candidate.candidateId, {
                reason: 'candidate_seed_authority_unavailable',
                nextAction: 'The invalid-kind refusal could not be persisted. Do not retry automatically; inspect admission_json and candidate storage.',
              });
            }
            this.eventEmitter?.emitTelemetry({
              eventType: 'candidate_seed_refused',
              traceId: candidate.candidateId,
              timestamp: new Date().toISOString(),
              payload: {
                candidateId: candidate.candidateId,
                reason: refusal.reason,
                nextAction: refusal.nextAction,
                rawRecommendationKind: typeof currentCandidate.rawRecommendationKind === 'string'
                  ? currentCandidate.rawRecommendationKind
                  : null,
              },
            });
            return;
          }

          let seedSuppression: DreamerSeedSuppression;
          try {
            const resolveIdentity = this.ledgerAdapter.resolveCandidatePrincipleIdentity;
            if (typeof resolveIdentity === 'function') {
              const identity = resolveIdentity.call(
                this.ledgerAdapter,
                candidate.candidateId,
                currentCandidate.rawRecommendationKind,
              );
              seedSuppression = evaluateDreamerSeedSuppression({ identity, processing });
              // A persisted Owner park takes precedence over identity availability.
              if (seedSuppression.suppress) {
                seedSuppressedByCandidate.set(candidate.candidateId, seedSuppression);
                return;
              }
              const identityOptional = identity.status !== 'resolved'
                && identity.reason === 'missing'
                && rawKind === 'rule';
              // SPEC-PD-EVIDENCE-RECOVERY-001 FR-03: prompt candidates without a
              // formal Ledger principle identity must NOT be silently marked
              // consumed/complete and seeded into a doomed rollout refusal.
              if (identity.status !== 'resolved' && identity.reason === 'missing' && rawKind === 'prompt') {
                await this.stateManager.updateAdmissionProcessing(candidate.candidateId, {
                  state: 'waiting_for_evidence',
                  attempts: processing?.attempts ?? 0,
                  blockedReason: 'prompt_target_principle_missing',
                });
                seedRefusedByCandidate.set(candidate.candidateId, {
                  reason: 'candidate_seed_authority_unavailable',
                  nextAction: 'Retained as waiting text advice (prompt_target_principle_missing) until a formal target principle is recorded in the Ledger; no Dreamer/Scribe/Rollout task was seeded.',
                });
                return;
              }
              if (identity.status !== 'resolved' && !identityOptional) {
                const nextAction = `Ledger identity is ${identity.reason}; inspect and repair the Principle Ledger or candidate binding before seeding. No Dreamer task was created.`;
                seedRefusedByCandidate.set(candidate.candidateId, {
                  reason: 'candidate_seed_authority_unavailable',
                  nextAction,
                });
                if (identity.reason === 'ledger_unavailable') {
                  // A temporarily unavailable ledger is retryable: persist
                  // bounded backoff so an old candidate cannot monopolize the
                  // worker's oldest-first backlog page.
                  await this.recordPostProcessingFailureUnderLock(candidate.candidateId, 'candidate_seed_authority_unavailable:ledger_unavailable');
                } else {
                  // Ambiguous, revoked, corrupt, missing or ineligible
                  // identities require a human repair. Persist an explicit
                  // Owner blocker; an in-memory refusal alone would leave the
                  // candidate eligible at the head of every worker scan.
                  const persisted = await this.stateManager.updateAdmissionProcessing(candidate.candidateId, {
                    state: 'awaiting_owner',
                    attempts: processing?.attempts ?? 0,
                    lastFailure: {
                      reason: 'candidate_seed_authority_unavailable',
                      nextAction,
                      at: new Date().toISOString(),
                    },
                    blockedReason: `candidate_identity_${identity.reason}`,
                  });
                  if (!persisted) {
                    await this.recordPostProcessingFailureUnderLock(candidate.candidateId, 'candidate_seed_authority_refusal_persistence_failed');
                  }
                }
                this.eventEmitter?.emitTelemetry({
                  eventType: 'candidate_seed_refused',
                  traceId: candidate.candidateId,
                  timestamp: new Date().toISOString(),
                  payload: { candidateId: candidate.candidateId, reason: 'candidate_seed_authority_unavailable', identityReason: identity.reason, nextAction },
                });
                return;
              }
            } else {
              // Test doubles may omit the optional identity capability. The
              // production file-backed adapter implements it; pending Owner
              // and invalid-kind parks were checked above from durable state.
              seedSuppression = { suppress: false };
            }
          } catch {
            seedRefusedByCandidate.set(candidate.candidateId, {
              reason: 'candidate_seed_authority_unavailable',
              nextAction: 'The ledger identity or admission state could not be read. Seeding failed closed; inspect the workspace before retrying.',
            });
            return;
          }

          if (seedSuppression.suppress) {
            seedSuppressedByCandidate.set(candidate.candidateId, seedSuppression);
          } else {
            let seedTaskIdForAdoption: string | null = null;
            try {
              const route = CANDIDATE_KIND_TO_ROUTE[rawKind];
              if (route) {
                const channel = ROUTE_CHANNEL_MAP[route];
                const ready = !!channel && MVP_ENABLED_CHANNELS.has(channel);
                const seed = buildDreamerSeedFromCandidate(currentCandidate, {
                  route,
                  ready,
                  sourcePainId: painId,
                  pipelineMode: this.fullPipelinePromptSeeds ? 'full_chain' : undefined,
                });
                // eslint-disable-next-line no-restricted-syntax -- 'in' required for discriminated union narrowing (BridgeTaskSeed | BridgeDecision)
                if (!('decision' in seed)) {
                  seedTaskIdForAdoption = seed.taskId;
                  const existingTask = await findExistingDreamerTask(
                    (id) => this.stateManager.getTask(id),
                    candidate.candidateId,
                  );
                  if (!existingTask) {
                    await this.stateManager.createTask({
                      taskId: seed.taskId,
                      taskKind: seed.taskKind,
                      inputRef: '',
                      status: seed.status,
                      attemptCount: seed.attemptCount,
                      maxAttempts: seed.maxAttempts,
                      diagnosticJson: seed.diagnosticJson,
                    });
                    seededTaskByCandidate.set(candidate.candidateId, seed.taskId);
                    this.eventEmitter?.emitTelemetry({
                      eventType: 'candidate_dreamer_task_seeded',
                      traceId: candidate.candidateId,
                      timestamp: new Date().toISOString(),
                      payload: {
                        taskId: seed.taskId,
                        channel: seed.channel,
                        ...(seed.pipelineMode ? { pipelineMode: seed.pipelineMode } : {}),
                        ...(seed.demotedFromChannel ? { demotedFromChannel: seed.demotedFromChannel } : {}),
                      },
                    });
                  }
                } else if (seed.decision === 'not_internalizable') {
                  notInternalizable.push({ candidateId: candidate.candidateId, reason: seed.reason });
                  this.eventEmitter?.emitTelemetry({
                    eventType: 'candidate_not_internalizable',
                    traceId: candidate.candidateId,
                    timestamp: new Date().toISOString(),
                    payload: { reason: seed.reason, channel: channel ?? null, route },
                  });
                }
              }
            } catch (seedErr) {
              const adoptedSeedTaskId = seedErr instanceof Error
                && seedTaskIdForAdoption !== null
                && seedErr.message.includes('UNIQUE constraint failed: tasks.task_id')
                && (await this.stateManager.getTask(seedTaskIdForAdoption)) !== null
                ? seedTaskIdForAdoption
                : null;
              if (adoptedSeedTaskId !== null) {
                seededTaskByCandidate.set(candidate.candidateId, adoptedSeedTaskId);
                this.eventEmitter?.emitTelemetry({
                  eventType: 'candidate_dreamer_task_seed_failed',
                  traceId: candidate.candidateId,
                  timestamp: new Date().toISOString(),
                  payload: {
                    error: String(seedErr),
                    adopted: true,
                    adoptedTaskId: adoptedSeedTaskId,
                    note: 'a concurrent writer created the deterministic seed first; adopted instead of degrading',
                  },
                });
              } else {
                seedFailureCandidateIds.push(candidate.candidateId);
                this.eventEmitter?.emitTelemetry({
                  eventType: 'candidate_dreamer_task_seed_failed',
                  traceId: candidate.candidateId,
                  timestamp: new Date().toISOString(),
                  payload: { error: String(seedErr) },
                });
                await this.recordPostProcessingFailureUnderLock(candidate.candidateId, `seed_failed:${String(seedErr)}`);
              }
            }
          }
        };

        try {
          const coordinate = this.ledgerAdapter.withCandidateCoordination;
          if (typeof coordinate === 'function') {
            await coordinate.call(this.ledgerAdapter, candidate.candidateId, seedUnderCandidateLock);
          } else {
            // The LedgerAdapter contract permits this only for test doubles;
            // production file-backed adapters implement the cross-process lock.
            await seedUnderCandidateLock();
          }
        } catch {
          seedRefusedByCandidate.set(candidate.candidateId, {
            reason: 'candidate_seed_coordination_failed',
            nextAction: 'Candidate coordination lock failed. No unlocked seed fallback was attempted; retry after the competing operation finishes.',
          });
        }

        // Do not consume or complete any candidate whose durable seed
        // authorization failed or which still awaits an Owner decision.
        if (seedRefusedByCandidate.has(candidate.candidateId)
          || ownerDecisionPendingByCandidate.has(candidate.candidateId)
          || admissionPersistBlocked.has(candidate.candidateId)) {
          continue;
        }


        // Phase 7.2 B2.5 (CodeRabbit): a candidate suppressed because a
        // persisted reuse PARK is still awaiting the Owner must NOT be
        // consumed — consuming it (or completing its processing below) would
        // clear the waiting state without an Owner decision or release audit,
        // recreating the exact bypass B2 exists to close. A candidate
        // suppressed because it is RESOLVED onto an existing principle IS
        // terminal: consume + complete as usual.
        const suppression = seedSuppressedByCandidate.get(candidate.candidateId);
        const parkedSuppressed = suppression?.suppress === true && suppression.reason === 'reuse_park_pending_owner';
        if (!parkedSuppressed && candidate.status !== 'consumed') {
          // A failed Dreamer seed does not undo a successful Ledger write.
          // Preserve the established consumed contract, but still re-check
          // Owner governance under the candidate lock before changing status.
          await this.consumeCandidateIfUnblocked(candidate.candidateId, seedFailureCandidateIds.includes(candidate.candidateId));
        }
      }
    }

    // CR-03/CR-05: mark the candidates whose post-processing reached a real
    // terminal state (seeded / ledger-written / not internalizable) complete
    // so the worker continuation stops rescanning them.
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const admission = admissionResults[i];
      if (!candidate || !admission || admission.admission.decision !== 'admitted') continue;
      if (admissionPersistBlocked.has(candidate.candidateId)) continue;
      if (seedFailureCandidateIds.includes(candidate.candidateId)) continue;
      if (reuseReviewRequiredByCandidate.has(candidate.candidateId)) continue;
      // Phase 7.2 B2.5: a park-pending suppression keeps awaiting_owner — the
      // Owner channel (with its release audit) is the only way out.
      const suppressedEntry = seedSuppressedByCandidate.get(candidate.candidateId);
      if (suppressedEntry?.suppress === true && suppressedEntry.reason === 'reuse_park_pending_owner') continue;
      // Phase 7.2 P1-01: a pending Owner decision keeps its own lifecycle
      // state — Phase C (not this loop) completes the candidate.
      if (ownerDecisionPendingByCandidate.has(candidate.candidateId)) continue;
      // D4 (review round 2, P1-2): a seed-refused candidate keeps its saved
      // `awaiting_owner` state. Marking it `complete` claimed a finished
      // post-processing that never happened, and the worker then skipped the
      // candidate forever while it still read as pending.
      if (seedRefusedByCandidate.has(candidate.candidateId)) continue;
      await this.safeUpdateAdmissionProcessing(candidate.candidateId, {
        state: 'complete',
        attempts: 0,
        completedAt: new Date().toISOString(),
      });
    }

    // Principle ledger intake is complete for this diagnosis. Resolve after the
    // batch, so rules written before their sibling need no human to link them.
    // This is a source fact only; a separate independent quality gate is required.
    let sourceAssociationStorageUnavailable = false;
    if (this.autoIntakeEnabled) {
      for (const outcome of admissionResults) {
        if (outcome.admission.decision !== 'admitted' || outcome.recommendationKind !== 'rule'
          || admissionPersistBlocked.has(outcome.candidateId)) continue;
        try {
          recordSourceRuleAssociationFact({
            connection: this.stateManager.connection, candidateId: outcome.candidateId,
            sourceMaterialAuthorization: this.sourceMaterialAuthorization,
          });
        } catch { sourceAssociationStorageUnavailable = true; }
      }
    }
    const seedFailureNote = seedFailureCandidateIds.length > 0
      ? `dreamer_seed_failed:${seedFailureCandidateIds.join(',')}`
      : '';

    const runs = await this.stateManager.getRunsByTask(taskId);
    const latestRun = runs.at(-1);
    const firstCandidate = candidates.at(0);

    const candidateIds = candidates.map((candidate) => candidate.candidateId);

    // PRI-642 SPEC §10: execution status, aggregate progress and per-candidate
    // outcomes are independent dimensions — build the latter two here so mixed
    // results can never be read as completed internalization.
    const candidateOutcomes: PainCandidateOutcome[] = candidates.map((candidate, i) => {
      const admission = admissionResults[i]?.admission;
      const decision = admission?.decision ?? 'needs_evidence';
      const outcome: PainCandidateOutcome = {
        candidateId: candidate.candidateId,
        decision,
        reason: admission?.reason ?? 'diagnostician_output_unavailable',
        nextAction: admission?.nextAction ?? 're_run_diagnosis_or_manual_review',
      };
      const ledgerEntryId = ledgerEntryByCandidate.get(candidate.candidateId);
      if (ledgerEntryId !== undefined) outcome.ledgerEntryId = ledgerEntryId;
      const seededTaskId = seededTaskByCandidate.get(candidate.candidateId);
      if (seededTaskId !== undefined) outcome.seededTaskId = seededTaskId;
      if (decision === 'admitted' && outcome.seededTaskId === undefined) {
        const notInternalizableEntry = notInternalizable.find((n) => n.candidateId === candidate.candidateId);
        const seedFailed = seedFailureCandidateIds.includes(candidate.candidateId);
        if (notInternalizableEntry !== undefined) {
          outcome.reason = notInternalizableEntry.reason;
          outcome.nextAction = 'Enable the mapped channel or archive this candidate.';
        } else if (seedFailed) {
          outcome.reason = 'dreamer_seed_failed';
          outcome.nextAction = 'Inspect state.db and telemetry; re-run intake.';
        }
      }
      // D4 (review round 2, P1-2): the seed refusal is the candidate's outcome
      // — not the admission's. Without this override the caller saw the
      // admission's `admitted` + reason and could not tell that the candidate
      // was refused at the seed gate (rc-9 / EP-03: structured reason + next
      // action for every refusal).
      const seedRefused = seedRefusedByCandidate.get(candidate.candidateId);
      if (seedRefused !== undefined) {
        outcome.reason = seedRefused.reason;
        outcome.nextAction = seedRefused.nextAction;
      }
      // PRI-917 v0.3.3 — park override LAST: a Reuse-Review-Gate candidate is
      // neither seed-failed nor not-internalizable; it is deliberately awaiting
      // the Owner (rc-9: the waiting state must be visible, not silent).
      const parked = reuseReviewRequiredByCandidate.get(candidate.candidateId);
      if (parked !== undefined) {
        outcome.reason = 'reuse_review_required';
        outcome.nextAction = `pd candidate review --candidate-id ${candidate.candidateId} --decide reuse|create --reason "..."`;
      }
      // Phase 7.2 P1-01 — pending Owner decision override: the candidate is
      // neither parked nor failed; a persisted Owner verdict is awaiting its
      // own resumption (rc-9 visible, never a silent skip).
      if (ownerDecisionPendingByCandidate.has(candidate.candidateId)) {
        outcome.reason = 'owner_decision_pending';
        outcome.nextAction = `pd candidate review --candidate-id ${candidate.candidateId} --decide reuse|create --reason "..." (re-run the SAME verdict to resume the recorded decision)`;
      }
      // Phase 7.2 B2.5 — seed-suppression override: the candidate IS consumed
      // and terminally resolved, but no Dreamer chain exists BY DESIGN (rc-9:
      // the suppression must be visible in the outcome, not silent).
      const suppressed = seedSuppressedByCandidate.get(candidate.candidateId);
      if (suppressed !== undefined && suppressed.suppress) {
        if (suppressed.reason === 'reuse_resolved_to_existing_principle') {
          outcome.reason = `dreamer_seed_suppressed: resolved onto existing principle ${suppressed.principleId}`;
          outcome.nextAction = 'No action required: this candidate is durably resolved (reuseEvidence); the existing principle already carries the mechanism.';
        } else {
          outcome.reason = 'dreamer_seed_suppressed: reuse park pending Owner decision';
          outcome.nextAction = `pd candidate review --candidate-id ${candidate.candidateId} --decide reuse|create --reason "..."`;
        }
      }
      // PRI-939 Option A — surface the auto-path evaluation outcome on the
      // CREATE disposition (status + bounded reason only; the park shape
      // already carries its own recommendation fields via reason/nextAction).
      const autoRecommendation = reuseRecommendationByCandidate.get(candidate.candidateId);
      if (autoRecommendation !== undefined) {
        outcome.reuseRecommendation = autoRecommendation.status === 'unavailable'
          ? { status: 'unavailable', reason: autoRecommendation.reason.slice(0, 200) }
          : { status: 'recommended' };
      }
      return outcome;
    });

    // PRI-939 Option A — collect the degradation notes so the CLI envelope can
    // carry them in observabilityWarnings (rc-9: degraded reuse protection
    // must be visible, not silent; learning still proceeds under Rule 4).
    const observabilityWarnings: string[] = [];
    if (sourceAssociationStorageUnavailable) {
      observabilityWarnings.push('PD could not save a verified rule association. No rule was approved.');
    }

    for (const candidate of candidates) {
      const autoRecommendation = reuseRecommendationByCandidate.get(candidate.candidateId);
      if (autoRecommendation?.status === 'unavailable') {
        observabilityWarnings.push(
          `semantic reuse evaluation unavailable for candidate ${candidate.candidateId} ` +
          `(${autoRecommendation.reason.slice(0, 200)}) — learning proceeded without duplicate protection (Rule 4); ` +
          `nextAction: pd candidate review --candidate-id ${candidate.candidateId} to resolve manually`,
        );
        // PRI-939 review fix (Codex P1 / CodeRabbit): the degradation must also
        // REACH THE DURABLE WORKSPACE SINK on the automatic path — before this
        // emission the event existed only on the review surface, so auto-path
        // degradations never landed in critical-events.jsonl nor pd health.
        // The mapped emitter forwards this type verbatim (see
        // mapBridgeTelemetryToStoreEvent); without an injected sink it
        // degrades to the pre-Option-A in-process singleton (unchanged).
        this.eventEmitter?.emitTelemetry({
          eventType: 'reuse_evaluation_unavailable',
          traceId: candidate.candidateId,
          timestamp: new Date().toISOString(),
          payload: {
            candidateId: candidate.candidateId,
            reason: autoRecommendation.reason.slice(0, 200),
          },
        });
      }
    }

    const admittedCandidateIds = candidateOutcomes
      .filter((o) => o.decision === 'admitted')
      .map((o) => o.candidateId);
    const seededTaskIds = [...seededTaskByCandidate.values()];
    const furthestStage: PainFurthestStage = seededTaskIds.length > 0
      ? 'internalization_seeded'
      : ledgerEntryIds.length > 0
        ? 'candidate_processing'
        : 'diagnosis_completed';

    const shaped = shapeBridgeResult({
      path: 'fresh',
      painId,
      taskId,
      candidateIds,
      ledgerEntryIds,
      // Phase 1 / PR1: a ledger entry is only EXPECTED for admitted candidates
      // whose validated recommendation_kind targets the Principle Ledger.
      // Without this, a batch of non-principle candidates that the write
      // boundary correctly refused would be misreported as an intake FAILURE
      // instead of their real disposition (routed / not_internalizable).
      ledgerEligibleCandidateCount: candidates.filter((candidate, i) => {
        if (admissionResults[i]?.admission.decision !== 'admitted') return false;
        if (!isPrincipleLedgerEligibleKind(candidate.rawRecommendationKind)) return false;
        // Phase 7.2 P1-01: a candidate carrying a pending Owner decision is
        // equally not expected to produce an entry on the AUTOMATIC path.
        if (ownerDecisionPendingByCandidate.has(candidate.candidateId)) return false;
        // Phase 7.2 B2.5 (CodeRabbit): a candidate already RESOLVED onto an
        // existing principle (reuse decision / INV-R07 replay / B1 exact-dup
        // resolution) intentionally has NO ledger entry of its own — counting
        // it as "expected" would misreport a resolved single-candidate batch
        // as an intake failure. Parked candidates are handled below.
        const suppressed = seedSuppressedByCandidate.get(candidate.candidateId);
        if (suppressed !== undefined && suppressed.suppress === true
          && suppressed.reason === 'reuse_resolved_to_existing_principle') {
          return false;
        }
        return true;
      }).length,
      // PRI-917 v0.3.3: parked candidates intentionally have no ledger entry —
      // a fully-parked batch is "awaiting the Owner", not an intake failure.
      // Phase 7.2 B2.5: park-SUPPRESSED candidates (still awaiting the Owner)
      // are equally not expected to have produced an entry.
      // Phase 7.2 P1-01: pending-decision candidates surface through the same
      // Owner-review channel (their resume action IS the review command).
      reuseReviewRequiredCandidateIds: [
        ...reuseReviewRequiredByCandidate.keys(),
        ...[...seedSuppressedByCandidate.entries()]
          .filter(([, suppression]) => suppression.suppress && suppression.reason === 'reuse_park_pending_owner')
          .map(([candidateId]) => candidateId),
        ...ownerDecisionPendingByCandidate,
      ],
      runId: latestRun?.runId,
      artifactId: firstCandidate?.artifactId,
      autoIntakeEnabled: this.autoIntakeEnabled,
      admissionResults,
      seedFailureNote,
      notInternalizable: notInternalizable.length > 0 ? notInternalizable : undefined,
    });
    shaped.progress = {
      furthestStage,
      generatedCandidateIds: candidateIds,
      admittedCandidateIds,
      ledgerEntryIds,
      seededTaskIds,
    };
    shaped.candidateOutcomes = candidateOutcomes;
    // PRI-939 Option A: degradation notes ride on the bridge result so every
    // consumer (CLI envelope, workers) sees them, not just the outcomes array.
    if (observabilityWarnings.length > 0) {
      shaped.observabilityWarnings = observabilityWarnings;
    }
    return shaped;
  }

  private async buildExistingResult(input: { painId: string; taskId: string }): Promise<PainSignalBridgeResult> {
    const candidates = await this.stateManager.getCandidatesByTaskId(input.taskId);
    const runs = await this.stateManager.getRunsByTask(input.taskId);
    const latestRun = runs.at(-1);
    const candidateIds = candidates.map((candidate) => candidate.candidateId);
    const firstCandidate = candidates.at(0);
    const ledgerEntryIds: string[] = [];
    // Completed diagnoses project durable governance; a view is not a new proposal.
    const pendingWork = new Map<string, Pick<PainCandidateOutcome, 'reason' | 'nextAction'>>();
    const resolvedReuse = new Set<string>();
    const otherOutcomes = new Map<string, PainCandidateOutcome>();
    const pendingReviewCandidateIds: string[] = [];
    const reviewFailures: string[] = [];

    if (this.autoIntakeEnabled) {
      for (const candidate of candidates) {
        const ledgerEntry = this.ledgerAdapter.existsForCandidate(candidate.candidateId);
        if (ledgerEntry) ledgerEntryIds.push(ledgerEntry.id);
        // Recovery (including consumption) belongs to the worker's explicit
        // resumeSucceededDiagnosisPostProcessing path, never a result read.
        if (candidate.status !== 'expired' && isPrincipleLedgerEligibleKind(candidate.rawRecommendationKind) && this.intakeService) {
          try {
            const admissionDoc = await this.stateManager.getAdmissionDocument(candidate.candidateId);
            if (!admissionDoc.ok) throw new Error(admissionDoc.reason);
            const { document } = admissionDoc;
            const current = currentEvaluation(document);
            if (current && current.decision !== 'admitted') {
              // This is the latest durable gate disposition, not an inferred
              // assessment from the simpler read path. Preserve its reason.
              otherOutcomes.set(candidate.candidateId, {
                candidateId: candidate.candidateId, decision: current.decision,
                reason: current.reason, nextAction: current.nextAction,
              });
              continue;
            }
            const decision = pendingOwnerDecision(document);
            const processing = document?.processing;
            const tail = processing?.ownerCreateTailDecisionId !== undefined;
            const parked = processing?.state === 'awaiting_owner' && processing.blockedReason === 'reuse_pending_owner';
            // For completed (or B1 exact-match) reuse only the selected principle's
            // candidate-specific ledger evidence is proof, not "consumed" alone.
            const identity = !ledgerEntry && !decision && !tail && !parked
              ? this.ledgerAdapter.resolveCandidatePrincipleIdentity?.(candidate.candidateId, candidate.rawRecommendationKind)
              : undefined;
            const reused = identity?.status === 'resolved' && identity.basis === 'principle_reuse';
            if (!decision && !tail && !parked && !reused) continue;
            const task = await this.stateManager.getTask(input.taskId);
            const ingress = validatePersistedIngressFacts(task?.diagnosticJson);
            if (ingress.errorCode !== null) continue;
            const sourceRun = await this.stateManager.getRun(candidate.sourceRunId);
            if (!sourceRun || sourceRun.taskId !== candidate.taskId || sourceRun.executionStatus !== 'succeeded' || !sourceRun.outputPayload) continue;
            let output: unknown;
            try {
              output = JSON.parse(sourceRun.outputPayload);
            } catch {
              // rc-9: a skip must be observable — record WHICH candidate was
              // skipped and WHY instead of a bare continue (G6, PRI-1146).
              this.eventEmitter?.emitTelemetry({
                eventType: 'replay_review_source_invalid',
                traceId: candidate.candidateId,
                timestamp: new Date().toISOString(),
                payload: { candidateId: candidate.candidateId, reason: 'owning_output_unparseable', nextAction: 'Re-run the diagnosis via the supported CLI command; the persisted run payload is not valid JSON.' },
              });
              continue;
            }
            if (!Value.Check(DiagnosticianOutputV2Schema, output)) {
              // rc-9: includes retired V1 payloads — Clean Break means they are
              // rejected here, observably, never silently processed.
              this.eventEmitter?.emitTelemetry({
                eventType: 'replay_review_source_invalid',
                traceId: candidate.candidateId,
                timestamp: new Date().toISOString(),
                payload: { candidateId: candidate.candidateId, reason: 'owning_output_not_v2', nextAction: 'Re-run the diagnosis so the candidate is minted from a V2 artifact; V1 payloads are not readable (PRI-1146 Clean Break).' },
              });
              continue;
            }
            if (!output.valid) continue;
            const [admission] = evaluateCandidateAdmissions([candidate], output, {
              provenance: ingress.provenance,
              inputEvidenceCount: ingress.evidenceCount,
              ownerStatementPresent: isOwnerStatementEvidence(ingress.correctionEvidence),
            });
            if (admission?.admission.decision !== 'admitted') continue;
            await this.intakeService.readValidatedRecommendation(candidate);
            if (decision || tail || parked) {
              pendingReviewCandidateIds.push(candidate.candidateId);
              if (tail) pendingWork.set(candidate.candidateId, {
                reason: 'owner_create_tail_pending',
                nextAction: processing?.state === 'exhausted'
                  ? processing.lastFailure?.nextAction ?? 'Retry the same authorized Owner creation to resume the unfinished steps; no new verdict is needed.'
                  : 'Owner creation was applied; the background worker resumes the remaining steps. No new decision is needed.',
              });
              else if (decision) pendingWork.set(candidate.candidateId, {
                reason: 'owner_decision_pending',
                nextAction: `Resume the SAME recorded Owner decision for candidate ${candidate.candidateId}; do not make a new decision.`,
              });
            } else if (reused) {
              resolvedReuse.add(candidate.candidateId);
              if (candidate.status === 'pending') {
                // The evidence is durable but consumption is a separate
                // worker effect. It is neither a failed intake nor completion.
                const cannotAutoResume = processing?.state === 'exhausted'
                  || processing?.state === 'awaiting_owner' || processing?.state === 'waiting_for_evidence' || processing?.state === 'complete';
                otherOutcomes.set(candidate.candidateId, {
                  candidateId: candidate.candidateId, decision: 'admitted',
                  reason: 'reuse_resolution_pending',
                  nextAction: cannotAutoResume
                    ? processing?.lastFailure?.nextAction ?? 'Inspect and resume the saved reuse processing; no new decision is needed.'
                    : 'The background worker resumes the saved reuse processing. No new decision is needed.',
                });
              }
            }
          } catch (err: unknown) {
            reviewFailures.push(`${candidate.candidateId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }

    const shaped = shapeBridgeResult({
      path: 'existing',
      painId: input.painId,
      taskId: input.taskId,
      candidateIds,
      ledgerEntryIds,
      // Phase 1 / PR1: only ledger-eligible candidates can be "missing" an
      // entry here — see the fresh path for the rationale.
      ledgerEligibleCandidateCount: candidates.filter((candidate) =>
        isPrincipleLedgerEligibleKind(candidate.rawRecommendationKind) && !resolvedReuse.has(candidate.candidateId) && !otherOutcomes.has(candidate.candidateId),
      ).length,
      reuseReviewRequiredCandidateIds: pendingReviewCandidateIds,
      runId: latestRun?.runId,
      artifactId: firstCandidate?.artifactId,
      autoIntakeEnabled: this.autoIntakeEnabled,
    });
    if (shaped.status === 'degraded' && pendingWork.size > 0) {
      shaped.message = pendingReviewCandidateIds.map(id => `${pendingWork.get(id)?.reason ?? 'reuse_review_required'}:${id}`).join('; ');
    }
    if (otherOutcomes.size > 0) {
      const details = [...otherOutcomes.values()].map(outcome => `${outcome.reason}:${outcome.candidateId}`).join('; ');
      if (shaped.status === 'succeeded') {
        shaped.status = 'degraded';
        shaped.message = details;
      } else {
        shaped.message = [shaped.message, details].filter(Boolean).join('; ');
      }
    }
    if (reviewFailures.length > 0) {
      shaped.status = 'failed';
      shaped.message = `Replay intake review failed: ${reviewFailures.join('; ')}. nextAction: inspect the candidate artifacts and retry intake.`;
    }
    // P2-2/F3: expose durable Owner, admission and recovery dispositions
    // so callers can show what remains. Unknown dispositions are not
    // fabricated ('needs_evidence' remains the Owner-review marker).
    if (pendingReviewCandidateIds.length > 0 || otherOutcomes.size > 0) {
      shaped.candidateOutcomes = [...pendingReviewCandidateIds.map((candidateId) => ({
        candidateId,
        decision: 'needs_evidence' as const,
        ...(pendingWork.get(candidateId) ?? {
          reason: 'reuse_review_required',
          nextAction: `pd candidate review --candidate-id ${candidateId} --decide reuse|create`,
        }),
      })), ...otherOutcomes.values()];
    }
    return shaped;
  }
}
