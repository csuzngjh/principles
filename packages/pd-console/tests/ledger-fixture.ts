/** Test-only fixture adapter. Fixtures are in-memory historical shapes, never files. */
import * as path from 'node:path';
import { SqliteConnection } from '../../principles-core/src/runtime/store/sqlite-connection.js';
import { parseHybridLedger } from '../../principles-core/src/runtime/principle-tree/ledger-codec.js';
import { writeSqlitePrincipleLedger, appendSqliteRuleCandidateBindingRevision, ensurePrincipleLedgerSchema, readSqlitePrincipleLedgerState } from '../../principles-core/src/runtime/store/sqlite-principle-ledger-store.js';

export function writeLedgerFixture(stateDir: string, raw: unknown, _encoding?: string): void {
  const connection = new SqliteConnection(path.dirname(stateDir));
  try {
    let data: unknown;
    try { data = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { data = null; }
    const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
    const tree = record?._tree ?? record?.tree;
    const usable = record && (!tree || (typeof tree === 'object' && !Array.isArray(tree)));
    ensurePrincipleLedgerSchema(connection);
    const db = connection.getDb();
    if (!usable || (tree && !('principles' in (tree as Record<string, unknown>)))) {
      db.prepare("INSERT OR REPLACE INTO principle_ledger_meta(key,value,updated_at) VALUES('historical_projection','{broken','2026-01-01T00:00:00Z')").run();
      return;
    }
    const store = parseHybridLedger(record);
    for (const principle of Object.values(store.tree.principles)) {
      principle.status ??= 'candidate';
      principle.priority ??= 'P2';
    }
    db.exec('PRAGMA ignore_check_constraints=ON');
    try {
      db.transaction(() => {
        writeSqlitePrincipleLedger(connection, store);
        db.exec('DELETE FROM rule_candidate_bindings');
        for (const [id, binding] of Object.entries(store.tree.ruleCandidateBindings ?? {})) {
          for (const revision of binding.revisions) appendSqliteRuleCandidateBindingRevision(connection,id,revision);
        }
      }).immediate();
    } finally { db.exec('PRAGMA ignore_check_constraints=OFF'); }
  } finally { connection.close(); }
}

export function readLedgerFixture(stateDir: string, _encoding?: string): string {
  const connection = new SqliteConnection({workspaceDir:path.dirname(stateDir), readonly:true, bootstrapIfMissing:false});
  try {
    const result = readSqlitePrincipleLedgerState(connection);
    if (result.availability.status === 'unreadable') return JSON.stringify(connection.getDb().prepare('SELECT * FROM principle_ledger_meta ORDER BY key').all());
    return JSON.stringify({...result.ledger.trainingStore, _tree:result.ledger.tree});
  } finally { connection.close(); }
}
