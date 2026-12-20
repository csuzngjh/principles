/**
 * Shared option interfaces, status helpers, recommendation resolvers, and
 * reuse-park/refusal reporters extracted from `candidate.ts` (PRI-1359 P2-4).
 */
import {
  type RuntimeStateManager,
  CandidateIntakeError,
  INTAKE_ERROR_CODES,
  parseSeedSourcePainId,
  createBridgeTelemetryEventEmitter,
  type CandidateIntakeResult,
} from '@principles/core/runtime';
import { createWorkspaceTelemetryEmitter } from '../services/workspace-telemetry.js';
import { type AdmissionWriteGateRefusal } from '../services/admission-write-gate.js';

// ── Interfaces ────────────────────────────────────────────────────────────────

export interface CandidateListOptions {
  taskId: string;
  workspace?: string;
  json?: boolean;
}

export interface CandidateShowOptions {
  candidateId: string;
  workspace?: string;
  json?: boolean;
}

export interface CandidateIntakeOptions {
  candidateId: string;
  workspace?: string;
  json?: boolean;
  dryRun?: boolean;
}

export interface CandidateAuditOptions {
  workspace?: string;
  json?: boolean;
}

export interface CandidateRepairOptions {
  candidateId: string;
  workspace?: string;
  json?: boolean;
}

export interface CandidatePostProcessingRecoveryOptions {
  candidateId: string;
  workspace?: string;
  reason: string;
  confirm?: boolean;
  json?: boolean;
}

export interface AuditResult {
  status: 'ok' | 'degraded';
  consumedCount: number;
  missingLedgerEntryIds: string[];
  /** PRI-917 / R7: consumed candidates resolved into an existing principle via reuseEvidence. */
  reusedResolvedCount: number;
  /** Consumed candidates whose recommendation_kind never targets the Principle Ledger. */
  nonLedgerKindCount: number;
  checkedLedgerPath: string;
  checkedDbPath: string;
}

// ── Shared helpers ───────────────────────────────────────────────────────────

/** Update candidate status. Sets consumed_at when status='consumed'. */
export interface UpdateCandidateStatusOptions {
  stateManager: RuntimeStateManager;
  candidateId: string;
  targetStatus: string;
  expectedCurrentStatus?: string;
}

export async function updateCandidateStatus(opts: UpdateCandidateStatusOptions): Promise<void> {
  const { stateManager, candidateId, targetStatus, expectedCurrentStatus } = opts;
  const db = stateManager.connection;
  const now = new Date().toISOString();
  if (targetStatus === 'consumed') {
    const result = db.getDb().prepare(
      'UPDATE principle_candidates SET status = ?, consumed_at = ? WHERE candidate_id = ? AND status = ?'
    ).run(targetStatus, now, candidateId, expectedCurrentStatus ?? targetStatus);
    if (result.changes === 0) {
      throw new Error(`Guarded transition failed: candidate ${candidateId} is not in expected status '${expectedCurrentStatus ?? targetStatus}'`);
    }
  } else {
    const result = db.getDb().prepare(
      'UPDATE principle_candidates SET status = ? WHERE candidate_id = ? AND status = ?'
    ).run(targetStatus, candidateId, expectedCurrentStatus ?? targetStatus);
    if (result.changes === 0) {
      throw new Error(`Guarded transition failed: candidate ${candidateId} is not in expected status '${expectedCurrentStatus ?? targetStatus}'`);
    }
  }
}

/**
 * Ensure consumed_at is set for a consumed candidate.
 * Returns the consumed_at value (existing or newly written), or null if candidate not found.
 */
export async function ensureConsumedAt(stateManager: RuntimeStateManager, candidateId: string): Promise<string | null> {
  const db = stateManager.connection;
  const row = db.getDb().prepare('SELECT consumed_at FROM principle_candidates WHERE candidate_id = ?').get(candidateId) as { consumed_at: string | null } | undefined;
  if (!row) return null;
  if (row.consumed_at) return row.consumed_at;
  const now = new Date().toISOString();
  db.getDb().prepare('UPDATE principle_candidates SET consumed_at = ? WHERE candidate_id = ?').run(now, candidateId);
  return now;
}

export interface ResolvedRecommendation {
  kind: string;
  description: string;
  triggerPattern?: string;
  action?: string;
  abstractedPrinciple?: string;
  usedFallback: boolean;
}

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

export function resolveCandidateRecommendation(
  candidate: { sourceRecommendationJson?: string; description?: string },
  stateManager: RuntimeStateManager,
  candidateId: string,
): ResolvedRecommendation {
  if (candidate.sourceRecommendationJson) {
    try {
      const parsed = JSON.parse(candidate.sourceRecommendationJson);
      if (parsed?.kind) {
        return {
          kind: parsed.kind,
          description: parsed.description ?? candidate.description ?? '',
          triggerPattern: parsed.triggerPattern,
          action: parsed.action,
          abstractedPrinciple: parsed.abstractedPrinciple,
          usedFallback: false,
        };
      }
    } catch { /* fall through to column fallback */ }
  }

  const row = stateManager.connection.getDb().prepare(
    'SELECT recommendation_kind, trigger_pattern, action, abstracted_principle FROM principle_candidates WHERE candidate_id = ?',
  ).get(candidateId) as
    { recommendation_kind: string; trigger_pattern: string | null; action: string | null; abstracted_principle: string | null } | undefined;

  if (row) {
    return {
      kind: row.recommendation_kind,
      description: candidate.description || '',
      triggerPattern: row.trigger_pattern ?? undefined,
      action: row.action ?? undefined,
      abstractedPrinciple: row.abstracted_principle ?? undefined,
      usedFallback: true,
    };
  }

  return {
    kind: 'defer',
    description: candidate.description || 'No recommendation data available',
    usedFallback: false,
  };
}


// ── Intake ───────────────────────────────────────────────────────────────────

// ── Shared intake/decision finalizers (PRI-917 PR3A) ─────────────────────────

/**
 * PRI-917 PR3A (surface audit C2): unify the candidate terminal state after a
 * successful ledger write OR a recorded reuse resolution — always through the
 * guarded {@link updateCandidateStatus} (optimistic pending→consumed +
 * consumed_at), never bypassing the existing mechanism (SPEC §13: the
 * candidate still reaches `consumed`).
 *
 * Returns 'already_consumed' when the candidate was consumed before this call
 * (e.g. an INV-R07 replay). Exits non-zero on a guarded-transition failure —
 * the ledger/LEDGER fact is already durable, so the inconsistency must be
 * loud (same posture as the pre-PR3A intake path).
 */
export async function markCandidateConsumed(
  stateManager: RuntimeStateManager,
  candidateId: string,
  ledgerFact: string,
): Promise<'consumed' | 'already_consumed'> {
  const candidate = await stateManager.getCandidate(candidateId);
  if (candidate?.status === 'consumed') {
    return 'already_consumed';
  }
  try {
    await updateCandidateStatus({ stateManager, candidateId, targetStatus: 'consumed', expectedCurrentStatus: 'pending' });
  } catch (err) {
    const msg = `The ledger fact is durable (${ledgerFact}) but the candidate status update failed: ${err instanceof Error ? err.message : String(err)}. ` +
      `Candidate ${candidateId} may be in inconsistent state.`;
    console.error(`ERROR: ${msg}`);
    process.exit(1);
  }
  return 'consumed';
}

/**
 * PRI-917 PR3A (surface audit C1/C2): report a `reuse_selected` intake result
 * as the SUCCESS it is — resolution + selected Principle + evidence, exit 0 —
 * and unify the candidate terminal state (C2). Used by BOTH `pd candidate
 * intake` (replay path) and `pd candidate review --decide reuse` (fresh
 * decision). The CLI prints the durable fact; it does not create one.
 */
export async function reportReuseResolution(opts: {
  stateManager: RuntimeStateManager;
  candidateId: string;
  result: Extract<CandidateIntakeResult, { outcome: 'refused' }>;
  json: boolean;
}): Promise<void> {
  const { stateManager, candidateId, result, json } = opts;
  if (!result.selectedPrincipleId || !result.reuseEvidence) {
    // Adapter/service contract violation — never print a hollow resolution.
    throw new CandidateIntakeError(
      INTAKE_ERROR_CODES.INPUT_INVALID,
      `reuse_selected result for candidate ${candidateId} is missing selectedPrincipleId/reuseEvidence (contract violation)`,
      { candidateId, reason: 'reuse_resolution_contract_violation' },
    );
  }
  const consumedState = await markCandidateConsumed(stateManager, candidateId, `reuse evidence on ${result.selectedPrincipleId}`);
  const replayed = result.reuseProposal === undefined;
  const resolution = {
    candidateId,
    status: 'reused',
    selectedPrincipleId: result.selectedPrincipleId,
    reuseEvidence: result.reuseEvidence,
    replayed,
    candidateStatus: consumedState,
    message: result.message,
  };
  if (json) {
    console.log(JSON.stringify(resolution, null, 2));
    return;
  }
  console.log(`\nPrinciple Candidate Reuse: ${candidateId}\n`);
  console.log(`  Candidate:         ${candidateId}`);
  console.log(`  Reused Principle:  ${result.selectedPrincipleId}`);
  console.log(`  Pain:              ${result.reuseEvidence.painId}`);
  console.log(`  Decided By:        ${result.reuseEvidence.actor.kind} ${result.reuseEvidence.actor.id}`);
  console.log(`  Decided At:        ${result.reuseEvidence.decidedAt}`);
  console.log(`  Reason:            ${result.reuseEvidence.reason}`);
  console.log(`  Candidate Status:  ${consumedState === 'already_consumed' ? 'already consumed (INV-R07 replay)' : 'consumed'}`);
  console.log('  Evidence:          recorded on the Principle\'s reuseEvidence (append-only)\n');
}

// ── Shared park reporting (R7 gate-bypass fix, adhoc-20261007) ────────────────

/**
 * Emit the park observation (`reuse_gate_triggered`) on the durable
 * workspace telemetry sink, mirroring the bridge / diagnose / pain-retry
 * paths (PRI-939 Option A). A manual-command park must be observable in the
 * same place the automatic ones are — telemetry is how parked candidates are
 * audited (R7 Wave-2 gate audit).
 */
export function emitReuseGateParkedTelemetry(
  workspaceDir: string,
  candidateId: string,
  recommended: { selectedPrincipleId?: string; confidence: number; recommendation: string } | undefined,
): void {
  createBridgeTelemetryEventEmitter(createWorkspaceTelemetryEmitter(workspaceDir)).emitTelemetry({
    eventType: 'reuse_gate_triggered',
    traceId: candidateId,
    timestamp: new Date().toISOString(),
    payload: {
      candidateId,
      ...(recommended?.selectedPrincipleId !== undefined ? { selectedPrincipleId: recommended.selectedPrincipleId } : {}),
      ...(recommended ? { confidence: recommended.confidence, recommendation: recommended.recommendation } : {}),
    },
  });
}

/**
 * Report a `reuse_pending_owner` intake result from the MANUAL paths
 * (`pd candidate intake` / `pd candidate repair`): the gate suspects a
 * semantic duplicate, so nothing was written and the candidate awaits the
 * Owner. Exit code stays 0 — a park is the gate working, not a command
 * failure (same posture as diagnose / pain-retry / the bridge: park is not
 * counted as intake failure). cli-6: the result carries a structured reason
 * and the executable next action (`pd candidate review --decide`).
 */
export function reportReusePark(opts: {
  workspaceDir: string;
  candidateId: string;
  result: Extract<CandidateIntakeResult, { outcome: 'refused' }>;
  json: boolean;
  commandLabel: string;
}): void {
  const recommended =
    opts.result.reuseRecommendation?.status === 'recommended' ? opts.result.reuseRecommendation : undefined;
  emitReuseGateParkedTelemetry(opts.workspaceDir, opts.candidateId, recommended);
  const review = {
    candidateId: opts.candidateId,
    status: 'review_required',
    reason: 'reuse_review_required',
    reusedPrincipleId: recommended?.selectedPrincipleId,
    ...(recommended ? { confidence: recommended.confidence } : {}),
    message: opts.result.message,
    nextAction: `pd candidate review --candidate-id ${opts.candidateId} --decide reuse|create --reason "..."`,
  };
  if (opts.json) {
    console.log(JSON.stringify(review, null, 2));
    return;
  }
  console.log(`\nPrinciple Candidate ${opts.commandLabel}: ${opts.candidateId} — reuse review required\n`);
  console.log(`  Candidate:         ${opts.candidateId}`);
  if (recommended?.selectedPrincipleId !== undefined) {
    console.log(`  Suspected Duplicate Of: ${recommended.selectedPrincipleId} (confidence ${recommended.confidence})`);
  }
  console.log(`  Status:            review_required (no Principle was created)`);
  console.log(`  Message:           ${review.message}`);
  console.log(`  Next Action:       ${review.nextAction}\n`);
}

export function printAdmissionRefusal(
  opts: Pick<CandidateIntakeOptions, 'candidateId' | 'json'>,
  gate: AdmissionWriteGateRefusal,
): void {
  const result = {
    candidateId: opts.candidateId,
    status: 'refused',
    admissionDecision: gate.decision,
    reason: gate.reason,
    nextAction: gate.nextAction,
  };
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.error(`Admission gate refused candidate ${opts.candidateId}: ${gate.decision}`);
    console.error(`  Reason:      ${gate.reason}`);
    console.error(`  Next Action: ${gate.nextAction}`);
  }
}

/**
 * pd candidate intake --candidate-id <id> [--workspace <path>] [--json] [--dry-run]
 *
 * Intakes a principle candidate into the ledger.
 * Wires together CandidateIntakeService + PrincipleTreeLedgerAdapter.
 * Updates candidate status to 'consumed' (with consumed_at) after successful ledger write.
 * If ledger write succeeds but DB update fails, exits non-zero with clear error.
 */
