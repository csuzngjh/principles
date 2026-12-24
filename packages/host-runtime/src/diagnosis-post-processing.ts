import path from 'node:path';
import {
  createPainSignalBridge,
  createRuntimeStateHandle,
  PrincipleTreeLedgerAdapter,
  type EffectivePdConfig,
  type SourceMaterialAuthorizationPort,
} from '@principles/core/runtime';
import { isAutomaticPainSubmissionAuthorized } from './auto-pain-authorization.js';
import { resolveWorkspacePipelineHostDeps } from './workspace-pipeline-host-deps.js';

const DEFAULT_POST_PROCESSING_LIMIT = 2;
const BACKLOG_REPORT_LIMIT = 200;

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
