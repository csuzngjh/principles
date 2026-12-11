/** RulePolicyV2 SQLite fixture helpers for development probes (CJS; no monorepo TS runtime). */
'use strict';

const { computeArtifactDigest, mapPiArtifactRow } = require('@principles/core/runtime');

const POLICY_BLOCK_ENFORCEMENT = Object.freeze({ start: 'block', escalateAfterReminders: null, waiverQuota: 1 });

function policyTest(id, origin, targets, expectation) {
  return {
    id,
    origin,
    description: id,
    facts: { 'action.targets': targets },
    expect: expectation,
  };
}

function replayReport(enforcement) {
  return {
    sourceCaseTriggered: true,
    sourceCaseMissingFactIds: [],
    sessionsWithApplicableActions: 0,
    sessionsFirstTriggered: 0,
    triggerShare: 0,
    judgementTriggerShare: 0,
    judgementTriggerApplicableJudgements: 0,
    judgementTriggerTriggeredJudgements: 0,
    judgementTriggerExcludedSessions: 0,
    judgementTriggerBasis: 'including_source_session',
    judgementTriggerBudgetShare: 0,
    judgementTriggerBudgetApplicableJudgements: 0,
    judgementTriggerBudgetTriggeredJudgements: 0,
    unknownShare: 0,
    targetUnprovenShare: 0,
    applicableJudgements: 0,
    unknownJudgements: 0,
    targetUnprovenJudgements: 0,
    simulatedEnforcement: enforcement,
    simulatedEnforcementSource: 'suggested',
    firstTriggers: [],
    samples: [],
  };
}

/** Minimal but schema-valid RulePolicyV2 artifact envelope for probe fixtures. */
function rulePolicyArtifactContent(input) {
  const target = input.targetKeys[0] || 'protected.txt';
  const tests = [
    ['source-case', 'source', [target], 'trigger'],
    ['positive-one', 'positive', [target], 'trigger'],
    ['positive-two', 'positive', [target], 'trigger'],
    ['negative-one', 'negative', [], 'no_trigger'],
    ['negative-two', 'negative', ['safe.txt'], 'no_trigger'],
  ];
  return {
    ruleId: input.ruleId,
    ruleLineageId: `lineage-${input.ruleId}`,
    rulePolicy: {
      version: 2,
      principleId: input.principleId,
      appliesTo: input.appliesTo || ['write'],
      trigger: input.trigger || { anyUnder: { fact: 'action.targets' }, prefixes: input.targetKeys },
      obligation: {
        label: input.label,
        acts: ['verify'],
        customChecks: [],
        freshAfter: 'session',
        scope: { enforce: false },
        requireEvidenceCrossCheck: false,
      },
      suggestedEnforcement: POLICY_BLOCK_ENFORCEMENT,
      extraExemptPrefixes: [],
      messages: { why: 'Development probe fixture policy.' },
      tests: tests.map(([id, origin, targets, expectation]) => policyTest(id, origin, targets, expectation)),
    },
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId: input.ruleId, versionSequence: 1, ruleLineageId: `lineage-${input.ruleId}` },
    inputContract: { hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true, exemptPrefixes: [] } },
    generationReport: {
      rounds: 1,
      strictness: 'medium',
      triggerBudget: 0.25,
      attempts: [{ round: 1, failures: [] }],
      final: {
        test: {
          total: 5,
          passed: 5,
          failed: 0,
          results: tests.map(([id, origin, targets, expectation]) => ({
            id,
            origin,
            expected: expectation,
            actual: expectation === 'trigger' ? 'true' : 'false',
            pass: true,
            unknownFactIds: [],
          })),
        },
        matrixFailures: [],
        replay: replayReport(POLICY_BLOCK_ENFORCEMENT),
      },
    },
  };
}

/** Record the Owner digest/enforcement decision required by the production RulePolicy gate. */
function recordPolicyOwnerDecision(connection, input) {
  const row = connection.getDb().prepare(`
    SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
           lineage_artifact_ids, validation_status, content_json, created_at, updated_at
    FROM pi_artifacts WHERE artifact_id = ?
  `).get(input.artifactId);
  if (!row) throw new Error(`missing pi_artifacts row ${input.artifactId}`);
  const digest = computeArtifactDigest(mapPiArtifactRow(row));
  connection.getDb().prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-probe', 'console_token', 'cred-probe', 'probe_policy_fixture', ?)
  `).run(
    `dec-${input.activationId}`,
    input.activationId,
    input.artifactId,
    digest,
    JSON.stringify(input.enforcement || POLICY_BLOCK_ENFORCEMENT),
    input.action === 'code_tool_hook_shadow_activate' ? 'continue_observing' : 'promote_live',
    new Date().toISOString(),
  );
}

module.exports = {
  POLICY_BLOCK_ENFORCEMENT,
  rulePolicyArtifactContent,
  recordPolicyOwnerDecision,
};
