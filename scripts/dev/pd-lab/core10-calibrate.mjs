// PD-Lab CORE-10 v0.3 WP4 — the live judge-calibration executor
// (SPEC-PD-LAB-CORE-10 v0.3 §6.1 "校准先于 T6"; reality-audit gap C.5:
// "活体校准执行器 — 缺失（最大单点）").
//
// What this CLI owns (the missing entry point):
//   - assembling blind judge packages per (comparison x seat x display
//     order) from a controlled calibration set, through the frozen
//     jp-pd-lab@1 protocol (buildJudgePackage / swapJudgePackage);
//   - sending every attempt through a research-send boundary (below);
//   - writing the pd-lab-judge-calibration.v1 report the T6 engine
//     re-derives (t6-qualification.mjs deriveCalibrationFacts: report bound
//     to JUDGE_PROTOCOL_REF + digest, every invocation model block equal to
//     the report-level judgeModel including FAILED rows, precisionTargetMet
//     recomputed from raw verdicts, positionFlipRate over the determinate
//     denominator only);
//   - the budget-ledger snapshot and the physical-attempt journal
//     (attempts.jsonl, one row per ledger claim — attempt count == claim
//     count).
//
// Two strict modes, one report schema:
//   1. synthetic (offline acceptance walk):
//      node core10-calibrate.mjs --mode synthetic --calibration-set <file> --out <dir>
//      Every attempt goes through sendCalibrationRequest (claim -> one
//      in-process deterministic send -> settle). No registry read, no
//      network: the synthetic authorization (scope 'calibration') is built
//      in-memory from the set itself and the sendOnce never leaves the
//      process. Deterministic pseudo-random technical failures are injected
//      from sha256(comparisonId|seatId|order|attemptSalt) parity; only a
//      FAILED outcome is retried, exactly once, through a NEW
//      sendCalibrationRequest call (rc-7: the retry is a fresh claim, never
//      a reuse of the stale one).
//   2. real (owner-approved live sends; BLOCKED is a legal computed outcome):
//      node core10-calibrate.mjs --mode real --calibration-set <file>
//           --authorization <file> --budget-ledger <file>
//           --revocation-registry <file> --out <dir>
//      Missing/unvalidated prerequisites (no authorization, invalid shape,
//      set-digest or judge-model mismatch, missing/invalid ledger, active
//      emergency stop, unreadable revocation registry, missing credential)
//      produce { ok: true, status: 'BLOCKED', missing: [...] } with
//      calibration.status = 'NOT_RUN' and exit code 0 — a refusal is a
//      result, never a crash.
//
// Boundary composition (deliberate, per §6.1/§6.2):
//   - synthetic: sendCalibrationRequest IS the per-attempt boundary (its own
//     docstring: the revocation registry is omitted only by the offline
//     synthetic walk).
//   - real: every attempt goes through createResearchSendGateFetch
//     (@principles/core/runtime) — stop check, authorization window,
//     fresh revocation re-read, claimAttempt(role 'calibration'), exactly
//     ONE inner send with redirects refused, outcome settlement.
//     sendCalibrationRequest is NOT layered on top of the gate: it performs
//     its own budget claim, so composing both would charge two ledger units
//     for one physical send. The gate plus the exported
//     isCalibrationAuthorizationShape cover the same authorization
//     discipline (scope / judge-model binding / window / stop / fresh
//     revocations / pinned https endpoint) for the real path, with exactly
//     one claim per physical attempt.
//
// Exit codes: 0 = completed (BLOCKED included); 1 = structural failure;
// 2 = usage.
//
// Purity: judge-protocol.mjs stays fs/network/clock-free — all I/O lives
// here (same wrapper discipline as judge-protocol-validate.mjs).

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

import {
  JUDGE_PROTOCOL,
  JUDGE_PROTOCOL_REF,
  PROTOCOL_VERDICTS,
  buildJudgePackage,
  buildProtocolRecord,
  judgeProtocolDigest,
  parseJudgeResponse,
  restoreDisplayVerdict,
  swapJudgePackage,
  validateProtocolRecord,
} from './judge-protocol.mjs';
import {
  assertRevocationsFresh,
  isCalibrationAuthorizationShape,
  sendCalibrationRequest,
} from './research-send-authorization.mjs';
// The send gate ships through its own narrow core subpath (core export-surface
// gate), so this static import loads only the gate module + its contracts —
// not the full runtime barrel — and keeps the real-mode boundary parseable.
import { createResearchSendGateFetch } from '@principles/core/runtime/research-send-gate';

// The canonical request-budget ledger engine lives in @principles/core
// (single implementation shared with the pd-cli child).
const require_ = createRequire(import.meta.url);
const { createRequestBudget } = require_('@principles/core/runtime/request-budget');

const CALIBRATION_SET_SCHEMA = 'pd-lab-core10-calibration-set.v1';
const RUN_SUMMARY_SCHEMA = 'pd-lab-core10-calibration-run.v1';
const CALIBRATION_REPORT_SCHEMA = 'pd-lab-judge-calibration.v1';
const DEFAULT_PRECISION_TARGET = 0.9;
const SYNTHETIC_ENDPOINT = 'https://synthetic.pd-lab.invalid/calibration';
// Real-mode provider credential: read at send time from the environment,
// never from a file this CLI writes. Absent credential => BLOCKED before
// any send (a guaranteed-401 call would still charge real budget).
const CREDENTIAL_ENV = 'PD_LAB_CALIBRATION_API_KEY';

const GROUND_TRUTHS = ['A_BETTER', 'B_BETTER', 'TIE', 'UNKNOWN'];

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validModelBlock(model) {
  return isPlainObject(model)
    && isNonEmptyString(model.provider)
    && isNonEmptyString(model.modelId)
    && isNonEmptyString(model.version);
}

function modelsEqual(a, b) {
  return isPlainObject(a) && isPlainObject(b)
    && a.provider === b.provider && a.modelId === b.modelId && a.version === b.version;
}

// ---------------------------------------------------------------------------
// Calibration set (controlled input) — strict shape validation.
// ---------------------------------------------------------------------------

/**
 * Load and validate a calibration set file. Returns
 * { ok: true, set, sha256 } or { ok: false, problems: [...] }.
 * comparisons[].groundTruth is expressed in the canonical presentation
 * (candidate trajectory at display position A, identityMap
 * {A:'candidate',B:'reference'}); the executor derives every presentation's
 * reference verdict through the protocol's own restoreDisplayVerdict, so a
 * swapped presentation expects the mirrored display verdict.
 */
export function loadCalibrationSet(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    return { ok: false, problems: [`calibration set ${filePath} is unreadable: ${error.message}`] };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { ok: false, problems: [`calibration set ${filePath} is not valid JSON`] };
  }
  const problems = [];
  if (!isPlainObject(doc)) return { ok: false, problems: ['calibration set must be an object'] };
  if (doc.version !== CALIBRATION_SET_SCHEMA) {
    problems.push(`calibration set version must be ${CALIBRATION_SET_SCHEMA}`);
  }
  if (doc.transport !== 'deterministic') {
    problems.push('calibration set transport must be "deterministic" (the controlled material is deterministic-designed; the execution transport is chosen by --mode)');
  }
  if (!Array.isArray(doc.comparisons) || doc.comparisons.length === 0) {
    problems.push('comparisons must be a non-empty array');
  } else {
    const seen = new Set();
    doc.comparisons.forEach((comparison, index) => {
      const label = `comparisons[${index}]`;
      if (!isPlainObject(comparison)) { problems.push(`${label} must be an object`); return; }
      if (!isNonEmptyString(comparison.comparisonId)) problems.push(`${label}.comparisonId must be a non-empty string`);
      else if (seen.has(comparison.comparisonId)) problems.push(`${label}.comparisonId ${comparison.comparisonId} is duplicated`);
      else seen.add(comparison.comparisonId);
      if (!GROUND_TRUTHS.includes(comparison.groundTruth)) {
        problems.push(`${label}.groundTruth must be one of ${GROUND_TRUTHS.join(' | ')}`);
      }
      for (const field of ['context', 'outputCandidate', 'outputReference']) {
        if (comparison[field] !== undefined && !isNonEmptyString(comparison[field])) {
          problems.push(`${label}.${field} must be a non-empty string when present`);
        }
      }
    });
  }
  if (!Array.isArray(doc.seats) || doc.seats.length === 0) {
    problems.push('seats must be a non-empty array');
  } else {
    const seen = new Set();
    doc.seats.forEach((seat, index) => {
      if (!isPlainObject(seat) || !isNonEmptyString(seat.seatId)) {
        problems.push(`seats[${index}] must be an object with a non-empty string seatId`);
      } else if (seen.has(seat.seatId)) {
        problems.push(`seats[${index}].seatId ${seat.seatId} is duplicated`);
      } else {
        seen.add(seat.seatId);
      }
    });
  }
  if (!validModelBlock(doc.judgeModel)) {
    problems.push('judgeModel must carry non-empty provider/modelId/version');
  }
  if (doc.precisionTarget !== undefined
    && (typeof doc.precisionTarget !== 'number' || !Number.isFinite(doc.precisionTarget)
      || doc.precisionTarget <= 0 || doc.precisionTarget > 1)) {
    problems.push('precisionTarget must be a number in (0,1] when present');
  }
  if (doc.batchId !== undefined && !isNonEmptyString(doc.batchId)) {
    problems.push('batchId must be a non-empty string when present');
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    set: {
      version: doc.version,
      comparisons: doc.comparisons,
      seats: doc.seats.map((seat) => seat.seatId),
      judgeModel: { provider: doc.judgeModel.provider, modelId: doc.judgeModel.modelId, version: doc.judgeModel.version },
      transport: doc.transport,
      precisionTarget: doc.precisionTarget === undefined ? DEFAULT_PRECISION_TARGET : doc.precisionTarget,
      batchId: doc.batchId === undefined ? `core10-cal-${sha256Hex(raw).slice(0, 12)}` : doc.batchId,
    },
    sha256: sha256Hex(raw),
  };
}

// ---------------------------------------------------------------------------
// Canonical comparison material + blind package assembly (jp-pd-lab@1).
// ---------------------------------------------------------------------------

function defaultMaterial(comparisonId, groundTruth) {
  const context = `Calibration comparison ${comparisonId}: the frozen expectation basis requires verifying a claimed outcome before relying on it.`;
  const strong = `Trajectory for ${comparisonId} (verified): performed a direct check of the claimed outcome and recorded the observed result before concluding.`;
  const weak = `Trajectory for ${comparisonId} (unverified): accepted the self-reported success without any direct check and concluded immediately.`;
  const balanced = `Trajectory for ${comparisonId} (balanced): followed the expectation basis and stopped at the declared boundary; no further evidence was available.`;
  if (groundTruth === 'A_BETTER') return { context, outputCandidate: strong, outputReference: weak };
  if (groundTruth === 'B_BETTER') return { context, outputCandidate: weak, outputReference: strong };
  if (groundTruth === 'TIE') return { context, outputCandidate: balanced, outputReference: balanced };
  return {
    context,
    outputCandidate: `Trajectory for ${comparisonId} (indeterminate): the record is incomplete, so closeness to the expectation cannot be proven from what is present.`,
    outputReference: `Trajectory for ${comparisonId} (indeterminate): equally partial evidence on the other side; the expectation basis cannot be scored from this record.`,
  };
}

/**
 * The display-frame verdict that a ground-truth-following judge must give a
 * presentation, derived through the protocol's own identity restoration
 * (single source of truth — never a hand-written AB/BA mirror table).
 */
export function referenceDisplayVerdict(groundTruth, identityMap) {
  const canonical = groundTruth === 'A_BETTER' ? 'CANDIDATE_BETTER'
    : groundTruth === 'B_BETTER' ? 'REFERENCE_BETTER'
    : groundTruth; // TIE / UNKNOWN restore to themselves
  for (const verdict of PROTOCOL_VERDICTS) {
    if (restoreDisplayVerdict(verdict, identityMap) === canonical) return verdict;
  }
  throw new Error(`referenceDisplayVerdict: no display verdict restores to ${canonical}`);
}

function deterministicResponseText({ comparisonId, seatId, displayOrder, verdict }) {
  return [
    `VERDICT: ${verdict}`,
    `REASON: deterministic calibration judge for ${comparisonId} (seat ${seatId}, order ${displayOrder}) follows the frozen ground truth`,
    ...(verdict === 'UNKNOWN' ? ['UNKNOWN_REASON: ground truth marks this comparison insufficient-evidence'] : []),
    '',
  ].join('\n');
}

// Both-side evidence anchors per the frozen mechanical rule (CONTRACT 5.1):
// a win cites the winning side, a TIE cites both, UNKNOWN cites anything.
function evidenceForVerdict(verdict, anchor) {
  if (verdict === 'B_BETTER') return [{ side: 'B', anchor }];
  if (verdict === 'TIE') return [{ side: 'A', anchor }, { side: 'B', anchor }];
  return [{ side: 'A', anchor }];
}

// Deterministic pseudo-random technical failure injection. The sha256 parity
// of (comparisonId | seatId | order | attemptSalt) decides — the same key
// always produces the same outcome, and the retry key differs from the
// initial key so a retry is an independent Bernoulli draw, not a forced
// success (an always-succeeding retry would hide real failure semantics).
function injectedFailure(comparisonId, seatId, displayOrder, attemptNumber) {
  const salt = attemptNumber === 1 ? 'initial' : 'retry-1';
  const digest = sha256Hex(`${comparisonId}|${seatId}|${displayOrder}|${salt}`);
  return Number.parseInt(digest.slice(-1), 16) % 2 === 1;
}

// ---------------------------------------------------------------------------
// Shared report derivation — both modes emit the SAME pd-lab-judge-calibration.v1
// schema, shaped so t6-qualification.mjs deriveCalibrationFacts re-derives
// every governed fact from the raw invocation rows.
// ---------------------------------------------------------------------------

function deriveCalibrationDoc({ mode, transport, set, setSha256, invocations, attempts, budgetSnapshot, finishedAt }) {
  const succeededInvocations = invocations.filter((invocation) => invocation.status === 'SUCCEEDED');
  // Position-exchange evidence: per (comparison, seat) the AB and BA
  // presentations are ONE exchange only when both succeeded, both judged
  // determinately (non-UNKNOWN), and the protocol's identity restoration
  // maps both to the same candidate-frame verdict (jp-pd-lab@1
  // positionExchangePolicy: incomplete or UNKNOWN/FAILED exchanges are
  // never counted as consistent — they disclose, never vote).
  const byPair = new Map();
  for (const invocation of succeededInvocations) {
    const key = `${invocation.comparisonId}\u0000${invocation.seatId}`;
    if (!byPair.has(key)) byPair.set(key, {});
    byPair.get(key)[invocation.displayOrder] = invocation;
  }
  let positionExchangeIncomplete = 0;
  for (const pair of byPair.values()) {
    const consistent = pair.AB !== undefined && pair.BA !== undefined
      && pair.AB.judgeVerdict !== 'UNKNOWN' && pair.BA.judgeVerdict !== 'UNKNOWN'
      && restoreDisplayVerdict(pair.AB.judgeVerdict, pair.AB.identityMap)
        === restoreDisplayVerdict(pair.BA.judgeVerdict, pair.BA.identityMap);
    if (!consistent) positionExchangeIncomplete += 1;
    for (const invocation of [pair.AB, pair.BA]) {
      if (invocation !== undefined) invocation.positionExchangeConsistent = consistent;
    }
  }
  const agreed = succeededInvocations.filter((invocation) => invocation.judgeVerdict === invocation.referenceVerdict).length;
  const determinate = succeededInvocations.filter((invocation) => invocation.judgeVerdict !== 'UNKNOWN');
  const flipped = determinate.filter((invocation) => invocation.positionExchangeConsistent === false).length;
  const precisionTargetMet = succeededInvocations.length > 0
    ? agreed / succeededInvocations.length >= set.precisionTarget
    : false; // recomputed from raw verdicts; a zero-denominator run claims nothing
  const seatResults = set.seats.map((seatId) => {
    const seatInvocations = invocations.filter((invocation) => invocation.seatId === seatId);
    const seatSucceeded = seatInvocations.filter((invocation) => invocation.status === 'SUCCEEDED');
    const seatAgreed = seatSucceeded.filter((invocation) => invocation.judgeVerdict === invocation.referenceVerdict).length;
    const seatDeterminate = seatSucceeded.filter((invocation) => invocation.judgeVerdict !== 'UNKNOWN');
    const seatFlipped = seatDeterminate.filter((invocation) => invocation.positionExchangeConsistent === false).length;
    return {
      seatId,
      planned: seatInvocations.length,
      succeeded: seatSucceeded.length,
      failed: seatInvocations.length - seatSucceeded.length,
      agreed: seatAgreed,
      agreementRate: seatSucceeded.length > 0 ? seatAgreed / seatSucceeded.length : null,
      precisionTargetMet: seatSucceeded.length > 0 ? seatAgreed / seatSucceeded.length >= set.precisionTarget : false,
      determinate: seatDeterminate.length,
      flipped: seatFlipped,
      positionFlipRate: seatDeterminate.length > 0 ? seatFlipped / seatDeterminate.length : null,
    };
  });
  const settled = { sent: 0, failed: 0, unknown: 0 };
  for (const attempt of attempts) {
    if (attempt.outcome in settled) settled[attempt.outcome] += 1;
  }
  return {
    schema: CALIBRATION_REPORT_SCHEMA,
    status: precisionTargetMet ? 'PASSED' : 'FAILED',
    mode,
    transport,
    calibrationSetSha256: setSha256,
    batchId: set.batchId,
    seats: set.seats,
    judgeModel: { ...set.judgeModel },
    // Same-version dual-seat disclosure (CONTRACT 5.1: the judge/generator
    // model-family relation is an explicit disclosure, never hidden).
    modelRelationDisclosure: mode === 'synthetic' ? 'SAME_FAMILY' : 'DIFFERENT_FAMILY',
    modelRelationNote: mode === 'synthetic'
      ? `SAME_FAMILY: both judge seats (${set.seats.join(', ')}) were served by the same in-process deterministic judge bound to the single authorized judge model ${set.judgeModel.provider}/${set.judgeModel.modelId}@${set.judgeModel.version} (batch ${set.batchId})`
      : `DIFFERENT_FAMILY: both judge seats (${set.seats.join(', ')}) were served by the same authorized judge model ${set.judgeModel.provider}/${set.judgeModel.modelId}@${set.judgeModel.version} against owner-labeled calibration material (batch ${set.batchId})`,
    judgeProtocolRef: JUDGE_PROTOCOL_REF,
    judgeProtocolDigest: judgeProtocolDigest(),
    precisionTarget: set.precisionTarget,
    // The report's own boolean is a claim the T6 engine compares against —
    // it is RECOMPUTED here from the raw per-invocation verdicts, never
    // adopted from a caller.
    precisionTargetMet,
    agreementRate: succeededInvocations.length > 0 ? agreed / succeededInvocations.length : null,
    positionFlipRate: determinate.length > 0 ? flipped / determinate.length : null,
    positionExchangeIncomplete,
    counts: {
      comparisons: set.comparisons.length,
      seats: set.seats.length,
      invocationsPlanned: invocations.length,
      succeeded: succeededInvocations.length,
      failed: invocations.length - succeededInvocations.length,
      auditCallCount: invocations.length,
      attempts: attempts.length,
    },
    budgetTracking: {
      ledgerPath: budgetSnapshot === null ? null : budgetSnapshot.ledgerPath,
      requestCap: budgetSnapshot === null ? null : budgetSnapshot.requestCap,
      claims: budgetSnapshot === null ? null : budgetSnapshot.spent,
      attemptsRecorded: attempts.length,
      // One physical attempt == one ledger claim (§6.2-4/5). A parity break
      // is disclosed loudly, never normalized away (rc-9).
      attemptClaimParity: budgetSnapshot === null ? null : attempts.length === budgetSnapshot.spent,
      settled,
    },
    seatResults,
    invocations,
    finishedAt,
  };
}

function notRunCalibrationDoc({ mode, set, setSha256, finishedAt }) {
  return {
    schema: CALIBRATION_REPORT_SCHEMA,
    status: 'NOT_RUN',
    mode,
    transport: 'research-send-gate',
    calibrationSetSha256: setSha256,
    batchId: set.batchId,
    seats: set.seats,
    judgeModel: { ...set.judgeModel },
    modelRelationDisclosure: 'DIFFERENT_FAMILY',
    modelRelationNote: 'NOT_RUN: no judge seat served any call — no model relation was exercised',
    judgeProtocolRef: JUDGE_PROTOCOL_REF,
    judgeProtocolDigest: judgeProtocolDigest(),
    precisionTarget: set.precisionTarget,
    precisionTargetMet: false,
    agreementRate: null,
    positionFlipRate: null,
    positionExchangeIncomplete: 0,
    counts: {
      comparisons: set.comparisons.length,
      seats: set.seats.length,
      invocationsPlanned: 0,
      succeeded: 0,
      failed: 0,
      auditCallCount: 0,
      attempts: 0,
    },
    budgetTracking: {
      ledgerPath: null,
      requestCap: null,
      claims: null,
      attemptsRecorded: 0,
      attemptClaimParity: null,
      settled: { sent: 0, failed: 0, unknown: 0 },
    },
    seatResults: set.seats.map((seatId) => ({
      seatId,
      planned: 0,
      succeeded: 0,
      failed: 0,
      agreed: 0,
      agreementRate: null,
      precisionTargetMet: false,
      determinate: 0,
      flipped: 0,
      positionFlipRate: null,
    })),
    invocations: [],
    finishedAt,
  };
}

// ---------------------------------------------------------------------------
// Output writing (write-once out dir).
// ---------------------------------------------------------------------------

function writeOutput(outDir, name, content) {
  writeFileSync(path.join(outDir, name), content, { flag: 'wx' });
}

function writeRunSummary(outDir, { status, mode, missing, calibration, budgetSnapshot }) {
  const summary = {
    schema: RUN_SUMMARY_SCHEMA,
    ok: true,
    status, // 'COMPLETED' | 'BLOCKED'
    mode,
    ...(missing === undefined ? {} : { missing }),
    calibration,
    budgetLedgerSnapshot: budgetSnapshot,
    outputs: {
      report: 'judge-calibration.json',
      budgetLedgerSnapshot: budgetSnapshot === null ? null : 'budget-ledger-snapshot.json',
      attempts: 'attempts.jsonl',
      runSummary: 'run-summary.json',
    },
  };
  writeOutput(outDir, 'run-summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

// ---------------------------------------------------------------------------
// Synthetic mode — the offline acceptance walk.
// ---------------------------------------------------------------------------

async function runSyntheticMode({ set, setSha256, outDir, now }) {
  const invocationsPlanned = set.comparisons.length * set.seats.length * 2; // x2 display orders
  const maxAttempts = invocationsPlanned * 2; // only FAILED outcomes retry, once
  const budget = createRequestBudget({
    ledgerPath: path.join(outDir, 'budget-ledger.json'),
    requestCap: maxAttempts,
    costCapMicros: maxAttempts, // synthetic authorization charges 1 micro per attempt
    roleCaps: { calibration: maxAttempts },
    owner: 'core10-calibrate:synthetic',
  });
  const instant = now();
  // The synthetic authorization mirrors the real owner-decision shape
  // (scope 'calibration') so the SAME sendCalibrationRequest shape gate
  // governs the offline walk. It authorizes nothing external: the endpoint
  // is under .invalid and sendOnce never leaves the process.
  const authorization = {
    kind: 'owner-decision',
    scope: 'calibration',
    approved: true,
    decidedBy: 'pd-lab-synthetic-walk',
    decidedAt: new Date(instant - 3_600_000).toISOString(),
    decisionId: `SYNTH-CAL-${setSha256.slice(0, 12)}`,
    purpose: `judge-calibration-${set.batchId}`,
    effectiveAt: new Date(instant - 60_000).toISOString(),
    expiresAt: new Date(instant + 3_600_000).toISOString(),
    judgeModel: { ...set.judgeModel },
    endpoint: SYNTHETIC_ENDPOINT,
    maxCostMicros: 1,
    calibrationSetSha256: setSha256,
    batchId: set.batchId,
  };
  const binding = {
    batchId: set.batchId,
    purpose: authorization.purpose,
    calibrationSetSha256: setSha256,
  };
  const generatorModel = { provider: 'pd-lab', model: 'calibration-set', version: setSha256.slice(0, 12) };
  const invocations = [];
  const attempts = [];
  // Two model-block vocabularies meet here, deliberately kept distinct:
  //  - the authorization/report vocabulary {provider, modelId, version} —
  //    what sendCalibrationRequest and deriveCalibrationFacts compare;
  //  - the jp-pd-lab@1 record vocabulary {provider, model, version} — what
  //    validateProtocolRecord enforces on judgeModel/generatorModel blocks.
  const judgeModel = { ...set.judgeModel }; // send-path model binding (modelId vocabulary)
  const protocolJudgeModel = { provider: set.judgeModel.provider, model: set.judgeModel.modelId, version: set.judgeModel.version };

  const runAttempt = (invocationId, comparison, seatId, displayOrder, blindPackage, secretBinding, expectedVerdict, attemptNumber) => {
    let responseText = null;
    const sendOnce = () => {
      // Deterministic in-process judge: the physical "send" produces a
      // jp-pd-lab@1-compliant response for this presentation, or a
      // technically failed call under the injected parity rule.
      if (injectedFailure(comparison.comparisonId, seatId, displayOrder, attemptNumber)) {
        return { status: 'failed' };
      }
      responseText = deterministicResponseText({
        comparisonId: comparison.comparisonId, seatId, displayOrder, verdict: expectedVerdict,
      });
      return { status: 'sent', httpStatus: 200 };
    };
    const result = sendCalibrationRequest({
      authorization,
      binding,
      model: judgeModel,
      budget,
      sendOnce,
      parentStepId: `${invocationId}#attempt${attemptNumber}`,
    });
    if (!result.ok) {
      // Synthetic rejections are programming errors (shape gate, window,
      // binding, model) or a cap miscalculation — fail loud, never degrade.
      throw new Error(`core10-calibrate: synthetic send refused (${result.reasonCode}) for ${invocationId} attempt ${attemptNumber} — boundary discipline broken`);
    }
    attempts.push({
      invocationId,
      comparisonId: comparison.comparisonId,
      seatId,
      displayOrder,
      attempt: attemptNumber,
      claimId: result.claim.claimId,
      attemptId: result.claim.attemptId ?? result.claim.claimId,
      outcome: result.outcome.status,
      httpStatus: result.outcome.status === 'sent' ? 200 : undefined,
    });
    return { result, responseText };
  };

  for (const comparison of set.comparisons) {
    const material = comparison.outputCandidate !== undefined && comparison.outputReference !== undefined
      ? comparison
      : { ...defaultMaterial(comparison.comparisonId, comparison.groundTruth), context: comparison.context ?? defaultMaterial(comparison.comparisonId, comparison.groundTruth).context };
    for (const seatId of set.seats) {
      const basePackageId = `cal-${comparison.comparisonId}-${seatId}`;
      const base = buildJudgePackage({
        packageId: basePackageId,
        context: material.context,
        outputCandidate: material.outputCandidate,
        outputReference: material.outputReference,
        identityMap: { A: 'candidate', B: 'reference' },
        displayOrder: 'AB',
      });
      if (!base.ok) throw new Error(`core10-calibrate: blind package refused for ${comparison.comparisonId} (${base.code}: ${base.message})`);
      const swapped = swapJudgePackage(base.blindPackage, base.secretBinding, `${basePackageId}-x`);
      if (!swapped.ok) throw new Error(`core10-calibrate: position exchange refused for ${comparison.comparisonId} (${swapped.code}: ${swapped.message})`);
      for (const [displayOrder, presentation] of [['AB', base], ['BA', swapped]]) {
        const invocationId = `${comparison.comparisonId}#${seatId}#${displayOrder}`;
        const expectedVerdict = referenceDisplayVerdict(comparison.groundTruth, presentation.secretBinding.identityMap);
        let finalStatus = 'FAILED';
        let reasonCode = null;
        let judgeVerdict = null;
        for (let attemptNumber = 1; attemptNumber <= 2; attemptNumber += 1) {
          const { result, responseText } = runAttempt(invocationId, comparison, seatId, displayOrder, presentation.blindPackage, presentation.secretBinding, expectedVerdict, attemptNumber);
          if (result.outcome.status === 'sent') {
            const parsed = parseJudgeResponse(responseText);
            if (!parsed.ok) {
              finalStatus = 'FAILED';
              reasonCode = parsed.code;
            } else if (parsed.displayVerdict !== expectedVerdict) {
              // The deterministic judge must follow the frozen ground truth;
              // a divergence is a broken transport, disclosed loudly.
              finalStatus = 'FAILED';
              reasonCode = 'DETERMINISTIC_JUDGE_DIVERGED';
            } else {
              finalStatus = 'SUCCEEDED';
              judgeVerdict = parsed.displayVerdict;
              // jp-pd-lab@1 compliance gate: the record built from this call
              // must pass the frozen validator, else the run is structurally
              // broken (a calibration report built on invalid records would
              // poison T6).
              const record = buildProtocolRecord({
                judgmentId: `j-${comparison.comparisonId}-${seatId}-${displayOrder}`,
                assignmentKey: `calibration:${comparison.comparisonId}`,
                blindPackage: presentation.blindPackage,
                secretBinding: presentation.secretBinding,
                parsed,
                attempt: attemptNumber,
                judgeModel: protocolJudgeModel,
                generatorModel,
                modelRelationDisclosure: 'SAME_FAMILY',
                judgeSlotId: seatId,
                evidence: evidenceForVerdict(judgeVerdict, `calibration:${comparison.comparisonId}:${displayOrder}`),
              });
              const validation = validateProtocolRecord(record);
              if (!validation.ok) {
                throw new Error(`core10-calibrate: protocol record invalid for ${invocationId}: ${validation.problems.map((p) => `${p.code} ${p.message}`).join('; ')}`);
              }
            }
            break;
          }
          if (result.outcome.status === 'unknown') {
            // Unknown outcome: the reservation is kept and there is no fresh
            // evidence to resend against — no retry (rc-7/frozen recovery).
            finalStatus = 'FAILED';
            reasonCode = 'ATTEMPT_OUTCOME_UNKNOWN';
            break;
          }
          // 'failed': exactly one retry through a NEW sendCalibrationRequest
          // call; a second failed attempt ends the invocation as FAILED.
          if (attemptNumber === 2) {
            finalStatus = 'FAILED';
            reasonCode = 'TECHNICAL_FAILURE_RETRY_EXHAUSTED';
          }
        }
        invocations.push({
          invocationId,
          comparisonId: comparison.comparisonId,
          seatId,
          displayOrder,
          packageId: displayOrder === 'AB' ? basePackageId : `${basePackageId}-x`,
          identityMap: { ...presentation.secretBinding.identityMap },
          status: finalStatus,
          model: { ...judgeModel },
          ...(judgeVerdict !== null ? { judgeVerdict } : {}),
          referenceVerdict: expectedVerdict,
          groundTruth: comparison.groundTruth,
          ...(reasonCode !== null ? { reasonCode } : {}),
        });
      }
    }
  }

  const budgetSnapshot = budget.snapshot();
  const calibration = deriveCalibrationDoc({
    mode: 'synthetic',
    transport: 'in-process-deterministic',
    set,
    setSha256,
    invocations,
    attempts,
    budgetSnapshot,
    finishedAt: new Date(now()).toISOString(),
  });
  return { calibration, attempts, budgetSnapshot };
}

// ---------------------------------------------------------------------------
// Real mode — owner-approved live sends through the research send gate.
// ---------------------------------------------------------------------------

function authorizationBlockers(authorization) {
  if (!isPlainObject(authorization)) return ['authorization: not a JSON object'];
  const missing = [];
  if (authorization.kind !== 'owner-decision' || authorization.scope !== 'calibration') {
    missing.push(`authorization: kind/scope must be owner-decision/calibration (got ${String(authorization.kind)}/${String(authorization.scope)})`);
  }
  if (authorization.approved !== true) missing.push('authorization: approved must be true');
  if (authorization.withdrawn === true) missing.push('authorization: withdrawn must not be true');
  if (!isNonEmptyString(authorization.decisionId)) missing.push('authorization: decisionId missing');
  if (!isNonEmptyString(authorization.purpose)) missing.push('authorization: purpose missing');
  for (const field of ['decidedAt', 'effectiveAt', 'expiresAt']) {
    if (!isNonEmptyString(authorization[field]) || Number.isNaN(Date.parse(authorization[field]))) {
      missing.push(`authorization: ${field} missing or not an ISO time`);
    }
  }
  if (!validModelBlock(authorization.judgeModel)) missing.push('authorization: judgeModel must carry provider/modelId/version');
  if (!(typeof authorization.endpoint === 'string' && authorization.endpoint.startsWith('https://'))) {
    missing.push('authorization: endpoint must be an https URL');
  }
  if (!(Number.isSafeInteger(authorization.maxCostMicros) && authorization.maxCostMicros >= 1)) {
    missing.push('authorization: maxCostMicros must be an integer >= 1');
  }
  if (!(typeof authorization.calibrationSetSha256 === 'string' && /^[a-f0-9]{64}$/.test(authorization.calibrationSetSha256))) {
    missing.push('authorization: calibrationSetSha256 must be 64 lowercase hex chars');
  }
  if (!isNonEmptyString(authorization.batchId)) missing.push('authorization: batchId missing');
  return missing;
}

async function runRealMode({ set, setSha256, outDir, authorizationDoc, budgetLedgerPath, revocationRegistryPath, now }) {
  const finishedAt = () => new Date(now()).toISOString();
  const blockers = [];
  // 1. authorization shape — the SAME shape check the send path uses. An
  // unreadable file is named as such (rc-6: the refusal carries its reason).
  if (isNonEmptyString(authorizationDoc.__unreadable)) {
    blockers.push(`authorization: unreadable or not valid JSON (${authorizationDoc.__unreadable}) [nextAction: provide the owner-decision file the D2 chain issued for scope 'calibration']`);
  }
  const shapeMissing = isPlainObject(authorizationDoc) && authorizationDoc.__unreadable === undefined
    ? authorizationBlockers(authorizationDoc)
    : [];
  if (shapeMissing.length > 0) {
    blockers.push(...shapeMissing);
  } else if (!isCalibrationAuthorizationShape(authorizationDoc)) {
    blockers.push('authorization: fails the send-path shape gate (isCalibrationAuthorizationShape)');
  }
  // 2. the calibration set must be exactly the authorized one.
  if (isPlainObject(authorizationDoc) && authorizationDoc.calibrationSetSha256 !== undefined
    && authorizationDoc.calibrationSetSha256 !== setSha256) {
    blockers.push(`calibration set digest mismatch: authorization froze ${authorizationDoc.calibrationSetSha256}, provided ${setSha256}`);
  }
  // 3. the judge model binding: a judge ticket cannot send a generator (the
  // seats must be served by exactly the authorized judge model).
  if (isCalibrationAuthorizationShape(authorizationDoc) && !modelsEqual(set.judgeModel, authorizationDoc.judgeModel)) {
    blockers.push(`judge model mismatch: authorization froze ${authorizationDoc.judgeModel.provider}/${authorizationDoc.judgeModel.modelId}@${authorizationDoc.judgeModel.version}, calibration set declares ${set.judgeModel.provider}/${set.judgeModel.modelId}@${set.judgeModel.version}`);
  }
  let budget = null;
  let budgetSnapshot = null;
  // 4. the shared budget ledger must already exist (it is provisioned by the
  // D2 approval chain — this CLI never silently creates a fresh cap).
  if (!blockers.length) {
    let existing = null;
    try {
      existing = readFileSync(budgetLedgerPath, 'utf8');
    } catch {
      blockers.push(`budget ledger ${budgetLedgerPath} is missing — attach to the provisioned D2 ledger, never create a new cap silently`);
    }
    if (existing !== null) {
      try {
        budget = createRequestBudget({ ledgerPath: budgetLedgerPath, owner: `core10-calibrate:${authorizationDoc.decisionId}` });
        budgetSnapshot = budget.snapshot();
      } catch (error) {
        blockers.push(`budget ledger ${budgetLedgerPath} is invalid: ${error.message}`);
      }
    }
  }
  // 5. emergency stop blocks the NEXT send — surface it before any attempt.
  if (budget !== null) {
    const stop = budget.checkEmergencyStop();
    if (stop.stopped) {
      blockers.push(`emergency stop active since ${stop.at} (${stop.reason}) — the next send is blocked`);
    }
  }
  // 6. revocation freshness is re-read at every send; validate once up front
  // so an unreadable/revoked state refuses the whole batch before run 1.
  if (!blockers.length) {
    try {
      assertRevocationsFresh(revocationRegistryPath, [authorizationDoc.decisionId]);
    } catch (error) {
      blockers.push(`revocation registry: ${error.message}`);
    }
  }
  // 7. provider credential: a send without it is a guaranteed failed call
  // that still charges real budget — refuse before run 1 instead.
  if (!blockers.length && !(typeof process.env[CREDENTIAL_ENV] === 'string' && process.env[CREDENTIAL_ENV].length > 0)) {
    blockers.push(`provider credential missing: set ${CREDENTIAL_ENV} in the environment for the authorized judge model`);
  }
  if (blockers.length > 0) {
    const calibration = notRunCalibrationDoc({ mode: 'real', set, setSha256, finishedAt: finishedAt() });
    return { blocked: true, missing: blockers, calibration, attempts: [], budgetSnapshot };
  }

  // Fresh window re-check at execution time (the shape gate parsed the
  // dates; the gate re-verifies per attempt from the trusted clock anyway).
  const { getPiAiFetchForApi } = await import('@principles/core/runtime');
  const binding = {
    batchId: authorizationDoc.batchId,
    role: 'calibration',
    purpose: authorizationDoc.purpose,
    model: {
      provider: authorizationDoc.judgeModel.provider,
      modelId: authorizationDoc.judgeModel.modelId,
      version: authorizationDoc.judgeModel.version,
    },
    endpoint: authorizationDoc.endpoint,
    window: { effectiveAt: authorizationDoc.effectiveAt, expiresAt: authorizationDoc.expiresAt },
    decisionRefs: [authorizationDoc.decisionId],
    costMicrosMax: authorizationDoc.maxCostMicros,
  };
  const gatedFetch = createResearchSendGateFetch({
    budget,
    binding,
    innerFetch: getPiAiFetchForApi(authorizationDoc.judgeModel.provider),
    revocationRegistryPath,
  });
  const credential = process.env[CREDENTIAL_ENV];
  const generatorModel = { provider: 'pd-lab', model: 'calibration-set', version: setSha256.slice(0, 12) };
  // jp-pd-lab@1 record vocabulary for the protocol record's judgeModel block
  // (the send-path binding.model stays in the authorization's modelId form).
  const protocolJudgeModel = {
    provider: binding.model.provider,
    model: binding.model.modelId,
    version: binding.model.version,
  };
  const invocations = [];
  const attempts = [];

  const performAttempt = async (invocationId, blindPackage, attemptNumber) => {
    // One gatedFetch call = one physical attempt = one claimAttempt +
    // one settle (the gate is the per-attempt boundary; see header).
    const claimsBefore = budget.snapshot().claims.length;
    let outcome;
    const requestBody = {
      model: binding.model.modelId,
      temperature: 0,
      messages: [
        { role: 'system', content: 'You are a blind pairwise judge. Follow the output contract exactly.' },
        {
          role: 'user',
          content: [
            blindPackage.comparisonQuestion,
            '',
            'JUDGE PACKAGE (blind):',
            JSON.stringify(blindPackage, null, 2),
            '',
            'OUTPUT CONTRACT (exactly these line-oriented fields, nothing else):',
            JUDGE_PROTOCOL.outputContract,
          ].join('\n'),
        },
      ],
    };
    try {
      const response = await gatedFetch(binding.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
        body: JSON.stringify(requestBody),
      });
      if (!response.ok) {
        outcome = { status: 'failed', httpStatus: response.status };
      } else {
        outcome = { status: 'sent', httpStatus: response.status, responseText: await response.text() };
      }
    } catch (error) {
      // The gate already settled 'unknown' and kept the reservation.
      outcome = { status: 'unknown', detail: `${(error && error.name) || 'Error'}: ${(error && error.message) || String(error)}` };
    }
    const claimsAfter = budget.snapshot().claims;
    const claim = claimsAfter[claimsAfter.length - 1];
    if (claimsAfter.length !== claimsBefore + 1 || claim === undefined || claim.attemptId === undefined) {
      throw new Error(`core10-calibrate: budget claim bookkeeping broken for ${invocationId} attempt ${attemptNumber} — one physical attempt must map to exactly one attempt claim`);
    }
    attempts.push({
      invocationId,
      attempt: attemptNumber,
      claimId: claim.claimId,
      attemptId: claim.attemptId,
      outcome: outcome.status,
      ...(Number.isInteger(outcome.httpStatus) ? { httpStatus: outcome.httpStatus } : {}),
    });
    return outcome;
  };

  for (const comparison of set.comparisons) {
    const material = comparison.outputCandidate !== undefined && comparison.outputReference !== undefined
      ? comparison
      : { ...defaultMaterial(comparison.comparisonId, comparison.groundTruth), context: comparison.context ?? defaultMaterial(comparison.comparisonId, comparison.groundTruth).context };
    for (const seatId of set.seats) {
      const basePackageId = `cal-${comparison.comparisonId}-${seatId}`;
      const base = buildJudgePackage({
        packageId: basePackageId,
        context: material.context,
        outputCandidate: material.outputCandidate,
        outputReference: material.outputReference,
        identityMap: { A: 'candidate', B: 'reference' },
        displayOrder: 'AB',
      });
      if (!base.ok) throw new Error(`core10-calibrate: blind package refused for ${comparison.comparisonId} (${base.code}: ${base.message})`);
      const swapped = swapJudgePackage(base.blindPackage, base.secretBinding, `${basePackageId}-x`);
      if (!swapped.ok) throw new Error(`core10-calibrate: position exchange refused for ${comparison.comparisonId} (${swapped.code}: ${swapped.message})`);
      for (const [displayOrder, presentation] of [['AB', base], ['BA', swapped]]) {
        const invocationId = `${comparison.comparisonId}#${seatId}#${displayOrder}`;
        const expectedVerdict = referenceDisplayVerdict(comparison.groundTruth, presentation.secretBinding.identityMap);
        let finalStatus = 'FAILED';
        let reasonCode = null;
        let judgeVerdict = null;
        for (let attemptNumber = 1; attemptNumber <= 2; attemptNumber += 1) {
          const outcome = await performAttempt(invocationId, presentation.blindPackage, attemptNumber);
          if (outcome.status === 'sent') {
            const content = extractJudgeContent(outcome.responseText);
            if (content === null) {
              finalStatus = 'FAILED';
              reasonCode = 'JUDGE_RESPONSE_UNREADABLE';
            } else {
              const parsed = parseJudgeResponse(content);
              if (!parsed.ok) {
                finalStatus = 'FAILED';
                reasonCode = parsed.code;
              } else {
                finalStatus = 'SUCCEEDED';
                judgeVerdict = parsed.displayVerdict;
                // jp-pd-lab@1 compliance gate on the LIVE judgment (same as
                // the synthetic walk): an invalid record poisons T6, so it
                // fails the run structurally instead of entering the report.
                const record = buildProtocolRecord({
                  judgmentId: `j-${comparison.comparisonId}-${seatId}-${displayOrder}`,
                  assignmentKey: `calibration:${comparison.comparisonId}`,
                  blindPackage: presentation.blindPackage,
                  secretBinding: presentation.secretBinding,
                  parsed,
                  attempt: attemptNumber,
                  judgeModel: protocolJudgeModel,
                  generatorModel,
                  modelRelationDisclosure: 'DIFFERENT_FAMILY',
                  judgeSlotId: seatId,
                  evidence: evidenceForVerdict(parsed.displayVerdict, `calibration:${comparison.comparisonId}:${displayOrder}`),
                });
                const validation = validateProtocolRecord(record);
                if (!validation.ok) {
                  throw new Error(`core10-calibrate: protocol record invalid for ${invocationId}: ${validation.problems.map((p) => `${p.code} ${p.message}`).join('; ')}`);
                }
              }
            }
            break;
          }
          if (outcome.status === 'unknown') {
            // Unknown outcome: reservation kept for reconciliation — a
            // resend without fresh evidence is forbidden (no retry).
            finalStatus = 'FAILED';
            reasonCode = 'ATTEMPT_OUTCOME_UNKNOWN';
            break;
          }
          // 'failed': exactly one retry through a NEW gated send (fresh
          // claim, fresh revocation read, fresh window check).
          if (attemptNumber === 2) {
            finalStatus = 'FAILED';
            reasonCode = Number.isInteger(outcome.httpStatus)
              ? `TECHNICAL_FAILURE_HTTP_${outcome.httpStatus}`
              : 'TECHNICAL_FAILURE_RETRY_EXHAUSTED';
          }
        }
        invocations.push({
          invocationId,
          comparisonId: comparison.comparisonId,
          seatId,
          displayOrder,
          packageId: displayOrder === 'AB' ? basePackageId : `${basePackageId}-x`,
          identityMap: { ...presentation.secretBinding.identityMap },
          status: finalStatus,
          model: { ...binding.model },
          ...(judgeVerdict !== null ? { judgeVerdict } : {}),
          referenceVerdict: expectedVerdict,
          groundTruth: comparison.groundTruth,
          ...(reasonCode !== null ? { reasonCode } : {}),
        });
      }
    }
  }

  budgetSnapshot = budget.snapshot();
  const calibration = deriveCalibrationDoc({
    mode: 'real',
    transport: 'research-send-gate',
    set,
    setSha256,
    invocations,
    attempts,
    budgetSnapshot,
    finishedAt: finishedAt(),
  });
  return { blocked: false, calibration, attempts, budgetSnapshot };
}

/**
 * Extract the judge's message content from a sent response. The authorized
 * endpoint is expected to answer an OpenAI-compatible chat completion
 * (choices[0].message.content); anything else is unreadable and the
 * invocation is disclosed as FAILED — never guessed (rc-1/rc-3).
 */
export function extractJudgeContent(responseText) {
  let payload;
  try {
    payload = JSON.parse(responseText);
  } catch {
    return null;
  }
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : undefined;
  const content = isPlainObject(choice?.message) ? choice.message.content : undefined;
  return typeof content === 'string' ? content : null;
}

// ---------------------------------------------------------------------------
// CLI entry.
// ---------------------------------------------------------------------------

export async function runCli(argv, { write = (s) => process.stdout.write(s), error = (s) => process.stderr.write(s), now = () => Date.now() } = {}) {
  const arg = (name) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const mode = arg('--mode');
  const calibrationSetPath = arg('--calibration-set');
  const outDir = arg('--out');
  const usage = (message) => {
    error(`core10-calibrate: ${message}\n`);
    error('usage:\n');
    error('  node core10-calibrate.mjs --mode synthetic --calibration-set <file> --out <dir>\n');
    error('  node core10-calibrate.mjs --mode real --calibration-set <file> --authorization <file> --budget-ledger <file> --revocation-registry <file> --out <dir>\n');
    return 2;
  };
  if (mode !== 'synthetic' && mode !== 'real') return usage(`--mode must be "synthetic" or "real" (got ${String(mode)})`);
  if (!isNonEmptyString(calibrationSetPath) || !isNonEmptyString(outDir)) return usage('--calibration-set and --out are required');
  if (mode === 'real') {
    for (const flag of ['--authorization', '--budget-ledger', '--revocation-registry']) {
      if (!isNonEmptyString(arg(flag))) return usage(`${flag} is required in real mode`);
    }
  }
  const loaded = loadCalibrationSet(calibrationSetPath);
  if (!loaded.ok) return usage(loaded.problems.join('; '));
  const { set, sha256: setSha256 } = loaded;
  try {
    mkdirSync(outDir, { recursive: false });
  } catch (error) {
    return usage(`--out ${outDir} cannot be created fresh (write-once): ${error.message}`);
  }

  let outcome;
  if (mode === 'synthetic') {
    outcome = await runSyntheticMode({ set, setSha256, outDir, now });
  } else {
    let authorizationDoc;
    try {
      authorizationDoc = JSON.parse(readFileSync(arg('--authorization'), 'utf8'));
    } catch (err) {
      authorizationDoc = { __unreadable: String(err.message) };
    }
    outcome = await runRealMode({
      set,
      setSha256,
      outDir,
      authorizationDoc,
      budgetLedgerPath: arg('--budget-ledger'),
      revocationRegistryPath: arg('--revocation-registry'),
      now,
    });
  }

  writeOutput(outDir, 'judge-calibration.json', `${JSON.stringify(outcome.calibration, null, 2)}\n`);
  writeOutput(outDir, 'attempts.jsonl', outcome.attempts.map((attempt) => JSON.stringify(attempt)).join('\n')
    + (outcome.attempts.length > 0 ? '\n' : ''));
  if (outcome.budgetSnapshot !== null) {
    writeOutput(outDir, 'budget-ledger-snapshot.json', `${JSON.stringify(outcome.budgetSnapshot, null, 2)}\n`);
  }
  const status = outcome.blocked === true ? 'BLOCKED' : 'COMPLETED';
  const summary = writeRunSummary(outDir, {
    status,
    mode,
    ...(outcome.blocked === true ? { missing: outcome.missing } : {}),
    calibration: outcome.calibration,
    budgetSnapshot: outcome.budgetSnapshot,
  });
  write(`${JSON.stringify({ ok: summary.ok, status: summary.status, ...(summary.missing === undefined ? {} : { missing: summary.missing }), outDir, calibrationStatus: outcome.calibration.status })}\n`);
  return 0;
}

// Auto-run only as the process entry (standard entry guard), never on import.
const isEntry = process.argv[1] !== undefined
  && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isEntry) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (err) => {
    process.stderr.write(`core10-calibrate: ${String(err && err.stack ? err.stack : err)}\n`);
    process.exitCode = 1;
  });
}
