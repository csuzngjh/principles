import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  RuleCodeOwnerDecisionService,
  SqliteActivationSafetyStore,
  computeArtifactDigest,
  mapPiArtifactRow,
  type ActivationDecisionRecord,
  type OwnerPromotionActor,
  type PiArtifactRow,
} from '@principles/core/runtime';
import { validateRulePolicyArtifactContent } from '@principles/core/runtime/internalization/rule-policy-gate';
import {
  evaluatePolicyChallengerPromotionReadiness,
  evaluatePolicyRollbackPromotionReadiness,
  policyRollbackActivationIdentity,
  readPolicyChallengerStatuses,
  syncPolicyChallengerCandidates,
} from '../src/rule-policy-challenger.js';
import { loadActivePolicies } from '../src/rule-policy-active.js';
import { createPolicyRefinerEvidenceProvider } from '../src/rule-policy-refiner-evidence.js';
import { createWorkspace, handWrittenPolicy, removeWorkspace, seedPolicy, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const workspaces: Workspace[] = [];
afterEach(() => { for (const workspace of workspaces.splice(0)) removeWorkspace(workspace); });

const LINEAGE = 'lineage-challenger-governance';
const ENFORCEMENT = { start: 'remind' as const, escalateAfterReminders: null, waiverQuota: 1 };

function report(policy: ReturnType<typeof handWrittenPolicy>) {
  const results = policy.tests.map((test) => ({
    id: test.id,
    origin: test.origin,
    expected: test.expect,
    actual: test.expect === 'trigger' ? 'true' as const : 'false' as const,
    pass: true,
    unknownFactIds: [],
  }));
  return {
    rounds: 1,
    strictness: 'medium' as const,
    triggerBudget: 0.25,
    attempts: [{ round: 1, failures: [] }],
    final: {
      test: { total: results.length, passed: results.length, failed: 0, results },
      matrixFailures: [],
      replay: {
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
        simulatedEnforcement: ENFORCEMENT,
        simulatedEnforcementSource: 'suggested' as const,
        firstTriggers: [],
        samples: [],
      },
    },
  };
}

function envelope(versionSequence: number, inputContract: Record<string, unknown>): Record<string, unknown> {
  const policy = handWrittenPolicy({});
  const ruleId = `policy_${createHash('sha256').update(`${policy.principleId}:${versionSequence}`).digest('hex').slice(0, 16)}`;
  return {
    ruleId,
    ruleLineageId: LINEAGE,
    rulePolicy: policy,
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId, versionSequence, ruleLineageId: LINEAGE },
    inputContract: {
      hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true, exemptPrefixes: [] },
      ...inputContract,
    },
    generationReport: report(policy),
  };
}

function artifactRow(artifactId: string, artifactKind: 'rule' | 'principle', validationStatus: 'validated' | 'pending', content: Record<string, unknown>): PiArtifactRow {
  return {
    artifact_id: artifactId,
    artifact_kind: artifactKind,
    source_task_id: `task-${artifactId}`,
    source_principle_id: 'P-HAND-1',
    source_rule_id: String(content.ruleId),
    lineage_artifact_ids: '[]',
    validation_status: validationStatus,
    content_json: JSON.stringify(content),
    created_at: '2026-12-08T00:00:00.000Z',
    updated_at: '2026-12-08T00:00:00.000Z',
  };
}

function insertArtifact(workspace: Workspace, row: PiArtifactRow): void {
  workspace.connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
}

function ownerActor(): OwnerPromotionActor {
  return {
    principal: { kind: 'configured_owner', ownerId: 'owner-test' },
    authentication: { method: 'cli_owner_credential', credentialId: 'cred-test' },
    operator: { kind: 'local_user', operatorId: 'tester' },
  };
}

async function seedLiveAndCandidate(workspace: Workspace): Promise<{ liveArtifactId: string; candidateArtifactId: string; candidateRuleId: string }> {
  const liveArtifactId = 'art-seed-live';
  const live = envelope(1, {});
  await seedPolicy(workspace.connection, {
    ruleId: 'seed-live',
    action: 'code_tool_hook_live_activate',
    enforcement: ENFORCEMENT,
    rewriteContent: () => live,
  });
  const candidateContent = envelope(2, { refinementOfArtifactId: liveArtifactId, suggestedEnforcement: ENFORCEMENT });
  const candidateArtifactId = 'art-candidate-policy';
  insertArtifact(workspace, artifactRow(candidateArtifactId, 'principle', 'pending', candidateContent));
  return { liveArtifactId, candidateArtifactId, candidateRuleId: candidateContent.ruleId };
}

describe('RulePolicy challenger governance', () => {
  it('starts a pending Refiner candidate, blocks approval before completion, then Owner approval atomically replaces live', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);

    const sync = await syncPolicyChallengerCandidates(workspace.gov);
    expect(sync.started).toHaveLength(1);
    expect(sync.skipped).toEqual([]);
    const statuses = await readPolicyChallengerStatuses(workspace.gov);
    expect(statuses).toHaveLength(1);
    const status = statuses[0];
    expect(status?.trial.complete).toBe(false);
    expect(status?.artifactDigest.startsWith('sha256:')).toBe(true);

    const before = await evaluatePolicyChallengerPromotionReadiness({ workspaceDir: workspace.gov, ownerIdentity: ownerActor() }, {
      activationId: status?.activationId ?? '', expectedArtifactId: ids.candidateArtifactId, expectedArtifactDigest: status?.artifactDigest ?? '',
      expectedControlVersion: status?.controlVersion ?? 1, idempotencyKey: 'approve-test', reasonCode: 'challenger_trial_completed', note: 'reviewed', confirmed: false, dryRun: true,
    });
    expect(before.status).toBe('blocked');
    expect(before.failedChecks.map((check) => check.reasonCode)).toContain('challenger_trial_incomplete');

    workspace.connection.getDb().prepare(`
      INSERT INTO policy_session_counters (rule_id, mode, host_session_id, applicable_count, first_at, last_at)
      VALUES (?, 'challenger', 'session-trial', 50, ?, ?)
    `).run(ids.candidateRuleId, '2026-12-08T00:01:00.000Z', '2026-12-08T00:02:00.000Z');
    const completed = (await readPolicyChallengerStatuses(workspace.gov))[0];
    expect(completed?.trial.complete).toBe(true);
    expect(completed?.trial.complete && completed.trial.reason).toBe('judgment_budget');

    const service = new RuleCodeOwnerDecisionService({
      ownerLiveDecisionEnabled: () => true,
      safetyControlsEnabled: () => true,
      evaluateReadiness: (request) => evaluatePolicyChallengerPromotionReadiness({ workspaceDir: workspace.gov, ownerIdentity: ownerActor() }, request),
      commitPromotion: (input) => new SqliteActivationSafetyStore(workspace.connection).commitPromotion(input),
      newDecisionId: () => 'decision-owner-approve',
      now: () => '2026-12-08T00:03:00.000Z',
    });
    const promoted = await service.promote({
      activationId: completed?.activationId ?? '', expectedArtifactId: ids.candidateArtifactId, expectedArtifactDigest: completed?.artifactDigest ?? '',
      expectedControlVersion: completed?.controlVersion ?? 1, idempotencyKey: 'approve-test', reasonCode: 'challenger_trial_completed',
      note: 'The challenger is narrower and passed the trial.', enforcement: ENFORCEMENT, confirmed: true,
    }, ownerActor());
    expect(promoted.ok).toBe(true);

    const active = loadActivePolicies(workspace.connection).active;
    expect(active.filter((policy) => policy.ruleLineageId === LINEAGE && policy.mode === 'live').map((policy) => policy.artifactId)).toEqual([ids.candidateArtifactId]);
    expect(active.some((policy) => policy.artifactId === ids.liveArtifactId)).toBe(false);
    const decisions: unknown = workspace.connection.getDb().prepare(`SELECT decision, principal_kind FROM activation_decisions WHERE artifact_id = ? ORDER BY rowid`).all(ids.candidateArtifactId);
    expect(JSON.stringify(decisions)).toContain('continue_observing');
    expect(JSON.stringify(decisions)).toContain('promote_live');
  });

  it('starts at most one challenger per lineage even when multiple pending candidates are scanned in one cycle', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    const secondContent = envelope(3, { refinementOfArtifactId: ids.liveArtifactId, suggestedEnforcement: ENFORCEMENT });
    insertArtifact(workspace, artifactRow('art-candidate-policy-second', 'principle', 'pending', secondContent));

    const sync = await syncPolicyChallengerCandidates(workspace.gov);
    expect(sync.started).toHaveLength(1);
    expect(sync.skipped).toEqual([expect.objectContaining({ reason: 'challenger_already_active' })]);
    const count: unknown = workspace.connection.getDb().prepare(`
      SELECT COUNT(*) AS n FROM activations WHERE action = 'code_tool_hook_challenger_activate' AND deactivated_at IS NULL
    `).get();
    expect(count).toMatchObject({ n: 1 });
  });

  it('keeps live/challenger comparison pairs when newer shadow noise exceeds the legacy 1000-row display bound', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    await syncPolicyChallengerCandidates(workspace.gov);
    const status = (await readPolicyChallengerStatuses(workspace.gov))[0];
    if (status === undefined) throw new Error('challenger status missing');
    const activatedMs = Date.parse(status.activatedAt);
    const liveRuleId = envelope(1, {}).ruleId;
    const record = (input: { readonly mode: 'live' | 'shadow' | 'challenger'; readonly ruleId: string; readonly artifactId: string; readonly toolCallId: string; readonly offsetMs: number; readonly conclusion: 'observe' | 'block' }) => workspace.ledger.recordDecision({
      ruleId: input.ruleId, ruleLineageId: LINEAGE, artifactId: input.artifactId, activationId: `activation-${input.mode}`,
      mode: input.mode, hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: 'session-compare', toolCallId: input.toolCallId,
      exprResult: 'true', conclusion: input.conclusion, missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: input.mode !== 'challenger',
    }, new Date(activatedMs + input.offsetMs));

    record({ mode: 'live', ruleId: liveRuleId, artifactId: ids.liveArtifactId, toolCallId: 'same-physical-call', offsetMs: 1, conclusion: 'block' });
    record({ mode: 'challenger', ruleId: ids.candidateRuleId, artifactId: ids.candidateArtifactId, toolCallId: 'same-physical-call', offsetMs: 2, conclusion: 'observe' });
    for (let index = 0; index < 1001; index += 1) {
      record({ mode: 'shadow', ruleId: liveRuleId, artifactId: ids.liveArtifactId, toolCallId: `shadow-noise-${index}`, offsetMs: 10 + index, conclusion: 'observe' });
    }

    const compared = (await readPolicyChallengerStatuses(workspace.gov))[0];
    expect(compared?.comparison.pairedDecisions).toBe(1);
    expect(compared?.comparison.moreBlocks).toBe(0);
    expect(compared?.comparison.fewerBlocks).toBe(1);
  });

  it('rejects a challenger atomically without touching live and feeds the Owner reason into the next Refiner input', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    await syncPolicyChallengerCandidates(workspace.gov);
    const status = (await readPolicyChallengerStatuses(workspace.gov))[0];
    expect(status).toBeDefined();
    if (status === undefined) throw new Error('challenger status missing');

    const decision: ActivationDecisionRecord = {
      decisionId: 'decision-owner-reject',
      subject: { kind: 'activation', activationId: status.activationId, artifactId: status.artifactId, artifactDigest: status.artifactDigest },
      decision: 'reject_after_shadow',
      principal: ownerActor().principal,
      authentication: ownerActor().authentication,
      operator: ownerActor().operator,
      reasonCode: 'owner_rejected_challenger',
      note: 'The replacement blocks routine single-file edits.',
      evidenceSnapshotId: null,
      decidedAt: '2026-12-08T00:04:00.000Z',
    };
    await new SqliteActivationSafetyStore(workspace.connection).rejectPolicyChallenger(decision, 'reject-test');
    const active = loadActivePolicies(workspace.connection).active;
    expect(active.some((policy) => policy.artifactId === ids.candidateArtifactId)).toBe(false);
    expect(active.some((policy) => policy.artifactId === ids.liveArtifactId && policy.mode === 'live')).toBe(true);
    expect((await readPolicyChallengerStatuses(workspace.gov)).length).toBe(0);

    const provider = createPolicyRefinerEvidenceProvider(workspace.gov);
    const input = await provider.prepareInput({ artifactId: ids.liveArtifactId, ruleLineageId: LINEAGE });
    expect(input.rejectionReasons.join('\n')).toContain('The replacement blocks routine single-file edits.');
  });

  it('rolls back atomically to a previously Owner-approved version with explicit enforcement', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    await syncPolicyChallengerCandidates(workspace.gov);
    const status = (await readPolicyChallengerStatuses(workspace.gov))[0];
    if (status === undefined) throw new Error('challenger status missing');
    workspace.connection.getDb().prepare(`INSERT INTO policy_session_counters VALUES (?, 'challenger', 'session-trial', 50, ?, ?)`)
      .run(ids.candidateRuleId, '2026-12-08T00:01:00.000Z', '2026-12-08T00:02:00.000Z');
    const approveService = new RuleCodeOwnerDecisionService({
      ownerLiveDecisionEnabled: () => true,
      safetyControlsEnabled: () => true,
      evaluateReadiness: (request) => evaluatePolicyChallengerPromotionReadiness({ workspaceDir: workspace.gov, ownerIdentity: ownerActor() }, request),
      commitPromotion: (input) => new SqliteActivationSafetyStore(workspace.connection).commitPromotion(input),
      newDecisionId: () => 'decision-owner-approve',
      now: () => '2026-12-08T00:03:00.000Z',
    });
    const approved = await approveService.promote({
      activationId: status.activationId, expectedArtifactId: ids.candidateArtifactId, expectedArtifactDigest: status.artifactDigest,
      expectedControlVersion: status.controlVersion, idempotencyKey: 'approve-test', reasonCode: 'challenger_trial_completed',
      note: 'approved', enforcement: ENFORCEMENT, confirmed: true,
    }, ownerActor());
    expect(approved.ok).toBe(true);

    const targetRow: unknown = workspace.connection.getDb().prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(ids.liveArtifactId);
    if (typeof targetRow !== 'object' || targetRow === null) throw new Error('target artifact missing');
    const row = targetRow as PiArtifactRow;
    const targetDigest = computeArtifactDigest(mapPiArtifactRow(row));
    const content = validateRulePolicyArtifactContent(JSON.parse(row.content_json));
    if (!content.ok) throw new Error('target content invalid');
    const idempotencyKey = `rollback-${ids.liveArtifactId}`;
    const identity = policyRollbackActivationIdentity(content.content.ruleId, ids.liveArtifactId, idempotencyKey);
    const current = loadActivePolicies(workspace.connection).active.find((policy) => policy.mode === 'live' && policy.artifactId === ids.candidateArtifactId);
    if (current === undefined) throw new Error('current live missing');
    const rollbackService = new RuleCodeOwnerDecisionService({
      ownerLiveDecisionEnabled: () => true,
      safetyControlsEnabled: () => true,
      evaluateReadiness: (request) => evaluatePolicyRollbackPromotionReadiness({ workspaceDir: workspace.gov, ownerIdentity: ownerActor() }, request),
      commitPromotion: (input) => new SqliteActivationSafetyStore(workspace.connection).commitPromotion(input),
      newDecisionId: () => 'decision-owner-rollback',
      now: () => '2026-12-08T00:05:00.000Z',
    });
    const rolledBack = await rollbackService.promote({
      activationId: identity.activationId,
      expectedArtifactId: ids.liveArtifactId,
      expectedArtifactDigest: targetDigest,
      expectedControlVersion: 1,
      idempotencyKey,
      reasonCode: 'owner_rollback_to_approved_version',
      note: 'Rollback after owner review.',
      enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
      rollbackActivation: { currentActivationId: current.activationId, currentArtifactId: ids.candidateArtifactId, targetRef: identity.targetRef },
      confirmed: true,
    }, ownerActor());
    expect(rolledBack.ok).toBe(true);
    const active = loadActivePolicies(workspace.connection).active;
    expect(active.filter((policy) => policy.mode === 'live').map((policy) => policy.artifactId)).toEqual([ids.liveArtifactId]);
    expect(active.find((policy) => policy.artifactId === ids.liveArtifactId)?.enforcement).toEqual({ start: 'observe', escalateAfterReminders: null, waiverQuota: 0 });
  });
});
