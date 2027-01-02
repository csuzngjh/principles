/**
 * The unified read-only Service Host status contract (SPEC §7/§8, task §5) —
 * ONE document Companion/Console/the CLI all read. Every clause derives from
 * its OWN witness (ERR-182):
 *
 *   registered / enabled / triggerInterval / OS lastRun  ← the OS scheduler
 *   lastRun / lastOutcome / mode / triggerSource          ← <pdHome>/service/run-once-status.json
 *   lastProgressAt                                        ← the cross-run progress store
 *   workspace owner states + binding sources (hosts,     ← a fresh read-only discovery
 *     listing sources, on-disk checks, verdict reason)
 *
 * The composition NEVER starts a Worker, NEVER writes business data, and
 * never lets one witness stand in for another (registered ≠ enabled ≠
 * running ≠ completed ≠ business_progress). A witness that cannot be read is
 * reported as degraded/unreadable — permission denial is never reported as
 * "not installed".
 */
import { collectHostWorkspaceClaims, type BindingReadDiagnostic, type HostClaimReaders } from '@principles/install-layout';
import type { InstallIdentity } from '../install-identity.js';
import { readManifest, claimOptionsFor, defaultListDir, hostRootReports, discoveryIncompleteRoots } from '../coordinator-common.js';
import { bounded, discoverWorkspaces, type WorkspaceDiscoveryEntry } from '../workspace-discovery.js';
import { readShadowProgress } from '../shadow-progress-store.js';
import {
  readWorkspaceExecutionObservability,
  type WorkspaceExecutionObservability,
} from '../status/execution-observability.js';
import {
  readActiveReleaseFacts,
  readServiceRunStatus,
  type ActiveReleaseFacts,
  type ServiceRunStatus,
} from '../status/service-run-status.js';
import { runSchedulerLifecycle, type SchedulerLifecycleOptions, type SchedulerLifecycleResult } from './index.js';

export const SERVICE_HOST_STATUS_SCHEMA_VERSION = 'pd.service-status.v1';

export interface ServiceHostStatusWorkspace {
  readonly canonicalDir: string;
  readonly discoveryVerdict: WorkspaceDiscoveryEntry['verdict'];
  readonly ownerState: string;
  readonly effectiveOwner: string;
  readonly hosts: readonly string[];
  /**
   * PRI-1278 Phase 5: a Service-Host-only install legitimately owns a
   * workspace with NO host binding. That is not an error — it is the honest
   * `waiting_for_host_binding` state, never a fabricated worker capability.
   */
  readonly hostBindingState: 'bound' | 'waiting_for_host_binding';
  /**
   * Additive per-workspace execution observability (P3 background
   * throughput/execution observability): backlog + recent-execution facts
   * derived read-only from this workspace's OWN state.db at status-read
   * time. Workspace-isolated; `unavailable` (never fake-zero) when the
   * store is missing/unreadable/corrupt. Absent only in documents composed
   * before this clause existed — consumers must treat absence as "not
   * reported", not as an empty queue.
   */
  readonly executionObservability?: WorkspaceExecutionObservability;
  /**
   * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §4.1 (discovery must carry its
   * sources): every binding fact of this target travels with it — who listed
   * it (the install manifest, or which host's claim and how it was
   * established), the on-disk checks, and the structured reason / next action
   * of a non-authorized verdict. A Console must read these to bind a card to a
   * real target; it must never infer a binding from a directory name, take
   * "the first" entry, or fall back to another host.
   */
  readonly sources: readonly WorkspaceDiscoveryEntry['sources'][number][];
  readonly checks: WorkspaceDiscoveryEntry['checks'];
  readonly reason?: string;
  readonly nextAction?: string;
}

export interface ServiceHostStatusManagedExecution {
  readonly canonicalDir: string;
  readonly hostKind: string | null;
  readonly admission: 'executed' | 'skipped';
  readonly skipReason?: string;
  readonly skipNextAction?: string;
  readonly workspaceState: string;
  /**
   * Why an executed cycle ended as it did: a degraded or failed cycle keeps
   * its reason and next action here. Bounded strings only — never the worker
   * report itself (which can carry workspace-local payload).
   */
  readonly cycleOutcome?: string;
  readonly cycleReason?: string;
  readonly cycleNextAction?: string;
  readonly catchUpInitialIngests?: number;
  readonly lastProgressAt: string | null;
  readonly lastProgressSource: string | null;
}

export interface ServiceHostStatusDocument {
  readonly schemaVersion: typeof SERVICE_HOST_STATUS_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly installation: {
    readonly pdHome: string;
    readonly homeDir: string;
    readonly homeSource: InstallIdentity['homeSource'];
    readonly mode: InstallIdentity['mode'];
    readonly activeRelease: ActiveReleaseFacts;
  };
  readonly platform: string;
  readonly scheduler: {
    /** The platform adapter ran and reported facts. false = unavailable/failed (reason present). */
    readonly available: boolean;
    readonly registered: boolean | null;
    readonly enabled: boolean | null;
    readonly taskName: string | null;
    /** What this install's registration invokes (trusted: verified against the OS state when registered). */
    readonly triggerConfiguration: {
      readonly intervalMs: number | null;
      readonly nodePath: string | null;
      readonly cliEntry: string | null;
    } | null;
    /** OS-level witness (distinct from the run-once status file). */
    readonly osLastRunAt: string | null;
    readonly osLastResult: string | null;
    /** OS loaded/running witness — independent from enabled (task §9). */
    readonly osActive: boolean | null;
    readonly reason?: string;
    readonly nextAction?: string;
  };
  /** The latest persisted run-once outcome (file witness). */
  readonly lastRun: {
    readonly runId: string;
    readonly outcome: ServiceRunStatus['outcome'];
    readonly mode: 'dry-run' | 'managed' | 'unknown';
    readonly triggerSource: ServiceRunStatus['triggerSource'];
    /** 'scheduler'/'manual' is the run's SELF-DECLARED flag (task §11 review) —
     *  written by the run-once process itself, not verified OS evidence. */
    readonly triggerSourceCredibility: 'self-declared';
    readonly startedAt: string;
    readonly completedAt: string;
    readonly durationMs: number;
    readonly reason?: string;
    readonly nextAction: string;
    /** Additive latest-cycle admission evidence; execution payload/results are deliberately not copied here. */
    readonly managed?: {
      readonly progressCarryVerdict: 'ok' | 'missing' | 'corrupt' | 'unreadable' | 'not_evaluated';
      readonly emptyReason?: 'no_service_host_owned_workspaces';
      readonly agedLocalReportNeedsReview?: true;
      readonly executions: readonly ServiceHostStatusManagedExecution[];
    };
  } | null;
  readonly lastRunRead: 'ok' | 'missing' | 'unreadable' | 'corrupt';
  readonly lastRunReadDetail?: string;
  readonly lastProgressAt: string | null;
  readonly workspaces: readonly ServiceHostStatusWorkspace[];
  /**
   * When the workspace bindings above were last sampled (a fresh read-only
   * discovery). Absent when no install manifest could be read — then the
   * empty `workspaces` list means "not sampled", never "no workspaces".
   */
  readonly discoverySampledAt?: string;
  /** Every degraded/unreadable witness, each with its own reason (never folded away). */
  readonly degradedReasons: readonly string[];
  readonly nextAction: string;
}

export type ServiceHostStatusResult =
  | { readonly ok: true; readonly status: ServiceHostStatusDocument }
  | { readonly ok: false; readonly reason: string; readonly nextAction: string };

export interface ServiceHostStatusOptions extends SchedulerLifecycleOptions {
  readonly claimReaders?: HostClaimReaders;
}

/**
 * Project ONE discovery entry into the status contract. Exported so the
 * `waiting_for_host_binding` rule (PRI-1278 Phase 5) is testable without
 * touching the real OS scheduler.
 */
export function toServiceHostStatusWorkspace(entry: WorkspaceDiscoveryEntry): ServiceHostStatusWorkspace {
  return {
    canonicalDir: entry.canonicalDir,
    discoveryVerdict: entry.verdict,
    ownerState: entry.owner.state,
    effectiveOwner: entry.owner.effectiveOwner,
    hosts: [...entry.hosts],
    hostBindingState: entry.hosts.length > 0 ? 'bound' : 'waiting_for_host_binding',
    sources: entry.sources.map((source) => ({ ...source })),
    checks: { ...entry.checks },
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    ...(entry.nextAction !== undefined ? { nextAction: entry.nextAction } : {}),
  };
}

function lastRunModeOf(status: ServiceRunStatus): 'dry-run' | 'managed' | 'unknown' {
  if (status.dryRun) return 'dry-run';
  if (status.managed !== undefined) return 'managed';
  return 'unknown';
}

/**
 * Compose the unified status document. Read-only: this path takes no lock,
 * starts no Worker and writes no business data.
 */
export async function composeServiceHostStatus(options: ServiceHostStatusOptions): Promise<ServiceHostStatusResult> {
  const lifecycle: SchedulerLifecycleResult = await runSchedulerLifecycle('status', options);
  // Capture the union's failure arm once — TypeScript cannot narrow
  // `lifecycle.identity === undefined` across the two variants.
  const schedulerFailure: { reason: string; nextAction: string } | null = lifecycle.ok
    ? null
    : { reason: lifecycle.reason, nextAction: lifecycle.nextAction };
  if (lifecycle.identity === undefined) {
    // Identity-level refusal — nothing else can be reported truthfully.
    return { ok: false, reason: lifecycle.ok ? 'status_unavailable' : schedulerFailure?.reason ?? 'status_unavailable', nextAction: schedulerFailure?.nextAction ?? 'Retry pd service status.' };
  }
  const identity: InstallIdentity = lifecycle.identity;

  const degradedReasons: string[] = [];

  // ── Scheduler witness (OS truth) ──
  const scheduler: ServiceHostStatusDocument['scheduler'] = lifecycle.ok
    ? {
        available: true,
        registered: lifecycle.facts.registered,
        enabled: lifecycle.facts.enabled,
        taskName: lifecycle.facts.taskName,
        triggerConfiguration: {
          intervalMs: lifecycle.facts.triggerIntervalMs ?? null,
          nodePath: lifecycle.registration.nodePath,
          cliEntry: lifecycle.registration.cliEntry,
        },
        osLastRunAt: lifecycle.facts.lastRunAt,
        osLastResult: lifecycle.facts.lastResult,
        osActive: lifecycle.facts.active ?? null,
      }
    : {
        available: false,
        registered: null,
        enabled: null,
        taskName: null,
        triggerConfiguration: null,
        osLastRunAt: null,
        osLastResult: null,
        osActive: null,
        ...(schedulerFailure !== null ? { reason: schedulerFailure.reason, nextAction: schedulerFailure.nextAction } : {}),
      };
  if (schedulerFailure !== null) {
    // The scheduler witness failed (unavailable/permission/query) — the rest
    // of the document stays truthful and the failure is explicit.
    degradedReasons.push(`scheduler:${schedulerFailure.reason}`);
  } else if (lifecycle.ok && lifecycle.facts.degradedReasons !== undefined) {
    // Per-witness unreadable reasons from the OS probes (task §9): a
    // partially-readable registration is degraded, not silently healthy.
    for (const reason of lifecycle.facts.degradedReasons) {
      degradedReasons.push(`scheduler:${reason}`);
    }
  }

  // ── Last-run witness (status file) ──
  const lastRunRead = readServiceRunStatus(identity.pdHome);
  const lastRunVerdict: ServiceHostStatusDocument['lastRunRead'] = lastRunRead.ok ? 'ok' : lastRunRead.verdict;
  const lastRunDetail: string | undefined = lastRunRead.ok ? undefined : lastRunRead.detail;
  const lastRun: ServiceHostStatusDocument['lastRun'] = lastRunRead.ok
    ? {
        runId: lastRunRead.status.runId,
        outcome: lastRunRead.status.outcome,
        mode: lastRunModeOf(lastRunRead.status),
        triggerSource: lastRunRead.status.triggerSource,
        triggerSourceCredibility: 'self-declared',
        startedAt: lastRunRead.status.startedAt,
        completedAt: lastRunRead.status.completedAt,
        durationMs: lastRunRead.status.durationMs,
        ...(lastRunRead.status.reason !== undefined ? { reason: lastRunRead.status.reason } : {}),
        nextAction: lastRunRead.status.nextAction,
        ...(lastRunRead.status.managed !== undefined
          ? {
              managed: {
                progressCarryVerdict: lastRunRead.status.managed.progressCarryVerdict,
                ...(lastRunRead.status.managed.emptyReason !== undefined ? { emptyReason: lastRunRead.status.managed.emptyReason } : {}),
                ...(lastRunRead.status.managed.agedLocalReportNeedsReview === true ? { agedLocalReportNeedsReview: true as const } : {}),
                executions: lastRunRead.status.managed.executions.map((execution) => ({
                  canonicalDir: execution.canonicalDir,
                  hostKind: execution.hostKind,
                  admission: execution.admission,
                  ...(execution.skipReason !== undefined ? { skipReason: execution.skipReason } : {}),
                  ...(execution.skipNextAction !== undefined ? { skipNextAction: execution.skipNextAction } : {}),
                  workspaceState: execution.workspaceState,
                  // WHY the cycle ended as it did: a degraded or failed cycle
                  // keeps its reason and next action on the status surface.
                  // Bounded strings only — never the worker report itself.
                  ...(execution.execution !== undefined ? {
                    cycleOutcome: execution.execution.cycleOutcome,
                    // The persisted run is untrusted. Preserve a bounded, nonnegative
                    // integer fact only; a missing/invalid field is not a zero.
                    ...(execution.hostKind === 'codex' && typeof execution.execution.businessProgress?.catchUpInitialIngests === 'number'
                      && Number.isSafeInteger(execution.execution.businessProgress.catchUpInitialIngests)
                      && execution.execution.businessProgress.catchUpInitialIngests >= 0
                      ? {catchUpInitialIngests: execution.execution.businessProgress.catchUpInitialIngests} : {}),
                    ...(execution.execution.reason !== undefined ? { cycleReason: bounded(execution.execution.reason, 240) } : {}),
                    ...(execution.execution.nextAction !== undefined ? { cycleNextAction: bounded(execution.execution.nextAction, 240) } : {}),
                  } : {}),
                  lastProgressAt: execution.lastProgressAt,
                  lastProgressSource: execution.lastProgressSource,
                })),
              },
            }
          : {}),
      }
    : null;
  if (lastRunVerdict === 'unreadable' || lastRunVerdict === 'corrupt') {
    degradedReasons.push(`last_run_status:${lastRunVerdict}:${lastRunDetail ?? 'unreadable'}`);
  }

  // ── Progress witness (cross-run store + this document's last managed run) ──
  let lastProgressAt: string | null = null;
  const progressRead = readShadowProgress(identity.pdHome);
  if (progressRead.ok) {
    for (const entry of progressRead.entries.values()) {
      if (entry.lastProgressAt !== null && (lastProgressAt === null || entry.lastProgressAt > lastProgressAt)) {
        ({ lastProgressAt } = entry);
      }
    }
  } else if (progressRead.verdict === 'corrupt' || progressRead.verdict === 'unreadable') {
    degradedReasons.push(`progress_store:${progressRead.verdict}`);
  }
  if (lastRunRead.ok && lastRunRead.status.managed !== undefined) {
    for (const record of lastRunRead.status.managed.executions) {
      if (record.lastProgressAt !== null && (lastProgressAt === null || record.lastProgressAt > lastProgressAt)) {
        ({ lastProgressAt } = record);
      }
    }
  }

  // ── Workspace owner-state witness (fresh read-only discovery) ──
  const activeRelease = readActiveReleaseFacts(identity.activeRecordPath);
  const manifestRead = readManifest(identity);
  let workspaces: ServiceHostStatusWorkspace[] = [];
  let discoverySampledAt: string | undefined;
  if (manifestRead.manifest !== undefined) {
    discoverySampledAt = new Date().toISOString();
    const readDiagnostics: BindingReadDiagnostic[] = [];
    const claimOptions = claimOptionsFor(identity, readDiagnostics, options.claimReaders);
    const claims = collectHostWorkspaceClaims(claimOptions);
    const discovery = discoverWorkspaces({ manifest: manifestRead.manifest, claims, claimOptions });
    // Per-workspace execution observability: derived at read time from each
    // workspace's OWN state.db (workspace-isolated, read-only, no writes, no
    // scheduling impact). One workspace's unreadable store degrades ONLY its
    // own clause — never the whole composition, never another workspace.
    workspaces = await Promise.all(discovery.workspaces.map(async (entry) => {
      const base = toServiceHostStatusWorkspace(entry);
      const executionObservability = await readWorkspaceExecutionObservability(entry.canonicalDir);
      if (executionObservability.state === 'unavailable' && executionObservability.reason !== 'state_db_missing') {
        // A missing state.db is absence-of-facts (reported in the clause
        // itself), not a witness failure. An unreadable/corrupt one IS a
        // degraded witness and must surface in degradedReasons (rc-9).
        degradedReasons.push(`observability:${bounded(entry.canonicalDir, 80)}:${executionObservability.reason}`);
      }
      return { ...base, executionObservability };
    }));
    if (discoveryIncompleteRoots(hostRootReports(identity, defaultListDir)).length > 0) {
      degradedReasons.push('discovery:host_roots_incomplete');
    }
  } else {
    // No readable manifest means the bindings were NOT sampled. That is a
    // degraded witness (the install layout could not be read), never a
    // consistent status with an empty workspace list.
    degradedReasons.push(`manifest:${manifestRead.verdict}`);
  }

  // ── nextAction: the most actionable witness gap wins ──
  let nextAction: string;
  if (schedulerFailure !== null) {
    ({ nextAction } = schedulerFailure);
  } else if (lifecycle.ok && lifecycle.facts.registered === null) {
    nextAction = 'The OS scheduler registration state could not be READ (see degradedReasons) — this is an unreadable witness, not "not installed". Fix the degraded scheduler source before trusting any other clause.';
  } else if (lifecycle.ok && lifecycle.facts.registered !== true) {
    nextAction = 'No OS scheduler registration exists for this install. Run pd service install (then pd service enable) to arm the automatic trigger.';
  } else if (lifecycle.ok && lifecycle.facts.enabled === null) {
    nextAction = 'The registration exists but its ENABLED state is unreadable (see degradedReasons). Automatic triggers may or may not be armed — fix the degraded witness before drawing a healthy conclusion.';
  } else if (lifecycle.ok && lifecycle.facts.enabled === false) {
    nextAction = 'The scheduler registration is installed but DISABLED — future automatic triggers are off by choice. Run pd service enable to arm them; nothing else is required.';
  } else if (degradedReasons.length > 0) {
    // A degraded witness outranks "no run yet": waiting for the first trigger
    // is normal, an unreadable manifest or store is not.
    nextAction = `Status composed with degraded witnesses (${degradedReasons.join('; ')}). Each clause above reflects its own witness — fix the degraded sources for a fully healthy view.`;
  } else if (lastRunVerdict === 'missing') {
    nextAction = 'The scheduler is registered but no run-once has completed yet. Wait for the next trigger (or run pd service run-once --json manually) and re-check.';
  } else if (lastRun !== null && (lastRun.outcome === 'failed' || lastRun.outcome === 'refused')) {
    // A healthy registration must not hide the latest failed/refused execution:
    // point the operator at the run record's own recovery action before the
    // generic degraded/healthy wording.
    nextAction = `Latest run-once outcome is ${lastRun.outcome}: ${lastRun.nextAction}`;
  } else {
    nextAction = 'Service Host status is consistent: the scheduler is registered and enabled, and the latest run-once outcome is recorded above. registered/enabled/last-run/progress are independent facts — verify each against its own witness, not the others.';
  }

  return {
    ok: true,
    status: {
      schemaVersion: SERVICE_HOST_STATUS_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      installation: {
        pdHome: identity.pdHome,
        homeDir: identity.homeDir,
        homeSource: identity.homeSource,
        mode: identity.mode,
        activeRelease,
      },
      platform: process.platform,
      scheduler,
      lastRun,
      lastRunRead: lastRunVerdict,
      ...(lastRunDetail !== undefined ? { lastRunReadDetail: lastRunDetail } : {}),
      lastProgressAt,
      workspaces,
      ...(discoverySampledAt !== undefined ? { discoverySampledAt } : {}),
      degradedReasons,
      nextAction,
    },
  };
}
