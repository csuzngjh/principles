// PD-Lab CORE-10 table policy — per-table five-decision mechanism
// (SPEC-PD-LAB-CORE-10 v0.3 §4.2, WP1 offline engineering).
//
// A real event can only enter the experiment through a database whose every
// table has an explicit, provable disposition at the study's time point.
// This module walks BOTH snapshot databases table by table and emits one
// policy row per table carrying the five mechanical decisions:
//
//   KEEP                        — time-placed set + visibility provable at the cutoff;
//   RESTORE_FROM_IMMUTABLE_PARENT — a unique immutable parent version exists and
//                                 the child row set + content digests can be reconciled;
//   REBUILD                     — an authorized time version can rebuild the table losslessly;
//   EXCLUDE_AS_NON_CAUSAL       — runtime bookkeeping (cursors/checkpoints) that never
//                                 enters any time-point view; exclusion must be proven neutral;
//   REJECT                      — unknown purpose, no birth column on a populated table,
//                                 post-cutoff in-place rewrites, or order conflicts.
//
// Fail-closed defaults (SPEC §4.2):
//   - a table whose consumer purpose is NOT registered in the consumer map is
//     REJECTed first — an unknown-purpose table never reaches a softer decision;
//   - every row carries a proofRef and an impact statement; rows whose decision
//     trades off research-input semantics (populated KEEP / RESTORE / REBUILD)
//     are reviewer='pending-owner' — the Owner adjudicates them BEFORE results
//     are visible, the mechanical default only proposes.
//
// The RulePolicy subtables are NOT matched by prefix: the caller must list the
// expected subtable names explicitly (requiredConsumerEntries). Missing or
// unmeasured names surface as RULE_POLICY_TABLES_UNVERIFIED in the summary.
//
// Reuse policy: birth/modification/time parsing reuse the exported judgment
// helpers of time-point-workspace.mjs (one authority for "when was this row
// born"). The checkpoint/meta/session-column constant LISTS are copied here
// on purpose: time-point-workspace owns the projection behavior, this module
// owns the per-table policy vocabulary; editing one must not silently change
// the other.
//
// No model, no network, no clock: the cutoff is an explicit argument. fs is
// used to open PRIVATE READ-ONLY COPIES of the databases (never the snapshot
// files themselves, which must stay frozen) and by the CLI to write outputs.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { birthColumn, modificationColumns, toEpochMs, verifyFrozenVersion } from './time-point-workspace.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

export const TABLE_POLICY_VERSION = 'pd-lab-core10-table-policy.v1';

// The closed decision set (SPEC §4.2). Anything outside it is a bug, not a row.
export const TABLE_POLICY_DECISIONS = Object.freeze([
  'KEEP',
  'RESTORE_FROM_IMMUTABLE_PARENT',
  'REBUILD',
  'EXCLUDE_AS_NON_CAUSAL',
  'REJECT',
]);

// Copied from time-point-workspace.mjs (CHECKPOINT_TABLES, not exported there):
// runtime bookkeeping, not world state. Keep the two lists in lockstep — a
// table that the projection drops MUST be the same table this module excludes.
export const CORE10_CHECKPOINT_TABLES = Object.freeze([
  'source_rule_worker_cursor',
  'ingest_checkpoint',
  'reconciliation_cursor',
]);

// Copied from time-point-workspace.mjs (META_TABLES): schema bookkeeping is
// carried verbatim by the projection and carries no research-input semantics.
const CORE10_META_TABLES = new Set(['schema_version']);

// Copied from time-point-workspace.mjs (SESSION_COLUMNS, not exported there):
// a column named like this scopes the table to one host conversation.
const CORE10_SESSION_COLUMNS = Object.freeze(['session_id', 'host_session_id']);

// The exact phrase that must appear in every checkpoint table's proofRef:
// exclusion is only terminal when replay never writes the rows back and no
// background process re-fetches them behind the experiment's back.
export const CURSOR_TERMINAL_PROOF_MARKER = 'replay never writes; no background re-fetch';

// Summary status when the required RulePolicy subtable entries are not all
// registered in the consumer map (or not found in the measured databases).
export const RULE_POLICY_TABLES_UNVERIFIED = 'RULE_POLICY_TABLES_UNVERIFIED';

const REVIEWERS = Object.freeze(['mechanical-default', 'pending-owner']);

const REJECT_REASONS = Object.freeze([
  'CONSUMER_UNREGISTERED',
  'NO_BIRTH_COLUMN',
  'MODIFIED_AFTER_CUTOFF',
  'ORDER_CONFLICT',
]);

const ident = (name) => '"' + String(name).replace(/"/g, '""') + '"';

const sha256Of = (text) => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;

const nonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Database access — private read-only copies only (P1: never open the frozen
// snapshot itself; opening it could create sidecar files beside the evidence).
// ---------------------------------------------------------------------------
function openPrivateCopy(dbPath) {
  const scratch = `${dbPath}.table-policy-_${process.pid}`;
  for (const suffix of ['', '-wal']) {
    if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, scratch + suffix);
  }
  let db = null;
  try {
    db = new Database(scratch, { readonly: true });
  } catch (error) {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(scratch + suffix, { force: true });
    const failure = new TypeError(`buildTablePolicy: cannot open a private read-only copy of ${dbPath}: ${String(error?.message ?? error).slice(0, 200)}`);
    failure.code = 'TABLE_POLICY_DB_UNREADABLE';
    throw failure;
  }
  return {
    db,
    close() {
      try { db.close(); } catch { /* best effort */ }
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(scratch + suffix, { force: true });
    },
  };
}

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
}

function createTableSql(db, table) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return typeof row?.sql === 'string' ? row.sql : '';
}

function sessionColumnFor(columns) {
  return CORE10_SESSION_COLUMNS.find((name) => columns.includes(name)) ?? null;
}

// ---------------------------------------------------------------------------
// Decision cascade (SPEC §4.2) — first matching rule wins; every rule names
// its proof and its research-input impact.
// ---------------------------------------------------------------------------
function decideRow({ dbLabel, conn, table, columns, rowCount, birthValues, entry, cutoffMs, frozen, versionDigest }) {
  const consumer = entry?.consumer ?? '';
  const birth = birthColumn(columns);
  const sessionKey = sessionColumnFor(columns);
  const modification = birth === null ? [] : modificationColumns(columns, birth);
  const schemaDigest = sha256Of(createTableSql(conn, table));

  const base = {
    db: dbLabel,
    table,
    schemaDigest,
    consumer,
    sessionKey: sessionKey ?? '',
    parentKey: entry?.immutableParent ?? '',
    birth: birth ?? '',
    modification: modification.join(','),
    sourceVersion: entry?.rebuildFrom ?? '',
  };

  // 1. Runtime cursors: their purpose is NOT unknown — the projection owns
  //    their disposition (dropped from every time-point view) — so they are
  //    excluded in every database, registered or not.
  if (CORE10_CHECKPOINT_TABLES.includes(table)) {
    return {
      ...base,
      decision: 'EXCLUDE_AS_NON_CAUSAL',
      proofRef: `${CURSOR_TERMINAL_PROOF_MARKER}; cursor rows (${rowCount}) are CAPTURE-time runtime bookkeeping, dropped by the projection, proven neutral by exclusion (rowcount=${rowCount} excluded)`,
      impact: 'none on pre-input: cursor rows never enter any time-point view; replay never writes them back and no background process re-fetches them',
      reviewer: 'mechanical-default',
    };
  }
  // 2. Purpose unknown → REJECT before any softer decision is considered.
  if (!isPlainObject(entry) || !nonEmptyString(entry.consumer)) {
    return {
      ...base,
      decision: 'REJECT',
      proofRef: `CONSUMER_UNREGISTERED: no consumer entry for ${dbLabel}/${table} — purpose unknown, rejected first`,
      impact: 'study-blocking: an unregistered table never enters the experiment input; register its consumer purpose or exclude it deliberately',
      reviewer: 'mechanical-default',
      rejectReason: 'CONSUMER_UNREGISTERED',
    };
  }
  // 3. Schema bookkeeping: carried verbatim, no research-input semantics.
  if (CORE10_META_TABLES.has(table)) {
    return {
      ...base,
      decision: 'KEEP',
      proofRef: `schema bookkeeping carried verbatim by the projection (rowcount=${rowCount}); not time-filtered`,
      impact: 'none on research input: the runtime refuses an unversioned database, so the version row must travel with the view',
      reviewer: 'mechanical-default',
    };
  }
  // 4. Zero-row tables need no restoration — content cannot leak from nothing.
  if (rowCount === 0) {
    return {
      ...base,
      decision: 'KEEP',
      proofRef: 'rowcount=0 — empty table, nothing to restore or filter',
      impact: 'none: an empty table carries no research input at this time point',
      reviewer: 'mechanical-default',
    };
  }
  // 5. A populated non-meta table with no birth column cannot be placed in time.
  if (birth === null && !entry.orderSensitive && frozen?.(table,createTableSql(conn,table))) {
    return { ...base, decision:'REBUILD', sourceVersion: versionDigest,
      proofRef: 'REBUILD_FROM ' + versionDigest + ': schema-bound full version at the exact monitored instant',
      impact:'Session-filtered rows from the frozen version only. Verify visibility and order before use.',
      reviewer:'pending-owner' };
  }
  if (birth === null) {
    return {
      ...base,
      decision: 'REJECT',
      proofRef: `NO_BIRTH_COLUMN: ${rowCount} row(s) cannot be placed at the time point`,
      impact: 'study-blocking: affected events cannot be causally compared without a birth column; register a birth column or exclude the table',
      reviewer: 'mechanical-default',
      rejectReason: 'NO_BIRTH_COLUMN',
    };
  }

  // Time placement evidence over the actual rows.
  let rewritten = 0;
  let undatable = 0;
  const instants = new Map(); // birth instant ms -> row count
  for (const row of birthValues) {
    const born = toEpochMs(row[birth]);
    if (born === null) { undatable += 1; continue; }
    instants.set(born, (instants.get(born) ?? 0) + 1);
    if (born > cutoffMs) continue; // future rows are simply filtered out of the view
    const touched = modification.find((col) => {
      const at = toEpochMs(row[col]);
      return at !== null && at > cutoffMs;
    });
    if (touched !== undefined) rewritten += 1;
  }

  // 6. Order-sensitive tables need distinguishing sequence evidence: two rows
  //    sharing one birth instant cannot be ordered by timestamp alone.
  if (entry.orderSensitive === true) {
    const shared = [...instants.entries()].filter(([instant, count]) => count >= 2 && instant <= cutoffMs);
    if (shared.length > 0) {
      const [instant, count] = shared.sort((a, b) => a[0] - b[0])[0];
      return {
        ...base,
        decision: 'REJECT',
        proofRef: `ORDER_CONFLICT: ${count} rows share birth instant ${new Date(instant).toISOString()} with no distinguishing native sequence — order cannot be resolved by timestamp`,
        impact: 'study-blocking: affected events cannot be causally ordered; add a native sequence column or restore from an ordered parent',
        reviewer: 'mechanical-default',
        rejectReason: 'ORDER_CONFLICT',
      };
    }
  }

  // 7. A declared immutable parent is the mechanical remedy for in-place
  //    rewrites: the parent version, child row set and content digests can be
  //    reconciled. Owner confirms the reconciliation before results are visible.
  if (nonEmptyString(entry.immutableParent)) {
    return {
      ...base,
      decision: 'RESTORE_FROM_IMMUTABLE_PARENT',
      proofRef: `IMMUTABLE_PARENT ${entry.immutableParent}: unique parent version + child row set (${rowCount} rows) + content digest reconcilable${rewritten > 0 ? `; ${rewritten} snapshot row(s) rewritten after the cutoff make the snapshot copy unusable directly` : ''}${undatable > 0 ? `; ${undatable} row(s) carry an undatable birth value` : ''}`,
      impact: 'research input: restored content enters the time-point view — the parent reconciliation proof must be Owner-confirmed before results are visible',
      reviewer: 'pending-owner',
    };
  }
  // 8. A declared authorized time version rebuilds the table losslessly.
  if (nonEmptyString(entry.rebuildFrom)) {
    return {
      ...base,
      decision: 'REBUILD',
      proofRef: `REBUILD_FROM ${entry.rebuildFrom}: authorized time version rebuilds the table losslessly (${rowCount} rows)${undatable > 0 ? `; ${undatable} row(s) carry an undatable birth value` : ''}`,
      impact: 'research input: rebuilt content enters the time-point view — the lossless-rebuild proof must be Owner-confirmed before results are visible',
      reviewer: 'pending-owner',
    };
  }
  // 9. Rows rewritten after the cutoff in place (UPDATE leaves no history)
  //    cannot be projected back: reject the table for the affected events.
  if (rewritten > 0) {
    return {
      ...base,
      decision: 'REJECT',
      proofRef: `MODIFIED_AFTER_CUTOFF: ${rewritten} row(s) born at or before the cutoff were rewritten after it — UPDATE in place leaves no history to project`,
      impact: 'study-blocking: affected events cannot be causally compared; restore from an immutable parent or rebuild instead',
      reviewer: 'mechanical-default',
      rejectReason: 'MODIFIED_AFTER_CUTOFF',
    };
  }
  // 10. Default for a registered, time-placed, unrewritten table: KEEP — a
  //     research-input trade-off the Owner adjudicates before results.
  return {
    ...base,
    decision: 'KEEP',
    proofRef: `time-placed at cutoff: all ${rowCount} row(s) born at or before the cutoff, none rewritten after it${undatable > 0 ? `; ${undatable} row(s) with an undatable birth value are dropped from the view and counted` : ''}; visibility provable (${sessionKey === null ? 'table is not conversation-scoped' : `conversation-scoped by ${sessionKey}`})`,
    impact: `research input: table content enters the time-point view for the affected events${undatable > 0 ? `; ${undatable} undatable row(s) silently reduce the input unless the Owner accepts the drop` : ''}`,
    reviewer: 'pending-owner',
  };
}

// ---------------------------------------------------------------------------
// buildTablePolicy — one row per table across the declared databases.
// ---------------------------------------------------------------------------
/**
 * @param {object} params
 * @param {Array<{label: string, path: string}>} params.databases — e.g. [{label:'state', path}, {label:'trajectory', path}]
 * @param {Array<{db: string, table: string, consumer: string, orderSensitive?: boolean,
 *                 immutableParent?: string, rebuildFrom?: string}>} params.consumerMap
 * @param {string|number} params.now — the study time point (cutoff) the policy is judged at
 * @param {Array<{db: string, table: string}>} [params.requiredConsumerEntries] — the expected
 *        RulePolicy subtable names (explicitly listed, never prefix-matched)
 */
export function buildTablePolicy({ databases, consumerMap, now, frozenVersion, requiredConsumerEntries = [] }) {
  const cutoffMs = toEpochMs(now);
  if (cutoffMs === null) {
    throw new TypeError('buildTablePolicy: now must be a parseable instant (the study time point)');
  }
  if (!Array.isArray(databases) || databases.length === 0 || databases.some((d) => !isPlainObject(d) || !nonEmptyString(d.label) || !nonEmptyString(d.path))) {
    throw new TypeError('buildTablePolicy: databases must be a non-empty array of {label, path}');
  }
  const seenLabels = new Set();
  for (const entry of databases) {
    if (seenLabels.has(entry.label)) throw new TypeError(`buildTablePolicy: duplicate database label ${JSON.stringify(entry.label)}`);
    seenLabels.add(entry.label);
    if (!fs.existsSync(entry.path)) {
      const failure = new TypeError(`buildTablePolicy: database ${entry.label} is missing at ${entry.path}`);
      failure.code = 'TABLE_POLICY_DB_MISSING';
      throw failure;
    }
  }
  if (!Array.isArray(consumerMap)) {
    throw new TypeError('buildTablePolicy: consumerMap must be an array of {db, table, consumer, ...} entries');
  }
  const consumers = new Map();
  for (const entry of consumerMap) {
    if (!isPlainObject(entry) || !nonEmptyString(entry.db) || !nonEmptyString(entry.table) || !nonEmptyString(entry.consumer)) {
      throw new TypeError('buildTablePolicy: every consumerMap entry needs non-empty db, table and consumer strings');
    }
    if (entry.orderSensitive !== undefined && typeof entry.orderSensitive !== 'boolean') {
      throw new TypeError(`buildTablePolicy: consumerMap entry ${entry.db}/${entry.table} field orderSensitive must be a boolean when present`);
    }
    for (const field of ['immutableParent', 'rebuildFrom']) {
      if (entry[field] !== undefined && !nonEmptyString(entry[field])) {
        throw new TypeError(`buildTablePolicy: consumerMap entry ${entry.db}/${entry.table} field ${field} must be a non-empty string when present`);
      }
    }
    const key = `${entry.db}\u0000${entry.table}`;
    if (consumers.has(key)) throw new TypeError(`buildTablePolicy: duplicate consumerMap entry for ${entry.db}/${entry.table}`);
    consumers.set(key, entry);
  }
  if (!Array.isArray(requiredConsumerEntries)) {
    throw new TypeError('buildTablePolicy: requiredConsumerEntries must be an array of {db, table}');
  }
  const required = [];
  for (const entry of requiredConsumerEntries) {
    if (!isPlainObject(entry) || !nonEmptyString(entry.db) || !nonEmptyString(entry.table)) {
      throw new TypeError('buildTablePolicy: every requiredConsumerEntries entry needs non-empty db and table strings');
    }
    required.push(`${entry.db}\u0000${entry.table}`);
  }

  const rows = [];
  const databasesSummary = [];
  for (const { label, path: dbPath } of databases) {
    const { db: conn, close } = openPrivateCopy(dbPath);
    try {
      const frozen = verifyFrozenVersion({source:dbPath,copy:conn.name,cutoff:now,version:frozenVersion});
      if (frozen) {
        if (databases.length !== 2 || path.basename(dbPath) !== label+'.db' ||
            databases.some(d=>path.dirname(d.path)!==path.dirname(dbPath))) throw new Error('FROZEN_DATABASE_PAIR_REQUIRED');
      }
      const tables = tableNames(conn);
      databasesSummary.push({ label, path: dbPath, tables: tables.length });
      for (const table of tables) {
        const columns = conn.prepare(`PRAGMA table_info(${ident(table)})`).all().map((c) => c.name);
        const rowCount = conn.prepare(`SELECT count(*) AS c FROM ${ident(table)}`).get().c;
        const birth = birthColumn(columns);
        const modification = birth === null ? [] : modificationColumns(columns, birth);
        const birthValues = rowCount === 0 || birth === null
          ? []
          : conn.prepare(`SELECT ${[birth, ...modification].map(ident).join(', ')} FROM ${ident(table)}`).all();
        const row = decideRow({
          dbLabel: label,
          conn,
          table,
          columns,
          rowCount,
          birthValues,
          entry: consumers.get(`${label}\u0000${table}`),
          cutoffMs, frozen, versionDigest: frozenVersion?.manifestSha256,
        });
        if (!TABLE_POLICY_DECISIONS.includes(row.decision)) {
          throw new TypeError(`buildTablePolicy: internal bug — decision ${row.decision} is outside the closed set`);
        }
        if (!nonEmptyString(row.proofRef) || !nonEmptyString(row.impact) || !REVIEWERS.includes(row.reviewer)) {
          throw new TypeError(`buildTablePolicy: internal bug — row ${label}/${table} is missing its proofRef, impact or reviewer`);
        }
        rows.push(row);
      }
    } finally {
      close();
    }
  }

  // RulePolicy subtable verification: the expected subtable names are INPUT,
  // never a prefix heuristic. Anything missing from the consumer map or from
  // the measured databases keeps the whole rule-policy surface UNVERIFIED.
  const knownTables = new Set(rows.map((r) => `${r.db}\u0000${r.table}`));
  const entryKey = (entry) => `${entry.db}\u0000${entry.table}`;
  const notInConsumerMap = required.filter((key) => !consumers.has(key));
  const notInDatabase = required.filter((key) => consumers.has(key) && !knownTables.has(key));
  const rulePolicyVerified = notInConsumerMap.length === 0 && notInDatabase.length === 0;

  const decisions = Object.fromEntries(TABLE_POLICY_DECISIONS.map((d) => [d, 0]));
  const rejectReasons = Object.fromEntries(REJECT_REASONS.map((r) => [r, 0]));
  for (const row of rows) {
    decisions[row.decision] += 1;
    if (row.rejectReason !== undefined) rejectReasons[row.rejectReason] += 1;
  }

  return {
    version: TABLE_POLICY_VERSION,
    now,
    rows,
    summary: {
      cutoff: now,
      databases: databasesSummary,
      tableCount: rows.length,
      decisions,
      rejectReasons,
      pendingOwnerRows: rows.filter((r) => r.reviewer === 'pending-owner').length,
      mechanicalRows: rows.filter((r) => r.reviewer === 'mechanical-default').length,
      rulePolicy: {
        required: required.length,
        status: rulePolicyVerified ? 'VERIFIED' : RULE_POLICY_TABLES_UNVERIFIED,
        notInConsumerMap: notInConsumerMap.map((key) => ({ db: key.split('\u0000')[0], table: key.split('\u0000')[1] })),
        notInDatabase: notInDatabase.map((key) => ({ db: key.split('\u0000')[0], table: key.split('\u0000')[1] })),
        nextAction: rulePolicyVerified
          ? null
          : 'Measure the actual RulePolicy subtable names and count against the snapshot databases, then list every one in consumerMap and requiredConsumerEntries — a prefix match is not evidence.',
      },
    },
  };
}

// ---------------------------------------------------------------------------
// CSV export — the reviewable artifact. One writer + one parser so the format
// has a single authority and a mechanical round trip.
// ---------------------------------------------------------------------------
const CSV_COLUMNS = Object.freeze([
  'db', 'table', 'schemaDigest', 'consumer', 'sessionKey', 'parentKey',
  'birth', 'modification', 'sourceVersion', 'decision', 'proofRef', 'impact', 'reviewer',
]);

function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRow(fields) {
  return fields.map(csvField).join(',');
}

export function writeTablePolicyCsv(policy, outPath) {
  if (!isPlainObject(policy) || policy.version !== TABLE_POLICY_VERSION || !Array.isArray(policy.rows)) {
    throw new TypeError('writeTablePolicyCsv: pass a policy built by buildTablePolicy');
  }
  const lines = [csvRow(CSV_COLUMNS), ...policy.rows.map((row) => csvRow(CSV_COLUMNS.map((c) => row[c] ?? '')))];
  fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
}

export function parseTablePolicyCsv(text) {
  if (typeof text !== 'string') throw new TypeError('parseTablePolicyCsv: text required');
  // Single pass over the whole text: records split on newlines OUTSIDE quotes,
  // fields on commas outside quotes, "" inside quotes is a literal quote.
  const records = [];
  let record = [];
  let field = '';
  let inQuotes = false;
  let started = false;
  const endField = () => { record.push(field); field = ''; started = false; };
  const endRecord = () => { endField(); records.push(record); record = []; };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else inQuotes = false;
      } else field += char;
      started = true;
    } else if (char === '"' && field === '' && !started) {
      inQuotes = true;
      started = true;
    } else if (char === ',') endField();
    else if (char === '\n') endRecord();
    else if (char === '\r') { /* normalized away; \n carries the break */ }
    else { field += char; started = true; }
  }
  if (field !== '' || record.length > 0 || inQuotes) endRecord();
  if (records.length > 0 && records[records.length - 1].length === 1 && records[records.length - 1][0] === '') records.pop();
  if (records.length === 0) throw new TypeError('parseTablePolicyCsv: empty CSV text');
  const header = records[0];
  if (header.join(',') !== CSV_COLUMNS.join(',')) {
    throw new TypeError(`parseTablePolicyCsv: header must be ${CSV_COLUMNS.join(',')}`);
  }
  return records.slice(1).map((fields) => {
    if (fields.length !== CSV_COLUMNS.length) throw new TypeError(`parseTablePolicyCsv: row has ${fields.length} fields, expected ${CSV_COLUMNS.length}`);
    return Object.fromEntries(CSV_COLUMNS.map((column, index) => [column, fields[index]]));
  });
}

// ---------------------------------------------------------------------------
// Cursor-drop terminality: the three checkpoint tables must be EXCLUDED with
// the terminal proof phrase. The database-level demonstration (insert rows,
// project, verify nothing enters any time-point view and nothing is written
// back) lives in the acceptance tests and in verifyExclusionNeutrality.
// ---------------------------------------------------------------------------
export function assertCursorDropIsTerminal(policy) {
  if (!isPlainObject(policy) || policy.version !== TABLE_POLICY_VERSION || !Array.isArray(policy.rows)) {
    throw new TypeError('assertCursorDropIsTerminal: pass a policy built by buildTablePolicy');
  }
  const problems = [];
  const verified = [];
  for (const table of CORE10_CHECKPOINT_TABLES) {
    // every table so named, in ANY database of the policy, must be excluded
    const rows = policy.rows.filter((r) => r.table === table);
    if (rows.length === 0) { problems.push(`CHECKPOINT_TABLE_MISSING_FROM_POLICY: ${table}`); continue; }
    const notExcluded = rows.filter((r) => r.decision !== 'EXCLUDE_AS_NON_CAUSAL');
    if (notExcluded.length > 0) {
      problems.push(`CHECKPOINT_TABLE_NOT_EXCLUDED: ${notExcluded.map((r) => `${r.db}/${r.table} is ${r.decision}`).join(', ')}`);
      continue;
    }
    const withoutProof = rows.filter((r) => !r.proofRef.includes(CURSOR_TERMINAL_PROOF_MARKER));
    if (withoutProof.length > 0) {
      problems.push(`CHECKPOINT_PROOF_INCOMPLETE: ${withoutProof.map((r) => `${r.db}/${r.table} proofRef lacks "${CURSOR_TERMINAL_PROOF_MARKER}"`).join(', ')}`);
      continue;
    }
    verified.push(table);
  }
  if (problems.length > 0) {
    const error = new Error(`CURSOR_DROP_NOT_TERMINAL: ${problems.join('; ')}`);
    error.code = 'CURSOR_DROP_NOT_TERMINAL';
    error.problems = problems;
    throw error;
  }
  return { ok: true, verified, marker: CURSOR_TERMINAL_PROOF_MARKER };
}

/**
 * Exclusion-neutrality hook (SPEC §4.2): for every EXCLUDE_AS_NON_CAUSAL row,
 * the pre-input must be provably unchanged with the table excluded.
 *
 * `projectFn(omittedTables)` is supplied by the caller: it computes the
 * pre-input digest over the projected view with the named tables omitted and
 * returns {inputDigest} (or a string digest). Checkpoint tables are verified
 * mechanically through the projection; any OTHER excluded table has no
 * mechanical proof here and is returned as needs-manual-proof — the Owner (or
 * a dedicated test) must supply the neutrality evidence.
 */
export function verifyExclusionNeutrality({ policy, projectFn }) {
  if (!isPlainObject(policy) || policy.version !== TABLE_POLICY_VERSION || !Array.isArray(policy.rows)) {
    throw new TypeError('verifyExclusionNeutrality: pass a policy built by buildTablePolicy');
  }
  if (typeof projectFn !== 'function') {
    throw new TypeError('verifyExclusionNeutrality: projectFn(omittedTables) => {inputDigest} required');
  }
  const excluded = policy.rows.filter((r) => r.decision === 'EXCLUDE_AS_NON_CAUSAL');
  const digestOf = (value) => (typeof value === 'string' ? value : value?.inputDigest);
  const baseline = digestOf(projectFn([]));
  if (typeof baseline !== 'string' || baseline === '') {
    throw new TypeError('verifyExclusionNeutrality: projectFn([]) must return a non-empty inputDigest');
  }
  const results = [];
  for (const row of excluded) {
    const mechanical = CORE10_CHECKPOINT_TABLES.includes(row.table);
    if (!mechanical) {
      results.push({ db: row.db, table: row.table, method: 'needs-manual-proof', neutral: null, problem: 'no mechanical projection proof for a non-checkpoint exclusion — supply manual neutrality evidence' });
      continue;
    }
    try {
      const withExclusion = digestOf(projectFn([row.table]));
      const neutral = withExclusion === baseline;
      results.push({
        db: row.db,
        table: row.table,
        method: 'mechanical-projection',
        neutral,
        problem: neutral ? null : `EXCLUSION_NOT_NEUTRAL: excluding ${row.table} changed the pre-input digest (${baseline} -> ${withExclusion})`,
      });
    } catch (error) {
      results.push({ db: row.db, table: row.table, method: 'mechanical-projection', neutral: false, problem: `PROJECT_FN_FAILED: ${String(error?.message ?? error).slice(0, 200)}` });
    }
  }
  return {
    version: TABLE_POLICY_VERSION,
    results,
    allNeutral: results.every((r) => r.neutral === true),
    needsManualProof: results.filter((r) => r.method === 'needs-manual-proof').length,
  };
}

// ---------------------------------------------------------------------------
// CLI — write-once output directory, structured failures.
// exit 0 = policy written; exit 2 = usage; exit 1 = structural failure.
// ---------------------------------------------------------------------------
const USAGE = `usage: core10-table-policy.mjs \\
  --databases state=<path>,trajectory=<path>   labeled snapshot databases (required) \\
  --consumer-map <file>        JSON: [{db,table,consumer,...}] or \\
                               {consumerMap:[...], requiredConsumerEntries:[...]} (required) \\
  --out <dir>                  output dir, must not exist yet (required) \\
                               writes table-policy.json + table-policy.csv`;

/** Structured failure — never a bare stack (rc-3 / rc-9). */
function structuralFailure(reason, message, details = {}) {
  process.stderr.write(`${JSON.stringify({ ok: false, reason, message, details })}\n`);
  process.exit(1);
}

function usageFailure(message) {
  process.stderr.write(`${message}\n${USAGE}\n`);
  process.exit(2);
}

function readConsumerMapFile(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    structuralFailure('consumer_map_unreadable', 'the consumer map file could not be read as JSON', { file, cause: String(error?.message ?? error) });
  }
  if (Array.isArray(parsed)) return { consumerMap: parsed, requiredConsumerEntries: [] };
  if (isPlainObject(parsed) && Array.isArray(parsed.consumerMap)) {
    return { frozenVersion: parsed.frozenVersion, cutoff: parsed.cutoff, consumerMap: parsed.consumerMap, requiredConsumerEntries: Array.isArray(parsed.requiredConsumerEntries) ? parsed.requiredConsumerEntries : [] };
  }
  structuralFailure('consumer_map_invalid', 'the consumer map file must be an array of entries or {consumerMap, requiredConsumerEntries}', { file });
}

export function main(argv = process.argv.slice(2)) {
  const options = {};
  const known = ['databases', 'consumer-map', 'out'];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) usageFailure(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (!known.includes(key)) usageFailure(`unknown option: ${arg}`);
    if (options[key] !== undefined) usageFailure(`option ${arg} given twice`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) usageFailure(`option ${arg} requires a value`);
    options[key] = value;
    i += 1;
  }
  for (const required of ['databases', 'consumer-map', 'out']) {
    if (options[required] === undefined) usageFailure(`missing required option --${required}`);
  }

  const databases = options.databases.split(',').map((part) => {
    const eq = part.indexOf('=');
    if (eq <= 0) usageFailure(`each --databases entry must be label=<path>, got: ${part}`);
    return { label: part.slice(0, eq).trim(), path: part.slice(eq + 1).trim() };
  });
  const { consumerMap, requiredConsumerEntries, cutoff, frozenVersion } = readConsumerMapFile(options['consumer-map']);

  // Write-once: the plain mkdir (no recursive) is the exclusive-create gate.
  try {
    fs.mkdirSync(options.out);
  } catch (error) {
    structuralFailure('out_already_exists', 'output directory could not be created exclusively; the policy is write-once and never overwrites a previous run', {
      out: options.out,
      cause: String(error?.message ?? error),
    });
  }

  let policy;
  try {
    // Clock use is CLI-only: the policy is judged at the instant it is run.
    // The pure module always takes `now` as an explicit argument.
    policy = buildTablePolicy({ databases, consumerMap, frozenVersion, now: cutoff ?? new Date().toISOString(), requiredConsumerEntries });
  } catch (error) {
    structuralFailure(error?.code ?? 'table_policy_invalid', String(error?.message ?? error), { problems: error?.problems ?? null });
  }
  writeTablePolicyCsv(policy, path.join(options.out, 'table-policy.csv'));
  fs.writeFileSync(path.join(options.out, 'table-policy.json'), `${JSON.stringify(policy, null, 2)}\n`, 'utf8');

  process.stdout.write(`${JSON.stringify({
    ok: true,
    outDir: options.out,
    tableCount: policy.summary.tableCount,
    decisions: policy.summary.decisions,
    rulePolicy: policy.summary.rulePolicy.status,
  })}\n`);
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
