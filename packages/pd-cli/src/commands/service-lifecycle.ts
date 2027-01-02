/**
 * `pd service install|enable|disable|status|uninstall` — the Phase 3
 * lifecycle command handlers (SPEC §8.1/§11 Phase 3, task §5).
 *
 * cli-1: `--json` stdout carries exactly ONE machine document (diagnostics
 * to stderr). cli-2/6: every failure exits non-zero with reason +
 * nextAction; an OS permission denial is NEVER rendered as "not installed".
 * All operations are idempotent; `install` defaults to installed_disabled
 * and never auto-enables.
 */
import { AGED_LOCAL_REPORT_REVIEW_NOTE } from '../services/service-host/status/service-run-status.js';
import {
  runSchedulerLifecycle,
  composeServiceHostStatus,
  type SchedulerLifecycleOperation,
  type SchedulerLifecycleResult,
} from '../services/service-host/index.js';
import { SERVICE_HOST_STATUS_SCHEMA_VERSION, type ServiceHostStatusDocument, type ServiceHostStatusWorkspace } from '../services/service-host/index.js';
import { resolveCoordinatorInstallIdentity } from '../services/service-host/install-identity.js';
import { acquireServiceRunLock, releaseServiceRunLock } from '../services/service-host/locking/service-run-lock.js';

export interface ServiceLifecycleArgs {
  readonly json: boolean;
  /** Trusted home injection (installer / automation) — never env-derived. */
  readonly pdHome?: string;
  /** Install-only: raw --interval-ms string, fully validated here (F8 pattern). */
  readonly intervalMsRaw?: string;
}

const OP_SCHEMA = 'pd.service-scheduler-op.v1' as const;

interface OpJsonOk {
  readonly schemaVersion: typeof OP_SCHEMA;
  readonly operation: SchedulerLifecycleOperation;
  readonly ok: true;
  readonly changed: boolean;
  readonly platform: string;
  readonly taskName: string;
  readonly registered: boolean | null;
  readonly enabled: boolean | null;
  readonly triggerIntervalMs?: number | null;
  readonly osLastRunAt?: string | null;
  readonly osLastResult?: string | null;
  readonly nextAction: string;
}

interface OpJsonRefused {
  readonly schemaVersion: typeof OP_SCHEMA;
  readonly operation: SchedulerLifecycleOperation;
  readonly ok: false;
  readonly reason: string;
  readonly nextAction: string;
}

/** Full-value --interval-ms validation BEFORE any OS mutation (F8 pattern). */
export function parseInstallIntervalMs(raw: string | undefined): { ok: true; intervalMs?: number } | { ok: false; reason: string; nextAction: string } {
  if (raw === undefined || raw.trim() === '') return { ok: true };
  const value = raw.trim();
  if (!/^\d+$/.test(value)) {
    return {
      ok: false,
      reason: `invalid_interval_ms:${value.slice(0, 40)}`,
      nextAction: '--interval-ms must be a plain millisecond integer (e.g. 120000). Partial values like "2m" are refused.',
    };
  }
  return { ok: true, intervalMs: Number(value) };
}

function opNextAction(result: SchedulerLifecycleResult): string {
  if (result.ok) {
    switch (result.operation) {
      case 'install':
        return result.facts.enabled === true
          ? 'The scheduler registration was created and is ENABLED (an existing registration preserved its enabled state). Managed runs fire on the configured interval; inspect with pd service status --json.'
          : 'The scheduler registration was created in the DISABLED state (installed_disabled). Run pd service enable to arm automatic triggers; nothing runs until then.';
      case 'enable':
        return 'Automatic triggers are armed. The next OS trigger runs one bounded managed cycle; inspect with pd service status --json.';
      case 'disable':
        return 'Future automatic triggers are stopped. The registration, Workspace data, pending tasks, Ledger and Trajectory are all preserved; re-arm with pd service enable.';
      case 'uninstall':
        return 'The OS scheduler registration was removed. Workspace data, .pd/state.db, Ledger, Trajectory and evidence are untouched; manual pd service run-once / worker --once remain available.';
      default:
        return 'Scheduler state read from the OS above; each field is its own witness.';
    }
  }
  return result.nextAction;
}

/** Human rendering (JSON mode prints the document verbatim). */
function printHumanOp(result: SchedulerLifecycleResult, nextAction: string): void {
  if (result.ok) {
    const state = result.facts.enabled === null ? 'enabled=unknown' : result.facts.enabled ? 'ENABLED' : 'disabled';
    console.log(`pd service ${result.operation}: ok (${result.facts.platform} task "${result.facts.taskName}" — registered=${result.facts.registered}, ${state}${result.changed ? '' : ', no change (idempotent)'})`);
    console.log(`  next: ${nextAction}`);
    return;
  }
  console.error(`pd service ${result.operation} FAILED: ${result.reason}`);
  console.error(`  next: ${nextAction}`);
}

export async function handleServiceLifecycle(operation: SchedulerLifecycleOperation, args: ServiceLifecycleArgs): Promise<void> {
  let intervalMs: number | undefined;
  if (operation === 'install' && args.intervalMsRaw !== undefined) {
    const parsed = parseInstallIntervalMs(args.intervalMsRaw);
    if (!parsed.ok) {
      const output: OpJsonRefused = { schemaVersion: OP_SCHEMA, operation, ok: false, reason: parsed.reason, nextAction: parsed.nextAction };
      if (args.json) console.log(JSON.stringify(output));
      else printHumanOp({ ok: false, operation, reason: parsed.reason, nextAction: parsed.nextAction }, parsed.nextAction);
      process.exitCode = 1;
      return;
    }
    ({ intervalMs } = parsed);
  }

  // PRI-1282 r4 §9: mutating lifecycle operations serialize with handover,
  // rollback and managed run-once through the SHARED install-level run
  // lock — a `pd service disable` landing mid-handover would otherwise flip
  // the trigger under an in-flight ownership transition. `status` stays
  // lock-free (read-only).
  const identity = resolveCoordinatorInstallIdentity(process.env, args.pdHome !== undefined ? { trustedHomeDir: args.pdHome } : {});
  if (!identity.ok) {
    const output: OpJsonRefused = { schemaVersion: OP_SCHEMA, operation, ok: false, reason: `install_identity_unresolved:${identity.reason}`, nextAction: identity.nextAction };
    if (args.json) console.log(JSON.stringify(output));
    else printHumanOp({ ok: false, operation, reason: output.reason, nextAction: output.nextAction }, output.nextAction);
    process.exitCode = 1;
    return;
  }
  const runLock = acquireServiceRunLock(identity.identity.pdHome);
  if (!runLock.ok) {
    const output: OpJsonRefused = {
      schemaVersion: OP_SCHEMA,
      operation,
      ok: false,
      reason: `service_run_in_progress:${runLock.kind}`,
      nextAction: 'A managed run-once, handover or rollback is currently executing on this install; wait for it to finish and retry the lifecycle operation.',
    };
    if (args.json) console.log(JSON.stringify(output));
    else printHumanOp({ ok: false, operation, reason: output.reason, nextAction: output.nextAction }, output.nextAction);
    process.exitCode = 1;
    return;
  }

  let result: SchedulerLifecycleResult;
  try {
    result = await runSchedulerLifecycle(operation, {
      ...(args.pdHome !== undefined ? { trustedHomeDir: args.pdHome } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
    });
  } finally {
    releaseServiceRunLock(runLock.handle);
  }
  const nextAction = opNextAction(result);

  if (args.json) {
    const output: OpJsonOk | OpJsonRefused = result.ok
      ? {
          schemaVersion: OP_SCHEMA,
          operation,
          ok: true,
          changed: result.changed,
          platform: result.facts.platform,
          taskName: result.facts.taskName,
          registered: result.facts.registered,
          enabled: result.facts.enabled,
          ...(result.facts.triggerIntervalMs !== undefined ? { triggerIntervalMs: result.facts.triggerIntervalMs } : {}),
          osLastRunAt: result.facts.lastRunAt,
          osLastResult: result.facts.lastResult,
          nextAction,
        }
      : { schemaVersion: OP_SCHEMA, operation, ok: false, reason: result.reason, nextAction };
    console.log(JSON.stringify(output, null, 2));
  } else {
    printHumanOp(result, nextAction);
  }
  process.exitCode = result.ok ? 0 : 1;
}

/** Compact human duration: 45s / 12m / 2.3h / 1.5d — operator scanning, not machine parsing. */
function formatCompactMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${(ms / 3_600_000).toFixed(1)}h`;
  return `${(ms / 86_400_000).toFixed(1)}d`;
}

/**
 * Compact per-workspace execution-observability lines (human mode only —
 * the JSON document carries the full structure). Precise labels, never
 * interpretations: pending is a status count, retry_wait is backoff
 * evidence, zero is a real empty queue (the store WAS read).
 */
function printHumanObservability(ws: ServiceHostStatusWorkspace): void {
  const obs = ws.executionObservability;
  if (obs === undefined) return;
  if (obs.state === 'unavailable') {
    if (obs.reason === 'state_db_missing') {
      console.log('      observability: no state.db — no persisted runtime facts in this workspace yet');
    } else {
      console.log(`      observability: UNAVAILABLE (${obs.reason}) — ${obs.detail}`);
    }
    return;
  }
  const q = obs.queue;
  const oldest = q.oldestWaiting !== null
    ? `oldest-wait ${q.oldestWaiting.ageMs !== null ? formatCompactMs(q.oldestWaiting.ageMs) : '?'} (${q.oldestWaiting.taskKind}/${q.oldestWaiting.status})`
    : 'nothing waiting';
  const capped = q.leasedScanReachedLimit || q.retryWaitScanReachedLimit ? ' [scan limit reached — counts are lower bounds]' : '';
  const readiness = q.readiness.available
    ? 'ready=' + String(q.readiness.readyCount ?? '?')
      + ' blocked=' + String(q.readiness.blockedCount)
      + ' retry-not-due=' + String(q.readiness.retryWaitPendingCount)
      + ' dependency-failed=' + String(q.readiness.dependencyFailedCount)
    : 'ready=unavailable (' + (q.readiness.reason ?? 'unknown') + ')';
  console.log('      readiness: ' + readiness);
  console.log(
    `      queue(obs):  pending=${q.statusPendingCount} retry_wait=${q.retryWaitCount}(due=${q.retryWaitDueCount} backoff=${q.retryWaitInBackoffCount}) `
    + `leased=${q.leasedCount}(expired=${q.expiredActiveLeaseCount}) failed=${q.failedCount} review=${q.needsHumanReviewCount}; ${oldest}${capped}`,
  );
  const r = obs.runs;
  const extras = Object.entries(r.countsByExecutionStatus)
    .filter(([status, count]) => count > 0 && status !== 'succeeded' && status !== 'failed' && status !== 'running' && status !== 'queued')
    .map(([status, count]) => ` ${status}=${count}`)
    .join('');
  const slowest = r.slowestRunner !== null
    ? `; slowest=${r.slowestRunner.taskKind} max ${formatCompactMs(r.slowestRunner.durationMs)}`
    : '';
  const capNote = r.windowSampleCapHit ? ' [window sample cap hit — counts are lower bounds]' : '';
  console.log(
    `      runs(${r.windowHours}h):  attempted=${r.attemptedCount} succeeded=${r.succeededCount} failed=${r.failedCount}${extras} active=${r.activeRunCount}${slowest}${capNote}`,
  );
}

/**
 * Human rendering of the status contract. Every degraded clause keeps its
 * reason and next action here as it does in `--json`: a text reader must be
 * able to tell "unreadable" from "none" exactly as a Console can.
 */
export function printHumanStatus(status: ServiceHostStatusDocument): void {
  const s = status.scheduler;
  console.log(`pd service status (${status.platform}) — generated ${status.generatedAt}`);
  console.log(`  pdHome:        ${status.installation.pdHome}`);
  console.log(`  activeRelease: ${status.installation.activeRelease.valid ? status.installation.activeRelease.releaseId ?? 'unknown' : status.installation.activeRelease.reason ?? 'unavailable'}`);
  if (s.available) {
    const enabled = s.enabled === null ? 'unknown' : s.enabled ? 'ENABLED' : 'disabled';
    console.log(`  scheduler:     registered=${s.registered}, ${enabled} (task "${s.taskName}")`);
    if (s.triggerConfiguration !== null) {
      console.log(`  trigger:       every ${s.triggerConfiguration.intervalMs ?? '?'}ms → node "${s.triggerConfiguration.nodePath}" "${s.triggerConfiguration.cliEntry}"`);
    }
    console.log(`  osLastRun:     ${s.osLastRunAt ?? 'none'} (result ${s.osLastResult ?? 'n/a'})`);
  } else {
    console.log(`  scheduler:     UNAVAILABLE — ${s.reason ?? 'unknown'}`);
    if (s.nextAction !== undefined) console.log(`                 next: ${s.nextAction}`);
  }
  if (status.lastRun !== null) {
    console.log(`  lastRun:       ${status.lastRun.mode}/${status.lastRun.outcome} via ${status.lastRun.triggerSource} at ${status.lastRun.startedAt} (${status.lastRun.durationMs}ms)`);
    if (status.lastRun.managed !== undefined) {
      if (status.lastRun.managed.agedLocalReportNeedsReview === true) {
        console.log(`  local report:  ${AGED_LOCAL_REPORT_REVIEW_NOTE}`);
      }
      const { executions } = status.lastRun.managed;
      const executed = executions.filter((execution) => execution.admission === 'executed').length;
      const skipped = executions.filter((execution) => execution.admission === 'skipped');
      console.log(`  lastAdmission: executed=${executed} skipped=${skipped.length}${status.lastRun.managed.emptyReason !== undefined ? ` empty=${status.lastRun.managed.emptyReason}` : ''}`);
      for (const execution of executions.filter((candidate) => candidate.admission === 'executed').slice(0, 3)) {
        // a degraded / failed cycle says why and what to do next
        const why = execution.cycleReason !== undefined ? ` — ${execution.cycleReason}` : execution.workspaceState === 'completed' ? '' : ` — ${execution.cycleOutcome ?? 'no reason recorded'}`;
        console.log(`    executed: ${execution.canonicalDir} — ${execution.workspaceState}${why}${execution.catchUpInitialIngests !== undefined ? `; initial ingests: ${execution.catchUpInitialIngests}` : ''}${execution.cycleNextAction !== undefined ? `; next: ${execution.cycleNextAction}` : ''}`);
      }
      if (executed > 3) console.log(`    executed: ... ${executed - 3} more (see --json)`);
      for (const execution of skipped.slice(0, 3)) {
        console.log(`    skipped: ${execution.canonicalDir} — ${execution.skipReason ?? 'no_reason'}; next: ${execution.skipNextAction ?? 'none recorded'}`);
      }
      if (skipped.length > 3) console.log(`    skipped: ... ${skipped.length - 3} more (see --json)`);
    }
  } else {
    console.log(`  lastRun:       none recorded (${status.lastRunRead})`);
  }
  console.log(`  lastProgressAt: ${status.lastProgressAt ?? 'none yet'}`);
  if (status.workspaces.length > 0) {
    console.log(`  workspaces:    (bindings sampled ${status.discoverySampledAt ?? 'at an unrecorded time'})`);
    for (const ws of status.workspaces) {
      const sources = ws.sources.map((source) => (source.source === 'claim' ? `${source.host ?? 'unknown-host'} claim` : 'manifest')).join(' + ');
      console.log(`    [${ws.discoveryVerdict}] ${ws.canonicalDir} — owner=${ws.ownerState} (effectiveOwner=${ws.effectiveOwner}); hosts: ${ws.hosts.join(', ') || 'none'}; binding=${ws.hostBindingState}; listed by: ${sources}`);
      if (ws.discoveryVerdict !== 'authorized') {
        // a target that cannot be served says why and how to recover
        console.log(`      reason: ${ws.reason ?? 'none recorded'}; next: ${ws.nextAction ?? 'none recorded'}`);
      }
      printHumanObservability(ws);
    }
  } else if (status.discoverySampledAt === undefined) {
    console.log('  workspaces:    NOT SAMPLED — the install manifest could not be read (see degraded); this is not "no workspaces"');
  } else {
    console.log(`  workspaces:    none (sampled ${status.discoverySampledAt})`);
  }
  if (status.degradedReasons.length > 0) {
    console.log(`  degraded:      ${status.degradedReasons.join('; ')}`);
  }
  console.log(`  next:          ${status.nextAction}`);
}

/** `pd service status` — the unified read-only contract document. */
export async function handleServiceStatus(args: ServiceLifecycleArgs): Promise<void> {
  const result = await composeServiceHostStatus({
    ...(args.pdHome !== undefined ? { trustedHomeDir: args.pdHome } : {}),
  });
  if (result.ok) {
    if (args.json) {
      console.log(JSON.stringify(result.status, null, 2));
    } else {
      printHumanStatus(result.status);
    }
    // A status read with degraded witnesses is still a successful READ —
    // the degradations are data, not a failed command (exit 0). A total
    // refusal (identity unavailable) is the only non-zero path.
    process.exitCode = 0;
    return;
  }
  if (args.json) {
    console.log(JSON.stringify({ schemaVersion: SERVICE_HOST_STATUS_SCHEMA_VERSION, ok: false, reason: result.reason, nextAction: result.nextAction }));
  } else {
    console.error(`pd service status FAILED: ${result.reason}`);
    console.error(`  next: ${result.nextAction}`);
  }
  process.exitCode = 1;
}

