import path from 'node:path';
import {
  computeCandidateEvidenceFingerprint,
  diagnosisSourceDigests,
  fingerprintAdmissionMaterial,
  createPainSignalBridge,
  createRuntimeStateHandle,
  PrincipleTreeLedgerAdapter,
  SqliteReconciliationCursorStore,
  type EffectivePdConfig,
  type SourceMaterialAuthorizationPort,
} from '@principles/core/runtime';
import { isAutomaticPainSubmissionAuthorized } from './auto-pain-authorization.js';
import { resolveWorkspacePipelineHostDeps } from './workspace-pipeline-host-deps.js';

const DEFAULT_POST_PROCESSING_LIMIT = 2;
const BACKLOG_REPORT_LIMIT = 200;
const WAITING_FOR_EVIDENCE_CURSOR_SCOPE = 'waiting-for-evidence-candidates';
const WAITING_FOR_EVIDENCE_BATCH = 8;

export interface WaitingForEvidenceReconcileResult {
  readonly checked: number;
  readonly reopened: number;
  readonly expired: number;
}

/**
 * SPEC-PD-EVIDENCE-RECOVERY-001 FR-02 / FR-06 (Round 2 #2): bounded, zero-LLM
 * evidence-change recovery for `waiting_for_evidence` candidates.
 *
 * - NEVER expires purely based on `created_at` age.
 * - NEVER bypasses or overrides existing `ownerDecisions`.
 * - Computes a durable material fingerprint from the source task's evidence +
 *   principle ledger resolution:
 *     * Unchanged material → zero LLM calls, zero re-evaluations.
 *     * Valid material change → reopens AT MOST ONCE per distinct fingerprint
 *       (recording `reopenedForFingerprint`) via CAS on `admission_json`.
 */
export function reconcileWaitingForEvidenceCandidates(
  workspaceDir: string,
  handle: Awaited<ReturnType<typeof createRuntimeStateHandle>>,
  _nowMs: number = Date.now(),
): WaitingForEvidenceReconcileResult {
  const conn = handle.stateManager.connection;
  const db = conn.getDb();
  const cursors = new SqliteReconciliationCursorStore(conn);
  const cursor = cursors.get(WAITING_FOR_EVIDENCE_CURSOR_SCOPE);
  const rows = db.prepare(`
    SELECT c.candidate_id, c.task_id, c.recommendation_kind, c.admission_json, c.created_at,
           COALESCE(parent_t.task_id, t.task_id) AS diagnosis_id,
           COALESCE(parent_t.input_ref, t.input_ref) AS pain_id,
           CASE WHEN parent_t.task_id IS NOT NULL THEN parent_t.status ELSE t.status END AS source_task_status,
           CASE WHEN parent_t.task_id IS NOT NULL THEN parent_t.diagnostic_json ELSE t.diagnostic_json END AS source_task_diagnostic_json
    FROM principle_candidates c
    LEFT JOIN tasks t ON t.task_id = c.task_id
    LEFT JOIN tasks parent_t
      ON t.task_kind IN ('diag_router', 'diag_distiller', 'diag_rootcause')
      AND parent_t.task_id = t.input_ref
    WHERE c.status = 'pending'
      AND c.candidate_id > ?
      AND c.admission_json IS NOT NULL
      AND json_valid(c.admission_json)
      AND json_extract(c.admission_json, '$.processing.state') = 'waiting_for_evidence'
    ORDER BY c.candidate_id ASC
    LIMIT ?
  `).all(cursor?.lastTaskId ?? '', WAITING_FOR_EVIDENCE_BATCH) as {
    candidate_id: string;
    task_id: string;
    recommendation_kind: string;
    admission_json: string;
    created_at: string;
    diagnosis_id: string | null;
    pain_id: string | null;
    source_task_status: string | null;
    source_task_diagnostic_json: string | null;
  }[];

  if (rows.length === 0) {
    if (cursor !== null) cursors.clear(WAITING_FOR_EVIDENCE_CURSOR_SCOPE);
    return { checked: 0, reopened: 0, expired: 0 };
  }

  const ledger = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });
  const ledgerAvailable = ledger.isAvailable();
  let reopened = 0;

  const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

  const failures: unknown[] = [];
  for (const row of rows) {
    try {
      const doc: unknown = JSON.parse(row.admission_json);
      if (!isPlainRecord(doc)) throw new Error('invalid_admission_document');

      // Never bypass or override an existing Owner decision.
      const existingOwnerDecisions = doc.ownerDecisions;
      if (existingOwnerDecisions !== undefined && (!Array.isArray(existingOwnerDecisions) || existingOwnerDecisions.length > 0)) {
        continue;
      }

      const { processing } = doc;
      if (!isPlainRecord(processing)) continue;
      const blockedReason = typeof processing.blockedReason === 'string' ? processing.blockedReason : '';

      // A frozen diagnosis cannot gain confidence by retrying intake.
      // Reopen its existing family so all stages recompute under the usual gates.
      if (blockedReason.startsWith('needs_evidence:confidence_below_threshold')) {
        if (!row.diagnosis_id || !row.pain_id || row.source_task_status !== 'succeeded') continue;
        const refs = diagnosisSourceDigests(row.source_task_diagnostic_json);
        const previous: unknown = processing.observedSourceDigests;
        if (previous !== undefined && (!Array.isArray(previous) || previous.some(v => typeof v !== 'string'))) {
          throw new Error('invalid_observed_source_digests');
        }
        const seen = new Set<string>(Array.isArray(previous) ? previous : []);
        const changed = previous !== undefined && refs.some(ref => !seen.has(ref));
        if (previous !== undefined && !changed) continue;
        const round = fingerprintAdmissionMaterial([row.pain_id, ...refs]);
        const next = JSON.stringify({ ...doc, processing: {
          ...processing, observedSourceDigests: [...new Set([...seen, ...refs])],
          ...(changed ? { reopenedForFingerprint: round } : {}),
        } });
        const queued = handle.stateManager.reconcileDiagnosisEvidence({
          candidateId: row.candidate_id,
          parentTaskId: row.diagnosis_id,
          painId: row.pain_id,
          sourceJson: row.source_task_diagnostic_json,
          admissionJson: row.admission_json,
          nextJson: next,
          changed,
        });
        if (queued) reopened += 1;
        continue;
      }

      let resolvedPrincipleId: string | null = null;
      let resolvedPrincipleEligible = false;
      if (ledgerAvailable) {
        const resolved = ledger.resolveCandidatePrincipleIdentity(row.candidate_id, row.recommendation_kind);
        if (resolved.status === 'resolved') {
          resolvedPrincipleId = resolved.principleId;
          resolvedPrincipleEligible = ledger.getCanonicalPrincipleEligibility(resolved.principleId).eligible;
        }
      }

      const currentFingerprint = computeCandidateEvidenceFingerprint({
        sourceTaskDiagnosticJson: row.source_task_diagnostic_json,
        sourceTaskStatus: row.source_task_status,
        resolvedPrincipleId,
        resolvedPrincipleEligible,
      });
      const lastObservedFp = typeof processing.lastObservedEvidenceFingerprint === 'string'
        ? processing.lastObservedEvidenceFingerprint
        : undefined;
      const reopenedForFp = typeof processing.reopenedForFingerprint === 'string'
        ? processing.reopenedForFingerprint
        : undefined;

      // Already re-evaluated for this exact fingerprint -> zero work.
      if (reopenedForFp === currentFingerprint) continue;

      // Case 1: Prompt target principle identity resolved & eligible -> reopen once for this fingerprint.
      if (blockedReason === 'prompt_target_principle_missing' && resolvedPrincipleEligible) {
        const nextProcessing: Record<string, unknown> = {
          ...processing,
          state: 'not_started',
          lastObservedEvidenceFingerprint: currentFingerprint,
          reopenedForFingerprint: currentFingerprint,
        };
        delete nextProcessing.blockedReason;
        const nextJson = JSON.stringify({ ...doc, processing: nextProcessing });
        const info = db.prepare(`
          UPDATE principle_candidates
          SET admission_json = ?
          WHERE candidate_id = ? AND status = 'pending' AND admission_json = ?
        `).run(nextJson, row.candidate_id, row.admission_json);
        if (info.changes === 1) reopened += 1;
        continue;
      }

      // Case 2: Stamp the baseline on first observation. A missing principle
      // can only be reopened by the eligibility gate above, regardless of
      // unrelated evidence changes.
      if (lastObservedFp === undefined
        || (blockedReason === 'prompt_target_principle_missing' && lastObservedFp !== currentFingerprint)) {
        const nextProcessing: Record<string, unknown> = {
          ...processing,
          lastObservedEvidenceFingerprint: currentFingerprint,
        };
        const nextJson = JSON.stringify({ ...doc, processing: nextProcessing });
        db.prepare(`
          UPDATE principle_candidates
          SET admission_json = ?
          WHERE candidate_id = ? AND status = 'pending' AND admission_json = ?
        `).run(nextJson, row.candidate_id, row.admission_json);
        continue;
      }

      // Case 3: Material fingerprint unchanged -> zero writes, zero LLM calls.
      if (lastObservedFp === currentFingerprint) continue;

      // Case 4: Real material changed since last observation -> reopen AT MOST ONCE for this fingerprint.
      const nextProcessing: Record<string, unknown> = {
        ...processing,
        state: 'not_started',
        lastObservedEvidenceFingerprint: currentFingerprint,
        reopenedForFingerprint: currentFingerprint,
      };
      delete nextProcessing.blockedReason;
      const nextJson = JSON.stringify({ ...doc, processing: nextProcessing });
      const info = db.prepare(`
        UPDATE principle_candidates
        SET admission_json = ?
        WHERE candidate_id = ? AND status = 'pending' AND admission_json = ?
      `).run(nextJson, row.candidate_id, row.admission_json);
      if (info.changes === 1) reopened += 1;
    } catch (err) {
      // A corrupt row cannot starve the rest of this page or the next one.
      failures.push(err);
    }
  }

  if (rows.length < WAITING_FOR_EVIDENCE_BATCH) {
    if (cursor !== null) cursors.clear(WAITING_FOR_EVIDENCE_CURSOR_SCOPE);
  } else {
    const last = rows.at(-1);
    if (last !== undefined) {
      cursors.set(WAITING_FOR_EVIDENCE_CURSOR_SCOPE, { lastUpdatedAt: '', lastTaskId: last.candidate_id });
    }
  }
  if (failures.length > 0) throw failures[0];
  return { checked: rows.length, reopened, expired: 0 };
}

export interface DiagnosisPostProcessingReport {
  readonly resumedTaskIds: readonly string[];
  readonly processedCount: number;
  readonly remainingCount: number;
  readonly oldestAgeMs: number | null;
  readonly blocked: readonly { candidateId: string; reason: string }[];
}

interface DiagnosisPostProcessingOptions {
  readonly workspaceDir: string;
  readonly effectiveConfig: EffectivePdConfig;
  readonly owner: string;
  readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
  readonly emitEvent: (event: 'ADMISSION_CORRUPT' | 'POST_PROCESSING' | 'CRITICAL_TELEMETRY_PERSIST_FAILED', detail: string) => void;
}

function reportCriticalTelemetryFailure(options: DiagnosisPostProcessingOptions, detail: string): void {
  try {
    options.emitEvent('CRITICAL_TELEMETRY_PERSIST_FAILED', detail);
  } catch {
    // Telemetry persistence warnings must never fail the worker cycle.
  }
}

/**
 * Resume work left after an already-succeeded diagnosis, without re-running
 * that diagnosis. The calling worker owns host/feature/capability admission;
 * the existing bridge owns current Pain authorization, task identity,
 * candidate coordination, and bounded intake retries.
 */
export async function runSucceededDiagnosisPostProcessing(
  options: DiagnosisPostProcessingOptions,
): Promise<DiagnosisPostProcessingReport> {
  const { workspaceDir, owner, effectiveConfig, sourceMaterialAuthorization, emitEvent } = options;
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
  try {
    try {
      const scan = reconcileWaitingForEvidenceCandidates(workspaceDir, handle);
      if (scan.reopened > 0) emitEvent('POST_PROCESSING', JSON.stringify({ phase: 'evidence_recovery', ...scan }));
    } catch (error) {
      const detail = JSON.stringify({
        phase: 'evidence_recovery', reason: 'evidence_reconciliation_failed',
        errorKind: error instanceof Error ? error.name : 'unknown',
        nextAction: 'retry_next_worker_cycle',
      });
      try { emitEvent('POST_PROCESSING', detail); }
      catch { reportCriticalTelemetryFailure(options, detail); }
    }
    const { eligible, corrupt, pausedAutomatic = [] } = await handle.stateManager.listDiagnosisPostProcessingBacklog({
      limit: BACKLOG_REPORT_LIMIT,
      ...(!isAutomaticPainSubmissionAuthorized(workspaceDir)
        ? { pausedAutomaticLimit: DEFAULT_POST_PROCESSING_LIMIT } : {}),
    });
    const backlog = eligible.slice(0, DEFAULT_POST_PROCESSING_LIMIT);
    const [oldestCreatedAt] = [eligible[0]?.createdAt, pausedAutomatic[0]?.createdAt]
      .filter((createdAt) => createdAt !== undefined).sort();
    const blocked = [
      ...corrupt.map(({ candidateId }) => ({
        candidateId,
        reason: 'admission_json_corrupt: repair or re-run the diagnosis (pd candidate show reports the unreadable disposition)',
      })),
      ...pausedAutomatic.map(({ candidateId }) => ({ candidateId, reason: 'auto_pain_unauthorized' })),
    ];
    const resumedTaskIds = new Set<string>();
    if (backlog.length > 0) {
      const stateDir = path.join(workspaceDir, '.state');
      let releaseBridge: (() => Promise<void>) | undefined;
      try {
        const hostDeps = resolveWorkspacePipelineHostDeps({
          workspaceDir,
          effectiveConfig,
          sourceMaterialAuthorization,
          telemetryPersistenceFailureHandler: (detail) => { reportCriticalTelemetryFailure(options, detail); },
        });
        const bridge = await createPainSignalBridge({
          workspaceDir,
          stateDir,
          ledgerAdapter: new PrincipleTreeLedgerAdapter({ stateDir }),
          owner,
          effectiveConfig,
          getEnvVar: (name: string) => process.env[name],
          ...hostDeps,
        }, (release) => { releaseBridge = release; });
        const attemptedParents = new Set<string>();
        for (const item of backlog) {
          if (attemptedParents.has(item.taskId)) continue;
          attemptedParents.add(item.taskId);
          // Continuation already visits all eligible siblings of this diagnosis.
          const resumed = await bridge.resumeSucceededDiagnosisPostProcessing({ taskId: item.taskId });
          if (resumed.status === 'resumed') {
            resumedTaskIds.add(item.taskId);
          } else if (resumed.status === 'blocked') {
            for (const sibling of backlog) {
              if (sibling.taskId === item.taskId) {
                blocked.push({ candidateId: sibling.candidateId, reason: resumed.reason ?? 'blocked' });
              }
            }
          }
          for (const skip of resumed.skipped ?? []) blocked.push(skip);
        }
      } finally {
        await releaseBridge?.();
      }
    }
    const report = {
      resumedTaskIds: [...resumedTaskIds],
      processedCount: backlog.length,
      remainingCount: eligible.length - backlog.length,
      oldestAgeMs: oldestCreatedAt !== undefined ? Math.max(0, Date.now() - Date.parse(oldestCreatedAt)) : null,
      blocked,
    };
    if (corrupt.length > 0) {
      emitEvent('ADMISSION_CORRUPT', JSON.stringify({ candidateIds: corrupt.map((entry) => entry.candidateId) }));
    }
    if (backlog.length > 0 || pausedAutomatic.length > 0) emitEvent('POST_PROCESSING', JSON.stringify(report));
    return report;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
