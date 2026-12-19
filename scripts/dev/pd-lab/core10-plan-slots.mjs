// PD-Lab CORE-10 v0.3 WP2 — study plan slot module (SPEC-PD-LAB-CORE-10 v0.3
// §5.2 / §9.1-03 / §10).
//
// Scope: the plan-slot authority no existing module owns. The WP0 reality
// audit (docs/reports/PD_LAB_CORE10_V03_20261219/reality-audit.md §D.2)
// records "计划槽对账 — 缺失（执行侧）": the §9.1-03 identity key
// study/pair/comparison/group/event/rep/E/L/arm/stage/slot appears zero
// times in the ab chain and nothing reconciles executions against a frozen
// plan. This module owns:
//   - buildStudyPlan      §5.2 slot plan: main prefixes (2 per unit-rep),
//                         late paths (4 per unit-rep), independent A/A (2 per
//                         unit-rep); frozen arm order identical in semantics
//                         to ab-lib.plannedArmOrder ((rank+rep)%2)
//   - reconcilePlanSlots  §9.1-03 bidirectional plan/records reconciliation
//                         (missing / duplicates / extras / orphanReceipts /
//                         upstreamBlocked); the planned denominator is
//                         digest-frozen and partial re-run success never
//                         flips ok back to true
//   - swapPositionAudit   §155/T02 A/A position-exchange dual-sequence list
//                         for blind eval (position preference ONLY)
//   - verifyPlanDigest    freeze property of the plan artifact
//
// Reuse (read-only, per WP2 constraints): the frozen tuple digest authority
// stays `study-statistics.pairArmOrder` (seed\u0000comparisonId\u0000groupId,
// :585) — this module imports it for the per-group digest and never
// re-implements the tuple. The rank-alternation semantics mirror
// `ab-lib.plannedArmOrder` (:1361): groups sorted by digestHex, first arm
// flips by (rank+rep)%2. Rep groups come from the dataset.repeatRunPicks
// whitelist contract consumed at ab-run.mjs:192-195 (picked units run reps
// [0..r-1], every other unit runs rep0 only).
//
// Display policy structural rule (v0.3 §5.2 four-arm design, reality-audit
// §B.4: A=E1L1, B=E0L1, C=E0L0, D=E1L0): the pair prefix carries the pair's
// early setting (pair1→E1, pair2→E0); the pair baseline keeps the late
// segment (L=1), the pair candidate is the ablated arm (L=0); A/A arms are
// full A-strategy runs (E1L1) generated independently.
//
// Purity contract (same as study-statistics.mjs): the exported functions are
// pure functions of their inputs — no clock, no env, no fs. The CLI at the
// bottom is the only fs/process user and is not exercised on import.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { pairArmOrder } from './study-statistics.mjs';

export const PLAN_SLOTS_VERSION = 'pd-lab-core10-plan-slots.v1';

export const PAIR_IDS = ['pair1', 'pair2', 'aa'];
export const MAIN_PAIR_IDS = ['pair1', 'pair2'];
export const SLOT_STAGES = ['prefix', 'late', 'full'];

/** Explicit record marker separating "not started" from "upstream blocked" (§9.1-03). */
export const UPSTREAM_BLOCKED_TERMINAL = 'UPSTREAM_BLOCKED';

/** Pair prefix early-setting: pair1 upstream is E1, pair2 upstream is E0. */
export const PAIR_PREFIX_E = Object.freeze({ pair1: 1, pair2: 0 });
/** Late-segment survival by pair role: baseline keeps L, candidate is ablated. */
export const ARM_LATE_BY_ROLE = Object.freeze({ baseline: 1, candidate: 0 });

/** Record fields that participate in slot matching; anything else is rejected (rc-3). */
export const RECORD_IDENTITY_FIELDS = Object.freeze([
  'studyId', 'pairId', 'comparisonId', 'groupId', 'eventId', 'E', 'L', 'stage', 'arm', 'rep',
]);
const RECORD_META_FIELDS = ['terminal', 'receiptDigest'];

export const sha256Hex = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * Deterministic canonical JSON (object keys sorted recursively, array order
 * preserved). The plan digest is sha256 over this encoding of the slots
 * array, so ANY field change in ANY slot — including slot order — changes
 * the digest. `undefined` is rejected: a slot that serializes lossy must
 * never pass silently (rc-8).
 */
export function canonicalJson(value) {
  if (value === undefined) {
    throw new TypeError('canonicalJson: undefined is not serializable (use null explicitly)');
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export const computePlanDigest = (slots) => sha256Hex(canonicalJson(slots));

// ---------------------------------------------------------------------------
// Slot identity (§9.1-03: study/pair/comparison/group/event/rep/E/L/arm/stage/slot)
// ---------------------------------------------------------------------------

/** Machine tuple for the digest. arm '' and L 'null' encode the pre-split prefix slot. */
function slotKeyTuple(slot) {
  return [
    slot.studyId, slot.pairId, slot.comparisonId, slot.groupId, slot.eventId,
    String(slot.rep), `E${slot.E}`, slot.L === null ? 'null' : `L${slot.L}`,
    slot.arm === null ? '' : slot.arm, slot.stage,
  ];
}

/** Human-readable identity key used in every reconciliation entry. */
export function slotIdentityKey(slot) {
  return slotKeyTuple(slot).join('/');
}

function slotIdOf(slot) {
  return sha256Hex(slotKeyTuple(slot).join('\u0000'));
}

// ---------------------------------------------------------------------------
// §5.2 — buildStudyPlan
// ---------------------------------------------------------------------------

function requireNonEmptyString(name, value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`buildStudyPlan: ${name} must be a non-empty string`);
  }
  return value;
}

function validateGroups(groups) {
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new TypeError('buildStudyPlan: groups must be a non-empty array of {groupId, eventId} rows');
  }
  const units = [];
  const seen = new Set();
  for (const row of groups) {
    if (!row || typeof row !== 'object') {
      throw new TypeError('buildStudyPlan: every group row must be an object');
    }
    const groupId = requireNonEmptyString('groupId', row.groupId);
    const eventId = requireNonEmptyString('eventId', row.eventId);
    const unitKey = `${groupId}\u0000${eventId}`;
    if (seen.has(unitKey)) {
      throw new TypeError(`buildStudyPlan: duplicate (groupId,eventId) row ${groupId}/${eventId} — the denominator would double-count it`);
    }
    seen.add(unitKey);
    const rest = { ...row };
    delete rest.groupId;
    delete rest.eventId;
    units.push({ groupId, eventId, unitKey, rest });
  }
  return units;
}

function validateConfigs(configs) {
  if (!configs || typeof configs !== 'object') {
    throw new TypeError('buildStudyPlan: configs must be {pairs:{pair1,pair2}, aa:{arm1,arm2}}');
  }
  const pairs = configs.pairs;
  if (!pairs || typeof pairs !== 'object') {
    throw new TypeError('buildStudyPlan: configs.pairs must hold pair1 and pair2');
  }
  for (const pairId of MAIN_PAIR_IDS) {
    const pair = pairs[pairId];
    if (!pair || typeof pair !== 'object') {
      throw new TypeError(`buildStudyPlan: configs.pairs.${pairId} must be {baseline, candidate}`);
    }
    requireNonEmptyString(`configs.pairs.${pairId}.baseline`, pair.baseline);
    requireNonEmptyString(`configs.pairs.${pairId}.candidate`, pair.candidate);
    if (pair.baseline === pair.candidate) {
      throw new TypeError(`buildStudyPlan: configs.pairs.${pairId} baseline and candidate must differ`);
    }
  }
  const extraPairKeys = Object.keys(pairs).filter((k) => !MAIN_PAIR_IDS.includes(k));
  if (extraPairKeys.length > 0) {
    throw new TypeError(`buildStudyPlan: configs.pairs accepts pair1|pair2 only, got ${extraPairKeys.join(',')}`);
  }
  const aa = configs.aa;
  if (!aa || typeof aa !== 'object') {
    throw new TypeError('buildStudyPlan: configs.aa must be {arm1, arm2}');
  }
  requireNonEmptyString('configs.aa.arm1', aa.arm1);
  requireNonEmptyString('configs.aa.arm2', aa.arm2);
  if (aa.arm1 === aa.arm2) {
    throw new TypeError('buildStudyPlan: configs.aa arm1 and arm2 must differ');
  }
  // Arm identity is lineage: the six arms must be six distinct names, or
  // execution/attribution records become ambiguous across pairs (rc-6).
  const arms = [pairs.pair1.baseline, pairs.pair1.candidate, pairs.pair2.baseline, pairs.pair2.candidate, aa.arm1, aa.arm2];
  if (new Set(arms).size !== arms.length) {
    throw new TypeError(`buildStudyPlan: arm identity collision — all six arms must be distinct, got ${JSON.stringify(arms)}`);
  }
  return { pairs: { pair1: { ...pairs.pair1 }, pair2: { ...pairs.pair2 } }, aa: { ...aa } };
}

function validatePicks(pickFullRepetitions, units) {
  if (pickFullRepetitions === undefined || pickFullRepetitions === null) return new Set();
  if (!Array.isArray(pickFullRepetitions)) {
    throw new TypeError('buildStudyPlan: pickFullRepetitions must be an array of {groupId, eventId} rows (the dataset.repeatRunPicks equivalent)');
  }
  const declared = new Set(units.map((u) => u.unitKey));
  const picks = new Set();
  for (const pick of pickFullRepetitions) {
    if (!pick || typeof pick !== 'object' || typeof pick.groupId !== 'string' || pick.groupId === ''
      || typeof pick.eventId !== 'string' || pick.eventId === '') {
      throw new TypeError('buildStudyPlan: every pickFullRepetitions entry must carry non-empty groupId and eventId');
    }
    const unitKey = `${pick.groupId}\u0000${pick.eventId}`;
    if (!declared.has(unitKey)) {
      throw new TypeError(`buildStudyPlan: pickFullRepetitions references undeclared unit ${pick.groupId}/${pick.eventId} — a later-added sample must be investigated first, never silently planned (§9.1-03)`);
    }
    if (picks.has(unitKey)) {
      throw new TypeError(`buildStudyPlan: duplicate pickFullRepetitions entry ${pick.groupId}/${pick.eventId}`);
    }
    picks.add(unitKey);
  }
  return picks;
}

function validateTargetArms(targetArmPerGroup, groupIds, knownArms) {
  if (targetArmPerGroup === undefined || targetArmPerGroup === null) return {};
  if (typeof targetArmPerGroup !== 'object' || Array.isArray(targetArmPerGroup)) {
    throw new TypeError('buildStudyPlan: targetArmPerGroup must be an object mapping groupId -> arm');
  }
  const declared = new Set(groupIds);
  const result = {};
  for (const [groupId, arm] of Object.entries(targetArmPerGroup)) {
    if (!declared.has(groupId)) {
      throw new TypeError(`buildStudyPlan: targetArmPerGroup references undeclared groupId ${groupId}`);
    }
    if (!knownArms.includes(arm)) {
      throw new TypeError(`buildStudyPlan: targetArmPerGroup[${groupId}] = ${JSON.stringify(arm)} is not one of the configured arms`);
    }
    result[groupId] = arm;
  }
  return result;
}

/**
 * Frozen pair execution order for ONE (group rank, repetition): the group's
 * digest rank decides the base arm pair and each subsequent repetition
 * alternates the reverse direction — byte-for-byte the plannedArmOrder
 * formula `(rank + rep) % 2 ? reversed : arms` with arms = [first, second].
 */
function frozenPairOrder(rank, rep, firstBase, secondBase) {
  const flip = (rank + rep) % 2;
  return flip === 0
    ? { firstArm: firstBase, secondArm: secondBase, basis: `sha256-tuple rank=${rank} rep=${rep} flip=${flip}` }
    : { firstArm: secondBase, secondArm: firstBase, basis: `sha256-tuple rank=${rank} rep=${rep} flip=${flip}` };
}

/**
 * Build the frozen study plan (§5.2). Deterministic: same inputs → byte-equal
 * plan and equal planDigest. Per (group, event, rep) the plan carries:
 *   - 2 main prefix slots  — pair1 (E1) + pair2 (E0); arm=null, L=null: the
 *     slot IS the sealed upstream clone source shared by both pair arms;
 *   - 4 late slots         — each pair prefix forks two L paths (baseline
 *     keeps L=1, candidate runs ablated L=0);
 *   - 2 A/A slots          — arm1/arm2 full A-strategy runs (E1L1), generated
 *     independently.
 * Totals over T = Σ unit-reps: prefix 2T, late 4T, A/A 2T (g=6,r=3 all-picks
 * → 36/72/36). Rep breadth follows the repeatRunPicks contract: a unit in
 * pickFullRepetitions runs reps [0..repetitionsPerGroup-1], every other unit
 * runs rep0 only.
 *
 * @param {Array<{groupId: string, eventId: string, sourceGroupRef?: string}>} groups
 *   frozen-order array of study units (one row per (group, event)).
 * @param {number} [repetitionsPerGroup=3]
 * @param {Array<{groupId: string, eventId: string}>} [pickFullRepetitions]
 *   whitelist equivalent of dataset.repeatRunPicks.
 * @param {{pairs: {pair1: {baseline: string, candidate: string}, pair2: {baseline: string, candidate: string}}, aa: {arm1: string, arm2: string}}} configs
 * @param {string} seed frozen study seed
 * @param {string} comparisonId frozen comparison identity
 * @param {Object<string, string>} [targetArmPerGroup] optional groupId -> arm metadata
 */
export function buildStudyPlan({
  groups,
  repetitionsPerGroup = 3,
  pickFullRepetitions,
  configs,
  seed,
  comparisonId,
  targetArmPerGroup,
}) {
  requireNonEmptyString('seed', seed);
  requireNonEmptyString('comparisonId', comparisonId);
  if (!Number.isInteger(repetitionsPerGroup) || repetitionsPerGroup < 1) {
    throw new TypeError('buildStudyPlan: repetitionsPerGroup must be a positive integer');
  }
  const units = validateGroups(groups);
  const frozenConfigs = validateConfigs(configs);
  const picks = validatePicks(pickFullRepetitions, units);
  const allArms = [
    frozenConfigs.pairs.pair1.baseline, frozenConfigs.pairs.pair1.candidate,
    frozenConfigs.pairs.pair2.baseline, frozenConfigs.pairs.pair2.candidate,
    frozenConfigs.aa.arm1, frozenConfigs.aa.arm2,
  ];
  const targetArms = validateTargetArms(targetArmPerGroup, units.map((u) => u.groupId), allArms);

  // Digest-rank authority: same tuple as pairArmOrder/plannedArmOrder. The
  // arm arguments only satisfy pairArmOrder's signature — the digestHex is
  // arm-independent, so pair1/pair2/aa share one study-level ranking.
  const digestByGroup = new Map();
  for (const groupId of new Set(units.map((u) => u.groupId))) {
    digestByGroup.set(groupId, pairArmOrder({
      seed,
      comparisonId,
      groupId,
      candidateArm: frozenConfigs.pairs.pair1.candidate,
      referenceArm: frozenConfigs.pairs.pair1.baseline,
    }).digestHex);
  }
  const rankOrder = [...digestByGroup.entries()]
    .sort((a, b) => (a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1].localeCompare(b[1])))
    .map(([groupId]) => groupId);
  const rankOf = new Map(rankOrder.map((groupId, index) => [groupId, index]));

  const studyId = `core10-study:${comparisonId}:${seed}`;
  const slots = [];
  const groupRows = [];
  let unitReps = 0;

  for (const unit of units) {
    const picked = picks.has(unit.unitKey);
    const reps = picked ? Array.from({ length: repetitionsPerGroup }, (_, i) => i) : [0];
    unitReps += reps.length;
    const rank = rankOf.get(unit.groupId);
    const row = {
      groupId: unit.groupId,
      eventId: unit.eventId,
      reps,
      rank,
      digestHex: digestByGroup.get(unit.groupId),
      ...(picked ? { pickedForFullRepetitions: true } : {}),
      ...(unit.rest && Object.keys(unit.rest).length > 0 ? { source: unit.rest } : {}),
      ...(targetArms[unit.groupId] !== undefined ? { targetArm: targetArms[unit.groupId] } : {}),
    };
    groupRows.push(row);

    for (const rep of reps) {
      for (const pairId of MAIN_PAIR_IDS) {
        const E = PAIR_PREFIX_E[pairId];
        const { baseline, candidate } = frozenConfigs.pairs[pairId];
        const order = frozenPairOrder(rank, rep, baseline, candidate);
        const base = { studyId, pairId, comparisonId, groupId: unit.groupId, eventId: unit.eventId, rep };
        // Prefix slot: the sealed E-prefix clone source, shared by both arms
        // of the pair — arm and L are structurally undetermined here (null).
        const prefixSlot = {
          ...base, E, L: null, arm: null, stage: 'prefix',
          frozenArmOrder: order, slotId: null,
        };
        prefixSlot.slotId = slotIdOf(prefixSlot);
        slots.push(prefixSlot);
        // Late slots: one per pair arm; baseline keeps the late segment.
        for (const [role, arm] of [['baseline', baseline], ['candidate', candidate]]) {
          const lateSlot = {
            ...base, E, L: ARM_LATE_BY_ROLE[role], arm, stage: 'late',
            frozenArmOrder: order, slotId: null,
          };
          lateSlot.slotId = slotIdOf(lateSlot);
          slots.push(lateSlot);
        }
      }
      // A/A slots: two INDEPENDENT full A-strategy generations (E1L1).
      const aaOrder = frozenPairOrder(rank, rep, frozenConfigs.aa.arm1, frozenConfigs.aa.arm2);
      for (const arm of [frozenConfigs.aa.arm1, frozenConfigs.aa.arm2]) {
        const aaSlot = {
          studyId, pairId: 'aa', comparisonId, groupId: unit.groupId, eventId: unit.eventId, rep,
          E: 1, L: 1, arm, stage: 'full', frozenArmOrder: aaOrder, slotId: null,
        };
        aaSlot.slotId = slotIdOf(aaSlot);
        slots.push(aaSlot);
      }
    }
  }

  // Structural totals assertion (§5.2): prefix 2T, late 4T, A/A 2T. Fail
  // loudly on any drift — a plan that lies about its own shape must never
  // freeze.
  const totals = { unitReps, prefix: 2 * unitReps, late: 4 * unitReps, aa: 2 * unitReps, slots: 8 * unitReps };
  const byStage = { prefix: 0, late: 0, full: 0 };
  const slotIds = new Set();
  const identityKeys = new Set();
  for (const slot of slots) {
    byStage[slot.stage] += 1;
    slotIds.add(slot.slotId);
    identityKeys.add(slotKeyTuple(slot).join('\u0000'));
    if (!SLOT_STAGES.includes(slot.stage)) {
      throw new TypeError(`buildStudyPlan: internal invariant broken — illegal stage ${JSON.stringify(slot.stage)}`);
    }
  }
  if (byStage.prefix !== totals.prefix || byStage.late !== totals.late || byStage.full !== totals.aa
    || slotIds.size !== slots.length || identityKeys.size !== slots.length) {
    throw new TypeError(`buildStudyPlan: plan shape invariant violated — expected prefix=${totals.prefix} late=${totals.late} aa=${totals.aa} unique=${slots.length}, got ${JSON.stringify(byStage)} unique=${slotIds.size}`);
  }
  const perPairPrefix = { pair1: unitReps, pair2: unitReps };
  for (const pairId of MAIN_PAIR_IDS) {
    const n = slots.filter((s) => s.pairId === pairId && s.stage === 'prefix').length;
    if (n !== perPairPrefix[pairId]) {
      throw new TypeError(`buildStudyPlan: pair ${pairId} prefix count ${n} != ${perPairPrefix[pairId]}`);
    }
  }

  return {
    engine: PLAN_SLOTS_VERSION,
    spec: 'SPEC-PD-LAB-CORE-10 v0.3 §5.2/§9.1-03/§10',
    studyId,
    seed,
    comparisonId,
    repetitionsPerGroup,
    configs: frozenConfigs,
    displayPolicy: {
      pair1: { E: PAIR_PREFIX_E.pair1, baseline: { arm: frozenConfigs.pairs.pair1.baseline, L: 1 }, candidate: { arm: frozenConfigs.pairs.pair1.candidate, L: 0 } },
      pair2: { E: PAIR_PREFIX_E.pair2, baseline: { arm: frozenConfigs.pairs.pair2.baseline, L: 1 }, candidate: { arm: frozenConfigs.pairs.pair2.candidate, L: 0 } },
      aa: { arm1: frozenConfigs.aa.arm1, arm2: frozenConfigs.aa.arm2, E: 1, L: 1 },
    },
    pickFullRepetitions: picks.size > 0
      ? [...picks].map((unitKey) => { const [groupId, eventId] = unitKey.split('\u0000'); return { groupId, eventId }; })
      : [],
    rankOrder,
    groups: groupRows,
    totals,
    slots,
    planDigest: computePlanDigest(slots),
  };
}

// ---------------------------------------------------------------------------
// Plan freeze property
// ---------------------------------------------------------------------------

/**
 * Verify the plan's freeze digest. Returns a structured verdict (never
 * throws for a digest mismatch — callers decide the refusal policy).
 */
export function verifyPlanDigest(plan) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.slots)) {
    throw new TypeError('verifyPlanDigest: plan must be an object with a slots array');
  }
  if (typeof plan.planDigest !== 'string' || plan.planDigest.length === 0) {
    throw new TypeError('verifyPlanDigest: plan.planDigest must be a non-empty string');
  }
  const actual = computePlanDigest(plan.slots);
  return actual === plan.planDigest
    ? { ok: true, planDigest: plan.planDigest }
    : { ok: false, reason: 'PLAN_DIGEST_MISMATCH', expected: plan.planDigest, actual };
}

function assertVerifiedPlan(plan, consumer) {
  const verdict = verifyPlanDigest(plan);
  if (!verdict.ok) {
    throw new TypeError(`${consumer}: ${verdict.reason} — the planned denominator is digest-frozen; refusing to consume edited slots (expected ${verdict.expected}, actual ${verdict.actual})`);
  }
  if (plan.engine !== PLAN_SLOTS_VERSION) {
    throw new TypeError(`${consumer}: unsupported plan engine ${JSON.stringify(plan.engine)}, expected ${PLAN_SLOTS_VERSION}`);
  }
  requireNonEmptyString(`${consumer}: plan.studyId`, plan.studyId);
  return verdict;
}

// ---------------------------------------------------------------------------
// §9.1-03 — bidirectional plan/records reconciliation
// ---------------------------------------------------------------------------

function recordMatchesSlot(record, slot) {
  for (const field of RECORD_IDENTITY_FIELDS) {
    if (Object.hasOwn(record, field) && record[field] !== slot[field]) return false;
  }
  return true;
}

function recordSummary(record) {
  const summary = {};
  for (const field of RECORD_IDENTITY_FIELDS) {
    if (Object.hasOwn(record, field)) summary[field] = record[field];
  }
  summary.terminal = record.terminal;
  if (Object.hasOwn(record, 'receiptDigest')) summary.receiptDigest = record.receiptDigest;
  return summary;
}

/**
 * Reconcile run records against the frozen plan (§9.1-03 bidirectional
 * accounting). `records` are execution receipts: objects carrying a SUBSET of
 * the slot identity fields (arm and rep are required — arm may be null for
 * prefix receipts), a `terminal` outcome string, and an optional
 * `receiptDigest`.
 *
 * Classification:
 *   - missing        — planned slot with NO terminal record;
 *   - duplicates     — same slot holding MORE THAN ONE terminal record;
 *   - extras         — non-receipt record whose identity matches no planned
 *                      slot (a later-added execution; investigate first);
 *   - orphanReceipts — record carrying a receiptDigest whose identity matches
 *                      no planned slot (a receipt without a parent slot);
 *   - upstreamBlocked— explicit UPSTREAM_BLOCKED marker on a planned slot:
 *                      accounted, never counted as missing (separates "not
 *                      started" from "blocked upstream").
 *
 * ok = missing=duplicates=extras=orphanReceipts=empty. upstreamBlocked does
 * NOT affect ok — the explicit marker substitutes for the slot's terminal.
 * The denominator is the digest-frozen plan: a tampered plan refuses
 * reconciliation outright, so partial re-run success can never shrink the
 * denominator and flip ok back to true — only explicit blocking records for
 * the remaining slots legitimately restore ok.
 *
 * @returns {{ok: boolean, matched: number, missing: Array, duplicates: Array,
 *   extras: Array, orphanReceipts: Array, upstreamBlocked: Array, counts: Object,
 *   planDigest: string, studyId: string, denominatorPolicy: string}}
 */
export function reconcilePlanSlots({ plan, records }) {
  assertVerifiedPlan(plan, 'reconcilePlanSlots');
  if (!Array.isArray(records)) {
    throw new TypeError('reconcilePlanSlots: records must be an array of receipt records');
  }
  const slots = plan.slots;

  let blockedRecords = 0;
  let terminalRecords = 0;
  const terminalsBySlot = new Map(); // slotId -> { slot, terminals: [] }
  const blockedBySlot = new Map();
  const extras = [];
  const orphanReceipts = [];

  for (const record of records) {
    if (!record || typeof record !== 'object') {
      throw new TypeError('reconcilePlanSlots: every record must be an object');
    }
    if (typeof record.terminal !== 'string' || record.terminal.length === 0) {
      throw new TypeError('reconcilePlanSlots: every record needs a non-empty terminal string (rc-3)');
    }
    if (!Object.hasOwn(record, 'arm')) {
      throw new TypeError('reconcilePlanSlots: every record needs the arm field (null for prefix receipts)');
    }
    if (!Number.isInteger(record.rep) || record.rep < 0) {
      throw new TypeError(`reconcilePlanSlots: record rep must be a non-negative integer, got ${JSON.stringify(record.rep)}`);
    }
    for (const key of Object.keys(record)) {
      if (!RECORD_IDENTITY_FIELDS.includes(key) && !RECORD_META_FIELDS.includes(key)) {
        throw new TypeError(`reconcilePlanSlots: unknown record field ${JSON.stringify(key)} — identity subsets are ${RECORD_IDENTITY_FIELDS.join(',')}`);
      }
    }
    if (Object.hasOwn(record, 'receiptDigest') && (typeof record.receiptDigest !== 'string' || record.receiptDigest.length === 0)) {
      throw new TypeError('reconcilePlanSlots: receiptDigest must be a non-empty string when present');
    }

    const candidates = slots.filter((slot) => recordMatchesSlot(record, slot));
    if (candidates.length > 1) {
      throw new TypeError(`reconcilePlanSlots: record identity ambiguous — ${JSON.stringify(recordSummary(record))} matches ${candidates.length} planned slots; provide pairId/stage/groupId/eventId to disambiguate (rc-6)`);
    }
    if (candidates.length === 0) {
      // No parent slot: a receipt is an orphan, any other record is a
      // later-added execution outside the plan. Both are investigate-first
      // anomalies; neither ever replaces the planned denominator.
      if (Object.hasOwn(record, 'receiptDigest')) {
        orphanReceipts.push({ ...recordSummary(record), reason: 'NO_PARENT_SLOT' });
      } else {
        extras.push({ ...recordSummary(record), reason: 'NO_PLAN_SLOT' });
      }
      continue;
    }
    const slot = candidates[0];
    if (record.terminal === UPSTREAM_BLOCKED_TERMINAL) {
      blockedRecords += 1;
      const list = blockedBySlot.get(slot.slotId) ?? { slot, records: [] };
      list.records.push(recordSummary(record));
      blockedBySlot.set(slot.slotId, list);
      continue;
    }
    terminalRecords += 1;
    const list = terminalsBySlot.get(slot.slotId) ?? { slot, terminals: [] };
    list.terminals.push(record.terminal);
    terminalsBySlot.set(slot.slotId, list);
  }

  const missing = [];
  const duplicates = [];
  const upstreamBlocked = [];
  let matched = 0;
  for (const slot of slots) {
    const identity = {
      slotKey: slotIdentityKey(slot),
      slotId: slot.slotId,
      pairId: slot.pairId,
      groupId: slot.groupId,
      eventId: slot.eventId,
      rep: slot.rep,
      E: slot.E,
      L: slot.L,
      arm: slot.arm,
      stage: slot.stage,
    };
    const terminals = terminalsBySlot.get(slot.slotId);
    const blocked = blockedBySlot.get(slot.slotId);
    if (terminals) {
      matched += 1;
      if (terminals.terminals.length > 1) {
        duplicates.push({ ...identity, terminals: terminals.terminals, terminalRecords: terminals.terminals.length });
      }
    } else if (!blocked) {
      // No terminal record AND no explicit blocker — genuinely missing.
      // A blocked-only slot is accounted upstreamBlocked above, never here
      // (§9.1-03: separate "not started" from "blocked upstream").
      missing.push(identity);
    }
    const blockedList = blockedBySlot.get(slot.slotId);
    if (blockedList) {
      for (const entry of blockedList.records) {
        upstreamBlocked.push({ ...identity, terminal: entry.terminal, ...(entry.receiptDigest ? { receiptDigest: entry.receiptDigest } : {}) });
      }
    }
  }

  const ok = missing.length === 0 && duplicates.length === 0 && extras.length === 0 && orphanReceipts.length === 0;
  return {
    engine: PLAN_SLOTS_VERSION,
    studyId: plan.studyId,
    planDigest: plan.planDigest,
    ok,
    matched,
    missing,
    duplicates,
    extras,
    orphanReceipts,
    upstreamBlocked,
    counts: {
      plannedSlots: slots.length,
      records: records.length,
      terminalRecords,
      blockedRecords,
      matchedSlots: matched,
      missing: missing.length,
      duplicates: duplicates.length,
      extras: extras.length,
      orphanReceipts: orphanReceipts.length,
      upstreamBlocked: upstreamBlocked.length,
    },
    denominatorPolicy: 'planned denominator is digest-frozen; partial re-run success never flips ok — only explicit UPSTREAM_BLOCKED records substitute for a terminal (§9.1-03)',
  };
}

// ---------------------------------------------------------------------------
// §155/T02 — A/A position-exchange audit list
// ---------------------------------------------------------------------------

/**
 * Dual-sequence list for blind eval of the independent A/A runs. For every
 * A/A pair the frozen execution order is emitted twice — forward
 * (first, second) and swapped (second, first) — so the blind protocol can
 * test POSITION PREFERENCE ONLY (same artifact family in both seats; T02:
 * position exchange never adds n and a net-zero panel claims no learning).
 *
 * Fails loudly if any (group, event, rep) does not hold exactly the two
 * configured A/A arms — a plan that lost or doubled an A/A seat cannot be
 * blind-packed.
 */
export function swapPositionAudit(plan) {
  assertVerifiedPlan(plan, 'swapPositionAudit');
  const { arm1, arm2 } = plan.configs.aa;
  const byUnit = new Map();
  for (const slot of plan.slots) {
    if (slot.pairId !== 'aa') continue;
    const unitKey = `${slot.groupId}\u0000${slot.eventId}\u0000${slot.rep}`;
    const list = byUnit.get(unitKey) ?? [];
    list.push(slot);
    byUnit.set(unitKey, list);
  }
  const pairs = [];
  let arm1First = 0;
  let arm2First = 0;
  for (const [unitKey, list] of byUnit) {
    if (list.length !== 2 || !list.some((s) => s.arm === arm1) || !list.some((s) => s.arm === arm2)) {
      const [groupId, eventId, rep] = unitKey.split('\u0000');
      throw new TypeError(`swapPositionAudit: A/A unit ${groupId}/${eventId}/rep${rep} does not hold exactly {${arm1}, ${arm2}} — got ${JSON.stringify(list.map((s) => s.arm))}`);
    }
    const order = list[0].frozenArmOrder;
    const [groupId, eventId, rep] = unitKey.split('\u0000');
    if (order.firstArm === arm1) arm1First += 1; else arm2First += 1;
    pairs.push({
      groupId,
      eventId,
      rep: Number(rep),
      forward: [order.firstArm, order.secondArm],
      swapped: [order.secondArm, order.firstArm],
      basis: order.basis,
      slotIds: { forward: list.find((s) => s.arm === order.firstArm).slotId, swapped: list.find((s) => s.arm === order.secondArm).slotId },
    });
  }
  pairs.sort((a, b) => (a.groupId === b.groupId
    ? (a.eventId === b.eventId ? a.rep - b.rep : a.eventId.localeCompare(b.eventId))
    : a.groupId.localeCompare(b.groupId)));
  return {
    engine: PLAN_SLOTS_VERSION,
    studyId: plan.studyId,
    planDigest: plan.planDigest,
    purpose: 'POSITION_PREFERENCE_ONLY — dual sequence per A/A pair for blind eval; position exchange tests position bias, never adds n, and a net-zero panel claims no learning (T02)',
    pairs,
    counts: { aaPairs: pairs.length, arm1First, arm2First },
  };
}

// ---------------------------------------------------------------------------
// CLI — write-once plan/reconciliation artifacts (exit 0/1/2)
// ---------------------------------------------------------------------------

// CLI code runs only when this file is the entry script; importing the
// module (tests, other lab tools) never touches fs/process.exit.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const USAGE = `core10-plan-slots — CORE-10 v0.3 WP2 plan slot module (SPEC §5.2/§9.1-03/§10)

Build a plan:
  node core10-plan-slots.mjs --groups <file> [--repetitions <n>] [--picks <file>]
        --seed <s> --comparison-id <id> --out <dir>
  groups file: JSON array of {groupId, eventId, ...}; picks file: JSON array of
  {groupId, eventId} (the dataset.repeatRunPicks equivalent). Writes <dir>/plan.json.

Reconcile records against a plan:
  node core10-plan-slots.mjs --reconcile --plan <file> --records <file> --out <dir>
  records file: JSON array of {<identity subset>, arm, rep, terminal, receiptDigest?}.
  Writes <dir>/reconciliation.json.

Exit codes: 0 success/ok · 1 operational failure or reconciliation not ok · 2 usage error.`;

  const failUsage = (reason) => {
    process.stderr.write(`${JSON.stringify({ error: 'USAGE', reason, nextAction: 'read the usage block and rerun with the required flags' })}\n${USAGE}\n`);
    process.exit(2);
  };
  const failOperational = (error, reason, nextAction) => {
    process.stderr.write(`${JSON.stringify({ error, reason, nextAction })}\n`);
    process.exit(1);
  };
  const readJsonFile = (flag, file) => {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      failOperational('INPUT_UNREADABLE', `${flag} ${file}: ${err.message}`, 'fix the file (UTF-8 JSON) and rerun');
    }
    if (!Array.isArray(parsed)) {
      failOperational('INPUT_NOT_ARRAY', `${flag} ${file}: expected a JSON array, got ${typeof parsed}`, 'provide the documented JSON array shape');
    }
    return parsed;
  };
  const writeOnceJson = (outDir, fileName, payload) => {
    const outPath = path.join(outDir, fileName);
    if (fs.existsSync(outPath)) {
      failOperational('OUTPUT_EXISTS', `${outPath} already exists — plan artifacts are write-once`, 'use a fresh --out directory');
    }
    fs.mkdirSync(outDir, { recursive: true });
    const tmpPath = `${outPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, outPath);
    return outPath;
  };

  const argv = process.argv.slice(2);
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) failUsage(`unexpected positional argument ${JSON.stringify(arg)}`);
    const flag = arg.slice(2);
    if (flag === 'reconcile') { flags.reconcile = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) failUsage(`flag --${flag} requires a value`);
    if (flags[flag] !== undefined) failUsage(`duplicate flag --${flag}`);
    flags[flag] = value;
    i += 1;
  }

  if (flags.reconcile) {
    for (const required of ['plan', 'records', 'out']) {
      if (!flags[required]) failUsage(`--reconcile requires --plan, --records and --out (missing --${required})`);
    }
    let plan;
    try {
      plan = JSON.parse(fs.readFileSync(flags.plan, 'utf8'));
    } catch (err) {
      failOperational('PLAN_UNREADABLE', `--plan ${flags.plan}: ${err.message}`, 'pass the write-once plan.json produced by the build mode');
    }
    let reconciliation;
    try {
      reconciliation = reconcilePlanSlots({ plan, records: readJsonFile('--records', flags.records) });
    } catch (err) {
      failOperational('RECONCILE_REFUSED', err.message, 'fix the plan/records inputs; the planned denominator is digest-frozen and never edited to fit records');
    }
    const outPath = writeOnceJson(flags.out, 'reconciliation.json', reconciliation);
    process.stdout.write(`${JSON.stringify({ ok: reconciliation.ok, mode: 'reconcile', out: outPath, counts: reconciliation.counts })}\n`);
    process.exit(reconciliation.ok ? 0 : 1);
  }

  for (const required of ['groups', 'seed', 'comparison-id', 'out']) {
    if (!flags[required]) failUsage(`build mode requires --groups, --seed, --comparison-id and --out (missing --${required})`);
  }
  let repetitionsPerGroup = 3;
  if (flags.repetitions !== undefined) {
    if (!/^[1-9][0-9]*$/.test(flags.repetitions)) {
      failUsage(`--repetitions must be a positive integer, got ${JSON.stringify(flags.repetitions)}`);
    }
    repetitionsPerGroup = Number(flags.repetitions);
  }
  const groups = readJsonFile('--groups', flags.groups);
  const picks = flags.picks !== undefined ? readJsonFile('--picks', flags.picks) : [];
  let plan;
  try {
    plan = buildStudyPlan({
      groups,
      repetitionsPerGroup,
      pickFullRepetitions: picks,
      seed: flags.seed,
      comparisonId: flags['comparison-id'],
      configs: {
        pairs: { pair1: { baseline: 'A', candidate: 'D' }, pair2: { baseline: 'B', candidate: 'C' } },
        aa: { arm1: 'A1', arm2: 'A2' },
      },
    });
  } catch (err) {
    failOperational('PLAN_BUILD_REFUSED', err.message, 'fix the groups/picks inputs; the plan must freeze a coherent denominator');
  }
  const outPath = writeOnceJson(flags.out, 'plan.json', plan);
  process.stdout.write(`${JSON.stringify({ ok: true, mode: 'build', out: outPath, studyId: plan.studyId, planDigest: plan.planDigest, totals: plan.totals })}\n`);
  process.exit(0);
}
