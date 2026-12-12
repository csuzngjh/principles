/**
 * Initial shadow approval digest binding — production write path regression.
 *
 * Root defect: a RulePolicy approved into shadow committed ONLY the activation
 * row; the Owner-approved artifact-digest decision (activation_decisions) was
 * never written, so the production gate skipped the rule forever with
 * policy_digest_unbound. Every pre-existing shadow test seeded that decision
 * row manually, so the defect was invisible. This suite drives the REAL write
 * path — approval queue → owner approve → dispatcher confirm — and forbids any
 * manual seeding of activation_decisions.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ActivationDispatcher,
  RuleHostWriter,
  SqliteActivationStateStore,
  SqliteApprovalQueueStore,
  SqlitePIArtifactStore,
  computeArtifactDigest,
  mapPiArtifactRow,
  type PIArtifactSnapshot,
} from '@principles/core/runtime';
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
import {
  LABEL,
  SESSION,
  createWorkspace,
  handWrittenPolicy,
  removeWorkspace,
  seedPolicy,
  writeEvent,
  type Workspace,
} from './helpers/rule-policy-gate-fixture.js';

const TRUSTED_PD = '/opt/pd-test/bin/pd';
const OWNER = { ownerId: 'owner-test', credentialId: 'cred-test', authenticationMethod: 'cli_owner_credential' as const };

let workspace: Workspace;

beforeEach(() => {
  workspace = createWorkspace();
});

afterEach(() => {
  removeWorkspace(workspace);
});

function makeGate() {
  return createProductionRuleHostGate({
    hostKind: 'codex',
    projectDir: workspace.project,
    rulePolicy: { pdBinary: { trusted: [TRUSTED_PD], source: 'path_lookup' } },
  });
}

const PRINCIPLE_UUID = 'a0000000-0000-4000-8000-000000000001';

function insertRuleArtifact(ruleId: string): string {
  const artifactId = `art-${ruleId}`;
  const policy = handWrittenPolicy({ label: LABEL, appliesTo: ['write'], triggerKind: 'write', customChecks: [] });
  // The dispatcher's activation identity boundary requires a ledger-shaped
  // UUID principle id; the fixture default 'P-HAND-1' is not activation-shaped.
  policy.principleId = PRINCIPLE_UUID;
  const content = {
    ruleId,
    ruleLineageId: `lineage-${ruleId}`,
    rulePolicy: policy,
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId, versionSequence: 1, ruleLineageId: `lineage-${ruleId}` },
    inputContract: {},
    generationReport: {
      rounds: 1,
      strictness: 'medium',
      triggerBudget: 0.25,
      attempts: [{ round: 1, failures: [] }],
      final: {
        test: { total: 0, passed: 0, failed: 0, results: [] },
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
          unknownShare: 0,
          targetUnprovenShare: 0,
          applicableJudgements: 0,
          unknownJudgements: 0,
          targetUnprovenJudgements: 0,
          simulatedEnforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
          simulatedEnforcementSource: 'suggested',
          firstTriggers: [],
          samples: [],
        },
      },
    },
  };
  workspace.connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(artifactId, 'rule', `task-${artifactId}`, PRINCIPLE_UUID, ruleId, '[]', 'validated', JSON.stringify(content),
    '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
  return artifactId;
}

function makeDispatcher() {
  const artifactStore = new SqlitePIArtifactStore(workspace.connection);
  const artifactReadModel = {
    getArtifactById: async (id: string): Promise<PIArtifactSnapshot | null> => {
      const rec = await artifactStore.getArtifactById(id);
      if (!rec) return null;
      return {
        artifactId: rec.artifactId,
        artifactKind: rec.artifactKind,
        sourceTaskId: rec.sourceTaskId,
        sourcePrincipleId: rec.sourcePrincipleId,
        sourceRuleId: rec.sourceRuleId,
        lineageArtifactIds: rec.lineageArtifactIds,
        validationStatus: rec.validationStatus,
        contentJson: rec.contentJson,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      };
    },
  };
  const stateStore = new SqliteActivationStateStore(workspace.connection);
  const approvalStore = new SqliteApprovalQueueStore(workspace.connection);
  const dispatcher = new ActivationDispatcher(
    artifactReadModel,
    stateStore,
    { writers: [new RuleHostWriter()], approvalQueueStore: approvalStore },
  );
  return { dispatcher, approvalStore };
}

function decisionRows(activationId: string) {
  return workspace.connection.getDb().prepare(
    `SELECT decision, principal_kind, artifact_digest, enforcement_json, reason_code, owner_id, credential_id
     FROM activation_decisions WHERE activation_id = ?`,
  ).all(activationId) as Array<Record<string, unknown>>;
}

function shadowCounters(ruleId: string) {
  return workspace.connection.getDb().prepare(
    `SELECT applicable_count AS n FROM policy_session_counters WHERE rule_id = ? AND mode = 'shadow' AND host_session_id = ?`,
  ).get(ruleId, SESSION) as { n: number } | undefined;
}

async function approveIntoShadow(ruleId: string, withOwnerDecision = true) {
  const artifactId = insertRuleArtifact(ruleId);
  const { dispatcher, approvalStore } = makeDispatcher();
  const now = '2026-12-12T12:00:00.000Z';
  const base = {
    artifactId,
    channel: 'code_tool_hook' as const,
    actor: { kind: 'human' as const, userId: OWNER.ownerId },
    now,
  };
  // confirm:true persists the approval row; confirm:false is the dry-run preview
  // that returns a synthetic id without writing anything.
  const queued = await dispatcher.dispatch({ ...base, rolloutDecision: 'auto_activate', confirm: true });
  if (queued.decision !== 'queued_for_approval') throw new Error(`expected queued_for_approval, got ${queued.decision}: ${JSON.stringify(queued)}`);
  const approved = await approvalStore.approve(queued.approvalId, OWNER.ownerId);
  if (!approved.ok) throw new Error(`approval failed: ${JSON.stringify(approved)}`);
  const result = await dispatcher.dispatch({
    ...base,
    rolloutDecision: 'approved',
    approvalId: queued.approvalId,
    confirm: true,
    ...(withOwnerDecision ? { shadowOwnerDecision: OWNER } : {}),
  });
  return { result, artifactId };
}

describe('initial shadow approval writes the digest-binding decision (production write path)', () => {
  it('Owner approve into shadow → activation_decisions row exists with digest + enforcement, gate evaluates and counts shadow', async () => {
    const { result } = await approveIntoShadow('rule-shadow-path');
    expect(result.decision).toBe('activated');
    if (result.decision !== 'activated') return;

    const rows = decisionRows(result.activationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      decision: 'continue_observing',
      principal_kind: 'configured_owner',
      reason_code: 'initial_shadow_approval',
      owner_id: OWNER.ownerId,
      credential_id: OWNER.credentialId,
    });
    expect(typeof rows[0].artifact_digest).toBe('string');
    expect(String(rows[0].artifact_digest)).toMatch(/^sha256:/);
    expect(rows[0].enforcement_json).not.toBeNull();

    const gate = makeGate();
    const event = writeEvent(workspace);
    const gateResult = await gate(event);
    // Shadow never delivers or blocks, and policyEvaluated is a LIVE-only marker;
    // the evaluation evidence is the shadow counter + ledger row asserted below.
    expect(gateResult.decision).not.toBe('block');
    const counter = shadowCounters('rule-shadow-path');
    expect(counter).toBeDefined();
    expect(counter!.n).toBeGreaterThanOrEqual(1);
    const ledgerRows = workspace.ledger.listDecisionsForSession(workspace.project, SESSION, 100);
    expect(ledgerRows.some((row) => row.ruleId === 'rule-shadow-path' && row.mode === 'shadow')).toBe(true);
  });

  it('negative: artifact content mutated after approval → shadow rule is never evaluated', async () => {
    const { result, artifactId } = await approveIntoShadow('rule-shadow-tamper');
    expect(result.decision).toBe('activated');
    workspace.connection.getDb().prepare(`UPDATE pi_artifacts SET content_json = json_replace(content_json, '$.rulePolicy.messages.why', 'tampered') WHERE artifact_id = ?`).run(artifactId);

    const gate = makeGate();
    const gateResult = await gate(writeEvent(workspace));
    expect(gateResult.metadata?.policyEvaluated).not.toBe(true);
    expect(shadowCounters('rule-shadow-tamper')).toBeUndefined();
    const ledgerRows = workspace.ledger.listDecisionsForSession(workspace.project, SESSION, 100);
    expect(ledgerRows.some((row) => row.ruleId === 'rule-shadow-tamper')).toBe(false);
  });

  it('negative: dispatch without the owner decision input is refused fail-closed (no activation, no decision)', async () => {
    const { result } = await approveIntoShadow('rule-shadow-noowner', false);
    expect(result.decision).toBe('refused');
    if (result.decision === 'refused') {
      expect(result.reason).toBe('shadow_owner_decision_required');
    }
    const activations = workspace.connection.getDb().prepare(
      `SELECT COUNT(*) AS n FROM activations WHERE channel = 'code_tool_hook' AND deactivated_at IS NULL`,
    ).get() as { n: number };
    expect(activations.n).toBe(0);
  });

  it('negative: shadow activation without any owner decision row is not evaluated (legacy-seeded shape)', async () => {
    await seedPolicy(workspace.connection, { ruleId: 'rule-shadow-legacy', action: 'code_tool_hook_shadow_activate', enforcement: null, omitApproval: true });
    const gate = makeGate();
    const gateResult = await gate(writeEvent(workspace));
    expect(gateResult.metadata?.policyEvaluated).not.toBe(true);
    expect(shadowCounters('rule-shadow-legacy')).toBeUndefined();
  });
});
