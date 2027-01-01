/**
 * Unified Workspace Evidence Disposition Projection (SPEC-PD-EVIDENCE-RECOVERY-001 FR-07 / FR-08).
 *
 * Single read-only cross-store projection consumed by Console (`GET /api/governance/evidence-disposition`),
 * CLI (`pd runtime disposition`), and Companion (via Console HTTP API).
 *
 * Composes:
 *   - `state.db` read-only via `@principles/core/runtime` `readStateEvidenceDisposition`
 *   - `trajectory.db` read-only for `governance_signal_admissions`, `observation_opportunities`,
 *     `idle_audit_outcomes`, `tool_calls` recovery preview (strictly zero mutations!)
 *   - Current host authorization & consent summary (without downgrading or leaking grants)
 *
 * Never writes, never calls LLMs, never creates a second authority.
 */
import * as fs from 'node:fs';
import {
  SqliteConnection,
  readStateEvidenceDisposition,
  type StateEvidenceDispositionReport,
  type EvidenceDispositionRecord,
} from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { openCoreSqliteDatabase, safeCloseCoreSqliteDatabase } from '@principles/core/runtime/sqlite-open';
import { inspectForwardObservationAuthorization } from '@principles/core/runtime/forward-observation-scope';
import { createConsentLedgerSourceMaterialAuthorization } from './source-material-authorization.js';
import { createWorkspaceSourceRuleEvidence } from './workspace-source-rule-evidence.js';
import { listPainInboxItems } from './pain-inbox.js';

export type DispositionHostKind = 'openclaw' | 'codex' | 'workbuddy';

export interface HostAuthorizationSummary {
  readonly hostKind: DispositionHostKind;
  readonly mode: string;
  readonly ok: boolean;
  readonly reason: string;
  readonly purpose: string | null;
  readonly expiresAt: string | null;
  readonly independentRuleQualityAuthorized: boolean;
  readonly scopeConflict: boolean;
}

export interface ObservationCoverageSummary {
  readonly open: number;
  readonly indeterminate: number;
  readonly closed: number;
  readonly closeCapabilityNote: string;
}

export interface IdleAuditSummary {
  readonly outcomes: Readonly<Record<string, number>>;
}

export interface SignalAdmissionSummary {
  readonly awaitingEvidence: number;
  readonly pendingLlmReview: number;
  readonly admitted: number;
  readonly abandonedLlmError: number;
  readonly total: number;
}

export interface WorkspaceEvidenceDispositionReport extends StateEvidenceDispositionReport {
  readonly workspaceDir: string;
  readonly hostAuthorizations: readonly HostAuthorizationSummary[];
  readonly signalAdmissions: SignalAdmissionSummary | null;
  readonly painInboxPendingCount: number | null;
  readonly observationCoverage: ObservationCoverageSummary | null;
  readonly idleAuditSummary: IdleAuditSummary | null;
  readonly recoveryPreviewEnabled: boolean;
  readonly companionAttention: readonly {
    readonly key: string;
    readonly subject: string;
    readonly disposition: 'requires_owner';
    readonly reasonCode: string;
    readonly evidenceRevision: string;
    readonly nextAction: string;
    readonly ownerAction: NonNullable<EvidenceDispositionRecord['ownerAction']>;
  }[];
}

export interface ProjectWorkspaceEvidenceDispositionInput {
  readonly workspaceDir: string;
  readonly hostKinds?: readonly DispositionHostKind[];
  readonly nowIso?: string;
  readonly maxItems?: number;
  readonly includeRecoveryPreview?: boolean;
  readonly busyTimeoutMs?: number;
}

const DEFAULT_HOSTS: readonly DispositionHostKind[] = ['openclaw', 'codex', 'workbuddy'];
const FORWARD_QUALITY_PURPOSE = 'pd_source_rule_independent_quality';
const DEFAULT_READ_BUSY_TIMEOUT_MS = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function readHostAuthorizations(
  workspaceDir: string,
  hostKinds: readonly DispositionHostKind[],
): HostAuthorizationSummary[] {
  const summaries: HostAuthorizationSummary[] = [];
  for (const hostKind of hostKinds) {
    try {
      const grant = inspectForwardObservationAuthorization(workspaceDir, hostKind);
      const purpose = typeof grant.purpose === 'string' && grant.purpose.length > 0 ? grant.purpose : null;
      const isIndependent = grant.ok && grant.mode === 'real_pilot' && purpose === FORWARD_QUALITY_PURPOSE;
      const scopeConflict = grant.ok && grant.mode === 'real_pilot' && purpose !== FORWARD_QUALITY_PURPOSE;
      summaries.push({
        hostKind,
        mode: grant.mode,
        ok: grant.ok,
        reason: grant.reason,
        purpose,
        expiresAt: typeof grant.expiresAt === 'string' ? grant.expiresAt : null,
        independentRuleQualityAuthorized: isIndependent,
        scopeConflict,
      });
    } catch (err) {
      summaries.push({
        hostKind,
        mode: 'unreadable',
        ok: false,
        reason: err instanceof Error ? err.message : 'authorization_unreadable',
        purpose: null,
        expiresAt: null,
        independentRuleQualityAuthorized: false,
        scopeConflict: false,
      });
    }
  }
  return summaries;
}

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('no such table');
}

function readTrajectorySummary(
  workspaceDir: string,
  busyTimeoutMs: number,
  unavailable: { source: string; reason: string }[],
): {
  signalAdmissions: SignalAdmissionSummary | null;
  observationCoverage: ObservationCoverageSummary | null;
  idleAuditSummary: IdleAuditSummary | null;
} {
  const trajectoryPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(trajectoryPath)) {
    unavailable.push({ source: 'trajectory_db', reason: 'missing' });
    return { signalAdmissions: null, observationCoverage: null, idleAuditSummary: null };
  }
  let db: ReturnType<typeof openCoreSqliteDatabase>;
  try {
    db = openCoreSqliteDatabase(trajectoryPath, {
      readonly: true,
      fileMustExist: true,
      busyTimeoutMs,
    });
  } catch (err) {
    unavailable.push({ source: 'trajectory_db', reason: err instanceof Error ? err.message : 'open_failed' });
    return { signalAdmissions: null, observationCoverage: null, idleAuditSummary: null };
  }
  try {
    db.pragma('query_only = ON');
    let signalAdmissions: SignalAdmissionSummary | null = null;
    try {
      const rows = db.prepare(`
        SELECT decision, reason, COUNT(*) AS n
        FROM governance_signal_admissions
        GROUP BY decision, reason
      `).all();
      let awaitingEvidence = 0;
      let pendingLlmReview = 0;
      let admitted = 0;
      let abandonedLlmError = 0;
      let total = 0;
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const n = asCount(row.n);
        total += n;
        const decision = typeof row.decision === 'string' ? row.decision : '';
        const reason = typeof row.reason === 'string' ? row.reason : '';
        if (decision === 'awaiting_evidence') awaitingEvidence += n;
        else if (decision === 'pending_llm_review') pendingLlmReview += n;
        else if (decision === 'admitted' || decision === 'inbox_approved') admitted += n;
        else if (decision === 'abandoned' && reason === 'llm_error') abandonedLlmError += n;
      }
      signalAdmissions = { awaitingEvidence, pendingLlmReview, admitted, abandonedLlmError, total };
    } catch (err) {
      if (!isMissingTableError(err)) {
        unavailable.push({ source: 'governance_signal_admissions', reason: err instanceof Error ? err.message : 'query_failed' });
      }
    }

    let observationCoverage: ObservationCoverageSummary | null = null;
    try {
      const rows = db.prepare(`
        SELECT close_state, COUNT(*) AS n
        FROM observation_opportunities
        GROUP BY close_state
      `).all();
      let open = 0;
      let indeterminate = 0;
      let closed = 0;
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const n = asCount(row.n);
        const state = typeof row.close_state === 'string' ? row.close_state : '';
        if (state === 'OPEN') open += n;
        else if (state === 'INDETERMINATE') indeterminate += n;
        else if (state === 'CLOSED') closed += n;
      }
      observationCoverage = {
        open,
        indeterminate,
        closed,
        closeCapabilityNote: closed === 0 && (open > 0 || indeterminate > 0)
          ? '当前宿主 Stop 仅为候选关闭或缺少获批的 Pain 结算关闭规则，观察机会保持 OPEN/INDETERMINATE；不计作合规也不需 Owner 处理。'
          : 'observation_close_coverage_reported',
      };
    } catch (err) {
      if (!isMissingTableError(err)) {
        unavailable.push({ source: 'observation_opportunities', reason: err instanceof Error ? err.message : 'query_failed' });
      }
    }

    let idleAuditSummary: IdleAuditSummary | null = null;
    try {
      const rows = db.prepare(`
        SELECT outcome, COUNT(*) AS n
        FROM idle_audit_outcomes
        GROUP BY outcome
      `).all();
      const outcomes: Record<string, number> = {};
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const key = typeof row.outcome === 'string' && row.outcome.length > 0 ? row.outcome : 'unknown';
        outcomes[key] = asCount(row.n);
      }
      idleAuditSummary = { outcomes };
    } catch (err) {
      if (!isMissingTableError(err)) {
        unavailable.push({ source: 'idle_audit_outcomes', reason: err instanceof Error ? err.message : 'query_failed' });
      }
    }

    return { signalAdmissions, observationCoverage, idleAuditSummary };
  } catch (err) {
    unavailable.push({ source: 'trajectory_db', reason: err instanceof Error ? err.message : 'read_failed' });
    return { signalAdmissions: null, observationCoverage: null, idleAuditSummary: null };
  } finally {
    safeCloseCoreSqliteDatabase(db);
  }
}

export function projectWorkspaceEvidenceDisposition(
  input: ProjectWorkspaceEvidenceDispositionInput,
): WorkspaceEvidenceDispositionReport {
  const checkedAt = input.nowIso ?? new Date().toISOString();
  const hostKinds = input.hostKinds ?? DEFAULT_HOSTS;
  const busyTimeoutMs = input.busyTimeoutMs ?? DEFAULT_READ_BUSY_TIMEOUT_MS;
  const hostAuthorizations = readHostAuthorizations(input.workspaceDir, hostKinds);
  const unavailable: { source: string; reason: string }[] = [];

  const stateDbPath = resolveStateDbPath(input.workspaceDir);
  let stateReport: StateEvidenceDispositionReport;
  if (!fs.existsSync(stateDbPath)) {
    unavailable.push({ source: 'state_db', reason: 'missing' });
    stateReport = {
      checkedAt,
      readOnly: true,
      summary: {
        ownerActionRequired: 0,
        systemWaiting: 0,
        engineeringIssues: 0,
        recoverableBacklog: 0,
        inconclusiveOrEnded: 0,
        unreadableOrCorrupt: 0,
        dependencyBlockedPending: 0,
        runnablePending: 0,
      },
      breakdown: {
        approvalsPending: 0,
        evaluatorRolloutOwnerDecisions: 0,
        artificerOwnerEvidenceWaits: 0,
        candidateReusePendingOwner: 0,
        candidateWaitingForEvidence: 0,
        candidateHistoricalNeedsEvidence: 0,
        candidateInvalidKind: 0,
        scribeSourceRuleWaiting: 0,
        scribeLegacyBindingWaiting: 0,
        rolloutDispatchRefusedMissing: 0,
        artificerCapabilityGaps: 0,
        failedTasks: 0,
        dependencyFailedPending: 0,
        diagFamilyBlockedPending: 0,
      },
      engineeringGroups: [],
      items: [],
      totalItems: 0,
      truncated: false,
      unavailable: [],
    };
  } else {
    const connection = new SqliteConnection({
      workspaceDir: input.workspaceDir,
      readonly: true,
      bootstrapIfMissing: false,
      busyTimeoutMs,
    });
    try {
      const sourceMaterialAuthorization = createConsentLedgerSourceMaterialAuthorization(input.workspaceDir);
      const sourceRuleEvidence = createWorkspaceSourceRuleEvidence(input.workspaceDir, connection);
      stateReport = readStateEvidenceDisposition(connection, {
        nowIso: checkedAt,
        ...(input.maxItems !== undefined ? { maxItems: input.maxItems } : {}),
        ...(input.includeRecoveryPreview !== undefined ? { includeRecoveryPreview: input.includeRecoveryPreview } : {}),
        sourceMaterialAuthorization,
        assessSourceRuleFact: (fact) => sourceRuleEvidence.assessDraftQuality(fact),
      });
    } catch (err) {
      unavailable.push({ source: 'state_db', reason: err instanceof Error ? err.message : 'read_failed' });
      stateReport = {
        checkedAt,
        readOnly: true,
        summary: {
          ownerActionRequired: 0,
          systemWaiting: 0,
          engineeringIssues: 0,
          recoverableBacklog: 0,
          inconclusiveOrEnded: 0,
          unreadableOrCorrupt: 0,
          dependencyBlockedPending: 0,
          runnablePending: 0,
        },
        breakdown: {
          approvalsPending: 0,
          evaluatorRolloutOwnerDecisions: 0,
          artificerOwnerEvidenceWaits: 0,
          candidateReusePendingOwner: 0,
          candidateWaitingForEvidence: 0,
          candidateHistoricalNeedsEvidence: 0,
          candidateInvalidKind: 0,
          scribeSourceRuleWaiting: 0,
          scribeLegacyBindingWaiting: 0,
          rolloutDispatchRefusedMissing: 0,
          artificerCapabilityGaps: 0,
          failedTasks: 0,
          dependencyFailedPending: 0,
          diagFamilyBlockedPending: 0,
        },
        engineeringGroups: [],
        items: [],
        totalItems: 0,
        truncated: false,
        unavailable: [],
      };
    } finally {
      connection.close();
    }
  }

  const trajectory = readTrajectorySummary(input.workspaceDir, busyTimeoutMs, unavailable);
  let painInboxPendingCount: number | null = null;
  try {
    const inbox = listPainInboxItems({ workspaceDir: input.workspaceDir });
    painInboxPendingCount = inbox.items.length;
  } catch (err) {
    if (!isMissingTableError(err)) {
      unavailable.push({ source: 'pain_inbox', reason: err instanceof Error ? err.message : 'read_failed' });
    }
  }

  const allUnavailable = [...stateReport.unavailable, ...unavailable];
  const companionAttention = stateReport.items
    .filter((item): item is EvidenceDispositionRecord & { ownerAction: NonNullable<EvidenceDispositionRecord['ownerAction']> } =>
      item.disposition === 'requires_owner' && item.ownerAction !== null)
    .map((item) => ({
      key: `${item.subject}::${item.disposition}::${item.evidenceRevision}`,
      subject: item.subject,
      disposition: 'requires_owner' as const,
      reasonCode: item.reasonCode,
      evidenceRevision: item.evidenceRevision,
      nextAction: item.nextAction,
      ownerAction: item.ownerAction,
    }));

  // Aggregate workspace/host scope_conflict issues once per host so Owner isn't spammed per task.
  const engineeringGroups = [...stateReport.engineeringGroups];
  for (const auth of hostAuthorizations) {
    if (auth.scopeConflict) {
      engineeringGroups.push({
        key: `${auth.hostKind}::forward_observation::scope_conflict`,
        hostKind: auth.hostKind,
        purpose: auth.purpose ?? 'other_real_pilot',
        reasonCode: 'scope_conflict',
        count: 1,
        sampleSubjects: [`authorization/${auth.hostKind}`],
        nextAction: `宿主 ${auth.hostKind} 当前 real_pilot 授权用途为 ${auth.purpose ?? '未知'}，不同于独立规则质检用途 ${FORWARD_QUALITY_PURPOSE}。系统已阻止跨用途降级与读取。`,
      });
    }
  }

  return {
    ...stateReport,
    workspaceDir: input.workspaceDir,
    hostAuthorizations,
    signalAdmissions: trajectory.signalAdmissions,
    painInboxPendingCount,
    observationCoverage: trajectory.observationCoverage,
    idleAuditSummary: trajectory.idleAuditSummary,
    recoveryPreviewEnabled: input.includeRecoveryPreview === true,
    engineeringGroups,
    companionAttention,
    unavailable: allUnavailable,
  };
}
