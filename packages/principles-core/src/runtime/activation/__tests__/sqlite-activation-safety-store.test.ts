import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { SqliteActivationStateStore } from '../sqlite-activation-state-store.js';
import { insertShadowOwnerBindingRow } from '../owner-activation-decision-row.js';
import type { ActivationDecisionRecord } from '../activation-control-types.js';
import { RuleCodeOwnerDecisionService, type OwnerPromotionActor, type OwnerPromotionRequest, type OwnerPromotionResult, type RuleCodeOwnerDecisionServiceDeps, type PromotionCommitInput } from '../rulecode-owner-decision-service.js';
import { PromotionReadinessReader } from '../promotion-readiness-reader.js';
import { REQUIRED_PROMOTION_CHECK_IDS } from '../promotion-readiness-evaluator.js';
import { buildPromotionEvidenceSnapshot, computeArtifactDigest } from '../promotion-evidence-snapshot.js';
import { SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { RuleHostWriter } from '../writers/rule-host-writer.js';
import { validPolicyArtifact } from '../../internalization/__tests__/policy-artifact-test-fixture.js';
import type { ActivationStatusRecord } from '../activation-types.js';
import { ensureSourceRulePrivateDraftSchema } from '../../store/candidate/sqlite-source-rule-private-draft.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pd-activation-safety-'));
  tempDirs.push(dir);
  return dir;
}

function seedArtifact(connection: SqliteConnection): void {
  const db = connection.getDb();
  db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-1', 'diagnosis', 'pending', ?, ?)")
    .run('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
  db.prepare(`
    INSERT INTO pi_artifacts
      (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES ('artifact-1', 'rule', 'task-1', '[]', 'passed', '{}', ?, ?)
  `).run('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
}

function liveActivation(): ActivationStatusRecord {
  return {
    activationId: 'activation-1',
    idempotencyKey: 'activation-1-key',
    artifactId: 'artifact-1',
    channel: 'code_tool_hook',
    action: 'code_tool_hook_live_activate',
    targetRef: 'impl://rule-1',
    activatedAt: '2026-08-21T00:01:00.000Z',
    promotedAt: '2026-08-21T00:02:00.000Z',
    deactivatedAt: null,
  };
}

function isolateDecision(): ActivationDecisionRecord {
  return {
    decisionId: 'decision-1',
    subject: {
      kind: 'activation',
      activationId: 'activation-1',
      artifactId: 'artifact-1',
      artifactDigest: 'sha256:abc123',
    },
    decision: 'safety_isolate',
    principal: { kind: 'system_safety', policyVersion: 'safety-policy-v1' },
    authentication: { method: 'system' },
    reasonCode: 'host_liveness_risk',
    note: 'Synthetic probe observed broad tool blocking.',
    evidenceSnapshotId: 'evidence-1',
    decidedAt: '2026-08-21T00:03:00.000Z',
  };
}

function promotionCommit(): PromotionCommitInput {
  return {
    decision: {
      decisionId: 'decision-promote-1',
      subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      decision: 'promote_live',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'cli_owner_credential', credentialId: 'credential-1' },
      operator: { kind: 'local_user', operatorId: 'Administrator' },
      reasonCode: 'owner_accepts_shadow_evidence',
      note: 'Reviewed the evidence.',
      evidenceSnapshotId: 'snapshot-1',
      decidedAt: '2026-08-21T03:00:00.000Z',
    },
    evidenceSnapshot: {
      snapshotId: 'snapshot-1', snapshotDigest: 'sha256:snapshot', artifactDigest: 'sha256:artifact',
      lineageRefs: ['task-1', 'run-1'], hostRuntimeVersion: 'openclaw@1',
      safetyGateResults: [{ checkId: 'host_liveness', status: 'passed' }],
    shadowSummary: { observed: 20, matched: 3, wouldBlock: 1, wouldAllow: 19, requireApproval: 0, autoCorrect: 0, errors: 0, neutralControl: 1, firstObservedAt: '2026-08-20T00:00:00.000Z', lastObservedAt: '2026-08-21T00:00:00.000Z' },
      configurationVersion: 'config-v1', redaction: { version: 'redaction-v1', rawParametersStored: false },
      createdAt: '2026-08-21T02:59:00.000Z',
    },
    readinessEvaluationId: 'readiness-1',
    evidenceSnapshotDigest: 'sha256:snapshot',
    expectedControlVersion: 1,
    idempotencyKey: 'promote-activation-1-v1',
  };
}

describe('SqliteActivationSafetyStore', () => {
  it('initializes an explicit eligible control row for every RuleCode activation', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);

    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());

    await expect(new SqliteActivationSafetyStore(connection).getControlState('activation-1')).resolves.toEqual({
      activationId: 'activation-1',
      enforcement: 'eligible',
      isolationDecisionId: null,
      version: 1,
      updatedAt: '2026-08-21T00:01:00.000Z',
    });
    connection.close();
  });

  it('atomically records an immutable decision and isolates enforcement', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    const store = new SqliteActivationSafetyStore(connection);

    await expect(store.safetyIsolate(isolateDecision(), 1)).resolves.toEqual({
      activationId: 'activation-1',
      enforcement: 'safety_isolated',
      isolationDecisionId: 'decision-1',
      version: 2,
      updatedAt: '2026-08-21T00:03:00.000Z',
    });
    await expect(store.listDecisions('activation-1')).resolves.toEqual([isolateDecision()]);

    expect(() => connection.getDb().prepare("UPDATE activation_decisions SET note = 'tampered' WHERE decision_id = 'decision-1'").run())
      .toThrow(/immutable/i);
    expect(() => connection.getDb().prepare("DELETE FROM activation_decisions WHERE decision_id = 'decision-1'").run())
      .toThrow(/immutable/i);
    connection.close();
  });

  it('rolls back the decision when the expected control version is stale', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    const store = new SqliteActivationSafetyStore(connection);

    await expect(store.safetyIsolate(isolateDecision(), 9)).rejects.toThrow(/expected version 9/i);
    await expect(store.listDecisions('activation-1')).resolves.toEqual([]);
    await expect(store.getControlState('activation-1')).resolves.toMatchObject({ enforcement: 'eligible', version: 1 });
    connection.close();
  });

  it('rejects decision lineage that does not match the active artifact', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    const decision = isolateDecision();
    if (decision.subject.kind !== 'activation') throw new Error('test fixture must target activation');
    const mismatched: ActivationDecisionRecord = {
      ...decision,
      subject: { ...decision.subject, artifactId: 'artifact-other' },
    };

    await expect(new SqliteActivationSafetyStore(connection).safetyIsolate(mismatched, 1))
      .rejects.toThrow(/subject mismatch/i);
    connection.close();
  });

  it('retains safety isolation after the database is closed and reopened', async () => {
    const workspace = makeWorkspace();
    const first = new SqliteConnection(workspace);
    seedArtifact(first);
    await new SqliteActivationStateStore(first).recordActivation(liveActivation());
    await new SqliteActivationSafetyStore(first).safetyIsolate(isolateDecision(), 1);
    first.close();

    const reopened = new SqliteConnection(workspace);
    await expect(new SqliteActivationSafetyStore(reopened).getControlState('activation-1')).resolves.toMatchObject({
      enforcement: 'safety_isolated',
      isolationDecisionId: 'decision-1',
      version: 2,
    });
    reopened.close();
  });

  it('atomically persists evidence and Owner decision while promoting shadow to live', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    const shadow = { ...liveActivation(), action: 'code_tool_hook_shadow_activate' };
    await new SqliteActivationStateStore(connection).recordActivation(shadow);

    await expect(new SqliteActivationSafetyStore(connection).commitPromotion(promotionCommit())).resolves.toEqual({
      activationId: 'activation-1', decisionId: 'decision-promote-1', promotedAt: '2026-08-21T03:00:00.000Z',
    });

    const db = connection.getDb();
    expect(db.prepare("SELECT action, promoted_at FROM activations WHERE activation_id = 'activation-1'").get())
      .toEqual({ action: 'code_tool_hook_live_activate', promoted_at: '2026-08-21T03:00:00.000Z' });
    expect(db.prepare("SELECT snapshot_digest, artifact_digest FROM activation_evidence_snapshots WHERE snapshot_id = 'snapshot-1'").get())
      .toEqual({ snapshot_digest: 'sha256:snapshot', artifact_digest: 'sha256:artifact' });
    await expect(new SqliteActivationSafetyStore(connection).listDecisions('activation-1')).resolves.toEqual([promotionCommit().decision]);
    connection.close();
  });

  it('recovers a lost promotion response from the exact durable receipt without re-evaluating shadow readiness', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    try {
      seedArtifact(connection);
      const db = connection.getDb();
      db.prepare("UPDATE pi_artifacts SET content_json = ?, lineage_artifact_ids = ?, validation_status = 'validated' WHERE artifact_id = 'artifact-1'")
        .run(JSON.stringify(validPolicyArtifact()), JSON.stringify(['scribe-artifact-1']));
      const artifacts = new SqlitePIArtifactStore(connection);
      const artifact = await artifacts.getArtifactById('artifact-1');
      if (!artifact) throw new Error('promotion fixture artifact missing');
      const digest = computeArtifactDigest(artifact);
      const states = new SqliteActivationStateStore(connection);
      const store = new SqliteActivationSafetyStore(connection);
      await states.recordActivation({ ...liveActivation(), action: 'code_tool_hook_shadow_activate', promotedAt: null });
      const actor: OwnerPromotionActor = {
        principal: { kind: 'configured_owner', ownerId: 'owner-1' },
        authentication: { method: 'local_owner_session', credentialId: 'credential-1' },
      };
      const now = '2026-08-21T03:00:00.000Z';
      const writer = new RuleHostWriter();
      let evaluations = 0;
      const commitInputs: PromotionCommitInput[] = [];
      const reader = new PromotionReadinessReader({
        listCodeToolHookActivations: () => states.listCodeToolHookActivations(false),
        getArtifactById: id => artifacts.getArtifactById(id),
        computeArtifactDigest,
        validateProductionArtifact: value => writer.canActivate(value),
        collectHostChecks: async () => REQUIRED_PROMOTION_CHECK_IDS
          .filter(checkId => !['activation_eligibility', 'lineage_binding', 'production_compile_load', 'golden_trace'].includes(checkId))
          .map(checkId => ({ checkId, status: 'passed' as const })),
        buildEvidenceSnapshot: (checks, value, evaluationId) => buildPromotionEvidenceSnapshot({
          activationId: 'activation-1', evaluationId, checks, artifact: value, expectedArtifactDigest: digest,
          ownerIdentity: actor, hostRuntimeVersion: 'synthetic-host',
          shadowSummary: promotionCommit().evidenceSnapshot.shadowSummary, now: () => now,
          newSnapshotId: () => 'snapshot-' + evaluations,
        }),
        newEvaluationId: () => 'readiness-' + ++evaluations,
      });
      const serviceDeps: RuleCodeOwnerDecisionServiceDeps = {
        ownerLiveDecisionEnabled: () => true, safetyControlsEnabled: () => true,
        readPromotionReceipt: input => store.readPromotionReceipt(input),
        evaluateReadiness: input => reader.evaluate(input),
        commitPromotion: input => { commitInputs.push(input); return store.commitPromotion(input); },
        newDecisionId: () => 'decision-promote-receipt', now: () => now,
      };
      const service = new RuleCodeOwnerDecisionService(serviceDeps);
      const request: OwnerPromotionRequest = {
        activationId: 'activation-1', expectedArtifactId: 'artifact-1', expectedArtifactDigest: digest,
        expectedControlVersion: 1, idempotencyKey: 'promotion-replay', reasonCode: 'owner_accepts_shadow_evidence',
        note: 'Reviewed shadow evidence.', confirmed: true,
        enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
      };

      // Interleave two identical submissions: the second first reads no
      // receipt, then the first commits before the second reads readiness.
      const firstResults: OwnerPromotionResult[] = [];
      const overlap = new RuleCodeOwnerDecisionService({
        ...serviceDeps,
        readPromotionReceipt: async query => {
          const receipt = await store.readPromotionReceipt(query);
          if (receipt.status === 'missing' && firstResults.length === 0) {
            firstResults.push(await service.promote(request, actor));
          }
          return receipt;
        },
      });
      const overlapping = await overlap.promote(request, actor);
      const first = firstResults[0];
      expect(first).toEqual({ ok: true, decision: 'promoted', activationId: 'activation-1', decisionId: 'decision-promote-receipt', promotedAt: now });
      expect(overlapping).toEqual(first);
      expect(evaluations).toBe(2);
      // A subsequent lost-response retry reads the receipt before readiness.
      expect(await service.promote(request, actor)).toEqual(first);
      expect(evaluations).toBe(2);
      expect(commitInputs).toHaveLength(1);
      const commitInput = commitInputs[0];
      if (!commitInput) throw new Error('promotion fixture did not commit');
      expect(await store.commitPromotion(commitInput)).toMatchObject({ decisionId: 'decision-promote-receipt', promotedAt: now });
      for (const changed of [
        { reasonCode: 'changed_reason' }, { note: 'A different note.' },
        { expectedArtifactDigest: 'sha256:other' }, { expectedArtifactId: 'other-artifact' },
        { expectedControlVersion: 2 }, { enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 1 } },
      ]) {
        expect(await service.promote({ ...request, ...changed }, actor)).toMatchObject({ ok: false, reasonCode: 'promotion_receipt_conflict' });
      }
      await expect(store.commitPromotion({ ...commitInput, decision: { ...commitInput.decision, note: 'Different note.' } })).rejects.toThrow(/idempotency replay conflict/);
      expect(await service.promote(request, { ...actor, principal: { kind: 'configured_owner', ownerId: 'other-owner' } }))
        .toMatchObject({ ok: false, reasonCode: 'promotion_receipt_conflict' });
      expect(await service.promote(request, { ...actor, authentication: { method: 'local_owner_session', credentialId: 'other-credential' } }))
        .toMatchObject({ ok: false, reasonCode: 'promotion_receipt_conflict' });
      expect(await service.promote({ ...request, confirmed: false }, actor)).toMatchObject({ ok: false, reasonCode: 'confirmation_required' });
      expect(await service.promote({ ...request, idempotencyKey: 'different-key' }, actor))
        .toMatchObject({ ok: false, reasonCode: 'promotion_safety_gate_blocked' });
      expect(evaluations).toBe(3);
      expect(db.prepare("SELECT COUNT(*) AS n FROM activation_decisions WHERE decision = 'promote_live'").get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM activation_evidence_snapshots').get()).toEqual({ n: 1 });
      expect(await store.getControlState('activation-1')).toMatchObject({ version: 2, enforcement: 'eligible' });

      // A global pause is a separate execution latch; the original receipt
      // is still true and must not release the pause or rerun the decision.
      await store.pauseAllLive({
        decisionId: 'decision-pause-receipt', subject: { kind: 'all_live_rulecode' },
        decision: 'global_emergency_pause', principal: actor.principal, authentication: actor.authentication,
        reasonCode: 'owner_pauses_rules', note: null, evidenceSnapshotId: null, decidedAt: now,
      }, 'pause-receipt', 'pause-replay-key');
      expect(await service.promote(request, actor)).toEqual(first);
      expect(await store.getActiveGlobalPause()).toMatchObject({ status: 'paused', pauseId: 'pause-receipt' });

      await store.deactivateWithDecision({
        ...commitInput.decision, decisionId: 'decision-stop-receipt', decision: 'emergency_deactivate',
        reasonCode: 'owner_stops_rule', evidenceSnapshotId: null, decidedAt: '2026-08-21T04:00:00.000Z',
      }, 'stop-receipt');
      expect(await service.promote(request, actor)).toMatchObject({ ok: false, reasonCode: 'promotion_receipt_conflict' });
      await expect(store.commitPromotion(commitInput)).rejects.toThrow(/idempotency replay conflict/);
      expect(db.prepare("SELECT COUNT(*) AS n FROM activation_decisions WHERE decision = 'promote_live'").get()).toEqual({ n: 1 });
    } finally { connection.close(); }
  });

  it('rolls back evidence and decision when promotion control version is stale', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation({ ...liveActivation(), action: 'code_tool_hook_shadow_activate' });
    const input = { ...promotionCommit(), expectedControlVersion: 9 };

    await expect(new SqliteActivationSafetyStore(connection).commitPromotion(input)).rejects.toThrow(/expected control version 9/i);
    const db = connection.getDb();
    expect(db.prepare('SELECT COUNT(*) AS count FROM activation_decisions').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM activation_evidence_snapshots').get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT action FROM activations WHERE activation_id = 'activation-1'").get())
      .toEqual({ action: 'code_tool_hook_shadow_activate' });
    connection.close();
  });

  it('atomically supersedes the prior live version for the same Principle', async () => {
    const connection = new SqliteConnection(makeWorkspace()); seedArtifact(connection); const db = connection.getDb();
    db.prepare("UPDATE pi_artifacts SET source_principle_id = 'principle-1' WHERE artifact_id = 'artifact-1'").run();
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-2', 'diagnosis', 'pending', ?, ?)").run('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
    db.prepare("INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES ('artifact-2', 'rule', 'task-2', 'principle-1', '[]', 'passed', '{}', ?, ?)").run('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
    await new SqliteActivationStateStore(connection).recordActivation({ ...liveActivation(), activationId: 'activation-2', idempotencyKey: 'activation-2-key', artifactId: 'artifact-2', action: 'code_tool_hook_shadow_activate', promotedAt: null });
    const input = promotionCommit(); input.decision = { ...input.decision, decisionId: 'decision-promote-2', subject: { kind: 'activation', activationId: 'activation-2', artifactId: 'artifact-2', artifactDigest: 'sha256:artifact' } }; input.idempotencyKey = 'promote-2';
    await new SqliteActivationSafetyStore(connection).commitPromotion(input);
    expect(db.prepare("SELECT activation_id FROM activations WHERE action = 'code_tool_hook_live_activate' AND deactivated_at IS NULL").all()).toEqual([{ activation_id: 'activation-2' }]);
    expect(db.prepare("SELECT decision FROM activation_decisions WHERE activation_id = 'activation-1'").get()).toEqual({ decision: 'supersede' }); connection.close();
  });

  it('atomically pauses every current live RuleCode and persists the affected snapshot', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    const store = new SqliteActivationSafetyStore(connection);
    const decision: ActivationDecisionRecord = {
      decisionId: 'pause-decision-1', subject: { kind: 'all_live_rulecode' }, decision: 'global_emergency_pause',
      principal: { kind: 'break_glass', reason: 'local_no_auth_emergency' }, authentication: { method: 'local_break_glass' },
      reasonCode: 'owner_emergency_stop', note: null, evidenceSnapshotId: null, decidedAt: '2026-08-21T04:00:00.000Z',
    };

    await expect(store.pauseAllLive(decision, 'pause-1', 'pause-key-1')).resolves.toMatchObject({
      pauseId: 'pause-1', status: 'paused', affectedActivationIds: ['activation-1'], version: 1,
    });
    await expect(store.getControlState('activation-1')).resolves.toMatchObject({ enforcement: 'eligible' });
    await expect(store.getActiveGlobalPause()).resolves.toMatchObject({ pauseId: 'pause-1', status: 'paused' });
    connection.close();
  });

  it('releasing the global latch preserves per-rule isolation and leaves eligible rules eligible', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    const store = new SqliteActivationSafetyStore(connection);
    await store.safetyIsolate(isolateDecision(), 1);
    await store.pauseAllLive({
      decisionId: 'pause-decision-1', subject: { kind: 'all_live_rulecode' }, decision: 'global_emergency_pause',
      principal: { kind: 'break_glass', reason: 'local_no_auth_emergency' }, authentication: { method: 'local_break_glass' },
      reasonCode: 'owner_emergency_stop', note: null, evidenceSnapshotId: null, decidedAt: '2026-08-21T04:00:00.000Z',
    }, 'pause-1', 'pause-key-1');
    const release: ActivationDecisionRecord = {
      decisionId: 'release-decision-1', subject: { kind: 'all_live_rulecode' }, decision: 'global_emergency_pause_release',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' }, authentication: { method: 'console_token', credentialId: 'console-1' },
      reasonCode: 'incident_reviewed', note: 'Release latch only.', evidenceSnapshotId: null, decidedAt: '2026-08-21T04:05:00.000Z',
    };

    await expect(store.releaseGlobalPause(release, { pauseId: 'pause-1', expectedVersion: 1, idempotencyKey: 'release-key-1' })).resolves.toMatchObject({ status: 'released', version: 2 });
    await expect(store.getControlState('activation-1')).resolves.toMatchObject({ enforcement: 'safety_isolated' });
    await expect(store.getActiveGlobalPause()).resolves.toBeNull();
    connection.close();
  });

  it('atomically rejects a shadow rule without deleting its evidence', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation({ ...liveActivation(), action: 'code_tool_hook_shadow_activate' });
    const store = new SqliteActivationSafetyStore(connection);
    const decision: ActivationDecisionRecord = {
      decisionId: 'reject-decision-1', subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      decision: 'reject_after_shadow', principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'console_token', credentialId: 'console-1' }, reasonCode: 'scope_too_broad',
      note: 'Would block unrelated tools.', evidenceSnapshotId: null, decidedAt: '2026-08-21T05:00:00.000Z',
    };

    await expect(store.deactivateWithDecision(decision, 'reject-key-1')).resolves.toMatchObject({ activationId: 'activation-1', decisionId: 'reject-decision-1' });
    expect(connection.getDb().prepare("SELECT deactivated_at FROM activations WHERE activation_id = 'activation-1'").get())
      .toEqual({ deactivated_at: '2026-08-21T05:00:00.000Z' });
    await expect(store.listDecisions('activation-1')).resolves.toEqual([decision]);
    connection.close();
  });

  it('allows local break-glass emergency deactivation but not governance rejection', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    const store = new SqliteActivationSafetyStore(connection);
    const emergency: ActivationDecisionRecord = {
      decisionId: 'emergency-1', subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      decision: 'emergency_deactivate', principal: { kind: 'break_glass', reason: 'local_no_auth_emergency' },
      authentication: { method: 'local_break_glass' }, reasonCode: 'host_at_risk', note: null,
      evidenceSnapshotId: null, decidedAt: '2026-08-21T05:10:00.000Z',
    };
    await expect(store.deactivateWithDecision(emergency, 'emergency-key-1')).resolves.toMatchObject({ decisionId: 'emergency-1' });
    await expect(store.deactivateWithDecision({ ...emergency, decisionId: 'bad-1', decision: 'reject_after_shadow' }, 'bad-key'))
      .rejects.toThrow(/authorized/i);
    connection.close();
  });

  it('records continue-observing intent without changing shadow state', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation({ ...liveActivation(), action: 'code_tool_hook_shadow_activate' });
    const approved = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } as const;
    insertShadowOwnerBindingRow(connection.getDb(), { activationId: 'activation-1', artifactId: 'artifact-1' }, {
      decisionId: 'dec-shadow-init-activation-1', decisionIdempotencyKey: 'init-key-1', artifactDigest: 'sha256:artifact',
      enforcement: approved, ownerId: 'owner-1', authenticationMethod: 'local_owner_session', credentialId: 'credential-1',
      reasonCode: 'initial_shadow_approval', note: null, decidedAt: '2026-08-21T00:01:00.000Z',
    });
    const decision: ActivationDecisionRecord = {
      decisionId: 'observe-1', subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      decision: 'continue_observing', principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'console_token', credentialId: 'console-1' }, reasonCode: 'collect_more_evidence',
      note: 'Observe another day.', evidenceSnapshotId: null, decidedAt: '2026-08-21T05:20:00.000Z',
    };
    const store = new SqliteActivationSafetyStore(connection);
    await expect(store.recordOwnerDecision(decision, 'observe-key-1')).resolves.toEqual({ decisionId: 'observe-1' });
    expect(connection.getDb().prepare("SELECT action, deactivated_at FROM activations WHERE activation_id = 'activation-1'").get())
      .toEqual({ action: 'code_tool_hook_shadow_activate', deactivated_at: null });
    const written: unknown = connection.getDb().prepare("SELECT enforcement_json FROM activation_decisions WHERE decision_id = 'observe-1'").get();
    expect(written).toEqual({ enforcement_json: JSON.stringify(approved) });
    connection.close();
  });

  it('recovers an isolated live rule only to a new linked shadow activation', async () => {
    const connection = new SqliteConnection(makeWorkspace()); seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation()); const store = new SqliteActivationSafetyStore(connection);
    await store.safetyIsolate(isolateDecision(), 1);
    const recovery: ActivationDecisionRecord = { decisionId: 'recover-1', subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' }, decision: 'recover_to_shadow', principal: { kind: 'configured_owner', ownerId: 'owner-1' }, authentication: { method: 'console_token', credentialId: 'console-1' }, reasonCode: 'owner_requests_revalidation', note: 'Collect fresh shadow evidence.', evidenceSnapshotId: null, decidedAt: '2026-08-21T06:00:00.000Z' };
    await expect(store.recoverToShadow(recovery, { expectedControlVersion: 2, newActivationId: 'activation-recovery-1', idempotencyKey: 'recover-key-1' })).resolves.toMatchObject({ sourceActivationId: 'activation-1', shadowActivationId: 'activation-recovery-1' });
    expect(connection.getDb().prepare("SELECT action FROM activations WHERE activation_id = 'activation-recovery-1'").get()).toEqual({ action: 'code_tool_hook_shadow_activate' });
    await expect(store.getControlState('activation-1')).resolves.toMatchObject({ enforcement: 'safety_isolated' });
    await expect(store.getControlState('activation-recovery-1')).resolves.toMatchObject({ enforcement: 'eligible' });
    // Regression: both the old isolated activation audit row and the new shadow
    // activation's Owner digest-binding row with valid enforcement_json exist.
    const sourceDecisions = await store.listDecisions('activation-1');
    expect(sourceDecisions.some((d) => d.decision === 'recover_to_shadow' && d.decisionId === 'recover-1')).toBe(true);
    const recoveredDecisions = await store.listDecisions('activation-recovery-1');
    expect(recoveredDecisions).toHaveLength(1);
    expect(recoveredDecisions[0]).toMatchObject({
      decisionId: 'recover-1:shadow',
      decision: 'continue_observing',
      reasonCode: 'recovered_shadow_binding',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      subject: { kind: 'activation', activationId: 'activation-recovery-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
    });
    connection.close();
  });

  it('restarts an active shadow activation into a fresh shadow window when reasonCode is restart_shadow_observation', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation({ ...liveActivation(), action: 'code_tool_hook_shadow_activate', promotedAt: null });
    const store = new SqliteActivationSafetyStore(connection);
    const restart: ActivationDecisionRecord = {
      decisionId: 'restart-1',
      subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      decision: 'recover_to_shadow',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'console_token', credentialId: 'console-1' },
      reasonCode: 'restart_shadow_observation',
      note: 'Reset shadow window after retention gap.',
      evidenceSnapshotId: null,
      decidedAt: '2026-08-22T06:00:00.000Z',
    };
    await expect(store.recoverToShadow(restart, { expectedControlVersion: 1, newActivationId: 'activation-restart-1', idempotencyKey: 'restart-key-1' }))
      .resolves.toMatchObject({ sourceActivationId: 'activation-1', shadowActivationId: 'activation-restart-1' });
    expect(connection.getDb().prepare("SELECT deactivated_at FROM activations WHERE activation_id = 'activation-1'").get())
      .toEqual({ deactivated_at: '2026-08-22T06:00:00.000Z' });
    expect(connection.getDb().prepare("SELECT action, deactivated_at FROM activations WHERE activation_id = 'activation-restart-1'").get())
      .toEqual({ action: 'code_tool_hook_shadow_activate', deactivated_at: null });
    connection.close();
  });

  function restartDecision(decisionId: string): ActivationDecisionRecord {
    return {
      decisionId,
      subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      decision: 'recover_to_shadow',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'console_token', credentialId: 'console-1' },
      reasonCode: 'restart_shadow_observation',
      note: 'Reset shadow window after retention gap.',
      evidenceSnapshotId: null,
      decidedAt: '2026-08-22T06:00:00.000Z',
    };
  }

  it('refuses a shadow observation restart on a stale control version and writes nothing', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation({ ...liveActivation(), action: 'code_tool_hook_shadow_activate', promotedAt: null });
    const store = new SqliteActivationSafetyStore(connection);
    // The message names the clause the Console route maps to 409 ("refresh the review"), not a 500.
    await expect(store.recoverToShadow(restartDecision('restart-stale'), { expectedControlVersion: 2, newActivationId: 'activation-restart-stale', idempotencyKey: 'restart-stale-key' }))
      .rejects.toThrow('Shadow observation restart expected version 2');
    expect(connection.getDb().prepare("SELECT deactivated_at FROM activations WHERE activation_id = 'activation-1'").get()).toEqual({ deactivated_at: null });
    expect(connection.getDb().prepare("SELECT COUNT(*) AS n FROM activations WHERE activation_id = 'activation-restart-stale'").get()).toEqual({ n: 0 });
    await expect(store.listDecisions('activation-1')).resolves.toEqual([]);
    connection.close();
  });

  it('keeps a shadow observation restart and a live recovery on separate sources', async () => {
    // A plain recovery still cannot restart a shadow activation.
    const shadow = new SqliteConnection(makeWorkspace()); seedArtifact(shadow);
    await new SqliteActivationStateStore(shadow).recordActivation({ ...liveActivation(), action: 'code_tool_hook_shadow_activate', promotedAt: null });
    const plainRecovery: ActivationDecisionRecord = { ...restartDecision('recover-on-shadow'), reasonCode: 'owner_requests_revalidation' };
    await expect(new SqliteActivationSafetyStore(shadow).recoverToShadow(plainRecovery, { expectedControlVersion: 1, newActivationId: 'activation-recovery-shadow', idempotencyKey: 'recover-on-shadow-key' }))
      .rejects.toThrow('Recovery requires one isolated live activation: activation-1');
    expect(shadow.getDb().prepare("SELECT deactivated_at FROM activations WHERE activation_id = 'activation-1'").get()).toEqual({ deactivated_at: null });
    shadow.close();

    // The restart reason no longer turns a safety-isolated live activation into a shadow.
    const live = new SqliteConnection(makeWorkspace()); seedArtifact(live);
    await new SqliteActivationStateStore(live).recordActivation(liveActivation());
    const store = new SqliteActivationSafetyStore(live);
    await store.safetyIsolate(isolateDecision(), 1);
    await expect(store.recoverToShadow(restartDecision('restart-on-live'), { expectedControlVersion: 2, newActivationId: 'activation-restart-live', idempotencyKey: 'restart-on-live-key' }))
      .rejects.toThrow('Shadow observation restart requires exactly one active shadow activation: activation-1');
    expect(live.getDb().prepare("SELECT deactivated_at FROM activations WHERE activation_id = 'activation-1'").get()).toEqual({ deactivated_at: null });
    expect(live.getDb().prepare("SELECT COUNT(*) AS n FROM activations WHERE activation_id = 'activation-restart-live'").get()).toEqual({ n: 0 });
    await expect(store.getControlState('activation-1')).resolves.toMatchObject({ enforcement: 'safety_isolated', version: 2 });
    await expect(store.listDecisions('activation-1')).resolves.toEqual([isolateDecision()]);
    live.close();
  });

  it('recoverToShadow inherits the source activation latest configured_owner enforcement_json', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    const store = new SqliteActivationSafetyStore(connection);
    const db = connection.getDb();
    const inheritedEnforcement = { start: 'remind' as const, escalateAfterReminders: 2, waiverQuota: 1 };
    db.prepare(`
      INSERT INTO activation_decisions
        (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision,
         principal_kind, owner_id, authentication_method, credential_id, reason_code, note, evidence_snapshot_id, decided_at)
      VALUES ('promote-src-1', 'promote-src-key-1', 'activation', 'activation-1', 'artifact-1', 'sha256:artifact', ?, 'promote_live',
              'configured_owner', 'owner-1', 'console_token', 'console-1', 'owner_approved', null, null, '2026-08-21T00:02:00.000Z')
    `).run(JSON.stringify(inheritedEnforcement));
    await store.safetyIsolate(isolateDecision(), 1);

    const recoveryInherit: ActivationDecisionRecord = {
      decisionId: 'recover-inherit',
      subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      decision: 'recover_to_shadow',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'console_token', credentialId: 'console-1' },
      reasonCode: 'owner_requests_revalidation',
      note: 'Inherit prior enforcement.',
      evidenceSnapshotId: null,
      decidedAt: '2026-08-21T06:00:00.000Z',
    };
    await store.recoverToShadow(recoveryInherit, { expectedControlVersion: 2, newActivationId: 'activation-recovery-inherit', idempotencyKey: 'recover-inherit-key' });
    expect(await store.listDecisions('activation-recovery-inherit')).toEqual([
      expect.objectContaining({
        decision: 'continue_observing',
        reasonCode: 'recovered_shadow_binding',
        subject: expect.objectContaining({ activationId: 'activation-recovery-inherit', artifactDigest: 'sha256:artifact' }),
        enforcement: inheritedEnforcement,
      }),
    ]);
    connection.close();
  });

  it('recoverToShadow binds a validated explicit enforcement over the inherited one', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    const store = new SqliteActivationSafetyStore(connection);
    const db = connection.getDb();
    db.prepare(`
      INSERT INTO activation_decisions
        (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision,
         principal_kind, owner_id, authentication_method, credential_id, reason_code, note, evidence_snapshot_id, decided_at)
      VALUES ('promote-src-1', 'promote-src-key-1', 'activation', 'activation-1', 'artifact-1', 'sha256:artifact', ?, 'promote_live',
              'configured_owner', 'owner-1', 'console_token', 'console-1', 'owner_approved', null, null, '2026-08-21T00:02:00.000Z')
    `).run(JSON.stringify({ start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 }));
    await store.safetyIsolate(isolateDecision(), 1);

    const explicitEnforcement = { start: 'block' as const, escalateAfterReminders: null, waiverQuota: 0 };
    const recoveryExplicit: ActivationDecisionRecord = {
      decisionId: 'recover-explicit',
      subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      decision: 'recover_to_shadow',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'console_token', credentialId: 'console-1' },
      reasonCode: 'owner_requests_revalidation',
      note: 'Explicit enforcement.',
      evidenceSnapshotId: null,
      enforcement: explicitEnforcement,
      decidedAt: '2026-08-21T06:05:00.000Z',
    };
    await store.recoverToShadow(recoveryExplicit, { expectedControlVersion: 2, newActivationId: 'activation-recovery-explicit', idempotencyKey: 'recover-explicit-key' });
    expect(await store.listDecisions('activation-recovery-explicit')).toEqual([
      expect.objectContaining({
        decision: 'continue_observing',
        reasonCode: 'recovered_shadow_binding',
        subject: expect.objectContaining({ activationId: 'activation-recovery-explicit', artifactDigest: 'sha256:artifact' }),
        enforcement: explicitEnforcement,
      }),
    ]);
    connection.close();
  });

  it('recoverToShadow refuses an explicit enforcement that violates the enforcement constraints', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
    const store = new SqliteActivationSafetyStore(connection);
    await store.safetyIsolate(isolateDecision(), 1);
    const recovery: ActivationDecisionRecord = {
      decisionId: 'recover-invalid',
      subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
      decision: 'recover_to_shadow',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'console_token', credentialId: 'console-1' },
      reasonCode: 'owner_requests_revalidation',
      note: 'Invalid enforcement must never be written.',
      evidenceSnapshotId: null,
      enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: -1 },
      decidedAt: '2026-08-21T06:10:00.000Z',
    };
    await expect(store.recoverToShadow(recovery, { expectedControlVersion: 2, newActivationId: 'activation-recovery-invalid', idempotencyKey: 'recover-invalid-key' }))
      .rejects.toThrow(/valid policy enforcement/i);
    // No partial write: the source activation stays isolated and no shadow exists.
    expect(connection.getDb().prepare("SELECT activation_id FROM activations WHERE activation_id = 'activation-recovery-invalid'").get()).toBeUndefined();
    await expect(store.getControlState('activation-1')).resolves.toMatchObject({ enforcement: 'safety_isolated' });
    connection.close();
  });

  it('keeps an isolated machine rule unchanged when only its durable review receipt identifies it', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    try {
      seedArtifact(connection);
      await new SqliteActivationStateStore(connection).recordActivation(liveActivation());
      ensureSourceRulePrivateDraftSchema(connection);
      const db = connection.getDb();
      db.prepare(`
        INSERT INTO source_rule_review_receipts (
          artifact_id, scribe_task_id, candidate_id, source_fact_digest, formal_artifact_digest,
          private_artifact_digest, independent_evidence_digest, consent_epoch, source_hosts_json,
          case_refs_json, generation_sessions_json
        ) VALUES ('artifact-1','task-1','fixture-candidate','fact','digest','private','quality','old-epoch','[]','[]','[]')
      `).run();
      const store = new SqliteActivationSafetyStore(connection);
      await store.safetyIsolate(isolateDecision(), 1);
      const before = await store.listDecisions('activation-1');
      const recovery: ActivationDecisionRecord = {
        ...isolateDecision(),
        decisionId: 'fixture-owner-recovery',
        decision: 'recover_to_shadow',
        principal: { kind: 'configured_owner', ownerId: 'owner-1' },
        authentication: { method: 'local_owner_session', credentialId: 'fixture-owner' },
      };
      await expect(store.recoverToShadow(recovery, {
        expectedControlVersion: 2, newActivationId: 'refused-shadow', idempotencyKey: 'fixture-recovery-key',
      })).rejects.toThrow('machine_source_rule_evidence_not_current');
      expect(db.prepare('SELECT activation_id, deactivated_at FROM activations').all())
        .toEqual([{ activation_id: 'activation-1', deactivated_at: null }]);
      expect(await store.listDecisions('activation-1')).toEqual(before);
      expect(await store.listDecisions('refused-shadow')).toEqual([]);
      expect(await store.getControlState('activation-1')).toMatchObject({ enforcement: 'safety_isolated', version: 2 });
    } finally {
      connection.close();
    }
  });

  it('commitPromotion rolls back all changes when the activation_decisions INSERT fails (P0-3 rollback)', async () => {
    const connection = new SqliteConnection(makeWorkspace());
    seedArtifact(connection);
    // Insert a shadow activation directly (no promotedAt)
    const db = connection.getDb();
    db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
      VALUES ('activation-1', 'activation-1-key', 'artifact-1', 'code_tool_hook', 'code_tool_hook_shadow_activate', 'impl://rule-1', '2026-08-21T00:01:00.000Z', NULL, NULL)
    `).run();
    // Insert matching control row
    db.prepare(`
      INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at)
      VALUES ('activation-1', 'eligible', NULL, 1, '2026-08-21T00:01:00.000Z')
    `).run();

    // Force every INSERT into activation_decisions to abort the transaction
    db.prepare(`
      CREATE TRIGGER force_decision_fail
      BEFORE INSERT ON activation_decisions
      BEGIN
        SELECT RAISE(ABORT, 'forced failure for rollback test');
      END
    `).run();

    const store = new SqliteActivationSafetyStore(connection);
    await expect(store.commitPromotion(promotionCommit())).rejects.toThrow();

    // activation row must not have been promoted
    const row = db.prepare("SELECT action, promoted_at FROM activations WHERE activation_id = 'activation-1'").get() as { action: string; promoted_at: string | null };
    expect(row.action).toBe('code_tool_hook_shadow_activate');
    expect(row.promoted_at).toBeNull();

    // no orphan decision row
    const decisionCount = (db.prepare("SELECT COUNT(*) AS n FROM activation_decisions WHERE decision_id = 'decision-promote-1'").get() as { n: number }).n;
    expect(decisionCount).toBe(0);

    // no orphan evidence snapshot (inserted before the failing decision INSERT)
    const snapshotCount = (db.prepare('SELECT COUNT(*) AS n FROM activation_evidence_snapshots').get() as { n: number }).n;
    expect(snapshotCount).toBe(0);

    // control state untouched by the aborted transaction
    const control = db.prepare("SELECT enforcement, version FROM activation_control_states WHERE activation_id = 'activation-1'").get() as { enforcement: string; version: number };
    expect(control.enforcement).toBe('eligible');
    expect(control.version).toBe(1);

    connection.close();
  });
});
