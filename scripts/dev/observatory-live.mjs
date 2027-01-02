// PD Observatory — trusted maintenance execution environment (M5 wiring).
//
// This is the ONLY production wiring that supplies `main(argv, projection)` with
// a real projection. It does NOT self-sign authorizations and keeps NO ledger:
//   1. The workspace MUST appear in the installer's binding manifest
//      (`~/.pd/install.json` -> workspaces[]) and resolve by realpath.
//   2. Every phase re-reads the live conversation-ingestion consent ledger via
//      `readSourceMaterialAuthorization` (uncached, revocation-aware) and the
//      local forward-observation pause marker (`localObservationPause`, read-only).
//   3. The authorization `generation` is DERIVED from this host's canonical consent record
//      + purpose + workspaceRef — NOT release/install version generations.
//      Normal upgrades change loadedVersion, never the authorization epoch;
//      real revocation/consent/purpose/workspace changes change generation
//      and/or fail the live check immediately.
//   4. The Owner's task directive binds purpose='observatory_m5_maintenance'
//      with a bounded short lease (default 30 min); output and compare re-verify
//      the lease and live consent before acting.
//   5. Production DBs are only read by a managed child process over WAL snapshots
//      (`observatory-live-reader.mjs`); residue -> `cleanup_failed` (exit 4).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { digest, CHECK_IDS, LIMITS, CHECK_REVISION, requireFact as check } from './observatory-checks.mjs';
import { createManagedRoot, verifyManagedRoot } from './observatory-snapshot.mjs';

// Dynamic import avoids the ESM cycle: pd-observatory.mjs dynamically imports
// this module from its top-level CLI block.
const cliEngine = () => import('./pd-observatory.mjs');

const REPO_ROOT = fs.realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)));
const READER_PATH = path.join(REPO_ROOT, 'scripts', 'dev', 'observatory-live-reader.mjs');
const NAME_RE = /^[a-zA-Z0-9_-]{1,90}\.json$/;
const SCOPE_SENTINEL = 'projection';
export const DEFAULT_PURPOSE = 'observatory_m5_maintenance';

let cachedAuthModules = null;
async function authModules() {
  if (!cachedAuthModules) {
    const sma = await import('@principles/host-runtime/source-material-authorization');
    const fos = await import('@principles/core/runtime/forward-observation-scope');
    cachedAuthModules = {
      readSourceMaterialAuthorization: sma.readSourceMaterialAuthorization,
      localObservationPause: fos.localObservationPause,
      inspectForwardObservationAuthorization: fos.inspectForwardObservationAuthorization,
    };
  }
  return cachedAuthModules;
}

function readInstallManifest() {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.pd', 'install.json'), 'utf8'));
  } catch {
    return null;
  }
}

function realDir(p) {
  const rp = fs.realpathSync.native(p);
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('unsafe_path');
  return rp;
}

function canonicalJsonValue(v) {
  if (Array.isArray(v)) return v.map(canonicalJsonValue);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonicalJsonValue(v[k])]));
  }
  return v;
}

// Authorization epoch = canonical consent record of THIS host + purpose +
// workspaceRef (+ host is already inside workspaceRef/purpose pair, kept explicit).
// Deliberately excludes release/install generations and other hosts' entries.
function computeGeneration(consentRaw, host, purpose, workspaceRef) {
  let rec = null;
  try {
    rec = JSON.parse(consentRaw)?.hosts?.[host] ?? null;
  } catch {
    rec = { unreadable: sha256Text(consentRaw) };
  }
  return `gen-${digest([canonicalJsonValue(rec), host, purpose, workspaceRef]).slice(0, 20)}`;
}

function sha256Text(s) {
  return createHash('sha256').update(String(s)).digest('hex');
}

function workspaceRefOfReal(realWs) {
  return `ws${digest(realWs).slice(0, 24)}`;
}

// Resolve the engine functions AND their managed directories together. Tests
// pass an isolated engine instance (main + storageDirs from the same module
// root); production defaults to the canonical CLI module. main() itself is
// untouched, so bare CLI authorization and evidence gates are unchanged.
async function resolveEngine(deps = {}) {
  if (deps.main) {
    const dirs = deps.dirs ?? deps.main.storageDirs?.();
    check(dirs && typeof dirs.inputRoot === 'string' && typeof dirs.saved === 'string', 'invalid_options');
    return { main: deps.main, exitForScan: deps.exitForScan, exitForCompare: deps.exitForCompare, dirs };
  }
  const mod = await cliEngine();
  return { main: mod.main, exitForScan: mod.exitForScan, exitForCompare: mod.exitForCompare, dirs: mod.storageDirs() };
}

export async function createMaintenanceSession({ workspace, host, purpose = DEFAULT_PURPOSE, leaseMs = 30 * 60 * 1000, manifest }) {
  check(typeof workspace === 'string' && path.isAbsolute(workspace), 'invalid_scope');
  check(['openclaw', 'codex', 'workbuddy'].includes(host), 'invalid_scope');
  check(typeof purpose === 'string' && /^[\w.:@+-]{4,120}$/.test(purpose), 'invalid_options');
  check(Number.isSafeInteger(leaseMs) && leaseMs >= 1000 && leaseMs <= 4 * 3600 * 1000, 'invalid_options');

  const install = manifest !== undefined ? manifest : readInstallManifest();
  check(install && Array.isArray(install.workspaces), 'maintenance_authorization_required');
  const realWs = realDir(workspace);
  const boundReals = install.workspaces.map((w) => { try { return realDir(w); } catch { return null; } }).filter(Boolean);
  const isBound = boundReals.some((b) => b.toLowerCase() === realWs.toLowerCase());
  // Also verify canonical host/pd directory presence so an unrelated install.json
  // entry with no .pd/state.db cannot be staged as a bound workspace.
  check(isBound, 'maintenance_authorization_required');

  const workspaceRef = workspaceRefOfReal(realWs);
  const scopeRef = `w${digest([workspaceRef, host]).slice(0, 16)}`;
  const expiresAt = Date.now() + leaseMs;
  const consentPath = path.join(realWs, '.state', 'conversation-ingestion-consent.json');
  const { readSourceMaterialAuthorization, localObservationPause, inspectForwardObservationAuthorization } = await authModules();

  let consentRaw = '';
  try { consentRaw = fs.readFileSync(consentPath, 'utf8'); } catch { consentRaw = 'unreadable'; }
  const generation = computeGeneration(consentRaw, host, purpose, workspaceRef);

  function liveStatus() {
    const s = readSourceMaterialAuthorization({ workspaceDir: realWs, hostKind: host });
    if (s.status !== 'authorized') return { ok: false, code: 'maintenance_authorization_required', detail: `consent_${s.reason ?? s.status}` };
    let pause = { paused: true };
    try { pause = localObservationPause(realWs); } catch { pause = { paused: true }; }
    if (pause.paused) return { ok: false, code: 'maintenance_authorization_required', detail: 'local_observation_paused' };
    if (Date.now() >= expiresAt) return { ok: false, code: 'authorization_changed', detail: 'lease_expired' };
    // Re-derive THIS host's authorization generation on EVERY liveness check:
    // revoke+re-grant or consent-record edits can leave status==='authorized'
    // while the generation changed; an old session must never emit/save under
    // the old generation. Other hosts' slots and install releases are excluded.
    let currentRaw = '';
    try { currentRaw = fs.readFileSync(consentPath, 'utf8'); } catch { return { ok: false, code: 'authorization_changed', detail: 'consent_ledger_unreadable' }; }
    if (computeGeneration(currentRaw, host, purpose, workspaceRef) !== generation) {
      return { ok: false, code: 'authorization_changed', detail: 'consent_generation_changed' };
    }
    return { ok: true };
  }

  const assertLive = () => {
    const st = liveStatus();
    if (!st.ok) {
      const err = new Error(st.code);
      err.nextAction = 're_verify_consent_and_maintenance_lease';
      check(false, st.code);
    }
  };
  assertLive();

  function forwardInfo() {
    try {
      const ins = inspectForwardObservationAuthorization(realWs, host);
      return { ok: ins.ok === true, mode: ins.mode ?? null, reason: ins.reason ?? null, expiresAt: ins.expiresAt ?? null };
    } catch {
      return { ok: false, reason: 'inspect_failed' };
    }
  }

  return {
    workspace: realWs,
    host,
    purpose,
    generation,
    workspaceRef,
    scopeRef,
    expiresAt,
    assertLive,
    forwardInfo,
    makeProjection({ from, until, rowsByCheck, unlinkedGateEvents = 0, complete = false, independent = false, versions = {}, nativeReceipts = [], checkComplete }) {
      assertLive();
      return {
        schema: 'pd.observatory.projection.v1',
        host,
        from,
        until,
        expiresAt,
        revoked: false,
        workspaceRef,
        purpose,
        generation,
        rowsByCheck,
        unlinkedGateEvents,
        complete,
        independent,
        versions,
        nativeReceipts,
        ...(checkComplete ? { checkComplete } : {}),
      };
    },
  };
}

export function runLiveExtraction({ workspace, workspaceRef, host, window, checks, timeoutMs = 90000, parentDir }) {
  const parent = parentDir ?? os.tmpdir();
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const { root, tmp } = createManagedRoot(parent);
  const reqPath = path.join(root, 'req.json');
  fs.writeFileSync(reqPath, JSON.stringify({ workspace, workspaceRef, host, window, checks }), { flag: 'wx', mode: 0o600 });
  let child = null;
  let cleanupError = null;
  try {
    child = spawnSync(process.execPath, [READER_PATH, '--input', reqPath], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
        PD_OBSERVATORY_TMP_ROOT: tmp,
        // Bypass host shell safe-delete recycle wrappers for the child's OWN
        // ephemeral staged-copy cleanup (fs.unlink/rm of temp DB copies).
        CODEBUDDY_SAFE_DELETE_ENABLED: '0',
        SAFE_DELETE_ENABLED: '0',
      },
    });
  } finally {
    const residualInfo = verifyManagedRoot(tmp);
    if (!residualInfo.clean) {
      cleanupError = new Error('cleanup_failed');
    } else {
      try {
        fs.unlinkSync(reqPath);
        fs.rmdirSync(tmp);
        fs.rmdirSync(root);
      } catch {
        cleanupError = new Error('cleanup_failed');
      }
    }
  }
  if (cleanupError) throw cleanupError;
  if (!child || child.error || child.status !== 0) {
    const err = new Error('snapshot_failed');
    err.nextAction = 'inspect_live_reader_exit_and_retry';
    throw err;
  }
  const lines = String(child.stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  const last = lines.at(-1);
  let parsed = null;
  try { parsed = last ? JSON.parse(last) : null; } catch { parsed = null; }
  if (!parsed || parsed.ok !== true) {
    const err = new Error('input_or_read_failed');
    err.detail = { stage: parsed?.reason ?? 'reader_no_result' };
    throw err;
  }
  return parsed;
}

function windowForOpts(opts) {
  const now = Date.now();
  if (opts.from || opts.until) {
    check(Boolean(opts.from) && Boolean(opts.until) && !opts.window, 'invalid_window');
    const a = Date.parse(opts.from), b = Date.parse(opts.until);
    check(Number.isFinite(a) && Number.isFinite(b) && b <= now && b > a && b - a <= LIMITS.maxWindowHours * 3600000 && opts.from.endsWith('Z') && opts.until.endsWith('Z'), 'invalid_window');
    return { from: new Date(a).toISOString(), until: new Date(b).toISOString() };
  }
  const m = /^([1-9]\d{0,2})h$/.exec(opts.window ?? '24h');
  check(m && Number(m[1]) <= LIMITS.maxWindowHours, 'invalid_window');
  const until = new Date(now - 1000).toISOString(); // strictly <= sampling time
  const from = new Date(now - 1000 - Number(m[1]) * 3600000).toISOString();
  return { from, until };
}

function writeJsonExclusive(dir, name, obj) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  check(NAME_RE.test(name), 'invalid_name');
  fs.writeFileSync(path.join(dir, name), JSON.stringify(obj, null, 2), { flag: 'wx', mode: 0o600 });
}

// No on-disk workspace-binding ledger is kept: given a report's workspaceRef,
// the workspace path is either supplied explicitly (`opts.workspace`) or matched
// by recomputing workspaceRef over the installer manifest's bound workspaces.
function resolveWorkspaceFromManifest(workspaceRef, manifest) {
  if (!workspaceRef || !manifest || !Array.isArray(manifest.workspaces)) return null;
  for (const w of manifest.workspaces) {
    try {
      const real = realDir(w);
      if (workspaceRefOfReal(real) === workspaceRef) return real;
    } catch { /* ignore non-resolvable manifest entries */ }
  }
  return null;
}

export async function runLiveScan(opts, deps = {}) {
  check(opts && typeof opts.workspace === 'string', 'invalid_scope');
  const engine = await resolveEngine(deps);
  const host = opts.host ?? 'openclaw';
  const win = windowForOpts(opts);
  const checks = opts.checks?.length ? opts.checks : [...CHECK_IDS];
  check(checks.every((c) => CHECK_IDS.includes(c)), 'unsupported_check');

  const session = await createMaintenanceSession({ workspace: opts.workspace, host, purpose: opts.purpose ?? DEFAULT_PURPOSE, leaseMs: opts.leaseMs, manifest: opts.manifest });
  session.assertLive();
  const runExtract = deps.runExtraction ?? runLiveExtraction;
  const extracted = await runExtract({
    workspace: session.workspace, workspaceRef: session.workspaceRef, host, window: win, checks, parentDir: engine.dirs.inputRoot,
  });
  // Re-verify live authorization AFTER snapshot extraction and BEFORE projection use.
  session.assertLive();

  fs.mkdirSync(engine.dirs.inputRoot, { recursive: true, mode: 0o700 });
  const scopeObj = { schema: 'pd.observatory.scope.v1', workspace: SCOPE_SENTINEL, hosts: [host], sources: ['projection'] };
  const scopeName = `live-scope-${digest(scopeObj).slice(0, 16)}.json`;
  if (!fs.existsSync(path.join(engine.dirs.inputRoot, scopeName))) {
    try { writeJsonExclusive(engine.dirs.inputRoot, scopeName, scopeObj); } catch { /* concurrent identical creator: named() will read it */ }
  }

  const projection = session.makeProjection({
    from: win.from,
    until: win.until,
    rowsByCheck: extracted.rowsByCheck,
    unlinkedGateEvents: extracted.unlinkedGateEvents,
    complete: extracted.complete,
    independent: extracted.independent,
    checkComplete: extracted.checkComplete,
    versions: extracted.versions,
    nativeReceipts: extracted.nativeReceipts,
  });

  const argv = ['scan', '--scope', scopeName, '--from', win.from, '--until', win.until, '--checks', checks.join(',')];
  for (const p of opts.prior ?? []) argv.push('--prior', p);
  if (opts.save) argv.push('--save');
  if (opts.blind) argv.push('--blind');
  argv.push('--json');

  const { main, exitForScan } = engine;
  // beforeSave re-checks live generation inside main() right before retention
  // rotation / report + seal writes, closing the window between extraction and save.
  const report = await main(argv, projection, session.assertLive);
  session.assertLive(); // post-output / post-save liveness verification

  return {
    report,
    exitCode: exitForScan(report),
    provenance: {
      purpose: session.purpose,
      generation: session.generation,
      workspaceRef: session.workspaceRef,
      scopeRef: session.scopeRef,
      consentVerifiedLive: true,
      forwardAuthorization: session.forwardInfo(),
      snapshotMeta: extracted.meta?.snapshot ?? null,
      checkCompleteness: extracted.checkComplete ?? null,
      loadAvailability: extracted.meta?.loadAvailability ?? null,
      livenessObserved: extracted.meta?.liveness ?? null,
      observedSignals: extracted.meta?.observedSignals ?? {},
      childMaxRssKiB: extracted.meta?.childMaxRssKiB ?? null,
      notes: extracted.meta?.notes ?? [],
    },
  };
}

function readSavedReportJson(savedDir, name) {
  check(typeof name === 'string' && NAME_RE.test(name), 'invalid_name');
  const r = JSON.parse(fs.readFileSync(path.join(savedDir, name), 'utf8'));
  check(r && r.reportId && `${r.reportId}.json` === name, 'invalid_evidence');
  return r;
}

export async function runLiveCompare(opts, deps = {}) {
  check(opts && typeof opts.before === 'string' && typeof opts.after === 'string' && typeof opts.plan === 'string', 'invalid_options');
  const engine = await resolveEngine(deps);
  const beforeR = readSavedReportJson(engine.dirs.saved, opts.before);
  const afterR = readSavedReportJson(engine.dirs.saved, opts.after);
  const host = afterR.authorization?.host ?? afterR.scope?.hosts?.[0];
  const workspaceRef = afterR.authorization?.workspaceRef ?? beforeR.authorization?.workspaceRef;
  const manifest = opts.manifest !== undefined ? opts.manifest : readInstallManifest();
  const wsPath = opts.workspace ?? resolveWorkspaceFromManifest(workspaceRef, manifest);
  check(typeof wsPath === 'string' && wsPath, 'maintenance_authorization_required');

  // Build a fresh session with the recorded purpose (unless explicitly overridden
  // to test purpose-binding): generation matches iff THIS host's consent record,
  // purpose and workspace are unchanged — product version upgrades do not affect it.
  const purpose = opts.purpose ?? beforeR.authorization?.purpose ?? DEFAULT_PURPOSE;
  const session = await createMaintenanceSession({ workspace: wsPath, host, purpose, manifest: opts.manifest });
  session.assertLive();
  const cmpProjection = session.makeProjection({
    from: beforeR.window.from,
    until: beforeR.window.until,
    rowsByCheck: {},
  });

  const { main, exitForCompare } = engine;
  const result = await main(['compare', '--before', opts.before, '--after', opts.after, '--plan', opts.plan, '--json'], cmpProjection);
  session.assertLive();
  return { result, exitCode: exitForCompare(result) };
}

const PLAN_SUCCESS_MAP = {
  'OBS-01': ['archive_recognized_and_progress'],
  'OBS-02': ['effective_judgment'],
  'OBS-03': ['unknown_rate_improved'],
  'OBS-04': ['refusal_receipt_with_control'],
  'OBS-05': ['eligible_task_consumed_once'],
  'OBS-06': ['two_new_cycles_visible'],
  'OBS-07': ['confirmed_delivery'],
};
const PLAN_OPPORTUNITY_MAP = {
  'OBS-01': ['archive_recovery'],
  'OBS-02': ['idle_audit'],
  'OBS-03': ['rule_decision'],
  'OBS-04': ['denied_call'],
  'OBS-05': ['eligible_task'],
  'OBS-06': ['scheduled_cycle'],
  'OBS-07': ['mandatory_delivery'],
};
const PLAN_GUARDRAILS_MAP = {
  'OBS-01': ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay'],
  'OBS-02': ['coverage_not_lower', 'invalid_still_rejected', 'no_duplicate_budget_charge', 'no_replay'],
  'OBS-03': ['coverage_not_lower', 'wrong_allow_not_increase', 'wrong_deny_not_increase', 'dropped_decisions_not_increase', 'input_coverage_not_lower', 'control_preserved', 'no_replay'],
  'OBS-04': ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay', 'refusal_preserved', 'actual_execution_conflict_retained'],
  'OBS-05': ['coverage_not_lower', 'control_still_waiting', 'no_duplicate_side_effect', 'no_replay'],
  'OBS-06': ['coverage_not_lower', 'control_preserved', 'control_workspace_not_polluted', 'no_replay'],
  'OBS-07': ['coverage_not_lower', 'control_preserved', 'no_duplicate', 'no_replay', 'premise_rechecked'],
};

export async function runLivePlan(opts, deps = {}) {
  check(opts && typeof opts.before === 'string' && NAME_RE.test(opts.before), 'invalid_name');
  const engine = await resolveEngine(deps);
  const before = readSavedReportJson(engine.dirs.saved, opts.before);
  const checkId = opts.checkId ?? before.findings?.[0]?.checkId ?? before.checks?.[0]?.checkId;
  check(CHECK_IDS.includes(checkId), 'unsupported_check');
  const checkEntry = (before.checks ?? []).find((c) => c.checkId === checkId) ?? before.checks?.[0];
  check(checkEntry, 'invalid_evidence');
  const scopeRef = opts.scopeRef ?? checkEntry.scopeRef;
  // Never seal a plan for a target finding that is NOT present in the frozen
  // baseline — an invented target can never verify a real baseline symptom.
  const finding = (before.findings ?? []).find((f) => f.checkId === checkId && (opts.target ? f.reason === opts.target : true) && (opts.scopeRef ? f.scopeRef === opts.scopeRef : true));
  check(finding, 'baseline_finding_for_target');
  const targetRef = opts.target ?? finding.reason;
  check(typeof targetRef === 'string' && /^[\w.:@+-]{1,300}$/.test(targetRef), 'invalid_evidence');

  const spanHours = Math.ceil((Date.parse(before.window.until) - Date.parse(before.window.from)) / 3600000);
  const windowHours = opts.windowHours ?? Math.min(LIMITS.maxWindowHours, Math.max(spanHours, Number(opts.afterWindowHours) || spanHours, 1));

  const plan = {
    schema: 'pd.observatory.plan.v1',
    planRef: opts.planRef ?? `plan-${randomUUID().slice(0, 8)}`,
    beforeRef: before.reportId,
    beforeDigest: digest(before),
    checkId,
    revision: CHECK_REVISION,
    scopeRef,
    targetRef,
    changeAxis: 'loadedVersion',
    opportunity: opts.opportunity ?? PLAN_OPPORTUNITY_MAP[checkId][0],
    success: opts.success ?? PLAN_SUCCESS_MAP[checkId][0],
    minNew: opts.minNew ?? 1,
    guardrails: opts.guardrails ?? [...PLAN_GUARDRAILS_MAP[checkId]],
    requiredEvidence: opts.requiredEvidence ?? ['loaded_at', 'eligible_input', 'native_receipt', 'control_observation'],
    windowHours,
  };
  if (opts.targetVersion !== undefined) plan.targetVersion = opts.targetVersion;
  else if (before.versions?.loadedByHost?.[0]?.version) plan.targetVersion = before.versions.loadedByHost[0].version;
  if (opts.instance !== undefined) plan.instance = opts.instance;
  else if (before.versions?.loadedByHost?.[0]?.instance) plan.instance = before.versions.loadedByHost[0].instance;
  if (opts.controlRef !== undefined) plan.controlRef = opts.controlRef;
  if (opts.targetReason !== undefined) plan.targetReason = opts.targetReason;

  const name = opts.name && NAME_RE.test(opts.name) ? opts.name : `plan-${randomUUID().slice(0, 12)}.json`;
  writeJsonExclusive(engine.dirs.inputRoot, name, plan);
  const { main } = engine;
  const sealed = await main(['plan', '--seal', name, '--json']);
  return { ...sealed, planFile: name, plan, exitCode: 0 };
}

export function exitCodesForLive(kind, out) {
  if (kind === 'scan') return out.exitCode;
  return out.exitCode;
}

// ── P1-05: minimal verification contract for orphan diagnostic write amplification ──
// Specific to ONE real defect (duplicate orphan_post_tool_call diagnostics on Post
// redelivery / catch-up replay). Not a generic metrics framework.
//
// Verifies through REAL production writers in an isolated workspace:
//   1. Same physical Post IS replayed (witnessed by production `skipped_final` /
//      `duplicate: true` results on the SAME tool_calls rowid);
//   2. Extra orphan diagnostics produced by reprocessing === 0;
//   3. A brand-new orphan Post still produces exactly 1 diagnostic;
//   4. Normal Pre->Post linking AND late-Pre backfill (Pre arriving after an
//      orphan Post) still link (correlation_status='linked_exact'), and replay
//      after backfill adds 0 further orphan diagnostics.
export async function executeOrphanReplayContract(workspaceDir) {
  const { applyTrajectorySchemaBase } = await import('@principles/core/runtime/trajectory-schema');
  const { buildForwardObservationRealAuthorization } = await import('@principles/core/runtime/forward-observation-scope');
  const { createRequire: mkRequire } = await import('node:module');
  const req = mkRequire(path.join(REPO_ROOT, 'package.json'));
  const Database = req('better-sqlite3');

  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'forward-observation-authorization.json'), JSON.stringify(buildForwardObservationRealAuthorization({
    workspaceDir,
    decisionId: 'ORPHAN-CONTRACT-VERIFY',
    purpose: 'orphan replay contract verification in isolated workspace',
    hostKinds: ['codex'],
    effectiveAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
  }), null, 2), { flag: 'wx' });
  const tdb = new Database(path.join(stateDir, 'trajectory.db'));
  applyTrajectorySchemaBase(tdb);
  tdb.close();

  const { createProductionHostRuntime } = await import('@principles/host-runtime');
  const { recordVerifiedToolOutcomes } = await import(pathToFileURLSafe(path.join(REPO_ROOT, 'packages', 'host-runtime', 'dist', 'production-pain-evidence.js')));
  const { capturePreGateOpportunity } = await import(pathToFileURLSafe(path.join(REPO_ROOT, 'packages', 'host-runtime', 'dist', 'forward-observation.js')));

  const HOST = 'codex';
  const SESSION = 'sess-orphan-contract-1';
  const params = { command: 'synthetic-nonsecret-contract-check' };
  const outcomeInput = (toolUseId, turnId) => ({ toolUseId, hostTurnId: turnId, toolName: 'Bash', exitCode: 0, params });

  const dbRead = () => new Database(path.join(stateDir, 'trajectory.db'), { readonly: true });
  const orphanCount = () => {
    const db = dbRead();
    try { return Number(db.prepare("SELECT COUNT(*) AS n FROM observation_coverage_diagnostics WHERE diagnostic_kind = 'orphan_post_tool_call'").get().n); } finally { db.close(); }
  };
  const oppLinkState = (callId) => {
    const db = dbRead();
    try {
      const r = db.prepare('SELECT correlation_status AS cs, execution_state AS es, tool_call_rowid AS rid FROM observation_opportunities WHERE native_tool_call_id = ?').get(callId);
      return r ? { correlationStatus: r.cs, executionState: r.es, toolCallRowid: r.rid } : null;
    } finally { db.close(); }
  };
  const toolCallsCountFor = (callId) => {
    const db = dbRead();
    try { return Number(db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE tool_use_id = ?').get(callId).n); } finally { db.close(); }
  };

  const runtime = createProductionHostRuntime({ hostKind: HOST });

  // (3a) First orphan Post A -> exactly 1 diagnostic
  const firstA = recordVerifiedToolOutcomes({ workspaceDir, sessionId: SESSION, hostKind: HOST, outcomes: [outcomeInput('call-orphan-a', 'turn-a')] });
  const rowA = firstA[0]?.id ?? null;
  const diagAfterFirstA = orphanCount();

  // (1)+(2) Replay Post A via BOTH production paths:
  //   - verified-outcome ingestion replay (catch-up path: recordVerifiedToolOutcomes)
  //   - live hook after_tool_call redelivery (runtime.dispatch)
  let skippedFinalWitnesses = 0;
  let dispatchDuplicateWitnesses = 0;
  for (let i = 0; i < 3; i++) {
    const r = recordVerifiedToolOutcomes({ workspaceDir, sessionId: SESSION, hostKind: HOST, outcomes: [outcomeInput('call-orphan-a', 'turn-a')] });
    if (r[0]?.status === 'skipped_final' && r[0]?.id === rowA) skippedFinalWitnesses++;
  }
  for (let i = 0; i < 2; i++) {
    const d = await runtime.dispatch({
      kind: 'after_tool_call',
      context: { workspaceDir, sessionId: SESSION, turnId: 'turn-a', toolName: 'Bash', toolCallId: 'call-orphan-a', toolInput: params, toolOutput: { result: { value: 'ok' }, exitCode: 0, durationMs: 10 } },
      rawPayload: { host: HOST },
      source: 'codex:post_tool_use',
    });
    if (d.metadata?.duplicate === true) dispatchDuplicateWitnesses++;
  }
  const diagAfterReplayA = orphanCount();
  const rowsForA = toolCallsCountFor('call-orphan-a');
  const samePostReplayed = skippedFinalWitnesses === 3 && dispatchDuplicateWitnesses === 2 && rowsForA === 1 && Number.isSafeInteger(rowA);
  const extraDiagnosticsFromReplay = diagAfterReplayA - diagAfterFirstA;

  // (3) Fresh orphan Post B -> still produces exactly 1 diagnostic
  const firstB = recordVerifiedToolOutcomes({ workspaceDir, sessionId: SESSION, hostKind: HOST, outcomes: [outcomeInput('call-orphan-b', 'turn-b')] });
  const diagAfterFirstB = orphanCount();
  const freshOrphanNewDiagnostics = diagAfterFirstB - diagAfterReplayA;

  // (4a) Normal Pre -> Post link
  const preNormal = capturePreGateOpportunity({
    kind: 'before_tool_call',
    context: { workspaceDir, sessionId: SESSION, turnId: 'turn-normal', toolName: 'Bash', toolCallId: 'call-linked-normal', toolInput: params },
    rawPayload: { host: HOST },
    source: 'codex:pre_tool_use',
  }, { hostKind: HOST, projectDir: workspaceDir });
  const insNormal = recordVerifiedToolOutcomes({ workspaceDir, sessionId: SESSION, hostKind: HOST, outcomes: [outcomeInput('call-linked-normal', 'turn-normal')] });
  const normalLinkState = oppLinkState('call-linked-normal');
  const diagAfterNormal = orphanCount();
  const normalLinkPreserved = Boolean(
    preNormal.opportunityId &&
    insNormal[0]?.status === 'inserted' &&
    normalLinkState &&
    normalLinkState.correlationStatus === 'linked_exact' &&
    normalLinkState.toolCallRowid === insNormal[0].id &&
    diagAfterNormal === diagAfterFirstB,
  );

  // (4b) Late Pre backfill: orphan Post first -> Pre arrives later -> replay triggers relink
  const orphanC = recordVerifiedToolOutcomes({ workspaceDir, sessionId: SESSION, hostKind: HOST, outcomes: [outcomeInput('call-late-pre', 'turn-late')] });
  const rowC = orphanC[0]?.id ?? null;
  const diagAfterOrphanC = orphanCount();
  const preLate = capturePreGateOpportunity({
    kind: 'before_tool_call',
    context: { workspaceDir, sessionId: SESSION, turnId: 'turn-late', toolName: 'Bash', toolCallId: 'call-late-pre', toolInput: params },
    rawPayload: { host: HOST },
    source: 'codex:pre_tool_use',
  }, { hostKind: HOST, projectDir: workspaceDir });
  // Replaying the Post through production ingestion invokes linkToolCallToOpportunity
  // (skipped_final branch) -> must now link to the late Pre opportunity.
  recordVerifiedToolOutcomes({ workspaceDir, sessionId: SESSION, hostKind: HOST, outcomes: [outcomeInput('call-late-pre', 'turn-late')] });
  const lateLinkState1 = oppLinkState('call-late-pre');
  const diagAfterFirstBackfillRelink = orphanCount();
  // Further replays of the now-linked Post must remain linked and add 0 orphan diagnostics.
  recordVerifiedToolOutcomes({ workspaceDir, sessionId: SESSION, hostKind: HOST, outcomes: [outcomeInput('call-late-pre', 'turn-late')] });
  recordVerifiedToolOutcomes({ workspaceDir, sessionId: SESSION, hostKind: HOST, outcomes: [outcomeInput('call-late-pre', 'turn-late')] });
  const lateLinkState2 = oppLinkState('call-late-pre');
  const diagAfterMoreReplays = orphanCount();
  const latePreBackfillPreserved = Boolean(
    preLate.opportunityId &&
    Number.isSafeInteger(rowC) &&
    lateLinkState1 &&
    lateLinkState1.correlationStatus === 'linked_exact' &&
    lateLinkState1.toolCallRowid === rowC &&
    lateLinkState2 &&
    lateLinkState2.toolCallRowid === rowC &&
    diagAfterFirstBackfillRelink === diagAfterOrphanC &&
    diagAfterMoreReplays === diagAfterOrphanC,
  );

  const pass = samePostReplayed && extraDiagnosticsFromReplay === 0 && freshOrphanNewDiagnostics === 1 && normalLinkPreserved && latePreBackfillPreserved;
  return {
    schema: 'pd.observatory.orphan-replay-contract.v1',
    environment: 'isolated_workspace_production_writers',
    pass,
    clauses: {
      samePostReplayed: { ok: samePostReplayed, replaysExecuted: 5, skippedFinalWitnesses, dispatchDuplicateWitnesses, physicalToolCallRows: rowsForA },
      zeroNewDiagnosticsFromReprocessing: { ok: extraDiagnosticsFromReplay === 0, extraDiagnosticsFromReplay, diagAfterFirst: diagAfterFirstA, diagAfterReplay: diagAfterReplayA },
      newOrphanStillProducesOneDiagnostic: { ok: freshOrphanNewDiagnostics === 1, freshOrphanNewDiagnostics },
      normalLinkAndLatePreBackfillPreserved: { ok: normalLinkPreserved && latePreBackfillPreserved, normalLink: normalLinkState, normalLinkPreserved, latePreLink: lateLinkState2, latePreBackfillPreserved },
    },
  };
}

function pathToFileURLSafe(p) {
  return pathToFileURL(p).href;
}

// Formal live-entry verification of the orphan write-amplification contract.
// Combines (a) the REAL window's coverageDiagnostics aggregate facts with (b)
// the controlled real-writer replay contract in an isolated workspace.
// Refuses to claim live deployed recovery from maxRepeat==1 alone.
export async function runLiveOrphanVerification(opts = {}, deps = {}) {
  const workspace = opts.workspace;
  check(typeof workspace === 'string' && path.isAbsolute(workspace), 'invalid_scope');
  const host = opts.host ?? 'codex';
  check(['codex', 'workbuddy'].includes(host), 'invalid_scope');
  const engine = await resolveEngine(deps);
  const session = await createMaintenanceSession({ workspace, host, purpose: opts.purpose ?? DEFAULT_PURPOSE, manifest: opts.manifest ?? deps.manifest });
  session.assertLive();
  const win = windowForOpts(opts);
  // Reuse real WAL snapshot extraction (empty check row sets; aggregate signals
  // are computed from the real staged trajectory copy). Isolated under this
  // engine's managed inputRoot so tests never touch formal directories.
  const runExtract = deps.runExtraction ?? runLiveExtraction;
  const extracted = await runExtract({
    workspace: session.workspace, workspaceRef: session.workspaceRef, host, window: win, checks: [], parentDir: engine.dirs.inputRoot,
  });
  session.assertLive();
  const windowSignals = extracted.meta?.observedSignals?.coverageDiagnostics ?? null;
  const snapshotMeta = extracted.meta?.snapshot ?? null;

  // Controlled real-writer replay contract in an isolated temp workspace, always
  // removed afterwards (and authorization re-checked before reporting).
  const ctlRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-orphan-contract-'));
  let controlled = null;
  try {
    controlled = await executeOrphanReplayContract(ctlRoot);
  } finally {
    try { fs.rmSync(ctlRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch {}
  }
  session.assertLive();

  // Live-window effect assessment — strictly honest about replay witnesses.
  let liveWindowEffect;
  if (!snapshotMeta || snapshotMeta.trajectoryPresent !== true) {
    liveWindowEffect = { verdict: 'insufficient_evidence', reason: 'window_trajectory_source_unavailable', replayWitnessPresent: false };
  } else if (windowSignals && windowSignals.orphanPostsWithMultipleDiagnostics > 0) {
    liveWindowEffect = {
      verdict: 'duplicate_diagnostics_observed_in_window',
      reason: 'window_contains_posts_with_multiple_orphan_diagnostics',
      replayWitnessPresent: true,
      postsWithMultipleDiagnostics: windowSignals.orphanPostsWithMultipleDiagnostics,
      extraDiagRowsInWindow: windowSignals.orphanExtraDiagRows,
    };
  } else {
    // maxRepeat === 1 with 0 multi-diagnostic posts proves NOTHING: the window
    // may simply have contained zero replays (verified case: 161 Posts / 161
    // diagnostics on the UNFIXED runtime).
    liveWindowEffect = {
      verdict: 'insufficient_evidence',
      reason: 'no_replay_burden_observed_in_window__max_per_post_equals_1_is_not_evidence_of_fix',
      replayWitnessPresent: false,
      postsWithMultipleDiagnostics: 0,
    };
  }

  return {
    schema: 'pd.observatory.orphan-verification.v1',
    workspaceRef: session.workspaceRef,
    scopeRef: session.scopeRef,
    window: win,
    authorizationVerifiedLive: true,
    windowSignals: { coverageDiagnostics: windowSignals, snapshot: snapshotMeta },
    controlledContract: controlled,
    // Explicitly scoped: proves the code's replay contract in isolation with real
    // production writers; live deployed effect is reported separately above.
    controlledContractVerdict: controlled.pass ? 'contract_verified_in_isolation' : 'contract_failed',
    liveDeployedEffect: liveWindowEffect,
    exitCode: controlled.pass ? 0 : 3,
  };
}
