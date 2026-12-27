import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { applyRouterUpstreamFacts } from '../router-output-assembly.js';
import { DiagRouterOutputSchema, DiagnosticianOutputV2Schema } from '../../diagnostician-output.js';
import { DefaultDiagnosticianValidator } from '../../runner/default-validator.js';
import { MOCK_ROOT_CAUSE_OUTPUTS, MOCK_DISTILLER_OUTPUTS, MOCK_ROUTER_OUTPUTS } from '../../adapter/split-pipeline-fixtures.js';

describe('Stage C diagnosis identity', () => {
  const { diagnosisId: _id, rootCause: _rootCause, evidence: _evidence, confidence: _confidence, ...decision } = MOCK_ROUTER_OUTPUTS.R6;

  it('takes each actual predecessor identity, never the router or task id', async () => {
    for (const diagnosisId of ['stage-a-first-round', 'stage-a-next-round']) {
      const taskId = 'router-' + diagnosisId;
      const context = {
        rootCauseOutput: { ...MOCK_ROOT_CAUSE_OUTPUTS.R6, diagnosisId },
        distillerOutput: MOCK_DISTILLER_OUTPUTS.R6,
        distillerArtifactId: 'stage-b-artifact',
      };
      const raw = structuredClone(decision);
      const wrong = { ...structuredClone(decision), diagnosisId: 'mistyped-id' };
      expect(Value.Check(DiagRouterOutputSchema, raw)).toBe(true);
      expect(Value.Check(DiagRouterOutputSchema, wrong)).toBe(false);
      expect(Value.Check(DiagnosticianOutputV2Schema, raw)).toBe(false);
      applyRouterUpstreamFacts(raw, context, { taskId });
      // The transform also owns the value if invoked by a direct runner adapter.
      applyRouterUpstreamFacts(wrong, context, { taskId });
      expect(raw).toMatchObject({ diagnosisId });
      expect(wrong).toEqual(raw);
      expect(Value.Check(DiagnosticianOutputV2Schema, raw)).toBe(true);
      if (!Value.Check(DiagnosticianOutputV2Schema, raw)) throw new Error('missing final V2');
      expect((await new DefaultDiagnosticianValidator().validate(raw, taskId)).valid).toBe(true);
      expect(raw.diagnosisId).not.toBe(taskId);
    }
  });
});
