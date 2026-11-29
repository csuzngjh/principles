import type { DiagnosticianOutputV2, RecommendationKind } from './diagnostician-output.js';
import type { ClaimAwareEvidenceAssessment } from './claim-aware-evidence-assessment.js';
import { claimEvidenceWhollyUnsupported } from './claim-aware-evidence-assessment.js';
import { isOwnerExplicitManual } from './evidence-guards.js';

export type PainProvenance =
  | 'host_context_bound'
  | 'owner_reported_no_host_trace'
  | 'automatic_hook'
  /**
   * SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §6.6: the behaviour was observed by
   * the agent, and the Owner authorized this submission in the host
   * conversation. Distinct from `owner_reported_no_host_trace`: the Owner is
   * the authorizer, not the reporter.
   */
  | 'agent_reported_owner_approved';

/**
 * Codex Governance Closure SPEC rev 2 §12: `host_context_bound` + hostKind is
 * the current provenance value; `openclaw_context_bound` is the legacy spelling
 * written before Slice B and remains valid on read. Reads of persisted
 * provenance normalize the legacy value instead of rewriting history.
 */
export function normalizePainProvenance(value: unknown): PainProvenance | undefined {
  if (value === 'host_context_bound' || value === 'owner_reported_no_host_trace' || value === 'automatic_hook'
    || value === 'agent_reported_owner_approved') {
    return value;
  }
  if (value === 'openclaw_context_bound') return 'host_context_bound';
  return undefined;
}

export type AdmissionDecision = 'admitted' | 'needs_evidence' | 'deferred';

export const ADMISSION_CONFIDENCE_THRESHOLD = 0.5;

export interface AdmissionGateInput {
  recommendationKind: RecommendationKind;
  confidence: number;
  evidenceCount: number;
  inputEvidenceCount: number;
  provenance: PainProvenance | undefined;
  /**
   * SPEC-CODEX-PAIN-CLOSURE-001 CR-02: an explicit Owner statement was
   * submitted with the pain (classification owner_statement). It satisfies
   * ONLY the empty-input-evidence condition; every other gate (confidence,
   * diagnostician output evidence, kind, reuse, approval) is unchanged.
   */
  ownerStatementPresent?: boolean;
  /**
   * PRI-1319 / SPEC v1.1 §5.2: true when the pain material is marked
   * synthetic AND no Owner statement, real behavior source or bound host
   * context stands behind it. Synthetic-only material must never enter real
   * candidate admission or production activation (AC-01).
   */
  syntheticOnly?: boolean;
  /**
   * PRI-1319 / SPEC v1.1 §4: claim-aware classification of the evaluated
   * material. When provided, the gate additionally refuses material whose
   * every claim layer is unsupported (lineage-metadata-only or
   * synthetic-only), regardless of legacy confidence.
   */
  evidenceAssessment?: ClaimAwareEvidenceAssessment;
}

/**
 * PRI-1319 / SPEC v1.1 §5.4 — one recorded outcome per gate check. A
 * short-circuited check is `not_evaluated`, never pass; a condition that held
 * but was waived is `exempt` with the waiver basis. Consumers that only read
 * the primary `reason` keep working unchanged; the trail is additive.
 */
export type AdmissionCheckStatus = 'pass' | 'fail' | 'exempt' | 'not_applicable' | 'not_evaluated';

export interface AdmissionCheckRecord {
  readonly check: string;
  readonly status: AdmissionCheckStatus;
  /** Bounded human-readable basis (why this status; never raw Owner text). */
  readonly basis?: string;
}

export interface AdmissionGateResult {
  decision: AdmissionDecision;
  reason: string;
  nextAction: string;
  evidenceStatus: string;
  /**
   * PRI-1319: full check trail (SPEC §5.4). Present on every
   * `evaluateAdmission` result produced by this module; optional for
   * structural compatibility with historical persisted results.
   */
  checks?: readonly AdmissionCheckRecord[];
}

/** The ordered admission checks; every evaluation records ALL of them (SPEC §5.4). */
const ADMISSION_CHECK_IDS = [
  'recommendation_kind_defer',
  'synthetic_fixture_exclusion',
  'input_evidence_empty',
  'legacy_confidence_threshold',
  'output_evidence_nonempty',
  'claim_aware_support',
  'admitted',
] as const;

/** Append `not_evaluated` for every check this evaluation never reached. */
function withRemainingNotEvaluated(checks: AdmissionCheckRecord[]): AdmissionCheckRecord[] {
  const recorded = new Set(checks.map((check) => check.check));
  const remaining = ADMISSION_CHECK_IDS.filter((id) => !recorded.has(id));
  return [
    ...checks,
    ...remaining.map((id) => ({
      check: id,
      status: 'not_evaluated' as const,
      basis: 'an earlier check short-circuited the evaluation before this one',
    })),
  ];
}

export function evaluateAdmission(input: AdmissionGateInput): AdmissionGateResult {
  const checks: AdmissionCheckRecord[] = [];

  if (input.recommendationKind === 'defer') {
    checks.push({ check: 'recommendation_kind_defer', status: 'pass', basis: 'recommendation kind is defer; evaluation short-circuits as deferred' });
    return {
      decision: 'deferred',
      reason: 'recommendation_kind_defer_not_actionable',
      nextAction: 'review_defer_disposition_manually',
      evidenceStatus: input.provenance ?? 'unknown',
      checks: withRemainingNotEvaluated(checks),
    };
  }
  checks.push({ check: 'recommendation_kind_defer', status: 'not_applicable', basis: `recommendation kind is ${input.recommendationKind}` });

  if (input.syntheticOnly === true) {
    checks.push({ check: 'synthetic_fixture_exclusion', status: 'fail', basis: 'material is marked synthetic with no Owner statement, real behavior source or bound host context (SPEC AC-01)' });
    return {
      decision: 'needs_evidence',
      reason: 'synthetic_fixture_not_admissible',
      nextAction: 'collect_real_behavior_evidence_or_keep_test_fixtures_out_of_real_admission',
      evidenceStatus: input.provenance ?? 'unknown',
      checks: withRemainingNotEvaluated(checks),
    };
  }
  checks.push({ check: 'synthetic_fixture_exclusion', status: 'pass', basis: 'no synthetic-fixture marker gates this material' });

  if (input.inputEvidenceCount === 0 && !isOwnerExplicitManual(input.provenance) && input.ownerStatementPresent !== true) {
    checks.push({ check: 'input_evidence_empty', status: 'fail', basis: 'pain carried no submitted evidence entries' });
    return {
      decision: 'needs_evidence',
      reason: 'input_evidence_empty',
      nextAction: 'collect_evidence_before_diagnosis',
      evidenceStatus: input.provenance ?? 'unknown',
      checks: withRemainingNotEvaluated(checks),
    };
  }
  if (input.inputEvidenceCount === 0 && input.ownerStatementPresent === true) {
    checks.push({ check: 'input_evidence_empty', status: 'exempt', basis: 'empty input evidence waived by an explicit Owner statement' });
  } else if (input.inputEvidenceCount === 0 && isOwnerExplicitManual(input.provenance)) {
    // SPEC v1.1 §5.3: the waiver basis for agent_reported_owner_approved is
    // the Owner AUTHORIZED the submission — it is NOT an Owner statement and
    // must never render as one.
    checks.push({ check: 'input_evidence_empty', status: 'exempt', basis: `empty input evidence waived by submission authorization (${input.provenance}); not an Owner statement` });
  } else {
    checks.push({ check: 'input_evidence_empty', status: 'pass', basis: `pain carried ${input.inputEvidenceCount} submitted evidence entries` });
  }

  if (input.confidence < ADMISSION_CONFIDENCE_THRESHOLD) {
    checks.push({ check: 'legacy_confidence_threshold', status: 'fail', basis: `confidence ${input.confidence.toFixed(2)} is below the unchanged ${ADMISSION_CONFIDENCE_THRESHOLD} threshold` });
    return {
      decision: 'needs_evidence',
      reason: `confidence_below_threshold:${input.confidence.toFixed(2)}<${ADMISSION_CONFIDENCE_THRESHOLD}`,
      nextAction: 'provide_additional_evidence_or_manual_review',
      evidenceStatus: input.provenance ?? 'unknown',
      checks: withRemainingNotEvaluated(checks),
    };
  }
  checks.push({ check: 'legacy_confidence_threshold', status: 'pass', basis: `confidence ${input.confidence.toFixed(2)} meets the unchanged ${ADMISSION_CONFIDENCE_THRESHOLD} threshold` });

  if (input.evidenceCount === 0) {
    checks.push({ check: 'output_evidence_nonempty', status: 'fail', basis: 'diagnostician output evidence array is empty' });
    return {
      decision: 'needs_evidence',
      reason: 'evidence_array_empty',
      nextAction: 'provide_source_evidence_for_diagnosis',
      evidenceStatus: input.provenance ?? 'unknown',
      checks: withRemainingNotEvaluated(checks),
    };
  }
  checks.push({ check: 'output_evidence_nonempty', status: 'pass', basis: `diagnostician output cites ${input.evidenceCount} evidence entries` });

  if (claimEvidenceWhollyUnsupported(input.evidenceAssessment)) {
    checks.push({ check: 'claim_aware_support', status: 'fail', basis: 'claim-aware assessment: no claim layer has real (non-synthetic) support — lineage or synthetic material alone cannot testify behaviour (SPEC AC-02/G01/G03)' });
    return {
      decision: 'needs_evidence',
      reason: 'claim_evidence_insufficient',
      nextAction: 'attach_resolvable_real_behavior_sources_or_narrow_the_claim_scope',
      evidenceStatus: input.provenance ?? 'unknown',
      checks: withRemainingNotEvaluated(checks),
    };
  }
  checks.push({
    check: 'claim_aware_support',
    status: input.evidenceAssessment === undefined ? 'not_evaluated' : 'pass',
    basis: input.evidenceAssessment === undefined
      ? 'no claim-aware assessment was provided to this evaluation'
      : `claim-aware assessment: ${input.evidenceAssessment.summary.distinctEventCount} distinct real source group(s); behavior event ${input.evidenceAssessment.summary.layerStatuses.behavior_event}`,
  });

  checks.push({ check: 'admitted', status: 'pass', basis: 'all admission checks passed; evidence judged by claim support, not array length' });
  return {
    decision: 'admitted',
    reason: 'evidence_sufficient',
    nextAction: 'none',
    evidenceStatus: input.provenance ?? 'unknown',
    checks,
  };
}

export interface CandidateAdmissionResult {
  candidateId: string;
  recommendationKind: RecommendationKind;
  admission: AdmissionGateResult;
}

export function evaluateCandidateAdmissions(
  candidates: readonly { candidateId: string; recommendationKind: RecommendationKind }[],
  output: DiagnosticianOutputV2,
  options: {
    provenance?: PainProvenance;
    inputEvidenceCount?: number;
    ownerStatementPresent?: boolean;
    syntheticOnly?: boolean;
    evidenceAssessment?: ClaimAwareEvidenceAssessment;
  } = {},
): CandidateAdmissionResult[] {
  const { provenance, inputEvidenceCount = 0, ownerStatementPresent, syntheticOnly, evidenceAssessment } = options;
  return candidates.map((candidate) => {
    const gateInput: AdmissionGateInput = {
      recommendationKind: candidate.recommendationKind,
      confidence: output.confidence,
      evidenceCount: output.evidence.length,
      inputEvidenceCount,
      provenance,
      ...(ownerStatementPresent !== undefined ? { ownerStatementPresent } : {}),
      ...(syntheticOnly !== undefined ? { syntheticOnly } : {}),
      ...(evidenceAssessment !== undefined ? { evidenceAssessment } : {}),
    };
    return {
      candidateId: candidate.candidateId,
      recommendationKind: candidate.recommendationKind,
      admission: evaluateAdmission(gateInput),
    };
  });
}

/**
 * CLI-time admission gate check using only the candidate record's stored fields.
 *
 * This is a CONSERVATIVE PARTIAL check that prevents CLI commands (intake /
 * repair / internalization-backfill) from bypassing the admission gate's
 * strongest signals. It covers:
 *   - `recommendationKind === 'defer'`  → deferred (definitive)
 *   - `confidence === null`             → needs_evidence (fail loud: rc-3)
 *   - `confidence < threshold`          → needs_evidence (definitive)
 *
 * It does NOT re-check evidence-level gates (inputEvidenceCount === 0 or
 * evidenceCount === 0) because those require the diagnostician output and
 * pain signal, which are not stored on the candidate record. The production
 * path (PainSignalBridge.onDiagnosisComplete) already ran those checks when
 * the candidate was created.
 *
 * Runtime Contract:
 *   - rc-3-fail-loud-missing: null confidence fails loud, not silent
 *   - rc-9-no-silent-fallback: refusal includes reason + nextAction
 *
 * @param candidate - fields available on CandidateRecord
 * @returns AdmissionGateResult with decision, reason, nextAction
 */
export function evaluateCandidateAdmissionFromRecord(candidate: {
  recommendationKind: RecommendationKind;
  confidence: number | null;
}): AdmissionGateResult {
  if (candidate.recommendationKind === 'defer') {
    return {
      decision: 'deferred',
      reason: 'recommendation_kind_defer_not_actionable',
      nextAction: 'review_defer_disposition_manually',
      evidenceStatus: 'unknown',
      checks: [
        { check: 'recommendation_kind_defer', status: 'pass', basis: 'candidate record kind is defer; CLI partial check short-circuits as deferred' },
        { check: 'synthetic_fixture_exclusion', status: 'not_evaluated', basis: 'defer short-circuit precedes evidence checks on the CLI partial path' },
        { check: 'input_evidence_empty', status: 'not_evaluated', basis: 'requires the pain signal, not stored on the candidate record' },
        { check: 'legacy_confidence_threshold', status: 'not_evaluated', basis: 'defer short-circuit precedes the confidence check' },
        { check: 'output_evidence_nonempty', status: 'not_evaluated', basis: 'requires the diagnostician output, not stored on the candidate record' },
        { check: 'claim_aware_support', status: 'not_evaluated', basis: 'requires the claim-aware assessment material' },
      ],
    };
  }

  if (candidate.confidence === null || candidate.confidence === undefined) {
    return {
      decision: 'needs_evidence',
      reason: 'confidence_missing_on_candidate_record',
      nextAction: 're_run_diagnosis_to_populate_confidence_or_manual_review',
      evidenceStatus: 'unknown',
      checks: [
        { check: 'recommendation_kind_defer', status: 'not_applicable', basis: `recommendation kind is ${candidate.recommendationKind}` },
        { check: 'synthetic_fixture_exclusion', status: 'not_evaluated', basis: 'not derivable from the candidate record alone' },
        { check: 'input_evidence_empty', status: 'not_evaluated', basis: 'requires the pain signal, not stored on the candidate record' },
        { check: 'legacy_confidence_threshold', status: 'fail', basis: 'confidence is missing on the candidate record (rc-3 fail loud)' },
        { check: 'output_evidence_nonempty', status: 'not_evaluated', basis: 'requires the diagnostician output, not stored on the candidate record' },
        { check: 'claim_aware_support', status: 'not_evaluated', basis: 'requires the claim-aware assessment material' },
      ],
    };
  }

  if (candidate.confidence < ADMISSION_CONFIDENCE_THRESHOLD) {
    return {
      decision: 'needs_evidence',
      reason: `confidence_below_threshold:${candidate.confidence.toFixed(2)}<${ADMISSION_CONFIDENCE_THRESHOLD}`,
      nextAction: 'provide_additional_evidence_or_manual_review',
      evidenceStatus: 'unknown',
      checks: [
        { check: 'recommendation_kind_defer', status: 'not_applicable', basis: `recommendation kind is ${candidate.recommendationKind}` },
        { check: 'synthetic_fixture_exclusion', status: 'not_evaluated', basis: 'not derivable from the candidate record alone' },
        { check: 'input_evidence_empty', status: 'not_evaluated', basis: 'requires the pain signal, not stored on the candidate record' },
        { check: 'legacy_confidence_threshold', status: 'fail', basis: `confidence ${candidate.confidence.toFixed(2)} is below the unchanged ${ADMISSION_CONFIDENCE_THRESHOLD} threshold` },
        { check: 'output_evidence_nonempty', status: 'not_evaluated', basis: 'requires the diagnostician output, not stored on the candidate record' },
        { check: 'claim_aware_support', status: 'not_evaluated', basis: 'requires the claim-aware assessment material' },
      ],
    };
  }

  return {
    decision: 'admitted',
    reason: 'cli_partial_check_passed_confidence_and_kind',
    nextAction: 'none',
    evidenceStatus: 'unknown',
    checks: [
      { check: 'recommendation_kind_defer', status: 'not_applicable', basis: `recommendation kind is ${candidate.recommendationKind}` },
      { check: 'synthetic_fixture_exclusion', status: 'not_evaluated', basis: 'not derivable from the candidate record alone' },
      { check: 'input_evidence_empty', status: 'not_evaluated', basis: 'requires the pain signal, not stored on the candidate record' },
      { check: 'legacy_confidence_threshold', status: 'pass', basis: `confidence ${candidate.confidence.toFixed(2)} meets the unchanged ${ADMISSION_CONFIDENCE_THRESHOLD} threshold` },
      { check: 'output_evidence_nonempty', status: 'not_evaluated', basis: 'requires the diagnostician output, not stored on the candidate record' },
      { check: 'claim_aware_support', status: 'not_evaluated', basis: 'requires the claim-aware assessment material; the full gate re-runs it at intake' },
    ],
  };
}
