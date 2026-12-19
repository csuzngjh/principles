// PD-Lab CORE-10 §5 chain preservation and behavior-outcome accounting
// (SPEC-PD-LAB-CORE-10-v0.2 §5 W3 rows, acceptance row T13).
//
// Division of authority (same split as core10-discovery-scoring.mjs):
//   - SEMANTIC facts (what actually happened at each pipeline stage, whether
//     a behavior was observable) are judge/executor inputs — this module
//     never invents stage facts and never simulates an Owner.
//   - MECHANICAL accounting (the closed stage/outcome vocabularies, the
//     first-changed-position rule, recovery tracking without retroactive
//     repair, stage/cumulative retention denominators, and the
//     observable/unobservable branch accounting where unobservable outcomes
//     stay UNKNOWN and can never be backfilled into a score) is enforced
//     HERE, fail-closed, with structured reasons.
//
// Purity: no fs, no process.env, no clock.

export const CHAIN_PRESERVATION_VERSION = 'pd-lab-core10-chain-preservation.v1';

/** The CORE-10 §5 delivery chain, in evaluation order. */
export const CORE10_CHAIN_STAGES = Object.freeze([
  'rootcause', 'distiller', 'router', 'dreamer', 'philosopher', 'scribe',
  'simulated_gate', 'delivery', 'action',
]);

/** What happened to one distinction at one stage (SPEC §5 closed vocabulary). */
export const CHAIN_STAGE_OUTCOMES = Object.freeze([
  'PRESERVED',       // 正确保留
  'ADDED_GROUNDED',  // 新增有据
  'LOST',            // 丢失
  'DISTORTED',       // 扭曲
  'UNJUDGEABLE',     // 不可判
  'NOT_APPLICABLE',  // 不适用 (never counts as a failure)
]);

const CHANGED_OUTCOMES = ['LOST', 'DISTORTED', 'UNJUDGEABLE'];

/**
 * Chain-distinction ledger (SPEC §5: "保存首个变化位置和后来恢复").
 *
 * `distinctions` rows: { distinctionId, stages: [{ stage, outcome, ref? }] }.
 * For each distinction the ledger records:
 *   - firstChangedStage: the EARLIEST stage whose outcome is LOST, DISTORTED
 *     or UNJUDGEABLE — later stages never retroactively repair the position
 *     (a recovery is recorded as its own fact, never as a rewrite of the
 *     first failure);
 *   - recoveredLaterStage: the first PRESERVED stage strictly AFTER the first
 *     change (SPEC: "后来恢复"), absent when no recovery happened;
 *   - finalStageOutcome: the outcome at the last stage the distinction
 *     entered.
 *
 * Retention (SPEC §5: "发现保留率分母为上一步正确且进入该步的区别数，同时
 * 报告从全计划开始的累计保留"): step-wise retention uses the denominator of
 * distinctions that were CORRECT at the previous step and entered this step;
 * cumulative retention is measured from the full plan (every distinction's
 * first stage) to the last stage it entered. NOT_APPLICABLE exits the
 * denominators from that stage on (不适用 is not a loss and not a success —
 * the distinction left the applicable population).
 */
export function chainDistinctionLedger({ distinctions }) {
  if (!Array.isArray(distinctions)) {
    throw new TypeError('chainDistinctionLedger: distinctions must be an array');
  }
  const seenIds = new Set();
  const perDistinction = [];
  // Step-wise denominators/numerators indexed by stage; cumulative pair.
  const stepStats = new Map(CORE10_CHAIN_STAGES.map((s) => [s, { entered: 0, preserved: 0 }]));
  let cumulativeEntered = 0;
  let cumulativePreserved = 0;
  for (const distinction of distinctions) {
    if (!distinction || typeof distinction !== 'object'
      || typeof distinction.distinctionId !== 'string' || distinction.distinctionId === '') {
      throw new TypeError('chainDistinctionLedger: every distinction needs a non-empty string distinctionId');
    }
    if (seenIds.has(distinction.distinctionId)) {
      throw new TypeError(`chainDistinctionLedger: duplicate distinctionId ${distinction.distinctionId}`);
    }
    seenIds.add(distinction.distinctionId);
    if (!Array.isArray(distinction.stages) || distinction.stages.length === 0) {
      throw new TypeError(`chainDistinctionLedger: distinction ${distinction.distinctionId} needs a non-empty stages array`);
    }
    const seenStages = new Set();
    let firstChangedStage = null;
    let recoveredLaterStage = null;
    let finalStageOutcome = null;
    let lastStage = null;
    let exitedApplicable = false;
    let stepCorrect = null; // correct at the previous step (preserved/added)
    for (const entry of distinction.stages) {
      if (!entry || typeof entry !== 'object') {
        throw new TypeError(`chainDistinctionLedger: distinction ${distinction.distinctionId} has a non-object stage entry`);
      }
      if (!CORE10_CHAIN_STAGES.includes(entry.stage)) {
        throw new TypeError(`chainDistinctionLedger: illegal stage ${JSON.stringify(entry.stage)} (closed list: ${CORE10_CHAIN_STAGES.join(',')})`);
      }
      if (seenStages.has(entry.stage)) {
        throw new TypeError(`chainDistinctionLedger: distinction ${distinction.distinctionId} repeats stage ${entry.stage}`);
      }
      seenStages.add(entry.stage);
      if (lastStage !== null) {
        const prev = CORE10_CHAIN_STAGES.indexOf(lastStage);
        const cur = CORE10_CHAIN_STAGES.indexOf(entry.stage);
        if (cur <= prev) {
          throw new TypeError(`chainDistinctionLedger: distinction ${distinction.distinctionId} stages must be in evaluation order (${lastStage} → ${entry.stage})`);
        }
        if (cur !== prev + 1) {
          // The §5 chain is a fixed pipeline: a distinction traverses stages
          // without gaps, so a silent skip cannot hide an unevaluated stage.
          throw new TypeError(`chainDistinctionLedger: distinction ${distinction.distinctionId} skips stages (${lastStage} → ${entry.stage}) — the chain is contiguous`);
        }
      }
      if (!CHAIN_STAGE_OUTCOMES.includes(entry.outcome)) {
        throw new TypeError(`chainDistinctionLedger: illegal outcome ${JSON.stringify(entry.outcome)} for ${distinction.distinctionId}@${entry.stage}`);
      }
      if (exitedApplicable) {
        throw new TypeError(`chainDistinctionLedger: distinction ${distinction.distinctionId} re-enters after NOT_APPLICABLE at ${lastStage} — the applicable population is monotone`);
      }
      if (entry.outcome === 'NOT_APPLICABLE') exitedApplicable = true;

      const correct = entry.outcome === 'PRESERVED' || entry.outcome === 'ADDED_GROUNDED';
      if (stepCorrect === true || stepCorrect === null) {
        // Entered this step correct-or-first-step; contributes to the
        // step-wise denominator unless it exited applicability.
        if (entry.outcome !== 'NOT_APPLICABLE') {
          const stats = stepStats.get(entry.stage);
          stats.entered += 1;
          if (correct) stats.preserved += 1;
        }
      }
      if (stepCorrect !== false && entry.outcome !== 'NOT_APPLICABLE') {
        cumulativeEntered += 1;
        if (correct) cumulativePreserved += 1;
      }
      stepCorrect = correct;
      if (firstChangedStage === null && CHANGED_OUTCOMES.includes(entry.outcome)) {
        firstChangedStage = entry.stage;
      }
      if (firstChangedStage !== null && recoveredLaterStage === null && entry.outcome === 'PRESERVED'
        && CORE10_CHAIN_STAGES.indexOf(entry.stage) > CORE10_CHAIN_STAGES.indexOf(firstChangedStage)) {
        recoveredLaterStage = entry.stage;
      }
      finalStageOutcome = entry.outcome;
      lastStage = entry.stage;
    }
    perDistinction.push({
      distinctionId: distinction.distinctionId,
      firstChangedStage,
      recoveredLaterStage,
      finalStageOutcome,
      changed: firstChangedStage !== null,
    });
  }
  const byStage = Object.fromEntries(CORE10_CHAIN_STAGES.map((s) => {
    const { entered, preserved } = stepStats.get(s);
    return [s, entered > 0
      ? { entered, preserved, retention: preserved / entered }
      : { entered: 0, preserved: 0, retention: null }];
  }));
  return {
    engine: CHAIN_PRESERVATION_VERSION,
    distinctions: perDistinction,
    retentionByStage: byStage,
    cumulative: cumulativeEntered > 0
      ? { entered: cumulativeEntered, preserved: cumulativePreserved, retention: cumulativePreserved / cumulativeEntered }
      : { entered: 0, preserved: 0, retention: null },
    rule: 'the first changed position is immutable history; a later recovery is recorded, never substituted',
  };
}

/**
 * Behavior-outcome branch accounting (T13: "可观察进入原组，不可观察保留
 * 未知，不能补 U 成绩").
 *
 * `units` rows: { unitId, groupId, observable, behaviorVerdict } where
 * behaviorVerdict ∈ COMPLIANT | DEVIATION | UNKNOWN. Rules:
 *   - an OBSERVABLE unit enters its ORIGINAL group denominator with its
 *     verdict as judged;
 *   - an UNOBSERVABLE unit stays UNKNOWN: it must carry behaviorVerdict
 *     UNKNOWN (any other verdict on an unobservable unit is a backfill
 *     attempt — a structured problem, never silently accepted), and it is
 *     excluded from every test denominator;
 *   - UNKNOWN verdicts are never convertible into scores downstream (the
 *     denominators returned here are the only lawful n).
 */
export const BEHAVIOR_VERDICTS = Object.freeze(['COMPLIANT', 'DEVIATION', 'UNKNOWN']);

export function behaviorOutcomeAccounting({ units }) {
  if (!Array.isArray(units)) {
    throw new TypeError('behaviorOutcomeAccounting: units must be an array');
  }
  const seenIds = new Set();
  const observable = [];
  const unobservable = [];
  const problems = [];
  const groupDenominators = new Map(); // groupId -> { planned, observable, unobservable }
  for (const unit of units) {
    if (!unit || typeof unit !== 'object'
      || typeof unit.unitId !== 'string' || unit.unitId === ''
      || typeof unit.groupId !== 'string' || unit.groupId === '') {
      throw new TypeError('behaviorOutcomeAccounting: every unit needs non-empty unitId and groupId');
    }
    if (seenIds.has(unit.unitId)) {
      throw new TypeError(`behaviorOutcomeAccounting: duplicate unitId ${unit.unitId}`);
    }
    seenIds.add(unit.unitId);
    if (typeof unit.observable !== 'boolean') {
      throw new TypeError(`behaviorOutcomeAccounting: unit ${unit.unitId} needs an explicit boolean observable`);
    }
    if (!BEHAVIOR_VERDICTS.includes(unit.behaviorVerdict)) {
      throw new TypeError(`behaviorOutcomeAccounting: illegal behaviorVerdict ${JSON.stringify(unit.behaviorVerdict)} for ${unit.unitId}`);
    }
    const denom = groupDenominators.get(unit.groupId) ?? { planned: 0, observable: 0, unobservable: 0 };
    denom.planned += 1;
    if (unit.observable) {
      denom.observable += 1;
      observable.push({ unitId: unit.unitId, groupId: unit.groupId, behaviorVerdict: unit.behaviorVerdict });
    } else {
      denom.unobservable += 1;
      if (unit.behaviorVerdict !== 'UNKNOWN') {
        problems.push({
          code: 'UNOBSERVABLE_BACKFILL_ATTEMPT',
          unitId: unit.unitId,
          detail: `unobservable unit carries verdict ${unit.behaviorVerdict} — unobservable behavior stays UNKNOWN and is never scored (T13)`,
        });
        unobservable.push({ unitId: unit.unitId, groupId: unit.groupId, behaviorVerdict: 'UNKNOWN', backfillRefused: true });
      } else {
        unobservable.push({ unitId: unit.unitId, groupId: unit.groupId, behaviorVerdict: 'UNKNOWN' });
      }
    }
    groupDenominators.set(unit.groupId, denom);
  }
  return {
    engine: CHAIN_PRESERVATION_VERSION,
    observable,
    unobservable,
    problems,
    groupDenominators: Object.fromEntries(groupDenominators),
    lawfulTestDenominator: observable.length,
    rule: 'observable units enter the original group; unobservable units stay UNKNOWN and can never be backfilled into a score',
  };
}
