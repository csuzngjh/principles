/**
 * OpenClaw standalone workspace worker cycle (SPEC-PD-SERVICE-HOST-001
 * §4.2/§4.3, PRI-1282 Phase 4).
 *
 * This is the OpenClaw twin of the Codex / WorkBuddy workspace workers: the
 * bounded, host-specific cycle a Service Host (or an operator via
 * `pd openclaw worker --once`) runs OUTSIDE the OpenClaw Gateway process.
 * The business logic is NOT re-implemented here — the shared
 * `runInternalizationConsumerCycle` and `runPendingDiagnosticianOnce`
 * (`@principles/host-runtime`) are the single implementation; this module
 * only supplies the OpenClaw host facts (tool catalog, tool semantics,
 * hostKinds, evidence port) plus the worker-owned machinery: liveness
 * evidence, invocation attribution, the ownership gate and the persisted
 * tool declaration.
 *
 * PRI-1278 (service-host-only consolidation): the Gateway's in-process
 * internalization consumer timer chain (`InternalizationAutoConsumerService`)
 * is DELETED, so this worker is the ONLY internalization consumption path
 * for an OpenClaw workspace. The ownership gate is the authoritative
 * admission: a workspace is consumable by this worker ONLY while the
 * install manifest's `backgroundExecutions` record says
 * `service_host_owned` (fail-closed on an unreadable manifest).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import {
  HOST_TOOL_DECLARATION_VERSION,
  createWorkspaceBehaviorEvidencePort,
  loadHostToolDeclarations,
  loadFeatureFlagFromConfig,
  loadPdConfigForPlugin,
  runInternalizationConsumerCycle,
  runPendingDiagnosticianOnce,
  runIdleTurnAuditCycle,
  createIdleTurnAuditorForWorkspace,
  saveHostToolDeclaration,
  createConsentLedgerSourceMaterialAuthorization,
  type ConsumerCycleLogger,
  type InternalizationConsumerCycleOutcome,
  type PendingDiagnosticianRunResult,
  type RunIdleTurnAuditCycleReport,
  type IdleTurnAuditor,
  runPainEvidenceRecovery,
  scanRecentPipelinePains,
  classifyPainEvidenceCompleteness,
  readRecoveryAttempts,
  writeRecoveryAttempt,
  RECOVERY_MAX_ATTEMPTS,
  discoverOpenclawAgentDbs,
  countOpenclawTranscriptUserTurns,
  readSourceMaterialAuthorization,
} from '@principles/host-runtime';
import {
  getInstallLayoutPathsFromPdHome,
  readWorkspaceBackgroundOwnership,
  resolvePdHome,
  type WorkspaceBackgroundOwnership,
} from '@principles/install-layout';
import {
  AGENT_NAME_FOR_TASK_KIND,
  checkAgentRuntimeReadiness,
  createRuntimeStateHandle,
  DEFAULT_CONSUMER_RUNNER_KINDS,
  FULL_CHAIN_CONSUMER_RUNNER_KINDS,
  isRuntimeConfigError,
  resolveAgentRuntimeBinding,
  resolveRuntimeConfigForAgent,
  reconcileWaitingTargetEvidenceTasks,
  type InternalAgentName,
  type TargetEvidenceReconcileReport,
} from '@principles/core/runtime';
import { AGENT_TOOL_NAMES, HIGH_RISK_TOOL_NAMES, LOW_RISK_WRITE_TOOL_NAMES, READ_ONLY_TOOL_NAMES } from './constants/tools.js';
import { OPENCLAW_TOOL_SEMANTICS, OPENCLAW_TOOL_SEMANTIC_MAPPINGS } from './constants/tool-semantics.js';
import { SystemLogger } from './core/system-logger.js';
import { readOpenclawTargetTurnEvidence } from './hooks/pain-receipt-fallback.js';

// PRI-1278: the gateway-quiesce acknowledgment machinery
// (pd.gateway-quiesce.v1 reader/writer) is deleted with the Gateway consumer
// it belonged to — there is no in-process consumer left to quiesce, and the
// handover state machine that read the ack is retired in the same
// consolidation.

// ─── Result contract (pd.worker-adapter.v1 worker side) ─────────────────────

export type OpenClawWorkerMode = 'ready' | 'paused' | 'degraded';

export interface OpenClawWorkerCycleStepReport {
  ownership: { state: string; generation: number; source: string };
  declaration: { persisted: boolean; validated: boolean; version?: number; reason?: string };
  downstream: { ran: boolean; runStatus?: string; skipReason?: string; taskId?: string; taskKind?: string };
  /** PRI-1296: exact target-turn evidence reconcile before diagnosis. */
  targetEvidenceReconcile?: TargetEvidenceReconcileReport;
  diagnostician: { served: boolean; status: 'succeeded' | 'no_candidate' | 'skipped' | 'failed'; reason?: string; taskId?: string };
  idleAudit?: RunIdleTurnAuditCycleReport;
}

export interface OpenClawWorkerCycleResult {
  readonly workspaceDir: string;
  readonly mode: OpenClawWorkerMode;
  readonly reason?: string;
  readonly nextAction?: string;
  readonly report?: OpenClawWorkerCycleStepReport;
}

export interface OpenClawWorkerCycleOptions {
  readonly workspaceDir: string;
  readonly now?: Date;
  readonly logger?: ConsumerCycleLogger;
  readonly emitEvent?: (event: string, payloadJson: string) => void;
  /** Test seam: ownership resolution override (default: real manifest read). */
  readonly ownership?: () => WorkspaceBackgroundOwnership;
  /** Test seam: undefined = production auditor resolution; null = unavailable. */
  readonly idleTurnAuditor?: IdleTurnAuditor | null;
  /** Test seam: transcript-store discovery for the evidence-recovery patrol
   *  (production uses discoverOpenclawAgentDbs). Same real variation axis as
   *  the recovery runner's seam: the store locations are machine-local state
   *  no test may depend on — or write to. */
  readonly openclawAgentDbs?: readonly string[];
}

// ─── Liveness (worker-owned runtime state, CR-08 §9.3 pattern) ──────────────

export const OPENCLAW_WORKER_LIVENESS_FILE = 'openclaw-worker-liveness.json';

const LIVENESS_STAGE_DEADLINE_MS = {
  ownership_check: 60_000,
  declaration: 60_000,
  downstream_cycle: 10 * 60_000,
  pain_evidence_recovery: 5 * 60_000,
  diagnosis_execution: 15 * 60_000,
} as const;

export type OpenClawWorkerStage = keyof typeof LIVENESS_STAGE_DEADLINE_MS;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Patrol skip decision (production incident 2026-12-15).
 *
 * Evidence completeness alone is NOT sufficient proof that a pain is
 * progressing: a task can hold a full session binding and complete turn
 * evidence while `recovery.state` stays `waiting_for_receipt` because the
 * exact target-turn identity was never joined — the wedge that silently
 * killed the 2026-12-15 PR-template pain. A still-waiting task is never
 * complete, so the patrol must keep attempting recovery for it (the runner
 * owns the bounded exact derivation; the retry budget bounds the cost).
 */
export function painNeedsRecoveryAttempt(
  classificationStatus: string,
  waitingForReceipt: boolean,
): boolean {
  return classificationStatus !== 'complete' || waitingForReceipt;
}

/**
 * Retry scheduling for the evidence-recovery patrol (PRI-1347 review item).
 *
 * Before this contract the patrol spent its whole budget in minutes: one
 * attempt per cycle back-to-back, 3 strikes inside ~4 minutes, then a
 * terminal verdict that was never revisited — a TRANSIENT gap (transcript
 * not yet flushed, a locked store) was convicted as permanent death. Two
 * bounds replace that:
 *  - attempts are spaced (transient gaps need time to close; the common
 *    first-attempt success path is unaffected);
 *  - a `recovery_budget_exhausted` terminal verdict is re-examined once per
 *    cooldown — budget exhaustion means "we never found out", not "it can
 *    never be fixed". Genuinely permanent verdicts (no correlation anchor,
 *    binding conflict, session absent from the host transcript) are never
 *    retried: no new evidence can change them.
 * Every decision is derivable from the persisted record; scheduling waits
 * are routine, not verdicts, and the record's own timestamps are the truth.
 */
export const RECOVERY_ATTEMPT_MIN_INTERVAL_MS = 15 * 60 * 1000;
export const RECOVERY_TERMINAL_RETRY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export interface PatrolRecoveryPrior {
  readonly attempts?: number;
  readonly lastAttemptAt?: string;
  readonly terminalReason?: string | null;
}

export type PatrolRecoveryEligibility =
  | { readonly eligible: true; readonly cooldownRetry: boolean }
  | { readonly eligible: false; readonly reason: 'terminal_permanent' | 'terminal_cooldown_wait' | 'attempt_spacing_wait' };

export function patrolRecoveryEligibility(
  prior: PatrolRecoveryPrior | undefined,
  nowMs: number,
): PatrolRecoveryEligibility {
  if (prior === undefined) return { eligible: true, cooldownRetry: false };
  const lastMs = typeof prior.lastAttemptAt === 'string' ? Date.parse(prior.lastAttemptAt) : Number.NaN;
  const sinceLast = Number.isFinite(lastMs) ? nowMs - lastMs : Number.POSITIVE_INFINITY;
  if (prior.terminalReason != null) {
    if (prior.terminalReason !== 'recovery_budget_exhausted') {
      return { eligible: false, reason: 'terminal_permanent' };
    }
    if (sinceLast < RECOVERY_TERMINAL_RETRY_COOLDOWN_MS) {
      return { eligible: false, reason: 'terminal_cooldown_wait' };
    }
    return { eligible: true, cooldownRetry: true };
  }
  if ((prior.attempts ?? 0) > 0 && sinceLast < RECOVERY_ATTEMPT_MIN_INTERVAL_MS) {
    return { eligible: false, reason: 'attempt_spacing_wait' };
  }
  return { eligible: true, cooldownRetry: false };
}

/**
 * Attribution contract (PRI-1264 / TD §5.2 F13) — PRODUCER side only.
 *
 * PRI-1278 (service-host-only consolidation): the Companion runtime never
 * drives workers any more, so `companion` is dead as a produced value and
 * the env branch is gone — `PD_INVOCATION_SOURCE` is attribution, never a
 * security boundary, and anything the Service Host did not pin is honestly
 * 'manual'. PARSING tolerance is unaffected: historical liveness records
 * may still carry `lastCycleDriver: 'companion'`, and
 * `readOpenClawWorkerLiveness` deliberately returns an opaque record so
 * those records keep parsing; readers must treat unknown/legacy driver
 * strings as historical fact, never as a reason to resurrect a runtime.
 */
export function openclawWorkerCycleDriver(): 'service_host' | 'manual' {
  return process.env.PD_INVOCATION_SOURCE === 'service_host' ? 'service_host' : 'manual';
}

function invocationIdLivenessPatch(): Record<string, unknown> {
  const invocationId = process.env.PD_INVOCATION_ID;
  return typeof invocationId === 'string' && invocationId.length > 0
    ? { lastInvocationId: invocationId }
    : { lastInvocationId: null };
}

export function readOpenClawWorkerLiveness(workspaceDir: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(path.resolve(workspaceDir), '.state', OPENCLAW_WORKER_LIVENESS_FILE), 'utf8'),
    );
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeLiveness(workspaceDir: string, patch: Record<string, unknown>): void {
  try {
    const root = path.resolve(workspaceDir);
    const stateDir = path.join(root, '.state');
    const file = path.join(stateDir, OPENCLAW_WORKER_LIVENESS_FILE);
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
    // O_EXCL random temp + rename (CodeQL insecure-temp-file posture, same as
    // the Codex worker's liveness writer).
    const tmp = path.join(
      stateDir,
      `${OPENCLAW_WORKER_LIVENESS_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}.tmp`,
    );
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(merged));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch {
    // Liveness bookkeeping must never break the cycle (rc-9: the cycle report
    // remains the observable degradation channel).
  }
}

function beginStage(workspaceDir: string, stage: OpenClawWorkerStage): void {
  writeLiveness(workspaceDir, {
    runningStage: stage,
    stageDeadline: new Date(Date.now() + LIVENESS_STAGE_DEADLINE_MS[stage]).toISOString(),
    lastCycleStartedAt: new Date().toISOString(),
    lastCycleDriver: openclawWorkerCycleDriver(),
    ...invocationIdLivenessPatch(),
  });
}

function finalizeLiveness(
  workspaceDir: string,
  cycleStartedAt: Date,
  settlement: { mode: OpenClawWorkerMode; reason?: string },
): void {
  writeLiveness(workspaceDir, {
    runningStage: null,
    stageDeadline: null,
    lastCycleCompletedAt: new Date().toISOString(),
    lastCycleDurationMs: Date.now() - cycleStartedAt.getTime(),
    lastCycleMode: settlement.mode,
    lastCycleDriver: openclawWorkerCycleDriver(),
    ...(settlement.reason !== undefined ? { lastDegradedReason: settlement.reason } : {}),
    ...invocationIdLivenessPatch(),
  });
}

function directoryExists(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function workerLogger(logger?: ConsumerCycleLogger): ConsumerCycleLogger {
  return logger ?? {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

// ─── Ownership gate ──────────────────────────────────────────────────────────

/**
 * Resolve the §8.4 ownership projection for a workspace through the real
 * install manifest (trusted `resolvePdHome` chain — the same resolution the
 * plugin's isolation guard uses). Exported for the readiness check and the
 * pd-cli command.
 */
export function readOpenClawWorkspaceOwnership(workspaceDir: string): WorkspaceBackgroundOwnership {
  const home = resolvePdHome();
  if (!home.ok) {
    return {
      status: 'manifest_unreadable',
      reason: `pd_home_resolution_refused:${home.reason}`,
      nextAction: home.message ?? 'Fix the PD home resolution (experiment root) before running the OpenClaw worker.',
    };
  }
  const paths = getInstallLayoutPathsFromPdHome(home);
  return readWorkspaceBackgroundOwnership({ manifestPath: paths.manifest, workspaceDir });
}

// ─── Readiness (no-consume self-check for Service-Host provisioning) ────────

export interface OpenClawWorkerReadinessResult {
  readonly mode: 'ready' | 'degraded';
  readonly workspaceDir: string;
  readonly checks: {
    workspaceDirectory: boolean;
    ownership: boolean;
    declaration: boolean;
    evidencePort: boolean;
    credentials: boolean;
  };
  readonly reason?: string;
  readonly nextAction?: string;
}

/**
 * No-consume readiness (the provisioning verification step: "Service Host
 * 以不消费模式完成就绪自检"). Verifies every dependency the consuming cycle
 * needs WITHOUT touching the task store, the lease table or the trajectory
 * rows: workspace directory, ownership readability, a loadable tool
 * declaration, a readable trajectory evidence port and resolvable provider
 * credentials.
 */
export async function computeOpenClawWorkerReadiness(workspaceDir: string, options?: {
  ownership?: () => WorkspaceBackgroundOwnership;
  /**
   * Test seam: the pending-task-kind scan the credentials check uses
   * (default: a readonly open of the workspace runtime store).
   */
  pendingTaskKinds?: () => Promise<readonly string[]>;
  /**
   * Test seam for the declaration writer. Production uses the same host-fact
   * writer the consuming cycle uses; writing it here is not consumption — it
   * is idempotent initialization of a fact derived entirely from shipped
   * constants, and it breaks the fresh-install cycle where provisioning must
   * verify readiness before ownership can admit the first consuming worker.
   */
  persistDeclaration?: (workspaceDir: string) => { ok: boolean; reason?: string };
}): Promise<OpenClawWorkerReadinessResult> {
  const workspaceDirResolved = path.resolve(workspaceDir);
  const checks = {
    workspaceDirectory: directoryExists(workspaceDirResolved),
    ownership: false,
    declaration: false,
    evidencePort: false,
    credentials: false,
  };

  const ownership = options?.ownership
    ? options.ownership()
    : readOpenClawWorkspaceOwnership(workspaceDirResolved);
  // Readiness does not require service_host ownership yet (provisioning
  // verifies readiness BEFORE the CAS flip); it requires the marker to be
  // READABLE — an undecidable marker must block provisioning.
  checks.ownership = ownership.status !== 'manifest_unreadable';

  const persistDeclaration = options?.persistDeclaration ?? ((dir: string) => saveHostToolDeclaration(dir, {
    version: HOST_TOOL_DECLARATION_VERSION,
    hostKind: 'openclaw',
    mappings: OPENCLAW_TOOL_SEMANTIC_MAPPINGS,
    declaredAt: new Date().toISOString(),
  }));
  let persistedDeclaration = false;
  try {
    persistedDeclaration = persistDeclaration(workspaceDirResolved).ok === true;
  } catch {
    persistedDeclaration = false;
  }
  const loaded = loadHostToolDeclarations(workspaceDirResolved);
  const openclawDeclaration = loaded.ok
    ? loaded.declarations.find((declaration) => declaration.hostKind === 'openclaw')
    : undefined;
  checks.declaration = persistedDeclaration && openclawDeclaration !== undefined;

  try {
    const port = createWorkspaceBehaviorEvidencePort(workspaceDirResolved, OPENCLAW_TOOL_SEMANTICS);
    const trajectoryDb = path.join(workspaceDirResolved, '.state', 'trajectory.db');
    // PRI-1282 review P2-1: file EXISTENCE is not evidence readability —
    // open the trajectory DB readonly (fileMustExist, never creates) and
    // verify the tables the evidence port actually queries.
    let db: InstanceType<typeof Database> | undefined;
    try {
      db = new Database(trajectoryDb, { readonly: true, fileMustExist: true });
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('tool_calls', 'pain_events')",
      ).all() as { name: string }[];
      // PRI-1282 r5 F8: table NAMES alone are not consumable evidence — the
      // port's queries (workspace-behavior-evidence.ts) need these columns;
      // an older schema missing them must degrade, not pass.
      const hasColumns = (table: string, required: readonly string[]): boolean => {
        const cols = db!.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        const names = new Set(cols.map((c) => c.name));
        return required.every((c) => names.has(c));
      };
      checks.evidencePort = typeof port.assemble === 'function' && tables.length === 2
        && hasColumns('tool_calls', ['id', 'session_id', 'tool_name', 'outcome', 'params_json'])
        && hasColumns('pain_events', ['id', 'session_id', 'canonical_pain_id']);
    } finally {
      db?.close();
    }
  } catch {
    checks.evidencePort = false;
  }

  // Credentials: the consuming cycle resolves a RuntimeProfile PER pending
  // task kind (AGENT_NAME_FOR_TASK_KIND → resolveRuntimeConfigForAgent), so
  // readiness must prove every kind's bound profile — a workspace whose
  // dreamer/scribe/… secret is missing must NOT pass (PRI-1282 review
  // P2-1). Resolution reads env first (non-empty wins), then the
  // console-saved credentials file. A workspace whose runtime store cannot
  // be opened contributes no pending kinds (diagnostician still checked).
  try {
    const config = loadPdConfigForPlugin(workspaceDirResolved);
    const pendingTaskKinds = options?.pendingTaskKinds ?? (async (): Promise<readonly string[]> => {
      try {
        const handle = await createRuntimeStateHandle({ workspaceDir: workspaceDirResolved, readonly: true, bootstrapIfMissing: false });
        try {
          const [pending, retryWait] = await Promise.all([
            handle.stateManager.listTasks({ status: 'pending' }),
            handle.stateManager.listTasks({ status: 'retry_wait' }),
          ]);
          return [...pending, ...retryWait].map((task) => task.taskKind);
        } finally {
          await handle.close();
        }
      } catch {
        return [];
      }
    });
    const kinds = await pendingTaskKinds();
    // PRI-1282 r5 F4: stage tasks are gated with the CONSUMING CYCLE's own
    // stage set and `ignoreAgentEnabled: true` — the shipped default
    // disables philosopher/evaluator/rolloutReviewer yet the full-chain
    // consumer runs them (internalization-consumer-cycle.ts), so the
    // agents[].enabled flag must not fail readiness here. Kinds the cycle
    // would not run contribute nothing; the diagnostician keeps its
    // existing enabled-binding gate.
    const runnerKinds = new Set<string>(
      loadFeatureFlagFromConfig(workspaceDirResolved, 'internalization_full_chain').enabled
        ? FULL_CHAIN_CONSUMER_RUNNER_KINDS
        : DEFAULT_CONSUMER_RUNNER_KINDS,
    );
    const stageAgents = new Set<InternalAgentName>();
    for (const kind of kinds) {
      if (!runnerKinds.has(kind)) continue;
      const agentName = AGENT_NAME_FOR_TASK_KIND[kind];
      if (agentName !== undefined) stageAgents.add(agentName);
    }
    const diagnosticianReady = (() => {
      const binding = resolveAgentRuntimeBinding(config.effective, 'diagnostician');
      return binding.ok === true
        && checkAgentRuntimeReadiness(binding.profile, (name) => process.env[name]).readiness === 'ready';
    })();
    checks.credentials = config.ok === true
      && diagnosticianReady
      && [...stageAgents].every((agentName) => !isRuntimeConfigError(
        resolveRuntimeConfigForAgent(config.effective, agentName, {
          getEnvVar: (name) => process.env[name],
          ignoreAgentEnabled: true,
        }),
      ));
  } catch {
    checks.credentials = false;
  }

  const failed = (Object.keys(checks) as Array<keyof typeof checks>).filter((key) => !checks[key]);
  if (failed.length > 0) {
    return {
      mode: 'degraded',
      workspaceDir: workspaceDirResolved,
      checks,
      reason: `openclaw_worker_readiness_failed:${failed.join('|')}`,
      nextAction: failed.includes('declaration')
        ? 'The OpenClaw host tool declaration could not be persisted or validated; check write access to the workspace .pd tree, then retry the provisioning verification.'
        : failed.includes('evidencePort')
          ? 'The workspace has no readable trajectory database yet; let the OpenClaw gateway collect evidence, then retry.'
          : failed.includes('credentials')
            ? 'Export the provider API key the workspace config references (see .pd/config.yaml apiKeyEnv), then retry.'
            : 'Fix the failing readiness checks and retry the provisioning verification.',
    };
  }
  return { mode: 'ready', workspaceDir: workspaceDirResolved, checks };
}

// ─── The cycle ───────────────────────────────────────────────────────────────

const WORKER_OWNER = 'service-host-worker';

export async function runOpenClawWorkspaceWorkerCycle(
  options: OpenClawWorkerCycleOptions,
): Promise<OpenClawWorkerCycleResult> {
  const workspaceDir = path.resolve(options.workspaceDir);
  const logger = workerLogger(options.logger);
  const emitEvent = options.emitEvent ?? ((event: string, payloadJson: string) => SystemLogger.log(workspaceDir, event, payloadJson));
  const cycleStartedAt = options.now ?? new Date();

  if (!directoryExists(workspaceDir)) {
    return {
      workspaceDir,
      mode: 'degraded',
      reason: 'openclaw_workspace_directory_missing',
      nextAction: 'Point --workspace at the canonical OpenClaw workspace directory registered in the install manifest.',
    };
  }

  // ── Ownership gate (§8.4): only service_host_owned is consumable. ──
  beginStage(workspaceDir, 'ownership_check');
  const ownership = options.ownership ? options.ownership() : readOpenClawWorkspaceOwnership(workspaceDir);
  if (ownership.status === 'manifest_unreadable') {
    const result: OpenClawWorkerCycleResult = {
      workspaceDir,
      mode: 'degraded',
      reason: `openclaw_owner_marker_unreadable:${ownership.reason}`,
      nextAction: ownership.nextAction,
    };
    finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'degraded', reason: result.reason });
    return result;
  }
  if (ownership.status !== 'service_host_owned') {
    const result: OpenClawWorkerCycleResult = {
      workspaceDir,
      mode: 'paused',
      reason: `openclaw_workspace_not_service_host_owned:${ownership.status}`,
      nextAction: 'Provision or repair this workspace with the PD installer (npx create-principles-disciple) so it is marked service_host_owned, then verify pd service status. Manual worker invocation does not consume non-Service-Host-owned workspaces.',
    };
    finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'paused', reason: result.reason });
    return result;
  }

  // ── Declaration: persist (host fact from code constants, codex-worker
  // pattern) then load + validate — a worker whose declaration cannot land
  // must degrade instead of running host-neutral consumers without it. ──
  beginStage(workspaceDir, 'declaration');
  const declarationReport: OpenClawWorkerCycleStepReport['declaration'] = { persisted: false, validated: false };
  try {
    const persisted = saveHostToolDeclaration(workspaceDir, {
      version: HOST_TOOL_DECLARATION_VERSION,
      hostKind: 'openclaw',
      mappings: OPENCLAW_TOOL_SEMANTIC_MAPPINGS,
      declaredAt: new Date().toISOString(),
    });
    declarationReport.persisted = persisted.ok;
    if (!persisted.ok) declarationReport.reason = persisted.reason;
  } catch (error) {
    declarationReport.reason = error instanceof Error ? error.message : String(error);
  }
  try {
    const loaded = loadHostToolDeclarations(workspaceDir);
    if (loaded.ok) {
      const declaration = loaded.declarations.find((entry) => entry.hostKind === 'openclaw');
      if (declaration !== undefined) {
        declarationReport.validated = true;
        declarationReport.version = declaration.version;
      } else if (declarationReport.reason === undefined) {
        declarationReport.reason = 'openclaw_declaration_missing';
      }
    } else if (declarationReport.reason === undefined) {
      declarationReport.reason = loaded.reason;
    }
  } catch (error) {
    if (declarationReport.reason === undefined) {
      declarationReport.reason = error instanceof Error ? error.message : String(error);
    }
  }
  if (!declarationReport.persisted || !declarationReport.validated) {
    const reason = `openclaw_tool_declaration_unavailable:${declarationReport.reason ?? 'unknown'}`;
    const result: OpenClawWorkerCycleResult = {
      workspaceDir,
      mode: 'degraded',
      reason,
      nextAction: 'Run the OpenClaw gateway once in this workspace (it refreshes .pd/host-tool-semantics/openclaw.json), then retry the worker cycle.',
      report: {
        ownership: { state: ownership.status, generation: ownership.generation, source: 'record' },
        declaration: declarationReport,
        downstream: { ran: false, skipReason: 'declaration_unavailable' },
        diagnostician: { served: false, status: 'skipped', reason: 'declaration_unavailable' },
      },
    };
    finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'degraded', reason });
    return result;
  }

  // ── The shared bounded downstream cycle (PRI-624 slice C) with the
  // OpenClaw host facts: catalog, semantics, hostKinds, the SystemLogger
  // event stream. PRI-1278: this worker is now the ONLY driver of that
  // cycle for OpenClaw workspaces — the Gateway consumer is deleted. ──
  beginStage(workspaceDir, 'downstream_cycle');
  let outcome: InternalizationConsumerCycleOutcome | undefined;
  let cycleError: Error | undefined;
  try {
    outcome = await runInternalizationConsumerCycle(workspaceDir, {
      owner: WORKER_OWNER,
      logLabel: 'OpenClawWorker',
      logger,
      emitEvent,
      hostToolCatalog: {
        readOnlyTools: READ_ONLY_TOOL_NAMES,
        writeTools: [...LOW_RISK_WRITE_TOOL_NAMES, ...HIGH_RISK_TOOL_NAMES, ...AGENT_TOOL_NAMES],
      },
      toolSemantics: OPENCLAW_TOOL_SEMANTICS,
      hostKinds: ['openclaw'],
      // Host-neutral read-only trajectory evidence (the Codex worker's
      // production pattern): no TrajectoryRegistry singleton to own or
      // dispose, no Gateway process required.
      behaviorEvidence: createWorkspaceBehaviorEvidencePort(workspaceDir, OPENCLAW_TOOL_SEMANTICS),
    });
  } catch (error) {
    cycleError = error instanceof Error ? error : new Error(String(error));
    logger.error(`[PD:OpenClawWorker] Internalization consumer cycle failed: ${cycleError.message}`);
    emitEvent('INTERNALIZATION_CONSUMER_CYCLE_FAILED', JSON.stringify({ message: cycleError.message.slice(0, 200), driver: openclawWorkerCycleDriver() }));
  }

  // ── SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001 — automatic pain evidence
  // recovery patrol, BEFORE the target-evidence reconcile. Detection derives
  // from existing data only (censored skeleton rows / unbound-but-correlatable
  // pains); at most ONE recovery execution per cycle; consent is re-read per
  // attempt inside the shared recovery authority (fail-closed). Every outcome
  // — recovered, skipped, terminal — is a structured witness; nothing is
  // silent, and no pain may rest in an undocumented middle state (Owner
  // directive 2026-12-07: automation is the product, pains never suspend).
  beginStage(workspaceDir, 'pain_evidence_recovery');
  const patrolReport: Record<string, unknown> = { scanned: 0, incomplete: 0, recovered: 0, skipped: 0, terminal: 0, errors: [] as string[] };
  try {
    const trajectoryDbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    if (fs.existsSync(trajectoryDbPath)) {
      const attempts = readRecoveryAttempts(workspaceDir);
      const pains = scanRecentPipelinePains(trajectoryDbPath, 30);
      // A durable reopen request outlives the scan window. It is written when
      // a diagnosis wins the race for a family AFTER recovered evidence landed,
      // and `pd pain recover-evidence --confirm` can produce that for a pain
      // older than the window or beyond its row limit. Every pending request is
      // enumerated here, whatever the scan returned — and served FIRST: one
      // recovery runs per cycle, so a request queued behind the scanned pains
      // could wait behind each of them every cycle.
      const isRequested = (painId: string): boolean => attempts[painId]?.reopenPending === true;
      const requested: typeof pains = pains.filter((pain) => isRequested(pain.painId));
      for (const [painId, record] of Object.entries(attempts)) {
        if (record.reopenPending === true && !pains.some((pain) => pain.painId === painId)) {
          requested.push({ painId, sessionId: null, createdAt: '' });
        }
      }
      pains.splice(0, pains.length, ...requested, ...pains.filter((pain) => !isRequested(pain.painId)));
      const agentDbs = options.openclawAgentDbs ?? discoverOpenclawAgentDbs();
      patrolReport.scanned = pains.length;
      let executedThisCycle = false;
      // Review P1/P2 (PR #2968): the patrol consults and writes AUTHORITATIVE
      // task state through one shared handle — the pain_events capture-time
      // row is never the binding authority (it goes stale after recovery),
      // and terminal unrecoverable truth must live in the task payload, not
      // only in the sidecar attempts file (P4 single source of truth).
      const patrolHandle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
      const authoritativeBinding = async (painId: string): Promise<string | null> => {
        try {
          const task = await patrolHandle.stateManager.getTask(`diagnosis_${painId}`);
          if (task?.diagnosticJson) {
            const parsed: unknown = JSON.parse(task.diagnosticJson);
            if (isPlainRecord(parsed) && typeof parsed.sessionIdHint === 'string' && parsed.sessionIdHint.length > 0) {
              return parsed.sessionIdHint;
            }
          }
        } catch { /* fall through to the capture-time row */ }
        return null;
      };
      const writeTerminalToTask = async (painId: string, reason: string): Promise<void> => {
        try {
          const taskId = `diagnosis_${painId}`;
          const task = await patrolHandle.stateManager.getTask(taskId);
          if (!task) return;
          let payload: Record<string, unknown> = {};
          try {
            const parsed: unknown = JSON.parse(task.diagnosticJson ?? '{}');
            if (isPlainRecord(parsed)) payload = parsed;
          } catch { payload = {}; }
          payload.evidenceRecovery = {
            ...(isPlainRecord(payload.evidenceRecovery) ? payload.evidenceRecovery : {}),
            unrecoverable: { reason, classifiedAt: new Date().toISOString() },
          };
          await patrolHandle.stateManager.updateTaskDiagnosticJson(taskId, JSON.stringify(payload));
        } catch { /* terminal marking is best-effort; the sidecar record remains authoritative for patrol skipping */ }
      };
      // One recovery run and its bookkeeping. A pain reaches the runner two
      // ways — through the classification below, or through a pending reopen
      // request — and both settle the outcome the same way.
      const runAndSettle = async (painId: string): Promise<void> => {
        const prior = attempts[painId];
        const outcome = await runPainEvidenceRecovery({
          workspaceDir, painId, mode: 'execute',
          ...(options.openclawAgentDbs !== undefined ? { openclawAgentDbs: options.openclawAgentDbs } : {}),
        });
        // One recovery runs per cycle. A deferral ran nothing (the family is
        // in flight) and must not use up that execution: a diagnosis that stays
        // leased over several cycles would otherwise take the slot every time
        // and starve every pain behind it — a pending reopen request included.
        if (outcome.status !== 'deferred') executedThisCycle = true;
        if (outcome.status === 'recovered') {
          writeRecoveryAttempt(workspaceDir, painId, {
            attempts: (prior?.attempts ?? 0) + 1,
            lastAttemptAt: new Date().toISOString(),
            terminalReason: null,
          });
          patrolReport.recovered = (patrolReport.recovered as number) + 1;
          emitEvent('OPENCLAW_WORKER_PAIN_RECOVERY_EXECUTED', JSON.stringify({
            painId,
            sessionId: outcome.sessionId,
            userTurnsFilled: outcome.userTurnsFilled,
            userTurnsInserted: outcome.userTurnsInserted,
            assistantTurnsInserted: outcome.assistantTurnsInserted,
            reopened: outcome.reopened,
            alreadyRecovered: outcome.alreadyRecovered,
          }));
        } else if (outcome.status === 'refused') {
          // Consent-class refusals are the Owner's explicit choice — never
          // burn retry budget on them. Permanent evidence-loss refusals go
          // terminal immediately; transient ones consume budget.
          if (outcome.reason === 'consent_not_granted') {
            patrolReport.skipped = (patrolReport.skipped as number) + 1;
            emitEvent('OPENCLAW_WORKER_PAIN_RECOVERY_SKIPPED', JSON.stringify({ painId, reason: outcome.reason }));
          } else {
            const permanent = outcome.reason === 'binding_anchor_not_found'
              || outcome.reason === 'binding_conflict'
              || outcome.reason === 'session_not_in_host_transcript';
            const attemptsNow = (prior?.attempts ?? 0) + 1;
            writeRecoveryAttempt(workspaceDir, painId, {
              attempts: attemptsNow,
              lastAttemptAt: new Date().toISOString(),
              terminalReason: permanent || attemptsNow >= RECOVERY_MAX_ATTEMPTS ? outcome.reason : null,
            });
            if (permanent || attemptsNow >= RECOVERY_MAX_ATTEMPTS) {
              await writeTerminalToTask(painId, outcome.reason);
              patrolReport.terminal = (patrolReport.terminal as number) + 1;
              emitEvent('OPENCLAW_WORKER_PAIN_RECOVERY_TERMINAL', JSON.stringify({ painId, reason: outcome.reason }));
            } else {
              (patrolReport.errors as string[]).push(`recovery_refused:${painId}:${outcome.reason}`);
            }
          }
        } else if (outcome.status === 'deferred') {
          // The diagnosis of this pain is running right now; recovery wrote
          // nothing and waits for it — evidence landing behind a running
          // diagnosis would never be re-opened. Retry next cycle without
          // burning budget; the skip is reported, not silent (rc-9).
          patrolReport.skipped = (patrolReport.skipped as number) + 1;
          emitEvent('OPENCLAW_WORKER_PAIN_RECOVERY_SKIPPED', JSON.stringify({ painId, reason: outcome.reason, leased: outcome.leased }));
        } else if (outcome.status === 'partial_lease_conflict') {
          // A diagnosis leased the family between the runner's in-flight check
          // and its handoff. Recovered evidence keeps a durable reopen request
          // that the runner fulfills next cycle once nothing is in flight —
          // until then the family is progressing on its own and no budget is
          // burnt. Reported, not silent (rc-9).
          patrolReport.skipped = (patrolReport.skipped as number) + 1;
          emitEvent('OPENCLAW_WORKER_PAIN_RECOVERY_SKIPPED', JSON.stringify({
            painId, reason: outcome.status, leased: outcome.leased, reopenPending: outcome.reopenPending,
          }));
        }
      };
      try {
      for (const pain of pains) {
        const prior = attempts[pain.painId];
        // A durable reopen request means recovered evidence sits in the store
        // with no diagnosis owning it. The runner fulfills it before anything
        // is classified: the counts say "complete" (the evidence landed), the
        // budget may be spent, a terminal verdict may have been recorded since
        // — and a verdict written now would END the request before the re-open
        // was handed off. Only the runner answers the request: fulfilled, or
        // refused for good.
        if (prior?.reopenPending === true) {
          patrolReport.incomplete = (patrolReport.incomplete as number) + 1;
          if (executedThisCycle) continue;
          await runAndSettle(pain.painId);
          continue;
        }
        // Retry scheduling (PRI-1347): permanent verdicts never retry,
        // budget-exhaustion re-examines once per cooldown, attempts are spaced
        // so a transient gap has time to close instead of convicting the pain
        // inside minutes. Scheduling waits count as deferred, not skipped.
        const eligibility = patrolRecoveryEligibility(prior, Date.now());
        if (!eligibility.eligible) {
          if (eligibility.reason !== 'terminal_permanent') {
            patrolReport.deferredRetry = ((patrolReport.deferredRetry as number | undefined) ?? 0) + 1;
          }
          continue;
        }
        // Authoritative binding first; the capture-time event row is only a
        // fallback hint for never-recovered pains.
        const binding = (await authoritativeBinding(pain.painId)) ?? pain.sessionId;
        // D1(b) count-only probe: consent-gated, no content extraction. A store
        // that cannot answer — unreadable, or it holds no row of the session —
        // yields null and the probe asks the next store; null never reads as zero.
        let transcriptUserTurnCount: number | null = null;
        if (binding !== null && binding !== 'cli'
          && readSourceMaterialAuthorization({ workspaceDir, hostKind: 'openclaw' }).status === 'authorized') {
          for (const dbPath of agentDbs) {
            const count = countOpenclawTranscriptUserTurns(dbPath, binding);
            if (count !== null) {
              transcriptUserTurnCount = count;
              break;
            }
          }
        }
        const classification = classifyPainEvidenceCompleteness({
          trajectoryDbPath,
          painId: pain.painId,
          boundSessionId: binding,
          transcriptUserTurnCount,
        });
        if (classification.status === 'unclassified') {
          // Could not read the store is neither "complete" nor "unrecoverable":
          // skip this cycle with a structured reason — no terminal verdict, no
          // budget (rc-9). The next cycle reads again.
          (patrolReport.errors as string[]).push(`evidence_classification_failed:${pain.painId}:${classification.reason}`);
          continue;
        }
        // A still-waiting task is never complete — see painNeedsRecoveryAttempt
        // (the complete-skip below is subsumed by that decision; a waiting
        // task must fall through to recovery even when evidence is complete).
        let waitingForReceipt = false;
        try {
          const task = await patrolHandle.stateManager.getTask(`diagnosis_${pain.painId}`);
          if (task?.diagnosticJson) {
            const parsed: unknown = JSON.parse(task.diagnosticJson);
            if (isPlainRecord(parsed) && isPlainRecord(parsed.recovery) && parsed.recovery.state === 'waiting_for_receipt') {
              waitingForReceipt = true;
            }
          }
        } catch { /* unreadable task state degrades to the evidence classification */ }
        if (!painNeedsRecoveryAttempt(classification.status, waitingForReceipt)) continue;
        if (classification.status === 'complete' && waitingForReceipt) {
          patrolReport.waitingReceipt = ((patrolReport.waitingReceipt as number | undefined) ?? 0) + 1;
        }
        patrolReport.incomplete = (patrolReport.incomplete as number) + 1;

        if (classification.status === 'unrecoverable_no_correlation') {
          // No first-party anchor exists — retrying can never fix this. Go
          // terminal immediately so the pain never sits in silent limbo.
          writeRecoveryAttempt(workspaceDir, pain.painId, {
            attempts: prior?.attempts ?? 0,
            lastAttemptAt: new Date().toISOString(),
            terminalReason: 'unrecoverable_no_correlation',
          });
          await writeTerminalToTask(pain.painId, 'unrecoverable_no_correlation');
          patrolReport.terminal = (patrolReport.terminal as number) + 1;
          emitEvent('OPENCLAW_WORKER_PAIN_RECOVERY_TERMINAL', JSON.stringify({ painId: pain.painId, reason: 'unrecoverable_no_correlation' }));
          continue;
        }
        if (executedThisCycle) continue;
        // A cooldown re-examination is exactly the decision to spend one more
        // attempt — the spent budget must not pre-empt it (the verdict is
        // rewritten from the fresh outcome, never carried silently).
        if (!eligibility.cooldownRetry && (prior?.attempts ?? 0) >= RECOVERY_MAX_ATTEMPTS) {
          writeRecoveryAttempt(workspaceDir, pain.painId, {
            attempts: prior?.attempts ?? 0,
            lastAttemptAt: prior?.lastAttemptAt ?? new Date().toISOString(),
            terminalReason: 'recovery_budget_exhausted',
          });
          await writeTerminalToTask(pain.painId, 'recovery_budget_exhausted');
          patrolReport.terminal = (patrolReport.terminal as number) + 1;
          emitEvent('OPENCLAW_WORKER_PAIN_RECOVERY_TERMINAL', JSON.stringify({ painId: pain.painId, reason: 'recovery_budget_exhausted' }));
          continue;
        }

        await runAndSettle(pain.painId);
      }
      } finally {
        await patrolHandle.close().catch(() => undefined);
      }
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 80) : 'unknown';
    (patrolReport.errors as string[]).push(`pain_evidence_recovery_patrol_failed:${detail}`);
  }
  if ((patrolReport.incomplete as number) > 0 || (patrolReport.errors as string[]).length > 0) {
    emitEvent('OPENCLAW_WORKER_PAIN_RECOVERY_PATROL', JSON.stringify(patrolReport));
  }

  // ── PRI-1296 — exact target-turn evidence reconcile BEFORE the L3
  // diagnosis candidate pick. The shared picker excludes waiting tasks, so a
  // reconcile failure cannot make waiting evidence consumable; the failure is
  // still reported as bounded worker evidence (rc-9). ──
  let targetEvidenceReconcile: TargetEvidenceReconcileReport | undefined;
  try {
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
    try {
      targetEvidenceReconcile = await reconcileWaitingTargetEvidenceTasks({
        stateManager: handle.stateManager,
        readTargetTurnEvidence: (sessionId, turnId) => readOpenclawTargetTurnEvidence(workspaceDir, sessionId, turnId),
        sourceMaterialAuthorization: createConsentLedgerSourceMaterialAuthorization(workspaceDir),
        hostKind: 'openclaw',
        nowIso: new Date().toISOString(),
      });
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 80) : 'unknown';
    targetEvidenceReconcile = {
      checked: 0,
      flipped: 0,
      backfilled: 0,
      blocked: 0,
      stillWaiting: 0,
      errors: [`target_evidence_reconcile_failed:${detail}`],
    };
  }
  if (targetEvidenceReconcile.flipped > 0 || targetEvidenceReconcile.blocked > 0 || targetEvidenceReconcile.errors.length > 0) {
    emitEvent('OPENCLAW_WORKER_TARGET_EVIDENCE_RECONCILE', JSON.stringify(targetEvidenceReconcile));
  }

  // ── L3 — one bounded diagnosis per cycle (flag + capability + consent
  // checks live inside). ──
  beginStage(workspaceDir, 'diagnosis_execution');
  let diagnostician: PendingDiagnosticianRunResult | undefined;
  let diagnosticianFailed = false;
  try {
    diagnostician = await runPendingDiagnosticianOnce({ workspaceDir });
  } catch (error) {
    diagnosticianFailed = true;
    const message = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    emitEvent('DIAGNOSTICIAN_AUTO_RUN_FAILED', JSON.stringify({ message }));
  }

  // R5: one bounded idle-turn audit after diagnosis/internalization work.
  // Auditor unavailability is observable but non-fatal to the worker cycle.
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
    auditor: idleAuditor
  });

  const downstream = outcome !== undefined
    ? {
        ran: outcome.ran,
        ...(outcome.runStatus !== undefined ? { runStatus: outcome.runStatus } : {}),
        ...(outcome.skipReason !== undefined ? { skipReason: outcome.skipReason } : {}),
        ...(outcome.taskId !== undefined ? { taskId: outcome.taskId } : {}),
        ...(outcome.taskKind !== undefined ? { taskKind: outcome.taskKind } : {}),
      }
    : { ran: false, skipReason: cycleError !== undefined ? 'cycle_error' : 'not_attempted' };
  const diagnosticianReport: OpenClawWorkerCycleStepReport['diagnostician'] = diagnostician !== undefined
    ? {
        served: diagnostician.served,
        status: diagnostician.served ? 'succeeded' : diagnostician.reason === 'no_candidate' ? 'no_candidate' : 'skipped',
        ...(diagnostician.reason !== undefined ? { reason: diagnostician.reason } : {}),
        ...(diagnostician.taskId !== undefined ? { taskId: diagnostician.taskId } : {}),
      }
    : { served: false, status: diagnosticianFailed ? 'failed' : 'skipped' };

  const report: OpenClawWorkerCycleStepReport = {
    ownership: { state: ownership.status, generation: ownership.generation, source: 'record' },
    declaration: declarationReport,
    downstream,
    targetEvidenceReconcile,
    diagnostician: diagnosticianReport,
    idleAudit,
  };

  if (cycleError !== undefined) {
    const result: OpenClawWorkerCycleResult = {
      workspaceDir,
      mode: 'degraded',
      reason: `openclaw_consumer_cycle_error:${cycleError.message.slice(0, 160)}`,
      nextAction: 'Inspect the SystemLogger INTERNALIZATION_CONSUMER_* events for this workspace; the task state is durable and the next cycle retries.',
      report,
    };
    finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'degraded', reason: result.reason });
    return result;
  }

  // ready: the bounded cycle completed. `ran=false` is a legal empty cycle —
  // business progress evidence comes from the task-state diff, not from
  // process success (FR-10 / pd.worker-adapter.v1 semantics).
  finalizeLiveness(workspaceDir, cycleStartedAt, { mode: 'ready' });
  return { workspaceDir, mode: 'ready', report };
}
