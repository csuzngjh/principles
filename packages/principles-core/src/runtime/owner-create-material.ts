import type { RuntimeStateManager } from './store/runtime-state-manager.js';
import { parseSeedSourcePainId } from './internalization/pitask-metadata.js';

/**
 * Resolve `sourcePainId` from the canonical diagnostician task chain.
 *
 * The `CandidateRecord` does not carry `sourcePainId` — it must be resolved by
 * looking up the diagnostician task (`candidate.taskId`) and parsing its
 * `diagnosticJson`, which contains `sourcePainId` as a top-level key (set by
 * `PainSignalBridge.buildDiagnosticJson`).
 *
 * Runtime Contract:
 *   - Rules 1/2/5 (unknown JSON, no `as` bypass, `Object.hasOwn` key checks)
 *     are enforced inside the canonical reader (`parseSeedSourcePainId`)
 *     that this function delegates to since PRI-866
 *
 * ERR-004: `sourcePainId` resolved from canonical chain, never invented.
 *
 * @returns The validated `sourcePainId`, or `null` when it cannot be resolved
 *          (task missing, JSON malformed, field absent, wrong type, or blank).
 *          Callers at the production boundary must fail loud on `null`.
 */
export async function resolveSourcePainIdFromDiagnostician(
  stateManager: RuntimeStateManager,
  candidate: { taskId?: string; sourceRunId?: string },
): Promise<string | null> {
  const candidateTaskId = candidate.taskId?.trim();
  if (!candidateTaskId) return null;

  let diagTask = await stateManager.getTask(candidateTaskId);
  if (!diagTask) return null;

  // Production candidates are emitted by diag_router. Resolve its validated
  // diagnosisId from the exact source run, then verify the referenced task is
  // a diagnostician task before trusting its lineage.
  if (diagTask.taskKind === 'diag_router') {
    const sourceRunId = candidate.sourceRunId?.trim();
    if (!sourceRunId) return null;
    const sourceRun = await stateManager.getRun(sourceRunId);
    if (!sourceRun || sourceRun.taskId !== candidateTaskId || typeof sourceRun.outputPayload !== 'string') return null;
    let routerOutput: unknown;
    try {
      routerOutput = JSON.parse(sourceRun.outputPayload);
    } catch {
      return null;
    }
    if (routerOutput === null || typeof routerOutput !== 'object' || Array.isArray(routerOutput) ||
        !Object.hasOwn(routerOutput, 'diagnosisId')) return null;
    const diagnosisId = Reflect.get(routerOutput, 'diagnosisId');
    if (typeof diagnosisId !== 'string' || diagnosisId.trim() === '') return null;
    const referenced = await stateManager.getTask(diagnosisId.trim());
    if (referenced !== null && referenced.taskKind === 'diagnostician') {
      diagTask = referenced;
    } else {
      // PRI-1319 real-pipeline finding (RUN 20261129T114522Z): Stage A seeds
      // `diagnosisId` with the SOURCE PAIN id (e.g. `mcp_…`), not the parent
      // diagnostician task id — the referenced lookup never resolves, and
      // every split-pipeline MCP candidate was refused internalization with
      // "Cannot resolve sourcePainId". Fall back to the ONE unambiguous
      // parent the diag_router subtask itself names via its task id prefix
      // (`diag_router-<parentTaskId>`); the parent is still verified to be a
      // diagnostician task below before any trust.
      const parentTaskId = candidateTaskId.startsWith('diag_router-')
        ? candidateTaskId.slice('diag_router-'.length).trim()
        : '';
      if (parentTaskId.length === 0) return null;
      const parent = await stateManager.getTask(parentTaskId);
      if (!parent || parent.taskKind !== 'diagnostician') return null;
      diagTask = parent;
    }
  }

  // Reject every non-canonical task kind to prevent cross-chain lineage
  // contamination from arbitrary candidate.taskId values.
  if (!diagTask || diagTask.taskKind !== 'diagnostician') return null;

  // PRI-866: field parse delegates to the core canonical reader
  // (parseSeedSourcePainId) — same value semantics as the previous inline
  // parse (trim, blank→null, malformed→null), one source of truth for
  // how sourcePainId is read from diagnosticJson.
  return parseSeedSourcePainId(diagTask.diagnosticJson);
}
