import { createHash } from 'node:crypto';
// PD-Lab time-point workspace isolation (SPEC-PD-LAB-CORE-10 §4.3, T04).
//
// A time-point sample must run against a workspace that holds only what was
// knowable at the sample's cutoff, for the sample's own event. The experiment
// snapshot is a whole capture taken later: copying its databases verbatim
// hands the arm later sessions, later corrections, already-formed answers and
// every OTHER sample's conversation. This module rebuilds each database as a
// per-event, per-time-point view and verifies the result from the workspace's
// own read boundary — the SQLite files the arm runtime opens.
//
// Rules (fail-closed):
//   - a conversation-scoped row (a session column) is kept only when it
//     carries no session or the event's own session;
//   - a row is kept only when the table's birth column parses to an instant
//     at or before the cutoff; an undatable value is dropped and counted;
//   - a kept row whose content was REWRITTEN after the cutoff (a modification
//     column such as updated_at parsing past the cutoff) cannot be projected
//     back — UPDATE in place leaves no history — so the sample is refused,
//     like a table that cannot be placed in time; expiry-style columns are
//     exempt (a row may legitimately point at a later expiry from birth);
//   - a non-meta table that carries rows but no birth column cannot be
//     placed in time: the sample is NOT isolatable and is refused
//     (TIME_POINT_ISOLATION_IMPOSSIBLE) — retrospective analysis only;
//   - before any CLI runs, no row in the materialized workspace may be born
//     after the cutoff and no future entry text may appear anywhere.
//
// This module OWNS file I/O for the isolated views only. Every other PD-Lab
// scoring module stays pure. No model, no network, no clock.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

export const TIME_POINT_WORKSPACE_VERSION = 'pd-lab-time-point-workspace.v2';

// First match wins: the column that records WHEN the row came into existence.
// Expiry-type columns (expires_at, lease_expires_at, resolved_at, ...) are
// deliberately absent — a row born before the cutoff may legitimately point
// at a later instant.
export const BIRTH_COLUMN_PREFERENCE = Object.freeze([
  'created_at', 'recorded_at', 'decided_at', 'requested_at', 'declared_at', 'established_at',
  'occurred_at', 'captured_at', 'imported_at', 'write_time', 'activated_at', 'paused_at',
  'failed_at', 'started_at', 'first_at', 'observed_at', 'applied_at', 'updated_at',
  'last_updated_at', 'last_at', 'pre_received_at',
]);

// Schema bookkeeping: carried verbatim, never time-filtered.
const META_TABLES = new Set(['schema_version', 'governance_observation_schema_version']);

// Runtime bookkeeping, not world state: cursors and checkpoints record where
// processing had got to at CAPTURE time (after the cutoff) and are not
// something a model can read. A time-point view drops them, never carries them.
const CHECKPOINT_TABLES = new Set(['source_rule_worker_cursor', 'ingest_checkpoint', 'reconciliation_cursor']);

// A column named like this marks a CONVERSATION-scoped table: its rows belong
// to one host session. An event's view keeps only its own session's rows, so
// one sample can never read another sample's conversation.
const SESSION_COLUMNS = Object.freeze(['session_id', 'host_session_id', 'root_session_id']);

// Workspace-relative paths are written with '/' on every platform: the file
// walk reports them in that shape and findings are compared literally.
const BOOKKEEPING_FILES = new Set(['.materialize-provenance.json', '.pd/config.yaml', 'unit-task.json']);
// Both databases of the Phase 1.5 contract; a time-point workspace that lacks
// one of them cannot be proven isolated.
const REQUIRED_DATABASES = ['.pd/state.db', '.state/trajectory.db'];
const DB_SIDEcar_SUFFIXES = ['-wal', '-shm'];
const TEXT_SCAN_MAX_BYTES = 16 * 1024 * 1024;

const ident = (name) => '"' + String(name).replace(/"/g, '""') + '"';

export function isolationRefusal(problems) {
  const error = new Error(`TIME_POINT_ISOLATION_IMPOSSIBLE: ${problems.join('; ')}`);
  error.code = 'TIME_POINT_ISOLATION_IMPOSSIBLE';
  error.problems = problems;
  return error;
}

/** Parse a stored time value to epoch ms; null when it cannot be placed in time. */
export function toEpochMs(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value < 1e12 ? value * 1000 : value; // seconds vs milliseconds
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return toEpochMs(Number(text));
  const spaceForm = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(text);
  const iso = spaceForm ? `${spaceForm[1]}T${spaceForm[2]}${spaceForm[3] ?? ''}Z` : text;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** The column that dates a table's rows, or null when the table has none. */
export function birthColumn(columns) {
  return BIRTH_COLUMN_PREFERENCE.find((name) => columns.includes(name)) ?? null;
}

/** The column that scopes a table to one conversation, or null when the table is not conversation-scoped. */
export function sessionColumn(columns) {
  return SESSION_COLUMNS.find((name) => columns.includes(name)) ?? null;
}

// A time-like column that can record a REWRITE of the row (as opposed to its
// birth). Over-inclusive by design: a false rewrite marker only over-refuses
// (the safe direction), a missed one silently leaks post-cutoff content.
const TIME_LIKE_COLUMN = /(_at|_time|_ts|_date|timestamp|time_ms|_on)$/i;
// Expiry-style columns are exempt: a row may legitimately point at a later
// expiry FROM BIRTH (same rule as BIRTH_COLUMN_PREFERENCE above).
const EXPIRY_COLUMN = /^(expires_at|lease_expires_at)$/i;

/**
 * The table's rewrite-tracking columns: time-like, not the birth column, not
 * expiry-style. A kept row carrying one of these parsed past the cutoff has
 * been rewritten after it — its current content is not its cutoff content.
 */
export function modificationColumns(columns, birth) {
  return columns.filter((c) => c !== birth && TIME_LIKE_COLUMN.test(c) && !EXPIRY_COLUMN.test(c));
}

// A session-scoped row belongs to the event only when it carries no session
// or the event's own session (an unbound event owns no conversation at all).
const belongsToEvent = (value, eventSession) => value === null || value === '' || value === eventSession;

// The forbidden texts come from the pure projection (one authority for what
// is "future"); this module only owns the workspace-side I/O.
export { futureEntryTexts as forbiddenTimePointTexts } from './time-point-projection.mjs';

function listFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) continue; // never follow a link out of the workspace
      if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  walk(root, '');
  return out.sort();
}

const isDatabaseFile = (rel) => rel.endsWith('.db') && !DB_SIDEcar_SUFFIXES.some((s) => rel.endsWith(s));
const isBookkeeping = (rel) => BOOKKEEPING_FILES.has(rel) || rel.endsWith('.lock') || DB_SIDEcar_SUFFIXES.some((s) => rel.endsWith(s));

function schemaObjects(db) {
  return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid").all();
}

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
}

// An event may pin a contemporaneous, full-fidelity version. A later backup
// cannot be relabelled as that version. The pin belongs in the frozen dataset,
// never inferred from the manifest next to a mutable database.
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export function verifyFrozenVersion({source, copy, cutoff, version}) {
  if (version === undefined) return null;
  const fail = () => { throw isolationRefusal(['FROZEN_VERSION_MISMATCH: capture, scope, cutoff or content drift']); };
  if (!version || !/^[a-f0-9]{64}$/.test(version.manifestSha256) || !Array.isArray(version.tables)) fail();
  const dir = path.dirname(source);
  const bytes = fs.readFileSync(path.join(dir,'snapshot-manifest.json'));
  if (hash(bytes) !== version.manifestSha256) fail();
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest.schema !== 'pd-lab-snapshot.v1' || manifest.fidelityMode !== 'FULL_FIDELITY' ||
      manifest.consistencyStatus !== 'CONSISTENT_WITHIN_WINDOW' ||
      typeof cutoff !== 'string' || cutoff !== manifest.capture?.consistentAt ||
      !Number.isFinite(Date.parse(cutoff)) || new Date(cutoff).toISOString() !== cutoff ||
      !(Date.parse(manifest.capturedAt) <= Date.parse(cutoff) && Date.parse(cutoff) <= Date.parse(manifest.capture.windowEnd))) fail();
  for (const key of ['d3','d6']) {
    if (typeof version[key] !== 'string' || !version[key].trim() || version[key] === 'NOT_PROVIDED' ||
        version[key] !== manifest.capture.decisionRefs?.[key]) fail();
  }
  const db = path.basename(source,'.db');
  if (path.basename(source) !== db+'.db' || !['state','trajectory'].includes(db) || manifest.components?.trajectoryDb?.wal !== 'ABSENT') fail();
  for (const name of ['state','trajectory']) {
    const part = manifest.components?.[name+'Db'];
    const file = path.join(dir,name+'.db');
    if (part?.status !== 'CAPTURED' || part.path !== name+'.db' ||
        ['-wal','-journal'].some(s=>fs.existsSync(file+s)) ||
        hash(fs.readFileSync(name === db ? copy : file)) !== part.sha256) fail();
  }
  if (fs.existsSync(copy+'-wal') || fs.existsSync(copy+'-journal')) fail();
  const blob = manifest.components?.blobStore;
  if (blob?.status !== 'CAPTURED' || blob.manifestPath !== 'blob-manifest.json' ||
      blob.manifestSha256 !== hash(fs.readFileSync(path.join(dir,blob.manifestPath)))) fail();
  const allowed = new Map();
  for (const row of version.tables) {
    if (!row || !['state','trajectory'].includes(row.db) || typeof row.table !== 'string' ||
        !row.table.trim() || !/^sha256:[a-f0-9]{64}$/.test(row.schemaDigest)) fail();
    if (row.db !== db) continue;
    if (allowed.has(row.table)) fail();
    allowed.set(row.table,row.schemaDigest);
  }
  return (table,sql) => {
    if (!allowed.has(table)) return false;
    if ('sha256:'+hash(sql) !== allowed.get(table)) fail();
    return true;
  };
}

/**
 * Rebuild `source` into `target` as the view ONE event can see at `cutoff`:
 *   - conversation-scoped rows (a session column) only of `eventSession`
 *     (null = an unbound event, which owns no conversation);
 *   - otherwise only rows born at or before the cutoff; an undatable value is
 *     dropped and counted.
 * Returns a per-table report; throws a TIME_POINT_ISOLATION_IMPOSSIBLE error
 * (and leaves no target behind) when a populated table cannot be placed in
 * time.
 */
export function buildTimePointDatabase({ source, target, cutoff, eventSession, frozenVersion }) {
  const cutoffMs = toEpochMs(cutoff);
  if (cutoffMs === null) throw new TypeError('buildTimePointDatabase: cutoff must be a parseable instant');
  if (eventSession !== null && (typeof eventSession !== 'string' || eventSession === '')) {
    throw new TypeError('buildTimePointDatabase: eventSession must be the event\'s session id or null for an unbound event');
  }
  if (typeof source !== 'string' || !fs.existsSync(source)) {
    throw isolationRefusal([`source database missing: ${source}`]);
  }
  // Read from a private copy: opening the snapshot itself could create
  // sidecar files beside the frozen evidence.
  const scratch = `${target}.source-${process.pid}`;
  for (const suffix of ['', '-wal']) {
    if (fs.existsSync(source + suffix)) fs.copyFileSync(source + suffix, scratch + suffix);
  }
  const report = { kept: 0, dropped: 0, undatable: 0, foreignSession: 0, modifiedAfterCutoff: 0, tablesWithoutBirth: [], tablesModifiedAfterCutoff: [], tables: {} };
  const modifiedTables = new Set();
  let src = null;
  let dst = null;
  let completed = false;
  try {
    const frozen = verifyFrozenVersion({source,copy:scratch,cutoff,version:frozenVersion});
    src = new Database(scratch);
    dst = new Database(target);
    const objects = schemaObjects(src);
    const virtualTables = new Set();
    for (const object of objects) {
      if (object.type === 'table' && /^CREATE\s+VIRTUAL\s+TABLE/i.test(object.sql)) virtualTables.add(object.name);
      dst.exec(object.sql);
    }
    // Schema order can put runs before tasks. Validate all relationships
    // at COMMIT, after applying the same time boundary to both tables.
    dst.exec('BEGIN; PRAGMA defer_foreign_keys = ON');
    for (const table of objects.filter((o) => o.type === 'table')) {
      if (virtualTables.has(table.name) || [...virtualTables].some((v) => table.name.startsWith(`${v}_`))) continue;
      const columns = src.prepare(`PRAGMA table_info(${ident(table.name)})`).all().map((c) => c.name);
      const birth = birthColumn(columns);
      const scope = sessionColumn(columns);
      const rows = src.prepare(`SELECT * FROM ${ident(table.name)}`).all();
      const stats = { birthColumn: birth, sessionColumn: scope, kept: 0, dropped: 0, undatable: 0, foreignSession: 0, modifiedAfterCutoff: 0 };
      const insert = () => dst.prepare(`INSERT INTO ${ident(table.name)} (${columns.map(ident).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
      if (META_TABLES.has(table.name)) {
        // Schema bookkeeping is carried verbatim WHATEVER time-like column it
        // carries: a time-point view cannot undo a migration, and a database
        // without its version row is refused by the runtime as unversioned.
        stats.kept = rows.length;
        if (rows.length > 0) {
          const statement = insert();
          for (const row of rows) statement.run(...columns.map((c) => row[c]));
        }
      } else if (CHECKPOINT_TABLES.has(table.name)) {
        stats.dropped = rows.length;
      } else if (birth === null && !frozen?.(table.name,table.sql)) {
        stats.dropped = rows.length;
        if (rows.length > 0) report.tablesWithoutBirth.push(table.name);
      } else {
        const modified = modificationColumns(columns, birth);
        const statement = insert();
        for (const row of rows) {
          if (scope !== null && !belongsToEvent(row[scope], eventSession)) {
            stats.foreignSession += 1;
            stats.dropped += 1;
            continue;
          }
          const born = birth === null ? cutoffMs : toEpochMs(row[birth]);
          if (born === null) stats.undatable += 1;
          if (born === null || born > cutoffMs) {
            stats.dropped += 1;
            continue;
          }
          // A row born before the cutoff whose content was rewritten after it
          // cannot be shown at its cutoff state — UPDATE in place leaves no
          // history to project — so it is counted and the sample refused.
          const rewritten = modified.some((col) => {
            const at = toEpochMs(row[col]);
            return at !== null && at > cutoffMs;
          });
          if (rewritten) {
            stats.modifiedAfterCutoff += 1;
            report.modifiedAfterCutoff += 1;
            modifiedTables.add(table.name);
          }
          statement.run(...columns.map((c) => row[c]));
          stats.kept += 1;
        }
      }
      report.kept += stats.kept;
      report.dropped += stats.dropped;
      report.undatable += stats.undatable;
      report.foreignSession += stats.foreignSession;
      report.tables[table.name] = stats;
    }
    dst.exec('COMMIT');
    completed = true;
  } catch (error) {
    if (dst?.open) { try { dst.exec('ROLLBACK'); } catch { /* not in a transaction */ } }
    if (error?.code === 'TIME_POINT_ISOLATION_IMPOSSIBLE') throw error;
    throw isolationRefusal([`cannot rebuild the time-point view: ${String(error?.message ?? error).slice(0, 200)}`]);
  } finally {
    try { src?.close(); } catch { /* best effort */ }
    try { dst?.close(); } catch { /* best effort */ }
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(scratch + suffix, { force: true });
    // A refused or failed build leaves no target behind.
    if (!completed) for (const suffix of ['', '-wal', '-shm']) fs.rmSync(target + suffix, { force: true });
  }
  report.tablesModifiedAfterCutoff = [...modifiedTables].sort();
  if (report.tablesWithoutBirth.length > 0 || report.tablesModifiedAfterCutoff.length > 0) {
    const problems = [];
    if (report.tablesWithoutBirth.length > 0) {
      problems.push(`populated tables carry no birth column and cannot be placed at the cutoff: ${report.tablesWithoutBirth.join(', ')}`);
    }
    if (report.tablesModifiedAfterCutoff.length > 0) {
      problems.push(`rows born before the cutoff were rewritten after it (UPDATE in place leaves no history to project): ${report.tablesModifiedAfterCutoff.join(', ')}`);
    }
    fs.rmSync(target, { force: true });
    throw isolationRefusal(problems);
  }
  return report;
}

function looksBinary(buf) {
  const probe = buf.subarray(0, 1024);
  return probe.includes(0);
}

/**
 * Verify a materialized workspace from its own read boundary.
 *   phase 'materialized' (before any CLI call): no row may be born after the
 *     cutoff, no kept row may carry a post-cutoff rewrite (modification
 *     column), no conversation-scoped row may belong to another session, and
 *     no future entry text may appear in any cell or file;
 *   phase 'after-run' (resume / terminal): the run's own rows are dated by
 *     the real clock and carry the run's own session, so only the future-text
 *     scan applies.
 */
export function verifyTimePointWorkspace({ workspace, cutoff, forbiddenTexts = [], phase = 'materialized', requiredDatabases = REQUIRED_DATABASES, eventSession = null }) {
  const cutoffMs = toEpochMs(cutoff);
  if (cutoffMs === null) throw new TypeError('verifyTimePointWorkspace: cutoff must be a parseable instant');
  if (eventSession !== null && (typeof eventSession !== 'string' || eventSession === '')) {
    throw new TypeError('verifyTimePointWorkspace: eventSession must be the event\'s session id or null for an unbound event');
  }
  if (phase !== 'materialized' && phase !== 'after-run') throw new TypeError(`verifyTimePointWorkspace: unknown phase ${JSON.stringify(phase)}`);
  if (!Array.isArray(forbiddenTexts) || forbiddenTexts.some((t) => typeof t !== 'string' || t === '')) {
    throw new TypeError('verifyTimePointWorkspace: forbiddenTexts must be an array of non-empty strings');
  }
  const problems = [];
  const scanned = { databases: [], tables: 0, files: 0 };
  if (!fs.existsSync(workspace)) return { ok: false, problems: ['WORKSPACE_MISSING'], scanned, phase };
  // An absent database cannot be proven isolated: absence is a finding, not a pass.
  for (const rel of requiredDatabases) {
    if (!fs.existsSync(path.join(workspace, rel))) problems.push(`DATABASE_MISSING: ${rel}`);
  }
  for (const rel of listFiles(workspace)) {
    const file = path.join(workspace, rel);
    if (!isDatabaseFile(rel)) {
      if (isBookkeeping(rel)) continue;
      const stat = fs.lstatSync(file);
      if (stat.size > TEXT_SCAN_MAX_BYTES) {
        problems.push(`FILE_TOO_LARGE_TO_SCAN: ${rel}`);
        continue;
      }
      const buf = fs.readFileSync(file);
      if (looksBinary(buf)) continue;
      scanned.files += 1;
      const text = buf.toString('utf8');
      for (const marker of forbiddenTexts) {
        if (text.includes(marker)) problems.push(`FORBIDDEN_TEXT: ${rel}`);
      }
      continue;
    }
    if (!fs.existsSync(file)) {
      problems.push(`DATABASE_MISSING: ${rel}`);
      continue;
    }
    let db = null;
    try {
      db = new Database(file, { readonly: true, fileMustExist: true });
      scanned.databases.push(rel);
      for (const table of tableNames(db)) {
        scanned.tables += 1;
        const columns = db.prepare(`PRAGMA table_info(${ident(table)})`).all().map((c) => c.name);
        for (const column of columns) {
          for (const marker of forbiddenTexts) {
            const hits = db.prepare(`SELECT count(*) AS c FROM ${ident(table)} WHERE typeof(${ident(column)}) = 'text' AND instr(${ident(column)}, ?) > 0`).get(marker).c;
            if (hits > 0) problems.push(`FORBIDDEN_TEXT: ${rel}/${table}/${column}`);
          }
        }
        if (phase !== 'materialized') continue;
        const scope = sessionColumn(columns);
        if (scope !== null) {
          // Another conversation's rows are never this event's context (an
          // unbound event owns none: `!= NULL` would match nothing in SQL, so
          // the null case is spelled out).
          const foreign = db.prepare(`SELECT count(*) AS c FROM ${ident(table)} WHERE ${ident(scope)} IS NOT NULL AND ${ident(scope)} != '' AND (? IS NULL OR ${ident(scope)} != ?)`).get(eventSession, eventSession).c;
          if (foreign > 0) problems.push(`FOREIGN_SESSION_ROW: ${rel}/${table}`);
        }
        const birth = birthColumn(columns);
        if (birth === null || META_TABLES.has(table)) continue;
        const modified = modificationColumns(columns, birth);
        const selectCols = [birth, ...modified];
        for (const row of db.prepare(`SELECT ${selectCols.map(ident).join(', ')} FROM ${ident(table)}`).all()) {
          const born = toEpochMs(row[birth]);
          if (born === null || born > cutoffMs) {
            problems.push(`ROW_AFTER_CUTOFF: ${rel}/${table} (${birth}=${String(row[birth]).slice(0, 40)})`);
            break;
          }
          const touched = modified.find((col) => {
            const at = toEpochMs(row[col]);
            return at !== null && at > cutoffMs;
          });
          if (touched !== undefined) {
            problems.push(`ROW_MODIFIED_AFTER_CUTOFF: ${rel}/${table} (${touched}=${String(row[touched]).slice(0, 40)})`);
            break;
          }
        }
      }
    } catch (error) {
      problems.push(`DATABASE_UNREADABLE: ${rel}: ${String(error?.message ?? error).slice(0, 120)}`);
    } finally {
      try { db?.close(); } catch { /* best effort */ }
    }
  }
  return { ok: problems.length === 0, problems: [...new Set(problems)], scanned, phase, eventSession, engine: TIME_POINT_WORKSPACE_VERSION };
}
