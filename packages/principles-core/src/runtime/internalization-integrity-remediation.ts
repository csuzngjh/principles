import * as fs from 'fs';
import * as crypto from 'crypto';
import type Database from 'better-sqlite3';
import { openCoreSqliteDatabase } from './store/sqlite-open.js';
import { Value } from '@sinclair/typebox/value';
import { extractPIMetadata } from './internalization-chain-integrity-read-model.js';
import { createRemediationResult, remediationAction } from './remediation-contract.js';
import type { RemediationAction, RemediationResult } from './remediation-contract.js';
import { SqliteRunStore } from './store/run/sqlite-run-store.js';
import { assertStatusTransitionLegal, legalTransitionSql } from './store/task/task-status-transitions.js';
import { PDRuntimeError } from './error-categories.js';
import type { PDTaskStatus } from './task-status.js';
import { RunRecordSchema, RuntimeKindSchema } from './runtime-protocol.js';
import type { RunRecord, RunExecutionStatus } from './runtime-protocol.js';
import type { PDErrorCategory } from './error-categories.js';
import { resolveStateDbPath, workspaceDirFromStateDbPath } from './store/storage-paths.js';
import { SqliteConnection } from './store/sqlite-connection.js';
import { closeExpiredLeaseRun, readRunningRunOwnership } from './store/lifecycle/lease-run-binding.js';

export interface InternalizationIntegrityRemediationOptions {
  workspaceDir: string;
}

interface BrokenDreamer {
  taskId: string;
  missingArtifact: boolean;
  missingSuccessor: boolean;
  hasArtifact: boolean;
}

interface StuckLease {
  taskId: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  leaseGeneration: number;
  isSafe: boolean;
  reason?: string;
}

type RunningRunOwnership = ReturnType<typeof readRunningRunOwnership>[number];

/**
 * A run row that failed TypeBox schema validation against RunRecordSchema.
 *
 * Detection reuses SqliteRunStore.getRun() so this uses the EXACT same
 * validation path as the production store (EP-01: no duplicated validation
 * logic that can drift from the real one). Repair quarantines the row as
 * failed + storage_unavailable — it never deletes it and never marks it
 * succeeded, preserving audit history.
 */
interface MalformedRun {
  runId: string;
  taskId: string;
  error: string;
  currentStatus: string | null;
}

export class InternalizationIntegrityRemediation {
  private readonly dbPath: string;

  constructor(opts: InternalizationIntegrityRemediationOptions) {
    this.dbPath = resolveStateDbPath(opts.workspaceDir);
  }

  /**
   * PRI-1209: repair is a state.db writer, so its write opens must go through
   * the same wrapper every other state.db writer uses (WAL, busy_timeout,
   * foreign_keys ON, schema init). `workspaceDirFromStateDbPath` is the exact
   * inverse of `resolveStateDbPath`, so the resolved file does not change.
   */
  private openWriteConnection(): SqliteConnection {
    return new SqliteConnection({ bootstrapIfMissing: false, workspaceDir: workspaceDirFromStateDbPath(this.dbPath) });
  }

  repair(params: { dryRun: boolean }): RemediationResult {
    const generatedAt = new Date().toISOString();

    if (!fs.existsSync(this.dbPath)) {
      throw new Error(`state.db not found at ${this.dbPath} — cannot remediate`);
    }

    const brokenDreamers = this.detectBrokenDreamers();
    const stuckLeases = this.detectStuckLeases();
    const orphanedRuns = this.detectOrphanedRuns();
    const malformedRuns = this.detectMalformedRuns();

    const actions: RemediationAction[] = [];
    const warnings: string[] = [];
    let repairedCount = 0;
    let skippedCount = 0;

    // ── 1. Fix broken dreamers (existing logic) ──────────────────────────
    for (const bd of brokenDreamers) {
      if (bd.missingArtifact) {
        if (params.dryRun) {
          actions.push(remediationAction({
            action: 'requeue',
            targetId: bd.taskId,
            taskId: bd.taskId,
            type: 'missing_dreamer_pi_artifact',
            severity: 'error',
            previousState: 'succeeded',
            nextState: 'pending',
            previousStatus: 'succeeded',
            newStatus: 'pending',
            recommendedAction: 'requeue',
            reason: 'Succeeded dreamer missing dreamer_pi artifact — operator repair: requeue to pending for re-execution',
          }));
        } else {
          const currentStatus = this.getTaskStatus(bd.taskId);
          if (currentStatus !== 'succeeded') {
            actions.push(remediationAction({
              action: 'already_repaired',
              targetId: bd.taskId,
              taskId: bd.taskId,
              type: 'missing_dreamer_pi_artifact',
              severity: 'error',
              previousState: currentStatus,
              nextState: currentStatus,
              previousStatus: currentStatus,
              newStatus: currentStatus,
              recommendedAction: 'already_repaired',
              reason: `Task already in ${currentStatus} — no repair needed`,
            }));
            skippedCount++;
            continue;
          }

          this.requeueTask(bd.taskId);
          repairedCount++;

          actions.push(remediationAction({
            action: 'requeue',
            targetId: bd.taskId,
            taskId: bd.taskId,
            type: 'missing_dreamer_pi_artifact',
            severity: 'error',
            previousState: 'succeeded',
            nextState: 'pending',
            previousStatus: 'succeeded',
            newStatus: 'pending',
            recommendedAction: 'requeue',
            reason: 'Succeeded dreamer missing dreamer_pi artifact — operator repair: requeue to pending for re-execution',
          }));
        }
      }

      if (bd.missingSuccessor) {
        if (!bd.hasArtifact) {
          actions.push(remediationAction({
            action: 'skip_missing_artifact',
            targetId: bd.taskId,
            taskId: bd.taskId,
            type: 'missing_philosopher_successor',
            severity: 'warning',
            previousState: this.getTaskStatus(bd.taskId),
            nextState: this.getTaskStatus(bd.taskId),
            previousStatus: this.getTaskStatus(bd.taskId),
            newStatus: this.getTaskStatus(bd.taskId),
            recommendedAction: 'skip_missing_artifact',
            reason: 'Cannot create philosopher successor — dreamer has no dreamer_pi artifact. Fix artifact first.',
          }));
          skippedCount++;
        } else if (params.dryRun) {
          actions.push(remediationAction({
            action: 'enqueue_successor',
            targetId: bd.taskId,
            taskId: bd.taskId,
            type: 'missing_philosopher_successor',
            severity: 'warning',
            previousState: 'succeeded',
            nextState: 'succeeded',
            previousStatus: 'succeeded',
            newStatus: 'succeeded',
            recommendedAction: 'enqueue_successor',
            reason: 'Dreamer has artifact but no philosopher successor — would create philosopher task',
          }));
        } else {
          const existingSuccessor = this.findExistingSuccessor(bd.taskId);
          if (existingSuccessor) {
            actions.push(remediationAction({
              action: 'successor_exists',
              targetId: bd.taskId,
              taskId: bd.taskId,
              type: 'missing_philosopher_successor',
              severity: 'warning',
              previousState: 'succeeded',
              nextState: 'succeeded',
              previousStatus: 'succeeded',
              newStatus: 'succeeded',
              recommendedAction: 'successor_exists',
              reason: `Philosopher successor already exists: ${existingSuccessor}`,
              successorTaskId: existingSuccessor,
            }));
            skippedCount++;
          } else {
            const successorTaskId = this.createPhilosopherSuccessor(bd.taskId);
            repairedCount++;

            actions.push(remediationAction({
              action: 'enqueue_successor',
              targetId: bd.taskId,
              taskId: bd.taskId,
              type: 'missing_philosopher_successor',
              severity: 'warning',
              previousState: 'succeeded',
              nextState: 'succeeded',
              previousStatus: 'succeeded',
              newStatus: 'succeeded',
              recommendedAction: 'enqueue_successor',
              reason: 'Created philosopher successor task',
              successorTaskId,
            }));
          }
        }
      }
    }

    // ── 2. Fix stuck leases ────────────────────────────────────────────
    for (const sl of stuckLeases) {
      if (!sl.isSafe) {
        actions.push(remediationAction({
          action: 'refuse_repair',
          targetId: sl.taskId,
          taskId: sl.taskId,
          type: 'lease_stuck',
          severity: 'error',
          previousState: 'leased',
          nextState: 'leased',
          previousStatus: 'leased',
          newStatus: 'leased',
          recommendedAction: 'manual_intervention',
          reason: `Cannot safely repair: ${sl.reason ?? 'unknown reason'}. nextAction: Manually update/fix the task status or lease_expires_at in state.db`,
        }));
        warnings.push(`Task ${sl.taskId} has unsafe/unparseable lease state and cannot be safely repaired automatically.`);
        skippedCount++;
        continue;
      }

      if (params.dryRun) {
        actions.push(remediationAction({
          action: 'force_expire_lease',
          targetId: sl.taskId,
          taskId: sl.taskId,
          type: 'lease_stuck',
          severity: 'warning',
          previousState: 'leased',
          nextState: 'pending',
          previousStatus: 'leased',
          newStatus: 'pending',
          recommendedAction: 'force_expire_lease',
          reason: `Task ${sl.taskId} has expired lease (owner: ${sl.leaseOwner ?? 'unknown'}) — would force-expire to pending and close only the exactly bound running run`,
        }));
      } else {
        const currentStatus = this.getTaskStatus(sl.taskId);
        if (currentStatus !== 'leased') {
          actions.push(remediationAction({
            action: 'already_repaired',
            targetId: sl.taskId,
            taskId: sl.taskId,
            type: 'lease_stuck',
            severity: 'warning',
            previousState: currentStatus,
            nextState: currentStatus,
            previousStatus: currentStatus,
            newStatus: currentStatus,
            recommendedAction: 'already_repaired',
            reason: `Task already in ${currentStatus} — no repair needed`,
          }));
          skippedCount++;
          continue;
        }

        try {
          const closed = this.forceExpireAndMarkRunFailed(sl);
          repairedCount++;

          actions.push(remediationAction({
            action: 'force_expire_lease',
            targetId: sl.taskId,
            taskId: sl.taskId,
            type: 'lease_stuck',
            severity: 'warning',
            previousState: 'leased',
            nextState: 'pending',
            previousStatus: 'leased',
            newStatus: 'pending',
            recommendedAction: 'force_expire_lease',
            reason: `Task ${sl.taskId} had expired lease (owner: ${sl.leaseOwner ?? 'unknown'}) — force-expired to pending; ${closed ? 'exactly bound run closed' : 'no verified running acquisition to close; historical rows preserved'}`,
          }));
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          actions.push(remediationAction({
            action: 'refuse_repair',
            targetId: sl.taskId,
            taskId: sl.taskId,
            type: 'lease_stuck',
            severity: 'error',
            previousState: 'leased',
            nextState: 'leased',
            previousStatus: 'leased',
            newStatus: 'leased',
            recommendedAction: 'manual_intervention',
            reason: `Cannot safely force-expire lease for task ${sl.taskId}: ${msg}. nextAction: Re-run integrity inspection against the current acquisition.`,
          }));
          warnings.push(`Cannot safely force-expire lease for task ${sl.taskId}: ${msg}`);
          skippedCount++;
        }
      }
    }

    // ── 3. Fix orphaned running runs ───────────────────────────────────
    for (const or of orphanedRuns) {
      if (or.ownership === 'unverified') {
        actions.push(remediationAction({
          action: 'refuse_repair',
          targetId: or.runId,
          taskId: or.taskId,
          type: 'running_run_unverified',
          severity: 'warning',
          previousState: 'running',
          nextState: 'running',
          previousStatus: 'running',
          newStatus: 'running',
          recommendedAction: 'manual_intervention',
          reason: `Run ${or.runId} has no verified acquisition binding; preserve the historical row and inspect execution evidence.`,
        }));
        skippedCount++;
        continue;
      }
      if (params.dryRun) {
        actions.push(remediationAction({
          action: 'mark_run_failed',
          targetId: or.runId,
          taskId: or.taskId,
          type: 'running_run_stuck',
          severity: 'error',
          previousState: 'running',
          nextState: 'failed',
          previousStatus: 'running',
          newStatus: 'failed',
          recommendedAction: 'mark_run_failed',
          reason: `Run ${or.runId} for task ${or.taskId} is 'running' but task status is ${or.taskStatus ?? 'none'} — would mark run as failed`,
        }));
      } else {
        const currentRunStatus = this.getRunStatus(or.runId);
        if (currentRunStatus !== 'running') {
          actions.push(remediationAction({
            action: 'already_repaired',
            targetId: or.runId,
            taskId: or.taskId,
            type: 'running_run_stuck',
            severity: 'warning',
            previousState: currentRunStatus,
            nextState: currentRunStatus,
            previousStatus: currentRunStatus,
            newStatus: currentRunStatus,
            recommendedAction: 'already_repaired',
            reason: `Run already in ${currentRunStatus} — no repair needed`,
          }));
          skippedCount++;
          continue;
        }

        try {
          this.markOrphanedRunFailed(or.runId, or.taskId);
          repairedCount++;

          actions.push(remediationAction({
            action: 'mark_run_failed',
            targetId: or.runId,
            taskId: or.taskId,
            type: 'running_run_stuck',
            severity: 'error',
            previousState: 'running',
            nextState: 'failed',
            previousStatus: 'running',
            newStatus: 'failed',
            recommendedAction: 'mark_run_failed',
            reason: `Run ${or.runId} for task ${or.taskId} was 'running' with task status ${or.taskStatus ?? 'none'} — marked as failed (recovery repair)`,
          }));
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          actions.push(remediationAction({
            action: 'refuse_repair',
            targetId: or.runId,
            taskId: or.taskId,
            type: 'running_run_stuck',
            severity: 'error',
            previousState: 'running',
            nextState: 'running',
            previousStatus: 'running',
            newStatus: 'running',
            recommendedAction: 'manual_intervention',
            reason: `Cannot safely mark stuck run as failed: ${msg}. nextAction: Inspect current acquisition and preserved run evidence.`,
          }));
          warnings.push(`Cannot safely mark stuck run ${or.runId} as failed: ${msg}`);
          skippedCount++;
        }
      }
    }

    // ── 4. Quarantine malformed run rows ────────────────────────────────
    // Schema-invalid historical run rows block runner recovery (resolveStoreRunId
    // and the mark* completion methods tolerate them at runtime, but they stay
    // in the DB forever without this pass). Quarantine is conservative:
    //   - mark execution_status='failed' + error_category='storage_unavailable'
    //   - NEVER delete the row (preserves audit history)
    //   - NEVER mark as succeeded (would forge a successful run)
    //   - idempotent: rows already 'failed' are skipped
    for (const mr of malformedRuns) {
      if (mr.currentStatus === 'running') {
        // Running rows are owned by the acquisition lifecycle above, never
        // by generic schema quarantine. Preserve unverified history and live runs.
        actions.push(remediationAction({
          action: 'refuse_repair',
          targetId: mr.runId,
          taskId: mr.taskId,
          type: 'malformed_run_row',
          severity: 'warning',
          previousState: 'running',
          nextState: 'running',
          previousStatus: 'running',
          newStatus: 'running',
          recommendedAction: 'manual_intervention',
          reason: `Run ${mr.runId} was running at inspection; its ownership must be resolved before schema quarantine.`,
        }));
        skippedCount++;
        continue;
      }
      if (mr.currentStatus === 'failed') {
        actions.push(remediationAction({
          action: 'already_repaired',
          targetId: mr.runId,
          taskId: mr.taskId,
          type: 'malformed_run_row',
          severity: 'warning',
          previousState: 'failed',
          nextState: 'failed',
          previousStatus: 'failed',
          newStatus: 'failed',
          recommendedAction: 'already_repaired',
          reason: `Malformed run ${mr.runId} already quarantined (failed). Validation error: ${mr.error}`,
        }));
        skippedCount++;
        continue;
      }

      if (params.dryRun) {
        actions.push(remediationAction({
          action: 'quarantine_malformed_run',
          targetId: mr.runId,
          taskId: mr.taskId,
          type: 'malformed_run_row',
          severity: 'warning',
          previousState: mr.currentStatus ?? 'unknown',
          nextState: 'failed',
          previousStatus: mr.currentStatus ?? 'unknown',
          newStatus: 'failed',
          recommendedAction: 'quarantine_malformed_run',
          reason: `Run ${mr.runId} (task ${mr.taskId}) failed schema validation — would quarantine as failed + storage_unavailable. Error: ${mr.error}`,
        }));
      } else {
        try {
          this.quarantineMalformedRun(mr.runId, mr.error);
          repairedCount++;

          actions.push(remediationAction({
            action: 'quarantine_malformed_run',
            targetId: mr.runId,
            taskId: mr.taskId,
            type: 'malformed_run_row',
            severity: 'warning',
            previousState: mr.currentStatus ?? 'unknown',
            nextState: 'failed',
            previousStatus: mr.currentStatus ?? 'unknown',
            newStatus: 'failed',
            recommendedAction: 'quarantine_malformed_run',
            reason: `Run ${mr.runId} (task ${mr.taskId}) failed schema validation — quarantined as failed + storage_unavailable. Error: ${mr.error}`,
          }));
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          actions.push(remediationAction({
            action: 'refuse_repair',
            targetId: mr.runId,
            taskId: mr.taskId,
            type: 'malformed_run_row',
            severity: 'error',
            previousState: mr.currentStatus ?? 'unknown',
            nextState: mr.currentStatus ?? 'unknown',
            previousStatus: mr.currentStatus ?? 'unknown',
            newStatus: mr.currentStatus ?? 'unknown',
            recommendedAction: 'manual_intervention',
            reason: `Cannot safely quarantine malformed run ${mr.runId}: ${msg}. nextAction: Manually delete or update the run row in state.db`,
          }));
          warnings.push(`Cannot safely quarantine malformed run ${mr.runId}: ${msg}`);
          skippedCount++;
        }
      }
    }

    // ── 5. Supplement succeeded runs for task_succeeded_no_succeeded_run ──
    const succeededTasksNoRun = this.detectSucceededTasksWithoutSucceededRun();
    for (const st of succeededTasksNoRun) {
      if (params.dryRun) {
        actions.push(remediationAction({
          action: 'supplement_succeeded_run',
          targetId: st.taskId,
          taskId: st.taskId,
          type: 'task_succeeded_no_succeeded_run',
          severity: 'error',
          previousState: 'missing',
          nextState: 'succeeded',
          previousStatus: 'missing',
          newStatus: 'succeeded',
          recommendedAction: 'supplement_succeeded_run',
          reason: `Task ${st.taskId} is succeeded but has no succeeded run — would supplement a canonical succeeded run`,
        }));
      } else {
        try {
          this.supplementSucceededRun(st.taskId, st.resultRef);
          repairedCount++;
          actions.push(remediationAction({
            action: 'supplement_succeeded_run',
            targetId: st.taskId,
            taskId: st.taskId,
            type: 'task_succeeded_no_succeeded_run',
            severity: 'error',
            previousState: 'missing',
            nextState: 'succeeded',
            previousStatus: 'missing',
            newStatus: 'succeeded',
            recommendedAction: 'supplement_succeeded_run',
            reason: `Task ${st.taskId} is succeeded but had no succeeded run — supplemented a canonical succeeded run`,
          }));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          actions.push(remediationAction({
            action: 'refuse_repair',
            targetId: st.taskId,
            taskId: st.taskId,
            type: 'task_succeeded_no_succeeded_run',
            severity: 'error',
            previousState: 'missing',
            nextState: 'missing',
            previousStatus: 'missing',
            newStatus: 'missing',
            recommendedAction: 'manual_intervention',
            reason: `Cannot safely supplement run for ${st.taskId}: ${msg}. nextAction: Manually create a run row in state.db`,
          }));
          skippedCount++;
        }
      }
    }

    if (!params.dryRun) {
      // Perform a post-repair verification check
      const postBrokenDreamers = this.detectBrokenDreamers();
      const postStuckLeases = this.detectStuckLeases();
      const postOrphanedRuns = this.detectOrphanedRuns();
      const postMalformedRuns = this.detectMalformedRuns();
      const postSucceededTasksNoRun = this.detectSucceededTasksWithoutSucceededRun();

      const totalUnresolved = postBrokenDreamers.length + postStuckLeases.length + postOrphanedRuns.length + postMalformedRuns.length + postSucceededTasksNoRun.length;
      if (totalUnresolved > 0) {
        console.warn(`[Integrity Check Post-Repair] ${totalUnresolved} unresolved issue(s) remaining.`);
      }
    }

    return createRemediationResult({
      mode: params.dryRun ? 'dry_run' : 'confirm',
      repairedCount,
      skippedCount,
      actions,
      warnings,
      generatedAt,
      includeLegacyDryRun: true,
    });
  }

  // ── Detection helpers ─────────────────────────────────────────────────

  // PRI-1209: the read-only opens below deliberately stay on raw better-sqlite3:
  // detectBrokenDreamers, detectStuckLeases, detectOrphanedRuns,
  // detectMalformedRuns, getTaskStatus, getRunStatus, findExistingSuccessor,
  // detectSucceededTasksWithoutSucceededRun and the read segment of
  // supplementSucceededRun. Reason: all of them already pass readonly:true and
  // never create, migrate or write. Routing them through SqliteConnection would
  // add connection setup plus schema/DDL side effects to a zero-write path with
  // no safety gain.
  private detectBrokenDreamers(): BrokenDreamer[] {
    const db = openCoreSqliteDatabase(this.dbPath, { readonly: true });
    try {
      const dreamerTasks = db.prepare(
        "SELECT task_id, diagnostic_json FROM tasks WHERE task_kind = 'dreamer' AND status = 'succeeded'",
      ).all() as { task_id: string; diagnostic_json: string | null }[];

      const piArtifacts = db.prepare(
        "SELECT source_task_id, artifact_kind FROM pi_artifacts WHERE artifact_kind = 'principle'",
      ).all() as { source_task_id: string; artifact_kind: string }[];

      const philosopherTasks = db.prepare(
        "SELECT task_id, diagnostic_json FROM tasks WHERE task_kind = 'philosopher'",
      ).all() as { task_id: string; diagnostic_json: string | null }[];

      const artifactTaskIds = new Set(piArtifacts.map(a => a.source_task_id));

      const philosopherParentIds = new Set<string>();
      for (const pt of philosopherTasks) {
        const meta = extractPIMetadata(pt.diagnostic_json);
        if (meta.status === 'parsed') {
          if (meta.dependencyTaskIds) {
            for (const depId of meta.dependencyTaskIds) {
              philosopherParentIds.add(depId);
            }
          }
          if (meta.parentTaskId) {
            philosopherParentIds.add(meta.parentTaskId);
          }
        } else if (meta.status === 'malformed') {
          for (const id of meta.bestEffortParentIds) {
            philosopherParentIds.add(id);
          }
        }
      }

      const results: BrokenDreamer[] = [];

      for (const dt of dreamerTasks) {
        const hasArtifact = artifactTaskIds.has(dt.task_id);
        const missingArtifact = !hasArtifact;
        const missingSuccessor = !philosopherParentIds.has(dt.task_id);

        if (missingArtifact || missingSuccessor) {
          results.push({
            taskId: dt.task_id,
            missingArtifact,
            missingSuccessor,
            hasArtifact,
          });
        }
      }

      return results;
    } finally {
      db.close();
    }
  }

  /**
   * Detect tasks that are still 'leased' with an expired lease.
   * These are tasks where the lease owner crashed or the runner failed
   * before releasing/renewing the lease.
   */
  private detectStuckLeases(): StuckLease[] {
    const db = openCoreSqliteDatabase(this.dbPath, { readonly: true });
    try {
      const leasedTasks = db.prepare(
        "SELECT task_id, lease_owner, lease_expires_at, lease_generation FROM tasks WHERE status = 'leased'",
      ).all() as { task_id: string; lease_owner: string | null; lease_expires_at: string | null; lease_generation: number }[];

      const now = Date.now();
      const results: StuckLease[] = [];

      for (const t of leasedTasks) {
        if (!t.lease_expires_at) {
          results.push({
            taskId: t.task_id,
            leaseOwner: t.lease_owner,
            leaseGeneration: t.lease_generation,
            leaseExpiresAt: null,
            isSafe: false,
            reason: `Task ${t.task_id} is leased but lease_expires_at is missing/null`,
          });
          continue;
        }
        const expiresAt = new Date(t.lease_expires_at).getTime();
        if (Number.isNaN(expiresAt)) {
          results.push({
            taskId: t.task_id,
            leaseOwner: t.lease_owner,
            leaseGeneration: t.lease_generation,
            leaseExpiresAt: t.lease_expires_at,
            isSafe: false,
            reason: `Task ${t.task_id} is leased but lease_expires_at '${t.lease_expires_at}' is unparseable`,
          });
          continue;
        }
        if (expiresAt < now) {
          results.push({
            taskId: t.task_id,
            leaseOwner: t.lease_owner,
            leaseGeneration: t.lease_generation,
            leaseExpiresAt: t.lease_expires_at,
            isSafe: true,
          });
        }
      }

      return results;
    } finally {
      db.close();
    }
  }

  /** Report orphaned or unverified running rows without guessing ownership. */
  private detectOrphanedRuns(): RunningRunOwnership[] {
    const db = openCoreSqliteDatabase(this.dbPath, { readonly: true });
    try {
      return readRunningRunOwnership(db).filter(run => run.ownership === 'orphaned' || run.ownership === 'unverified');
    } finally {
      db.close();
    }
  }

  /**
   * Detect run rows that fail TypeBox schema validation against
   * RunRecordSchema — the exact failure mode that throws MalformedRunError
   * from SqliteRunStore and historically blocked runner recovery.
   *
   * Detection reuses SqliteRunStore.rowToRecord() (the SAME validation used
   * by production reads — EP-01: no duplicated schema logic that can drift).
   * rowToRecord throws PDRuntimeError{storage_unavailable} for invalid rows;
   * we capture the validation message.
   */
  private detectMalformedRuns(): MalformedRun[] {
    const db = openCoreSqliteDatabase(this.dbPath, { readonly: true });
    try {
      const rows = db.prepare('SELECT * FROM runs').all() as Record<string, unknown>[];
      const results: MalformedRun[] = [];
      for (const row of rows) {
        let isMalformed = false;
        let errMsg = '';
        try {
          SqliteRunStore.rowToRecord(row);
          // If it is schema-valid but has been quarantined by integrity-repair
          const reason = typeof row.reason === 'string' ? row.reason : '';
          if (row.execution_status === 'failed' && row.error_category === 'storage_unavailable' && reason.includes('quarantined')) {
            isMalformed = true;
            errMsg = reason;
          }
        } catch (err) {
          isMalformed = true;
          errMsg = err instanceof Error ? err.message : String(err);
        }

        if (isMalformed) {
          const runId = typeof row.run_id === 'string' ? row.run_id : String(row.run_id ?? 'unknown');
          const taskId = typeof row.task_id === 'string' ? row.task_id : String(row.task_id ?? 'unknown');
          const executionStatus = typeof row.execution_status === 'string' ? row.execution_status : null;
          results.push({
            runId,
            taskId,
            error: errMsg,
            currentStatus: executionStatus,
          });
        }
      }
      return results;
    } finally {
      db.close();
    }
  }

  // ── State readers ─────────────────────────────────────────────────────

  // Get current task status from DB
  private getTaskStatus(taskId: string): string {
    const db = openCoreSqliteDatabase(this.dbPath, { readonly: true });
    try {
      const row = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId) as { status: string } | undefined;
      return row?.status ?? 'unknown';
    } finally {
      db.close();
    }
  }

  // Get current run execution status from DB
  private getRunStatus(runId: string): string {
    const db = openCoreSqliteDatabase(this.dbPath, { readonly: true });
    try {
      const row = db.prepare('SELECT execution_status FROM runs WHERE run_id = ?').get(runId) as { execution_status: string } | undefined;
      return row?.execution_status ?? 'unknown';
    } finally {
      db.close();
    }
  }

  // ── Mutators ──────────────────────────────────────────────────────────

  private requeueTask(taskId: string): void {
    const connection = this.openWriteConnection();
    const db = connection.getDb();
    try {
      const tx = db.transaction(() => {
        // SPEC-002 §4.3 (I1): legitimate only from `succeeded` (corrupted
        // dreamer missing its artifact) under the integrity_remediation
        // authority — the legality predicate rides the UPDATE. Detection
        // already filters non-succeeded tasks; a violation means the row
        // moved underneath the scan and the throw degrades to
        // `refuse_repair` (manual_intervention) upstream. Fresh-epoch
        // accounting targets `pending` — retry_wait would assert a
        // transient-failure backoff that never happened.
        const legality = legalTransitionSql('pending', 'integrity_remediation');
        const { changes } = db.prepare(`
          UPDATE tasks
          SET status = 'pending', attempt_count = 0, lease_owner = NULL, lease_expires_at = NULL, result_ref = NULL, updated_at = datetime('now')
          WHERE task_id = ?
          ${legality.sql}
        `).run(taskId, ...legality.params);
        if (changes === 0) {
          const current = db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(taskId) as { status: PDTaskStatus } | undefined;
          if (current !== undefined) {
            assertStatusTransitionLegal(current.status, 'pending', { authority: 'integrity_remediation', context: `requeueTask(${taskId})` });
          }
          throw new PDRuntimeError('storage_unavailable', `Task not found: ${taskId}`);
        }
      });
      tx.immediate();
    } finally {
      connection.close();
    }
  }

  /** Reset only the expired acquisition observed by this repair scan, then
   * use the same exact binding as the normal recovery sweep to close its run. */
  private forceExpireAndMarkRunFailed(lease: StuckLease): boolean {
    const connection = this.openWriteConnection();
    const db = connection.getDb();
    try {
      return db.transaction(() => {
        const now = new Date().toISOString();
        const expiresAt = lease.leaseExpiresAt === null ? NaN : Date.parse(lease.leaseExpiresAt);
        if (!Number.isFinite(expiresAt) || expiresAt >= Date.parse(now)) {
          throw new PDRuntimeError('lease_conflict', `Lease for task ${lease.taskId} is not expired; rerun integrity inspection`);
        }
        const changed = db.prepare(`
          UPDATE tasks
          SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
              lease_generation = lease_generation + 1, updated_at = ?
          WHERE task_id = ? AND status = 'leased'
            AND lease_owner IS ? AND lease_expires_at IS ?
            AND lease_generation = ?
        `).run(now, lease.taskId, lease.leaseOwner, lease.leaseExpiresAt, lease.leaseGeneration).changes;
        if (changed !== 1) {
          throw new PDRuntimeError('lease_conflict', `Lease for task ${lease.taskId} changed or is no longer expired; rerun integrity inspection`);
        }
        return closeExpiredLeaseRun(db, {
          taskId: lease.taskId, leaseGeneration: lease.leaseGeneration,
          owner: lease.leaseOwner, endedAt: now, errorCategory: 'lease_expired',
        });
      }).immediate();
    } finally {
      connection.close();
    }
  }

  /** Recheck the exact historical row in the write transaction; a new lease
   * or loss of binding after the read scan is not repairable by inference. */
  private markOrphanedRunFailed(runId: string, taskId: string): void {
    const connection = this.openWriteConnection();
    const db = connection.getDb();
    try {
      db.transaction(() => {
        const [current] = readRunningRunOwnership(db, runId);
        if (current?.taskId !== taskId || current.ownership !== 'orphaned') {
          throw new PDRuntimeError('lease_conflict', `Run ${runId} is not a verified orphan; rerun integrity inspection`);
        }
        this.safeUpdateRunRow(runId, {
          executionStatus: 'failed',
          reason: 'Orphaned run — recovered by integrity-repair (task not leased)',
          errorCategory: 'execution_failed',
        }, db);
      }).immediate();
    } finally {
      connection.close();
    }
  }

  /**
   * Quarantine a schema-malformed run row: mark it failed + storage_unavailable.
   *
   * Conservative by design:
   *   - NEVER deletes the row (audit history preserved)
   *   - NEVER marks as succeeded (would forge a successful run)
   *   - The reason records the validation error so operators can trace root cause
   */
  private quarantineMalformedRun(runId: string, validationError: string): void {
    const connection = this.openWriteConnection();
    const db = connection.getDb();
    try {
      db.transaction(() => {
        if (readRunningRunOwnership(db, runId).length > 0) {
          throw new PDRuntimeError('lease_conflict', `Run ${runId} is running; inspect acquisition before schema quarantine`);
        }
        this.safeUpdateRunRow(runId, {
          executionStatus: 'failed',
          reason: `Malformed run row quarantined by integrity-repair. Validation error: ${validationError}`,
          errorCategory: 'storage_unavailable',
        }, db);
      }).immediate();
    } finally {
      connection.close();
    }
  }

  // ── Successor helpers (unchanged) ──────────────────────────────────────

  private findExistingSuccessor(dreamerTaskId: string): string | null {
    const db = openCoreSqliteDatabase(this.dbPath, { readonly: true });
    try {
      const philosopherTasks = db.prepare(
        "SELECT task_id, diagnostic_json FROM tasks WHERE task_kind = 'philosopher'",
      ).all() as { task_id: string; diagnostic_json: string | null }[];

      for (const pt of philosopherTasks) {
        const meta = extractPIMetadata(pt.diagnostic_json);
        if (meta.status === 'parsed') {
          if (meta.dependencyTaskIds?.includes(dreamerTaskId) || meta.parentTaskId === dreamerTaskId) {
            return pt.task_id;
          }
        } else if (meta.status === 'malformed') {
          if (meta.bestEffortParentIds.includes(dreamerTaskId)) {
            return pt.task_id;
          }
        }
      }

      const successorTaskId = `philosopher-${dreamerTaskId}-prompt`;
      const existing = db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(successorTaskId) as { task_id: string } | undefined;
      if (existing) {
        return existing.task_id;
      }

      return null;
    } finally {
      db.close();
    }
  }

  private createPhilosopherSuccessor(dreamerTaskId: string): string {
    const connection = this.openWriteConnection();
    const db = connection.getDb();
    try {
      const successorTaskId = `philosopher-${dreamerTaskId}-prompt`;

      const artifactRow = db.prepare(
        "SELECT artifact_id FROM pi_artifacts WHERE source_task_id = ? AND artifact_kind = 'principle' LIMIT 1",
      ).get(dreamerTaskId) as { artifact_id: string } | undefined;

      const metadata = {
        dependencyTaskIds: [dreamerTaskId],
        channel: 'prompt',
        timeoutMs: 300_000,
        inputArtifactRefs: artifactRow ? [{ artifactId: artifactRow.artifact_id, kind: 'principle' }] : [],
        outputArtifactRefs: [],
        parentTaskId: dreamerTaskId,
      };

      db.prepare(
        `INSERT OR IGNORE INTO tasks (task_id, task_kind, status, attempt_count, max_attempts, input_ref, diagnostic_json, created_at, updated_at)
         VALUES (?, 'philosopher', 'pending', 0, 3, ?, ?, datetime('now'), datetime('now'))`,
      ).run(successorTaskId, artifactRow?.artifact_id ?? null, JSON.stringify(metadata));

      return successorTaskId;
    } finally {
      connection.close();
    }
  }

  /**
   * Helper to check if input_payload and output_payload exist in the database.
   */
  private static checkRunsSchema(db: Database.Database): { hasInputPayload: boolean; hasOutputPayload: boolean } {
    try {
      const columns = db.pragma("table_info(runs)") as { name: string }[];
      return {
        hasInputPayload: columns.some(c => c.name === 'input_payload'),
        hasOutputPayload: columns.some(c => c.name === 'output_payload'),
      };
    } catch {
      return { hasInputPayload: false, hasOutputPayload: false };
    }
  }

  /**
   * Helper to update a run row under a database transaction with pre-write
   * and post-write schema validation checks. Rollback is triggered on error.
   */
  private safeUpdateRunRow(
    runId: string,
    patch: {
      executionStatus: RunExecutionStatus;
      reason: string;
      errorCategory?: PDErrorCategory;
    },
    existingDb?: Database.Database
  ): void {
    // A nested caller passes its own handle so the whole repair stays inside
    // ONE transaction; only a top-level call opens (and later closes) a connection.
    let connection: SqliteConnection | null = null;
    let db: Database.Database;
    if (existingDb) {
      db = existingDb;
    } else {
      connection = this.openWriteConnection();
      db = connection.getDb();
    }
    try {
      const tx = db.transaction(() => {
        // 1. Read existing row
        const rawRow = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) as Record<string, unknown> | undefined;
        if (!rawRow) {
          throw new Error(`Run not found: ${runId}`);
        }

        // Validate required fields from the raw DB row before patching
        if (typeof rawRow.task_id !== 'string' || rawRow.task_id.length === 0) {
          throw new Error(`Run row is missing required task_id`);
        }
        if (typeof rawRow.runtime_kind !== 'string' || !Value.Check(RuntimeKindSchema, rawRow.runtime_kind)) {
          throw new Error(`Run row has invalid runtime_kind: '${rawRow.runtime_kind}'`);
        }
        if (typeof rawRow.started_at !== 'string' || rawRow.started_at.length === 0) {
          throw new Error(`Run row is missing required started_at`);
        }
        if (typeof rawRow.created_at !== 'string' || rawRow.created_at.length === 0) {
          throw new Error(`Run row is missing required created_at`);
        }
        if (typeof rawRow.attempt_number !== 'number' || !Number.isInteger(rawRow.attempt_number) || rawRow.attempt_number < 0) {
          throw new Error(`Run row has invalid attempt_number: '${rawRow.attempt_number}'`);
        }

        const now = new Date().toISOString();
        const schema = InternalizationIntegrityRemediation.checkRunsSchema(db);

        // 2. Build candidate patched record
        const candidateRecord: RunRecord = {
          runId: typeof rawRow.run_id === 'string' && rawRow.run_id.length > 0 ? rawRow.run_id : runId,
          taskId: rawRow.task_id,
          runtimeKind: rawRow.runtime_kind,
          executionStatus: patch.executionStatus,
          startedAt: rawRow.started_at,
          attemptNumber: rawRow.attempt_number,
          createdAt: rawRow.created_at,
          updatedAt: now,
          endedAt: now,
          reason: patch.reason,
          errorCategory: patch.errorCategory,
          outputRef: typeof rawRow.output_ref === 'string' ? rawRow.output_ref : undefined,
          inputPayload: schema.hasInputPayload && typeof rawRow.input_payload === 'string' ? rawRow.input_payload : undefined,
          outputPayload: schema.hasOutputPayload && typeof rawRow.output_payload === 'string' ? rawRow.output_payload : undefined,
        };

        // 写前校验
        if (!Value.Check(RunRecordSchema, candidateRecord)) {
          const errors = [...Value.Errors(RunRecordSchema, candidateRecord)];
          const details = errors.map(e => `${e.path}: ${e.message}`).join(', ');
          throw new Error(`Run ${runId} failed pre-write schema check: ${details}`);
        }

        // 3. Update DB dynamically based on available columns
        const sets = [
          'task_id = ?',
          'runtime_kind = ?',
          'execution_status = ?',
          'started_at = ?',
          'attempt_number = ?',
          'created_at = ?',
          'updated_at = ?',
          'ended_at = ?',
          'reason = ?',
          'error_category = ?',
          'output_ref = ?',
        ];
        const params: unknown[] = [
          candidateRecord.taskId,
          candidateRecord.runtimeKind,
          candidateRecord.executionStatus,
          candidateRecord.startedAt,
          candidateRecord.attemptNumber,
          candidateRecord.createdAt,
          candidateRecord.updatedAt,
          candidateRecord.endedAt,
          candidateRecord.reason,
          candidateRecord.errorCategory ?? null,
          candidateRecord.outputRef ?? null,
        ];

        if (schema.hasInputPayload) {
          sets.push('input_payload = ?');
          params.push(candidateRecord.inputPayload ?? null);
        }
        if (schema.hasOutputPayload) {
          sets.push('output_payload = ?');
          params.push(candidateRecord.outputPayload ?? null);
        }

        params.push(candidateRecord.runId);

        db.prepare(`
          UPDATE runs
          SET ${sets.join(', ')}
          WHERE run_id = ?
        `).run(...params);

        // 写后复校
        const updatedRow = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) as Record<string, unknown>;
        SqliteRunStore.rowToRecord(updatedRow);
      });

      tx();
    } finally {
      if (connection) {
        connection.close();
      }
    }
  }

  /**
   * Helper to insert a run row under a database transaction with pre-write
   * and post-write schema validation checks. Rollback is triggered on error.
   */
  private safeInsertRunRow(record: RunRecord): void {
    const connection = this.openWriteConnection();
    const db = connection.getDb();
    try {
      const tx = db.transaction(() => {
        // 写前校验
        if (!Value.Check(RunRecordSchema, record)) {
          const errors = [...Value.Errors(RunRecordSchema, record)];
          const details = errors.map(e => `${e.path}: ${e.message}`).join(', ');
          throw new Error(`Run ${(record as RunRecord).runId} failed pre-write schema check: ${details}`);
        }

        const schema = InternalizationIntegrityRemediation.checkRunsSchema(db);

        const columns = [
          'run_id',
          'task_id',
          'runtime_kind',
          'execution_status',
          'started_at',
          'ended_at',
          'reason',
          'output_ref',
          'attempt_number',
          'created_at',
          'updated_at',
          'error_category'
        ];
        const placeholders = ['?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?'];
        const params: unknown[] = [
          record.runId,
          record.taskId,
          record.runtimeKind,
          record.executionStatus,
          record.startedAt,
          record.endedAt ?? null,
          record.reason ?? null,
          record.outputRef ?? null,
          record.attemptNumber,
          record.createdAt,
          record.updatedAt,
          record.errorCategory ?? null,
        ];

        if (schema.hasInputPayload) {
          columns.push('input_payload');
          placeholders.push('?');
          params.push(record.inputPayload ?? null);
        }
        if (schema.hasOutputPayload) {
          columns.push('output_payload');
          placeholders.push('?');
          params.push(record.outputPayload ?? null);
        }

        db.prepare(`
          INSERT INTO runs (${columns.join(', ')})
          VALUES (${placeholders.join(', ')})
        `).run(...params);

        // 写后复校
        const insertedRow = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(record.runId) as Record<string, unknown>;
        SqliteRunStore.rowToRecord(insertedRow);
      });

      tx();
    } finally {
      connection.close();
    }
  }

  /**
   * Detect tasks that succeeded but have no succeeded run record.
   */
  private detectSucceededTasksWithoutSucceededRun(): { taskId: string; resultRef: string | null }[] {
    const db = openCoreSqliteDatabase(this.dbPath, { readonly: true });
    try {
      const succeededTasks = db.prepare(
        "SELECT task_id, result_ref FROM tasks WHERE status = 'succeeded'",
      ).all() as { task_id: string; result_ref: string | null }[];

      const results: { taskId: string; resultRef: string | null }[] = [];

      for (const t of succeededTasks) {
        const runs = db.prepare(
          "SELECT * FROM runs WHERE task_id = ? AND execution_status = 'succeeded'",
        ).all(t.task_id) as Record<string, unknown>[];

        let hasValidSucceededRun = false;
        for (const run of runs) {
          try {
            SqliteRunStore.rowToRecord(run);
            hasValidSucceededRun = true;
            break;
          } catch {
            // Malformed run row — ignore it as a valid succeeded run
          }
        }

        if (!hasValidSucceededRun) {
          results.push({
            taskId: t.task_id,
            resultRef: t.result_ref,
          });
        }
      }

      return results;
    } finally {
      db.close();
    }
  }

  /**
   * Supplements a canonical succeeded run for a succeeded task.
   * Resolves runtime kind from task's existing runs or defaults to 'openclaw'.
   */
  private supplementSucceededRun(taskId: string, resultRef: string | null): void {
    const db = openCoreSqliteDatabase(this.dbPath, { readonly: true });
    let runtimeKind: RunRecord['runtimeKind'] = 'openclaw';
    let attemptNumber = 1;
    let startedAt = new Date().toISOString();
    let createdAt = startedAt;

    try {
      // Resolve runtimeKind from any existing run of this task
      const existingRun = db.prepare(
        'SELECT runtime_kind, attempt_number, started_at, created_at FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1',
      ).get(taskId) as { runtime_kind: string; attempt_number: number; started_at: string; created_at: string } | undefined;

      if (existingRun) {
        if (Value.Check(RuntimeKindSchema, existingRun.runtime_kind)) {
          runtimeKind = existingRun.runtime_kind;
        }
        attemptNumber = existingRun.attempt_number;
        startedAt = existingRun.started_at;
        createdAt = existingRun.created_at;
      } else {
        // Query task attributes
        const taskRow = db.prepare('SELECT attempt_count, created_at, updated_at FROM tasks WHERE task_id = ?').get(taskId) as { attempt_count: number; created_at: string; updated_at: string } | undefined;
        if (taskRow) {
          attemptNumber = Math.max(1, taskRow.attempt_count);
          startedAt = taskRow.created_at;
          createdAt = taskRow.created_at;
        }
      }
    } finally {
      db.close();
    }

    const now = new Date().toISOString();
    const runRecord: RunRecord = {
      runId: crypto.randomUUID(),
      taskId,
      runtimeKind,
      executionStatus: 'succeeded',
      startedAt,
      endedAt: now,
      attemptNumber,
      createdAt,
      updatedAt: now,
      reason: 'Supplemented succeeded run for succeeded task by integrity-repair',
      outputRef: resultRef ?? undefined,
    };

    this.safeInsertRunRow(runRecord);
  }
}