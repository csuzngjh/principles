#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const root = process.cwd();
const args = process.argv.slice(2);
const hasJsonFlag = args.includes('--json');
const allowIncompleteControlledEvidence = args.includes('--allow-incomplete-controlled-evidence');
function optionValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const planPath = path.resolve(root, optionValue('--plan', 'docs/reports/PD_R4_T7B_DATASET_EXPANSION_PLAN.json'));
const markdownPath = path.resolve(root, optionValue('--markdown', 'docs/reports/PD_R4_T7B_DATASET_EXPANSION_PLAN.md'));
const lineagePath = path.resolve(root, optionValue('--lineage', 'docs/reports/PD_PRI1330_HISTORICAL_LINEAGE_AUDIT.json'));
const inventoryPath = path.resolve(root, optionValue('--inventory', 'experiment/prompt-v2/dataset/pain-inventory.json'));
const controlledInputPaths = {
  pri1328ProbeReport: path.resolve(optionValue('--probe', 'D:/PD-Controlled/PRI-1328/probe-final/admission-report.json')),
  pri1328Authorizations: path.resolve(optionValue('--authorizations', 'D:/PD-Controlled/PRI-1328/authorizations.json')),
  pri1328D6Decision: path.resolve(optionValue('--d6', 'D:/PD-Controlled/PRI-1328/d6-decision.json')),
};

const checks = [];
let verificationCompleteness = 'INCOMPLETE_CONTROLLED_INPUTS_UNAVAILABLE';
function record(id, ok, details = {}) {
  checks.push({ id, status: ok === null ? 'SKIP' : ok ? 'PASS' : 'FAIL', ...details });
}
function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}
function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}
function countBy(items, fn) {
  const out = {};
  for (const item of items) {
    const key = fn(item);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}
function sameCountMap(actual, expected) {
  const keys = new Set([...Object.keys(actual ?? {}), ...Object.keys(expected ?? {})]);
  return [...keys].every((key) => (actual?.[key] ?? 0) === (expected?.[key] ?? 0));
}
function sameList(actual, expected) {
  return JSON.stringify([...(actual ?? [])].sort()) === JSON.stringify([...(expected ?? [])].sort());
}
function walkKeys(value, visitor, pathParts = []) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkKeys(item, visitor, [...pathParts, String(index)]));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    visitor(key, child, [...pathParts, key]);
    walkKeys(child, visitor, [...pathParts, key]);
  }
}
function isStrongLineage(pain) {
  return pain.researchPaths.pipelineReplay.status === 'trajectory_context_candidate'
    && pain.diagnosisLinkage.status === 'matched'
    && pain.sessionEvidence.independent === true
    && pain.validHostKind === true;
}
function classify(pain) {
  if (isStrongLineage(pain)) return 'STRONG_LINEAGE';
  if (pain.researchPaths.pipelineReplay.status === 'trajectory_context_candidate') return 'PARTIAL_EVIDENCE';
  if (pain.sessionEvidence.status === 'VERIFIED_SESSION') return 'MISSING_EVIDENCE';
  return 'NOT_USABLE';
}
function expectationGapCode(pain, probeSample) {
  if (pain.strictEvidence.expectationProbeReady || probeSample?.pathReadiness?.EXPECTATION_LABELING === 'READY') return null;
  if (!probeSample) return 'OWNER_EXPECTATION_NOT_PROBED_OR_UNREVIEWED';
  const blockers = probeSample.pathBlockers?.EXPECTATION_LABELING ?? [];
  const basis = probeSample.expectationBasis ?? null;
  if (basis === 'LATER_CLARIFICATION') return 'OWNER_EXPECTATION_LATER_CLARIFICATION_NOT_CONTEMPORANEOUS';
  if (basis === 'RESEARCH_INFERENCE') return 'OWNER_EXPECTATION_RESEARCH_INFERENCE_NOT_OWNER_BOUND';
  if (blockers.includes('FUTURE_INFORMATION')) return 'OWNER_EXPECTATION_FUTURE_INFORMATION_NOT_USABLE_AT_DECISION_POINT';
  if (basis === 'EXPLICIT_AT_TIME' && !blockers.includes('EXPECTATION_UNRESOLVED')) return 'OWNER_EXPECTATION_PRESENT_BUT_EVALUATION_EVIDENCE_UNAVAILABLE';
  return 'OWNER_EXPECTATION_UNRESOLVED';
}
function expectedMissingEvidence(pain, probeSample) {
  const missing = [];
  if (!pain.strictEvidence.validHostAttribution) missing.push('HOST_ATTRIBUTION_UNRESOLVED');
  if (!pain.strictEvidence.verifiedRealSession) missing.push('VERIFIED_SESSION_UNAVAILABLE');
  if (!pain.strictEvidence.recoverableConversationContent) missing.push('COMPLETE_CONVERSATION_CONTENT_UNAVAILABLE');
  if (!pain.strictEvidence.relevantPrePainToolActionEvidence) missing.push('HOST_BOUND_PRE_PAIN_TOOL_ACTION_UNAVAILABLE');
  if (!pain.strictEvidence.exactToolTurnAssociation) missing.push('EXACT_TOOL_TURN_ATTRIBUTION_UNAVAILABLE');
  if (!pain.strictEvidence.digestValidatedEnvironmentEvidence) missing.push('DIGEST_VALIDATED_ENVIRONMENT_UNAVAILABLE');
  const expectationGap = expectationGapCode(pain, probeSample);
  if (expectationGap) missing.push(expectationGap);
  if (!pain.strictEvidence.validatedTimeOrdering) missing.push('VALIDATED_TIME_ORDERING_UNAVAILABLE');
  if (pain.diagnosisLinkage.status !== 'matched') missing.push('PAIN_DIAGNOSIS_STRONG_CHAIN_MISSING');
  return missing;
}
function expectedUnrecoverableGaps(pain, probeSample) {
  const reasons = [];
  if (!pain.strictEvidence.digestValidatedEnvironmentEvidence) reasons.push('HISTORICAL_ENVIRONMENT_CANNOT_BE_BACKFILLED');
  if (!pain.strictEvidence.exactToolTurnAssociation) reasons.push('LEGACY_SCHEMA_V2_HAS_NO_TOOL_CALL_TURN_ID');
  if (pain.diagnosisLinkage.status !== 'matched') reasons.push('HISTORICAL_STRONG_LINEAGE_CANNOT_BE_CREATED_RETROACTIVELY');
  if (pain.sessionEvidence.reason === 'sentinel_session_id') reasons.push('SENTINEL_SESSION_IS_NOT_INDEPENDENT_SOURCE');
  if (probeSample?.expectationBasis === 'LATER_CLARIFICATION' || probeSample?.expectationBasis === 'RESEARCH_INFERENCE') reasons.push('POST_HOC_OR_INFERRED_EXPECTATION_CANNOT_BECOME_CONTEMPORANEOUS');
  return reasons;
}
function expectedSupplementableGaps(pain, probeSample) {
  if (classify(pain) === 'NOT_USABLE') return [];
  const reasons = [];
  if (!pain.strictEvidence.validHostAttribution && pain.sessionEvidence.status === 'VERIFIED_SESSION') reasons.push('HOST_ATTRIBUTION_MAY_BE_CROSS_CHECKED_IN_HOST_NATIVE_RECORDS');
  if (!pain.strictEvidence.recoverableConversationContent) reasons.push('SOURCE_GAP_MAY_BE_CROSS_CHECKED_IN_HOST_NATIVE_RECORDS');
  if (expectationGapCode(pain, probeSample) === 'OWNER_EXPECTATION_NOT_PROBED_OR_UNREVIEWED') reasons.push('OWNER_EXPECTATION_REVIEW_REQUIRED_FOR_UNREVIEWED_ROWS');
  if ((probeSample?.problems ?? []).some((problem) => problem.code === 'TOOL_RESULT_PREVIEW_ONLY' || problem.code === 'TOOL_RESULT_MISSING')) reasons.push('FULL_TOOL_OUTPUT_MAY_BE_RECOVERED_UNDER_AUTHORIZED_SCOPE');
  return reasons;
}
function countArrayValues(rows, field) {
  const out = {};
  for (const row of rows) for (const value of row[field] ?? []) out[value] = (out[value] ?? 0) + 1;
  return out;
}
function deriveGroupFacts(groupRows, independent) {
  const strong = groupRows.filter((row) => row.classification === 'STRONG_LINEAGE');
  const strongBeyondFrozen = strong.filter((row) => !row.frozenSampleId);
  const hasFrozen = groupRows.some((row) => row.frozenSampleId);
  const novel = independent === true && strongBeyondFrozen.length > 0 && !hasFrozen;
  let priority = 'C_NOT_USABLE_AS_INDEPENDENT_CASE';
  if (novel && groupRows.length > 1) priority = 'A1_REPEAT_DEVIATION_NOVEL_GROUP';
  else if (novel) priority = 'A2_SINGLE_CASE_NOVEL_GROUP';
  else if (strongBeyondFrozen.length > 0 && hasFrozen) priority = 'A3_ENRICH_EXISTING_FROZEN_GROUP_NO_NEW_INDEPENDENCE';
  else if (strong.length > 0) priority = 'A4_STRONG_FROZEN_GROUP_QUALITY_IMPROVEMENT';
  else if (groupRows.some((row) => row.classification === 'PARTIAL_EVIDENCE')) priority = 'B1_PARTIAL_EVIDENCE_MINING_LEAD';
  else if (groupRows.some((row) => row.classification === 'MISSING_EVIDENCE')) priority = 'B2_MISSING_EVIDENCE_HOST_NATIVE_CROSSCHECK';
  const nextActionByPriority = {
    A1_REPEAT_DEVIATION_NOVEL_GROUP: 'After T6 and incremental D6, perform authorized full-fidelity expectation review and probe; highest Route-A yield because repeated pains share one independent source group.',
    A2_SINGLE_CASE_NOVEL_GROUP: 'After T6 and incremental D6, review expectation evidence and run probe; adds at most one independent source group.',
    A3_ENRICH_EXISTING_FROZEN_GROUP_NO_NEW_INDEPENDENCE: 'Use sibling rows to improve within-group evidence and variant design only; do not count them as new independent cases.',
    A4_STRONG_FROZEN_GROUP_QUALITY_IMPROVEMENT: 'After round-level incremental D6, improve evidence quality for frozen strong groups; no new independence claim.',
    B1_PARTIAL_EVIDENCE_MINING_LEAD: 'Treat as mining lead. Missing historical strong lineage cannot be retroactively created; a new pipeline replay output is derived evidence, not original lineage.',
    B2_MISSING_EVIDENCE_HOST_NATIVE_CROSSCHECK: 'Only cross-check host-native records under explicit incremental authorization; never fabricate host, conversation, or tool-output evidence.',
    C_NOT_USABLE_AS_INDEPENDENT_CASE: 'Do not use as an independent research case; sentinel cli rows have no independent real session evidence.',
  };
  return {
    priority,
    novel,
    strongLineageRows: strong.length,
    strongLineageFrozenRows: strong.filter((row) => row.frozenSampleId).length,
    strongLineageBeyondFrozenRows: strongBeyondFrozen.length,
    requiresOwnerExpectationReview: priority !== 'C_NOT_USABLE_AS_INDEPENDENT_CASE' && groupRows.some((row) => row.potentiallySupplementableGaps?.includes('OWNER_EXPECTATION_REVIEW_REQUIRED_FOR_UNREVIEWED_ROWS')),
    requiresHostNativeCrossCheck: priority === 'B2_MISSING_EVIDENCE_HOST_NATIVE_CROSSCHECK',
    recommendedNextAction: nextActionByPriority[priority],
  };
}
function sampleWithinRange(sampleId, sampleRange) {
  const sample = /^S(\d+)$/.exec(sampleId ?? '');
  const range = /^S(\d+)-S(\d+)$/.exec(sampleRange ?? '');
  if (!sample || !range) return false;
  const n = Number(sample[1]);
  return n >= Number(range[1]) && n <= Number(range[2]);
}
function readJsonIfExists(file) {
  if (!file || !existsSync(file)) return { status: 'missing', value: null };
  try {
    return { status: 'ok', value: readJson(file) };
  } catch {
    return { status: 'invalid', value: null };
  }
}
function hasValidHistoricalAuditGrant(sampleId, authorizations, d6Decision) {
  if (!sampleId || !authorizations || !d6Decision) return false;
  const grant = authorizations[sampleId];
  return grant?.status === 'granted'
    && grant?.scope === 'full_fidelity'
    && grant?.purpose === 'phase1-historical-dataset-audit'
    && grant?.decisionId === d6Decision.decisionId
    && grant?.expiresAt === d6Decision.expiresAt
    && d6Decision.approved === true
    && d6Decision.purpose === 'phase1-historical-dataset-audit'
    && sampleWithinRange(sampleId, d6Decision.parameters?.sampleRange);
}

let plan;
let lineage;
let inventory;
try {
  plan = readJson(planPath);
  lineage = readJson(lineagePath);
  inventory = readJson(inventoryPath);
  record('json_parse', true);
} catch {
  record('json_parse', false, { error: 'json_parse_failed' });
  finish();
  process.exit(1);
}

function finish() {
  const failed = checks.filter((check) => check.status === 'FAIL');
  const skipped = checks.filter((check) => check.status === 'SKIP');
  const outputChecks = checks.map((check) => check.status === 'FAIL'
    ? { ...check, nextAction: 'Do not use the expansion plan as evidence; correct the artifact or input mismatch, then rerun this read-only verifier.' }
    : check);
  const incompleteControlledEvidence = verificationCompleteness !== 'COMPLETE_CONTROLLED_EVIDENCE_AVAILABLE';
  const ok = failed.length === 0 && (!incompleteControlledEvidence || allowIncompleteControlledEvidence);
  const result = {
    ok,
    schema: 'pd-r4-t7b-dataset-expansion-plan-verification.v1',
    plan: path.relative(root, planPath),
    markdown: path.relative(root, markdownPath),
    lineageAudit: path.relative(root, lineagePath),
    painInventory: path.relative(root, inventoryPath),
    passCount: checks.filter((check) => check.status === 'PASS').length,
    failCount: failed.length,
    skipCount: skipped.length,
    verificationCompleteness,
    incompleteControlledEvidence,
    incompleteControlledEvidenceAllowed: allowIncompleteControlledEvidence,
    checks: outputChecks,
  };
  if (hasJsonFlag) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const check of checks) {
      const suffix = check.error ? ` — ${check.error}` : check.detail ? ` — ${check.detail}` : '';
      process.stdout.write(`${check.status} ${check.id}${suffix}\n`);
    }
    process.stdout.write(`${result.ok ? 'PASS' : 'FAIL'} verify-r4-t7b-dataset-expansion-plan (${result.passCount} pass, ${result.failCount} fail, ${result.skipCount} skip)\n`);
  }
  process.exitCode = ok ? 0 : 1;
}

record('plan_schema_and_status', plan.schema === 'pd-r4-t7b-dataset-expansion-plan.v1' && plan.status === 'PREPARATION_COMPLETE_T7B_NOT_STARTED', {
  detail: `${plan.schema} / ${plan.status}`,
});
record('lineage_input_sha256', plan.inputs?.lineageAudit?.sha256 === sha256File(lineagePath), {
  detail: sha256File(lineagePath),
});
record('pain_inventory_input_sha256', plan.inputs?.painInventory?.sha256 === sha256File(inventoryPath), {
  detail: sha256File(inventoryPath),
});
for (const key of ['pri1328ProbeReport', 'pri1328Authorizations', 'pri1328D6Decision']) {
  const input = plan.inputs?.[key];
  const trustedPath = controlledInputPaths[key];
  if (!existsSync(trustedPath)) {
    record(`${key}_sha256`, null, { detail: 'controlled input unavailable on this machine; recorded hash not recomputed' });
  } else {
    record(`${key}_sha256`, sha256File(trustedPath) === input?.sha256, { detail: sha256File(trustedPath) });
  }
}

const auditRows = Array.isArray(lineage.perPain) ? lineage.perPain : [];
const auditByPainEventId = new Map(auditRows.map((row) => [row.painEventId, row]));
const auditGroupBySession = new Map((lineage.sourceGroups ?? []).map((group) => [group.sessionId, group]));
const auditGroupById = new Map((lineage.sourceGroups ?? []).map((group) => [group.sourceGroupId, group]));
const rows = plan.historicalCandidateClassification?.candidateRows ?? [];
const groups = plan.historicalCandidateClassification?.sourceGroups ?? [];
const queue = plan.routeAHistoricalRepair?.remediationQueue ?? [];
const controlledAuthorizationsInput = readJsonIfExists(controlledInputPaths.pri1328Authorizations);
const controlledD6Input = readJsonIfExists(controlledInputPaths.pri1328D6Decision);
const controlledProbeInput = readJsonIfExists(controlledInputPaths.pri1328ProbeReport);
const controlledAuthorizations = controlledAuthorizationsInput.value;
const controlledD6Decision = controlledD6Input.value;
const controlledProbe = controlledProbeInput.value;
const controlledProbeByCase = new Map((controlledProbe?.perSample ?? []).map((sample) => [sample.caseId, sample]));
const controlledAuthorizationEvidenceAvailable = controlledAuthorizationsInput.status === 'ok' && controlledD6Input.status === 'ok';
if (controlledAuthorizationEvidenceAvailable && controlledProbeInput.status === 'ok') verificationCompleteness = 'COMPLETE_CONTROLLED_EVIDENCE_AVAILABLE';
const markdown = existsSync(markdownPath) ? readFileSync(markdownPath, 'utf8') : null;
function expectedHistoricalAuditStatus(sampleId) {
  return controlledAuthorizationEvidenceAvailable && hasValidHistoricalAuditGrant(sampleId, controlledAuthorizations, controlledD6Decision)
    ? 'GRANTED_PHASE1_HISTORICAL_AUDIT_ONLY'
    : 'NOT_COVERED_BY_D6B';
}
const controlledInputStates = [
  ['pri1328ProbeReport', controlledProbeInput.status],
  ['pri1328Authorizations', controlledAuthorizationsInput.status],
  ['pri1328D6Decision', controlledD6Input.status],
];
const invalidControlledInputs = controlledInputStates.filter(([, status]) => status === 'invalid').map(([key]) => key);
record('controlled_input_json_parse', invalidControlledInputs.length === 0 ? (controlledInputStates.some(([, status]) => status === 'missing') ? null : true) : false, {
  detail: controlledInputStates.map(([key, status]) => `${key}=${status}`).join(','),
  ...(invalidControlledInputs.length ? { error: `invalid controlled JSON: ${invalidControlledInputs.join(',')}` } : {}),
});

const inventoryRows = inventory.pains ?? [];
record('historical_row_count', rows.length === 106 && auditRows.length === 106 && inventoryRows.length === 106, { detail: `plan=${rows.length}, audit=${auditRows.length}, inventory=${inventoryRows.length}` });
record('pain_event_id_unique', new Set(rows.map((row) => row.painEventId)).size === rows.length && new Set(auditRows.map((row) => row.painEventId)).size === auditRows.length && new Set(inventoryRows.map((row) => row.painEventId)).size === inventoryRows.length);
const auditCanonicalIds = auditRows.map((row) => row.canonicalPainId);
record('canonical_pain_id_unique_in_source_audit', auditCanonicalIds.every(Boolean) && new Set(auditCanonicalIds).size === auditRows.length && lineage.coreMetrics?.uniqueCanonicalPainIds === 106 && lineage.coreMetrics?.duplicateCanonicalPainIds === 0 && lineage.coreMetrics?.nullCanonicalPainIds === 0);
const inventorySessionCardinalities = Object.values(countBy(inventoryRows, (row) => row.sessionId)).sort((a, b) => a - b);
const auditGroupCardinalities = Object.values(countBy(auditRows, (row) => row.sessionId)).sort((a, b) => a - b);
record('inventory_session_group_cardinalities_match_audit', isDeepStrictEqual(inventorySessionCardinalities, auditGroupCardinalities) && inventorySessionCardinalities.length === 32, { detail: `inventoryGroups=${inventorySessionCardinalities.length}` });

const badTraceRows = rows.filter((row) => {
  const audit = auditByPainEventId.get(row.painEventId);
  if (!audit) return true;
  const expectedGroup = auditGroupBySession.get(audit.sessionId)?.sourceGroupId;
  return row.sourceGroupId !== expectedGroup
    || row.classification !== classify(audit)
    || row.hostKind !== audit.hostKind
    || row.source !== audit.source
    || row.createdAt !== audit.createdAt
    || row.frozenSampleId !== audit.frozenSampleId
    || row.sessionEvidenceStatus !== audit.sessionEvidence?.status
    || row.pipelineReplayStatus !== audit.researchPaths?.pipelineReplay?.status
    || row.diagnosisLinkageStatus !== audit.diagnosisLinkage?.status
    || !isDeepStrictEqual(row.trajectoryRowsBeforePain, audit.linkage?.trajectoryRowsBeforePain)
    || row.relevantToolActionsBeforePain !== audit.linkage?.relevantToolActionsBeforePain
    || row.environmentSnapshotStatus !== ((audit.linkage?.digestValidatedEnvironmentSnapshotsBeforePain ?? 0) > 0 ? 'DIGEST_VALIDATED_PRESENT' : 'ABSENT_IN_HISTORICAL_SNAPSHOT')
    || !isDeepStrictEqual(row.strictEvidence, audit.strictEvidence);
});
record('all_rows_traceable_to_lineage_audit', badTraceRows.length === 0, badTraceRows.length ? { error: `bad trace rows: ${badTraceRows.slice(0, 5).map((row) => row.painEventId).join(',')}` } : {});
const inventoryByPainEventId = new Map((inventory.pains ?? []).map((row) => [row.painEventId, row]));
const badInventoryRows = rows.filter((row) => {
  const inventoryRow = inventoryByPainEventId.get(row.painEventId);
  if (!inventoryRow) return true;
  return row.source !== inventoryRow.source
    || row.severity !== (inventoryRow.severity ?? null)
    || row.origin !== (inventoryRow.origin ?? null)
    || row.hostKind !== inventoryRow.hostKind
    || row.createdAt !== inventoryRow.createdAt
    || row.diagnosisCategory !== (inventoryRow.chain?.painDiagnosis?.category ?? null)
    || JSON.stringify(row.pipelineOutcomeClasses ?? []) !== JSON.stringify(inventoryRow.categories ?? []);
});
record('inventory_derived_row_fields_match', badInventoryRows.length === 0, badInventoryRows.length ? { error: `bad inventory rows: ${badInventoryRows.slice(0, 5).map((row) => row.painEventId).join(',')}` } : {});

const expectedRowCounts = countBy(auditRows, classify);
record('classification_counts_65_30_8_3', sameCountMap(plan.historicalCandidateClassification?.rowCounts, expectedRowCounts)
  && expectedRowCounts.STRONG_LINEAGE === 65
  && expectedRowCounts.PARTIAL_EVIDENCE === 30
  && expectedRowCounts.MISSING_EVIDENCE === 8
  && expectedRowCounts.NOT_USABLE === 3,
  { detail: JSON.stringify(expectedRowCounts) });

record('source_group_count', groups.length === 32 && new Set(groups.map((group) => group.sourceGroupId)).size === 32, { detail: `groups=${groups.length}` });
record('remediation_queue_count', queue.length === 32 && new Set(queue.map((item) => item.queueId)).size === 32, { detail: `queue=${queue.length}` });

const rowsByGroup = new Map();
for (const row of rows) {
  if (!rowsByGroup.has(row.sourceGroupId)) rowsByGroup.set(row.sourceGroupId, []);
  rowsByGroup.get(row.sourceGroupId).push(row);
}
const badGroups = groups.filter((group) => {
  const groupRows = rowsByGroup.get(group.sourceGroupId) ?? [];
  const independent = auditGroupById.get(group.sourceGroupId)?.independent === true;
  const derived = deriveGroupFacts(groupRows, independent);
  return groupRows.length === 0
    || group.painCount !== groupRows.length
    || group.independent !== independent
    || !sameCountMap(group.classificationCounts, countBy(groupRows, (row) => row.classification))
    || group.priority !== derived.priority
    || group.novelStrongGroupBeyondFrozen !== derived.novel
    || group.strongLineageRows !== derived.strongLineageRows
    || group.strongLineageFrozenRows !== derived.strongLineageFrozenRows
    || group.strongLineageBeyondFrozenRows !== derived.strongLineageBeyondFrozenRows
    || group.requiresOwnerExpectationReview !== derived.requiresOwnerExpectationReview
    || group.requiresHostNativeCrossCheck !== derived.requiresHostNativeCrossCheck
    || group.recommendedNextAction !== derived.recommendedNextAction
    || !sameCountMap(group.missingEvidenceCounts, countArrayValues(groupRows, 'missingEvidence'))
    || !sameList(group.frozenSamples, [...new Set(groupRows.map((row) => row.frozenSampleId).filter(Boolean))].sort());
});
record('source_group_row_and_classification_consistency', badGroups.length === 0, badGroups.length ? { error: badGroups.slice(0, 5).map((group) => group.sourceGroupId).join(',') } : {});
record('queue_matches_source_groups', sameCountMap(countBy(queue, (item) => item.sourceGroupId), countBy(groups, (group) => group.sourceGroupId)));
const badQueueItems = queue.filter((item) => {
  const group = groups.find((candidate) => candidate.sourceGroupId === item.sourceGroupId);
  if (!group) return true;
  const expectedIncrementalD6 = group.priority !== 'C_NOT_USABLE_AS_INDEPENDENT_CASE';
  return item.priority !== group.priority
    || item.painCount !== group.painCount
    || item.strongLineageRows !== group.strongLineageRows
    || !sameList(item.frozenSamples, group.frozenSamples)
    || item.independentCaseCreditPotential !== (group.novelStrongGroupBeyondFrozen ? 1 : 0)
    || !sameCountMap(item.missingEvidenceCounts, group.missingEvidenceCounts)
    || item.requiresIncrementalD6 !== expectedIncrementalD6
    || item.requiresOwnerExpectationReview !== group.requiresOwnerExpectationReview
    || item.requiresHostNativeCrossCheck !== group.requiresHostNativeCrossCheck
    || item.nextAction !== group.recommendedNextAction;
});
record('queue_priority_counts_flags_and_actions_match_groups', badQueueItems.length === 0, badQueueItems.length ? { error: badQueueItems.slice(0, 5).map((item) => item.queueId).join(',') } : {});
const derivedNovelGroupIds = groups.filter((group) => {
  const groupRows = rowsByGroup.get(group.sourceGroupId) ?? [];
  return group.independent === true
    && groupRows.some((row) => row.classification === 'STRONG_LINEAGE' && !row.frozenSampleId)
    && !groupRows.some((row) => row.frozenSampleId);
}).map((group) => group.sourceGroupId);
const routeA = plan.routeAHistoricalRepair;
record('novel_group_independence_accounting', derivedNovelGroupIds.length === 11
  && plan.verifiedBaseline?.novelStrongLineageGroupsBeyondFrozen === 11
  && routeA?.maximumNovelIndependentGroupsVsFrozenScope === 11
  && sameList((routeA?.novelGroups ?? []).map((group) => group.sourceGroupId), derivedNovelGroupIds)
  && (routeA?.repeatDeviationNovelGroups ?? []).length === 2
  && routeA?.additionalIndependentGroupsBeyondIdentified21Ceiling === 0,
  { detail: `derived=${derivedNovelGroupIds.length}` });
const derivedFrozenStrongGroupIds = groups.filter((group) => group.frozenSamples.length > 0 && group.strongLineageFrozenRows > 0).map((group) => group.sourceGroupId);
const derivedEnrichmentGroupIds = groups.filter((group) => group.priority === 'A3_ENRICH_EXISTING_FROZEN_GROUP_NO_NEW_INDEPENDENCE').map((group) => group.sourceGroupId);
record('frozen_and_enrichment_group_accounting', derivedFrozenStrongGroupIds.length === 8
  && derivedEnrichmentGroupIds.length === 7
  && sameList(routeA?.frozenStrongLineageGroups, derivedFrozenStrongGroupIds)
  && sameList(routeA?.enrichmentGroupsWithoutNewIndependence, derivedEnrichmentGroupIds),
  { detail: `frozen=${derivedFrozenStrongGroupIds.length}, enrichment=${derivedEnrichmentGroupIds.length}` });

const strongGroupIds = new Set(rows.filter((row) => row.classification === 'STRONG_LINEAGE').map((row) => row.sourceGroupId));
record('strong_lineage_candidate_group_count', strongGroupIds.size === 21 && plan.verifiedBaseline?.strongLineageCandidateGroups === 21, { detail: `derived=${strongGroupIds.size}` });
record('strict_complete_events_zero', lineage.coreMetrics?.strictCompleteEvents === 0 && plan.verifiedBaseline?.strictCompleteBehaviorDeviationEvents === 0 && rows.every((row) => row.evidenceCompleteness?.strictComplete === false && row.strictEvidence?.strictCompleteEvent === false));
record('target_arithmetic', plan.targets?.target50?.requiredAdditionalRealIndependentGroups === 29
  && plan.targets?.target100?.requiredAdditionalRealIndependentGroups === 79
  && plan.routeAHistoricalRepair?.additionalIndependentGroupsBeyondIdentified21Ceiling === 0);

const d6 = plan.authorizationInventory?.pri1328;
record('d6_scope_metadata', d6?.decisionId === 'D6-b-20261201-PRI-1328'
  && d6?.purpose === 'phase1-historical-dataset-audit'
  && d6?.sampleRange === 'S01-S16'
  && d6?.expiresAt === '2026-12-08T23:59:59.000Z',
  { detail: d6 ? `${d6.decisionId}/${d6.purpose}/${d6.sampleRange}` : 'missing' });
record('r4_t7b_authorization_never_granted', rows.every((row) => row.r4T7bExpansionAuthorizationStatus === 'NOT_AUTHORIZED')
  && groups.every((group) => group.r4T7bExpansionAuthorizationStatus === 'NOT_AUTHORIZED')
  && queue.every((item) => item.r4T7bExpansionAuthorizationStatus === 'NOT_AUTHORIZED')
  && plan.authorizationInventory?.r4T7bExpansionAuthorizationStatus === 'NOT_AUTHORIZED');
let badHistoricalAuthorizationRows = [];
if (controlledAuthorizationEvidenceAvailable) {
  badHistoricalAuthorizationRows = rows.filter((row) => {
    const expected = expectedHistoricalAuditStatus(row.frozenSampleId);
    if (row.historicalAuditAuthorizationStatus !== expected) return true;
    if (row.probe && row.probe.historicalAuditAuthorizationStatus !== row.historicalAuditAuthorizationStatus) return true;
    if (expected === 'NOT_COVERED_BY_D6B') return row.historicalAuditAuthorization !== null;
    return row.historicalAuditAuthorization?.decisionId !== 'D6-b-20261201-PRI-1328'
      || row.historicalAuditAuthorization?.purpose !== 'phase1-historical-dataset-audit'
      || row.historicalAuditAuthorization?.sampleRange !== 'S01-S16'
      || row.historicalAuditAuthorization?.expiresAt !== '2026-12-08T23:59:59.000Z';
  });
}
record('historical_audit_authorization_scope', controlledAuthorizationEvidenceAvailable ? badHistoricalAuthorizationRows.length === 0 : null, badHistoricalAuthorizationRows.length ? { error: badHistoricalAuthorizationRows.slice(0, 5).map((row) => row.painEventId).join(',') } : { detail: controlledAuthorizationEvidenceAvailable ? 'validated against controlled D6/authorization records' : 'controlled authorization inputs unavailable; no authoritative fallback used' });
let badProbeRows = [];
let probeSummaryMatches = false;
if (controlledProbeInput.status === 'ok') {
  badProbeRows = rows.filter((row) => {
    const probeSample = row.frozenSampleId ? controlledProbeByCase.get(row.frozenSampleId) : null;
    if (!row.frozenSampleId) return row.probe !== null;
    if (!probeSample || !row.probe) return true;
    return !isDeepStrictEqual(row.probe.pathReadiness, probeSample.pathReadiness)
      || !isDeepStrictEqual(row.probe.problemCodes ?? [], (probeSample.problems ?? []).map((problem) => problem.code))
      || row.probe.expectationBasis !== (probeSample.expectationBasis ?? null)
      || row.probe.expectationDependsOnToolOutput !== (probeSample.expectationDependsOnToolOutput ?? null)
      || row.probe.completeness !== probeSample.completeness;
  });
  const summary = plan.authorizationInventory?.probeSummary;
  probeSummaryMatches = summary?.realDataProbe === (controlledProbe.realDataProbe?.status ?? null)
    && summary?.admissionStatus === controlledProbe.admissionStatus
    && summary?.integrityStatus === controlledProbe.integrityStatus
    && summary?.historicalAuditAuthorizationStatus === 'GRANTED_PHASE1_HISTORICAL_AUDIT_ONLY'
    && summary?.redactionStatus === controlledProbe.redactionStatus
    && isDeepStrictEqual(summary?.pathResults, controlledProbe.pathResults);
}
record('controlled_probe_contents_match_plan', controlledProbeInput.status === 'ok' ? badProbeRows.length === 0 && probeSummaryMatches : null, badProbeRows.length ? { error: `bad probe rows: ${badProbeRows.slice(0, 5).map((row) => row.painEventId).join(',')}` } : { detail: controlledProbeInput.status === 'ok' ? `probe rows validated; summary=${probeSummaryMatches}` : 'controlled probe report unavailable or invalid' });
let badEvidenceTaxonomyRows = [];
if (controlledProbeInput.status === 'ok') {
  badEvidenceTaxonomyRows = rows.filter((row) => {
    const audit = auditByPainEventId.get(row.painEventId);
    if (!audit) return true;
    const probeSample = row.frozenSampleId ? controlledProbeByCase.get(row.frozenSampleId) : null;
    return !isDeepStrictEqual(row.missingEvidence, expectedMissingEvidence(audit, probeSample))
      || !isDeepStrictEqual(row.unrecoverableHistoricalGaps, expectedUnrecoverableGaps(audit, probeSample))
      || !isDeepStrictEqual(row.potentiallySupplementableGaps, expectedSupplementableGaps(audit, probeSample));
  });
}
record('row_evidence_gap_taxonomy_derived', controlledProbeInput.status === 'ok' ? badEvidenceTaxonomyRows.length === 0 : null, badEvidenceTaxonomyRows.length ? { error: `bad evidence rows: ${badEvidenceTaxonomyRows.slice(0, 5).map((row) => row.painEventId).join(',')}` } : { detail: controlledProbeInput.status === 'ok' ? 'row gap arrays re-derived from lineage plus controlled probe' : 'controlled probe unavailable; taxonomy not authoritatively re-derived' });
record('gap_count_ledgers_match_rows', sameCountMap(plan.routeAHistoricalRepair?.missingReasonCounts, countArrayValues(rows, 'missingEvidence'))
  && sameCountMap(plan.routeAHistoricalRepair?.potentiallySupplementableCounts, countArrayValues(rows, 'potentiallySupplementableGaps'))
  && sameCountMap(plan.routeAHistoricalRepair?.unrecoverableHistoricalGapCounts, countArrayValues(rows, 'unrecoverableHistoricalGaps')));
const sentinelRows = rows.filter((row) => row.unrecoverableHistoricalGaps?.includes('SENTINEL_SESSION_IS_NOT_INDEPENDENT_SOURCE'));
record('sentinel_rows_have_no_actionable_supplementability', sentinelRows.length === 3
  && sentinelRows.every((row) => (row.potentiallySupplementableGaps ?? []).length === 0 && row.remediationPotential === 'NONE_CURRENTLY_DEFENSIBLE'),
  { detail: `sentinelRows=${sentinelRows.length}` });
const badCoverageEntries = [];
for (const group of groups) {
  const groupRows = rowsByGroup.get(group.sourceGroupId) ?? [];
  const authorizedCount = groupRows.filter((row) => row.historicalAuditAuthorizationStatus === 'GRANTED_PHASE1_HISTORICAL_AUDIT_ONLY').length;
  const expectedCoverage = authorizedCount > 0 ? 'COVERED_FROZEN_SAMPLE_ROWS_ONLY_NOT_GROUP_WIDE' : 'NOT_COVERED_BY_D6B';
  if (group.historicalAuditCoverageStatus !== expectedCoverage
    || group.historicalAuditAuthorizedRowCount !== authorizedCount
    || Object.prototype.hasOwnProperty.call(group, 'historicalAuditAuthorizationStatus')) {
    badCoverageEntries.push(`group:${group.sourceGroupId}`);
  }
}
for (const item of queue) {
  const group = groups.find((candidate) => candidate.sourceGroupId === item.sourceGroupId);
  if (!group
    || item.historicalAuditCoverageStatus !== group.historicalAuditCoverageStatus
    || item.historicalAuditAuthorizedRowCount !== group.historicalAuditAuthorizedRowCount
    || Object.prototype.hasOwnProperty.call(item, 'historicalAuditAuthorizationStatus')) {
    badCoverageEntries.push(`queue:${item.queueId ?? item.sourceGroupId}`);
  }
}
record('group_queue_historical_coverage_not_groupwide_authorization', badCoverageEntries.length === 0, badCoverageEntries.length ? { error: badCoverageEntries.slice(0, 5).join(',') } : {});
record('host_crosscheck_requires_incremental_d6', queue.every((item) => !item.requiresHostNativeCrossCheck || item.requiresIncrementalD6 === true));
const rq028 = queue.find((item) => item.queueId === 'RQ-028');
const rq029 = queue.find((item) => item.queueId === 'RQ-029');
record('rq028_rq029_host_crosscheck_incremental_d6_pinned', [rq028, rq029].every((item) => item?.requiresHostNativeCrossCheck === true && item?.requiresIncrementalD6 === true));
record('non_sentinel_remediation_requires_incremental_d6', queue.every((item) => item.priority === 'C_NOT_USABLE_AS_INDEPENDENT_CASE' ? item.requiresIncrementalD6 === false : item.requiresIncrementalD6 === true));
const sentinelQueue = queue.find((item) => item.sourceGroupId === 'sg-3072333d73ce');
record('sentinel_group_not_promoted', sentinelQueue?.priority === 'C_NOT_USABLE_AS_INDEPENDENT_CASE'
  && sentinelQueue?.independentCaseCreditPotential === 0
  && sentinelQueue?.requiresHostNativeCrossCheck === false
  && sentinelQueue?.requiresOwnerExpectationReview === false);
const ambiguousAuthorizationKeys = [];
walkKeys({ historicalCandidateClassification: plan.historicalCandidateClassification, remediationQueue: queue }, (key, _value, keyPath) => {
  if (key === 'authorizationStatus') ambiguousAuthorizationKeys.push(keyPath.join('.'));
});
record('ambiguous_authorization_status_removed', ambiguousAuthorizationKeys.length === 0, ambiguousAuthorizationKeys.length ? { error: ambiguousAuthorizationKeys.slice(0, 3).join(';') } : {});

const basis = plan.historicalEvidenceBasis;
record('historical_evidence_basis_matches_audit', basis?.snapshotFormality === lineage.snapshotAdmission?.formality
  && basis?.snapshotStatus === lineage.snapshotAdmission?.status
  && basis?.snapshotMode === lineage.snapshotAdmission?.mode
  && basis?.consistencyStatus === lineage.snapshotAdmission?.consistencyStatus
  && basis?.manifestPresent === lineage.blobCoverage?.manifestPresent
  && basis?.admissionProbeBinding === lineage.evidenceAvailability?.expectationProbe?.binding
  && basis?.snapshotFormality === 'NOT_FORMAL'
  && basis?.snapshotStatus === 'DEGRADED'
  && basis?.snapshotMode === 'LEGACY_FORENSIC'
  && basis?.consistencyStatus === 'UNPROVEN'
  && basis?.manifestPresent === false
  && basis?.admissionProbeBinding === 'UNBOUND_SNAPSHOT_MANIFEST_MISSING');
record('evidence_tier_not_elevated', basis?.formalResearchAdmissionStatus === 'NOT_FORMALLY_ADMITTED'
  && rows.every((row) => row.formalResearchAdmissionStatus === 'NOT_FORMALLY_ADMITTED')
  && groups.every((group) => group.formalResearchAdmissionStatus === 'NOT_FORMALLY_ADMITTED'));
record('markdown_exists', markdown !== null, { detail: path.relative(root, markdownPath) });
const requiredMarkdownFacts = [
  'PREPARATION_COMPLETE_T7B_NOT_STARTED',
  '| 历史 Pain rows | 106 |',
  '| Strong-lineage candidate rows | 65 |',
  '| 保守独立研究来源组 | 21 |',
  '| 冻结集外新增独立来源组 | 11 |',
  '| Strict complete behavior-deviation events | 0 / 106 |',
  '到 50 还需 **29 个新增真实独立来源组**；到 100 还需 **79 个**',
  'r4T7bExpansionAuthorizationStatus 均为 NOT_AUTHORIZED',
  'historicalAuditCoverageStatus',
  'NOT_FORMALLY_ADMITTED',
];
const missingMarkdownFacts = requiredMarkdownFacts.filter((fact) => !markdown?.includes(fact));
record('markdown_contains_core_facts', markdown !== null && missingMarkdownFacts.length === 0, missingMarkdownFacts.length ? { error: `missing markdown facts: ${missingMarkdownFacts.slice(0, 3).join(';')}` } : {});

const groupStats = [...rowsByGroup.entries()].map(([sourceGroupId, groupRows]) => ({
  sourceGroupId,
  countsTotal: groupRows.length,
  counts: countBy(groupRows, (row) => row.classification),
}));
const expectedContainingPartial = groupStats.filter((group) => (group.counts.PARTIAL_EVIDENCE ?? 0) > 0).map((group) => group.sourceGroupId).sort();
const expectedPartialOnly = groupStats.filter((group) => (group.counts.PARTIAL_EVIDENCE ?? 0) === group.countsTotal && (group.countsTotal ?? 0) > 0).map((group) => group.sourceGroupId).sort();
const expectedStrongPartialMixed = groupStats.filter((group) => (group.counts.PARTIAL_EVIDENCE ?? 0) > 0 && (group.counts.STRONG_LINEAGE ?? 0) > 0).map((group) => group.sourceGroupId).sort();
record('partial_evidence_group_semantics', sameList(plan.routeAHistoricalRepair?.groupsContainingPartialEvidence, expectedContainingPartial)
  && sameList(plan.routeAHistoricalRepair?.partialOnlyGroups, expectedPartialOnly)
  && sameList(plan.routeAHistoricalRepair?.strongPartialMixedGroups, expectedStrongPartialMixed)
  && expectedContainingPartial.length === 6
  && expectedPartialOnly.length === 3,
  { detail: `containing=${expectedContainingPartial.length}, partialOnly=${expectedPartialOnly.length}, mixed=${expectedStrongPartialMixed.length}` });
const expectedContainingMissing = groupStats.filter((group) => (group.counts.MISSING_EVIDENCE ?? 0) > 0).map((group) => group.sourceGroupId).sort();
const expectedMissingOnly = groupStats.filter((group) => (group.counts.MISSING_EVIDENCE ?? 0) === group.countsTotal && group.countsTotal > 0).map((group) => group.sourceGroupId).sort();
record('missing_evidence_group_semantics', sameList(plan.routeAHistoricalRepair?.groupsContainingMissingEvidence, expectedContainingMissing)
  && sameList(plan.routeAHistoricalRepair?.missingOnlyGroups, expectedMissingOnly)
  && expectedContainingMissing.length === 7
  && expectedMissingOnly.length === 7,
  { detail: `containing=${expectedContainingMissing.length}, missingOnly=${expectedMissingOnly.length}` });

const exposedIdentifierKeys = [];
const forbiddenIdentifierKeys = new Set(['sessionId', 'session_id', 'canonicalPainId', 'canonical_pain_id', 'painId', 'pain_id', 'runtimeTaskId', 'runtime_task_id']);
const identifierValuePattern = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|anon-[0-9a-f]+|pain_host_|manual_\d+|diagnosis_manual_)/i;
walkKeys(plan, (key, value, keyPath) => {
  if (forbiddenIdentifierKeys.has(key)) exposedIdentifierKeys.push(`key:${keyPath.join('.')}`);
  if (typeof value === 'string' && identifierValuePattern.test(value)) exposedIdentifierKeys.push(`value:${keyPath.join('.')}`);
});
const markdownIdentifierHits = markdown?.match(identifierValuePattern) ?? null;
if (markdownIdentifierHits) exposedIdentifierKeys.push('markdown:value-pattern');
record('identifier_minimization', exposedIdentifierKeys.length === 0, exposedIdentifierKeys.length ? { error: exposedIdentifierKeys.slice(0, 3).join(';') } : {});
const sensitiveKeys = [];
walkKeys(plan, (key, _value, keyPath) => {
  if (['text', 'rawText', 'sanitizedText', 'rootCause', 'rationale'].includes(key)) sensitiveKeys.push(keyPath.join('.'));
});
record('no_raw_conversation_or_sensitive_rationale_keys', sensitiveKeys.length === 0, sensitiveKeys.length ? { error: sensitiveKeys.slice(0, 3).join(';') } : {});

finish();
