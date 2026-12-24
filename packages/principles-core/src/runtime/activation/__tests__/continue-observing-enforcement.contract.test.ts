/**
 * Contract tests for spec rule-policy-continue-observing-enforcement (task 2.3), store level.
 * Complements continue-observing-enforcement.store.test.ts (task 1.2) with: latest-wins and
 * NULL-skipping inheritance, many invalid enforcement shapes, replay that never overwrites,
 * idempotency_conflict, transactional atomicity and the "exactly one active shadow" guard.
 * Real SQLite, real stores; historical rows are inserted raw because decisions are immutable.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { PolicyEnforcementRefusedError } from '../policy-enforcement-binding.js';
import { SqliteActivationStateStore } from '../sqlite-activation-state-store.js';
import { insertShadowOwnerBindingRow } from '../owner-activation-decision-row.js';
import type { ActivationDecisionRecord } from '../activation-control-types.js';
import type { ActivationStatusRecord } from '../activation-types.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

const OBSERVE = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } as const;
const REMIND = { start: 'remind', escalateAfterReminders: 2, waiverQuota: 3 } as const;
const BLOCK = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } as const;
const SYSTEM_OTHER = { start: 'block', escalateAfterReminders: null, waiverQuota: 2 } as const;
const A1 = 'activation-1';

function seed(): { connection: SqliteConnection; store: SqliteActivationSafetyStore } {
  const dir = mkdtempSync(join(tmpdir(), 'pd-continue-observing-contract-'));
  tempDirs.push(dir);
  const connection = new SqliteConnection(dir);
  const db = connection.getDb();
  db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-1', 'diagnosis', 'pending', ?, ?)")
    .run('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
  db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES ('artifact-1', 'rule', 'task-1', '[]', 'passed', '{}', ?, ?)`).run('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
  return { connection, store: new SqliteActivationSafetyStore(connection) };
}

function activation(activationId: string, action: ActivationStatusRecord['action']): ActivationStatusRecord {
  return {
    activationId, idempotencyKey: `${activationId}-key`, artifactId: 'artifact-1', channel: 'code_tool_hook', action,
    targetRef: `impl://${activationId}`, activatedAt: '2026-08-21T00:01:00.000Z', promotedAt: null, deactivatedAt: null,
  };
}

async function shadow(connection: SqliteConnection, activationId = A1, approval: typeof OBSERVE | null = OBSERVE): Promise<void> {
  await new SqliteActivationStateStore(connection).recordActivation(activation(activationId, 'code_tool_hook_shadow_activate'));
  if (approval === null) return;
  insertShadowOwnerBindingRow(connection.getDb(), { activationId, artifactId: 'artifact-1' }, {
    decisionId: `dec-init-${activationId}`, decisionIdempotencyKey: `init-key-${activationId}`, artifactDigest: 'sha256:artifact',
    enforcement: approval, ownerId: 'owner-1', authenticationMethod: 'local_owner_session', credentialId: 'credential-1',
    reasonCode: 'initial_shadow_approval', note: null, decidedAt: '2026-08-21T00:01:00.000Z',
  });
}

interface RawRow {
  id: string;
  key?: string | null;
  activationId?: string;
  decision?: 'continue_observing' | 'promote_live' | 'recover_to_shadow';
  principal?: 'configured_owner' | 'system_safety';
  enforcement: unknown;
  decidedAt: string;
}
/** Inserts a historical row exactly as an older writer could have left it. */
function insertRaw(connection: SqliteConnection, row: RawRow): void {
  const owner = (row.principal ?? 'configured_owner') === 'configured_owner';
  connection.getDb().prepare(`INSERT INTO activation_decisions (
      decision_id, idempotency_key, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, policy_version, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, ?, 'activation', ?, 'artifact-1', 'sha256:artifact', ?, ?, ?, ?, ?, ?, ?, 'historical', ?)`)
    .run(row.id, row.key ?? null, row.activationId ?? A1, row.enforcement === null ? null : JSON.stringify(row.enforcement),
      row.decision ?? 'continue_observing', owner ? 'configured_owner' : 'system_safety',
      owner ? 'owner-1' : null, owner ? null : 'safety-v1', owner ? 'console_token' : 'system', owner ? 'cred-1' : null, row.decidedAt);
}

let clock = 0;
function request(decisionId: string, enforcement?: unknown, activationId = A1): ActivationDecisionRecord {
  clock += 1;
  return {
    decisionId,
    subject: { kind: 'activation', activationId, artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
    decision: 'continue_observing', principal: { kind: 'configured_owner', ownerId: 'owner-1' },
    authentication: { method: 'console_token', credentialId: 'console-1' },
    reasonCode: 'collect_more_evidence', note: null, evidenceSnapshotId: null,
    // Strictly increasing, later than every seeded row.
    decidedAt: `2026-08-22T00:00:${String(clock).padStart(2, '0')}.000Z`,
    ...(enforcement === undefined ? {} : { enforcement: enforcement as ActivationDecisionRecord['enforcement'] }),
  };
}

function writtenEnforcement(connection: SqliteConnection, decisionId: string): unknown {
  const row = connection.getDb().prepare('SELECT enforcement_json FROM activation_decisions WHERE decision_id = ?').get(decisionId) as { enforcement_json: string | null } | undefined;
  if (row === undefined) throw new Error(`no row ${decisionId}`);
  return row.enforcement_json === null ? null : JSON.parse(row.enforcement_json);
}
function rowCount(connection: SqliteConnection): number {
  return (connection.getDb().prepare('SELECT COUNT(*) AS n FROM activation_decisions').get() as { n: number }).n;
}
/** Everything a continue_observing call may or may not touch. */
function snapshot(connection: SqliteConnection): string {
  const db = connection.getDb();
  return JSON.stringify({
    decisions: db.prepare('SELECT * FROM activation_decisions ORDER BY rowid').all(),
    control: db.prepare('SELECT * FROM activation_control_states ORDER BY activation_id').all(),
    activations: db.prepare('SELECT * FROM activations ORDER BY activation_id').all(),
  });
}

describe('continue_observing enforcement contract (task 2.3)', () => {
  // SPEC-PD-RULE-POLICY-IMPACT-001 R1 changed 1.2 on purpose: a continuation keeps the approved
  // level. Before, an explicit value replaced it, and the new row then became the level every
  // later reader (gate, evaluability, promotion) treated as the Owner's choice.
  // 1.2 explicit valid enforcement is validated and written exactly while nothing is approved.
  it('writes an explicit valid enforcement exactly when no level is approved yet', async () => {
    const { connection, store } = seed();
    await shadow(connection, A1, null);
    await store.recordOwnerDecision(request('explicit-1', REMIND), 'k-explicit-1');
    expect(writtenEnforcement(connection, 'explicit-1')).toStrictEqual(REMIND);
    expect(connection.getDb().prepare("SELECT enforcement_json AS j FROM activation_decisions WHERE decision_id = 'explicit-1'").get())
      .toEqual({ j: JSON.stringify(REMIND) });
    connection.close();
  });

  it('refuses an explicit enforcement that differs from the approved one and writes nothing', async () => {
    const { connection, store } = seed();
    await shadow(connection); // OBSERVE approved
    const before = snapshot(connection);
    const refusal = await store.recordOwnerDecision(request('explicit-1', REMIND), 'k-explicit-1').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(PolicyEnforcementRefusedError);
    expect((refusal as PolicyEnforcementRefusedError).code).toBe('policy_enforcement_change_requires_reapproval');
    expect((refusal as PolicyEnforcementRefusedError).detail).toEqual({
      reason: 'approved_level_change', allowedStarts: ['observe'], message: expect.any(String),
    });
    expect(snapshot(connection)).toBe(before);
    expect(connection.getDb().inTransaction).toBe(false);
    connection.close();
  });

  it('writes the approved level exactly when the request repeats it', async () => {
    const { connection, store } = seed();
    await shadow(connection); // OBSERVE approved
    await store.recordOwnerDecision(request('repeat-1', OBSERVE), 'k-repeat-1');
    expect(writtenEnforcement(connection, 'repeat-1')).toStrictEqual(OBSERVE);
    connection.close();
  });

  // 1.1 + 1.3 inheritance follows the LATEST non-null Owner decision, over consecutive calls.
  it('inherits the latest Owner enforcement, call after call, never the oldest', async () => {
    const { connection, store } = seed();
    await shadow(connection); // initial: OBSERVE at 00:01
    // A later Owner decision (e.g. a recovery) bound a different level; rows are immutable, so it is inserted raw.
    insertRaw(connection, { id: 'later-owner', decision: 'recover_to_shadow', enforcement: REMIND, decidedAt: '2026-08-21T02:00:00.000Z' });
    await store.recordOwnerDecision(request('inherit-1'), 'k-inherit-1');
    expect(writtenEnforcement(connection, 'inherit-1')).toStrictEqual(REMIND);
    await store.recordOwnerDecision(request('inherit-2'), 'k-inherit-2');
    expect(writtenEnforcement(connection, 'inherit-2')).toStrictEqual(REMIND);
    await store.recordOwnerDecision(request('repeat-explicit', REMIND), 'k-repeat-explicit');
    expect(writtenEnforcement(connection, 'repeat-explicit')).toStrictEqual(REMIND);
    await expect(store.recordOwnerDecision(request('other-explicit', BLOCK), 'k-other-explicit'))
      .rejects.toThrow(/^policy_enforcement_change_requires_reapproval/);
    await store.recordOwnerDecision(request('inherit-3'), 'k-inherit-3');
    expect(writtenEnforcement(connection, 'inherit-3')).toStrictEqual(REMIND);
    connection.close();
  });

  it('skips a NULL historical row and inherits the earlier non-null Owner enforcement', async () => {
    const { connection, store } = seed();
    await shadow(connection); // 00:01 OBSERVE
    insertRaw(connection, { id: 'hist-null', enforcement: null, decidedAt: '2026-08-21T00:30:00.000Z' });
    insertRaw(connection, { id: 'hist-null-2', decision: 'recover_to_shadow', enforcement: null, decidedAt: '2026-08-21T00:40:00.000Z' });
    await store.recordOwnerDecision(request('inherit-over-null'), 'k-inherit-over-null');
    expect(writtenEnforcement(connection, 'inherit-over-null')).toStrictEqual(OBSERVE);
    connection.close();
  });

  it('orders inheritance by decided_at, not insertion order, and ignores non-Owner rows', async () => {
    const { connection, store } = seed();
    await shadow(connection, A1, null);
    // Inserted first but decided LATER; the second insert is decided earlier.
    insertRaw(connection, { id: 'late', enforcement: REMIND, decidedAt: '2026-08-21T03:00:00.000Z' });
    insertRaw(connection, { id: 'early', enforcement: OBSERVE, decidedAt: '2026-08-21T02:00:00.000Z' });
    // A newer non-null row from system_safety is not an Owner decision.
    insertRaw(connection, { id: 'sys', principal: 'system_safety', enforcement: SYSTEM_OTHER, decidedAt: '2026-08-21T04:00:00.000Z' });
    await store.recordOwnerDecision(request('inherit-ordered'), 'k-inherit-ordered');
    expect(writtenEnforcement(connection, 'inherit-ordered')).toStrictEqual(REMIND);
    connection.close();
  });

  // 1.4 invalid enforcement is rejected; nothing is written anywhere.
  const validBase = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 };
  const INVALID: [string, unknown][] = [
    ['unknown start value', { ...validBase, start: 'explode' }],
    ['extra key (strict schema)', { ...validBase, extra: true }],
    ['missing field', { start: 'observe', waiverQuota: 0 }],
    ['string instead of object', 'observe'],
    ['array', [validBase]],
    ['explicit null', null],
    ['negative waiverQuota', { ...validBase, waiverQuota: -1 }],
    ['waiverQuota above RULE_POLICY_LIMITS.waiverQuotaMax', { ...validBase, waiverQuota: 4 }],
    ['fractional waiverQuota', { ...validBase, waiverQuota: 1.5 }],
    ['escalateAfterReminders above max', { start: 'remind', escalateAfterReminders: 6, waiverQuota: 0 }],
    ['escalateAfterReminders below min', { start: 'remind', escalateAfterReminders: 0, waiverQuota: 0 }],
    ['escalateAfterReminders with a non-remind start', { start: 'observe', escalateAfterReminders: 2, waiverQuota: 0 }],
  ];
  it.each(INVALID)('rejects invalid enforcement (%s) and leaves every table unchanged', async (_name, bad) => {
    const { connection, store } = seed();
    await shadow(connection);
    const before = snapshot(connection);
    await expect(store.recordOwnerDecision(request('bad-1', bad), 'k-bad-1')).rejects.toThrow('recordOwnerDecision requires a valid policy enforcement');
    expect(snapshot(connection)).toBe(before);
    // The failed call must not poison the connection: the same key now succeeds with a valid value.
    await expect(store.recordOwnerDecision(request('good-after-bad'), 'k-bad-1')).resolves.toEqual({ decisionId: 'good-after-bad' });
    connection.close();
  });

  // 1.5 nothing inheritable.
  it('is unavailable when the only non-null rows are not Owner enforcement decisions', async () => {
    const { connection, store } = seed();
    await shadow(connection, A1, null);
    insertRaw(connection, { id: 'sys-only', principal: 'system_safety', enforcement: SYSTEM_OTHER, decidedAt: '2026-08-21T00:50:00.000Z' });
    insertRaw(connection, { id: 'null-owner', enforcement: null, decidedAt: '2026-08-21T00:51:00.000Z' });
    const before = snapshot(connection);
    await expect(store.recordOwnerDecision(request('unavail'), 'k-unavail')).rejects.toThrow(/^enforcement_unavailable/);
    expect(snapshot(connection)).toBe(before);
    connection.close();
  });

  // 1.7 idempotent replay.
  it('replays the same key to the original decision without overwriting its enforcement', async () => {
    const { connection, store } = seed();
    await shadow(connection); // OBSERVE
    const first = await store.recordOwnerDecision(request('orig'), 'k-replay');
    const after = snapshot(connection);
    const replay = await store.recordOwnerDecision(request('replay-other-id', BLOCK), 'k-replay');
    expect(replay).toEqual(first);
    expect(replay).toEqual({ decisionId: 'orig' });
    expect(snapshot(connection)).toBe(after);
    expect(writtenEnforcement(connection, 'orig')).toStrictEqual(OBSERVE);
    expect(connection.getDb().prepare("SELECT COUNT(*) AS n FROM activation_decisions WHERE decision_id = 'replay-other-id'").get()).toEqual({ n: 0 });
    connection.close();
  });

  it('rejects idempotency_conflict when the key belongs to a different activation', async () => {
    const { connection, store } = seed();
    await shadow(connection);
    await shadow(connection, 'activation-2');
    await store.recordOwnerDecision(request('a1-decision'), 'k-shared');
    const before = snapshot(connection);
    await expect(store.recordOwnerDecision(request('a2-decision', undefined, 'activation-2'), 'k-shared')).rejects.toThrow(/^idempotency_conflict/);
    expect(snapshot(connection)).toBe(before);
    connection.close();
  });

  it('rejects idempotency_conflict when the key belongs to a different kind of decision', async () => {
    const { connection, store } = seed();
    await shadow(connection);
    insertRaw(connection, { id: 'promote-row', key: 'k-promote', decision: 'promote_live', enforcement: OBSERVE, decidedAt: '2026-08-21T00:20:00.000Z' });
    const before = snapshot(connection);
    await expect(store.recordOwnerDecision(request('same-key-other-kind'), 'k-promote')).rejects.toThrow(/^idempotency_conflict/);
    expect(snapshot(connection)).toBe(before);
    connection.close();
  });

  // Atomicity and the shadow guard.
  it('leaves no open transaction and no partial state after a rejection', async () => {
    const { connection, store } = seed();
    await shadow(connection, A1, null);
    const before = snapshot(connection);
    const count = rowCount(connection);
    await expect(store.recordOwnerDecision(request('atomic-1'), 'k-atomic-1')).rejects.toThrow(/^enforcement_unavailable/);
    expect(connection.getDb().inTransaction).toBe(false);
    expect(rowCount(connection)).toBe(count);
    expect(snapshot(connection)).toBe(before);
    connection.close();
  });

  it.each([
    ['code_tool_hook_challenger_activate' as const],
    ['code_tool_hook_live_activate' as const],
  ])('still rejects a %s activation: continue-observing needs exactly one active shadow activation', async (action) => {
    const { connection, store } = seed();
    await new SqliteActivationStateStore(connection).recordActivation(activation(A1, action));
    // Even with an inheritable Owner enforcement on record.
    insertRaw(connection, { id: 'owner-row', decision: 'promote_live', enforcement: OBSERVE, decidedAt: '2026-08-21T00:10:00.000Z' });
    const before = snapshot(connection);
    await expect(store.recordOwnerDecision(request('not-shadow'), 'k-not-shadow')).rejects.toThrow(/exactly one active shadow activation/);
    expect(snapshot(connection)).toBe(before);
    expect(connection.getDb().inTransaction).toBe(false);
    connection.close();
  });
});
