// PD-Lab research send authorization — the per-request boundary that decides
// whether a model request may leave the machine (SPEC-PD-LAB-CORE-10 v0.3
// §6.1/§6.2). The budget ledger engine itself lives in
// @principles/core/runtime/request-budget (single implementation shared with
// the pd-cli child); this module owns the LAB-side authorization semantics:
//
//  - sendQualifiedRequest: the formal research send path. T6 qualification
//    first (EXPLORATORY_ONLY / CONFIRMATORY_READY), then fresh D2–D6 owner
//    decisions, then a budget reservation, then exactly one send.
//  - sendCalibrationRequest (v0.3 §6.1 "校准先于 T6"): judge calibration is a
//    PREREQUISITE of qualification, so it cannot be T6-gated. It has its own
//    pre-approved calibration authorization (scope 'calibration'), its own
//    judge-model binding and its own calibration-set digest; it NEVER touches
//    the study dataset, the formal generation path or the confirmatory
//    holdout, and it is settled into the same shared ledger so qualification
//    recomputation can see it.
//
// A judge ticket cannot send generation and a generator ticket cannot send
// calibration: the model binding of every send must equal the role-bound
// approved model of its own authorization.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { qualifyT6 } from './t6-qualification.mjs';

const REVOCATION_SCHEMA = 'pd-lab-decision-revocations.v1';

/**
 * Fresh-read the decision revocation registry and refuse when any referenced
 * decision id has been revoked. Mirrors the gate's reader semantics (same
 * schema closed set); every send re-reads the file — a cached "not revoked"
 * is never acceptable between issuance and send.
 */
export function assertRevocationsFresh(registryPath, decisionRefs) {
  let raw;
  try {
    raw = readFileSync(registryPath, 'utf8');
  } catch (error) {
    throw new Error(`research-send-authorization: revocation registry ${registryPath} is unreadable: ${error.message} [nextAction: stop — never send against an unverifiable revocation state]`);
  }
  let registry;
  try {
    registry = JSON.parse(raw);
  } catch {
    throw new Error(`research-send-authorization: revocation registry ${registryPath} is not valid JSON [nextAction: stop and quarantine]`);
  }
  if (registry.schemaVersion !== REVOCATION_SCHEMA || !Array.isArray(registry.entries)) {
    throw new Error(`research-send-authorization: revocation registry ${registryPath} must be ${REVOCATION_SCHEMA} with an entries array [nextAction: stop]`);
  }
  const revoked = new Map();
  for (const entry of registry.entries) {
    if (entry && typeof entry.decisionId === 'string' && typeof entry.revokedAt === 'string' && !Number.isNaN(Date.parse(entry.revokedAt))) {
      revoked.set(entry.decisionId, entry);
    } else {
      throw new Error('invalid revocation entry [nextAction: stop and verify the registry]');
    }
  }
  for (const ref of decisionRefs) {
    const hit = revoked.get(ref);
    if (hit) {
      throw new Error(`research-send-authorization: decision ${ref} was revoked at ${hit.revokedAt}${hit.reason ? ` (${hit.reason})` : ''} — zero sends; isolate the batch and notify the Owner [nextAction: stop]`);
    }
  }
}

// Exported (SPEC-PD-LAB-CORE-10 v0.3 WP4): the calibration executor CLI
// reuses this exact shape check so an authorization accepted here is the
// SAME authorization the live send path accepts — no second validator.
// sendCalibrationRequest behavior is unchanged.
export function isCalibrationAuthorizationShape(authorization) {
  return Boolean(
    authorization &&
    typeof authorization === 'object' &&
    authorization.kind === 'owner-decision' &&
    authorization.scope === 'calibration' &&
    authorization.approved === true &&
    authorization.withdrawn !== true &&
    typeof authorization.decisionId === 'string' && authorization.decisionId.trim() !== '' &&
    typeof authorization.purpose === 'string' && authorization.purpose.trim() !== '' &&
    !Number.isNaN(Date.parse(authorization.decidedAt)) &&
    !Number.isNaN(Date.parse(authorization.effectiveAt)) &&
    !Number.isNaN(Date.parse(authorization.expiresAt)) &&
    Date.parse(authorization.effectiveAt) < Date.parse(authorization.expiresAt) &&
    authorization.judgeModel &&
    typeof authorization.judgeModel.provider === 'string' && authorization.judgeModel.provider.trim() !== '' &&
    typeof authorization.judgeModel.modelId === 'string' && authorization.judgeModel.modelId.trim() !== '' &&
    typeof authorization.judgeModel.version === 'string' && authorization.judgeModel.version.trim() !== '' &&
    typeof authorization.endpoint === 'string' && authorization.endpoint.startsWith('https://') &&
    Number.isSafeInteger(authorization.maxCostMicros) && authorization.maxCostMicros >= 1 &&
    typeof authorization.calibrationSetSha256 === 'string' && /^[a-f0-9]{64}$/.test(authorization.calibrationSetSha256) &&
    typeof authorization.batchId === 'string' && authorization.batchId.trim() !== '',
  );
}

/**
 * One calibration judge call — the pre-qualification path (v0.3 §6.1).
 *
 * @param {object} input
 * @param {object} input.authorization - the approved calibration owner
 *   decision (scope 'calibration'); it binds the judge model version, the
 *   endpoint, the cost ceiling, the calibration-set digest and the batch id.
 * @param {object} input.binding - this call's binding: {batchId, purpose,
 *   calibrationSetSha256} — purpose must be judge-calibration shaped and the
 *   calibration-set digest must equal the authorized one.
 * @param {object} input.model - the model actually about to be called; must
 *   equal authorization.judgeModel field by field (a judge ticket cannot send
 *   a generator model and vice versa).
 * @param {object} input.budget - shared ledger client (createRequestBudget).
 * @param {string[]} [input.decisionRefs] - extra decision ids whose
 *   revocation status must stay fresh (defaults to the calibration id).
 * @param {string} [input.revocationRegistryPath] - registry to re-read
 *   before sending; REQUIRED for real sends, omitted only by the offline
 *   synthetic walk (which never reaches a network).
 * @param {Function} input.sendOnce - performs EXACTLY ONE physical send and
 *   returns {status:'sent'|'failed'|'unknown', httpStatus?}. Retries must
 *   come back through this function with a new claim.
 * @param {string} [input.parentStepId] - logical CLI step this attempt
 *   belongs to (recorded, never charged).
 */
export function sendCalibrationRequest({ authorization, binding, model, budget, decisionRefs, revocationRegistryPath, sendOnce, parentStepId }) {
  const reject = reasonCode => ({ ok: false, reasonCode, nextAction: 'stop — calibration sends only proceed under a fresh, scope-correct calibration authorization' });
  if (!isCalibrationAuthorizationShape(authorization)) return reject('CALIBRATION_AUTHORIZATION_INVALID');
  const instant = Date.now();
  if (!(Date.parse(authorization.effectiveAt) <= instant && instant < Date.parse(authorization.expiresAt))) {
    return reject('CALIBRATION_WINDOW_EXPIRED');
  }
  if (!binding || binding.batchId !== authorization.batchId ||
      typeof binding.purpose !== 'string' || !/^judge-calibration/.test(binding.purpose) ||
      binding.calibrationSetSha256 !== authorization.calibrationSetSha256) {
    return reject('CALIBRATION_BINDING_MISMATCH');
  }
  const judgeModel = authorization.judgeModel;
  if (!model || ['provider', 'modelId', 'version'].some(k => model[k] !== judgeModel[k])) {
    return reject('CALIBRATION_MODEL_MISMATCH');
  }
  const stop = budget.checkEmergencyStop();
  if (stop.stopped) {
    return { ok: false, reasonCode: 'EMERGENCY_STOP_ACTIVE', nextAction: `emergency stop active since ${stop.at} (${stop.reason}) — the next send is blocked` };
  }
  if (revocationRegistryPath !== undefined) {
    assertRevocationsFresh(revocationRegistryPath, decisionRefs ?? [authorization.decisionId]);
  }
  const reservation = budget.claimAttempt({
    role: 'calibration',
    purpose: binding.purpose,
    model: { provider: judgeModel.provider, modelId: judgeModel.modelId, version: judgeModel.version },
    endpoint: authorization.endpoint,
    costMicros: authorization.maxCostMicros,
    ...(parentStepId === undefined ? {} : { parentStepId }),
  });
  if (!reservation.ok) return reservation;
  let outcome;
  try {
    outcome = sendOnce(reservation.claim);
  } catch (error) {
    // A send that ended without a response is outcome-unknown: settle unknown
    // (reservation KEPT — no auto-refund, no blind resend) and surface the
    // failure loudly to the caller.
    budget.settleAttempt({ claimId: reservation.claim.claimId, status: 'unknown', detailDigest: createHash('sha256').update(`${(error && error.name) || 'Error'}: ${(error && error.message) || String(error)}`).digest('hex') });
    throw error;
  }
  const status = outcome && ['sent', 'failed', 'unknown'].includes(outcome.status) ? outcome.status : 'unknown';
  const settled = budget.settleAttempt({
    claimId: reservation.claim.claimId,
    status,
    ...(outcome && Number.isInteger(outcome.httpStatus) ? { httpStatus: outcome.httpStatus } : {}),
  });
  return { ok: true, claim: reservation.claim, outcome: { status }, settle: settled };
}

// A per-request boundary, not a wrapper around an entire CLI chain. The
// trusted executor supplies fresh, independently authenticated decisions and
// the provider's single-send function (automatic retries must be disabled).
// Every retry needs its own fresh authorization and durable reservation.
export function sendQualifiedRequest({input, evidence, binding, decisions, now, budget, model, verifyAuthority, sendOnce}) {
  const reject = reasonCode => ({ok:false,reasonCode,nextAction:'stop and reconcile the frozen study authorization'});
  const qualification = qualifyT6(input,evidence);
  const permitted = qualification.ok && (binding.mode === 'exploratory'
    ? qualification.status === 'EXPLORATORY_ONLY' && qualification.t6Permissions.exploratoryT6Allowed
    : binding.mode === 'confirmatory' && qualification.status === 'CONFIRMATORY_READY' && qualification.t6Permissions.confirmatoryT6Allowed);
  if (!permitted) return reject('T6_NOT_PERMITTED');
  const instant = Date.parse(now);
  if (!Number.isFinite(instant) || ![binding.experimentId,binding.purpose,binding.operator,binding.storage,
    binding.snapshotPath,binding.intentPath,binding.intentVersion].every(v => typeof v === 'string' && v.trim()) ||
    ![binding.snapshotSha256,binding.datasetSha256].every(v => /^[a-f0-9]{64}$/.test(v))) return reject('BINDING_INVALID');
  for (const scope of ['d2','d3','d4','d5','d6']) {
    const doc = decisions[scope];
    if (doc?.scope !== scope || doc.kind !== 'owner-decision' || doc.approved !== true ||
        doc.withdrawn !== false || !(Date.parse(doc.decidedAt) <= instant && instant < Date.parse(doc.expiresAt)) ||
        ['experimentId','purpose','datasetSha256'].some(k => doc[k] !== binding[k]) ||
        (scope !== 'd3' && scope !== 'd4' && JSON.stringify(doc) !== JSON.stringify(evidence.approvals[scope].document)) ||
        typeof verifyAuthority !== 'function' || verifyAuthority(doc) !== true) return reject(scope.toUpperCase()+'_DECISION_INVALID');
  }
  const {d2,d3,d4,d6} = decisions;
  if (d6.parameters.datasetSha256 !== binding.datasetSha256 || d6.snapshotSha256 !== binding.snapshotSha256 ||
      ['operator','storage','snapshotPath','snapshotSha256'].some(k => d3[k] !== binding[k]) ||
      !(Date.parse(d3.windowStart)<=instant && instant<Date.parse(d3.windowEnd))) return reject('D3_SNAPSHOT_MISMATCH');
  if (d4.intentPath !== binding.intentPath || d4.intentVersion !== binding.intentVersion ||
      !(Date.parse(d4.visibleAt)<=Date.parse(binding.cutoff) && Date.parse(binding.cutoff)<=instant)) return reject('D4_SCOPE_MISMATCH');
  if (!Buffer.isBuffer(binding.intentBytes) || createHash('sha256').update(binding.intentBytes).digest('hex') !== d4.intentSha256) {
    return reject('D4_CONTENT_MISMATCH');
  }
  const ledger = budget.snapshot();
  if (['provider','modelId','version'].some(k => model[k] !== d2.parameters.model[k]) ||
      d2.parameters.callBudget !== ledger.requestCap || d2.costCapMicros !== ledger.costCapMicros ||
      !Number.isSafeInteger(ledger.costCapMicros) || !/^[A-Z]{3}$/.test(d2.currency) ||
      binding.currency !== d2.currency || d2.ledgerPath !== budget.ledgerPath) return reject('D2_BUDGET_OR_MODEL_MISMATCH');
  const stop = budget.checkEmergencyStop();
  if (stop.stopped) {
    return { ok:false, reasonCode:'EMERGENCY_STOP_ACTIVE', nextAction:`emergency stop active since ${stop.at} (${stop.reason}) — the next send is blocked` };
  }
  const reservation = budget.claim({purpose:binding.purpose,costMicros:d2.maxRequestMicros});
  if (!reservation.ok) return reservation;
  return sendOnce(reservation.claim);
}
