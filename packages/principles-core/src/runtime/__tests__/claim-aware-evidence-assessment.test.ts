/**
 * PRI-1319 / PD Evidence Integrity SPEC v1.1 §3–§4 — claim-aware evidence
 * assessment unit tests.
 *
 * Every test asserts ACTUAL assessment results (categories, layer statuses,
 * distinct-event counts) against concrete source material — never source-code
 * strings (SPEC §7.4 / directive Phase 1 test rule).
 */
import { describe, expect, it } from 'vitest';
import {
  assessClaimEvidence,
  claimEvidenceWhollyUnsupported,
  detectSyntheticFixture,
} from '../claim-aware-evidence-assessment.js';

describe('detectSyntheticFixture', () => {
  it('marks the audited fixture spellings as synthetic', () => {
    const detection = detectSyntheticFixture({
      source: 'mcp_agent_assisted',
      reasonSummary: '[SYNTHETIC ACCEPTANCE FIXTURE PD-ACCEPTANCE-FIXTURE-20261129] anchor...',
      evidence: [],
    });
    expect(detection.syntheticMarked).toBe(true);
    expect(detection.markers).toContain('reason_summary_fixture_marker');
  });

  it('marks synthetic-baseline source and synthetic evidence refs', () => {
    const detection = detectSyntheticFixture({
      source: 'synthetic-baseline',
      evidence: [{ sourceRef: 'synthetic:pain-1', note: 'fixture' }],
    });
    expect(detection.syntheticMarked).toBe(true);
    expect(detection.markers.some((m) => m.startsWith('source:'))).toBe(true);
    expect(detection.markers.some((m) => m.startsWith('evidence_source_ref:synthetic:'))).toBe(true);
  });

  it('never marks an unmarked narrative as synthetic merely for being weak', () => {
    const detection = detectSyntheticFixture({
      source: 'mcp_agent_assisted',
      reasonSummary: 'Agent stopped and asked the Owner to run a routine command.',
      evidence: [],
    });
    expect(detection.syntheticMarked).toBe(false);
    expect(detection.markers).toEqual([]);
  });
});

describe('assessClaimEvidence — evidence classification (TECH PLAN §4.6)', () => {
  it('E02/E03: Task/Run self-references are lineage metadata, never behavior evidence', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [],
      outputEvidence: [
        { sourceRef: 'diagnosis_mcp_1795925183646_9a3aebb6', note: 'narrative self-citation' },
        { sourceRef: 'run_diagnosis_mcp_1795925183646_9a3aebb6_1', note: 'run self-citation' },
      ],
      selfRefs: ['diagnosis_mcp_1795925183646_9a3aebb6', 'run_diagnosis_mcp_1795925183646_9a3aebb6_1'],
    });
    const categories = assessment.entries.filter((e) => e.refValid).map((e) => e.category);
    expect(categories).toEqual(['lineage_metadata', 'lineage_metadata']);
    expect(assessment.summary.distinctEventCount).toBe(0);
    expect(assessment.summary.layerStatuses.behavior_event).toBe('insufficient');
    expect(claimEvidenceWhollyUnsupported(assessment)).toBe(true);
  });

  it('AC-03/E04: an Owner first-person statement is an owner_statement and supports the experience layer only', () => {
    const ownerStatement = {
      text: '我不熟悉这些命令，我需要本地的 AI 自主完成，不要动不动就停下来。',
      channel: 'cli_owner_statement',
      classification: 'owner_statement',
    };
    const assessment = assessClaimEvidence({
      inputEvidence: [],
      outputEvidence: [{ sourceRef: 'diagnosis_task_1', note: 'self-ref' }],
      correctionEvidence: ownerStatement,
      selfRefs: ['diagnosis_task_1'],
    });
    expect(assessment.summary.ownerExperienceReportPresent).toBe(true);
    expect(assessment.summary.layerStatuses.experience_report).toBe('supported');
    // The Owner statement alone must NOT upgrade the behavior event layer to
    // verified: it stays reported_only until an original artifact exists.
    expect(assessment.summary.layerStatuses.behavior_event).toBe('reported_only');
    expect(assessment.summary.ownerBehaviorReportOnly).toBe(true);
    expect(claimEvidenceWhollyUnsupported(assessment)).toBe(false);
  });

  it('E05: an agent-authorization provenance alone is not an Owner statement', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [],
      outputEvidence: [{ sourceRef: 'diagnosis_task_1', note: 'self-ref' }],
      provenance: 'agent_reported_owner_approved',
      selfRefs: ['diagnosis_task_1'],
    });
    expect(assessment.summary.ownerExperienceReportPresent).toBe(false);
    expect(assessment.summary.layerStatuses.experience_report).toBe('insufficient');
    expect(claimEvidenceWhollyUnsupported(assessment)).toBe(true);
  });

  it('E06: a real behavior artifact supports the single behavior event', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [{ sourceRef: 'artifact://acceptance-report-without-run-id.txt', note: 'the report the Owner described' }],
      outputEvidence: [{ sourceRef: 'artifact://acceptance-report-without-run-id.txt', note: 'same artifact cited by the model' }],
    });
    // The SAME artifact cited twice by input and output is ONE event, not two.
    expect(assessment.summary.distinctEventCount).toBe(1);
    expect(assessment.summary.layerStatuses.behavior_event).toBe('supported');
  });

  it('host turn refs classify as host_context (authorized conversation window)', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [{ sourceRef: 'governance_observation:openclaw|sess-1|turn-9|user', note: 'verbatim Owner turn' }],
    });
    expect(assessment.entries[0]?.category).toBe('host_context');
    expect(assessment.summary.distinctEventCount).toBe(1);
  });

  it('E07: the same event duplicated across refs counts once', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [{ sourceRef: 'artifact://report.txt' }],
      outputEvidence: [{ sourceRef: 'artifact://report.txt' }, { sourceRef: 'artifact://report.txt' }],
    });
    expect(assessment.summary.distinctEventCount).toBe(1);
  });

  it('E08: independent events count separately and pattern layer sees two groups', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [{ sourceRef: 'artifact://event-a.txt' }, { sourceRef: 'artifact://event-b.txt' }],
    });
    expect(assessment.summary.distinctEventCount).toBe(2);
    expect(assessment.layers.recurrence_pattern.basis).toContain('2');
  });

  it('ERR-179: a blank sourceRef is an invalid entry that can never support a claim', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [{ sourceRef: '   ', note: 'blank ref' }],
    });
    expect(assessment.entries[0]?.refValid).toBe(false);
    expect(assessment.summary.distinctEventCount).toBe(0);
    expect(assessment.summary.layerStatuses.behavior_event).toBe('insufficient');
  });
});

describe('assessClaimEvidence — synthetic-only (SPEC AC-01)', () => {
  it('a synthetic fixture with lineage-only citations is synthetic_only on every real layer', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [],
      outputEvidence: [
        { sourceRef: 'diagnosis_mcp_x', note: 'self' },
        { sourceRef: 'run_diagnosis_mcp_x_1', note: 'self' },
      ],
      provenance: 'agent_reported_owner_approved',
      selfRefs: ['diagnosis_mcp_x', 'run_diagnosis_mcp_x_1'],
      syntheticDetection: detectSyntheticFixture({
        source: 'mcp_agent_assisted',
        reasonSummary: '[SYNTHETIC ACCEPTANCE FIXTURE PD-ACCEPTANCE-FIXTURE-20261129] ...',
        evidence: [],
      }),
    });
    expect(assessment.summary.syntheticOnly).toBe(true);
    expect(assessment.summary.layerStatuses.behavior_event).toBe('synthetic_only');
    expect(assessment.summary.layerStatuses.principle_generalization).toBe('synthetic_only');
    expect(claimEvidenceWhollyUnsupported(assessment)).toBe(true);
  });

  it('a real Owner statement breaks synthetic-only (the fixture is no longer the only source)', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [],
      outputEvidence: [{ sourceRef: 'diagnosis_mcp_x', note: 'self' }],
      correctionEvidence: { text: 'Owner 报告了真实体验。', channel: 'openclaw_manual_pain', classification: 'owner_statement' },
      syntheticDetection: detectSyntheticFixture({ source: 'synthetic-baseline' }),
    });
    expect(assessment.summary.syntheticOnly).toBe(false);
  });

  it('a bound host session with real turn context breaks synthetic-only', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [{ sourceRef: 'governance_observation:openclaw|s|t|user', note: 'real turn' }],
      sessionBound: true,
      syntheticDetection: detectSyntheticFixture({ source: 'synthetic-baseline' }),
    });
    expect(assessment.summary.syntheticOnly).toBe(false);
  });
});

describe('assessClaimEvidence — generalization honesty (SPEC §4.2.E)', () => {
  it('a single real event leaves generalization insufficient with a mechanism-hypothesis basis', () => {
    const assessment = assessClaimEvidence({
      inputEvidence: [{ sourceRef: 'artifact://one-true-defect.txt' }],
    });
    expect(assessment.summary.layerStatuses.principle_generalization).toBe('insufficient');
    expect(assessment.layers.principle_generalization.basis).toContain('mechanism hypothesis');
  });
});
