import path from 'node:path';
import { createHash } from 'node:crypto';
import {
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

function computeCandidateEvidenceFingerprint(input: {
  readonly sourceTaskDiagnosticJson: string | null;
  readonly sourceTaskStatus: string | null;
  readonly resolvedPrincipleId: string | null;
  readonly resolvedPrincipleEligible: boolean;
}): string {
  let evidencePayload: unknown = null;
  if (typeof input.sourceTaskDiagnosticJson === 'string' && input.sourceTaskDiagnosticJson.length > 0) {
    try {
      const parsed: unknown = JSON.parse(input.sourceTaskDiagnosticJson);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        evidencePayload = {
          evidence: Reflect.get(parsed, 'evidence') ?? null,
          correctionEvidence: Reflect.get(parsed, 'correctionEvidence') ?? null,
          decisionBoundaryAt: Reflect.get(parsed, 'decisionBoundaryAt') ?? null,
        };
      }
    } catch {
      evidencePayload = 'unreadable';
    }
  }
  return createHash('sha256')
    .update(JSON.stringify({
      sourceTaskStatus: input.sourceTaskStatus,
      evidencePayload,
      resolvedPrincipleId: input.resolvedPrincipleId,
      resolvedPrincipleEligible: input.resolvedPrincipleEligible,
    }))
    .digest('hex');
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
           COALESCE(parent_t.status, t.status) AS source_task_status,
           COALESCE(parent_t.diagnostic_json, t.diagnostic_json) AS source_task_diagnostic_json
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

  for (const row of rows) {
    let doc: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(row.admission_json);
      if (!isPlainRecord(parsed)) continue;
      doc = parsed;
    } catch {
      continue;
    }

    // Never bypass or override an existing Owner decision.
    const existingOwnerDecisions = doc.ownerDecisions;
    if (Array.isArray(existingOwnerDecisions) && existingOwnerDecisions.length > 0) {
      continue;
    }

    const { processing } = doc;
    if (!isPlainRecord(processing)) continue;
    const blockedReason = typeof processing.blockedReason === 'string' ? processing.blockedReason : '';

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

    // Case 2: First time observing this waiting candidate -> stamp baseline fingerprint without triggering LLM.
    if (lastObservedFp === undefined) {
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
  }

  if (rows.length < WAITING_FOR_EVIDENCE_BATCH) {
    if (cursor !== null) cursors.clear(WAITING_FOR_EVIDENCE_CURSOR_SCOPE);
  } else {
    const last = rows.at(-1);
    if (last !== undefined) {
      cursors.set(WAITING_FOR_EVIDENCE_CURSOR_SCOPE, { lastUpdatedAt: '', lastTaskId: last.candidate_id });
    }
  }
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
      reconcileWaitingForEvidenceCandidates(workspaceDir, handle);
    } catch {
      // Non-fatal: waiting_for_evidence reconcile retries next cycle.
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
