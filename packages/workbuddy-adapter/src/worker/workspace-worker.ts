/**
 * WorkBuddy Workspace worker cycle (SPEC workbuddy-host-adapter §5 Part 5;
 * ADR-0020 §11.1 shape, third host instance).
 *
 * ONE Workspace-scoped worker cycle with three bounded background
 * responsibilities (PRI-1171 P2 tickets ⑤/⑥): transcript catch-up (gated by
 * workbuddy_conversation_ingestion AND the v3 consent ledger), idempotent
 * reconciliation, and one diagnostician/consumer pass. Catch-up runs BEFORE
 * the paused early-return so hook lag keeps draining even while execution is
 * off. Flag-off performs zero transcript I/O.
 *
 *   1. run the idempotent reconciliation pass (shared host-runtime authority)
 *   2. lease + run one Diagnostician execution, then ONE bounded downstream
 *      consumer cycle through the SHARED host-neutral executor
 *      (internalization_auto_consumer = workspace execution authority)
 *
 * Every step reuses existing authority: reconciliation reuses
 * `reconcileGovernanceContinuation`, the diagnostician reuses the
 * PainSignalBridge lease/runner contract, downstream reuses the same
 * `runInternalizationConsumerCycle` the OpenClaw auto-consumer and the Codex
 * worker run. No new task store, no private retry queue, no second
 * scheduler state — and no Codex flag, path or transcript semantics are
 * borrowed (SPEC §5: 不借用 Codex flag/日志伪装归因).
 *
 * Correctness under concurrent consumers (Service-Host-spawned bounded
 * `pd workbuddy worker --once` + manual `pd runtime internalization
 * run-once`) is owned by the durable Runtime task lease — never by
 * process-local state. The
 * governance workspace is the single canonical directory
 * (`~/.workbuddy/pd-workspace`), so two projects never double-schedule:
 * they share one workspace and the lease serialises consumption.
 */
import path from 'node:path';
import * as hostRuntime from '@principles/host-runtime';
import {
  computeFeatureFlagsFromConfig,
  createRuntimeStateHandle,
  createPainSignalBridge,
  isRetryWaitBackoffElapsed,
  pickDiagnosticianCandidate,
  reconcileWaitingTargetEvidenceTasks,
  type TargetEvidenceReconcileReport,
  PrincipleTreeLedgerAdapter,
  resolveDiagnosticianCapability,
  type TaskRecord,
} from '@principles/core/runtime';
import {
  loadPdConfigForPlugin,
  reconcileGovernanceContinuation,
  executeQueuedDiagnosisWithInboxRecovery,
  runInternalizationConsumerCycle,
  runStage2CorrectionCycle,
  resumeAwaitingEvidenceAdmissions,
  runCorrectionObserverOptimizationCycle,
  openGovernanceCorrectionTrajectory,
  updateSignalHealth,
  runIdleTurnAuditCycle,
  createIdleTurnAuditorForWorkspace,
  createSignalClassifierForWorkspace,
  createConsentLedgerSourceMaterialAuthorization,
  resolveWorkspacePipelineHostDeps,
  saveHostToolDeclaration,
  HOST_TOOL_DECLARATION_VERSION,
  WORKER_LIVENESS_STAGE_DEADLINE_MS,
  createWorkerLogger,
  directoryExists,
  finalizeWorkerLiveness,
  readWorkerLiveness,
  resolveWorkerCycleDriver,
  writeWorkerLiveness,
  type InternalizationConsumerCycleOutcome,
  type ConsumerCycleLogger,
  type ReconcileGovernanceContinuationResult,
  type SignalLlmClassifier,
  type Stage2CorrectionCycleReport,
  type RunIdleTurnAuditCycleReport,
  type IdleTurnAuditor,
  type DiagnosisPostProcessingReport,
} from '@principles/host-runtime';
import { WORKBUDDY_TOOL_SEMANTICS, WORKBUDDY_TOOL_SEMANTIC_MAPPINGS } from '../tool-semantics.js';
import { catchUpWorkbuddyIngestion, type WorkbuddyCatchUpResult } from '../ingestion/catch-up.js';
import { readWorkbuddyTargetTurnEvidence } from '../ingestion/pain-receipt-fallback.js';

export type WorkbuddyWorkerMode = 'ready' | 'manual_action_required' | 'paused' | 'degraded';

export interface WorkbuddyWorkerCycleStepReport {
  /** PRI-1171 P2 ticket ⑤: bounded transcript catch-up, before reconciliation. */
  readonly catchUp: WorkbuddyCatchUpResult;
  readonly reconcile: ReconcileGovernanceContinuationResult;
  /** At most ONE diagnostician execution per cycle (bounded work). */
  readonly diagnostician: {
    readonly taskId: string;
    readonly status: 'succeeded' | 'failed' | 'retried' | 'skipped' | 'degraded';
    readonly message?: string;
    readonly errorCategory?: string;
    readonly nextAction?: string;
  } | null;
  readonly downstream: InternalizationConsumerCycleOutcome | null;
  readonly postProcessing?: DiagnosisPostProcessingReport | null;
  readonly postProcessingError?: string;
  /** PRI-1296: bounded exact-target evidence reconcile, before candidate picking. */
  readonly targetEvidenceReconcile?: TargetEvidenceReconcileReport;
  /** Phase B Stage-2 review step (after downstream, ≤2 candidates / ≤60s aggregate). */
  readonly stage2?: Stage2CorrectionCycleReport;
  readonly idleAudit?: RunIdleTurnAuditCycleReport;
}

export interface WorkbuddyWorkerCycleResult {
  readonly workspaceDir: string;
  readonly mode: WorkbuddyWorkerMode;
  readonly reason?: string;
  readonly nextAction?: string;
  /**
   * Degradations that did NOT decide the cycle mode. A `paused` cycle still
   * runs catch-up, so its degradation must stay visible instead of being
   * swallowed by the paused early return (P2 review).
   */
  readonly degradations?: readonly string[];
  readonly report?: WorkbuddyWorkerCycleStepReport;
}

export interface WorkbuddyWorkerCycleOptions {
  readonly workspaceDir: string;
  readonly now?: Date;
  readonly logger?: ConsumerCycleLogger;
  readonly emitEvent?: (event: string, payloadJson: string) => void;
  /** Cap on diagnostician candidates inspected per cycle (default 5). */
  readonly diagnosticianCandidateLimit?: number;
  /** Stage-2 classifier injection (tests); undefined = resolve from config. */
  readonly stage2Classifier?: SignalLlmClassifier | null;
  readonly stage2AggregateBudgetMs?: number;
  /** Test seams for the bounded, consent-gated correction optimization tail. */
  readonly correctionObserverMinIntervalMs?: number;
  readonly correctionObserverTimeoutMs?: number;
  /** Test seam: undefined = production auditor resolution; null = explicitly unavailable. */
  readonly idleTurnAuditor?: IdleTurnAuditor | null;
}

// Lease/consumer owner label written by the Service-Host-spawned worker.
const WORKER_OWNER = 'service-host-worker';
const DEFAULT_DIAG_CANDIDATE_LIMIT = 5;

// ── Cycle liveness (Phase 2, SPEC §11 / TD §2.3: WorkBuddy had NO liveness
// record — FR-10 health was undecidable). Same shape and atomic-write
// discipline as the Codex worker's `.state/codex-worker-liveness.json`
// (CR-08 §9.3: liveness facts are worker-owned runtime state, never
// governance truth). ────────────────────────────────────────────────────
const LIVENESS_FILE = 'workbuddy-worker-liveness.json';

/**
 * WHO drove this cycle — same attribution contract as the Codex worker
 * (PRI-1264 + Phase 2 `service_host` driver identity, TD §5.2).
 *
 * PRI-1278 Phase 5 (Companion-runtime removal): the companion worker driver
 * is retired — there is no Companion runtime left that could legitimately
 * produce it. A process still self-declaring `PD_INVOCATION_SOURCE=companion`
 * (a legacy env leftover) is not authoritative: no resident supervisor backs
 * it, so it is attributed as what it factually is — manual. Historical
 * liveness records already persisted with `lastCycleDriver: 'companion'`
 * stay readable as-is; they are durable facts and are never rewritten.
 */
export { resolveWorkerCycleDriver as workbuddyWorkerCycleDriver };

/** Read the persisted liveness record, or null when absent/unreadable. */
export function readWorkbuddyWorkerLiveness(workspaceDir: string): Record<string, unknown> | null {
  return readWorkerLiveness(workspaceDir, LIVENESS_FILE);
}

/**
 * F9 review fix: settle the liveness record for EARLY returns (consumer
 * pause, structured degradations). A cycle that stops after the `catch_up`
 * stage write must not leave a stale runningStage + deadline behind —
 * liveness readers would report the finished cycle as still mid-stage.
 */
function finalizeLiveness(
  workspaceDir: string,
  cycleStartedAt: Date,
  settlement: { mode: 'ready' | 'paused' | 'degraded'; reason?: string },
): void {
  finalizeWorkerLiveness(workspaceDir, LIVENESS_FILE, {
    cycleStartedAt,
    ...settlement,
  });
}

/**
 * PRI-1275 review round (CR-2): the candidate pick delegates to the SHARED
 * Core `pickDiagnosticianCandidate` — the same authority the Codex worker
 * uses. Its store queries exclude `waiting_for_target_evidence` /
 * `blocked_by_source_material_consent` tasks INSIDE the SQL (before ORDER BY
 * + LIMIT), so a task left waiting by the receipt recovery can never block
 * the head of this host's diagnostician queue (SPEC §4 A3), and the
 * pending/retry_wait fair-share cursor stays one implementation for both
 * hosts. The local oldest-first variant this replaces had none of those
 * exclusions.
 *
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.5: the consuming host is
 * passed explicitly, so this worker only claims WorkBuddy-originated (or
 * unattributed) tasks. In a shared workspace another host's task keeps its
 * own host's worker — a lease won here would be a diagnosis under the wrong
 * host semantics — and never displaces a WorkBuddy candidate from the window.
 */
async function pickNextDiagnosticianCandidate(
  stateManager: Awaited<ReturnType<typeof createRuntimeStateHandle>>['stateManager'],
  limit: number,
): Promise<TaskRecord | null> {
  return pickDiagnosticianCandidate(stateManager, limit, new Date().toISOString(), 'workbuddy');
}

/**
 * Run ONE bounded worker cycle for a canonical governance workspace. Never
 * throws: every failure becomes a structured degraded result with a
 * nextAction.
 */
export async function runWorkbuddyWorkspaceWorkerCycle(options: WorkbuddyWorkerCycleOptions): Promise<WorkbuddyWorkerCycleResult> {
  const workspaceDir = path.resolve(options.workspaceDir);
  const logger = createWorkerLogger(options.logger);
  const emitEvent = options.emitEvent ?? ((_event: string, _payload: string) => undefined);
  const base = { workspaceDir };
  const cycleStartedAt = new Date();

  // Step 1 — Workspace eligibility.
  if (!directoryExists(workspaceDir)) {
    return { ...base, mode: 'degraded', reason: 'workspace_missing', nextAction: 'The governance workspace directory no longer exists; run the WorkBuddy setup flow to re-initialize it. No PD state was mutated.' };
  }

  const config = loadPdConfigForPlugin(workspaceDir);
  if (!config.ok) {
    const [first] = config.errors;
    return { ...base, mode: 'degraded', reason: `pd_config_invalid:${first?.reason ?? 'unknown'}`, nextAction: first?.nextAction ?? 'Repair the governance workspace .pd/config.yaml.' };
  }
  const { flags } = computeFeatureFlagsFromConfig(config.effective);
  if (flags['host.workbuddy']?.enabled !== true) {
    // Same PRI-1264 discipline as Codex: an intentional CONFIG pause keeps
    // the heartbeat alive — the worker IS cycling, deliberately idle.
    writeWorkerLiveness(workspaceDir, LIVENESS_FILE, {
      runningStage: 'paused',
      stageDeadline: null,
      lastCycleStartedAt: cycleStartedAt.toISOString(),
      lastCycleDriver: resolveWorkerCycleDriver(),
    });
    // PRI-1063 (review fix): single-line flow mapping — see pd-hook.ts.
    return { ...base, mode: 'paused', reason: 'host.workbuddy_disabled', nextAction: 'Enable WorkBuddy PD behavior in the governance workspace .pd/config.yaml — in the existing "features:" block set host.workbuddy: {enabled: true} (one flat key, not nested).' };
  }

  // Liveness bookkeeping starts only after eligibility (CR-08 ordering —
  // writing into a missing workspace directory would fabricate it).
  writeWorkerLiveness(workspaceDir, LIVENESS_FILE, {
    lastCycleStartedAt: cycleStartedAt.toISOString(),
    runningStage: 'catch_up',
    stageDeadline: new Date(cycleStartedAt.getTime() + WORKER_LIVENESS_STAGE_DEADLINE_MS.catch_up).toISOString(),
    lastCycleDriver: resolveWorkerCycleDriver(),
  });

  const sourceMaterialAuthorization = createConsentLedgerSourceMaterialAuthorization(workspaceDir);

  // The Diagnostician capability gate resolves from the same canonical
  // authority as the runtime factory. An Owner-disabled agent is an
  // intentional governance state: no candidate picking, no provider calls,
  // no degraded mode; reconciliation and downstream keep running.
  const capability = resolveDiagnosticianCapability(config.effective);
  const diagnosticianDisabled = !capability.available;

  // Step 2 — Bounded transcript catch-up (PRI-1171 P2 ⑤). Performs ZERO
  // transcript I/O when the flag or the consent record is off (both gates live
  // in the orchestrator).
  const ingestionEnabled = flags.workbuddy_conversation_ingestion?.enabled === true;
  const catchUp = catchUpWorkbuddyIngestion({
    workspaceDir,
    ingestionEnabled,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  // §5.1.1 — bounded re-evaluation of live corrections still waiting for
  // their evidence (a Stop hook that did not fire, a missed wake-up). Only
  // `awaiting_evidence` rows are read; terminal rows are never reopened.
  // A catch-up that just committed records is an event arrival: the waits are
  // examined in THIS cycle instead of waiting out the periodic re-check.
  const awaitingResume = resumeAwaitingEvidenceAdmissions({
    workspaceDir,
    hostKind: 'workbuddy',
    limit: 20,
    ...(catchUp.ingested > 0 ? { evidenceArrived: true } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  if (!awaitingResume.ok || awaitingResume.unavailable !== undefined) {
    logger.warn?.(`[PD:WorkbuddyWorker] Awaiting-evidence resume skipped: ${awaitingResume.ok ? awaitingResume.unavailable : awaitingResume.reason} (rc-9)`);
  }

  // Step 3 — Idempotent reconciliation (always runs; creates no LLM work).
  // `codexConversationIngestionEnabled` gates the CODEX-only promotion
  // recovery (it promotes Codex transcript evidence). The WorkBuddy worker has
  // no authority over that consent, so it stays false.
  const reconcile = await reconcileGovernanceContinuation({
    workspaceDir,
    codexConversationIngestionEnabled: false,
    // Legacy alias: both names must stay false for an older host-runtime.
    conversationIngestionEnabled: false,
  });

  // Steps 3–5 — built-in background internalization execution.
  let diagnostician: WorkbuddyWorkerCycleStepReport['diagnostician'] = null;
  // PRI-1296: filled by the exact-target evidence reconcile below.
  let targetEvidenceReconcile: TargetEvidenceReconcileReport | null = null;
  if (diagnosticianDisabled) {
    diagnostician = {
      taskId: '',
      status: 'skipped',
      message: 'capability_disabled',
      nextAction: capability.available ? undefined : capability.nextAction,
    };
  } else {
    try {
      const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false });
      try {
        // SPEC-PD-PIPELINE-SPINE-001 §4.2 (PRI-1292 Phase 2A): ONE assembly
        // point for the five host collaborators. The target-evidence reconcile
        // and any diagnostician bridge in this cycle share the SAME consent
        // authorization instance.
        const hostDeps = resolveWorkspacePipelineHostDeps({
          workspaceDir,
          effectiveConfig: config.effective,
          sourceMaterialAuthorization,
          telemetryPersistenceFailureHandler: (detail) => {
            try {
              emitEvent('WORKBUDDY_WORKER_CRITICAL_TELEMETRY_PERSIST_FAILED', detail);
            } catch {
              // Telemetry persistence warnings must never fail the worker cycle.
            }
          },
        });
        const sweep = await handle.stateManager.runRecoverySweep();
        if (sweep.recovered > 0 || sweep.errors.length > 0) {
          emitEvent('WORKBUDDY_WORKER_RECOVERY_SWEEP', JSON.stringify({ recovered: sweep.recovered, failed: sweep.errors.length }));
        }
        // PRI-1296: reconcile waiting target evidence BEFORE the candidate
        // picker. Catch-up may have just delivered the exact target turn, and
        // the picker SQL excludes waiting tasks; doing this after picking
        // would let diagnosis consume a task before its evidence exists.
        targetEvidenceReconcile = await reconcileWaitingTargetEvidenceTasks({
          stateManager: handle.stateManager,
          readTargetTurnEvidence: (sessionId, turnId) => readWorkbuddyTargetTurnEvidence(workspaceDir, sessionId, turnId),
          sourceMaterialAuthorization: hostDeps.sourceMaterialAuthorization,
          hostKind: 'workbuddy',
          nowIso: new Date().toISOString(),
        });
        if (targetEvidenceReconcile.flipped > 0 || targetEvidenceReconcile.blocked > 0 || targetEvidenceReconcile.errors.length > 0) {
          emitEvent('WORKBUDDY_WORKER_TARGET_EVIDENCE_RECONCILE', JSON.stringify(targetEvidenceReconcile));
        }
        const candidate = await pickNextDiagnosticianCandidate(handle.stateManager, options.diagnosticianCandidateLimit ?? DEFAULT_DIAG_CANDIDATE_LIMIT);
        if (candidate !== null) {
          const stateDir = path.join(workspaceDir, '.state');
          let releaseBridge: (() => Promise<void>) | undefined;
          try {
            // PRI-1233 / SPEC §9.2: this worker is where Stage A actually runs
            // for governance-admitted WorkBuddy pains; PRI-1265: the Stage A gets
            // the bound session's ORIGINAL turns through the shared host deps.
            const bridge = await createPainSignalBridge({
              workspaceDir,
              stateDir,
              ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir }),
              owner: WORKER_OWNER,
              effectiveConfig: config.effective,
              getEnvVar: (name: string) => process.env[name],
              intentDocReader: hostDeps.intentDocReader,
              trajectoryTurnReader: hostDeps.trajectoryTurnReader,
              decisionChainEvidenceReader: hostDeps.decisionChainEvidenceReader,
              sourceMaterialAuthorization: hostDeps.sourceMaterialAuthorization,
              // PRI-939 Option A: allowlisted runner/bridge events persist to
              // the workspace sink instead of the unsubscribed singleton.
              telemetrySink: hostDeps.telemetrySink,
              // SPEC §9.6: lazy probe — a revoked flag stops persisted
              // automatic_hook tasks at the bridge's execution boundary.
              isAutoPainSubmissionAuthorized: hostDeps.isAutoPainSubmissionAuthorized,
            }, (release) => { releaseBridge = release; });
            const executed = await executeQueuedDiagnosisWithInboxRecovery({
              workspaceDir, task: candidate, stateManager: handle.stateManager,
              execute: () => bridge.executePendingDiagnosis({ taskId: candidate.taskId }),
            });
            diagnostician = {
              taskId: candidate.taskId,
              status: executed.status,
              ...(executed.message !== undefined ? { message: executed.message.slice(0, 200) } : {}),
              ...(executed.errorCategory !== undefined ? { errorCategory: executed.errorCategory } : {}),
            };
          } finally {
            await releaseBridge?.();
          }
        } else {
          const waiting = await handle.stateManager.listTasks({ taskKind: 'diagnostician', status: 'retry_wait', orderBy: 'updated_at_asc', limit: 1, diagnosticHostKinds: ['workbuddy', ''] });
          const [oldestWaiting] = waiting;
          if (oldestWaiting !== undefined && !isRetryWaitBackoffElapsed(oldestWaiting.status, oldestWaiting.leaseExpiresAt)) {
            diagnostician = { taskId: oldestWaiting.taskId, status: 'skipped', message: 'retry_wait_pending' };
          }
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
      const reason = `diagnostician_execution_failed:${detail}`;
      // F9: settle the liveness record on the degraded early return.
      finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'degraded', reason });
      return {
        ...base,
        mode: 'degraded',
        reason,
        nextAction: 'Inspect the governance workspace runtime profile and provider configuration; the task keeps its pending/retry state and no evidence was mutated.',
        report: { catchUp, reconcile, diagnostician: null, downstream: null, ...(targetEvidenceReconcile !== null ? { targetEvidenceReconcile } : {}) },
      };
    }
  }

  let postProcessing: DiagnosisPostProcessingReport | null = null;
  let postProcessingFailure: string | undefined;
  if (!diagnosticianDisabled) {
    writeWorkerLiveness(workspaceDir, LIVENESS_FILE, { runningStage: 'post_processing', stageDeadline: new Date(Date.now() + WORKER_LIVENESS_STAGE_DEADLINE_MS.post_processing).toISOString() });
    if (typeof hostRuntime.runSucceededDiagnosisPostProcessing !== 'function') {
      postProcessingFailure = 'post_processing_runtime_requires_update';
    } else {
      try {
        postProcessing = await hostRuntime.runSucceededDiagnosisPostProcessing({
          workspaceDir, owner: WORKER_OWNER, effectiveConfig: config.effective, sourceMaterialAuthorization,
          emitEvent: (event, detail) => emitEvent('WORKBUDDY_WORKER_' + event, detail),
        });
      } catch (error) {
        postProcessingFailure = 'post_processing_continuation_failed:' + (error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200));
      }
    }
  }

  // Step 6 (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.5) — Stage-2
  // correction review runs BEFORE the host tool declaration and the
  // downstream consumer cycle: candidate review shares only the trajectory
  // store and the source consent, so a failed declaration write, a downstream
  // model fault or an empty task queue can never starve it. Stages that DO
  // depend on the declaration stay blocked below until it recovers.
  const stage2Resolution = options.stage2Classifier === undefined
    ? createSignalClassifierForWorkspace(workspaceDir)
    : null;
  const stage2Classifier = options.stage2Classifier !== undefined
    ? options.stage2Classifier
    : (stage2Resolution?.ok === true ? stage2Resolution.classifier : null);
  const stage2ClassifierState = options.stage2Classifier === null
    ? 'disabled'
    : stage2Classifier === null
      ? (stage2Resolution !== null && !stage2Resolution.ok && stage2Resolution.readiness === 'disabled' ? 'disabled' : 'unavailable')
      : 'used';
  const stage2 = await runStage2CorrectionCycle({
    workspaceDir,
    classifier: stage2Classifier,
    classifierState: stage2ClassifierState,
    // Wait for transient context ordering only when transcript catch-up can
    // actually hydrate it; with ingestion off, source_order never arrives.
    ...(ingestionEnabled ? { contextDeferral: {} } : {}),
    ...(options.stage2AggregateBudgetMs !== undefined ? { aggregateBudgetMs: options.stage2AggregateBudgetMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    onEvent: emitEvent,
  });

  // Step 7 — ONE bounded downstream consumer cycle via the shared executor,
  // with the WorkBuddy host declaration (probe-verified tool names: Read /
  // Write / Edit / Bash are capitalized) persisted for host-neutral consumers.
  const declared = saveHostToolDeclaration(workspaceDir, {
    version: HOST_TOOL_DECLARATION_VERSION,
    hostKind: 'workbuddy',
    mappings: WORKBUDDY_TOOL_SEMANTIC_MAPPINGS,
    declaredAt: new Date().toISOString(),
  });
  if (!declared.ok) {
    logger.warn?.(`[PD:WorkbuddyWorker] Failed to persist WorkBuddy tool declaration: ${declared.reason} — host-neutral consumers will not find it (rc-9)`);
    const reason = `host_tool_declaration_persist_failed:${declared.reason}`;
    // F9: settle the liveness record on the degraded early return.
    finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'degraded', reason });
    return {
      ...base,
      mode: 'degraded',
      reason,
      nextAction: 'Repair WorkBuddy host declaration persistence (.pd/host-tool-semantics/workbuddy.json) before running the downstream internalization cycle; the worker retries automatically on the next cycle.',
      // Stage-2 already ran above (it does not depend on the declaration), so
      // its progress stays visible on this degraded path.
      report: { catchUp, reconcile, diagnostician, stage2, postProcessing, ...(postProcessingFailure === undefined ? {} : { postProcessingError: postProcessingFailure }), downstream: null, ...(targetEvidenceReconcile !== null ? { targetEvidenceReconcile } : {}) },
    };
  }
  writeWorkerLiveness(workspaceDir, LIVENESS_FILE, { runningStage: 'downstream_cycle', stageDeadline: new Date(Date.now() + WORKER_LIVENESS_STAGE_DEADLINE_MS.downstream_cycle).toISOString() });
  const downstream = await runInternalizationConsumerCycle(workspaceDir, {
    owner: WORKER_OWNER,
    logLabel: 'WorkbuddyWorker',
    logger,
    emitEvent,
    toolSemantics: WORKBUDDY_TOOL_SEMANTICS,
    hostKinds: ['workbuddy'],
  });

  // R5: one bounded idle-turn audit per worker cycle, after every
  // higher-priority diagnosis/internalization step. Auditor unavailability is
  // observable but does not degrade the whole worker cycle.
  const idleResolution = options.idleTurnAuditor === undefined
    ? createIdleTurnAuditorForWorkspace(workspaceDir, {
        log: (event, detail) => emitEvent(event, detail),
      })
    : null;
  const idleAuditor = options.idleTurnAuditor !== undefined
    ? options.idleTurnAuditor
    : (idleResolution?.ok === true ? idleResolution.auditor : null);
  if (idleResolution !== null && !idleResolution.ok) {
    emitEvent('IDLE_AUDIT_AUDITOR_UNAVAILABLE', JSON.stringify({ readiness: idleResolution.readiness }));
  }
  const idleAudit = await runIdleTurnAuditCycle({
    workspaceDir,
    auditor: idleAuditor,
    ...(idleResolution?.ok === false ? { auditorReadiness: idleResolution.readiness } : {}),
  });

  const degradedReason: string | undefined
    = !reconcile.ok ? `reconcile:${reconcile.reason ?? 'failed'}`
    : catchUp.status === 'degraded' ? `catch_up:${catchUp.reason ?? 'degraded'}`
    : diagnostician?.status === 'failed' && diagnostician.errorCategory !== 'lease_conflict' ? `diagnostician_failed:${diagnostician.message ?? 'max_attempts_exceeded'}`
    : diagnostician?.status === 'degraded' ? `diagnostician_degraded:${diagnostician.message ?? 'unknown'}`
    : postProcessingFailure !== undefined ? postProcessingFailure
    : downstream.skipReason === 'runtime_config_error' || downstream.skipReason === 'cycle_error' || downstream.skipReason === 'config_malformed' ? `downstream:${downstream.skipReason}`
    : !stage2.ok ? `stage2:${stage2.reason ?? 'failed'}`
    : !awaitingResume.ok ? `awaiting_resume:${awaitingResume.reason ?? 'failed'}`
    : undefined;
  finalizeLiveness(workspaceDir, cycleStartedAt, {
    mode: degradedReason !== undefined ? 'degraded' : 'ready',
    ...(degradedReason !== undefined ? { reason: degradedReason } : {}),
  });
  // Optional optimization is outside the outcome/heartbeat calculation.
  // An eligible one-shot worker awaits only its bounded tail, so a late model
  // response cannot strand the main cycle or degrade liveness.
  {
    const stateDir = path.join(workspaceDir, '.state');
    try {
      await runCorrectionObserverOptimizationCycle({
        workspaceDir,
        stateDir,
        hostKind: 'workbuddy',
        logger,
        openTrajectory: () => openGovernanceCorrectionTrajectory({
          workspaceDir, hostKind: 'workbuddy', sourceMaterialAuthorization,
        }),
        minIntervalMs: options.correctionObserverMinIntervalMs ?? 15 * 60_000,
        timeoutMs: options.correctionObserverTimeoutMs ?? 10_000,
        ...(options.now === undefined ? {} : { now: () => options.now ?? new Date() }),
      });
    } catch {
      // Shared cycle owns ordinary failures; also isolate an unexpected
      // exception (including a failed optional diagnostic logger).
      updateSignalHealth(stateDir, (health) => { health.observerConsecutiveFailures += 1; });
    }
  }
  return {
    ...base,
    mode: degradedReason !== undefined ? 'degraded' : 'ready',
    ...(degradedReason !== undefined ? { reason: degradedReason, nextAction: degradedReason === 'post_processing_runtime_requires_update'
      ? 'Update PD Host Runtime and its host adapters together, then let the worker retry post-processing.'
      : 'Inspect the governance workspace .pd/config.yaml runtime profile and the per-step report above; the worker retries automatically on the next cycle.' } : {}),
    report: { catchUp, reconcile, diagnostician, postProcessing, ...(postProcessingFailure === undefined ? {} : { postProcessingError: postProcessingFailure }), downstream, ...(targetEvidenceReconcile !== null ? { targetEvidenceReconcile } : {}), stage2, idleAudit },
  };
}
