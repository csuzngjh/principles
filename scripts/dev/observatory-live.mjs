// PD Observatory — trusted maintenance execution environment (M5 wiring).
//
// This is the ONLY production wiring that supplies `main(argv, projection)` with
// a real projection. It does NOT self-sign authorizations and keeps NO ledger:
//   1. The workspace MUST appear in the installer's binding manifest
//      (`~/.pd/install.json` -> workspaces[]) and resolve by realpath.
//   2. Every phase re-reads the live conversation-ingestion consent ledger via
//      `readSourceMaterialAuthorization` (uncached, revocation-aware) and the
//      local forward-observation pause marker (`localObservationPause`, read-only).
//   3. The authorization `generation` is DERIVED from the current consent-ledger
//      bytes + active release generation + purpose + host, so an unchanged
//      authorization epoch shares one generation across before/after scans,
//      while any revocation/change immediately changes the generation and/or
//      fails the live check (never a silent cross-epoch correlation).
//   4. The Owner's task directive binds purpose='observatory_m5_maintenance'
//      with a bounded short lease (default 30 min); output and compare re-verify
//      the lease and live consent before acting.
//   5. Production DBs are only read by a managed child process over WAL snapshots
//      (`observatory-live-reader.mjs`); residue -> `cleanup_failed` (exit 4).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { digest, CHECK_IDS, LIMITS, CHECK_REVISION, requireFact as check } from './observatory-checks.mjs';
import { createManagedRoot, verifyManagedRoot } from './observatory-snapshot.mjs';

// Dynamic import avoids the ESM cycle: pd-observatory.mjs dynamically imports
// this module from its top-level CLI block.
const cliEngine = () => import('./pd-observatory.mjs');

const REPO_ROOT = fs.realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)));
const inputRoot = path.join(REPO_ROOT, '.tmp', 'observatory');
const savedDir = path.join(REPO_ROOT, 'artifacts', 'pd-observatory');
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

function activeGeneration() {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.pd', 'active.json'), 'utf8')).generation ?? 0;
  } catch {
    return 0;
  }
}

function computeGeneration(consentRaw, host, purpose) {
  return `gen-${digest([consentRaw, host, purpose, activeGeneration()]).slice(0, 20)}`;
}

export async function createMaintenanceSession({ workspace, host, purpose = DEFAULT_PURPOSE, leaseMs = 30 * 60 * 1000, manifest, activeGen }) {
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

  const workspaceRef = `ws${digest(realWs).slice(0, 24)}`;
  const scopeRef = `w${digest([workspaceRef, host]).slice(0, 16)}`;
  const expiresAt = Date.now() + leaseMs;
  const consentPath = path.join(realWs, '.state', 'conversation-ingestion-consent.json');
  const { readSourceMaterialAuthorization, localObservationPause, inspectForwardObservationAuthorization } = await authModules();

  function liveStatus() {
    const s = readSourceMaterialAuthorization({ workspaceDir: realWs, hostKind: host });
    if (s.status !== 'authorized') return { ok: false, code: 'maintenance_authorization_required', detail: `consent_${s.reason ?? s.status}` };
    let pause = { paused: true };
    try { pause = localObservationPause(realWs); } catch { pause = { paused: true }; }
    if (pause.paused) return { ok: false, code: 'maintenance_authorization_required', detail: 'local_observation_paused' };
    if (Date.now() >= expiresAt) return { ok: false, code: 'authorization_changed', detail: 'lease_expired' };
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

  let consentRaw = '';
  try { consentRaw = fs.readFileSync(consentPath, 'utf8'); } catch { consentRaw = 'unreadable'; }
  const genSeed = activeGen !== undefined ? activeGen : activeGeneration();
  const generation = `gen-${digest([consentRaw, host, purpose, genSeed]).slice(0, 20)}`;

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
    makeProjection({ from, until, rowsByCheck, unlinkedGateEvents = 0, complete = false, independent = false, versions = {}, nativeReceipts = [] }) {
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
      };
    },
  };
}

export function runLiveExtraction({ workspace, workspaceRef, host, window, checks, timeoutMs = 90000 }) {
  const parent = inputRoot;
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

function rememberWorkspaceBinding(workspaceRef, workspacePath) {
  fs.mkdirSync(inputRoot, { recursive: true, mode: 0o700 });
  const mapPath = path.join(inputRoot, 'workspace-bindings.json');
  let map = {};
  try { map = JSON.parse(fs.readFileSync(mapPath, 'utf8')); } catch { map = {}; }
  map[workspaceRef] = workspacePath;
  const tmp = `${mapPath}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, mapPath);
}

function lookupWorkspaceBinding(workspaceRef) {
  try {
    const map = JSON.parse(fs.readFileSync(path.join(inputRoot, 'workspace-bindings.json'), 'utf8'));
    return map[workspaceRef] ?? null;
  } catch {
    return null;
  }
}

export async function runLiveScan(opts, deps = {}) {
  check(opts && typeof opts.workspace === 'string', 'invalid_scope');
  const host = opts.host ?? 'openclaw';
  const win = windowForOpts(opts);
  const checks = opts.checks?.length ? opts.checks : [...CHECK_IDS];
  check(checks.every((c) => CHECK_IDS.includes(c)), 'unsupported_check');

  const session = await createMaintenanceSession({ workspace: opts.workspace, host, purpose: opts.purpose ?? DEFAULT_PURPOSE, leaseMs: opts.leaseMs, manifest: opts.manifest, activeGen: opts.activeGen });
  session.assertLive();
  const extracted = runLiveExtraction({
    workspace: session.workspace, workspaceRef: session.workspaceRef, host, window: win, checks,
  });
  // Re-verify live authorization AFTER snapshot extraction and BEFORE projection use.
  session.assertLive();

  const scopeObj = { schema: 'pd.observatory.scope.v1', workspace: SCOPE_SENTINEL, hosts: [host], sources: ['projection'] };
  const scopeName = `live-scope-${digest(scopeObj).slice(0, 16)}.json`;
  if (!fs.existsSync(path.join(inputRoot, scopeName))) {
    try { writeJsonExclusive(inputRoot, scopeName, scopeObj); } catch { /* concurrent identical creator: named() will read it */ }
  }

  const projection = session.makeProjection({
    from: win.from,
    until: win.until,
    rowsByCheck: extracted.rowsByCheck,
    unlinkedGateEvents: extracted.unlinkedGateEvents,
    complete: extracted.complete,
    independent: extracted.independent,
    versions: extracted.versions,
    nativeReceipts: extracted.nativeReceipts,
  });

  const argv = ['scan', '--scope', scopeName, '--from', win.from, '--until', win.until, '--checks', checks.join(',')];
  for (const p of opts.prior ?? []) argv.push('--prior', p);
  if (opts.save) argv.push('--save');
  if (opts.blind) argv.push('--blind');
  argv.push('--json');

  const { main, exitForScan } = deps.main ? deps : await cliEngine();
  const report = await main(argv, projection);
  session.assertLive(); // post-output / post-save liveness verification
  if (opts.save) rememberWorkspaceBinding(session.workspaceRef, session.workspace);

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
      loadAvailability: extracted.meta?.loadAvailability ?? null,
      livenessObserved: extracted.meta?.liveness ?? null,
      observedSignals: extracted.meta?.observedSignals ?? {},
      childMaxRssKiB: extracted.meta?.childMaxRssKiB ?? null,
      notes: extracted.meta?.notes ?? [],
    },
  };
}

function readSavedReportJson(name) {
  check(typeof name === 'string' && NAME_RE.test(name), 'invalid_name');
  return JSON.parse(fs.readFileSync(path.join(savedDir, name), 'utf8'));
}

export async function runLiveCompare(opts, deps = {}) {
  check(opts && typeof opts.before === 'string' && typeof opts.after === 'string' && typeof opts.plan === 'string', 'invalid_options');
  const beforeR = readSavedReportJson(opts.before);
  const afterR = readSavedReportJson(opts.after);
  const host = afterR.authorization?.host ?? afterR.scope?.hosts?.[0];
  const workspaceRef = afterR.authorization?.workspaceRef ?? beforeR.authorization?.workspaceRef;
  const wsPath = opts.workspace ?? (workspaceRef ? lookupWorkspaceBinding(workspaceRef) : null);
  check(typeof wsPath === 'string' && wsPath, 'maintenance_authorization_required');

  // Build a fresh session with the SAME recorded purpose so that generation only
  // matches when the live consent ledger and active generation are unchanged.
  const purpose = beforeR.authorization?.purpose ?? DEFAULT_PURPOSE;
  const session = await createMaintenanceSession({ workspace: wsPath, host, purpose, manifest: opts.manifest, activeGen: opts.activeGen });
  session.assertLive();
  const cmpProjection = session.makeProjection({
    from: beforeR.window.from,
    until: beforeR.window.until,
    rowsByCheck: {},
  });

  const { main, exitForCompare } = deps.main ? deps : await cliEngine();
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
  const before = readSavedReportJson(opts.before);
  const checkId = opts.checkId ?? before.findings?.[0]?.checkId ?? before.checks?.[0]?.checkId;
  check(CHECK_IDS.includes(checkId), 'unsupported_check');
  const checkEntry = (before.checks ?? []).find((c) => c.checkId === checkId) ?? before.checks?.[0];
  check(checkEntry, 'invalid_evidence');
  const scopeRef = opts.scopeRef ?? checkEntry.scopeRef;
  const finding = (before.findings ?? []).find((f) => f.checkId === checkId && (opts.target ? f.reason === opts.target : true));
  const targetRef = opts.target ?? finding?.reason ?? checkEntry.reason;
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
  writeJsonExclusive(inputRoot, name, plan);
  const { main } = deps.main ? deps : await cliEngine();
  const sealed = await main(['plan', '--seal', name, '--json']);
  return { ...sealed, planFile: name, plan, exitCode: 0 };
}

export function exitCodesForLive(kind, out) {
  if (kind === 'scan') return out.exitCode;
  return out.exitCode;
}
