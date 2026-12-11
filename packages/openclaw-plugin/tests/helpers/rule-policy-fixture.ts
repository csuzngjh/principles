/** RulePolicyV2 fixtures for OpenClaw production-gate integration tests. */
import {
  SqliteActivationStateStore,
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
  type SqliteConnection,
} from '@principles/core/runtime';
import type { RulePolicyV2 } from '@principles/core/runtime/internalization/rule-policy-gate';

export type PolicyActivationAction = 'code_tool_hook_live_activate' | 'code_tool_hook_shadow_activate' | 'code_tool_hook_challenger_activate';

export interface PolicyEnforcementSeed {
  start: 'observe' | 'remind' | 'block';
  escalateAfterReminders: number | null;
  waiverQuota: number;
}

export interface RulePolicySeed {
  ruleId: string;
  principleId?: string;
  artifactId?: string;
  activationId?: string;
  action?: PolicyActivationAction;
  enforcement?: PolicyEnforcementSeed;
  trigger?: RulePolicyV2['trigger'];
  appliesTo?: readonly string[];
  label?: string;
  /** Uses the artifact id as targetRef when false; production fixtures normally use impl://<ruleId>. */
  targetRef?: string;
  /** Lineage artifact ids stored in the pi_artifacts column; defaults to empty. */
  lineageArtifactIds?: readonly string[];
  /** Skips the Owner activation decision, intentionally producing a digest-unbound policy. */
  omitApproval?: boolean;
}

export const BLOCK_ENFORCEMENT: PolicyEnforcementSeed = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 };

function testCase(id: string, origin: 'source' | 'positive' | 'negative', expectation: 'trigger' | 'no_trigger') {
  return { id, origin, description: id, facts: {}, expect: expectation };
}

/** Minimal valid policy artifact content. The Owner decision, not this suggestion, controls enforcement. */
export function rulePolicyArtifactContent(seed: RulePolicySeed): Record<string, unknown> {
  const ruleId = seed.ruleId;
  const principleId = seed.principleId ?? `P_${ruleId}`;
  return {
    ruleId,
    ruleLineageId: `lineage-${ruleId}`,
    rulePolicy: {
      version: 2,
      principleId,
      appliesTo: seed.appliesTo ?? ['write'],
      trigger: seed.trigger ?? { fact: 'action.isSensitivePath' },
      obligation: {
        label: seed.label ?? `POLICY_FIXTURE_BLOCK_${ruleId}`,
        acts: ['verify'],
        customChecks: [],
        freshAfter: 'session',
        scope: { enforce: false },
        requireEvidenceCrossCheck: false,
      },
      suggestedEnforcement: BLOCK_ENFORCEMENT,
      extraExemptPrefixes: [],
      messages: { why: 'This fixture policy protects the tested behavior.' },
      tests: [
        testCase('source-case', 'source', 'trigger'),
        testCase('positive-one', 'positive', 'trigger'),
        testCase('positive-two', 'positive', 'trigger'),
        testCase('negative-one', 'negative', 'no_trigger'),
        testCase('negative-two', 'negative', 'no_trigger'),
      ],
    },
    factCatalogVersion: 1,
    actRegistryVersion: 1,
  };
}

function insertArtifact(connection: SqliteConnection, row: PiArtifactRow): void {
  connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
}

function artifactRow(seed: Required<Pick<RulePolicySeed, 'ruleId' | 'principleId' | 'artifactId'>>, contentJson: string, now: string, lineageArtifactIds: readonly string[] = []): PiArtifactRow {
  return {
    artifact_id: seed.artifactId,
    artifact_kind: 'rule',
    source_task_id: `task-${seed.artifactId}`,
    source_principle_id: seed.principleId,
    source_rule_id: seed.ruleId,
    lineage_artifact_ids: JSON.stringify(lineageArtifactIds),
    validation_status: 'validated',
    content_json: contentJson,
    created_at: now,
    updated_at: now,
  };
}

/** Records the Owner digest/enforcement decision required before the production gate will judge a policy. */
export function recordPolicyOwnerDecision(connection: SqliteConnection, input: {
  activationId: string;
  artifactId: string;
  enforcement?: PolicyEnforcementSeed;
  decision?: 'promote_live' | 'continue_observing' | 'recover_to_shadow';
}): void {
  const row: unknown = connection.getDb().prepare(`
    SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
           lineage_artifact_ids, validation_status, content_json, created_at, updated_at
    FROM pi_artifacts WHERE artifact_id = ?
  `).get(input.artifactId);
  if (typeof row !== 'object' || row === null) throw new Error(`missing pi_artifacts row ${input.artifactId}`);
  const digest = computeArtifactDigest(mapPiArtifactRow(row as PiArtifactRow));
  const enforcement = input.enforcement ?? BLOCK_ENFORCEMENT;
  connection.getDb().prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-test', 'console_token', 'cred-test', 'test_policy_gate', ?)
  `).run(
    `dec-${input.activationId}`,
    input.activationId,
    input.artifactId,
    digest,
    JSON.stringify(enforcement),
    input.decision ?? (input.activationId.includes('shadow') ? 'continue_observing' : 'promote_live'),
    new Date().toISOString(),
  );
}

/** Arms a valid RulePolicyV2 through the same rows the production gate reads. */
export async function seedRulePolicy(connection: SqliteConnection, seed: RulePolicySeed): Promise<{ artifactId: string; activationId: string; content: Record<string, unknown> }> {
  const artifactId = seed.artifactId ?? `art-${seed.ruleId}`;
  const activationId = seed.activationId ?? `act-${seed.ruleId}`;
  const principleId = seed.principleId ?? `P_${seed.ruleId}`;
  const now = new Date().toISOString();
  const content = rulePolicyArtifactContent({ ...seed, principleId });
  const row = artifactRow({ ruleId: seed.ruleId, principleId, artifactId }, JSON.stringify(content), now, seed.lineageArtifactIds ?? []);
  insertArtifact(connection, row);
  const action = seed.action ?? 'code_tool_hook_live_activate';
  await new SqliteActivationStateStore(connection).recordActivation({
    activationId,
    idempotencyKey: `${artifactId}::code_tool_hook`,
    artifactId,
    channel: 'code_tool_hook',
    action,
    targetRef: seed.targetRef ?? `impl://${seed.ruleId}`,
    activatedAt: now,
    deactivatedAt: null,
  });
  if (seed.omitApproval !== true) {
    recordPolicyOwnerDecision(connection, {
      activationId,
      artifactId,
      ...(seed.enforcement !== undefined ? { enforcement: seed.enforcement } : {}),
      decision: action === 'code_tool_hook_shadow_activate' ? 'continue_observing' : 'promote_live',
    });
  }
  return { artifactId, activationId, content };
}
