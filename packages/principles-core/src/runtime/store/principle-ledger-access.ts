/** Internal canonical access/transaction helper shared by the ledger façade and pruning. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SqliteConnection } from './sqlite-connection.js';
import { resolveStateDbPath } from './storage-paths.js';
import { ensurePrincipleLedgerSchema, readSqlitePrincipleLedgerState } from './sqlite-principle-ledger-store.js';

export class LedgerIntegrityError extends Error {
  public readonly filePath: string;
  constructor(message: string, filePath: string) {
    super(message);
    this.name = 'LedgerIntegrityError';
    this.filePath = filePath;
  }
}

/** The existing public stateDir argument is the workspace's canonical .state directory. */
export function workspaceFor(stateDir: string): string {
  if (path.basename(path.resolve(stateDir)) !== '.state') throw new Error('Expected canonical workspace .state directory');
  return path.dirname(path.resolve(stateDir));
}

export function assertMigrated(stateDir: string): void {
  // Existence only: never parse or read the old ledger in normal runtime.
  // A stopped, explicit one-time importer must verify parity and remove it.
  try { fs.lstatSync(path.join(stateDir, 'principle_training_state.json')); }
  catch (error) {
    if (typeof error === 'object' && error !== null && Reflect.get(error, 'code') === 'ENOENT') return;
    throw error;
  }
  throw new LedgerIntegrityError('ledger_cutover_required: Principle ledger cutover required; the installed upgrade must finish the one-time migration before retrying.', resolveStateDbPath(workspaceFor(stateDir)));
}

/** Opens the sole authoritative store for short row transactions. */
export function withLedgerConnection<T>(stateDir: string, operation: (connection: SqliteConnection) => T): T {
  const workspaceDir = workspaceFor(stateDir);
  assertMigrated(stateDir);
  const connection = new SqliteConnection(workspaceDir);
  try {
    ensurePrincipleLedgerSchema(connection);
    return connection.getDb().transaction(() => {
      const state = readSqlitePrincipleLedgerState(connection);
      if (state.availability.status === 'unreadable') throw new LedgerIntegrityError('ledger_unavailable: ' + state.availability.problem, resolveStateDbPath(workspaceDir));
      return operation(connection);
    }).immediate();
  // A short row mutation should not wait for unrelated readers to release their
  // WAL snapshot. SQLite retains committed frames and checkpoints normally.
  } finally { connection.close({ checkpoint: false }); }
}

