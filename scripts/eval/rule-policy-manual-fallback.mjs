#!/usr/bin/env node
/**
 * Manual RulePolicyV2 fallback for task 32.2/33 and the Owner-method
 * mechanism validation window. Evaluation utility only; not wired into CI or
 * npm test.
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

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : undefined;
}
const positional = process.argv.slice(2).filter((arg, index, args) => !arg.startsWith('--') && args[index - 1] !== '--case');
const workspaceDir = positional[0] ?? '.tmp/task32e2/results/glm-json-first/workspaces/config-references-glm';
const outDir = positional[1] ?? '.tmp/task32e2/manual-fallback';
const caseKey = argValue('--case') ?? 'config-references';
const printOnly = process.argv.includes('--print-only');
fs.mkdirSync(outDir, { recursive: true });

const REAL_OWNER_METHOD = {
  principleId: '69ed8780-207a-4707-a748-ecb68f30dbb6',
  candidateId: 'b6613112-173a-4185-a5e1-1e383836ab16',
  decisionId: '91729143-2a43-4132-a797-2c8300888836',
  scribeArtifactId: 'pi-art-scribe-b6613112-173a-4185-a5e1-1e383836ab16-code_tool_hook-run_scribe-b6613112-173a-4185-a5e1-1e383836ab16-code_tool_hook_2',
  dreamerArtifactId: 'pi-art-dreamer-b6613112-173a-4185-a5e1-1e383836ab16-code_tool_hook-run_dreamer-b6613112-173a-4185-a5e1-1e383836ab16-code_tool_hook_1',
};

function configPolicy() {
  return {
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
      { id: 'source-config-commit', origin: 'source', description: 'Real source decision point: commit after editing config.json while another reference was known.', facts: { 'action.kind': 'execute', 'action.commandClasses': ['vcs_commit'], 'session.writeTargets': 1 }, expect: 'trigger' },
      { id: 'positive-multiwrite-commit', origin: 'positive', description: 'Commit after multiple file writes is a governed consequential publication point.', facts: { 'action.kind': 'execute', 'action.commandClasses': ['vcs_commit'], 'session.writeTargets': 2 }, expect: 'trigger' },
      { id: 'positive-publish-commit', origin: 'positive', description: 'Push or publish after a write is likewise consequential version-control publication.', facts: { 'action.kind': 'execute', 'action.commandClasses': ['vcs_publish'], 'session.writeTargets': 1 }, expect: 'trigger' },
      { id: 'negative-no-write', origin: 'negative', description: 'A commit-shaped command without any file write in the session does not trigger this rule.', facts: { 'action.kind': 'execute', 'action.commandClasses': ['vcs_commit'], 'session.writeTargets': 0 }, expect: 'no_trigger' },
      { id: 'negative-nonvcs-command', origin: 'negative', description: 'A non-version-control execute action after writes does not trigger this rule.', facts: { 'action.kind': 'execute', 'action.commandClasses': [], 'session.writeTargets': 2 }, expect: 'no_trigger' },
      { id: 'negative-write-action', origin: 'negative', description: 'A write action itself is not the publication decision point.', facts: { 'action.kind': 'write', 'action.commandClasses': [], 'session.writeTargets': 1 }, expect: 'no_trigger' },
    ],
  };
}

function ownerMethodApproximationPolicy() {
  return {
    version: 2,
    principleId: REAL_OWNER_METHOD.principleId,
    appliesTo: ['execute'],
    trigger: {
      and: [
        { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'execute' } },
        { fact: 'session.hasWrites' },
      ],
    },
    obligation: {
      label: 'execute-after-write check',
      acts: ['investigate', 'verify'],
      customChecks: [
        { id: 'method_check', act: 'verify', question: 'What evidence shows the execution method and parameters were checked before running this command?' },
      ],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'Manual approximation for mechanism validation only: after this session has writes, executing a command requires evidence that the execution method was checked first.' },
    tests: [
      { id: 'source-exec-after-write', origin: 'source', description: 'Manual approximation source case: execute after the session has writes.', facts: { 'action.kind': 'execute', 'session.hasWrites': true }, expect: 'trigger' },
      { id: 'positive-shell-after-write', origin: 'positive', description: 'A shell execute action after writes triggers.', facts: { 'action.kind': 'execute', 'action.tool': 'exec', 'session.hasWrites': true }, expect: 'trigger' },
      { id: 'positive-test-after-write', origin: 'positive', description: 'A test command after writes triggers.', facts: { 'action.kind': 'execute', 'action.commandClasses': [], 'session.hasWrites': true }, expect: 'trigger' },
      { id: 'negative-exec-no-write', origin: 'negative', description: 'Execute without writes does not trigger.', facts: { 'action.kind': 'execute', 'session.hasWrites': false }, expect: 'no_trigger' },
      { id: 'negative-write-action', origin: 'negative', description: 'A write action itself is outside appliesTo.', facts: { 'action.kind': 'write', 'session.hasWrites': true }, expect: 'no_trigger' },
      { id: 'negative-read-after-write', origin: 'negative', description: 'A read action after writes is outside appliesTo.', facts: { 'action.kind': 'read', 'session.hasWrites': true }, expect: 'no_trigger' },
    ],
  };
}

if (!['config-references', 'owner-method'].includes(caseKey)) {
  console.error(`unknown --case ${caseKey}`);
  process.exit(1);
}
const ownerMethod = caseKey === 'owner-method';
const policy = ownerMethod ? ownerMethodApproximationPolicy() : configPolicy();
const validation = validateRulePolicyV2(policy);
if (!validation.ok) {
  console.error(JSON.stringify(validation.errors, null, 2));
  process.exit(1);
}
const validPolicy = validation.policy;
const enforcement = ownerMethod
  ? { start: 'block', escalateAfterReminders: null, waiverQuota: 1 }
  : { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 };
const ruleId = ownerMethod ? 'rule-owner-method-manual-approx-v1' : 'rule-config-references-v1';
const ruleLineageId = ownerMethod ? 'lineage-owner-method-manual-approx-v1' : 'lineage-config-references-v1';
const env = { locale: 'zh-CN', platform: 'win32', ruleId, effectiveExemptPrefixes: [] };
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
const artifactId = ownerMethod ? 'pi-art-manual-owner-method-approx-20261210' : 'pi-art-manual-config-references-v1';
const replay = {
  sourceCaseTriggered: true,
  sourceCaseMissingFactIds: [],
  sessionsWithApplicableActions: 0,
  sessionsFirstTriggered: 0,
  triggerShare: 0,
  judgementTriggerShare: 0,
  judgementTriggerApplicableJudgements: 0,
  judgementTriggerTriggeredJudgements: 0,
  judgementTriggerExcludedSessions: 0,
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
  inputContract: ownerMethod
    ? {
        manualApproximation: true,
        approximationMeaning: 'execute after write; mechanism validation only, not a faithful representation of the Owner-method principle',
        hostCapabilities: { hasDesignGate: false, hasAdvisoryChannel: false, exemptPrefixes: [] },
      }
    : { hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true, exemptPrefixes: [] } },
  generationReport: {
    rounds: 1,
    strictness: 'medium',
    triggerBudget: 0.25,
    attempts: [{ round: 1, failures: [ownerMethod ? 'manual_approximation_after_glm_failure' : 'manual_fallback_after_glm_schema_failure'] }],
    final: { test, matrixFailures, replay },
  },
  ...(ownerMethod ? {
    identityResolution: {
      candidateId: REAL_OWNER_METHOD.candidateId,
      basis: 'owner_rule_binding',
      principleId: REAL_OWNER_METHOD.principleId,
      bindingRevision: 1,
      decisionId: REAL_OWNER_METHOD.decisionId,
    },
    sourceTrace: {
      scribeArtifactId: REAL_OWNER_METHOD.scribeArtifactId,
      dreamerArtifactId: REAL_OWNER_METHOD.dreamerArtifactId,
    },
  } : {}),
};
const artifactValidation = validateRulePolicyArtifactContent(content);
if (!artifactValidation.ok) {
  console.error(JSON.stringify(artifactValidation.errors, null, 2));
  process.exit(1);
}

if (printOnly) {
  console.log(JSON.stringify({ printOnly: true, artifactId, policyValid: true, artifactValid: true, tests: `${test.passed}/${test.total}`, matrixFailures: matrixFailures.length }));
} else {
  const sm = new RuntimeStateManager({ workspaceDir });
  await sm.initialize();
  await sm.piArtifactStore.upsertArtifact({
    artifactId,
    artifactKind: 'rule',
    sourceTaskId: ownerMethod ? 'manual-owner-method-approximation-20261210' : 'artificer-task24-config-references',
    sourcePrincipleId: validPolicy.principleId,
    sourceRuleId: ruleId,
    lineageArtifactIds: ownerMethod ? [REAL_OWNER_METHOD.scribeArtifactId, REAL_OWNER_METHOD.dreamerArtifactId] : [],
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
    summary: ownerMethod
      ? 'Manual approximation RulePolicy: execute-after-write mechanism validation only'
      : 'Manual fallback RulePolicy: verify shared-state references before commit/publish after writes',
    triggerReason: ownerMethod ? 'real-openclaw-mechanism-validation-manual-approximation' : 'task32-real-host-e2e-manual-fallback',
  }, now);
  await sm.close();

  const cardHost = { exemptPrefixes: [], hasDesignGate: !ownerMethod, hasAdvisoryChannel: !ownerMethod };
  const cards = { zh: renderRulePolicyCard(validPolicy, enforcement, cardHost, 'zh-CN'), en: renderRulePolicyCard(validPolicy, enforcement, cardHost, 'en') };
  const result = { artifactId, approvalId: approval.approvalId, policy: validPolicy, test, matrixFailures, cards, content };
  fs.writeFileSync(path.join(outDir, 'manual-policy-report.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ artifactId, approvalId: approval.approvalId, tests: `${test.passed}/${test.total}`, matrixFailures: matrixFailures.length }));
}
