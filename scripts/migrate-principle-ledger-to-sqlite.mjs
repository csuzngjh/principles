#!/usr/bin/env node
/**
 * One-time OFFLINE cutover. Stop all old PD processes before --confirm.
 * Dry-run validates the source only. Confirm imports and verifies the SQLite
 * transaction, reopens the database, then removes only the original ledger.
 * No backup copy, dual-write or legacy runtime fallback is created.
 */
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
    throw new Error('Specify exactly one of --dry-run or --confirm (offline, all old PD processes stopped).');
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
  const { cutoverOfflinePrincipleLedger } = await import(pathToFileURL(path.join(coreDist, 'runtime/store/offline-principle-ledger-cutover.js')).href);
  output(cutoverOfflinePrincipleLedger(opts.workspaceDir, opts.dryRun ? 'dry-run' : 'confirmOffline'), opts.json);
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`);
  process.exitCode = 1;
});
