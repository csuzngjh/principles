#!/usr/bin/env node
/**
 * Read-only preflight for the planned offline migration of `.state/principle_training_state.json`
 * into `.pd/state.db` additive `004` tables (`principles`, `rule_candidate_bindings`,
 * `principle_ledger_meta`) — PLAN-PD-ARCH-SLIMDOWN-001 P4-3b (Clean-Slate §2A).
 *
 * JSON remains authoritative until P4-3c switches every active reader/writer.
 * --confirm is deliberately refused until that cutover is ready.
 *
 * Usage:
 *   node scripts/migrate-principle-ledger-to-sqlite.mjs --workspace <dir> --dry-run [--json]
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
    throw new Error('Specify --dry-run. --confirm is reserved for the P4-3c cutover.');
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

  if (opts.confirm) {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      status: 'cutover_not_ready',
      nextAction: 'JSON remains authoritative. Use --dry-run; wait for the P4-3c SQLite reader/writer cutover before migrating.',
    })}\n`);
    process.exitCode = 1;
    return;
  }

  const coreDist = path.resolve(import.meta.dirname, '..', 'packages', 'principles-core', 'dist');
  const { readLedgerFileState } = await import(pathToFileURL(path.join(coreDist, 'principle-tree-ledger.js')).href);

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

  output({ ok: true, status: 'dry_run', workspaceDir: opts.workspaceDir, jsonPath, stateDbPath, ...counts }, opts.json);
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`);
  process.exitCode = 1;
});
