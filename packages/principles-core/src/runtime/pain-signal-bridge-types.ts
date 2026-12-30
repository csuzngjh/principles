/**
 * Shared types, constants, and pure helper primitives extracted from
 * PainSignalBridge (PRI-1359 P2-3).
 *
 * Strictly acyclic leaf module: depends only on runtime contracts/types — never
 * on PainSignalBridge or sibling extracted helpers.
 */
import type { RuntimeStateManager, CandidateRecord } from './store/runtime-state-manager.js';
import type { CandidateIntakeService } from './candidate-intake-service.js';
import type { LedgerAdapter } from './candidate-intake.js';
import type { RunnerResult, RunnerResultStatus } from './runner/runner-result.js';
import type { PDErrorCategory } from './error-categories.js';
import type { CandidateAdmissionResult, PainProvenance } from './admission-gate.js';
import type { SourceMaterialAuthorizationPort } from './source-material-authorization.js';
import type { PainIngressV1Payload, PainDeviationAnchor } from './pain-ingress-payload.js';
import type { PainRecoveryDisposition } from './pain-admission-disposition.js';
import { sanitizeStringUnbounded } from './evidence-sanitizer.js';
import type { PainAnchor, PainCorrectionEvidence } from './context-payload.js';

export type { PainProvenance };

/**
 * Minimal interface for a diagnostician runner.
 * Both DiagnosticianRunner and SplitDiagnosticianRunner satisfy this.
 */
export interface DiagnosticianRunnerLike {
  run(taskId: string): Promise<RunnerResult>;
}

/** PRI-359: Increased from 4 to 8 to accommodate failed tool_calls evidence */
export const MAX_EVIDENCE_ENTRIES = 8;
export const MAX_EVIDENCE_NOTE_CHARS = 200;

/**
 * PRI-844: defensive upper bound for persisted Owner correction text.
 * This is a storage safety limit, NOT semantic truncation — the original
 * correction should remain complete when under the limit, and the whole
 * point of the field is that the Owner's own words survive verbatim.
 */
export const MAX_CORRECTION_EVIDENCE_TEXT_CHARS = 2000;

/** SPEC-CODEX-PAIN-CLOSURE-001 CR-05 (§9.2): automatic post-processing continuation budget. */
export const MAX_POST_PROCESSING_ATTEMPTS = 3;

/**
 * PRI-844: sanitize (strip PD tags / redact tokens / redact absolute paths)
 * without the 200-char generic evidence cap, then apply the defensive
 * storage bound. Deliberately NOT `sanitizeString` — its MAX_EVIDENCE_VALUE_CHARS
 * (200) head-truncation would destroy the verbatim correction this field exists
 * to preserve.
 */
export function boundCorrectionEvidenceText(
  correctionEvidence: PainCorrectionEvidence,
  workspaceDir?: string,
): PainCorrectionEvidence {
  return {
    ...correctionEvidence,
    text: sanitizeStringUnbounded(correctionEvidence.text, workspaceDir)
      .slice(0, MAX_CORRECTION_EVIDENCE_TEXT_CHARS),
  };
}

export interface PainEvidenceEntry {
  sourceRef: string;
  note: string;
  capturedAt?: string;
}

/**
 * PRI-640 (Host Attribution SPEC §6): which agent host a pain originated from.
 * Observability metadata only — MUST NOT participate in pain identity,
 * admission, diagnosis, approval, or activation. NULL at the persistence
 * layer means legacy / manual / unknown (read models report `unknown`).
 */
export type GovernanceHostKind = 'openclaw' | 'codex' | 'workbuddy';

export interface PainDetectedData {
  painId: string;
  painType: 'tool_failure' | 'subagent_error' | 'user_frustration' | 'principle_deviation' | 'unclassified';
  source: string;
  reason: string;
  score?: number;
  sessionId?: string;
  agentId?: string;
  taskId?: string;
  traceId?: string;
  provenance?: PainProvenance;
  /** Codex Governance Closure SPEC §12: provenance `host_context_bound` names the host. */
  hostKind?: GovernanceHostKind;
  /** Only a matched native MCP attempt. Neither source proof nor permission. */
  mcpDeliveryReceipt?: {
    readonly version: 'pd.codex.native-pain-attempt.v2';
    readonly key: string;
    readonly operationId: string;
    readonly requestDigest: string;
    readonly grantEpoch: string;
  };
  evidence?: PainEvidenceEntry[];
  /** Step 3: deterministic timestamp of the reviewed tool call or host response. */
  decisionBoundaryAt?: string;
  /**
   * Dataset v0.2 §4.1: the t2 acceptance instant. Persisted into diagnosticJson
   * as `trigger_boundary_anchor` so a delayed context assembly can never read
   * session turns that appeared after the correction/trigger was accepted.
   * The accepting bridge stamps its entry time if the producer did not provide one.
   */
  triggerBoundaryAt?: string;
  /**
   * Dataset v0.2 §4.1: optional native turn index upper bound at t2 acceptance.
   * Persisted alongside triggeredAt inside `trigger_boundary_anchor`.
   */
  triggerBoundaryMaxTurnIndex?: number;
  /**
   * SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §5.6: the principle a
   * `principle_deviation` deviated from. Persisted into diagnosticJson so the
   * diagnosis names the principle the Owner's rule actually is, instead of
   * letting the LLM re-infer which principle was meant.
   */
  deviationAnchor?: PainDeviationAnchor;
  /**
   * SPEC §11 / TD §6.2: the structured anchor for every anchor source
   * (`owner_expectation` / `established_principle` / `agent_instruction`).
   * Persisted into diagnosticJson so the diagnosis reads the anchor the Agent
   * actually submitted instead of re-deriving one from prose.
   */
  anchor?: PainAnchor;
  /**
   * PRI-844: the Owner's verbatim correction, when this pain's context
   * contains one. Producers with no correction context leave it absent —
   * absence must never be replaced with fabricated correction text (rc-9).
   * Flows verbatim (defensively bounded) into diagnosticJson so the
   * diagnosis prompt sees the Owner's own words, not a trigger excerpt.
   */
  correctionEvidence?: PainCorrectionEvidence;
  /**
   * PRI-642 SPEC §9: validated rev-2 ingress facts. When present,
   * buildDiagnosticJson writes them under the versioned `painIngress`
   * namespace next to the legacy top-level fields (one builder), and
   * re-entry validates the two against each other.
   */
  painIngress?: PainIngressV1Payload;
  /**
   * PRI-1274 (B1 / P1-3): the task's admission disposition at creation time.
   * Set when the submission bound a session and named a target turn whose
   * text is not yet collectable — `buildDiagnosticJson` persists it under the
   * SAME `recovery` JSON block the receipt fallback writes, so the candidate
   * picker's SQL gate and the worker reconcile read ONE authority. Absent on
   * every ordinarily-admissible submission (no waiting, no behavior change).
   */
  admissionDisposition?: PainRecoveryDisposition;
}

export type PainSignalBridgeStatus = 'succeeded' | 'skipped' | 'failed' | 'retried' | 'degraded';

/**
 * PRI-539: A candidate that was admitted and ledgered but could not be
 * internalized (e.g. its mapped channel is MVP-disabled). Surfaced so the
 * Owner can see which candidates were dropped and why instead of silently
 * assuming every candidate was internalized (rc-9-no-silent-fallback / ERR-002).
 */
export interface NotInternalizableCandidate {
  candidateId: string;
  reason: string;
}

/**
 * SPEC-PD-PIPELINE-SPINE-001 D4 (review round 2, P1-2) — the structured
 * disposition of a candidate refused at the automatic seed gate because its
 * RAW persisted recommendation kind is invalid or missing.
 *
 *   reason        — the stable refusal code (outcome + telemetry + lastFailure)
 *   blockedReason — the bounded blocker persisted with the saved
 *                   `awaiting_owner` processing state
 * Module-private on purpose: the runtime barrel surface is frozen
 * (PRI-775), and nothing outside this module needs the refusal shape.
 */
export interface SeedRefusal {
  readonly reason:
    | 'candidate_kind_invalid'
    | 'candidate_kind_recovery_required'
    | 'admission_document_unreadable'
    | 'candidate_seed_authority_unavailable'
    | 'candidate_seed_coordination_failed';
  readonly blockedReason?: string;
  readonly nextAction: string;
}

/**
 * The refusal for one candidate. The persisted raw kind is untrusted data:
 * only a bounded copy of it reaches the blocker, never free-form content.
 */
export function seedRefusalFor(
  candidate: Pick<CandidateRecord, 'candidateId' | 'rawRecommendationKind'>,
  workspaceDir?: string,
): SeedRefusal {
  const raw = typeof candidate.rawRecommendationKind === 'string' ? candidate.rawRecommendationKind : '';
  const shown = raw.trim().length === 0 ? 'missing' : raw.slice(0, 40);
  const workspaceArg = workspaceDir === undefined ? '<workspace>' : `"${workspaceDir}"`;
  return {
    reason: 'candidate_kind_invalid',
    blockedReason: `candidate_kind_invalid:${shown}`,
    nextAction:
      `The persisted recommendation_kind of candidate ${candidate.candidateId} is invalid (${shown}); no Dreamer task was created. `
      + 'Restore the intended RAW kind from the source recommendation; do not change it merely to bypass admission. '
      + 'After verifying a seedable kind (principle | rule | prompt), a registered Owner must explicitly authorize recovery with '
      + `pd candidate resume-post-processing --candidate-id ${candidate.candidateId} --workspace ${workspaceArg} --reason "<why this repair is safe>" --confirm. `
      + 'This appends an audit record and returns the candidate to the existing worker backlog; it does not create a Dreamer task. A genuine reuse_pending_owner park is never resumed by this command.',
  };
}

/**
 * PRI-642 SPEC §10: aggregate progress. `furthestStage` means AT LEAST ONE
 * item reached that stage — never that all candidates did; per-candidate
 * dispositions live in `candidateOutcomes`.
 */
export type PainFurthestStage =
  | 'observed'
  | 'diagnosis_submitted'
  | 'diagnosis_completed'
  | 'candidate_processing'
  | 'internalization_seeded';

export interface PainProgressReport {
  furthestStage: PainFurthestStage;
  generatedCandidateIds: string[];
  admittedCandidateIds: string[];
  ledgerEntryIds: string[];
  seededTaskIds: string[];
}

/** PRI-642 SPEC §10: where each candidate stopped and why. */
export interface PainCandidateOutcome {
  candidateId: string;
  decision: 'admitted' | 'needs_evidence' | 'deferred';
  ledgerEntryId?: string;
  seededTaskId?: string;
  reason: string;
  nextAction: string;
  /**
   * PRI-939 Option A — narrow Owner-visible projection of the auto-path reuse
   * evaluation outcome on a CREATE disposition. `reason` is present ONLY when
   * the evaluation was `unavailable` (bounded to 200 chars): that is the
   * "duplicate protection did not run" signal. A `recommended` outcome that
   * still created means the hook answered create/uncertain. Never persisted —
   * observation only (SPEC v0.3.2 §11), the Owner's verdict stays in
   * reuseEvidence[].
   */
  reuseRecommendation?: ReuseEvaluationOutcomeSignal;
}

/**
 * PRI-939 Option A — bounded projection of the reuse evaluation outcome for
 * Owner-facing result surfaces. Deliberately narrow (status + bounded reason):
 * the full recommendation payload is carried internally by the intake result
 * and surfaced by `pd candidate review`; results here only need to answer
 * "did the semantic gate run, and if not, why".
 */
export interface ReuseEvaluationOutcomeSignal {
  status: 'recommended' | 'unavailable';
  reason?: string;
}

export interface PainSignalBridgeResult {
  status: PainSignalBridgeStatus;
  painId: string;
  taskId: string;
  runnerStatus?: RunnerResultStatus;
  runId?: string;
  artifactId?: string;
  candidateIds: string[];
  ledgerEntryIds: string[];
  admissionResults?: CandidateAdmissionResult[];
  /** PRI-539: candidates admitted+ledgered but not internalizable (MVP-disabled channel). */
  notInternalizable?: NotInternalizableCandidate[];
  /** PRI-642 §10: aggregate progress (at-least-one semantics). */
  progress?: PainProgressReport;
  /** PRI-642 §10: per-candidate disposition — the authority for mixed results. */
  candidateOutcomes?: PainCandidateOutcome[];
  /**
   * PRI-939 Option A — degradation/observability notes produced while shaping
   * this result (currently: semantic reuse evaluation unavailable on a CREATE
   * path). Merged into the CLI output by PainToPrincipleService; empty/absent
   * when everything ran clean. Observation only — never decision storage.
   */
  observabilityWarnings?: string[];
  errorCategory?: PDErrorCategory;
  message?: string;
  /**
   * PRI-638: recovery action surfaced by the runner. Only set when the failure
   * is an Owner capability decision (Diagnostician disabled), never for runtime
   * or provider faults — the two must remain distinguishable.
   */
  nextAction?: string;
}

export interface PainSignalBridgeOptions {
  stateManager: RuntimeStateManager;
  runner: DiagnosticianRunnerLike;
  intakeService: CandidateIntakeService;
  ledgerAdapter: LedgerAdapter;
  owner?: string;
  autoIntakeEnabled?: boolean;
  /** Workspace directory — written into diagnosticJson so the diagnostician can locate files. */
  workspaceDir?: string;
  sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
  /**
   * Pain Diagnosis Persistence: persist the diagnostician's root-cause
   * attribution into state.db pain_diagnoses (keyed by the canonical pain_id)
   * on diagnosis completion. Unconditionally enabled on production bridges;
   * disabled-capability bridges or unit tests may pass false.
   */
  diagnosisPersistenceEnabled?: boolean;
  /**
   * PRI-720: seed NEW prompt/defer_archive chains with the explicit full-chain
   * topology override (pipelineMode='full_chain') instead of the channel-aware
   * short path. Resolved by the factory from the `prompt_full_pipeline`
   * feature flag (Owner switch: Console settings / .pd/config.yaml). Default
   * false = standard channel-aware topology. Affects only newly seeded chains.
   */
  fullPipelinePromptSeeds?: boolean;
  eventEmitter?: {
    emitTelemetry: (event: { eventType: string; traceId: string; timestamp: string; payload: Record<string, unknown> }) => void;
  };
  /**
   * PRI-624: resources the factory created for this bridge (its extra
   * SqliteConnection) that `dispose()` must release. Long-running workers
   * dispose bridges per cycle so file handles do not pin the workspace DB.
   */
  ownedResources?: readonly { close: () => void | Promise<void> }[];
  /**
   * PRI-638 P1-A: set ONLY by the factory's capability-disabled bridge.
   * While the Owner has switched the Diagnostician off, `onPainDetected` /
   * `executePendingDiagnosis` must ENSURE a durable task exists for new Pain
   * but must NEVER reset/re-trigger an existing task (that would erase
   * retry_wait/failed history and the retry budget). The runner is not
   * invoked, so provider calls stay 0.
   */
  capabilityDisabled?: { readonly reason: string; readonly nextAction: string };
  /**
   * Pain Ingress SPEC §9.6: lazy probe for the Workspace-level
   * `automatic_pain_submission` Owner authorization. Consulted at call time
   * (never cached) on every entry that can persist or execute an
   * `automatic_hook` Pain — submission, pending-task creation, disabled-
   * bridge ensure, existing-task re-entry, diagnosis execution and
   * post-processing resume. Absent probe resolves false (fail-closed).
   */
  isAutoPainSubmissionAuthorized?: () => boolean;
}

export function createDiagnosticianTaskId(painId: string): string {
  return `diagnosis_${painId}`;
}
