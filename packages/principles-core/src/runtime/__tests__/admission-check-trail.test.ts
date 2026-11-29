/**
 * PRI-1319 / SPEC v1.1 §5.4 — admission check-trail tests.
 *
 * ERR-182 discipline: a status line describing N gate checks derives each
 * clause from its own witness field and is tested in the DISAGREEING
 * combinations, not only all-pass and all-fail. Each test below asserts the
 * FULL check trail (statuses + bases) of one specific material combination.
 */
import { describe, expect, it } from 'vitest';
import { evaluateAdmission, type AdmissionGateInput } from '../admission-gate.js';
import { assessClaimEvidence } from '../claim-aware-evidence-assessment.js';

function baseInput(overrides: Partial<AdmissionGateInput>): AdmissionGateInput {
  return {
    recommendationKind: 'principle',
    confidence: 0.8,
    evidenceCount: 2,
    inputEvidenceCount: 3,
    provenance: 'host_context_bound',
    ...overrides,
  };
}

describe('evaluateAdmission check trail (SPEC §5.4)', () => {
  it('all gates green → every check pass, decision admitted', () => {
    const result = evaluateAdmission(baseInput({}));
    expect(result.decision).toBe('admitted');
    expect(result.reason).toBe('evidence_sufficient');
    const byId = Object.fromEntries((result.checks ?? []).map((c) => [c.check, c.status]));
    expect(byId.recommendation_kind_defer).toBe('not_applicable');
    expect(byId.synthetic_fixture_exclusion).toBe('pass');
    expect(byId.input_evidence_empty).toBe('pass');
    expect(byId.legacy_confidence_threshold).toBe('pass');
    expect(byId.output_evidence_nonempty).toBe('pass');
    // No assessment supplied → honestly not_evaluated, never shown as pass.
    expect(byId.claim_aware_support).toBe('not_evaluated');
    expect(byId.admitted).toBe('pass');
  });

  it('defer short-circuits → downstream checks are not_evaluated, never pass', () => {
    const result = evaluateAdmission(baseInput({ recommendationKind: 'defer' }));
    expect(result.decision).toBe('deferred');
    const byId = Object.fromEntries((result.checks ?? []).map((c) => [c.check, c.status]));
    expect(byId.recommendation_kind_defer).toBe('pass');
    expect(byId.synthetic_fixture_exclusion).toBe('not_evaluated');
    expect(byId.input_evidence_empty).toBe('not_evaluated');
    expect(byId.legacy_confidence_threshold).toBe('not_evaluated');
    expect(byId.output_evidence_nonempty).toBe('not_evaluated');
  });

  it('AC-01: synthetic-only material is refused with the synthetic reason BEFORE confidence', () => {
    const result = evaluateAdmission(baseInput({
      confidence: 0.9,
      syntheticOnly: true,
      inputEvidenceCount: 0,
      provenance: 'agent_reported_owner_approved',
    }));
    expect(result.decision).toBe('needs_evidence');
    expect(result.reason).toBe('synthetic_fixture_not_admissible');
    const byId = Object.fromEntries((result.checks ?? []).map((c) => [c.check, c.status]));
    expect(byId.synthetic_fixture_exclusion).toBe('fail');
    expect(byId.legacy_confidence_threshold).toBe('not_evaluated');
    expect(byId.input_evidence_empty).toBe('not_evaluated');
  });

  it('exempt ≠ pass: agent authorization waiver records exempt with the authorization basis', () => {
    const result = evaluateAdmission(baseInput({
      inputEvidenceCount: 0,
      provenance: 'agent_reported_owner_approved',
    }));
    const inputCheck = (result.checks ?? []).find((c) => c.check === 'input_evidence_empty');
    expect(inputCheck?.status).toBe('exempt');
    expect(inputCheck?.basis).toContain('submission authorization');
    expect(inputCheck?.basis).toContain('not an Owner statement');
  });

  it('exempt basis names the Owner statement when that is what waived the condition', () => {
    const result = evaluateAdmission(baseInput({
      inputEvidenceCount: 0,
      ownerStatementPresent: true,
      provenance: 'automatic_hook',
    }));
    const inputCheck = (result.checks ?? []).find((c) => c.check === 'input_evidence_empty');
    expect(inputCheck?.status).toBe('exempt');
    expect(inputCheck?.basis).toContain('Owner statement');
  });

  it('G02: real evidence but legacy confidence below the unchanged 0.5 threshold still refuses', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [{ sourceRef: 'artifact://real-defect.txt' }],
      outputEvidence: [{ sourceRef: 'artifact://real-defect.txt' }],
    });
    const result = evaluateAdmission(baseInput({
      confidence: 0.45,
      evidenceAssessment: assessment,
    }));
    expect(result.decision).toBe('needs_evidence');
    expect(result.reason).toBe('confidence_below_threshold:0.45<0.5');
    const byId = Object.fromEntries((result.checks ?? []).map((c) => [c.check, c.status]));
    expect(byId.input_evidence_empty).toBe('pass');
    expect(byId.legacy_confidence_threshold).toBe('fail');
    expect(byId.claim_aware_support).toBe('not_evaluated');
  });

  it('G03/E02: lineage-only material refuses on claim support even with high confidence', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [],
      outputEvidence: [
        { sourceRef: 'diagnosis_t1', note: 'self' },
        { sourceRef: 'run_diagnosis_t1_1', note: 'self' },
      ],
      selfRefs: ['diagnosis_t1', 'run_diagnosis_t1_1'],
    });
    const result = evaluateAdmission(baseInput({
      confidence: 0.9,
      evidenceAssessment: assessment,
    }));
    expect(result.decision).toBe('needs_evidence');
    expect(result.reason).toBe('claim_evidence_insufficient');
    const byId = Object.fromEntries((result.checks ?? []).map((c) => [c.check, c.status]));
    expect(byId.legacy_confidence_threshold).toBe('pass');
    expect(byId.output_evidence_nonempty).toBe('pass');
    expect(byId.claim_aware_support).toBe('fail');
    expect(byId.admitted).toBe('not_evaluated');
  });

  it('owner experience statement + high confidence passes claim support (experience pain flows)', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [],
      outputEvidence: [{ sourceRef: 'diagnosis_t1', note: 'self' }],
      correctionEvidence: { text: 'Agent repeatedly stopped to ask me about routine commands.', channel: 'cli_owner_statement', classification: 'owner_statement' },
      selfRefs: ['diagnosis_t1'],
    });
    const result = evaluateAdmission(baseInput({
      confidence: 0.75,
      evidenceAssessment: assessment,
    }));
    expect(result.decision).toBe('admitted');
    const byId = Object.fromEntries((result.checks ?? []).map((c) => [c.check, c.status]));
    expect(byId.claim_aware_support).toBe('pass');
  });
});
