/**
 * Append-only observations for trusted completions received after execution
 * acquired authority. This is a leaf in the existing state.db store, not a
 * task, retry queue, diagnostic input or fixture that authorizes a read.
 *
 * 004 does not permit automatic baseline migrations. This additive relation
 * is provisioned on fresh initialization, or on the first qualifying
 * append in an existing 004 store. Do not make it required baseline DDL:
 * older clients still validate the identical baseline objects. No raw
 * receipt, workspace path or transcript is copied.
 */
import { createHash } from 'node:crypto';
import type { SqliteConnection } from './sqlite-connection.js';

export interface LatePainReceiptObservation {
  readonly taskId: string;
  readonly painId: string;
  readonly hostKind: 'codex';
  readonly sessionId: string;
  readonly submissionTurnId: string;
  readonly toolCallId: string;
  readonly targetTurnId: string;
  readonly receiptStatus: 'submitted' | 'submit_unconfirmed';
  // The validated receipt contains only identity metadata. Keep the verdict
  // inline so a changed receipt does not count as an exact duplicate.
  readonly association: readonly [status: 'unverified', cause: string]
    | readonly [status: 'verified', sessionId: string, submissionTurnId: string | null, targetTurnId: string | null];
  readonly observedAt: string;
  // Observation-time metadata, not an execution or revision grant.
  readonly observedLeaseGeneration: number;
}

export type LateReceiptWriteDecision =
  | { readonly status: 'append'; readonly fact: LatePainReceiptObservation }
  | { readonly status: 'rejected'; readonly reasonCode: string };
export type LateReceiptWriteResult =
  | { readonly status: 'recorded'; readonly inserted: boolean }
  | { readonly status: 'rejected'; readonly reasonCode: string };

const TABLE_DDL = `CREATE TABLE pain_late_receipts (
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  record_kind TEXT NOT NULL CHECK (record_kind IN ('observed', 'disputed')),
  call_digest TEXT UNIQUE,
  receipt_status TEXT CHECK (receipt_status IN ('submitted', 'submit_unconfirmed')),
  observation_json TEXT CHECK (json_valid(observation_json)),
  observed_lease_generation INTEGER CHECK (observed_lease_generation >= 0),
  observed_at TEXT NOT NULL,
  PRIMARY KEY (task_id, record_kind),
  CHECK (
    (record_kind = 'observed' AND call_digest IS NOT NULL AND receipt_status IS NOT NULL
      AND observation_json IS NOT NULL AND observed_lease_generation IS NOT NULL)
    OR (record_kind = 'disputed' AND call_digest IS NULL AND receipt_status IS NULL
      AND observation_json IS NULL AND observed_lease_generation IS NULL)
  )
)`;
const IMMUTABLE_DDL = `CREATE TRIGGER pain_late_receipts_no_update BEFORE UPDATE ON pain_late_receipts
BEGIN SELECT RAISE(ABORT, 'late pain receipt observations are immutable'); END`;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
function normalized(ddl: string): string {
  return ddl.replace(/\s+/g, ' ').trim();
}

export function ensureLatePainReceiptSchema(connection: SqliteConnection): void {
  const db = connection.getDb();
  const schema = db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE (type = 'table' AND name = 'pain_late_receipts') OR "
      + "(type = 'trigger' AND name = 'pain_late_receipts_no_update')",
  ).all() as { name: string; sql: unknown }[];
  if (schema.length === 0) {
    db.prepare(TABLE_DDL).run();
    db.prepare(IMMUTABLE_DDL).run();
    return;
  }
  const stored = new Map(schema.map(row => [row.name, row.sql]));
  for (const [name, expected] of [
    ['pain_late_receipts', TABLE_DDL],
    ['pain_late_receipts_no_update', IMMUTABLE_DDL],
  ] as const) {
    const recorded = stored.get(name);
    if (typeof recorded !== 'string' || normalized(recorded) !== normalized(expected)) {
      throw new Error('late_receipt_store_schema_mismatch');
    }
  }
}

/** Call only inside the write transaction that re-read the matching root. */
export function appendLatePainReceiptObservation(
  connection: SqliteConnection,
  fact: LatePainReceiptObservation,
): 'inserted' | 'duplicate' | 'conflict' {
  const db = connection.getDb();
  if (!db.inTransaction) throw new Error('late_receipt_write_requires_transaction');
  ensureLatePainReceiptSchema(connection);
  const callDigest = sha256(JSON.stringify([fact.hostKind, fact.sessionId, fact.submissionTurnId, fact.toolCallId]));
  const payload = JSON.stringify({
    version: 1,
    source: 'receipt_adapter',
    painId: fact.painId,
    hostKind: fact.hostKind,
    sessionId: fact.sessionId,
    submissionTurnId: fact.submissionTurnId,
    toolCallId: fact.toolCallId,
    targetTurnId: fact.targetTurnId,
    association: fact.association,
  });
  const existing = db.prepare(`
    SELECT task_id, record_kind, call_digest, receipt_status, observation_json FROM pain_late_receipts
    WHERE task_id = ? OR call_digest = ?
  `).all(fact.taskId, callDigest) as {
    task_id: string; record_kind: 'observed' | 'disputed'; call_digest: string | null;
    receipt_status: string | null; observation_json: string | null;
  }[];
  if (existing.length > 0) {
    const [row] = existing;
    if (existing.length === 1 && row?.record_kind === 'observed'
      && row.task_id === fact.taskId && row.call_digest === callDigest
      && row.receipt_status === fact.receiptStatus && row.observation_json === payload) return 'duplicate';
    // Two independently scoped observations disagree. Persist only the
    // negative verdict, not the second target, and never rewrite the first.
    // A subsequent exact replay cannot silently clear recorded ambiguity.
    const mark = db.prepare(`
      INSERT INTO pain_late_receipts (task_id, record_kind, observed_at)
      VALUES (?, 'disputed', ?) ON CONFLICT(task_id, record_kind) DO NOTHING
    `);
    for (const candidate of new Set([fact.taskId, ...existing.map(item => item.task_id)])) {
      mark.run(candidate, fact.observedAt);
    }
    return 'conflict';
  }
  db.prepare(`
    INSERT INTO pain_late_receipts (
      task_id, record_kind, call_digest, receipt_status, observation_json, observed_lease_generation, observed_at
    ) VALUES (?, 'observed', ?, ?, ?, ?, ?)
  `).run(fact.taskId, callDigest, fact.receiptStatus, payload, fact.observedLeaseGeneration, fact.observedAt);
  return 'inserted';
}
