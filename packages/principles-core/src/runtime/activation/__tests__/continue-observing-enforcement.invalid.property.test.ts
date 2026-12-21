/**
 * Task 2.5 — Feature: rule-policy-continue-observing-enforcement, Property 2: 无效执行方式不留痕
 * Validates: Requirement 1.4
 *
 * Real SQLite, real stores. Values are generated broadly (JSON-ish and non-JSON-serializable) and FILTERED
 * with the real validatePolicyEnforcement, so only invalid values reach recordOwnerDecision. For each one the
 * call must reject, every relevant table must be byte-identical, no transaction may stay open, and the
 * activation must remain usable (a following valid continue_observing inherits the original E0).
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { SqliteActivationStateStore } from '../sqlite-activation-state-store.js';
import { insertShadowOwnerBindingRow } from '../owner-activation-decision-row.js';
import { validatePolicyEnforcement } from '../../internalization/rule-policy/rule-policy.js';
import type { ActivationDecisionRecord } from '../activation-control-types.js';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

const E0 = { start: 'remind', escalateAfterReminders: 2, waiverQuota: 3 } as const;
const A1 = 'activation-1';
const NUM_RUNS = 150;

function seed(): { connection: SqliteConnection; store: SqliteActivationSafetyStore } {
  const dir = mkdtempSync(join(tmpdir(), 'pd-continue-observing-invalid-prop-'));
  tempDirs.push(dir);
  const connection = new SqliteConnection(dir);
  const db = connection.getDb();
  const t = '2026-08-21T00:00:00.000Z';
  db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-1', 'diagnosis', 'pending', ?, ?)").run(t, t);
  db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES ('artifact-1', 'rule', 'task-1', '[]', 'passed', '{}', ?, ?)`).run(t, t);
  return { connection, store: new SqliteActivationSafetyStore(connection) };
}

async function approvedShadow(connection: SqliteConnection): Promise<void> {
  await new SqliteActivationStateStore(connection).recordActivation({
    activationId: A1, idempotencyKey: `${A1}-key`, artifactId: 'artifact-1', channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate',
    targetRef: `impl://${A1}`, activatedAt: '2026-08-21T00:01:00.000Z', promotedAt: null, deactivatedAt: null,
  });
  insertShadowOwnerBindingRow(connection.getDb(), { activationId: A1, artifactId: 'artifact-1' }, {
    decisionId: 'dec-init', decisionIdempotencyKey: 'init-key', artifactDigest: 'sha256:artifact', enforcement: E0,
    ownerId: 'owner-1', authenticationMethod: 'local_owner_session', credentialId: 'credential-1',
    reasonCode: 'initial_shadow_approval', note: null, decidedAt: '2026-08-21T00:01:00.000Z',
  });
}

let clock = 0;
function request(decisionId: string, enforcement?: unknown): ActivationDecisionRecord {
  clock += 1;
  return {
    decisionId,
    subject: { kind: 'activation', activationId: A1, artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
    decision: 'continue_observing', principal: { kind: 'configured_owner', ownerId: 'owner-1' },
    authentication: { method: 'console_token', credentialId: 'console-1' },
    reasonCode: 'collect_more_evidence', note: null, evidenceSnapshotId: null,
    decidedAt: `2026-08-22T00:${String(Math.floor(clock / 60) % 60).padStart(2, '0')}:${String(clock % 60).padStart(2, '0')}.000Z`,
    ...(enforcement === undefined ? {} : { enforcement: enforcement as ActivationDecisionRecord['enforcement'] }),
  };
}

function snapshot(connection: SqliteConnection): string {
  const db = connection.getDb();
  return JSON.stringify({
    decisions: db.prepare('SELECT * FROM activation_decisions ORDER BY rowid').all(),
    control: db.prepare('SELECT * FROM activation_control_states ORDER BY activation_id').all(),
    activations: db.prepare('SELECT * FROM activations ORDER BY activation_id').all(),
  });
}

// ─── Generators ───────────────────────────────────────────────────────────────
const STARTS = ['observe', 'remind', 'block', 'explode', '', 'OBSERVE'];
const oddNumber = fc.oneof(
  fc.integer({ min: -3, max: 10 }), fc.double({ noNaN: false }), fc.constantFrom(NaN, Infinity, -Infinity, 1.5, -0),
);
const oddValue: fc.Arbitrary<unknown> = fc.oneof(
  oddNumber, fc.string(), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.array(fc.jsonValue(), { maxLength: 3 }),
  fc.constantFrom(...STARTS),
);
/** Objects shaped like an enforcement but with wrong / extra / missing / mistyped keys. */
const nearMiss: fc.Arbitrary<unknown> = fc
  .record({
    start: oddValue, escalateAfterReminders: oddValue, waiverQuota: oddValue,
  }, { requiredKeys: [] })
  .chain((base) => fc.dictionary(fc.string({ maxLength: 6 }), fc.jsonValue(), { maxKeys: 2 }).map((extra) => ({ ...base, ...extra })));
/** Not JSON-serializable: BigInt member / circular reference / BigInt top level. */
const nonSerializable: fc.Arbitrary<unknown> = fc.oneof(
  fc.bigInt().map((n) => ({ start: 'observe', escalateAfterReminders: null, waiverQuota: n })),
  fc.bigInt().map((n) => n as unknown),
  fc.constantFrom(...STARTS).map((start) => {
    const o: Record<string, unknown> = { start, escalateAfterReminders: null, waiverQuota: 0 };
    o.self = o; // extra key => invalid, and circular
    return o;
  }),
  fc.constant(null).map(() => { const a: unknown[] = []; a.push(a); return a; }),
);
const rawCandidate: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 2, arbitrary: fc.anything() },
  { weight: 2, arbitrary: fc.jsonValue() },
  { weight: 4, arbitrary: nearMiss },
  { weight: 2, arbitrary: nonSerializable },
);
const isInvalid = (v: unknown): boolean => !validatePolicyEnforcement(v).ok;
// `undefined` means "no enforcement supplied" (inherit) — a different path, so excluded explicitly.
const invalidEnforcement = rawCandidate.filter((v) => v !== undefined && isInvalid(v));

describe('Feature: rule-policy-continue-observing-enforcement, Property 2: 无效执行方式不留痕', () => {
  it('generator filter keeps a healthy share of invalid values', () => {
    const sample = fc.sample(rawCandidate, { numRuns: 1000, seed: 42 });
    const kept = sample.filter((v) => v !== undefined && isInvalid(v)).length;
    const share = kept / sample.length;
    console.info(`[property-2] generator invalid share: ${kept}/${sample.length} = ${(share * 100).toFixed(1)}%`);
    expect(share).toBeGreaterThan(0.3);
  });

  it('rejects any invalid enforcement, leaves all tables unchanged, no open transaction, activation stays usable', async () => {
    await fc.assert(
      fc.asyncProperty(invalidEnforcement, async (bad) => {
        expect(isInvalid(bad)).toBe(true);
        const { connection, store } = seed();
        try {
          await approvedShadow(connection);
          const db = connection.getDb();
          const before = snapshot(connection);

          await expect(store.recordOwnerDecision(request('bad-1', bad), 'k-bad')).rejects.toThrow('recordOwnerDecision requires a valid policy enforcement');
          expect(db.inTransaction).toBe(false);
          expect(snapshot(connection)).toBe(before);

          // The activation is still usable: a new key inherits E0 and commits.
          await expect(store.recordOwnerDecision(request('good-1'), 'k-good')).resolves.toEqual({ decisionId: 'good-1' });
          expect(db.inTransaction).toBe(false);
          const written = db.prepare("SELECT enforcement_json AS j FROM activation_decisions WHERE decision_id = 'good-1'").get() as { j: string };
          expect(JSON.parse(written.j)).toStrictEqual(E0);
          expect(db.prepare("SELECT COUNT(*) AS n FROM activation_decisions WHERE decision_id = 'bad-1'").get()).toEqual({ n: 0 });
        } finally {
          connection.close();
        }
      }),
      { numRuns: NUM_RUNS },
    );
  }, 120_000);
});
