import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { DiagnosticianOutputV2Schema } from '../diagnostician-output.js';
import { validateDiagnosticianAssociations } from '../diagnostician-association-validation.js';
import { proposeShadowAssociations } from '../diagnostician-association-shadow.js';

function output(target: unknown = { type: 'recommendation_ref', recommendationRef: 'p' }) {
  return {
    schemaVersion: 'diagnostician-output-v2', valid: true, diagnosisId: 'd', summary: 's', rootCause: 'Design: s',
    violatedPrinciples: [{ principleId: '11111111-1111-4111-8111-111111111111', rationale: 'r' }], evidence: [{ sourceRef: 'e', note: 'n' }], confidence: 1,
    recommendations: [
      { kind: 'principle', recommendationRef: 'p', description: 'Principle', abstractedPrinciple: 'Keep scope bounded' },
      { kind: 'rule', recommendationRef: 'r', description: 'Rule', triggerPattern: 'write', action: 'check',
        principleAssociation: { status: 'linked', relation: 'implements', target, rationale: 'r', evidenceRefs: ['e'] } },
    ],
  };
}
const context = { principleIds: ['11111111-1111-4111-8111-111111111111'], evidenceRefs: ['e'] };

describe('opt-in V2 association reference checks', () => {
  it('proposes a canonical identity only via the principle candidate callback', () => {
    const value = output();
    const candidates = value.recommendations.map((sourceRecommendation, index) => ({ candidateId: `candidate-${index}`, artifactId: 'artifact', sourceRecommendation }));
    const resolve = (id: string) => {
      expect(id).toBe('candidate-0');
      return { status: 'resolved', candidateId: id, principleId: '11111111-1111-4111-8111-111111111111' };
    };
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates, resolvePrincipleCandidate: resolve })).toMatchObject({ ok: true, proposals: [{
      status: 'proposed', targetCandidateId: 'candidate-0', authorizesGeneration: false,
    }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates: candidates.slice(0, 1), resolvePrincipleCandidate: resolve })).toMatchObject({ proposals: [{ reason: 'candidate_mapping_invalid' }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates: candidates.map((row, i) => i === 1 ? { ...row, artifactId: 'foreign' } : row), resolvePrincipleCandidate: resolve })).toMatchObject({ proposals: [{ reason: 'candidate_mapping_invalid' }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates: candidates.map((row, i) => i === 1 ? { ...row, sourceRecommendation: { ...row.sourceRecommendation, description: 'tampered' } } : row), resolvePrincipleCandidate: resolve })).toMatchObject({ proposals: [{ reason: 'candidate_mapping_invalid' }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates, resolvePrincipleCandidate: () => ({ status: 'unresolved', reason: 'ledger_corrupt' }) })).toMatchObject({ proposals: [{ reason: 'ledger_corrupt' }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates, resolvePrincipleCandidate: () => ({ status: 'resolved', candidateId: 'wrong', principleId: '11111111-1111-4111-8111-111111111111' }) })).toMatchObject({ proposals: [{ status: 'unresolved' }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'foreign', candidates, resolvePrincipleCandidate: resolve })).toMatchObject({ proposals: [{ reason: 'candidate_mapping_invalid' }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates: [...candidates, ...candidates], resolvePrincipleCandidate: resolve })).toMatchObject({ proposals: [{ reason: 'candidate_mapping_invalid' }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates, resolvePrincipleCandidate: () => ({ status: 'unresolved' }) })).toMatchObject({ proposals: [{ reason: 'related_candidate_unresolved' }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates, resolvePrincipleCandidate: () => { throw new Error('unreadable'); } })).toMatchObject({ proposals: [{ reason: 'identity_source_unavailable' }] });
    expect(proposeShadowAssociations(value, context, { artifactId: 'artifact', candidates: null, resolvePrincipleCandidate: resolve })).toMatchObject({ ok: false, reason: 'candidate_material_invalid' });
  });
  it('PRI-1146 Clean Break: a V1 payload is rejected outright (no V1 schema exists to accept it)', () => {
    const legacy = { valid: true, diagnosisId: 'd', summary: 's', rootCause: 'r', violatedPrinciples: [], evidence: [], confidence: 1,
      recommendations: [{ kind: 'defer', description: 'defer' }] };
    expect(Value.Check(DiagnosticianOutputV2Schema, legacy)).toBe(false);
    expect(validateDiagnosticianAssociations(legacy, context)).toMatchObject({ ok: false, reason: 'output_invalid' });
  });
  it('links only the same-output principle ref without claiming semantic truth', () => {
    expect(validateDiagnosticianAssociations(output(), context)).toEqual({ ok: true, semanticCorrectness: 'not_evaluated',
      checks: [{ recommendationRef: 'r', status: 'linked', reason: 'references_valid' }] });
  });
  it('requires a canonical ID both in trusted context and violatedPrinciples', () => {
    const canonical = output({ type: 'canonical_principle', principleId: '11111111-1111-4111-8111-111111111111' });
    expect(validateDiagnosticianAssociations(canonical, context)).toMatchObject({ ok: true, checks: [{ status: 'linked' }] });
    expect(validateDiagnosticianAssociations(canonical, { ...context, principleIds: ['newly-added'] })).toMatchObject({ checks: [{ reason: 'principle_not_in_context' }] });
    canonical.violatedPrinciples = [];
    expect(validateDiagnosticianAssociations(canonical, context)).toMatchObject({ checks: [{ reason: 'principle_not_in_violated_principles' }] });
  });
  it('distinguishes principle_id_invalid from principle_not_in_context and validates prompt principleAssociation', () => {
    const invalidId = output({ type: 'canonical_principle', principleId: 'not-a-uuid' });
    invalidId.violatedPrinciples = [{ principleId: 'not-a-uuid', rationale: 'r' }];
    expect(validateDiagnosticianAssociations(invalidId, { ...context, principleIds: ['not-a-uuid'] }))
      .toMatchObject({ checks: [{ status: 'unresolved', reason: 'principle_id_invalid' }] });

    const promptWithAssoc = {
      ...output(),
      recommendations: [
        {
          kind: 'prompt',
          recommendationRef: 'pm',
          description: 'Prompt guidance',
          principleAssociation: {
            status: 'linked',
            relation: 'implements',
            target: { type: 'canonical_principle', principleId: '11111111-1111-4111-8111-111111111111' },
            rationale: 'implements canonical principle',
            evidenceRefs: ['e'],
          },
        },
      ],
    };
    expect(validateDiagnosticianAssociations(promptWithAssoc, context))
      .toMatchObject({ ok: true, checks: [{ recommendationRef: 'pm', status: 'linked', reason: 'references_valid' }] });
  });
  it.each(['missing', 'r'])('rejects a missing or non-principle ref %s', (ref) => {
    expect(validateDiagnosticianAssociations(output({ type: 'recommendation_ref', recommendationRef: ref }), context))
      .toMatchObject({ checks: [{ status: 'unresolved', reason: 'recommendation_target_invalid' }] });
  });
  it('fails duplicate refs rather than choosing the first recommendation', () => {
    const value = output();
    const [, rule] = value.recommendations;
    if (rule === undefined) throw new Error('Fixture rule missing');
    rule.recommendationRef = 'p';
    expect(validateDiagnosticianAssociations(value, context)).toMatchObject({ ok: false, reason: 'duplicate_recommendation_ref' });
  });
  it('does not use confidence to rescue evidence outside the input', () => {
    expect(validateDiagnosticianAssociations(output(), { ...context, evidenceRefs: ['other'] }))
      .toMatchObject({ checks: [{ status: 'unresolved', reason: 'evidence_not_in_context' }] });
  });
  it('rejects fabricated noncanonical IDs even when both model and allowlist agree', () => {
    const value = output({ type: 'canonical_principle', principleId: 'fake' });
    value.violatedPrinciples = [{ principleId: 'fake', rationale: 'r' }];
    expect(validateDiagnosticianAssociations(value, { ...context, principleIds: ['fake'] })).toMatchObject({ checks: [{ status: 'unresolved' }] });
  });
  it('accepts unresolved as valid diagnosis data', () => {
    const value: unknown = { ...output(), recommendations: [{ kind: 'rule', recommendationRef: 'r', description: 'r', triggerPattern: 't', action: 'a',
      principleAssociation: { status: 'unresolved', reason: 'insufficient_evidence' } }] };
    expect(validateDiagnosticianAssociations(value, context)).toMatchObject({ ok: true, checks: [{ status: 'unresolved', reason: 'insufficient_evidence' }] });
  });
  it.each([null, {}, { principleIds: [1], evidenceRefs: ['e'] }])('fails malformed context %j', (value) => {
    expect(validateDiagnosticianAssociations(output(), value)).toMatchObject({ ok: false, reason: 'context_invalid' });
  });
  it('rejects malformed array elements and empty linked evidence', () => {
    expect(Value.Check(DiagnosticianOutputV2Schema, { ...output(), recommendations: [null] })).toBe(false);
    const value = output();
    const association = value.recommendations[1]?.principleAssociation;
    if (association === undefined) throw new Error('Fixture association missing');
    association.evidenceRefs = [];
    expect(Value.Check(DiagnosticianOutputV2Schema, value)).toBe(false);
  });
});
