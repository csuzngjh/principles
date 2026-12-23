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
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
import { createWorkspace, handWrittenPolicy, removeWorkspace, seedPolicy, writeEvent, type Workspace } from './helpers/rule-policy-gate-fixture.js';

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
        judgementTriggerShare: 0,
        judgementTriggerApplicableJudgements: 0,
        judgementTriggerTriggeredJudgements: 0,
        judgementTriggerExcludedSessions: 0,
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

function completeTrial(workspace: Workspace, ids: Awaited<ReturnType<typeof seedLiveAndCandidate>>) {
  const [trial] = readPolicyChallengerStatuses(workspace.gov);
  if (!trial) throw new Error('missing trial');
  expect(trial.trial.complete).toBe(false);
  for (let i = 0; i < 50; i++) workspace.ledger.recordApplicable({
    ruleId: ids.candidateRuleId, ruleLineageId: LINEAGE, activationId: trial.activationId, artifactId: ids.candidateArtifactId,
    mode: 'challenger', hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: 'session-trial',
    toolCallId: 'physical-' + i, exprResult: 'true', conclusion: 'observe', missing: { acts: [], customChecks: [] },
    trace: { conditions: [], unknownFacts: [], notes: [] }, facts: {}, advisoryDelivered: false,
  }, new Date(trial.activatedAt));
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
    completeTrial(workspace, ids);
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

  it('retains a trial with a temporarily isolated baseline and does not affect another workspace', async () => {
    const w = createWorkspace();
    const unrelated = createWorkspace();
    workspaces.push(w, unrelated);
    const {liveArtifactId, candidateArtifactId} = await seedLiveAndCandidate(w);
    await seedLiveAndCandidate(unrelated);
    expect((await syncPolicyChallengerCandidates(w.gov)).started).toEqual([candidateArtifactId]);
    expect((await syncPolicyChallengerCandidates(unrelated.gov)).started).toEqual([candidateArtifactId]);
    const [first] = readPolicyChallengerStatuses(w.gov);
    expect(first?.sourceStatus).toBe('current');
    if(!first) throw new Error('trial was not started');
    const live = w.connection.getDb().prepare('SELECT * FROM pi_artifacts WHERE artifact_id=?').get(liveArtifactId);
    if (!live) throw new Error('The live fixture was not written');
    const safety = new SqliteActivationSafetyStore(w.connection);
    await safety.safetyIsolate({
      decisionId: 'fixture-temporarily-isolate-live',
      subject: {kind:'activation', activationId:'act-seed-live',artifactId:liveArtifactId,artifactDigest:computeArtifactDigest(mapPiArtifactRow(live as PiArtifactRow))},
      decision:'safety_isolate', principal:{kind:'system_safety',policyVersion:'rulecode-circuit-v1'},authentication:{method:'system'},
      reasonCode:'circuit_tripped',note:null,evidenceSnapshotId:null,decidedAt:new Date().toISOString(),
    }, 1);
    expect(safety.readPolicyChallengerSourceStatus(first.activationId)).toBe('unavailable');
    expect((await syncPolicyChallengerCandidates(w.gov)).started).toHaveLength(0);
    expect(w.connection.getDb().prepare('SELECT deactivated_at FROM activations WHERE activation_id=?').pluck().get(first.activationId)).toBe(null);
    expect(readPolicyChallengerStatuses(unrelated.gov)[0]?.sourceStatus).toBe('current');
  });

  it('the gate says why it stops sampling a challenger whose source is not current, and stays quiet while it is current', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    expect((await syncPolicyChallengerCandidates(workspace.gov)).started).toEqual([ids.candidateArtifactId]);
    const [trial] = readPolicyChallengerStatuses(workspace.gov);
    if (!trial) throw new Error('missing trial');
    const gate = createProductionRuleHostGate({
      hostKind: 'codex',
      projectDir: workspace.project,
      rulePolicy: { pdBinary: { trusted: ['/opt/pd-test/bin/pd'], source: 'path_lookup' } },
    });
    const challengerRows = () => workspace.connection.getDb()
      .prepare("SELECT COUNT(*) AS n FROM policy_decisions WHERE artifact_id=? AND mode='challenger'").pluck().get(ids.candidateArtifactId);

    // Current baseline: the trial samples through the gate with no source warning.
    const current = await gate(writeEvent(workspace, 'src/current-baseline.ts'));
    expect(current.warnings?.join('\n') ?? '').not.toContain('challenger_source_not_current');
    expect(challengerRows()).toBeGreaterThan(0);

    // Safety-isolate the live baseline through the real store: the trial must stop
    // sampling, observably (rc-9), while the enforcement outcome stays a skip.
    const live = workspace.connection.getDb().prepare('SELECT * FROM pi_artifacts WHERE artifact_id=?').get(ids.liveArtifactId);
    if (!live) throw new Error('The live fixture was not written');
    const safety = new SqliteActivationSafetyStore(workspace.connection);
    await safety.safetyIsolate({
      decisionId: 'fixture-isolate-live-gate-warning',
      subject: { kind:'activation', activationId:'act-seed-live', artifactId: ids.liveArtifactId, artifactDigest: computeArtifactDigest(mapPiArtifactRow(live as PiArtifactRow)) },
      decision:'safety_isolate', principal:{kind:'system_safety',policyVersion:'rulecode-circuit-v1'}, authentication:{method:'system'},
      reasonCode:'circuit_tripped', note:null, evidenceSnapshotId:null, decidedAt:new Date().toISOString(),
    }, 1);
    expect(safety.readPolicyChallengerSourceStatus(trial.activationId)).toBe('unavailable');
    const beforeIsolation = challengerRows();
    const isolated = await gate(writeEvent(workspace, 'src/isolated-baseline.ts'));
    expect(isolated.decision).toBe('allow');
    expect(isolated.warnings?.join('\n')).toContain('challenger_source_not_current');
    expect(isolated.warnings?.join('\n')).toContain(`activation=${trial.activationId}`);
    expect(isolated.warnings?.join('\n')).toContain('source=unavailable');
    expect(JSON.stringify(isolated.metadata?.evaluationFaults)).toContain('challenger_source_not_current');
    expect(challengerRows()).toBe(beforeIsolation);
  });

  // PRI-1342: communicate is in the schema vocabulary but no RuleHost input can carry it. A
  // challenger for such a rule must be refused at approval time with the same named reason
  // generation and refinement use — never promotable through the Owner approval surface.
  it('approval readiness refuses a communicate-only challenger with policy_kind_not_evaluable', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    workspace.connection.getDb().prepare('UPDATE pi_artifacts SET content_json = ? WHERE artifact_id = ?').run(
      JSON.stringify(((): Record<string, unknown> => {
        const content = envelope(2, { refinementOfArtifactId: ids.liveArtifactId, suggestedEnforcement: ENFORCEMENT });
        const policy = content.rulePolicy as { appliesTo: string[]; trigger: { right: { const: string } }; tests: { facts: Record<string, unknown>; expect: string }[] };
        policy.appliesTo = ['communicate'];
        policy.trigger.right.const = 'communicate';
        policy.tests = policy.tests.map((test) => ({ ...test, facts: { 'action.kind': test.expect === 'trigger' ? 'communicate' : 'write' } }));
        return content;
      })()),
      ids.candidateArtifactId,
    );
    const sync = await syncPolicyChallengerCandidates(workspace.gov);
    expect(sync.started).toHaveLength(1);
    const status = (await readPolicyChallengerStatuses(workspace.gov))[0];

    const readiness = await evaluatePolicyChallengerPromotionReadiness({ workspaceDir: workspace.gov, ownerIdentity: ownerActor() }, {
      activationId: status?.activationId ?? '', expectedArtifactId: ids.candidateArtifactId, expectedArtifactDigest: status?.artifactDigest ?? '',
      expectedControlVersion: status?.controlVersion ?? 1, idempotencyKey: 'approve-communicate', reasonCode: 'challenger_trial_completed', note: 'reviewed', confirmed: true,
    });
    expect(readiness.status).toBe('blocked');
    expect(readiness.failedChecks.map((check) => check.reasonCode)).toContain('policy_kind_not_evaluable:communicate');
    expect(readiness.failedChecks.find((check) => check.checkId === 'policy_kind_evaluable')).toMatchObject({ reasonCode: 'policy_kind_not_evaluable:communicate' });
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
      ruleId: input.ruleId, ruleLineageId: LINEAGE, artifactId: input.artifactId, activationId: input.mode === 'challenger' ? status.activationId : 'act-seed-live',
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
    completeTrial(workspace, ids);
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

// Regression for the audited P0: a rollback idempotency key built only from the
// artifact pair makes the second v2→v1 of a ping-pong (v2→v1→v2→v1) hit the
// recorded decision and report success while the live rule is still v2.
describe('rollback idempotency under ping-pong', () => {
  const ROLLBACK_ENFORCEMENT = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };

  async function approveCandidateOverLive(workspace: Workspace, ids: { liveArtifactId: string; candidateArtifactId: string; candidateRuleId: string }): Promise<void> {
    await syncPolicyChallengerCandidates(workspace.gov);
    const status = (await readPolicyChallengerStatuses(workspace.gov))[0];
    if (status === undefined) throw new Error('challenger status missing');
    completeTrial(workspace, ids);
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
    if (!approved.ok) throw new Error(`approve failed: ${JSON.stringify(approved)}`);
  }

  function rollbackServiceFor(workspace: Workspace): RuleCodeOwnerDecisionService {
    return new RuleCodeOwnerDecisionService({
      ownerLiveDecisionEnabled: () => true,
      safetyControlsEnabled: () => true,
      evaluateReadiness: (request) => evaluatePolicyRollbackPromotionReadiness({ workspaceDir: workspace.gov, ownerIdentity: ownerActor() }, request),
      commitPromotion: (input) => new SqliteActivationSafetyStore(workspace.connection).commitPromotion(input),
      newDecisionId: () => `decision-owner-rollback-${Math.random()}`,
      now: () => '2026-12-08T00:05:00.000Z',
    });
  }

  async function rollbackTo(input: { workspace: Workspace; ids: { liveArtifactId: string; candidateArtifactId: string }; targetArtifactId: string; idempotencyKey: string }): Promise<{ ok: boolean; reasonCode?: string; summary?: string; decisionId?: string }> {
    const { workspace, ids, targetArtifactId, idempotencyKey } = input;
    const targetRow: unknown = workspace.connection.getDb().prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(targetArtifactId);
    if (typeof targetRow !== 'object' || targetRow === null) throw new Error('target artifact missing');
    const row = targetRow as PiArtifactRow;
    const targetDigest = computeArtifactDigest(mapPiArtifactRow(row));
    const content = validateRulePolicyArtifactContent(JSON.parse(row.content_json));
    if (!content.ok) throw new Error('target content invalid');
    const identity = policyRollbackActivationIdentity(content.content.ruleId, targetArtifactId, idempotencyKey);
    const current = loadActivePolicies(workspace.connection).active.find((policy) => policy.mode === 'live');
    if (current === undefined) throw new Error('current live missing');
    const result = await rollbackServiceFor(workspace).promote({
      activationId: identity.activationId,
      expectedArtifactId: targetArtifactId,
      expectedArtifactDigest: targetDigest,
      expectedControlVersion: 1,
      idempotencyKey,
      reasonCode: 'owner_rollback_to_approved_version',
      note: 'ping-pong rollback',
      enforcement: ROLLBACK_ENFORCEMENT,
      rollbackActivation: { currentActivationId: current.activationId, currentArtifactId: current.artifactId, targetRef: identity.targetRef },
      confirmed: true,
    }, ownerActor());
    return result.ok
      ? { ok: true, decisionId: result.decisionId }
      : { ok: false, reasonCode: result.reasonCode, summary: result.summary };
  }

  function liveArtifactId(workspace: Workspace): string | null {
    return loadActivePolicies(workspace.connection).active.find((policy) => policy.mode === 'live')?.artifactId ?? null;
  }

  /** Key construction mirrors packages/pd-cli rule-challenger.ts: the unique current activation id is part of the key. */
  function rollbackKeyForCurrent(workspace: Workspace, targetArtifactId: string): string {
    const current = loadActivePolicies(workspace.connection).active.find((policy) => policy.mode === 'live');
    if (current === undefined) throw new Error('current live missing');
    return `pd-rule-rollback:${targetArtifactId}:${current.activationId}`;
  }

  it('every rollback that reports success leaves the target live across a full ping-pong', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    await approveCandidateOverLive(workspace, ids);
    expect(liveArtifactId(workspace)).toBe(ids.candidateArtifactId);

    const first = await rollbackTo({ workspace, ids, targetArtifactId: ids.liveArtifactId, idempotencyKey: rollbackKeyForCurrent(workspace, ids.liveArtifactId) });
    expect(first.ok).toBe(true);
    expect(liveArtifactId(workspace)).toBe(ids.liveArtifactId);

    const second = await rollbackTo({ workspace, ids, targetArtifactId: ids.candidateArtifactId, idempotencyKey: rollbackKeyForCurrent(workspace, ids.candidateArtifactId) });
    expect(second.ok).toBe(true);
    expect(liveArtifactId(workspace)).toBe(ids.candidateArtifactId);

    const third = await rollbackTo({ workspace, ids, targetArtifactId: ids.liveArtifactId, idempotencyKey: rollbackKeyForCurrent(workspace, ids.liveArtifactId) });
    expect(third.ok, `third rollback must not lie: ${JSON.stringify(third)}`).toBe(true);
    expect(liveArtifactId(workspace)).toBe(ids.liveArtifactId);
  });

  it('a genuine retry with the same key is refused with a structured reason and mutates nothing', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    await approveCandidateOverLive(workspace, ids);
    const first = await rollbackTo({ workspace, ids, targetArtifactId: ids.liveArtifactId, idempotencyKey: rollbackKeyForCurrent(workspace, ids.liveArtifactId) });
    expect(first.ok).toBe(true);
    const decisionsBefore: unknown = workspace.connection.getDb().prepare('SELECT COUNT(*) AS n FROM activation_decisions').get();
    const retry = await rollbackTo({ workspace, ids, targetArtifactId: ids.liveArtifactId, idempotencyKey: rollbackKeyForCurrent(workspace, ids.liveArtifactId) });
    expect(retry.ok).toBe(false);
    expect(retry.reasonCode).toBe('promotion_safety_gate_blocked');
    expect(liveArtifactId(workspace)).toBe(ids.liveArtifactId);
    const decisionsAfter: unknown = workspace.connection.getDb().prepare('SELECT COUNT(*) AS n FROM activation_decisions').get();
    expect(decisionsAfter).toEqual(decisionsBefore);
  });

  it('a replayed key whose promoted activation is no longer live is a structured conflict, not a success', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    await approveCandidateOverLive(workspace, ids);
    const key = `pd-rule-rollback:${ids.liveArtifactId}:${ids.candidateArtifactId}`;
    const first = await rollbackTo({ workspace, ids, targetArtifactId: ids.liveArtifactId, idempotencyKey: key });
    expect(first.ok).toBe(true);
    const keyBack = `pd-rule-rollback:${ids.candidateArtifactId}:${ids.liveArtifactId}`;
    const second = await rollbackTo({ workspace, ids, targetArtifactId: ids.candidateArtifactId, idempotencyKey: keyBack });
    expect(second.ok).toBe(true);
    expect(liveArtifactId(workspace)).toBe(ids.candidateArtifactId);

    const stale = await rollbackTo({ workspace, ids, targetArtifactId: ids.liveArtifactId, idempotencyKey: key });
    expect(stale.ok).toBe(false);
    expect(stale.reasonCode).toBe('promotion_commit_failed');
    expect(String(stale.summary)).toContain('no longer live');
    expect(liveArtifactId(workspace)).toBe(ids.candidateArtifactId);
  });
});

// Regression for the audited P1: the Owner approval surface carried no rule
// content. The challenger status must expose the old/new rule diff, the Refiner
// change summary and the single-sided comparison counts.
describe('challenger approval surface rule diff (audit E)', () => {
  it('carries the rule diff, change summary and single-sided comparison counts', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const ids = await seedLiveAndCandidate(workspace);
    // Give the candidate a distinct trigger + obligation so the diff has content.
    const seededRow: unknown = workspace.connection.getDb().prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(ids.candidateArtifactId);
    if (typeof seededRow !== 'object' || seededRow === null) throw new Error('candidate artifact missing');
    const content = JSON.parse(String((seededRow as Record<string, unknown>).content_json)) as Record<string, unknown>;
    const rulePolicy = content.rulePolicy as Record<string, unknown>;
    content.rulePolicy = {
      ...rulePolicy,
      trigger: { and: [
        { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
        { anyUnder: { fact: 'action.targets' }, prefixes: ['src/'] },
      ] },
      obligation: { ...rulePolicy.obligation as Record<string, unknown>, acts: ['verify', 'investigate'], freshAfter: 'session.lastWriteAt' },
    };
    content.inputContract = { ...(content.inputContract as Record<string, unknown>), changeSummary: 'Narrow the trigger to src/ and add investigation.' };
    workspace.connection.getDb().prepare('UPDATE pi_artifacts SET content_json = ? WHERE artifact_id = ?').run(JSON.stringify(content), ids.candidateArtifactId);

    await syncPolicyChallengerCandidates(workspace.gov);
    const [status] = readPolicyChallengerStatuses(workspace.gov);
    if (status === undefined) throw new Error('challenger status missing');
    expect(status.changeSummary).toBe('Narrow the trigger to src/ and add investigation.');
    if (status.ruleDiff === null) throw new Error('ruleDiff missing');
    expect(status.ruleDiff.trigger.proposed.toLowerCase()).toContain('src/');
    expect(status.ruleDiff.trigger.current.toLowerCase()).not.toContain('src/');
    expect(status.ruleDiff.obligationActs.proposed).toBe('verify,investigate');
    expect(status.ruleDiff.freshAfter.proposed).toBe('session.lastWriteAt');
    expect(status.ruleDiff.messagesWhy.current).toBe(status.ruleDiff.messagesWhy.proposed);

    // Single-sided comparison counts flow through the status comparison.
    const activatedMs = Date.parse(status.activatedAt);
    const liveRuleId = envelope(1, {}).ruleId;
    const record = (input: { readonly mode: 'live' | 'challenger'; readonly ruleId: string; readonly artifactId: string; readonly toolCallId: string; readonly offsetMs: number; readonly conclusion: 'observe' | 'block' | 'remind' }) => workspace.ledger.recordDecision({
      ruleId: input.ruleId, ruleLineageId: LINEAGE, artifactId: input.artifactId, activationId: input.mode === 'challenger' ? status.activationId : 'act-seed-live',
      mode: input.mode, hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: 'session-e2e', toolCallId: input.toolCallId,
      exprResult: 'true', conclusion: input.conclusion, missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: input.mode !== 'challenger',
    }, new Date(activatedMs + input.offsetMs));
    record({ mode: 'live', ruleId: liveRuleId, artifactId: ids.liveArtifactId, toolCallId: 'paired-call', offsetMs: 1, conclusion: 'block' });
    record({ mode: 'challenger', ruleId: ids.candidateRuleId, artifactId: ids.candidateArtifactId, toolCallId: 'paired-call', offsetMs: 2, conclusion: 'remind' });
    record({ mode: 'live', ruleId: liveRuleId, artifactId: ids.liveArtifactId, toolCallId: 'live-only-call', offsetMs: 3, conclusion: 'block' });
    const [compared] = readPolicyChallengerStatuses(workspace.gov, new Date(activatedMs + 10).toISOString());
    expect(compared?.comparison.liveOnly).toBe(1);
    expect(compared?.comparison.challengerOnly).toBe(0);
    expect(compared?.comparison.liveOnlySamples[0]).toMatchObject({ toolCallId: 'live-only-call', conclusion: 'block' });
    expect(compared?.comparison.fewerBlocks).toBe(1);
  });
});
