import path from 'node:path';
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
const WAITING_FOR_EVIDENCE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export interface WaitingForEvidenceReconcileResult {
  readonly checked: number;
  readonly reopened: number;
  readonly expired: number;
}

/**
 * SPEC-PD-EVIDENCE-RECOVERY-001 FR-02 / FR-06 (V05): bounded, zero-LLM
 * wakeup and natural-window expiry for `waiting_for_evidence` candidates.
 * Uses CAS on `admission_json` so concurrent writers never clobber state.
 */
export function reconcileWaitingForEvidenceCandidates(
  workspaceDir: string,
  handle: Awaited<ReturnType<typeof createRuntimeStateHandle>>,
  nowMs: number = Date.now(),
): WaitingForEvidenceReconcileResult {
  const conn = handle.stateManager.connection;
  const db = conn.getDb();
  const cursors = new SqliteReconciliationCursorStore(conn);
  const cursor = cursors.get(WAITING_FOR_EVIDENCE_CURSOR_SCOPE);
  const rows = db.prepare(`
    SELECT candidate_id, recommendation_kind, admission_json, created_at
    FROM principle_candidates
    WHERE status = 'pending'
      AND candidate_id > ?
      AND admission_json IS NOT NULL
      AND json_valid(admission_json)
      AND json_extract(admission_json, '$.processing.state') = 'waiting_for_evidence'
    ORDER BY candidate_id ASC
    LIMIT ?
  `).all(cursor?.lastTaskId ?? '', WAITING_FOR_EVIDENCE_BATCH) as {
    candidate_id: string;
    recommendation_kind: string;
    admission_json: string;
    created_at: string;
  }[];

  if (rows.length === 0) {
    if (cursor !== null) cursors.clear(WAITING_FOR_EVIDENCE_CURSOR_SCOPE);
    return { checked: 0, reopened: 0, expired: 0 };
  }

  const ledger = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });
  const ledgerAvailable = ledger.isAvailable();
  let reopened = 0;
  let expired = 0;

  for (const row of rows) {
    let doc: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(row.admission_json);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      doc = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const processingRaw = doc.processing;
    if (processingRaw === null || typeof processingRaw !== 'object' || Array.isArray(processingRaw)) continue;
    const processing = processingRaw as Record<string, unknown>;
    const blockedReason = typeof processing.blockedReason === 'string' ? processing.blockedReason : '';
    const createdMs = Date.parse(row.created_at);

    // Wakeup when canonical principle identity is now resolved.
    if (blockedReason === 'prompt_target_principle_missing' && ledgerAvailable) {
      const resolved = ledger.resolveCandidatePrincipleIdentity(row.candidate_id, row.recommendation_kind);
      if (resolved.status === 'resolved') {
        const nextProcessing: Record<string, unknown> = { ...processing, state: 'not_started' };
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
    }

    // Natural-window stopWhen expiry (14 days with no new evidence).
    if (Number.isFinite(createdMs) && nowMs - createdMs > WAITING_FOR_EVIDENCE_MAX_AGE_MS) {
      const nextProcessing = {
        ...processing,
        state: 'exhausted',
        blockedReason: 'expired_no_evidence',
      };
      const nextJson = JSON.stringify({ ...doc, processing: nextProcessing });
      const info = db.prepare(`
        UPDATE principle_candidates
        SET admission_json = ?
        WHERE candidate_id = ? AND status = 'pending' AND admission_json = ?
      `).run(nextJson, row.candidate_id, row.admission_json);
      if (info.changes === 1) expired += 1;
    }
  }

  const last = rows.at(-1);
  if (last !== undefined) {
    cursors.set(WAITING_FOR_EVIDENCE_CURSOR_SCOPE, { lastUpdatedAt: '', lastTaskId: last.candidate_id });
  }
  return { checked: rows.length, reopened, expired };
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
