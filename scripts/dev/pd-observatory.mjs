#!/usr/bin/env node
// PD Observatory — the single lightweight development entry point.
// Reads only caller-provided synthetic fixtures or an in-memory redacted
// projection supplied by a trusted maintenance caller. Never opens a real
// workspace database, never writes product state, never makes network calls.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  analyze,
  compare,
  computeDiff,
  digest,
  requireFact as check,
  validateWindow,
  normalizeReport,
  CHECK_IDS,
  HOSTS,
  SOURCES,
  LIMITS,
  OBSERVER_VERSION,
  THRESHOLDS_VERSION,
} from './observatory-checks.mjs';

const root = fs.realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)));
const home = path.join(os.homedir(), '.pd');
const inputRoot = path.join(root, '.tmp', 'observatory');
const saved = path.join(root, 'artifacts', 'pd-observatory');
// Resolved managed directories for this engine instance. Trusted maintenance
// wrappers (e.g. observatory-live.mjs) read these from the SAME engine instance
// they delegate main() to so scope/plan/report paths never diverge or fall back
// to a repo cwd. Bare CLI and default main(argv, projection) are unchanged.
export function storageDirs() {
  return { root, inputRoot, saved };
}
const mb = 1024 * 1024;
const NAME = /^[a-zA-Z0-9_-]{1,90}\.json$/;

// Windows path aliasing: the same file can be spelled with an 8.3 short name
// (ADMINI~1 for Administrator), case variants, or through a symlink. Only the
// first two are ALIASES of the real path; a symlink resolves elsewhere. This
// check verifies, segment by segment, that every divergent prefix of the
// caller's spelling resolves to EXACTLY the corresponding prefix of the real
// path and traverses no symlink — so aliasing passes, escapes fail closed.
function isRealPathAlias(spelled, real) {
  const norm = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  if (norm(spelled) === norm(real)) return true;
  const segs = spelled.split(path.sep);
  const realSegs = real.split(path.sep);
  if (segs.length !== realSegs.length) return false;
  for (let i = 0; i < segs.length; i++) {
    if (segs[i] === realSegs[i]) continue;
    const probe = segs.slice(0, i + 1).join(path.sep);
    let st;
    try {
      st = fs.lstatSync(probe);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
    try {
      if (norm(fs.realpathSync.native(probe)) !== norm(realSegs.slice(0, i + 1).join(path.sep))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function safe(p) {
  check(typeof p === 'string', 'unsafe_path');
  const rp = path.resolve(p);
  // The caller's spelling must be an alias (case / 8.3 short name) of the
  // real path, never an escape through a symlink. The realpath check itself
  // is never skipped.
  check(isRealPathAlias(rp, fs.realpathSync.native(rp)), 'unsafe_path');
  let st = fs.lstatSync(p);
  // NTFS link counts are eventually consistent under parallel volume load;
  // retry briefly. A genuinely multi-linked (externally replaced) file stays
  // multi-linked and is still refused, so the guard itself is not weakened.
  for (let i = 0; st.isFile() && st.nlink !== 1 && i < 3; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    st = fs.lstatSync(p);
  }
  check(!st.isSymbolicLink() && (st.isDirectory() || (st.isFile() && st.nlink === 1)), 'unsafe_path');
  return st;
}
function read(p, max = mb) {
  const st = safe(p);
  check(st.isFile() && st.size <= max, st.isFile() ? 'read_limit' : 'unsafe_path');
  const data = fs.readFileSync(p);
  check(data.length <= max && data.length === st.size, 'source_changed');
  return data.toString('utf8').replace(/^\uFEFF/, '');
}
function parseJson(p, max = mb, reason = 'invalid_evidence') {
  try {
    return JSON.parse(read(p, max));
  } catch (err) {
    if (err && err.message && ['unsafe_path', 'read_limit', 'source_changed'].includes(err.message)) throw err;
    throw new Error(reason);
  }
}
function named(dir, name, reason = 'invalid_name') {
  check(typeof name === 'string' && NAME.test(name), reason);
  return parseJson(path.join(dir, name), mb, 'invalid_evidence');
}
function namedSource(name) {
  check(typeof name === 'string' && NAME.test(name), 'invalid_name');
  return parseJson(path.join(inputRoot, name), LIMITS.maxSourceBytes, 'invalid_evidence');
}
function safeDir(dir, create = false) {
  if (!fs.existsSync(dir)) {
    if (!create) check(false, 'unsafe_path');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  check(isRealPathAlias(path.resolve(dir), fs.realpathSync.native(dir)), 'unsafe_path');
  const st = fs.lstatSync(dir);
  check(!st.isSymbolicLink() && st.isDirectory(), 'unsafe_path');
  return st;
}

// ── Independent file enumeration for Codex rollout identities ────────────────
// No transcript contents, no symlink traversal. The product locator is
// challenged by this independent count; a single locator answer cannot prove
// it was unique.
export function auditFiles(base, session) {
  try {
    const todo = [path.join(base, 'sessions')];
    let active = 0;
    let archived = 0;
    let visited = 0;
    while (todo.length) {
      const dir = todo.pop();
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return 'unknown';
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (++visited > 5000) return 'unknown';
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) todo.push(path.join(dir, e.name));
        else if (e.isFile() && e.name.startsWith('rollout-')) {
          const name = e.name.toLowerCase();
          if (name.endsWith('-' + session + '.jsonl')) active++;
          if (name.endsWith('-' + session + '.jsonl.zst')) archived++;
        }
      }
    }
    if (active > 1 || (!active && archived > 1)) return 'ambiguous';
    return active ? 'live' : archived ? 'archived' : 'absent';
  } catch {
    return 'unknown';
  }
}

function stringList(v) {
  return typeof v === 'string' && v.length ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];
}

const KNOWN_REASONS = new Set([
  'baseline_finding_for_target',
  'snapshot_failed',
  'maintenance_authorization_required',
  'authorization_changed',
  'consent_denied',
  'invalid_scope',
  'invalid_options',
  'invalid_evidence',
  'invalid_plan',
  'plan_seal_missing',
  'plan_digest_mismatch',
  'report_seal_missing',
  'report_digest_mismatch',
  'invalid_report',
  'overlapping_windows',
  'binding_unverified',
  'unsafe_path',
  'unsafe_output',
  'retention_limit',
  'unsupported_source',
  'unsupported_check',
  'invalid_window',
  'read_limit',
  'output_limit',
  'fixture_only',
  'invalid_name',
  'source_changed',
  'cleanup_failed',
]);
const INTERNAL_REASONS = new Set(['cleanup_failed', 'output_limit', 'snapshot_failed']);

const DEFAULT_CHECKS = (host) => (host === 'codex' ? [...CHECK_IDS] : CHECK_IDS.filter((c) => c !== 'OBS-01'));
const HOST_DEFAULT_CHECK = (host) => (host === 'codex' ? 'OBS-01' : 'OBS-04');

function validateScope(raw) {
  check(
    raw && raw.schema === 'pd.observatory.scope.v1' && Array.isArray(raw.hosts) && raw.hosts.length > 0,
    'invalid_scope',
  );
  const allowedKeys = ['schema', 'workspace', 'hosts', 'sources', 'fixture', 'inputs'];
  check(Object.keys(raw).every((k) => allowedKeys.includes(k)), 'invalid_scope');
  check(typeof raw.workspace === 'string' && raw.workspace.length > 0 && raw.workspace.length <= 1024, 'invalid_scope');
  check(!/[\u0000-\u001f]/.test(raw.workspace), 'invalid_scope');
  check(
    raw.hosts.every((h) => HOSTS.includes(h)) && new Set(raw.hosts).size === raw.hosts.length,
    'invalid_scope',
  );
  check(Array.isArray(raw.sources) && raw.sources.length > 0 && new Set(raw.sources).size === raw.sources.length, 'invalid_scope');
  check(raw.sources.every((s) => SOURCES.includes(s) || s === 'fixture' || s === 'projection'), 'invalid_scope');
  if (raw.inputs !== undefined) {
    check(Array.isArray(raw.inputs) && raw.inputs.length <= 64, 'invalid_scope');
    for (const i of raw.inputs) {
      check(i && typeof i === 'object' && !Array.isArray(i), 'invalid_scope');
      check(Object.keys(i).every((k) => ['source', 'host', 'ref'].includes(k)), 'invalid_scope');
      check(SOURCES.includes(i.source) && HOSTS.includes(i.host) && NAME.test(i.ref), 'invalid_scope');
    }
  }
  return raw;
}

function versionsOf(sourceKind, supplied) {
  const base = {
    repoSha: { value: null, basis: sourceKind === 'fixture' ? 'unavailable_in_fixture' : 'projection_unknown' },
    installedVersion: { value: null, basis: sourceKind === 'fixture' ? 'unavailable_in_fixture' : 'projection_unknown' },
    installedSourceSha: { value: null, basis: sourceKind === 'fixture' ? 'unavailable_in_fixture' : 'projection_unknown' },
    loadedByHost: [],
    bindingEpoch: { value: null, basis: sourceKind === 'fixture' ? 'unavailable_in_fixture' : 'projection_unknown' },
    configRef: { value: null, basis: sourceKind === 'fixture' ? 'unavailable_in_fixture' : 'projection_unknown' },
    ruleSetVersion: { value: null, basis: sourceKind === 'fixture' ? 'unavailable_in_fixture' : 'projection_unknown' },
  };
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) return base;
  const basis = sourceKind === 'fixture' ? 'fixture_supplied' : 'trusted_caller_projection';
  for (const key of ['repoSha', 'installedVersion', 'installedSourceSha', 'bindingEpoch', 'configRef', 'ruleSetVersion']) {
    if (typeof supplied[key] === 'string' && /^[\w.:@+-]{1,120}$/.test(supplied[key])) {
      base[key] = { value: supplied[key], basis };
    }
  }
  if (Array.isArray(supplied.loadedByHost)) {
    base.loadedByHost = supplied.loadedByHost
      .filter(
        (e) =>
          e &&
          typeof e === 'object' &&
          HOSTS.includes(e.host) &&
          typeof e.version === 'string' &&
          /^[\w.:@+-]{1,120}$/.test(e.version) &&
          typeof e.loadedAt === 'string' &&
          Number.isFinite(Date.parse(e.loadedAt)),
      )
      .slice(0, 8)
      .map((e) => ({
        host: e.host,
        version: e.version,
        loadedAt: new Date(e.loadedAt).toISOString(),
        trust: ['native', 'inventory'].includes(e.trust) ? e.trust : 'inventory',
        ...(typeof e.scopeRef === 'string' && /^[\w.:@+-]{1,300}$/.test(e.scopeRef) ? { scopeRef: e.scopeRef } : {}),
        ...(typeof e.instance === 'string' && /^[\w.:@+-]{1,120}$/.test(e.instance) ? { instance: e.instance } : {}),
        ...(typeof e.evidenceRef === 'string' && /^[\w.:@+-]{1,120}$/.test(e.evidenceRef) ? { evidenceRef: e.evidenceRef } : {}),
      }));
  }
  return base;
}

function windowOf(v, now) {
  check(Boolean(v.from) === Boolean(v.until) && !(v.from && v.window), 'invalid_window');
  const hours = /^([1-9]\d{0,2})h$/.exec(v.window ?? '24h');
  check(hours, 'invalid_window');
  const b = v.until ? Date.parse(v.until) : now;
  const a = v.from ? Date.parse(v.from) : b - Number(hours[1]) * 3600000;
  check(
    Number.isFinite(a) &&
      Number.isFinite(b) &&
      b <= now &&
      b > a &&
      b - a <= LIMITS.maxWindowHours * 3600000 &&
      (!v.from || [v.from, v.until].every((s) => typeof s === 'string' && s.endsWith('Z'))),
    'invalid_window',
  );
  return { from: new Date(a).toISOString(), until: new Date(b).toISOString() };
}

// Report publication is atomic via rename (same NTFS record -> the link count
// is never touched, avoiding the delayed link-count window of link+unlink).
// Immutability: the target is a fresh UUID and its non-existence is checked
// before publication; after renaming we verify the on-disk body matches what
// we wrote (any external overwrite/change fails closed). On ANY failure our own
// .part temporary file is cleaned up; a pre-existing target is NEVER deleted.
function unlinkBestEffort(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    /* best effort — never masks the original failure */
  }
}
function atomicPublish(dir, name, body) {
  check(NAME.test(name), 'invalid_name');
  const target = path.join(dir, name);
  check(!fs.existsSync(target), 'invalid_name');
  const tmp = path.join(dir, `${name}.${randomUUID()}.part`);
  try {
    fs.writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 });
    // Re-check immediately before the atomic move, then publish.
    check(!fs.existsSync(target), 'invalid_name');
    fs.renameSync(tmp, target);
    check(fs.readFileSync(target, 'utf8') === body, 'cleanup_failed');
  } catch (err) {
    unlinkBestEffort(tmp); // clean up ONLY our own .part, never target
    throw err;
  }
}

// Seal sidecars use their own extension; NAME only matches .json so the retention
// and protection scans ignore them.
const SEAL_NAME = /^[a-zA-Z0-9_-]{1,90}\.sha256$/;
// Seal sidecars are tiny (a single digest line): exclusive creation with
// O_EXCL ('wx') gives a kernel-enforced no-clobber guarantee (a second seal of
// the same name can NEVER overwrite an existing seal), produces no .part
// temporary file at all, and never creates a second hard link — so no link
// count transition occurs and no cleanup is needed on conflict.
function atomicWriteSeal(dir, name, body) {
  check(SEAL_NAME.test(name), 'invalid_name');
  fs.writeFileSync(path.join(dir, name), body, { flag: 'wx', mode: 0o600 });
}

// ── Retention with protected frozen baselines and pending plans ──────────────
// Frozen reports referenced by any plan in the managed input directory, plus
// baselines referenced by this invocation, are never evicted. Unprotected old
// reports roll off by budget; when only protected reports remain and limits
// are still exceeded, saving is refused and the caller is told to clean up.
function protectedReportIds(priors = []) {
  const ids = new Set(priors.map((p) => p.reportId));
  let names = [];
  try {
    names = fs.readdirSync(inputRoot).filter((n) => n.endsWith('.json'));
  } catch {
    names = [];
  }
  for (const n of names) {
    if (!NAME.test(n)) continue;
    try {
      const p = JSON.parse(read(path.join(inputRoot, n), mb));
      if (p && p.schema === 'pd.observatory.plan.v1') {
        if (typeof p.beforeRef === 'string') ids.add(p.beforeRef);
      }
      if (p && p.schema === 'pd.observatory.report.v1' && typeof p.reportId === 'string' && p.frozen === true) {
        ids.add(p.reportId);
      }
    } catch {
      // A record that is not a readable plan/report cannot freeze evidence.
    }
  }
  return ids;
}

function retentionAndPublish(report, protectedIds, nowMs) {
  for (const dir of [path.dirname(saved), saved]) safeDir(dir, true);
  check(
    ![home].some((w) => {
      const rel = path.relative(w, saved);
      return !path.isAbsolute(rel) && rel !== '' && rel.split(path.sep)[0] !== '..';
    }),
    'unsafe_output',
  );
  const maxAgeMs = LIMITS.maxSavedAgeDays * 86400000;
  const entries = fs
    .readdirSync(saved)
    .filter((n) => n.endsWith('.json'))
    .map((n) => {
      const st = safe(path.join(saved, n));
      return { name: n, mtimeMs: st.mtimeMs, id: n.slice(0, -5) };
    });
  // Plan-first eviction: compute the full victim set and verify the post-eviction
  // state satisfies BOTH limits (count and age) BEFORE deleting anything. When no
  // plan can satisfy the limits — e.g. an expired FROZEN baseline that can never
  // be removed — nothing is deleted: fresh evidence must never be sacrificed to
  // end in the same refusal anyway.
  const blockedByExpiredFrozen = entries.filter((n) => protectedIds.has(n.id) && nowMs - n.mtimeMs > maxAgeMs);
  if (blockedByExpiredFrozen.length > 0) {
    const err = new Error('retention_limit');
    err.nextAction = 'request_owner_decision_on_expired_frozen_baseline';
    err.detail = { expiredFrozenBaselines: blockedByExpiredFrozen.map((n) => n.name), deleted: [] };
    throw err;
  }
  const victims = new Set(
    entries.filter((n) => !protectedIds.has(n.id) && nowMs - n.mtimeMs > maxAgeMs).map((n) => n.id),
  );
  let survivors = entries.length - victims.size + 1; // + the report being published
  for (const n of [...entries].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (survivors <= LIMITS.maxSavedReports) break;
    if (!protectedIds.has(n.id) && !victims.has(n.id)) {
      victims.add(n.id);
      survivors -= 1;
    }
  }
  if (survivors > LIMITS.maxSavedReports) {
    const err = new Error('retention_limit');
    err.nextAction = 'request_authorized_cleanup_of_unfrozen_reports';
    err.detail = { protected: [...protectedIds].length, deletable: 0, deleted: [] };
    throw err;
  }
  const evicted = [];
  for (const n of [...entries].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (!victims.has(n.id)) continue;
    check(NAME.test(n.name), 'unsafe_path');
    // The report and its integrity seal are ONE retention unit (QC round 3):
    // the seal is removed FIRST, so a failed removal can never leave a report
    // without its seal (fail-closed — the report stays intact for a retry). A
    // victim whose seal is already missing is tolerated; frozen baselines keep
    // both files untouched because they never enter the victim set.
    const sealPath = path.join(saved, `${n.id}.sha256`);
    if (fs.existsSync(sealPath)) {
      const st = safe(sealPath);
      check(st.isFile(), 'unsafe_path');
      fs.unlinkSync(sealPath);
    }
    fs.unlinkSync(path.join(saved, n.name));
    evicted.push(n.name);
  }
  const body0 = JSON.stringify(report);
  check(Buffer.byteLength(body0) <= LIMITS.maxReportBytes, 'output_limit');
  const persistence = {
    saved: true,
    name: `${report.reportId}.json`,
    evicted,
    protected: [...protectedIds].length,
  };
  report.persistence = persistence;
  const body = JSON.stringify(report);
  check(Buffer.byteLength(body) <= LIMITS.maxReportBytes, 'output_limit');
  atomicPublish(saved, `${report.reportId}.json`, body);
  if (report.sourceKind === 'real') {
    // Independent integrity seal written by the same trusted collection task
    // that published the report. compare refuses a real report whose file no
    // longer matches this seal (edited, replaced or unsealed).
    atomicWriteSeal(saved, `${report.reportId}.sha256`, digest(JSON.parse(body)) + '\n');
  }
  return persistence;
}

function shrinkReport(report) {
  const size = (r) => Buffer.byteLength(JSON.stringify(r));
  if (size(report) <= LIMITS.maxReportBytes) return report;
  const clone = JSON.parse(JSON.stringify(report));
  clone.limits = clone.limits ?? {};
  // 1) representative details first: trim case timelines to one entry
  for (const c of clone.cases ?? []) {
    if (Array.isArray(c.timeline) && c.timeline.length > 1) c.timeline = c.timeline.slice(0, 1);
  }
  // 2) heavy per-finding metric breakdowns stay but long sample lists are capped
  if (size(clone) <= LIMITS.maxReportBytes) {
    clone.limits.shrunk = 'case_timelines_trimmed';
    return clone;
  }
  const cap = 2000;
  if (Array.isArray(clone.samples) && clone.samples.length > cap) {
    clone.limits.samplesTruncated = clone.samples.length - cap;
    clone.samples = clone.samples.slice(0, cap);
    for (const c of clone.checks ?? []) c.truncated = true;
    clone.limits.truncated = true;
  }
  if (size(clone) <= LIMITS.maxReportBytes) return clone;
  // 3) drop samples entirely but keep summary + missing evidence
  if (Array.isArray(clone.samples)) {
    clone.limits.samplesTruncated = Math.max(clone.limits.samplesTruncated ?? 0, clone.samples.length);
    clone.samples = [];
    for (const c of clone.checks ?? []) c.truncated = true;
    clone.limits.truncated = true;
  }
  if (size(clone) <= LIMITS.maxReportBytes) return clone;
  throw new Error('output_limit');
}

function coverageEntries(sourceKind, hosts, checks, window, rowsByHost, rawBytes, complete) {
  const entries = [];
  for (const host of hosts) {
    entries.push({
      ref: `c-${host}`,
      source: sourceKind === 'fixture' ? 'fixture' : 'projection',
      host,
      status: complete ? 'complete' : 'partial',
      from: window.from,
      to: window.until,
      readBytes: rawBytes,
      rows: rowsByHost[host] ?? 0,
      knownTotal: rowsByHost[host] ?? 0,
      truncated: complete ? 0 : null,
      // A real 'complete' status is the trusted caller's attestation recorded in
      // the report; it never upgrades on its own and compare() still requires
      // the un-weakenable evidence floor for any native recovery verdict.
      reason: sourceKind === 'fixture' ? 'synthetic_input' : complete ? 'trusted_projection_attestation' : 'independent_evidence_unverified',
      checkRefs: checks.filter((c) => c.host === host || hosts.length === 1).map((c) => c.checkId),
    });
  }
  return entries;
}

function summarize(report) {
  const findings = report.findings ?? [];
  const ordered = findings.slice().sort((a, b) => {
    const pr = { P0: 0, P1: 1, P2: 2, P3: 3 };
    const pa = pr[a.priority] ?? 9;
    const pb = pr[b.priority] ?? 9;
    return pa - pb || (b.occurrences ?? 0) - (a.occurrences ?? 0) || String(a.findingRef).localeCompare(String(b.findingRef));
  });
  const top = ordered.slice(0, 5);
  return {
    topFindingRefs: top.map((f) => f.findingRef),
    totalFindings: findings.length,
    overflowCount: Math.max(0, ordered.length - top.length),
    p0Overflow: ordered.filter((f) => f.priority === 'P0').length > top.filter((f) => f.priority === 'P0').length,
  };
}

function stripHints(report) {
  for (const f of report.findings ?? []) {
    for (const k of ['hypothesis', 'alternatives', 'falsify', 'codeHints', 'nextAction', 'verify']) delete f[k];
  }
  report.nextActions = ['review_coverage_and_findings'];
  report.blind = true;
  return report;
}

function loadPriors(names) {
  if (!names || !names.length) return [];
  check(Array.isArray(names) && names.length <= LIMITS.maxPriors, 'invalid_options');
  check(new Set(names).size === names.length, 'invalid_options');
  const reports = [];
  for (const n of names) {
    const r = named(saved, n, 'invalid_name');
    check(r && r.schema === 'pd.observatory.report.v1' && r.reportId === n.slice(0, -5), 'invalid_evidence');
    validateWindow(r.window);
    check(Array.isArray(r.checks) && Array.isArray(r.findings) && Array.isArray(r.samples), 'invalid_evidence');
    reports.push(r);
  }
  reports.sort((a, b) => String(a.window.from).localeCompare(String(b.window.from)));
  for (let i = 1; i < reports.length; i++) {
    check(reports[i - 1].window.until <= reports[i].window.from, 'overlapping_windows');
  }
  return reports;
}

// ── Shared real-report verification (QC round 3) ─────────────────────────────
// ONE implementation of the real-report trust boundary, used by BOTH `compare`
// and `scan --prior`. A real report may only enter a historical trend or an
// acceptance decision when (a) the file on disk still matches the seal the
// trusted collection task wrote at --save time, and (b) when a current
// projection is available, its recorded authorization binding (purpose,
// generation, host, workspaceRef) matches that projection EXACTLY. A report
// from another authorization generation is never silently consumed for trend
// deltas — cross-generation correlation needs an explicit, legitimate mapping
// that does not exist yet, so it is refused (fail-closed).
function verifyRealReport(r, projection) {
  if (!r || r.sourceKind !== 'real') return;
  const sealPath = path.join(saved, `${r.reportId}.sha256`);
  check(fs.existsSync(sealPath), 'report_seal_missing');
  check(fs.readFileSync(sealPath, 'utf8').trim() === digest(r), 'report_digest_mismatch');
  check(r.authorization && typeof r.authorization === 'object', 'authorization_changed');
  if (projection !== undefined) {
    const a = r.authorization;
    check(
      projection.purpose === a.purpose &&
        projection.generation === a.generation &&
        projection.host === a.host &&
        projection.workspaceRef === a.workspaceRef,
      'authorization_changed',
    );
  }
}

function buildReport({ scope, window, source, checks, principal, selected, priors, startedAt, nowMs }) {
  const sourceKind = source.sourceKind;
  const hostList = scope.hosts;
  const results = [];
  const coverage = [];
  let rawRows = 0;
  const coverageRefByHost = Object.fromEntries(hostList.map((h) => [h, `c-${h}`]));
  if (source.unlinkedGateEvents) {
    // projection-only fact is attached once, to the OBS-04 check of its host
  }
  // rows by host
  const rowsByHost = Object.fromEntries(hostList.map((h) => [h, (source.rowsByHost?.[h] ?? [])]));
  // Coverage counts are computed from the rows ACTUALLY consumed by the checks
  // below — never from an attested total that was never read.
  const consumedByHost = Object.fromEntries(hostList.map((h) => [h, 0]));
  const rowsByCheckHost = (checkId, host) => {
    if (source.rowsByCheck) return (source.rowsByCheck[checkId] ?? []).filter((r) => {
      if (r.host !== undefined) return r.host === host;
      if (hostList.length === 1) return host === hostList[0];
      return checkId === 'OBS-02' && host === 'workspace';
    });
    return (source.rows ?? []).filter((r) => {
      if (r.host !== undefined) return r.host === host;
      if (hostList.length === 1) return host === hostList[0];
      return checkId === 'OBS-02' && host === 'workspace';
    });
  };
  let callIndex = 0;
  for (const checkId of selected) {
    const hostsForCheck = [...hostList];
    if (checkId === 'OBS-02' && hostList.length > 1) {
      const workspaceRows = (source.rowsByCheck?.[checkId] ?? source.rows ?? []).filter((r) => r.host === undefined || r.host === 'workspace');
      if (workspaceRows.length) hostsForCheck.push('workspace');
    }
    for (const host of hostsForCheck) {
      if (checkId === 'OBS-01' && host !== 'codex' && host !== 'workspace') {
        // OBS-01 is only applicable to the verified Codex file protocol.
        continue;
      }
      const prefix = `c${++callIndex}`;
      const ctxRaw = source.contextByCheck?.[checkId] ?? source.context ?? {};
      const context = { ...ctxRaw, ...(checkId === 'OBS-04' && source.unlinkedGateEvents ? { unlinkedGateEvents: source.unlinkedGateEvents } : {}) };
      if (checkId === 'OBS-06' && source.observationGap) context.observationGap = source.observationGap;
      const rows = rowsByCheckHost(checkId, host);
      rawRows += rows.length;
      if (host in consumedByHost) consumedByHost[host] += rows.length;
      const scopeRef = host === 'workspace' ? `w:${digest([scope.workspaceAlias ?? scope.workspace, 'workspace']).slice(0, 16)}` : `w:${scope.workspaceAlias ?? scope.workspace}:${host}`;
      const scopeRefSafe = `w${digest([scope.workspaceAlias ?? scope.workspace, host]).slice(0, 16)}`;
      const checkComplete = source.checkComplete?.[checkId] ?? source.complete;
      const res = analyze({
        checkId,
        rows,
        window,
        complete: checkComplete,
        independent: source.independent,
        scopeRef: scopeRefSafe,
        host,
        prefix,
        context,
        coverageRefs: [coverageRefByHost[host] ?? coverageRefByHost[hostList[0]]],
      });
      res.check.checkRef = checkId;
      res.check.coverageRefs = [coverageRefByHost[host] ?? coverageRefByHost[hostList[0]]];
      if (res.waiting?.length) res.check.waiting = res.waiting;
      results.push({ host, scopeRef: scopeRefSafe, ...res });
    }
  }
  for (const host of hostList) {
    const checksOnHost = selected.filter((id) => !(id === 'OBS-01' && host !== 'codex'));
    const hostComplete = checksOnHost.every((id) => source.checkComplete?.[id] ?? source.complete);
    coverage.push({
      ref: coverageRefByHost[host],
      source: sourceKind === 'fixture' ? 'fixture' : 'projection',
      host,
      status: hostComplete ? 'complete' : 'partial',
      from: window.from,
      to: window.until,
      readBytes: source.rawBytes,
      rows: consumedByHost[host] ?? 0,
      knownTotal: consumedByHost[host] ?? 0,
      truncated: hostComplete ? 0 : null,
      reason: sourceKind === 'fixture' ? 'synthetic_input' : hostComplete ? 'trusted_projection_attestation' : 'independent_evidence_unverified',
      checkRefs: results.filter((r) => r.host === host).map((r) => r.check.checkId),
    });
  }

  const checksOut = results.map((r) => r.check);
  const findings = results.flatMap((r) => r.findings);
  const cases = results.flatMap((r) => r.cases);
  // Native loading receipts supplied by the trusted caller ride the same
  // projection as the loadedByHost entries they back; they are appended to the
  // per-check evidence (refs are caller-chosen and validated in loadProjection).
  const evidence = [...results.flatMap((r) => r.evidence), ...(source.nativeReceipts ?? [])];
  const windowRef = digest([window.from, window.until]);
  const coverageRefByScope = Object.fromEntries(
    results.map((r) => [r.scopeRef, r.check.coverageRefs?.[0] ?? coverageRefByHost[r.host] ?? coverage[0].ref]),
  );
  const samples = results
    .flatMap((r) => r.samples)
    .map((s) => ({
      ...s,
      windowRef,
      coverageRef: coverageRefByScope[s.scopeRef] ?? coverage[0].ref,
      batchRef: digest([OBSERVER_VERSION, THRESHOLDS_VERSION, s.checkRevision]),
    }));
  const objects = results.flatMap((r) => r.objects);
  // sort findings globally (stable within refs)
  const pr = { P0: 0, P1: 1, P2: 2, P3: 3 };
  findings.sort(
    (a, b) =>
      (pr[a.priority] ?? 9) - (pr[b.priority] ?? 9) ||
      (b.occurrences ?? 0) - (a.occurrences ?? 0) ||
      String(a.groupRef).localeCompare(String(b.groupRef)),
  );
  // Attach full contract fields with deterministic defaults for empty evidence.
  const allFindings = findings.map((f) => ({
    findingRef: f.findingRef,
    checkId: f.checkId,
    groupRef: f.groupRef,
    scopeRef: f.scopeRef,
    kind: f.kind,
    priority: f.priority,
    confidence: f.confidence,
    reason: f.reason,
    firstSeen: f.firstSeen ?? window.from,
    lastSeen: f.lastSeen ?? null,
    occurrences: f.occurrences ?? 0,
    distinctSessions: f.distinctSessions ?? 0,
    denominator: f.denominator ?? 0,
    factCodes: f.factCodes ?? [],
    evidenceRefs: f.evidenceRefs ?? [],
    ...(f.rawRecords !== undefined ? { rawRecords: f.rawRecords } : {}),
    ...(f.metrics !== undefined ? { metrics: f.metrics } : {}),
    ...(f.hypothesis !== undefined ? { hypothesis: f.hypothesis } : {}),
    ...(f.alternatives !== undefined ? { alternatives: f.alternatives } : {}),
    ...(f.missingEvidence !== undefined ? { missingEvidence: f.missingEvidence } : {}),
    ...(f.falsify !== undefined ? { falsify: f.falsify } : {}),
    ...(f.nextAction !== undefined ? { nextAction: f.nextAction } : {}),
    ...(f.verify !== undefined ? { verify: f.verify } : {}),
  }));

  const reportScopeRef = `w${digest([scope.workspaceAlias ?? scope.workspace, hostList.join(',')]).slice(0, 16)}`;
  const report = {
    schema: 'pd.observatory.report.v1',
    reportId: randomUUID(),
    generatedAt: new Date(nowMs).toISOString(),
    window,
    observerVersion: OBSERVER_VERSION,
    thresholdsVersion: THRESHOLDS_VERSION,
    sourceKind,
    scope: {
      scopeRef: reportScopeRef,
      workspaceAlias:
        scope.workspaceAlias ??
        (scope.workspace === 'fixture' || scope.workspace === 'projection' ? scope.workspace : digest(scope.workspace).slice(0, 16)),
      hosts: hostList,
      sources: scope.sources,
      scopeRefs: results
        .filter((r, i, arr) => arr.findIndex((x) => x.scopeRef === r.scopeRef) === i)
        .map((r) => ({ host: r.host, scopeRef: r.scopeRef })),
    },
    versions: source.versions,
    coverage,
    checks: checksOut,
    evidence: evidence.map((e) => {
      const { stratum, auditKeyDigest, sessionDigest, ...rest } = e;
      return {
        ...rest,
        derivedFrom: e.derivedFrom ?? [],
        trust: e.trust ?? 'pd_record',
        scopeRef: e.scopeRef ?? reportScopeRef,
        coverageRef: e.coverageRef ?? 'coverage',
      };
    }),
    findings: allFindings,
    cases,
    samples,
    objects,
    limits: {
      observerVersion: OBSERVER_VERSION,
      thresholdsVersion: THRESHOLDS_VERSION,
      maxDurationMs: LIMITS.maxDurationMs,
      durationMs: Date.now() - startedAt,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      rowsRead: rawRows,
      rowsLimit: LIMITS.maxRows,
      maxReportBytes: LIMITS.maxReportBytes,
      truncated: false,
      cleanup: { created: 0, removed: 0, residual: 0, status: 'none' },
      budget: { durationWarned: Date.now() - startedAt > LIMITS.maxDurationMs },
    },
    nextActions: [],
  };
  const partial = coverage.some((c) => c.status !== 'complete');
  const states = new Set(checksOut.map((c) => c.state));
  report.state = allFindings.length
    ? 'finding'
    : states.has('unknown')
      ? 'unknown'
      : states.has('waiting')
        ? 'waiting'
        : checksOut.every((c) => c.state === 'not_applicable')
          ? 'not_applicable'
          : 'clear';
  if (priors.length) {
    const diff = computeDiff({ current: report, priors });
    report.diff = diff;
    report.changes = diff.changes;
  } else {
    report.diff = computeDiff({ current: report, priors: [] });
    report.changes = [];
  }
  report.summary = summarize(report);
  const actions = new Set();
  if (allFindings.length) actions.add('review_cases');
  if (partial) actions.add('verify_independent_evidence');
  if (checksOut.some((c) => c.state === 'waiting')) actions.add('respect_legitimate_wait');
  if (report.changes?.some((c) => c.classification === 'unclassified')) actions.add('explain_one_unclassified_change');
  if (!actions.size) actions.add('no_action');
  report.nextActions = [...actions];
  if (partial) report.partialCoverage = true;
  return report;
}

function buildMarkdown(r) {
  if (r.schema === 'pd.observatory.comparison.v1') {
    const g = (r.guardrails ?? []).map((x) => `${x.name}:${x.status}`).join(', ');
    return [
      '# PD Observatory 比较',
      `结论 ${r.verdict}`,
      `可比性 ${r.comparability?.comparable ? '可比' : '不可比'} (${(r.comparability?.reasons ?? []).join(', ') || '-'})`,
      `症状 ${r.symptom} · 归因 ${r.attribution} · 原生恢复 ${r.nativeRecovery} · 行为 ${r.behavior}`,
      `机会 前 ${r.opportunities?.before} / 后 ${r.opportunities?.after} / 新 ${r.opportunities?.new} / 重放 ${r.opportunities?.replayed}`,
      g ? `保护项 ${g}` : '',
      ...(r.missingEvidence?.length ? [`缺证 ${r.missingEvidence.join(', ')}`] : []),
      ...((r.differences ?? []).map((d) => `- ${d.kind}${d.reason ? ':' + d.reason : ''}${d.count !== undefined ? ' ×' + d.count : ''}`)),
    ]
      .filter(Boolean)
      .join('\n');
  }
  const lines = [
    '# PD Observatory',
    `巡检结论 ${r.state}（${r.sourceKind === 'fixture' ? '合成样本' : '真实投影'}）`,
    `窗口 ${r.window.from} → ${r.window.until}`,
    `版本 observer ${r.observerVersion} · thresholds ${r.thresholdsVersion}`,
    `覆盖 ${(r.coverage ?? []).map((c) => `${c.host}:${c.status}`).join(' ') || '-'}`,
    ...(r.sourceKind === 'real' || (r.coverage ?? []).some((c) => c.status !== 'complete') ? ['覆盖不完整，须核验独立证据'] : []),
    ...r.checks.map(
      (c) =>
        `- ${c.checkId} [${c.host}] ${c.state} · 机会 ${c.eligible ?? '-'} · 未知 ${c.unknown ?? '-'} · ${c.reason}` +
        (c.waiting?.length ? ` · 合法等待 ${c.waiting.map((w) => `${w.reason}→${w.resumeOn}`).join(',')}` : ''),
    ),
    ...(r.findings.length
      ? ['## 发现（前 5 组）', ...r.summary.topFindingRefs.map((ref) => {
          const f = r.findings.find((x) => x.findingRef === ref);
          return `- ${f.findingRef} [${f.priority}] ${f.checkId} ${f.reason} × ${f.occurrences} · 独立会话 ${f.distinctSessions} · ${f.firstSeen} → ${f.lastSeen ?? '-'} · 证据 ${(f.evidenceRefs ?? []).slice(0, 3).join(',')}`;
        })]
      : ['## 发现', '无']),
    ...(r.summary.p0Overflow ? ['P0 溢出展示预算，请查看完整 JSON'] : []),
    ...(r.summary.overflowCount ? [`另有 ${r.summary.overflowCount} 组未在首页展示，见 JSON findings`] : []),
    ...((r.changes ?? []).length ? ['## 变化', ...r.changes.slice(0, 5).map((c) => `- ${c.changeId} [${c.priority}] ${c.checkId} ${c.objectRef} ${c.classification}`)] : []),
    ...(r.diff?.blocked?.length ? [`## 未比较 ${r.diff.blocked.map((b) => `${b.checkId ?? '-'}:${b.reason}`).join(', ')}`] : []),
    `下一步 ${(r.nextActions ?? []).join(', ')}`,
  ];
  return lines.join('\n');
}

function exitForScan(report) {
  const partial = (report.coverage ?? []).some((c) => c.status !== 'complete');
  return partial ? 2 : 0;
}
function exitForCompare(result) {
  return ['incomparable', 'insufficient_evidence', 'waiting_observation'].includes(result.verdict) ? 2 : 0;
}

function loadFixture(scope, window, selectedChecks) {
  check(scope.workspace === 'fixture' && scope.sources.length === 1 && scope.sources[0] === 'fixture', 'fixture_only');
  check(typeof scope.fixture === 'string', 'invalid_scope');
  const fixture = namedSource(scope.fixture);
  check(fixture && typeof fixture.scenario === 'string' && /^[\w-]{1,64}$/.test(fixture.scenario), 'invalid_scope');
  check(typeof fixture.complete === 'boolean', 'invalid_evidence');
  const rawBytes = Buffer.byteLength(JSON.stringify(fixture));
  check(rawBytes <= LIMITS.maxSourceBytes, 'read_limit');
  let rowsByCheck;
  if (fixture.rowsByCheck !== undefined) {
    check(fixture.rowsByCheck && typeof fixture.rowsByCheck === 'object' && !Array.isArray(fixture.rowsByCheck), 'invalid_evidence');
    rowsByCheck = fixture.rowsByCheck;
    for (const [k, v] of Object.entries(rowsByCheck)) {
      check(CHECK_IDS.includes(k) && Array.isArray(v), 'invalid_evidence');
      check(v.length <= LIMITS.maxRows, 'read_limit');
    }
  } else {
    check(Array.isArray(fixture.rows) && fixture.rows.length <= LIMITS.maxRows, 'invalid_evidence');
    rowsByCheck = Object.fromEntries(selectedChecks.map((c) => [c, fixture.rows]));
  }
  const totalRows = Object.values(rowsByCheck).reduce((a, v) => a + v.length, 0);
  check(totalRows <= LIMITS.maxRows, 'read_limit');
  const rowHosts = {};
  for (const [k, rows] of Object.entries(rowsByCheck)) {
    for (const r of rows) {
      check(r && typeof r === 'object' && !Array.isArray(r), 'invalid_evidence');
      check(r.at && Number.isFinite(Date.parse(r.at)), 'invalid_evidence');
      if (r.host !== undefined) {
        check(HOSTS.includes(r.host) || (k === 'OBS-02' && r.host === 'workspace'), 'invalid_evidence');
        check(HOSTS.includes(r.host) || scope.hosts.length > 1, 'invalid_scope');
      }
    }
  }
  const contextByCheck = fixture.contextByCheck && typeof fixture.contextByCheck === 'object' ? fixture.contextByCheck : undefined;
  return {
    sourceKind: 'fixture',
    complete: fixture.complete,
    independent: true,
    rowsByCheck,
    context: fixture.context && typeof fixture.context === 'object' ? fixture.context : {},
    contextByCheck,
    versions: versionsOf('fixture', fixture.versions),
    rawBytes,
    rowCount: totalRows,
  };
}

function loadProjection(scope, window, projection, selectedChecks) {
  check(
    projection &&
      typeof projection === 'object' &&
      projection.schema === 'pd.observatory.projection.v1',
    'maintenance_authorization_required',
  );
  const expiresAt = projection.expiresAt;
  // workspaceRef: the trusted caller's real, stable, redacted workspace-bound
  // identity (a digest of the authorized workspace path). Two different
  // workspaces can therefore never produce the same scopeRef. purpose and
  // generation bind this projection to one authorized use and one binding
  // epoch — compare re-verifies both against the saved authorization record.
  const tokenPattern = /^[\w.:@+-]{4,120}$/;
  check(
    scope.workspace === 'projection' &&
      scope.sources.length === 1 &&
      scope.sources[0] === 'projection' &&
      scope.hosts.length === 1 &&
      projection.host === scope.hosts[0] &&
      projection.from === window.from &&
      projection.until === window.until &&
      Number.isSafeInteger(expiresAt) &&
      expiresAt > Date.now() &&
      typeof projection.workspaceRef === 'string' &&
      tokenPattern.test(projection.workspaceRef) &&
      typeof projection.purpose === 'string' &&
      tokenPattern.test(projection.purpose) &&
      typeof projection.generation === 'string' &&
      tokenPattern.test(projection.generation) &&
      projection.revoked !== true,
    'invalid_evidence',
  );
  check(
    Number.isSafeInteger(projection.unlinkedGateEvents) && projection.unlinkedGateEvents >= 0,
    'invalid_evidence',
  );
  const rowsByCheck = projection.rowsByCheck
    ? projection.rowsByCheck
    : projection.rows
      ? Object.fromEntries(selectedChecks.map((c) => [c, projection.rows]))
      : null;
  check(rowsByCheck && typeof rowsByCheck === 'object' && !Array.isArray(rowsByCheck), 'invalid_evidence');
  let total = 0;
  for (const v of Object.values(rowsByCheck)) {
    check(Array.isArray(v) && v.length <= LIMITS.maxRows, 'read_limit');
    total += v.length;
    for (const r of v) check(r && typeof r === 'object' && !Array.isArray(r), 'invalid_evidence');
  }
  // Native loading receipts come through the same trusted channel as the
  // loadedByHost entries they back. Strict shape, bounded count, always
  // trust:'native' — the caller cannot smuggle weaker trust in here.
  const nativeReceipts = (Array.isArray(projection.nativeReceipts) ? projection.nativeReceipts : []).filter(
    (e) =>
      e &&
      typeof e === 'object' &&
      !Array.isArray(e) &&
      typeof e.ref === 'string' &&
      /^[\w.:@+-]{1,120}$/.test(e.ref) &&
      typeof e.originRef === 'string' &&
      /^[\w.:@+-]{1,120}$/.test(e.originRef) &&
      typeof e.producer === 'string' &&
      /^[\w.:@+-]{1,120}$/.test(e.producer) &&
      typeof e.factCode === 'string' &&
      /^[\w.:@+-]{1,120}$/.test(e.factCode) &&
      // Optional binding fields: when present they must be well-formed tokens.
      // Presence itself is required at compare time for any native loading
      // recovery (loaded_receipt_binding_missing), never inferred from the
      // caller's loadedByHost entry.
      (e.host === undefined || (typeof e.host === 'string' && /^[\w.:@+-]{1,120}$/.test(e.host))) &&
      (e.instance === undefined || (typeof e.instance === 'string' && /^[\w.:@+-]{1,120}$/.test(e.instance))) &&
      (e.version === undefined || (typeof e.version === 'string' && /^[\w.:@+-]{1,120}$/.test(e.version))) &&
      typeof e.observedAt === 'string' &&
      Number.isFinite(Date.parse(e.observedAt)) &&
      Array.isArray(e.derivedFrom) &&
      e.derivedFrom.every((d) => typeof d === 'string' && d.length <= 120),
  );
  check(nativeReceipts.length <= 16, 'invalid_evidence');
  check(new Set(nativeReceipts.map((e) => e.ref)).size === nativeReceipts.length, 'invalid_evidence');
  let checkComplete;
  if (projection.checkComplete !== undefined) {
    const cc = projection.checkComplete;
    check(cc && typeof cc === 'object' && !Array.isArray(cc), 'invalid_evidence');
    for (const [k, v] of Object.entries(cc)) check(CHECK_IDS.includes(k) && typeof v === 'boolean', 'invalid_evidence');
    checkComplete = { ...cc };
  }
  return {
    sourceKind: 'real',
    // Completeness/independence are the trusted caller's attestation; the bare
    // CLI never supplies a projection, so its real path stays unreachable.
    complete: projection.complete === true,
    checkComplete,
    independent: projection.independent === true,
    rowsByCheck,
    context: {},
    versions: versionsOf('real', projection.versions),
    workspaceRef: projection.workspaceRef,
    purpose: projection.purpose,
    generation: projection.generation,
    nativeReceipts,
    rawBytes: Buffer.byteLength(JSON.stringify(rowsByCheck)),
    rowCount: total,
    unlinkedGateEvents: projection.unlinkedGateEvents,
  };
}

export async function main(argv, projection, beforeSave) {
  const startedAt = Date.now();
  const nowMs = Date.now();
  const [op, ...rest] = argv;
  const strings = ['scope', 'from', 'until', 'window', 'checks', 'before', 'after', 'plan', 'seal'];
  const { values: v, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      ...Object.fromEntries(strings.map((k) => [k, { type: 'string' }])),
      prior: { type: 'string', multiple: true },
      save: { type: 'boolean' },
      json: { type: 'boolean' },
      blind: { type: 'boolean' },
    },
  });
  check(!positionals.length, 'invalid_options');
  if (op === 'plan') {
    check(
      Object.keys(v).every((k) => ['seal', 'json'].includes(k)) && typeof v.seal === 'string',
      'invalid_options',
    );
    const plan = named(inputRoot, v.seal, 'invalid_name');
    check(plan && typeof plan === 'object' && !Array.isArray(plan) && plan.schema === 'pd.observatory.plan.v1', 'invalid_plan');
    const digestHex = digest(plan);
    // Seal sidecar: the external task freezes the plan digest independently of the
    // plan file itself; compare later refuses any plan whose digest drifted.
    const sealPath = path.join(inputRoot, v.seal.slice(0, -5) + '.sha256');
    atomicWriteSeal(inputRoot, path.basename(sealPath), digestHex + '\n');
    return { sealed: true, plan: v.seal, digest: digestHex };
  }
  if (op === 'compare') {
    check(
      Object.keys(v).every((k) => ['before', 'after', 'plan', 'json', 'blind'].includes(k)),
      'invalid_options',
    );
    const before = named(saved, v.before, 'invalid_name');
    const after = named(saved, v.after, 'invalid_name');
    check(v.before === before.reportId + '.json' && v.after === after.reportId + '.json', 'invalid_evidence');
    // Real-report trust boundary (QC round 3): integrity seal + authorization
    // binding, via the SAME shared verifier that scan --prior uses. An edited,
    // replaced or unsealed report, or one collected under a different
    // authorization generation than the current projection, is refused
    // outright, before any verdict is computed.
    const realCompare = before.sourceKind === 'real' || after.sourceKind === 'real';
    if (realCompare) {
      for (const r of [before, after]) verifyRealReport(r, projection);
    }
    const plan = named(inputRoot, v.plan, 'invalid_name');
    // Tamper seal: the plan must match the digest the external task froze
    // independently. A modified plan can never re-enter an existing acceptance.
    const sealPath = path.join(inputRoot, v.plan.slice(0, -5) + '.sha256');
    check(fs.existsSync(sealPath), 'plan_seal_missing');
    const seal = fs.readFileSync(sealPath, 'utf8').trim();
    check(seal === digest(plan), 'plan_digest_mismatch');
    // Authorization re-verification at compare time (SPEC §4.1): the field
    // checks against the CURRENT projection already ran inside verifyRealReport
    // above. What remains here is building the verified authorization context
    // that compare() requires before any native recovery verdict.
    let context = {};
    if (realCompare) {
      let authorization = null;
      if (projection !== undefined) {
        check(
          projection &&
            typeof projection === 'object' &&
            projection.schema === 'pd.observatory.projection.v1' &&
            Number.isSafeInteger(projection.expiresAt) &&
            projection.expiresAt > Date.now() &&
            projection.revoked !== true,
          'authorization_changed',
        );
        const realA = [before, after].find((r) => r.sourceKind === 'real').authorization;
        authorization = {
          verified: true,
          ref: realA.ref,
          purpose: realA.purpose,
          generation: realA.generation,
          host: realA.host,
          workspaceRef: realA.workspaceRef,
        };
      }
      context = { authorization };
    }
    // Fixture comparison is the engineering rehearsal path. Real comparison is
    // allowed on already-saved trusted-caller reports: the authorization gate
    // sits at save time AND at compare time (re-verified above), the sealed
    // plan binds the acceptance, the sealed report digests bind the evidence,
    // and compare() itself enforces the un-weakenable evidence floor before
    // any native recovery verdict.
    const result = compare(before, after, plan, context);
    return result;
  }
  check(op === 'scan' && !v.plan && !v.before && !v.after, 'invalid_options');
  const scope = validateScope(named(inputRoot, v.scope, 'invalid_name'));
  const window = windowOf(v, nowMs);
  let rawChecks = [];
  if (v.checks !== undefined) {
    rawChecks = stringList(v.checks);
    check(rawChecks.length > 0 && rawChecks.every((c) => CHECK_IDS.includes(c)) && new Set(rawChecks).size === rawChecks.length, 'unsupported_check');
  }
  let selected = rawChecks;
  let source;
  if (scope.fixture !== undefined) {
    check(rawChecks.every((c) => c !== 'OBS-01' || scope.hosts.includes('codex')), 'unsupported_check');
    if (!selected.length) {
      const fixture = namedSource(scope.fixture);
      const implied =
        fixture.rowsByCheck && typeof fixture.rowsByCheck === 'object'
          ? Object.keys(fixture.rowsByCheck)
          : Array.isArray(fixture.checks)
            ? fixture.checks
            : scope.hosts.length === 1
              ? [HOST_DEFAULT_CHECK(scope.hosts[0])]
              : [];
      check(implied.length > 0 && implied.every((c) => CHECK_IDS.includes(c)), 'unsupported_check');
      selected = implied;
      source = loadFixture(scope, window, selected);
    } else {
      source = loadFixture(scope, window, selected);
    }
  } else {
    check(scope.sources.length === 1 && scope.sources[0] === 'projection', 'maintenance_authorization_required');
    // Bare CLI (no projection argument) cannot synthesize real evidence; only a
    // trusted maintenance caller may drive this path in-process.
    check(projection !== undefined, 'maintenance_authorization_required');
    if (!selected.length) selected = [HOST_DEFAULT_CHECK(scope.hosts[0])];
    source = loadProjection(scope, window, projection, selected);
  }
  check(selected.length > 0, 'unsupported_check');
  const priors = loadPriors(v.prior);
  for (const p of priors) {
    check(p.window.until <= window.from, 'overlapping_windows');
    check(p.sourceKind === source.sourceKind, 'invalid_evidence');
  }
  // QC round 3: real priors go through the SAME trust boundary as compare —
  // integrity seal plus authorization binding against the CURRENT projection.
  // A prior saved under another authorization generation, or one whose seal is
  // missing/drifted, never silently joins a historical trend.
  if (source.sourceKind === 'real') {
    for (const p of priors) verifyRealReport(p, projection);
  }
  if (priors.length && source.observationGap === undefined) {
    const lastUntil = priors.map((p) => p.window.until).sort().at(-1);
    const gap = Date.parse(window.from) - Date.parse(lastUntil);
    const span = Date.parse(window.until) - Date.parse(window.from);
    if (gap > 0) {
      const missed = Math.floor(gap / span);
      if (missed >= 1 && priors.every((p) => p.window.until <= window.from)) {
        source.observationGap = { missedReports: missed, previousUntil: lastUntil };
      }
    }
  }
  const scopeForReport = { ...scope, workspaceAlias: scope.workspace === 'fixture' || scope.workspace === 'projection' ? scope.workspace : digest(scope.workspace).slice(0, 16) };
  // The workspace identity comes from the trusted caller's real, stable,
  // redacted workspaceRef — never from the fixed literal 'projection', so two
  // different workspaces can no longer collapse onto one scopeRef.
  if (source.sourceKind === 'real') scopeForReport.workspaceAlias = source.workspaceRef;
  let report = buildReport({ scope: scopeForReport, window, source, selected, priors, startedAt, nowMs });
  report = shrinkReport(report);
  if (v.blind) stripHints(report);
  if (projection && source.sourceKind === 'real') {
    check(projection.expiresAt > Date.now(), 'authorization_changed');
    check(projection.revoked !== true, 'authorization_changed');
    check(
      report.window.from === projection.from && report.window.until === projection.until && report.scope.hosts.includes(projection.host),
      'authorization_changed',
    );
  }
  if (v.save) {
    // Trusted maintenance session liveness/generation gate BEFORE any retention
    // eviction or report/seal write. Omitted by bare CLI and fixture callers.
    if (typeof beforeSave === 'function') beforeSave();
    check(
      report.sourceKind === 'fixture' || (projection !== undefined && report.sourceKind === 'real'),
      'maintenance_authorization_required',
    );
    if (report.sourceKind === 'real') {
      // Bind the report to the authorization it was collected under. compare
      // re-verifies this record against a CURRENT projection before any real
      // recovery verdict (SPEC §4.1) — no separate authorization ledger.
      report.authorization = {
        // The ref binds workspace + purpose + generation + scope. The per-scan
        // lease expiry is recorded separately as provenance; compare re-checks
        // liveness against the CURRENT projection, so two scans under the same
        // authorization generation share one ref even with different leases.
        ref: digest([source.workspaceRef, source.purpose, source.generation, report.scope.scopeRef]),
        purpose: source.purpose,
        generation: source.generation,
        host: report.scope.hosts[0],
        workspaceRef: source.workspaceRef,
        expiresAt: projection.expiresAt,
      };
    }
    const protectedIds = protectedReportIds(priors);
    retentionAndPublish(report, protectedIds, nowMs);
  }
  return report;
}

export { buildMarkdown, exitForScan, exitForCompare, normalizeReport };

export function classifyError(err) {
  const parseArgsErr = typeof err?.code === 'string' && err.code.startsWith('ERR_PARSE_ARGS');
  const internal =
    !parseArgsErr && (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err?.code === 'ENOSPC' ||
    err?.syscall === 'unlink' ||
    (err?.message && INTERNAL_REASONS.has(err.message)));
  const reason = parseArgsErr ? 'invalid_options' : err && err.message && KNOWN_REASONS.has(err.message) ? err.message : 'input_or_read_failed';
  const nextAction =
    err && typeof err.nextAction === 'string'
      ? err.nextAction
      : internal
        ? 'inspect_local_environment_and_retry'
        : reason === 'retention_limit'
          ? 'request_authorized_cleanup_of_unfrozen_reports'
          : 'check_local_scope_and_coverage';
  const code = internal ? (reason === 'cleanup_failed' ? 'cleanup_failed' : 'internal_error') : 'refused';
  return { result: { code, reason, nextAction, ...(err && err.detail && typeof err.detail === 'object' ? { detail: err.detail } : {}) }, exitCode: internal ? 4 : 3 };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const argv = process.argv.slice(2);
    // Trusted maintenance execution environment subcommands (M5 wiring).
    // These NEVER bypass main()'s seal/authorization/evidence-floor checks: they
    // build a live-verified projection and delegate to main(argv, projection).
    if (argv[0] === 'live-scan' || argv[0] === 'live-compare' || argv[0] === 'live-plan' || argv[0] === 'live-verify-orphan') {
      const { runLiveScan, runLiveCompare, runLivePlan, runLiveOrphanVerification } = await import('./observatory-live.mjs');
      const { values } = parseArgs({
        args: argv.slice(1),
        allowPositionals: false,
        options: {
          workspace: { type: 'string' }, host: { type: 'string' }, window: { type: 'string' },
          from: { type: 'string' }, until: { type: 'string' }, checks: { type: 'string' }, checkId: { type: 'string' },
          before: { type: 'string' }, after: { type: 'string' }, plan: { type: 'string' },
          target: { type: 'string' }, targetVersion: { type: 'string' }, instance: { type: 'string' },
          planRef: { type: 'string' }, name: { type: 'string' }, controlRef: { type: 'string' }, windowHours: { type: 'string' },
          targetReason: { type: 'string' },
          prior: { type: 'string', multiple: true },
          save: { type: 'boolean' }, json: { type: 'boolean' }, blind: { type: 'boolean' },
          explain: { type: 'boolean' },
        },
      });
      const liveDeps = { main, exitForScan, exitForCompare, dirs: storageDirs() };
      if (argv[0] === 'live-scan') {
        const out = await runLiveScan({
          workspace: values.workspace, host: values.host, window: values.window, from: values.from, until: values.until,
          checks: values.checks ? values.checks.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
          prior: Array.isArray(values.prior) ? values.prior.flatMap((p) => p.split(',').map((x) => x.trim()).filter(Boolean)) : values.prior, save: values.save === true, blind: values.blind === true,
        }, liveDeps);
        const text = JSON.stringify(values.explain ? out : out.report);
        check(Buffer.byteLength(text) <= LIMITS.maxReportBytes * 2, 'output_limit');
        console.log(values.json !== false || values.explain ? text : buildMarkdown(out.report));
        process.exitCode = out.exitCode;
      } else if (argv[0] === 'live-compare') {
        const out = await runLiveCompare({ before: values.before, after: values.after, plan: values.plan, workspace: values.workspace }, liveDeps);
        const text = JSON.stringify(out.result);
        check(Buffer.byteLength(text) <= LIMITS.maxReportBytes, 'output_limit');
        console.log(values.json !== false ? text : buildMarkdown(out.result));
        process.exitCode = out.exitCode;
      } else if (argv[0] === 'live-verify-orphan') {
        const out = await runLiveOrphanVerification({ workspace: values.workspace, from: values.from, until: values.until, window: values.window }, liveDeps);
        const text = JSON.stringify(out, null, 2);
        check(Buffer.byteLength(text) <= LIMITS.maxReportBytes, 'output_limit');
        console.log(text);
        process.exitCode = out.exitCode;
      } else {
        const out = await runLivePlan({
          before: values.before, name: values.name, target: values.target, checkId: values.checkId,
          targetVersion: values.targetVersion, instance: values.instance, planRef: values.planRef, windowHours: values.windowHours ? Number(values.windowHours) : undefined,
          controlRef: values.controlRef, targetReason: values.targetReason,
        }, liveDeps);
        console.log(JSON.stringify({ sealed: out.sealed, plan: out.planFile, digest: out.digest }));
        process.exitCode = 0;
      }
    } else {
      const result = await main(argv);
      const json = JSON.stringify(result);
      check(Buffer.byteLength(json) <= LIMITS.maxReportBytes, 'output_limit');
      const isCompare = result.schema === 'pd.observatory.comparison.v1';
      const isSeal = result && result.sealed === true;
      console.log(argv.includes('--json') || isSeal ? json : buildMarkdown(result));
      process.exitCode = isCompare ? exitForCompare(result) : exitForScan(result);
    }
  } catch (err) {
    const classified = classifyError(err);
    console.log(JSON.stringify(classified.result));
    process.exitCode = classified.exitCode;
  }
}
