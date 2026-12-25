#!/usr/bin/env node
/**
 * One-time offline importer for migrating `.state/principle_training_state.json`
 * into `.pd/state.db` additive `004` tables (`principles`, `rule_candidate_bindings`,
 * `principle_ledger_meta`) — PLAN-PD-ARCH-SLIMDOWN-001 P4-3b (Clean-Slate §2A).
 *
 * Usage:
 *   node scripts/migrate-principle-ledger-to-sqlite.mjs --workspace <dir> (--dry-run | --confirm) [--json]
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  let workspaceDir;
  let dryRun = false;
  let confirm = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--workspace') {
      workspaceDir = argv[i + 1];
      i += 1;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--confirm') {
      confirm = true;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!workspaceDir) {
    throw new Error('Missing required flag: --workspace <dir>');
  }
  if (dryRun === confirm) {
    throw new Error('Specify exactly one of --dry-run or --confirm.');
  }
  return { workspaceDir: path.resolve(workspaceDir), dryRun, confirm, json };
}

function output(result, jsonMode) {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`[migrate-principle-ledger] ${result.status}: ${JSON.stringify(result)}\n`);
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    process.exitCode = 1;
    return;
  }

  const coreDist = path.resolve(import.meta.dirname, '..', 'packages', 'principles-core', 'dist');
  const { readLedgerFileState } = await import(pathToFileURL(path.join(coreDist, 'principle-tree-ledger.js')).href);
  const { SqliteConnection } = await import(pathToFileURL(path.join(coreDist, 'runtime', 'store', 'sqlite-connection.js')).href);
  const {
    ensurePrincipleLedgerSchema,
    importHybridLedgerIntoSqlite,
  } = await import(pathToFileURL(path.join(coreDist, 'runtime', 'store', 'sqlite-principle-ledger-store.js')).href);

  const stateDir = path.join(opts.workspaceDir, '.state');
  const jsonPath = path.join(stateDir, 'principle_training_state.json');
  const stateDbPath = path.join(opts.workspaceDir, '.pd', 'state.db');

  if (!fs.existsSync(jsonPath)) {
    output({ ok: true, status: 'no_json_ledger', workspaceDir: opts.workspaceDir, jsonPath }, opts.json);
    return;
  }

  const state = readLedgerFileState(stateDir);
  if (state.availability.status === 'unreadable') {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      status: 'unreadable_json_ledger',
      error: state.availability.problem,
      nextAction: 'Repair or restore principle_training_state.json before retrying migration.',
    })}\n`);
    process.exitCode = 1;
    return;
  }

  const bindings = state.ledger.tree.ruleCandidateBindings ?? {};
  const counts = {
    principlesCount: Object.keys(state.ledger.tree.principles).length,
    metricsCount: Object.keys(state.ledger.tree.metrics).length,
    bindingsCount: Object.keys(bindings).length,
    bindingRevisionsCount: Object.values(bindings).reduce((acc, b) => acc + b.revisions.length, 0),
  };

  if (opts.dryRun) {
    output({ ok: true, status: 'dry_run', workspaceDir: opts.workspaceDir, jsonPath, stateDbPath, ...counts }, opts.json);
    return;
  }

  if (!fs.existsSync(stateDbPath)) {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      status: 'state_db_missing',
      stateDbPath,
      nextAction: 'Initialize workspace state.db via `pd runtime init` before running migration.',
    })}\n`);
    process.exitCode = 1;
    return;
  }

  const conn = new SqliteConnection({ workspaceDir: opts.workspaceDir });
  let importResult;
  try {
    ensurePrincipleLedgerSchema(conn);
    importResult = importHybridLedgerIntoSqlite(conn, state.ledger);
  } finally {
    conn.close();
  }

  if (importResult.status === 'already_migrated') {
    output({ ok: true, status: 'already_migrated', workspaceDir: opts.workspaceDir, stateDbPath }, opts.json);
    return;
  }

  const defaultBackup = `${jsonPath}.migrated.bak`;
  const backupPath = fs.existsSync(defaultBackup)
    ? `${jsonPath}.migrated.${Date.now()}.bak`
    : defaultBackup;
  fs.renameSync(jsonPath, backupPath);

  output({
    ok: true,
    status: 'imported',
    workspaceDir: opts.workspaceDir,
    stateDbPath,
    backupPath,
    ...importResult,
  }, opts.json);
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`);
  process.exitCode = 1;
});
