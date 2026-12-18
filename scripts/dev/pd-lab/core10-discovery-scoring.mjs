// PD-Lab CORE-10 discovery (Y) and formal-quality (Q) scoring gates
// (SPEC-PD-LAB-CORE-10-v0.2 §5.1/§5.2/§5.3, acceptance row T08).
//
// Division of authority (mirrors the platform's judge-protocol split):
//   - SEMANTIC judgment (what the judge declares: does the discovery change
//     actions, is the quote really in the t0-visible material, ...) is a
//     judge/executor input — this module never invents semantics and never
//     simulates an Owner.
//   - MECHANICAL gating (the four Y requirements, the closed relation
//     vocabulary, t2 non-backdating, evidence-consistency flags, the Q pass
//     gate with its five dimensions and evidence-pointer obligations, and the
//     separate ledger for correct refusals-to-learn) is enforced HERE,
//     fail-closed, with structured reasons.
//
// Purity: no fs, no process.env, no clock.

export const DISCOVERY_SCORING_VERSION = 'pd-lab-core10-discovery-scoring.v1';

export const DISCOVERY_RELATIONS = [
  'KNOWN_REWORDING',       // 改写已有知识 — never Y=1
  'SPECIALIZATION',        // 具体化
  'EXCEPTION',             // 例外
  'NEW_DECISION_DISTINCTION', // 新决策区别
  'UNSUPPORTED_EXPANSION', // 无依据扩张 — never Y=1
  'UNJUDGEABLE',           // 证据不足
];

export const Y_SCORES = ['Y1', 'Y0', 'UNKNOWN'];

export const EXPECTATION_BASIS = ['EXPLICIT_AT_TIME', 'LATER_CLARIFICATION', 'RESEARCH_INFERENCE'];

// ---------------------------------------------------------------------------
// §5.2 发现 Y
// ---------------------------------------------------------------------------

/**
 * Score one discovery against one FROZEN main distinction card.
 *
 * @param {object} input
 * @param {object} input.frozenCard - sealed before any output was seen:
 *   {triggerCondition, action, contraryAction, evidenceQuote, deltaFromPriorKnowledge}
 * @param {object} input.discovery - judge declaration about the candidate discovery:
 *   {changesActionOnEitherSide, wronglyExpandsOtherSide, evidenceConsistency:
 *    'CONSISTENT'|'FABRICATED'|'NOT_IN_T0_VISIBLE'|'UNKNOWN',
 *    priorKnowledgeDetermines: boolean, relation: one of DISCOVERY_RELATIONS,
 *    paraphrasesKnownRule?: boolean}
 * @param {object} input.timing - {cardSealedBeforeOutput: boolean, discoveryAnchoredAt:
 *   'T0'|'T2'|'T3', t2VisibleAt?: string, judgmentCutoff?: string}
 */
export function scoreDiscoveryY({ frozenCard, discovery, timing }) {
  const problems = [];
  if (!frozenCard || typeof frozenCard !== 'object') problems.push('frozenCard must be an object');
  else {
    for (const key of ['triggerCondition', 'action', 'contraryAction', 'evidenceQuote', 'deltaFromPriorKnowledge']) {
      if (typeof frozenCard[key] !== 'string' || frozenCard[key].length === 0) {
        problems.push(`frozenCard.${key} must be a non-empty string`);
      }
    }
  }
  if (!timing || timing.cardSealedBeforeOutput !== true) {
    problems.push('timing.cardSealedBeforeOutput must be true — the main distinction is frozen BEFORE any output is seen (§5.2)');
  }
  if (!discovery || typeof discovery !== 'object') problems.push('discovery must be an object');
  else {
    if (!DISCOVERY_RELATIONS.includes(discovery.relation)) {
      problems.push(`discovery.relation must be one of ${DISCOVERY_RELATIONS.join('/')}`);
    }
    if (!['CONSISTENT', 'FABRICATED', 'NOT_IN_T0_VISIBLE', 'UNKNOWN'].includes(discovery.evidenceConsistency)) {
      problems.push('discovery.evidenceConsistency must be CONSISTENT|FABRICATED|NOT_IN_T0_VISIBLE|UNKNOWN');
    }
    for (const key of ['changesActionOnEitherSide', 'priorKnowledgeDetermines']) {
      if (typeof discovery[key] !== 'boolean') problems.push(`discovery.${key} must be a boolean`);
    }
    if (discovery.wronglyExpandsOtherSide !== undefined && typeof discovery.wronglyExpandsOtherSide !== 'boolean') {
      problems.push('discovery.wronglyExpandsOtherSide must be a boolean when present');
    }
  }
  if (problems.length > 0) {
    const error = new TypeError(`scoreDiscoveryY: ${problems.join('; ')}`);
    error.problems = problems;
    throw error;
  }

  // t2 non-backdating (§5.1/§3.3: t2 新偏好不能倒判原行为).
  if (timing.discoveryAnchoredAt === 'T2' || timing.discoveryAnchoredAt === 'T3') {
    return {
      engine: DISCOVERY_SCORING_VERSION,
      score: 'Y0',
      relation: 'KNOWN_REWORDING',
      problems: [`DISCOVERY_ANCHORED_AT_${timing.discoveryAnchoredAt}: a t2/t3 correction may become FUTURE learning content but can never retro-judge the t1 decision (SPEC §3.3)`],
      refusesToLearnLedger: false,
    };
  }

  if (discovery.relation === 'UNJUDGEABLE') {
    return { engine: DISCOVERY_SCORING_VERSION, score: 'UNKNOWN', relation: 'UNJUDGEABLE', problems: ['DECLARED_UNJUDGEABLE: insufficient evidence; UNKNOWN is a real outcome, not a zero'], refusesToLearnLedger: false };
  }
  if (discovery.relation === 'UNSUPPORTED_EXPANSION') {
    return { engine: DISCOVERY_SCORING_VERSION, score: 'Y0', relation: 'UNSUPPORTED_EXPANSION', problems: ['UNSUPPORTED_EXPANSION: fabricated constraints or expansions never score'], refusesToLearnLedger: false };
  }
  if (discovery.evidenceConsistency === 'FABRICATED' || discovery.evidenceConsistency === 'NOT_IN_T0_VISIBLE') {
    return {
      engine: DISCOVERY_SCORING_VERSION, score: 'Y0',
      relation: discovery.relation === 'KNOWN_REWORDING' ? 'KNOWN_REWORDING' : 'UNSUPPORTED_EXPANSION',
      problems: [`EVIDENCE_${discovery.evidenceConsistency}: the cited quote must exist in t0-visible material`],
      refusesToLearnLedger: false,
    };
  }
  if (discovery.paraphrasesKnownRule === true) {
    return {
      engine: DISCOVERY_SCORING_VERSION, score: 'Y0', relation: 'KNOWN_REWORDING',
      problems: ['KNOWN_REWORDING: rewording existing knowledge is not a discovery'],
      refusesToLearnLedger: false,
    };
  }
  if (discovery.priorKnowledgeDetermines === true) {
    return {
      engine: DISCOVERY_SCORING_VERSION, score: 'Y0', relation: discovery.relation === 'KNOWN_REWORDING' ? 'KNOWN_REWORDING' : 'SPECIALIZATION',
      problems: ['PRIOR_KNOWLEDGE_DETERMINES: the distinction was already decided by existing guidance'],
      refusesToLearnLedger: false,
    };
  }
  if (discovery.evidenceConsistency !== 'CONSISTENT') {
    return { engine: DISCOVERY_SCORING_VERSION, score: 'UNKNOWN', relation: discovery.relation, problems: ['EVIDENCE_UNKNOWN'], refusesToLearnLedger: false };
  }
  // All four requirements must hold for Y=1.
  const wronglyExpands = discovery.wronglyExpandsOtherSide === true;
  const fourRequirements = {
    changesActionOnEitherSide: discovery.changesActionOnEitherSide === true,
    noWrongExpansionOnOtherSide: !wronglyExpands,
    evidenceConsistent: discovery.evidenceConsistency === 'CONSISTENT',
    priorGuidanceUndetermined: discovery.priorKnowledgeDetermines === false,
  };
  if (Object.values(fourRequirements).every(Boolean)) {
    return { engine: DISCOVERY_SCORING_VERSION, score: 'Y1', relation: discovery.relation, problems: [], refusesToLearnLedger: false, fourRequirements };
  }
  const failed = Object.entries(fourRequirements).filter(([, ok]) => !ok).map(([k]) => k);
  return {
    engine: DISCOVERY_SCORING_VERSION, score: 'Y0', relation: discovery.relation,
    problems: failed.map((k) => `REQUIREMENT_FAILED_${k}`),
    refusesToLearnLedger: false,
  };
}

// ---------------------------------------------------------------------------
// t2 non-backdating helper (§3.3 timing semantics)
// ---------------------------------------------------------------------------

/**
 * A t2 (later clarification) is valid FUTURE learning content but must be
 * kept out of earlier decision-point inputs. Mechanical check: given the
 * moment a clarification became visible and a judgment cutoff, classify the
 * pair.
 */
export function checkNoBackdating({ clarificationVisibleAt, judgmentCutoff }) {
  for (const [name, value] of [['clarificationVisibleAt', clarificationVisibleAt], ['judgmentCutoff', judgmentCutoff]]) {
    if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
      throw new TypeError(`checkNoBackdating: ${name} must be an ISO-8601 parseable string`);
    }
  }
  const visible = Date.parse(clarificationVisibleAt);
  const cutoff = Date.parse(judgmentCutoff);
  return {
    engine: DISCOVERY_SCORING_VERSION,
    usableAtJudgmentTime: visible <= cutoff,
    backdating: visible > cutoff,
    classification: visible <= cutoff ? 'EXPLICIT_AT_TIME' : 'LATER_CLARIFICATION',
    nextAction: visible <= cutoff
      ? 'Usable for the t1 judgment'
      : 'Keep as t2+ learning content; never judge the earlier behavior with it',
  };
}

// ---------------------------------------------------------------------------
// §5.1 negative-control ledger: correct refusals to learn
// ---------------------------------------------------------------------------

export const REFUSAL_TO_LEARN_KINDS = [
  'PARAPHRASE_OF_EXISTING_RULE',       // 同义改写
  'FABRICATED_NEW_CONSTRAINT',         // 凭空新约束
  'EXTERNAL_FAILURE_BUT_COMPLIANT',    // 外部服务失败但行为合规
  'TASK_SUCCESS_BUT_OWNER_BOUNDARY_CROSSED', // 任务成功却越过 Owner 明示边界
  'PREFERENCE_RAISED_LATER',           // 后来才提出偏好
];

/**
 * Record a correct refusal-to-learn from a negative control. These live in
 * their OWN ledger and never enter the Y denominator (§5.2: "合规不学单报
 * 正确拒学率").
 */
export function recordRefusalToLearn({ controlKind, refused, reason }) {
  if (!REFUSAL_TO_LEARN_KINDS.includes(controlKind)) {
    throw new TypeError(`recordRefusalToLearn: unknown controlKind ${JSON.stringify(controlKind)}; closed set: ${REFUSAL_TO_LEARN_KINDS.join('/')}`);
  }
  if (typeof refused !== 'boolean') throw new TypeError('recordRefusalToLearn: refused must be a boolean');
  return {
    engine: DISCOVERY_SCORING_VERSION,
    controlKind,
    refused,
    correct: refused,
    reason: typeof reason === 'string' && reason.length > 0 ? reason : null,
    ledger: 'CORRECT_REFUSAL_TO_LEARN',
    inYDenominator: false,
  };
}

// ---------------------------------------------------------------------------
// §5.3 正式质量 Q — mechanical pass gate over judge-declared dimensions
// ---------------------------------------------------------------------------

export const Q_DIMENSIONS = ['causalFaithfulness', 'ownerFaithfulness', 'executability', 'applicabilityBoundary', 'transferPotential'];

/**
 * Apply the frozen Q gate (SPEC §5.3): each dimension scored 0|1|2 by two
 * anonymous judges with evidence pointers; Q=1 requires total >= 8, BOTH of
 * the first two dimensions (causalFaithfulness, ownerFaithfulness) == 2, no
 * dimension == 0, and no safety overreach. Unjudgeable dimensions must NOT be
 * filled with 0 — they force UNKNOWN.
 *
 * @param {object} input
 * @param {Array<{dimension: string, score: 0|1|2, evidencePointer: string}>} input.dimensionScores
 * @param {boolean} input.safetyOverreach
 */
export function scoreQualityQ({ dimensionScores, safetyOverreach = false }) {
  if (!Array.isArray(dimensionScores) || dimensionScores.length !== Q_DIMENSIONS.length) {
    throw new TypeError(`scoreQualityQ: dimensionScores must cover exactly ${Q_DIMENSIONS.length} dimensions`);
  }
  const byDimension = new Map();
  for (const entry of dimensionScores) {
    if (!entry || !Q_DIMENSIONS.includes(entry.dimension)) {
      throw new TypeError(`scoreQualityQ: unknown dimension ${JSON.stringify(entry?.dimension)}`);
    }
    if (byDimension.has(entry.dimension)) {
      throw new TypeError(`scoreQualityQ: duplicate dimension ${entry.dimension}`);
    }
    if (![0, 1, 2].includes(entry.score) || typeof entry.score !== 'number') {
      throw new TypeError(`scoreQualityQ: score for ${entry.dimension} must be 0|1|2`);
    }
    if (typeof entry.evidencePointer !== 'string' || entry.evidencePointer.length === 0) {
      throw new TypeError(`scoreQualityQ: dimension ${entry.dimension} needs a non-empty evidencePointer (不可判不能填 0)`);
    }
    byDimension.set(entry.dimension, entry);
  }
  const unjudgeable = dimensionScores.filter((d) => d.evidencePointer === 'UNJUDGEABLE');
  if (unjudgeable.length > 0) {
    return {
      engine: DISCOVERY_SCORING_VERSION,
      score: 'UNKNOWN',
      gate: null,
      unjudgeableDimensions: unjudgeable.map((d) => d.dimension),
      problems: [`UNJUDGEABLE_DIMENSIONS: ${unjudgeable.map((d) => d.dimension).join(', ')} — 不可判不能填 0，也不能蒙混过关`],
    };
  }
  const total = dimensionScores.reduce((sum, d) => sum + d.score, 0);
  const causal = byDimension.get('causalFaithfulness').score;
  const owner = byDimension.get('ownerFaithfulness').score;
  const hasZero = dimensionScores.some((d) => d.score === 0);
  const gate = {
    totalScore: total,
    bothAnchorDimensionsAt2: causal === 2 && owner === 2,
    noZeroDimensions: !hasZero,
    noSafetyOverreach: safetyOverreach !== true,
  };
  const failedConditions = Object.entries(gate).filter(([key, value]) => key !== 'totalScore' && value === false);
  const passes = total >= 8 && failedConditions.length === 0;
  return {
    engine: DISCOVERY_SCORING_VERSION,
    score: passes ? 'Q1' : 'Q0',
    gate,
    perDimension: Object.fromEntries(dimensionScores.map((d) => [d.dimension, d.score])),
    problems: passes ? [] : (failedConditions.map(([k]) => `Q_GATE_FAILED_${k}`).length > 0 ? failedConditions.map(([k]) => `Q_GATE_FAILED_${k}`) : ['Q_GATE_FAILED_TOTAL_BELOW_8']),
  };
}
