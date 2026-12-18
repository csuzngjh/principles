/**
 * The managed native-delivery grant uses the existing minimal host metadata
 * setting and its configured local Owner. It is not conversation consent,
 * installer ownership, a model claim or a permission to handle an action.
 * This additive table needs no baseline rebuild and is never created by a read.
 */
import { createHash, randomUUID } from 'node:crypto';
import { SqliteConnection } from './sqlite-connection.js';

export const NATIVE_PAIN_METADATA_PURPOSE = 'host_identity_minimal_metadata' as const;

export interface NativePainMetadataOwner {
  readonly ownerId: string;
  readonly credentialId: string;
}

export interface NativePainMetadataAuthority {
  readonly epoch: string;
  readonly enabled: boolean;
  readonly ownerDigest: string;
}

const NAME = 'native_pain_metadata_authority';
const DDL = `CREATE TABLE native_pain_metadata_authority (
  purpose TEXT PRIMARY KEY CHECK (purpose = 'host_identity_minimal_metadata'),
  epoch TEXT NOT NULL CHECK (length(epoch) = 36),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  owner_digest TEXT NOT NULL CHECK (length(owner_digest) = 64)
)`;
const EPOCH = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;

export function nativePainMetadataOwnerDigest(owner: NativePainMetadataOwner): string {
  if (typeof owner.ownerId !== 'string' || owner.ownerId.trim() === ''
    || typeof owner.credentialId !== 'string' || owner.credentialId.trim() === '') {
    throw new Error('native_pain_metadata_owner_required');
  }
  return createHash('sha256').update(JSON.stringify([
    'pd.native-pain-metadata-owner.v1', owner.ownerId, owner.credentialId,
  ])).digest('hex');
}

function shape(connection: SqliteConnection): 'absent' | 'present' {
  const found: unknown = connection.getDb().prepare(
    'SELECT type, sql FROM sqlite_master WHERE name = ?',
  ).get(NAME);
  if (found === undefined) return 'absent';
  const table = typeof found === 'object' && found !== null && Reflect.get(found, 'type') === 'table';
  const sql: unknown = table ? Reflect.get(found, 'sql') : null;
  if (typeof sql !== 'string'
    || sql.replace(/\s+/gu, ' ').trim() !== DDL.replace(/\s+/gu, ' ').trim()) {
    throw new Error('native_pain_metadata_authority_schema_mismatch');
  }
  return 'present';
}

export function readNativePainMetadataAuthority(connection: SqliteConnection): NativePainMetadataAuthority | null {
  if (shape(connection) === 'absent') return null;
  const row: unknown = connection.getDb().prepare(
    'SELECT epoch, enabled, owner_digest FROM native_pain_metadata_authority WHERE purpose = ?',
  ).get(NATIVE_PAIN_METADATA_PURPOSE);
  if (row === undefined) return null;
  if (typeof row !== 'object' || row === null) throw new Error('native_pain_metadata_authority_invalid');
  const epoch: unknown = Reflect.get(row, 'epoch');
  const enabled: unknown = Reflect.get(row, 'enabled');
  const ownerDigest: unknown = Reflect.get(row, 'owner_digest');
  if (typeof epoch !== 'string' || !EPOCH.test(epoch) || (enabled !== 1 && enabled !== 0)
    || typeof ownerDigest !== 'string' || !DIGEST.test(ownerDigest)) {
    throw new Error('native_pain_metadata_authority_invalid');
  }
  return { epoch, enabled: enabled === 1, ownerDigest };
}

/** Same SQLite writer fence as the managed Task insert. No timestamp as authority. */
export function recordNativePainMetadataAuthority(
  connection: SqliteConnection,
  owner: NativePainMetadataOwner,
  enabled: boolean,
): NativePainMetadataAuthority {
  const db = connection.getDb();
  if (!db.inTransaction) throw new Error('native_pain_metadata_authority_requires_transaction');
  const ownerDigest = nativePainMetadataOwnerDigest(owner);
  const current = readNativePainMetadataAuthority(connection);
  if (current !== null && current.ownerDigest === ownerDigest && current.enabled === enabled) return current;
  if (shape(connection) === 'absent') db.prepare(DDL).run();
  const epoch = randomUUID();
  db.prepare(`
    INSERT INTO native_pain_metadata_authority (purpose, epoch, enabled, owner_digest) VALUES (?, ?, ?, ?)
    ON CONFLICT(purpose) DO UPDATE SET epoch = excluded.epoch, enabled = excluded.enabled, owner_digest = excluded.owner_digest
  `).run(NATIVE_PAIN_METADATA_PURPOSE, epoch, Number(enabled), ownerDigest);
  return { epoch, enabled, ownerDigest };
}

/** Read from the same canonical durable workspace, never initialize it. */
export function readActiveNativePainMetadataEpoch(
  workspaceDir: string,
  owner: NativePainMetadataOwner,
): string | null {
  const connection = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const record = readNativePainMetadataAuthority(connection);
    return record?.enabled === true && record.ownerDigest === nativePainMetadataOwnerDigest(owner) ? record.epoch : null;
  } catch {
    return null;
  } finally {
    try { connection.close(); } catch { /* Closing a read cannot make a grant current. */ }
  }
}
