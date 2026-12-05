/**
 * Codex Workspace worker cycle (PRI-624 Slice C; SPEC §13/§15; ADR-0020 §11.1).
 *
 * ONE Workspace-scoped worker cycle with exactly three background
 * responsibilities (the Owner-approved MVP exception — NOT a general daemon):
 *
 *   1. catch up transcript lag   (gated by codex_conversation_ingestion)
 *   2. run the Slice B idempotent reconciliation pass
 *   3. lease + run one Diagnostician task, then ONE bounded downstream
 *      consumer cycle through the SHARED host-neutral executor
 *      (internalization_auto_consumer = workspace execution authority)
 *   4. SPEC-CODEX-PAIN-CLOSURE-001 CR-05: continue the post-processing of
 *      succeeded diagnoses (pending candidates, intake/seed orphans) WITHOUT
 *      re-running the diagnosis LLM; CR-08: persist cycle liveness facts
 *      (readiness is computed elsewhere and never implies liveness).
 *
 * Every step reuses existing authority: catch-up reuses the Slice A/B
 * ingestion + admission seams, reconciliation reuses
 * `reconcileGovernanceContinuation`, the diagnostician reuses the
 * PainSignalBridge lease/runner contract, downstream reuses the same
 * `runInternalizationConsumerCycle` the OpenClaw auto-consumer runs. No new
 * task store, no private retry queue, no second scheduler state.
 *
 * Correctness under concurrent consumers (OpenClaw auto-consumer + this
 * worker on one workspace) is owned by the durable Runtime task lease —
 * never by process-local state.
 */
import fs from 'node:fs';
import path from 'node:path';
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
  PDRuntimeError,
} from '@principles/core/runtime';
import {
  createWorkspaceBehaviorEvidencePort,
  createCodexArtificerTrustedFactsPort,
  loadPdConfigForPlugin,
  loadFeatureFlagFromConfig,
  reconcileGovernanceContinuation,
  executeQueuedDiagnosisWithInboxRecovery,
  runInternalizationConsumerCycle,
  runStage2CorrectionCycle,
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
  type InternalizationConsumerCycleOutcome,
  type ConsumerCycleLogger,
  type ReconcileGovernanceContinuationResult,
  type SignalLlmClassifier,
  type Stage2CorrectionCycleReport,
  type RunIdleTurnAuditCycleReport,
  type IdleTurnAuditor,
} from '@principles/host-runtime';
import { catchUpCodexIngestion, type CodexCatchUpResult } from '../ingestion/catch-up.js';
import type { TranscriptPort } from '../ingestion/transcript-decoder.js';
import { readCodexTargetTurnEvidence } from '../ingestion/pain-receipt-fallback.js';
import { CODEX_TOOL_SEMANTIC_MAPPINGS, CODEX_TOOL_SEMANTICS } from '../tool-semantics.js';

export type CodexWorkerMode = 'ready' | 'manual_action_required' | 'paused' | 'degraded';

export interface CodexWorkerPostProcessingReport {
  readonly resumedTaskIds: readonly string[];
  readonly processedCount: number;
  /** Eligible-after-this-cycle backlog size (oldest-first scan is bounded). */
  readonly remainingCount: number;
  readonly oldestAgeMs: number | null;
  readonly blocked: readonly { candidateId: string; reason: string }[];
}

export interface CodexWorkerCycleStepReport {
  readonly catchUp: CodexCatchUpResult;
  readonly reconcile: ReconcileGovernanceContinuationResult;
  /** CR-05: succeeded-diagnosis post-processing continuation (no LLM). */
  readonly postProcessing: CodexWorkerPostProcessingReport | null;
  /** At most ONE diagnostician execution per cycle (bounded work). */
  readonly diagnostician: {
    readonly taskId: string;
    readonly status: 'succeeded' | 'failed' | 'retried' | 'skipped' | 'degraded';
    readonly message?: string;
    readonly errorCategory?: string;
    /** PRI-638 P1-C: recovery action for capability-disabled pauses. */
    readonly nextAction?: string;
    /**
     * PRI-917 v0.3.3 review fix (P2-2): candidates parked by the Reuse Review
     * Gate (suspected duplicates awaiting the Owner). Forwarded per-candidate
     * so the report shows WHAT awaits the Owner, not just a degraded status.
     */
    readonly reuseReviewRequiredCandidateIds?: readonly string[];
  } | null;
  readonly downstream: InternalizationConsumerCycleOutcome | null;
  /**
   * PRI-1274 (B1 / P1-3): bounded waiting-task reconcile — flips
   * `waiting_for_target_evidence` dispositions to `ready_for_diagnosis`
   * once the authorized store holds the exact target turn's text. Present
   * only on cycles that reached the diagnostician step.
   */
  readonly targetEvidenceReconcile?: TargetEvidenceReconcileReport;
  /**
   * Phase B Stage-2 review step. Runs after downstream so it can never starve
   * the Diagnostician (bounded to ≤2 candidates / ≤60s aggregate).
   */
  readonly stage2?: Stage2CorrectionCycleReport;
  readonly idleAudit?: RunIdleTurnAuditCycleReport;
}

export interface CodexWorkerCycleResult {
  readonly workspaceDir: string;
  readonly mode: CodexWorkerMode;
  readonly reason?: string;
  readonly nextAction?: string;
  readonly report?: CodexWorkerCycleStepReport;
}

export interface CodexWorkerCycleOptions {
  readonly workspaceDir: string;
  readonly env?: { CODEX_HOME?: string | undefined };
  readonly now?: Date;
  readonly logger?: ConsumerCycleLogger;
  readonly emitEvent?: (event: string, payloadJson: string) => void;
  readonly port?: TranscriptPort;
  /** Cap on diagnostician candidates inspected per cycle (default 5). */
  readonly diagnosticianCandidateLimit?: number;
  /**
   * Stage-2 classifier injection (tests). `undefined` = resolve the
   * signalCollector profile from the workspace config; `null` = explicitly
   * unavailable (candidates with a durable review result still settle).
   */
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
/** CR-05 §9.1: bounded per-cycle post-processing continuation budget. */
const DEFAULT_POST_PROCESSING_LIMIT = 2;
/** CR-08 §9.3: liveness facts are worker-owned runtime state (not governance truth). */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const LIVENESS_FILE = 'codex-worker-liveness.json';
const LIVENESS_STAGE_DEADLINE_MS = {
  catch_up: 5 * 60_000,
  reconcile: 5 * 60_000,
  diagnosis_execution: 15 * 60_000,
  post_processing: 5 * 60_000,
  downstream_cycle: 10 * 60_000,
};

/**
 * WHO drove this cycle (PRI-1264 attribution, Phase 2 extension). The
 * Service Host sets `PD_INVOCATION_SOURCE=service_host` on its Worker
 * children; without the second value the stall attribution would misreport
 * service-driven cycles as manual (TD §5.2).
 *
 * PRI-1278 Phase 5 (Companion-runtime removal): the companion worker driver
 * is retired — there is no Companion runtime left that could legitimately
 * produce it. A process still self-declaring `PD_INVOCATION_SOURCE=companion`
 * (a legacy env leftover) is not authoritative: no resident supervisor backs
 * it, so it is attributed as what it factually is — manual. Historical
 * liveness records already persisted with `lastCycleDriver: 'companion'`
 * stay readable as-is; they are durable facts and are never rewritten.
 */
export function codexWorkerCycleDriver(): 'service_host' | 'manual' {
  const source = process.env.PD_INVOCATION_SOURCE;
  if (source === 'service_host') return 'service_host';
  return 'manual';
}

/**
 * F13 (TD §5.2): the coordinator passes a unique invocation id; when
 * present it lands in the liveness record so the shared per-workspace file
 * can be correlated back to the exact Service Host invocation.
 * R5 review fix: a manual (non-Service-Host) cycle carries NO invocation
 * id, so the patch must CLEAR the field — otherwise a completed manual run
 * would keep masquerading under the previous shadow run's id.
 */
function invocationIdLivenessPatch(): Record<string, unknown> {
  const invocationId = process.env.PD_INVOCATION_ID;
  return typeof invocationId === 'string' && invocationId.length > 0
    ? { lastInvocationId: invocationId }
    : { lastInvocationId: null };
}

export function readCodexWorkerLiveness(workspaceDir: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(path.resolve(workspaceDir), '.state', LIVENESS_FILE), 'utf8'));
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function workerLogger(logger?: ConsumerCycleLogger): ConsumerCycleLogger {
  return logger ?? {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function directoryExists(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function writeLiveness(workspaceDir: string, patch: Record<string, unknown>): void {
  try {
    const root = path.resolve(workspaceDir);
    const stateDir = path.join(root, '.state');
    const file = path.join(stateDir, LIVENESS_FILE);
    // The subpath is a constant, so containment always holds — the explicit
    // check keeps the write boundary auditable (defense in depth).
    if (!file.startsWith(root + path.sep)) return;
    if (!directoryExists(stateDir)) fs.mkdirSync(stateDir, { recursive: true });
    let current: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (isPlainRecord(parsed)) current = parsed;
    } catch {
      current = {};
    }
    const merged = { ...current, ...patch, updatedAt: new Date().toISOString() };
    // CodeQL (insecure temporary file): the fixed predictable `.tmp` name is a
    // symlink-swap surface in a shared state dir. Write+rename through an
    // EXCLUSIVE random temp file in the same directory (O_EXCL | 0600) — the
    // rename stays atomic within the directory.
    const tmp = path.join(stateDir, `${LIVENESS_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}.tmp`);
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(merged));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch {
    // liveness bookkeeping must never break the cycle (rc-9: the cycle report
    // itself remains the observable degradation channel)
  }
}

/**
 * F9 review fix: finalize the liveness record for EARLY returns (consumer
 * pause, structured degradations). Without this, a cycle that stopped after
 * the `catch_up`/`post_processing` stage write leaves a stale
 * `runningStage` + deadline behind and liveness readers report the
 * finished cycle as still mid-stage.
 */
function finalizeLiveness(
  workspaceDir: string,
  cycleStartedAt: Date,
  settlement: { mode: 'paused' | 'degraded'; reason?: string },
): void {
  writeLiveness(workspaceDir, {
    runningStage: null,
    stageDeadline: null,
    lastCycleCompletedAt: new Date().toISOString(),
    lastCycleDurationMs: Date.now() - cycleStartedAt.getTime(),
    lastCycleMode: settlement.mode,
    lastCycleDriver: codexWorkerCycleDriver(),
    ...(settlement.reason !== undefined ? { lastDegradedReason: settlement.reason } : {}),
    ...invocationIdLivenessPatch(),
  });
}

function workerCycleNextAction(error: unknown, fallback: string): string {
  if (
    error instanceof PDRuntimeError
    && error.category === 'storage_unavailable'
    && typeof error.details?.nextAction === 'string'
  ) {
    return error.details.nextAction;
  }
  return fallback;
}

/**
 * SPEC §9.1 fair-share pick (review P1): pending and due-retry are both
 * continuously-eligible classes; neither may starve the other while new
 * pending signals keep arriving. A persistent round-robin cursor (stored in
 * the existing reconciliation_cursor authority, so a worker restart does NOT
 * reset it to pending-priority) alternates service between the two classes —
 * each eligible class is served at least every other cycle, well inside the
 * 3-full-cycle bound. Single-eligible work is always served.
 *
 * The implementation is shared with OpenClaw's L3 automatic run
 * (`@principles/core/runtime` `pickDiagnosticianCandidate`); this file keeps no
 * second copy. Oldest pending diagnostician first; retry_wait candidates are
 * filtered to those whose backoff window has ELAPSED, so an old-but-still-
 * waiting task cannot starve a younger eligible one (review P1).
 */

/**
 * Run ONE bounded worker cycle for a canonical workspace. Never throws:
 * every failure becomes a structured degraded result with a nextAction.
 */
export async function runCodexWorkspaceWorkerCycle(options: CodexWorkerCycleOptions): Promise<CodexWorkerCycleResult> {
  const workspaceDir = path.resolve(options.workspaceDir);
  const logger = workerLogger(options.logger);
  const emitEvent = options.emitEvent ?? ((_event: string, _payload: string) => undefined);
  const base = { workspaceDir };
  const cycleStartedAt = new Date();

  // Step 1 — Workspace eligibility.
  if (!directoryExists(workspaceDir)) {
    return { ...base, mode: 'degraded', reason: 'workspace_missing', nextAction: 'The workspace directory no longer exists; remove it from the install manifest or restore it. No PD state was mutated.' };
  }

  const config = loadPdConfigForPlugin(workspaceDir);
  if (!config.ok) {
    const [first] = config.errors;
    return { ...base, mode: 'degraded', reason: `pd_config_invalid:${first?.reason ?? 'unknown'}`, nextAction: first?.nextAction ?? 'Repair .pd/config.yaml.' };
  }
  const { flags } = computeFeatureFlagsFromConfig(config.effective);
  if (flags['host.codex']?.enabled !== true) {
    // PRI-1264 review round (2026-11-18): an intentional CONFIG pause must
    // keep the liveness heartbeat alive — the worker process IS alive and
    // cycling, it is just deliberately idle. Without this heartbeat the
    // stall attribution reading this record (last-completed-cycle age —
    // originally the retired Companion's detector, now the `pd codex worker
    // --status` verdict and the Service Host health projection) read the
    // stale pre-pause record and reported a deliberately idle worker as
    // stalled — guidance no restart could ever fix, because the pause is
    // config-intentional. The workspace directory and config were already
    // proven readable above (CR-08 ordering), so the write is legitimate.
    writeLiveness(workspaceDir, {
      runningStage: 'paused',
      // Explicit null: a paused state has no in-flight stage, and the merge
      // must not leave the PRE-pause cycle's deadline behind.
      stageDeadline: null,
      lastCycleStartedAt: cycleStartedAt.toISOString(),
      lastCycleDriver: codexWorkerCycleDriver(),
    });
    // PRI-1063 (review fix): single-line flow mapping — see catch-up.ts.
    return { ...base, mode: 'paused', reason: 'host.codex_disabled', nextAction: 'Enable Codex PD behavior in the Workspace .pd/config.yaml — in the existing "features:" block set host.codex: {enabled: true} (one flat key, not nested).' };
  }

  // CR-08: liveness bookkeeping starts only after the workspace proved
  // eligible — writing into a missing workspace directory would fabricate it.
  writeLiveness(workspaceDir, {
    lastCycleStartedAt: cycleStartedAt.toISOString(),
    runningStage: 'catch_up',
    stageDeadline: new Date(cycleStartedAt.getTime() + LIVENESS_STAGE_DEADLINE_MS.catch_up).toISOString(),
    // PRI-1264: record WHO drove this cycle. `pd codex worker --status` reads
    // the marker so the Owner can tell a Service-Host-driven cycle (a bounded
    // worker spawned by the OS-scheduled Service Host, expected to recur on
    // its interval) from a manual one-shot — "registered" alone says nothing
    // about whether a driver is actually alive.
    lastCycleDriver: codexWorkerCycleDriver(),
  });

  const sourceMaterialAuthorization = createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  const consumerFlag = loadFeatureFlagFromConfig(workspaceDir, 'internalization_auto_consumer', { info: (m) => logger.info(m), warn: (m) => logger.warn(m) });

  // PRI-638 P1-C: the Diagnostician capability gate is resolved from the same
  // canonical authority the runtime factory uses. An Owner-disabled agent is
  // an intentional governance state: the worker must NOT pick pending tasks,
  // must NOT invoke any runner (provider calls = 0), must NOT report the
  // workspace degraded, and must keep catch-up / reconciliation / downstream
  // running. Pending tasks stay untouched and resume on a later cycle after
  // the Owner re-enables the agent.
  const capability = resolveDiagnosticianCapability(config.effective);
  const diagnosticianDisabled = !capability.available;

  // Step 2 — Catch-up transcript lag (SPEC §13: gated by the ingestion flag,
  // NOT by the consumer flag; catchUpCodexIngestion re-checks and returns a
  // zero-I/O skip when ingestion is off).
  const catchUp = await catchUpCodexIngestion({
    workspaceDir,
    env: options.env,
    now: options.now,
    port: options.port,
  });

  // Step 3 — Slice B idempotent reconciliation (always runs; creates no LLM work).
  const reconcile = await reconcileGovernanceContinuation({
    workspaceDir,
    codexConversationIngestionEnabled: flags.codex_conversation_ingestion?.enabled === true,
    // Legacy alias for an older installed host-runtime (P2 review).
    conversationIngestionEnabled: flags.codex_conversation_ingestion?.enabled === true,
  });

  // Steps 4–6 — execution authority: internalization_auto_consumer.
  let diagnostician: CodexWorkerCycleStepReport['diagnostician'] = null;
  // PRI-1274 (B1 / P1-3): filled by the waiting-task reconcile below.
  let targetEvidenceReconcile: TargetEvidenceReconcileReport | null = null;
  if (diagnosticianDisabled) {
    // PRI-638 P1-C: intentional governance pause. No candidate picking, no
    // provider call, no degraded mode. The rest of the cycle (downstream)
    // continues below; pending tasks resume once the Owner re-enables.
    diagnostician = {
      taskId: '',
      status: 'skipped',
      message: 'capability_disabled',
      nextAction: capability.available ? undefined : capability.nextAction,
    };
  } else if (!consumerFlag.enabled) {
    // paused: execution pause, NOT evidence freeze. Catch-up + reconcile
    // already ran above; manual CLI remains allowed (SPEC §13).
    // F9: settle the liveness record — the cycle ENDED here (paused), so the
    // in-flight `catch_up` stage and its deadline must not survive it.
    finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'paused' });
    return {
      ...base,
      mode: 'paused',
      reason: 'internalization_auto_consumer_disabled',
      nextAction: 'Automatic internalization execution is paused for this Workspace; manual commands remain available: pd diagnose, pd runtime internalization run-once.',
      report: { catchUp, reconcile, postProcessing: null, diagnostician: null, downstream: null },
    };
  } else {
    // Step 4 — expired-lease recovery sweep, then Step 5/6: at most one
    // Diagnostician task via the existing bridge lease/runner contract.
    // (Reached only when the Diagnostician capability is enabled AND the
    // consumer flag is on — an intentional capability pause never reaches
    // candidate picking or any provider call.)
    try {
      const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
      try {
        const sweep = await handle.stateManager.runRecoverySweep();
        if (sweep.recovered > 0 || sweep.errors.length > 0) {
          emitEvent('CODEX_WORKER_RECOVERY_SWEEP', JSON.stringify({ recovered: sweep.recovered, failed: sweep.errors.length }));
        }
        // PRI-1274 (B1 / P1-3): bounded waiting-task reconcile BEFORE picking
        // — catch-up (step 2) may have just delivered the target turn text,
        // and the picker's SQL excludes anything still waiting. Bounded work
        // over the existing task rows + the shared authorized-store probe;
        // no new queue, no scheduler, no scanning of general history.
        // PRI-1273 (A2): the probe is the consent-gated EXACT-turn read —
        // the flip CAS backfills the arrived evidence + evidenceClass onto
        // the SAME task, and a source-material denial reclassifies the task
        // to blocked_by_source_material_consent instead of waiting.
        // SPEC TD §2.2 ruling 4: the SAME consent ledger is read once more
        // right before the evidence write (the existing PRI-1283 R2 port), so
        // a revocation landing between the read and the write persists nothing.
        targetEvidenceReconcile = await reconcileWaitingTargetEvidenceTasks({
          stateManager: handle.stateManager,
          readTargetTurnEvidence: (sessionId, turnId) => readCodexTargetTurnEvidence(path.resolve(workspaceDir), sessionId, turnId),
          sourceMaterialAuthorization,
          hostKind: 'codex',
          nowIso: new Date().toISOString(),
        });
        if (targetEvidenceReconcile.flipped > 0 || targetEvidenceReconcile.blocked > 0 || targetEvidenceReconcile.errors.length > 0) {
          emitEvent('CODEX_WORKER_TARGET_EVIDENCE_RECONCILE', JSON.stringify(targetEvidenceReconcile));
        }
        const candidate = await pickDiagnosticianCandidate(handle.stateManager, options.diagnosticianCandidateLimit ?? DEFAULT_DIAG_CANDIDATE_LIMIT, new Date().toISOString());
        if (candidate !== null) {
          const stateDir = path.join(workspaceDir, '.state');
          let releaseBridge: (() => Promise<void>) | undefined;
          try {
            // SPEC-PD-PIPELINE-SPINE-001 §4.2 (PRI-1292 Phase 2A): ONE assembly
            // point for the five host collaborators. The trajectory reader and
            // the source-material gate share the SAME consent-ledger
            // authorization instance (previously two separate instances per
            // call). PRI-1233 / SPEC §9.2: this worker is where Stage A
            // actually runs for governance-admitted Codex pains; PRI-1265: the
            // Stage A gets the bound session's ORIGINAL turns from the
            // workspace's consent-tiered governance store.
            const hostDeps = resolveWorkspacePipelineHostDeps({
              workspaceDir,
              effectiveConfig: config.effective,
              sourceMaterialAuthorization,
              telemetryPersistenceFailureHandler: (detail) => {
                try {
                  emitEvent('CODEX_WORKER_CRITICAL_TELEMETRY_PERSIST_FAILED', detail);
                } catch {
                  // Telemetry persistence warnings must never fail the worker cycle.
                }
              },
            });
            const bridge = await createPainSignalBridge({
              workspaceDir,
              stateDir,
              ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir }),
              owner: WORKER_OWNER,
              effectiveConfig: config.effective,
              getEnvVar: (name: string) => process.env[name],
              intentDocReader: hostDeps.intentDocReader,
              trajectoryTurnReader: hostDeps.trajectoryTurnReader,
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
            // PRI-917 v0.3.3 review fix (P2-2): forward the parked-candidate
            // dispositions so the Owner sees the pending items instead of a bare
            // degraded status with no subject.
            const reuseReviewRequired = (executed.candidateOutcomes ?? [])
              .filter((outcome) => outcome.reason === 'reuse_review_required')
              .map((outcome) => outcome.candidateId);
            diagnostician = {
              taskId: candidate.taskId,
              status: executed.status,
              ...(executed.message !== undefined ? { message: executed.message.slice(0, 200) } : {}),
              ...(executed.errorCategory !== undefined ? { errorCategory: executed.errorCategory } : {}),
              ...(reuseReviewRequired.length > 0 ? { reuseReviewRequiredCandidateIds: reuseReviewRequired } : {}),
            };
            // The bridge stays cached per workspace (bounded: one per workspace
            // per worker process, exactly like the OpenClaw plugin host) — no
            // per-cycle dispose, so a concurrent cycle can never hit a disposed
            // bridge. The factory self-disposes losing concurrent constructions.
          } finally {
            await releaseBridge?.();
          }
        } else {
          // No eligible candidate, but a retry_wait task may still be inside
          // its backoff window — report it so the cycle is observable instead
          // of looking like "nothing pending" (review P1: head-of-line).
          const waiting = await handle.stateManager.listTasks({ taskKind: 'diagnostician', status: 'retry_wait', orderBy: 'updated_at_asc', limit: 1 });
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
      // F9: settle the liveness record — a degraded early return must not
      // leave a stale mid-stage runningStage behind.
      finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'degraded', reason });
      return {
        ...base,
        mode: 'degraded',
        reason,
        nextAction: workerCycleNextAction(error, 'Inspect the Workspace runtime profile and provider configuration; the task keeps its pending/retry state and no evidence was mutated.'),
        report: { catchUp, reconcile, postProcessing: null, diagnostician: null, downstream: null },
      };
    }
  }

  // Step 6b — SPEC-CODEX-PAIN-CLOSURE-001 CR-05 (SPEC §9.1): continue the
  // post-processing of SUCCEEDED diagnoses (candidates stuck before
  // admission/intake/seed — the original incident shape) without re-running
  // the diagnosis LLM. Runs in the SAME consumer-flag authority as fresh
  // diagnoses; every class (pending / due-retry / post-processing) is served
  // every cycle it has eligible work, so no class can starve another
  // (SPEC §9.1: each eligible class served within 3 full cycles).
  let postProcessing: CodexWorkerPostProcessingReport | null = null;
  writeLiveness(workspaceDir, { runningStage: 'post_processing', stageDeadline: new Date(Date.now() + LIVENESS_STAGE_DEADLINE_MS.post_processing).toISOString() });
  if (consumerFlag.enabled && !diagnosticianDisabled) {
    try {
      const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
      try {
        const { eligible: backlog, corrupt } = await handle.stateManager.listDiagnosisPostProcessingBacklog({ limit: DEFAULT_POST_PROCESSING_LIMIT });
        const { eligible: backlogAll, corrupt: corruptAll } = await handle.stateManager.listDiagnosisPostProcessingBacklog({ limit: 200 });
        const oldestCreatedAt = backlogAll[0]?.createdAt;
        const blocked: { candidateId: string; reason: string }[] = [];
        // SPEC review round-4 P1: corrupt admission_json rows are surfaced as a
        // candidate-level queryable blocker — never deleted, never eligible for
        // writes, never blocking healthy work (the scan filters via json_valid).
        for (const item of corruptAll) {
          blocked.push({ candidateId: item.candidateId, reason: 'admission_json_corrupt: repair or re-run the diagnosis (pd candidate show reports the unreadable disposition)' });
        }
        const resumedTaskIds = new Set<string>();
        if (backlog.length > 0) {
          const stateDir = path.join(workspaceDir, '.state');
          let releaseBridge: (() => Promise<void>) | undefined;
          try {
            // SPEC-PD-PIPELINE-SPINE-001 §4.2 (PRI-1292 Phase 2A): same single
            // assembly point as the diagnosis site above — PRI-1265 authorized
            // trajectory context, PRI-1283 R2 latest-consent gate, and the
            // SAME consent-ledger authorization instance for both.
            const hostDeps = resolveWorkspacePipelineHostDeps({
              workspaceDir,
              effectiveConfig: config.effective,
              sourceMaterialAuthorization,
              telemetryPersistenceFailureHandler: (detail) => {
                try {
                  emitEvent('CODEX_WORKER_CRITICAL_TELEMETRY_PERSIST_FAILED', detail);
                } catch {
                  // Telemetry persistence warnings must never fail the worker cycle.
                }
              },
            });
            const bridge = await createPainSignalBridge({
              workspaceDir,
              stateDir,
              ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir }),
              owner: WORKER_OWNER,
              effectiveConfig: config.effective,
              getEnvVar: (name: string) => process.env[name],
              intentDocReader: hostDeps.intentDocReader,
              trajectoryTurnReader: hostDeps.trajectoryTurnReader,
              sourceMaterialAuthorization: hostDeps.sourceMaterialAuthorization,
              // PRI-939 Option A: allowlisted runner/bridge events persist to
              // the workspace sink instead of the unsubscribed singleton.
              telemetrySink: hostDeps.telemetrySink,
              // SPEC §9.6: lazy probe — automatic_hook backlog resumes honor
              // the Workspace authorization too.
              isAutoPainSubmissionAuthorized: hostDeps.isAutoPainSubmissionAuthorized,
            }, (release) => { releaseBridge = release; });
            for (const item of backlog) {
              const resumed = await bridge.resumeSucceededDiagnosisPostProcessing({ taskId: item.taskId });
              if (resumed.status === 'resumed') {
                resumedTaskIds.add(item.taskId);
              } else if (resumed.status === 'blocked') {
                blocked.push({ candidateId: item.candidateId, reason: resumed.reason ?? 'blocked' });
              }
              for (const skip of resumed.skipped ?? []) blocked.push(skip);
            }
          } finally {
            await releaseBridge?.();
          }
        }
        postProcessing = {
          resumedTaskIds: [...resumedTaskIds],
          processedCount: backlog.length,
          remainingCount: Math.max(0, backlogAll.length - backlog.length),
          oldestAgeMs: oldestCreatedAt !== undefined ? Math.max(0, Date.now() - Date.parse(oldestCreatedAt)) : null,
          blocked,
        };
        if (corrupt.length > 0) {
          emitEvent('CODEX_WORKER_ADMISSION_CORRUPT', JSON.stringify({ candidateIds: corruptAll.map((c) => c.candidateId) }));
        }
        if (backlog.length > 0) {
          emitEvent('CODEX_WORKER_POST_PROCESSING', JSON.stringify(postProcessing));
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
      const reason = `post_processing_continuation_failed:${detail}`;
      finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'degraded', reason });
      return {
        ...base,
        mode: 'degraded',
        reason,
        nextAction: workerCycleNextAction(error, 'Inspect the workspace state.db principle_candidates/tasks; the worker retries automatically on the next cycle.'),
        report: { catchUp, reconcile, postProcessing: null, diagnostician, downstream: null, ...(targetEvidenceReconcile !== null ? { targetEvidenceReconcile } : {}) },
      };
    }
  }

  // Step 7 — ONE bounded downstream consumer cycle via the shared executor
  // (same implementation the OpenClaw auto-consumer runs).
  // PRI-634-F R2: persist the Codex tool declaration (workspace provenance
  // for host-neutral consumers) and thread the registry into the cycle so
  // activation-gate replay resolves Codex tool semantics (Bash, not bash).
  const declared = saveHostToolDeclaration(workspaceDir, {
    version: HOST_TOOL_DECLARATION_VERSION,
    hostKind: 'codex',
    mappings: CODEX_TOOL_SEMANTIC_MAPPINGS,
    declaredAt: new Date().toISOString(),
  });
  if (!declared.ok) {
    logger.warn?.(`[PD:CodexWorker] Failed to persist Codex tool declaration: ${declared.reason} — host-neutral consumers will not find it (rc-9)`);
    // CodeRabbit CR-2 (PRI-813): creating activations while the Codex
    // declaration is absent would let promotion fall back to the OpenClaw
    // liveness contract (host_tool_declaration_missing → OpenClaw default)
    // and falsely pass host-liveness checks for a Codex activation. Degrade
    // this cycle instead; the next cycle retries the declaration first.
    const reason = `host_tool_declaration_persist_failed:${declared.reason}`;
    finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'degraded', reason });
    return {
      ...base,
      mode: 'degraded',
      reason,
      nextAction: 'Repair Codex host declaration persistence (.pd/host-tool-semantics/codex.json) before running the downstream internalization cycle; the worker retries automatically on the next cycle.',
      report: { catchUp, reconcile, postProcessing: null, diagnostician, downstream: null },
    };
  }
  writeLiveness(workspaceDir, { runningStage: 'downstream_cycle', stageDeadline: new Date(Date.now() + LIVENESS_STAGE_DEADLINE_MS.downstream_cycle).toISOString() });
  const downstream = await runInternalizationConsumerCycle(workspaceDir, {
    owner: WORKER_OWNER,
    logLabel: 'CodexWorker',
    logger,
    emitEvent,
    behaviorEvidence: createWorkspaceBehaviorEvidencePort(workspaceDir, CODEX_TOOL_SEMANTICS),
    trustedFacts: createCodexArtificerTrustedFactsPort(),
    toolSemantics: CODEX_TOOL_SEMANTICS,
    // PRI-741: artificer generation gets the Codex host projection
    // (Bash/apply_patch — evidence-bound, intentionally sparse).
    hostKinds: ['codex'],
    // No hostToolCatalog: PD has not declared a Codex tool catalog; a wrong
    // (OpenClaw) catalog would be worse than none (PRI-630 follow-up).
  });

  // Step 8 (SPEC v0.3.1 §2) — bounded Stage-2 correction review, after downstream:
  // the Diagnostician has already run, so this step cannot starve it. ≤2
  // candidates, ≤60s aggregate, single 60s classification timeout.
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
    ...(options.stage2AggregateBudgetMs !== undefined ? { aggregateBudgetMs: options.stage2AggregateBudgetMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    onEvent: emitEvent,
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
    emitEvent('IDLE_AUDIT_AUDITOR_UNAVAILABLE', JSON.stringify({ reason: idleResolution.reason, readiness: idleResolution.readiness }));
  }
  const idleAudit = await runIdleTurnAuditCycle({
    workspaceDir,
    auditor: idleAuditor,
  });

  // Aggregated mode: degraded overrides all (review P1).  Any component
  // degrading — catch-up, reconciliation, diagnostician or downstream —
  // surfaces the workspace as degraded, with the highest-priority reason.
  // A lease_conflict diagnostician failure is contention, not degradation:
  // another consumer owns the task, which is normal operation.
  const degradedReason: string | undefined
    = catchUp.status === 'degraded' ? `catch_up:${catchUp.remainingLagRollouts[0] ?? 'unknown'}`
    : !reconcile.ok ? `reconcile:${reconcile.reason ?? 'failed'}`
    : diagnostician?.status === 'failed' && diagnostician.errorCategory !== 'lease_conflict' ? `diagnostician_failed:${diagnostician.message ?? 'max_attempts_exceeded'}`
    : diagnostician?.status === 'degraded' ? `diagnostician_degraded:${diagnostician.message ?? 'unknown'}`
    : downstream.skipReason === 'runtime_config_error' || downstream.skipReason === 'cycle_error' || downstream.skipReason === 'config_malformed' ? `downstream:${downstream.skipReason}`
    : !stage2.ok ? `stage2:${stage2.reason ?? 'failed'}`
    : undefined;
  writeLiveness(workspaceDir, {
    runningStage: null,
    stageDeadline: null,
    lastCycleCompletedAt: new Date().toISOString(),
    lastCycleDurationMs: Date.now() - cycleStartedAt.getTime(),
    lastCycleMode: degradedReason !== undefined ? 'degraded' : 'ready',
    // PRI-1264: driver of the last COMPLETED cycle — the stall verdict reads
    // this so a no_recent_cycle report names WHO stopped driving.
    lastCycleDriver: codexWorkerCycleDriver(),
    ...(degradedReason !== undefined ? { lastDegradedReason: degradedReason } : {}),
    ...invocationIdLivenessPatch(),
  });
  // Optional optimization is outside the outcome/heartbeat calculation.
  // An eligible one-shot worker awaits only its bounded tail, so a late model
  // response cannot strand the main cycle or degrade liveness.
  if (flags.correction_observer?.enabled === true) {
    const stateDir = path.join(workspaceDir, '.state');
    try {
      await runCorrectionObserverOptimizationCycle({
        workspaceDir,
        stateDir,
        hostKind: 'codex',
        logger,
        openTrajectory: () => openGovernanceCorrectionTrajectory({
          workspaceDir, hostKind: 'codex', sourceMaterialAuthorization,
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
    ...(degradedReason !== undefined ? { reason: degradedReason, nextAction: 'Inspect the Workspace .pd/config.yaml runtime profile and the per-step report above; the worker retries automatically on the next cycle.' } : {}),
    report: { catchUp, reconcile, postProcessing, diagnostician, downstream, ...(targetEvidenceReconcile !== null ? { targetEvidenceReconcile } : {}), stage2, idleAudit },
  };
}

export interface CodexWorkerStatusEvaluation {
  readonly mode: CodexWorkerMode;
  readonly reason?: string;
  readonly nextAction?: string;
}

// Slice D (PRI-625): the mode authority moved to host-runtime so the CLI and
// Console §15 health surfaces share ONE semantics with the worker. Re-exported
// here for compatibility with every existing importer.
export { computeCodexWorkerStatusMode } from '@principles/host-runtime';
