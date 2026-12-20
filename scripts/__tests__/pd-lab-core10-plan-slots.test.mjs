// CORE-10 v0.3 WP2 acceptance rows V11 (独立重复与顺序) and V12 (身份恢复) —
// exercised through the real plan-slot module (SPEC-PD-LAB-CORE-10 v0.3
// §5.2/§9.1-03/§10) and the REAL CLI subprocess (no handler-only tests; a
// startup crash is never treated as a valid rejection). Synthetic fixtures
// only: no real data, no model calls.
//
// V11: slot totals (g=6,r=3 → 36/72/36; g=10,r=3 → 60/120/60), partial
//      repeatRunPicks → rep0-only units, frozen arm order = plannedArmOrder
//      semantics ((rank+rep)%2, digest-sorted groups, odd AND even group
//      counts), A/A dual sequence.
// V12: bidirectional plan/records reconciliation — matched / missing /
//      duplicates / extras / orphanReceipts / upstreamBlocked, digest-frozen
//      denominator (tampered plan refuses; partial re-run success never flips
//      ok), CLI build→write→reread→reconcile roundtrip, exit 0/1/2.
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PLAN_SLOTS_VERSION,
  UPSTREAM_BLOCKED_TERMINAL,
  buildStudyPlan,
  canonicalJson,
  computePlanDigest,
  reconcilePlanSlots,
  slotIdentityKey,
  swapPositionAudit,
  verifyPlanDigest,
} from '../dev/pd-lab/core10-plan-slots.mjs';
import { pairArmOrder } from '../dev/pd-lab/study-statistics.mjs';
// Harness-side ordering authority (read-only reuse): the plan module's
// frozenArmOrder must agree with plannedArmOrder byte for byte.
import { plannedArmOrder } from '../../experiment/prompt-v2/scripts/ab/ab-lib.mjs';

const SEED = 'core10-freeze-plan';
const CMP = 'cmp-core10-v03';
const CONFIGS = {
  pairs: { pair1: { baseline: 'A', candidate: 'D' }, pair2: { baseline: 'B', candidate: 'C' } },
  aa: { arm1: 'A1', arm2: 'A2' },
};

function groupsOf(n, eventsPerGroup = 1) {
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < eventsPerGroup; j += 1) {
      rows.push({ groupId: `sg-${String(i).padStart(2, '0')}`, eventId: `ev-${i}-${j}`, sourceGroupRef: `ref-${i}` });
    }
  }
  return rows;
}
const allPicks = (groups) => groups.map(({ groupId, eventId }) => ({ groupId, eventId }));

function build({ n = 6, r = 3, picks, groups, targetArmPerGroup } = {}) {
  const gs = groups ?? groupsOf(n);
  return buildStudyPlan({
    groups: gs,
    repetitionsPerGroup: r,
    pickFullRepetitions: picks === undefined ? allPicks(gs) : picks,
    configs: CONFIGS,
    seed: SEED,
    comparisonId: CMP,
    ...(targetArmPerGroup !== undefined ? { targetArmPerGroup } : {}),
  });
}

/** One SUCCESS receipt per planned slot (natural identity subset + receipt digest). */
function recordsFor(plan, { skipSlotIds = [], terminalFor = () => 'SUCCESS', withoutReceiptFor = () => false } = {}) {
  return plan.slots
    .filter((slot) => !skipSlotIds.includes(slot.slotId))
    .map((slot) => ({
      pairId: slot.pairId,
      groupId: slot.groupId,
      eventId: slot.eventId,
      rep: slot.rep,
      arm: slot.arm,
      stage: slot.stage,
      terminal: terminalFor(slot),
      ...(withoutReceiptFor(slot) ? {} : { receiptDigest: createHash('sha256').update(slot.slotId).digest('hex') }),
    }));
}

const count = (slots, predicate) => slots.filter(predicate).length;

describe('V11 — slot totals (plan slots, not request counts)', () => {
  it('g=6 r=3 all-picks → prefix=36, late=72, aa=36 (144 slots)', () => {
    const plan = build({ n: 6, r: 3 });
    expect(plan.totals).toEqual({ unitReps: 18, prefix: 36, late: 72, aa: 36, slots: 144 });
    expect(plan.slots.length).toBe(144);
    // Count the real slots, not the header claim.
    expect(count(plan.slots, (s) => s.stage === 'prefix')).toBe(36);
    expect(count(plan.slots, (s) => s.stage === 'late')).toBe(72);
    expect(count(plan.slots, (s) => s.stage === 'full')).toBe(36);
    // Per-pair witnesses: each pair holds its own prefix (1 per unit-rep) and
    // two late paths per prefix (2 per unit-rep).
    expect(count(plan.slots, (s) => s.pairId === 'pair1' && s.stage === 'prefix')).toBe(18);
    expect(count(plan.slots, (s) => s.pairId === 'pair2' && s.stage === 'prefix')).toBe(18);
    expect(count(plan.slots, (s) => s.pairId === 'pair1' && s.stage === 'late')).toBe(36);
    expect(count(plan.slots, (s) => s.pairId === 'pair2' && s.stage === 'late')).toBe(36);
    // A/A seats are per-arm independent generations.
    expect(count(plan.slots, (s) => s.pairId === 'aa' && s.arm === 'A1')).toBe(18);
    expect(count(plan.slots, (s) => s.pairId === 'aa' && s.arm === 'A2')).toBe(18);
    // Every slot identity is unique.
    expect(new Set(plan.slots.map((s) => s.slotId)).size).toBe(144);
    expect(new Set(plan.slots.map((s) => slotIdentityKey(s))).size).toBe(144);
  });

  it('g=10 r=3 all-picks → prefix=60, late=120, aa=60', () => {
    const plan = build({ n: 10, r: 3 });
    expect(plan.totals).toEqual({ unitReps: 30, prefix: 60, late: 120, aa: 60, slots: 240 });
    expect(count(plan.slots, (s) => s.stage === 'prefix')).toBe(60);
    expect(count(plan.slots, (s) => s.stage === 'late')).toBe(120);
    expect(count(plan.slots, (s) => s.stage === 'full')).toBe(60);
  });

  it('partial picks: unpicked units run rep0 only — totals follow Σ unit-reps', () => {
    const groups = groupsOf(6);
    const picks = allPicks([groups[0], groups[3]]);
    const plan = build({ groups, r: 3, picks });
    // 2 picked units × 3 reps + 4 unpicked units × 1 rep = 10 unit-reps.
    expect(plan.totals).toEqual({ unitReps: 10, prefix: 20, late: 40, aa: 20, slots: 80 });
    const repsOf = (groupId) => plan.groups.find((g) => g.groupId === groupId).reps;
    expect(repsOf('sg-00')).toEqual([0, 1, 2]);
    expect(repsOf('sg-03')).toEqual([0, 1, 2]);
    for (const groupId of ['sg-01', 'sg-02', 'sg-04', 'sg-05']) {
      expect(repsOf(groupId)).toEqual([0]);
      expect(count(plan.slots, (s) => s.groupId === groupId && s.rep !== 0)).toBe(0);
      expect(count(plan.slots, (s) => s.groupId === groupId && s.rep === 0)).toBe(8);
    }
  });

  it('display policy is structural: pair1=E1, pair2=E0, baseline keeps L, candidate ablated, A/A full E1L1', () => {
    const plan = build({ n: 2, r: 1 });
    const pair1Prefix = plan.slots.find((s) => s.pairId === 'pair1' && s.stage === 'prefix');
    const pair2Prefix = plan.slots.find((s) => s.pairId === 'pair2' && s.stage === 'prefix');
    expect(pair1Prefix).toMatchObject({ E: 1, L: null, arm: null });
    expect(pair2Prefix).toMatchObject({ E: 0, L: null, arm: null });
    const lateOf = (arm) => plan.slots.find((s) => s.stage === 'late' && s.arm === arm);
    expect(lateOf('A')).toMatchObject({ pairId: 'pair1', E: 1, L: 1 });
    expect(lateOf('D')).toMatchObject({ pairId: 'pair1', E: 1, L: 0 });
    expect(lateOf('B')).toMatchObject({ pairId: 'pair2', E: 0, L: 1 });
    expect(lateOf('C')).toMatchObject({ pairId: 'pair2', E: 0, L: 0 });
    const aa1 = plan.slots.find((s) => s.pairId === 'aa' && s.arm === 'A1');
    const aa2 = plan.slots.find((s) => s.pairId === 'aa' && s.arm === 'A2');
    expect(aa1).toMatchObject({ E: 1, L: 1, stage: 'full' });
    expect(aa2).toMatchObject({ E: 1, L: 1, stage: 'full' });
  });
});

describe('V11 — frozen arm order (plannedArmOrder semantics)', () => {
  it('same group rep0/rep1 first arms alternate in the reverse direction', () => {
    const plan = build({ n: 6, r: 3 });
    for (const pairId of ['pair1', 'pair2', 'aa']) {
      const slots = plan.slots.filter((s) => s.pairId === pairId && s.stage === 'prefix' || s.pairId === 'aa' && s.stage === 'full');
      const byUnit = new Map();
      for (const slot of slots) {
        byUnit.set(`${slot.groupId}`, (byUnit.get(slot.groupId) ?? []).concat(slot));
      }
      for (const list of byUnit.values()) {
        const rep0 = list.find((s) => s.rep === 0);
        const rep1 = list.find((s) => s.rep === 1);
        const rep2 = list.find((s) => s.rep === 2);
        expect(rep1.frozenArmOrder.firstArm).toBe(rep0.frozenArmOrder.secondArm);
        expect(rep1.frozenArmOrder.secondArm).toBe(rep0.frozenArmOrder.firstArm);
        expect(rep2.frozenArmOrder.firstArm).toBe(rep0.frozenArmOrder.firstArm);
      }
    }
  });

  // Cross-authority witness: the plan's order must equal the harness-side
  // plannedArmOrder for the same (seed, comparisonId, groups, rep) — odd AND
  // even group counts, digest-sorted across groups.
  for (const n of [5, 6]) {
    it(`agrees with ab-lib plannedArmOrder for every group/rep (g=${n}, odd and even)`, () => {
      const groups = groupsOf(n);
      const plan = build({ groups, r: 3 });
      const dataset = {
        core10: { seed: SEED, comparisonId: CMP },
        samples: groups.map((g, i) => ({ experimentPainId: `p-${i}`, sourceGroupId: g.groupId })),
      };
      // rankOrder = digest-sorted group ids (same tuple authority).
      const digestSorted = [...new Set(groups.map((g) => g.groupId))]
        .map((groupId) => ({ groupId, ...pairArmOrder({ seed: SEED, comparisonId: CMP, groupId, candidateArm: 'D', referenceArm: 'A' }) }))
        .sort((a, b) => a.digestHex.localeCompare(b.digestHex))
        .map((row) => row.groupId);
      expect(plan.rankOrder).toEqual(digestSorted);

      const sampleByGroup = new Map(dataset.samples.map((s) => [s.sourceGroupId, s]));
      for (const slot of plan.slots) {
        if (slot.pairId === 'aa') {
          const expected = plannedArmOrder(dataset, sampleByGroup.get(slot.groupId), slot.rep, 'run-x', ['A1', 'A2']);
          expect(slot.frozenArmOrder.firstArm).toBe(expected[0]);
          expect(slot.frozenArmOrder.secondArm).toBe(expected[1]);
        } else {
          const baseline = plan.configs.pairs[slot.pairId].baseline;
          const candidate = plan.configs.pairs[slot.pairId].candidate;
          const expected = plannedArmOrder(dataset, sampleByGroup.get(slot.groupId), slot.rep, 'run-x', [baseline, candidate]);
          expect(slot.frozenArmOrder.firstArm).toBe(expected[0]);
          expect(slot.frozenArmOrder.secondArm).toBe(expected[1]);
        }
      }
    });
  }

  it('rejects malformed study inputs (fail-loud, rc-3)', () => {
    expect(() => buildStudyPlan({ groups: [], repetitionsPerGroup: 3, pickFullRepetitions: [], configs: CONFIGS, seed: SEED, comparisonId: CMP })).toThrow(/non-empty array/);
    expect(() => build({ groups: [{ groupId: 'g', eventId: 'e' }, { groupId: 'g', eventId: 'e' }] })).toThrow(/duplicate \(groupId,eventId\)/);
    expect(() => build({ r: 0 })).toThrow(/repetitionsPerGroup/);
    expect(() => build({ picks: [{ groupId: 'sg-00', eventId: 'ev-rogue' }] })).toThrow(/undeclared unit .*investigated first/);
    expect(() => build({ picks: [{ groupId: 'sg-00', eventId: 'ev-0-0' }, { groupId: 'sg-00', eventId: 'ev-0-0' }] })).toThrow(/duplicate pickFullRepetitions/);
    expect(() => build({ targetArmPerGroup: { 'sg-09': 'A' } })).toThrow(/undeclared groupId/);
    expect(() => build({ targetArmPerGroup: { 'sg-00': 'Z' } })).toThrow(/not one of the configured arms/);
    expect(() => buildStudyPlan({
      groups: groupsOf(2), repetitionsPerGroup: 1, pickFullRepetitions: [],
      configs: { pairs: { pair1: { baseline: 'A', candidate: 'A' }, pair2: { baseline: 'B', candidate: 'C' } }, aa: { arm1: 'A1', arm2: 'A2' } },
      seed: SEED, comparisonId: CMP,
    })).toThrow(/baseline and candidate must differ/);
    expect(() => buildStudyPlan({
      groups: groupsOf(2), repetitionsPerGroup: 1, pickFullRepetitions: [],
      configs: { pairs: { pair1: { baseline: 'A', candidate: 'D' }, pair2: { baseline: 'A', candidate: 'C' } }, aa: { arm1: 'A1', arm2: 'A2' } },
      seed: SEED, comparisonId: CMP,
    })).toThrow(/arm identity collision/);
    expect(() => buildStudyPlan({
      groups: groupsOf(2), repetitionsPerGroup: 1, pickFullRepetitions: [],
      configs: { pairs: { pair1: { baseline: 'A', candidate: 'D' }, pair2: { baseline: 'B', candidate: 'C' } }, aa: { arm1: 'A2', arm2: 'A2' } },
      seed: SEED, comparisonId: CMP,
    })).toThrow(/arm1 and arm2 must differ/);
    expect(() => buildStudyPlan({ groups: groupsOf(2), repetitionsPerGroup: 1, pickFullRepetitions: [], configs: CONFIGS, seed: '', comparisonId: CMP })).toThrow(/seed must be a non-empty string/);
    expect(() => canonicalJson(undefined)).toThrow(/undefined is not serializable/);
  });
});

describe('V12 — bidirectional reconciliation', () => {
  it('all planned slots matched → ok=true with clean anomaly buckets', () => {
    const plan = build({ n: 6, r: 3 });
    const report = reconcilePlanSlots({ plan, records: recordsFor(plan) });
    expect(report.ok).toBe(true);
    expect(report.matched).toBe(144);
    expect(report.missing).toEqual([]);
    expect(report.duplicates).toEqual([]);
    expect(report.extras).toEqual([]);
    expect(report.orphanReceipts).toEqual([]);
    expect(report.upstreamBlocked).toEqual([]);
    expect(report.counts).toMatchObject({ plannedSlots: 144, records: 144, terminalRecords: 144, matchedSlots: 144 });
    expect(report.planDigest).toBe(plan.planDigest);
    expect(report.studyId).toBe(plan.studyId);
  });

  it('one slot without a record → missing, ok=false, matched=143', () => {
    const plan = build({ n: 6, r: 3 });
    const skipped = plan.slots[70];
    const report = reconcilePlanSlots({ plan, records: recordsFor(plan, { skipSlotIds: [skipped.slotId] }) });
    expect(report.ok).toBe(false);
    expect(report.matched).toBe(143);
    expect(report.missing.length).toBe(1);
    expect(report.missing[0]).toMatchObject({ slotId: skipped.slotId, pairId: skipped.pairId, groupId: skipped.groupId, eventId: skipped.eventId, rep: skipped.rep, arm: skipped.arm, stage: skipped.stage });
    expect(report.missing[0].slotKey).toBe(slotIdentityKey(skipped));
  });

  it('two terminal records for one slot → duplicate, ok stays false', () => {
    const plan = build({ n: 2, r: 1 });
    const target = plan.slots.find((s) => s.stage === 'late' && s.arm === 'D');
    const records = recordsFor(plan);
    records.push({ pairId: target.pairId, groupId: target.groupId, eventId: target.eventId, rep: target.rep, arm: target.arm, stage: target.stage, terminal: 'SUCCESS' });
    const report = reconcilePlanSlots({ plan, records });
    expect(report.ok).toBe(false);
    expect(report.duplicates.length).toBe(1);
    expect(report.duplicates[0].slotId).toBe(target.slotId);
    expect(report.duplicates[0].terminals).toEqual(['SUCCESS', 'SUCCESS']);
    expect(report.matched).toBe(16); // the slot is matched once even with two terminals
  });

  it('out-of-plan record → extra; receipt-bearing unresolvable record → orphanReceipt (distinct buckets)', () => {
    const plan = build({ n: 2, r: 1 });
    const extraRecord = { groupId: 'sg-00', eventId: 'ev-rogue', rep: 0, arm: 'A', stage: 'late', terminal: 'SUCCESS' };
    const orphanRecord = { groupId: 'sg-00', eventId: 'ev-also-rogue', rep: 0, arm: 'A', stage: 'late', terminal: 'SUCCESS', receiptDigest: 'deadbeef' };
    const report = reconcilePlanSlots({ plan, records: [...recordsFor(plan), extraRecord, orphanRecord] });
    expect(report.ok).toBe(false);
    expect(report.extras.length).toBe(1);
    expect(report.extras[0]).toMatchObject({ eventId: 'ev-rogue', reason: 'NO_PLAN_SLOT' });
    expect(report.orphanReceipts.length).toBe(1);
    expect(report.orphanReceipts[0]).toMatchObject({ eventId: 'ev-also-rogue', receiptDigest: 'deadbeef', reason: 'NO_PARENT_SLOT' });
  });

  it('foreign lineage (wrong studyId) never matches a planned slot (rc-6)', () => {
    const plan = build({ n: 2, r: 1 });
    const foreign = { studyId: 'core10-study:other:seed', groupId: 'sg-00', eventId: 'ev-0-0', rep: 0, arm: 'A', stage: 'late', terminal: 'SUCCESS' };
    const report = reconcilePlanSlots({ plan, records: [...recordsFor(plan), foreign] });
    expect(report.ok).toBe(false);
    expect(report.extras.length).toBe(1);
    expect(report.extras[0].studyId).toBe('core10-study:other:seed');
  });

  it('upstreamBlocked: explicit markers are not missing; 3/5 re-run success keeps ok=false; blockers restore ok', () => {
    const plan = build({ n: 6, r: 3 });
    // Take five planned late slots as the watched denominator slice.
    const watched = plan.slots.filter((s) => s.stage === 'late').slice(0, 5);
    const watchedIds = new Set(watched.map((s) => s.slotId));
    const inSlice = (records) => records.filter((r) => watched.some((s) => s.pairId === r.pairId && s.groupId === r.groupId && s.eventId === r.eventId && s.rep === r.rep && s.arm === r.arm && s.stage === r.stage));
    // Partial re-run: 3 of the 5 watched slots succeed — ok must stay false.
    const partialRecords = recordsFor(plan, { skipSlotIds: watched.slice(3).map((s) => s.slotId) });
    const reportPartial = reconcilePlanSlots({ plan, records: partialRecords });
    expect(reportPartial.ok).toBe(false);
    expect(inSlice(reportPartial.missing).length).toBe(2);
    // Explicit upstream-blocked markers for the remaining two watched slots.
    const blockedRecords = watched.slice(3).map((slot) => ({
      pairId: slot.pairId, groupId: slot.groupId, eventId: slot.eventId, rep: slot.rep, arm: slot.arm, stage: slot.stage,
      terminal: UPSTREAM_BLOCKED_TERMINAL, receiptDigest: createHash('sha256').update(`blocked-${slot.slotId}`).digest('hex'),
    }));
    const reportBlocked = reconcilePlanSlots({ plan, records: [...partialRecords, ...blockedRecords] });
    expect(reportBlocked.ok).toBe(true);
    expect(reportBlocked.matched).toBe(142);
    expect(reportBlocked.missing.length).toBe(0);
    expect(reportBlocked.upstreamBlocked.length).toBe(2);
    expect(reportBlocked.upstreamBlocked.every((entry) => entry.terminal === 'UPSTREAM_BLOCKED')).toBe(true);
    expect(reportBlocked.counts.blockedRecords).toBe(2);
    // The success-first path never got substituted: the two slots are in
    // upstreamBlocked, not matched.
    expect(reportBlocked.counts.terminalRecords).toBe(142);
  });

  it('a blocked marker on an UNPLANNED slot is not upstreamBlocked — it is an orphan/extra', () => {
    const plan = build({ n: 2, r: 1 });
    const rogueBlocked = { groupId: 'sg-00', eventId: 'ev-rogue', rep: 0, arm: 'A', stage: 'late', terminal: UPSTREAM_BLOCKED_TERMINAL };
    const report = reconcilePlanSlots({ plan, records: [...recordsFor(plan), rogueBlocked] });
    expect(report.ok).toBe(false);
    expect(report.upstreamBlocked).toEqual([]);
    expect(report.extras.length).toBe(1);
    expect(report.extras[0].terminal).toBe('UPSTREAM_BLOCKED');
  });

  it('tampered plan refuses reconciliation outright — the denominator cannot be edited to fit records', () => {
    const plan = build({ n: 2, r: 1 });
    const tampered = JSON.parse(JSON.stringify(plan));
    tampered.slots.pop(); // shrink the denominator (the success-substitution attack)
    expect(verifyPlanDigest(tampered)).toMatchObject({ ok: false, reason: 'PLAN_DIGEST_MISMATCH' });
    expect(() => reconcilePlanSlots({ plan: tampered, records: recordsFor(tampered) })).toThrow(/PLAN_DIGEST_MISMATCH.*digest-frozen/);
  });

  it('record validation fails loudly: ambiguity, unknown fields, missing arm/terminal/rep', () => {
    const plan = build({ n: 2, r: 1 });
    const records = recordsFor(plan);
    expect(() => reconcilePlanSlots({ plan, records: [...records, { arm: 'A', rep: 0, terminal: 'SUCCESS' }] })).toThrow(/ambiguous.*matches 2 planned slots.*disambiguate/);
    expect(() => reconcilePlanSlots({ plan, records: [...records, { groupId: 'sg-00', eventId: 'ev-0-0', rep: 0, arm: 'A', stage: 'late', terminal: 'SUCCESS', groupld: 'typo' }] })).toThrow(/unknown record field/);
    expect(() => reconcilePlanSlots({ plan, records: [{ groupId: 'sg-00', eventId: 'ev-0-0', rep: 0, stage: 'late', terminal: 'SUCCESS' }] })).toThrow(/arm field/);
    expect(() => reconcilePlanSlots({ plan, records: [{ groupId: 'sg-00', eventId: 'ev-0-0', rep: 0, arm: 'A', stage: 'late', terminal: '' }] })).toThrow(/terminal/);
    expect(() => reconcilePlanSlots({ plan, records: [{ groupId: 'sg-00', eventId: 'ev-0-0', rep: -1, arm: 'A', stage: 'late', terminal: 'SUCCESS' }] })).toThrow(/rep must be a non-negative integer/);
    expect(() => reconcilePlanSlots({ plan, records: 'nope' })).toThrow(/records must be an array/);
    expect(() => reconcilePlanSlots({ plan: { slots: [] }, records })).toThrow(/planDigest/);
  });
});

describe('plan freeze digest', () => {
  it('same inputs → byte-equal plans and identical digest (deterministic, no clock)', () => {
    const a = build({ n: 5, r: 3 });
    const b = build({ n: 5, r: 3 });
    expect(a).toEqual(b);
    expect(a.planDigest).toBe(b.planDigest);
    expect(a.planDigest).toBe(computePlanDigest(a.slots));
    expect(verifyPlanDigest(a)).toEqual({ ok: true, planDigest: a.planDigest });
  });

  it('changing ANY slot field (or slot order) changes the digest', () => {
    const plan = build({ n: 2, r: 1 });
    // Every edit targets a slot chosen by predicate so the mutation is never
    // a no-op on the pre-edit value.
    const fieldEdits = [
      (slots) => { slots[0].rep += 99; },
      (slots) => { slots.find((s) => s.stage === 'late' && s.arm === 'A').arm = 'Z'; },
      (slots) => { slots.find((s) => s.stage === 'prefix').stage = 'late'; },
      (slots) => { const s = slots.find((s) => s.pairId === 'pair2'); s.E = s.E === 0 ? 1 : 0; },
      (slots) => { slots.find((s) => s.stage === 'late' && s.arm === 'D').L = 1; },
      (slots) => { slots.find((s) => s.stage === 'full').groupId = 'sg-rogue'; },
      (slots) => { slots[0].frozenArmOrder.firstArm = 'X'; },
      (slots) => { slots[1].slotId = 'edited'; },
    ];
    for (const edit of fieldEdits) {
      const mutated = JSON.parse(JSON.stringify(plan));
      edit(mutated.slots);
      expect(computePlanDigest(mutated.slots)).not.toBe(plan.planDigest);
    }
    const reordered = JSON.parse(JSON.stringify(plan));
    reordered.slots.reverse();
    expect(computePlanDigest(reordered.slots)).not.toBe(plan.planDigest);
  });

  it('survives a JSON roundtrip; canonicalJson is key-order independent', () => {
    const plan = build({ n: 2, r: 1 });
    const roundtrip = JSON.parse(JSON.stringify(plan));
    expect(verifyPlanDigest(roundtrip)).toEqual({ ok: true, planDigest: plan.planDigest });
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, 4] } })).toBe(canonicalJson({ a: { c: [3, 4], d: 2 }, b: 1 }));
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
});

describe('swapPositionAudit — A/A dual sequence for blind eval (position preference only)', () => {
  it('emits forward+swapped sequences per A/A pair, balanced counts, real slotIds', () => {
    const plan = build({ n: 6, r: 3 });
    const audit = swapPositionAudit(plan);
    expect(audit.counts.aaPairs).toBe(18);
    expect(audit.counts.arm1First + audit.counts.arm2First).toBe(18);
    expect(audit.pairs.length).toBe(18);
    const aaSlotIds = new Set(plan.slots.filter((s) => s.pairId === 'aa').map((s) => s.slotId));
    for (const pair of audit.pairs) {
      expect(pair.swapped).toEqual([pair.forward[1], pair.forward[0]]);
      expect(pair.forward).toHaveLength(2);
      expect(aaSlotIds.has(pair.slotIds.forward)).toBe(true);
      expect(aaSlotIds.has(pair.slotIds.swapped)).toBe(true);
    }
    // Frozen-order agreement: forward equals the aa slot's frozenArmOrder.
    const slotByUnitArm = new Map(plan.slots.filter((s) => s.pairId === 'aa').map((s) => [`${s.groupId}/${s.eventId}/${s.rep}/${s.arm}`, s]));
    for (const pair of audit.pairs) {
      const forwardSlot = slotByUnitArm.get(`${pair.groupId}/${pair.eventId}/${pair.rep}/${pair.forward[0]}`);
      expect(forwardSlot.frozenArmOrder.firstArm).toBe(pair.forward[0]);
    }
    // Sorted determinism.
    const sorted = [...audit.pairs].sort((a, b) => (a.groupId === b.groupId ? (a.eventId === b.eventId ? a.rep - b.rep : a.eventId.localeCompare(b.eventId)) : a.groupId.localeCompare(b.groupId)));
    expect(audit.pairs).toEqual(sorted);
    expect(audit.purpose).toMatch(/POSITION_PREFERENCE_ONLY/);
  });

  it('a plan that lost an A/A seat (digest-consistent) fails the blind-pack gate loudly', () => {
    const plan = build({ n: 2, r: 1 });
    const broken = JSON.parse(JSON.stringify(plan));
    broken.slots = broken.slots.filter((s) => !(s.pairId === 'aa' && s.arm === 'A2'));
    broken.planDigest = computePlanDigest(broken.slots); // digest-consistent but seat-broken
    expect(() => swapPositionAudit(broken)).toThrow(/does not hold exactly \{A1, A2\}/);
  });
});

describe('CLI roundtrip — real subprocess, write-once artifacts, exit 0/1/2', () => {
  const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dev', 'pd-lab', 'core10-plan-slots.mjs');
  let tempRoot;
  let outDir;
  let planPath;
  let recordsPath;

  const run = (args) => spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' });
  const writeJson = (name, value) => {
    const file = path.join(tempRoot, name);
    fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
    return file;
  };

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'core10-plan-slots-cli-'));
    outDir = path.join(tempRoot, 'out');
  });
  afterAll(() => {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('build → exit 0, write-once plan.json with verified digest and 36/72/36 totals', () => {
    const groupsFile = writeJson('groups.json', groupsOf(6));
    const picksFile = writeJson('picks.json', allPicks(groupsOf(6)));
    const result = run(['--groups', groupsFile, '--repetitions', '3', '--picks', picksFile, '--seed', SEED, '--comparison-id', CMP, '--out', outDir]);
    expect(result.status).toBe(0);
    const stdout = JSON.parse(result.stdout.trim());
    expect(stdout).toMatchObject({ ok: true, mode: 'build', totals: { prefix: 36, late: 72, aa: 36, slots: 144 } });
    planPath = stdout.out;
    const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    expect(plan.engine).toBe(PLAN_SLOTS_VERSION);
    expect(verifyPlanDigest(plan)).toEqual({ ok: true, planDigest: plan.planDigest });
  });

  it('re-running with the same --out is refused write-once, exit 1, artifact byte-unchanged', () => {
    const groupsFile = writeJson('groups.json', groupsOf(6));
    const before = fs.readFileSync(planPath, 'utf8');
    const result = run(['--groups', groupsFile, '--seed', SEED, '--comparison-id', CMP, '--out', outDir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('OUTPUT_EXISTS');
    expect(result.stderr).not.toMatch(/ReferenceError|SyntaxError|TypeError/);
    expect(fs.readFileSync(planPath, 'utf8')).toBe(before);
  });

  it('reconcile full records → exit 0 and reconciliation.json ok=true', () => {
    const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    recordsPath = writeJson('records.json', recordsFor(plan));
    const reconcileOut = path.join(tempRoot, 'out-recon-ok');
    const result = run(['--reconcile', '--plan', planPath, '--records', recordsPath, '--out', reconcileOut]);
    expect(result.status).toBe(0);
    const stdout = JSON.parse(result.stdout.trim());
    expect(stdout).toMatchObject({ ok: true, mode: 'reconcile', counts: { plannedSlots: 144, matchedSlots: 144 } });
    const reconciliation = JSON.parse(fs.readFileSync(path.join(reconcileOut, 'reconciliation.json'), 'utf8'));
    expect(reconciliation.ok).toBe(true);
    expect(reconciliation.matched).toBe(144);
  });

  it('reconcile a records file missing one slot → exit 1, reconciliation.json ok=false with the missing slot named', () => {
    const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    const missingTarget = plan.slots[7];
    const shortRecords = recordsFor(plan, { skipSlotIds: [missingTarget.slotId] });
    const shortFile = writeJson('records-short.json', shortRecords);
    const shortOut = path.join(tempRoot, 'out-recon-short');
    const result = run(['--reconcile', '--plan', planPath, '--records', shortFile, '--out', shortOut]);
    expect(result.status).toBe(1);
    const stdout = JSON.parse(result.stdout.trim());
    expect(stdout).toMatchObject({ ok: false, counts: { missing: 1 } });
    const reconciliation = JSON.parse(fs.readFileSync(path.join(shortOut, 'reconciliation.json'), 'utf8'));
    expect(reconciliation.ok).toBe(false);
    expect(reconciliation.missing[0].slotId).toBe(missingTarget.slotId);
  });

  it('tampered plan refuses with PLAN_DIGEST_MISMATCH, exit 1, NO reconciliation artifact written', () => {
    const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    plan.slots.pop();
    const tamperedPath = writeJson('plan-tampered.json', plan);
    const tamperedOut = path.join(tempRoot, 'out-tampered');
    const result = run(['--reconcile', '--plan', tamperedPath, '--records', recordsPath, '--out', tamperedOut]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('PLAN_DIGEST_MISMATCH');
    expect(result.stderr).not.toMatch(/ReferenceError|SyntaxError|TypeError/);
    expect(fs.existsSync(tamperedOut)).toBe(false); // refusal writes nothing (cli-5)
  });

  it('usage errors exit 2: no args, missing --out, bad --repetitions, unknown flag', () => {
    expect(run([]).status).toBe(2);
    const groupsFile = writeJson('groups.json', groupsOf(2));
    expect(run(['--groups', groupsFile, '--seed', SEED, '--comparison-id', CMP]).status).toBe(2);
    expect(run(['--groups', groupsFile, '--repetitions', '0', '--seed', SEED, '--comparison-id', CMP, '--out', path.join(tempRoot, 'never')]).status).toBe(2);
    expect(run(['--wat', 'x']).status).toBe(2);
    for (const result of [run([]), run(['--groups', groupsFile, '--seed', SEED, '--comparison-id', CMP])]) {
      expect(result.stderr).toContain('USAGE');
    }
  });
});
