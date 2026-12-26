import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { SqliteConnection } from '../../src/runtime/store/sqlite-connection.js';
import { writeSqlitePrincipleLedger } from '../../src/runtime/store/sqlite-principle-ledger-store.js';
import type { HybridLedgerStore, LedgerPrinciple } from '../../src/runtime/types/ledger-store.js';

export function createTestStateDir(prefix: string): string {
  const stateDir = join(mkdtempSync(join(tmpdir(), prefix)), '.state');
  mkdirSync(stateDir);
  return stateDir;
}

export function withTestLedgerDb<T>(stateDir: string, fn: (conn: SqliteConnection) => T): T {
  if (basename(stateDir) !== '.state') throw new Error('Expected a test workspace .state path');
  const conn = new SqliteConnection(dirname(stateDir));
  try { return fn(conn); } finally { conn.close(); }
}

// For fixtures only. Never substitute whole-snapshot replacement for production row updates.
export function seedTestLedger(stateDir: string, store: HybridLedgerStore): void {
  withTestLedgerDb(stateDir, conn => writeSqlitePrincipleLedger(conn, store));
}

export function fixturePrinciple(id: string): LedgerPrinciple {
  return { id, version: 1, text: 'Principle ' + id, triggerPattern: 'work', action: 'verify',
    status: 'candidate', priority: 'P1', scope: 'general', evaluability: 'manual_only',
    valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [], ruleIds: [],
    conflictsWithPrincipleIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
}
