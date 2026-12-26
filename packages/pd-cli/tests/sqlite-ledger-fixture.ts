/**
 * Isolated fixture seeding for the formal SQLite ledger. Does not exercise
 * an old JSON runtime writer. Fixture data is intentionally narrow; normalize
 * legacy fixture-only enum aliases to the current persisted enum.
 */
import * as path from 'node:path';
import { SqliteConnection } from '../../principles-core/src/runtime/store/sqlite-connection.js';
import { writeSqlitePrincipleLedger, readSqlitePrincipleLedgerState } from '../../principles-core/src/runtime/store/sqlite-principle-ledger-store.js';
import type { HybridLedgerStore, LedgerPrinciple } from '../../principles-core/src/runtime/types/ledger-store.js';

export function seedLedgerFixture(stateDir: string, fixture: unknown): void {
  const shape = fixture as { _tree?: HybridLedgerStore['tree']; tree?: HybridLedgerStore['tree'] };
  const tree = shape._tree ?? shape.tree ?? { principles: {}, rules: {}, implementations: {}, metrics: {}, lastUpdated: '2026-01-01T00:00:00.000Z' };
  const principles = Object.fromEntries(Object.entries(tree.principles ?? {}).map(([id, p]) => {
    const value = p as Partial<LedgerPrinciple>;
    return [id, { id, version: 1, text: '', status: 'candidate', priority: 'P1', scope: 'general', evaluability: 'manual_only', triggerPattern: '', action: '', derivedFromPainIds: [], ruleIds: [], conflictsWithPrincipleIds: [], valueScore: 0, adherenceRate: 0, painPreventedCount: 0, ...value,
      ...((value.priority as string) === 'medium' ? { priority: 'P1' } : {}),
      ...((value.scope as string) === 'global' ? { scope: 'general' } : {}),
      createdAt: value.createdAt ?? '2026-01-01T00:00:00.000Z', updatedAt: value.updatedAt ?? '2026-01-01T00:00:00.000Z',
    } as LedgerPrinciple];
  }));
  const connection = new SqliteConnection({ workspaceDir: path.dirname(stateDir) });
  try {
    writeSqlitePrincipleLedger(connection, { trainingStore: {}, tree: { ...tree, principles, rules: tree.rules ?? {}, implementations: tree.implementations ?? {}, metrics: tree.metrics ?? {}, lastUpdated: tree.lastUpdated ?? '2026-01-01T00:00:00.000Z' } });
  } finally { connection.close(); }
}
export function corruptLedgerFixture(stateDir: string): void {
  // Corrupt a real persisted ledger row, not the shared runtime database header
  // (which would also destroy unrelated tasks/candidates). Existing SQLite
  // CHECKs remain enforced outside this isolated fault injection.
  seedLedgerFixture(stateDir, { tree: { principles: { '11111111-2222-4333-8444-555555555555': { id: '11111111-2222-4333-8444-555555555555', status: 'candidate' } } } });
  const connection = new SqliteConnection({ workspaceDir: path.dirname(stateDir) });
  try {
    const db = connection.getDb();
    db.pragma('ignore_check_constraints = ON');
    try { db.prepare("UPDATE principles SET extra_json = 'not-json' WHERE id = ?").run('11111111-2222-4333-8444-555555555555'); }
    finally { db.pragma('ignore_check_constraints = OFF'); }
  } finally { connection.close(); }
}
export function readLedgerFixtureSnapshot(stateDir: string): { _tree: HybridLedgerStore['tree'] } {
  const connection = new SqliteConnection({ workspaceDir: path.dirname(stateDir), readonly: true });
  try {
    const state = readSqlitePrincipleLedgerState(connection);
    if (state.availability.status === 'unreadable') throw new Error('Unreadable ledger fixture');
    return { _tree: state.ledger.tree };
  } finally { connection.close(); }
}
