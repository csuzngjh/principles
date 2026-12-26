import { dirname } from 'node:path';
import { SqliteConnection } from '../store/sqlite-connection.js';
import { parseHybridLedger } from '../principle-tree/ledger-codec.js';
import { writeSqlitePrincipleLedger, appendSqliteRuleCandidateBindingRevision } from '../store/sqlite-principle-ledger-store.js';
import type { LedgerPrinciple } from '../types/ledger-store.js';

/** Only for tests: materialize existing synthetic fixture shapes in native SQLite. */
export function seedSqliteLedger(stateDir: string, raw: unknown, _encoding?: string): void {
  const store = parseHybridLedger(typeof raw === 'string' ? JSON.parse(raw) : raw);
  for (const [id, row] of Object.entries(store.tree.principles)) {
    const principle: LedgerPrinciple = Object.assign({
      id, version: 1, text: '', triggerPattern: '', action: '', status: 'candidate',
      priority: 'P1', scope: 'general', evaluability: 'manual_only', valueScore: 0, adherenceRate: 0,
      painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [], conflictsWithPrincipleIds: [],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }, row) as LedgerPrinciple;
    if (!['P0', 'P1', 'P2'].includes(principle.priority)) principle.priority = 'P1';
    if (!['general', 'domain', 'scenario'].includes(principle.scope)) principle.scope = 'general';
    store.tree.principles[id] = principle;
  }
  const connection = new SqliteConnection(dirname(stateDir));
  try {
    writeSqlitePrincipleLedger(connection, store);
    for (const [id, binding] of Object.entries(store.tree.ruleCandidateBindings ?? {})) {
      for (const revision of binding.revisions) appendSqliteRuleCandidateBindingRevision(connection, id, revision);
    }
  } finally { connection.close(); }
}

export function corruptSqliteLedger(stateDir: string, kind: 'binding' | 'metadata' = 'metadata'): void {
  const connection = new SqliteConnection(dirname(stateDir));
  try {
    const db = connection.getDb();
    if (kind === 'binding') db.prepare(`INSERT INTO rule_candidate_bindings(candidate_id,revision,decision_id,request_id,action,principle_id,reason,decided_at,owner_actor_id,owner_source,reviewed_candidate_digest,reviewed_principle_digest)
      VALUES ('corrupt',2,'bad','bad','bind','bad','bad','bad','bad','authenticated_console','bad','bad')`).run();
    else db.prepare("INSERT OR REPLACE INTO principle_ledger_meta(key,value,updated_at) VALUES ('historical_projection','{ invalid','2026-01-01')").run();
  } finally { connection.close(); }
}
