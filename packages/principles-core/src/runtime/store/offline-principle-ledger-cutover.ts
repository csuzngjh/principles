/** One-time maintenance only. Never called from normal runtime reads/writes. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { openCoreSqliteDatabase } from './sqlite-open.js';
import { parseHybridLedger } from '../principle-tree/ledger-codec.js';
import { resolveStateDbPath } from '../storage-paths.js';
import { SqliteConnection } from './sqlite-connection.js';
import { assessSqliteLedgerDestination, importHybridLedgerIntoSqlite, readSqlitePrincipleLedgerState, ledgerEquivalent } from './sqlite-principle-ledger-store.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The old decoder is lenient; every actual source field must survive. */
function preserved(before: unknown, after: unknown): boolean {
  if (Array.isArray(before)) return isDeepStrictEqual(before, after);
  if (isRecord(before)) return isRecord(after) && Object.entries(before).every(([key,value]) => Object.hasOwn(after,key) && preserved(value,after[key]));
  return isDeepStrictEqual(before, after);
}

function parseSource(sourceBytes: Buffer) {
  const content = sourceBytes.toString('utf8');
  // The old authority classified zero-byte/whitespace as genuinely empty.
  // Preserve that explicit case only; malformed nonempty text is rejected.
  const raw: unknown = content.trim() === '' ? {} : JSON.parse(content);
  if (!isRecord(raw) || (Object.hasOwn(raw, '_tree') && Object.hasOwn(raw, 'tree'))) {
    throw new Error('Invalid or ambiguous legacy ledger root. Source preserved.');
  }
  const rawTree = raw._tree ?? raw.tree;
  if (rawTree !== undefined && (!isRecord(rawTree) || !isRecord(rawTree.principles))) {
    throw new Error('Invalid legacy ledger tree. Source preserved.');
  }
  const parsed = parseHybridLedger(raw);
  const rawTraining = raw.trainingStore ?? Object.fromEntries(Object.entries(raw).filter(([key]) => key !== '_tree' && key !== 'tree'));
  if (!isRecord(rawTraining) || !preserved(rawTraining, parsed.trainingStore)
      || (rawTree !== undefined && !preserved(rawTree, parsed.tree))) {
    throw new Error('Legacy ledger contains data that would be altered or dropped by decoding. Source preserved.');
  }
  if (raw.trainingStore !== undefined && Object.keys(raw).some(key => !['trainingStore','tree','_tree'].includes(key))) {
    throw new Error('Legacy ledger contains unsupported root data. Source preserved.');
  }
  return parsed;
}

/** `confirmOffline` is maintenance-caller attestation that all old writers are stopped.
 * It is NOT proof of process quiescence; an automated installer must establish that independently.
 * Source survives every failure up to successful import, reopened verification and exact source check.
 */
export function cutoverOfflinePrincipleLedger(workspace: string, mode: 'dry-run' | 'confirmOffline') {
  const workspaceDir = path.resolve(workspace);
  const jsonPath = path.join(workspaceDir, '.state', 'principle_training_state.json');
  const stateDbPath = resolveStateDbPath(workspaceDir);
  let sourceStat: fs.Stats;
  try { sourceStat = fs.lstatSync(jsonPath); }
  catch (err) {
    if (typeof err === 'object' && err !== null && Reflect.get(err, 'code') === 'ENOENT') return { ok: true as const, status: 'no_json_ledger' as const, workspaceDir, stateDbPath };
    throw err;
  }
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw new Error('Legacy ledger must be a regular file, not a symlink.');
  const sourceBytes = fs.readFileSync(jsonPath);
  const parsed = parseSource(sourceBytes);
  const bindings = parsed.tree.ruleCandidateBindings ?? {};
  const counts = {
    principlesCount: Object.keys(parsed.tree.principles).length,
    metricsCount: Object.keys(parsed.tree.metrics).length,
    bindingsCount: Object.keys(bindings).length,
    bindingRevisionsCount: Object.values(bindings).reduce((acc,b) => acc+b.revisions.length,0),
  };
  if (mode === 'dry-run') {
    // Prove native SQLite constraints and lossless readback BEFORE the installer
    // commits its runtime. Exercise the very same importer, with no filesystem
    // database, source copy, alternative validator, or retained backup.
    const trialDb = openCoreSqliteDatabase(':memory:', { wal: false });
    try {
      trialDb.pragma('foreign_keys = ON');
      trialDb.pragma('temp_store = MEMORY');
      importHybridLedgerIntoSqlite({ getDb: () => trialDb }, parsed);
    } finally { trialDb.close(); }
    if (fs.existsSync(stateDbPath)) {
      // Exact same destination predicate as the transactional importer. No
      // bootstrap/DDL/writes; readonly SQLite may coordinate through WAL/SHM.
      const reader = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
      try {
        assessSqliteLedgerDestination(reader, parsed);
      } finally { reader.close(); }
    }
    return { ok: true as const, status: 'dry_run' as const, workspaceDir, jsonPath, stateDbPath, ...counts };
  }
  if (mode !== 'confirmOffline') throw new Error('Explicit offline confirmation required.');
  const connection = new SqliteConnection(workspaceDir);
  let imported;
  try { imported = importHybridLedgerIntoSqlite(connection, parsed); }
  finally { connection.close(); }
  const reopened = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const verified = readSqlitePrincipleLedgerState(reopened);
    if (verified.availability.status === 'unreadable' || !ledgerEquivalent(parsed, verified.ledger)) {
      throw new Error('Reopened SQLite ledger differs from source. Source preserved.');
    }
  } finally { reopened.close(); }
  const latestStat = fs.lstatSync(jsonPath);
  if (!latestStat.isFile() || latestStat.isSymbolicLink() || latestStat.ino !== sourceStat.ino
      || latestStat.dev !== sourceStat.dev || !fs.readFileSync(jsonPath).equals(sourceBytes)) {
    throw new Error('Legacy ledger changed during import. Source preserved; stop old writers and investigate.');
  }
  fs.unlinkSync(jsonPath);
  return { ok: true as const, status: 'migrated_and_removed' as const, workspaceDir, stateDbPath, imported, ...counts };
}
