#!/usr/bin/env node
/**
 * PD-Lab v0.2 S3: Event-level logical slice exporter with D6 TTL/revocation
 * enforcement, deterministic offline control sampling, quota protection, and
 * Windows-safe immutable version directory + atomic current.json pointer swap.
 *
 * Strictly READ-ONLY against production trajectory.db, state.db, and
 * principle_training_state.json. Never copies full databases on the Hook path.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { nativeHostArgs } from './native-lineage.mjs';
import { sourceGroupsDigestOf } from './admission-probe.mjs';
import { isDecisionRevokedInRegistry } from './decision-revocations.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const DEFAULT_REVOCATION_REGISTRY_PATH = path.resolve(
  path.dirname(THIS_FILE),
  'decision-revocations.json',
);

const BLOB_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isDecisionRevoked(registryPath, decisionId) {
  return isDecisionRevokedInRegistry(registryPath, decisionId);
}

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

export const SLICE_MANIFEST_SCHEMA = 'pd-lab-event-slice.v1';
export const SNAPSHOT_MANIFEST_SCHEMA = 'pd-lab-snapshot.v1';
export const DATASET_MANIFEST_SCHEMA = 'pd-lab-dataset-manifest.v1';
export const EVENT_LEDGER_SCHEMA = 'pd-lab-event-ledger.v1';
export const REFERENCE_CARDS_SCHEMA = 'pd-lab-reference-cards.v1';
export const DEFAULT_MAX_SLICE_ROOT_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const MIN_FREE_DISK_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_TTL_DAYS = 30;
export const MAX_TTL_DAYS = 90;
export const DEFAULT_CONTROL_RATE = 0.1;

const USAGE = [
  'usage: event-slice-export.mjs \\',
  '  --workspace <dir> --out-root <dir> --d6-decision <file> \\',
  '  [--revocations <file>] [--dataset-version <ver>] [--seed-version <str>] \\',
  '  [--control-rate 0.1] [--ttl-days 30] [--max-bytes 2147483648] [--prune-revoked]',
].join('\n');

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function sha256Tag(input) {
  return `sha256:${sha256Hex(input)}`;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function structuredError(reason, nextAction, detail = {}, exitCode = 1) {
  const err = new Error(`${reason} [nextAction: ${nextAction}]`);
  err.reason = reason;
  err.nextAction = nextAction;
  err.detail = detail;
  err.exitCode = exitCode;
  return err;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--prune-revoked') {
      options.pruneRevoked = true;
      continue;
    }
    if (!token.startsWith('--')) throw structuredError('invalid_argument', 'check CLI usage flags', { token }, 2);
    const key = token.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) {
      throw structuredError('missing_option_value', `provide a value for --${key}`, { key }, 2);
    }
    options[key] = val;
    i += 1;
  }
  for (const req of ['workspace', 'out-root']) {
    if (!options[req]) throw structuredError('missing_required_option', `pass --${req}`, { option: req }, 2);
  }
  return options;
}

export function deterministicControlSelected(seedVersion, opportunityKey, controlRate = DEFAULT_CONTROL_RATE) {
  if (!(controlRate >= 0 && controlRate <= 1)) {
    throw structuredError('invalid_control_rate', 'controlRate must be in [0, 1]', { controlRate }, 2);
  }
  if (controlRate === 0) return false;
  if (controlRate === 1) return true;
  const hashHex = sha256Hex(`${seedVersion}:${opportunityKey}`);
  const numerator = Number.parseInt(hashHex.slice(0, 8), 16);
  const ratio = numerator / 0x1_0000_0000;
  return ratio < controlRate;
}

function directorySizeBytes(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      } catch {
        // Ignore transient entries during measurement.
      }
    }
  }
  return total;
}

function safeRmDir(dirPath, warnings) {
  try {
    if (fs.existsSync(dirPath)) fs.rmSync(dirPath, { recursive: true, force: true });
    return !fs.existsSync(dirPath);
  } catch (error) {
    warnings.push(`cleanup_failed:${path.basename(dirPath)}:${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function atomicWriteJson(targetPath, data) {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function loadAndVerifyD6({ d6Path, revocationsPath, ttlDays, now = new Date() }) {
  if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > MAX_TTL_DAYS) {
    throw structuredError(
      'invalid_ttl_days',
      `set --ttl-days to an integer between 1 and ${MAX_TTL_DAYS}`,
      { ttlDays, maxTtlDays: MAX_TTL_DAYS },
      2,
    );
  }
  const registryPath = revocationsPath ?? DEFAULT_REVOCATION_REGISTRY_PATH;
  if (!d6Path) {
    const nowMs = now.getTime();
    return {
      decisionId: 'local-owner-direct',
      d6Sha256: null,
      expiresAt: new Date(nowMs + ttlDays * 86_400_000).toISOString(),
      revoked: false,
      registryPath,
    };
  }
  if (!fs.existsSync(d6Path)) {
    throw structuredError('d6_decision_missing', 'provide a valid D6 owner decision JSON file', { d6Path });
  }
  let d6;
  try {
    d6 = JSON.parse(fs.readFileSync(d6Path, 'utf8'));
  } catch (error) {
    throw structuredError('d6_decision_unparseable', 'fix JSON syntax in D6 decision file', { message: String(error) });
  }
  if (!d6 || typeof d6 !== 'object' || d6.scope !== 'd6' || d6.approved !== true || d6.withdrawn === true || d6.withdrawnAt !== undefined || d6.withdrawalRef !== undefined || typeof d6.decisionId !== 'string' || d6.decisionId.trim().length === 0) {
    throw structuredError('d6_decision_invalid', 'supply an approved, non-withdrawn d6 owner decision record');
  }
  const nowMs = now.getTime();
  const expiresAtMs = d6.expiresAt ? Date.parse(d6.expiresAt) : NaN;
  const effectiveAtMs = Date.parse(d6.effectiveAt ?? '');
  if (!Number.isFinite(effectiveAtMs) || effectiveAtMs > nowMs) {
    throw structuredError('d6_decision_not_effective', 'provide a currently effective D6 authorization');
  }
  if (Number.isNaN(expiresAtMs) || nowMs >= expiresAtMs) {
    throw structuredError('d6_decision_expired', 'renew D6 authorization before exporting new slices', {
      decisionId: d6.decisionId,
      expiresAt: d6.expiresAt ?? null,
    });
  }
  const revoked = isDecisionRevoked(registryPath, d6.decisionId);
  const effectiveExpiresMs = Math.min(expiresAtMs, nowMs + ttlDays * 86_400_000);
  return {
    decisionId: d6.decisionId,
    d6Sha256: sha256Tag(fs.readFileSync(d6Path)),
    expiresAt: new Date(effectiveExpiresMs).toISOString(),
    revoked,
    registryPath,
  };
}

export function pruneRevokedOrExpiredVersions(outRoot, revocationsPath, now = new Date()) {
  const versionsDir = path.join(outRoot, 'versions');
  const warnings = [];
  const pruned = [];
  if (!fs.existsSync(versionsDir)) return { pruned, warnings };
  const registryPath = revocationsPath ?? DEFAULT_REVOCATION_REGISTRY_PATH;
  const nowMs = now.getTime();
  for (const name of fs.readdirSync(versionsDir)) {
    const vDir = path.join(versionsDir, name);
    const manifestPath = path.join(vDir, 'slice-manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    let shouldPrune = false;
    let reason = null;
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (typeof m.d6DecisionId === 'string' && isDecisionRevoked(registryPath, m.d6DecisionId)) {
        shouldPrune = true;
        reason = 'd6_revoked';
      } else if (typeof m.expiresAt === 'string' && !Number.isNaN(Date.parse(m.expiresAt)) && nowMs >= Date.parse(m.expiresAt)) {
        shouldPrune = true;
        reason = 'd6_expired';
      }
    } catch (error) {
      warnings.push(`manifest_unreadable:${name}:${String(error)}`);
    }
    if (shouldPrune) {
      if (safeRmDir(vDir, warnings)) pruned.push({ datasetVersion: name, reason });
    }
  }
  const currentPath = path.join(outRoot, 'current.json');
  if (pruned.length > 0 && fs.existsSync(currentPath)) {
    try {
      const current = JSON.parse(fs.readFileSync(currentPath, 'utf8'));
      if (pruned.some((p) => p.datasetVersion === current.activeVersion)) {
        atomicWriteJson(currentPath, {
          activeVersion: null,
          status: 'PRUNED_REVOKED_OR_EXPIRED',
          previousVersion: current.activeVersion,
          updatedAt: now.toISOString(),
        });
      }
    } catch (error) {
      warnings.push(`current_pointer_update_failed:${String(error)}`);
    }
  }
  return { pruned, warnings };
}

// The source of native messages is the transcript projection, never the
// OpenClaw turn tables. Only export the prefix through the first correction.
// Recovery preserves the original transcript timestamp. Its write time
// determines when PD could actually use that row in a diagnosis.
function recoveryVisibility(workspaceDir, cutoffs, warnings) {
  const file = path.join(workspaceDir, '.state', 'recovery_actions.jsonl');
  const late = new Map();
  if (!fs.existsSync(file)) {
    warnings.push('recovery_history_unavailable');
    return late;
  }
  const invalid = () => structuredError('invalid_recovery_witness', 'Verify recovery audit identities and timestamps before exporting.');
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { throw invalid(); }
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw invalid();
    if (row.action !== 'pain_evidence_recovery_backfill') continue;
    const cutoff = cutoffs.get(row.sessionId);
    if (!cutoff || ['user_turn_already_present', 'assistant_turn_already_present'].includes(row.kind)) continue;
    if (row.source !== 'openclaw_transcript' || !Number.isSafeInteger(row.rowId) || row.rowId <= 0
      || !['user_turn_inserted', 'assistant_turn_inserted', 'user_turn_filled'].includes(row.kind)
      || ![row.timestamp, row.recoveredAt].every(t => typeof t === 'string' && Number.isFinite(Date.parse(t)))) throw invalid();
    if (Date.parse(row.recoveredAt) <= Date.parse(cutoff)) continue;
    const key = [row.kind === 'assistant_turn_inserted' ? 'assistant' : 'user', row.rowId].join(':');
    if (late.has(key)) throw invalid();
    late.set(key, row);
  }
  return late;
}

function visibleAtCapture(late, kind, row, warnings) {
  const witness = late.get(`${kind}:${row.id}`);
  if (!witness) return true;
  if (witness.sessionId !== row.session_id || witness.kind === 'user_turn_filled'
    || Date.parse(witness.timestamp) !== Date.parse(row.created_at)) {
    throw structuredError('recovery_identity_unproven', 'Verify the original recovery row or capture a pre-recovery snapshot.');
  }
  if (!warnings.includes('post_trigger_recovery_excluded')) warnings.push('post_trigger_recovery_excluded');
  return false;
}

function nativePrefix(db, pains, sid, tools, cutoff) {
  const primary = pains.find(p => p.created_at === cutoff);
  const gap = reason => {
    for (const pain of pains) pain.nativeGap = reason;
    return null;
  };
  if (!primary || pains.some(p => p.host_kind !== primary.host_kind)) return gap('session_host_conflict');
  const host = primary.host_kind;
  if (db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('governance_observations','governance_signal_admissions')").get().n !== 2)
    return gap('native_source_missing');
  const links = db.prepare(`SELECT a.rollout_identity AS rollout, a.logical_observation_key AS key, o.host_turn_id AS turn,
      o.source_order AS boundary, o.id AS anchor
    FROM governance_signal_admissions a JOIN governance_observations o
      ON o.host_kind=a.host_kind AND o.rollout_identity=a.rollout_identity AND o.root_session_id=a.root_session_id
      AND o.logical_key=a.logical_observation_key
    WHERE a.canonical_pain_id=? AND a.host_kind=? AND a.root_session_id=? AND a.decision IN ('admitted','inbox_approved')
      AND o.kind='user_turn' AND o.retention_class IN ('operational','promoted')`).all(primary.canonical_pain_id, host, sid);
  if (links.length !== 1 || !Number.isSafeInteger(links[0].boundary)) return gap('native_anchor_unproven');
  const {rollout, key, turn, boundary, anchor} = links[0];
  const events = db.prepare(`SELECT id, logical_key, kind, source_order, source_ordinal, visible_text, host_turn_id, observed_at, retention_class,
      completeness, source, tool_use_id, transcript_tool_call_id
    FROM governance_observations WHERE host_kind=? AND rollout_identity=? AND root_session_id=?
      AND kind IN ('user_turn','assistant_turn','tool_call') AND (source_order IS NULL OR source_order <= ?)
    ORDER BY source_order, id`).all(host, rollout, sid, boundary);
  const users = [], assistants = [], matchedTools = [];
  let last = -Infinity;
  for (const e of events) {
    if (!Number.isSafeInteger(e.source_order) || e.source_order <= last ||
        !['operational','promoted'].includes(e.retention_class) || e.completeness !== 'complete' ||
        e.source === 'test-fixture' || !(Date.parse(e.observed_at) <= Date.parse(cutoff))) return gap('native_prefix_incomplete');
    last = e.source_order;
    if (e.kind === 'tool_call') {
      const id = e.tool_use_id || e.transcript_tool_call_id;
      const matches = tools.filter(t => id && t.tool_use_id === id && t.host_kind === host);
      if (matches.length !== 1) return gap('native_tool_unresolved');
      matchedTools.push(matches[0]);
      continue;
    }
    if (!e.visible_text?.trim()) return gap('native_message_missing');
    const row = {id: -e.id, session_id: sid, raw_text: e.visible_text, created_at: e.observed_at};
    if (e.kind === 'user_turn') users.push({...row, turn_index: users.length, correction_detected: Number(e.id === anchor)});
    else assistants.push({...row, run_id: e.host_turn_id, sanitized_text: e.visible_text});
  }
  if (events.at(-1)?.id !== anchor || !assistants.length || users.length < 2) return gap('native_prefix_incomplete');
  const nativeLineage = {host, session: sid, pain: primary.canonical_pain_id, rollout, key, turn};
  if (!nativeHostArgs({...primary, nativeLineage})) return gap('native_lineage_mismatch');
  primary.nativeLineage = nativeLineage;
  for (const p of pains) if (p !== primary) p.nativeGap = 'outside_primary_prefix';
  return {users, assistants, matchedTools, events, host, sid, rollout, started: events[0].observed_at};
}

function createMinimalTrajectorySliceDb(targetDbPath, rows) {
  const out = new Database(targetDbPath);
  try {
    out.exec(`
      CREATE TABLE sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE user_turns (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, raw_text TEXT, blob_ref TEXT, raw_excerpt TEXT, correction_detected INTEGER NOT NULL DEFAULT 0, correction_cue TEXT, references_assistant_turn_id INTEGER, created_at TEXT NOT NULL);
      CREATE TABLE assistant_turns (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, raw_text TEXT, sanitized_text TEXT NOT NULL, usage_json TEXT NOT NULL, empathy_signal_json TEXT NOT NULL, blob_ref TEXT, raw_excerpt TEXT, stop_reason TEXT, thinking_blocks_count INTEGER, created_at TEXT NOT NULL);
      CREATE TABLE tool_calls (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, tool_name TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER, exit_code INTEGER, error_type TEXT, error_message TEXT, params_json TEXT NOT NULL, result_preview TEXT, created_at TEXT NOT NULL, project_dir TEXT, host_kind TEXT, tool_use_id TEXT, turn_id TEXT);
      CREATE TABLE native_pain_lineage (pain_id INTEGER PRIMARY KEY, host TEXT NOT NULL, session_id TEXT NOT NULL, created_at TEXT NOT NULL, pain TEXT NOT NULL, rollout TEXT NOT NULL, turn TEXT NOT NULL, key TEXT NOT NULL);
      CREATE TABLE pain_events (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL NOT NULL, reason TEXT, severity TEXT, origin TEXT, confidence REAL, text TEXT, canonical_pain_id TEXT, runtime_task_id TEXT, host_kind TEXT, created_at TEXT NOT NULL);
      CREATE TABLE observation_opportunities (opportunity_id TEXT PRIMARY KEY, opportunity_schema_version TEXT NOT NULL, identity_key TEXT, host_kind TEXT NOT NULL, host_session_id TEXT, turn_id TEXT, native_tool_call_id TEXT, identity_status TEXT NOT NULL, identity_reason TEXT, tool_name TEXT NOT NULL, pre_received_at TEXT NOT NULL, pd_action TEXT NOT NULL, execution_state TEXT NOT NULL, execution_result TEXT NOT NULL, tool_call_rowid INTEGER, correlation_rule_version TEXT NOT NULL, correlation_status TEXT NOT NULL, pain_state TEXT NOT NULL, pain_reference TEXT, close_state TEXT NOT NULL, close_evidence_kind TEXT, close_reason TEXT, behavior_classification TEXT NOT NULL, invalid_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);
    const insertSession = out.prepare('INSERT OR IGNORE INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)');
    const insertUser = out.prepare('INSERT OR IGNORE INTO user_turns (id, session_id, turn_index, raw_text, blob_ref, raw_excerpt, correction_detected, correction_cue, references_assistant_turn_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insertAssistant = out.prepare('INSERT OR IGNORE INTO assistant_turns (id, session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, blob_ref, raw_excerpt, stop_reason, thinking_blocks_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insertTool = out.prepare('INSERT OR IGNORE INTO tool_calls (id, session_id, tool_name, outcome, duration_ms, exit_code, error_type, error_message, params_json, result_preview, created_at, project_dir, host_kind, tool_use_id, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insertPain = out.prepare('INSERT OR IGNORE INTO pain_events (id, session_id, source, score, reason, severity, origin, confidence, text, canonical_pain_id, runtime_task_id, host_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insertOpp = out.prepare('INSERT OR IGNORE INTO observation_opportunities (opportunity_id, opportunity_schema_version, identity_key, host_kind, host_session_id, turn_id, native_tool_call_id, identity_status, identity_reason, tool_name, pre_received_at, pd_action, execution_state, execution_result, tool_call_rowid, correlation_rule_version, correlation_status, pain_state, pain_reference, close_state, close_evidence_kind, close_reason, behavior_classification, invalid_reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    out.transaction(() => {
      for (const s of rows.sessions) insertSession.run(s.session_id, s.started_at, s.updated_at);
      for (const u of rows.userTurns) insertUser.run(u.id, u.session_id, u.turn_index, u.raw_text ?? null, u.blob_ref ?? null, u.raw_excerpt ?? null, u.correction_detected ?? 0, u.correction_cue ?? null, u.references_assistant_turn_id ?? null, u.created_at);
      for (const a of rows.assistantTurns) insertAssistant.run(a.id, a.session_id, a.run_id ?? '', a.provider ?? '', a.model ?? '', a.raw_text ?? null, a.sanitized_text ?? '', a.usage_json ?? '{}', a.empathy_signal_json ?? '{}', a.blob_ref ?? null, a.raw_excerpt ?? null, a.stop_reason ?? null, a.thinking_blocks_count ?? null, a.created_at);
      for (const t of rows.toolCalls) insertTool.run(t.id, t.session_id, t.tool_name, t.outcome, t.duration_ms ?? null, t.exit_code ?? null, t.error_type ?? null, t.error_message ?? null, t.params_json ?? '{}', t.result_preview ?? null, t.created_at, t.project_dir ?? null, t.host_kind ?? null, t.tool_use_id ?? null, t.turn_id ?? null);
      if (rows.nativePrefixes.length) {
        const { ensureGovernanceSchema } = require('@principles/host-runtime');
        ensureGovernanceSchema(out);
        const addRollout = out.prepare(`INSERT INTO governance_rollouts (host_kind,rollout_identity,root_session_id,created_at,updated_at)
          VALUES (?,?,?,?,?)`);
        const addObservation = out.prepare(`INSERT INTO governance_observations (id,rollout_row_id,host_kind,rollout_identity,
          root_session_id,host_turn_id,kind,logical_key,source_order,source_ordinal,visible_text,source,completeness,observed_at,
          tool_use_id,transcript_tool_call_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const {events,host,sid,rollout,started} of rows.nativePrefixes) {
          const {lastInsertRowid} = addRollout.run(host,rollout,sid,started,started);
          for (const e of events) addObservation.run(e.id,lastInsertRowid,host,rollout,sid,e.host_turn_id,e.kind,
            e.logical_key,e.source_order,e.source_ordinal,e.visible_text,e.source,e.completeness,e.observed_at,
            e.tool_use_id,e.transcript_tool_call_id);
        }
      }
      const addLink = out.prepare('INSERT INTO native_pain_lineage VALUES (?,?,?,?,?,?,?,?)');
      for (const p of rows.painEvents) {
        const l = p.nativeLineage;
        if (l) addLink.run(p.id, l.host, l.session, p.created_at, l.pain, l.rollout, l.turn, l.key);
      }
      for (const p of rows.painEvents) insertPain.run(p.id, p.session_id, p.source, p.score, p.reason ?? null, p.severity ?? null, p.origin ?? null, p.confidence ?? null, p.text ?? null, p.canonical_pain_id ?? null, p.runtime_task_id ?? null, p.host_kind ?? null, p.created_at);
      for (const o of rows.opportunities) insertOpp.run(o.opportunity_id, o.opportunity_schema_version, o.identity_key ?? null, o.host_kind, o.host_session_id ?? null, o.turn_id ?? null, o.native_tool_call_id ?? null, o.identity_status, o.identity_reason ?? null, o.tool_name, o.pre_received_at, o.pd_action, o.execution_state, o.execution_result, o.tool_call_rowid ?? null, o.correlation_rule_version, o.correlation_status, o.pain_state, o.pain_reference ?? null, o.close_state, o.close_evidence_kind ?? null, o.close_reason ?? null, o.behavior_classification, o.invalid_reason ?? null, o.created_at, o.updated_at);
      if (rows.environmentSnapshotsSql) {
        out.exec(rows.environmentSnapshotsSql);
        if (rows.environmentSnapshots.length > 0) {
          const cols = Object.keys(rows.environmentSnapshots[0]);
          const placeholders = cols.map(() => '?').join(', ');
          const insertEnv = out.prepare(`INSERT OR IGNORE INTO environment_snapshots (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`);
          for (const e of rows.environmentSnapshots) {
            insertEnv.run(...cols.map((c) => e[c] ?? null));
          }
        }
      }
    })();
  } finally {
    out.close();
  }
}

function createMinimalStateSliceDb(targetDbPath, stateSlice) {
  // A replay needs the runtime's real baseline, including constraints, indexes
  // and schema_version. Seed only the selected rows, never the whole source DB.
  if (stateSlice.versioned) {
    const { SqliteConnection } = require('@principles/core/runtime');
    const scratch = fs.mkdtempSync(path.join(path.dirname(targetDbPath), 'schema-'));
    const connection = new SqliteConnection({workspaceDir: scratch, bootstrapIfMissing:true});
    try {
      const db = connection.getDb();
      if (db.prepare('SELECT MAX(version) AS version FROM schema_version').get().version !== stateSlice.version)
        throw structuredError('state_schema_mismatch', 'use the same runtime version as the source workspace');
      db.prepare('VACUUM INTO ?').run(targetDbPath);
    } finally {
      connection.close();
      fs.rmSync(scratch, {recursive:true,force:true});
    }
  }
  const out = new Database(targetDbPath);
  try {
    out.transaction(() => {
      for (const tableName of ['tasks', 'runs', 'pi_artifacts']) {
        const spec = stateSlice.tables[tableName];
        if (!spec || !spec.createSql) continue;
        if (!stateSlice.versioned) out.exec(spec.createSql);
        if (spec.rows.length === 0) continue;
        const cols = Object.keys(spec.rows[0]);
        const placeholders = cols.map(() => '?').join(', ');
        const insert = out.prepare(
          `INSERT INTO ${tableName} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`,
        );
        for (const row of spec.rows) {
          insert.run(...cols.map((c) => row[c] ?? null));
        }
      }
    })();
  } finally {
    out.close();
  }
}

export function exportEventSlice(params) {
  const {
    workspaceDir,
    outRoot,
    d6DecisionPath,
    revocationsPath = DEFAULT_REVOCATION_REGISTRY_PATH,
    datasetVersion: requestedVersion,
    seedVersion = 'pd-lab-control-v1',
    controlRate = DEFAULT_CONTROL_RATE,
    ttlDays = DEFAULT_TTL_DAYS,
    maxBytes = DEFAULT_MAX_SLICE_ROOT_BYTES,
    minFreeBytes = MIN_FREE_DISK_BYTES,
    now = new Date(),
  } = params;

  const pruneResult = pruneRevokedOrExpiredVersions(outRoot, revocationsPath, now);
  const d6 = loadAndVerifyD6({ d6Path: d6DecisionPath, revocationsPath, ttlDays, now });
  fs.mkdirSync(outRoot, { recursive: true });
  if (d6.revoked) {
    throw structuredError('d6_decision_revoked', 'issue a new D6 authorization; revoked slices were pruned', {
      decisionId: d6.decisionId,
      prunedCount: pruneResult.pruned.length,
    });
  }

  // Quota protection (EP-03 / ERR-187).
  const currentUsedBytes = directorySizeBytes(outRoot);
  if (currentUsedBytes >= maxBytes) {
    throw structuredError('slice_quota_exceeded', 'prune expired slices or increase --max-bytes before exporting', {
      currentUsedBytes,
      maxBytes,
    });
  }
  try {
    const stat = fs.statfsSync(outRoot);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    if (freeBytes < minFreeBytes) {
      throw structuredError('insufficient_disk_space', 'free disk space before exporting new slices', {
        freeBytes,
        minFreeBytes,
      });
    }
  } catch (error) {
    if (error?.reason === 'insufficient_disk_space') throw error;
    // Ignore statfs unavailability on exotic filesystems.
  }

  const trajPath = path.join(workspaceDir, '.state', 'trajectory.db');
  const statePath = path.join(workspaceDir, '.pd', 'state.db');
  const ledgerPath = path.join(workspaceDir, '.state', 'principle_training_state.json');
  if (!fs.existsSync(trajPath)) {
    throw structuredError('source_trajectory_db_missing', 'verify --workspace contains .state/trajectory.db');
  }

  const trajDb = new Database(trajPath, { readonly: true, fileMustExist: true });
  let stateDb = null;
  let stateConnection = null;
  let rows;
  let ledgerStatus;
  let ledgerBytes = null;
  let handoff = [];
  const warnings = [...pruneResult.warnings];
  let stateSlice = { present: false, tables: { tasks: null, runs: null, pi_artifacts: null } };
  const blobEntries = [];
  try {
    // Keep all trajectory reads, including the handoff, on this WAL snapshot.
    trajDb.exec('BEGIN');
    const painEvents = trajDb.prepare('SELECT * FROM pain_events ORDER BY id ASC').all();
    painEvents.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
    const allOpportunities = trajDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='observation_opportunities'").get()
      ? trajDb.prepare('SELECT * FROM observation_opportunities ORDER BY pre_received_at ASC, opportunity_id ASC').all()
      : [];
    const painSessionIds = new Set(painEvents.map((p) => p.session_id).filter(Boolean));
    // Truncate each pain session at its earliest (primary) pain t2 boundary so
    // primary events never see future turns after their own trigger instant.
    const painCutoffs = new Map();
    for (const p of painEvents) {
      const prev = painCutoffs.get(p.session_id);
      if (!prev || Date.parse(p.created_at) < Date.parse(prev)) painCutoffs.set(p.session_id, String(p.created_at));
    }

    const controlCandidates = allOpportunities.filter((o) => !painSessionIds.has(o.host_session_id));
    const selectedControls = [];
    const rejectedControls = [];
    for (const opp of controlCandidates) {
      const key = opp.opportunity_id ?? opp.identity_key ?? '';
      if (deterministicControlSelected(seedVersion, key, controlRate)) selectedControls.push(opp);
      else rejectedControls.push(key);
    }

    // Negative-control sessions must also be truncated at their selected
    // opportunity boundary (earliest pre_received_at) to prevent future leakage.
    const controlCutoffs = new Map();
    for (const opp of selectedControls) {
      const sid = opp.host_session_id;
      if (!sid) continue;
      const boundary = String(opp.pre_received_at ?? opp.created_at ?? '');
      if (!boundary) continue;
      const prev = controlCutoffs.get(sid);
      if (!prev || Date.parse(boundary) < Date.parse(prev)) controlCutoffs.set(sid, boundary);
    }

    // Pain and control sessions are disjoint; bind both to their first event.
    const sessionCutoffs = new Map([...controlCutoffs, ...painCutoffs]);
    const includedSessions = new Set([...painSessionIds, ...selectedControls.map((o) => o.host_session_id).filter(Boolean)]);
    const sessions = includedSessions.size > 0
      ? trajDb.prepare(`SELECT * FROM sessions WHERE session_id IN (${[...includedSessions].map(() => '?').join(',')}) ORDER BY session_id ASC`).all(...includedSessions)
      : [];

    // Bind the original session metadata for immutable version conflict
    // detection without exposing later timestamps as replay input.
    const sourceSessionDigest = sha256Tag(canonicalJson(sessions.map(s => [s.session_id, s.started_at, s.updated_at])));
    // sessions in a logical slice contains only identity and the two
    // boundary timestamps. The primary pain itself is a visible event.
    // Never project arbitrary mutable session payloads this way.
    for (const session of sessions) {
      const cutoff = sessionCutoffs.get(session.session_id);
      if (cutoff && Date.parse(session.started_at) <= Date.parse(cutoff)
        && Date.parse(session.updated_at) > Date.parse(cutoff)) {
        session.updated_at = cutoff;
        warnings.push(painCutoffs.has(session.session_id)
          ? 'session_end_projected_to_primary_pain' : 'session_end_projected_to_control_opportunity');
      }
    }

    const nativePrefixes = [];
    const late = recoveryVisibility(workspaceDir, sessionCutoffs, warnings);
    const userTurns = [];
    const assistantTurns = [];
    const toolCalls = [];
    for (const sid of [...includedSessions].sort()) {
      const cutoff = sessionCutoffs.get(sid) ?? null;
      const uRows = cutoff
        ? trajDb.prepare('SELECT * FROM user_turns WHERE session_id = ? ORDER BY turn_index ASC, id ASC').all(sid).filter((r) => Date.parse(r.created_at) <= Date.parse(cutoff))
          .filter(row => visibleAtCapture(late, 'user', row, warnings))
        : trajDb.prepare('SELECT * FROM user_turns WHERE session_id = ? ORDER BY turn_index ASC, id ASC').all(sid);
      const aRows = cutoff
        ? trajDb.prepare('SELECT * FROM assistant_turns WHERE session_id = ? ORDER BY id ASC').all(sid).filter((r) => Date.parse(r.created_at) <= Date.parse(cutoff))
          .filter(row => visibleAtCapture(late, 'assistant', row, warnings))
        : trajDb.prepare('SELECT * FROM assistant_turns WHERE session_id = ? ORDER BY id ASC').all(sid);
      const tRows = cutoff
        ? trajDb.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY id ASC').all(sid).filter((r) => Date.parse(r.created_at) <= Date.parse(cutoff))
        : trajDb.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY id ASC').all(sid);
      const pains = painEvents.filter(p => p.session_id === sid);
      if (pains.some(p => ['codex','workbuddy'].includes(p.host_kind))) {
        const prefix = nativePrefix(trajDb, pains, sid, tRows, cutoff);
        if (prefix) {
          nativePrefixes.push(prefix);
          // Session metadata for a logical prefix comes only from its visible events.
          const existing = sessions.findIndex(s => s.session_id === sid);
          if (existing >= 0) sessions.splice(existing, 1);
          sessions.push({session_id:sid, started_at:prefix.started, updated_at:prefix.events.at(-1).observed_at});
          userTurns.push(...prefix.users);
          assistantTurns.push(...prefix.assistants);
          toolCalls.push(...prefix.matchedTools);
        } else warnings.push(`native_prefix_excluded:${pains[0].nativeGap}`);
        continue;
      }
      userTurns.push(...uRows);
      assistantTurns.push(...aRows);
      toolCalls.push(...tRows);
    }

    const selectedOppIds = new Set(selectedControls.map((o) => o.opportunity_id));
    const opportunities = allOpportunities.filter((o) => painSessionIds.has(o.host_session_id) || selectedOppIds.has(o.opportunity_id));
    const exportedOppIds = new Set(opportunities.map((o) => o.opportunity_id));

    // Export related environment_snapshots (SPEC §4.2) when present in trajectory.db.
    let environmentSnapshotsSql = null;
    let environmentSnapshots = [];
    const envTableRow = trajDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='environment_snapshots'").get();
    if (envTableRow && typeof envTableRow.sql === 'string') {
      environmentSnapshotsSql = envTableRow.sql;
      const allEnvRows = trajDb.prepare('SELECT * FROM environment_snapshots').all();
      environmentSnapshots = allEnvRows.filter((e) => {
        if (typeof e.opportunity_id === 'string' && exportedOppIds.has(e.opportunity_id)) return true;
        if (typeof e.session_id === 'string' && includedSessions.has(e.session_id)) return true;
        return false;
      });
    }

    rows = { sourceSessionDigest, sessions, nativePrefixes, userTurns, assistantTurns, toolCalls, painEvents, opportunities, environmentSnapshotsSql, environmentSnapshots, controlStats: { totalCandidates: controlCandidates.length, selectedCount: selectedControls.length, rejectedCount: rejectedControls.length, seedVersion, controlRate } };

    // Export referenced blobs from .state/blobs/ for exported turns.
    const blobsDir = path.join(workspaceDir, '.state', 'blobs');
    const seenBlobRefs = new Set();
    for (const row of [...userTurns, ...assistantTurns]) {
      const ref = typeof row.blob_ref === 'string' ? row.blob_ref.trim() : '';
      if (!ref || seenBlobRefs.has(ref) || !BLOB_REF_RE.test(ref)) continue;
      seenBlobRefs.add(ref);
      const blobPath = path.join(blobsDir, ref);
      if (fs.existsSync(blobPath) && fs.statSync(blobPath).isFile()) {
        const bytes = fs.readFileSync(blobPath);
        blobEntries.push({ blobRef: ref, sha256: sha256Hex(bytes), bytes });
      }
    }
    blobEntries.sort((a, b) => a.blobRef.localeCompare(b.blobRef));

    // Export related tasks, runs, and pi_artifacts from state.db (SPEC §4.2).
    if (fs.existsSync(statePath)) {
      stateDb = new Database(statePath, { readonly: true, fileMustExist: true });
      const versioned = Boolean(stateDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'").get());
      if (versioned) {
        // Reuse the production connection so ledger reads keep their baseline checks
        // and share the same state snapshot as tasks, runs and artifacts.
        stateDb.close();
        stateDb = null;
        const { SqliteConnection } = require('@principles/core/runtime');
        stateConnection = new SqliteConnection({ workspaceDir, readonly: true });
        stateDb = stateConnection.getDb();
      }
      stateDb.exec('BEGIN');
      const tableSql = (name) => {
        const r = stateDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?").get(name);
        return r && typeof r.sql === 'string' ? r.sql : null;
      };
      const tasksSql = tableSql('tasks');
      const runsSql = tableSql('runs');
      const artifactsSql = tableSql('pi_artifacts');
      const painTaskIds = new Set(painEvents.map((p) => p.runtime_task_id).filter((v) => typeof v === 'string' && v.length > 0));
      const painInputRefs = new Set([
        ...painEvents.map((p) => p.canonical_pain_id).filter((v) => typeof v === 'string' && v.length > 0),
        ...painEvents.map((p) => `pain_events:${p.id}`),
      ]);
      let exportedTasks = [];
      if (tasksSql) {
        const allTasks = stateDb.prepare('SELECT * FROM tasks ORDER BY created_at ASC, task_id ASC').all();
        const matchedIds = new Set();
        for (const t of allTasks) {
          const matchesDirect = painTaskIds.has(t.task_id) || (typeof t.input_ref === 'string' && painInputRefs.has(t.input_ref));
          let matchesSession = false;
          if (!matchesDirect && typeof t.diagnostic_json === 'string') {
            try {
              const diagnostic = JSON.parse(t.diagnostic_json);
              matchesSession = painInputRefs.has(diagnostic?.sourcePainId) || includedSessions.has(diagnostic?.sessionId);
            } catch { warnings.push('invalid_task_diagnostic'); }
          }
          if (matchesDirect || matchesSession) matchedIds.add(t.task_id);
        }
        let grew = true;
        while (grew) {
          grew = false;
          for (const t of allTasks) {
            if (!matchedIds.has(t.task_id) && typeof t.input_ref === 'string' && matchedIds.has(t.input_ref)) {
              matchedIds.add(t.task_id);
              grew = true;
            }
          }
        }
        exportedTasks = allTasks.filter((t) => matchedIds.has(t.task_id));
      }
      const exportedTaskIdSet = new Set(exportedTasks.map((t) => t.task_id));
      let exportedRuns = [];
      if (runsSql && exportedTaskIdSet.size > 0) {
        exportedRuns = stateDb.prepare(
          `SELECT * FROM runs WHERE task_id IN (${[...exportedTaskIdSet].map(() => '?').join(',')}) ORDER BY started_at ASC, run_id ASC`,
        ).all(...exportedTaskIdSet);
      }
      let exportedArtifacts = [];
      if (artifactsSql && exportedTaskIdSet.size > 0) {
        exportedArtifacts = stateDb.prepare(
          `SELECT * FROM pi_artifacts WHERE source_task_id IN (${[...exportedTaskIdSet].map(() => '?').join(',')}) ORDER BY created_at ASC, artifact_id ASC`,
        ).all(...exportedTaskIdSet);
      }
      stateSlice = {
        present: true,
        versioned: Boolean(tableSql('schema_version')),
        version: tableSql('schema_version') ? stateDb.prepare('SELECT MAX(version) AS version FROM schema_version').get().version : null,
        tables: {
          tasks: tasksSql ? { createSql: tasksSql, rows: exportedTasks } : null,
          runs: runsSql ? { createSql: runsSql, rows: exportedRuns } : null,
          pi_artifacts: artifactsSql ? { createSql: artifactsSql, rows: exportedArtifacts } : null,
        },
      };
    }
    if (stateSlice.versioned) {
      const { buildDatasetHandoffSnapshotFromTransactions } = require('../../../packages/pd-console/dist/server/models/DatasetHandoffModel.js');
      const snapshot = buildDatasetHandoffSnapshotFromTransactions(workspaceDir, { trajectory: trajDb, stateConnection }, now);
      if (snapshot.generatedAt.includes('#handoff_invalid') || snapshot.rows.length !== painEvents.filter(p => p.canonical_pain_id).length) throw structuredError('handoff_invalid', 'inspect source identity and timestamps');
      const exportedIds = new Set(painEvents.map(p => p.canonical_pain_id));
      handoff = snapshot.rows.filter(row => exportedIds.has(row.canonicalPainId));
      if (handoff.some(row => row.drillMarker)) throw structuredError('test_contamination', 'exclude drill data from real exports');
    }
    if (fs.existsSync(ledgerPath)) {
      ledgerBytes = fs.readFileSync(ledgerPath);
      ledgerStatus = { status: 'CAPTURED', path: '.state/principle_training_state.json', sha256: sha256Tag(ledgerBytes) };
    } else {
      ledgerStatus = { status: 'ABSENT_AT_SOURCE', path: '.state/principle_training_state.json', sha256: null };
    }
  } finally {
    try { trajDb.close(); } catch { /* ignore */ }
    try {
      if (stateConnection) stateConnection.close();
      else stateDb?.close();
    } catch { /* ignore */ }
  }

  // Group strictly by mechanical session key (same session = same source group).
  const groups = {};
  const rationales = {};
  const sessionToGroup = new Map();
  const ledgerEvents = [];
  const primaryByGroup = new Set();

  for (const p of rows.painEvents) {
    const caseId = `case_pain_${p.id}`;
    const sid = p.session_id || `orphan_${p.id}`;
    let groupId = sessionToGroup.get(sid);
    if (!groupId) {
      groupId = `grp_${sha256Hex(sid).slice(0, 12)}`;
      sessionToGroup.set(sid, groupId);
    }
    groups[caseId] = groupId;
    rationales[groupId] = 'mechanical_session_id';
    const isPrimary = !primaryByGroup.has(groupId);
    primaryByGroup.add(groupId);
    ledgerEvents.push({
      caseId,
      sourceGroupId: groupId,
      isPrimaryEvent: isPrimary,
      eventKind: 'pain',
      hostKind: p.host_kind ?? 'unknown',
      triggerBoundaryAnchor: { sessionId: sid, triggeredAt: String(p.created_at) },
      painRef: p.canonical_pain_id ?? `pain_events:${p.id}`,
      dedupKey: `session:${sid}`,
      completeness: 'PENDING_PROBE',
    });
  }

  // Include exported turn/tool/state/blob content digests so any change to
  // conversation turns, state rows, or blobs produces a distinct semanticDigest
  // and never collides with an earlier immutable version directory.
  const contentDigest = sha256Tag(canonicalJson({
    nativePrefixes: rows.nativePrefixes,
    sourceSessionDigest: rows.sourceSessionDigest,
    sessions: rows.sessions,
    userTurns: rows.userTurns,
    assistantTurns: rows.assistantTurns,
    toolCalls: rows.toolCalls,
    painEvents: rows.painEvents,
    handoff,
    opportunities: rows.opportunities,
    environmentSnapshots: rows.environmentSnapshots,
    stateSchemaVersion: stateSlice.version ?? null,
    stateTasks: stateSlice.tables.tasks?.rows ?? [],
    stateRuns: stateSlice.tables.runs?.rows ?? [],
    stateArtifacts: stateSlice.tables.pi_artifacts?.rows ?? [],
    blobs: blobEntries.map((b) => ({ blobRef: b.blobRef, sha256: b.sha256 })),
  }));

  const semanticPayload = {
    schemaVersion: DATASET_MANIFEST_SCHEMA,
    groups,
    rationales,
    events: ledgerEvents.map((e) => ({
      caseId: e.caseId,
      sourceGroupId: e.sourceGroupId,
      isPrimaryEvent: e.isPrimaryEvent,
      hostKind: e.hostKind,
      triggerBoundaryAnchor: e.triggerBoundaryAnchor,
    })),
    controlStats: rows.controlStats,
    contentDigest,
    ledgerSha256: ledgerStatus.sha256,
    ledgerStatus: ledgerStatus.status,
  };
  const semanticDigest = sha256Tag(canonicalJson(semanticPayload));
  const datasetVersion = requestedVersion && SAFE_ID_RE.test(requestedVersion)
    ? requestedVersion
    : `slice-${semanticDigest.slice(7, 19)}`;

  const versionsDir = path.join(outRoot, 'versions');
  const stagingRoot = path.join(outRoot, '.staging');
  fs.mkdirSync(versionsDir, { recursive: true });
  fs.mkdirSync(stagingRoot, { recursive: true });

  const targetDir = path.join(versionsDir, datasetVersion);
  const stagingDir = path.join(stagingRoot, `${datasetVersion}.${process.pid}.${Date.now()}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  const checkStagedQuota = () => {
    if (directorySizeBytes(outRoot) > maxBytes) {
      throw structuredError('slice_quota_exceeded', 'staged slice exceeds configured quota');
    }
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(outRoot);
      if (Number(stat.bavail) * Number(stat.bsize) < minFreeBytes) {
        throw structuredError('insufficient_disk_space', 'staged slice would leave insufficient free space');
      }
    }
  };
  try {
    const sliceDbPath = path.join(stagingDir, 'trajectory.db');
    createMinimalTrajectorySliceDb(sliceDbPath, rows);
    checkStagedQuota();
    const sliceDbSha256 = sha256Hex(fs.readFileSync(sliceDbPath));

    let stateDbComponent = null;
    if (stateSlice.present) {
      const stateSliceDbPath = path.join(stagingDir, 'state.db');
      createMinimalStateSliceDb(stateSliceDbPath, stateSlice);
      checkStagedQuota();
      stateDbComponent = {
        file: 'state.db',
        sha256: sha256Hex(fs.readFileSync(stateSliceDbPath)),
        counts: {
          tasks: stateSlice.tables.tasks?.rows.length ?? 0,
          runs: stateSlice.tables.runs?.rows.length ?? 0,
          pi_artifacts: stateSlice.tables.pi_artifacts?.rows.length ?? 0,
        },
      };
    }

    let blobStoreComponent = null;
    if (blobEntries.length > 0) {
      const outBlobsDir = path.join(stagingDir, 'blobs');
      fs.mkdirSync(outBlobsDir, { recursive: true });
      const manifestEntries = {};
      for (const entry of blobEntries) {
        fs.writeFileSync(path.join(outBlobsDir, entry.blobRef), entry.bytes);
        checkStagedQuota();
        manifestEntries[entry.blobRef] = { sha256: entry.sha256, bytes: entry.bytes.length };
      }
      const blobManifestPath = path.join(outBlobsDir, 'manifest.json');
      fs.writeFileSync(blobManifestPath, `${JSON.stringify({ schemaVersion: 'pd-lab-blob-manifest.v1', entries: manifestEntries }, null, 2)}\n`, 'utf8');
      blobStoreComponent = {
        manifestPath: 'blobs/manifest.json',
        manifestSha256: sha256Hex(fs.readFileSync(blobManifestPath)),
        count: blobEntries.length,
      };
    }

    if (ledgerBytes !== null) {
      fs.writeFileSync(path.join(stagingDir, 'principle_training_state.json'), ledgerBytes);
    }

    const sourceGroupsDigest = sourceGroupsDigestOf(groups, rationales);
    const datasetDoc = {
      schema: 'pd-lab-dataset.v1',
      handoff,
      datasetVersion,
      semanticDigest,
      samples: rows.painEvents.map((p) => ({
        experimentPainId: `case_pain_${p.id}`,
        painEvent: { id: p.id, session_id: p.session_id, created_at: p.created_at,
          host_kind: p.host_kind, source: p.source, score: p.score, reason: p.reason, text: p.text,
          canonical_pain_id: p.canonical_pain_id, nativeLineage: p.nativeLineage, nativeGap: p.nativeGap },
        caseId: `case_pain_${p.id}`,
        sessionIdDigest: sha256Hex(String(p.session_id ?? '')).slice(0, 16),
        hostKind: p.host_kind ?? 'unknown',
        createdAt: String(p.created_at),
      })),
    };
    const datasetBytes = Buffer.from(`${JSON.stringify(datasetDoc, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(stagingDir, 'dataset.json'), datasetBytes);
    // File-byte SHA-256 of dataset.json so admission-probe.mjs D6 & source-groups binding match byte-exact.
    const datasetSha256 = sha256Hex(datasetBytes);

    const uniqueGroupIds = [...new Set(Object.values(groups))].sort();
    const splits = {};
    let devGroupCount = 0;
    let holdoutGroupCount = 0;
    for (const gid of uniqueGroupIds) {
      const bucket = uniqueGroupIds.length < 2
        ? 'dev'
        : (Number.parseInt(sha256Hex(`split:v1:${gid}`).slice(0, 8), 16) % 5 === 0 ? 'holdout' : 'dev');
      splits[gid] = bucket;
      if (bucket === 'holdout') holdoutGroupCount += 1;
      else devGroupCount += 1;
    }
    const sourceGroupsDoc = {
      schema: 'pd-lab-source-groups.v1',
      datasetSha256,
      groups,
      rationales,
      splits,
      digest: sourceGroupsDigest,
    };
    fs.writeFileSync(path.join(stagingDir, 'source-groups.json'), `${JSON.stringify(sourceGroupsDoc, null, 2)}\n`, 'utf8');

    const eventLedgerDoc = {
      schemaVersion: EVENT_LEDGER_SCHEMA,
      datasetVersion,
      semanticDigest,
      datasetSha256,
      events: ledgerEvents,
      controlSampling: rows.controlStats,
    };
    fs.writeFileSync(path.join(stagingDir, 'event-ledger.json'), `${JSON.stringify(eventLedgerDoc, null, 2)}\n`, 'utf8');

    const referenceCardsDoc = {
      schemaVersion: REFERENCE_CARDS_SCHEMA,
      datasetVersion,
      status: 'UNRESOLVED',
      cards: {},
    };
    fs.writeFileSync(path.join(stagingDir, 'reference-cards.json'), `${JSON.stringify(referenceCardsDoc, null, 2)}\n`, 'utf8');

    const snapshotManifestDoc = {
      schema: SNAPSHOT_MANIFEST_SCHEMA,
      snapshotId: datasetVersion,
      capturedAt: now.toISOString(),
      // A logical slice copies available blobs, but does not prove a D3
      // full-fidelity cross-database capture. Do not promote it to that mode.
      fidelityMode: 'DB_ONLY',
      consistencyStatus: 'CONSISTENCY_UNPROVEN',
      components: {
        trajectoryDb: { status: 'CAPTURED', path: 'trajectory.db', sha256: sliceDbSha256, wal: 'ABSENT' },
        stateDb: stateDbComponent ? { status: 'CAPTURED', path: 'state.db', sha256: stateDbComponent.sha256 }
          : { status: 'NOT_CAPTURED', reason: 'state_db_absent_at_source' },
        blobStore: { status: 'NOT_CAPTURED', reason: 'logical_slice_not_full_fidelity_capture' },
      },
      archivedBlobs: blobStoreComponent,
      d6DecisionId: d6.decisionId,
    };
    fs.writeFileSync(path.join(stagingDir, 'snapshot-manifest.json'), `${JSON.stringify(snapshotManifestDoc, null, 2)}\n`, 'utf8');

    const sliceManifestDoc = {
      schemaVersion: SLICE_MANIFEST_SCHEMA,
      datasetVersion,
      semanticDigest,
      datasetSha256,
      snapshotManifestSha256: sha256Tag(fs.readFileSync(path.join(stagingDir, 'snapshot-manifest.json'))),
      sourceGroupsDigest,
      ledger: ledgerStatus,
      d6DecisionId: d6.decisionId,
      d6Sha256: d6.d6Sha256,
      expiresAt: d6.expiresAt,
      counts: {
        sessions: rows.sessions.length,
        painEvents: rows.painEvents.length,
        sourceGroups: uniqueGroupIds.length,
        environmentSnapshots: rows.environmentSnapshots.length,
        controlSelected: rows.controlStats.selectedCount,
        controlRejected: rows.controlStats.rejectedCount,
        stateTasks: stateDbComponent?.counts.tasks ?? 0,
        stateRuns: stateDbComponent?.counts.runs ?? 0,
        stateArtifacts: stateDbComponent?.counts.pi_artifacts ?? 0,
        blobs: blobStoreComponent?.count ?? 0,
      },
    };
    fs.writeFileSync(path.join(stagingDir, 'slice-manifest.json'), `${JSON.stringify(sliceManifestDoc, null, 2)}\n`, 'utf8');

    let parentVersion = null;
    const existingCurrentPath = path.join(outRoot, 'current.json');
    if (fs.existsSync(existingCurrentPath)) {
      try {
        const prevCurrent = JSON.parse(fs.readFileSync(existingCurrentPath, 'utf8'));
        if (typeof prevCurrent?.activeVersion === 'string' && prevCurrent.activeVersion !== datasetVersion) {
          parentVersion = prevCurrent.activeVersion;
        }
      } catch {
        parentVersion = null;
      }
    }
    const eventTimestamps = rows.painEvents.map((p) => String(p.created_at)).filter(Boolean).sort();
    const collectionWindow = eventTimestamps.length > 0
      ? { earliestAt: eventTimestamps[0], latestAt: eventTimestamps[eventTimestamps.length - 1] }
      : { earliestAt: null, latestAt: null };

    const datasetManifestDoc = {
      schemaVersion: DATASET_MANIFEST_SCHEMA,
      datasetVersion,
      parentVersion,
      semanticDigest,
      datasetSha256,
      collectionWindow,
      publishedAt: now.toISOString(),
      d6DecisionId: d6.decisionId,
      expiresAt: d6.expiresAt,
      sourceGroupCount: uniqueGroupIds.length,
      splitCounts: { dev: devGroupCount, holdout: holdoutGroupCount },
      painEventCount: rows.painEvents.length,
      environmentSnapshotCount: rows.environmentSnapshots.length,
      controlSampling: rows.controlStats,
      ledger: ledgerStatus,
    };
    fs.writeFileSync(path.join(stagingDir, 'dataset-manifest.json'), `${JSON.stringify(datasetManifestDoc, null, 2)}\n`, 'utf8');

    checkStagedQuota();

    // Immutable version dir: never overwrite an existing directory (Windows-safe).
    // Fail-closed if the same version id already exists with different content.
    let publishedManifest = datasetManifestDoc;
    if (!fs.existsSync(targetDir)) {
      fs.renameSync(stagingDir, targetDir);
    } else {
      let existingSemanticDigest = null;
      try {
        const existingManifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'dataset-manifest.json'), 'utf8'));
        const existingSlice = JSON.parse(fs.readFileSync(path.join(targetDir, 'slice-manifest.json'), 'utf8'));
        if (existingManifest.datasetSha256 === datasetSha256
            && sha256Hex(fs.readFileSync(path.join(targetDir, 'dataset.json'))) === datasetSha256
            && existingSlice.d6Sha256 === d6.d6Sha256
            && existingManifest.d6DecisionId === d6.decisionId) {
          existingSemanticDigest = existingManifest.semanticDigest ?? null;
          publishedManifest = existingManifest;
        }
      } catch {
        existingSemanticDigest = null;
      }
      if (existingSemanticDigest !== semanticDigest) {
        throw structuredError(
          'immutable_version_conflict',
          'omit --dataset-version or supply a fresh version id; existing immutable version has different content',
          { datasetVersion, existingSemanticDigest, semanticDigest },
        );
      }
      safeRmDir(stagingDir, warnings);
    }

    const currentPointer = {
      activeVersion: datasetVersion,
      semanticDigest,
      datasetSha256,
      manifestSha256: sha256Tag(fs.readFileSync(path.join(targetDir, 'dataset-manifest.json'))),
      d6DecisionId: d6.decisionId,
      expiresAt: publishedManifest.expiresAt,
      publishedAt: publishedManifest.publishedAt,
    };
    atomicWriteJson(path.join(outRoot, 'current.json'), currentPointer);

    // Return redacted summary only (no raw text, no absolute workspace path, no reversible ids).
    return {
      ok: true,
      datasetVersion,
      semanticDigest,
      datasetSha256,
      sourceGroupCount: new Set(Object.values(groups)).size,
      painEventCount: rows.painEvents.length,
      controlSelected: rows.controlStats.selectedCount,
      stateExported: stateDbComponent !== null,
      stateCounts: stateDbComponent?.counts ?? { tasks: 0, runs: 0, pi_artifacts: 0 },
      blobCount: blobStoreComponent?.count ?? 0,
      ledgerStatus: ledgerStatus.status,
      expiresAt: publishedManifest.expiresAt,
      prunedCount: pruneResult.pruned.length,
      warnings,
    };
  } catch (error) {
    safeRmDir(stagingDir, warnings);
    throw error;
  }
}

function isDirectCliRun() {
  return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(THIS_FILE);
}

if (isDirectCliRun()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const summary = exportEventSlice({
      workspaceDir: path.resolve(opts.workspace),
      outRoot: path.resolve(opts['out-root']),
      d6DecisionPath: opts['d6-decision'] ? path.resolve(opts['d6-decision']) : null,
      revocationsPath: opts.revocations ? path.resolve(opts.revocations) : DEFAULT_REVOCATION_REGISTRY_PATH,
      datasetVersion: opts['dataset-version'],
      seedVersion: opts['seed-version'] ?? 'pd-lab-control-v1',
      controlRate: opts['control-rate'] !== undefined ? Number(opts['control-rate']) : DEFAULT_CONTROL_RATE,
      ttlDays: opts['ttl-days'] !== undefined ? Number(opts['ttl-days']) : DEFAULT_TTL_DAYS,
      maxBytes: opts['max-bytes'] !== undefined ? Number(opts['max-bytes']) : DEFAULT_MAX_SLICE_ROOT_BYTES,
    });
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } catch (error) {
    const payload = {
      ok: false,
      reason: error?.reason ?? 'export_failed',
      nextAction: error?.nextAction ?? 'inspect stderr and inputs',
      message: error instanceof Error ? error.message : String(error),
    };
    process.stderr.write(`${JSON.stringify(payload)}\n${USAGE}\n`);
    process.exit(error?.exitCode ?? 1);
  }
}
