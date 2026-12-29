#!/usr/bin/env node
import { closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const USAGE = 'usage: node historical-lineage-audit.mjs --snapshot <dir> --out <dir> [--inventory <file>] [--dataset <file>] [--admission-report <file>] [--allow-legacy-baseline state=003,trajectory=2]';
const REPORT_SCHEMA = 'pd-historical-lineage-audit.v1';
const SNAPSHOT_SCHEMA = 'pd-lab-snapshot.v1';
const BLOB_SCHEMA = 'pd-lab-blob-manifest.v1';
const FIDELITY_MODES = new Set(['FULL_FIDELITY', 'DB_ONLY']);
const CONSISTENCY_STATES = new Set(['CONSISTENT_WITHIN_WINDOW', 'PARTIAL_CONSISTENCY', 'CONSISTENCY_UNPROVEN']);
const SHA256_RE = /^[0-9a-f]{64}$/;
const VALID_HOSTS = new Set(['openclaw', 'codex', 'workbuddy']);
const CATEGORIES = new Set(['People', 'Design', 'Assumption', 'Tooling']);
const LEGACY_OVERRIDE = 'state=003,trajectory=2';
const BLOB_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ENVIRONMENT_CAPTURE_SCHEMA = 'pd-environment-snapshot.v1';
const ENVIRONMENT_CAPTURE_SCHEMAS = new Set(['pd-environment-snapshot.v1', 'pd-environment-snapshot.v2']);
export const DIAGNOSTIC_FAILURE_CATEGORIES = Object.freeze([
  'MODEL_FABRICATED',
  'TRUNCATION_OMISSION',
  'FORMAT_DRIFT',
  'MAPPING_ERROR',
  'INPUT_UNRECOVERABLE',
  'RATE_LIMITED',
  'EXECUTION_ERROR',
]);
const INLINE_CONTENT_PRESENT = 'INLINE_CONTENT_PRESENT';
const BLOB_CONTENT_VERIFIED = 'BLOB_CONTENT_VERIFIED';
const BLOB_REFERENCE_UNVERIFIED = 'BLOB_REFERENCE_UNVERIFIED';
const BLOB_MISSING = 'BLOB_MISSING';
const CONTENT_MISSING = 'CONTENT_MISSING';

class AuditFailure extends Error {
  constructor(reason, detail = {}, exitCode = 1) {
    super(reason);
    this.reason = reason;
    this.detail = detail;
    this.exitCode = exitCode;
  }
}
function fail(reason, detail = {}, exitCode = 1) { throw new AuditFailure(reason, detail, exitCode); }
function usageError(message) {
  console.error(JSON.stringify({ ok: false, reason: 'usage_error', detail: message, usage: USAGE }));
  process.exit(2);
}
function parseArgs(argv) {
  const args = { snapshot: null, out: null, inventory: null, dataset: null, admissionReport: null, allowLegacyBaseline: null };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const name = key.replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!key.startsWith('--') || !Object.hasOwn(args, name)) usageError(`unknown flag ${key}`);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) usageError(`missing value for ${key}`);
    args[name] = value;
    i += 1;
  }
  if (!args.snapshot || !args.out) usageError('--snapshot and --out are required');
  if (args.allowLegacyBaseline !== null && args.allowLegacyBaseline !== LEGACY_OVERRIDE) usageError(`--allow-legacy-baseline must be exactly ${LEGACY_OVERRIDE}`);
  return args;
}

const sha256Bytes = (buffer) => createHash('sha256').update(buffer).digest('hex');
const sha256File = (file) => sha256Bytes(readFileSync(file));
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;
function ms(value) { const t = Date.parse(value); return Number.isFinite(t) ? t : null; }
function readJsonInput(label, file) {
  if (!existsSync(file)) fail('input_file_missing', { input: label, file });
  let parsed;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { fail('input_invalid_json', { input: label, file, cause: String(error?.message ?? error).slice(0, 120) }); }
  if (!isObject(parsed)) fail('input_invalid_schema', { input: label, file, detail: 'top-level JSON value must be an object' });
  return parsed;
}
function tableExists(db, name) { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
function columns(db, table) { return new Set(db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map((row) => row.name)); }
function count(db, table) { return tableExists(db, table) ? db.prepare(`SELECT COUNT(*) AS c FROM ${JSON.stringify(table)}`).get().c : null; }
function parseJsonObject(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  try { const value = JSON.parse(text); return isObject(value) ? value : null; } catch { return null; }
}
function rowsStrictlyBefore(rows, sessionId, painTime, timeField = 'created_at') {
  const painMs = ms(painTime);
  return rows.filter((row) => row.session_id === sessionId && painMs !== null && ms(row[timeField]) !== null && ms(row[timeField]) < painMs);
}
function rowsSameInstant(rows, sessionId, painTime, timeField = 'created_at') {
  const painMs = ms(painTime);
  return rows.filter((row) => row.session_id === sessionId && painMs !== null && ms(row[timeField]) !== null && ms(row[timeField]) === painMs);
}
function statusCounts(items) {
  const counts = {};
  for (const item of items) counts[item.status] = (counts[item.status] ?? 0) + 1;
  return counts;
}
function hashGroup(kind, value) { return `${kind}-${createHash('sha256').update(String(value)).digest('hex').slice(0, 12)}`; }
function validHost(host) { return typeof host === 'string' && VALID_HOSTS.has(host); }
function maxVersion(versions) { return versions.length ? [...versions].sort().at(-1) : null; }

function resolveSnapshotLayout(input) {
  const inputPath = path.resolve(input);
  const directPair = existsSync(path.join(inputPath, 'state.db')) && existsSync(path.join(inputPath, 'trajectory.db'));
  const childDir = path.join(inputPath, 'snapshot');
  const childPair = existsSync(path.join(childDir, 'state.db')) && existsSync(path.join(childDir, 'trajectory.db'));
  if (directPair && childPair) fail('snapshot_layout_ambiguous', { input: inputPath, detail: 'both input and snapshot/ child contain a database pair' });
  if (!directPair && !childPair) fail('snapshot_layout_invalid', { input: inputPath, detail: 'expected a root containing snapshot/state.db and snapshot/trajectory.db, or direct input of that snapshot child' });
  if (childPair) {
    const reportPath = path.join(inputPath, 'snapshot-report.json');
    return { inputPath, inputKind: 'root', rootDir: inputPath, snapshotDir: childDir, reportPath: existsSync(reportPath) ? reportPath : null, misplacedReportPath: null };
  }
  const rootDir = path.dirname(inputPath);
  const reportPath = path.join(rootDir, 'snapshot-report.json');
  const childReportPath = path.join(inputPath, 'snapshot-report.json');
  if (existsSync(reportPath) && existsSync(childReportPath)) fail('snapshot_layout_ambiguous', { input: inputPath, detail: 'snapshot-report.json exists both in parent root and snapshot child' });
  return { inputPath, inputKind: 'snapshot-child', rootDir, snapshotDir: inputPath, reportPath: existsSync(reportPath) ? reportPath : null, misplacedReportPath: !existsSync(reportPath) && existsSync(childReportPath) ? childReportPath : null };
}

function validateSnapshotReport(file, inputHashes) {
  if (file === null) {
    return { raw: null, file: null, takenAt: null, consistencyStatus: null, bindingFindings: [], availability: 'UNAVAILABLE', problems: ['snapshot_report_missing'] };
  }
  let report = null;
  const problems = [];
  try {
    report = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    problems.push('invalid_json');
  }
  if (problems.length === 0 && !isObject(report)) problems.push('top_level_not_object');
  if (problems.length > 0) {
    return { raw: null, file, takenAt: null, consistencyStatus: null, bindingFindings: [], availability: 'INVALID', problems };
  }
  const takenAt = report.takenAt ?? report.capturedAt ?? report.finishedAt ?? null;
  if (!nonEmpty(takenAt) || ms(takenAt) === null) problems.push('missing_or_unparseable_taken_at');
  let consistencyStatus = null;
  if (isObject(report.consistency) && typeof report.consistency.status === 'string') {
    if (CONSISTENCY_STATES.has(report.consistency.status)) consistencyStatus = report.consistency.status;
    else problems.push('invalid_consistency_status');
  } else {
    problems.push('consistency_missing');
  }
  const bindingFindings = [];
  if (isObject(report.snapshots)) {
    for (const [key, hashKey] of [['state', 'stateDbSha256'], ['trajectory', 'trajectoryDbSha256']]) {
      const declared = report.snapshots[key]?.sha256;
      if (declared === undefined) {
        bindingFindings.push({ component: key, status: 'UNDECLARED' });
      } else if (typeof declared !== 'string' || !SHA256_RE.test(declared)) {
        bindingFindings.push({ component: key, status: 'MALFORMED_DIGEST' });
      } else if (declared !== inputHashes[hashKey]) {
        bindingFindings.push({ component: key, status: 'DIGEST_MISMATCH', declared, actual: inputHashes[hashKey] });
      } else {
        bindingFindings.push({ component: key, status: 'DIGEST_MATCH' });
      }
    }
  } else {
    bindingFindings.push({ component: 'state', status: 'UNDECLARED' }, { component: 'trajectory', status: 'UNDECLARED' });
  }
  if (bindingFindings.some((row) => row.status !== 'DIGEST_MATCH')) problems.push('digest_binding_unverified');
  return { raw: report, file, takenAt: problems.includes('missing_or_unparseable_taken_at') ? null : takenAt, consistencyStatus, bindingFindings, availability: problems.length ? 'INVALID' : 'AVAILABLE', problems };
}

function verifyDbComponent(snapshotDir, file, label, component, expectedName) {
  if (!isObject(component)) fail('snapshot_manifest_invalid_structure', { file, detail: `components.${label} must be an object` });
  if (!['CAPTURED', 'NOT_CAPTURED'].includes(component.status)) fail('snapshot_manifest_invalid_structure', { file, detail: `components.${label}.status must be CAPTURED or NOT_CAPTURED` });
  if (component.status !== 'CAPTURED') fail('snapshot_manifest_invalid_structure', { file, detail: `components.${label} must be captured for this audit` });
  if (component.path !== expectedName) fail('snapshot_manifest_invalid_structure', { file, detail: `components.${label}.path must be ${expectedName}`, declared: component.path ?? null });
  if (typeof component.sha256 !== 'string' || !SHA256_RE.test(component.sha256)) fail('snapshot_manifest_invalid_structure', { file, detail: `components.${label}.sha256 must be lowercase hex` });
  const fullPath = path.join(snapshotDir, expectedName);
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) fail('snapshot_component_missing', { file, component: label, path: fullPath });
  const actual = sha256File(fullPath);
  if (actual !== component.sha256) fail('snapshot_manifest_digest_mismatch', { file, component: label, declared: component.sha256, actual });
  return { status: 'CAPTURED', path: expectedName, sha256: component.sha256, sizeBytes: statSync(fullPath).size };
}

function validateWal(snapshotDir, file, fidelityMode, declared) {
  if (declared !== undefined && declared !== 'ABSENT' && declared !== 'CAPTURED') fail('snapshot_manifest_invalid_structure', { file, detail: 'trajectoryDb.wal must be ABSENT or CAPTURED', declared });
  const walPath = path.join(snapshotDir, 'trajectory.db-wal');
  let present = false;
  let sizeBytes = 0;
  try { if (existsSync(walPath) && statSync(walPath).isFile()) { present = true; sizeBytes = statSync(walPath).size; } } catch { present = true; }
  if (declared === undefined) {
    if ((fidelityMode === 'FULL_FIDELITY') && present) fail('trajectory_wal_unbound', { snapshotDir, detail: 'FULL_FIDELITY manifest omits the WAL declaration while a sidecar exists' });
    return { declared: null, present, sizeBytes, status: present ? 'unbound' : 'absent' };
  }
  if (declared === 'ABSENT' && present) fail('trajectory_wal_unbound', { snapshotDir, detail: 'manifest declares WAL ABSENT but a sidecar exists' });
  if (declared === 'CAPTURED' && !present) fail('trajectory_wal_unbound', { snapshotDir, detail: 'manifest declares WAL CAPTURED but no sidecar exists' });
  return { declared, present, sizeBytes, status: declared === 'ABSENT' ? 'validated_absent' : 'declared_captured' };
}

function loadBlobManifest(file) {
  const parsed = readJsonInput('blob-manifest', file);
  if (parsed.schema !== BLOB_SCHEMA) fail('blob_manifest_invalid_schema', { file, declared: parsed.schema ?? null, required: BLOB_SCHEMA });
  if (!Array.isArray(parsed.files)) fail('blob_manifest_invalid_structure', { file, detail: 'files must be an array' });
  if (parsed.ok !== true || parsed.consistencyStatus !== 'CONSISTENT_WITHIN_WINDOW') fail('snapshot_consistency_unverified', { file, declaredOk: parsed.ok ?? null, consistencyStatus: parsed.consistencyStatus ?? null });
  const byRef = new Map();
  for (const [index, entry] of parsed.files.entries()) {
    if (!isObject(entry) || !nonEmpty(entry.ref) || typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) fail('blob_manifest_invalid_structure', { file, detail: `files[${index}] must carry ref and lowercase sha256` });
    if (!BLOB_REF_RE.test(entry.ref)) fail('blob_manifest_invalid_structure', { file, detail: `files[${index}].ref must match ${BLOB_REF_RE}` });
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0) fail('blob_manifest_invalid_structure', { file, detail: `files[${index}].bytes must be a non-negative integer` });
    if (entry.path !== `blobs/${entry.ref}`) fail('blob_manifest_invalid_structure', { file, detail: `files[${index}].path must be blobs/<ref>` });
    if (byRef.has(entry.ref)) fail('blob_manifest_invalid_structure', { file, detail: 'duplicate blob ref' });
    byRef.set(entry.ref, { sha256: entry.sha256, bytes: entry.bytes, path: entry.path });
  }
  return { raw: parsed, byRef, file };
}

function loadSnapshotManifest(snapshotDir) {
  const file = path.join(snapshotDir, 'snapshot-manifest.json');
  if (!existsSync(file)) return null;
  const parsed = readJsonInput('snapshot-manifest', file);
  if (parsed.schema !== SNAPSHOT_SCHEMA) fail('snapshot_manifest_invalid_schema', { file, declared: parsed.schema ?? null, required: SNAPSHOT_SCHEMA });
  if (!nonEmpty(parsed.snapshotId)) fail('snapshot_manifest_invalid_structure', { file, detail: 'snapshotId must be non-empty' });
  if (!FIDELITY_MODES.has(parsed.fidelityMode)) fail('snapshot_manifest_invalid_fidelity_mode', { file, declared: parsed.fidelityMode ?? null });
  if (!nonEmpty(parsed.capturedAt) || ms(parsed.capturedAt) === null) fail('snapshot_manifest_invalid_structure', { file, detail: 'capturedAt must be parseable' });
  if (!CONSISTENCY_STATES.has(parsed.consistencyStatus)) fail('snapshot_manifest_invalid_consistency_status', { file, declared: parsed.consistencyStatus ?? null });
  if (!isObject(parsed.components)) fail('snapshot_manifest_invalid_structure', { file, detail: 'components must be an object' });
  const stateDb = verifyDbComponent(snapshotDir, file, 'stateDb', parsed.components.stateDb, 'state.db');
  const trajectoryDb = verifyDbComponent(snapshotDir, file, 'trajectoryDb', parsed.components.trajectoryDb, 'trajectory.db');
  const wal = validateWal(snapshotDir, file, parsed.fidelityMode, parsed.components.trajectoryDb?.wal);
  const blobRaw = parsed.components.blobStore;
  if (!isObject(blobRaw) || !['CAPTURED', 'NOT_CAPTURED'].includes(blobRaw.status)) fail('snapshot_manifest_invalid_structure', { file, detail: 'components.blobStore must declare CAPTURED or NOT_CAPTURED' });
  let blobStore;
  let blobManifest = null;
  if (blobRaw.status === 'NOT_CAPTURED') {
    if (!nonEmpty(blobRaw.reason)) fail('snapshot_manifest_invalid_structure', { file, detail: 'blobStore.reason is required when NOT_CAPTURED' });
    if (parsed.fidelityMode === 'FULL_FIDELITY') fail('snapshot_manifest_invalid_fidelity_mode', { file, detail: 'FULL_FIDELITY cannot declare blobStore NOT_CAPTURED' });
    blobStore = { status: 'NOT_CAPTURED', reason: blobRaw.reason };
  } else {
    if (parsed.fidelityMode !== 'FULL_FIDELITY') fail('snapshot_manifest_invalid_fidelity_mode', { file, detail: 'DB_ONLY cannot declare blobStore CAPTURED' });
    if (blobRaw.manifestPath !== 'blob-manifest.json' || blobRaw.manifestSchema !== BLOB_SCHEMA || typeof blobRaw.manifestSha256 !== 'string' || !SHA256_RE.test(blobRaw.manifestSha256)) fail('snapshot_manifest_invalid_structure', { file, detail: 'captured blobStore must bind blob-manifest.json, schema, and sha256' });
    const blobFile = path.join(snapshotDir, 'blob-manifest.json');
    if (!existsSync(blobFile)) fail('snapshot_blob_manifest_missing', { snapshotDir, declaredBy: file });
    const actualSha = sha256File(blobFile);
    if (actualSha !== blobRaw.manifestSha256) fail('snapshot_manifest_digest_mismatch', { file, component: 'blobManifest', declared: blobRaw.manifestSha256, actual: actualSha });
    if (!existsSync(path.join(snapshotDir, 'blobs'))) fail('snapshot_blobs_dir_missing', { snapshotDir });
    blobManifest = loadBlobManifest(blobFile);
    if (sha256File(blobFile) !== blobRaw.manifestSha256) fail('snapshot_manifest_digest_mismatch', { file, component: 'blobManifest', detail: 'blob manifest changed during verification' });
    blobStore = { status: 'CAPTURED', manifestPath: 'blob-manifest.json', manifestSchema: BLOB_SCHEMA, manifestSha256: blobRaw.manifestSha256 };
  }
  if (parsed.fidelityMode === 'FULL_FIDELITY' && parsed.consistencyStatus !== 'CONSISTENT_WITHIN_WINDOW') fail('snapshot_consistency_unverified', { file, consistencyStatus: parsed.consistencyStatus });
  const refs = isObject(parsed.capture?.decisionRefs) ? parsed.capture.decisionRefs : null;
  const realRef = (value) => nonEmpty(value) && value !== 'NOT_PROVIDED';
  if (parsed.fidelityMode === 'FULL_FIDELITY' && (!realRef(refs?.d3) || !realRef(refs?.d6))) fail('snapshot_manifest_invalid_structure', { file, detail: 'FULL_FIDELITY requires real capture.decisionRefs.d3 and .d6' });
  return { file, raw: parsed, snapshotId: parsed.snapshotId, fidelityMode: parsed.fidelityMode, capturedAt: parsed.capturedAt, consistencyStatus: parsed.consistencyStatus, components: { stateDb, trajectoryDb, wal, blobStore }, decisionRefs: refs === null ? null : { d3: refs.d3 ?? null, d6: refs.d6 ?? null }, blobManifest, manifestSha256: sha256File(file) };
}

function hashBlob(snapshotDir, ref) {
  if (typeof ref !== 'string' || !BLOB_REF_RE.test(ref)) return { ok: false, status: 'unsafe_ref' };
  const blobsDir = path.join(snapshotDir, 'blobs');
  const blobPath = path.join(blobsDir, ref);
  try {
    const lst = lstatSync(blobPath);
    if (lst.isSymbolicLink()) return { ok: false, status: 'symlink_refused' };
    if (!lst.isFile()) return { ok: false, status: 'not_regular_file' };
    const realRoot = realpathSync(blobsDir);
    const realBlob = realpathSync(blobPath);
    const rel = path.relative(realRoot, realBlob);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, status: 'outside_blobs_root' };
    // Hash the file descriptor of the validated real path: a path-based read
    // after the symlink/containment checks is a check-then-use race (CWE-367)
    // because the directory entry can be swapped between check and read.
    const fd = openSync(realBlob, 'r');
    try {
      if (!fstatSync(fd).isFile()) return { ok: false, status: 'not_regular_file' };
      const bytes = readFileSync(fd);
      return { ok: true, sha256: sha256Bytes(bytes), bytes: bytes.length };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return { ok: false, status: error?.code === 'ENOENT' ? 'file_missing' : 'unreadable' };
  }
}
function verifyBlobPayloads(snapshotDir, blobManifest) {
  const byRef = new Map();
  const failures = [];
  if (blobManifest === null) return { byRef, failures };
  for (const [ref, entry] of blobManifest.byRef) {
    const outcome = hashBlob(snapshotDir, ref);
    let record;
    if (!outcome.ok) {
      record = { status: outcome.status === 'file_missing' ? BLOB_MISSING : BLOB_REFERENCE_UNVERIFIED, failureKind: outcome.status, digestVerified: false };
    } else if (outcome.sha256 !== entry.sha256) {
      record = { status: BLOB_REFERENCE_UNVERIFIED, failureKind: 'digest_mismatch', digestVerified: false, declaredSha256: entry.sha256, actualSha256: outcome.sha256 };
    } else if (entry.bytes !== null && outcome.bytes !== entry.bytes) {
      record = { status: BLOB_REFERENCE_UNVERIFIED, failureKind: 'byte_count_mismatch', digestVerified: false };
    } else {
      record = { status: BLOB_CONTENT_VERIFIED, digestVerified: true, sha256: entry.sha256 };
    }
    if (!record.digestVerified) failures.push({ ref, status: record.status, failureKind: record.failureKind ?? null });
    byRef.set(ref, record);
  }
  return { byRef, failures };
}

function copyDbForReadonlyOpen(sourcePath, targetDir, baseName) {
  mkdirSync(targetDir, { recursive: true });
  const target = path.join(targetDir, baseName);
  copyFileSync(sourcePath, target);
  const wal = `${sourcePath}-wal`;
  try { if (existsSync(wal) && statSync(wal).isFile() && statSync(wal).size > 0) copyFileSync(wal, `${target}-wal`); }
  catch (error) { fail('snapshot_input_unreadable', { file: wal, cause: String(error?.message ?? error).slice(0, 100) }); }
  return target;
}
function inspectDbSidecars(label, dbPath) {
  const inspect = (suffix) => {
    const file = `${dbPath}${suffix}`;
    if (!existsSync(file)) return { file, present: false, sizeBytes: 0, sha256: null };
    const stat = statSync(file);
    return { file, present: stat.isFile(), sizeBytes: stat.isFile() ? stat.size : null, sha256: stat.isFile() ? sha256File(file) : null };
  };
  return { label, wal: inspect('-wal'), shm: inspect('-shm') };
}
function validateNoUnboundWal(sidecars) {
  const nonzero = sidecars.filter((entry) => entry.wal.present && entry.wal.sizeBytes > 0).map((entry) => ({ db: entry.label, file: entry.wal.file, sizeBytes: entry.wal.sizeBytes, sha256: entry.wal.sha256 }));
  if (nonzero.length) fail('snapshot_wal_unbound', { detail: 'non-empty WAL sidecars can alter query results but this audit input provides no digest-bound WAL contract; checkpoint or formally bind them before auditing', nonzero });
}

function validateRequiredDbObjects(state, traj, trajectoryVersion) {
  const specs = [
    { db: state, label: 'state', objects: {
      schema_version: ['version'],
      tasks: ['task_id', 'task_kind', 'status', 'created_at', 'updated_at', 'input_ref', 'diagnostic_json'],
      runs: ['run_id', 'task_id', 'execution_status', 'started_at', 'ended_at'],
      artifacts: ['artifact_id', 'run_id', 'task_id', 'artifact_kind', 'created_at'],
      pain_diagnoses: ['id', 'pain_id', 'task_id', 'diagnosis_id', 'category', 'root_cause', 'evidence_json', 'confidence', 'artifact_id', 'created_at'],
      pi_artifacts: ['artifact_id', 'artifact_kind', 'source_task_id', 'validation_status', 'created_at'],
      principle_candidates: ['candidate_id', 'artifact_id', 'task_id', 'source_run_id', 'status', 'created_at'],
      dead_letter_pains: [], pending_agent_drafts: [], intent_decisions: [],
    } },
    { db: traj, label: 'trajectory', objects: {
      schema_version: ['version'],
      sessions: ['session_id', 'started_at', 'updated_at'],
      pain_events: ['id', 'session_id', 'source', 'score', 'reason', 'severity', 'origin', 'confidence', 'text', 'canonical_pain_id', 'runtime_task_id', 'host_kind', 'created_at'],
      user_turns: ['id', 'session_id', 'turn_index', 'raw_text', 'blob_ref', 'created_at'],
      assistant_turns: ['id', 'session_id', 'run_id', 'raw_text', 'blob_ref', 'created_at'],
      tool_calls: ['id', 'session_id', 'tool_name', 'outcome', 'params_json', 'result_preview', 'created_at', 'tool_use_id', 'host_kind'],
    } },
  ];
  const missing = [];
  for (const spec of specs) for (const [table, required] of Object.entries(spec.objects)) {
    if (!tableExists(spec.db, table)) { missing.push({ db: spec.label, object: table, classification: 'required', missing: 'table' }); continue; }
    const absent = required.filter((column) => !columns(spec.db, table).has(column));
    if (absent.length) missing.push({ db: spec.label, object: table, classification: 'required', missing: 'columns', columns: absent });
  }
  if (Number(trajectoryVersion) >= 3) {
    if (!tableExists(traj, 'environment_snapshots')) missing.push({ db: 'trajectory', object: 'environment_snapshots', classification: 'conditional_required_for_schema_v3', missing: 'table' });
    else {
      const absent = ['id', 'session_id', 'capture_kind', 'host_kind', 'host_version', 'runtime_version', 'agent_config_digest', 'model_config_digest', 'repo_commit', 'workspace_state_digest', 'feature_flags_digest', 'capture_schema_version', 'captured_at', 'payload_json', 'payload_sha256'].filter((column) => !columns(traj, 'environment_snapshots').has(column));
      if (absent.length) missing.push({ db: 'trajectory', object: 'environment_snapshots', classification: 'conditional_required_for_schema_v3', missing: 'columns', columns: absent });
    }
    if (!columns(traj, 'tool_calls').has('turn_id')) missing.push({ db: 'trajectory', object: 'tool_calls.turn_id', classification: 'conditional_required_for_schema_v3', missing: 'column' });
  }
  if (missing.length) fail('required_db_object_missing', { missing });
}

function validateOptionalSnapshotHashes(label, parsed, inputHashes) {
  const declared = isObject(parsed?.snapshotHashes) ? parsed.snapshotHashes : null;
  const missing = [];
  const mismatches = [];
  for (const [key, hashKey] of [['state', 'stateDbSha256'], ['trajectory', 'trajectoryDbSha256']]) {
    const sha = declared?.[key]?.sha256;
    if (typeof sha !== 'string' || !SHA256_RE.test(sha)) missing.push({ input: label, component: key });
    else if (sha !== inputHashes[hashKey]) mismatches.push({ input: label, component: key, declared: sha, actual: inputHashes[hashKey] });
  }
  if (missing.length) fail('input_snapshot_digest_unbound', { missing });
  return mismatches;
}
function validateDataset(dataset, file) {
  if (!Array.isArray(dataset.samples)) fail('input_invalid_schema', { input: 'dataset', file, detail: 'dataset.samples must be an array' });
  dataset.samples.forEach((sample, index) => {
    if (!isObject(sample) || !nonEmpty(sample.originalPainId) || !nonEmpty(sample.experimentPainId)) fail('input_invalid_schema', { input: 'dataset', file, detail: `samples[${index}] must carry originalPainId and experimentPainId` });
  });
}
function validateAdmission(report, file) {
  if (!Array.isArray(report.perSample)) fail('input_invalid_schema', { input: 'admissionReport', file, detail: 'perSample must be an array' });
  report.perSample.forEach((sample, index) => {
    if (!isObject(sample) || !nonEmpty(sample.caseId) || !isObject(sample.pathReadiness)) fail('input_invalid_schema', { input: 'admissionReport', file, detail: `perSample[${index}] must carry caseId and pathReadiness` });
  });
  const datasetSha = report.inputDatasetSha256 ?? report.evidenceRefs?.inputDatasetSha256;
  const manifestSha = report.evidenceRefs?.snapshotManifestSha256;
  if (typeof datasetSha !== 'string' || !SHA256_RE.test(datasetSha) || typeof manifestSha !== 'string' || !SHA256_RE.test(manifestSha)) {
    fail('input_invalid_schema', { input: 'admissionReport', file, detail: 'admission report must carry inputDatasetSha256 and evidenceRefs.snapshotManifestSha256 digest bindings' });
  }
}
function validateInventory(inventory, file) {
  if ('pains' in inventory && !Array.isArray(inventory.pains)) fail('input_invalid_schema', { input: 'inventory', file, detail: 'pains must be an array when present' });
}
function diagnosticianProblems(task) {
  const problems = [];
  const diagnostic = task.diagnostic;
  const diagnosticParseable = diagnostic !== null;
  if (!diagnosticParseable) problems.push('diagnostic_json_unparseable');
  const sourcePainId = nonEmpty(diagnostic?.sourcePainId) ? diagnostic.sourcePainId : null;
  if (!sourcePainId) problems.push('missing_source_pain_id');
  const inputRef = nonEmpty(task.input_ref) ? task.input_ref : null;
  if (!inputRef) problems.push('missing_input_ref');
  if (sourcePainId && inputRef && inputRef !== sourcePainId) problems.push('input_ref_source_pain_mismatch');
  return { problems, sourcePainId, inputRef, diagnosticParseable };
}

function evaluatePainDiagnosisLineage(row, tasksById, painByCanonical, duplicateCanonical, taskValidation) {
  const mismatchFields = [];
  if (!nonEmpty(row.pain_id) || !painByCanonical.has(row.pain_id)) return { status: 'missing_pain_anchor', mismatchFields, task: null, inputRef: null, sourcePainId: null };
  if (duplicateCanonical.has(row.pain_id)) return { status: 'ambiguous_duplicate_pain_anchor', mismatchFields, task: null, inputRef: null, sourcePainId: null };
  const task = tasksById.get(row.task_id) ?? null;
  if (!task) return { status: 'missing_task_anchor', mismatchFields, task: null, inputRef: null, sourcePainId: null };
  if (task.task_kind !== 'diagnostician') return { status: 'invalid_task_kind', mismatchFields, task, inputRef: null, sourcePainId: null };
  const validation = taskValidation.get(task.task_id) ?? { sourcePainId: null, inputRef: nonEmpty(task.input_ref) ? task.input_ref : null };
  const inputRef = validation.inputRef ?? (nonEmpty(task.input_ref) ? task.input_ref : null);
  const sourcePainId = validation.sourcePainId ?? null;
  if (inputRef && inputRef !== row.pain_id) mismatchFields.push('tasks.input_ref');
  // diagnostic_json.sourcePainId is corroborating when present and parseable: an
  // existing conflicting endpoint is a mismatch, while a missing/unparseable
  // payload alone is incomplete evidence rather than proof of mismatched lineage.
  if (sourcePainId && sourcePainId !== row.pain_id) mismatchFields.push('diagnostic_json.sourcePainId');
  if (mismatchFields.length) return { status: 'lineage_mismatch', mismatchFields, task, inputRef, sourcePainId };
  if (!inputRef || validation.diagnosticParseable !== true || !sourcePainId) return { status: 'incomplete_lineage_evidence', mismatchFields, task, inputRef, sourcePainId };
  return { status: 'matched', mismatchFields, task, inputRef, sourcePainId };
}
const ENVIRONMENT_ROW_TO_PAYLOAD = [
  ['host_kind', 'hostKind'],
  ['host_version', 'hostVersion'],
  ['runtime_version', 'runtimeVersion'],
  ['agent_config_digest', 'agentConfigDigest'],
  ['model_config_digest', 'modelConfigDigest'],
  ['repo_commit', 'repoCommit'],
  ['workspace_state_digest', 'workspaceStateDigest'],
  ['feature_flags_digest', 'featureFlagsDigest'],
];
const ENVIRONMENT_V2_OPTIONAL_PAYLOAD_KEYS = ['opportunityId', 'authorizationGenerationDigest'];
function environmentSnapshotProblems(row) {
  const problems = [];
  if (!nonEmpty(row.capture_kind)) problems.push('missing_capture_kind');
  const isV2 = row.capture_schema_version === 'pd-environment-snapshot.v2';
  if (!nonEmpty(row.capture_schema_version)) problems.push('missing_capture_schema_version');
  else if (!ENVIRONMENT_CAPTURE_SCHEMAS.has(row.capture_schema_version)) problems.push('invalid_capture_schema_version');
  if (ms(row.captured_at) === null) problems.push('invalid_captured_at');
  if (!validHost(row.host_kind)) problems.push('invalid_host_kind');
  const payloadDigestValid = typeof row.payload_sha256 === 'string' && SHA256_RE.test(row.payload_sha256) && sha256Bytes(Buffer.from(String(row.payload_json), 'utf8')) === row.payload_sha256;
  if (!payloadDigestValid) problems.push('payload_digest_mismatch');
  let payload = null;
  try { payload = JSON.parse(String(row.payload_json)); } catch { payload = null; }
  if (!isObject(payload)) problems.push('payload_json_invalid');
  else {
    const baseKeys = ENVIRONMENT_ROW_TO_PAYLOAD.map(([, key]) => key);
    const baseKeySet = new Set(baseKeys);
    const actualKeys = Object.keys(payload).sort();
    if (!isV2) {
      const expectedKeys = [...baseKeys].sort();
      if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) problems.push('payload_allowlist_shape_mismatch');
    } else {
      const allowedSet = new Set([...baseKeys, ...ENVIRONMENT_V2_OPTIONAL_PAYLOAD_KEYS]);
      const missingBase = baseKeys.some((k) => !Object.hasOwn(payload, k));
      const unexpected = actualKeys.some((k) => !allowedSet.has(k));
      if (missingBase || unexpected) problems.push('payload_allowlist_shape_mismatch');
      if (Object.hasOwn(payload, 'opportunityId') && !nonEmpty(payload.opportunityId)) {
        problems.push('payload_opportunityId_invalid_type');
      }
      if (Object.hasOwn(payload, 'authorizationGenerationDigest')
        && (typeof payload.authorizationGenerationDigest !== 'string' || !SHA256_RE.test(payload.authorizationGenerationDigest))) {
        problems.push('payload_authorizationGenerationDigest_invalid_type');
      }
    }
    for (const [rowKey, payloadKey] of ENVIRONMENT_ROW_TO_PAYLOAD) {
      const value = payload[payloadKey];
      if (value !== null && typeof value !== 'string') problems.push(`payload_${payloadKey}_invalid_type`);
      if ((row[rowKey] ?? null) !== (value ?? null)) problems.push(`row_payload_${payloadKey}_mismatch`);
    }
    // Check base keys only (already checked above); v2 optional keys may also be absent.
    void baseKeySet;
  }
  return { problems, payloadDigestValid };
}

export function classifyDiagnosticFailure(task, runs = []) {
  const lastError = String(task?.last_error ?? '').toLowerCase();
  const diag = typeof task?.diagnostic_json === 'string'
    ? (() => { try { return JSON.parse(task.diagnostic_json); } catch { return null; } })()
    : (isObject(task?.diagnostic_json) ? task.diagnostic_json : null);
  const reasons = [];
  let hasStructuredInputEvidence = false;
  let inputShowsTruncation = false;
  if (Array.isArray(runs)) {
    for (const r of runs) {
      if (typeof r?.reason === 'string') reasons.push(r.reason);
      if (typeof r?.error_category === 'string') reasons.push(r.error_category);
      const rawInput = typeof r?.input_payload === 'string'
        ? (() => { try { return JSON.parse(r.input_payload); } catch { return null; } })()
        : (isObject(r?.input_payload) ? r.input_payload : null);
      if (isObject(rawInput)) {
        if (Array.isArray(rawInput.orderedEvidenceIds)) {
          hasStructuredInputEvidence = true;
        }
        if (Array.isArray(rawInput.exclusionReasons) && rawInput.exclusionReasons.length > 0) {
          inputShowsTruncation = true;
        }
      }
    }
  }
  const blob = [lastError, ...reasons, JSON.stringify(diag?.lastValidatorErrors ?? [])].join(' ').toLowerCase();
  // Only provider status/category signals establish rate limit. Validator
  // messages can embed arbitrary evidence identifiers (for example pain_429).
  const rateLimited = [lastError, ...reasons].some((signal) =>
    /^(?:rate_limit(?:ed)?|provider_rate_limit)(?:$|[:\s])/i.test(signal)
    || /(?:\bhttp(?:\/\d(?:\.\d)?)?\s+(?:status\s+)?429\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|\b429\s+too many requests\b)/i.test(signal));
  if (rateLimited) return 'RATE_LIMITED';
  if (blob.includes('input_unrecoverable') || blob.includes('context_assembly_failed') || blob.includes('correction_target_unavailable')) return 'INPUT_UNRECOVERABLE';
  if (blob.includes('evidence_ref_unbound')) {
    if (inputShowsTruncation || blob.includes('truncat')) return 'TRUNCATION_OMISSION';
    if (blob.includes('format') || blob.includes('prefix') || blob.includes('pattern')) return 'FORMAT_DRIFT';
    if (blob.includes('map') || blob.includes('alias') || blob.includes('canonical')) return 'MAPPING_ERROR';
    // Only attribute to MODEL_FABRICATED when persisted run input_payload
    // actually proves the evidence list that was provided to the model.
    return hasStructuredInputEvidence ? 'MODEL_FABRICATED' : 'INPUT_UNRECOVERABLE';
  }
  if (blob.includes('schema') || blob.includes('json') || blob.includes('format')) return 'FORMAT_DRIFT';
  return 'EXECUTION_ERROR';
}
export { environmentSnapshotProblems, ENVIRONMENT_CAPTURE_SCHEMA, ENVIRONMENT_CAPTURE_SCHEMAS };
function painRowProblems(row) {
  const problems = [];
  if (!Number.isInteger(row.id) || row.id <= 0) problems.push('invalid_id');
  if (!nonEmpty(row.session_id)) problems.push('missing_session_id');
  if (!nonEmpty(row.source)) problems.push('missing_source');
  if (typeof row.score !== 'number' || !Number.isFinite(row.score)) problems.push('invalid_score');
  if (row.severity !== null && !nonEmpty(row.severity)) problems.push('invalid_severity');
  if (row.severity === null) problems.push('missing_severity');
  if (row.reasonType !== 'text') problems.push('invalid_reason_type');
  if (!(row.confidence === null || (typeof row.confidence === 'number' && row.confidence >= 0 && row.confidence <= 1))) problems.push('invalid_confidence');
  if (row.canonical_pain_id !== null && !nonEmpty(row.canonical_pain_id)) problems.push('invalid_canonical_pain_id_type');
  if (row.runtime_task_id !== null && !nonEmpty(row.runtime_task_id)) problems.push('invalid_runtime_task_id_type');
  if (row.host_kind !== null && !validHost(row.host_kind)) problems.push('invalid_host_kind');
  if (ms(row.created_at) === null) problems.push('invalid_created_at');
  return problems;
}
function invalidRunChronology(row) {
  const started = ms(row.started_at);
  if (started === null) return true;
  if (row.ended_at === null) return false;
  const ended = ms(row.ended_at);
  return ended === null || ended < started;
}
function ordering(painAt, taskAt) {
  const painMs = ms(painAt); const taskMs = ms(taskAt);
  if (painMs === null || taskMs === null) return 'unparseable';
  if (taskMs < painMs) return 'task_before_pain';
  if (taskMs > painMs) return 'pain_before_task';
  return 'same_instant';
}
function blockerSummary(value) {
  if (Array.isArray(value)) return { shape: 'array', count: value.length };
  if (isObject(value)) return { shape: 'object', count: Object.keys(value).length };
  if (value === undefined || value === null) return { shape: 'absent', count: 0 };
  return { shape: 'scalar', count: 1 };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let state = null;
  let traj = null;
  let stagingRoot = null;
  try {
    const layout = resolveSnapshotLayout(args.snapshot);
    const outDir = path.resolve(args.out);
    if (existsSync(outDir)) fail('out_already_exists', { out: outDir });
    const statePath = path.join(layout.snapshotDir, 'state.db');
    const trajectoryPath = path.join(layout.snapshotDir, 'trajectory.db');
    const inputFiles = { snapshotRoot: layout.rootDir, snapshotDir: layout.snapshotDir, snapshotReport: layout.reportPath, stateDb: statePath, trajectoryDb: trajectoryPath };
    const inputHashes = { stateDbSha256: sha256File(statePath), trajectoryDbSha256: sha256File(trajectoryPath), snapshotReportSha256: null };
    const dbSidecars = [inspectDbSidecars('state', statePath), inspectDbSidecars('trajectory', trajectoryPath)];
    validateNoUnboundWal(dbSidecars);
    if (layout.reportPath) inputHashes.snapshotReportSha256 = sha256File(layout.reportPath);
    const snapshotReport = validateSnapshotReport(layout.reportPath, inputHashes);
    const snapshotManifest = loadSnapshotManifest(layout.snapshotDir);
    if (snapshotManifest) inputHashes.snapshotManifestSha256 = snapshotManifest.manifestSha256;
    if (snapshotManifest?.blobManifest) inputHashes.blobManifestSha256 = sha256File(snapshotManifest.blobManifest.file);
    for (const [key, value] of [['inventory', args.inventory], ['dataset', args.dataset], ['admissionReport', args.admissionReport]]) {
      if (value) {
        const file = path.resolve(value);
        if (!existsSync(file)) fail('input_file_missing', { input: key, file });
        inputFiles[key] = file;
        inputHashes[`${key}Sha256`] = sha256File(file);
      }
    }

    stagingRoot = mkdtempSync(path.join(os.tmpdir(), 'pd-lineage-audit-'));
    state = new Database(copyDbForReadonlyOpen(statePath, path.join(stagingRoot, 'state'), 'state.db'), { readonly: true, fileMustExist: true });
    traj = new Database(copyDbForReadonlyOpen(trajectoryPath, path.join(stagingRoot, 'trajectory'), 'trajectory.db'), { readonly: true, fileMustExist: true });
    const stateVersionRows = tableExists(state, 'schema_version') ? state.prepare('SELECT version FROM schema_version').all().map((r) => String(r.version)) : [];
    const stateVersion = maxVersion(stateVersionRows);
    const trajectoryVersion = tableExists(traj, 'schema_version') ? traj.prepare('SELECT version FROM schema_version LIMIT 1').get()?.version ?? null : null;
    const strictOk = stateVersion === '004' && Number(trajectoryVersion) === 3;
    const legacyOk = stateVersion === '003' && Number(trajectoryVersion) === 2;
    const legacyRequested = args.allowLegacyBaseline === LEGACY_OVERRIDE;
    if (!strictOk && !(legacyOk && legacyRequested)) fail('schema_baseline_incompatible', { stateVersion, trajectoryVersion, required: { state: '004', trajectory: 3 }, legacyOverride: 'use --allow-legacy-baseline state=003,trajectory=2 only for a frozen forensic snapshot' });
    validateRequiredDbObjects(state, traj, trajectoryVersion);

    const admissionReasons = [];
    if (snapshotManifest === null) {
      if (!legacyOk || !legacyRequested) fail('snapshot_manifest_missing', { snapshotDir: layout.snapshotDir, detail: 'a bare database pair is not formal snapshot evidence; explicit exact legacy override is required for degraded forensic output' });
      admissionReasons.push('snapshot_manifest_missing');
      if (snapshotReport.consistencyStatus === null) admissionReasons.push('snapshot_report_consistency_missing');
    } else if (legacyOk) admissionReasons.push('legacy_schema_baseline_forensic_only');
    const snapshotReportDigestFindings = snapshotReport.bindingFindings;

    const inventory = args.inventory ? readJsonInput('inventory', path.resolve(args.inventory)) : null;
    const dataset = args.dataset ? readJsonInput('dataset', path.resolve(args.dataset)) : null;
    const admission = args.admissionReport ? readJsonInput('admissionReport', path.resolve(args.admissionReport)) : null;
    if (inventory) validateInventory(inventory, path.resolve(args.inventory));
    if (dataset) validateDataset(dataset, path.resolve(args.dataset));
    if (admission) validateAdmission(admission, path.resolve(args.admissionReport));
    const mismatches = [...(inventory ? validateOptionalSnapshotHashes('inventory', inventory, inputHashes) : []), ...(dataset ? validateOptionalSnapshotHashes('dataset', dataset, inputHashes) : [])];
    if (mismatches.length) fail('input_snapshot_digest_mismatch', { mismatches });
    const snapshotReportCorroborationProblems = [...snapshotReport.problems];
    if (layout.misplacedReportPath) snapshotReportCorroborationProblems.push('misplaced_report_inside_snapshot_child_ignored');
    if (snapshotManifest && snapshotReport.consistencyStatus === null) snapshotReportCorroborationProblems.push('consistency_not_corroborated');
    if (snapshotManifest && snapshotReport.consistencyStatus && snapshotReport.consistencyStatus !== snapshotManifest.consistencyStatus) snapshotReportCorroborationProblems.push('consistency_declaration_mismatch');
    if (snapshotReport.bindingFindings.some((row) => row.status === 'DIGEST_MISMATCH' || row.status === 'MALFORMED_DIGEST')) snapshotReportCorroborationProblems.push('digest_binding_mismatch');
    const snapshotReportCorroboration = {
      availability: snapshotReport.availability,
      status: snapshotReportCorroborationProblems.length === 0 ? 'CORROBORATED' : 'NOT_CORROBORATED',
      problems: [...new Set(snapshotReportCorroborationProblems)],
      rule: 'snapshot-report.json is corroborating legacy evidence only; the digest-bound snapshot manifest remains the formal authority',
    };
    let admissionEvidenceBinding = admission ? 'UNEVALUATED' : 'NOT_PROVIDED';
    if (admission) {
      const admissionDatasetSha = admission.inputDatasetSha256 ?? admission.evidenceRefs?.inputDatasetSha256;
      if (dataset && admissionDatasetSha !== inputHashes.datasetSha256) fail('input_snapshot_digest_mismatch', { mismatches: [{ input: 'admissionReport', component: 'dataset', declared: admissionDatasetSha, actual: inputHashes.datasetSha256 }] });
      if (!snapshotManifest) {
        admissionEvidenceBinding = 'UNBOUND_SNAPSHOT_MANIFEST_MISSING';
        admissionReasons.push('admission_probe_evidence_unbound');
      } else if (admission.evidenceRefs.snapshotManifestSha256 !== snapshotManifest.manifestSha256) {
        fail('input_snapshot_digest_mismatch', { mismatches: [{ input: 'admissionReport', component: 'snapshotManifest', declared: admission.evidenceRefs.snapshotManifestSha256, actual: snapshotManifest.manifestSha256 }] });
      } else {
        admissionEvidenceBinding = 'BOUND_TO_SNAPSHOT_MANIFEST';
      }
    }

    const blobPayloads = verifyBlobPayloads(layout.snapshotDir, snapshotManifest?.blobManifest ?? null);
    if (blobPayloads.failures.length) admissionReasons.push('blob_payload_integrity_failed');
    const blobStoreAvailable = snapshotManifest?.components.blobStore.status === 'CAPTURED';
    const snapshotAdmission = snapshotManifest === null
      ? { formality: 'NOT_FORMAL', status: 'DEGRADED', mode: 'LEGACY_FORENSIC', reasons: admissionReasons, consistencyStatus: snapshotReport.consistencyStatus ?? 'UNPROVEN', fidelityMode: null, digestFindings: snapshotReportDigestFindings }
      : { formality: 'FORMAL', status: blobPayloads.failures.length || legacyOk ? 'DEGRADED' : 'ADMITTED', mode: legacyOk ? 'LEGACY_FORENSIC' : snapshotManifest.fidelityMode, reasons: admissionReasons, consistencyStatus: snapshotManifest.consistencyStatus, fidelityMode: snapshotManifest.fidelityMode, snapshotId: snapshotManifest.snapshotId, capturedAt: snapshotManifest.capturedAt, decisionRefs: snapshotManifest.decisionRefs, components: snapshotManifest.components };

    const toolCols = columns(traj, 'tool_calls');
    const envTable = tableExists(traj, 'environment_snapshots');
    const painRows = traj.prepare('SELECT id, session_id, source, score, severity, origin, confidence, length(text) AS textLength, typeof(reason) AS reasonType, length(reason) AS reasonLength, canonical_pain_id, runtime_task_id, host_kind, created_at FROM pain_events ORDER BY created_at, id').all();
    const sessions = new Map(traj.prepare('SELECT session_id, started_at, updated_at FROM sessions').all().map((r) => [r.session_id, r]));
    const users = traj.prepare('SELECT id, session_id, turn_index, created_at, raw_text IS NOT NULL AND length(raw_text) > 0 AS hasRaw, blob_ref FROM user_turns').all();
    const assistants = traj.prepare('SELECT id, session_id, run_id, created_at, raw_text IS NOT NULL AND length(raw_text) > 0 AS hasRaw, blob_ref FROM assistant_turns').all();
    const tools = traj.prepare(`SELECT id, session_id, created_at, host_kind, tool_name, outcome, json_valid(params_json) AS paramsJsonValid, length(result_preview) AS resultPreviewLength, substr(result_preview, -3) AS resultPreviewTail, tool_use_id ${toolCols.has('turn_id') ? ', turn_id' : ', NULL AS turn_id'} FROM tool_calls`).all();
    const envRows = envTable ? traj.prepare('SELECT id, session_id, capture_kind, host_kind, host_version, runtime_version, agent_config_digest, model_config_digest, repo_commit, workspace_state_digest, feature_flags_digest, capture_schema_version, captured_at, payload_json, payload_sha256 FROM environment_snapshots').all().map((row) => {
      const validation = environmentSnapshotProblems(row);
      return { ...row, payloadDigestValid: validation.payloadDigestValid, contractProblems: validation.problems, contractValid: validation.problems.length === 0 };
    }) : [];
    const taskRows = state.prepare('SELECT task_id, task_kind, status, created_at, updated_at, input_ref, diagnostic_json FROM tasks').all().map((row) => ({ ...row, diagnostic: parseJsonObject(row.diagnostic_json) }));
    const runRows = state.prepare('SELECT run_id, task_id, execution_status, started_at, ended_at FROM runs').all();
    const artifactRows = state.prepare('SELECT artifact_id, task_id, run_id, artifact_kind, created_at FROM artifacts').all();
    const painDiagnosisRows = state.prepare('SELECT id, pain_id, task_id, diagnosis_id, category, confidence, artifact_id, evidence_json, root_cause, created_at FROM pain_diagnoses').all();
    const piRows = state.prepare('SELECT artifact_id AS piArtifactId, artifact_kind AS kind, source_task_id, validation_status, created_at FROM pi_artifacts').all();
    const candidateRows = state.prepare('SELECT candidate_id, artifact_id, task_id, source_run_id, status, created_at FROM principle_candidates').all();

    const tasksById = new Map(taskRows.map((task) => [task.task_id, task]));
    const diagnosticianTasks = taskRows.filter((task) => task.task_kind === 'diagnostician');
    const taskValidation = new Map();
    const tasksByInputRefPain = new Map();
    let malformedDiagnosticianTaskCount = 0;
    for (const task of diagnosticianTasks) {
      const validation = diagnosticianProblems(task);
      taskValidation.set(task.task_id, validation);
      if (validation.problems.length) malformedDiagnosticianTaskCount += 1;
      // tasks.input_ref is the authoritative machine-link endpoint. Index every
      // diagnostician row by that endpoint even when the optional diagnostic
      // payload is incomplete; payload conflicts are validated separately.
      if (validation.inputRef) {
        if (!tasksByInputRefPain.has(validation.inputRef)) tasksByInputRefPain.set(validation.inputRef, []);
        tasksByInputRefPain.get(validation.inputRef).push(task);
      }
    }
    const frozenByOriginalPain = new Map((dataset?.samples ?? []).map((sample) => [sample.originalPainId, sample]));
    const admissionByCase = new Map((admission?.perSample ?? []).map((sample) => [sample.caseId, sample]));
    const expectationAvailability = admissionEvidenceBinding === 'BOUND_TO_SNAPSHOT_MANIFEST' ? 'AVAILABLE' : 'UNAVAILABLE_OPTIONAL_EVIDENCE';
    const painByCanonical = new Map();
    const duplicateCanonical = new Set();
    for (const pain of painRows) {
      const key = pain.canonical_pain_id ?? null;
      if (!key) continue;
      if (painByCanonical.has(key)) duplicateCanonical.add(key);
      painByCanonical.set(key, pain);
    }
    const painDiagnosisLineageByRowId = new Map(painDiagnosisRows.map((row) => [row.id, evaluatePainDiagnosisLineage(row, tasksById, painByCanonical, duplicateCanonical, taskValidation)]));
    const assistantRuns = new Map();
    for (const row of assistants) if (row.run_id) {
      const key = `${row.session_id}\0${row.run_id}`;
      assistantRuns.set(key, (assistantRuns.get(key) ?? 0) + 1);
    }
    const sessionEvidence = (pain) => {
      const sessionId = pain.session_id ?? '';
      const row = sessions.get(sessionId) ?? null;
      const base = { sessionId, row, verified: false, independent: false };
      if (!sessionId) return { ...base, status: 'INVALID_SESSION', reason: 'missing_or_malformed_session_id' };
      if (sessionId === 'cli' || sessionId === 'unknown') return { ...base, status: 'INVALID_SESSION', reason: 'sentinel_session_id', sentinelId: sessionId };
      if (!row) return { ...base, status: 'MISSING_SESSION', reason: 'missing_session_row' };
      const startedMs = ms(row.started_at);
      const updatedMs = ms(row.updated_at);
      if (startedMs === null) return { ...base, status: 'INVALID_SESSION', reason: 'malformed_session_start' };
      if (updatedMs === null || updatedMs < startedMs) return { ...base, status: 'INVALID_SESSION', reason: 'malformed_session_timestamps' };
      const withinSessionAndBeforePain = (rows, timeField = 'created_at') => rowsStrictlyBefore(rows, sessionId, pain.created_at, timeField).filter((candidate) => ms(candidate[timeField]) >= startedMs);
      const strictUserRows = withinSessionAndBeforePain(users).length;
      const strictAssistantRows = withinSessionAndBeforePain(assistants).length;
      const strictToolRows = withinSessionAndBeforePain(tools).length;
      const sameInstantRows = rowsSameInstant(users, sessionId, pain.created_at).length
        + rowsSameInstant(assistants, sessionId, pain.created_at).length
        + rowsSameInstant(tools, sessionId, pain.created_at).length;
      if (strictUserRows + strictAssistantRows + strictToolRows === 0) {
        return { ...base, status: 'UNBOUND_SESSION', reason: sameInstantRows > 0 ? 'ordering_unproven_same_instant_only' : 'no_strict_pre_pain_host_rows', strictPrePainRows: { userTurns: strictUserRows, assistantTurns: strictAssistantRows, toolCalls: strictToolRows }, sameInstantRows };
      }
      return { ...base, status: 'VERIFIED_SESSION', reason: 'strict_pre_pain_host_rows_present', verified: true, independent: true, strictPrePainRows: { userTurns: strictUserRows, assistantTurns: strictAssistantRows, toolCalls: strictToolRows }, sameInstantRows };
    };
    const blobStatusForRef = (ref) => {
      if (typeof ref !== 'string' || !BLOB_REF_RE.test(ref)) return { status: BLOB_REFERENCE_UNVERIFIED, failureKind: 'unsafe_ref', digestVerified: false };
      if (!blobStoreAvailable) return { status: BLOB_REFERENCE_UNVERIFIED, failureKind: snapshotManifest?.fidelityMode === 'DB_ONLY' ? 'blob_store_not_evaluated' : 'blob_store_unavailable', digestVerified: false };
      if (!snapshotManifest?.blobManifest?.byRef.has(ref)) return { status: BLOB_MISSING, failureKind: 'manifest_missing', digestVerified: false };
      return blobPayloads.byRef.get(ref) ?? { status: BLOB_REFERENCE_UNVERIFIED, failureKind: 'manifest_entry_unverified', digestVerified: false };
    };
    const evidenceAvailability = {
      exactToolTurnAssociation: Number(trajectoryVersion) >= 3 ? { status: 'AVAILABLE' } : { status: 'UNAVAILABLE_OPTIONAL_EVIDENCE', reason: 'legacy trajectory schema v2 has no tool_calls.turn_id column' },
      environmentSnapshots: Number(trajectoryVersion) >= 3 ? { status: 'AVAILABLE' } : { status: 'UNAVAILABLE_OPTIONAL_EVIDENCE', reason: 'legacy trajectory schema v2 has no environment_snapshots table' },
      blobStore: blobStoreAvailable ? { status: 'AVAILABLE' } : (snapshotManifest?.fidelityMode === 'DB_ONLY' ? { status: 'NOT_EVALUATED', reason: 'DB_ONLY snapshot declares blobStore NOT_CAPTURED; blob-dependent evidence is not evaluated and is never a verified zero' } : { status: 'UNAVAILABLE_OPTIONAL_EVIDENCE', reason: snapshotManifest === null ? 'legacy snapshot has no formal blob manifest' : 'snapshot manifest declares blobStore NOT_CAPTURED' }),
      expectationProbe: { status: expectationAvailability, binding: admissionEvidenceBinding, reason: expectationAvailability === 'AVAILABLE' ? null : (admission ? 'probe report is not digest-bound to this snapshot manifest; probe outcomes are not inherited' : 'both --dataset and a snapshot-bound --admission-report are required for probe-backed expectation readiness') },
      snapshotReport: { status: snapshotReportCorroboration.status === 'CORROBORATED' ? 'AVAILABLE' : 'UNAVAILABLE_OPTIONAL_EVIDENCE', corroboration: snapshotReportCorroboration.status, reason: snapshotReportCorroboration.status === 'CORROBORATED' ? null : 'snapshot-report.json is corroborating legacy evidence and is unavailable, invalid, or not digest/semantics-bound to this snapshot' },
    };
    const turnContentStatus = (row) => {
      if (row.hasRaw) return INLINE_CONTENT_PRESENT;
      if (!row.blob_ref) return CONTENT_MISSING;
      return blobStatusForRef(row.blob_ref).status;
    };

    const painLinkageItems = [];
    const perPain = painRows.map((pain) => {
      const rowProblems = painRowProblems(pain);
      const canonical = pain.canonical_pain_id ?? null;
      const taskId = pain.runtime_task_id ?? null;
      const directTask = taskId ? tasksById.get(taskId) ?? null : null;
      const reverseTasks = canonical ? tasksByInputRefPain.get(canonical) ?? [] : [];
      const diagnosisRecords = canonical ? painDiagnosisRows.filter((row) => row.pain_id === canonical) : [];
      const diagnosisLineageRows = diagnosisRecords.map((row) => ({ row, lineage: painDiagnosisLineageByRowId.get(row.id) }));
      const lineageStatusOf = (status) => diagnosisLineageRows.filter((entry) => entry.lineage?.status === status);
      const mismatchedDiagnoses = lineageStatusOf('lineage_mismatch');
      const matchedDiagnoses = lineageStatusOf('matched');
      let diagnosisStatus;
      if (!canonical) diagnosisStatus = 'missing_canonical_pain_id';
      else if (diagnosisRecords.length === 0) diagnosisStatus = reverseTasks.length > 0 ? 'missing_pain_diagnosis_row_reverse_task_present' : 'missing_pain_diagnosis_row';
      else if (mismatchedDiagnoses.length > 0) diagnosisStatus = 'lineage_mismatch';
      else if (matchedDiagnoses.length > 0) diagnosisStatus = 'matched';
      else if (lineageStatusOf('invalid_task_kind').length > 0) diagnosisStatus = 'invalid_task_kind';
      else if (lineageStatusOf('missing_task_anchor').length > 0) diagnosisStatus = 'missing_task_anchor';
      else if (lineageStatusOf('ambiguous_duplicate_pain_anchor').length > 0) diagnosisStatus = 'ambiguous_duplicate_pain_anchor';
      else diagnosisStatus = 'incomplete_lineage_evidence';
      const runtimeBacklinkStatus = !taskId
        ? 'runtime_task_id_absent_corroboration_unavailable'
        : matchedDiagnoses.some((entry) => entry.row.task_id === taskId)
          ? 'corroborates_strong_chain'
          : diagnosisRecords.some((entry) => entry.task_id === taskId)
            ? 'present_but_strong_chain_unverified'
            : 'conflicts_with_persisted_diagnosis_rows';
      painLinkageItems.push({ canonicalPainId: canonical, runtimeTaskId: taskId, status: diagnosisStatus, runtimeBacklinkStatus, painDiagnosisRows: diagnosisRecords.length, matchedPainDiagnosisRows: matchedDiagnoses.length });

      const sess = sessionEvidence(pain);
      const painMs = ms(pain.created_at);
      const startMs = sess.row ? ms(sess.row.started_at) : null;
      const withinSessionWindow = (row, timeField = 'created_at') => startMs !== null && ms(row[timeField]) !== null && ms(row[timeField]) >= startMs;
      const uBefore = rowsStrictlyBefore(users, pain.session_id, pain.created_at).filter((row) => withinSessionWindow(row));
      const aBefore = rowsStrictlyBefore(assistants, pain.session_id, pain.created_at).filter((row) => withinSessionWindow(row));
      const tBefore = rowsStrictlyBefore(tools, pain.session_id, pain.created_at).filter((row) => withinSessionWindow(row));
      const envBefore = rowsStrictlyBefore(envRows, pain.session_id, pain.created_at, 'captured_at').filter((row) => withinSessionWindow(row, 'captured_at'));
      const validEnvBefore = envBefore.filter((row) => row.contractValid && row.host_kind === pain.host_kind);
      const contentStatus = turnContentStatus;
      const recoverableUsers = uBefore.filter((row) => [INLINE_CONTENT_PRESENT, BLOB_CONTENT_VERIFIED].includes(contentStatus(row)));
      const recoverableAssistants = aBefore.filter((row) => [INLINE_CONTENT_PRESENT, BLOB_CONTENT_VERIFIED].includes(contentStatus(row)));
      const conversation = uBefore.length > 0 && aBefore.length > 0;
      const recoverableConversation = sess.verified && recoverableUsers.length > 0 && recoverableAssistants.length > 0;
      const relevantToolsBefore = tBefore.filter((tool) => ['success', 'failure', 'unknown'].includes(tool.outcome) && tool.host_kind === pain.host_kind);
      const relevantPrePainToolActionEvidence = sess.verified && relevantToolsBefore.length > 0;
      const assistantRunsStrictlyBefore = new Map();
      for (const row of aBefore) if (row.run_id) {
        const key = `${row.session_id}\0${row.run_id}`;
        assistantRunsStrictlyBefore.set(key, (assistantRunsStrictlyBefore.get(key) ?? 0) + 1);
      }
      const exactToolsBefore = Number(trajectoryVersion) >= 3 ? relevantToolsBefore.filter((tool) => tool.turn_id && (assistantRunsStrictlyBefore.get(`${tool.session_id}\0${tool.turn_id}`) ?? 0) === 1) : [];
      const exactToolTurnAssociation = Number(trajectoryVersion) >= 3 && sess.verified && exactToolsBefore.length > 0;
      const chronologyMalformed = users.some((row) => row.session_id === pain.session_id && ms(row.created_at) === null)
        || assistants.some((row) => row.session_id === pain.session_id && ms(row.created_at) === null)
        || tools.some((row) => row.session_id === pain.session_id && ms(row.created_at) === null)
        || envRows.some((row) => row.session_id === pain.session_id && ms(row.captured_at) === null);
      const timeOrderingValid = sess.verified && painMs !== null && startMs !== null && startMs < painMs && (uBefore.length + aBefore.length + tBefore.length) > 0 && !chronologyMalformed;
      const orderingUnprovenRows = rowsSameInstant(users, pain.session_id, pain.created_at).length
        + rowsSameInstant(assistants, pain.session_id, pain.created_at).length
        + rowsSameInstant(tools, pain.session_id, pain.created_at).length
        + rowsSameInstant(envRows, pain.session_id, pain.created_at, 'captured_at').length;
      let pipelineStatus;
      if (!validHost(pain.host_kind) || !sess.verified || !conversation) pipelineStatus = 'not_recoverable_host_or_trajectory_unavailable';
      else if (!recoverableConversation) pipelineStatus = 'supplementable_source_content_incomplete';
      else pipelineStatus = 'trajectory_context_candidate';
      const frozen = canonical ? frozenByOriginalPain.get(canonical) ?? null : null;
      const probeUsable = admissionEvidenceBinding === 'BOUND_TO_SNAPSHOT_MANIFEST';
      const admissionSample = probeUsable && frozen ? admissionByCase.get(frozen.experimentPainId) ?? admissionByCase.get(frozen.originalPainId) ?? null : null;
      const expectationReady = admissionSample?.pathReadiness?.EXPECTATION_LABELING === 'READY';
      const taskIds = new Set(reverseTasks.map((task) => task.task_id));
      const runs = runRows.filter((run) => taskIds.has(run.task_id));
      const artifacts = artifactRows.filter((artifact) => taskIds.has(artifact.task_id));
      const piArtifacts = piRows.filter((artifact) => taskIds.has(artifact.source_task_id));
      const candidates = candidateRows.filter((candidate) => taskIds.has(candidate.task_id));
      const strictEvidence = {
        canonicalPainAnchorUnique: Boolean(canonical) && !duplicateCanonical.has(canonical),
        validHostAttribution: validHost(pain.host_kind),
        verifiedRealSession: sess.verified,
        recoverableConversationContent: recoverableConversation,
        relevantPrePainToolActionEvidence,
        exactToolTurnAssociation,
        digestValidatedEnvironmentEvidence: validEnvBefore.length > 0,
        expectationProbeReady: expectationReady,
        validatedTimeOrdering: timeOrderingValid,
      };
      strictEvidence.strictCompleteEvent = Object.values(strictEvidence).every((value) => value === true);
      return {
        painEventId: pain.id,
        canonicalPainId: canonical,
        canonicalIdUnique: strictEvidence.canonicalPainAnchorUnique,
        painRowProblems: rowProblems,
        sessionId: pain.session_id,
        sessionEvidence: { status: sess.status, reason: sess.reason, independent: sess.independent, strictPrePainRows: sess.strictPrePainRows ?? null, sameInstantRows: sess.sameInstantRows ?? 0 },
        source: pain.source,
        severity: pain.severity,
        origin: pain.origin,
        hostKind: pain.host_kind || null,
        validHostKind: strictEvidence.validHostAttribution,
        createdAt: pain.created_at,
        textLength: pain.textLength ?? 0,
        frozenSampleId: frozen?.experimentPainId ?? null,
        strictEvidence,
        linkage: {
          sessionExists: Boolean(sess.row),
          sessionVerified: sess.verified,
          trajectoryRowsBeforePain: { userTurns: uBefore.length, assistantTurns: aBefore.length, toolCalls: tBefore.length },
          sourceContentAnchors: { completeUserTurnPresent: recoverableUsers.length > 0, completeAssistantTurnPresent: recoverableAssistants.length > 0, userStatuses: [...new Set(uBefore.map(contentStatus))].sort(), assistantStatuses: [...new Set(aBefore.map(contentStatus))].sort() },
          environmentSnapshotsBeforePain: envBefore.length,
          environmentSnapshotsContractInvalidBeforePain: envBefore.filter((row) => !row.contractValid).length,
          digestValidatedEnvironmentSnapshotsBeforePain: validEnvBefore.length,
          relevantToolActionsBeforePain: relevantToolsBefore.length,
          exactToolTurnsBeforePain: exactToolsBefore.length,
          orderingUnprovenRows,
          timeOrderingValid,
        },
        diagnosisLinkage: {
          status: diagnosisStatus,
          runtimeTaskId: taskId,
          runtimeBacklinkStatus,
          runtimeBacklinkRule: 'pain_events.runtime_task_id is corroborating, non-atomic evidence only; pain_diagnoses.pain_id = tasks.input_ref plus task_id/kind is the strong chain',
          directTaskExists: Boolean(directTask),
          reverseInputRefTaskIds: reverseTasks.map((task) => task.task_id),
          directTaskCreatedAt: directTask?.created_at ?? null,
          signedWriteLatencyMs: directTask && ms(directTask.created_at) !== null && ms(pain.created_at) !== null ? ms(directTask.created_at) - ms(pain.created_at) : null,
          writerObservedOrdering: directTask ? ordering(pain.created_at, directTask.created_at) : null,
          taskContractProblems: directTask ? taskValidation.get(directTask.task_id)?.problems ?? [] : [],
          painDiagnosisRows: diagnosisRecords.length,
          painDiagnosisLineageRows: diagnosisLineageRows.map((entry) => ({ id: entry.row.id, taskId: entry.row.task_id, status: entry.lineage?.status ?? 'unvalidated', mismatchFields: entry.lineage?.mismatchFields ?? [], inputRef: entry.lineage?.inputRef ?? null, sourcePainId: entry.lineage?.sourcePainId ?? null })),
        },
        stateChain: {
          taskCountByKind: Object.fromEntries([...reverseTasks.reduce((acc, task) => acc.set(task.task_kind, (acc.get(task.task_kind) ?? 0) + 1), new Map())].sort()),
          runCount: runs.length,
          artifactCount: artifacts.length,
          piArtifactCount: piArtifacts.length,
          principleCandidateCount: candidates.length,
        },
        researchPaths: {
          pipelineReplay: { status: admissionSample ? (admissionSample.pathReadiness?.PIPELINE_REPLAY === 'READY' ? 'probe_ready' : 'probe_blocked') : pipelineStatus, blockerSummary: blockerSummary(admissionSample?.pathBlockers?.PIPELINE_REPLAY) },
          expectationLabeling: { status: admissionSample ? (expectationReady ? 'probe_ready' : 'probe_blocked') : (!probeUsable ? (frozen ? 'unavailable_probe_input' : (pipelineStatus === 'trajectory_context_candidate' ? 'supplementable_needs_owner_expectation' : 'not_recoverable_host_or_trajectory_unavailable')) : (frozen ? 'probe_sample_missing' : (pipelineStatus === 'trajectory_context_candidate' ? 'supplementable_needs_owner_expectation' : 'not_recoverable_host_or_trajectory_unavailable'))), blockerSummary: blockerSummary(admissionSample?.pathBlockers?.EXPECTATION_LABELING) },
          behaviorBranch: { status: admissionSample ? (admissionSample.pathReadiness?.BEHAVIOR_BRANCH === 'READY' ? 'probe_ready' : 'probe_blocked') : (validEnvBefore.length > 0 ? 'lineage_candidate' : 'unrecoverable_environment_unavailable'), blockerSummary: blockerSummary(admissionSample?.pathBlockers?.BEHAVIOR_BRANCH) },
        },
      };
    });

    const diagnosisToPain = diagnosticianTasks.map((task) => {
      const validation = taskValidation.get(task.task_id);
      const inputRef = validation?.inputRef ?? null;
      const sourcePain = validation?.sourcePainId ?? null;
      let status;
      if (!inputRef || validation?.diagnosticParseable !== true || !sourcePain) status = 'incomplete_lineage_evidence';
      else if (sourcePain !== inputRef) status = 'lineage_mismatch';
      else if (!painByCanonical.has(inputRef)) status = 'missing_pain_anchor';
      else if (duplicateCanonical.has(inputRef)) status = 'ambiguous_duplicate_pain_anchor';
      else status = 'matched';
      return { taskId: task.task_id, inputRef, sourcePainId: sourcePain, status, contractProblems: validation?.problems ?? [] };
    });
    const runById = new Map(runRows.map((row) => [row.run_id, row]));
    const artifactById = new Map(artifactRows.map((row) => [row.artifact_id, row]));
    const painDiagnosisToPain = painDiagnosisRows.map((row) => {
      const lineage = painDiagnosisLineageByRowId.get(row.id) ?? { status: 'unvalidated', mismatchFields: [], inputRef: null, sourcePainId: null };
      const lineageStatus = lineage.status;
      const problems = [lineageStatus === 'matched' ? null : lineageStatus].filter(Boolean);
      if (row.id !== `${row.task_id}::${row.diagnosis_id}`) problems.push('idempotency_id_mismatch');
      if (!CATEGORIES.has(row.category)) problems.push('invalid_category');
      if (!(row.confidence === null || (typeof row.confidence === 'number' && row.confidence >= 0 && row.confidence <= 1))) problems.push('invalid_confidence');
      if (ms(row.created_at) === null) problems.push('invalid_created_at');
      if (!nonEmpty(row.root_cause)) problems.push('empty_root_cause');
      let evidence = null;
      try { evidence = row.evidence_json === null ? [] : JSON.parse(row.evidence_json); } catch { evidence = null; }
      if (!Array.isArray(evidence) || evidence.some((entry) => !isObject(entry) || !nonEmpty(entry.sourceRef) || !nonEmpty(entry.note))) problems.push('invalid_evidence_json');
      if (row.artifact_id !== null && !artifactById.has(row.artifact_id)) problems.push('missing_artifact_anchor');
      return { id: row.id, painId: row.pain_id, taskId: row.task_id, status: lineageStatus, mismatchFields: lineage.mismatchFields ?? [], inputRef: lineage.inputRef ?? null, sourcePainId: lineage.sourcePainId ?? null, problems };
    });
    const stateChainValidation = {
      tasks: { total: taskRows.length, diagnosticianTasks: diagnosticianTasks.length, malformedDiagnosticianTasks: malformedDiagnosticianTaskCount, invalidCreatedAt: taskRows.filter((row) => ms(row.created_at) === null || ms(row.updated_at) === null).length },
      runs: { total: runRows.length, missingTaskAnchor: runRows.filter((row) => !tasksById.has(row.task_id)).length, invalidTimeOrdering: runRows.filter(invalidRunChronology).length },
      artifacts: { total: artifactRows.length, missingRunAnchor: artifactRows.filter((row) => !runById.has(row.run_id)).length, missingTaskAnchor: artifactRows.filter((row) => !tasksById.has(row.task_id)).length, taskRunMismatch: artifactRows.filter((row) => runById.has(row.run_id) && runById.get(row.run_id).task_id !== row.task_id).length, invalidCreatedAt: artifactRows.filter((row) => ms(row.created_at) === null).length },
      piArtifacts: { total: piRows.length, missingSourceTaskAnchor: piRows.filter((row) => row.source_task_id !== null && !tasksById.has(row.source_task_id)).length, invalidCreatedAt: piRows.filter((row) => ms(row.created_at) === null).length },
      principleCandidates: { total: candidateRows.length, missingTaskAnchor: candidateRows.filter((row) => !tasksById.has(row.task_id)).length, missingArtifactAnchor: candidateRows.filter((row) => row.artifact_id !== null && !artifactById.has(row.artifact_id)).length, missingSourceRunAnchor: candidateRows.filter((row) => row.source_run_id !== null && !runById.has(row.source_run_id)).length, invalidCreatedAt: candidateRows.filter((row) => ms(row.created_at) === null).length },
    };
    const toolItems = tools.map((tool) => {
      let status;
      if (!toolCols.has('turn_id')) status = 'unavailable_schema_no_turn_id';
      else if (!tool.turn_id) status = 'missing_turn_id';
      else {
        const n = assistantRuns.get(`${tool.session_id}\0${tool.turn_id}`) ?? 0;
        status = n === 1 ? 'matched' : n > 1 ? 'ambiguous_turn_anchor' : 'missing_turn_anchor';
      }
      return { id: tool.id, sessionId: tool.session_id, status };
    });

    const environmentProblemCounts = {};
    for (const row of envRows) for (const problem of row.contractProblems) environmentProblemCounts[problem] = (environmentProblemCounts[problem] ?? 0) + 1;
    const environmentSnapshotValidation = { total: envRows.length, contractValid: envRows.filter((row) => row.contractValid).length, contractInvalid: envRows.filter((row) => !row.contractValid).length, problemCounts: environmentProblemCounts, availability: evidenceAvailability.environmentSnapshots };
    const painProblemCounts = {};
    for (const row of perPain) for (const problem of row.painRowProblems) painProblemCounts[problem] = (painProblemCounts[problem] ?? 0) + 1;
    const painRowValidation = { total: perPain.length, valid: perPain.filter((row) => row.painRowProblems.length === 0).length, invalid: perPain.filter((row) => row.painRowProblems.length > 0).length, problemCounts: painProblemCounts };

    const groupMap = new Map();
    for (const pain of painRows) {
      const key = pain.session_id || '(missing-session)';
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key).push(pain);
    }
    const perPainByEventId = new Map(perPain.map((row) => [row.painEventId, row]));
    const sourceGroups = [...groupMap.entries()].map(([sessionId, rows]) => {
      const evidenceRows = rows.map((pain) => perPainByEventId.get(pain.id)?.sessionEvidence).filter(Boolean);
      const independent = evidenceRows.some((row) => row.independent === true);
      const statuses = [...new Set(evidenceRows.map((row) => row.status))].sort();
      return { sourceGroupId: hashGroup('sg', `session:${sessionId}`), rule: 'deterministic:one-trajectory-session-is-one-mechanical-source-group; independence requires at least one strictly pre-pain verified session binding', sessionId, sessionEvidenceStatus: independent ? 'VERIFIED_SESSION' : (statuses.length === 1 ? statuses[0] : 'MIXED_UNVERIFIED'), sessionEvidenceStatusCounts: Object.fromEntries(statuses.map((status) => [status, evidenceRows.filter((row) => row.status === status).length])), independent, painCount: rows.length, painEventIds: rows.map((row) => row.id), canonicalPainIds: rows.map((row) => row.canonical_pain_id ?? null), frozenPainCount: rows.filter((row) => row.canonical_pain_id && frozenByOriginalPain.has(row.canonical_pain_id)).length, distinctHosts: [...new Set(rows.map((row) => row.host_kind).filter(validHost))].sort(), unknownHostPainCount: rows.filter((row) => !validHost(row.host_kind)).length };
    });
    const blobRefs = [...users, ...assistants].map((row) => row.blob_ref).filter(Boolean);
    const blobStatusCounts = {};
    for (const ref of blobRefs) { const status = blobStatusForRef(ref).status; blobStatusCounts[status] = (blobStatusCounts[status] ?? 0) + 1; }
    const contentStatusCounts = {};
    for (const row of [...users, ...assistants]) { const status = turnContentStatus(row); contentStatusCounts[status] = (contentStatusCounts[status] ?? 0) + 1; }

    const pipelineCandidates = perPain.filter((row) => ['trajectory_context_candidate', 'probe_ready'].includes(row.researchPaths.pipelineReplay.status) && row.sessionEvidence.independent);
    const allFrozenRows = perPain.filter((row) => row.frozenSampleId);
    const frozenRows = allFrozenRows.filter((row) => row.sessionEvidence.independent);
    const frozenIds = new Set(allFrozenRows.map((row) => row.canonicalPainId));
    const frozenSessions = new Set(frozenRows.map((row) => row.sessionId));
    const frozenRawSessions = new Set(allFrozenRows.map((row) => row.sessionId));
    const newPipelineCandidates = pipelineCandidates.filter((row) => !frozenIds.has(row.canonicalPainId));
    const candidateSessions = new Set(pipelineCandidates.map((row) => row.sessionId));
    const frozenCandidateSessions = new Set(pipelineCandidates.filter((row) => frozenIds.has(row.canonicalPainId)).map((row) => row.sessionId));
    const newCandidateSessions = new Set(newPipelineCandidates.map((row) => row.sessionId));
    const novelCandidateSessions = [...newCandidateSessions].filter((session) => !frozenSessions.has(session));
    const strongLineageCandidates = pipelineCandidates.filter((row) => row.diagnosisLinkage.status === 'matched');
    const strongLineageCandidateSessions = new Set(strongLineageCandidates.map((row) => row.sessionId));
    const strongLineageFrozenCandidates = strongLineageCandidates.filter((row) => frozenIds.has(row.canonicalPainId));
    const strongLineageFrozenSessions = new Set(strongLineageFrozenCandidates.map((row) => row.sessionId));
    const strongLineageNewCandidates = strongLineageCandidates.filter((row) => !frozenIds.has(row.canonicalPainId));
    const strongLineageNewSessions = new Set(strongLineageNewCandidates.map((row) => row.sessionId));
    const strongLineageNovelSessions = [...strongLineageNewSessions].filter((session) => !frozenSessions.has(session));
    const expectationReady = perPain.filter((row) => row.strictEvidence.expectationProbeReady);
    const expectationSupplementable = perPain.filter((row) => row.researchPaths.expectationLabeling.status === 'supplementable_needs_owner_expectation');
    const unrecoverable = perPain.filter((row) => row.researchPaths.pipelineReplay.status.startsWith('not_recoverable'));
    const validHosts = [...new Set(painRows.map((row) => row.host_kind).filter(validHost))].sort();
    const independentSessions = new Set(perPain.filter((row) => row.sessionEvidence.independent).map((row) => row.sessionId));
    const independentGroups = sourceGroups.filter((group) => group.independent);
    const sessionPainStatusCounts = {};
    for (const row of perPain) sessionPainStatusCounts[row.sessionEvidence.status] = (sessionPainStatusCounts[row.sessionEvidence.status] ?? 0) + 1;
    const sessionGroupStatusCounts = {};
    for (const group of sourceGroups) sessionGroupStatusCounts[group.sessionEvidenceStatus] = (sessionGroupStatusCounts[group.sessionEvidenceStatus] ?? 0) + 1;
    const strictComponents = {
      canonicalPainAnchorUnique: perPain.filter((p) => p.strictEvidence.canonicalPainAnchorUnique).length,
      validHostAttribution: perPain.filter((p) => p.strictEvidence.validHostAttribution).length,
      verifiedRealSession: perPain.filter((p) => p.strictEvidence.verifiedRealSession).length,
      recoverableConversationContent: perPain.filter((p) => p.strictEvidence.recoverableConversationContent).length,
      relevantPrePainToolActionEvidence: perPain.filter((p) => p.strictEvidence.relevantPrePainToolActionEvidence).length,
      exactToolTurnAssociation: perPain.filter((p) => p.strictEvidence.exactToolTurnAssociation).length,
      digestValidatedEnvironmentEvidence: perPain.filter((p) => p.strictEvidence.digestValidatedEnvironmentEvidence).length,
      expectationProbeReady: expectationReady.length,
      validatedTimeOrdering: perPain.filter((p) => p.strictEvidence.validatedTimeOrdering).length,
    };
    const strictComplete = perPain.filter((p) => p.strictEvidence.strictCompleteEvent).length;
    const sourceGroupIdBySession = new Map(sourceGroups.map((group) => [group.sessionId, group.sourceGroupId]));
    const sourceGroupIdsForSessions = (sessionSet) => [...sessionSet].map((session) => sourceGroupIdBySession.get(session ?? '(missing-session)')).filter(Boolean).sort();
    const sourceGroupIds = {
      original_source_groups: sourceGroups.map((group) => group.sourceGroupId).sort(),
      verified_independent_source_groups: independentGroups.map((group) => group.sourceGroupId).sort(),
      unbound_session_groups: sourceGroups.filter((group) => group.sessionEvidenceStatus === 'UNBOUND_SESSION').map((group) => group.sourceGroupId).sort(),
      missing_session_groups: sourceGroups.filter((group) => group.sessionEvidenceStatus === 'MISSING_SESSION').map((group) => group.sourceGroupId).sort(),
      invalid_session_groups: sourceGroups.filter((group) => group.sessionEvidenceStatus === 'INVALID_SESSION').map((group) => group.sourceGroupId).sort(),
      candidate_independent_source_groups: sourceGroupIdsForSessions(candidateSessions),
      frozen_sample_source_groups: sourceGroupIdsForSessions(frozenRawSessions),
    };

    const coreMetrics = {
      painEventsTotal: painRows.length,
      uniqueCanonicalPainIds: new Set(painRows.map((row) => row.canonical_pain_id).filter(Boolean)).size,
      duplicateCanonicalPainIds: duplicateCanonical.size,
      nullCanonicalPainIds: painRows.filter((row) => !row.canonical_pain_id).length,
      rawDistinctSessionIds: new Set(painRows.map((row) => row.session_id)).size,
      originalSourceGroups: sourceGroups.length,
      original_source_groups: sourceGroups.length,
      verifiedIndependentSessions: independentSessions.size,
      verifiedIndependentSourceGroups: independentGroups.length,
      verified_independent_source_groups: independentGroups.length,
      independentSourceGroups: independentGroups.length,
      unboundSessionGroups: sessionGroupStatusCounts.UNBOUND_SESSION ?? 0,
      unbound_session_groups: sessionGroupStatusCounts.UNBOUND_SESSION ?? 0,
      missingSessionGroups: sessionGroupStatusCounts.MISSING_SESSION ?? 0,
      missing_session_groups: sessionGroupStatusCounts.MISSING_SESSION ?? 0,
      invalidSessionGroups: sessionGroupStatusCounts.INVALID_SESSION ?? 0,
      invalid_session_groups: sessionGroupStatusCounts.INVALID_SESSION ?? 0,
      verifiedSessionPainRows: sessionPainStatusCounts.VERIFIED_SESSION ?? 0,
      unboundSessionPainRows: sessionPainStatusCounts.UNBOUND_SESSION ?? 0,
      missingSessionPainRows: sessionPainStatusCounts.MISSING_SESSION ?? 0,
      invalidSessionPainRows: sessionPainStatusCounts.INVALID_SESSION ?? 0,
      sentinelOrUnverifiedPainRows: perPain.filter((row) => !row.sessionEvidence.independent).length,
      confirmedHostCount: validHosts.length,
      unknownOrInvalidHostPainCount: painRows.filter((row) => !validHost(row.host_kind)).length,
      trajectoryWithAnyExecutionEvidence: perPain.filter((p) => p.linkage.sessionVerified && (p.linkage.trajectoryRowsBeforePain.userTurns + p.linkage.trajectoryRowsBeforePain.assistantTurns + p.linkage.trajectoryRowsBeforePain.toolCalls) > 0).length,
      trajectoryWithConversationEvidence: perPain.filter((p) => p.linkage.trajectoryRowsBeforePain.userTurns > 0 && p.linkage.trajectoryRowsBeforePain.assistantTurns > 0).length,
      trajectoryWithConversationAndActionEvidence: perPain.filter((p) => p.linkage.trajectoryRowsBeforePain.userTurns > 0 && p.linkage.trajectoryRowsBeforePain.assistantTurns > 0 && p.linkage.trajectoryRowsBeforePain.toolCalls > 0).length,
      painToDiagnosisMatched: painLinkageItems.filter((row) => row.status === 'matched').length,
      painToDiagnosisLineageMismatch: painLinkageItems.filter((row) => row.status === 'lineage_mismatch').length,
      painToDiagnosisSkewWindowCandidates: painLinkageItems.filter((row) => row.status === 'skew_window_candidate').length,
      painDiagnosisRowsMatched: painDiagnosisToPain.filter((row) => row.status === 'matched').length,
      malformedDiagnosticianTasks: malformedDiagnosticianTaskCount,
      toolCallsTotal: tools.length,
      toolAttributionMatched: toolItems.filter((row) => row.status === 'matched').length,
      toolAttributionUnavailableSchema: toolItems.filter((row) => row.status === 'unavailable_schema_no_turn_id').length,
      blobReferencedRows: blobRefs.length,
      blobContentVerifiedReferences: blobStatusCounts[BLOB_CONTENT_VERIFIED] ?? 0,
      blobReferenceUnverifiedReferences: blobStatusCounts[BLOB_REFERENCE_UNVERIFIED] ?? 0,
      blobMissingReferences: blobStatusCounts[BLOB_MISSING] ?? 0,
      inlineContentPresentRows: [...users, ...assistants].filter((row) => row.hasRaw).length,
      contentMissingRows: [...users, ...assistants].filter((row) => !row.hasRaw && !row.blob_ref).length,
      strictCompleteEvents: strictComplete,
      strictCanonicalPainAnchorUnique: strictComponents.canonicalPainAnchorUnique,
      strictValidHostAttribution: strictComponents.validHostAttribution,
      strictVerifiedRealSession: strictComponents.verifiedRealSession,
      strictRecoverableConversationContent: strictComponents.recoverableConversationContent,
      strictRelevantPrePainToolActionEvidence: strictComponents.relevantPrePainToolActionEvidence,
      strictExactToolTurnAssociation: strictComponents.exactToolTurnAssociation,
      strictDigestValidatedEnvironmentEvidence: strictComponents.digestValidatedEnvironmentEvidence,
      strictExpectationProbeReady: strictComponents.expectationProbeReady,
      strictValidatedTimeOrdering: strictComponents.validatedTimeOrdering,
      painDiagnosisRowsTotal: painDiagnosisToPain.length,
      painDiagnosisRowsMissingPainAnchor: painDiagnosisToPain.filter((row) => row.status === 'missing_pain_anchor').length,
      painDiagnosisRowsMissingTaskAnchor: painDiagnosisToPain.filter((row) => row.status === 'missing_task_anchor').length,
      painDiagnosisRowsInvalidTaskKind: painDiagnosisToPain.filter((row) => row.status === 'invalid_task_kind').length,
      painDiagnosisRowsLineageMismatch: painDiagnosisToPain.filter((row) => row.status === 'lineage_mismatch').length,
      painDiagnosisRowsIncompleteLineageEvidence: painDiagnosisToPain.filter((row) => row.status === 'incomplete_lineage_evidence').length,
      environmentSnapshotsTotal: envRows.length,
      environmentSnapshotsContractValid: envRows.filter((row) => row.contractValid).length,
      environmentSnapshotsContractInvalid: envRows.filter((row) => !row.contractValid).length,
      pipelineReplayCandidatesTotal: pipelineCandidates.length,
      pipelineReplayCandidatesFrozen: pipelineCandidates.filter((row) => frozenIds.has(row.canonicalPainId)).length,
      pipelineReplayCandidatesBeyondFrozen: newPipelineCandidates.length,
      pipelineReplayTrajectoryContextCandidatesTotal: pipelineCandidates.length,
      pipelineReplayTrajectoryContextCandidateGroups: candidateSessions.size,
      pipelineReplayStrongLineageCandidatesTotal: strongLineageCandidates.length,
      pipelineReplayStrongLineageCandidatesFrozen: strongLineageFrozenCandidates.length,
      pipelineReplayStrongLineageCandidatesBeyondFrozen: strongLineageNewCandidates.length,
      pipelineReplayStrongLineageCandidateGroups: strongLineageCandidateSessions.size,
      pipelineReplayStrongLineageFrozenCandidateGroups: strongLineageFrozenSessions.size,
      pipelineReplayStrongLineageNovelGroupsBeyondFrozen: strongLineageNovelSessions.length,
      frozenPainRows: allFrozenRows.length,
      frozenVerifiedPainRows: frozenRows.length,
      frozenSampleSourceGroups: frozenRawSessions.size,
      frozen_sample_source_groups: frozenRawSessions.size,
      frozenIndependentSourceGroups: frozenSessions.size,
      frozen_independent_source_groups: frozenSessions.size,
      frozenCandidateIndependentSourceGroups: frozenCandidateSessions.size,
      frozen_candidate_independent_source_groups: frozenCandidateSessions.size,
      candidateIndependentSourceGroups: candidateSessions.size,
      candidate_independent_source_groups: candidateSessions.size,
      novelIndependentGroupsBeyondFrozen: novelCandidateSessions.length,
      retainedFrozenPlusNovelSourceGroups: frozenSessions.size + novelCandidateSessions.length,
      totalIndependentResearchCases: strongLineageCandidateSessions.size,
      pipelineInsufficientRows: unrecoverable.length,
      expectationProbeReadyRows: expectationReady.length,
    };

    const report = {
      schema: REPORT_SCHEMA,
      generatedAt: new Date().toISOString(),
      readOnly: true,
      inputs: { layout: { input: layout.inputPath, inputKind: layout.inputKind, rootDir: layout.rootDir, snapshotDir: layout.snapshotDir }, files: inputFiles, sha256: inputHashes, dbSidecars },
      snapshotAdmission,
      evidenceAvailability,
      dbObjectValidation: { status: 'valid', requiredRule: 'producer core tables and audit-consumed columns must exist; conditional schema-v3 objects are required only for trajectory v3', optionalEvidenceRule: 'unavailable optional evidence is UNAVAILABLE_OPTIONAL_EVIDENCE, never a verified zero' },
      baseline: { mode: strictOk ? 'current-clean-slate' : 'legacy-forensic', state: { found: stateVersion, required: '004', versionsPresent: stateVersionRows }, trajectory: { found: trajectoryVersion, required: 3 }, warning: strictOk ? null : 'Frozen historical snapshot is below clean-slate baseline; results are explicit degraded forensic lineage evidence, not formal full-fidelity proof or proof of current writer correctness.' },
      snapshotConsistency: { evidenceFile: 'snapshot-report.json', takenAt: snapshotReport.takenAt, status: snapshotManifest?.consistencyStatus ?? snapshotReport.consistencyStatus ?? 'UNPROVEN', formal: snapshotManifest !== null, digestFindings: snapshotReportDigestFindings, corroboration: snapshotReportCorroboration, note: 'Cross-database capture consistency is separate from cross-database write latency; pain_events.runtime_task_id is corroborating only and is never treated as the atomic lineage invariant.' },
      tableCounts: { state: Object.fromEntries(['tasks', 'runs', 'artifacts', 'pain_diagnoses', 'pi_artifacts', 'principle_candidates'].map((name) => [name, count(state, name)])), trajectory: Object.fromEntries(['sessions', 'pain_events', 'user_turns', 'assistant_turns', 'tool_calls', 'environment_snapshots'].map((name) => [name, count(traj, name)])) },
      integrity: { stateIntegrityCheck: state.pragma('integrity_check', { simple: true }), trajectoryIntegrityCheck: traj.pragma('integrity_check', { simple: true }) },
      inventory: { painEvents: { total: painRows.length, uniqueCanonicalIds: coreMetrics.uniqueCanonicalPainIds, nullCanonicalIds: coreMetrics.nullCanonicalPainIds, duplicateCanonicalIds: duplicateCanonical.size } },
      painRowValidation,
      independence: {
        sessions: { count: independentSessions.size, rawDistinctCount: coreMetrics.rawDistinctSessionIds, denominator: painRows.length, painStatusCounts: sessionPainStatusCounts, rule: 'VERIFIED_SESSION requires a non-sentinel sessions row and independent host trajectory rows strictly before the pain timestamp' },
        sourceGroups: {
          count: independentGroups.length,
          rawMechanicalCount: sourceGroups.length,
          original_source_groups: sourceGroups.length,
          verified_independent_source_groups: independentGroups.length,
          unbound_session_groups: sessionGroupStatusCounts.UNBOUND_SESSION ?? 0,
          missing_session_groups: sessionGroupStatusCounts.MISSING_SESSION ?? 0,
          invalid_session_groups: sessionGroupStatusCounts.INVALID_SESSION ?? 0,
          candidate_independent_source_groups: candidateSessions.size,
          frozen_sample_source_groups: frozenRawSessions.size,
          ids: sourceGroupIds,
          denominator: painRows.length,
          groupStatusCounts: sessionGroupStatusCounts,
          rule: 'a mechanical session group is independent only when at least one pain in it has VERIFIED_SESSION evidence; cli and unknown are sentinel INVALID_SESSION values',
        },
        confirmedHosts: { count: validHosts.length, values: validHosts, unknownHostPainCount: coreMetrics.unknownOrInvalidHostPainCount, denominator: painRows.length },
      },
      trajectoryCoverage: {
        withAnyExecutionTrajectory: { count: coreMetrics.trajectoryWithAnyExecutionEvidence, denominator: painRows.length },
        withConversationEvidence: { count: coreMetrics.trajectoryWithConversationEvidence, denominator: painRows.length },
        withConversationAndActionEvidence: { count: coreMetrics.trajectoryWithConversationAndActionEvidence, denominator: painRows.length },
      },
      diagnosisLinkage: {
        painToDiagnosis: { total: painRows.length, statusCounts: statusCounts(painLinkageItems), items: painLinkageItems },
        diagnosisToPain: { total: diagnosisToPain.length, statusCounts: statusCounts(diagnosisToPain), items: diagnosisToPain },
        painDiagnosisToPain: { total: painDiagnosisToPain.length, statusCounts: statusCounts(painDiagnosisToPain), items: painDiagnosisToPain },
      },
      stateChainValidation,
      toolAttribution: { total: tools.length, statusCounts: statusCounts(toolItems), availability: evidenceAvailability.exactToolTurnAssociation, note: toolCols.has('turn_id') ? 'turn_id is compared to assistant_turns.run_id only; host capability is not inferred.' : 'schema has no tool_calls.turn_id column; exact turn association is unavailable for every row.' },
      environmentSnapshotValidation,
      blobCoverage: { referencedRows: blobRefs.length, manifestPresent: blobStoreAvailable, availability: evidenceAvailability.blobStore, statusCounts: blobStatusCounts, contentStatusCounts, stateMachine: [INLINE_CONTENT_PRESENT, BLOB_CONTENT_VERIFIED, BLOB_REFERENCE_UNVERIFIED, BLOB_MISSING, CONTENT_MISSING], manifestEntries: snapshotManifest?.blobManifest?.byRef.size ?? 0, verifiedManifestEntries: [...blobPayloads.byRef.values()].filter((row) => row.digestVerified).length, payloadFailures: blobPayloads.failures, rawAnchors: { userTurnsWithRawOrBlob: users.filter((row) => row.hasRaw || row.blob_ref).length, assistantTurnsWithRawOrBlob: assistants.filter((row) => row.hasRaw || row.blob_ref).length } },
      strictCompleteEventComponents: { counts: strictComponents, denominator: painRows.length, strictCompleteEvents: strictComplete, rule: 'every evidence component must be true; unavailable optional/schema evidence is never counted as verified' },
      researchSummary: {
        pipelineReplayCandidates: { total: pipelineCandidates.length, frozen: coreMetrics.pipelineReplayCandidatesFrozen, beyondFrozen16: newPipelineCandidates.length, denominator: painRows.length, meaning: 'trajectory-context candidates only; this tier does not claim cross-database diagnosis lineage' },
        strongLineagePipelineReplayCandidates: { total: strongLineageCandidates.length, frozen: strongLineageFrozenCandidates.length, beyondFrozen16: strongLineageNewCandidates.length, sourceGroups: strongLineageCandidateSessions.size, frozenSourceGroups: strongLineageFrozenSessions.size, novelBeyondFrozenSourceGroups: strongLineageNovelSessions.length, denominator: painRows.length, meaning: 'conservative research-candidate tier requiring both trajectory context and matched pain_diagnoses strong lineage' },
        candidateIndependence: { allCandidatePains: pipelineCandidates.length, allCandidateSourceGroups: candidateSessions.size, strongLineagePains: strongLineageCandidates.length, strongLineageSourceGroups: strongLineageCandidateSessions.size, frozenPainsRetained: allFrozenRows.length, frozenPainsVerifiedSession: frozenRows.length, frozenSourceGroupsRetained: frozenRawSessions.size, frozenSourceGroupsVerifiedSession: frozenSessions.size, frozenCandidateSourceGroups: frozenCandidateSessions.size, strongLineageFrozenCandidateSourceGroups: strongLineageFrozenSessions.size, beyondFrozenPains: newPipelineCandidates.length, beyondFrozenSourceGroups: newCandidateSessions.size, strongLineageBeyondFrozenPains: strongLineageNewCandidates.length, strongLineageBeyondFrozenSourceGroups: strongLineageNewSessions.size, novelBeyondFrozenSourceGroups: novelCandidateSessions.length, strongLineageNovelBeyondFrozenSourceGroups: strongLineageNovelSessions.length, unionFrozenPlusNovelSourceGroups: frozenSessions.size + novelCandidateSessions.length, usableIndependentResearchCaseSourceGroups: strongLineageCandidateSessions.size, interpretation: 'usableIndependentResearchCaseSourceGroups is conservative: only source groups with at least one trajectory-context candidate whose pain_diagnoses strong lineage is matched; trajectory-only rows remain lower-confidence mining leads', denominator: painRows.length },
        expectationLabeling: { probeReady: expectationReady.length, supplementableNeedsOwnerExpectation: expectationSupplementable.length, unavailableProbeInput: expectationAvailability === 'UNAVAILABLE_OPTIONAL_EVIDENCE', denominator: painRows.length },
        behaviorBranchCandidates: { total: perPain.filter((row) => row.researchPaths.behaviorBranch.status !== 'unrecoverable_environment_unavailable' && row.researchPaths.behaviorBranch.status !== 'probe_blocked').length, denominator: painRows.length },
        unrecoverableForPipelineReplay: { total: unrecoverable.length, denominator: painRows.length },
      },
      coreMetrics,
      sourceGroups,
      perPain,
    };

    state.close(); state = null;
    traj.close(); traj = null;
    const post = { stateDbSha256: sha256File(statePath), trajectoryDbSha256: sha256File(trajectoryPath) };
    const unchanged = post.stateDbSha256 === inputHashes.stateDbSha256 && post.trajectoryDbSha256 === inputHashes.trajectoryDbSha256;
    report.integrity.immutability = { status: unchanged ? 'unchanged' : 'mutated', pre: { stateDbSha256: inputHashes.stateDbSha256, trajectoryDbSha256: inputHashes.trajectoryDbSha256 }, post, stagedReadonlyCopies: true };
    if (!unchanged) fail('snapshot_db_mutated_during_audit', { pre: report.integrity.immutability.pre, post });

    mkdirSync(path.dirname(outDir), { recursive: true });
    mkdirSync(outDir, { recursive: false });
    writeFileSync(path.join(outDir, 'historical-lineage-audit.json'), `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ ok: true, out: outDir, painEvents: painRows.length, schema: report.schema, snapshotAdmission: { formality: report.snapshotAdmission.formality, status: report.snapshotAdmission.status, mode: report.snapshotAdmission.mode } })}\n`);
  } catch (error) {
    if (error instanceof AuditFailure) {
      console.error(JSON.stringify({ ok: false, reason: error.reason, ...error.detail }));
      process.exitCode = error.exitCode;
    } else {
      console.error(JSON.stringify({ ok: false, reason: 'internal_error', detail: String(error?.message ?? error).slice(0, 200) }));
      process.exitCode = 1;
    }
  } finally {
    try { if (state) state.close(); } catch { /* cleanup */ }
    try { if (traj) traj.close(); } catch { /* cleanup */ }
    if (stagingRoot) rmSync(stagingRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
