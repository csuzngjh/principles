/**
 * Shared host-neutral internalization consumer cycle (PRI-624 Slice C).
 *
 * Extracted verbatim from openclaw-plugin's
 * `internalization-auto-consumer-service.ts` `runConsumerCycle` so that the
 * OpenClaw auto-consumer scheduler and the Service-Host-spawned workspace
 * workers call
 * ONE downstream execution implementation (SPEC §13: "reusing existing
 * downstream consumer logic" — no host worker may copy it):
 *
 *   flag gate → config/runtime config → state handle → orchestrator(dryRun)
 *   → queue read model → consumer decision → wakeOnce loop → adapter
 *   → runner construction (dreamer…rollout_reviewer) → runner.run
 *   → commit proposal → finally: recovery sweep + reconciliation budget
 *
 * The lease is acquired INSIDE runner.run by the Runtime lease manager
 * (persisted in `<workspace>/.pd/state.db`, cross-process safe) — this cycle
 * never leases by itself, so two schedulers (OpenClaw + Service Host worker)
 * racing on
 * one workspace converge to exactly-once execution via lease_conflict.
 *
 * Hosts inject: a logger, a structured-event sink, their tool catalog, and an
 * env getter. Everything else is the existing production path.
 */
import {
  createRuntimeStateHandle,
  sourceRuleWorkerRuntime,
  InternalizationOrchestrator,
  buildArtificerHostSemanticContext,
  // PRI-1301: 六种 Peer Runner 与 Default<X>Validator 的 executor 专用导入
  // 已随执行器本体迁往 ./internalization-task-executor.js。
  PiAiRuntimeAdapter,
  L2AgentLoopAdapter,
  buildL2PrincipleReaderFromLedger,
  storeEmitter,
  resolveRuntimeConfigFromPdConfig,
  resolveRuntimeConfigForAgent,
  AGENT_NAME_FOR_TASK_KIND,
  isRuntimeConfigError,
  type RuntimeConfigResult,
  type RuntimeConfigError,
  computeConsumerDecision, ownerBriefAdapterConfig,
  FULL_CHAIN_CONSUMER_RUNNER_KINDS,
  DEFAULT_CONSUMER_RUNNER_KINDS,
  InternalizationQueueReadModel,
  MVP_CORE_TASK_KINDS,
  SqliteConnection,
  SqliteReconciliationCursorStore,
  SUCCEEDED_TRANSITIONS_SCOPE,
  // PRI-714: resolve outputLanguage from the same effective config the
  // runners already receive (EP-07: canonical resolved value, not raw input).
  resolveOutputLanguage,
  hydratePITaskRecord,
  preflightArtificerOwnerEvidence,
  preflightArtificerIntentBasis,
  consumeSourceFaultBackoffSkip,
  advanceSourceFaultBackoff,
  type PDRuntimeAdapter,
  type RuntimeStateManager,
  type WakeOnceResult,
  type ToolSemanticRegistry,
  type BehaviorEvidencePort,
  type ArtificerEvidencePreflightVerdict,
  type ArtificerTrustedFactsPort,
} from '@principles/core/runtime';
import { loadLedger } from '@principles/core/principle-tree-ledger';
import { PrincipleTreeLedgerAdapter } from '@principles/core/runtime';
import { loadPdConfigForPlugin, loadFeatureFlagFromConfig } from './pd-config.js';
import { createEvaluatorRepairDeps, createRolloutGovernanceDeps, type ConsumerGovernanceLogger } from './internalization-consumer-governance.js';
// PRI-1301: 单步 Runner 执行器唯一权威实现 (PRI-1293 Phase 2B 收编本体)
// 独立成模块 — 本 cycle 只做选择/调度/装配, 构造执行经同一入口。
import { executePrivateSourceArtificer, executeSelectedInternalizationTask, type ExecuteSelectedInternalizationTaskInput } from './internalization-task-executor.js';
import { scanOwnerBriefs } from './owner-brief.js';
import { scanPolicyRefinementTriggers } from './policy-refinement-scan.js';
import { scanDeclarationAudits } from './declaration-audit-scan.js';
import { syncPolicyChallengerCandidates } from './rule-policy-challenger.js';
import { WorkspaceTelemetryEmitter } from './workspace-telemetry-emitter.js';
import { createWorkspaceSourceRuleEvidence,sourceToolCallForPrivatePolicy } from './workspace-source-rule-evidence.js';
import { createConsentLedgerSourceMaterialAuthorization } from './source-material-authorization.js';

/** Structural logger port — OpenClaw PluginLogger and worker loggers satisfy this. */
export interface ConsumerCycleLogger extends ConsumerGovernanceLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
}

export interface ConsumerHostToolCatalog {
  readonly readOnlyTools: readonly string[];
  readonly writeTools: readonly string[];
}

type RuleWorkerAdvance = Parameters<typeof sourceRuleWorkerRuntime.advance>[0];
type IndependentNativeRuleEvidenceReader = RuleWorkerAdvance['evidence'];
type SourceRuleAssociationFact = Parameters<RuleWorkerAdvance['qualify']>[0];

export interface InternalizationConsumerCyclePorts {
  /**
   * Runner-owner label recorded on leases. The current workspace-worker
   * identity is 'service-host-worker'.
   */
  readonly owner: string;
  readonly logger: ConsumerCycleLogger;
  /** Structured event sink (OpenClaw: SystemLogger.log; worker: its own log). */
  readonly emitEvent: (event: string, payloadJson: string) => void;
  /**
   * Host-declared runtime-authoritative tool catalog (evaluator; PRI-630).
   * Optional: hosts that have not declared a catalog (Codex as of PRI-624)
   * omit it and the evaluator keeps its pre-catalog behavior — a wrong-host
   * catalog would be worse than none.
   */
  readonly hostToolCatalog?: ConsumerHostToolCatalog;
  /**
   * PRI-634-F: host-declared ToolSemanticRegistry (raw tool name → canonical
   * kind). Threaded into the activation gate (RuleHostWriter) and its
   * gateDeps so sandbox replay resolves tool semantics IDENTICALLY to the
   * host's production gate (replay/production input parity). Optional:
   * hosts that have not declared semantics keep core-baseline behavior.
   */
  readonly toolSemantics?: ToolSemanticRegistry;
  /**
   * PRI-741: host kind label(s) for the artificer's HOST SEMANTIC CONTEXT
   * block (e.g. ['openclaw']). Only meaningful together with `toolSemantics`;
   * omitted → the artificer prompt is built without host context.
   */
  readonly hostKinds?: readonly string[];
  /**
   * PRI-982 (SPEC-PD-IAER-001 FR-02/FR-03): host-injected Owner evidence
   * assembly for code_tool_hook artificer tasks. The production
   * implementation (openclaw-plugin) wraps `BehaviorExamplePackAssembler`;
   * hosts that cannot assemble evidence (Codex worker as of PRI-982) omit it.
   * Absent port + a code-channel task degrades OBSERVABLY
   * (evidence_source_unavailable) and the task STAYS PENDING — a host
   * assembly gap must never read as "Owner has not labeled" (SPEC §6.2),
   * and the runner is never constructed evidence-less.
   */
  readonly behaviorEvidence?: BehaviorEvidencePort;
  /**
   * SPEC-RULECODE-QUALITY-001 A1 (PRI-995): host-injected trusted-facts port
   * for the artificer intent-basis preflight (SPEC 8.3 seam). Optional:
   * absent + a scribe-declared required fact degrades OBSERVABLY
   * (trusted_fact_provider_absent needs_human_review) and the runner is
   * never constructed — a host capability gap never reads as an Owner fault
   * or a transient error.
   */
  readonly trustedFacts?: ArtificerTrustedFactsPort;
  /** Workspace-owned vetted provider. Missing provenance never enrolls this lane. */
  readonly sourceRuleEvidence?: IndependentNativeRuleEvidenceReader & {
    readonly draftQuality: (fact:SourceRuleAssociationFact)=>ReturnType<RuleWorkerAdvance['qualify']>;
  };
  /** Log label used in human log prefixes ('AutoConsumer' | 'CodexWorker' | …). */
  readonly logLabel: string;
  readonly envGetter?: (name: string) => string | undefined;
}

export interface InternalizationConsumerCycleOutcome {
  readonly ran: boolean;
  readonly skipReason?: string;
  readonly taskId?: string;
  readonly taskKind?: string;
  readonly runStatus?: 'succeeded' | 'failed' | 'retried' | 'waiting';
  /**
   * SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §4: the failure category of
   * the executed task (absent on success/skip). The host scheduler uses it to
   * distinguish a provider rate limit from ordinary work.
   */
  readonly errorCategory?: string;
  /**
   * Facts the adaptive scheduler needs, observed by THIS cycle. A cycle that
   * never reached the queue snapshot (disabled flag, malformed config) reports
   * zeros — it genuinely observed nothing.
   *
   * `recovered` is filled by the finally-block recovery sweep, which runs after
   * the return value is constructed; the object is intentionally mutated before
   * the promise settles so the caller sees the sweep result.
   */
  readonly signals: InternalizationConsumerCycleSignals;
}

export interface InternalizationConsumerCycleSignals {
  readonly readyQueueDepth: number;
  readonly retryQueueDepth: number;
  readonly oldestReadyAgeMs: number | null;
  readonly recovered: number;
}

function getNextActionForError(category?: string): string {
  if (category === 'lease_conflict') {
    return 'Retry later or check for concurrent worker processes.';
  }
  if (category === 'timeout') {
    return 'Check model provider service status/latency, or increase timeout settings in .pd/config.yaml.';
  }
  if (category === 'cancelled') {
    return 'Re-enqueue or restart the task if it was cancelled by mistake.';
  }
  if (category === 'output_invalid') {
    return 'Verify if model outputs conform to expected schema and adjust prompt or validation templates if needed.';
  }
  if (category === 'input_invalid') {
    return 'Check predecessor task outputs and database integrity for malformed input references.';
  }
  if (category === 'max_attempts_exceeded') {
    return 'Investigate persistent failures, correct the root issue, and clear last_error or reset attempt count.';
  }
  return 'Run: pd runtime internalization run-once --runner dreamer --runtime config --json to isolate the failure.';
}

/**
 * PRI-554: safe per-cycle expired-lease recovery sweep.
 * - sweep 失败不阻塞 consumer cycle (下轮再试); 显式留痕
 *   INTERNALIZATION_CONSUMER_RECOVER_FAILED (rc-9)。
 */
async function safeRunRecoverySweep(
  stateManager: RuntimeStateManager,
  ports: InternalizationConsumerCyclePorts,
): Promise<number> {
  const { logger, emitEvent, logLabel } = ports;
  try {
    const sweep = await stateManager.runRecoverySweep();
    if (sweep.recovered > 0 || sweep.errors.length > 0) {
      emitEvent('INTERNALIZATION_CONSUMER_RECOVERED', JSON.stringify({
        recovered: sweep.recovered,
        failed: sweep.errors.length,
        errors: sweep.errors,
      }));
      logger.info(
        `[PD:${logLabel}] Recovery sweep: recovered=${sweep.recovered} failed=${sweep.errors.length}`,
      );
    }
    return sweep.recovered;
  } catch (sweepErr) {
    emitEvent('INTERNALIZATION_CONSUMER_RECOVER_FAILED', String(sweepErr));
    logger.warn(`[PD:${logLabel}] Recovery sweep failed: ${String(sweepErr)}`);
    return 0;
  }
}

/**
 * A (crash window / 最终复核): bounded + fair + restart-durable 的
 * succeeded-transition reconciliation 预算。
 * - ASC 稳定全序 (SQL ORDER BY updated_at, task_id) + 独占元组游标;
 * - 每周期 RECONCILIATION_BUDGET 条,扫到尾部 wrap-around 重置;
 * - 游标持久化于 state.db reconciliation_cursor — restart 后继续;
 * - P1: 任何 reconcile_error 显式留痕 (不依赖 recovered>0)。
 */
const RECONCILIATION_BUDGET = 5;

/**
 * PRI-954 (F10) oldest-ready-stage-first ordering. Returns the configured
 * runner kinds reordered to start at the stage that owns the globally oldest
 * ready task (by `createdAt`); later stages keep their relative priority
 * order, so dependency order inside one stage scan is untouched. Tasks
 * without a readable createdAt sort last for ordering purposes (their stage
 * keeps the default position) — unknown age never jumps the queue.
 */
export function orderKindsByOldestReadyStage<T extends string>(
  runnerKinds: readonly T[],
  readyTasks: readonly { taskKind: T; createdAt?: string }[],
): T[] {
  if (runnerKinds.length <= 1 || readyTasks.length === 0) return [...runnerKinds];
  const priorityIndex = new Map<T, number>(runnerKinds.map((k, i) => [k, i] as const));
  let oldest: { taskKind: T; createdAt: string; index: number } | null = null;
  for (const task of readyTasks) {
    if (typeof task.createdAt !== 'string' || task.createdAt.length === 0) continue;
    const index = priorityIndex.get(task.taskKind);
    if (index === undefined) continue; // stage outside this consumer's scope
    if (
      oldest === null ||
      task.createdAt < oldest.createdAt ||
      (task.createdAt === oldest.createdAt && index < oldest.index)
    ) {
      oldest = { taskKind: task.taskKind, createdAt: task.createdAt, index };
    }
  }
  const startKind = oldest?.taskKind;
  const startIndex = startKind !== undefined ? runnerKinds.indexOf(startKind) : -1;
  if (startIndex <= 0) return [...runnerKinds];
  return [...runnerKinds.slice(startIndex), ...runnerKinds.slice(0, startIndex)];
}

/**
 * SPEC §4: age of the oldest ready task, or null when no row carries a usable
 * createdAt. Unknown age must never be reported as 0 (that would make a stalled
 * queue look fresh and suppress the overload branch).
 */
export function oldestReadyAgeMs(
  readyTasks: readonly { createdAt?: string }[],
  nowMs: number,
): number | null {
  let oldestMs: number | null = null;
  for (const task of readyTasks) {
    if (typeof task.createdAt !== 'string' || task.createdAt.length === 0) continue;
    const parsed = Date.parse(task.createdAt);
    if (!Number.isFinite(parsed)) continue;
    if (oldestMs === null || parsed < oldestMs) oldestMs = parsed;
  }
  if (oldestMs === null) return null;
  return Math.max(0, nowMs - oldestMs);
}

const PENDING_IDENTITY_ROLLOUT_SCOPE = 'pending-identity-prompt-reconcile';
const PENDING_IDENTITY_ROLLOUT_BATCH = 8;

/**
 * SPEC-PD-EVIDENCE-RECOVERY-001 FR-03 / FR-06 (Round 2 #1): bounded,
 * cursor-paged, zero-LLM reopen for rollout_reviewer tasks parked strictly on
 * missing principle identity (`pi_metadata.humanReviewContext.reasonCode ===
 * 'rollout_dispatch_refused'` with `detail === 'missing'`, or
 * `prompt_target_principle_missing`).
 *
 * - Hydrates via real `hydratePITaskRecord` (reads `pi_metadata.humanReviewContext`).
 * - Skips active (unexpired) leases; clears expired leases atomically inside CAS.
 * - Verifies resolved canonical principle is STILL eligible (`candidate`/`probation`/`active`).
 * - Preserves `completionIntent` so dispatch proceeds with zero LLM replay.
 * - Advances a durable `SqliteReconciliationCursorStore` cursor across pages so
 *   unresolved early rows never starve later resolvable rows.
 */
async function reconcilePendingIdentityRollouts(
  workspaceDir: string,
  stateManager: RuntimeStateManager,
  ports: InternalizationConsumerCyclePorts,
): Promise<number> {
  const { logger, emitEvent, logLabel } = ports;
  let reopened = 0;
  try {
    const conn = stateManager.connection;
    const db = conn.getDb();
    const cursors = new SqliteReconciliationCursorStore(conn);
    const cursor = cursors.get(PENDING_IDENTITY_ROLLOUT_SCOPE);
    const rawRows = db.prepare(`
      SELECT task_id, updated_at
      FROM tasks
      WHERE task_kind = 'rollout_reviewer'
        AND status = 'needs_human_review'
        AND (updated_at > ? OR (updated_at = ? AND task_id > ?))
      ORDER BY updated_at ASC, task_id ASC
      LIMIT ?
    `).all(
      cursor?.lastUpdatedAt ?? '',
      cursor?.lastUpdatedAt ?? '',
      cursor?.lastTaskId ?? '',
      PENDING_IDENTITY_ROLLOUT_BATCH,
    ) as { task_id: string; updated_at: string }[];

    if (rawRows.length === 0) {
      if (cursor !== null) cursors.clear(PENDING_IDENTITY_ROLLOUT_SCOPE);
      return 0;
    }

    const ledger = new PrincipleTreeLedgerAdapter({ stateDir: `${workspaceDir}/.state` });
    const ledgerAvailable = ledger.isAvailable();
    const nowMs = Date.now();

    for (const row of rawRows) {
      if (!ledgerAvailable) break;
      const task = await stateManager.getTask(row.task_id);
      if (!task || task.status !== 'needs_human_review' || !task.diagnosticJson) continue;

      // Active (unexpired) lease: another worker owns this task right now — skip.
      const leaseExpiryMs = task.leaseExpiresAt ? Date.parse(task.leaseExpiresAt) : Number.NaN;
      const hasActiveLease = Boolean(task.leaseOwner) && Number.isFinite(leaseExpiryMs) && leaseExpiryMs > nowMs;
      if (hasActiveLease) continue;

      const piTask = hydratePITaskRecord(task);
      if (!piTask) continue;

      const hr = piTask.humanReviewContext;
      const isIdentityMissing =
        (hr?.reasonCode === 'rollout_dispatch_refused' && hr.detail === 'missing') ||
        hr?.reasonCode === 'prompt_target_principle_missing';
      if (!isIdentityMissing) continue;

      // Only reopen tasks whose pending rollout approval intent is still intact.
      if (piTask.completionIntent?.decision !== 'approve_rollout' || piTask.completionIntent.status !== 'pending') {
        continue;
      }

      const candidateId = piTask.correlationId;
      if (typeof candidateId !== 'string' || candidateId.trim().length === 0) continue;

      const candidate = await stateManager.getCandidate(candidateId);
      const effectiveKind = candidate?.rawRecommendationKind ?? (piTask.channel === 'prompt' ? 'prompt' : undefined);
      const resolution = ledger.resolveCandidatePrincipleIdentity(candidateId, effectiveKind);
      if (resolution.status !== 'resolved') continue;

      // Target principle must still be in an active/eligible lifecycle state.
      const eligibility = ledger.getCanonicalPrincipleEligibility(resolution.principleId);
      if (!eligibility.eligible) continue;

      const updated = await stateManager.updateTaskIfDiagnosticJsonUnchanged(
        task.taskId,
        task.diagnosticJson,
        {
          status: 'pending',
          leaseOwner: null,
          leaseExpiresAt: null,
        },
        {
          expectedStatus: 'needs_human_review',
          expectedLeaseOwner: task.leaseOwner ?? null,
          expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
          expectedAttemptCount: task.attemptCount,
          transitionAuthority: 'machine_evidence_reopen',
        },
      );
      if (updated !== null) {
        reopened += 1;
        emitEvent('INTERNALIZATION_CONSUMER_IDENTITY_REOPENED', JSON.stringify({
          scope: PENDING_IDENTITY_ROLLOUT_SCOPE,
          taskId: task.taskId,
          candidateId,
          principleId: resolution.principleId,
          clearedExpiredLease: Boolean(task.leaseOwner || task.leaseExpiresAt),
        }));
        logger.info(`[PD:${logLabel}] Reopened rollout task ${task.taskId} via machine_evidence_reopen (principle ${resolution.principleId}).`);
      }
    }

    if (rawRows.length < PENDING_IDENTITY_ROLLOUT_BATCH) {
      if (cursor !== null) cursors.clear(PENDING_IDENTITY_ROLLOUT_SCOPE);
    } else {
      const last = rawRows.at(-1);
      if (last !== undefined) {
        cursors.set(PENDING_IDENTITY_ROLLOUT_SCOPE, { lastUpdatedAt: last.updated_at, lastTaskId: last.task_id });
      }
    }
  } catch (err) {
    logger.warn(`[PD:${logLabel}] Pending-identity rollout reconcile failed: ${String(err)}`);
  }
  return reopened;
}

async function runReconciliationBudget(
  workspaceDir: string,
  orchestrator: InternalizationOrchestrator,
  ports: InternalizationConsumerCyclePorts,
): Promise<void> {
  const { logger, emitEvent, logLabel } = ports;
  try {
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: false });
    try {
      const cursorStore = new SqliteReconciliationCursorStore(conn);
      const stored = cursorStore.get(SUCCEEDED_TRANSITIONS_SCOPE);
      const recon = await orchestrator.reconcileSucceededTransitions({
        limit: RECONCILIATION_BUDGET,
        cursor: stored ? { updatedAt: stored.lastUpdatedAt, taskId: stored.lastTaskId } : undefined,
        logger: { info: (msg: string) => logger.info(msg) },
      });
      if (recon.wrappedAround) {
        cursorStore.clear(SUCCEEDED_TRANSITIONS_SCOPE);
      } else {
        cursorStore.set(SUCCEEDED_TRANSITIONS_SCOPE, recon.nextCursor);
      }

      const errors = recon.outcomes.filter((o) => o.decision.startsWith('reconcile_error'));
      // PRI-1293 R6: fail-closed 错误类别 (血缘拒绝/并发冲突/完整性冲突/
      // repair reopen 失败/元数据损坏) 的完整排障信息必须进遥测 — 不得
      // 只留下 blocked 计数而静默丢弃拒绝原因。
      const REFUSAL_DECISIONS = new Set([
        'lineage_refused', 'concurrent_modification', 'successor_integrity_conflict',
        'successor_id_conflict', 'revision_reopen_failed', 'invalid_task_metadata',
        'source_correction_reopen_failed',
      ]);
      const refusals = recon.outcomes.filter((o) => REFUSAL_DECISIONS.has(o.decision));
      if (recon.recovered > 0 || errors.length > 0 || refusals.length > 0) {
        emitEvent('INTERNALIZATION_CONSUMER_RECONCILED', JSON.stringify({
          scanned: recon.scanned,
          recovered: recon.recovered,
          alreadyMaterialized: recon.alreadyMaterialized,
          blocked: recon.blocked,
          wrappedAround: recon.wrappedAround,
          recoveries: recon.outcomes.filter((o) => o.decision === 'successor_created' || o.decision.includes('reopened')),
          // P1 (最终复核): per-task 错误显式可观测 — 即使 recovered=0
          errors,
          refusals,
        }));
        logger.info(`[PD:${logLabel}] Reconciliation: recovered=${recon.recovered} errors=${errors.length} wrapped=${recon.wrappedAround}`);
      }
    } finally {
      try { conn.close(); } catch { /* best-effort */ }
    }
  } catch (reconErr) {
    // reconciliation 失败不阻塞周期 (下轮再试);显式留痕 (rc-9)
    emitEvent('INTERNALIZATION_CONSUMER_RECONCILE_FAILED', String(reconErr));
    logger.warn(`[PD:${logLabel}] Succeeded-transition reconciliation failed: ${String(reconErr)}`);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// PRI-1293 Phase 2B / PRI-1301 — 共享单步 Runner 执行器已独立成模块
// (SPEC-PD-PIPELINE-SPINE-001 §3.5): 六种 Peer Runner 构造+执行的唯一权威
// 实现见 `./internalization-task-executor.js` (纯移动, 逐字等价)。
// 本文件保留 consumer cycle 职责 — 任务发现/选择/调度、per-kind runtime
// profile 解析、adapter/L2 路由、preflight、输入装配、后继提交、恢复
// sweep 与 reconciliation 预算; Runner 构造本体不在这里。
// ════════════════════════════════════════════════════════════════════════════

/**
 * Run ONE bounded consumer cycle for a workspace. At most one downstream task
 * is leased and executed per cycle (DEFAULT_CONSUMER_MAX_TASKS_PER_CYCLE=1);
 * backlog converges over repeated cycles and never starves reconciliation
 * (bounded budget in the finally block).
 *
 * SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §4: the outcome now carries
 * the queue facts the NEXT scheduling decision needs. They are collected in a
 * single object that the inner cycle mutates, so the recovery sweep (finally
 * block, after the return value is built) is still visible to the caller.
 */
function createConsumerPiAiAdapter(
  runtime: Exclude<RuntimeConfigResult, RuntimeConfigError>,
  workspaceDir: string,
  options: { taskKind?: string; emitEvent?: InternalizationConsumerCyclePorts['emitEvent'] } = {},
): PDRuntimeAdapter {
  const adapterOptions = {
    provider: runtime.provider ?? 'openai',
    model: runtime.model ?? 'gpt-4o',
    apiKeyEnv: runtime.apiKeyEnv ?? 'OPENAI_API_KEY',
    maxRetries: runtime.maxRetries,
    maxTokens: runtime.maxTokens,
    timeoutMs: runtime.timeoutMs,
    baseUrl: runtime.baseUrl,
    workspace: workspaceDir,
    runtimeProfileId: runtime.runtimeProfileId,
    fallbackProfiles: runtime.fallbackProfiles,
    onProfileFailover: (event: unknown) => options.emitEvent?.('INTERNALIZATION_RUNTIME_PROFILE_ATTEMPT', JSON.stringify(event)),
    // PRI-758: profile reasoning level rides to pi-ai (thinking control
    // for always-thinking zai models, e.g. glm-5.3-flash).
    ...(runtime.reasoning !== undefined ? { reasoning: runtime.reasoning } : {}),
    ...(runtime.outputPathStrategy !== undefined ? { outputPathStrategy: runtime.outputPathStrategy } : {}),
    // PRI-633: profile systemPrompt rides as the append layer.
    ...(runtime.systemPrompt ? { systemPrompt: runtime.systemPrompt } : {}),
  };
  return new PiAiRuntimeAdapter(options.taskKind === 'owner_brief' ? ownerBriefAdapterConfig(adapterOptions) : adapterOptions);
}

export async function runInternalizationConsumerCycle(
  workspaceDir: string,
  ports: InternalizationConsumerCyclePorts,
): Promise<InternalizationConsumerCycleOutcome> {
  const signals: { readyQueueDepth: number; retryQueueDepth: number; oldestReadyAgeMs: number | null; recovered: number } = {
    readyQueueDepth: 0,
    retryQueueDepth: 0,
    oldestReadyAgeMs: null,
    recovered: 0,
  };
  // eslint-disable-next-line @typescript-eslint/no-use-before-define -- the wrapper is the public entry point; the inner cycle is declared below so the exported surface reads first
  const outcome = await executeConsumerCycle(workspaceDir, ports, signals);
  return { ...outcome, signals };
}

async function executeConsumerCycle(
  workspaceDir: string,
  ports: InternalizationConsumerCyclePorts,
  signals: { readyQueueDepth: number; retryQueueDepth: number; oldestReadyAgeMs: number | null; recovered: number },
): Promise<Omit<InternalizationConsumerCycleOutcome, 'signals'>> {
  const { logger, emitEvent, logLabel, owner } = ports;
  const {hostToolCatalog, toolSemantics} = ports;
  // PRI-741: artificer host semantic projection — built once from the SAME
  // registry the activation gate/replay use (ports.toolSemantics), so the
  // generation prompt teaches exactly the host dispatch surface that
  // validateRuleReliability will later enforce. Sanitized for prompt use.
  const artificerHostSemanticContext = toolSemantics !== undefined
    ? buildArtificerHostSemanticContext(toolSemantics, ports.hostKinds ?? [])
    : undefined;
  const envGetter = ports.envGetter ?? ((name: string) => process.env[name]);
  let orchestrator: InternalizationOrchestrator | null = null;

  const configResult = loadPdConfigForPlugin(workspaceDir);
  if (!configResult.ok) {
    const malformedInfo = JSON.stringify({
      reason: 'config_malformed',
      nextAction: configResult.errors[0]?.nextAction ?? 'Fix .pd/config.yaml and retry',
      errors: configResult.errors.map((e) => e.reason),
    });
    emitEvent('INTERNALIZATION_CONSUMER_SKIP', malformedInfo);
    logger.warn(`[PD:${logLabel}] Config malformed, skipping cycle.`);
    return { ran: false, skipReason: 'config_malformed' };
  }

  const runtimeConfigResult = resolveRuntimeConfigFromPdConfig(
    configResult.effective,
    (name: string) => envGetter(name),
  );

  if (isRuntimeConfigError(runtimeConfigResult)) {
    // PRI-638 P1-C: the shared runtime resolver reads the Diagnostician
    // binding; an Owner-disabled agent reports reason='disabled'. That is an
    // intentional governance pause, not a broken runtime — report it
    // distinctly so consumers (Codex worker) never treat it as degradation.
    if (runtimeConfigResult.reason === 'disabled') {
      // SPEC-PD-EVIDENCE-RECOVERY-001 FR-06: disabling the Diagnostician LLM
      // must NOT stall zero-LLM maintenance (expired lease sweep, source-rule
      // recovery, pending-identity rollout reopen).
      try {
        const maintHandle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
        try {
          signals.recovered = await safeRunRecoverySweep(maintHandle.stateManager, ports);
          const maintSourceRule = ports.sourceRuleEvidence ?? createWorkspaceSourceRuleEvidence(workspaceDir, maintHandle.stateManager.connection);
          sourceRuleWorkerRuntime.maintain({
            connection: maintHandle.stateManager.connection,
            sourceMaterialAuthorization: createConsentLedgerSourceMaterialAuthorization(workspaceDir),
            requeueVerifiedScribes: loadFeatureFlagFromConfig(workspaceDir, 'code_rule_capability').enabled,
            qualifySourceRule: (fact) => maintSourceRule.draftQuality(fact) !== null,
          });
          await reconcilePendingIdentityRollouts(workspaceDir, maintHandle.stateManager, ports);
        } finally {
          await maintHandle.close().catch(() => undefined);
        }
      } catch (maintErr) {
        logger.warn(`[PD:${logLabel}] Zero-LLM maintenance during capability_disabled skipped: ${String(maintErr)}`);
      }
      const disabledInfo = JSON.stringify({
        reason: 'capability_disabled',
        message: runtimeConfigResult.message,
        nextAction: runtimeConfigResult.nextAction,
      });
      emitEvent('INTERNALIZATION_CONSUMER_SKIP', disabledInfo);
      logger.warn(`[PD:${logLabel}] Cycle skipped: Diagnostician capability disabled — ${runtimeConfigResult.message}`);
      return { ran: false, skipReason: 'capability_disabled' };
    }
    const rtInfo = JSON.stringify({
      reason: 'runtime_config_error',
      message: runtimeConfigResult.message,
      nextAction: runtimeConfigResult.nextAction,
    });
    emitEvent('INTERNALIZATION_CONSUMER_SKIP', rtInfo);
    logger.warn(`[PD:${logLabel}] Runtime config error: ${runtimeConfigResult.message}`);
    return { ran: false, skipReason: 'runtime_config_error' };
  }

  let handle: Awaited<ReturnType<typeof createRuntimeStateHandle>> | null = null;
  try {
    handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
    const { stateManager } = handle;
    const sourceRuleEvidence=ports.sourceRuleEvidence??createWorkspaceSourceRuleEvidence(workspaceDir,stateManager.connection);

    // A (最终复核): orchestrator 必须在所有队列状态相关的早退之前创建 —
    // 纯 orphan 场景 (succeeded 后 crash、队列全空 → readyTaskCount=0) 恰恰
    // 是 reconciliation 存在的理由; 若 orchestrator 为 null, finally 的
    // bounded budget 不会执行, orphan 永远无法恢复。
    const {runtimeKind} = runtimeConfigResult;
    orchestrator = new InternalizationOrchestrator(
      // PRI-1283 R2: admission re-verification reads the latest consent.
      { stateManager, sourceMaterialAuthorization: createConsentLedgerSourceMaterialAuthorization(workspaceDir) },
      { owner, runtimeKind, dryRun: true },
    );

    // PRI-419 amendment: when internalization_full_chain is ON (default), the
    // consumer advances the full dreamer→…→evaluator→rollout_reviewer chain
    // so artifacts reach validation_status='validated' and the approval queue is
    // populated unattended. The human gate is the approval queue (Console), not
    // the rollout_reviewer step. flag-off reverts to dreamer-only.
    const fullChainFlag = loadFeatureFlagFromConfig(workspaceDir, 'internalization_full_chain');

    if (fullChainFlag.enabled) {
      const maintenance=sourceRuleWorkerRuntime.maintain({
        connection:stateManager.connection,sourceMaterialAuthorization:createConsentLedgerSourceMaterialAuthorization(workspaceDir),
        requeueVerifiedScribes:loadFeatureFlagFromConfig(workspaceDir,'code_rule_capability').enabled,
        qualifySourceRule:fact => sourceRuleEvidence.draftQuality(fact)!==null,
      });
      if(maintenance.cleanupFailed)logger.warn(`[PD:${logLabel}] Could not retire private rule draft bodies this cycle.`);
      if(maintenance.recoveryFailed)logger.warn(`[PD:${logLabel}] Could not recover historical rule source facts; existing decisions are untouched.`);
      await reconcilePendingIdentityRollouts(workspaceDir, stateManager, ports);
      try {
        const challengerSync = await syncPolicyChallengerCandidates(workspaceDir);
        if (challengerSync.started.length > 0) {
          emitEvent('policy_challenger_sync', JSON.stringify({ started: challengerSync.started, skipped: challengerSync.skipped }));
        }
      } catch (error) {
        emitEvent('POLICY_CHALLENGER_SYNC_FAILED', JSON.stringify({ reason: error instanceof Error ? error.message : String(error), nextAction: 'Inspect state.db challenger activations and candidate artifacts; consumer continues with existing queued tasks.' }));
      }
      try {
        const refinementScan = await scanPolicyRefinementTriggers(workspaceDir, stateManager);
        if (refinementScan.enqueued.length > 0 || refinementScan.suppressed.length > 0) {
          emitEvent('POLICY_REFINEMENT_SCAN', JSON.stringify({
            ...refinementScan,
            nextAction: 'Review the existing Refiner task, repair its runtime binding or supply new evidence before retrying.',
          }));
        }
      } catch (error) {
        emitEvent('POLICY_REFINEMENT_SCAN_FAILED', JSON.stringify({ reason: error instanceof Error ? error.message : String(error), nextAction: 'Inspect state.db policy ledger and active activations; consumer continues with existing queued tasks.' }));
      }
      try {
        const auditAdapter = createConsumerPiAiAdapter(runtimeConfigResult, workspaceDir, { emitEvent });
        const audit = await scanDeclarationAudits({
          workspaceDir,
          adapter: auditAdapter,
          artifactReader: stateManager.piArtifactStore,
          locale: resolveOutputLanguage(configResult.effective.config.principles?.outputLanguage).outputLanguage,
          ...(configResult.effective.config.workspace?.declarationAuditSampleRatio !== undefined ? { sampleRatio: configResult.effective.config.workspace.declarationAuditSampleRatio } : {}),
        });
        if (audit.sampled > 0 || audit.failures.length > 0) emitEvent('DECLARATION_AUDIT_SCAN', JSON.stringify(audit));
      } catch (error) {
        emitEvent('DECLARATION_AUDIT_SCAN_FAILED', JSON.stringify({ reason: error instanceof Error ? error.message : String(error), nextAction: 'Inspect mode declarations, policy labels and trajectory evidence; consumer continues with existing queued tasks.' }));
      }
    }

    const briefs = fullChainFlag.enabled && loadFeatureFlagFromConfig(workspaceDir,'owner_brief_generation').enabled;
    if (briefs) {
      try { await scanOwnerBriefs(workspaceDir,stateManager); }
      catch (error) { logger.warn('[PD] Owner brief scan incomplete. Check source consent and approval lineage. ' + (error instanceof Error ? error.message : 'unknown')); }
    }
    const readModel = new InternalizationQueueReadModel(stateManager);
    readModel.setPolicy({
      enabledChannels: new Set(['prompt', 'code_tool_hook', 'defer_archive']),
      actionableTaskKinds: new Set(briefs ? [...MVP_CORE_TASK_KINDS,'owner_brief'] : MVP_CORE_TASK_KINDS),
    });
    const snapshot = await readModel.getSnapshot();
    // SPEC §4: scheduling facts come from the SAME snapshot the decision used.
    // A malformed createdAt is skipped (unknown age never becomes "0ms old").
    signals.readyQueueDepth = snapshot.readyTasks.length;
    signals.retryQueueDepth = snapshot.retryWaitCount;
    signals.oldestReadyAgeMs = oldestReadyAgeMs(snapshot.readyTasks, Date.now());

    if (snapshot.readyTasks.length > 5) {
      logger.warn(`[PD:${logLabel}] Backlog detected: ${snapshot.readyTasks.length} tasks ready. Processing only one task.`);
    }

    // Keep the ordinary one-task-per-cycle and per-agent profile. A private
    // candidate may consume the slot only after its durable source is known
    // and a workspace authority can re-prove the reviewed behavioral boundary.
    if(fullChainFlag.enabled&&loadFeatureFlagFromConfig(workspaceDir,'code_rule_capability').enabled){
      try{
        const advanced=await sourceRuleWorkerRuntime.advance({
          connection:stateManager.connection,
          sourceMaterialAuthorization:createConsentLedgerSourceMaterialAuthorization(workspaceDir),
          now:new Date().toISOString(),ordinaryReady:snapshot.readyTasks.length>0,
          isCapabilityEnabled:()=>loadFeatureFlagFromConfig(workspaceDir,'code_rule_capability').enabled,
          qualify:sourceRuleEvidence.draftQuality,evidence:sourceRuleEvidence,
          generate:async scope=>{
            const sourceToolCallId=sourceToolCallForPrivatePolicy(scope.evidenceRefs);
            const agentName=AGENT_NAME_FOR_TASK_KIND.artificer;
            if(sourceToolCallId===null||scope.consentHosts.length!==1||!agentName)return false;
            const profile=resolveRuntimeConfigForAgent(configResult.effective,agentName,{
              getEnvVar:(name:string)=>envGetter(name),ignoreAgentEnabled:true,
            });
            if(isRuntimeConfigError(profile)||profile.runtimeKind!=='pi-ai')return false;
            await executePrivateSourceArtificer({
              stateManager, runtimeAdapter: createConsumerPiAiAdapter(profile, workspaceDir, { emitEvent }),
              eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore, workspaceDir,
              evidenceScope: { hostKinds: scope.consentHosts, sourceToolCallId },
              runnerOptions: {
                owner, runtimeKind: profile.runtimeKind, effectiveConfig: configResult.effective, timeoutMs: profile.timeoutMs,
                outputLanguage: resolveOutputLanguage(configResult.effective.config.principles?.outputLanguage).outputLanguage,
              },
              // The private source lane never projects a different host's tool inventory.
              ...(artificerHostSemanticContext !== undefined && ports.hostKinds?.length === 1 && ports.hostKinds[0] === scope.consentHosts[0]
                ? { hostSemanticContext: artificerHostSemanticContext } : {}),
              ...(ports.trustedFacts !== undefined && ports.hostKinds?.length === 1 && ports.hostKinds[0] === scope.consentHosts[0]
                ? { trustedFacts: ports.trustedFacts } : {}),
              work: scope,
            });
            return true;
          },
        });
        if(advanced)return {ran:true,taskId:advanced.taskId,taskKind:'artificer',runStatus:'waiting'};
      }catch{
        logger.warn(`[PD:${logLabel}] A private rule remains queued; the ordinary queue continues.`);
      }
    }

    const consumerRunnerKinds = fullChainFlag.enabled
      ? FULL_CHAIN_CONSUMER_RUNNER_KINDS
      : DEFAULT_CONSUMER_RUNNER_KINDS;

    const decision = computeConsumerDecision({
      autoConsumerEnabled: true,
      readyTaskCount: snapshot.readyTasks.length,
      runnerKinds: briefs ? [...consumerRunnerKinds, 'owner_brief'] : consumerRunnerKinds,
    });

    if (!decision.shouldConsume) {
      // 早退不跳过 reconciliation — finally 的 bounded budget 仍会执行
      emitEvent('INTERNALIZATION_CONSUMER_SKIP', JSON.stringify({
        reason: decision.reason,
        readyTaskCount: snapshot.readyTasks.length,
        // PRI-988: the heartbeat must carry the queue's own diagnosis. The
        // sample list is already bounded by MAX_SAMPLES in the read model.
        noReadyTasks: snapshot.noReadyTasks,
        invalidMetadataCount: snapshot.invalidMetadataCount,
        sampleInvalidTaskIds: snapshot.sampleInvalidTaskIds,
      }));
      return { ran: false, skipReason: decision.reason };
    }

    // Advance the configured runner kinds in priority order (dreamer first,
    // then philosopher→…→rollout_reviewer under full-chain scope). Lease the
    // first ready task whose dependencies are satisfied.
    //
    // PRI-719 (EP002-R2 F4): the runtime profile is resolved PER KIND, before
    // wakeOnce — `internalAgents.agents[kind].runtimeProfile` (fallback
    // defaultRuntime) now actually governs the stage that runs on it. Before,
    // the whole chain shared the diagnostician binding and every per-agent
    // profile declaration was silently ignored. A kind whose profile cannot
    // resolve is skipped observably (no lease taken for it).
    let wakeResult: Extract<WakeOnceResult, { decision: 'would_lease' }> | null = null;
    let lastSkipDecision = 'no_ready_tasks';
    let lastSkipReason: string | undefined;
    let taskRuntimeConfig: Exclude<RuntimeConfigResult, RuntimeConfigError> | null = null;
    // PRI-954 (F10): oldest-ready-stage-first fairness. The fixed dreamer-first
    // order plus one-task-per-cycle let a continuous stream of new dreamer
    // tasks (each real Pain creates one) keep downstream stages waiting for an
    // unbounded number of cycles — measured at 35+ minutes of philosopher
    // starvation under sustained load (2026-10-13 dogfood, findings F10).
    // Starting the stage scan at the stage owning the GLOBALLY OLDEST ready
    // task bounds every stage's wait without concurrency, without persisted
    // scheduler state (works across one-shot `--once` worker processes), and
    // without touching leases, idempotency, dependency order, or the
    // single-task-per-cycle semantics. Ties keep the original priority order.
    const orderedRunnerKinds = orderKindsByOldestReadyStage(decision.runnerKinds, snapshot.readyTasks);
    // PRI-634 A3: workspace-scoped telemetry sink. Constructed here (per-wake,
    // workspaceDir in scope) so events from THIS workspace's runners are
    // attributable to THIS workspace — a global subscriber on the storeEmitter
    // singleton cannot (multi-workspace isolation, see
    // workspace-telemetry-emitter.ts). Persist failures degrade through the
    // host's structured event port, never break the runner.
    // PRI-795 review P1: shared by the workspace runners so critical
    // completion/blocking evidence persists durably instead of vanishing with
    // the process (the EP002-R3 "nothing recoverable after a failure" class).
    const workspaceEmitter = new WorkspaceTelemetryEmitter(storeEmitter, workspaceDir, (detail) => {
      emitEvent('WORKSPACE_TELEMETRY_PERSIST_FAILED', detail);
    });


    let artificerEvidence: ArtificerEvidencePreflightVerdict | null = null;
    let authoritativeChannel: string | null = null;
    let preflightSkipReason: string | undefined;
    for (const kind of orderedRunnerKinds) {
      const agentName = AGENT_NAME_FOR_TASK_KIND[kind];
      if (agentName === undefined) {
        lastSkipDecision = 'runtime_config_error';
        lastSkipReason = `no internal agent mapping for task kind '${kind}'`;
        continue;
      }
      const kindRuntime = resolveRuntimeConfigForAgent(
        configResult.effective,
        agentName,
        {
          getEnvVar: (name: string) => envGetter(name),
          // Consumer stage scope is the internalization_full_chain flag, not
          // agents[kind].enabled (the shipped default disables
          // philosopher/evaluator/rolloutReviewer yet full-chain runs them) —
          // see ResolveRuntimeConfigForAgentOptions.
          ignoreAgentEnabled: true,
        },
      );
      if (isRuntimeConfigError(kindRuntime)) {
        // rc-9: the degradation is observable per kind; other kinds still run.
        emitEvent('INTERNALIZATION_CONSUMER_SKIP', JSON.stringify({
          reason: 'runtime_config_error',
          taskKind: kind,
          agentName,
          message: kindRuntime.message,
          nextAction: kindRuntime.nextAction,
        }));
        logger.warn(`[PD:${logLabel}] Runtime config error for ${kind} (agent ${agentName}): ${kindRuntime.message}`);
        lastSkipDecision = 'runtime_config_error';
        lastSkipReason = kindRuntime.message;
        continue;
      }
      const candidate = await orchestrator.wakeOnce(kind);
      if (candidate.decision === 'would_lease') {
        // PRI-982 (SPEC-PD-IAER-001 §4.2 / FR-02): authoritative channel routing
        // for artificer tasks. The channel is written deterministically by the
        // intake bridge at seed time (pi_metadata.channel — the SINGLE authority,
        // inherited along the chain) and is read from the leased task's hydrated
        // metadata here; the cycle NEVER guesses it from task names or model text.
        //   - code_tool_hook → RuleCode sub-chain: evidence preflight FIRST, then
        //     L2 (flag permitting) with the assembled pack injected;
        //   - prompt → the legal non-L2 pipeline (PiAi), evidence-exempt
        //     (production: 40 successes on that pipeline);
        //   - unresolvable → refuse to guess: observable skip, no run (T08).
        const leasedTaskForChannel = await stateManager.getTask(candidate.taskId);
        const leasedPiTask = leasedTaskForChannel ? hydratePITaskRecord(leasedTaskForChannel) : null;
        authoritativeChannel = leasedPiTask?.channel ?? null;

        if (candidate.taskKind === 'artificer') {
          if (authoritativeChannel === null || leasedPiTask === null) {
            // Defensive: wakeOnce never leases non-hydratable tasks, so reaching
            // here means the metadata corrupted between wake and read. Fail closed
            // — never route an artificer task without an authoritative channel.
            const channelInfo = JSON.stringify({
              reason: 'artificer_channel_unresolvable',
              taskId: candidate.taskId,
              nextAction: 'Inspect and repair the task metadata (pi_metadata.channel); the consumer refuses to route an artificer task without an authoritative channel (SPEC-PD-IAER-001 §4.2, T08).',
            });
            emitEvent('INTERNALIZATION_CONSUMER_SKIP', channelInfo);
            logger.warn(`[PD:${logLabel}] Artificer task ${candidate.taskId} skipped: authoritative channel unresolvable.`);
            preflightSkipReason = 'artificer_channel_unresolvable';
            continue;
          }
          if (authoritativeChannel === 'code_tool_hook') {
            // Capability OFF must block generation, not merely select L1.
            if (!loadFeatureFlagFromConfig(workspaceDir, 'code_rule_capability').enabled) {
              emitEvent('INTERNALIZATION_CONSUMER_SKIP', JSON.stringify({
                reason: 'code_rule_capability_disabled',
                taskId: candidate.taskId,
                taskKind: candidate.taskKind,
                nextAction: 'Owner must enable code_rule_capability before Code Rule generation.',
              }));
              logger.warn('[PD:' + logLabel + '] Code Rule task ' + candidate.taskId + ' paused: capability disabled.');
              preflightSkipReason = 'code_rule_capability_disabled';
              continue;
            }
            // SPEC-RULECODE-QUALITY-001 §9 (Q21): a pending source-fault backoff
            // consumes one skip cycle per encounter — the task stays pending,
            // zero model cost, and the technical retry happens only after the
            // bounded 1-then-2-cycle backoff elapses (restart-durable).
            if (await consumeSourceFaultBackoffSkip(candidate.taskId, leasedPiTask, stateManager)) {
              const backoffInfo = JSON.stringify({
                reason: 'source_fault_backoff_skip',
                taskId: candidate.taskId,
                nextAction: 'Transient source fault backoff in effect; the task retries automatically at zero model cost.',
              });
              emitEvent('INTERNALIZATION_CONSUMER_SKIP', backoffInfo);
              logger.info(`[PD:${logLabel}] Artificer task ${candidate.taskId} skipped this cycle: source-fault backoff.`);
              preflightSkipReason = 'source_fault_backoff_skip';
              continue;
            }
            artificerEvidence = await preflightArtificerOwnerEvidence({
              taskId: candidate.taskId,
              piTask: leasedPiTask,
              owner,
              workspaceDir, // FR-08 run-correlation telemetry (PRI-984)
              stateManager,
              eventEmitter: workspaceEmitter,
              behaviorEvidence: ports.behaviorEvidence,
            });
            if (artificerEvidence.decision === 'evidence_source_unavailable') {
              // SPEC §6.2: a host assembly gap is NOT "Owner has not labeled".
              // The task stays pending (re-observable next cycle, zero model
              // cost); the runner is never constructed evidence-less.
              const gapInfo = JSON.stringify({
                reason: 'evidence_source_unavailable',
                taskId: candidate.taskId,
                taskKind: candidate.taskKind,
                nextAction: 'Host must wire the behaviorEvidence port (BehaviorExamplePackAssembler) into the consumer cycle ports; the task stays pending until then.',
              });
              emitEvent('INTERNALIZATION_CONSUMER_SKIP', gapInfo);
              logger.warn(`[PD:${logLabel}] Artificer task ${candidate.taskId} skipped: evidence source unavailable (host must wire the behaviorEvidence port).`);
              preflightSkipReason = 'evidence_source_unavailable';
            continue;
            }
            if (artificerEvidence.decision === 'evidence_source_error') {
              // PRI-980 review P2-1 — SPEC §6.2 case 3: a trajectory-store I/O
              // fault is preserved AS a storage fault. Same family as the absent
              // port: the task stays wake-eligible (the next cycle retries the
              // assembly at zero model cost), the runner is never constructed,
              // and the preflight already emitted the structured degradation
              // telemetry (reason=evidence_source_error, reviewPersisted=false).
              // SPEC-RULECODE-QUALITY-001 §9 (Q21/Q22): the transient fault now
              // advances the SHARED bounded source-fault backoff (restart-
              // durable counter; 3rd consecutive fault ends auto-retry in a
              // source_fault_persistent review terminal — never an Owner label).
              const persistentFault = await advanceSourceFaultBackoff(
                { taskId: candidate.taskId, piTask: leasedPiTask, stateManager },
                `evidence source error: ${artificerEvidence.detail ?? 'trajectory store I/O fault'}`,
              );
              const storageInfo = JSON.stringify({
                reason: persistentFault ? 'source_fault_persistent' : 'evidence_source_error',
                taskId: candidate.taskId,
                taskKind: candidate.taskKind,
                nextAction: artificerEvidence.nextAction,
                ...(artificerEvidence.detail !== undefined ? { detail: artificerEvidence.detail } : {}),
              });
              emitEvent('INTERNALIZATION_CONSUMER_SKIP', storageInfo);
              logger.warn(`[PD:${logLabel}] Artificer task ${candidate.taskId} skipped: evidence source error (storage fault preserved; task stays wake-eligible${persistentFault ? '; auto-retry ended after repeated faults' : ''}).`);
              preflightSkipReason = persistentFault ? 'source_fault_persistent' : 'evidence_source_error';
            continue;
            }
            if (artificerEvidence.decision === 'blocked') {
              // FR-04: the preflight already moved the task atomically into
              // needs_human_review — outside the wake scan (pending/retry_wait
              // only), so it is never auto-rewoken (FR-05/T02). reviewPersisted
              // = false means a concurrent writer won the CAS; still no run.
              emitEvent('INTERNALIZATION_CONSUMER_EVIDENCE_BLOCKED', JSON.stringify({
                taskId: candidate.taskId,
                reasonCode: artificerEvidence.reasonCode,
                nextAction: artificerEvidence.nextAction,
                ...(artificerEvidence.missingFields !== undefined ? { missingFields: [...artificerEvidence.missingFields] } : {}),
                ...(artificerEvidence.detail !== undefined ? { detail: artificerEvidence.detail } : {}),
                reviewPersisted: artificerEvidence.reviewPersisted,
              }));
              logger.warn(`[PD:${logLabel}] Artificer task ${candidate.taskId} blocked on Owner evidence (${artificerEvidence.reasonCode}, reviewPersisted=${artificerEvidence.reviewPersisted}).`);
              preflightSkipReason = 'artificer_blocked_on_owner_evidence';
            continue;
            }
            // SPEC-RULECODE-QUALITY-001 A1 (Q01/Q20): intent-basis preflight —
            // evidence-ready is necessary but NOT sufficient. The scribe
            // artifact must carry a valid intentContract AND machine-readable
            // executionConditions, and every declared required trusted fact
            // must be resolvable through ports.trustedFacts. Any stop verdict
            // moves the task to needs_human_review with a stable reasonCode
            // and the runner is NEVER constructed (zero generation calls).
            // The gate re-derives from the scribe artifact every run — a
            // stored verification record is never a pass token.
            const intentBasis = await preflightArtificerIntentBasis({
              taskId: candidate.taskId,
              piTask: leasedPiTask,
              owner,
              workspaceDir,
              stateManager,
              eventEmitter: workspaceEmitter,
              ...(ports.trustedFacts !== undefined ? { trustedFacts: ports.trustedFacts } : {}),
            });
            if (intentBasis.decision === 'source_error') {
              // Q21: transient artifact-store fault — the preflight already
              // advanced the shared bounded backoff; task stays wake-eligible.
              emitEvent('INTERNALIZATION_CONSUMER_SKIP', JSON.stringify({
                reason: 'intent_source_error',
                taskId: candidate.taskId,
                nextAction: intentBasis.nextAction,
                detail: intentBasis.detail,
              }));
              logger.warn(`[PD:${logLabel}] Artificer task ${candidate.taskId} skipped: intent-basis source error (transient; bounded backoff applies).`);
              preflightSkipReason = 'intent_source_error';
              continue;
            }
            if (intentBasis.decision === 'source_fault_persistent') {
              emitEvent('INTERNALIZATION_CONSUMER_INTENT_BLOCKED', JSON.stringify({
                taskId: candidate.taskId,
                reasonCode: intentBasis.reasonCode,
                nextAction: intentBasis.nextAction,
                detail: intentBasis.detail,
                reviewPersisted: intentBasis.reviewPersisted,
              }));
              logger.warn(`[PD:${logLabel}] Artificer task ${candidate.taskId} blocked: repeated source faults ended auto-retry (${intentBasis.reasonCode}).`);
              preflightSkipReason = 'source_fault_persistent';
              continue;
            }
            if (intentBasis.decision === 'blocked') {
              emitEvent('INTERNALIZATION_CONSUMER_INTENT_BLOCKED', JSON.stringify({
                taskId: candidate.taskId,
                reasonCode: intentBasis.reasonCode,
                nextAction: intentBasis.nextAction,
                detail: intentBasis.detail,
                reviewPersisted: intentBasis.reviewPersisted,
              }));
              logger.warn(`[PD:${logLabel}] Artificer task ${candidate.taskId} blocked on intent basis (${intentBasis.reasonCode}, reviewPersisted=${intentBasis.reviewPersisted}).`);
              preflightSkipReason = 'artificer_blocked_on_intent_basis';
              continue;
            }
          }
        }
        wakeResult = candidate;
        taskRuntimeConfig = kindRuntime;
        break;
      }
      // Keep decision/reason paired across iterations so the final SKIP log
      // never reports a stale reason from an earlier kind (EP-03 observability).
      lastSkipDecision = candidate.decision;
      lastSkipReason = candidate.decision === 'no_ready_tasks' ? candidate.reason : undefined;
    }

    if (!wakeResult || taskRuntimeConfig === null) {
      if (preflightSkipReason !== undefined) {
        lastSkipDecision = preflightSkipReason;
        lastSkipReason = undefined;
      }
      // A: 预算由周期 finally 统一执行 (每周期恰一次,含 backlog 场景)
      const skipPayload: Record<string, unknown> = {
        decision: lastSkipDecision,
        // PRI-988: same diagnosis as the decision-gate SKIP above, so a
        // heartbeat cannot hide hydration failures behind "no_ready_tasks".
        noReadyTasks: snapshot.noReadyTasks,
        invalidMetadataCount: snapshot.invalidMetadataCount,
        sampleInvalidTaskIds: snapshot.sampleInvalidTaskIds,
      };
      if (lastSkipReason) {
        skipPayload.reason = lastSkipReason;
      }
      emitEvent('INTERNALIZATION_CONSUMER_SKIP', JSON.stringify(skipPayload));
      logger.info(`[PD:${logLabel}] No task to consume: ${lastSkipDecision}`);
      return { ran: false, skipReason: lastSkipDecision };
    }

    // PRI-719: everything downstream reads the LEASED TASK's resolved config —
    // the kind-specific profile, not the shared gate resolution.
    const taskRuntimeKind = taskRuntimeConfig.runtimeKind;

    let adapter: PDRuntimeAdapter;
    if (taskRuntimeKind === 'pi-ai') {
      // PRI-419 (graduated Batch 3): dreamer tasks always route through the L2
      // multi-turn agent loop with read-only tools. Non-dreamer runners use PiAi.
      if (wakeResult.taskKind === 'dreamer') {
        const stateDir = `${workspaceDir}/.state`;
        const principleReader = buildL2PrincipleReaderFromLedger(loadLedger(stateDir), {
          logger: { warn: (msg: string) => logger.warn(msg) },
        });
        adapter = new L2AgentLoopAdapter(
          {
            provider: taskRuntimeConfig.provider ?? 'openai',
            model: taskRuntimeConfig.model ?? 'gpt-4o',
            apiKeyEnv: taskRuntimeConfig.apiKeyEnv ?? 'OPENAI_API_KEY',
            baseUrl: taskRuntimeConfig.baseUrl,
            workspace: workspaceDir,
            totalBudgetMs: taskRuntimeConfig.timeoutMs,
            ...(taskRuntimeConfig.fallbackProfiles?.length ? { maxTokens: taskRuntimeConfig.maxTokens, reasoning: taskRuntimeConfig.reasoning, maxRetries: taskRuntimeConfig.maxRetries } : {}),
            runtimeProfileId: taskRuntimeConfig.runtimeProfileId,
            fallbackProfiles: taskRuntimeConfig.fallbackProfiles,
            onProfileFailover: (event) => emitEvent('INTERNALIZATION_RUNTIME_PROFILE_ATTEMPT', JSON.stringify(event)),
            // PRI-633: profile systemPrompt rides as the append layer.
            ...(taskRuntimeConfig.systemPrompt ? { systemPrompt: taskRuntimeConfig.systemPrompt } : {}),
          },
          {
            artifactReader: {
              // Explicit adapter: PIArtifactRecord → PdL2ArtifactReader. The store returns
              // PIArtifactRecord (with PIArtifactKind enum); map to the ArtifactSummary shape.
              getArtifactById: async (id: string) => {
                const r = await stateManager.piArtifactStore.getArtifactById(id);
                return r ? { artifactId: r.artifactId, artifactKind: String(r.artifactKind), sourceTaskId: r.sourceTaskId, contentJson: r.contentJson, createdAt: r.createdAt } : null;
              },
              listBySourceTaskId: async (taskId: string) => {
                const records = await stateManager.piArtifactStore.listBySourceTaskId(taskId);
                return records.map(r => ({ artifactId: r.artifactId, artifactKind: String(r.artifactKind), sourceTaskId: r.sourceTaskId, contentJson: r.contentJson, createdAt: r.createdAt }));
              },
            },
            principleReader,
          },
        );
      } else {
        adapter = createConsumerPiAiAdapter(taskRuntimeConfig, workspaceDir, { taskKind: wakeResult.taskKind, emitEvent });
      }
    } else {
      // ADR-0029 retired every backend except pi-ai; the resolver can only hand
      // back 'pi-ai', so anything else (including legacy 'openclaw-cli') means
      // the readiness invariant broke.
      throw new Error(`Unsupported runtime kind resolved for auto-consumer: ${taskRuntimeKind}`);
    }

    const {taskId} = wakeResult;
    const {taskKind} = wakeResult;
    // Issue 2: forward effectiveConfig so runners can resolve feature flags
    // (e.g. `artificer_output_retry`) — mirrors the diagnostician wiring
    // (ADR-0019). Flag-off / absent = legacy behavior.
    // PRI-670: also forward the profile-resolved timeout as the runner
    // deadline — before, runtimeProfile.timeoutMs only reached the adapter as
    // a per-request timeout and the runner deadline stayed hardcoded at 300s,
    // so slow/local models could never finish dreamer/evaluator stages.
    // runtimeConfigResult.timeoutMs is profile-first with a 300s default —
    // behavior only changes for workspaces that declare a larger timeoutMs.
    // PRI-714: also forward the owner's outputLanguage so every full-chain
    // stage (dreamer/philosopher/scribe/artificer/evaluator/rollout_reviewer)
    // emits owner-facing fields in the configured language. Resolved from the
    // same effective config (EP-07 canonical value).
    const runnerOptions = {
      owner,
      runtimeKind: taskRuntimeKind,
      effectiveConfig: configResult.effective,
      timeoutMs: taskRuntimeConfig.timeoutMs,
      outputLanguage: resolveOutputLanguage(configResult.effective.config.principles?.outputLanguage).outputLanguage,
    };

    // PRI-634 A3: workspace-scoped telemetry sink for the evaluator runner.
    // Constructed here (per-wake, workspaceDir in scope) so events from THIS
    // workspace's runner are attributable to THIS workspace — a global
    // subscriber on the storeEmitter singleton cannot (multi-workspace
    // isolation, see workspace-telemetry-emitter.ts). Persist failures
    // degrade through the host's structured event port, never break the runner.
    // (PRI-795 review P1: the emitter itself is constructed above, before the
    // runner dispatch so workspace-scoped runner evidence can share it.)

    // PRI-1293 Phase 2B: 构造执行器输入并交由唯一权威实现执行。逐 kind 的
    // 差异只剩「哪些类型化依赖由本入口提供」(eventEmitter 选择、evidence
    // pack、repair/governance 接线、宿主目录/语义投影) — Runner 构造本体
    // 收编进 executeSelectedInternalizationTask。
    // Dispatch by leased task kind. Only kinds listed in
    // FULL_CHAIN_CONSUMER_RUNNER_KINDS can be leased here; anything else
    // (e.g. diagnostician) hits the default branch — fail loud if it does (EP-03).
    let executionInput: ExecuteSelectedInternalizationTaskInput | null = null;
    switch (taskKind) {
      case 'dreamer':
        executionInput = {
          taskKind, taskId, workspaceDir, stateManager, runtimeAdapter: adapter,
          eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore, runnerOptions,
        };
        break;
      case 'philosopher':
        executionInput = {
          taskKind, taskId, workspaceDir, stateManager, runtimeAdapter: adapter,
          eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore, runnerOptions,
        };
        break;
      case 'scribe':
        executionInput = {
          taskKind, taskId, workspaceDir, stateManager, runtimeAdapter: adapter,
          eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore, runnerOptions,
          sourceRuleDraftQuality:sourceRuleEvidence.draftQuality,
        };
        break;
      case 'artificer':
        executionInput = {
          taskKind, taskId, workspaceDir, stateManager, runtimeAdapter: adapter,
          eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore, runnerOptions,
          // PRI-982 (SPEC-PD-IAER-001 FR-02): the preflight-assembled Owner
          // evidence pack — present only when the authoritative channel is
          // code_tool_hook AND the readiness gate returned ready.
          ...(artificerEvidence !== null && artificerEvidence.decision === 'ready'
            ? { behaviorExamplePack: artificerEvidence.pack }
            : {}),
          // SPEC-RULECODE-QUALITY-001 A1 (Owner review P2): the SAME
          // trusted-facts port the intent preflight used must ride into the
          // runner so the defensive mirror sees the same fact resolutions.
          ...(ports.trustedFacts !== undefined ? { trustedFacts: ports.trustedFacts } : {}),
          // PRI-741: thread the host semantic projection into generation.
          ...(artificerHostSemanticContext !== undefined ? { hostSemanticContext: artificerHostSemanticContext } : {}),
        };
        break;
      case 'evaluator':
        // P0-D 生产接线 / PRI-630 / PRI-634 A1+A3 注释语义保持: repair deps
        // 来自既有 governance 工厂; gateDeps 是 evaluator production
        // semantics (options 第二参由执行器装配), 宿主目录/语义投影可选透传。
        executionInput = {
          taskKind, taskId, workspaceDir, stateManager, runtimeAdapter: adapter,
          // PRI-634 A3: workspace-scoped telemetry — evaluator 事件归属本
          // workspace (multi-workspace 隔离), 其余 kind 走全局 storeEmitter。
          eventEmitter: workspaceEmitter,
          artifactStore: stateManager.piArtifactStore,
          runnerOptions,
          repairDeps: createEvaluatorRepairDeps(workspaceDir, stateManager, logger),
          ...(hostToolCatalog ? { hostToolCatalog } : {}),
          ...(artificerHostSemanticContext !== undefined ? { hostSemanticContext: artificerHostSemanticContext } : {}),
        };
        break;
      case 'owner_brief':
      case 'policy_refiner':
        executionInput = {
          taskKind, taskId, workspaceDir, stateManager, runtimeAdapter: adapter,
          eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore, runnerOptions,
        };
        break;
      case 'rollout_reviewer':
        // Lineage echo reconciliation is built into the runner; P0-E/F 治理接线
        // (approve_rollout → approvals.pending; needs_revision → reopen, INV-04)
        // 来自既有 governance 工厂 — Owner 审批绝不被绕过。
        executionInput = {
          taskKind, taskId, workspaceDir, stateManager, runtimeAdapter: adapter,
          eventEmitter: storeEmitter, artifactStore: stateManager.piArtifactStore, runnerOptions,
          governanceDeps: createRolloutGovernanceDeps(workspaceDir, orchestrator, { logger, ...(toolSemantics ? { toolSemantics } : {}) }),
        };
        break;
      default:
        emitEvent('INTERNALIZATION_CONSUMER_SKIP', JSON.stringify({ decision: 'no_runner_for_kind', taskKind }));
        logger.warn(`[PD:${logLabel}] No consumer runner for task kind '${taskKind}'; skipping. Advance manually: pd runtime internalization run-once --runner ${taskKind}`);
        return { ran: false, skipReason: 'no_runner_for_kind', taskKind };
    }

    // PRI-719: run evidence answers "which declared profile/provider/model
    // actually executed this task" (declared == executed contract).
    const runtimeEvidence = {
      ...(taskRuntimeConfig.runtimeProfileId !== undefined ? { runtimeProfileId: taskRuntimeConfig.runtimeProfileId } : {}),
      ...(taskRuntimeConfig.provider !== undefined ? { provider: taskRuntimeConfig.provider } : {}),
      ...(taskRuntimeConfig.model !== undefined ? { model: taskRuntimeConfig.model } : {}),
    };
    logger.info(`[PD:${logLabel}] Running ${taskKind} task: ${taskId}${Object.keys(runtimeEvidence).length > 0 ? ` (runtime: ${JSON.stringify(runtimeEvidence)})` : ''}`);
    emitEvent('INTERNALIZATION_CONSUMER_RUN', JSON.stringify({
      taskId,
      taskKind,
      ...runtimeEvidence,
      ...(taskRuntimeConfig.fallbackProfiles?.length ? { runtimeEvidenceKind: 'planned_primary' } : {}),
    }));

    let runResult;
    try {
      runResult = await executeSelectedInternalizationTask(executionInput);
    } catch (runErr) {
      logger.error(`[PD:${logLabel}] Runner crashed for task ${taskId}: ${String(runErr)}`);
      // SPEC §5.3 / task-book §1.1: this layer holds no execution identity
      // (no lease fence, no runId), so it MUST NOT write task state. A crash
      // that happens after acquisition is resolved by the task's own lease,
      // and an unowned/stale lease is reclaimed by the recovery sweep above —
      // both report what happened. Writing `failed`/`retry_wait` from here
      // was the exact "unowned terminal write" this remediation removes.
      throw runErr;
    }

    if (runResult.status === 'waiting') {
      return { ran: true, taskId, taskKind, runStatus: 'waiting' };
    }
    if (runResult.status === 'succeeded') {
      let commitResult: Awaited<ReturnType<typeof orchestrator.commitNextTaskProposal>> | null = null;
      try {
        commitResult = await orchestrator.commitNextTaskProposal(taskId);
      } catch (commitErr) {
        // The task itself succeeded — a successor-proposal failure must not
        // misreport the run; surface it as its own structured event (rc-9).
        emitEvent('INTERNALIZATION_CONSUMER_COMMIT_FAILED', JSON.stringify({ taskId, error: String(commitErr).slice(0, 300) }));
        logger.warn(`[PD:${logLabel}] Task ${taskId} succeeded but successor proposal failed: ${String(commitErr).slice(0, 200)}`);
      }
      // PRI-1293 R6: 结构化 successor 事件 — decision 之外的排障字段
      // (reason/detail/冲突 id 集合/reopened 目标) 必须透出, repair reopen
      // 失败不得只留下一个模糊 decision 名。
      const successorTelemetry: Record<string, unknown> = {};
      if (commitResult) {
        successorTelemetry.successorDecision = commitResult.decision;
        if ('reason' in commitResult && typeof commitResult.reason === 'string') {
          successorTelemetry.successorReason = commitResult.reason;
        }
        if ('detail' in commitResult && typeof commitResult.detail === 'string') {
          successorTelemetry.successorDetail = commitResult.detail;
        }
        if ('conflictingSuccessorTaskIds' in commitResult && Array.isArray(commitResult.conflictingSuccessorTaskIds)) {
          successorTelemetry.successorConflictingTaskIds = [...commitResult.conflictingSuccessorTaskIds];
        }
        successorTelemetry.sourceTaskId = 'sourceTaskId' in commitResult ? commitResult.sourceTaskId : taskId;
        if ('reopenedTaskId' in commitResult && typeof commitResult.reopenedTaskId === 'string') {
          successorTelemetry.reopenedTaskId = commitResult.reopenedTaskId;
        }
      } else {
        successorTelemetry.successorDecision = 'commit_failed';
      }
      emitEvent('INTERNALIZATION_CONSUMER_SUCCESS', JSON.stringify({
        taskId,
        status: runResult.status,
        ...successorTelemetry,
      }));
      logger.info(
        `[PD:${logLabel}] Task ${taskId} succeeded. Successor: ${commitResult ? commitResult.decision : 'commit_failed'}`,
      );
      return { ran: true, taskId, taskKind, runStatus: 'succeeded' };
    }
    const {errorCategory} = runResult;
    const {failureReason} = runResult;
    const nextAction = getNextActionForError(errorCategory);
    emitEvent('INTERNALIZATION_CONSUMER_TASK_FAILED', JSON.stringify({
      taskId,
      status: runResult.status,
      errorCategory,
      failureReason,
      nextAction,
    }));
    logger.warn(
      `[PD:${logLabel}] Task ${taskId} status: ${runResult.status}. Category: ${errorCategory}. Reason: ${failureReason}. Next Action: ${nextAction}`
    );
    return { ran: true, taskId, taskKind, runStatus: runResult.status === 'retried' ? 'retried' : 'failed', ...(errorCategory !== undefined ? { errorCategory } : {}) };
  } catch (err) {
    emitEvent('INTERNALIZATION_CONSUMER_ERROR', String(err));
    logger.error(`[PD:${logLabel}] Cycle error: ${String(err)}`);
    return { ran: false, skipReason: 'cycle_error' };
  } finally {
    // PRI-554: per-cycle expired-lease recovery sweep. Worker process death
    // mid-lease leaves tasks invisible to findCandidates (pending/retry_wait
    // only); without this sweep they stay leased forever. Runs before
    // reconciliation and is gated on `handle` (not `orchestrator`) so it still
    // executes if the orchestrator constructor threw — enumerate every early
    // return between resource-open and the finally steps (ERR-024).
    if (handle) {
      signals.recovered = await safeRunRecoverySweep(handle.stateManager, ports);
    }
    // A (最终复核): 每周期固定小预算 — continuous backlog 下 reconciliation
    // 不会被 ready 任务永久饿死 (公平性);游标 restart-durable。
    // 必须在 handle.close() 之前执行 (orchestrator 共享该 stateManager)。
    if (orchestrator) {
      await runReconciliationBudget(workspaceDir, orchestrator, ports);
    }
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}
