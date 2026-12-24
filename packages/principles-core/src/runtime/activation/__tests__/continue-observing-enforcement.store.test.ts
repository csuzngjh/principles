/**
 * RED-first tests for spec rule-policy-continue-observing-enforcement (task 1.2), store level.
 * Owner `continue_observing` through SqliteActivationSafetyStore.recordOwnerDecision must
 * (a) inherit the activation's latest non-null Owner enforcement when the request carries none,
 * (b) honor an explicit valid enforcement, (c) reject when nothing is inheritable,
 * (d) reject an invalid enforcement without writing, (e) replay idempotently.
 * Real SQLite, real stores; the initial approval row is written by the production writer
 * (insertShadowOwnerBindingRow) exactly as the shadow-approval commit does.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { SqliteActivationStateStore } from '../sqlite-activation-state-store.js';
import { insertShadowOwnerBindingRow } from '../owner-activation-decision-row.js';
import type { ActivationDecisionRecord } from '../activation-control-types.js';
import type { ShadowOwnerBinding } from '../activation-types.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

const OBSERVE = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } as const;
const BLOCK = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } as const;
const ACTIVATION = { activationId: 'activation-1', artifactId: 'artifact-1' };

function seedShadow(): { connection: SqliteConnection; store: SqliteActivationSafetyStore } {
  const dir = mkdtempSync(join(tmpdir(), 'pd-continue-observing-'));
  tempDirs.push(dir);
  const connection = new SqliteConnection(dir);
  const db = connection.getDb();
  db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-1', 'diagnosis', 'pending', ?, ?)")
    .run('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
  db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES ('artifact-1', 'rule', 'task-1', '[]', 'passed', '{}', ?, ?)`).run('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
  return { connection, store: new SqliteActivationSafetyStore(connection) };
}

async function activateShadow(connection: SqliteConnection): Promise<void> {
  await new SqliteActivationStateStore(connection).recordActivation({
    activationId: ACTIVATION.activationId, idempotencyKey: 'activation-1-key', artifactId: ACTIVATION.artifactId,
    channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', targetRef: 'impl://rule-1',
    activatedAt: '2026-08-21T00:01:00.000Z', promotedAt: null, deactivatedAt: null,
  });
}

function approveInitially(connection: SqliteConnection, enforcement: ShadowOwnerBinding['enforcement']): void {
  insertShadowOwnerBindingRow(connection.getDb(), ACTIVATION, {
    decisionId: 'dec-shadow-init-activation-1', decisionIdempotencyKey: 'init-key-1', artifactDigest: 'sha256:artifact',
    enforcement, ownerId: 'owner-1', authenticationMethod: 'local_owner_session', credentialId: 'credential-1',
    reasonCode: 'initial_shadow_approval', note: null, decidedAt: '2026-08-21T00:01:00.000Z',
  });
}

function continueObserving(decisionId: string, enforcement?: unknown): ActivationDecisionRecord {
  return {
    decisionId,
    subject: { kind: 'activation', ...ACTIVATION, artifactDigest: 'sha256:artifact' },
    decision: 'continue_observing', principal: { kind: 'configured_owner', ownerId: 'owner-1' },
    authentication: { method: 'console_token', credentialId: 'console-1' },
    reasonCode: 'collect_more_evidence', note: 'Observe another day.', evidenceSnapshotId: null,
    decidedAt: '2026-08-21T05:20:00.000Z',
    ...(enforcement === undefined ? {} : { enforcement: enforcement as ActivationDecisionRecord['enforcement'] }),
  };
}

function rowsFor(connection: SqliteConnection): { decision_id: string; enforcement_json: string | null }[] {
  return connection.getDb().prepare(
    "SELECT decision_id, enforcement_json FROM activation_decisions WHERE activation_id = 'activation-1' ORDER BY decided_at, rowid",
  ).all() as { decision_id: string; enforcement_json: string | null }[];
}

describe('recordOwnerDecision continue_observing enforcement (task 1.2, store level)', () => {
  it('a. inherits the latest non-null Owner enforcement when the request carries none', async () => {
    const { connection, store } = seedShadow();
    await activateShadow(connection);
    approveInitially(connection, OBSERVE);
    await store.recordOwnerDecision(continueObserving('observe-1'), 'observe-key-1');
    const row = rowsFor(connection).find((r) => r.decision_id === 'observe-1');
    expect(row?.enforcement_json, 'new continue_observing row must carry the inherited enforcement').not.toBeNull();
    expect(JSON.parse(String(row?.enforcement_json))).toEqual(OBSERVE);
    connection.close();
  });

  // SPEC-PD-RULE-POLICY-IMPACT-001 R1 changed this contract on purpose: a continuation keeps the
  // approved level. Before, an explicit value on continue_observing silently replaced it, so a
  // "keep watching" click could turn observe into block without a promotion decision.
  it('b. writes an explicit valid enforcement while no level is approved yet', async () => {
    const { connection, store } = seedShadow();
    await activateShadow(connection);
    await store.recordOwnerDecision(continueObserving('observe-2', BLOCK), 'observe-key-2');
    const row = rowsFor(connection).find((r) => r.decision_id === 'observe-2');
    expect(JSON.parse(String(row?.enforcement_json))).toEqual(BLOCK);
    connection.close();
  });

  it('b2. refuses an explicit enforcement that differs from the approved one and writes nothing', async () => {
    const { connection, store } = seedShadow();
    await activateShadow(connection);
    approveInitially(connection, OBSERVE);
    await expect(store.recordOwnerDecision(continueObserving('observe-2b', BLOCK), 'observe-key-2b'))
      .rejects.toThrow(/^policy_enforcement_change_requires_reapproval/);
    expect(rowsFor(connection)).toHaveLength(1);
    expect(connection.getDb().inTransaction).toBe(false);
    connection.close();
  });

  it('b3. accepts the approved value when the request repeats it', async () => {
    const { connection, store } = seedShadow();
    await activateShadow(connection);
    approveInitially(connection, OBSERVE);
    await store.recordOwnerDecision(continueObserving('observe-2c', OBSERVE), 'observe-key-2c');
    const row = rowsFor(connection).find((r) => r.decision_id === 'observe-2c');
    expect(JSON.parse(String(row?.enforcement_json))).toEqual(OBSERVE);
    connection.close();
  });

  it('c. rejects with enforcement_unavailable and writes no row when nothing is inheritable', async () => {
    const { connection, store } = seedShadow();
    await activateShadow(connection);
    // No prior Owner decision at all.
    await expect(store.recordOwnerDecision(continueObserving('observe-3'), 'observe-key-3'))
      .rejects.toThrow(/^enforcement_unavailable/);
    expect(rowsFor(connection)).toHaveLength(0);
    // A prior Owner decision whose enforcement is NULL is not inheritable either.
    approveInitially(connection, undefined);
    await expect(store.recordOwnerDecision(continueObserving('observe-3b'), 'observe-key-3b'))
      .rejects.toThrow(/^enforcement_unavailable/);
    expect(rowsFor(connection)).toHaveLength(1);
    connection.close();
  });

  it('d. rejects an invalid explicit enforcement and leaves the row count unchanged', async () => {
    const { connection, store } = seedShadow();
    await activateShadow(connection);
    approveInitially(connection, OBSERVE);
    const before = rowsFor(connection).length;
    await expect(store.recordOwnerDecision(continueObserving('observe-4', { start: 'explode' }), 'observe-key-4')).rejects.toThrow();
    expect(rowsFor(connection)).toHaveLength(before);
    connection.close();
  });

  it('e. replaying the same idempotency key returns the original decisionId and adds no row', async () => {
    const { connection, store } = seedShadow();
    await activateShadow(connection);
    approveInitially(connection, OBSERVE);
    const first = await store.recordOwnerDecision(continueObserving('observe-5'), 'observe-key-5');
    const afterFirst = rowsFor(connection).length;
    const replay = await store.recordOwnerDecision(continueObserving('observe-5-other-id'), 'observe-key-5');
    expect(replay).toEqual(first);
    expect(rowsFor(connection)).toHaveLength(afterFirst);
    connection.close();
  });
});
