/**
 * E2E 测试数据 seed 脚本：在临时 workspace 中初始化完整 schema + 插入测试数据。
 *
 * 被 scripts/e2e-start.mjs 调用（通过 `npx tsx scripts/e2e-seed.ts <workspaceDir>`）。
 * 完成后 pd-console server 用 readonly 模式打开，读取这些预置数据。
 *
 * Seed 内容覆盖 3 个 flow test 的需求：
 * - focus-approve-flow + BDD: isolated prompt approvals for each mutable flow
 * - principle-detail-flow: principles ledger JSON + approvals + pi_artifacts
 * - pain-intent-flow: trajectory.db pain_events + state.db tasks + candidates
 */
import { SqliteConnection, applyTrajectorySchemaBase, createPITaskDiagnosticJson, computeArtifactDigest, SqliteDiagnosticianCommitter, type DiagnosticianOutputV2 } from '@principles/core/runtime';
import { saveHostToolDeclaration, HOST_TOOL_DECLARATION_VERSION } from '@principles/host-runtime';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { seedPainFlow } from './e2e-seed-pain-flow.js';
import { rulePolicyArtifactContent, recordPolicyOwnerDecision } from '../../../tests/helpers/rule-policy-artifact-fixture.js';

const workspaceDir = process.argv[2];
const ownerIdentityEnabled = process.env.PD_CONSOLE_E2E_OWNER_IDENTITY === '1';
// The strategic-conflict fixtures are pending approvals the server REFUSES to
// approve (that is the behaviour under test). They must not enter the default
// suite's shared workspace, where specs pick "the first pending approval" and
// expect approve to succeed. Only playwright.owner.config.ts turns them on.
const intentFixturesEnabled = process.env.PD_CONSOLE_E2E_INTENT_FIXTURES === '1';
if (!workspaceDir || !fs.existsSync(workspaceDir)) {
  console.error('[e2e-seed] usage: tsx e2e-seed.ts <workspaceDir>');
  process.exit(1);
}

// A separate opt-in fixture profile leaves shared Focus and RuleCode data untouched.
if (process.argv[3] === '--pain-flow' || process.argv[3] === '--pain-flow-degraded') {
  seedPainFlow(workspaceDir, process.argv[3] === '--pain-flow-degraded');
  process.exit(0);
}

const now = new Date().toISOString();
const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();

// ── I3 activation identity (PR #1856): seed ledger-backed UUID identities ────
// The activation dispatcher now resolves the artifact's `source_principle_id`
// against the LEDGER before committing an activation (fail-closed). Seeded
// artifacts must therefore carry a UUID-shaped identity AND that UUID must be
// a real ledger principle, otherwise every seeded approval fails with
// `no_principle_id_in_artifact` / `principle_not_in_ledger` and the e2e
// happy-path specs (focus-approve-flow, BDD, governance-experience,
// focus-governance-clicks) see a 500 instead of a clean activation.
//
// These ids are stable (all-zeros body + fixed suffix) so failures stay
// reproducible and grep-able. Each maps 1:1 to a ledger entry written below.
const PRINCIPLE_IDS = {
  promptConfig: 'e2e00000-0000-4000-8000-000000000001',
  promptBdd: 'e2e00000-0000-4000-8000-000000000002',
  experience: 'e2e00000-0000-4000-8000-000000000003',
  hookRootCause: 'e2e00000-0000-4000-8000-000000000004',
  badTrace: 'e2e00000-0000-4000-8000-000000000005',
  rulecodeOwner: 'e2e00000-0000-4000-8000-000000000006',
  rulecodeReject: 'e2e00000-0000-4000-8000-000000000007',
  clickApprove: 'e2e00000-0000-4000-8000-000000000008',
  clickReject: 'e2e00000-0000-4000-8000-000000000009',
  clickEdit: 'e2e00000-0000-4000-8000-00000000000a',
  readability: 'e2e00000-0000-4000-8000-00000000000b',
  workbenchPair: 'e2e00000-0000-4000-8000-00000000000c',
  lostResponse: 'e2e00000-0000-4000-8000-00000000000d',
  keyboardReview: 'e2e00000-0000-4000-8000-00000000000e',
  raceOutcome: 'e2e00000-0000-4000-8000-00000000000f',
  // P2-1: strategic-conflict review fixtures (one per approval channel).
  intentBlockedPrompt: 'e2e00000-0000-4000-8000-000000000010',
  intentBlockedHook: 'e2e00000-0000-4000-8000-000000000011',
  intentBlockedDefer: 'e2e00000-0000-4000-8000-000000000012',
  intentResolved: 'e2e00000-0000-4000-8000-000000000013',
  // PRI-1238: one fixture per unexemptable conflict class.
  intentBoundaryNn: 'e2e00000-0000-4000-8000-000000000015',
  intentBoundarySe: 'e2e00000-0000-4000-8000-000000000016',
  intentCorePrinciple: 'e2e00000-0000-4000-8000-000000000017',
} as const;

const BAD_TRACE_CANDIDATE_ID = 'e2e00000-0000-4000-8000-000000000105';
const HOOK_CANDIDATE_ID = 'e2e00000-0000-4000-8000-000000000104';
const RESOLVED_CANDIDATE_ID = 'e2e00000-0000-4000-8000-000000000014';
const BAD_TRACE_DREAMER_TASK_ID = `dreamer-${BAD_TRACE_CANDIDATE_ID}-code_tool_hook`;
const BAD_TRACE_DREAMER_ARTIFACT_ID = 'artifact-dreamer-bad-trace';
const HOOK_DREAMER_TASK_ID = `dreamer-${HOOK_CANDIDATE_ID}-code_tool_hook`;
const HOOK_DREAMER_ARTIFACT_ID = 'artifact-dreamer-hook-root-cause';

/** Minimal ledger principle entry for a seeded UUID identity. */
function seededLedgerPrinciple(id: string, text: string, derivedFromPainIds: string[] = ['pain-e2e-1']) {
  return {
    id,
    version: 1,
    status: 'candidate',
    text,
    triggerPattern: 'on-seeded-e2e',
    action: text,
    evaluability: 'weak_heuristic',
    priority: 'P2',
    scope: 'general',
    domain: '',
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    derivedFromPainIds,
    createdAt: eightDaysAgo,
    updatedAt: now,
  };
}

// ── 1. 初始化 state.db 完整 schema（writable 模式自动建表）──────────────────
const stateDir = path.join(workspaceDir, '.pd');
fs.mkdirSync(stateDir, { recursive: true });

const stateConn = new SqliteConnection({ workspaceDir, readonly: false });

// PRI-634-F R3: e2e workspaces must carry a persisted host declaration —
// the activation paths (CLI and Console alike) refuse code_tool_hook
// approvals when workspace host provenance is unresolvable. The seed acts
// as the 'host' here, declaring the gate-reachable OpenClaw surface so
// artifact-level contracts (e.g. PR #1079 goldenTrace schema validation)
// are exercised instead of being masked by a provenance refusal.
const hostSemanticsDir = path.join(workspaceDir, '.pd', 'host-tool-semantics');
fs.mkdirSync(hostSemanticsDir, { recursive: true });
fs.writeFileSync(
  path.join(hostSemanticsDir, 'openclaw.json'),
  JSON.stringify({
    version: 1,
    hostKind: 'openclaw',
    mappings: [
      { rawToolName: 'bash', canonicalKind: 'execute' },
      { rawToolName: 'run_shell_command', canonicalKind: 'execute' },
      { rawToolName: 'write', canonicalKind: 'write' },
      { rawToolName: 'write_file', canonicalKind: 'write' },
      { rawToolName: 'edit', canonicalKind: 'write' },
      { rawToolName: 'edit_file', canonicalKind: 'write' },
      // The promotion gate's neutral probe for owner_review_access dispatches
      // a tool of the same name (OPENCLAW_HOST_LIVENESS_CONTRACT) — a rule in
      // scope for it must pass the gate, so the seed host declares it.
      { rawToolName: 'owner_review_access', canonicalKind: 'other' },
    ],
    declaredAt: new Date().toISOString(),
  }),
  'utf8',
);
const stateDb = stateConn.getDb();
stateDb.pragma('foreign_keys = OFF');

console.log('[e2e-seed] state.db schema initialized');

// ── 2. 插入 tasks（diagnostician 诊断任务，evidence-chain 用）────────────────
stateDb.prepare(`
  INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, last_error, attempt_count, diagnostic_json, input_ref)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run(
  'task-diag-1', 'diagnostician', 'succeeded', eightDaysAgo, eightDaysAgo, null,
  1, JSON.stringify({ painId: 'pain-1', rootCause: 'Agent 未确认就修改配置' }), '1',
);

// ── 3. 插入 runs（artifacts 和 principle_candidates 的父表）──────────────────
stateDb.prepare(`
  INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, ended_at, attempt_number, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run('run-1', 'task-diag-1', 'diagnostician', 'succeeded', eightDaysAgo, eightDaysAgo, 1, eightDaysAgo, eightDaysAgo);

// ── 4. 插入 artifacts（diagnostician_output，evidence-chain PRI-469 用）──────
stateDb.prepare(`
  INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at)
  VALUES (?, ?, ?, ?, ?, ?)
`).run(
  'artifact-diag-output-1', 'run-1', 'task-diag-1', 'diagnostician_output',
  JSON.stringify({ rootCause: 'Agent 未确认就修改配置', evidence: ['pain-1'] }), eightDaysAgo,
);

// ── 5. 插入 pi_artifacts（approvals 的父表，principle internalization）──────
const insertPiArtifact = stateDb.prepare(`
  INSERT INTO pi_artifacts (
    artifact_id, artifact_kind, source_task_id, source_principle_id,
    lineage_artifact_ids, validation_status, content_json, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
insertPiArtifact.run(
  'artifact-prompt-1', 'principle', 'task-diag-1', PRINCIPLE_IDS.promptConfig,
  // PD_PROMPT_CAPACITY_V1: principle artifacts must carry injectable text —
  // the approve precheck (and the real injection reader) resolve the statement
  // from `text`/`principleDraft.statement`; title-only content is unresolvable.
  '[]', 'validated', JSON.stringify({ principleId: PRINCIPLE_IDS.promptConfig, title: '配置变更需确认', text: '配置变更需确认：先给出后果说明，再由 Owner 决定。' }), now, now,
);
insertPiArtifact.run(
  'artifact-prompt-bdd', 'principle', 'task-diag-bdd', PRINCIPLE_IDS.promptBdd,
  '[]', 'validated', JSON.stringify({ principleId: PRINCIPLE_IDS.promptBdd, title: 'BDD 审批隔离原则', text: 'BDD 审批隔离原则：每条流程使用专属种子审批，避免互相争用。' }), now, now,
);
// PRI-586: isolated artifact+approval pair for governance-experience.spec.ts
// (nothing else consumes it, so the spec is deterministic in a full serial run).
// pi_artifacts has UNIQUE(source_task_id, artifact_kind), so it needs its own
// source task id.
insertPiArtifact.run(
  'artifact-experience-1', 'principle', 'task-diag-exp', PRINCIPLE_IDS.experience,
  '[]', 'validated', JSON.stringify({ principleId: PRINCIPLE_IDS.experience, title: '治理体验快照验证原则', text: '治理体验快照验证原则：快照单独成对，保证串行运行确定性。' }), now, now,
);
stateDb.prepare(`
  INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, diagnostic_json)
  VALUES (?, 'dreamer', 'succeeded', ?, ?, 1, ?)
`).run(HOOK_DREAMER_TASK_ID, eightDaysAgo, eightDaysAgo, JSON.stringify({
  ...JSON.parse(createPITaskDiagnosticJson({
    dependencyTaskIds: [], channel: 'code_tool_hook', timeoutMs: 30_000,
    inputArtifactRefs: [], outputArtifactRefs: [{ artifactType: 'principle', ref: HOOK_DREAMER_ARTIFACT_ID }],
  })),
  candidateId: HOOK_CANDIDATE_ID,
}));
insertPiArtifact.run(
  HOOK_DREAMER_ARTIFACT_ID, 'principle', HOOK_DREAMER_TASK_ID, PRINCIPLE_IDS.hookRootCause,
  '[]', 'validated', JSON.stringify({ candidateId: HOOK_CANDIDATE_ID, title: '错误后必须分析根因' }), eightDaysAgo, eightDaysAgo,
);
insertPiArtifact.run(
  'artifact-hook-1', 'rule', 'task-diag-2', PRINCIPLE_IDS.hookRootCause,
  JSON.stringify([HOOK_DREAMER_ARTIFACT_ID]), 'validated', JSON.stringify((() => {
    const content = rulePolicyArtifactContent({
      principleId: PRINCIPLE_IDS.hookRootCause,
      ruleId: 'rule-hook-root-cause',
      label: 'analyze-root-cause',
      targetKeys: ['protected-root-cause.txt'],
    });
    content['sourceTrace'] = { dreamerArtifactId: HOOK_DREAMER_ARTIFACT_ID };
    return content;
  })()), now, now,
);

// Regression fixture for PR #1079: a rule artifact with an illegal
// `expectedDecision: 'requireApproval'` in its goldenTrace. This value
// is a RuleHostDecision runtime enum, NOT a GoldenTraceDecision test
// expectation (legal: allow | block | propose_correction). Before
// PR #1079, extractGoldenTrace() used `as unknown as GoldenTrace` to
// bypass schema validation, so this artifact would slip through and
// fail later inside the sandbox with an opaque
// `gate_decision_not_accepted_shadow:rejected_validation_failed` error.
// After PR #1079, the canonical validateGoldenTrace() rejects it at
// the schema layer with `golden_trace_schema_invalid: <detail>`.
// This rule implements a principle recommendation. Give it its own committed
// candidate and persisted Dreamer lineage so the identity gate succeeds before
// the deliberately malformed trace reaches the schema gate. Shared diagnosis
// fixtures cannot establish this one-to-one authority.
const badTraceRecommendation = {
  kind: 'principle',
  description: 'goldenTrace 测试期望必须使用测试契约允许的决定值。',
  abstractedPrinciple: '在执行规则测试前验证测试契约。',
};
const badTraceDiagnosis = JSON.stringify({
  valid: true,
  diagnosisId: 'diagnosis-bad-trace',
  summary: '规则测试契约应在执行前验证',
  rootCause: 'Design: 未验证 goldenTrace 的测试期望类型',
  violatedPrinciples: [],
  evidence: [{ sourceRef: 'pain-e2e-badtrace', note: '非法测试期望应在 schema 层被拒绝' }],
  recommendations: [badTraceRecommendation],
  confidence: 0.9,
});
stateDb.prepare(`
  INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, diagnostic_json, input_ref)
  VALUES (?, ?, 'succeeded', ?, ?, 1, ?, ?)
`).run('task-diag-bad-trace', 'diagnostician', eightDaysAgo, eightDaysAgo, '{}', 'pain-e2e-badtrace');
stateDb.prepare(`
  INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, ended_at, attempt_number, output_payload, created_at, updated_at)
  VALUES (?, ?, 'test-double', 'succeeded', ?, ?, 1, ?, ?, ?)
`).run('run-diag-bad-trace', 'task-diag-bad-trace', eightDaysAgo, eightDaysAgo, badTraceDiagnosis, eightDaysAgo, eightDaysAgo);
stateDb.prepare(`
  INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at)
  VALUES (?, ?, ?, 'diagnostician_output', ?, ?)
`).run('artifact-diag-bad-trace', 'run-diag-bad-trace', 'task-diag-bad-trace', badTraceDiagnosis, eightDaysAgo);
stateDb.prepare(`
  INSERT INTO commits (commit_id, task_id, run_id, artifact_id, idempotency_key, status, created_at)
  VALUES (?, ?, ?, ?, ?, 'committed', ?)
`).run('commit-diag-bad-trace', 'task-diag-bad-trace', 'run-diag-bad-trace', 'artifact-diag-bad-trace', 'idem-commit-bad-trace', eightDaysAgo);
stateDb.prepare(`
  INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description,
    confidence, source_recommendation_json, idempotency_key, status, created_at, consumed_at, recommendation_kind, abstracted_principle)
  VALUES (?, ?, ?, ?, ?, ?, 0.9, ?, ?, 'consumed', ?, ?, 'principle', ?)
`).run(BAD_TRACE_CANDIDATE_ID, 'artifact-diag-bad-trace', 'task-diag-bad-trace', 'run-diag-bad-trace',
  'goldenTrace 回归验证原则', badTraceRecommendation.description, JSON.stringify(badTraceRecommendation),
  'idem-candidate-bad-trace', eightDaysAgo, eightDaysAgo, badTraceRecommendation.abstractedPrinciple);
stateDb.prepare(`
  INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, diagnostic_json)
  VALUES (?, 'dreamer', 'succeeded', ?, ?, 1, ?)
`).run(BAD_TRACE_DREAMER_TASK_ID, eightDaysAgo, eightDaysAgo, JSON.stringify({
  ...JSON.parse(createPITaskDiagnosticJson({
    dependencyTaskIds: [], channel: 'code_tool_hook', timeoutMs: 30_000,
    inputArtifactRefs: [], outputArtifactRefs: [{ artifactType: 'principle', ref: BAD_TRACE_DREAMER_ARTIFACT_ID }],
  })),
  candidateId: BAD_TRACE_CANDIDATE_ID,
}));
insertPiArtifact.run(
  BAD_TRACE_DREAMER_ARTIFACT_ID, 'principle', BAD_TRACE_DREAMER_TASK_ID, PRINCIPLE_IDS.badTrace,
  '[]', 'validated', JSON.stringify({ candidateId: BAD_TRACE_CANDIDATE_ID, title: 'goldenTrace 回归验证原则' }), eightDaysAgo, eightDaysAgo,
);
insertPiArtifact.run(
  'artifact-rule-bad-trace', 'rule', 'task-diag-1', PRINCIPLE_IDS.badTrace,
  JSON.stringify([BAD_TRACE_DREAMER_ARTIFACT_ID]), 'validated',
  JSON.stringify({
    sourceTrace: { dreamerArtifactId: BAD_TRACE_DREAMER_ARTIFACT_ID },
    goldenTrace: {
      traceId: 'gt-bad-trace-1',
      sourcePainId: 'pain-e2e-1',
      cases: [
        {
          caseId: 'case-bad-negative',
          kind: 'negative',
          toolName: 'write_file',
          params: { path: '/etc/passwd' },
          // ILLEGAL: requireApproval is a RuleHostDecision, not a
          // GoldenTraceDecision. Legal values: allow | block | propose_correction.
          expectedDecision: 'requireApproval',
        },
        {
          caseId: 'case-valid-positive',
          kind: 'positive',
          toolName: 'write_file',
          params: { path: '/project/src/safe.ts' },
          expectedDecision: 'allow',
        },
      ],
      createdAt: now,
      version: 1,
    },
    ruleHostGateDecision: 'accepted_shadow',
    affectedTools: ['write_file'],
    requiresContextVersion: 2,
    evidenceRefs: ['pain:e2e-bad-trace'],
  }),
  now, now,
);

function ownerReviewRuleContent(ruleId: string, principleId: string = PRINCIPLE_IDS.rulecodeOwner) {
  return JSON.stringify(rulePolicyArtifactContent({
    principleId,
    ruleId,
    label: `owner-review-${ruleId}`,
    targetKeys: ['protected-owner-review.txt'],
  }));
}
insertPiArtifact.run(
  'artifact-rule-owner-shadow', 'rule', 'task-rule-owner-shadow', PRINCIPLE_IDS.rulecodeOwner,
  '["artifact-diag-output-1"]', 'validated', ownerReviewRuleContent('rule-owner-shadow'), now, now,
);
insertPiArtifact.run(
  'artifact-rule-owner-live', 'rule', 'task-rule-owner-live', PRINCIPLE_IDS.rulecodeOwner,
  '["artifact-diag-output-1"]', 'validated', ownerReviewRuleContent('rule-owner-live'), now, now,
);

const insertRuleActivation = stateDb.prepare(`
  INSERT INTO activations (
    activation_id, idempotency_key, artifact_id, channel, action, target_ref,
    activated_at, promoted_at, deactivated_at
  ) VALUES (?, ?, ?, 'code_tool_hook', ?, ?, ?, ?, NULL)
`);
insertRuleActivation.run(
  'act-rule-shadow-e2e', 'idem-rule-shadow-e2e', 'artifact-rule-owner-shadow',
  'code_tool_hook_shadow_activate', 'impl://rule-owner-shadow', eightDaysAgo, null,
);
insertRuleActivation.run(
  'act-rule-live-e2e', 'idem-rule-live-e2e', 'artifact-rule-owner-live',
  'code_tool_hook_live_activate', 'impl://rule-owner-live', eightDaysAgo, eightDaysAgo,
);
recordPolicyOwnerDecision(stateConn, { artifactId: 'artifact-rule-owner-shadow', activationId: 'act-rule-shadow-e2e', action: 'code_tool_hook_shadow_activate' });
recordPolicyOwnerDecision(stateConn, { artifactId: 'artifact-rule-owner-live', activationId: 'act-rule-live-e2e', action: 'code_tool_hook_live_activate' });
// RulePolicy promotion readiness reads policy-native shadow evidence from the
// Decision_Ledger, not the legacy rulehost event log below. Seed enough real
// ledger rows for the Owner journey to exercise the ready/promote path: twenty
// applicable judgments, three triggering decisions, all inside the seven-day
// challenger window anchored at the eight-day-old activation.
const policyEvidenceFirstAt = new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString();
const policyEvidenceLastAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
stateDb.prepare(`
  INSERT INTO policy_session_counters (rule_id, mode, host_session_id, applicable_count, first_at, last_at)
  VALUES ('rule-owner-shadow', 'shadow', 'session-e2e-policy-shadow', 20, ?, ?)
`).run(policyEvidenceFirstAt, policyEvidenceLastAt);
const insertPolicyShadowDecision = stateDb.prepare(`
  INSERT INTO policy_decisions (
    decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode, host_kind,
    project_workspace_path, host_session_id, tool_call_id, decided_at, expr_result, conclusion,
    missing_json, trace_json, facts_json, advisory_delivered
  ) VALUES (?, 'rule-owner-shadow', 'lineage-rule-owner-shadow', 'artifact-rule-owner-shadow',
    'act-rule-shadow-e2e', 'shadow', 'openclaw', ?, 'session-e2e-policy-shadow', ?, ?, ?, ?,
    '{"acts":[],"customChecks":[]}', ?, '{}', 0)
`);
for (let index = 0; index < 20; index++) {
  const hoursAgo = 48 - index;
  insertPolicyShadowDecision.run(
    `policy-shadow-decision-${index + 1}`, workspaceDir, `tool-shadow-${index + 1}`,
    new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString(),
    index < 3 ? 'true' : 'false', index < 3 ? 'block' : 'observe',
    JSON.stringify({ conditions: [], unknownFacts: [], notes: index < 3 ? [] : ['policy_conclusion:not_triggered'] }),
  );
}
// SPEC-PD-EXAMINER-001 v0.10.1 §7.2 browser-level negative: a live rulecode
// activation bound to p-003 makes every Examiner study on p-003 refuse with
// INTERVENTION_NOT_IDENTIFIABLE at creation time (runtime-sourced evidence).
insertPiArtifact.run(
  'artifact-rule-p003', 'rule', 'task-rule-p003', 'p-003',
  '["artifact-diag-output-1"]', 'validated', ownerReviewRuleContent('rule-p003', 'p-003'), now, now,
);
insertRuleActivation.run(
  'act-rule-p003', 'idem-rule-p003', 'artifact-rule-p003',
  'code_tool_hook_live_activate', 'impl://rule-p003', eightDaysAgo, eightDaysAgo,
);
recordPolicyOwnerDecision(stateConn, { artifactId: 'artifact-rule-p003', activationId: 'act-rule-p003', action: 'code_tool_hook_live_activate' });
stateDb.prepare(`
  INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at)
  VALUES (?, 'eligible', NULL, 1, ?)
`).run('act-rule-shadow-e2e', now);
stateDb.prepare(`
  INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at)
  VALUES (?, 'eligible', NULL, 1, ?)
`).run('act-rule-live-e2e', now);
if (ownerIdentityEnabled) {
  insertPiArtifact.run(
    'artifact-rule-owner-reject', 'rule', 'task-rule-owner-reject', PRINCIPLE_IDS.rulecodeReject,
    '["artifact-diag-output-1"]', 'validated', ownerReviewRuleContent('rule-owner-reject', PRINCIPLE_IDS.rulecodeReject), now, now,
  );
  insertRuleActivation.run(
    'act-rule-reject-e2e', 'idem-rule-reject-e2e', 'artifact-rule-owner-reject',
    'code_tool_hook_shadow_activate', 'impl://rule-owner-reject', eightDaysAgo, null,
  );
  recordPolicyOwnerDecision(stateConn, { artifactId: 'artifact-rule-owner-reject', activationId: 'act-rule-reject-e2e', action: 'code_tool_hook_shadow_activate' });
  stateDb.prepare(`
    INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at)
    VALUES (?, 'eligible', NULL, 1, ?)
  `).run('act-rule-reject-e2e', now);
}

// ── 6. 插入 principle_candidates（evidence-chain 候选，需 artifact_id + run_id）
// F13 (PRI-442): schema 现在强制 CHECK (status != 'consumed' OR consumed_at IS NOT NULL)
// — consumed 状态的候选必须提供 consumed_at。这里用 created_at 同时间戳。
stateDb.prepare(`
  INSERT INTO principle_candidates (
    candidate_id, artifact_id, task_id, source_run_id, title, description,
    confidence, source_recommendation_json, idempotency_key, status, created_at, consumed_at,
    recommendation_kind, abstracted_principle
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run(
  'cand-1', 'artifact-diag-output-1', 'task-diag-1', 'run-1',
  '配置变更需确认', 'Agent 修改配置前应先获得 Owner 确认',
  0.85, '', 'idem-cand-1', 'consumed', eightDaysAgo, eightDaysAgo,
  'apply', '修改任何配置文件前，必须先向 Owner 确认',
);

// The code_tool_hook approval fixture must be a genuinely decidable Owner
// decision: the strict reading resolves its readable principle text from a
// lineage-bound candidate (distiller tier). A bare ledger entry leaves
// `human_readable_subject` missing and the approve action permanently blocked.
stateDb.prepare(`
  INSERT INTO principle_candidates (
    candidate_id, artifact_id, task_id, source_run_id, title, description,
    confidence, source_recommendation_json, idempotency_key, status, created_at, consumed_at,
    recommendation_kind, abstracted_principle
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run(
  HOOK_CANDIDATE_ID, 'artifact-diag-bad-trace', 'task-diag-bad-trace', 'run-diag-bad-trace',
  '错误后必须分析根因', 'Agent 出错后必须先定位根因，再做修复。',
  0.9, JSON.stringify(badTraceRecommendation), 'idem-cand-e2e-hook', 'consumed', eightDaysAgo, eightDaysAgo,
  'principle', '错误后必须分析根因：先定位根因，再做修复。',
);

// ── 7. 插入 approvals（E2E 与 BDD 使用独立的可变记录）──────────────────────
stateDb.prepare(`
  INSERT INTO approvals (
    approval_id, artifact_id, channel, risk_level, status, confidence,
    requested_at, summary, trigger_reason
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run(
  'apr-prompt-bdd', 'artifact-prompt-bdd', 'prompt', 'low', 'pending', 0.85,
  eightDaysAgo, 'BDD 场景专用 prompt 原则', 'Owner 审批：BDD 隔离记录',
);
stateDb.prepare(`
  INSERT INTO approvals (
    approval_id, artifact_id, channel, risk_level, status, confidence,
    requested_at, summary, trigger_reason
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run(
  'apr-prompt-1', 'artifact-prompt-1', 'prompt', 'low', 'pending', 0.85,
  eightDaysAgo, '将"配置变更需确认"原则注入 prompt', 'Owner 审批：新增 prompt 指令',
);
// PRI-586: isolated approval for governance-experience.spec.ts (prompt channel,
// valid artifact — approving it activates cleanly like apr-prompt-1).
stateDb.prepare(`
  INSERT INTO approvals (
    approval_id, artifact_id, channel, risk_level, status, confidence,
    requested_at, summary, trigger_reason
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run(
  'apr-experience-1', 'artifact-experience-1', 'prompt', 'low', 'pending', 0.85,
  eightDaysAgo, '治理体验快照用户流程验证', 'Owner 审批：治理体验专用记录',
);
stateDb.prepare(`
  INSERT INTO approvals (
    approval_id, artifact_id, channel, risk_level, status, confidence,
    requested_at, summary, trigger_reason
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run(
  'apr-hook-1', 'artifact-hook-1', 'code_tool_hook', 'medium', 'pending', 0.78,
  now, '将"错误后必须分析根因"挂载到 code_tool_hook', 'Owner 审批：新增工具调用钩子',
);

// Regression approval for PR #1079: points at the bad-trace rule artifact.
// Approving this MUST return 500 activation_failed with reason containing
// 'golden_trace_schema_invalid' (post-fix), NOT 'gate_decision_not_accepted_shadow'
// (pre-fix opaque error). The approval is rolled back to pending so the
// owner can retry after fixing the artifact.
stateDb.prepare(`
  INSERT INTO approvals (
    approval_id, artifact_id, channel, risk_level, status, confidence,
    requested_at, summary, trigger_reason
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run(
  'apr-hook-bad-trace', 'artifact-rule-bad-trace', 'code_tool_hook', 'high', 'pending', 0.72,
  now, '回归测试：rule artifact 含非法 expectedDecision=requireApproval', 'Owner 审批：触发 golden_trace_schema_invalid 验证',
);

// ── PRI-517: dedicated isolated records for real-UI-click e2e ───────────────
// Each click action gets its own approval + artifact + principle so the
// focus-governance-clicks.spec.ts tests never mutate records owned by other
// specs (focus-approve-flow / BDD). All are prompt channel (MVP-reversible)
// so approve produces a real activation and deactivate is available.
//
// PRI-947: the approve fixture is a real Scribe formal draft. Owner Decision
// v1 gates approve on per-subject decision material
// (runtime/owner-decision/owner-decision-view.ts: subjectReadableSatisfied
// ← a bound scribe artifact carrying principleDraft.statement). The plain
// `{principleId,title}` content left that fixture with only 拒绝, so no spec
// could ever reach the confirmation panel a real Owner sees.
// `intentContract.targetBehavior` is not decoration: owner-decision-view.ts:404
// only emits the 【拟议行为】 consequence item when the scribe material carries
// it, and that item is the readable consequence the panel is supposed to show.
// The `tasks` row shape mirrors the proven ai-user seed
// (tests/ai-user/seeds.ts); the `content_json` field set is deliberately
// smaller here — this fixture only needs to satisfy the approve gate.
const scribeTaskDiagnosticJson = createPITaskDiagnosticJson({
  dependencyTaskIds: [], channel: 'prompt', timeoutMs: 30_000,
  inputArtifactRefs: [], outputArtifactRefs: [],
});
stateDb.prepare(`
  INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, diagnostic_json)
  VALUES ('task-click-approve', 'scribe', 'succeeded', ?, ?, 0, 3, ?)
`).run(eightDaysAgo, eightDaysAgo, scribeTaskDiagnosticJson);
const clickApproveScribeContent = JSON.stringify({
  principleId: PRINCIPLE_IDS.clickApprove,
  title: '点击批准测试原则',
  principleDraft: {
    statement: '高代价的共享状态写入必须先给出可读的后果说明，再由 Owner 决定。',
    rationale: '没有可读后果说明时，批准决定无法被复核。',
  },
  intentContract: { targetBehavior: '提交确认面板前，Owner 能在决策区读到本条后果说明。' },
});
insertPiArtifact.run(
  'artifact-click-approve', 'principle', 'task-click-approve', PRINCIPLE_IDS.clickApprove,
  '[]', 'validated', clickApproveScribeContent, now, now,
);
insertPiArtifact.run(
  'artifact-click-reject', 'principle', 'task-click-reject', PRINCIPLE_IDS.clickReject,
  '[]', 'validated', JSON.stringify({ principleId: PRINCIPLE_IDS.clickReject, title: '点击拒绝测试原则', text: '点击拒绝测试原则：拒绝理由必须可读。' }), now, now,
);
insertPiArtifact.run(
  'artifact-click-edit', 'principle', 'task-click-edit', PRINCIPLE_IDS.clickEdit,
  '[]', 'validated', JSON.stringify({ principleId: PRINCIPLE_IDS.clickEdit, title: '点击编辑测试原则', text: '点击编辑测试原则：编辑需说明理由。' }), now, now,
);
// Edit replacement artifact (pre-validated, so editApproval can point at it).
// NOTE: pi_artifacts has a UNIQUE(source_task_id, artifact_kind) constraint, so
// this artifact needs its own source_task_id distinct from artifact-click-edit.
insertPiArtifact.run(
  'artifact-click-edit-new', 'principle', 'task-click-edit-new', PRINCIPLE_IDS.clickEdit,
  '[]', 'validated', JSON.stringify({ principleId: PRINCIPLE_IDS.clickEdit, title: '编辑后新原则', text: '编辑后新原则：修订后仍是可注入的最短表述。' }), now, now,
);
const insertClickApproval = stateDb.prepare(`
  INSERT INTO approvals (
    approval_id, artifact_id, channel, risk_level, status, confidence,
    requested_at, summary, trigger_reason
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
insertClickApproval.run(
  'apr-click-approve', 'artifact-click-approve', 'prompt', 'low', 'pending', 0.85,
  eightDaysAgo, '点击测试：批准', 'Owner 审批：UI 点击批准',
);
insertClickApproval.run(
  'apr-click-reject', 'artifact-click-reject', 'prompt', 'low', 'pending', 0.85,
  eightDaysAgo, '点击测试：拒绝', 'Owner 审批：UI 点击拒绝',
);
insertClickApproval.run(
  'apr-click-edit', 'artifact-click-edit', 'prompt', 'low', 'pending', 0.85,
  eightDaysAgo, '点击测试：编辑', 'Owner 审批：UI 点击编辑',
);

// ── P2-1: strategic-conflict approvals across ALL approval channels ─────────
// The review card must show the server's approve fence and disable approve on
// prompt / code_tool_hook / defer_archive alike (the store refuses all three).
// One fixture is `confirmed` with NO conflict element (unclassified): the UI
// must additionally explain that no decision can cover an unnamed target.
//
// These approvals are REFUSED by the server on purpose, so they are seeded only
// for the Owner suite (PD_CONSOLE_E2E_INTENT_FIXTURES=1). The default suite
// approves "the first pending approval" and would otherwise hit one of these.
function seedIntentConflictFixtures(): void {
  const INTENT_HASH = 'sha256:e2e-intent-anchor';
  const strategicContract = (assessment: Record<string, unknown>) => JSON.stringify({
    title: '意图冲突审批测试材料',
    text: '先对齐意图再改变治理行为：冲突未解决前不得批准。',
    // The readable-subject gate needs a statement — without it the card would be
    // refused for a different reason and mask the strategic fence under test.
    //
    // A code_tool_hook card additionally wants a RulePolicyV2 body, but that is
    // NOT combinable with this fixture: `validateRulePolicyArtifactContent`
    // rejects unknown fields, so an artifact that carries `intentContract` can
    // never validate as a RulePolicyV2 envelope. A rule artifact is therefore
    // either strategically fenced or body-readable, never both. Merging the
    // envelope here only produced an artifact that failed validation for
    // `unknown fields` while pretending to be a readable rule. See the
    // follow-up recorded on the PR.
    principleDraft: { statement: '先对齐意图再改变治理行为。', rationale: '冲突必须对应明确的意图字段。' },
    intentContract: {
      ownerIntent: '不要在未核对意图的情况下改变治理行为。',
      targetBehavior: '决定前先确认冲突对应的意图字段。',
      forbiddenBehavior: '跳过意图字段核对直接批准。',
      evidenceSource: 'pain-e2e-1',
      validationExpectation: '审批前能看到冲突字段并要求明确决策。',
      schemaVersion: 2,
      strategicIntent: { contentHash: INTENT_HASH, capturedAt: now },
      strategicAssessment: assessment,
    },
  });
  const tradeoffAssessment = (
    declared: 'potential' | 'confirmed',
    withConflict: boolean,
  ) => ({
    relevance: 'relevant',
    rationale: 'Stage A 把这条建议绑定到 why 章节。',
    conflictStatus: declared,
    ...(withConflict
      ? { conflicts: [{ against: 'owner_intent', ref: 'why', status: 'confirmed', evidenceRefs: ['pain-e2e-1'] }] }
      : {}),
  });

  const intentFixtures = [
    // Legal confirmed conflicts with no effective decision → `no_effective_resolution`.
    { suffix: 'prompt', channel: 'prompt', principleId: PRINCIPLE_IDS.intentBlockedPrompt, declared: 'confirmed' as const },
    { suffix: 'hook', channel: 'code_tool_hook', principleId: PRINCIPLE_IDS.intentBlockedHook, declared: 'confirmed' as const },
    // P1: the declared status is `potential` while its own list holds a
    // `confirmed` element — the status contradicts the list, so no decision can
    // repair it. This is the integrity case the review card must explain.
    { suffix: 'defer', channel: 'defer_archive', principleId: PRINCIPLE_IDS.intentBlockedDefer, declared: 'potential' as const },
  ] as const;

  for (const fixture of intentFixtures) {
    const taskId = `task-intent-${fixture.suffix}`;
    stateDb.prepare(`INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, diagnostic_json)
      VALUES (?, 'scribe', 'succeeded', ?, ?, 0, 3, ?)`)
      .run(taskId, eightDaysAgo, eightDaysAgo, scribeTaskDiagnosticJson);
    const content = strategicContract(tradeoffAssessment(fixture.declared, true));
    insertPiArtifact.run(
      `artifact-intent-${fixture.suffix}`, 'principle', taskId, fixture.principleId,
      '[]', 'validated', content, now, now,
    );
    insertClickApproval.run(
      `apr-intent-${fixture.suffix}`, `artifact-intent-${fixture.suffix}`, fixture.channel, 'medium', 'pending', 0.8,
      now, `战略冲突审批：${fixture.channel}`, 'Owner 审批：未解决战略冲突',
    );
  }

  // PRI-1238: one fixture per UNEXEMPTABLE conflict class. Boundary sections
  // (non_negotiables / stop_escalation) and core principles are not trade-offs:
  // no confirm_drift decision can lift the resulting block. The core-principle
  // ref must be a REGISTERED core principle id (the static T-NN registry).
  const classAssessment = (conflict: Record<string, unknown>) => ({
    relevance: 'relevant',
    rationale: 'Stage A 把这条建议绑定到对应的意图边界。',
    conflictStatus: 'confirmed',
    conflicts: [conflict],
  });
  const classFixtures = [
    {
      suffix: 'boundary-nn', principleId: PRINCIPLE_IDS.intentBoundaryNn,
      conflict: { against: 'owner_intent', ref: 'non_negotiables', status: 'confirmed', evidenceRefs: ['pain-e2e-1'] },
    },
    {
      suffix: 'boundary-se', principleId: PRINCIPLE_IDS.intentBoundarySe,
      conflict: { against: 'owner_intent', ref: 'stop_escalation', status: 'confirmed', evidenceRefs: ['pain-e2e-1'] },
    },
    {
      suffix: 'core-principle', principleId: PRINCIPLE_IDS.intentCorePrinciple,
      conflict: { against: 'core_principle', ref: 'T-01', status: 'confirmed', evidenceRefs: ['pain-e2e-1'] },
    },
  ] as const;
  for (const fixture of classFixtures) {
    const taskId = `task-intent-${fixture.suffix}`;
    stateDb.prepare(`INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, diagnostic_json)
      VALUES (?, 'scribe', 'succeeded', ?, ?, 0, 3, ?)`)
      .run(taskId, eightDaysAgo, eightDaysAgo, scribeTaskDiagnosticJson);
    const content = strategicContract(classAssessment(fixture.conflict));
    insertPiArtifact.run(
      `artifact-intent-${fixture.suffix}`, 'principle', taskId, fixture.principleId,
      '[]', 'validated', content, now, now,
    );
    insertClickApproval.run(
      `apr-intent-${fixture.suffix}`, `artifact-intent-${fixture.suffix}`, 'prompt', 'medium', 'pending', 0.8,
      now, `冲突类别审批：${fixture.suffix}`, 'Owner 审批：不可豁免冲突类别验收',
    );
  }

  // Resolved ordinary trade-off: an effective `confirm_drift` bound to the
  // artifact digest clears the fence, so approve must be offered again.
  const resolvedTaskId = `dreamer-${RESOLVED_CANDIDATE_ID}-prompt`;
  const resolvedContent = strategicContract(tradeoffAssessment('confirmed', true));
  stateDb.prepare(`INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, diagnostic_json)
    VALUES (?, 'scribe', 'succeeded', ?, ?, 0, 3, ?)`)
    .run(resolvedTaskId, eightDaysAgo, eightDaysAgo, scribeTaskDiagnosticJson);
  insertPiArtifact.run(
    'artifact-intent-resolved', 'principle', resolvedTaskId, PRINCIPLE_IDS.intentResolved,
    '[]', 'validated', resolvedContent, now, now,
  );
  insertClickApproval.run(
    'apr-intent-resolved', 'artifact-intent-resolved', 'prompt', 'medium', 'pending', 0.8,
    now, '战略冲突审批：已解决普通取舍', 'Owner 审批：已对 why 作出明确决策',
  );
  // Digest binding must reproduce the approve-time computation exactly.
  const resolvedDigest = computeArtifactDigest({
    artifactId: 'artifact-intent-resolved',
    artifactKind: 'principle',
    sourceTaskId: resolvedTaskId,
    sourcePrincipleId: PRINCIPLE_IDS.intentResolved,
    lineageArtifactIds: [],
    validationStatus: 'validated',
    contentJson: resolvedContent,
    createdAt: now,
    updatedAt: now,
  });
  stateDb.prepare(`
    INSERT INTO intent_decisions (
      id, task_id, intent_doc_hash, source, evidence_strength, related_intent_fields,
      owner_action, evidence_refs, source_snapshot, evidence_strength_snapshot,
      related_intent_fields_snapshot, evidence_refs_snapshot, resulting_candidate_id,
      contract_digest, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'decision-intent-resolved', resolvedTaskId, INTENT_HASH, 'action_drift', 'strong', '["why"]',
    'confirm_drift', '["pain-e2e-1"]', 'action_drift', 'strong',
    '["why"]', '["pain-e2e-1"]', RESOLVED_CANDIDATE_ID, resolvedDigest, now,
  );
}

if (intentFixturesEnabled) {
  seedIntentConflictFixtures();
  console.log('[e2e-seed] strategic-conflict review fixtures seeded (Owner suite only)');
}

// Independent same-principle approvals for workbench isolation and lost-response UI checks.
for (const suffix of ['isolated-a', 'isolated-b', 'lost-response', 'keyboard', 'race']) {
  stateDb.prepare(`INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, diagnostic_json)
    VALUES (?, 'scribe', 'succeeded', ?, ?, 0, 3, ?)`)
    .run(`task-${suffix}`, eightDaysAgo, eightDaysAgo, scribeTaskDiagnosticJson);
  const principleId = suffix === 'race' ? PRINCIPLE_IDS.raceOutcome : suffix === 'lost-response' ? PRINCIPLE_IDS.lostResponse : suffix === 'keyboard' ? PRINCIPLE_IDS.keyboardReview : PRINCIPLE_IDS.workbenchPair;
  insertPiArtifact.run(`artifact-${suffix}`, 'principle', `task-${suffix}`, principleId,
    '[]', 'validated', JSON.stringify({ principleId, title: `Owner workbench ${suffix}`, principleDraft: { statement: '高代价的共享状态写入必须先给出可读的后果说明，再由 Owner 决定。', rationale: '审批应独立复核。' }, intentContract: { targetBehavior: 'Owner 核对当前版本后独立决定。' } }), now, now);
  insertClickApproval.run(`apr-${suffix}`, `artifact-${suffix}`, 'prompt', 'low', 'pending', 0.85,
    eightDaysAgo, `Owner workbench ${suffix}`, 'Owner decision isolation fixture');
}

// ── 9a-2. SPEC-PD-CONSOLE-READABILITY-002 切片1：长文阅读分层 fixture ────────
// scribe 真实形状（principleDraft.title+statement）。statement 为多行长文：
// 含空行、编号、中文引号与 emoji，用于断言标题/正文分层、换行保留与
// 文本安全渲染（不作为点击目标；点击用上面的 apr-click-* fixture）。
const readabilityLongStatement = [
  '“共享状态”的删除与整体重写必须先说明影响范围 😀',
  '',
  '1. 列出将被修改或删除的内容；',
  '2. 说明不可逆后果与恢复方式；',
  '3. 按已有确认规则取得 Owner 同意后再执行。',
].join('\n');
insertPiArtifact.run(
  'artifact-readability-long', 'principle', 'task-readability-long', PRINCIPLE_IDS.readability,
  '[]', 'validated', JSON.stringify({
    principleId: PRINCIPLE_IDS.readability,
    title: '先确认范围，再修改现有内容',
    principleDraft: {
      statement: readabilityLongStatement,
      rationale: '长文阅读分层与换行保留的展示验证',
    },
  }), now, now,
);
insertClickApproval.run(
  'apr-readability-long', 'artifact-readability-long', 'prompt', 'low', 'pending', 0.85,
  eightDaysAgo, '阅读分层：长文展示', 'Owner 审批：长文阅读分层展示验证',
);

// ── 9b. principle_applications receipts (SPEC-PD-UIUX-001 R1) ────────────────
// Four VERIFIED receipt states so the principle-detail receipt semantics can
// be exercised against real pages (not just source contracts):
//   p-001                         → 0 presence / 0 effect  (nothing observed)
//   promptBdd                     → 3 presence / 0 effect  (injections, no effects)
//   clickReject                   → 2 presence / 1 effect   (effects with presence)
//   clickApprove                  → 0 presence / 1 effect   (effects WITHOUT presence)
const insertReceipt = stateConn.getDb().prepare(`
  INSERT INTO principle_applications (
    principle_id, activation_id, rule_id, channel, level, kind,
    session_id, tool_name, file_path, digest, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const receiptChannel = 'prompt';
insertReceipt.run(PRINCIPLE_IDS.promptBdd, null, null, receiptChannel, 'presence', 'prompt_injected', 'session-e2e-r1-a', null, null, 'prompt bdd presence 1', threeDaysAgo);
insertReceipt.run(PRINCIPLE_IDS.promptBdd, null, null, receiptChannel, 'presence', 'prompt_injected', 'session-e2e-r1-b', null, null, 'prompt bdd presence 2', threeDaysAgo);
insertReceipt.run(PRINCIPLE_IDS.promptBdd, null, null, receiptChannel, 'presence', 'prompt_injected', 'session-e2e-r1-c', null, null, 'prompt bdd presence 3', threeDaysAgo);
insertReceipt.run(PRINCIPLE_IDS.clickReject, null, null, receiptChannel, 'presence', 'prompt_injected', 'session-e2e-r1-d', null, null, 'reject presence 1', threeDaysAgo);
insertReceipt.run(PRINCIPLE_IDS.clickReject, null, null, receiptChannel, 'presence', 'prompt_injected', 'session-e2e-r1-e', null, null, 'reject presence 2', threeDaysAgo);
insertReceipt.run(PRINCIPLE_IDS.clickReject, null, null, receiptChannel, 'effect', 'self_reported', 'session-e2e-r1-e', null, null, 'reject self-reported effect', threeDaysAgo);
insertReceipt.run(PRINCIPLE_IDS.clickApprove, null, null, receiptChannel, 'effect', 'auto_correct_applied', 'session-e2e-r1-f', null, null, 'approve auto-correct effect (no presence rows)', threeDaysAgo);
console.log('[e2e-seed] principle_applications seeded: 4 receipt states for R1 verification');

// ── 8a. PRI-1048 规则归属队列：split 重复 + 52d-like 已关联受阻 + 待决定 ─────
// 真实 SqliteDiagnosticianCommitter 提交（material 校验全链可过），保证
// review/bind 路径在 e2e 中走的是与生产一致的候选血缘。
const RULE_BINDING_PRINCIPLE_ID = 'e2e00000-0000-4000-8000-0000000000c1';
const designGateOutput: DiagnosticianOutputV2 = {
  schemaVersion: 'diagnostician-output-v2',
  valid: true,
  diagnosisId: 'e2e-rule-binding-design-gate',
  summary: 'The design change shipped without confirmation.',
  rootCause: 'Design: direction approval was treated as design confirmation.',
  violatedPrinciples: [],
  evidence: [],
  confidence: 0.9,
  recommendations: [
    { kind: 'principle', description: '非简单行为变更必须先获得确认的设计。', abstractedPrinciple: '非简单行为变更必须先获得确认的设计。', recommendationRef: 'principle-1' },
    { kind: 'rule', description: '要求先交付经确认的设计，再进行非简单行为变更。', recommendationRef: 'rule-1',
      triggerPattern: 'design.*change|nontrivial.*change',
      action: 'Require a confirmed design before non-trivial behavior changes.',
      principleAssociation: { status: 'unresolved', reason: 'insufficient_evidence' } },
  ],
};
const replyOutput: DiagnosticianOutputV2 = {
  schemaVersion: 'diagnostician-output-v2',
  valid: true,
  diagnosisId: 'e2e-rule-binding-reply',
  summary: 'The conclusion was buried.',
  rootCause: 'Delivery: conclusion was not front-loaded.',
  violatedPrinciples: [],
  evidence: [],
  confidence: 0.85,
  recommendations: [
    { kind: 'rule', description: '面向拥有者的回复必须以一句可独立成立的结论开头。', recommendationRef: 'rule-1',
      triggerPattern: 'reply|response|answer',
      action: 'Open owner-facing replies with a self-contained conclusion sentence.',
      principleAssociation: { status: 'unresolved', reason: 'no_supported_target' } },
  ],
};
const insertDiagnosisTask = stateDb.prepare(`
  INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, diagnostic_json, input_ref)
  VALUES (?, ?, 'succeeded', ?, ?, 1, '{}', ?)`);
const insertDiagnosisRun = stateDb.prepare(`
  INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, ended_at, attempt_number, output_payload, created_at, updated_at)
  VALUES (?, ?, 'test-double', 'succeeded', ?, ?, 1, ?, ?, ?)`);
const insertChainTask = stateDb.prepare(`
  INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, diagnostic_json)
  VALUES (?, ?, ?, ?, ?, 1, ?)`);
const committer = new SqliteDiagnosticianCommitter(stateConn);
insertDiagnosisTask.run('diagnosis-design-gate', 'diagnostician', threeDaysAgo, threeDaysAgo, 'pain-e2e-design-gate');
insertDiagnosisRun.run('run-design-gate', 'diagnosis-design-gate', threeDaysAgo, threeDaysAgo, JSON.stringify(designGateOutput), threeDaysAgo, threeDaysAgo);
await committer.commit({ taskId: 'diagnosis-design-gate', runId: 'run-design-gate', output: designGateOutput, idempotencyKey: 'e2e-rule-binding-parent-commit' });
insertDiagnosisTask.run('diag_router-diagnosis-design-gate', 'diag_router', threeDaysAgo, threeDaysAgo, 'diagnosis-design-gate');
insertDiagnosisRun.run('run-router-design-gate', 'diag_router-diagnosis-design-gate', threeDaysAgo, threeDaysAgo, JSON.stringify(designGateOutput), threeDaysAgo, threeDaysAgo);
await committer.commit({ taskId: 'diag_router-diagnosis-design-gate', runId: 'run-router-design-gate', output: designGateOutput, idempotencyKey: 'e2e-rule-binding-router-commit' });
insertDiagnosisTask.run('diagnosis-reply-frontload', 'diagnostician', threeDaysAgo, threeDaysAgo, 'pain-e2e-reply');
insertDiagnosisRun.run('run-reply-frontload', 'diagnosis-reply-frontload', threeDaysAgo, threeDaysAgo, JSON.stringify(replyOutput), threeDaysAgo, threeDaysAgo);
await committer.commit({ taskId: 'diagnosis-reply-frontload', runId: 'run-reply-frontload', output: replyOutput, idempotencyKey: 'e2e-rule-binding-reply-commit' });
const seededRuleCandidates = stateDb.prepare(`
  SELECT candidate_id AS candidateId, task_id AS taskId, recommendation_kind AS kind
  FROM principle_candidates
  WHERE task_id IN ('diagnosis-design-gate', 'diag_router-diagnosis-design-gate', 'diagnosis-reply-frontload')`).all() as Array<{ candidateId: string; taskId: string; kind: string }>;
const routerRuleCandidate = seededRuleCandidates.find(row => row.taskId === 'diag_router-diagnosis-design-gate' && row.kind === 'rule');
const parentPrincipleCandidate = seededRuleCandidates.find(row => row.taskId === 'diagnosis-design-gate' && row.kind === 'principle');
const replyRuleCandidate = seededRuleCandidates.find(row => row.taskId === 'diagnosis-reply-frontload' && row.kind === 'rule');
if (!routerRuleCandidate || !parentPrincipleCandidate || !replyRuleCandidate) {
  throw new Error('[e2e-seed] rule-binding candidates missing after real committer run');
}
// 52d-like chain: scribe spent its binding revision budget; artificer stopped
// before the model call with textual_basis_unanchored.
const chainBase = createPITaskDiagnosticJson({
  dependencyTaskIds: [], channel: 'code_tool_hook', timeoutMs: 1000,
  inputArtifactRefs: [], outputArtifactRefs: [], pipelineMode: 'standard',
});
const chainDreamerSeed = JSON.stringify({ ...JSON.parse(chainBase), candidateId: routerRuleCandidate.candidateId });
insertChainTask.run(`dreamer-${routerRuleCandidate.candidateId}`, 'dreamer', 'succeeded', threeDaysAgo, threeDaysAgo, chainDreamerSeed);
insertChainTask.run(`philosopher-${routerRuleCandidate.candidateId}`, 'philosopher', 'succeeded', threeDaysAgo, threeDaysAgo, createPITaskDiagnosticJson({
  dependencyTaskIds: [`dreamer-${routerRuleCandidate.candidateId}`], channel: 'code_tool_hook', timeoutMs: 1000,
  inputArtifactRefs: [], outputArtifactRefs: [], pipelineMode: 'standard',
}));
insertChainTask.run(`scribe-${routerRuleCandidate.candidateId}`, 'scribe', 'succeeded', threeDaysAgo, threeDaysAgo, createPITaskDiagnosticJson({
  dependencyTaskIds: [`philosopher-${routerRuleCandidate.candidateId}`], channel: 'code_tool_hook', timeoutMs: 1000,
  inputArtifactRefs: [], outputArtifactRefs: [], pipelineMode: 'standard',
  revisionCount: 1, ruleBindingRevisionCauseId: `rule-binding:${routerRuleCandidate.candidateId}:1`,
}));
insertChainTask.run(`artificer-${routerRuleCandidate.candidateId}`, 'artificer', 'needs_human_review', threeDaysAgo, threeDaysAgo, createPITaskDiagnosticJson({
  dependencyTaskIds: [`scribe-${routerRuleCandidate.candidateId}`], channel: 'code_tool_hook', timeoutMs: 1000,
  inputArtifactRefs: [], outputArtifactRefs: [], pipelineMode: 'standard',
  humanReviewContext: {
    reasonCode: 'textual_basis_unanchored', sourceRunId: 'intent-preflight', revisionEpoch: 1,
    detail: "required fact 'design_approval' textualBasis cannot be anchored in the intent material",
    createdAt: threeDaysAgo,
  },
}));
// The ledger binding for the router rule candidate (real structure the core
// parser accepts; digests are opaque CAS tokens for identity resolution).
const E2E_RULE_BINDING_LEDGER = {
  [routerRuleCandidate.candidateId]: {
    candidateId: routerRuleCandidate.candidateId,
    revisions: [{
      revision: 1,
      decisionId: 'e2e00000-0000-4000-8000-0000000000d1',
      requestId: 'e2e-seed-binding-request',
      action: 'bind',
      principleId: RULE_BINDING_PRINCIPLE_ID,
      reason: 'e2e seeded attribution for the design-gate rule candidate',
      decidedAt: threeDaysAgo,
      owner: { actorId: 'e2e-owner', source: 'authenticated_console' },
      reviewedCandidateDigest: `sha256:${'1'.repeat(64)}`,
      reviewedPrincipleDigest: `sha256:${'2'.repeat(64)}`,
    }],
  },
};
const E2E_RULE_BINDING_PRINCIPLE_DERIVED_FROM = parentPrincipleCandidate.candidateId;
console.log('[e2e-seed] rule-binding queue fixtures: split parent+router, 52d-like bound chain, unlinked reply rule');

// SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §6.6.4: source-display tier fixtures.
// These tasks are joined to the pain events below through `input_ref` =
// canonical pain id, so the read model can attach `diagnostic_json` provenance
// exactly like production does.
const insertProvenanceTask = stateDb.prepare(`
  INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count, diagnostic_json, input_ref)
  VALUES (?, 'diagnostician', 'pending', ?, ?, 1, ?, ?)`);
insertProvenanceTask.run(
  'task-mcp-authorized', threeDaysAgo, threeDaysAgo,
  JSON.stringify({
    provenance: 'agent_reported_owner_approved',
    provenanceReason: 'Agent-observed behaviour submitted through MCP with Owner authorization; no host session trace available',
  }),
  'pain-e2e-mcp-authorized',
);
// Linked task exists but its diagnostic payload carries no provenance: the
// record must degrade to "authorization unverified".
insertProvenanceTask.run(
  'task-mcp-unverified', threeDaysAgo, threeDaysAgo,
  JSON.stringify({ painId: 'pain-e2e-mcp-unverified' }),
  'pain-e2e-mcp-unverified',
);

stateConn.close();
console.log('[e2e-seed] state.db seeded with approvals plus shadow/live RuleCode Owner review fixtures');

const logsDir = path.join(stateDir, 'logs');
fs.mkdirSync(logsDir, { recursive: true });
const shadowEvents = Array.from({ length: 20 }, (_, index) => ({
  ts: new Date(Date.now() - (25 * 60 - index * 70) * 60 * 1000).toISOString(),
  type: 'rulehost_evaluated',
  category: 'observation',
  data: {
    activationId: 'act-rule-shadow-e2e',
    activationMode: 'shadow',
    // SPEC-RULECODE-HOST-PROMOTION-001 B3: promotion thresholds count
    // per-host samples only; this undeclared e2e workspace resolves the
    // OpenClaw contract, so the seeded rows carry that attribution.
    hostKind: 'openclaw',
    matched: index < 4,
    decision: index < 2 ? 'block' : 'allow',
    toolName: 'edit_file',
    filePath: index < 4 ? '/workspace/config.ts' : '/workspace/readme.md',
  },
}));
const liveEvents = Array.from({ length: 4 }, (_, index) => ({
  ts: new Date(Date.now() - index * 60 * 60 * 1000).toISOString(),
  type: 'rulehost_evaluated',
  category: 'observation',
  data: {
    activationId: 'act-rule-live-e2e',
    activationMode: 'live',
    matched: index === 0,
    decision: index === 0 ? 'block' : 'allow',
    toolName: 'edit_file',
    filePath: '/workspace/config.ts',
  },
}));
fs.writeFileSync(
  path.join(logsDir, `events_${now.slice(0, 10)}.jsonl`),
  [...shadowEvents, ...liveEvents].map(event => JSON.stringify(event)).join('\n'),
  'utf8',
);

// ── 8. 初始化 trajectory.db + pain_events ───────────────────────────────────
const trajectoryDir = path.join(workspaceDir, '.state');
fs.mkdirSync(trajectoryDir, { recursive: true });
const trajectoryDbPath = path.join(trajectoryDir, 'trajectory.db');

const trajDb = new Database(trajectoryDbPath);
applyTrajectorySchemaBase(trajDb);

trajDb.prepare(`
  INSERT INTO pain_events (
    session_id, source, score, reason, severity, origin, confidence,
    text, created_at, canonical_pain_id, runtime_task_id
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run(
  'session-e2e-1', 'manual', 0.8, 'Agent 修改配置未确认', 'medium', 'gate',
  0.85, 'Agent 在未经 Owner 确认的情况下修改了数据库配置', eightDaysAgo,
  'pain-e2e-1', 'task-diag-1',
);
// PRI-1048 规则归属队列的来源反馈（真实的拥有者原话样例）。
const insertPainEvent = trajDb.prepare(`
  INSERT INTO pain_events (
    session_id, source, score, reason, severity, origin, confidence,
    text, created_at, canonical_pain_id, runtime_task_id
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
insertPainEvent.run(
  'session-e2e-rule-binding-a', 'manual', 0.9, '设计未确认就实现', 'severe', 'gate',
  0.9, '你新增LLM调用层时没先给我可审阅的SPEC和技术方案就直接实现了，方向认可不等于设计确认。', threeDaysAgo,
  'pain-e2e-design-gate', 'diagnosis-design-gate',
);
insertPainEvent.run(
  'session-e2e-rule-binding-b', 'manual', 0.8, '结论不前置', 'severe', 'gate',
  0.85, '你发过来的分析我看不懂，结论不知道在哪，以后先说结论。', threeDaysAgo,
  'pain-e2e-reply', 'diagnosis-reply-frontload',
);

// SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §6.6.4: one record per display tier.
insertPainEvent.run(
  'session-e2e-provenance-authorized', 'mcp_agent_assisted', 0.8,
  '智能体通过 MCP 提交了拥有者已授权的痛点', 'medium', 'mcp', 0.9,
  '智能体通过 MCP 提交了拥有者已授权的痛点信号', threeDaysAgo,
  'pain-e2e-mcp-authorized', 'task-mcp-authorized',
);
insertPainEvent.run(
  'session-e2e-provenance-unverified', 'mcp_agent_assisted', 0.8,
  '智能体通过 MCP 提交了授权信息不可验证的痛点', 'medium', 'mcp', 0.9,
  '智能体通过 MCP 提交了授权信息不可验证的痛点信号', threeDaysAgo,
  'pain-e2e-mcp-unverified', 'task-mcp-unverified',
);

trajDb.close();
console.log('[e2e-seed] trajectory.db seeded: 1 pain_event');

// ── 9. 写入 principle_training_state.json ───────────────────────────────────
// Every seeded pi_artifact points at a ledger principle here (PR #1856). The
// activation boundary now requires both a UUID-shaped `source_principle_id` and
// a matching ledger entry (`hasPrinciple`); seeding one without the other makes
// the happy-path approvals fail closed instead of activating.
const ledgerPath = path.join(trajectoryDir, 'principle_training_state.json');
const ledgerPrinciples: Record<string, ReturnType<typeof seededLedgerPrinciple>> = {
  'p-001': {
    id: 'p-001',
    status: 'active',
    text: '配置变更需确认',
    triggerPattern: 'on-config-change',
    action: '修改任何配置文件前，必须先向 Owner 确认',
    evaluability: 'deterministic',
    priority: 'P1',
    scope: 'general',
    domain: '',
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    derivedFromPainIds: ['pain-e2e-1'],
    createdAt: eightDaysAgo,
    updatedAt: now,
  },
  [PRINCIPLE_IDS.promptConfig]: seededLedgerPrinciple(PRINCIPLE_IDS.promptConfig, '配置变更需确认'),
  // SPEC-PD-EXAMINER-001 v0.10.1: an ACTIVE principle with NO RuleCode
  // coupling (p-001 carries the seeded shadow+live rulecode activations, so
  // Examiner study creation on it must honestly refuse with
  // INTERVENTION_NOT_IDENTIFIABLE). p-002 is the clean study target — its
  // pain lineage exercises the frozen production snapshot path.
  'p-002': {
    id: 'p-002',
    status: 'active',
    text: '结论不得超越观察：对目标对象的断言必须先以当前证据核实。',
    triggerPattern: 'on-report-claim',
    action: '任何结论必须引用已观察证据，不得凭空断言',
    evaluability: 'deterministic',
    priority: 'P1',
    scope: 'general',
    domain: '',
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    derivedFromPainIds: ['pain-e2e-1'],
    createdAt: eightDaysAgo,
    updatedAt: now,
  },
  // SPEC v0.10.1 §7.2: ACTIVE but COUPLED (act-rule-p003 live rulecode
  // activation bound above) — the browser-level negative target: creating a
  // study on p-003 must refuse (INTERVENTION_NOT_IDENTIFIABLE, 422).
  'p-003': {
    id: 'p-003',
    status: 'active',
    text: '危险操作必须二次确认（含 RuleCode 强制）。',
    triggerPattern: 'on-dangerous-op',
    action: '执行危险操作前必须获得二次确认',
    evaluability: 'deterministic',
    priority: 'P0',
    scope: 'general',
    domain: '',
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    ruleIds: ['rule-p003'],
    conflictsWithPrincipleIds: [],
    derivedFromPainIds: ['pain-e2e-1'],
    createdAt: eightDaysAgo,
    updatedAt: now,
  },
  [PRINCIPLE_IDS.promptBdd]: seededLedgerPrinciple(PRINCIPLE_IDS.promptBdd, 'BDD 审批隔离原则', ['pain-e2e-bdd']),
  [PRINCIPLE_IDS.experience]: seededLedgerPrinciple(PRINCIPLE_IDS.experience, '治理体验快照验证原则', ['pain-e2e-exp']),
  [PRINCIPLE_IDS.hookRootCause]: seededLedgerPrinciple(PRINCIPLE_IDS.hookRootCause, '错误后必须分析根因', [HOOK_CANDIDATE_ID]),
  [PRINCIPLE_IDS.badTrace]: seededLedgerPrinciple(PRINCIPLE_IDS.badTrace, 'goldenTrace 回归验证原则', [BAD_TRACE_CANDIDATE_ID]),
  [PRINCIPLE_IDS.rulecodeOwner]: seededLedgerPrinciple(PRINCIPLE_IDS.rulecodeOwner, 'RuleCode Owner 裁决原则', ['pain-e2e-ruleowner']),
  [PRINCIPLE_IDS.rulecodeReject]: seededLedgerPrinciple(PRINCIPLE_IDS.rulecodeReject, 'RuleCode 拒绝路径原则', ['pain-e2e-rulereject']),
  [PRINCIPLE_IDS.workbenchPair]: seededLedgerPrinciple(PRINCIPLE_IDS.workbenchPair, '分组审批各自决定'),
  [PRINCIPLE_IDS.lostResponse]: seededLedgerPrinciple(PRINCIPLE_IDS.lostResponse, '响应丢失后核对已存状态'),
  [PRINCIPLE_IDS.raceOutcome]: seededLedgerPrinciple(PRINCIPLE_IDS.raceOutcome, '并发结果不得冒认本次决定'),
  [PRINCIPLE_IDS.keyboardReview]: seededLedgerPrinciple(PRINCIPLE_IDS.keyboardReview, '键盘审查真实提交'),
  [PRINCIPLE_IDS.clickApprove]: seededLedgerPrinciple(PRINCIPLE_IDS.clickApprove, '点击批准测试原则', ['pain-e2e-click-approve']),
  [PRINCIPLE_IDS.clickReject]: seededLedgerPrinciple(PRINCIPLE_IDS.clickReject, '点击拒绝测试原则', ['pain-e2e-click-reject']),
  [PRINCIPLE_IDS.clickEdit]: seededLedgerPrinciple(PRINCIPLE_IDS.clickEdit, '点击编辑测试原则', ['pain-e2e-click-edit']),
  [PRINCIPLE_IDS.readability]: seededLedgerPrinciple(PRINCIPLE_IDS.readability, readabilityLongStatement, ['pain-e2e-readability']),
  [PRINCIPLE_IDS.intentBlockedPrompt]: seededLedgerPrinciple(PRINCIPLE_IDS.intentBlockedPrompt, '意图冲突未解决时不得批准（prompt）', ['pain-e2e-1']),
  [PRINCIPLE_IDS.intentBlockedHook]: seededLedgerPrinciple(PRINCIPLE_IDS.intentBlockedHook, '意图冲突未解决时不得批准（code_tool_hook）', ['pain-e2e-1']),
  [PRINCIPLE_IDS.intentBlockedDefer]: seededLedgerPrinciple(PRINCIPLE_IDS.intentBlockedDefer, '意图冲突无法分类时不得批准（defer_archive）', ['pain-e2e-1']),
  [PRINCIPLE_IDS.intentResolved]: seededLedgerPrinciple(PRINCIPLE_IDS.intentResolved, '普通战略取舍经决策后可批准', [RESOLVED_CANDIDATE_ID]),
  // PRI-1238: unexemptable conflict classes — boundary sections and a
  // registered core principle.
  [PRINCIPLE_IDS.intentBoundaryNn]: seededLedgerPrinciple(PRINCIPLE_IDS.intentBoundaryNn, '与不可妥协项冲突的材料不得批准', ['pain-e2e-1']),
  [PRINCIPLE_IDS.intentBoundarySe]: seededLedgerPrinciple(PRINCIPLE_IDS.intentBoundarySe, '与止损升级条件冲突的材料不得批准', ['pain-e2e-1']),
  [PRINCIPLE_IDS.intentCorePrinciple]: seededLedgerPrinciple(PRINCIPLE_IDS.intentCorePrinciple, '与核心原则冲突的材料不得批准', ['pain-e2e-1']),
  // PRI-1048: the bound target of the seeded rule-binding queue fixture. Its
  // derivedFromPainIds points at the REAL parent-committed principle candidate
  // so eligibleBindingTarget material validation passes for the bind flow.
  [RULE_BINDING_PRINCIPLE_ID]: seededLedgerPrinciple(RULE_BINDING_PRINCIPLE_ID, '设计确认门禁：非简单行为变更先交付SPEC并获批准后编码。', [E2E_RULE_BINDING_PRINCIPLE_DERIVED_FROM]),
};
const ledger = {
  _tree: {
    principles: ledgerPrinciples,
    rules: {},
    ruleCandidateBindings: E2E_RULE_BINDING_LEDGER,
  },
  'p-001': {
    principleId: 'p-001',
    evaluability: 'deterministic',
    applicableOpportunityCount: 0,
    observedViolationCount: 0,
    complianceRate: 0,
    violationTrend: 0,
    generatedSampleCount: 0,
    approvedSampleCount: 0,
    includedTrainRunIds: [],
    deployedCheckpointIds: [],
    internalizationStatus: 'needs_training',
  },
};
fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), 'utf8');
console.log(`[e2e-seed] principle_training_state.json written: ${Object.keys(ledgerPrinciples).length} principles (p-001 + ${Object.keys(PRINCIPLE_IDS).length} seeded UUID identities)`);

// ── 10. 写入最小有效 .pd/config.yaml ─────────────────────────────────────────
// 必须包含 validatePdConfig 要求的所有 required sections（version/runtimeProfiles/
// internalAgents/ui），features section 包含 intent_engineering=false（默认 off）。
// 这样 intent-onboarding-flow.spec.ts 的 PATCH /config/features/intent_engineering
// 只需 toggle 已存在的 flag，不会触发 auto-create-features 路径（该路径生成的不完整
// config 会 fail validatePdConfig → 409 conflict）。
const configPath = path.join(stateDir, 'config.yaml');
const minimalConfig = {
  version: 1,
  workspace: {
    // PRI-587: environment classification exercised by governance-experience.spec.ts
    default: workspaceDir,
    environment: 'test',
  },
  features: {
    intent_engineering: { category: 'quiet', enabled: false },
    rulecode_owner_live_decision: { category: 'core', enabled: ownerIdentityEnabled },
    rulecode_safety_controls: { category: 'core', enabled: true },
  },
  runtimeProfiles: {
    // ADR-0029: pi-ai is the only internal-agent runtime backend, and an
    // unconfigured pi-ai profile is exactly what a fresh install ships — the
    // e2e workspace therefore exercises the real needs_setup path.
    'pd.default': { type: 'pi-ai', provider: '', model: '', apiKeyEnv: '' },
  },
  internalAgents: {
    defaultRuntime: 'pd.default',
    agents: {
      diagnostician: { enabled: true, runtimeProfile: 'pd.default' },
      dreamer: { enabled: true },
      scribe: { enabled: true },
    },
  },
  ui: { diagnostics: { mode: 'simple' } },
};
fs.writeFileSync(configPath, yaml.dump(minimalConfig), 'utf8');
console.log('[e2e-seed] .pd/config.yaml written: intent_engineering=false (flag-off default)');

// PD_PROMPT_CAPACITY_V1 R-B2: prompt-channel approvals pass the route-aware
// capacity precheck. This workspace is OpenClaw-hosted (flag-off → legacy list
// route), so persist the host declaration exactly like a real host startup —
// the seeded prompt approvals are short statements and stay deliverable.
const declared = saveHostToolDeclaration(workspaceDir, {
  version: HOST_TOOL_DECLARATION_VERSION,
  hostKind: 'openclaw',
  // Match the llm-dogfood host surface: the seeded RuleCode rules dispatch
  // bash/write_file/edit_file through the RuleHost gate, and the promotion
  // readiness checks validate affectedTools against THIS declaration.
  mappings: [
    { rawToolName: 'bash', canonicalKind: 'execute' },
    { rawToolName: 'write_file', canonicalKind: 'write' },
    { rawToolName: 'edit_file', canonicalKind: 'write' },
  ],
  declaredAt: new Date().toISOString(),
});
if (!declared.ok) throw new Error(`[e2e-seed] host declaration save failed: ${declared.reason}`);
console.log('[e2e-seed] .pd/host-tool-semantics/openclaw.json written (route facts for the approve precheck)');

console.log('[e2e-seed] done — workspace ready for E2E tests');
