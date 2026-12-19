// PD-Lab CORE-10 funnel — the data funnel and admission account
// (SPEC-PD-LAB-CORE-10 v0.3 §4.4, WP1 offline engineering).
//
// Real events travel a nine-level funnel before they may enter an experiment:
//
//   rawSignals → recoverableTrajectories → uniqueEvents → expectationJudgable
//   → isolatable → threeLaneReady → independentSourceGroups → exploratoryEligible
//   → registeredFirstBatch
//
// Every level carries {count, lostTo: {reasonCode: count}} and CLOSES: each
// level's count plus its lostTo sum equals the previous level's count. The
// arithmetic is only ever done INSIDE one unit (one ledger candidate one row):
// signals and events are different units elsewhere and are never subtracted
// from each other — this module's unit is the controlled eventLedger row.
//
// The eventLedger is a CONTROLLED input of opaque candidates: keys are opaque,
// no raw text ever travels in it. Each entry declares its own account facts
// (lane, purpose, time anchors, expectation basis, authorization ref,
// integrity, per-lane readiness) plus the reason codes that blocked it. The
// funnel does four mechanical things with it:
//   1. closed-set validation of every field and reason code (fail loud);
//   2. self-consistency: declared reasons must agree with the declared field
//      evidence and firstRejectionReason must be the earliest reason (rc-6);
//   3. mapping reconciliation: the ledger's event→group mapping must match
//      the probe's source-groups artifact in BOTH directions — any mismatch
//      is FUNNEL_MAPPING_CONFLICT and no report is produced;
//   4. level assignment, closure, lane/natural accounting, and group
//      eligibility derived from the probe artifacts.
//
// Study-account rules enforced here:
//   - CHALLENGE-lane candidates marked DERIVED/SYNTHETIC never count into the
//     natural sample n (derived evidence cannot inflate a natural n);
//   - a lane with zero natural candidates is listed in missingNaturalLanes
//     and NEVER auto-disqualifies FORM (or any other lane) — it is reported;
//   - a group is exploratoryEligible only when EVERY case the probe mapped
//     into it is COMPLETE_FOR_ANALYSIS and all of the group's candidates are
//     READY on all three lanes;
//   - group independence must be VERIFIED per group (the lineage audit's
//     verdict, passed as the optional sourceGroups.independent extension) —
//     unverified independence fails closed and is counted as loss, never
//     assumed;
//   - a missing or unparseable time anchor is an account state (the candidate
//     cannot be isolated → lost at isolatable), not a validation error; a
//     WRONG-TYPED field elsewhere still fails validation loudly.
//
// Pure module: no env, no clock. The only fs use is writeFeasibilityReport,
// which OWNS the feasibility report write exactly the way
// time-point-workspace.mjs owns the isolated-view writes (every other PD-Lab
// scoring module stays pure; the CLI calls this one writer).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const FUNNEL_VERSION = 'pd-lab-core10-funnel.v1';

export const ADMISSION_REPORT_SCHEMA = 'pd-lab-admission-report.v1';
export const SOURCE_GROUPS_SCHEMA = 'pd-lab-source-groups.v1';
export const TABLE_POLICY_VERSION = 'pd-lab-core10-table-policy.v1';

// The three probe paths and their readiness states (closed values from
// admission-probe.mjs; copied as literal values so importing this module
// never pulls the probe CLI's fs/SQLite surface into a pure consumer).
export const PROBE_PATHS = Object.freeze(['PIPELINE_REPLAY', 'EXPECTATION_LABELING', 'BEHAVIOR_BRANCH']);
const LANE_STATES = Object.freeze(['READY', 'BLOCKED', 'NOT_EVALUATED']);

export const LANES = Object.freeze(['FORM', 'TRANSFER', 'BOUNDARY', 'CHALLENGE', 'FOLLOWUP']);
const DERIVATIONS = Object.freeze(['NATURAL', 'DERIVED', 'SYNTHETIC']);

// Expectation bases (CONTRACT §2.3, same closed set as admission-probe).
export const EXPECTATION_BASES = Object.freeze(['EXPLICIT_AT_TIME', 'LATER_CLARIFICATION', 'RESEARCH_INFERENCE']);
const AUTHORIZATION_STATUSES = Object.freeze(['granted', 'withdrawn', 'expired']);
const AUTHORIZATION_SCOPES = Object.freeze(['full_fidelity', 'structure_only']);
const COMPLETENESS_VALUES = Object.freeze(['INCOMPLETE', 'COMPLETE_FOR_ANALYSIS']);

// Integrity states of the candidate's source evidence — the ledger account of
// the probe's DIGEST_MISMATCH semantics, closed set, no silent default.
const INTEGRITY_VALUES = Object.freeze(['INTEGRITY_OK', 'DIGEST_MISMATCH', 'UNVERIFIED']);

// The closed reason-code set. Probe-derived codes keep the probe's spelling;
// funnel-specific codes describe the stages the probe does not see.
export const REASON_CODES = Object.freeze([
  'TRAJECTORY_UNRECOVERABLE',
  'DUPLICATE_EVENT',
  'EXPECTATION_BASIS_MISSING',
  'RESEARCH_INFERENCE_NOT_HISTORICAL',
  'EXPECTATION_UNRESOLVED',
  'EXPECTATION_VISIBILITY_UNPROVEN',
  'TIME_POINT_ISOLATION_IMPOSSIBLE',
  'DIGEST_MISMATCH',
  'INTEGRITY_UNVERIFIED',
  'FUTURE_INFORMATION',
  'AUTHORIZATION_UNVERIFIED',
  'AUTHORIZATION_PURPOSE_MISMATCH',
  'THREE_LANE_BLOCKED',
  'THREE_LANE_NOT_EVALUATED',
  'SOURCE_GROUP_NOT_INDEPENDENT',
  'SOURCE_GROUP_INDEPENDENCE_UNVERIFIED',
  'GROUP_INCOMPLETE_FOR_ANALYSIS',
  'GROUP_LANES_NOT_READY',
  'NOT_REGISTERED_FIRST_BATCH',
]);

// Which funnel level each reason code blocks at (the terminal-stage map).
const REASON_STAGE = Object.freeze({
  TRAJECTORY_UNRECOVERABLE: 2,
  DUPLICATE_EVENT: 3,
  EXPECTATION_BASIS_MISSING: 4,
  RESEARCH_INFERENCE_NOT_HISTORICAL: 4,
  EXPECTATION_UNRESOLVED: 4,
  EXPECTATION_VISIBILITY_UNPROVEN: 4,
  TIME_POINT_ISOLATION_IMPOSSIBLE: 5,
  DIGEST_MISMATCH: 5,
  INTEGRITY_UNVERIFIED: 5,
  FUTURE_INFORMATION: 5,
  AUTHORIZATION_UNVERIFIED: 6,
  AUTHORIZATION_PURPOSE_MISMATCH: 6,
  THREE_LANE_BLOCKED: 6,
  THREE_LANE_NOT_EVALUATED: 6,
  SOURCE_GROUP_NOT_INDEPENDENT: 7,
  SOURCE_GROUP_INDEPENDENCE_UNVERIFIED: 7,
  GROUP_INCOMPLETE_FOR_ANALYSIS: 8,
  GROUP_LANES_NOT_READY: 8,
  NOT_REGISTERED_FIRST_BATCH: 9,
});

export const FUNNEL_LEVELS = Object.freeze([
  'rawSignals',
  'recoverableTrajectories',
  'uniqueEvents',
  'expectationJudgable',
  'isolatable',
  'threeLaneReady',
  'independentSourceGroups',
  'exploratoryEligible',
  'registeredFirstBatch',
]);

const UNIT = 'event-candidate';
const TIME_ANCHORS = Object.freeze(['t0', 't1', 't2', 't3', 't4']);

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const hasOwn = (obj, key) => Object.hasOwn(obj, key);
const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

// Same parsing semantics as time-point-workspace.mjs's toEpochMs, re-implemented
// HERE ON PURPOSE: importing that module would drag fs + better-sqlite3 into
// every pure consumer of this module (the deliberate-duplication precedent of
// canonicalJson in admission-probe.mjs, whose equality a test pins).
export function parseInstant(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value < 1e12 ? value * 1000 : value; // seconds vs milliseconds
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return parseInstant(Number(text));
  const spaceForm = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(text);
  const iso = spaceForm ? `${spaceForm[1]}T${spaceForm[2]}${spaceForm[3] ?? ''}Z` : text;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function failStructured(code, message, details) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  error.details = details;
  return error;
}

// ---------------------------------------------------------------------------
// Input validation (rc-1..rc-4: unknown until validated; missing/malformed
// required fields fail loudly; arrays validated element by element).
// ---------------------------------------------------------------------------
function validateAdmissionReport(report) {
  if (!isPlainObject(report) || report.schema !== ADMISSION_REPORT_SCHEMA) {
    throw new TypeError(`computeFunnel: admissionReport.schema must be ${ADMISSION_REPORT_SCHEMA}`);
  }
  if (!Array.isArray(report.perSample)) {
    throw new TypeError('computeFunnel: admissionReport.perSample must be an array');
  }
  for (const entry of report.perSample) {
    if (!isPlainObject(entry) || !nonEmptyString(entry.caseId)) {
      throw new TypeError('computeFunnel: every admissionReport.perSample entry needs a non-empty caseId');
    }
    if (!COMPLETENESS_VALUES.includes(entry.completeness)) {
      throw new TypeError(`computeFunnel: perSample ${entry.caseId} completeness must be one of ${COMPLETENESS_VALUES.join(', ')}`);
    }
  }
}

function validateExpectations(expectations) {
  if (!isPlainObject(expectations)) {
    throw new TypeError('computeFunnel: expectations must be an object keyed by caseId');
  }
  for (const [key, record] of Object.entries(expectations)) {
    if (!isPlainObject(record)) throw new TypeError(`computeFunnel: expectations.${key} must be an object`);
    if (!EXPECTATION_BASES.includes(record.basis)) {
      throw new TypeError(`computeFunnel: expectations.${key}.basis must be one of ${EXPECTATION_BASES.join(', ')}`);
    }
    if (record.visibleAt !== undefined && (typeof record.visibleAt !== 'string' || Number.isNaN(Date.parse(record.visibleAt)))) {
      throw new TypeError(`computeFunnel: expectations.${key}.visibleAt must be an ISO timestamp string when present`);
    }
  }
}

function validateAuthorizations(authorizations) {
  if (!isPlainObject(authorizations)) {
    throw new TypeError('computeFunnel: authorizations must be an object keyed by caseId');
  }
  for (const [key, record] of Object.entries(authorizations)) {
    if (!isPlainObject(record)) throw new TypeError(`computeFunnel: authorizations.${key} must be an object`);
    if (!AUTHORIZATION_STATUSES.includes(record.status)) {
      throw new TypeError(`computeFunnel: authorizations.${key}.status must be one of ${AUTHORIZATION_STATUSES.join(', ')}`);
    }
    if (!AUTHORIZATION_SCOPES.includes(record.scope)) {
      throw new TypeError(`computeFunnel: authorizations.${key}.scope must be one of ${AUTHORIZATION_SCOPES.join(', ')}`);
    }
  }
}

function validateSourceGroups(sourceGroups) {
  if (!isPlainObject(sourceGroups) || sourceGroups.schema !== SOURCE_GROUPS_SCHEMA) {
    throw new TypeError(`computeFunnel: sourceGroups.schema must be ${SOURCE_GROUPS_SCHEMA}`);
  }
  if (!isPlainObject(sourceGroups.groups)) {
    throw new TypeError('computeFunnel: sourceGroups.groups must be a caseId -> sourceGroupId object');
  }
  for (const [caseId, groupId] of Object.entries(sourceGroups.groups)) {
    if (!nonEmptyString(groupId)) throw new TypeError(`computeFunnel: sourceGroups.groups[${JSON.stringify(caseId)}] must map to a non-empty sourceGroupId`);
  }
  // OPTIONAL lineage-audit extension: per-group independence verdicts. A group
  // without a true verdict is NOT assumed independent (fail-closed).
  if (sourceGroups.independent !== undefined && !isPlainObject(sourceGroups.independent)) {
    throw new TypeError('computeFunnel: sourceGroups.independent must be a groupId -> boolean object when present');
  }
}

function validateTablePolicy(tablePolicy) {
  if (tablePolicy === null || tablePolicy === undefined) return;
  if (!isPlainObject(tablePolicy) || tablePolicy.version !== TABLE_POLICY_VERSION || !Array.isArray(tablePolicy.rows)) {
    throw new TypeError(`computeFunnel: tablePolicy must be null or a ${TABLE_POLICY_VERSION} object`);
  }
}

function validateLedgerEntry(entry, index) {
  const where = `eventLedger[${index}]`;
  if (!isPlainObject(entry)) throw new TypeError(`computeFunnel: ${where} must be an object`);
  if (!nonEmptyString(entry.opaqueEventKey)) throw new TypeError(`computeFunnel: ${where}.opaqueEventKey must be a non-empty string (opaque keys only, no raw text)`);
  if (!nonEmptyString(entry.sourceGroupId)) throw new TypeError(`computeFunnel: ${where}.sourceGroupId must be a non-empty string`);
  if (!LANES.includes(entry.lane)) throw new TypeError(`computeFunnel: ${where}.lane must be one of ${LANES.join(', ')}`);
  if (!nonEmptyString(entry.purpose)) throw new TypeError(`computeFunnel: ${where}.purpose must be a non-empty string`);
  if (!isPlainObject(entry.timeEvidence)) throw new TypeError(`computeFunnel: ${where}.timeEvidence must be an object {t0..t4}`);
  // An anchor that is absent or unparseable is an ACCOUNT state (the candidate
  // cannot be placed in time → lost at isolatable), not a validation error.
  // A wrong-typed anchor value is a malformed account and fails loudly.
  for (const anchor of TIME_ANCHORS) {
    if (!hasOwn(entry.timeEvidence, anchor)) continue;
    const type = typeof entry.timeEvidence[anchor];
    if (type !== 'string' && type !== 'number') {
      throw new TypeError(`computeFunnel: ${where}.timeEvidence.${anchor} must be a string or number instant when present`);
    }
  }
  if (entry.expectationBasis !== null && entry.expectationBasis !== '' && entry.expectationBasis !== undefined && !EXPECTATION_BASES.includes(entry.expectationBasis)) {
    throw new TypeError(`computeFunnel: ${where}.expectationBasis must be one of ${EXPECTATION_BASES.join(', ')} (or null when no basis was recorded)`);
  }
  if (entry.authorizationRef !== undefined && entry.authorizationRef !== null && !nonEmptyString(entry.authorizationRef)) {
    throw new TypeError(`computeFunnel: ${where}.authorizationRef must be a non-empty string when present`);
  }
  if (!INTEGRITY_VALUES.includes(entry.integrity)) {
    throw new TypeError(`computeFunnel: ${where}.integrity must be one of ${INTEGRITY_VALUES.join(', ')}`);
  }
  if (!isPlainObject(entry.threeLanes)) throw new TypeError(`computeFunnel: ${where}.threeLanes must be an object keyed by the three probe paths`);
  for (const pathName of PROBE_PATHS) {
    if (!LANE_STATES.includes(entry.threeLanes[pathName])) {
      throw new TypeError(`computeFunnel: ${where}.threeLanes.${pathName} must be one of ${LANE_STATES.join(', ')}`);
    }
  }
  if (!Array.isArray(entry.allReasons)) throw new TypeError(`computeFunnel: ${where}.allReasons must be an array of reason codes`);
  for (const reason of entry.allReasons) {
    if (!REASON_CODES.includes(reason)) {
      throw new TypeError(`computeFunnel: ${where}.allReasons contains ${JSON.stringify(reason)} — not in the closed reason-code set`);
    }
  }
  if (entry.firstRejectionReason !== null && entry.firstRejectionReason !== undefined && !REASON_CODES.includes(entry.firstRejectionReason)) {
    throw new TypeError(`computeFunnel: ${where}.firstRejectionReason ${JSON.stringify(entry.firstRejectionReason)} is not in the closed reason-code set`);
  }
  if (entry.derivation !== undefined && !DERIVATIONS.includes(entry.derivation)) {
    throw new TypeError(`computeFunnel: ${where}.derivation must be one of ${DERIVATIONS.join(', ')} when present`);
  }
  if (entry.registeredFirstBatch !== undefined && typeof entry.registeredFirstBatch !== 'boolean') {
    throw new TypeError(`computeFunnel: ${where}.registeredFirstBatch must be a boolean when present`);
  }
}

// ---------------------------------------------------------------------------
// Self-consistency: the controlled account must agree with itself (rc-6).
// ---------------------------------------------------------------------------
function checkAccountConsistency(entry) {
  const problems = [];
  const reasons = new Set(entry.allReasons);
  const lanesAllReady = PROBE_PATHS.every((p) => entry.threeLanes[p] === 'READY');
  if (lanesAllReady && (reasons.has('THREE_LANE_BLOCKED') || reasons.has('THREE_LANE_NOT_EVALUATED'))) {
    problems.push('declares all three lanes READY while carrying a lane-blocking reason');
  }
  if (entry.integrity === 'INTEGRITY_OK' && (reasons.has('DIGEST_MISMATCH') || reasons.has('INTEGRITY_UNVERIFIED'))) {
    problems.push('declares integrity INTEGRITY_OK while carrying an integrity-blocking reason');
  }
  if (reasons.has('TIME_POINT_ISOLATION_IMPOSSIBLE') && TIME_ANCHORS.every((a) => hasOwn(entry.timeEvidence, a) && parseInstant(entry.timeEvidence[a]) !== null)) {
    problems.push('declares isolation impossible while carrying five parseable time anchors');
  }
  if ((entry.expectationBasis === 'EXPLICIT_AT_TIME' || entry.expectationBasis === 'LATER_CLARIFICATION') && reasons.has('EXPECTATION_BASIS_MISSING')) {
    problems.push(`declares basis ${entry.expectationBasis} while carrying EXPECTATION_BASIS_MISSING`);
  }
  if (entry.firstRejectionReason !== null && entry.firstRejectionReason !== undefined) {
    if (!reasons.has(entry.firstRejectionReason)) {
      problems.push('firstRejectionReason is not present in allReasons');
    } else if (entry.allReasons.length > 0) {
      const earliest = Math.min(...entry.allReasons.map((reason) => REASON_STAGE[reason]));
      if (REASON_STAGE[entry.firstRejectionReason] !== earliest) {
        problems.push('firstRejectionReason is not the earliest-stage reason in allReasons');
      }
    }
  } else if (entry.allReasons.length > 0) {
    problems.push('carries allReasons but no firstRejectionReason');
  }
  if (problems.length > 0) {
    throw failStructured('FUNNEL_ACCOUNT_CONFLICT', `eventLedger entry ${entry.opaqueEventKey} contradicts itself — ${problems.join('; ')}`, {
      opaqueEventKey: entry.opaqueEventKey,
      problems,
    });
  }
}

// ---------------------------------------------------------------------------
// Mapping reconciliation: the ledger's event→group mapping and the probe's
// source-groups artifact must describe the SAME grouping (both directions).
// ---------------------------------------------------------------------------
function reconcileMapping(eventLedger, sourceGroups) {
  const sourceGroupIds = new Set(Object.values(sourceGroups.groups));
  const ledgerGroups = new Set(eventLedger.map((entry) => entry.sourceGroupId));
  const ledgerGroupsNotInSourceGroups = [...ledgerGroups].filter((groupId) => !sourceGroupIds.has(groupId)).sort();
  const caseIdsByGroup = new Map();
  for (const [caseId, groupId] of Object.entries(sourceGroups.groups)) {
    if (!caseIdsByGroup.has(groupId)) caseIdsByGroup.set(groupId, []);
    caseIdsByGroup.get(groupId).push(caseId);
  }
  const sourceGroupsWithoutLedgerEntries = [...caseIdsByGroup.keys()].filter((groupId) => !ledgerGroups.has(groupId)).sort();
  if (ledgerGroupsNotInSourceGroups.length > 0 || sourceGroupsWithoutLedgerEntries.length > 0) {
    throw failStructured(
      'FUNNEL_MAPPING_CONFLICT',
      'the eventLedger event->group mapping and the probe source-groups artifact disagree — no feasibility report is produced until they match',
      { ledgerGroupsNotInSourceGroups, sourceGroupsWithoutLedgerEntries },
    );
  }
  return { caseIdsByGroup };
}

// ---------------------------------------------------------------------------
// computeFunnel
// ---------------------------------------------------------------------------
/**
 * @param {object} params
 * @param {object} params.admissionReport — lab:probe admission-report.json object
 * @param {object} params.expectations — probe expectations input (caseId -> record)
 * @param {object} params.authorizations — probe authorizations input (caseId -> record)
 * @param {object} params.sourceGroups — probe source-groups.json object (+ optional
 *        lineage-audit extension: independent: {groupId: boolean})
 * @param {object|null} [params.tablePolicy] — core10-table-policy output
 * @param {Array<object>} params.eventLedger — the controlled candidate account
 */
export function computeFunnel({ admissionReport, expectations, authorizations, sourceGroups, tablePolicy = null, eventLedger }) {
  validateAdmissionReport(admissionReport);
  validateExpectations(expectations);
  validateAuthorizations(authorizations);
  validateSourceGroups(sourceGroups);
  validateTablePolicy(tablePolicy);
  if (!Array.isArray(eventLedger) || eventLedger.length === 0) {
    throw new TypeError('computeFunnel: eventLedger must be a non-empty array of candidate entries');
  }
  eventLedger.forEach(validateLedgerEntry);
  eventLedger.forEach(checkAccountConsistency);
  const { caseIdsByGroup } = reconcileMapping(eventLedger, sourceGroups);

  const completenessByCase = new Map(admissionReport.perSample.map((entry) => [entry.caseId, entry.completeness]));
  const studyPurpose = admissionReport.inputs?.studyPurpose;
  const independent = sourceGroups.independent ?? {};

  // Pass 1 — mechanical gates up to level 7, per candidate (first gate wins).
  // Duplicate keys are lost at uniqueEvents on their SECOND occurrence only:
  // the terminal stage is keyed by the ledger INDEX, never by the opaque key
  // (a key is not unique — that is exactly what the duplicate gate is for).
  const terminal = new Array(eventLedger.length);
  const seenKeys = new Set();
  eventLedger.forEach((entry, index) => {
    let stage = 10;
    let reason = null;
    const record = (candidateStage, candidateReason) => {
      if (candidateStage < stage) { stage = candidateStage; reason = candidateReason; }
    };
    const reasons = new Set(entry.allReasons);

    if (reasons.has('TRAJECTORY_UNRECOVERABLE')) record(2, 'TRAJECTORY_UNRECOVERABLE');
    if (seenKeys.has(entry.opaqueEventKey) || reasons.has('DUPLICATE_EVENT')) record(3, 'DUPLICATE_EVENT');
    seenKeys.add(entry.opaqueEventKey);

    if (entry.expectationBasis === null || entry.expectationBasis === '' || entry.expectationBasis === undefined) record(4, 'EXPECTATION_BASIS_MISSING');
    if (entry.expectationBasis === 'RESEARCH_INFERENCE') record(4, 'RESEARCH_INFERENCE_NOT_HISTORICAL');
    if (reasons.has('EXPECTATION_UNRESOLVED')) record(4, 'EXPECTATION_UNRESOLVED');
    if (reasons.has('EXPECTATION_VISIBILITY_UNPROVEN')) record(4, 'EXPECTATION_VISIBILITY_UNPROVEN');

    if (!TIME_ANCHORS.every((a) => hasOwn(entry.timeEvidence, a) && parseInstant(entry.timeEvidence[a]) !== null)) record(5, 'TIME_POINT_ISOLATION_IMPOSSIBLE');
    if (entry.integrity === 'DIGEST_MISMATCH') record(5, 'DIGEST_MISMATCH');
    if (entry.integrity === 'UNVERIFIED') record(5, 'INTEGRITY_UNVERIFIED');
    if (reasons.has('FUTURE_INFORMATION')) record(5, 'FUTURE_INFORMATION');

    if (PROBE_PATHS.some((p) => entry.threeLanes[p] === 'BLOCKED')) record(6, 'THREE_LANE_BLOCKED');
    else if (PROBE_PATHS.some((p) => entry.threeLanes[p] === 'NOT_EVALUATED')) record(6, 'THREE_LANE_NOT_EVALUATED');
    if (reasons.has('THREE_LANE_BLOCKED')) record(6, 'THREE_LANE_BLOCKED');
    if (reasons.has('THREE_LANE_NOT_EVALUATED')) record(6, 'THREE_LANE_NOT_EVALUATED');
    if (!nonEmptyString(entry.authorizationRef ?? '')) record(6, 'AUTHORIZATION_UNVERIFIED');
    if (nonEmptyString(studyPurpose) && entry.purpose !== studyPurpose) record(6, 'AUTHORIZATION_PURPOSE_MISMATCH');
    if (reasons.has('AUTHORIZATION_UNVERIFIED')) record(6, 'AUTHORIZATION_UNVERIFIED');
    if (reasons.has('AUTHORIZATION_PURPOSE_MISMATCH')) record(6, 'AUTHORIZATION_PURPOSE_MISMATCH');

    const verdict = independent[entry.sourceGroupId];
    if (verdict === false) record(7, 'SOURCE_GROUP_NOT_INDEPENDENT');
    else if (verdict !== true) record(7, 'SOURCE_GROUP_INDEPENDENCE_UNVERIFIED');
    if (reasons.has('SOURCE_GROUP_NOT_INDEPENDENT')) record(7, 'SOURCE_GROUP_NOT_INDEPENDENT');
    if (reasons.has('SOURCE_GROUP_INDEPENDENCE_UNVERIFIED')) record(7, 'SOURCE_GROUP_INDEPENDENCE_UNVERIFIED');

    terminal[index] = { stage, reason };
  });

  // Pass 2 — group facts from ALL of the group's candidates (a group is only
  // exploratoryEligible when every case is COMPLETE_FOR_ANALYSIS and every
  // candidate is READY on all three lanes).
  const groups = new Map(); // groupId -> {caseIds, incompleteCases, completenessOk, lanesOk, eligible}
  for (const [groupId, caseIds] of caseIdsByGroup) {
    const incompleteCases = caseIds.filter((caseId) => completenessByCase.get(caseId) !== 'COMPLETE_FOR_ANALYSIS');
    groups.set(groupId, { caseIds, incompleteCases, completenessOk: incompleteCases.length === 0, lanesOk: true, eligible: false });
  }
  for (const entry of eventLedger) {
    const group = groups.get(entry.sourceGroupId);
    if (!PROBE_PATHS.every((p) => entry.threeLanes[p] === 'READY')) group.lanesOk = false;
  }
  for (const [groupId, group] of groups) {
    // exploration needs a VERIFIED independent source as a precondition:
    // completeness and lane readiness alone do not make a dependent group
    // explorable (the lineage-audit verdict gates eligibility too)
    group.eligible = independent[groupId] === true && group.completenessOk && group.lanesOk;
  }

  // Pass 3 — the group-gated tail: exploratoryEligible (8) and the explicit
  // first-batch registration (9). Declared GROUP_*/registration codes count too.
  eventLedger.forEach((entry, index) => {
    const current = terminal[index];
    if (current.stage <= 7) return; // already lost upstream
    const reasons = new Set(entry.allReasons);
    let { stage, reason } = current;
    const record = (candidateStage, candidateReason) => {
      if (candidateStage < stage) { stage = candidateStage; reason = candidateReason; }
    };
    const group = groups.get(entry.sourceGroupId);
    if (!group.completenessOk) record(8, 'GROUP_INCOMPLETE_FOR_ANALYSIS');
    else if (!group.lanesOk) record(8, 'GROUP_LANES_NOT_READY');
    if (reasons.has('GROUP_INCOMPLETE_FOR_ANALYSIS')) record(8, 'GROUP_INCOMPLETE_FOR_ANALYSIS');
    if (reasons.has('GROUP_LANES_NOT_READY')) record(8, 'GROUP_LANES_NOT_READY');
    if (entry.registeredFirstBatch !== true) record(9, 'NOT_REGISTERED_FIRST_BATCH');
    if (reasons.has('NOT_REGISTERED_FIRST_BATCH')) record(9, 'NOT_REGISTERED_FIRST_BATCH');
    terminal[index] = { stage, reason };
  });

  // Assemble the nine levels with closure: count + sum(lostTo) = previous count.
  const lostToByLevel = Object.fromEntries(FUNNEL_LEVELS.map((name) => [name, {}]));
  for (const { stage, reason } of terminal) {
    if (stage >= 2 && stage <= 9) {
      const levelName = FUNNEL_LEVELS[stage - 1];
      lostToByLevel[levelName][reason] = (lostToByLevel[levelName][reason] ?? 0) + 1;
    }
  }
  const levels = {};
  let survivors = eventLedger.length;
  for (let i = 0; i < FUNNEL_LEVELS.length; i += 1) {
    const name = FUNNEL_LEVELS[i];
    const lostTo = lostToByLevel[name];
    const lostSum = Object.values(lostTo).reduce((sum, n) => sum + n, 0);
    const count = i === 0 ? eventLedger.length : survivors - lostSum;
    survivors = count;
    levels[name] = { count, unit: UNIT, lostTo };
  }
  assertFunnelClosure({ levels });

  // Lane accounting: total / natural / derived / synthetic per lane, over the
  // whole account AND over the registered batch (the study n).
  const laneAccounting = (entries) => {
    const account = Object.fromEntries(LANES.map((lane) => [lane, { total: 0, natural: 0, derived: 0, synthetic: 0 }]));
    for (const entry of entries) {
      const derivation = entry.derivation ?? 'NATURAL';
      const bucket = account[entry.lane];
      bucket.total += 1;
      if (derivation === 'NATURAL') bucket.natural += 1;
      else bucket[derivation.toLowerCase()] += 1;
    }
    return account;
  };
  const registeredEntries = eventLedger.filter((entry, index) => terminal[index].stage > 9);
  const lanesAll = laneAccounting(eventLedger);
  const lanesRegistered = laneAccounting(registeredEntries);
  // The natural sample n per lane: DERIVED/SYNTHETIC candidates never count.
  const naturalByLaneRegistered = Object.fromEntries(LANES.map((lane) => [lane, lanesRegistered[lane].natural]));
  const missingNaturalLanes = LANES.filter((lane) => naturalByLaneRegistered[lane] === 0);

  // Group aggregates at the study-relevant stages.
  const registeredGroups = new Set(registeredEntries.map((entry) => entry.sourceGroupId));
  const groupAggregates = {
    candidate: groups.size,
    independent: [...groups.keys()].filter((groupId) => independent[groupId] === true).length,
    exploratoryEligible: [...groups.values()].filter((g) => g.eligible).length,
    registeredFirstBatch: registeredGroups.size,
  };

  // Cross-checks and limitations (degraded context is reported, never silent).
  const limitations = [];
  const realDataProbeStatus = admissionReport.realDataProbe?.status ?? null;
  if (realDataProbeStatus !== 'RAN_WITH_D6') {
    limitations.push(`REAL_DATA_PROBE_NOT_POSITIVE (${realDataProbeStatus ?? 'UNKNOWN'}): the account is synthetic or structural — never cite these numbers as a real-data measurement.`);
  }
  if (sourceGroups.independent === undefined) {
    limitations.push('SOURCE_GROUP_INDEPENDENCE_UNVERIFIED: no per-group independence verdicts were supplied — every candidate is counted as lost at independentSourceGroups (fail-closed). Supply the lineage-audit verdicts to lift this.');
  }
  const expectationVisibilityUnproven = Object.entries(expectations).filter(([, record]) => (record.basis === 'EXPLICIT_AT_TIME' || record.basis === 'LATER_CLARIFICATION') && typeof record.visibleAt !== 'string');
  if (expectationVisibilityUnproven.length > 0) {
    limitations.push(`EXPECTATION_VISIBILITY_UNPROVEN: ${expectationVisibilityUnproven.length} expectation record(s) claim contemporaneous visibility without visibleAt — they cannot judge historical decision points.`);
  }
  if (Object.keys(authorizations).length === 0) {
    limitations.push('AUTHORIZATIONS_EMPTY: no per-case authorization records were supplied; ledger authorizationRef values could not be cross-checked against a registry.');
  }
  let tablePolicyCrossCheck = null;
  if (tablePolicy !== null) {
    const rejects = tablePolicy.rows.filter((row) => row.decision === 'REJECT').length;
    const rulePolicyStatus = tablePolicy.summary?.rulePolicy?.status ?? null;
    tablePolicyCrossCheck = {
      tableCount: tablePolicy.rows.length,
      rejects,
      pendingOwner: typeof tablePolicy.summary?.pendingOwnerRows === 'number' ? tablePolicy.summary.pendingOwnerRows : null,
      rulePolicyStatus,
    };
    if (rejects > 0) {
      limitations.push(`TABLE_POLICY_REJECTS_PRESENT: ${rejects} table(s) are REJECTed by the table policy — events anchored in them cannot be admitted until the table is restored, rebuilt or excluded.`);
    }
    if (rulePolicyStatus === 'RULE_POLICY_TABLES_UNVERIFIED') {
      limitations.push('RULE_POLICY_TABLES_UNVERIFIED: the table policy could not verify the RulePolicy subtable surface — measure actual subtable names and counts first.');
    }
  }

  return {
    version: FUNNEL_VERSION,
    levels,
    lanes: { allCandidates: lanesAll, registeredFirstBatch: lanesRegistered },
    naturalSampleN: {
      registeredFirstBatch: naturalByLaneRegistered,
      note: 'DERIVED/SYNTHETIC candidates never count into the natural n; a missing natural lane is reported, never auto-resolved by dropping FORM.',
    },
    missingNaturalLanes,
    groups: groupAggregates,
    crossChecks: {
      mappingConflict: false,
      realDataProbe: realDataProbeStatus,
      admissionStatus: admissionReport.admissionStatus ?? null,
      tablePolicy: tablePolicyCrossCheck,
      ledgerSize: eventLedger.length,
      sourceGroupsDigest: typeof sourceGroups.digest === 'string' ? sourceGroups.digest : null,
    },
    limitations,
  };
}

/**
 * Closure gate: every level's count plus its lostTo sum equals the previous
 * level's count (within the funnel's single event-candidate unit).
 */
export function assertFunnelClosure({ levels }) {
  if (!isPlainObject(levels)) throw new TypeError('assertFunnelClosure: levels object required');
  const problems = [];
  let previous = null;
  for (const name of FUNNEL_LEVELS) {
    const level = levels[name];
    if (!isPlainObject(level) || typeof level.count !== 'number' || !isPlainObject(level.lostTo)) {
      throw new TypeError(`assertFunnelClosure: level ${name} must carry {count, lostTo}`);
    }
    const lostSum = Object.values(level.lostTo).reduce((sum, n) => sum + n, 0);
    if (previous !== null && level.count + lostSum !== previous) {
      problems.push(`${name}: count ${level.count} + lostTo ${lostSum} != previous count ${previous}`);
    }
    previous = level.count;
  }
  if (problems.length > 0) {
    throw failStructured('FUNNEL_CLOSURE_BROKEN', `the funnel does not close — ${problems.join('; ')}`, { problems });
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Desensitized feasibility report — numbers, reason distribution, lane
// accounting, cross-checks. No opaque keys, no session ids, no raw text.
// ---------------------------------------------------------------------------
export function writeFeasibilityReport(funnel, outPath) {
  if (!isPlainObject(funnel) || funnel.version !== FUNNEL_VERSION) {
    throw new TypeError('writeFeasibilityReport: pass a funnel built by computeFunnel');
  }
  const lines = [];
  lines.push('# PD-Lab CORE-10 数据可行性报告（脱敏）');
  lines.push('');
  lines.push(`漏斗版本：\`${funnel.version}\` · 账本规模：${funnel.crossChecks.ledgerSize} 条候选（不透明键，无原文）`);
  lines.push('');
  lines.push('## 九级漏斗');
  lines.push('');
  lines.push('| 级 | 名称 | 单位 | count | lostTo |');
  lines.push('|---|---|---|---|---|');
  FUNNEL_LEVELS.forEach((name, index) => {
    const level = funnel.levels[name];
    const lost = Object.entries(level.lostTo).map(([code, n]) => `${code}:${n}`).join(' ') || '-';
    lines.push(`| ${index + 1} | ${name} | ${level.unit} | ${level.count} | ${lost} |`);
  });
  lines.push('');
  lines.push('闭合规则：每级 count + lostTo 总和 = 上级 count（同一单位内做减法；signals 与 events 不同单位不互减）。');
  lines.push('');
  lines.push('## Lane 计数');
  lines.push('');
  lines.push('| lane | 注册 total | 注册 natural | derived | synthetic | 全候选 total |');
  lines.push('|---|---|---|---|---|---|');
  for (const lane of LANES) {
    const registered = funnel.lanes.registeredFirstBatch[lane];
    const all = funnel.lanes.allCandidates[lane];
    lines.push(`| ${lane} | ${registered.total} | ${registered.natural} | ${registered.derived} | ${registered.synthetic} | ${all.total} |`);
  }
  lines.push('');
  lines.push(`自然样本 n（注册首批）：${LANES.map((lane) => `${lane}=${funnel.naturalSampleN.registeredFirstBatch[lane]}`).join(' · ')}`);
  lines.push('');
  lines.push(`缺自然样本的 lane：${funnel.missingNaturalLanes.length > 0 ? funnel.missingNaturalLanes.join(', ') : '（无）'}`);
  lines.push('');
  lines.push('规则：DERIVED/SYNTHETIC 的 CHALLENGE 不计入自然 n（派生不能计入自然 n）；缺自然 X 不自动剔除 FORM，仅单独列示，不阻塞 FORM 资格。');
  lines.push('');
  lines.push('## 候选组聚合');
  lines.push('');
  lines.push(`候选组 ${funnel.groups.candidate} · 独立组 ${funnel.groups.independent} · 可探索组 ${funnel.groups.exploratoryEligible} · 注册首批组 ${funnel.groups.registeredFirstBatch}`);
  lines.push('');
  lines.push('探索资格：每个候选组全部案例 COMPLETE_FOR_ANALYSIS 且三路全 READY 才 exploratoryEligible。');
  lines.push('');
  lines.push('## 原因分布');
  lines.push('');
  lines.push('| 原因码 | 数量 |');
  lines.push('|---|---|');
  const reasonTotals = new Map();
  for (const name of FUNNEL_LEVELS) {
    for (const [code, n] of Object.entries(funnel.levels[name].lostTo)) {
      reasonTotals.set(code, (reasonTotals.get(code) ?? 0) + n);
    }
  }
  const reasonRows = [...reasonTotals.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [code, n] of reasonRows) lines.push(`| ${code} | ${n} |`);
  if (reasonRows.length === 0) lines.push('| （无损失） | 0 |');
  lines.push('');
  lines.push('## 交叉核对');
  lines.push('');
  lines.push('- 映射对账：一致（存在 FUNNEL_MAPPING_CONFLICT 时本报告不会生成）');
  lines.push(`- realDataProbe：${funnel.crossChecks.realDataProbe ?? '未知'} · admissionStatus：${funnel.crossChecks.admissionStatus ?? '未知'}`);
  lines.push(`- table-policy：${funnel.crossChecks.tablePolicy === null ? '未提供（可空）' : `${funnel.crossChecks.tablePolicy.tableCount} 表 / REJECT ${funnel.crossChecks.tablePolicy.rejects} / pending-owner ${funnel.crossChecks.tablePolicy.pendingOwner} / ${funnel.crossChecks.tablePolicy.rulePolicyStatus}`}`);
  lines.push(`- source-groups digest：${funnel.crossChecks.sourceGroupsDigest ?? '无'}`);
  lines.push('');
  lines.push('## 限制');
  lines.push('');
  if (funnel.limitations.length === 0) lines.push('（无）');
  for (const limitation of funnel.limitations) lines.push(`- ${limitation}`);
  lines.push('');
  lines.push('## 历史可恢复性偏差说明（填写位）');
  lines.push('');
  lines.push('<!-- 由执行者填写：历史存量在血缘审计/扩容计划口径下的可恢复性偏差（例如 strict complete 0/106、三路 READY=0）与本漏斗账的出入及原因。 -->');
  lines.push('');
  fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// CLI — write-once output directory, structured failures.
// exit 0 = funnel + feasibility report written; exit 2 = usage; exit 1 =
// structural failure (including FUNNEL_MAPPING_CONFLICT / FUNNEL_ACCOUNT_CONFLICT).
// ---------------------------------------------------------------------------
const USAGE = `usage: core10-funnel.mjs \\
  --admission-report <file>    admission-report.json from lab:probe (required) \\
  --expectations <file>        probe expectations input JSON (required) \\
  --authorizations <file>      probe authorizations input JSON (required) \\
  --source-groups <file>       probe source-groups.json (required) \\
  --event-ledger <file>        controlled candidate account JSON array (required) \\
  --out <dir>                  output dir, must not exist yet (required) \\
                               writes funnel.json + feasibility-report.md \\
  [--table-policy <file>]      core10-table-policy.json (optional)`;

function structuralFailure(reason, message, details = {}) {
  process.stderr.write(`${JSON.stringify({ ok: false, reason, message, details })}\n`);
  process.exit(1);
}

function usageFailure(message) {
  process.stderr.write(`${message}\n${USAGE}\n`);
  process.exit(2);
}

function readJsonFile(label, file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    structuralFailure(`${label}_unreadable`, `the ${label} file could not be read as JSON`, { file, cause: String(error?.message ?? error) });
  }
  return parsed;
}

export function main(argv = process.argv.slice(2)) {
  const options = {};
  const known = ['admission-report', 'expectations', 'authorizations', 'source-groups', 'event-ledger', 'table-policy', 'out'];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) usageFailure(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (!known.includes(key)) usageFailure(`unknown option: ${arg}`);
    if (options[key] !== undefined) usageFailure(`option ${arg} given twice`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) usageFailure(`option ${arg} requires a value`);
    options[key] = value;
    i += 1;
  }
  for (const required of ['admission-report', 'expectations', 'authorizations', 'source-groups', 'event-ledger', 'out']) {
    if (options[required] === undefined) usageFailure(`missing required option --${required}`);
  }

  // Write-once: the plain mkdir (no recursive) is the exclusive-create gate.
  try {
    fs.mkdirSync(options.out);
  } catch (error) {
    structuralFailure('out_already_exists', 'output directory could not be created exclusively; the funnel account is write-once and never overwrites a previous run', {
      out: options.out,
      cause: String(error?.message ?? error),
    });
  }

  let funnel;
  try {
    funnel = computeFunnel({
      admissionReport: readJsonFile('admission-report', options['admission-report']),
      expectations: readJsonFile('expectations', options.expectations),
      authorizations: readJsonFile('authorizations', options.authorizations),
      sourceGroups: readJsonFile('source-groups', options['source-groups']),
      tablePolicy: options['table-policy'] !== undefined ? readJsonFile('table-policy', options['table-policy']) : null,
      eventLedger: readJsonFile('event-ledger', options['event-ledger']),
    });
  } catch (error) {
    structuralFailure(error?.code ?? 'funnel_invalid', String(error?.message ?? error), { details: error?.details ?? null });
  }

  fs.writeFileSync(path.join(options.out, 'funnel.json'), `${JSON.stringify(funnel, null, 2)}\n`, 'utf8');
  writeFeasibilityReport(funnel, path.join(options.out, 'feasibility-report.md'));

  process.stdout.write(`${JSON.stringify({
    ok: true,
    outDir: options.out,
    registeredFirstBatch: funnel.levels.registeredFirstBatch.count,
    naturalSampleN: funnel.naturalSampleN.registeredFirstBatch,
    groups: funnel.groups,
    limitations: funnel.limitations.length,
  })}\n`);
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
