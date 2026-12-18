/**
 * Dynamic Transition Census & PR B Write-Boundary Guard Verification
 * (SPEC-PD-FORMAL-VERIFICATION-003 §4.1 & §4.4).
 *
 * Exercises production write paths on a disposable file-backed SQLite database
 * with schema-level triggers installed, verifying both the observed transition
 * graph and enforcement of I1, F2, F3/OD-5, F4/OD-3, F5/OD-2, and F6/I8
 * (including MemoryActivationStateStore parity).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteActivationStateStore } from '../sqlite-activation-state-store.js';
import { MemoryActivationStateStore } from '../memory-activation-state-store.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { SqliteApprovalQueueStore } from '../sqlite-approval-store.js';
import { verifyPiArtifactRowDigest } from '../promotion-evidence-snapshot.js';
import { ActivationTransitionObserver } from './helpers/activation-transition-observer.js';

const tempDirs: string[] = [];

function createWorkspace(): {
  conn: SqliteConnection;
  stateStore: SqliteActivationStateStore;
  safetyStore: SqliteActivationSafetyStore;
  approvalStore: SqliteApprovalQueueStore;
  observer: ActivationTransitionObserver;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-spec003-m0-'));
  tempDirs.push(dir);
  const conn = new SqliteConnection({ workspaceDir: dir, readonly: false });
  const observer = ActivationTransitionObserver.install(conn.getDb());
  return {
    conn,
    stateStore: new SqliteActivationStateStore(conn),
    safetyStore: new SqliteActivationSafetyStore(conn),
    approvalStore: new SqliteApprovalQueueStore(conn),
    observer,
  };
}

function seedPiArtifact(conn: SqliteConnection, artifactId: string, contentJson: string, now: string): string {
  const db = conn.getDb();
  const taskId = `task-${artifactId}`;
  db.prepare(`INSERT OR IGNORE INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES (?, 'diagnosis', 'succeeded', ?, ?)`)
    .run(taskId, now, now);
  db.prepare(`
    INSERT INTO pi_artifacts
      (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, 'rule', ?, '[]', 'passed', ?, ?, ?)
  `).run(artifactId, taskId, contentJson, now, now);
  const row = db.prepare(`
    SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
           lineage_artifact_ids, validation_status, content_json, created_at, updated_at
    FROM pi_artifacts WHERE artifact_id = ?
  `).get(artifactId) as Record<string, unknown>;
  const probe = verifyPiArtifactRowDigest(row, contentJson, 'sha256:sentinel-probe');
  if (probe.outcome !== 'tampered') {
    throw new Error(`Expected canonical digest from verifyPiArtifactRowDigest, got ${probe.outcome}`);
  }
  return probe.actualDigest;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SPEC-003 Dynamic Transition Census & PR B Guards', () => {
  it('captures legal edges across approvals, prompt, shadow, challenger, live, isolate, recover (F4 fixed), and global pause', async () => {
    const { conn, stateStore, safetyStore, approvalStore, observer } = createWorkspace();
    const now = '2026-12-17T10:00:00.000Z';

    const rule1Content = JSON.stringify({ rulePolicy: { ruleId: 'R1' } });
    const rule2Content = JSON.stringify({ rulePolicy: { ruleId: 'R2' } });
    const digest1 = seedPiArtifact(conn, 'art-rule-1', rule1Content, now);
    const digest2 = seedPiArtifact(conn, 'art-rule-2', rule2Content, now);

    // 1. Approval queue lifecycle (resetToPending allowed BEFORE any active activation exists)
    const a1 = await approvalStore.enqueue({
      artifactId: 'art-rule-1',
      channel: 'code_tool_hook',
      riskLevel: 'high',
      confidence: 0.9,
      summary: 'Rule 1',
    }, now);
    await approvalStore.approve(a1.approvalId, 'owner-1', 'ok');
    await approvalStore.resetToPending(a1.approvalId);
    await approvalStore.approve(a1.approvalId, 'owner-1', 'ok-again');

    const a2 = await approvalStore.enqueue({
      artifactId: 'art-rule-2',
      channel: 'code_tool_hook',
      riskLevel: 'high',
      confidence: 0.5,
      summary: 'Rule 2',
    }, now);
    await approvalStore.reject(a2.approvalId, 'owner-1', 'too risky');

    // 2. Prompt activation + deactivate + Bug-Q re-activation of deactivated row
    seedPiArtifact(conn, 'art-prompt-1', JSON.stringify({ prompt: 'P1' }), now);
    await stateStore.recordActivation({
      activationId: 'act-prompt-1',
      idempotencyKey: 'idem-prompt-1',
      artifactId: 'art-prompt-1',
      channel: 'prompt',
      action: 'prompt_activate',
      targetRef: 'ledger://P1',
      activatedAt: now,
      deactivatedAt: null,
    });
    await stateStore.deactivateActivation('act-prompt-1', '2026-12-17T10:01:00.000Z');
    // Re-activating under the same idempotency_key AFTER deactivation remains allowed (Bug-Q)
    await stateStore.recordActivation({
      activationId: 'act-prompt-1-re',
      idempotencyKey: 'idem-prompt-1',
      artifactId: 'art-prompt-1',
      channel: 'prompt',
      action: 'prompt_activate',
      targetRef: 'ledger://P1',
      activatedAt: '2026-12-17T10:02:00.000Z',
      deactivatedAt: null,
    });

    // 3. Shadow activation with owner digest binding -> promote to Live -> global pause/release -> safetyIsolate -> recoverToShadow
    await stateStore.recordShadowActivationWithOwnerDecision({
      record: {
        activationId: 'act-hook-1',
        idempotencyKey: 'idem-hook-1',
        artifactId: 'art-rule-1',
        channel: 'code_tool_hook',
        action: 'code_tool_hook_shadow_activate',
        targetRef: 'impl://R1',
        activatedAt: now,
        deactivatedAt: null,
      },
      decisionId: 'dec-shadow-1',
      decisionIdempotencyKey: 'idem-dec-shadow-1',
      artifactDigest: digest1,
      enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 0 },
      ownerId: 'owner-1',
      authenticationMethod: 'local_owner_session',
      credentialId: 'cred-1',
      reasonCode: 'owner_shadow_approved',
      note: null,
      decidedAt: now,
    });

    await safetyStore.commitPromotion({
      decision: {
        decisionId: 'dec-promote-1',
        subject: { kind: 'activation', activationId: 'act-hook-1', artifactId: 'art-rule-1', artifactDigest: digest1 },
        decision: 'promote_live',
        principal: { kind: 'configured_owner', ownerId: 'owner-1' },
        authentication: { method: 'local_owner_session', credentialId: 'cred-1' },
        reasonCode: 'ready_for_live',
        note: null,
        evidenceSnapshotId: 'snap-1',
        enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 0 },
        decidedAt: '2026-12-17T10:05:00.000Z',
      },
      expectedControlVersion: 1,
      idempotencyKey: 'idem-promote-1',
      evidenceSnapshot: {
        snapshotId: 'snap-1',
        snapshotDigest: 'sha256:snap1',
        artifactDigest: digest1,
        lineageRefs: ['art-rule-1'],
        hostRuntimeVersion: 'openclaw@1',
        safetyGateResults: [{ checkId: 'c1', status: 'passed' }],
        shadowSummary: {
          observed: 20, matched: 3, wouldBlock: 1, wouldAllow: 19,
          requireApproval: 0, autoCorrect: 0, errors: 0, neutralControl: 1,
          firstObservedAt: now, lastObservedAt: '2026-12-17T10:04:00.000Z',
        },
        configurationVersion: 'v1',
        redaction: { version: 'v1', rawParametersStored: false },
        createdAt: '2026-12-17T10:04:30.000Z',
      },
      evidenceSnapshotDigest: 'sha256:snap1',
      readinessEvaluationId: 'eval-1',
    });

    const pause = await safetyStore.pauseAllLive({
      decisionId: 'dec-pause-1',
      subject: { kind: 'all_live_rulecode' },
      decision: 'global_emergency_pause',
      principal: { kind: 'break_glass', reason: 'local_no_auth_emergency' },
      authentication: { method: 'local_break_glass' },
      reasonCode: 'emergency_stop',
      note: null,
      evidenceSnapshotId: null,
      decidedAt: '2026-12-17T10:06:00.000Z',
    }, 'pause-1', 'idem-pause-1');

    await safetyStore.releaseGlobalPause({
      decisionId: 'dec-release-1',
      subject: { kind: 'all_live_rulecode' },
      decision: 'global_emergency_pause_release',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'local_owner_session', credentialId: 'cred-1' },
      reasonCode: 'verified_safe',
      note: null,
      evidenceSnapshotId: null,
      decidedAt: '2026-12-17T10:07:00.000Z',
    }, { pauseId: pause.pauseId, expectedVersion: pause.version, idempotencyKey: 'idem-release-1' });

    const isolated = await safetyStore.safetyIsolate({
      decisionId: 'dec-iso-1',
      subject: { kind: 'activation', activationId: 'act-hook-1', artifactId: 'art-rule-1', artifactDigest: digest1 },
      decision: 'safety_isolate',
      principal: { kind: 'system_safety', policyVersion: 'rulecode-circuit-v1' },
      authentication: { method: 'system' },
      reasonCode: 'circuit_tripped',
      note: null,
      evidenceSnapshotId: null,
      decidedAt: '2026-12-17T10:08:00.000Z',
    }, 2);

    const recovered = await safetyStore.recoverToShadow({
      decisionId: 'dec-rec-1',
      subject: { kind: 'activation', activationId: 'act-hook-1', artifactId: 'art-rule-1', artifactDigest: digest1 },
      decision: 'recover_to_shadow',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'local_owner_session', credentialId: 'cred-1' },
      reasonCode: 'owner_recover',
      note: null,
      evidenceSnapshotId: null,
      decidedAt: '2026-12-17T10:09:00.000Z',
    }, { expectedControlVersion: isolated.version, newActivationId: 'act-hook-1-rec', idempotencyKey: 'idem-rec-1' });

    // 4. Challenger trial -> reject
    await safetyStore.startPolicyChallenger({
      activationId: 'act-chal-1',
      idempotencyKey: 'idem-chal-1',
      artifactId: 'art-rule-2',
      artifactDigest: digest2,
      targetRef: 'impl://R2',
      enforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 },
      activatedAt: '2026-12-17T10:10:00.000Z',
      note: 'challenger trial',
    });

    await safetyStore.rejectPolicyChallenger({
      decisionId: 'dec-rej-chal-1',
      subject: { kind: 'activation', activationId: 'act-chal-1', artifactId: 'art-rule-2', artifactDigest: digest2 },
      decision: 'reject_after_shadow',
      principal: { kind: 'configured_owner', ownerId: 'owner-1' },
      authentication: { method: 'local_owner_session', credentialId: 'cred-1' },
      reasonCode: 'challenger_worse',
      note: null,
      evidenceSnapshotId: null,
      decidedAt: '2026-12-17T10:11:00.000Z',
    }, 'idem-rej-chal-1');

    // PR B F4/OD-3 enforcement assertions:
    // 1. Source isolated live row is atomically deactivated
    // 2. Newly recovered shadow activation has an Owner continue_observing binding with inherited enforcement_json
    const db = conn.getDb();
    const oldRow = db.prepare(`SELECT deactivated_at FROM activations WHERE activation_id = 'act-hook-1'`).get() as { deactivated_at: string | null };
    const newBinding = db.prepare(`
      SELECT decision, principal_kind, artifact_digest, enforcement_json
      FROM activation_decisions WHERE activation_id = ?
    `).get(recovered.shadowActivationId) as {
      decision: string;
      principal_kind: string;
      artifact_digest: string;
      enforcement_json: string | null;
    } | undefined;
    expect(oldRow.deactivated_at).toBe('2026-12-17T10:09:00.000Z');
    expect(newBinding).toEqual({
      decision: 'continue_observing',
      principal_kind: 'configured_owner',
      artifact_digest: digest1,
      enforcement_json: JSON.stringify({ start: 'block', escalateAfterReminders: null, waiverQuota: 0 }),
    });

    const edges = observer.distinctEdges();
    expect(edges).toContain('[approvals/UPDATE] pending → approved');
    expect(edges).toContain('[approvals/UPDATE] approved → pending');
    expect(edges).toContain('[approvals/UPDATE] pending → rejected');
    expect(edges).toContain('[activations/UPDATE] code_tool_hook:code_tool_hook_shadow_activate:active → code_tool_hook:code_tool_hook_live_activate:active');
    expect(edges).toContain('[activations/UPDATE] code_tool_hook:code_tool_hook_live_activate:active → code_tool_hook:code_tool_hook_live_activate:deactivated');
    expect(edges).toContain('[activation_control_states/UPDATE] eligible@v2 → safety_isolated@v3');
    expect(edges).toContain('[global_rulecode_pauses/UPDATE] paused@v1 → released@v2');

    conn.close();
  });

  it('enforces PR B guards: F2 (refuse active overwrite + Memory parity), F3/OD-5 (audit on code_tool_hook deactivate), F5/OD-2 (refuse non-live isolate), and F6/I8 (refuse resetToPending when active activation exists)', async () => {
    const { conn, stateStore, safetyStore, approvalStore } = createWorkspace();
    const now = '2026-12-17T11:00:00.000Z';

    // F2 guard (SQLite): refuse overwriting an active row under the same idempotency_key
    seedPiArtifact(conn, 'art-1', JSON.stringify({ prompt: 'P1' }), now);
    seedPiArtifact(conn, 'art-hook-bare', JSON.stringify({ rulePolicy: { ruleId: 'RB' } }), now);
    await stateStore.recordActivation({
      activationId: 'act-orig',
      idempotencyKey: 'shared-idem',
      artifactId: 'art-1',
      channel: 'prompt',
      action: 'prompt_activate',
      targetRef: 'ledger://P1',
      activatedAt: now,
      deactivatedAt: null,
    });
    await expect(stateStore.recordActivation({
      activationId: 'act-overwritten',
      idempotencyKey: 'shared-idem',
      artifactId: 'art-1',
      channel: 'prompt',
      action: 'prompt_activate',
      targetRef: 'ledger://P1',
      activatedAt: '2026-12-17T11:01:00.000Z',
      deactivatedAt: null,
    })).rejects.toThrow(/refused overwrite of active activation/i);

    // F2 guard (Memory parity + illegal channel/action pair)
    const memStore = new MemoryActivationStateStore();
    await expect(memStore.recordActivation({
      activationId: 'act-bad',
      idempotencyKey: 'bad-idem',
      artifactId: 'art-1',
      channel: 'prompt',
      action: 'code_tool_hook_live_activate',
      targetRef: 'ledger://P1',
      activatedAt: now,
      deactivatedAt: null,
    })).rejects.toThrow(/refused illegal/i);
    await memStore.recordActivation({
      activationId: 'act-mem-1',
      idempotencyKey: 'mem-idem',
      artifactId: 'art-1',
      channel: 'prompt',
      action: 'prompt_activate',
      targetRef: 'ledger://P1',
      activatedAt: now,
      deactivatedAt: null,
    });
    await expect(memStore.recordActivation({
      activationId: 'act-mem-2',
      idempotencyKey: 'mem-idem',
      artifactId: 'art-1',
      channel: 'prompt',
      action: 'prompt_activate',
      targetRef: 'ledger://P1',
      activatedAt: '2026-12-17T11:01:00.000Z',
      deactivatedAt: null,
    })).rejects.toThrow(/refused overwrite of active activation/i);

    // F3/OD-5 guard: deactivateActivation on code_tool_hook atomically appends an immutable audit decision
    await stateStore.recordActivation({
      activationId: 'act-hook-bare',
      idempotencyKey: 'idem-hook-bare',
      artifactId: 'art-hook-bare',
      channel: 'code_tool_hook',
      action: 'code_tool_hook_shadow_activate',
      targetRef: 'impl://RB',
      activatedAt: now,
      deactivatedAt: null,
    });
    const bareDeactivated = await stateStore.deactivateActivation('act-hook-bare', '2026-12-17T11:01:30.000Z');
    expect(bareDeactivated).toBe(true);
    const auditRow = conn.getDb().prepare(`
      SELECT decision, principal_kind, reason_code
      FROM activation_decisions WHERE activation_id = 'act-hook-bare'
    `).get() as { decision: string; principal_kind: string; reason_code: string } | undefined;
    expect(auditRow).toEqual({
      decision: 'emergency_deactivate',
      principal_kind: 'break_glass',
      reason_code: 'store_deactivate_activation',
    });

    // F5/OD-2 guard: safetyIsolate refuses a CHALLENGER activation (live-only symmetry)
    const chalDigest = seedPiArtifact(conn, 'art-chal', JSON.stringify({ rulePolicy: { ruleId: 'RC' } }), now);
    await safetyStore.startPolicyChallenger({
      activationId: 'act-chal-iso',
      idempotencyKey: 'idem-chal-iso',
      artifactId: 'art-chal',
      artifactDigest: chalDigest,
      targetRef: 'impl://RC',
      enforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 },
      activatedAt: now,
    });
    await expect(safetyStore.safetyIsolate({
      decisionId: 'dec-iso-chal',
      subject: { kind: 'activation', activationId: 'act-chal-iso', artifactId: 'art-chal', artifactDigest: chalDigest },
      decision: 'safety_isolate',
      principal: { kind: 'system_safety', policyVersion: 'rulecode-circuit-v1' },
      authentication: { method: 'system' },
      reasonCode: 'circuit_tripped',
      note: null,
      evidenceSnapshotId: null,
      decidedAt: '2026-12-17T11:02:00.000Z',
    }, 1)).rejects.toThrow(/requires one active live activation/i);

    // F6/I8 guard: resetToPending refuses rollback while an active activation exists for (art-1, prompt)
    const appr = await approvalStore.enqueue({
      artifactId: 'art-1',
      channel: 'prompt',
      riskLevel: 'low',
      confidence: 0.99,
      summary: 'Prompt 1',
    }, now);
    await approvalStore.approve(appr.approvalId, 'owner-1', 'approved');
    const resetRes = await approvalStore.resetToPending(appr.approvalId);
    expect(resetRes).toEqual({ ok: false, error: 'not_approved' });

    conn.close();
  });
});
