import { missingBehaviorProof, resolvePersistedBehaviorTarget } from './behavior-target-provenance.js';
import type { LocalCliPainReceiptMarker } from './controlled-pain-submission.js';
import type { RuntimeStateManager, CandidateRecord } from './store/runtime-state-manager.js';
import type { CandidateIntakeService, ReuseRecommendationOutcome } from './candidate-intake-service.js';
import type { LedgerAdapter } from './candidate-intake.js';
import type { RunnerResult, RunnerResultStatus } from './runner/runner-result.js';
import type { PDErrorCategory } from './error-categories.js';
import type { CandidateAdmissionResult, AdmissionDecision, PainProvenance } from './admission-gate.js';
import type { DiagnosticianOutputV2 } from './diagnostician-output.js';
import { DiagnosticianOutputV2Schema } from './diagnostician-output.js';
import { Value } from '@sinclair/typebox/value';
import { evaluateCandidateAdmissions, normalizePainProvenance } from './admission-gate.js';
import { shouldShortCircuitEmptyEvidence, isOwnerStatementEvidence } from './evidence-guards.js';
import {
  assessClaimEvidence,
  detectSyntheticFixture,
  type ClaimAwareEvidenceAssessment,
} from './claim-aware-evidence-assessment.js';
import {
  denyAllSourceMaterialAuthorization,
  findUnauthorizedSourceRef,
  isOwnerManualCorrectionEvidence,
  type SourceMaterialAuthorizationPort,
} from './source-material-authorization.js';
import {
  ADMISSION_POLICY_VERSION,
  fingerprintMaterial,
  fingerprintStatement,
  pendingOwnerDecision,
  type AdmissionEvaluationRecord,
  type AdmissionProcessingRecord,
} from './store/candidate/admission-document.js';
import { parseRootCauseCategory } from './store/pain-diagnosis/pain-diagnosis-store.js';
import { evaluateDreamerSeedSuppression } from './candidate-seed-suppression.js';
import type { DreamerSeedSuppression } from './candidate-seed-suppression.js';
import { buildDreamerSeedFromCandidate, findExistingDreamerTask, ROUTE_CHANNEL_MAP, CANDIDATE_KIND_TO_ROUTE, MVP_ENABLED_CHANNELS } from './internalization/intake-to-internalization-bridge.js';
import { isRetryWaitBackoffElapsed } from './internalization/internalization-task-guards.js';
import { shapeBridgeResult } from './bridge-result-shaper.js';
import { recordSourceRuleAssociationFact } from './store/candidate/sqlite-source-rule-association.js';
import { isPrincipleLedgerEligibleKind } from './store/candidate/recommendation-kind-resolver.js';
import { validateRecommendationKind } from './store/candidate/recommendation-kind-resolver.js';
import {
  parsePainIngressV1Payload,
  checkIngressTopLevelConsistency,
  deriveProvenanceFromIngressFacts,
  isRecord,
} from './pain-ingress-payload.js';
import type { PainIngressV1Payload, PainDeviationAnchor } from './pain-ingress-payload.js';
// PRI-1274: leaf import — the disposition block this bridge persists at
// task-creation time (no cycle; the recovery module imports from here).
import type { PainRecoveryDisposition } from './pain-admission-disposition.js';
import { sanitizeStringUnbounded } from './evidence-sanitizer.js';
import type { PainAnchor, PainCorrectionEvidence } from './context-payload.js';
import { deviationAnchorToPainAnchor } from './context-payload.js';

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
const MAX_POST_PROCESSING_ATTEMPTS = 3;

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
interface SeedRefusal {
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
function seedRefusalFor(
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
   * on diagnosis completion. Gated by the `pain_diagnosis_persistence`
   * feature flag — the factory resolves it from effectiveConfig; default
   * false keeps the pre-feature behavior (no writes).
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

function severityFromScore(score: number | undefined): string {
  if (score === undefined) return 'moderate';
  if (score >= 70) return 'severe';
  if (score >= 40) return 'moderate';
  return 'mild';
}

/** PRI-624: bounded, validated evidence-count recovery from a submitted task's diagnosticJson (rc-1). */
function countSubmittedEvidence(diagnosticJson: string | undefined): number {
  if (typeof diagnosticJson !== 'string' || diagnosticJson.length === 0) return 0;
  try {
    const parsed: unknown = JSON.parse(diagnosticJson);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 0;
    const {evidence} = (parsed as { evidence?: unknown });
    return Array.isArray(evidence) ? evidence.length : 0;
  } catch {
    return 0;
  }
}

/** Owner-explicit sources — mirrors shouldShortCircuitEmptyEvidence and the plugin funnel's MANUAL_SOURCES (PRI-642). */
const OWNER_MANUAL_SOURCES = new Set(['manual', 'pain', 'skill:pain']);

export function inferProvenance(data: PainDetectedData): PainProvenance {
  if (OWNER_MANUAL_SOURCES.has(data.source) && (!data.sessionId || data.sessionId === 'cli' || data.sessionId === 'unknown')) {
    return 'owner_reported_no_host_trace';
  }
  if (data.sessionId && data.sessionId !== 'cli' && data.sessionId !== 'unknown') {
    return 'host_context_bound';
  }
  return 'automatic_hook';
}

/**
 * PRI-642 SPEC §9: re-entry validation of the persisted diagnostic payload.
 *
 * The payload is the single authority for admission provenance and the
 * input-evidence count; when the versioned `painIngress` namespace is
 * present it must agree with the legacy top-level fields produced by the
 * same builder.
 *
 * A payload WITHOUT top-level provenance (pre-PRI-453-style raw rows) goes
 * through the SPEC §9 legacy normalization branch: `inferProvenance`
 * re-derives the classification from the payload's OWN persisted fields
 * (`source`, `sessionIdHint`) exactly as the historical writer did. It
 * never fabricates `host_context_bound` — binding is derived only when the
 * payload itself carries a real (non-sentinel) session hint; a manual
 * source without a session normalizes to `owner_reported_no_host_trace`.
 */
function validatePersistedIngressFacts(diagnosticJson: string | undefined): { provenance: PainProvenance; evidenceCount: number; errorCode: null; correctionEvidence?: PainCorrectionEvidence } | { provenance: null; evidenceCount: null; errorCode: string } {
  if (typeof diagnosticJson !== 'string' || diagnosticJson.length === 0) {
    return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:missing' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticJson);
  } catch {
    return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:unparseable' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:not_an_object' };
  }
  if (!isRecord(parsed)) {
    return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:not_an_object' };
  }
  const record = parsed;

  // CR-02: the persisted correction evidence (including an explicit Owner
  // statement) is part of the re-entry material — validated, never fabricated.
  const persistedCorrection = record.correctionEvidence;
  const correctionEvidence: PainCorrectionEvidence | undefined
    = typeof persistedCorrection === 'object' && persistedCorrection !== null && !Array.isArray(persistedCorrection)
      && typeof (persistedCorrection as Record<string, unknown>).text === 'string'
      && ((persistedCorrection as Record<string, unknown>).text as string).length > 0
      ? persistedCorrection as PainCorrectionEvidence
      : undefined;

  const evidenceCount = countSubmittedEvidence(diagnosticJson);
  const hasProvenanceField = Object.hasOwn(record, 'provenance');
  const provenance = hasProvenanceField ? normalizePainProvenance(record.provenance) : undefined;

  if (Object.hasOwn(record, 'painIngress')) {
    if (provenance === undefined) {
      // A rev-2 payload must carry both namespaces consistently; a missing
      // top-level provenance beside a painIngress block is a contradiction
      // (rc-3), not a legacy row.
      return { provenance: null, evidenceCount: null, errorCode: 'diagnostic_payload_invalid:provenance_missing' };
    }
    const ingress = parsePainIngressV1Payload(record.painIngress);
    if (!ingress.ok) {
      return { provenance: null, evidenceCount: null, errorCode: ingress.reasonCode };
    }
    const mismatch = checkIngressTopLevelConsistency({
      payload: ingress.payload,
      topLevelProvenance: record.provenance,
      topLevelSessionIdHint: Object.hasOwn(record, 'sessionIdHint') ? record.sessionIdHint : null,
      topLevelEvidenceCount: evidenceCount,
    });
    if (mismatch !== null) {
      return { provenance: null, evidenceCount: null, errorCode: mismatch };
    }
    return {
      provenance: deriveProvenanceFromIngressFacts(ingress.payload.origin, ingress.payload.correlation),
      evidenceCount,
      errorCode: null,
      ...(correctionEvidence !== undefined ? { correctionEvidence } : {}),
    };
  }

  // Legacy payload without the v1 namespace: the persisted top-level
  // provenance is the authority. This branch fabricates nothing — it only
  // reads what the writer persisted.
  if (provenance !== undefined) {
    return { provenance, evidenceCount, errorCode: null, ...(correctionEvidence !== undefined ? { correctionEvidence } : {}) };
  }

  // Legacy normalization branch (SPEC §9): no top-level provenance and no
  // painIngress block — re-derive from the payload's own persisted fields
  // exactly as the historical writer did (never a host-bound default).
  const recordData: PainDetectedData = {
    painId: typeof record.sourcePainId === 'string' ? record.sourcePainId : '',
    painType: 'user_frustration',
    source: typeof record.source === 'string' ? record.source : '',
    reason: typeof record.reasonSummary === 'string' ? record.reasonSummary : '',
    sessionId: typeof record.sessionIdHint === 'string' ? record.sessionIdHint : undefined,
  };
  return { provenance: inferProvenance(recordData), evidenceCount, errorCode: null, ...(correctionEvidence !== undefined ? { correctionEvidence } : {}) };
}

/**
 * PRI-1274 (B1 / P1-3): the task's current admission-disposition state from
 * the `recovery` block, or null when absent/malformed. Read-only helper for
 * the execution gate; the worker reconcile owns flipping it.
 */
function readRecoveryState(diagnosticJson: string | undefined): string | null {
  if (typeof diagnosticJson !== 'string' || diagnosticJson.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(diagnosticJson);
    if (!isRecord(parsed) || !isRecord(parsed.recovery)) return null;
    return typeof parsed.recovery.state === 'string' ? parsed.recovery.state : null;
  } catch {
    return null;
  }
}

/**
 * PRI-1319 / SPEC v1.1 §4: the raw pain material the claim-aware evidence
 * assessment needs, read defensively from the persisted payload. Read-only
 * (rc-2/rc-5): malformed payloads degrade to "no material" — the assessment
 * then honestly reports insufficient support instead of inventing entries.
 */
function readPainClaimMaterial(diagnosticJson: string | undefined): {
  readonly evidenceEntries: readonly { sourceRef?: unknown; note?: unknown }[];
  readonly reasonSummary: string;
  readonly source: string;
  readonly simulated: boolean;
  readonly sessionBound: boolean;
} {
  if (typeof diagnosticJson !== 'string' || diagnosticJson.length === 0) {
    return { evidenceEntries: [], reasonSummary: '', source: '', simulated: false, sessionBound: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnosticJson);
  } catch {
    return { evidenceEntries: [], reasonSummary: '', source: '', simulated: false, sessionBound: false };
  }
  if (!isRecord(parsed)) {
    return { evidenceEntries: [], reasonSummary: '', source: '', simulated: false, sessionBound: false };
  }
  const rawEvidence = Object.hasOwn(parsed, 'evidence') && Array.isArray(parsed.evidence) ? parsed.evidence : [];
  const evidenceEntries = rawEvidence
    .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null && !Array.isArray(entry))
    .map((entry) => ({
      ...(Object.hasOwn(entry, 'sourceRef') ? { sourceRef: entry.sourceRef } : {}),
      ...(Object.hasOwn(entry, 'note') ? { note: entry.note } : {}),
    }));
  const reasonSummary = typeof parsed.reasonSummary === 'string' ? parsed.reasonSummary : '';
  const source = typeof parsed.source === 'string' ? parsed.source : '';
  const simulated = parsed.simulated === true;
  let sessionBound = false;
  if (isRecord(parsed.painIngress) && isRecord(parsed.painIngress.correlation)) {
    sessionBound = parsed.painIngress.correlation.status === 'bound';
  }
  return { evidenceEntries, reasonSummary, source, simulated, sessionBound };
}

/**
 * PRI-1319 / SPEC v1.1 §4-§5: the claim-aware assessment for one admission
 * evaluation. `selfRefs` carries every lineage id that belongs to THIS
 * pain/diagnosis (parent task id, its run ids, the candidate's own task id)
 * so citations of the diagnosis itself classify as lineage metadata instead
 * of behavior evidence.
 */
function buildClaimAssessmentForAdmission(args: {
  readonly diagnosticJson: string | undefined;
  readonly outputEvidence: readonly { sourceRef?: unknown; note?: unknown }[];
  readonly correctionEvidence?: unknown;
  readonly provenance: PainProvenance | undefined;
  readonly selfRefs: readonly string[];
}): ClaimAwareEvidenceAssessment {
  const material = readPainClaimMaterial(args.diagnosticJson);
  return assessClaimEvidence({
    inputEvidence: material.evidenceEntries,
    outputEvidence: args.outputEvidence,
    correctionEvidence: args.correctionEvidence,
    provenance: args.provenance,
    sessionBound: material.sessionBound,
    selfRefs: args.selfRefs,
    syntheticDetection: detectSyntheticFixture({
      source: material.source,
      reasonSummary: material.reasonSummary,
      simulated: material.simulated,
      evidence: material.evidenceEntries,
    }),
  });
}

function provenanceReason(provenance: PainProvenance): string {
  switch (provenance) {
    case 'host_context_bound':
      return 'Pain reported from an authenticated host session with a bound host context';
    case 'owner_reported_no_host_trace':
      return 'No authenticated host session provenance available for CLI-submitted pain; fullTrace unavailable';
    case 'automatic_hook':
      return 'Pain detected by automatic hook (after_tool_call)';
    // SPEC v0.8 §6.6.3: never phrased as an Owner report — the Owner
    // authorized the submission, the agent observed the behaviour.
    case 'agent_reported_owner_approved':
      return 'Agent-observed behaviour submitted through MCP with Owner authorization; no host session trace available';
  }
}

/** Detect change to the accepted display fields without persisting a second copy. */
export function mcpOriginalProjectionFingerprint(input: {
  workspaceDir: string;
  painId: string;
  taskId: string;
  reason: string;
  sessionId: string | null;
}): string {
  return fingerprintMaterial([JSON.stringify([
    'pd.mcp-original-pain-projection.v2', input.workspaceDir, 'codex', input.painId,
    input.taskId, 'mcp_agent_assisted', input.reason, input.sessionId,
  ])]);
}

function buildDiagnosticJson(
  data: PainDetectedData,
  workspaceDir?: string,
  localCliReceipt?: LocalCliPainReceiptMarker,
): string {
  const provenance = data.provenance ?? inferProvenance(data);
  return JSON.stringify({
    sourcePainId: data.painId,
    reasonSummary: data.reason,
    source: data.source,
    severity: severityFromScore(data.score),
    sessionIdHint: data.sessionId ?? null,
    agentIdHint: data.agentId ?? null,
    provenance,
    provenanceReason: provenanceReason(provenance),
    ...(data.hostKind ? { hostKind: data.hostKind } : {}),
    ...(data.deviationAnchor ? { deviationAnchor: data.deviationAnchor } : {}),
    // D2 single-track: the structured anchor wins; when it is absent but a
    // verified deviation pair is present (historical/non-MCP entries), derive
    // the canonical anchor from that pair instead of losing it downstream.
    ...(data.anchor
      ? { anchor: data.anchor }
      : (data.deviationAnchor !== undefined
          ? (() => {
              const derived = deviationAnchorToPainAnchor(data.deviationAnchor);
              return derived !== undefined ? { anchor: derived } : {};
            })()
          : {})),
    evidence: data.evidence ?? [],
    ...(typeof data.decisionBoundaryAt === 'string' && data.decisionBoundaryAt.trim() !== ''
      ? { decisionBoundaryAt: data.decisionBoundaryAt.trim() }
      : {}),
    workspaceDir: workspaceDir ?? null,
    ...(localCliReceipt !== undefined ? { localCliReceipt } : {}),
    ...(data.mcpDeliveryReceipt === undefined ? {} : {
      mcpDeliveryReceipt: data.mcpDeliveryReceipt,
      ...(workspaceDir !== undefined && data.hostKind === 'codex' && data.source === 'mcp_agent_assisted'
        ? { mcpOriginalProjectionFingerprint: mcpOriginalProjectionFingerprint({
          workspaceDir, painId: data.painId, taskId: data.taskId ?? createDiagnosticianTaskId(data.painId),
          reason: data.reason, sessionId: data.sessionId ?? null,
        }) } : {}),
    }),
    // PRI-844: the Owner's verbatim correction rides as its own top-level
    // field (NOT inside evidence[], whose notes are capped at 200 chars).
    // Absent when the producer had no correction context — never fabricated.
    ...(data.correctionEvidence
      ? { correctionEvidence: boundCorrectionEvidenceText(data.correctionEvidence, workspaceDir) }
      : {}),
    // PRI-642 SPEC §9: one builder produces BOTH the legacy top-level fields
    // and the versioned nested namespace; re-entry validates consistency.
    ...(data.painIngress ? { painIngress: data.painIngress } : {}),
    // PRI-1274 (B1 / P1-3): the SAME `recovery` block the receipt fallback
    // writes — submit-time it marks `waiting_for_target_evidence`, which the
    // candidate picker excludes; only waiting tasks are worker-reconciled.
    ...(data.admissionDisposition ? { recovery: data.admissionDisposition } : {}),
  });
}

export async function persistPendingPainSignal(
  stateManager: Pick<RuntimeStateManager, 'createTask'>,
  data: PainDetectedData,
  scope?: string | { workspaceDir: string; localCliReceipt: LocalCliPainReceiptMarker },
): Promise<{ taskId: string; createdAt?: string }> {
  // Existing call sites still pass just the workspace. Only the controlled
  // local receipt caller supplies the marker, inside the same task write.
  const workspaceDir = typeof scope === 'object' ? scope.workspaceDir : scope;
  const localCliReceipt = typeof scope === 'object' ? scope.localCliReceipt : undefined;
  const taskId = data.taskId ?? createDiagnosticianTaskId(data.painId);
  const persisted = await stateManager.createTask({
    taskId,
    taskKind: 'diagnostician',
    inputRef: data.painId,
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 3,
    diagnosticJson: buildDiagnosticJson(data, workspaceDir, localCliReceipt),
  });
  // Ordinary submissions do not require a store-returned timestamp. The
  // registered MCP projection alone needs the exact original Task chronology.
  if (data.mcpDeliveryReceipt === undefined) return { taskId };
  const createdAt = persisted?.createdAt;
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error('mcp_delivery_task_created_at_unverified');
  }
  return { taskId, createdAt };
}

/**
 * Pain Diagnosis Persistence: link the diagnostician's root-cause attribution
 * to the canonical pain_id in state.db pain_diagnoses. Runs BEFORE admission
 * so the attribution is durable even when every candidate is later rejected —
 * the pain's diagnosis history must not depend on admission outcome.
 * Persistence is auxiliary to the admission→intake flow: failures degrade
 * observably via telemetry and never break the main pipeline
 * (rc-9-no-silent-fallback).
 *
 * PRI-935: module-level single authority. The bridge's onDiagnosisComplete
 * and the CLI diagnosis paths (`pd diagnose run`, `pd pain retry`) all write
 * through this function so the pain_diagnoses ledger cannot drift per-caller.
 * Callers own the `pain_diagnosis_persistence` flag gate — this function
 * persists whenever invoked.
 */
export async function persistPainDiagnosis(deps: {
  stateManager: RuntimeStateManager;
  eventEmitter?: PainSignalBridgeOptions['eventEmitter'];
}, opts: {
  painId: string;
  taskId: string;
  diagnosticianOutput: DiagnosticianOutputV2;
  artifactId: string | null;
}): Promise<void> {
  const { painId, taskId, diagnosticianOutput, artifactId } = opts;
  const category = parseRootCauseCategory(diagnosticianOutput.rootCause);
  if (!category) {
    deps.eventEmitter?.emitTelemetry({
      eventType: 'pain_diagnosis_persist_skipped',
      traceId: painId,
      timestamp: new Date().toISOString(),
      payload: {
        reason: 'unparseable_root_cause_prefix',
        nextAction: 'Inspect the diagnostician output — rootCause must start with "People: "/"Design: "/"Assumption: "/"Tooling: ".',
        rootCausePreview: diagnosticianOutput.rootCause.slice(0, 80),
      },
    });
    return;
  }
  try {
    await deps.stateManager.recordPainDiagnosis({
      painId,
      taskId,
      diagnosisId: diagnosticianOutput.diagnosisId,
      category,
      rootCause: diagnosticianOutput.rootCause,
      evidence: diagnosticianOutput.evidence,
      confidence: typeof diagnosticianOutput.confidence === 'number' ? diagnosticianOutput.confidence : null,
      artifactId,
    });
  } catch (error) {
    deps.eventEmitter?.emitTelemetry({
      eventType: 'pain_diagnosis_persist_failed',
      traceId: painId,
      timestamp: new Date().toISOString(),
      payload: {
        reason: error instanceof Error ? error.message : String(error),
        nextAction: 'Inspect state.db pain_diagnoses and re-run the diagnosis if the attribution history is required.',
        taskId,
      },
    });
  }
}
type CandidateRunResolution =
  | { ok: true; output: DiagnosticianOutputV2; sourceRunId: string }
  | { ok: false; reason: string };

/** Resolve the persisted diagnosis material that actually minted one candidate. */
async function resolveCandidateRunOutput(
  stateManager: Pick<RuntimeStateManager, 'getRun' | 'getArtifact'>,
  candidate: Pick<CandidateRecord, 'candidateId' | 'sourceRunId' | 'artifactId' | 'taskId'>,
): Promise<CandidateRunResolution> {
  const refuse = (reason: string): CandidateRunResolution => ({ ok: false, reason: `candidate_round_unresolved:${candidate.candidateId}:${reason}` });
  const sourceRunId = typeof candidate.sourceRunId === 'string' ? candidate.sourceRunId : '';
  if (sourceRunId.length === 0) return refuse('missing_source_run_id');
  let run;
  try {
    run = await stateManager.getRun(sourceRunId);
  } catch {
    return refuse('source_run_lookup_failed');
  }
  if (run === null || run === undefined) return refuse('source_run_missing');
  if (run.taskId !== candidate.taskId) return refuse('source_run_task_mismatch');
  if (run.executionStatus !== 'succeeded') return refuse('source_run_not_succeeded');

  const artifactId = typeof candidate.artifactId === 'string' ? candidate.artifactId : '';
  if (artifactId.length > 0) {
    let artifact;
    try {
      artifact = await stateManager.getArtifact(artifactId);
    } catch {
      return refuse('artifact_lookup_failed');
    }
    // Some legacy candidates may have no artifact row. A present row must
    // identify the same task and run as the candidate's source.
    if (artifact && (artifact.runId !== sourceRunId || artifact.taskId !== candidate.taskId)) {
      return refuse('artifact_run_mismatch');
    }
  }

  let output: DiagnosticianOutputV2 | undefined;
  if (typeof run.outputPayload === 'string' && run.outputPayload.length > 0) {
    try {
      const parsed: unknown = JSON.parse(run.outputPayload);
      if (Value.Check(DiagnosticianOutputV2Schema, parsed)) output = parsed;
    } catch {
      // Refuse this candidate; never substitute a different run's output.
    }
  }
  if (output === undefined) return refuse('owning_output_unparseable');
  return { ok: true, output, sourceRunId };
}

/**
 * SPEC-CODEX-PAIN-CLOSURE-001 CR-03 (§7.2): full-gate re-evaluation from
 * PERSISTED materials only (task diagnosticJson + candidate's source run), shared
 * by the CLI mutation paths so their write permission can never contradict
 * the production gate on the same material. The evaluation is PERSISTED as a
 * new admission version (append-only; idempotent by material fingerprint).
 *
 * PRI-1267 review round (2026-11-18): `persist: false` runs the SAME
 * evaluation over the SAME materials WITHOUT the admission-document write —
 * the preview (`--dry-run`) path must return the exact verdict the real write
 * would face (cli-4-dry-run-confirm-mutex: a preview never mutates persisted
 * state) while keeping ONE evaluation implementation (P4 — no second
 * read-only evaluator).
 */
export async function evaluateAndPersistAdmissionFromStore(
  stateManager: Pick<RuntimeStateManager, 'getTask' | 'getRunsByTask' | 'getRun' | 'getArtifact' | 'getCandidatesByTaskId' | 'appendAdmissionEvaluation'> & { readonly workspaceDir?: string },
  candidateIds: readonly string[],
  input: { taskId: string; persist?: boolean; /** PRI-1283 R2: admission re-verification port; absent = fail-closed for governance-sourced material. */ sourceMaterialAuthorization?: SourceMaterialAuthorizationPort },
): Promise<
  { ok: true; decisions: Map<string, { decision: AdmissionDecision; reason: string; nextAction: string }> }
  | { ok: false; reason: string; nextAction: string }
> {
  // SPEC review round-4 P1: resolve the REAL diagnosis lineage. A split-pipeline
  // candidate hangs off the diag_router SUBTASK; the PARENT diagnostician task
  // holds the original pain input (feedback + Owner statement + evidence) and
  // the router subtask's own succeeded runs hold the diagnostic output. A flat
  // pipeline keeps task === ingress === output source. The parent–child relation
  // is validated (subtask.inputRef === parent.taskId, parent kind/status) — a
  // mismatch refuses with a lineage reason instead of re-typing materials.
  const task = await stateManager.getTask(input.taskId);
  if (task === null) return { ok: false, reason: 'task_missing', nextAction: 'the diagnosis task no longer exists; re-run the diagnosis' };
  // Persisted rows always carry task_kind (NOT NULL DDL); an undefined kind
  // can only come from a partial test-double fixture and follows the flat path.
  const isSplitSubtask = typeof task.taskKind === 'string' && task.taskKind.startsWith('diag_');
  let ingressTask = task;
  if (isSplitSubtask) {
    const parentRef = typeof task.inputRef === 'string' ? task.inputRef : '';
    const parent = parentRef.length > 0 ? await stateManager.getTask(parentRef) : null;
    if (parent === null || parent.taskKind !== 'diagnostician' || parentRef !== task.inputRef || parent.status !== 'succeeded') {
      return { ok: false, reason: 'diagnosis_lineage_inconsistent', nextAction: 'the router subtask does not resolve to a succeeded diagnostician parent; re-run the diagnosis before intake' };
    }
    ingressTask = parent;
  } else if (typeof task.taskKind === 'string' && task.taskKind !== 'diagnostician') {
    return { ok: false, reason: 'diagnosis_lineage_inconsistent', nextAction: `candidate task kind '${task.taskKind}' is not a diagnostician task or split stage; re-run the diagnosis` };
  }
  if (missingBehaviorProof(ingressTask, stateManager.workspaceDir)) {
    return { ok: false, reason: 'target_identity_unverified', nextAction: 'Wait for independently verified behavior evidence.' };
  }
  const independent = resolvePersistedBehaviorTarget(ingressTask, stateManager.workspaceDir).status === 'unverified';
  const facts = validatePersistedIngressFacts(ingressTask.diagnosticJson);
  const reentry = independent && facts.errorCode === null
    ? { ...facts, evidenceCount: 0, correctionEvidence: isOwnerManualCorrectionEvidence(facts.correctionEvidence) ? facts.correctionEvidence : undefined }
    : facts;
  if (reentry.errorCode !== null) {
    return { ok: false, reason: reentry.errorCode, nextAction: 'the persisted diagnosis payload is unusable; re-run the diagnosis before intake' };
  }
  // PRI-1283 R2 — admission's LAST authorization re-verification. The
  // ingress evidence (task input) AND every candidate's own diagnostic output
  // evidence are re-checked against the LATEST consent state right before any
  // admission verdict is computed or persisted. Governed-but-unauthorized
  // material refuses the intake (fail closed); the R3 sweep cleans the
  // persisted copies so a re-run sees empty, not revoked, evidence.
  const authorization = input.sourceMaterialAuthorization ?? denyAllSourceMaterialAuthorization;
  {
    let ingressPayload: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(ingressTask.diagnosticJson ?? '{}');
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(parsed)) record[key] = value;
        ingressPayload = record;
      }
    } catch {
      ingressPayload = null;
    }
    const ingressEvidence: unknown = independent ? [] : ingressPayload?.evidence;
    const ingressRefs = Array.isArray(ingressEvidence)
      ? ingressEvidence.map((entry) => (typeof entry === 'object' && entry !== null && !Array.isArray(entry) && typeof (entry as { sourceRef?: unknown }).sourceRef === 'string' ? (entry as { sourceRef: string }).sourceRef : ''))
      : [];
    const ingressBlocked = findUnauthorizedSourceRef(ingressRefs, authorization);
    if (ingressBlocked !== null) {
      return {
        ok: false,
        reason: `source_authorization_revoked:${ingressBlocked.reason}`,
        nextAction: `ingress evidence sourceRef '${ingressBlocked.sourceRef}' (host ${ingressBlocked.hostKind ?? 'unknown'}) is no longer authorized; run 'pd consent sweep-revoked --apply' and re-run the diagnosis before intake`,
      };
    }
    // PRI-1283 review round 2 (directive D2): the ingress ORIGIN is the
    // durable source attribution. After the R3 sweep removes the revoked
    // evidence excerpts, `painIngress.origin` (kept by the sweep) is what
    // still identifies the candidate's material as originating from a host
    // whose consent is no longer granted — such a diagnosis must never re-
    // enter internalization or downstream model stages, no matter how old its
    // admission verdict is. `origin.kind === 'owner_manual'` (explicit Owner
    // submission) is an Owner act and stays allowed (directive B).
    const ingressOriginNested: unknown = ingressPayload !== null && isRecord(ingressPayload.painIngress)
      ? ingressPayload.painIngress.origin
      : undefined;
    const ingressOrigin = isRecord(ingressOriginNested) ? ingressOriginNested : null;
    const painIngress = ingressPayload !== null && isRecord(ingressPayload.painIngress)
      ? ingressPayload.painIngress
      : null;
    const ingressCorrelation = painIngress !== null && isRecord(painIngress.correlation)
      ? painIngress.correlation
      : null;
    const sourceRevocation = ingressPayload !== null && isRecord(ingressPayload.sourceRevocation)
      ? ingressPayload.sourceRevocation
      : null;
    const codexRevocationTombstone = sourceRevocation !== null && isRecord(sourceRevocation.codex);
    const codexEvidenceRevoked = painIngress !== null
      && isRecord(painIngress.evidenceClass)
      && painIngress.evidenceClass.status === 'unavailable'
      && painIngress.evidenceClass.reason === 'source_revoked';
    const correctionIsOwnerManual = isOwnerManualCorrectionEvidence(ingressPayload?.correctionEvidence);
    const isCodexIngress = ingressPayload?.hostKind === 'codex' || ingressCorrelation?.hostKind === 'codex';
    const agentDerivedCodexIngress = isCodexIngress
      && !correctionIsOwnerManual
      && (
        ingressOrigin?.kind === 'agent_assisted'
        || (ingressOrigin?.kind === 'owner_manual' && ingressOrigin.channel === 'codex_explicit_agent')
        || codexRevocationTombstone
        || codexEvidenceRevoked
      );
    if (agentDerivedCodexIngress) {
      // The sweep tombstone is irreversible for this persisted payload. A
      // later grant authorizes NEW material; it cannot revive purged wording.
      if (codexRevocationTombstone || codexEvidenceRevoked) {
        return {
          ok: false,
          reason: 'source_authorization_revoked:agent_assisted_source_revoked',
          nextAction: 'this Agent-derived Codex correction was purged after source revocation; re-grant does not revive the old payload. Re-register from a newly authorized Owner turn',
        };
      }
      if (!authorization.isHostSourceMaterialAuthorized('codex').authorized) {
        return {
          ok: false,
          reason: 'source_authorization_revoked:ingress_origin_host_codex',
          nextAction: 'the Agent-derived Codex correction is no longer authorized; run the revocation sweep and create a new diagnosis from a newly authorized Owner turn',
        };
      }
    }
    if (ingressOrigin !== null && ingressOrigin.kind === 'automatic_hook' && typeof ingressOrigin.source === 'string') {
      const sourcePrefix = ingressOrigin.source.split(':')[0] ?? '';
      if ((sourcePrefix === 'codex' || sourcePrefix === 'workbuddy')
        && !authorization.isHostSourceMaterialAuthorized(sourcePrefix).authorized) {
        return {
          ok: false,
          reason: `source_authorization_revoked:ingress_origin_host_${sourcePrefix}`,
          nextAction: `the diagnosis material originates from host '${sourcePrefix}' whose conversation-ingestion consent is no longer granted; intake is refused (the R3 sweep keeps this attribution even after excerpts are purged)`,
        };
      }
    }
    const correctionBlockedByChannel = (() => {
      const correction = reentry.correctionEvidence;
      if (correction === undefined) return false;
      const channel = typeof (correction as { channel?: unknown }).channel === 'string' ? (correction as { channel: string }).channel : '';
      // PRI-1283 review round 3 (owner_manual ruling): credibly
      // Owner-authored statements — a direct Owner channel, or an
      // agent-assisted channel with a bound Owner confirmation record —
      // are Owner acts: not governed by the conversation-ingestion consent
      // ledger, surviving a revocation. An unconfirmed codex_explicit_agent
      // record is Agent-derived and stays governed below.
      if (isOwnerManualCorrectionEvidence(correction)) return false;
      const ingressHost = typeof ingressPayload?.hostKind === 'string' ? ingressPayload.hostKind : '';
      if (channel.startsWith('codex')) return !authorization.isHostSourceMaterialAuthorized('codex').authorized;
      if (channel.startsWith('workbuddy')) return !authorization.isHostSourceMaterialAuthorized('workbuddy').authorized;
      if (channel.length === 0 && (ingressHost === 'codex' || ingressHost === 'workbuddy')) {
        return !authorization.isHostSourceMaterialAuthorized(ingressHost).authorized;
      }
      return false;
    })();
    if (correctionBlockedByChannel) {
      return {
        ok: false,
        reason: 'source_authorization_revoked:correction_evidence',
        nextAction: 'the correction evidence originates from a host whose consent is no longer granted; run the revocation sweep and re-run the diagnosis before intake',
      };
    }
  }
  const ownerStatementPresent = isOwnerStatementEvidence(reentry.correctionEvidence);
  const candidates = (await stateManager.getCandidatesByTaskId(ingressTask.taskId))
    .filter((candidate) => candidateIds.includes(candidate.candidateId))
    .filter((candidate) => candidate.taskId === input.taskId || candidate.taskId === ingressTask.taskId);
  if (candidates.length !== candidateIds.length) {
    return { ok: false, reason: 'diagnosis_lineage_inconsistent', nextAction: 'requested candidates do not resolve through the validated diagnosis lineage; re-run the diagnosis' };
  }

  /**
   * SPEC review round-4 P1 (round binding): the diagnostic output is resolved
   * PER CANDIDATE from that candidate's OWN `source_run_id`, cross-checked
   * against its `artifact_id` + `task_id`. The previous shape picked the first
   * parseable run by reverse task order and evaluated EVERY candidate against
   * that one shared output, so a later round (r2) silently rewrote an earlier
   * round's (r1) admission basis — confidence, evidence count and material
   * fingerprint all came from the wrong diagnosis.
   *
   * Fail-closed (rc-3/rc-9): a missing run row, a non-succeeded run, a
   * run/task mismatch, an artifact that belongs to a different run, or an
   * unparseable owning output refuses the candidate. It NEVER falls back to
   * another historical successful run of the same task — substituting a
   * different round's material is the exact defect being closed.
   */
  // Resolve EVERY candidate's own round BEFORE any evaluation, so a single
  // unresolved round refuses the whole call with zero writes instead of
  // partially persisting a mixed-round admission set.
  const resolvedRounds = new Map<string, Extract<CandidateRunResolution, { ok: true }>>();
  for (const candidate of candidates) {
    const resolved = await resolveCandidateRunOutput(stateManager, candidate);
    if (!resolved.ok) {
      return {
        ok: false,
        reason: 'candidate_diagnosis_round_unresolved',
        nextAction: `candidate ${candidate.candidateId} does not resolve to its own diagnosis run output (${resolved.reason}); re-run the diagnosis for this round before intake`,
      };
    }
    resolvedRounds.set(candidate.candidateId, resolved);
  }

  // PRI-1319: the parent task's own lineage ids for claim-aware classification
  // (evidence citing the diagnosis itself is lineage metadata, not behavior
  // evidence), re-read from the SAME persisted payload the gate evaluates.
  let parentRunIds: string[];
  try {
    parentRunIds = (await stateManager.getRunsByTask(ingressTask.taskId)).map((run: { runId: string }) => run.runId);
  } catch {
    parentRunIds = [];
  }

  const decisions = new Map<string, { decision: AdmissionDecision; reason: string; nextAction: string }>();
  const evaluatedAt = new Date().toISOString();
  const assessmentsByCandidate = new Map<string, ClaimAwareEvidenceAssessment>();
  for (const candidate of candidates) {
    const round = resolvedRounds.get(candidate.candidateId);
    if (round === undefined) continue;
    const {output} = round;
    // PRI-1283 R2: the candidate's OWN output evidence gets the final check
    // (its notes quote source material resolved from this very run).
    const outputBlocked = findUnauthorizedSourceRef(
      Array.isArray(output.evidence) ? output.evidence.map((entry) => entry.sourceRef) : [],
      authorization,
    );
    if (outputBlocked !== null) {
      return {
        ok: false,
        reason: `source_authorization_revoked:${outputBlocked.reason}`,
        nextAction: `candidate ${candidate.candidateId} output evidence sourceRef '${outputBlocked.sourceRef}' is no longer authorized; intake is refused (PRI-1283 R2)`,
      };
    }
    const evidenceAssessment = buildClaimAssessmentForAdmission({
      diagnosticJson: independent ? undefined : ingressTask.diagnosticJson,
      outputEvidence: Array.isArray(output.evidence) ? output.evidence : [],
      correctionEvidence: reentry.correctionEvidence,
      provenance: reentry.provenance,
      selfRefs: [ingressTask.taskId, ...parentRunIds, candidate.taskId, round.sourceRunId],
    });
    assessmentsByCandidate.set(candidate.candidateId, evidenceAssessment);
    // The fingerprint is computed from THIS candidate's own material, so two
    // rounds never collide on the same idempotency key.
    const materialFingerprint = fingerprintMaterial([
      JSON.stringify(output),
      reentry.provenance,
      String(reentry.evidenceCount),
      ownerStatementPresent && reentry.correctionEvidence ? fingerprintStatement(reentry.correctionEvidence.text) : 'no-owner-statement',
      round.sourceRunId,
      candidate.candidateId,
    ]);
    const [admission] = evaluateCandidateAdmissions([candidate], output, {
      provenance: reentry.provenance,
      inputEvidenceCount: reentry.evidenceCount,
      ...(ownerStatementPresent ? { ownerStatementPresent } : {}),
      evidenceAssessment,
    });
    if (admission === undefined) continue;
    decisions.set(candidate.candidateId, {
      decision: admission.admission.decision,
      reason: admission.admission.reason,
      nextAction: admission.admission.nextAction,
    });
    // Preview mode: the verdict is computed from the same material fingerprint,
    // but nothing is appended — a dry-run leaves no admission version behind.
    if (input.persist === false) continue;
    const persisted = await stateManager.appendAdmissionEvaluation(candidate.candidateId, {
      evaluationId: `ae_${fingerprintMaterial([candidate.candidateId, materialFingerprint, ADMISSION_POLICY_VERSION]).slice(0, 16)}`,
      decision: admission.admission.decision,
      reason: admission.admission.reason,
      nextAction: admission.admission.nextAction,
      evaluatedAt,
      policyVersion: ADMISSION_POLICY_VERSION,
      provenance: reentry.provenance,
      inputEvidenceCount: reentry.evidenceCount,
      ownerStatementPresent,
      recommendationKind: candidate.rawRecommendationKind,
      confidence: output.confidence,
      materialFingerprint,
      materialSummary: {
        inputEvidenceCount: reentry.evidenceCount,
        outputEvidenceCount: output.evidence.length,
        ownerStatementPresent,
        ...(ownerStatementPresent && reentry.correctionEvidence ? { statementFingerprint: fingerprintStatement(reentry.correctionEvidence.text) } : {}),
      },
      // PRI-1319 (SPEC §5.4): persist the full check trail + compact claim
      // assessment on revalidation too, so Owner Review sees the same trail
      // whichever path produced the evaluation.
      ...(admission.admission.checks !== undefined ? { checks: admission.admission.checks } : {}),
      ...(assessmentsByCandidate.get(candidate.candidateId) !== undefined
        ? { claimAssessment: assessmentsByCandidate.get(candidate.candidateId)?.summary }
        : {}),
    });
    if (persisted.status === 'refused') {
      return { ok: false, reason: `admission_persistence_failed:${persisted.reason}`, nextAction: 'inspect state.db principle_candidates; the evaluation was not saved and intake is blocked' };
    }
  }
  return { ok: true, decisions };
}

export class PainSignalBridge {
  private readonly stateManager: RuntimeStateManager;
  private readonly runner: DiagnosticianRunnerLike;
  private readonly intakeService: CandidateIntakeService;
  private readonly ledgerAdapter: LedgerAdapter;
  private readonly owner: string;
  private readonly autoIntakeEnabled: boolean;
  private readonly diagnosisPersistenceEnabled: boolean;
  private readonly fullPipelinePromptSeeds: boolean;
  private readonly workspaceDir: string | undefined;
  private readonly eventEmitter?: PainSignalBridgeOptions['eventEmitter'];
  private readonly ownedResources: readonly { close: () => void | Promise<void> }[];
  /** Bridge-level operations in flight (see trackOperation / disposeWhenIdle). */
  private activeOperations = 0;
  // Each scoped factory caller owns its own idempotent release closure.
  private outstandingFactoryBorrows = 0;
  private disposeRequested = false;
  private disposed = false;
  private closePromise: Promise<void> | undefined;
  private retirementPromise: Promise<boolean> | undefined;
  private notifyIdle: (() => void) | undefined;
  private readonly capabilityDisabled: PainSignalBridgeOptions['capabilityDisabled'];
  private readonly isAutoPainSubmissionAuthorized: PainSignalBridgeOptions['isAutoPainSubmissionAuthorized'];
  private readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;

  constructor(opts: PainSignalBridgeOptions) {
    this.stateManager = opts.stateManager;
    this.runner = opts.runner;
    this.intakeService = opts.intakeService;
    this.ledgerAdapter = opts.ledgerAdapter;
    this.owner = opts.owner ?? 'pain-signal-bridge';
    this.autoIntakeEnabled = opts.autoIntakeEnabled ?? true;
    this.diagnosisPersistenceEnabled = opts.diagnosisPersistenceEnabled ?? false;
    this.fullPipelinePromptSeeds = opts.fullPipelinePromptSeeds ?? false;
    this.workspaceDir = opts.workspaceDir;
    // Telemetry is an observer (SPEC-PD-PIPELINE-SPINE-001 review round 2,
    // P1-2): a throwing sink must never abort post-processing. Uncontained,
    // the throw left a seeded task unconsumed and the rest of the batch
    // unprocessed. Normal emissions are unchanged; only the throw is
    // contained, at the single point where the emitter enters the bridge.
    this.eventEmitter = opts.eventEmitter === undefined
      ? undefined
      : {
          emitTelemetry: (event: Parameters<NonNullable<PainSignalBridgeOptions['eventEmitter']>['emitTelemetry']>[0]) => {
            try {
              opts.eventEmitter?.emitTelemetry(event);
            } catch {
              // the sink is broken; the core state writes stay authoritative
            }
          },
        };
    this.ownedResources = opts.ownedResources ?? [];
    this.capabilityDisabled = opts.capabilityDisabled;
    this.isAutoPainSubmissionAuthorized = opts.isAutoPainSubmissionAuthorized;
    this.sourceMaterialAuthorization = opts.sourceMaterialAuthorization;
  }

  /**
   * SPEC §9.6: automatic_hook provenance requires the Workspace's explicit
   * automatic_pain_submission authorization — checked lazily so Owner
   * revocation takes effect on the very next call. Fail-closed when no
   * probe is wired.
   */
  private autoPainUnauthorized(): boolean {
    return !(this.isAutoPainSubmissionAuthorized?.() ?? false);
  }

  /**
   * PRI-638 P1-A: the unified disabled outcome. `status: 'failed'` is kept
   * (existing RunnerResult vocabulary) but carries `capability_missing` +
   * `nextAction`, so no caller can mistake it for a provider/runtime fault.
   */
  private disabledResult(input: { painId: string; taskId: string }): PainSignalBridgeResult {
    return {
      status: 'failed',
      painId: input.painId,
      taskId: input.taskId,
      candidateIds: [],
      ledgerEntryIds: [],
      errorCategory: 'capability_missing',
      message: this.capabilityDisabled?.reason ?? 'Diagnostician capability is disabled by Owner configuration',
      nextAction: this.capabilityDisabled?.nextAction,
    };
  }

  /**
   * PRI-624: release every handle this bridge holds (state manager + the
   * factory-owned connection). Callers that keep the cached bridge (plugin
   * host process) may skip this; per-cycle workers MUST dispose to avoid
   * pinning the workspace SQLite files.
   */
  /**
   * SPEC-CODEX-PAIN-CLOSURE-001 CR-05 (SPEC §9.1): continue the post-processing
   * of a SUCCEEDED diagnosis whose candidates never finished admission /
   * intake / seeding (crash between router `markTaskSucceeded` and this
   * bridge's post-processing, intake/seed exceptions, consumed-but-unseeded
   * orphans, pre-CR-03 rows with no persisted disposition).
   *
   * Hard guarantees:
   *   - NEVER re-runs the diagnosis LLM (materials come from the persisted
   *     run output + diagnosticJson);
   *   - idempotent (Ledger writes dedup via existsForCandidate, seeds dedup
   *     via findExistingDreamerTask, admission appends dedup by material
   *     fingerprint);
   *   - bounded (candidates whose processing state is terminal — complete /
   *     awaiting_owner / exhausted — are skipped and reported, not rescanned);
   *   - read/CLI paths never call this; only the worker continuation does.
   */
  private async resumeSucceededDiagnosisPostProcessingInner(input: { taskId: string }): Promise<{
    status: 'resumed' | 'not_applicable' | 'blocked';
    reason?: string;
    nextAction?: string;
    result?: PainSignalBridgeResult;
    processedCandidateIds?: string[];
    skipped?: { candidateId: string; reason: string }[];
    remainingCount?: number;
  }> {
    const task = await this.stateManager.getTask(input.taskId);
    if (task === null) return { status: 'not_applicable', reason: 'task_missing' };
    if (task.status !== 'succeeded') return { status: 'not_applicable', reason: `task_not_succeeded:${task.status}` };

    if (missingBehaviorProof(task, this.stateManager.workspaceDir ?? this.workspaceDir)) {
      return { status: 'blocked', reason: 'target_identity_unverified' };
    }
    const candidates = await this.stateManager.getCandidatesByTaskId(input.taskId);
    if (candidates.length === 0) return { status: 'not_applicable', reason: 'no_candidates' };

    // Reconstruct the persisted diagnosis materials (output + ingress facts +
    // correction evidence) — exactly what a fresh post-processing round sees.
    const reentry = validatePersistedIngressFacts(task.diagnosticJson);
    // SPEC §9.6: post-processing resume is an automatic_hook recovery path —
    // honor the same Workspace authorization; a blocked resume keeps the
    // backlog scannable for the next cycle instead of consuming budget.
    if (reentry.errorCode === null && reentry.provenance === 'automatic_hook'
        && this.autoPainUnauthorized()) {
      return { status: 'blocked', reason: 'auto_pain_unauthorized', nextAction: 'enable features.automatic_pain_submission in this workspace .pd/config.yaml to resume automatic_hook post-processing' };
    }
    if (reentry.errorCode !== null) {
      // SPEC §9.2 (review round-3 P1):确定无效材料不得每周期反复占预算。每个
      // 候选持久化一条 needs_evidence 处置（材料不可解析）+ exhausted 终态，
      // backlog 不再返回；原因与恢复入口（修复诊断）可查、可恢复。
      const blockedAt = new Date().toISOString();
      for (const candidate of candidates) {
        try {
          await this.withCandidateCoordination(candidate.candidateId, async () => {
            if (await this.automaticProcessingProtected(candidate.candidateId, true)) return;
            const appended = await this.stateManager.appendAdmissionEvaluation(candidate.candidateId, {
              evaluationId: `ae_blocked_${fingerprintMaterial([candidate.candidateId, reentry.errorCode]).slice(0, 16)}`,
              decision: 'needs_evidence',
              reason: `diagnostic_material_unusable:${reentry.errorCode}`,
              nextAction: 'repair or re-run the diagnosis via the supported CLI command; the candidate resumes automatically afterwards',
              evaluatedAt: blockedAt,
              policyVersion: ADMISSION_POLICY_VERSION,
              provenance: 'automatic_hook',
              inputEvidenceCount: 0,
              ownerStatementPresent: false,
              recommendationKind: candidate.rawRecommendationKind,
              confidence: null,
              materialFingerprint: fingerprintMaterial(['unusable', reentry.errorCode]),
              materialSummary: { inputEvidenceCount: 0, outputEvidenceCount: 0, ownerStatementPresent: false },
            });
            if (appended.status === 'refused') return;
            await this.stateManager.updateAdmissionProcessing(candidate.candidateId, {
              state: 'exhausted',
              attempts: MAX_POST_PROCESSING_ATTEMPTS,
              blockedReason: `diagnostic_material_unusable:${reentry.errorCode}`,
            });
          });
        } catch {
          // persistence of the terminal state itself failed → stay scannable
          // (rc-9: the next cycle retries this bookkeeping)
        }
      }
      return { status: 'blocked', reason: reentry.errorCode, nextAction: 'the persisted diagnosis payload is unusable; repair or re-run the diagnosis via the supported CLI command (candidates recorded terminal manual_action_required states)' };
    }
    const runs = await this.stateManager.getRunsByTask(input.taskId);
    let output: DiagnosticianOutputV2 | undefined;
    const parseV2 = (payload: string | undefined | null): DiagnosticianOutputV2 | undefined => {
      if (typeof payload !== 'string' || payload.length === 0) return undefined;
      try {
        const parsedOutput: unknown = JSON.parse(payload);
        return Value.Check(DiagnosticianOutputV2Schema, parsedOutput) ? parsedOutput : undefined;
      } catch {
        return undefined;
      }
    };
    // SPEC §9.1 (review P1): the split pipeline commits candidates from the
    // diag_router SUBTASK — the router's latest run output is the authoritative
    // diagnostician output for continuation. The parent task's own run output
    // is only a fallback for legacy flat pipelines (never a cache bypass: both
    // sources are validated DiagnosticianOutputV2 persisted by the real run;
    // a retired V1 payload fails the check and is never silently accepted).
    const routerRuns = await this.stateManager.getRunsByTask(`diag_router-${input.taskId}`);
    for (let i = routerRuns.length - 1; i >= 0 && output === undefined; i -= 1) {
      output = parseV2(routerRuns[i]?.outputPayload);
    }
    if (output === undefined) {
      const latestRun = runs.at(-1);
      output = parseV2(latestRun?.outputPayload);
    }

    // Skip candidates whose processing domain says the work is finished or
    // blocked-with-budget-spent; they stay visible in `skipped`.
    const skipped: { candidateId: string; reason: string }[] = [];
    const eligible: typeof candidates = [];
    for (const candidate of candidates) {
      const admission = await this.stateManager.getAdmissionDocument(candidate.candidateId);
      if (!admission.ok) {
        skipped.push({ candidateId: candidate.candidateId, reason: `admission_document_unreadable:${admission.reason}` });
        continue;
      }
      const processingState = admission.document?.processing?.state;
      if (processingState === 'complete' || processingState === 'awaiting_owner' || processingState === 'exhausted') {
        // A raw-kind repair is not itself Owner authorization to resume. Only
        // the explicit audited recovery transition may move this row from
        // awaiting_owner to the existing in_progress worker backlog.
        skipped.push({ candidateId: candidate.candidateId, reason: `processing_${processingState}` });
        continue;
      }
      eligible.push(candidate);
    }
    if (eligible.length === 0) {
      return { status: 'not_applicable', reason: 'no_eligible_candidates', skipped, remainingCount: 0 };
    }

    const result = await this.onDiagnosisComplete({
      taskId: input.taskId,
      diagnosticianOutput: output,
      painId: typeof task.inputRef === 'string' && task.inputRef.length > 0 ? task.inputRef : `diagnosis-source:${input.taskId}`,
      provenance: reentry.provenance,
      inputEvidenceCount: reentry.evidenceCount,
      candidateIds: eligible.map((candidate) => candidate.candidateId),
      ...(reentry.correctionEvidence !== undefined ? { correctionEvidence: reentry.correctionEvidence } : {}),
    });
    return {
      status: 'resumed',
      result,
      processedCandidateIds: result.candidateIds,
      skipped,
      remainingCount: 0,
    };
  }

  async dispose(): Promise<void> {
    // Direct owners use dispose; the factory retires shared bridges via
    // disposeWhenIdle. Concurrent close callers share the actual close.
    this.closePromise ??= (async () => {
      this.disposed = true;
      for (const resource of this.ownedResources) {
        try { await resource.close(); } catch { /* best-effort cleanup */ }
      }
      await this.stateManager.close();
    })();
    return this.closePromise;
  }

  /** Acquire a distinct factory borrow; only its owner can release it. */
  retainFactoryBorrow(): () => Promise<void> {
    if (this.disposed || this.disposeRequested) throw new Error('Cannot borrow a retired PainSignalBridge');
    this.outstandingFactoryBorrows += 1;
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      this.outstandingFactoryBorrows -= 1;
      await this.notifyRetirementIfIdle();
    };
  }

  private async notifyRetirementIfIdle(): Promise<void> {
    if (this.activeOperations === 0 && this.outstandingFactoryBorrows === 0 && this.disposeRequested) {
      const notify = this.notifyIdle;
      this.notifyIdle = undefined;
      notify?.();
      await this.retirementPromise?.catch(() => undefined);
    }
  }

  private async trackOperation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new Error('PainSignalBridge has been disposed');
    this.activeOperations += 1;
    try {
      return await operation();
    } finally {
      this.activeOperations -= 1;
      await this.notifyRetirementIfIdle();
    }
  }

  /** Retire once; resolve only after every borrower and operation has drained. */
  async disposeWhenIdle(): Promise<boolean> {
    if (this.retirementPromise === undefined) {
      this.disposeRequested = true;
      this.retirementPromise = (async () => {
        if (this.activeOperations > 0 || this.outstandingFactoryBorrows > 0) {
          await new Promise<void>((resolve) => { this.notifyIdle = resolve; });
        }
        await this.dispose();
        return true;
      })();
    }
    return this.retirementPromise;
  }

  async resumeSucceededDiagnosisPostProcessing(input: { taskId: string }): ReturnType<PainSignalBridge['resumeSucceededDiagnosisPostProcessingInner']> {
    return this.trackOperation(() => this.resumeSucceededDiagnosisPostProcessingInner(input));
  }

  async onPainDetected(data: PainDetectedData): Promise<PainSignalBridgeResult> {
    return this.trackOperation(() => this.onPainDetectedInner(data));
  }

  async executePendingDiagnosis(input: {
    taskId: string;
    provenance?: PainProvenance;
  }): Promise<PainSignalBridgeResult> {
    return this.trackOperation(() => this.executePendingDiagnosisInner(input));
  }

  private emitAdmissionEvent(
    candidateId: string,
    admission: { decision: AdmissionDecision; reason: string; nextAction: string },
  ): void {
    if (!this.eventEmitter) return;
    this.eventEmitter.emitTelemetry({
      eventType: 'candidate_admission_decision',
      traceId: candidateId,
      timestamp: new Date().toISOString(),
      payload: { decision: admission.decision, reason: admission.reason, nextAction: admission.nextAction },
    });
  }

  /**
   * Submit a pain signal without running diagnosis.
   * Creates the task as 'pending' for later execution by orchestrator wakeOnce/recovery-sweep.
   * Returns the taskId for progress tracking.
   * PRI-369: async pain-record CLI — fire-and-forget submission.
   */
  async submitPainSignal(data: PainDetectedData): Promise<{ taskId: string }> {
    return this.trackOperation(() => persistPendingPainSignal(this.stateManager, data, this.workspaceDir));
  }

  private async onPainDetectedInner(data: PainDetectedData): Promise<PainSignalBridgeResult> {
    const { painId } = data;
    const taskId = data.taskId ?? createDiagnosticianTaskId(painId);
    const provenance = data.provenance ?? inferProvenance(data);

    // SPEC §9.6: entry-level authorization for B-class automatic Pain —
    // before ANY task I/O. This precedes the capabilityDisabled ensure (a
    // disabled bridge must not create tasks for unauthorized signals), the
    // empty-evidence short-circuit (authorization is not delegated to
    // `evidence=[]`), and every existing-task path (an unauthorized signal
    // must never reset, re-lease or re-trigger a task that already exists).
    if (provenance === 'automatic_hook' && this.autoPainUnauthorized()) {
      return {
        status: 'skipped',
        painId,
        taskId,
        candidateIds: [],
        ledgerEntryIds: [],
        message: 'auto_pain_unauthorized',
      };
    }

    // PRI-638 P1-A: while the Owner has disabled the Diagnostician, this call
    // only ENSURES a durable diagnosis task exists for new Pain. It must NOT
    // reuse the re-trigger semantics below — an existing retry_wait / failed /
    // needs_human_review task keeps its status, attemptCount, lastError and
    // lease untouched (durable history preserved, retry budget preserved), and
    // the disabled runner is never invoked (provider calls stay 0).
    if (this.capabilityDisabled !== undefined) {
      const existing = await this.stateManager.getTask(taskId);
      if (existing === null) {
        await this.submitPainSignal(data);
      } else if (existing.status === 'succeeded') {
        return this.buildExistingResult({ painId, taskId });
      }
      return this.disabledResult({ painId, taskId });
    }

    // Check for existing task FIRST — idempotency takes priority over short-circuit
    const existingTask = await this.stateManager.getTask(taskId);

    // PRI-345: short-circuit before any I/O when input evidence is empty
    // and source is not owner-initiated (manual/pain/skill:pain).
    // Zero side effects: no task creation, no runner call, no ledger writes.
    // IMPORTANT: Only short-circuit when there is NO existing task — idempotency must work.
    if (!existingTask && !isOwnerStatementEvidence(data.correctionEvidence)
        && shouldShortCircuitEmptyEvidence(data.evidence?.length ?? 0, data.source)) {
      return {
        status: 'skipped',
        painId,
        taskId,
        candidateIds: [],
        ledgerEntryIds: [],
        message: 'short_circuited: input evidence empty; re-trigger after evidence collected',
      };
    }

    if (existingTask) {
      const { status, leaseExpiresAt } = existingTask;
      const LEASE_TTL_MS = 300_000;
      const leaseExpired = leaseExpiresAt && (Date.now() - new Date(leaseExpiresAt).getTime()) > LEASE_TTL_MS;
      if (status === 'succeeded') {
        return this.buildExistingResult({ painId, taskId });
      }
      if (status === 'leased' && !leaseExpired) {
        return {
          status: 'skipped',
          painId,
          taskId,
          candidateIds: [],
          ledgerEntryIds: [],
          message: 'Task is already leased',
        };
      }
      if (status === 'needs_human_review') {
        return {
          status: 'skipped',
          painId,
          taskId,
          candidateIds: [],
          ledgerEntryIds: [],
          message: 'Task requires human review',
        };
      }
      if (status === 'leased' && leaseExpired) {
        // fall through
      } else {
        await this.stateManager.updateTask(taskId, {
          status: 'pending',
          attemptCount: 0,
          lastError: null,
          resultRef: null,
        }, { transitionAuthority: 'pain_retrigger' });
      }
    } else {
      const diagnosticJson = buildDiagnosticJson(data, this.workspaceDir);
      await this.stateManager.createTask({
        taskId,
        taskKind: 'diagnostician',
        inputRef: painId,
        status: 'pending',
        attemptCount: 0,
        maxAttempts: 3,
        diagnosticJson,
      });
    }

    const result = await this.runner.run(taskId);

    if (result.status !== 'succeeded') {
      // PRI-638: the task is deliberately left in its prior state (pending /
      // retry_wait) with its attemptCount untouched. A capability-disabled run
      // is not a failed attempt, so it must never consume LLM retry budget.
      return {
        status: result.status === 'retried' ? 'retried' : 'failed',
        painId,
        taskId,
        runnerStatus: result.status,
        candidateIds: [],
        ledgerEntryIds: [],
        errorCategory: result.errorCategory,
        message: result.failureReason,
        ...(result.nextAction !== undefined ? { nextAction: result.nextAction } : {}),
      };
    }

    return this.onDiagnosisComplete({
      taskId,
      diagnosticianOutput: result.output,
      painId,
      provenance,
      inputEvidenceCount: data.evidence?.length ?? 0,
      ...(data.correctionEvidence !== undefined ? { correctionEvidence: data.correctionEvidence } : {}),
    });
  }

  /**
   * PRI-624 (Codex Closure Slice C): execute one already-submitted
   * Diagnostician task — the async counterpart of `submitPainSignal`. A
   * worker (Companion) or CLI uses this to advance a task that Slice B
   * admission enqueued without running an LLM in the hook.
   *
   * Unlike `onPainDetected` this NEVER resets task state: a worker retry
   * loop must preserve the retry budget (attemptCount/maxAttempts) exactly
   * like the peer-runner consumers do. The lease is acquired inside
   * `runner.run` via the existing Runtime lease manager.
   *
   * Eligibility: 'pending', or 'retry_wait' whose backoff deadline
   * (lease_expires_at) has elapsed (isRetryWaitBackoffElapsed — the same
   * guard wakeOnce applies). 'leased' is skipped — the existing lease wins;
   * expired leases are the recovery sweep's job, not ours. 'succeeded'
   * returns the existing result (idempotent). 'failed' /
   * 'needs_human_review' are skipped: terminal states need explicit
   * Owner/manual action, never silent worker retries.
   */
  private async executePendingDiagnosisInner(input: {
    taskId: string;
    /**
     * @deprecated PRI-642 SPEC §9: re-entry reads the provenance from the
     * persisted task payload; a caller-supplied value no longer overrides
     * it (no host-binding defaults, single authority).
     */
    provenance?: PainProvenance;
  }): Promise<PainSignalBridgeResult> {
    const { taskId } = input;
    // PRI-638 P1-A: on a capability-disabled bridge execution is paused, never
    // failed. The task keeps its exact durable state (including retry budget);
    // no runner invocation, so provider calls stay 0. Callers should normally
    // gate on the canonical capability before reaching here (Codex worker
    // does), this is the defensive seam.
    if (this.capabilityDisabled !== undefined) {
      const task = await this.stateManager.getTask(taskId);
      if (task === null) {
        return { status: 'failed', painId: '', taskId, candidateIds: [], ledgerEntryIds: [], errorCategory: 'input_invalid', message: 'task_not_found' };
      }
      const painId = typeof task.inputRef === 'string' && task.inputRef.length > 0 ? task.inputRef : taskId;
      if (task.status === 'succeeded') {
        return this.buildExistingResult({ painId, taskId });
      }
      return this.disabledResult({ painId, taskId });
    }
    const task = await this.stateManager.getTask(taskId);
    if (task === null) {
      return { status: 'failed', painId: '', taskId, candidateIds: [], ledgerEntryIds: [], errorCategory: 'input_invalid', message: 'task_not_found' };
    }
    const painId = typeof task.inputRef === 'string' && task.inputRef.length > 0 ? task.inputRef : taskId;
    if (task.status === 'succeeded') {
      return this.buildExistingResult({ painId, taskId });
    }
    if (task.status === 'leased') {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'task_already_leased' };
    }
    if (task.status === 'failed' || task.status === 'needs_human_review') {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: `task_${task.status}` };
    }
    if (!isRetryWaitBackoffElapsed(task.status, task.leaseExpiresAt)) {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'retry_wait_pending' };
    }

    // PRI-1274 (B1 / P1-3): a task explicitly waiting for its target turn's
    // text is not admissible yet — neither the worker's picker (SQL gate) nor
    // a manual run may diagnose it on OTHER turns' text. The worker
    // reconcile flips the disposition once the authorized target evidence
    // exists; until then this is a skip, never a failure.
    const recoveryState = readRecoveryState(task.diagnosticJson);
    if (recoveryState === 'waiting_for_target_evidence') {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'target_evidence_pending' };
    }
    // Consent-blocked tasks are not worker-reconciled: only a newly authorized
    // target turn may replace the denied source material.
    if (recoveryState === 'blocked_by_source_material_consent') {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'target_evidence_blocked_by_consent' };
    }

    if (recoveryState === 'waiting_for_receipt' || missingBehaviorProof(task, this.stateManager.workspaceDir ?? this.workspaceDir)) {
      return { status: 'skipped', painId, taskId, candidateIds: [], ledgerEntryIds: [], message: 'target_identity_unverified' };
    }

    // PRI-642 SPEC §9: re-entry validates the persisted rev-2 facts BEFORE
    // any LLM run — the payload is the authority for provenance/correlation
    // (never a host_context_bound default), and a nested/top-level
    // contradiction is rejected instead of silently resolved.
    const reentry = validatePersistedIngressFacts(task.diagnosticJson);
    if (reentry.errorCode !== null) {
      // Deterministic-invalid persisted facts can NEVER succeed on retry —
      // the payload does not change between cycles. Leaving the task pending
      // makes every worker cycle fail invisibly forever (incident 2026-12-07:
      // ingress_payload_mismatch spun 50+ cycles with empty last_error, zero
      // attempt increments, zero observability). The honest state is the
      // terminal, scannable, recoverable one: needs_human_review with the
      // failure recorded durably. A CAS failure (concurrent state change)
      // must never throw out of the execution path — the skip/failed result
      // is unchanged either way.
      try {
        const failureRecord = {
          code: reentry.errorCode,
          recordedAt: new Date().toISOString(),
          nextAction: 'Repair the persisted payload facts (or re-run evidence recovery); an explicit recovery authority reopens the family.',
        };
        let detailJson: string | null = task.diagnosticJson ?? null;
        if (typeof task.diagnosticJson === 'string' && task.diagnosticJson.length > 0) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(task.diagnosticJson);
          } catch {
            // Unparseable JSON must still transition to needs_human_review rather
            // than throwing into the outer catch and leaving the task spinning.
            parsed = undefined;
            detailJson = JSON.stringify({
              rawInvalidDiagnosticJson: task.diagnosticJson.slice(0, 500),
              validationFailure: failureRecord,
            });
          }
          if (isRecord(parsed)) {
            detailJson = JSON.stringify({
              ...parsed,
              validationFailure: failureRecord,
            });
          }
        } else {
          detailJson = JSON.stringify({ validationFailure: failureRecord });
        }
        await this.stateManager.updateTaskIfDiagnosticJsonUnchanged(taskId, task.diagnosticJson ?? null, {
          status: 'needs_human_review',
          lastError: 'input_invalid',
          diagnosticJson: detailJson ?? null,
        }, {
          expectedStatus: task.status,
          expectedAttemptCount: task.attemptCount,
          expectedLeaseOwner: null,
          expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
          expectedLeaseGeneration: task.leaseGeneration ?? 0,
          transitionAuthority: 'owner_attention_park',
        });
      } catch {
        // The visibility write is best-effort; the deterministic refusal below
        // is unchanged either way and the next cycle can retry the transition.
      }
      return {
        status: 'failed',
        painId,
        taskId,
        candidateIds: [],
        ledgerEntryIds: [],
        errorCategory: 'input_invalid',
        message: reentry.errorCode,
        nextAction: 'Persisted ingress facts are deterministic-invalid; the task was moved to needs_human_review. Repair the payload (or re-run evidence recovery) and reopen the family.',
      };
    }

    // SPEC §9.6: recovery/retry is an execution path too — a persisted
    // automatic_hook task must not run while the Workspace authorization
    // is off (flag revocation stops queued work immediately). The task
    // keeps its durable state untouched.
    if (reentry.provenance === 'automatic_hook' && this.autoPainUnauthorized()) {
      return {
        status: 'skipped',
        painId,
        taskId,
        candidateIds: [],
        ledgerEntryIds: [],
        message: 'auto_pain_unauthorized',
      };
    }

    const result = await this.runner.run(taskId);
    if (result.status !== 'succeeded') {
      // PRI-638: the task is deliberately left in its prior state (pending /
      // retry_wait) with its attemptCount untouched. A capability-disabled run
      // is not a failed attempt, so it must never consume LLM retry budget.
      return {
        status: result.status === 'retried' ? 'retried' : 'failed',
        painId,
        taskId,
        runnerStatus: result.status,
        candidateIds: [],
        ledgerEntryIds: [],
        errorCategory: result.errorCategory,
        message: result.failureReason,
        ...(result.nextAction !== undefined ? { nextAction: result.nextAction } : {}),
      };
    }
    return this.onDiagnosisComplete({
      taskId,
      diagnosticianOutput: result.output,
      painId,
      provenance: reentry.provenance,
      inputEvidenceCount: reentry.evidenceCount,
      ...(reentry.correctionEvidence !== undefined ? { correctionEvidence: reentry.correctionEvidence } : {}),
    });
  }

  /** Fire-and-forget processing-domain update that must never break the loop (sync-safe). */
  /**
   * Serialize admission writes with Owner decisions and candidate internalize.
   * Production LedgerAdapter supplies the cross-process candidate lock;
   * narrow test doubles may omit it and exercise the same state-store path.
   */
  private async withCandidateCoordination<T>(candidateId: string, operation: () => Promise<T>): Promise<T> {
    if (typeof this.ledgerAdapter.withCandidateCoordination === 'function') {
      return this.ledgerAdapter.withCandidateCoordination(candidateId, operation);
    }
    return operation();
  }

  /** Check durable governance inside the same lock as any automatic write. */
  private async automaticProcessingProtected(candidateId: string, protectAllOwnerParks = false): Promise<boolean> {
    if (typeof this.stateManager.getAdmissionDocument !== 'function') {
      // Only narrow legacy test doubles lack the production read seam.
      return typeof this.ledgerAdapter.withCandidateCoordination === 'function';
    }
    const read = await this.stateManager.getAdmissionDocument(candidateId);
    if (!read.ok) return true;
    const processing = read.document?.processing;
    const blocker = processing?.blockedReason ?? '';
    return pendingOwnerDecision(read.document ?? null) !== null
      || processing?.state === 'complete'
      || processing?.state === 'exhausted'
      || (processing?.state === 'awaiting_owner' && (
        protectAllOwnerParks || blocker === 'reuse_pending_owner'
        || blocker.startsWith('candidate_kind_invalid') || blocker.startsWith('candidate_identity_')
      ));
  }

  private async safeUpdateAdmissionProcessing(candidateId: string, processing: AdmissionProcessingRecord): Promise<void> {
    try {
      await this.withCandidateCoordination(candidateId, async () => {
        if (await this.automaticProcessingProtected(candidateId)) return;
        await this.stateManager.updateAdmissionProcessing(candidateId, processing);
      });
    } catch {
      // Failed coordination or persistence never falls back to an unlocked write.
    }
  }

  private async consumeCandidateIfUnblocked(candidateId: string): Promise<void> {
    await this.withCandidateCoordination(candidateId, async () => {
      if (await this.automaticProcessingProtected(candidateId)) return;
      await this.stateManager.updateCandidateStatus(candidateId, { status: 'consumed' });
    });
  }

  /**
   * SPEC-CODEX-PAIN-CLOSURE-001 CR-05 (§9.2): bounded post-processing
   * failure bookkeeping in the independent processing domain. Default budget
   * is 3 automatic continuation attempts; exhaustion is a saved, readable
   * terminal state (manual_action_required), never a silent loop. The
   * diagnosis task's own attemptCount is never consumed by this.
   */
  private async recordPostProcessingFailure(candidateId: string, rawReason: string): Promise<void> {
    try {
      await this.withCandidateCoordination(candidateId, () => this.recordPostProcessingFailureUnderLock(candidateId, rawReason));
    } catch {
      // A competing Owner operation or failed lock must not cause an unlocked write.
    }
  }

  /** Caller already owns the candidate coordination lock. Never re-enter it. */
  private async recordPostProcessingFailureUnderLock(candidateId: string, rawReason: string): Promise<void> {
    try {
      const read = await this.stateManager.getAdmissionDocument(candidateId);
      if (!read.ok) return;
      const current = read.document?.processing;
      if (current?.state === 'awaiting_owner' || current?.state === 'complete' || current?.state === 'exhausted'
        || pendingOwnerDecision(read.document ?? null) !== null) return;
      const attempts = (current?.attempts ?? 0) + 1;
      const nowIso = new Date().toISOString();
      const reason = rawReason.slice(0, 300);
      const processing: AdmissionProcessingRecord = attempts >= MAX_POST_PROCESSING_ATTEMPTS
        ? {
          state: 'exhausted',
          attempts,
          lastAttemptAt: nowIso,
          lastFailure: { reason, nextAction: 'manual_action_required: post-processing retry budget exhausted; inspect state.db principle_candidates and telemetry, then use the supported recovery command', at: nowIso },
          blockedReason: `post_processing_attempts_exhausted:${rawReason.slice(0, 120)}`,
        }
        : {
          state: 'in_progress',
          attempts,
          lastAttemptAt: nowIso,
          lastFailure: { reason, nextAction: 'the workspace worker continuation retries this candidate automatically', at: nowIso },
          nextRetryAt: new Date(Date.now() + Math.min(60_000 * 2 ** attempts, 15 * 60_000)).toISOString(),
        };
      await this.stateManager.updateAdmissionProcessing(candidateId, processing);
    } catch {
      // telemetry for the failure itself was already emitted by the caller;
      // this bookkeeping must never mask the original processing result.
    }
  }

  /**
   * PRI-372 (T-G): Post-diagnosis processing extracted from onPainDetected().
   * Handles admission → intake → seedDreamer after a successful diagnosis.
   * Reached only via onPainDetected / re-run above — DiagRouterRunner does
   * NOT call it (INF-9, PRI-857): the router only commits stage output.
   */
  async onDiagnosisComplete(opts: {
    taskId: string;
    diagnosticianOutput: DiagnosticianOutputV2 | undefined;
    painId: string;
    provenance: PainProvenance;
    inputEvidenceCount?: number;
    /** Restrict worker continuation to the candidate ids proven eligible by its durable backlog scan. */
    candidateIds?: readonly string[];
    /** SPEC-CODEX-PAIN-CLOSURE-001 CR-02: the pain's correction evidence, when one was submitted. */
    correctionEvidence?: PainCorrectionEvidence;
  }): Promise<PainSignalBridgeResult> {
    return this.trackOperation(() => this.onDiagnosisCompleteInner(opts));
  }

  private async onDiagnosisCompleteInner(opts: Parameters<PainSignalBridge['onDiagnosisComplete']>[0]): Promise<PainSignalBridgeResult> {
    const { taskId, diagnosticianOutput, painId, provenance } = opts;
    const admissionTask = await this.stateManager.getTask(taskId);
    const target = admissionTask && resolvePersistedBehaviorTarget(admissionTask, this.stateManager.workspaceDir ?? this.workspaceDir);
    if (target?.status === 'unverified' && !target.independentOwner) {
      return { status: 'skipped', taskId, painId, candidateIds: [], ledgerEntryIds: [], message: 'target_identity_unverified' };
    }
    const independent = target?.status === 'unverified';
    const inputEvidenceCount = independent ? 0 : opts.inputEvidenceCount ?? 0;
    const correctionEvidence = independent && !isOwnerManualCorrectionEvidence(opts.correctionEvidence) ? undefined : opts.correctionEvidence;
    const ownerStatementPresent = isOwnerStatementEvidence(correctionEvidence);
    const statementFingerprint = ownerStatementPresent && correctionEvidence ? fingerprintStatement(correctionEvidence.text) : undefined;
    const allCandidates: CandidateRecord[] = await this.stateManager.getCandidatesByTaskId(taskId);
    // The post-processing worker has already classified every row in the
    // batch. Re-read the task's candidates but only admit the exact eligible
    // ids; otherwise one authorized in_progress candidate could accidentally
    // pull an awaiting_owner sibling through this batch-wide entry point.
    const candidateFilter = opts.candidateIds === undefined ? null : new Set(opts.candidateIds);
    const candidates: CandidateRecord[] = candidateFilter === null
      ? allCandidates
      : allCandidates.filter((candidate) => candidateFilter.has(candidate.candidateId));
    const ledgerEntryIds: string[] = [];

    if (this.diagnosisPersistenceEnabled && diagnosticianOutput) {
      await persistPainDiagnosis(
        { stateManager: this.stateManager, eventEmitter: this.eventEmitter },
        {
          painId,
          taskId,
          diagnosticianOutput,
          artifactId: candidates[0]?.artifactId ?? null,
        },
      );
    }

    // Fresh completion and worker resume share the same per-candidate round
    // resolver as CLI writes. Never apply the in-memory/latest task output to
    // candidates minted by other runs of that task.
    const candidateRounds = new Map<string, Extract<CandidateRunResolution, { ok: true }>>();
    const assessmentsByCandidate = new Map<string, ClaimAwareEvidenceAssessment>();
    const admissionResults: CandidateAdmissionResult[] = [];
    // PRI-1319: the parent task's own lineage ids — evidence citing them is
    // self-reference (lineage metadata), never behavior evidence.
    let parentRunIds: string[];
    try {
      parentRunIds = (await this.stateManager.getRunsByTask(taskId)).map((run: { runId: string }) => run.runId);
    } catch {
      parentRunIds = [];
    }
    for (const candidate of candidates) {
      const resolved = await resolveCandidateRunOutput(this.stateManager, candidate);
      if (!resolved.ok) {
        admissionResults.push({
          candidateId: candidate.candidateId,
          recommendationKind: candidate.recommendationKind,
          admission: {
            decision: 'needs_evidence',
            reason: resolved.reason,
            nextAction: 're-run the diagnosis that produced this candidate or send it for manual review',
            evidenceStatus: provenance,
          },
        });
        continue;
      }
      candidateRounds.set(candidate.candidateId, resolved);
      const evidenceAssessment = buildClaimAssessmentForAdmission({
        diagnosticJson: independent ? undefined : admissionTask?.diagnosticJson,
        outputEvidence: Array.isArray(resolved.output.evidence) ? resolved.output.evidence : [],
        correctionEvidence,
        provenance,
        selfRefs: [taskId, ...parentRunIds, candidate.taskId, resolved.sourceRunId],
      });
      assessmentsByCandidate.set(candidate.candidateId, evidenceAssessment);
      const [admission] = evaluateCandidateAdmissions([candidate], resolved.output, {
        provenance,
        inputEvidenceCount,
        ...(ownerStatementPresent ? { ownerStatementPresent } : {}),
        evidenceAssessment,
      });
      if (admission !== undefined) admissionResults.push(admission);
    }

    // SPEC-CODEX-PAIN-CLOSURE-001 CR-03 (PRI-958): persist every full-gate
    // disposition on the candidate row BEFORE any intake/seed/consume write.
    // A persistence failure must block this candidate's governance writes for
    // the round (SPEC §7.1) — the diagnosis-success fact itself is untouched.
    const admissionPersistBlocked = new Set<string>();
    if (candidates.length > 0) {
      const evaluatedAt = new Date().toISOString();
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const admission = admissionResults[i];
        if (!candidate || !admission) continue;
        const round = candidateRounds.get(candidate.candidateId);
        const materialFingerprint = round
          ? fingerprintMaterial([
              JSON.stringify(round.output),
              provenance,
              String(inputEvidenceCount),
              statementFingerprint ?? 'no-owner-statement',
              round.sourceRunId,
              candidate.candidateId,
            ])
          : fingerprintMaterial([
              'candidate-round-unresolved',
              admission.admission.reason,
              provenance,
              String(inputEvidenceCount),
              candidate.candidateId,
            ]);
        const evaluation: AdmissionEvaluationRecord = {
          evaluationId: `ae_${fingerprintMaterial([candidate.candidateId, materialFingerprint, ADMISSION_POLICY_VERSION]).slice(0, 16)}`,
          decision: admission.admission.decision,
          reason: admission.admission.reason,
          nextAction: admission.admission.nextAction,
          evaluatedAt,
          policyVersion: ADMISSION_POLICY_VERSION,
          provenance,
          inputEvidenceCount,
          ownerStatementPresent,
          recommendationKind: candidate.rawRecommendationKind,
          confidence: round?.output.confidence ?? null,
          materialFingerprint,
          materialSummary: {
            inputEvidenceCount,
            outputEvidenceCount: round?.output.evidence.length ?? 0,
            ownerStatementPresent,
            ...(statementFingerprint !== undefined ? { statementFingerprint } : {}),
          },
          // PRI-1319 (SPEC §5.4): persist the full check trail so Owner Review
          // sees exempt/not_evaluated states, not just the primary reason.
          ...(admission.admission.checks !== undefined ? { checks: admission.admission.checks } : {}),
          ...(assessmentsByCandidate.get(candidate.candidateId) !== undefined
            ? { claimAssessment: assessmentsByCandidate.get(candidate.candidateId)?.summary }
            : {}),
        };
        try {
          if (typeof this.stateManager.appendAdmissionEvaluation !== 'function') {
            throw new Error('state_manager_admission_persistence_unavailable');
          }
          const persisted = await this.withCandidateCoordination(candidate.candidateId, () =>
            this.stateManager.appendAdmissionEvaluation(candidate.candidateId, evaluation),
          );
          if (persisted.status === 'refused') {
            admissionPersistBlocked.add(candidate.candidateId);
            this.eventEmitter?.emitTelemetry({
              eventType: 'admission_persistence_failed',
              traceId: candidate.candidateId,
              timestamp: evaluatedAt,
              payload: { reason: persisted.reason, nextAction: 'inspect state.db principle_candidates; the disposition was not saved and intake is blocked for this candidate this round' },
            });
          }
        } catch (persistErr) {
          admissionPersistBlocked.add(candidate.candidateId);
          this.eventEmitter?.emitTelemetry({
            eventType: 'admission_persistence_failed',
            traceId: candidate.candidateId,
            timestamp: evaluatedAt,
            payload: { reason: persistErr instanceof Error ? persistErr.message : String(persistErr), nextAction: 'inspect state.db principle_candidates; the disposition was not saved and intake is blocked for this candidate this round' },
          });
        }
      }
    }

    const seedFailureCandidateIds: string[] = [];
    const notInternalizable: NotInternalizableCandidate[] = [];
    // PRI-642 §10: per-candidate ledger/seed linkage for outcome reporting.
    const ledgerEntryByCandidate = new Map<string, string>();
    const seededTaskByCandidate = new Map<string, string>();
    // PRI-917 v0.3.3: candidates parked by the Reuse Review Gate (suspected
    // duplicates awaiting the Owner) — kept OUT of seeding/consumption.
    const reuseReviewRequiredByCandidate = new Map<string, { selectedPrincipleId?: string; confidence?: number }>();
    // Phase 7.2 B2.5: candidates whose Dreamer seed was SUPPRESSED because
    // they are already resolved onto an existing principle (or still parked).
    const seedSuppressedByCandidate = new Map<string, DreamerSeedSuppression>();
    // Phase 7.2 P1-01/P1-03: candidates carrying a PENDING typed Owner
    // decision — kept OUT of seeding/consumption/completion; the decision
    // lifecycle (Phase B/C re-run) owns their terminal state.
    const ownerDecisionPendingByCandidate = new Set<string>();
    // SPEC-PD-PIPELINE-SPINE-001 D4 (review round 2, P1-2): candidates whose
    // RAW persisted kind is invalid or missing — refused at the seed gate
    // with a SAVED state (see seedRefusalFor); kept OUT of seeding, consumption
    // and completion.
    const seedRefusedByCandidate = new Map<string, SeedRefusal>();
    // PRI-939 Option A: auto-path hook outcomes for CREATE dispositions —
    // `unavailable` must reach the Owner's output, not die at the gate.
    const reuseRecommendationByCandidate = new Map<string, ReuseRecommendationOutcome>();

    if (this.autoIntakeEnabled) {
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const admission = admissionResults[i];
        if (!candidate || !admission) continue;

        if (admission.admission.decision !== 'admitted') {
          this.emitAdmissionEvent(candidate.candidateId, admission.admission);
          // CR-03: a non-admitted disposition is a saved, explainable terminal
          // state for this material — the worker must not keep rescanning it.
          await this.safeUpdateAdmissionProcessing(candidate.candidateId, {
            state: 'awaiting_owner',
            attempts: 0,
            blockedReason: `${admission.admission.decision}:${admission.admission.reason}`,
          });
          continue;
        }

        // CR-03 (SPEC §7.1): the disposition itself failed to persist — no
        // Ledger write, no consume, no seed for this candidate this round.
        if (admissionPersistBlocked.has(candidate.candidateId)) {
          continue;
        }

        // CR-05 (SPEC §9.1): resume idempotency — when a previous round already
        // wrote this candidate's Ledger entry, skip intake (no duplicate
        // writes) and fall through to seed/link recovery below.
        // CR-05 resume idempotency (guarded for adapters whose seam returns
        // undefined instead of null): only a REAL persisted entry short-circuits.
        const existingLedgerEntry = this.ledgerAdapter.existsForCandidate(candidate.candidateId) ?? null;
        if (existingLedgerEntry !== null && typeof existingLedgerEntry.id === 'string') {
          ledgerEntryIds.push(existingLedgerEntry.id);
          ledgerEntryByCandidate.set(candidate.candidateId, existingLedgerEntry.id);
        }

        // sibling 隔离：一个 candidate 的 intake 失败不应中止整批（ERR-089 模式）
        let intakeResult;
        try {
          if (existingLedgerEntry !== null && typeof existingLedgerEntry.id === 'string') {
            intakeResult = { outcome: 'ledger_entry' as const, written: false, entry: existingLedgerEntry };
          } else {
            // Phase 7.2 P2-01 review fix: pass this diagnosis's authoritative
            // pain as the hint the B1 exact-duplicate audit uses when the
            // flag-gated pain_diagnoses store has no row for the task —
            // without it, a workspace with pain-diagnosis persistence off
            // would fail every dedup resolution as reuse_pain_unresolvable.
            intakeResult = await this.intakeService.intake(candidate.candidateId, { painIdHint: painId });
          }
        } catch (intakeErr) {
          this.eventEmitter?.emitTelemetry({
            eventType: 'candidate_intake_failed',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: { reason: intakeErr instanceof Error ? intakeErr.message : String(intakeErr) },
          });
          // CR-05 (SPEC §9.1): the succeeded diagnosis with an unfinished
          // intake is an orphan the worker continuation must pick up — record
          // the attempt in the independent processing domain.
          await this.recordPostProcessingFailure(candidate.candidateId, `intake_failed:${intakeErr instanceof Error ? intakeErr.message : String(intakeErr)}`);
          admissionPersistBlocked.add(candidate.candidateId);
          continue;
        }
        // Phase 1 / PR1 (Principle Ledger write boundary): the intake service only
        // writes the ledger when the candidate's persisted recommendation_kind is
        // a validated 'principle'. A refusal is an explicit disposition, not a
        // drop — the kind-aware routing below still runs, so rule/prompt
        // candidates keep their existing channel handling and
        // implementation/defer candidates keep their existing
        // not_internalizable reporting.
        if (intakeResult.outcome === 'ledger_entry') {
          ledgerEntryIds.push(intakeResult.entry.id);
          ledgerEntryByCandidate.set(candidate.candidateId, intakeResult.entry.id);
          // PRI-939 Option A: keep the auto-path hook outcome (if any) so the
          // outcome loop can surface an `unavailable` degradation on the
          // CREATE disposition instead of silently dropping the reason here.
          if (intakeResult.reuseRecommendation !== undefined) {
            reuseRecommendationByCandidate.set(candidate.candidateId, intakeResult.reuseRecommendation);
          }
        }

        // PRI-917 v0.3.3 — Reuse Review Gate: a parked candidate is a suspected
        // duplicate awaiting the Owner. It must stay PENDING: skip the
        // kind-aware dreamer seeding below AND the consumed marking at loop
        // end, and make the park observable (telemetry + outcome reporting).
        // The park writes NOTHING (no ledger entry, no evidence — T7).
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'reuse_pending_owner') {
          const recommendation = intakeResult.reuseRecommendation;
          const recommended = recommendation?.status === 'recommended' ? recommendation : undefined;
          this.eventEmitter?.emitTelemetry({
            eventType: 'reuse_gate_triggered',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: {
              candidateId: candidate.candidateId,
              ...(recommended?.selectedPrincipleId !== undefined
                ? { selectedPrincipleId: recommended.selectedPrincipleId }
                : {}),
              ...(recommended ? { confidence: recommended.confidence, recommendation: recommended.recommendation } : {}),
            },
          });
          reuseReviewRequiredByCandidate.set(candidate.candidateId, {
            selectedPrincipleId: recommended?.selectedPrincipleId,
            confidence: recommended?.confidence,
          });
          // CR-05: waiting for the Owner's reuse decision is a saved
          // awaiting-owner state, not a technical retry.
          await this.safeUpdateAdmissionProcessing(candidate.candidateId, {
            state: 'awaiting_owner',
            attempts: 0,
            blockedReason: 'reuse_pending_owner',
          });
          continue;
        }

        // Phase 7.2 P1-01/P1-03 — a PENDING typed Owner decision whose
        // execution has not completed. The automatic path must not override
        // it: no consumption, no seed, no processing completion, and the
        // pending verdict stays visible in the report (same channel as the
        // park) with the resume nextAction. The decision lifecycle owns the
        // candidate's terminal state from here — Phase C completes it.
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'owner_decision_pending') {
          this.eventEmitter?.emitTelemetry({
            eventType: 'owner_decision_pending_skipped',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: { candidateId: candidate.candidateId, message: intakeResult.message },
          });
          ownerDecisionPendingByCandidate.add(candidate.candidateId);
          continue;
        }

        // An invalid-kind park remains authoritative after the raw row is
        // repaired. Intake returns this refusal before ledger replay; never
        // turn a valid-looking current kind into an implicit recovery.
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'candidate_kind_recovery_required') {
          const refusal: SeedRefusal = {
            reason: 'candidate_kind_recovery_required',
            nextAction: `After repairing the persisted RAW kind, run pd candidate resume-post-processing --candidate-id ${candidate.candidateId} --workspace "${this.workspaceDir}" --reason "<why this repair is safe>" --confirm.`,
          };
          seedRefusedByCandidate.set(candidate.candidateId, refusal);
          this.eventEmitter?.emitTelemetry({
            eventType: 'candidate_seed_refused',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: { candidateId: candidate.candidateId, reason: refusal.reason, nextAction: refusal.nextAction },
          });
          continue;
        }
        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'admission_document_unreadable') {
          const refusal: SeedRefusal = {
            reason: 'admission_document_unreadable',
            nextAction: 'Inspect and repair the persisted admission_json. Automatic Dreamer seeding failed closed; no candidate consumption or processing completion occurred.',
          };
          seedRefusedByCandidate.set(candidate.candidateId, refusal);
          this.eventEmitter?.emitTelemetry({
            eventType: 'candidate_seed_refused',
            traceId: candidate.candidateId,
            timestamp: new Date().toISOString(),
            payload: { candidateId: candidate.candidateId, reason: refusal.reason, nextAction: refusal.nextAction },
          });
          continue;
        }

        if (intakeResult.outcome === 'refused' && intakeResult.reason === 'candidate_changed_during_intake') {
          seedRefusedByCandidate.set(candidate.candidateId, {
            reason: 'candidate_seed_authority_unavailable',
            nextAction: 'Candidate changed during intake. No Dreamer task was created. Inspect the current persisted candidate and retry post-processing.',
          });
          await this.recordPostProcessingFailure(candidate.candidateId, 'candidate_changed_during_intake');
          continue;
        }

        // Final seed authorization, identity and task creation share the
        // candidate coordination lock used by Owner reuse and CLI
        // internalization. Only bounded SQLite/ledger work is performed here;
        // no LLM or network call is permitted inside this critical section.
        const seedUnderCandidateLock = async (): Promise<void> => {
          const currentCandidate = await this.stateManager.getCandidate(candidate.candidateId);
          if (currentCandidate === null) {
            seedRefusedByCandidate.set(candidate.candidateId, {
              reason: 'candidate_seed_authority_unavailable',
              nextAction: 'Candidate disappeared before Dreamer seeding. Re-run diagnosis after verifying candidate lineage.',
            });
            return;
          }

          const admissionDoc = await this.stateManager.getAdmissionDocument(candidate.candidateId);
          if (!admissionDoc.ok) {
            seedRefusedByCandidate.set(candidate.candidateId, {
              reason: 'admission_document_unreadable',
              nextAction: 'Inspect and repair the persisted admission_json. No Dreamer task was created.',
            });
            return;
          }
          const processing = admissionDoc.document?.processing;
          if (processing?.state === 'awaiting_owner' && processing.blockedReason === 'reuse_pending_owner') {
            seedSuppressedByCandidate.set(candidate.candidateId, { suppress: true, reason: 'reuse_park_pending_owner' });
            return;
          }
          if (processing?.state === 'awaiting_owner'
            && typeof processing.blockedReason === 'string'
            && processing.blockedReason.startsWith('candidate_kind_invalid')
            && validateRecommendationKind(currentCandidate.rawRecommendationKind) !== null) {
            seedRefusedByCandidate.set(candidate.candidateId, {
              reason: 'candidate_kind_recovery_required',
              nextAction: `After repairing the persisted RAW kind, run pd candidate resume-post-processing --candidate-id ${candidate.candidateId} --workspace "${this.workspaceDir}" --reason "<why this repair is safe>" --confirm.`,
            });
            return;
          }
          const pending = pendingOwnerDecision(admissionDoc.document ?? null);
          if (pending !== null) {
            ownerDecisionPendingByCandidate.add(candidate.candidateId);
            return;
          }

          // Validate the latest persisted RAW kind, not the earlier task
          // snapshot. The normalized recommendationKind folds invalid values
          // to 'principle' and is never a write-boundary authority.
          const rawKind = validateRecommendationKind(currentCandidate.rawRecommendationKind);
          if (rawKind === null) {
            const refusal = seedRefusalFor(currentCandidate, this.workspaceDir);
            seedRefusedByCandidate.set(candidate.candidateId, refusal);
            // Intake may already have persisted the same invalid-kind park.
            // Do not replace the original blocker timestamp on replay.
            const alreadyParked = processing?.state === 'awaiting_owner'
              && typeof processing.blockedReason === 'string'
              && processing.blockedReason.startsWith('candidate_kind_invalid');
            const persisted = alreadyParked || await this.stateManager.updateAdmissionProcessing(candidate.candidateId, {
              state: 'awaiting_owner',
              attempts: processing?.attempts ?? 0,
              lastFailure: { reason: refusal.reason, nextAction: refusal.nextAction, at: new Date().toISOString() },
              blockedReason: refusal.blockedReason ?? 'candidate_kind_invalid',
            });
            if (!persisted) {
              seedRefusedByCandidate.set(candidate.candidateId, {
                reason: 'candidate_seed_authority_unavailable',
                nextAction: 'The invalid-kind refusal could not be persisted. Do not retry automatically; inspect admission_json and candidate storage.',
              });
            }
            this.eventEmitter?.emitTelemetry({
              eventType: 'candidate_seed_refused',
              traceId: candidate.candidateId,
              timestamp: new Date().toISOString(),
              payload: {
                candidateId: candidate.candidateId,
                reason: refusal.reason,
                nextAction: refusal.nextAction,
                rawRecommendationKind: typeof currentCandidate.rawRecommendationKind === 'string'
                  ? currentCandidate.rawRecommendationKind
                  : null,
              },
            });
            return;
          }

          let seedSuppression: DreamerSeedSuppression;
          try {
            const resolveIdentity = this.ledgerAdapter.resolveCandidatePrincipleIdentity;
            if (typeof resolveIdentity === 'function') {
              const identity = resolveIdentity.call(
                this.ledgerAdapter,
                candidate.candidateId,
                currentCandidate.rawRecommendationKind,
              );
              seedSuppression = evaluateDreamerSeedSuppression({ identity, processing });
              // A persisted Owner park takes precedence over identity availability.
              if (seedSuppression.suppress) {
                seedSuppressedByCandidate.set(candidate.candidateId, seedSuppression);
                return;
              }
              const identityOptional = identity.status !== 'resolved'
                && identity.reason === 'missing'
                && rawKind !== 'principle';
              if (identity.status !== 'resolved' && !identityOptional) {
                const nextAction = `Ledger identity is ${identity.reason}; inspect and repair the Principle Ledger or candidate binding before seeding. No Dreamer task was created.`;
                seedRefusedByCandidate.set(candidate.candidateId, {
                  reason: 'candidate_seed_authority_unavailable',
                  nextAction,
                });
                if (identity.reason === 'ledger_unavailable') {
                  // A temporarily unavailable ledger is retryable: persist
                  // bounded backoff so an old candidate cannot monopolize the
                  // worker's oldest-first backlog page.
                  await this.recordPostProcessingFailureUnderLock(candidate.candidateId, 'candidate_seed_authority_unavailable:ledger_unavailable');
                } else {
                  // Ambiguous, revoked, corrupt, missing or ineligible
                  // identities require a human repair. Persist an explicit
                  // Owner blocker; an in-memory refusal alone would leave the
                  // candidate eligible at the head of every worker scan.
                  const persisted = await this.stateManager.updateAdmissionProcessing(candidate.candidateId, {
                    state: 'awaiting_owner',
                    attempts: processing?.attempts ?? 0,
                    lastFailure: {
                      reason: 'candidate_seed_authority_unavailable',
                      nextAction,
                      at: new Date().toISOString(),
                    },
                    blockedReason: `candidate_identity_${identity.reason}`,
                  });
                  if (!persisted) {
                    await this.recordPostProcessingFailureUnderLock(candidate.candidateId, 'candidate_seed_authority_refusal_persistence_failed');
                  }
                }
                this.eventEmitter?.emitTelemetry({
                  eventType: 'candidate_seed_refused',
                  traceId: candidate.candidateId,
                  timestamp: new Date().toISOString(),
                  payload: { candidateId: candidate.candidateId, reason: 'candidate_seed_authority_unavailable', identityReason: identity.reason, nextAction },
                });
                return;
              }
            } else {
              // Test doubles may omit the optional identity capability. The
              // production file-backed adapter implements it; pending Owner
              // and invalid-kind parks were checked above from durable state.
              seedSuppression = { suppress: false };
            }
          } catch {
            seedRefusedByCandidate.set(candidate.candidateId, {
              reason: 'candidate_seed_authority_unavailable',
              nextAction: 'The ledger identity or admission state could not be read. Seeding failed closed; inspect the workspace before retrying.',
            });
            return;
          }

          if (seedSuppression.suppress) {
            seedSuppressedByCandidate.set(candidate.candidateId, seedSuppression);
          } else {
            let seedTaskIdForAdoption: string | null = null;
            try {
              const route = CANDIDATE_KIND_TO_ROUTE[rawKind];
              if (route) {
                const channel = ROUTE_CHANNEL_MAP[route];
                const ready = !!channel && MVP_ENABLED_CHANNELS.has(channel);
                const seed = buildDreamerSeedFromCandidate(currentCandidate, {
                  route,
                  ready,
                  sourcePainId: painId,
                  pipelineMode: this.fullPipelinePromptSeeds ? 'full_chain' : undefined,
                });
                // eslint-disable-next-line no-restricted-syntax -- 'in' required for discriminated union narrowing (BridgeTaskSeed | BridgeDecision)
                if (!('decision' in seed)) {
                  seedTaskIdForAdoption = seed.taskId;
                  const existingTask = await findExistingDreamerTask(
                    (id) => this.stateManager.getTask(id),
                    candidate.candidateId,
                  );
                  if (!existingTask) {
                    await this.stateManager.createTask({
                      taskId: seed.taskId,
                      taskKind: seed.taskKind,
                      inputRef: '',
                      status: seed.status,
                      attemptCount: seed.attemptCount,
                      maxAttempts: seed.maxAttempts,
                      diagnosticJson: seed.diagnosticJson,
                    });
                    seededTaskByCandidate.set(candidate.candidateId, seed.taskId);
                    this.eventEmitter?.emitTelemetry({
                      eventType: 'candidate_dreamer_task_seeded',
                      traceId: candidate.candidateId,
                      timestamp: new Date().toISOString(),
                      payload: {
                        taskId: seed.taskId,
                        channel: seed.channel,
                        ...(seed.pipelineMode ? { pipelineMode: seed.pipelineMode } : {}),
                        ...(seed.demotedFromChannel ? { demotedFromChannel: seed.demotedFromChannel } : {}),
                      },
                    });
                  }
                } else if (seed.decision === 'not_internalizable') {
                  notInternalizable.push({ candidateId: candidate.candidateId, reason: seed.reason });
                  this.eventEmitter?.emitTelemetry({
                    eventType: 'candidate_not_internalizable',
                    traceId: candidate.candidateId,
                    timestamp: new Date().toISOString(),
                    payload: { reason: seed.reason, channel: channel ?? null, route },
                  });
                }
              }
            } catch (seedErr) {
              const adoptedSeedTaskId = seedErr instanceof Error
                && seedTaskIdForAdoption !== null
                && seedErr.message.includes('UNIQUE constraint failed: tasks.task_id')
                && (await this.stateManager.getTask(seedTaskIdForAdoption)) !== null
                ? seedTaskIdForAdoption
                : null;
              if (adoptedSeedTaskId !== null) {
                seededTaskByCandidate.set(candidate.candidateId, adoptedSeedTaskId);
                this.eventEmitter?.emitTelemetry({
                  eventType: 'candidate_dreamer_task_seed_failed',
                  traceId: candidate.candidateId,
                  timestamp: new Date().toISOString(),
                  payload: {
                    error: String(seedErr),
                    adopted: true,
                    adoptedTaskId: adoptedSeedTaskId,
                    note: 'a concurrent writer created the deterministic seed first; adopted instead of degrading',
                  },
                });
              } else {
                seedFailureCandidateIds.push(candidate.candidateId);
                this.eventEmitter?.emitTelemetry({
                  eventType: 'candidate_dreamer_task_seed_failed',
                  traceId: candidate.candidateId,
                  timestamp: new Date().toISOString(),
                  payload: { error: String(seedErr) },
                });
                await this.recordPostProcessingFailureUnderLock(candidate.candidateId, `seed_failed:${String(seedErr)}`);
              }
            }
          }
        };

        try {
          const coordinate = this.ledgerAdapter.withCandidateCoordination;
          if (typeof coordinate === 'function') {
            await coordinate.call(this.ledgerAdapter, candidate.candidateId, seedUnderCandidateLock);
          } else {
            // The LedgerAdapter contract permits this only for test doubles;
            // production file-backed adapters implement the cross-process lock.
            await seedUnderCandidateLock();
          }
        } catch {
          seedRefusedByCandidate.set(candidate.candidateId, {
            reason: 'candidate_seed_coordination_failed',
            nextAction: 'Candidate coordination lock failed. No unlocked seed fallback was attempted; retry after the competing operation finishes.',
          });
        }

        // Do not consume or complete any candidate whose durable seed
        // authorization failed or which still awaits an Owner decision.
        if (seedRefusedByCandidate.has(candidate.candidateId)
          || ownerDecisionPendingByCandidate.has(candidate.candidateId)) {
          continue;
        }


        // Phase 7.2 B2.5 (CodeRabbit): a candidate suppressed because a
        // persisted reuse PARK is still awaiting the Owner must NOT be
        // consumed — consuming it (or completing its processing below) would
        // clear the waiting state without an Owner decision or release audit,
        // recreating the exact bypass B2 exists to close. A candidate
        // suppressed because it is RESOLVED onto an existing principle IS
        // terminal: consume + complete as usual.
        const suppression = seedSuppressedByCandidate.get(candidate.candidateId);
        const parkedSuppressed = suppression?.suppress === true && suppression.reason === 'reuse_park_pending_owner';
        if (!parkedSuppressed && candidate.status !== 'consumed') {
          // A failed Dreamer seed does not undo a successful Ledger write.
          // Preserve the established consumed contract, but still re-check
          // Owner governance under the candidate lock before changing status.
          await this.consumeCandidateIfUnblocked(candidate.candidateId);
        }
      }
    }

    // CR-03/CR-05: mark the candidates whose post-processing reached a real
    // terminal state (seeded / ledger-written / not internalizable) complete
    // so the worker continuation stops rescanning them.
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const admission = admissionResults[i];
      if (!candidate || !admission || admission.admission.decision !== 'admitted') continue;
      if (admissionPersistBlocked.has(candidate.candidateId)) continue;
      if (seedFailureCandidateIds.includes(candidate.candidateId)) continue;
      if (reuseReviewRequiredByCandidate.has(candidate.candidateId)) continue;
      // Phase 7.2 B2.5: a park-pending suppression keeps awaiting_owner — the
      // Owner channel (with its release audit) is the only way out.
      const suppressedEntry = seedSuppressedByCandidate.get(candidate.candidateId);
      if (suppressedEntry?.suppress === true && suppressedEntry.reason === 'reuse_park_pending_owner') continue;
      // Phase 7.2 P1-01: a pending Owner decision keeps its own lifecycle
      // state — Phase C (not this loop) completes the candidate.
      if (ownerDecisionPendingByCandidate.has(candidate.candidateId)) continue;
      // D4 (review round 2, P1-2): a seed-refused candidate keeps its saved
      // `awaiting_owner` state. Marking it `complete` claimed a finished
      // post-processing that never happened, and the worker then skipped the
      // candidate forever while it still read as pending.
      if (seedRefusedByCandidate.has(candidate.candidateId)) continue;
      await this.safeUpdateAdmissionProcessing(candidate.candidateId, {
        state: 'complete',
        attempts: 0,
        completedAt: new Date().toISOString(),
      });
    }

    // Principle ledger intake is complete for this diagnosis. Resolve after the
    // batch, so rules written before their sibling need no human to link them.
    // This is a source fact only; a separate independent quality gate is required.
    let sourceAssociationStorageUnavailable = false;
    if (this.autoIntakeEnabled) {
      for (const outcome of admissionResults) {
        if (outcome.admission.decision !== 'admitted' || outcome.recommendationKind !== 'rule'
          || admissionPersistBlocked.has(outcome.candidateId)) continue;
        try {
          recordSourceRuleAssociationFact({
            connection: this.stateManager.connection, candidateId: outcome.candidateId,
            sourceMaterialAuthorization: this.sourceMaterialAuthorization,
          });
        } catch { sourceAssociationStorageUnavailable = true; }
      }
    }
    const seedFailureNote = seedFailureCandidateIds.length > 0
      ? `dreamer_seed_failed:${seedFailureCandidateIds.join(',')}`
      : '';

    const runs = await this.stateManager.getRunsByTask(taskId);
    const latestRun = runs.at(-1);
    const firstCandidate = candidates.at(0);

    const candidateIds = candidates.map((candidate) => candidate.candidateId);

    // PRI-642 SPEC §10: execution status, aggregate progress and per-candidate
    // outcomes are independent dimensions — build the latter two here so mixed
    // results can never be read as completed internalization.
    const candidateOutcomes: PainCandidateOutcome[] = candidates.map((candidate, i) => {
      const admission = admissionResults[i]?.admission;
      const decision = admission?.decision ?? 'needs_evidence';
      const outcome: PainCandidateOutcome = {
        candidateId: candidate.candidateId,
        decision,
        reason: admission?.reason ?? 'diagnostician_output_unavailable',
        nextAction: admission?.nextAction ?? 're_run_diagnosis_or_manual_review',
      };
      const ledgerEntryId = ledgerEntryByCandidate.get(candidate.candidateId);
      if (ledgerEntryId !== undefined) outcome.ledgerEntryId = ledgerEntryId;
      const seededTaskId = seededTaskByCandidate.get(candidate.candidateId);
      if (seededTaskId !== undefined) outcome.seededTaskId = seededTaskId;
      if (decision === 'admitted' && outcome.seededTaskId === undefined) {
        const notInternalizableEntry = notInternalizable.find((n) => n.candidateId === candidate.candidateId);
        const seedFailed = seedFailureCandidateIds.includes(candidate.candidateId);
        if (notInternalizableEntry !== undefined) {
          outcome.reason = notInternalizableEntry.reason;
          outcome.nextAction = 'Enable the mapped channel or archive this candidate.';
        } else if (seedFailed) {
          outcome.reason = 'dreamer_seed_failed';
          outcome.nextAction = 'Inspect state.db and telemetry; re-run intake.';
        }
      }
      // D4 (review round 2, P1-2): the seed refusal is the candidate's outcome
      // — not the admission's. Without this override the caller saw the
      // admission's `admitted` + reason and could not tell that the candidate
      // was refused at the seed gate (rc-9 / EP-03: structured reason + next
      // action for every refusal).
      const seedRefused = seedRefusedByCandidate.get(candidate.candidateId);
      if (seedRefused !== undefined) {
        outcome.reason = seedRefused.reason;
        outcome.nextAction = seedRefused.nextAction;
      }
      // PRI-917 v0.3.3 — park override LAST: a Reuse-Review-Gate candidate is
      // neither seed-failed nor not-internalizable; it is deliberately awaiting
      // the Owner (rc-9: the waiting state must be visible, not silent).
      const parked = reuseReviewRequiredByCandidate.get(candidate.candidateId);
      if (parked !== undefined) {
        outcome.reason = 'reuse_review_required';
        outcome.nextAction = `pd candidate review --candidate-id ${candidate.candidateId} --decide reuse|create --reason "..."`;
      }
      // Phase 7.2 P1-01 — pending Owner decision override: the candidate is
      // neither parked nor failed; a persisted Owner verdict is awaiting its
      // own resumption (rc-9 visible, never a silent skip).
      if (ownerDecisionPendingByCandidate.has(candidate.candidateId)) {
        outcome.reason = 'owner_decision_pending';
        outcome.nextAction = `pd candidate review --candidate-id ${candidate.candidateId} --decide reuse|create --reason "..." (re-run the SAME verdict to resume the recorded decision)`;
      }
      // Phase 7.2 B2.5 — seed-suppression override: the candidate IS consumed
      // and terminally resolved, but no Dreamer chain exists BY DESIGN (rc-9:
      // the suppression must be visible in the outcome, not silent).
      const suppressed = seedSuppressedByCandidate.get(candidate.candidateId);
      if (suppressed !== undefined && suppressed.suppress) {
        if (suppressed.reason === 'reuse_resolved_to_existing_principle') {
          outcome.reason = `dreamer_seed_suppressed: resolved onto existing principle ${suppressed.principleId}`;
          outcome.nextAction = 'No action required: this candidate is durably resolved (reuseEvidence); the existing principle already carries the mechanism.';
        } else {
          outcome.reason = 'dreamer_seed_suppressed: reuse park pending Owner decision';
          outcome.nextAction = `pd candidate review --candidate-id ${candidate.candidateId} --decide reuse|create --reason "..."`;
        }
      }
      // PRI-939 Option A — surface the auto-path evaluation outcome on the
      // CREATE disposition (status + bounded reason only; the park shape
      // already carries its own recommendation fields via reason/nextAction).
      const autoRecommendation = reuseRecommendationByCandidate.get(candidate.candidateId);
      if (autoRecommendation !== undefined) {
        outcome.reuseRecommendation = autoRecommendation.status === 'unavailable'
          ? { status: 'unavailable', reason: autoRecommendation.reason.slice(0, 200) }
          : { status: 'recommended' };
      }
      return outcome;
    });

    // PRI-939 Option A — collect the degradation notes so the CLI envelope can
    // carry them in observabilityWarnings (rc-9: degraded reuse protection
    // must be visible, not silent; learning still proceeds under Rule 4).
    const observabilityWarnings: string[] = [];
    if (sourceAssociationStorageUnavailable) {
      observabilityWarnings.push('PD could not save a verified rule association. No rule was approved.');
    }

    for (const candidate of candidates) {
      const autoRecommendation = reuseRecommendationByCandidate.get(candidate.candidateId);
      if (autoRecommendation?.status === 'unavailable') {
        observabilityWarnings.push(
          `semantic reuse evaluation unavailable for candidate ${candidate.candidateId} ` +
          `(${autoRecommendation.reason.slice(0, 200)}) — learning proceeded without duplicate protection (Rule 4); ` +
          `nextAction: pd candidate review --candidate-id ${candidate.candidateId} to resolve manually`,
        );
        // PRI-939 review fix (Codex P1 / CodeRabbit): the degradation must also
        // REACH THE DURABLE WORKSPACE SINK on the automatic path — before this
        // emission the event existed only on the review surface, so auto-path
        // degradations never landed in critical-events.jsonl nor pd health.
        // The mapped emitter forwards this type verbatim (see
        // mapBridgeTelemetryToStoreEvent); without an injected sink it
        // degrades to the pre-Option-A in-process singleton (unchanged).
        this.eventEmitter?.emitTelemetry({
          eventType: 'reuse_evaluation_unavailable',
          traceId: candidate.candidateId,
          timestamp: new Date().toISOString(),
          payload: {
            candidateId: candidate.candidateId,
            reason: autoRecommendation.reason.slice(0, 200),
          },
        });
      }
    }

    const admittedCandidateIds = candidateOutcomes
      .filter((o) => o.decision === 'admitted')
      .map((o) => o.candidateId);
    const seededTaskIds = [...seededTaskByCandidate.values()];
    const furthestStage: PainFurthestStage = seededTaskIds.length > 0
      ? 'internalization_seeded'
      : ledgerEntryIds.length > 0
        ? 'candidate_processing'
        : 'diagnosis_completed';

    const shaped = shapeBridgeResult({
      path: 'fresh',
      painId,
      taskId,
      candidateIds,
      ledgerEntryIds,
      // Phase 1 / PR1: a ledger entry is only EXPECTED for admitted candidates
      // whose validated recommendation_kind targets the Principle Ledger.
      // Without this, a batch of non-principle candidates that the write
      // boundary correctly refused would be misreported as an intake FAILURE
      // instead of their real disposition (routed / not_internalizable).
      ledgerEligibleCandidateCount: candidates.filter((candidate, i) => {
        if (admissionResults[i]?.admission.decision !== 'admitted') return false;
        if (!isPrincipleLedgerEligibleKind(candidate.rawRecommendationKind)) return false;
        // Phase 7.2 P1-01: a candidate carrying a pending Owner decision is
        // equally not expected to produce an entry on the AUTOMATIC path.
        if (ownerDecisionPendingByCandidate.has(candidate.candidateId)) return false;
        // Phase 7.2 B2.5 (CodeRabbit): a candidate already RESOLVED onto an
        // existing principle (reuse decision / INV-R07 replay / B1 exact-dup
        // resolution) intentionally has NO ledger entry of its own — counting
        // it as "expected" would misreport a resolved single-candidate batch
        // as an intake failure. Parked candidates are handled below.
        const suppressed = seedSuppressedByCandidate.get(candidate.candidateId);
        if (suppressed !== undefined && suppressed.suppress === true
          && suppressed.reason === 'reuse_resolved_to_existing_principle') {
          return false;
        }
        return true;
      }).length,
      // PRI-917 v0.3.3: parked candidates intentionally have no ledger entry —
      // a fully-parked batch is "awaiting the Owner", not an intake failure.
      // Phase 7.2 B2.5: park-SUPPRESSED candidates (still awaiting the Owner)
      // are equally not expected to have produced an entry.
      // Phase 7.2 P1-01: pending-decision candidates surface through the same
      // Owner-review channel (their resume action IS the review command).
      reuseReviewRequiredCandidateIds: [
        ...reuseReviewRequiredByCandidate.keys(),
        ...[...seedSuppressedByCandidate.entries()]
          .filter(([, suppression]) => suppression.suppress && suppression.reason === 'reuse_park_pending_owner')
          .map(([candidateId]) => candidateId),
        ...ownerDecisionPendingByCandidate,
      ],
      runId: latestRun?.runId,
      artifactId: firstCandidate?.artifactId,
      autoIntakeEnabled: this.autoIntakeEnabled,
      admissionResults,
      seedFailureNote,
      notInternalizable: notInternalizable.length > 0 ? notInternalizable : undefined,
    });
    shaped.progress = {
      furthestStage,
      generatedCandidateIds: candidateIds,
      admittedCandidateIds,
      ledgerEntryIds,
      seededTaskIds,
    };
    shaped.candidateOutcomes = candidateOutcomes;
    // PRI-939 Option A: degradation notes ride on the bridge result so every
    // consumer (CLI envelope, workers) sees them, not just the outcomes array.
    if (observabilityWarnings.length > 0) {
      shaped.observabilityWarnings = observabilityWarnings;
    }
    return shaped;
  }

  private async buildExistingResult(input: { painId: string; taskId: string }): Promise<PainSignalBridgeResult> {
    const candidates = await this.stateManager.getCandidatesByTaskId(input.taskId);
    const runs = await this.stateManager.getRunsByTask(input.taskId);
    const latestRun = runs.at(-1);
    const candidateIds = candidates.map((candidate) => candidate.candidateId);
    const firstCandidate = candidates.at(0);
    const ledgerEntryIds: string[] = [];
    // Pending also represents admission refusal and intake failure. Re-check
    // admission and the read-only reuse gate instead of inferring a park.
    const pendingReviewCandidateIds: string[] = [];
    const reviewFailures: string[] = [];

    if (this.autoIntakeEnabled) {
      for (const candidate of candidates) {
        const ledgerEntry = this.ledgerAdapter.existsForCandidate(candidate.candidateId);
        if (ledgerEntry) ledgerEntryIds.push(ledgerEntry.id);
        if (candidate.status !== 'consumed' && ledgerEntry) {
          await this.consumeCandidateIfUnblocked(candidate.candidateId);
        }
        if (candidate.status === 'pending' && !ledgerEntry && isPrincipleLedgerEligibleKind(candidate.rawRecommendationKind) && this.intakeService?.reuseReviewEnabled) {
          try {
            const task = await this.stateManager.getTask(input.taskId);
            const ingress = validatePersistedIngressFacts(task?.diagnosticJson);
            if (ingress.errorCode !== null) continue;
            const sourceRun = await this.stateManager.getRun(candidate.sourceRunId);
            if (!sourceRun || sourceRun.taskId !== candidate.taskId || sourceRun.executionStatus !== 'succeeded' || !sourceRun.outputPayload) continue;
            let output: unknown;
            try {
              output = JSON.parse(sourceRun.outputPayload);
            } catch {
              // rc-9: a skip must be observable — record WHICH candidate was
              // skipped and WHY instead of a bare continue (G6, PRI-1146).
              this.eventEmitter?.emitTelemetry({
                eventType: 'replay_review_source_invalid',
                traceId: candidate.candidateId,
                timestamp: new Date().toISOString(),
                payload: { candidateId: candidate.candidateId, reason: 'owning_output_unparseable', nextAction: 'Re-run the diagnosis via the supported CLI command; the persisted run payload is not valid JSON.' },
              });
              continue;
            }
            if (!Value.Check(DiagnosticianOutputV2Schema, output)) {
              // rc-9: includes retired V1 payloads — Clean Break means they are
              // rejected here, observably, never silently processed.
              this.eventEmitter?.emitTelemetry({
                eventType: 'replay_review_source_invalid',
                traceId: candidate.candidateId,
                timestamp: new Date().toISOString(),
                payload: { candidateId: candidate.candidateId, reason: 'owning_output_not_v2', nextAction: 'Re-run the diagnosis so the candidate is minted from a V2 artifact; V1 payloads are not readable (PRI-1146 Clean Break).' },
              });
              continue;
            }
            if (!output.valid) continue;
            const [admission] = evaluateCandidateAdmissions([candidate], output, {
              provenance: ingress.provenance,
              inputEvidenceCount: ingress.evidenceCount,
            });
            if (admission?.admission.decision !== 'admitted') continue;
            const review = await this.intakeService.reviewReuse(candidate.candidateId);
            if (review?.outcome === 'refused' && review.reason === 'reuse_pending_owner') {
              pendingReviewCandidateIds.push(candidate.candidateId);
            }
          } catch (err: unknown) {
            reviewFailures.push(`${candidate.candidateId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }

    const shaped = shapeBridgeResult({
      path: 'existing',
      painId: input.painId,
      taskId: input.taskId,
      candidateIds,
      ledgerEntryIds,
      // Phase 1 / PR1: only ledger-eligible candidates can be "missing" an
      // entry here — see the fresh path for the rationale.
      ledgerEligibleCandidateCount: candidates.filter((candidate) =>
        isPrincipleLedgerEligibleKind(candidate.rawRecommendationKind),
      ).length,
      reuseReviewRequiredCandidateIds: pendingReviewCandidateIds,
      runId: latestRun?.runId,
      artifactId: firstCandidate?.artifactId,
      autoIntakeEnabled: this.autoIntakeEnabled,
    });
    if (reviewFailures.length > 0) {
      shaped.status = 'failed';
      shaped.message = `Replay intake review failed: ${reviewFailures.join('; ')}. nextAction: inspect the candidate artifacts and retry intake.`;
    }
    // P2-2/F3: candidate-level dispositions for the parked subset so callers
    // (worker report, CLI nextAction) see WHAT awaits the Owner. Other
    // candidates are omitted on this path — admission results are not
    // replayed, so their dispositions are unknown, not fabricable
    // ('needs_evidence' is the established admission-unknown value).
    if (pendingReviewCandidateIds.length > 0) {
      shaped.candidateOutcomes = pendingReviewCandidateIds.map((candidateId) => ({
        candidateId,
        decision: 'needs_evidence' as const,
        reason: 'reuse_review_required',
        nextAction: `pd candidate review --candidate-id ${candidateId} --decide reuse|create`,
      }));
    }
    return shaped;
  }
}
