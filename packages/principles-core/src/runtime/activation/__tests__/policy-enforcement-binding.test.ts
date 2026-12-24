/**
 * SPEC-PD-RULE-POLICY-IMPACT-001 R1 / T02, store level: every entry that binds an Owner
 * enforcement refuses one that cannot act where the artifact is judged, and writes nothing.
 *
 * D02 before this change: the definition validator refused `turn_end + block`, the Owner
 * paths accepted it, and a live rule then "blocked" after every turn had already ended.
 * Real SQLite, real stores; the artifact is the shared valid envelope turned into a turn_end
 * policy.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { SqliteActivationStateStore } from '../sqlite-activation-state-store.js';
import { PolicyEnforcementRefusedError } from '../policy-enforcement-binding.js';
import type { ActivationDecisionRecord } from '../activation-control-types.js';
import type { PromotionCommitInput } from '../rulecode-owner-decision-service.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { validPolicyArtifact } from '../../internalization/__tests__/policy-artifact-test-fixture.js';
import { insertShadowOwnerBindingRow } from '../owner-activation-decision-row.js';

const LEVEL = (start: 'observe' | 'remind' | 'block' | 'pushback') => ({ start, escalateAfterReminders: null, waiverQuota: 0 } as const);
const T0 = '2026-12-06T00:00:00.000Z';

function content(appliesTo: 'turn_end' | 'write'): string {
  const value = JSON.parse(JSON.stringify(validPolicyArtifact())) as Record<string, unknown>;
  const policy = value.rulePolicy as { appliesTo: string[]; trigger: unknown; suggestedEnforcement: { start: string }; tests: { id: string; facts: Record<string, unknown> }[] };
  if (appliesTo === 'turn_end') {
    policy.appliesTo = ['turn_end'];
    policy.trigger = { fact: 'turn.hasWrites' };
    policy.suggestedEnforcement.start = 'observe';
    for (const test of policy.tests) test.facts = { 'turn.hasWrites': test.id.startsWith('negative') ? false : true };
  }
  const inputContract = value.inputContract as { hostCapabilities: Record<string, unknown> };
  inputContract.hostCapabilities.hasTurnEndPushback = true;
  return JSON.stringify(value);
}

const workspaces: string[] = [];
afterEach(() => {
  for (const dir of workspaces.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function workspace(appliesTo: 'turn_end' | 'write' = 'turn_end') {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-enforcement-binding-'));
  workspaces.push(workspaceDir);
  const connection = new SqliteConnection({ workspaceDir });
  const db = connection.getDb();
  db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-1', 'diagnosis', 'pending', ?, ?)").run(T0, T0);
  db.prepare("INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES ('artifact-1', 'rule', 'task-1', '[]', 'validated', ?, ?, ?)").run(content(appliesTo), T0, T0);
  return { workspaceDir, connection, db };
}

async function seedShadow(connection: SqliteConnection, approved?: ReturnType<typeof LEVEL>): Promise<void> {
  await new SqliteActivationStateStore(connection).recordActivation({
    activationId: 'activation-1', idempotencyKey: 'activation-1-key', artifactId: 'artifact-1', channel: 'code_tool_hook',
    action: 'code_tool_hook_shadow_activate', targetRef: 'impl://rule-1', activatedAt: '2026-12-06T00:30:00.000Z', deactivatedAt: null,
  });
  // recordActivation also opens the control row (eligible, version 1), which is what recovery checks.
  if (approved === undefined) return;
  insertShadowOwnerBindingRow(connection.getDb(), { activationId: 'activation-1', artifactId: 'artifact-1' }, {
    decisionId: 'dec-init', decisionIdempotencyKey: 'init-key', artifactDigest: 'sha256:artifact', enforcement: approved,
    ownerId: 'owner-1', authenticationMethod: 'local_owner_session', credentialId: 'credential-1',
    reasonCode: 'initial_shadow_approval', note: null, decidedAt: '2026-12-06T00:30:00.000Z',
  });
}

function ownerDecision(decisionId: string, decision: ActivationDecisionRecord['decision'], enforcement?: ReturnType<typeof LEVEL>): ActivationDecisionRecord {
  return {
    decisionId,
    subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
    decision, principal: { kind: 'configured_owner', ownerId: 'owner-1' }, authentication: { method: 'console_token', credentialId: 'credential-1' },
    reasonCode: decision === 'recover_to_shadow' ? 'restart_shadow_observation' : 'collect_more_evidence', note: null, evidenceSnapshotId: null,
    decidedAt: '2026-12-06T02:00:00.000Z',
    ...(enforcement === undefined ? {} : { enforcement }),
  };
}

function commitInput(enforcement: ReturnType<typeof LEVEL>): PromotionCommitInput {
  return {
    decision: { ...ownerDecision('decision-1', 'promote_live', enforcement), authentication: { method: 'cli_owner_credential', credentialId: 'credential-1' }, evidenceSnapshotId: 'snapshot-1' },
    evidenceSnapshot: {
      snapshotId: 'snapshot-1', snapshotDigest: 'sha256:snapshot', artifactDigest: 'sha256:artifact', lineageRefs: [], hostRuntimeVersion: 'test', safetyGateResults: [],
      shadowSummary: { observed: 20, matched: 1, wouldBlock: 1, wouldAllow: 19, requireApproval: 0, autoCorrect: 0, errors: 0, neutralControl: 0, firstObservedAt: null, lastObservedAt: null },
      configurationVersion: 'config', redaction: { version: 'redaction', rawParametersStored: false }, createdAt: '2026-12-06T01:00:00.000Z',
    },
    readinessEvaluationId: 'readiness-1', evidenceSnapshotDigest: 'sha256:snapshot', expectedControlVersion: 1, idempotencyKey: 'promote-1',
  };
}

function snapshot(db: ReturnType<SqliteConnection['getDb']>): string {
  return JSON.stringify({
    decisions: db.prepare('SELECT * FROM activation_decisions ORDER BY rowid').all(),
    control: db.prepare('SELECT * FROM activation_control_states ORDER BY activation_id').all(),
    activations: db.prepare('SELECT * FROM activations ORDER BY activation_id').all(),
    evidence: db.prepare('SELECT * FROM activation_evidence_snapshots ORDER BY rowid').all(),
  });
}

async function refusalOf(run: () => Promise<unknown>): Promise<PolicyEnforcementRefusedError> {
  const error: unknown = await run().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(PolicyEnforcementRefusedError);
  return error as PolicyEnforcementRefusedError;
}

describe('promotion commit', () => {
  it.each(['block', 'remind'] as const)('refuses %s for a turn_end policy, offers observe and pushback, writes nothing', async (start) => {
    const env = workspace(); await seedShadow(env.connection);
    const before = snapshot(env.db);
    const refusal = await refusalOf(() => new SqliteActivationSafetyStore(env.connection).commitPromotion(commitInput(LEVEL(start))));
    expect(refusal.code).toBe('policy_enforcement_incompatible');
    expect(refusal.detail).toEqual({ reason: 'incompatible_enforcement', allowedStarts: ['observe', 'pushback'], message: expect.any(String) });
    expect(snapshot(env.db)).toBe(before);
    expect(env.db.inTransaction).toBe(false);
    env.connection.close();
  });

  it('commits pushback for the same policy', async () => {
    const env = workspace(); await seedShadow(env.connection);
    await new SqliteActivationSafetyStore(env.connection).commitPromotion(commitInput(LEVEL('pushback')));
    expect(env.db.prepare("SELECT enforcement_json FROM activation_decisions WHERE decision_id = 'decision-1'").get())
      .toEqual({ enforcement_json: JSON.stringify(LEVEL('pushback')) });
    env.connection.close();
  });

  it('keeps block for a tool-call policy: the evaluation point refuses, not the level', async () => {
    const env = workspace('write'); await seedShadow(env.connection);
    await new SqliteActivationSafetyStore(env.connection).commitPromotion(commitInput(LEVEL('block')));
    expect(env.db.prepare("SELECT enforcement_json FROM activation_decisions WHERE decision_id = 'decision-1'").get())
      .toEqual({ enforcement_json: JSON.stringify(LEVEL('block')) });
    env.connection.close();
  });
});

describe('continue_observing', () => {
  it('refuses an explicit block when nothing is approved yet', async () => {
    const env = workspace(); await seedShadow(env.connection);
    const before = snapshot(env.db);
    const refusal = await refusalOf(() => new SqliteActivationSafetyStore(env.connection).recordOwnerDecision(ownerDecision('c-1', 'continue_observing', LEVEL('block')), 'k-c-1'));
    expect(refusal.detail.allowedStarts).toEqual(['observe', 'pushback']);
    expect(snapshot(env.db)).toBe(before);
    env.connection.close();
  });

  it('refuses to carry an approved block forward instead of writing a row that cannot act', async () => {
    const env = workspace(); await seedShadow(env.connection, LEVEL('block'));
    const before = snapshot(env.db);
    const refusal = await refusalOf(() => new SqliteActivationSafetyStore(env.connection).recordOwnerDecision(ownerDecision('c-2', 'continue_observing'), 'k-c-2'));
    expect(refusal.code).toBe('policy_enforcement_incompatible');
    expect(snapshot(env.db)).toBe(before);
    env.connection.close();
  });

  it('writes pushback when nothing is approved yet', async () => {
    const env = workspace(); await seedShadow(env.connection);
    await new SqliteActivationSafetyStore(env.connection).recordOwnerDecision(ownerDecision('c-3', 'continue_observing', LEVEL('pushback')), 'k-c-3');
    expect(env.db.prepare("SELECT enforcement_json FROM activation_decisions WHERE decision_id = 'c-3'").get())
      .toEqual({ enforcement_json: JSON.stringify(LEVEL('pushback')) });
    env.connection.close();
  });
});

describe('recovery / observation restart', () => {
  const recover = (store: SqliteActivationSafetyStore, decision: ActivationDecisionRecord) =>
    store.recoverToShadow(decision, { expectedControlVersion: 1, newActivationId: 'activation-2', idempotencyKey: 'recover-1' });

  it('refuses to re-bind an inherited block onto a fresh observation, writes nothing', async () => {
    const env = workspace(); await seedShadow(env.connection, LEVEL('block'));
    const before = snapshot(env.db);
    const refusal = await refusalOf(() => recover(new SqliteActivationSafetyStore(env.connection), ownerDecision('r-1', 'recover_to_shadow')));
    expect(refusal.code).toBe('policy_enforcement_incompatible');
    expect(refusal.detail.allowedStarts).toEqual(['observe', 'pushback']);
    expect(snapshot(env.db)).toBe(before);
    env.connection.close();
  });

  it('restarts with an explicit pushback and binds it to the new activation', async () => {
    const env = workspace(); await seedShadow(env.connection, LEVEL('block'));
    await recover(new SqliteActivationSafetyStore(env.connection), ownerDecision('r-2', 'recover_to_shadow', LEVEL('pushback')));
    expect(env.db.prepare("SELECT enforcement_json FROM activation_decisions WHERE activation_id = 'activation-2' AND reason_code = 'recovered_shadow_binding'").get())
      .toEqual({ enforcement_json: JSON.stringify(LEVEL('pushback')) });
    env.connection.close();
  });
});

describe('challenger trial start', () => {
  const start = (store: SqliteActivationSafetyStore, enforcement: ReturnType<typeof LEVEL>) =>
    store.startPolicyChallenger({ activationId: 'challenger-1', idempotencyKey: 'challenger-1-key', artifactId: 'artifact-1', targetRef: 'impl://rule-1', artifactDigest: 'sha256:artifact', enforcement, activatedAt: '2026-12-06T03:00:00.000Z' });

  it('refuses a trial that could never act', async () => {
    const env = workspace();
    const before = snapshot(env.db);
    const refusal = await refusalOf(() => start(new SqliteActivationSafetyStore(env.connection), LEVEL('block')));
    expect(refusal.code).toBe('policy_enforcement_incompatible');
    expect(snapshot(env.db)).toBe(before);
    env.connection.close();
  });

  it('does not stop a trial for the execution-point rule alone', async () => {
    const env = workspace();
    const error: unknown = await start(new SqliteActivationSafetyStore(env.connection), LEVEL('pushback')).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(PolicyEnforcementRefusedError);
    env.connection.close();
  });
});
