/**
 * Pure Kernel Exhaustive Matrix & Schema/Immutability Verification
 * (SPEC-PD-FORMAL-VERIFICATION-003 §4.3 & §4.6).
 *
 * Exhaustively checks:
 *   1. Effective activation state projection over channel × action × deactivated × control × globalPause (270 states)
 *   2. SQLite `activation_decisions` CHECK constraints & immutability triggers (I2, I7)
 *   3. Single active global pause partial unique index (I5)
 *   4. Store-level owner sovereignty rejections (I2, I5, I6 negative controls)
 *   5. Approval status transition matrix (I8)
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { deriveEffectiveActivationState } from '../activation-transitions.js';
import {
  referenceCanApprovalTransition,
  referenceCanBlockToolCall,
  referenceCheckDecisionSchema,
  referenceDeriveEffectiveState,
  referencePrincipalAuthorizedForDecision,
  type RefApprovalStatus,
  type RefAuthMethod,
  type RefChannel,
  type RefControlEnforcement,
  type RefDecisionKind,
  type RefGlobalPauseStatus,
  type RefPrincipalKind,
  type RefSubjectKind,
} from './helpers/activation-reference.js';

const tempDirs: string[] = [];

function createDb(): { conn: SqliteConnection } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-spec003-kernel-'));
  tempDirs.push(dir);
  return { conn: new SqliteConnection({ workspaceDir: dir, readonly: false }) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SPEC-003 M1 Pure Kernel & Schema Verification', () => {
  it('exhaustively projects all 432 channel × action × deactivated × control × globalPause states and enforces I3/I5/I6', () => {
    const channels: readonly RefChannel[] = ['prompt', 'skill', 'defer_archive', 'code_tool_hook'];
    const actions: readonly string[] = [
      'prompt_activate',
      'skill_activate',
      'defer_archive',
      'code_tool_hook_shadow_activate',
      'code_tool_hook_challenger_activate',
      'code_tool_hook_live_activate',
    ];
    const deactivatedValues: readonly (string | null)[] = [null, '2026-12-17T00:00:00.000Z'];
    const controls: readonly RefControlEnforcement[] = ['eligible', 'safety_isolated', 'missing'];
    const pauses: readonly RefGlobalPauseStatus[] = ['none', 'released', 'paused'];

    let count = 0;
    for (const channel of channels) {
      for (const action of actions) {
        for (const deactivatedAt of deactivatedValues) {
          for (const controlEnforcement of controls) {
            for (const globalPauseStatus of pauses) {
              count += 1;
              const projInput = {
                channel,
                action,
                deactivatedAt,
                controlEnforcement,
                globalPauseStatus,
              };
              const state = referenceDeriveEffectiveState(projInput);
              expect(deriveEffectiveActivationState(projInput)).toBe(state);

              // I3: Shadow & Challenger can NEVER block tool calls
              if (state === 'SHADOW' || state === 'CHALLENGER') {
                expect(referenceCanBlockToolCall(state)).toBe(false);
              }
              // I5: When global pause is active, NO live rule can block tool calls
              if (globalPauseStatus === 'paused') {
                expect(referenceCanBlockToolCall(state)).toBe(false);
              }
              // I6: Isolated rules can NEVER block tool calls
              if (controlEnforcement === 'safety_isolated') {
                expect(referenceCanBlockToolCall(state)).toBe(false);
              }
              // Only eligible, non-paused, non-deactivated code_tool_hook_live_activate can block
              const expectedCanBlock =
                channel === 'code_tool_hook'
                && action === 'code_tool_hook_live_activate'
                && deactivatedAt === null
                && controlEnforcement === 'eligible'
                && globalPauseStatus !== 'paused';
              expect(referenceCanBlockToolCall(state)).toBe(expectedCanBlock);
            }
          }
        }
      }
    }
    expect(count).toBe(432);
  });

  it('exhaustively verifies SQLite activation_decisions CHECK constraints against the independent Reference Oracle (I2, I7)', () => {
    const { conn } = createDb();
    const db = conn.getDb();

    const decisions: readonly RefDecisionKind[] = [
      'continue_observing',
      'promote_live',
      'reject_after_shadow',
      'emergency_deactivate',
      'global_emergency_pause',
      'global_emergency_pause_release',
      'safety_isolate',
      'recover_to_shadow',
      'supersede',
    ];
    const subjects: readonly RefSubjectKind[] = ['activation', 'all_live_rulecode'];
    const principals: readonly RefPrincipalKind[] = ['configured_owner', 'system_safety', 'break_glass'];
    const auths: readonly RefAuthMethod[] = [
      'console_token',
      'cli_owner_credential',
      'local_owner_session',
      'system',
      'local_break_glass',
    ];

    const insertStmt = db.prepare(`
      INSERT INTO activation_decisions (
        decision_id, subject_kind, activation_id, artifact_id, artifact_digest,
        decision, principal_kind, owner_id, policy_version, break_glass_reason,
        authentication_method, credential_id, reason_code, decided_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let checked = 0;
    for (const decision of decisions) {
      for (const subjectKind of subjects) {
        for (const principalKind of principals) {
          for (const authMethod of auths) {
            checked += 1;
            const hasActivationSubject = subjectKind === 'activation';
            const hasOwnerId = principalKind === 'configured_owner';
            const hasPolicyVersion = principalKind === 'system_safety';
            const breakGlassReason = principalKind === 'break_glass' ? 'local_no_auth_emergency' : null;
            const hasCredentialId =
              authMethod === 'console_token'
              || authMethod === 'cli_owner_credential'
              || authMethod === 'local_owner_session';

            // Case A: matching fields -> DB must accept
            const validExpected = referenceCheckDecisionSchema({
              subjectKind,
              hasActivationSubject,
              principalKind,
              hasOwnerId,
              hasPolicyVersion,
              breakGlassReason,
              authMethod,
              hasCredentialId,
            });
            expect(validExpected).toBe(true);
            expect(() => insertStmt.run(
              `dec-ok-${checked}`,
              subjectKind,
              hasActivationSubject ? 'act-1' : null,
              hasActivationSubject ? 'art-1' : null,
              hasActivationSubject ? 'sha256:111' : null,
              decision,
              principalKind,
              hasOwnerId ? 'owner-1' : null,
              hasPolicyVersion ? 'policy-v1' : null,
              breakGlassReason,
              authMethod,
              hasCredentialId ? 'cred-1' : null,
              'matrix_test',
              '2026-12-17T00:00:00.000Z',
            )).not.toThrow();

            // Case B: mismatched credential_id -> DB CHECK must reject
            const badCredExpected = referenceCheckDecisionSchema({
              subjectKind,
              hasActivationSubject,
              principalKind,
              hasOwnerId,
              hasPolicyVersion,
              breakGlassReason,
              authMethod,
              hasCredentialId: !hasCredentialId,
            });
            expect(badCredExpected).toBe(false);
            expect(() => insertStmt.run(
              `dec-badcred-${checked}`,
              subjectKind,
              hasActivationSubject ? 'act-1' : null,
              hasActivationSubject ? 'art-1' : null,
              hasActivationSubject ? 'sha256:111' : null,
              decision,
              principalKind,
              hasOwnerId ? 'owner-1' : null,
              hasPolicyVersion ? 'policy-v1' : null,
              breakGlassReason,
              authMethod,
              !hasCredentialId ? 'cred-1' : null,
              'matrix_test',
              '2026-12-17T00:00:00.000Z',
            )).toThrow();
          }
        }
      }
    }
    expect(checked).toBe(270);

    // I7 Negative Control: activation_decisions rows are strictly immutable (UPDATE & DELETE rejected)
    expect(() => db.prepare(`UPDATE activation_decisions SET reason_code = 'tampered' WHERE decision_id = 'dec-ok-1'`).run())
      .toThrow(/immutable/i);
    expect(() => db.prepare(`DELETE FROM activation_decisions WHERE decision_id = 'dec-ok-1'`).run())
      .toThrow(/immutable/i);

    conn.close();
  });

  it('verifies I2/I5/I6 principal sovereignty negative controls at SqliteActivationSafetyStore and partial unique index', async () => {
    const { conn } = createDb();
    const db = conn.getDb();
    const safetyStore = new SqliteActivationSafetyStore(conn);

    // I2 Reference Oracle check: system_safety & break_glass can NEVER promote_live or release global pause
    expect(referencePrincipalAuthorizedForDecision({ decision: 'promote_live', subjectKind: 'activation', principalKind: 'system_safety', authMethod: 'system' })).toBe(false);
    expect(referencePrincipalAuthorizedForDecision({ decision: 'promote_live', subjectKind: 'activation', principalKind: 'break_glass', authMethod: 'local_break_glass' })).toBe(false);
    expect(referencePrincipalAuthorizedForDecision({ decision: 'global_emergency_pause_release', subjectKind: 'all_live_rulecode', principalKind: 'break_glass', authMethod: 'local_break_glass' })).toBe(false);
    expect(referencePrincipalAuthorizedForDecision({ decision: 'global_emergency_pause_release', subjectKind: 'all_live_rulecode', principalKind: 'system_safety', authMethod: 'system' })).toBe(false);

    // I2 Store Negative Control: non-owner promote_live must be refused
    await expect(safetyStore.commitPromotion({
      decision: {
        decisionId: 'dec-illegal-promote',
        subject: { kind: 'activation', activationId: 'act-1', artifactId: 'art-1', artifactDigest: 'sha256:1' },
        decision: 'promote_live',
        principal: { kind: 'system_safety', policyVersion: 'v1' },
        authentication: { method: 'system' },
        reasonCode: 'illegal',
        note: null,
        evidenceSnapshotId: 'snap-1',
        decidedAt: '2026-12-17T00:00:00.000Z',
      },
      evidenceSnapshot: {
        snapshotId: 'snap-1',
        snapshotDigest: 'sha256:s',
        artifactDigest: 'sha256:1',
        lineageRefs: [],
        hostRuntimeVersion: 'test@1',
        safetyGateResults: [{ checkId: 'c1', status: 'passed' }],
        shadowSummary: {
          observed: 1, matched: 0, wouldBlock: 0, wouldAllow: 1,
          requireApproval: 0, autoCorrect: 0, errors: 0, neutralControl: 0,
          firstObservedAt: '2026-12-17T00:00:00.000Z', lastObservedAt: '2026-12-17T00:00:00.000Z',
        },
        configurationVersion: 'v1',
        redaction: { version: 'v1', rawParametersStored: false },
        createdAt: '2026-12-17T00:00:00.000Z',
      },
      readinessEvaluationId: 'r-1',
      evidenceSnapshotDigest: 'sha256:s',
      expectedControlVersion: 1,
      idempotencyKey: 'idem-illegal-promote',
    })).rejects.toThrow(/configured_owner/i);

    // I5 Store Negative Control: break_glass cannot release global pause
    await expect(safetyStore.releaseGlobalPause({
      decisionId: 'dec-illegal-release',
      subject: { kind: 'all_live_rulecode' },
      decision: 'global_emergency_pause_release',
      principal: { kind: 'break_glass', reason: 'local_no_auth_emergency' },
      authentication: { method: 'local_break_glass' },
      reasonCode: 'illegal_release',
      note: null,
      evidenceSnapshotId: null,
      decidedAt: '2026-12-17T00:00:00.000Z',
    }, { pauseId: 'p-1', expectedVersion: 1, idempotencyKey: 'idem-illegal-release' })).rejects.toThrow();

    // I5 DB Partial Unique Index Negative Control: at most one status='paused' row in global_rulecode_pauses
    db.prepare(`
      INSERT INTO global_rulecode_pauses (pause_id, status, incident_decision_id, release_decision_id, affected_activation_ids, paused_at, released_at, version)
      VALUES ('p-active-1', 'paused', 'd-inc-1', NULL, '[]', '2026-12-17T00:00:00.000Z', NULL, 1)
    `).run();
    expect(() => db.prepare(`
      INSERT INTO global_rulecode_pauses (pause_id, status, incident_decision_id, release_decision_id, affected_activation_ids, paused_at, released_at, version)
      VALUES ('p-active-2', 'paused', 'd-inc-2', NULL, '[]', '2026-12-17T00:01:00.000Z', NULL, 1)
    `).run()).toThrow(/UNIQUE constraint failed/i);

    conn.close();
  });

  it('exhaustively verifies I8 approval status transition matrix', () => {
    const statuses: readonly RefApprovalStatus[] = ['pending', 'approved', 'rejected'];
    for (const from of statuses) {
      for (const to of statuses) {
        for (const hasActive of [false, true]) {
          const res = referenceCanApprovalTransition(from, to, hasActive);
          if (from === 'rejected') {
            expect(res.allowed).toBe(false);
          }
          if (from === 'approved' && to === 'pending') {
            expect(res.allowed).toBe(!hasActive);
            expect(res.edgeClass).toBe(hasActive ? 'forbidden' : 'exceptional');
          }
          if (from === 'pending' && (to === 'approved' || to === 'rejected')) {
            expect(res.allowed).toBe(true);
            expect(res.edgeClass).toBe('normal');
          }
        }
      }
    }
  });
});
