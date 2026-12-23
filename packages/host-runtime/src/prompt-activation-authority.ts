import type { SqliteConnection } from '@principles/core/runtime';

export interface PromptActivationAuthority {
  authority?: 'owner' | 'system_policy';
  approvedBy?: string;
  lowRisk?: true;
}

/** Read the existing approval row without changing how activation is granted. */
export function readPromptActivationAuthority(
  sqliteConn: Pick<SqliteConnection, 'getDb'>,
  artifactId: string,
  channel: string,
): PromptActivationAuthority {
  const row: unknown = sqliteConn.getDb().prepare(`
    SELECT decided_by FROM approvals
    WHERE artifact_id = ? AND channel = ? AND status = 'approved'
    ORDER BY decided_at DESC LIMIT 1
  `).get(artifactId, channel);
  if (row !== null && typeof row === 'object' && Object.hasOwn(row, 'decided_by')) {
    const decidedBy = (row as Record<string, unknown>).decided_by;
    return {
      authority: 'owner',
      approvedBy: typeof decidedBy === 'string' && decidedBy.length > 0 ? decidedBy : undefined,
    };
  }
  return { authority: 'system_policy' };
}

/**
 * Batch approval-authority lookup for N prompt activations without N+1 queries.
 * Chunks at 500 ids to stay below SQLITE_MAX_VARIABLE_NUMBER (999) and keeps
 * the latest approved row (`ORDER BY decided_at DESC`) per artifact_id.
 */
export function readPromptActivationAuthorities(
  sqliteConn: Pick<SqliteConnection, 'getDb'>,
  artifactIds: readonly string[],
  channel: string,
): Map<string, PromptActivationAuthority> {
  const result = new Map<string, PromptActivationAuthority>();
  const uniqueIds = [...new Set(artifactIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (uniqueIds.length === 0) return result;
  const db = sqliteConn.getDb();
  const CHUNK_SIZE = 500;
  for (let offset = 0; offset < uniqueIds.length; offset += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const rows: unknown[] = db.prepare(`
      SELECT artifact_id, decided_by, risk_level FROM approvals
      WHERE channel = ? AND status = 'approved' AND artifact_id IN (${placeholders})
      ORDER BY decided_at DESC
    `).all(channel, ...chunk);
    for (const row of rows) {
      if (row === null || typeof row !== 'object' || !Object.hasOwn(row, 'artifact_id')) continue;
      const artifactId = (row as Record<string, unknown>).artifact_id;
      if (typeof artifactId !== 'string' || result.has(artifactId)) continue;
      const decidedBy = Object.hasOwn(row, 'decided_by') ? (row as Record<string, unknown>).decided_by : undefined;
      result.set(artifactId, {
        authority: 'owner',
        ...(Object.getOwnPropertyDescriptor(row, 'risk_level')?.value === 'low' ? {lowRisk: true} : {}),
        approvedBy: typeof decidedBy === 'string' && decidedBy.length > 0 ? decidedBy : undefined,
      });
    }
  }
  for (const id of uniqueIds) {
    if (!result.has(id)) {
      result.set(id, { authority: 'system_policy' });
    }
  }
  return result;
}
