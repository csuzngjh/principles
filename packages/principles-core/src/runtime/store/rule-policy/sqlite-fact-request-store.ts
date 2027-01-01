/**
 * Fact_Request store (SPEC-PD-RULE-PRECONDITION-EVIDENCE Requirement 21;
 * design.md §21). One durable row per normalized `observe` fingerprint. Repeats
 * increment `request_count` and append distinct principle ids; only the Owner
 * changes status, so this write path never does.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { SqliteConnection } from '../sqlite-connection.js';

export type FactRequestStatus = 'open' | 'ticketed' | 'implemented' | 'declined';

export interface FactRequestRecord {
  readonly requestId: string;
  readonly fingerprint: string;
  readonly observe: string;
  readonly why: string;
  readonly possibleSource: string;
  readonly principleIds: readonly string[];
  readonly requestCount: number;
  readonly status: FactRequestStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FactRequestWrite {
  readonly observe: string;
  readonly why: string;
  readonly possibleSource: string;
  readonly principleId: string;
  readonly now?: Date;
}

/** Narrow runner-facing port: core runners depend on this capability, not SQLite. */
export interface FactRequestRecorder {
  recordFactRequest(input: FactRequestWrite): FactRequestRecord | Promise<FactRequestRecord>;
}

export interface FactRequestListOptions {
  readonly status?: FactRequestStatus;
  readonly limit?: number;
}

/** Owner/Console-facing read port. It is read-only on purpose: task 21.3, not the runners, owns status changes. */
export interface FactRequestReader {
  listFactRequests(options?: FactRequestListOptions): readonly FactRequestRecord[];
}

/** Canonical identity of one information need: Unicode/case/whitespace-normalized observe text. */
export function normalizeFactRequestObserve(observe: string): string {
  return observe.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function factRequestFingerprint(observe: string): string {
  return createHash('sha256').update(normalizeFactRequestObserve(observe), 'utf8').digest('hex');
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${field} must be a non-empty string`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePrincipleIds(raw: unknown, where: string): readonly string[] {
  if (typeof raw !== 'string') throw new Error(`corrupt fact_requests row at ${where}: principle_ids_json is not a string`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`corrupt fact_requests row at ${where}: principle_ids_json is not valid JSON`);
  }
  if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== 'string' || value.trim().length === 0)) {
    throw new Error(`corrupt fact_requests row at ${where}: principle_ids_json is not a non-empty string array`);
  }
  return [...new Set(parsed as string[])];
}

function status(value: unknown, where: string): FactRequestStatus {
  if (value === 'open' || value === 'ticketed' || value === 'implemented' || value === 'declined') return value;
  throw new Error(`corrupt fact_requests row at ${where}: invalid status`);
}

function parseRow(row: unknown): FactRequestRecord {
  const where = 'read';
  if (!isRecord(row)) throw new Error(`corrupt fact_requests row at ${where}: not an object`);
  const requestId = nonEmpty(row.request_id, 'request_id');
  return {
    requestId,
    fingerprint: nonEmpty(row.fingerprint, 'fingerprint'),
    observe: nonEmpty(row.observe, 'observe'),
    why: nonEmpty(row.why, 'why'),
    possibleSource: nonEmpty(row.possible_source, 'possible_source'),
    principleIds: parsePrincipleIds(row.principle_ids_json, requestId),
    requestCount: typeof row.request_count === 'number' && Number.isSafeInteger(row.request_count) && row.request_count >= 1
      ? row.request_count
      : (() => { throw new Error(`corrupt fact_requests row at ${requestId}: invalid request_count`); })(),
    status: status(row.status, requestId),
    createdAt: nonEmpty(row.created_at, 'created_at'),
    updatedAt: nonEmpty(row.updated_at, 'updated_at'),
  };
}

export class SqliteFactRequestStore implements FactRequestRecorder, FactRequestReader {
  constructor(private readonly connection: SqliteConnection) {}

  listFactRequests(options: FactRequestListOptions = {}): readonly FactRequestRecord[] {
    const limit = options.limit ?? 200;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('limit must be an integer between 1 and 1000');
    const rows: unknown[] = options.status === undefined
      ? this.connection.getDb().prepare('SELECT * FROM fact_requests ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(limit)
      : this.connection.getDb().prepare('SELECT * FROM fact_requests WHERE status = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?').all(options.status, limit);
    return rows.map(parseRow);
  }

  /** Append-only information need, merged atomically by normalized observe fingerprint. */
  recordFactRequest(input: FactRequestWrite, options: { readonly countDuplicate?: boolean } = {}): FactRequestRecord {
    const observe = nonEmpty(input.observe, 'observe');
    const why = nonEmpty(input.why, 'why');
    const possibleSource = nonEmpty(input.possibleSource, 'possibleSource');
    const principleId = nonEmpty(input.principleId, 'principleId');
    const now = input.now ?? new Date();
    if (Number.isNaN(now.getTime())) throw new Error('now must be a valid Date');
    const fingerprint = factRequestFingerprint(observe);
    const db = this.connection.getDb();
    const write = db.transaction((): FactRequestRecord => {
      const existingRow: unknown = db.prepare('SELECT * FROM fact_requests WHERE fingerprint = ?').get(fingerprint);
      if (existingRow !== undefined) {
        const existing = parseRow(existingRow);
        if (options.countDuplicate === false) return existing;
        const principleIds = existing.principleIds.includes(principleId)
          ? existing.principleIds
          : [...existing.principleIds, principleId];
        db.prepare(`UPDATE fact_requests
          SET principle_ids_json = ?, request_count = request_count + 1, updated_at = ?
          WHERE request_id = ?`).run(JSON.stringify(principleIds), now.toISOString(), existing.requestId);
        return parseRow(db.prepare('SELECT * FROM fact_requests WHERE request_id = ?').get(existing.requestId));
      }
      const requestId = `fr_${randomUUID()}`;
      db.prepare(`INSERT INTO fact_requests
        (request_id, fingerprint, observe, why, possible_source, principle_ids_json, request_count, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, 'open', ?, ?)`).run(
        requestId,
        fingerprint,
        observe,
        why,
        possibleSource,
        JSON.stringify([principleId]),
        now.toISOString(),
        now.toISOString(),
      );
      return parseRow(db.prepare('SELECT * FROM fact_requests WHERE request_id = ?').get(requestId));
    });
    return write();
  }
}
