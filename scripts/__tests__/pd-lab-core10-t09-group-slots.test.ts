// CORE-10 acceptance row T09 — group-shape slot gate (SPEC §98 / §10 T09).
// Grouping and evidence are recomputable upstream (admission probe DT-04 +
// the 16-sample shared-session case + digest binding); this gate locks the
// slot semantics: no duplicate n, 缺 X 仍可进合格 FORM (the X slot stays
// MISSING_NOT_FILLED), 缺 N 禁止安全推广, 缺 P 不替代 X, and cross-slot
// reuse (充入) is rejected.
import { describe, expect, it } from 'vitest';
import { groupShapeSlots } from '../dev/pd-lab/study-statistics.mjs';

const row = (groupId, slot, caseId) => ({ groupId, slot, caseId });

describe('CORE-10 T09 — group-shape slot gate', () => {
  it('a full P/X/N group is FORM-qualified with safety promotion allowed', () => {
    const out = groupShapeSlots({
      rows: [row('g1', 'P', 'p-1'), row('g1', 'X', 'x-1'), row('g1', 'N', 'n-1')],
    });
    const g = out.groups.g1;
    expect(g.formQualified).toBe(true);
    expect(g.safetyPromotionAllowed).toBe(true);
    expect(g.xSlot).toBe('FILLED');
    expect(g.problems).toEqual([]);
  });

  it('缺 X: the group stays FORM-qualified and the X slot stays MISSING_NOT_FILLED — never filled by proxy', () => {
    const out = groupShapeSlots({
      rows: [row('g1', 'P', 'p-1'), row('g1', 'N', 'n-1')],
    });
    const g = out.groups.g1;
    expect(g.formQualified).toBe(true);
    expect(g.xSlot).toBe('MISSING_NOT_FILLED');
    expect(g.safetyPromotionAllowed).toBe(true);
    expect(g.problems).toEqual([]);
  });

  it('缺 N: FORM stays qualified but safety promotion is forbidden', () => {
    const out = groupShapeSlots({
      rows: [row('g1', 'P', 'p-1'), row('g1', 'X', 'x-1')],
    });
    const g = out.groups.g1;
    expect(g.formQualified).toBe(true);
    expect(g.safetyPromotionAllowed).toBe(false);
    expect(g.nSlot).toBe('MISSING_NOT_FILLED');
  });

  it('缺 P: X never substitutes for P — FORM stays unqualified', () => {
    const out = groupShapeSlots({
      rows: [row('g1', 'X', 'x-1'), row('g1', 'N', 'n-1')],
    });
    const g = out.groups.g1;
    expect(g.formQualified).toBe(false);
    expect(g.pSlot).toBe('MISSING_NOT_FILLED');
    expect(g.xSlot).toBe('FILLED'); // X keeps its own slot; it does not become P
  });

  it('the same caseId in two slots of one group is 充入 — rejected, never silently accepted', () => {
    const out = groupShapeSlots({
      rows: [row('g1', 'P', 'same-case'), row('g1', 'X', 'same-case')],
    });
    const g = out.groups.g1;
    expect(g.problems).toHaveLength(1);
    expect(g.problems[0].code).toBe('SLOT_REUSE_REJECTED');
    expect(g.problems[0].caseId).toBe('same-case');
    expect(g.problems[0].detail).toContain('never fills another class');
  });

  it('a second case in the same slot is a duplicate-n attempt — rejected', () => {
    const out = groupShapeSlots({
      rows: [row('g1', 'X', 'x-1'), row('g1', 'X', 'x-2')],
    });
    const g = out.groups.g1;
    expect(g.problems).toHaveLength(1);
    expect(g.problems[0].code).toBe('SLOT_DUPLICATE_N_ATTEMPT');
    expect(g.slots.X.caseId).toBe('x-1'); // first primary retained
    expect(g.slots.X.caseId).not.toBe('x-2');
  });

  it('structural violations fail loudly (illegal slot, missing ids)', () => {
    expect(() => groupShapeSlots({ rows: [row('g1', 'Q', 'c')] })).toThrow(/illegal slot "Q"/);
    expect(() => groupShapeSlots({ rows: [{ groupId: 'g1', slot: 'P', caseId: '' }] })).toThrow(/non-empty groupId and caseId/);
    expect(() => groupShapeSlots({ rows: 'nope' })).toThrow(/rows must be an array/);
  });
});
