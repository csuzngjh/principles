/** Shared RulePolicyV2 SQLite fixture builders for host-adapter production tests. */
import {
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
  type SqliteConnection,
} from '@principles/core/runtime';
import type { RulePolicyV2 } from '@principles/core/runtime/internalization/rule-policy-gate';

export interface PolicyFixtureSeed {
  ruleId: string;
  principleId: string;
  label: string;
  /** Project-relative path keys that must trigger. */
  targetKeys: readonly string[];
  appliesTo?: readonly string[];
  trigger?: RulePolicyV2['trigger'];
}

export const POLICY_BLOCK_ENFORCEMENT = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } as const;

function policyTest(id: string, origin: 'source' | 'positive' | 'negative', targets: readonly string[], expect: 'trigger' | 'no_trigger') {
  return {
    id,
    origin,
    description: id,
    facts: { 'action.targets': targets },
    expect,
  };
}

/** Minimal valid RulePolicyV2 artifact envelope used only by test fixtures. */
export function rulePolicyArtifactContent(seed: PolicyFixtureSeed): Record<string, unknown> {
  const target = seed.targetKeys[0] ?? 'protected.txt';
  return {
    ruleId: seed.ruleId,
    ruleLineageId: `lineage-${seed.ruleId}`,
    rulePolicy: {
      version: 2,
      principleId: seed.principleId,
      appliesTo: seed.appliesTo ?? ['write'],
      trigger: seed.trigger ?? {
        anyUnder: { fact: 'action.targets' },
        prefixes: seed.targetKeys,
      },
      obligation: {
        label: seed.label,
        acts: ['verify'],
        customChecks: [],
        freshAfter: 'session',
        scope: { enforce: false },
        requireEvidenceCrossCheck: false,
      },
      suggestedEnforcement: POLICY_BLOCK_ENFORCEMENT,
      extraExemptPrefixes: [],
      messages: { why: 'This test policy protects the declared fixture targets.' },
      tests: [
        policyTest('source-case', 'source', [target], 'trigger'),
        policyTest('positive-one', 'positive', [target], 'trigger'),
        policyTest('positive-two', 'positive', [target], 'trigger'),
        policyTest('negative-one', 'negative', [], 'no_trigger'),
        policyTest('negative-two', 'negative', ['safe.txt'], 'no_trigger'),
      ],
    },
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId: seed.ruleId, versionSequence: 1, ruleLineageId: `lineage-${seed.ruleId}` },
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
          results: [
            { id: 'source-case', origin: 'source', expected: 'trigger', actual: 'true', pass: true, unknownFactIds: [] },
            { id: 'positive-one', origin: 'positive', expected: 'trigger', actual: 'true', pass: true, unknownFactIds: [] },
            { id: 'positive-two', origin: 'positive', expected: 'trigger', actual: 'true', pass: true, unknownFactIds: [] },
            { id: 'negative-one', origin: 'negative', expected: 'no_trigger', actual: 'false', pass: true, unknownFactIds: [] },
            { id: 'negative-two', origin: 'negative', expected: 'no_trigger', actual: 'false', pass: true, unknownFactIds: [] },
          ],
        },
        matrixFailures: [],
        replay: {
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
          simulatedEnforcement: POLICY_BLOCK_ENFORCEMENT,
          simulatedEnforcementSource: 'suggested',
          firstTriggers: [],
          samples: [],
        },
      },
    },
  };
}

/** Records the Owner digest/enforcement decision the production gate requires for a policy activation. */
export function recordPolicyOwnerDecision(connection: SqliteConnection, input: {
  artifactId: string;
  activationId: string;
  action: 'code_tool_hook_live_activate' | 'code_tool_hook_shadow_activate';
  enforcement?: Record<string, unknown>;
}): void {
  const row: unknown = connection.getDb().prepare(`
    SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
           lineage_artifact_ids, validation_status, content_json, created_at, updated_at
    FROM pi_artifacts WHERE artifact_id = ?
  `).get(input.artifactId);
  if (typeof row !== 'object' || row === null) throw new Error(`missing pi_artifacts row ${input.artifactId}`);
  const digest = computeArtifactDigest(mapPiArtifactRow(row as PiArtifactRow));
  connection.getDb().prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-test', 'console_token', 'cred-test', 'test_policy_fixture', ?)
  `).run(
    `dec-${input.activationId}`,
    input.activationId,
    input.artifactId,
    digest,
    JSON.stringify(input.enforcement ?? POLICY_BLOCK_ENFORCEMENT),
    input.action === 'code_tool_hook_shadow_activate' ? 'continue_observing' : 'promote_live',
    new Date().toISOString(),
  );
}

export function isRulePolicyArtifactContent(content: object): boolean {
  return Object.hasOwn(content, 'rulePolicy');
}
