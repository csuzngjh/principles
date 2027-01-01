import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
/**
 * Pre-decision forward observation wrapper.
 *
 * One narrow host-runtime seam: it runs inside the shared production
 * before_tool_call route BEFORE gate evaluation and before the gate's
 * tool-class scope decisions. Research-write failure is observable in result
 * warnings/metadata and never changes the production tool decision.
 */
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import {
  recordCoverageDiagnostic,
  recordObservationOpportunity,
  recordOpportunityGateDecision,
  markTurnCloseObserved,
  type PdGateAction,
} from '@principles/core/runtime/forward-evidence';
import {
  forwardObservationScopeAuthorized as coreForwardObservationScopeAuthorized,
  inspectForwardObservationAuthorization,
} from '@principles/core/runtime/forward-observation-scope';
import { convergeTrajectorySchemaVersion, recordEnvironmentSnapshot } from '@principles/core/runtime/trajectory-schema';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import type { HostEvent, HostEventResult } from '@principles/core/host';
import { environmentFactDigestOrNull, type AfterToolCallEnvironmentFacts } from './environment-facts.js';
import { resolveEvidenceProjectRoot } from './production-pain-evidence.js';
import { currentSourceRuleForwardScope, sourceRuleForwardScopeForGrant } from './workspace-source-rule-forward-scope.js';

// Sample before the SQLite write lock and only inside the forward grant.
// HEAD alone cannot identify dirty bytes. Never upgrade a status listing
// (or an inherited Git checkout) to proof of a reproducible worktree.
function observeProjectRevision(project: string, warnings: string[]): AfterToolCallEnvironmentFacts {
  if (!existsSync(join(project, '.git'))) return {};
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const result = spawnSync('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--ignore-submodules=none', '--untracked-files=normal', '-z',
  ], { cwd: project, env, timeout: 350, maxBuffer: 65536, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 || result.error || result.stderr || !result.stdout.endsWith('\0')) {
    const errorCode = (result.error as { code?: string } | undefined)?.code;
    if (errorCode === 'ENOBUFS' || errorCode === 'ETIMEDOUT') {
      warnings.push(`forward_project_revision_degraded:git status ${errorCode === 'ENOBUFS' ? 'output exceeded 64KB' : 'timed out at 350ms'}; repo evidence omitted`);
    }
    return {};
  }
  const rows = result.stdout.split('\0').filter(Boolean);
  const repoCommit = /^# branch\.oid ([\da-f]{40}(?:[\da-f]{24})?)$/.exec(rows[0] ?? '')?.[1];
  if (!repoCommit) return {};
  if (rows.some(row => !row.startsWith('# branch.'))) return { repoCommit };
  return { repoCommit, workspaceStateDigest: environmentFactDigestOrNull({
    scope: 'git-clean-v1', repoCommit, branch: rows.find(row => row.startsWith('# branch.head ')),
  }) };
}

export interface ForwardObservationOptions {
  hostKind?: string;
  environmentProvider?: (event: HostEvent) => AfterToolCallEnvironmentFacts;
  /**
   * Host project cwd. The opportunity's params are converged against it, the
   * same root the Post row writer uses (K9); otherwise Pre and Post evidence
   * for one call would disagree and quarantine the exact link.
   */
  projectDir?: string;
}


export function forwardObservationScopeAuthorized(workspaceDir: string, hostKind?: string): boolean {
  return coreForwardObservationScopeAuthorized(workspaceDir, hostKind);
}

function bounded(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 220);
}

function gateAction(result: HostEventResult, hostKind?: string): PdGateAction {
  if (result.decision === 'deny' || result.decision === 'modify' || result.decision === 'observe') return result.decision;
  if (result.metadata?.evaluationStatus === 'failed' || result.metadata?.evaluatedLiveRules === 0) return 'unevaluated';
  const metadataDecision = result.metadata?.decision;
  const ruleDecision = result.metadata?.ruleDecision;
  const evaluations = result.metadata?.evaluations;
  const evaluationDecision = Array.isArray(evaluations) && typeof evaluations[0] === 'object' && evaluations[0] !== null
    ? (evaluations[0] as Record<string, unknown>).decision
    : undefined;
  if (metadataDecision === 'requireApproval' || ruleDecision === 'requireApproval' || evaluationDecision === 'requireApproval') return 'requireApproval';
  if (ruleDecision === 'auto_correct' || evaluationDecision === 'auto_correct') {
    // Codex cannot encode or apply modified tool input. An auto_correct
    // proposal there is therefore not a modify action; the host-visible
    // outcome is an allow and the unapplied proposal is preserved in the
    // decision reason below.
    if (hostKind === 'codex' && result.modifiedInput === undefined) return 'allow';
    return 'modify';
  }
  if (result.decision !== 'allow') return 'unevaluated';
  const failOpenWarning = (result.warnings ?? []).some((warning) => [
    'activation_db_not_found', 'gate_deadline_exceeded', 'global_rulecode_pause_active',
    'rule_context_provider_failed', 'rule_context_invalid', 'rule_batch_result_missing',
  ].some((prefix) => warning.startsWith(prefix) || warning.includes(`:${prefix}`)));
  const evaluationFaults = Array.isArray(result.metadata?.evaluationFaults) ? result.metadata.evaluationFaults as Record<string, unknown>[] : [];
  const liveEvaluationFault = evaluationFaults.some((fault) => fault.mode === 'live' || fault.mode === undefined);
  if (failOpenWarning || liveEvaluationFault) return 'unevaluated';
  return 'allow';
}

/**
 * Persist the opportunity and its event-scoped pre-gate environment snapshot
 * in one immediate transaction. Returns null when evidence is unavailable;
 * callers must continue the production gate regardless.
 */
export function capturePreGateOpportunity(event: HostEvent, options: ForwardObservationOptions): { opportunityId: string | null; warnings: string[]; captureGeneration?: string } {
  const warnings: string[] = [];
  const initialGrant = inspectForwardObservationAuthorization(event.context.workspaceDir, options.hostKind);
  if (!initialGrant.ok) {
    return { opportunityId: null, warnings: [] };
  }
  const dbPath = resolveTrajectoryDbPath(event.context.workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return { opportunityId: null, warnings: [] };
  }
  let db: Database.Database | undefined;
  let opportunityId: string | null = null;
  let captureGeneration: string | undefined;
  try {
    db = openSqliteDatabase(dbPath, { busyTimeoutMs: 100, wal: false });
    convergeTrajectorySchemaVersion(db);
    const revision = observeProjectRevision(resolveEvidenceProjectRoot(options.projectDir, event.context.workspaceDir), warnings);
    const capturedAt = new Date().toISOString();
    const database = db;
    let authorizationAtWrite = false;
    database.transaction(() => {
      // Authorization must survive lock acquisition, not merely the earlier
      // hook-entry check. If it is revoked while another writer holds the DB,
      // this transaction observes the revocation before any forward row is written.
      const writeGrant = inspectForwardObservationAuthorization(event.context.workspaceDir, options.hostKind);
      authorizationAtWrite = writeGrant.ok && writeGrant.generationDigest === initialGrant.generationDigest;
      if (!authorizationAtWrite) return;
      const opportunity = recordObservationOpportunity(database, {
        hostKind: options.hostKind ?? 'unknown',
        sessionId: event.context.sessionId,
        openClawPre: event.context.openClawPre,
        turnId: event.context.turnId ?? null,
        toolCallId: event.context.toolCallId ?? null,
        toolName: event.context.toolName ?? 'unknown',
        params: event.context.toolInput ?? {},
        workspaceDir: resolveEvidenceProjectRoot(options.projectDir, event.context.workspaceDir),
        preReceivedAt: capturedAt,
      });
      ({ opportunityId } = opportunity);
      if (opportunity.inserted && opportunity.identityStatus === 'complete') captureGeneration = writeGrant.generationDigest;
      // Environment evidence is scoped to the opportunity but must not
      // destroy the opportunity when an adapter supplies malformed facts.
      // Keep both writes inside the outer pre-gate transaction; a savepoint
      // rolls back only the snapshot attempt, then persists explicit coverage
      // loss in the same atomic unit as the surviving opportunity.
      database.exec('SAVEPOINT forward_environment_capture');
      try {
        const facts = options.environmentProvider?.(event) ?? {};
        const grant = sourceRuleForwardScopeForGrant(writeGrant, options.hostKind);
        const time = Date.parse(capturedAt);
        const generation = grant && time >= grant.effectiveAtMs && time < grant.expiresAtMs
          && currentSourceRuleForwardScope(event.context.workspaceDir, options.hostKind)?.generationDigest === grant.generationDigest
          ? grant.generationDigest : undefined;
        recordEnvironmentSnapshot(database, {
          ...(generation === undefined ? {} : { authorizationGenerationDigest: generation }),
          sessionId: event.context.sessionId,
          opportunityId,
          captureKind: 'before_tool_call',
          hostKind: options.hostKind ?? null,
          hostVersion: facts.hostVersion ?? null,
          runtimeVersion: facts.runtimeVersion === null || facts.runtimeVersion === undefined ? null : facts.runtimeVersion.startsWith('pd-hook-node:') ? facts.runtimeVersion : 'pd-hook-node:' + facts.runtimeVersion,
          agentConfigDigest: facts.agentConfigDigest ?? null,
          modelConfigDigest: facts.modelConfigDigest ?? null,
          repoCommit: facts.repoCommit ?? revision.repoCommit ?? null,
          workspaceStateDigest: facts.workspaceStateDigest ?? (facts.repoCommit == null ? revision.workspaceStateDigest : null) ?? null,
          featureFlagsDigest: facts.featureFlagsDigest ?? null,
          captureSchemaVersion: 'pd-environment-snapshot.v2',
          capturedAt,
          payload: {},
          conflictSignal(reason) {
            recordCoverageDiagnostic(database, {
              hostKind: options.hostKind ?? null,
              sessionId: event.context.sessionId,
              eventKind: event.kind,
              diagnosticKind: 'environment_capture_conflict',
              reason,
              sourceEventIdentity: { opportunityId },
            });
          },
        });
        database.exec('RELEASE SAVEPOINT forward_environment_capture');
      } catch (environmentError) {
        database.exec('ROLLBACK TO SAVEPOINT forward_environment_capture');
        database.exec('RELEASE SAVEPOINT forward_environment_capture');
        const reason = bounded(environmentError);
        recordCoverageDiagnostic(database, {
          hostKind: options.hostKind ?? null,
          sessionId: event.context.sessionId,
          eventKind: event.kind,
          diagnosticKind: 'environment_capture_failed',
          reason,
          sourceEventIdentity: { opportunityId },
        });
        warnings.push(`forward_environment_capture_failed:${reason}; nextAction=inspect_adapter_environment_facts`);
      }
    }).immediate();
    if (!authorizationAtWrite) opportunityId = null;
  } catch (error) {
    warnings.push(`forward_opportunity_write_failed:${bounded(error)}; nextAction=inspect_trajectory_storage`);
    opportunityId = null;
    try {
      if (db !== undefined && forwardObservationScopeAuthorized(event.context.workspaceDir, options.hostKind)) {
        recordCoverageDiagnostic(db, {
          hostKind: options.hostKind ?? null,
          sessionId: event.context.sessionId,
          eventKind: event.kind,
          diagnosticKind: 'forward_opportunity_write_failed',
          reason: bounded(error),
          sourceEventIdentity: {
            sessionId: event.context.sessionId,
            turnId: event.context.turnId ?? null,
            toolCallId: event.context.toolCallId ?? null,
            toolName: event.context.toolName ?? null,
          },
        });
      }
    } catch {
      // The primary failure is already surfaced; diagnostic persistence is best-effort.
    }
  } finally {
    try { db?.close(); } catch { /* cleanup never changes the hook result */ }
  }
  return { opportunityId, warnings, ...(opportunityId && !warnings.length && captureGeneration ? {captureGeneration} : {}) };
}

export function recordForwardGateDecision(input: { event: HostEvent; result: HostEventResult; opportunityId: string; hostKind?: string }): string[] {
  const { event, result, opportunityId, hostKind } = input;
  const warnings: string[] = [];
  if (!forwardObservationScopeAuthorized(event.context.workspaceDir, hostKind)) {
    return ['forward_gate_decision_not_recorded:scope_unavailable'];
  }
  const dbPath = resolveTrajectoryDbPath(event.context.workspaceDir);
  let db: Database.Database | undefined;
  try {
    db = openSqliteDatabase(dbPath, { busyTimeoutMs: 100, wal: false });
    const evaluations = Array.isArray(result.metadata?.evaluations) ? result.metadata.evaluations as Record<string, unknown>[] : [];
    const liveEvaluation = evaluations.find((item) => item.activationMode === 'live');
    let authorizationAtWrite = false;
    const database = db;
    database.transaction(() => {
      // The gate is asynchronous host work. The decision write must revalidate
      // after acquiring the write lock so expiry/revocation during evaluation
      // cannot authorize a late forward row.
      authorizationAtWrite = forwardObservationScopeAuthorized(event.context.workspaceDir, hostKind);
      if (!authorizationAtWrite) return;
      recordOpportunityGateDecision(database, opportunityId, {
        action: gateAction(result, hostKind),
        reason: (result.metadata?.ruleDecision === 'auto_correct' && hostKind === 'codex' && result.modifiedInput === undefined)
          ? `correction_proposal_unapplied:${typeof result.metadata.ruleReason === 'string' ? result.metadata.ruleReason : 'codex_encoder_cannot_apply_modified_input'}`
          : result.reason ?? null,
        ruleId: typeof liveEvaluation?.ruleId === 'string' ? liveEvaluation.ruleId : null,
        activationId: typeof liveEvaluation?.activationId === 'string' ? liveEvaluation.activationId : null,
        decidedAt: new Date().toISOString(),
      });
    }).immediate();
    if (!authorizationAtWrite) warnings.push('forward_gate_decision_not_recorded:synthetic_scope_unavailable');
  } catch (error) {
    warnings.push(`forward_gate_decision_write_failed:${bounded(error)}`);
    try {
      if (db !== undefined && forwardObservationScopeAuthorized(event.context.workspaceDir, hostKind)) {
        recordCoverageDiagnostic(db, {
          hostKind: hostKind ?? null,
          sessionId: event.context.sessionId,
          eventKind: event.kind,
          diagnosticKind: 'forward_gate_decision_write_failed',
          reason: bounded(error),
          sourceEventIdentity: { opportunityId },
        });
      }
    } catch { /* primary warning survives */ }
  } finally {
    try { db?.close(); } catch { /* best-effort cleanup */ }
  }
  return warnings;
}

export interface ForwardObservationCloseResult {
  readonly closed: boolean;
  readonly status:
    | 'closed'
    | 'indeterminate'
    | 'unauthorized'
    | 'turn_id_missing'
    | 'trajectory_db_missing'
    | 'no_matching_opportunity'
    | 'write_failed';
  readonly matched: number;
  readonly closedCount: number;
  readonly indeterminateCount: number;
  readonly reason?: string;
  readonly warnings: readonly string[];
}

/**
 * SPEC-PD-EVIDENCE-RECOVERY-001 FR-05 / Round 2 #7: authoritative, read-back
 * verified behavior observation close routine used by all production Stop /
 * agent_end hooks (`observeForwardTurnClose` delegates directly here).
 *
 * Never reports `closed: true` when:
 *   - consent is absent/revoked;
 *   - trajectory.db does not exist;
 *   - no matching complete-identity opportunity exists;
 *   - rows only transitioned to INDETERMINATE (candidate stop without approved
 *     Pain-settlement close rule);
 *   - read-back cannot prove every matched row reached close_state='CLOSED'.
 */
export function tryCloseObservationOpportunityWhenAuthorized(args: {
  workspaceDir: string;
  hostKind: 'codex' | 'workbuddy' | 'openclaw';
  sessionId: string;
  turnId?: string;
  closeRuleId?: string;
}): ForwardObservationCloseResult {
  const initialGrant = inspectForwardObservationAuthorization(args.workspaceDir, args.hostKind);
  if (!initialGrant.ok) {
    return {
      closed: false,
      status: 'unauthorized',
      matched: 0,
      closedCount: 0,
      indeterminateCount: 0,
      reason: 'forward_observation_unauthorized',
      warnings: [],
    };
  }
  if (args.turnId === undefined || args.turnId.trim().length === 0) {
    return {
      closed: false,
      status: 'turn_id_missing',
      matched: 0,
      closedCount: 0,
      indeterminateCount: 0,
      reason: 'forward_close_incomplete:turn_id_missing',
      warnings: ['forward_close_incomplete:turn_id_missing'],
    };
  }
  const { turnId } = args;
  const dbPath = resolveTrajectoryDbPath(args.workspaceDir);
  if (!fs.existsSync(dbPath)) {
    return {
      closed: false,
      status: 'trajectory_db_missing',
      matched: 0,
      closedCount: 0,
      indeterminateCount: 0,
      reason: 'trajectory_db_missing',
      warnings: [],
    };
  }
  let db: Database.Database | undefined;
  try {
    db = openSqliteDatabase(dbPath, { busyTimeoutMs: 100, wal: false });
    const database = db;
    const outcome = database.transaction((): ForwardObservationCloseResult => {
      // Close evidence is forward-only: re-verify authorization inside the write lock.
      const writeGrant = inspectForwardObservationAuthorization(args.workspaceDir, args.hostKind);
      if (!writeGrant.ok || writeGrant.generationDigest !== initialGrant.generationDigest) {
        return {
          closed: false,
          status: 'unauthorized',
          matched: 0,
          closedCount: 0,
          indeterminateCount: 0,
          reason: 'forward_observation_revoked_before_write',
          warnings: [],
        };
      }
      const hasTable = database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observation_opportunities'")
        .get() !== undefined;
      if (!hasTable) {
        return {
          closed: false,
          status: 'no_matching_opportunity',
          matched: 0,
          closedCount: 0,
          indeterminateCount: 0,
          reason: 'no_matching_opportunity',
          warnings: [],
        };
      }
      const matchedRows = database.prepare(`
        SELECT opportunity_id, native_tool_call_id
        FROM observation_opportunities
        WHERE host_kind = ? AND host_session_id = ? AND turn_id = ? AND identity_status = 'complete'
      `).all(args.hostKind, args.sessionId, turnId) as { opportunity_id: string; native_tool_call_id: string | null }[];

      if (matchedRows.length === 0) {
        return {
          closed: false,
          status: 'no_matching_opportunity',
          matched: 0,
          closedCount: 0,
          indeterminateCount: 0,
          reason: 'no_matching_opportunity',
          warnings: [],
        };
      }

      const closeEvidenceKind = args.hostKind === 'codex'
        ? 'codex_stop_candidate'
        : args.hostKind === 'openclaw'
          ? 'openclaw_stop_candidate'
          : 'workbuddy_stop_exact';

      const isApprovedWorkbuddyCloseRule = (): boolean => {
        if (
          args.hostKind !== 'workbuddy'
          || typeof args.closeRuleId !== 'string'
          || args.closeRuleId.trim().length === 0
          || (writeGrant.mode !== 'real_pilot' && writeGrant.mode !== 'synthetic_fixture')
        ) {
          return false;
        }
        try {
          const authPath = join(args.workspaceDir, '.state', 'forward-observation-authorization.json');
          if (!fs.existsSync(authPath)) return false;
          const parsed: unknown = JSON.parse(fs.readFileSync(authPath, 'utf8'));
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
          const closeRules = Reflect.get(parsed, 'closeRules');
          if (!Array.isArray(closeRules)) return false;
          return closeRules.some((rule: unknown) => {
            if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) return false;
            const ruleId = Reflect.get(rule, 'ruleId');
            const kinds = Reflect.get(rule, 'closeEvidenceKinds');
            const settlement = Reflect.get(rule, 'painSettlement');
            return ruleId === args.closeRuleId
              && Array.isArray(kinds)
              && kinds.includes(closeEvidenceKind)
              && settlement === 'close_boundary';
          });
        } catch {
          return false;
        }
      };

      if (isApprovedWorkbuddyCloseRule()) {
        const at = new Date().toISOString();
        const sameSessionPainExists = database
          .prepare('SELECT 1 AS ok FROM pain_events WHERE host_kind = ? AND session_id = ? LIMIT 1')
          .get('workbuddy', args.sessionId) !== undefined;
        database.prepare(`
          UPDATE observation_opportunities SET
            close_state = 'CLOSED',
            close_evidence_kind = ?,
            close_reason = ?,
            closed_at = COALESCE(closed_at, ?),
            behavior_classification = CASE
              WHEN pain_state = 'none_observed' AND ? = 0 AND behavior_classification IN ('UNEVALUATED', 'NO_PAIN_SIGNAL') THEN 'NO_PAIN_SIGNAL'
              ELSE behavior_classification END,
            updated_at = ?
          WHERE host_kind = 'workbuddy'
            AND host_session_id = ?
            AND turn_id = ?
            AND identity_status = 'complete'
            AND pain_state != 'ambiguous'
            AND close_state != 'CLOSED'
        `).run(
          closeEvidenceKind,
          `approved_close_rule:${args.closeRuleId}`,
          at,
          sameSessionPainExists ? 1 : 0,
          at,
          args.sessionId,
          turnId,
        );
      }
      markTurnCloseObserved(database, {
        hostKind: args.hostKind,
        sessionId: args.sessionId,
        turnId,
        closeEvidenceKind,
      });

      // Read back actual persisted close_state to verify outcome honestly.
      const readBack = database.prepare(`
        SELECT close_state
        FROM observation_opportunities
        WHERE host_kind = ? AND host_session_id = ? AND turn_id = ? AND identity_status = 'complete'
      `).all(args.hostKind, args.sessionId, turnId) as { close_state: string }[];

      let closedCount = 0;
      let indeterminateCount = 0;
      for (const row of readBack) {
        if (row.close_state === 'CLOSED') closedCount += 1;
        else if (row.close_state === 'INDETERMINATE') indeterminateCount += 1;
      }

      const allClosed = matchedRows.length > 0 && closedCount === matchedRows.length;
      if (allClosed) {
        return {
          closed: true,
          status: 'closed',
          matched: matchedRows.length,
          closedCount,
          indeterminateCount,
          warnings: [],
        };
      }
      return {
        closed: false,
        status: 'indeterminate',
        matched: matchedRows.length,
        closedCount,
        indeterminateCount,
        reason: 'indeterminate_pain_settlement_unproven',
        warnings: [],
      };
    }).immediate();
    return outcome;
  } catch (error) {
    const warn = `forward_close_write_failed:${bounded(error)}`;
    return {
      closed: false,
      status: 'write_failed',
      matched: 0,
      closedCount: 0,
      indeterminateCount: 0,
      reason: warn,
      warnings: [warn],
    };
  } finally {
    try { db?.close(); } catch { /* best-effort */ }
  }
}

/** Best-effort close-boundary observation for Stop/turn_complete hooks. */
export function observeForwardTurnClose(args: {
  workspaceDir: string;
  hostKind: 'codex' | 'workbuddy' | 'openclaw';
  sessionId: string;
  turnId?: string;
  closeRuleId?: string;
}): string[] {
  return [...tryCloseObservationOpportunityWhenAuthorized(args).warnings];
}
