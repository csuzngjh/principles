/**
 * HostChainHealthModel — SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §7.1:
 * 「在采集健康按宿主提供一条可展开的链路」.
 *
 * Assembles the 16-stage per-host pipeline chain from EXISTING authorities —
 * it owns NO fact of its own (P4): stage facts derive from
 *  - `pd health --json` ingestion rows (binding/plugin/detection flags — the
 *    CLI authority, passed through verbatim like IngestionHealthModel),
 *  - computePrincipleUsage (last user turn / last reply / injections /
 *    verifiable behavior / approvals),
 *  - computeIngestionFlowStatus (inbox witness, stuck pains, signal queue),
 *  - readGovernanceAdmissionCounts (evidence waits, orphan admissions),
 *  - small bounded count reads on the workspace's own trajectory.db /
 *    state.db (tool-call order, Stage-2 backlog, pains, tasks, candidates,
 *    activations) — counts and ids only, never content.
 *
 * Breakpoint semantics (§7.1 默认突出第一处断点): a stage blocks when its
 * source is absent/unreadable or carries an explicit blocking reason (flag
 * actually off, order unproven, backlog, stuck). `not_found` (readable, zero
 * rows) and Owner-wait states (a confirmable inbox candidate) are NOT faults
 * — §5.4: 观察窗口、用户待决不误报为故障.
 *
 * Read-only: every store opens readonly; failure of one source marks only
 * the stages it feeds (§7.1: 单表故障不得使同库其他指标失真).
 */
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { readGovernanceAdmissionCounts } from '@principles/host-runtime';
import {
  HOST_CHAIN_HOSTS,
  HOST_CHAIN_STAGE_IDS,
  type HostChain,
  type HostChainHealthView,
  type HostChainHostKind,
  type HostChainStage,
  type HostChainStageId,
  type HostChainStageState,
} from '../../shared/host-chain-contract.js';
import type { PrincipleUsageView, SectionFact } from '../../shared/principle-usage-contract.js';
import { computePrincipleUsage } from './PrincipleUsageConsoleModel.js';
import { computeIngestionFlowStatus } from '../routes/ingestion-flow-status.js';
import { IngestionHealthModel, type IngestionHealthResult } from './IngestionHealthModel.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failureCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return error.code;
  return 'unknown';
}

function tableExists(db: Database.Database, tableName: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(tableName) !== undefined;
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function isoOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** One read per independent source: a missing admissions table cannot erase tools. */
type TrajectoryFact = { row: Record<string, unknown> } | { reason: string };

function readHostTrajectoryFact(workspaceDir: string, host: HostChainHostKind, sql: string): TrajectoryFact {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return { reason: 'trajectory_db_missing' };
  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true });
    const row: unknown = db.prepare(sql).get(host);
    return isRecord(row) ? { row } : { reason: 'trajectory_fact_unreadable' };
  } catch (error) {
    return { reason: `trajectory_db_unreadable:${failureCode(error)}` };
  } finally {
    try { db?.close(); } catch { /* readonly handle — best effort */ }
  }
}

function readHostTools(workspaceDir: string, host: HostChainHostKind): TrajectoryFact {
  // OpenClaw's native hook records tool_calls, which has no source_order
  // contract. Do not count a second projection of the same native calls.
  return readHostTrajectoryFact(workspaceDir, host, host === 'openclaw'
    ? 'SELECT COUNT(*) AS n FROM tool_calls WHERE host_kind = ?'
    : `SELECT COUNT(*) AS n, SUM(CASE WHEN source_order IS NULL THEN 1 ELSE 0 END) AS unordered,
        MAX(CASE WHEN source_order IS NOT NULL THEN observed_at END) AS last_at
      FROM governance_observations WHERE host_kind = ? AND kind = 'tool_call'
        AND retention_class IN ('operational', 'promoted')`);
}

function readHostStage2(workspaceDir: string, host: HostChainHostKind): TrajectoryFact {
  return readHostTrajectoryFact(workspaceDir, host, `SELECT COUNT(*) AS n
    FROM governance_signal_admissions WHERE host_kind = ? AND decision = 'pending_llm_review'`);
}

function readHostWaits(workspaceDir: string, host: HostChainHostKind): TrajectoryFact {
  return readHostTrajectoryFact(workspaceDir, host, `SELECT COUNT(*) AS n,
    MIN(wait_first_observed_at) AS oldest_at, MIN(wait_next_check_at) AS next_check_at
    FROM governance_signal_admissions WHERE host_kind = ? AND decision = 'awaiting_evidence'`);
}

interface StateDbCounts {
  readonly tasks: number | null;
  readonly candidates: number | null;
  readonly liveActivations: number | null;
  readonly lastActivationAt: string | null;
  readonly reason: string | null;
}

/** Per-host formal Pain count (pain_events carries host_kind). */
function readHostPainCount(workspaceDir: string, host: HostChainHostKind): { count: number; lastAt: string | null; readable: boolean; reason: string } {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return { count: 0, lastAt: null, readable: false, reason: 'trajectory_db_missing' };
  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true });
    if (!tableExists(db, 'pain_events')) return { count: 0, lastAt: null, readable: false, reason: 'trajectory_tables_missing' };
    const row: unknown = db.prepare('SELECT COUNT(*) AS n, MAX(created_at) AS last_at FROM pain_events WHERE host_kind = ?').get(host);
    return {
      count: isRecord(row) ? countOf(row.n) : 0,
      lastAt: isRecord(row) ? isoOrNull(row.last_at) : null,
      readable: true,
      reason: '',
    };
  } catch (error) {
    return { count: 0, lastAt: null, readable: false, reason: `trajectory_db_unreadable:${failureCode(error)}` };
  } finally {
    try { db?.close(); } catch { /* readonly handle — best effort */ }
  }
}

function readStateDbCounts(workspaceDir: string): StateDbCounts {
  const dbPath = resolveStateDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return { tasks: null, candidates: null, liveActivations: null, lastActivationAt: null, reason: 'state_db_missing' };
  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true });
    const handle: Database.Database = db;
    const count = (table: string): number | null => {
      if (!tableExists(handle, table)) return null;
      const row: unknown = handle.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
      return isRecord(row) ? countOf(row.n) : null;
    };
    let liveActivations: number | null = null;
    let lastActivationAt: string | null = null;
    if (tableExists(db, 'activations')) {
      const row: unknown = db.prepare('SELECT COUNT(*) AS n, MAX(activated_at) AS last_at FROM activations WHERE deactivated_at IS NULL').get();
      liveActivations = isRecord(row) ? countOf(row.n) : null;
      lastActivationAt = isRecord(row) ? isoOrNull(row.last_at) : null;
    }
    return { tasks: count('tasks'), candidates: count('principle_candidates'), liveActivations, lastActivationAt, reason: null };
  } catch (error) {
    return { tasks: null, candidates: null, liveActivations: null, lastActivationAt: null, reason: `state_db_unreadable:${failureCode(error)}` };
  } finally {
    try { db?.close(); } catch { /* readonly handle — best effort */ }
  }
}

function stage(
  id: HostChainStageId,
  state: HostChainStageState,
  args: {
    lastSuccessAt?: string | null;
    evidenceRef?: string | null;
    reasonCode?: string;
    nextActionCode?: string;
    unverifiedHint?: string;
    scope?: 'host' | 'workspace';
    blocking?: boolean;
  } = {},
): HostChainStage {
  return {
    id,
    state,
    lastSuccessAt: args.lastSuccessAt ?? null,
    evidenceRef: args.evidenceRef ?? null,
    ...(args.reasonCode !== undefined ? { reasonCode: args.reasonCode } : {}),
    ...(args.nextActionCode !== undefined ? { nextActionCode: args.nextActionCode } : {}),
    ...(args.unverifiedHint !== undefined ? { unverifiedHint: args.unverifiedHint } : {}),
    scope: args.scope ?? 'host',
    blocking: args.blocking ?? (state === 'absent' || state === 'unreadable'),
  };
}

/** Null counts do not mean an existing database is uninitialized. */
function unavailableStateStage(id: 'tasks' | 'candidates' | 'activations', table: string, counts: StateDbCounts): HostChainStage {
  if (counts.reason === 'state_db_missing') {
    return stage(id, 'absent', { reasonCode: counts.reason, nextActionCode: 'initialize_workspace', scope: 'workspace' });
  }
  return stage(id, 'unreadable', {
    reasonCode: counts.reason ?? `state_table_missing:${table}`,
    nextActionCode: 'check_state_store',
    scope: 'workspace',
  });
}

export interface ComputeHostChainInput {
  readonly workspaceDir: string;
  readonly now?: Date;
  /** Pre-collected CLI ingestion health (the authority); collected here when omitted. */
  readonly ingestion?: IngestionHealthResult;
}

interface ChainSources {
  readonly ingestion: IngestionHealthResult;
  readonly usage: PrincipleUsageView;
  readonly flow: ReturnType<typeof computeIngestionFlowStatus>;
  readonly admission: ReturnType<typeof readGovernanceAdmissionCounts>;
  readonly stateCounts: StateDbCounts;
  readonly workspaceDir: string;
  readonly now: Date;
}

/** The CLI authority's row for this host: monitored shape or not_wired. */
function ingestionRow(host: HostChainHostKind, ingestion: IngestionHealthResult): { monitored: Record<string, unknown> | null; notWired: { reason: string; nextAction: string } | null; unknown: boolean } {
  if (ingestion.status !== 'ok') return { monitored: null, notWired: null, unknown: true };
  const row: unknown = ingestion.snapshot.ingestion[host];
  if (!isRecord(row)) return { monitored: null, notWired: null, unknown: true };
  if (row.status === 'not_wired') {
    return {
      monitored: null,
      notWired: {
        reason: typeof row.reason === 'string' ? row.reason : 'not_wired',
        nextAction: typeof row.nextAction === 'string' ? row.nextAction : 'wire_host',
      },
      unknown: false,
    };
  }
  return { monitored: row, notWired: null, unknown: false };
}

function flagOf(row: Record<string, unknown>, key: 'hostFlag' | 'ingestionFlag' | 'liveKeywordFlag'): { state: 'ENABLED' | 'DISABLED' | 'UNKNOWN'; source: string } {
  const flag: unknown = row[key];
  if (!isRecord(flag)) return { state: 'UNKNOWN', source: 'unknown' };
  const raw: unknown = flag.state;
  const source: unknown = flag.source;
  return {
    state: raw === 'ENABLED' || raw === 'DISABLED' ? raw : 'UNKNOWN',
    source: typeof source === 'string' ? source : 'unknown',
  };
}

function buildHostChain(host: HostChainHostKind, sources: ChainSources): HostChain {
  const stages: HostChainStage[] = [];
  const row = ingestionRow(host, sources.ingestion);

  // ── 1. 绑定 / 2. 插件 — the CLI ingestion authority, verbatim ──
  if (row.unknown) {
    stages.push(stage('binding', 'unreadable', { reasonCode: 'health_collection_unknown', nextActionCode: 'run_pd_health', evidenceRef: 'pd-health:unknown' }));
    stages.push(stage('plugin', 'unreadable', { reasonCode: 'health_collection_unknown', nextActionCode: 'run_pd_health' }));
  } else if (row.notWired !== null) {
    if (host === 'openclaw') {
      // This CLI reason describes the absent transcript checkpoint collector,
      // not an absent plugin or binding. Native live evidence is shown below.
      stages.push(stage('binding', 'not_collected', { evidenceRef: 'pd-health:not_wired', unverifiedHint: row.notWired.reason }));
      stages.push(stage('plugin', 'not_collected', { evidenceRef: 'pd-health:not_wired', unverifiedHint: row.notWired.nextAction }));
    } else {
      stages.push(stage('binding', 'not_found', { reasonCode: `not_wired:${row.notWired.reason}`, nextActionCode: row.notWired.nextAction, evidenceRef: 'pd-health:not_wired', blocking: true }));
      stages.push(stage('plugin', 'not_found', { reasonCode: `not_wired:${row.notWired.reason}`, nextActionCode: row.notWired.nextAction, blocking: true }));
    }
  } else if (isRecord(row.monitored)) {
    stages.push(stage('binding', 'observed', { evidenceRef: 'pd-health:monitored' }));
    const hostFlag = flagOf(row.monitored, 'hostFlag');
    if (hostFlag.state === 'ENABLED') {
      const hook = readHostTrajectoryFact(sources.workspaceDir, host, "SELECT MAX(observed_at) AS at FROM governance_observations WHERE host_kind = ? AND source = 'live_hook' AND retention_class IN ('operational','promoted')");
      if ('reason' in hook) stages.push(stage('plugin', 'unreadable', { reasonCode: hook.reason, nextActionCode: 'check_trajectory_store' }));
      else {
        const last = isoOrNull(hook.row.at);
        stages.push(last === null
          ? stage('plugin', 'not_found', { evidenceRef: 'hostFlag:enabled', unverifiedHint: 'no_native_hook' })
          : stage('plugin', 'observed', { lastSuccessAt: last, evidenceRef: 'governance_observations:live_hook' }));
      }
    } else if (hostFlag.state === 'DISABLED') {
      stages.push(stage('plugin', 'observed', { evidenceRef: `hostFlag:${hostFlag.source}`, reasonCode: 'host_flag_disabled', nextActionCode: 'enable_host_integration', blocking: true }));
    } else {
      stages.push(stage('plugin', 'unreadable', { reasonCode: 'host_flag_unknown', nextActionCode: 'run_pd_health' }));
    }
  } else {
    // Unreachable by construction — ingestionRow only sets `monitored` to an
    // isRecord-validated record. Fail closed instead of an `as` cast (ERR-001,
    // check-runtime-contract).
    stages.push(stage('binding', 'unreadable', { reasonCode: 'host_row_unreadable', nextActionCode: 'run_pd_health', evidenceRef: 'pd-health:unknown' }));
    stages.push(stage('plugin', 'unreadable', { reasonCode: 'host_row_unreadable', nextActionCode: 'run_pd_health' }));
  }

  // ── 3. 用户消息 / 4. 助手回复 — principle-usage facts ──
  const {sections} = sources.usage.hosts[host];
  const turnStage = (id: HostChainStageId, fact: SectionFact<{ at: string }>): void => {
    if (fact.state === 'observed' && fact.value !== null) {
      stages.push(stage(id, 'observed', { lastSuccessAt: fact.value.at, evidenceRef: `${fact.source}:last` }));
    } else if (fact.state === 'not_found' || fact.state === 'not_collected') {
      stages.push(stage(id, fact.state, { evidenceRef: fact.source, ...(fact.state === 'not_collected' ? { unverifiedHint: 'host_never_collects' } : {}) }));
    } else {
      stages.push(stage(id, fact.state, { evidenceRef: fact.source, reasonCode: fact.reasonCode ?? fact.state, nextActionCode: fact.nextActionCode ?? 'check_source' }));
    }
  };
  turnStage('user_messages', sections.lastUserTurn);
  turnStage('assistant_replies', sections.lastReply);

  // ── 5. 工具与顺序 — actual host attribution, never workspace totals ──
  const tools = readHostTools(sources.workspaceDir, host);
  if ('reason' in tools) {
    stages.push(stage('tools_and_order', 'unreadable', { reasonCode: tools.reason, nextActionCode: 'check_trajectory_store' }));
  } else if (countOf(tools.row.n) === 0) {
    stages.push(stage('tools_and_order', 'not_found', { evidenceRef: 'tool_calls:0' }));
  } else {
    const unordered = countOf(tools.row.unordered);
    stages.push(stage('tools_and_order', 'observed', {
      lastSuccessAt: isoOrNull(tools.row.last_at),
      evidenceRef: `tool_calls:${countOf(tools.row.n)}`,
      ...(host === 'openclaw' ? { unverifiedHint: 'native_tool_order_not_collected' }
        : unordered > 0
          ? { reasonCode: 'source_order_unproven', nextActionCode: 'await_transcript_convergence', blocking: true, unverifiedHint: `${unordered} records without source order` }
          : {}),
    }));
  }

  // ── 6. 识别 — WorkBuddy recognition is independent of recording; the
  // native signal_confirmations producer belongs to OpenClaw, not its peers.
  const detectionKey = host === 'workbuddy' ? 'liveKeywordFlag' : 'ingestionFlag';
  const detection = row.monitored !== null ? flagOf(row.monitored, detectionKey) : null;
  const queue = sources.flow.metrics.signalQueuePending;
  if (host === 'openclaw' && queue.status === 'known' && queue.value !== null && queue.value > 0) {
    stages.push(stage('detection', 'observed', {
      evidenceRef: `signal_confirmations:${queue.value}`,
      reasonCode: 'detection_queue_backlog', nextActionCode: 'run_signal_confirmation_cycle', blocking: true,
      unverifiedHint: `${queue.value} pending confirmations`,
    }));
  } else if (host === 'openclaw' && row.notWired !== null) {
    stages.push(stage('detection', 'not_collected', { evidenceRef: 'pd-health:not_wired', unverifiedHint: 'recognition_flag_not_collected' }));
  } else if (host === 'workbuddy' && detection?.state === 'UNKNOWN') {
    stages.push(stage('detection', 'not_collected', { reasonCode: 'live_keyword_flag_unknown', nextActionCode: 'run_pd_health' }));
  } else if (detection === null || detection.state === 'UNKNOWN') {
    stages.push(stage('detection', 'unreadable', { reasonCode: detection === null ? 'health_collection_unknown' : 'ingestion_flag_unknown', nextActionCode: 'run_pd_health' }));
  } else if (detection.state === 'DISABLED') {
    stages.push(stage('detection', 'observed', {
      evidenceRef: `${detectionKey}:${detection.source}`,
      reasonCode: host === 'workbuddy' ? 'live_keyword_flag_disabled' : 'ingestion_flag_disabled',
      nextActionCode: host === 'workbuddy' ? 'enable_live_keyword_recognition' : 'enable_ingestion', blocking: true,
    }));
  } else {
    const detected = readHostTrajectoryFact(sources.workspaceDir, host, 'SELECT MAX(created_at) AS at FROM governance_signal_admissions WHERE host_kind = ?');
    if ('reason' in detected) stages.push(stage('detection', 'unreadable', {reasonCode: detected.reason, nextActionCode: 'check_trajectory_store'}));
    else {
      const last = isoOrNull(detected.row.at);
      stages.push(stage('detection', last === null ? 'not_found' : 'observed', {
        evidenceRef: 'governance_signal_admissions:last', lastSuccessAt: last,
      }));
    }
  }

  // ── 7. 待补证 — pending work is not a success receipt ──
  const waits = readHostWaits(sources.workspaceDir, host);
  if ('reason' in waits) {
    stages.push(stage('awaiting_evidence', 'unreadable', { reasonCode: waits.reason, nextActionCode: 'check_trajectory_store' }));
  } else {
    const waiting = countOf(waits.row.n);
    stages.push(stage('awaiting_evidence', 'observed', {
      evidenceRef: `awaits:${waiting}`,
      ...(waiting > 0 ? { reasonCode: 'evidence_wait', nextActionCode: 'await_stop_commit', blocking: false, unverifiedHint: `oldest ${isoOrNull(waits.row.oldest_at) ?? 'unknown'}; next check ${isoOrNull(waits.row.next_check_at) ?? 'unknown'}` } : {}),
    }));
  }

  // ── 8. Stage-2 — pending REVIEW count; no persisted Stage-2 success receipt
  // is available from this query (an admitted marker can also be Stage-1).
  const stage2 = readHostStage2(sources.workspaceDir, host);
  if ('reason' in stage2) {
    stages.push(stage('stage2', 'unreadable', { reasonCode: stage2.reason, nextActionCode: 'check_trajectory_store' }));
  } else {
    const pending = countOf(stage2.row.n);
    stages.push(stage('stage2', pending > 0 ? 'observed' : 'not_found', {
      evidenceRef: `pending_llm_review:${pending}`,
      ...(pending > 0 ? { reasonCode: 'stage2_backlog', nextActionCode: 'run_worker_cycle', blocking: true } : {}),
    }));
  }

  // ── 9. 收件箱 — workspace fact; an Owner-wait is NOT a fault (§5.4) ──
  if (sources.flow.hasConfirmableCandidates === null) {
    stages.push(stage('inbox', 'unreadable', { reasonCode: 'inbox_unreadable', nextActionCode: 'check_trajectory_store', scope: 'workspace' }));
  } else {
    stages.push(stage('inbox', 'observed', {
      evidenceRef: `confirmable:${sources.flow.hasConfirmableCandidates ? 'yes' : 'no'}`,
      scope: 'workspace',
      ...(sources.flow.hasConfirmableCandidates ? { unverifiedHint: 'awaiting_owner_decision', blocking: false } : {}),
    }));
  }

  // ── 10. 正式 Pain — per-host count ──
  const pain = readHostPainCount(sources.workspaceDir, host);
  if (!pain.readable) {
    stages.push(stage('formal_pain', 'unreadable', { reasonCode: pain.reason, nextActionCode: 'check_trajectory_store' }));
  } else if (pain.count === 0) {
    stages.push(stage('formal_pain', 'not_found', { evidenceRef: 'pain_events:0' }));
  } else {
    stages.push(stage('formal_pain', 'observed', { lastSuccessAt: pain.lastAt, evidenceRef: `pain_events:${pain.count}` }));
  }

  // ── 11. 任务 — workspace fact + the durable stuck/orphan signals ──
  if (sources.stateCounts.tasks === null) {
    stages.push(unavailableStateStage('tasks', 'tasks', sources.stateCounts));
  } else {
    const stuck = sources.flow.stuckPains.length;
    const orphans = sources.admission.ok ? sources.admission.counts.admittedWithoutTask : 0;
    stages.push(stage('tasks', 'observed', {
      evidenceRef: `tasks:${sources.stateCounts.tasks}`,
      scope: 'workspace',
      ...(stuck > 0 || orphans > 0
        ? {
            reasonCode: stuck > 0 ? 'stuck_pains' : 'admitted_without_task',
            nextActionCode: stuck > 0 ? 'run_diagnostician_reconciliation' : 'run_reconcile',
            blocking: true,
            unverifiedHint: stuck > 0 ? `${stuck} stuck` : `${orphans} without task`,
          }
        : {}),
    }));
  }

  // ── 12. 候选 — workspace fact from state.db ──
  if (sources.stateCounts.candidates === null) {
    stages.push(unavailableStateStage('candidates', 'principle_candidates', sources.stateCounts));
  } else {
    stages.push(stage('candidates', sources.stateCounts.candidates > 0 ? 'observed' : 'not_found', { evidenceRef: `principle_candidates:${sources.stateCounts.candidates}`, scope: 'workspace' }));
  }

  // ── 13. 批准 — the usage approvals fact (workspace-scoped by contract) ──
  const {approvals} = sections;
  if (approvals.state === 'observed' && approvals.value !== null) {
    stages.push(stage('approvals', 'observed', {
      evidenceRef: `approvals:pending:${approvals.value.pending},decided:${approvals.value.decided}`,
      scope: 'workspace',
      ...(approvals.value.pending > 0 ? { unverifiedHint: 'awaiting_owner_decision' } : {}),
    }));
  } else if (approvals.state === 'not_found' || approvals.state === 'not_collected') {
    stages.push(stage('approvals', approvals.state, { evidenceRef: approvals.source, scope: 'workspace' }));
  } else {
    stages.push(stage('approvals', approvals.state, { evidenceRef: approvals.source, reasonCode: approvals.reasonCode ?? approvals.state, nextActionCode: approvals.nextActionCode ?? 'check_source', scope: 'workspace' }));
  }

  // ── 14. 激活 — workspace fact from state.db ──
  if (sources.stateCounts.liveActivations === null) {
    stages.push(unavailableStateStage('activations', 'activations', sources.stateCounts));
  } else {
    stages.push(stage('activations', sources.stateCounts.liveActivations > 0 ? 'observed' : 'not_found', { lastSuccessAt: sources.stateCounts.lastActivationAt, evidenceRef: `activations:${sources.stateCounts.liveActivations}`, scope: 'workspace' }));
  }

  // ── 15. 实际执行 / 16. 独立行为 — per-host usage facts ──
  const {injections} = sections;
  if (injections.state === 'observed' && injections.value !== null) {
    stages.push(stage('delivery', injections.value.count > 0 ? 'observed' : 'not_found', { evidenceRef: `injections:${injections.value.count}` }));
  } else if (injections.state === 'not_found' || injections.state === 'not_collected') {
    stages.push(stage('delivery', injections.state, { evidenceRef: injections.source, ...(injections.state === 'not_collected' ? { unverifiedHint: 'host_never_collects' } : {}) }));
  } else {
    stages.push(stage('delivery', injections.state, { evidenceRef: injections.source, reasonCode: injections.reasonCode ?? injections.state, nextActionCode: injections.nextActionCode ?? 'check_source' }));
  }
  const behavior = sections.verifiableBehavior;
  if (behavior.state === 'observed' && behavior.value !== null) {
    const total = behavior.value.runtimeVerified + behavior.value.episodes + behavior.value.effects + behavior.value.outcomes;
    stages.push(stage('independent_behavior', total > 0 ? 'observed' : 'not_found', { evidenceRef: `verifiable:${total}` }));
  } else if (behavior.state === 'not_found' || behavior.state === 'not_collected') {
    stages.push(stage('independent_behavior', behavior.state, { evidenceRef: behavior.source, ...(behavior.state === 'not_collected' ? { unverifiedHint: 'host_never_collects' } : {}) }));
  } else {
    stages.push(stage('independent_behavior', behavior.state, { evidenceRef: behavior.source, reasonCode: behavior.reasonCode ?? behavior.state, nextActionCode: behavior.nextActionCode ?? 'check_source' }));
  }

  // Contract order by construction; a missing stage is a programming error.
  const byId = new Map(stages.map((s) => [s.id, s]));
  const ordered = HOST_CHAIN_STAGE_IDS.map((id) => {
    const found = byId.get(id);
    if (found === undefined) throw new Error(`host chain stage missing: ${id}`);
    return found;
  });
  const firstBreakpoint = ordered.findIndex((s) => s.blocking);
  return { hostKind: host, stages: ordered, firstBreakpoint: firstBreakpoint === -1 ? null : firstBreakpoint };
}

export async function computeHostChainHealth(input: ComputeHostChainInput): Promise<HostChainHealthView> {
  const now = input.now ?? new Date();
  const { workspaceDir } = input;
  const ingestion = input.ingestion ?? await new IngestionHealthModel(workspaceDir).collect();
  const sources: ChainSources = {
    ingestion,
    usage: computePrincipleUsage(workspaceDir, now),
    flow: computeIngestionFlowStatus(workspaceDir, now),
    admission: readGovernanceAdmissionCounts({ workspaceDir, now, readonly: true }),
    stateCounts: readStateDbCounts(workspaceDir),
    workspaceDir,
    now,
  };

  const chains = {} as Record<HostChainHostKind, HostChain>;
  for (const host of HOST_CHAIN_HOSTS) chains[host] = buildHostChain(host, sources);
  return { schemaVersion: 'pd.hostChain.v1', generatedAt: now.toISOString(), chains };
}
