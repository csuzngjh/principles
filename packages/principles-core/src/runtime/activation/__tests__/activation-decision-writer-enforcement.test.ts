/**
 * Behavior side of the Owner-decision writer guard (task 4.2, Requirements 2.3 / 2.4).
 *
 * `activation-decision-writer-guard.test.ts` statically proves every INSERT that
 * can write a selector-visible decision kind carries `enforcement_json` and comes
 * from an allowlisted writer. This file proves, on a real SQLite database, that
 * the rows those writers actually write hold a valid enforcement. Writers that
 * already have such a test elsewhere are mapped (not duplicated) in the guard's
 * WRITER_BEHAVIOR_TESTS table; only the gaps are covered here:
 *
 *   W1b insertShadowOwnerBindingRow  -> real dispatcher approval path
 *   W2  recoverToShadow SOURCE row   -> explicit / inherited / default
 *   W1c recoverToShadow shadow row   -> same three cases
 *   W4  startPolicyChallenger        -> non-null; refuses when absent
 *   parameterized writers (deactivateWithDecision, safetyIsolate) refuse Owner kinds
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalCompletionService } from '../../index.js';
import { validatePolicyEnforcement } from '../../internalization/rule-policy/rule-policy.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { SqliteActivationStateStore } from '../sqlite-activation-state-store.js';
import type { ActivationDecisionRecord } from '../activation-control-types.js';
import {
  createProductionDispatcher,
  createRuleArtifact,
  createTestWorkspace,
  makeArtifactReadModel,
  seedArtifactToDb,
} from './helpers.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

const AT = '2026-12-21T00:00:00.000Z';
const OBSERVE = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } as const;
const REMIND = { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 } as const;
const BLOCK = { start: 'block', escalateAfterReminders: null, waiverQuota: 0 } as const;

interface Row { decision_id: string; decision: string; enforcement_json: string | null }

/** Every selector-visible row of one activation. */
function ownerKindRows(connection: SqliteConnection, activationId: string): Row[] {
  const rows: unknown = connection.getDb().prepare(
    `SELECT decision_id, decision, enforcement_json FROM activation_decisions
     WHERE activation_id = ? AND decision IN ('promote_live', 'continue_observing', 'recover_to_shadow')
     ORDER BY rowid`,
  ).all(activationId);
  if (!Array.isArray(rows)) throw new Error('unexpected rows');
  return rows as Row[];
}

/** The row must hold JSON that the production validator accepts, and return the parsed value. */
function expectValidEnforcement(row: Row | undefined): unknown {
  expect(row).toBeDefined();
  expect(row?.enforcement_json).not.toBeNull();
  const parsed: unknown = JSON.parse(row?.enforcement_json ?? 'null');
  const validated = validatePolicyEnforcement(parsed);
  expect(validated.ok).toBe(true);
  return parsed;
}

function workspace(): { connection: SqliteConnection; state: SqliteActivationStateStore; safety: SqliteActivationSafetyStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-writer-enforcement-'));
  tempDirs.push(dir);
  const connection = new SqliteConnection({ workspaceDir: dir });
  const db = connection.getDb();
  db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-1', 'diagnosis', 'pending', ?, ?)").run(AT, AT);
  db.prepare("INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES ('artifact-1', 'rule', 'task-1', '[]', 'passed', '{}', ?, ?)").run(AT, AT);
  return { connection, state: new SqliteActivationStateStore(connection), safety: new SqliteActivationSafetyStore(connection) };
}

function subject(activationId: string) {
  return { kind: 'activation', activationId, artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' } as const;
}

function ownerDecision(decision: ActivationDecisionRecord['decision'], decisionId: string, activationId = 'activation-1'): ActivationDecisionRecord {
  return {
    decisionId, subject: subject(activationId), decision,
    principal: { kind: 'configured_owner', ownerId: 'owner-1' },
    authentication: { method: 'console_token', credentialId: 'console-1' },
    reasonCode: 'owner_requests_revalidation', note: null, evidenceSnapshotId: null, decidedAt: AT,
  };
}

/** Live activation, isolated, optionally carrying an earlier promote_live enforcement to inherit. */
async function isolatedLiveActivation(inherited: unknown | undefined) {
  const env = workspace();
  await env.state.recordActivation({
    activationId: 'activation-1', idempotencyKey: 'activation-1-key', artifactId: 'artifact-1', channel: 'code_tool_hook',
    action: 'code_tool_hook_live_activate', targetRef: 'impl://rule-1', activatedAt: AT, promotedAt: AT, deactivatedAt: null,
  });
  if (inherited !== undefined) {
    env.connection.getDb().prepare(`
      INSERT INTO activation_decisions
        (decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision,
         principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at)
      VALUES ('promote-src', 'promote-src-key', 'activation', 'activation-1', 'artifact-1', 'sha256:artifact', ?, 'promote_live',
              'configured_owner', 'owner-1', 'console_token', 'console-1', 'owner_approved', '2026-12-20T00:00:00.000Z')
    `).run(JSON.stringify(inherited));
  }
  const isolated = await env.safety.safetyIsolate({
    decisionId: 'isolate-1', subject: subject('activation-1'), decision: 'safety_isolate',
    principal: { kind: 'system_safety', policyVersion: 'safety-policy-v1' }, authentication: { method: 'system' },
    reasonCode: 'host_liveness_risk', note: null, evidenceSnapshotId: null, decidedAt: AT,
  }, 1);
  return { ...env, isolatedVersion: isolated.version };
}

describe('W2 + W1c: recoverToShadow writes a valid enforcement on BOTH rows it creates', () => {
  const cases: readonly { name: string; seeded: unknown; explicit: unknown; expected: unknown }[] = [
    { name: 'inherited from the earlier Owner approval', seeded: REMIND, explicit: undefined, expected: REMIND },
    { name: 'explicit, over the inherited one', seeded: REMIND, explicit: BLOCK, expected: BLOCK },
    { name: 'default observe when nothing is inheritable (never NULL)', seeded: undefined, explicit: undefined, expected: OBSERVE },
  ];
  it.each(cases)('', async ({ seeded, explicit, expected }) => {
    const env = await isolatedLiveActivation(seeded);
    const decision: ActivationDecisionRecord = { ...ownerDecision('recover_to_shadow', 'recover-1'), ...(explicit === undefined ? {} : { enforcement: explicit as ActivationDecisionRecord['enforcement'] }) };
    await env.safety.recoverToShadow(decision, { expectedControlVersion: env.isolatedVersion, newActivationId: 'activation-recovered', idempotencyKey: 'recover-key' });

    const source = ownerKindRows(env.connection, 'activation-1').find((row) => row.decision === 'recover_to_shadow');
    expect(expectValidEnforcement(source)).toEqual(expected);
    const shadow = ownerKindRows(env.connection, 'activation-recovered');
    expect(shadow.map((row) => row.decision)).toEqual(['continue_observing']);
    expect(expectValidEnforcement(shadow[0])).toEqual(expected);
    env.connection.close();
  });
});

describe('W4: startPolicyChallenger', () => {
  it('writes the trial-start row with the supplied enforcement and refuses to write one without', async () => {
    const env = workspace();
    const input = { activationId: 'activation-chal', idempotencyKey: 'chal-key', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact', targetRef: 'impl://chal', activatedAt: AT } as const;
    await expect(env.safety.startPolicyChallenger({ ...input, enforcement: undefined })).rejects.toThrow(/requires an evaluation enforcement/);
    expect(ownerKindRows(env.connection, 'activation-chal')).toEqual([]);

    await env.safety.startPolicyChallenger({ ...input, enforcement: REMIND });
    const rows = ownerKindRows(env.connection, 'activation-chal');
    expect(rows.map((row) => row.decision)).toEqual(['continue_observing']);
    expect(expectValidEnforcement(rows[0])).toEqual(REMIND);
    env.connection.close();
  });
});

describe('parameterized writers cannot be used to write an Owner decision kind', () => {
  it.each(['promote_live', 'continue_observing', 'recover_to_shadow'] as const)('deactivateWithDecision and safetyIsolate refuse %s and write nothing', async (kind) => {
    const env = workspace();
    const before = env.connection.getDb().prepare('SELECT COUNT(*) AS n FROM activation_decisions').get();
    await expect(env.safety.deactivateWithDecision(ownerDecision(kind, `bad-${kind}`), `bad-key-${kind}`)).rejects.toThrow(/requires authorized rejection or emergency/);
    await expect(env.safety.safetyIsolate({ ...ownerDecision(kind, `bad-iso-${kind}`), principal: { kind: 'system_safety', policyVersion: 'p' }, authentication: { method: 'system' } }, 1)).rejects.toThrow(/requires a system_safety\/system safety_isolate/);
    expect(env.connection.getDb().prepare('SELECT COUNT(*) AS n FROM activation_decisions').get()).toEqual(before);
    env.connection.close();
  });
});

describe('W1b: initial shadow approval through the real dispatcher', () => {
  it('writes the digest-binding row with the artifact suggestedEnforcement, never NULL', async () => {
    const ws = createTestWorkspace();
    try {
      const rule = createRuleArtifact();
      seedArtifactToDb(ws, rule);
      const enqueued = await ws.approvalStore.enqueue({
        artifactId: rule.artifactId, channel: 'code_tool_hook', riskLevel: 'high', summary: 'rule', triggerReason: 'pain-signal-detected',
      }, '2026-06-18T00:00:00.000Z');
      expect((await ws.approvalStore.approve(enqueued.approvalId, 'owner-001')).ok).toBe(true);
      const completion = await new ApprovalCompletionService(
        ws.approvalStore,
        createProductionDispatcher(makeArtifactReadModel([rule]), ws.stateStore, ws.approvalStore),
        ws.stateStore,
      ).completeApproval({
        approvalId: enqueued.approvalId, actor: { kind: 'human', userId: 'owner-001' }, now: '2026-06-18T01:00:00.000Z',
        shadowOwnerDecision: { ownerId: 'owner-001', credentialId: 'cred-001', authenticationMethod: 'cli_owner_credential' },
      });
      expect(completion.ok).toBe(true);

      const [activation] = await ws.stateStore.listCodeToolHookActivations();
      expect(activation).toBeDefined();
      const rows = ownerKindRows(ws.connection, (activation as { activationId: string }).activationId);
      expect(rows.map((row) => row.decision)).toEqual(['continue_observing']);
      expect(expectValidEnforcement(rows[0])).toEqual({ start: 'remind', escalateAfterReminders: null, waiverQuota: 1 });
    } finally {
      ws.cleanup();
    }
  });
});
