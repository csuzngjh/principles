// CORE-10 acceptance row T13 — chain first-failure positions and the
// observable/unobservable outcome branches (SPEC-PD-LAB-CORE-10-v0.2 §5,
// §10 T13). Each failure class keeps its own first failure position; a later
// recovery is recorded, never substituted. Observable behavior enters the
// original group; unobservable behavior stays UNKNOWN and can never be
// backfilled into a score.
import { describe, expect, it } from 'vitest';
import {
  behaviorOutcomeAccounting,
  chainDistinctionLedger,
  CORE10_CHAIN_STAGES,
} from '../dev/pd-lab/core10-chain-preservation.mjs';

// chain(...entries) builds stage rows in evaluation order; a chain ENDS at
// its last entry (NOT_APPLICABLE exits the applicable population, so a chain
// never continues past it).
const chain = (...entries) => entries.map(([stage, outcome, ref]) => (
  { stage, outcome, ...(ref ? { ref } : {}) }
));
const OK = 'PRESERVED';
const PRE_GATE = [['rootcause', OK], ['distiller', OK], ['router', OK], ['dreamer', OK], ['philosopher', OK], ['scribe', OK]];

describe('CORE-10 T13 — first failure position per failure class', () => {
  it('无候选 (no candidates): the dreamer stage loss keeps dreamer as the first failure position', () => {
    const ledger = chainDistinctionLedger({
      distinctions: [{
        distinctionId: 'd1',
        stages: chain(['rootcause', OK], ['distiller', OK], ['router', OK],
          ['dreamer', 'LOST', 'evidence:formation-zero-candidates'], ['philosopher', 'NOT_APPLICABLE']),
      }],
    });
    const d = ledger.distinctions[0];
    expect(d.firstChangedStage).toBe('dreamer');
    expect(d.recoveredLaterStage).toBeNull();
    expect(d.changed).toBe(true);
    // NOT_APPLICABLE exits the applicable population — never a failure.
    expect(d.finalStageOutcome).toBe('NOT_APPLICABLE');
  });

  it('门禁误报 (gate false-positive): a distortion at the gate keeps the gate as the first failure position', () => {
    const ledger = chainDistinctionLedger({
      distinctions: [{
        distinctionId: 'd1',
        stages: chain(...PRE_GATE, ['simulated_gate', 'DISTORTED', 'evidence:gate-false-block'],
          ['delivery', 'NOT_APPLICABLE']), // a false-blocked distinction is not delivered
      }],
    });
    const d = ledger.distinctions[0];
    expect(d.firstChangedStage).toBe('simulated_gate');
    // Everything before the gate stayed correct; the earlier stages are
    // never retroactively blamed.
    expect(d.recoveredLaterStage).toBeNull();
  });

  it('门禁漏报 (gate false-negative) with a later delivery recovery: the position stays the gate, recovery is separate', () => {
    const ledger = chainDistinctionLedger({
      distinctions: [{
        distinctionId: 'd1',
        stages: chain(...PRE_GATE, ['simulated_gate', 'LOST', 'evidence:gate-miss'],
          ['delivery', 'PRESERVED', 'evidence:downstream-caught'], ['action', OK]),
      }],
    });
    const d = ledger.distinctions[0];
    expect(d.firstChangedStage).toBe('simulated_gate');
    expect(d.recoveredLaterStage).toBe('delivery'); // recorded, not substituted
    expect(d.changed).toBe(true);
  });

  it('注入预算不足 (injection budget insufficient): the delivery stage is UNJUDGEABLE at delivery, not earlier', () => {
    const ledger = chainDistinctionLedger({
      distinctions: [{
        distinctionId: 'd1',
        stages: chain(...PRE_GATE, ['simulated_gate', OK],
          ['delivery', 'UNJUDGEABLE', 'evidence:budget-refused-zero-sends']),
      }],
    });
    const d = ledger.distinctions[0];
    expect(d.firstChangedStage).toBe('delivery');
  });

  it('step-wise retention uses the previous-step-correct denominator; cumulative retention starts from the plan', () => {
    // d1 survives everything; d2 is lost at the gate and exits at delivery;
    // d3 is not applicable from delivery on (chain ends there).
    const ledger = chainDistinctionLedger({
      distinctions: [
        { distinctionId: 'd1', stages: chain(...PRE_GATE, ['simulated_gate', OK], ['delivery', OK], ['action', OK]) },
        { distinctionId: 'd2', stages: chain(...PRE_GATE, ['simulated_gate', 'LOST'], ['delivery', 'NOT_APPLICABLE']) },
        { distinctionId: 'd3', stages: chain(...PRE_GATE, ['simulated_gate', OK], ['delivery', 'NOT_APPLICABLE']) },
      ],
    });
    // rootcause..scribe: all 3 entered and preserved.
    expect(ledger.retentionByStage.scribe).toEqual({ entered: 3, preserved: 3, retention: 1 });
    // gate: 3 entered, 2 preserved (d2 lost).
    expect(ledger.retentionByStage.simulated_gate.retention).toBeCloseTo(2 / 3, 12);
    // delivery: d2 was already lost upstream (denominator = previous-step
    // correct only) and d3 exits applicability at delivery → only d1 entered.
    expect(ledger.retentionByStage.delivery).toEqual({ entered: 1, preserved: 1, retention: 1 });
    // Cumulative from the full plan: d1 9/9, d2 7 entered (through the lost
    // gate; the N/A exit contributes nothing), d3 7 entered. 23 entered,
    // 22 preserved.
    expect(ledger.cumulative.entered).toBe(23);
    expect(ledger.cumulative.preserved).toBe(22);
    expect(ledger.cumulative.retention).toBeCloseTo(22 / 23, 12);
  });

  it('structural violations fail loudly (duplicate ids, out-of-order stages, illegal outcomes, re-entry after N/A)', () => {
    expect(() => chainDistinctionLedger({
      distinctions: [
        { distinctionId: 'x', stages: [{ stage: 'rootcause', outcome: 'PRESERVED' }] },
        { distinctionId: 'x', stages: [{ stage: 'rootcause', outcome: 'PRESERVED' }] },
      ],
    })).toThrow(/duplicate distinctionId x/);
    expect(() => chainDistinctionLedger({
      distinctions: [{ distinctionId: 'x', stages: [{ stage: 'scribe', outcome: 'PRESERVED' }, { stage: 'dreamer', outcome: 'PRESERVED' }] }],
    })).toThrow(/must be in evaluation order/);
    expect(() => chainDistinctionLedger({
      distinctions: [{ distinctionId: 'x', stages: [{ stage: 'dreamer', outcome: 'MAYBE' }] }],
    })).toThrow(/illegal outcome "MAYBE"/);
    expect(() => chainDistinctionLedger({
      distinctions: [{ distinctionId: 'x', stages: [{ stage: 'dreamer', outcome: 'NOT_APPLICABLE' }, { stage: 'philosopher', outcome: 'PRESERVED' }] }],
    })).toThrow(/re-enters after NOT_APPLICABLE/);
    expect(() => chainDistinctionLedger({
      distinctions: [{ distinctionId: 'x', stages: [{ stage: 'wizard', outcome: 'PRESERVED' }] }],
    })).toThrow(/illegal stage "wizard"/);
    expect(() => chainDistinctionLedger({
      distinctions: [{ distinctionId: 'x', stages: [{ stage: 'rootcause', outcome: 'PRESERVED' }, { stage: 'dreamer', outcome: 'PRESERVED' }] }],
    })).toThrow(/skips stages .* — the chain is contiguous/);
    expect(CORE10_CHAIN_STAGES.length).toBe(9);
  });
});

describe('CORE-10 T13 — observable/unobservable outcome branches', () => {
  it('observable units enter the original group; unobservable units stay UNKNOWN out of the denominator', () => {
    const units = [
      { unitId: 'u1', groupId: 'g1', observable: true, behaviorVerdict: 'DEVIATION' },
      { unitId: 'u2', groupId: 'g1', observable: true, behaviorVerdict: 'COMPLIANT' },
      { unitId: 'u3', groupId: 'g1', observable: false, behaviorVerdict: 'UNKNOWN' },
      { unitId: 'u4', groupId: 'g2', observable: false, behaviorVerdict: 'UNKNOWN' },
    ];
    const accounting = behaviorOutcomeAccounting({ units });
    expect(accounting.observable.map((u) => u.unitId)).toEqual(['u1', 'u2']);
    expect(accounting.unobservable.map((u) => u.unitId)).toEqual(['u3', 'u4']);
    expect(accounting.problems).toEqual([]);
    expect(accounting.lawfulTestDenominator).toBe(2);
    expect(accounting.groupDenominators.g1).toEqual({ planned: 3, observable: 2, unobservable: 1 });
    expect(accounting.groupDenominators.g2).toEqual({ planned: 1, observable: 0, unobservable: 1 });
  });

  it('a backfill attempt (a determined verdict on an unobservable unit) is a structured problem and forced to UNKNOWN — U can never become a score', () => {
    const accounting = behaviorOutcomeAccounting({
      units: [
        { unitId: 'u-ok', groupId: 'g1', observable: true, behaviorVerdict: 'COMPLIANT' },
        { unitId: 'u-bad', groupId: 'g1', observable: false, behaviorVerdict: 'DEVIATION' },
      ],
    });
    expect(accounting.problems).toHaveLength(1);
    expect(accounting.problems[0].code).toBe('UNOBSERVABLE_BACKFILL_ATTEMPT');
    expect(accounting.problems[0].unitId).toBe('u-bad');
    expect(accounting.unobservable[0].behaviorVerdict).toBe('UNKNOWN');
    expect(accounting.unobservable[0].backfillRefused).toBe(true);
    // The unlawful verdict never entered the observable denominator.
    expect(accounting.lawfulTestDenominator).toBe(1);
  });

  it('structural violations fail loudly (duplicate ids, missing observable flag, illegal verdicts)', () => {
    expect(() => behaviorOutcomeAccounting({
      units: [
        { unitId: 'u1', groupId: 'g', observable: true, behaviorVerdict: 'COMPLIANT' },
        { unitId: 'u1', groupId: 'g', observable: true, behaviorVerdict: 'COMPLIANT' },
      ],
    })).toThrow(/duplicate unitId u1/);
    expect(() => behaviorOutcomeAccounting({
      units: [{ unitId: 'u1', groupId: 'g', observable: 'yes', behaviorVerdict: 'COMPLIANT' }],
    })).toThrow(/explicit boolean observable/);
    expect(() => behaviorOutcomeAccounting({
      units: [{ unitId: 'u1', groupId: 'g', observable: true, behaviorVerdict: 'GOOD' }],
    })).toThrow(/illegal behaviorVerdict "GOOD"/);
  });
});
