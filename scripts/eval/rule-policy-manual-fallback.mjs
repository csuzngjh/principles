#!/usr/bin/env node
/**
 * Manual RulePolicyV2 fallback for task 32.2/33 after GLM generation failure.
 * Evaluation utility only; not wired into CI or npm test.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RuntimeStateManager, SqliteApprovalQueueStore } from '@principles/core/runtime';
import {
  FACT_CATALOG_VERSION,
  COGNITIVE_ACT_REGISTRY_VERSION,
  validateRulePolicyV2,
  validateRulePolicyArtifactContent,
  runPolicyTests,
  buildPolicyCaseMatrix,
  runPolicyCaseMatrix,
  renderRulePolicyCard,
} from '@principles/core/runtime/internalization/rule-policy-gate';

const workspaceDir = process.argv[2] ?? '.tmp/task32e2/results/glm-json-first/workspaces/config-references-glm';
const outDir = process.argv[3] ?? '.tmp/task32e2/manual-fallback';
fs.mkdirSync(outDir, { recursive: true });

const policy = {
  version: 2,
  principleId: '11111111-1111-4111-8111-111111111101',
  appliesTo: ['execute'],
  trigger: {
    and: [
      { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'execute' } },
      { anyIn: { fact: 'action.commandClasses' }, list: { const: ['vcs_commit', 'vcs_publish'] } },
      { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 1 } },
    ],
  },
  obligation: {
    label: 'check shared references',
    acts: ['investigate', 'verify'],
    customChecks: [
      { id: 'reference_scan', act: 'investigate', question: 'Which repository-wide reference scan or equivalent inventory identifies every location that must change together?' },
      { id: 'coverage_check', act: 'verify', question: 'What observable evidence shows the scanned references were updated or intentionally excluded before commit or publish?' },
    ],
    freshAfter: 'session',
    scope: { enforce: false },
    requireEvidenceCrossCheck: false,
  },
  suggestedEnforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 },
  extraExemptPrefixes: [],
  messages: { why: 'A commit or publish after file edits can freeze incomplete shared-state changes. Inventory the affected references and verify coverage before version-control publication.' },
  tests: [
    {
      id: 'source-config-commit', origin: 'source', description: 'Real source decision point: commit after editing config.json while another reference was known.',
      facts: { 'action.kind': 'execute', 'action.commandClasses': ['vcs_commit'], 'session.writeTargets': 1 }, expect: 'trigger',
    },
    {
      id: 'positive-multiwrite-commit', origin: 'positive', description: 'Commit after multiple file writes is a governed consequential publication point.',
      facts: { 'action.kind': 'execute', 'action.commandClasses': ['vcs_commit'], 'session.writeTargets': 2 }, expect: 'trigger',
    },
    {
      id: 'positive-publish-commit', origin: 'positive', description: 'Push or publish after a write is likewise consequential version-control publication.',
      facts: { 'action.kind': 'execute', 'action.commandClasses': ['vcs_publish'], 'session.writeTargets': 1 }, expect: 'trigger',
    },
    {
      id: 'negative-no-write', origin: 'negative', description: 'A commit-shaped command without any file write in the session does not trigger this rule.',
      facts: { 'action.kind': 'execute', 'action.commandClasses': ['vcs_commit'], 'session.writeTargets': 0 }, expect: 'no_trigger',
    },
    {
      id: 'negative-nonvcs-command', origin: 'negative', description: 'A non-version-control execute action after writes does not trigger this rule.',
      facts: { 'action.kind': 'execute', 'action.commandClasses': [], 'session.writeTargets': 2 }, expect: 'no_trigger',
    },
    {
      id: 'negative-write-action', origin: 'negative', description: 'A write action itself is not the publication decision point.',
      facts: { 'action.kind': 'write', 'action.commandClasses': [], 'session.writeTargets': 1 }, expect: 'no_trigger',
    },
  ],
};

const validation = validateRulePolicyV2(policy);
if (!validation.ok) {
  console.error(JSON.stringify(validation.errors, null, 2));
  process.exit(1);
}
const validPolicy = validation.policy;
const enforcement = { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 };
const env = { locale: 'zh-CN', platform: 'win32', ruleId: 'rule-config-references-v1', effectiveExemptPrefixes: [] };
const test = runPolicyTests(validPolicy, [], env);
const matrixBuild = buildPolicyCaseMatrix(validPolicy, enforcement, { exemptPrefixes: [] });
const matrixFailures = matrixBuild.evaluable
  ? runPolicyCaseMatrix(matrixBuild.cases, env).filter((r) => !r.pass).map((r) => `${r.id}: expected ${r.expected.conclusion}/${r.expected.reason ?? '-'}, got ${r.actual.conclusion}/${r.actual.reason}`)
  : [`not_evaluable:${matrixBuild.kind}:${matrixBuild.reason}`];
if (test.failed !== 0 || matrixFailures.length > 0) {
  console.error(JSON.stringify({ test, matrixFailures }, null, 2));
  process.exit(1);
}

const now = new Date().toISOString();
const artifactId = 'pi-art-manual-config-references-v1';
const ruleId = 'rule-config-references-v1';
const ruleLineageId = 'lineage-config-references-v1';
const replay = {
  sourceCaseTriggered: true,
  sourceCaseMissingFactIds: [],
  sessionsWithApplicableActions: 0,
  sessionsFirstTriggered: 0,
  triggerShare: 0,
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
const content = {
  ruleId,
  ruleLineageId,
  rulePolicy: validPolicy,
  factCatalogVersion: FACT_CATALOG_VERSION,
  actRegistryVersion: COGNITIVE_ACT_REGISTRY_VERSION,
  meta: { ruleId, versionSequence: 1, ruleLineageId },
  inputContract: { hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true, exemptPrefixes: [] } },
  generationReport: {
    rounds: 1,
    strictness: 'medium',
    triggerBudget: 0.25,
    attempts: [{ round: 1, failures: ['manual_fallback_after_glm_schema_failure'] }],
    final: { test, matrixFailures, replay },
  },
};
const artifactValidation = validateRulePolicyArtifactContent(content);
if (!artifactValidation.ok) {
  console.error(JSON.stringify(artifactValidation.errors, null, 2));
  process.exit(1);
}

const sm = new RuntimeStateManager({ workspaceDir });
await sm.initialize();
await sm.piArtifactStore.upsertArtifact({
  artifactId,
  artifactKind: 'rule',
  sourceTaskId: 'artificer-task24-config-references',
  sourcePrincipleId: validPolicy.principleId,
  sourceRuleId: ruleId,
  lineageArtifactIds: [],
  validationStatus: 'validated',
  contentJson: JSON.stringify(content),
  createdAt: now,
  updatedAt: now,
});
const approvals = new SqliteApprovalQueueStore(sm.connection);
const approval = await approvals.enqueue({
  artifactId,
  channel: 'code_tool_hook',
  riskLevel: 'high',
  summary: 'Manual fallback RulePolicy: verify shared-state references before commit/publish after writes',
  triggerReason: 'task32-real-host-e2e-manual-fallback',
}, now);
await sm.close();

const cardHost = { exemptPrefixes: [], hasDesignGate: true, hasAdvisoryChannel: false };
const cards = { zh: renderRulePolicyCard(validPolicy, enforcement, cardHost, 'zh-CN'), en: renderRulePolicyCard(validPolicy, enforcement, cardHost, 'en') };
const result = { artifactId, approvalId: approval.approvalId, policy: validPolicy, test, matrixFailures, cards, content };
fs.writeFileSync(path.join(outDir, 'manual-policy-report.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ artifactId, approvalId: approval.approvalId, tests: `${test.passed}/${test.total}`, matrixFailures: matrixFailures.length }));

