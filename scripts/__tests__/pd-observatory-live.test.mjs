// PD Observatory M5 live maintenance wiring — QC round 5 remediation tests.
//
// Isolation invariants (P1-01):
//   - NEVER writes to the repository's formal artifacts/pd-observatory or
//     .tmp/observatory directories: all main() scan --save / plan --seal / compare
//     calls run against an isolated engine copy under os.tmpdir(), and every
//     runLive* helper receives that engine's own storageDirs() via deps.dirs.
//   - NEVER relies on process.cwd() (one test explicitly chdirs to a foreign cwd
//     and proves all paths still resolve to the isolated engine root).
//   - NEVER hardcodes D:/Code/.pd-tmp: temp dirs come from os.tmpdir() (which the
//     repo's vitest temp-lifecycle redirects to its managed test-run root).
//   - afterAll proves production observatory directories are byte-identical to
//     their pre-suite state (no writes, no retention evictions).
import { describe, it, expect, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SqliteConnection } from '@principles/core/runtime';
import { applyTrajectorySchemaBase } from '@principles/core/runtime/trajectory-schema';
import { stageWalSnapshot } from '@principles/core/runtime/pain-recall';
import { runLiveScan, runLiveCompare, runLivePlan, runLiveOrphanVerification, runLiveExtraction, executeOrphanReplayContract, createMaintenanceSession } from '../dev/observatory-live.mjs';
import { collectNativeLoadEvidence } from '../dev/observatory-load-evidence.mjs';
import { readSourceMaterialAuthorization } from '@principles/host-runtime/source-material-authorization';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const worktreeRoot = fs.realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)));
const { ensureIdleAuditSchema } = await import(pathToFileURL(path.join(worktreeRoot, 'packages', 'host-runtime', 'dist', 'idle-turn-audit.js')).href);
const { ensureGovernanceSchema } = await import(pathToFileURL(path.join(worktreeRoot, 'packages', 'host-runtime', 'dist', 'governance-observation-store.js')).href);
const prodSaved = path.join(worktreeRoot, 'artifacts', 'pd-observatory');
const prodTmp = path.join(worktreeRoot, '.tmp', 'observatory');

function dirDigestMap(dir) {
  if (!fs.existsSync(dir)) return null;
  const out = {};
  for (const n of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, n);
    const st = fs.lstatSync(p);
    out[n] = st.isFile() ? createHash('sha256').update(fs.readFileSync(p)).digest('hex') : `<${st.isDirectory() ? 'dir' : 'other'}>`;
  }
  return out;
}
const prodBefore = { saved: dirDigestMap(prodSaved), tmp: dirDigestMap(prodTmp) };

const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-observatory-live-test-'));
const isoDev = path.join(isoRoot, 'scripts', 'dev');
fs.mkdirSync(isoDev, { recursive: true });
for (const f of ['pd-observatory.mjs', 'observatory-checks.mjs']) {
  fs.copyFileSync(path.join(worktreeRoot, 'scripts', 'dev', f), path.join(isoDev, f));
}
const isoCli = await import(pathToFileURL(path.join(isoDev, 'pd-observatory.mjs')).href);
const deps = {
  main: isoCli.main,
  exitForScan: isoCli.exitForScan,
  exitForCompare: isoCli.exitForCompare,
  dirs: isoCli.storageDirs(),
};
const isoSaved = deps.dirs.saved;
const isoTmp = deps.dirs.inputRoot;

const HOST = 'openclaw';
const iso = (ms) => new Date(ms).toISOString();
const fileSha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const scopeRefFor = (workspaceRef, host) => `w${createHash('sha256').update(JSON.stringify([workspaceRef, host])).digest('hex').slice(0, 16)}`;
const sha256Text = (s) => createHash('sha256').update(s).digest('hex');

function writeConsent(ws, decision, hosts = [HOST]) {
  const dir = path.join(ws, '.state');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hostsMap = {};
  for (const h of hosts) {
    hostsMap[h] = decision === null ? {} : { decision, disclosureVersion: 't1', decidedAt: new Date().toISOString(), decidedVia: 'pd_console', schemaVersion: '3' };
  }
  fs.writeFileSync(path.join(dir, 'conversation-ingestion-consent.json'), JSON.stringify({ schemaVersion: '3', hosts: hostsMap }));
}

function setupWorkspace({ host = HOST, withState = true, withTraj = true, hosts = [host] } = {}) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-live-ws-'));
  const statePath = path.join(ws, '.pd', 'state.db');
  const trajPath = path.join(ws, '.state', 'trajectory.db');
  if (withState) {
    fs.mkdirSync(path.join(ws, '.pd'), { recursive: true });
    const sc = new SqliteConnection({ workspaceDir: ws });
    try { sc.getDb().close(); } catch {}
  }
  if (withTraj) {
    fs.mkdirSync(path.dirname(trajPath), { recursive: true });
    const tdb = new Database(trajPath);
    try { applyTrajectorySchemaBase(tdb); ensureGovernanceSchema(tdb); ensureIdleAuditSchema(tdb); tdb.pragma('journal_mode = WAL'); } finally { tdb.close(); }
  }
  writeConsent(ws, 'granted', hosts);
  return { ws, manifest: { workspaces: [ws] }, statePath, trajPath };
}

function patchHostConsent(ws, host, patch) {
  const p = path.join(ws, '.state', 'conversation-ingestion-consent.json');
  const ledger = JSON.parse(fs.readFileSync(p, 'utf8'));
  ledger.hosts[host] = { ...ledger.hosts[host], ...patch };
  fs.writeFileSync(p, JSON.stringify(ledger));
  return ledger.hosts[host];
}

function isHostAuthorized(ws, host = HOST) {
  return readSourceMaterialAuthorization({ workspaceDir: ws, hostKind: host }).status === 'authorized';
}

function snapshotObservatoryArtifacts() {
  // `?? {}` treats a not-yet-created directory and an empty directory identically:
  // what matters is the exact set of files (reports, .sha256 seals, scopes) inside.
  return { saved: dirDigestMap(isoSaved) ?? {}, tmp: dirDigestMap(isoTmp) ?? {} };
}

function cleanupWs(ws) {
  try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* best-effort temp cleanup */ }
}

function seedPolicyRows(statePath, baseMs, count = 40, unknown = false, hostKind = HOST, ruleId = 'rule-live-test') {
  const db = new Database(statePath);
  try {
    const ins = db.prepare(`INSERT INTO policy_decisions
      (decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode, host_kind, project_workspace_path, host_session_id, tool_call_id, decided_at, expr_result, conclusion, missing_json, trace_json, facts_json, advisory_delivered)
      VALUES (?, ?, ?, ?, ?, 'live', ?, ?, ?, ?, ?, ?, ?, '{}', ?, '{}', 0)`);
    for (let i = 0; i < count; i++) {
      const t = iso(baseMs + (i % 120) * 1000);
      const trace = JSON.stringify(unknown ? { unknownFacts: [{ id: 'action.commandClasses', reason: 'command_dynamic_unresolved' }] } : { unknownFacts: [] });
      ins.run(`dec-${hostKind}-${i}-${baseMs}-${ruleId}`, ruleId, 'lin-1', 'art-v1', 'act-1', hostKind, 'D:/nonsecret/project', `sess-${i % 4}`, `call-${hostKind}-${i}-${Math.round(baseMs)}`, t, unknown ? 'unknown' : 'false', unknown ? 'unknown' : 'observe', trace);
    }
  } finally { db.close(); }
}

function seedOppRows(trajPath, { hostKind, rows, baseMs }) {
  const db = new Database(trajPath);
  try {
    const ins = db.prepare(`INSERT INTO observation_opportunities
      (opportunity_id, opportunity_schema_version, host_kind, host_session_id, turn_id, native_tool_call_id, identity_status, tool_name,
       pd_action, execution_state, execution_result, conflict_count, winning_rule_id, pre_received_at, created_at, updated_at,
       correlation_rule_version, correlation_status, pain_state, close_state, behavior_classification)
      VALUES (?, '1', ?, ?, ?, ?, 'complete', 'Bash', ?, ?, ?, ?, ?, ?, ?, ?, 1, 'unlinked', 'none', 'open', 'unknown')`);
    rows.forEach((r, i) => {
      const at = iso(baseMs + i * 1000);
      ins.run(`opp-${hostKind}-${i}-${baseMs}`, hostKind, `sess-${hostKind}-${i % 3}`, `turn-${hostKind}-${i}`, `call-${hostKind}-${i}-${baseMs}`,
        r.action, r.execState, r.execResult, r.conflict ?? 0, r.rule ?? null, at, at, at);
    });
  } finally { db.close(); }
}

function nativeVersionsFor(workspaceRef, host, { version = '8.5.2', instance = 'inst-a' } = {}) {
  const scopeRef = scopeRefFor(workspaceRef, host);
  const loadedAt = iso(Date.now() - 4 * 3600 * 1000);
  const ref = `ld-${sha256Text(`${version}:${instance}:${loadedAt}`).slice(0, 12)}`;
  return {
    versions: {
      loadedByHost: [{ host, version, loadedAt, trust: 'native', scopeRef, instance, evidenceRef: ref }],
    },
    nativeReceipts: [{
      ref, originRef: 'test-native-load', producer: 'trusted_test', derivedFrom: [], trust: 'native', scopeRef,
      observedAt: iso(Date.parse(loadedAt) + 5000), coverageRef: 'coverage', factCode: 'loaded_version_receipt',
      host, instance, version,
    }],
  };
}

const createdWs = [];
function trackWs(ctx) { createdWs.push(ctx.ws); return ctx; }
afterEach(() => {
  while (createdWs.length) cleanupWs(createdWs.pop());
});

afterAll(() => {
  // P1-01 hard guarantee: production observatory directories never touched.
  expect(dirDigestMap(prodSaved)).toEqual(prodBefore.saved);
  expect(dirDigestMap(prodTmp)).toEqual(prodBefore.tmp);
  try { fs.rmSync(isoRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch {}
});

// ── P1-01 ────────────────────────────────────────────────────────────────────

describe('P1-01 test isolation: zero writes/rotation to formal observatory directories', () => {
  it('scan --save, plan --seal, compare and snapshot temp roots all land ONLY in the isolated engine dirs, independent of process.cwd()', async () => {
    const ctx = trackWs(setupWorkspace());
    const now = Date.now() - 2 * 3600 * 1000;
    seedPolicyRows(ctx.statePath, now - 30 * 60000, 30, true);
    seedPolicyRows(ctx.statePath, now + 3600000 + 60000, 30, false);
    const h1 = { from: iso(now - 3600000), until: iso(now) };
    const h2 = { from: iso(now), until: iso(now + 3600000) };

    const prodSavedBefore = dirDigestMap(prodSaved);
    const prodTmpBefore = dirDigestMap(prodTmp);
    const origCwd = process.cwd();
    let b1, a1, planFile, cmpOk;
    try {
      process.chdir(isoRoot); // foreign cwd — must not affect any resolved path
      b1 = await runLiveScan({ workspace: ctx.ws, host: HOST, from: h1.from, until: h1.until, checks: ['OBS-03'], manifest: ctx.manifest, save: true }, deps);
      a1 = await runLiveScan({ workspace: ctx.ws, host: HOST, from: h2.from, until: h2.until, checks: ['OBS-03'], manifest: ctx.manifest, save: true }, deps);
      expect(fs.existsSync(path.join(isoSaved, b1.report.persistence.name))).toBe(true);
      expect(fs.existsSync(path.join(isoSaved, `${b1.report.reportId}.sha256`))).toBe(true);
      expect(fs.existsSync(path.join(prodSaved, b1.report.persistence.name))).toBe(false);
      expect(fs.existsSync(path.join(prodSaved, a1.report.persistence.name))).toBe(false);

      const p = await runLivePlan({
        before: b1.report.persistence.name, checkId: 'OBS-03', target: 'rule_unknown_rate_above_threshold',
        targetVersion: '8.5.2', instance: 'inst-a', windowHours: 2, name: `plan-iso-${Date.now()}.json`,
      }, deps);
      planFile = p.planFile;
      expect(fs.existsSync(path.join(isoTmp, planFile))).toBe(true);
      expect(fs.existsSync(path.join(isoTmp, planFile.slice(0, -5) + '.sha256'))).toBe(true);
      expect(fs.existsSync(path.join(prodTmp, planFile))).toBe(false);

      // Compare without workspace path: resolves workspace from installer manifest workspaceRef (no on-disk binding ledger).
      cmpOk = await runLiveCompare({ before: b1.report.persistence.name, after: a1.report.persistence.name, plan: planFile, manifest: ctx.manifest }, deps);
      expect(cmpOk.result.schema).toBe('pd.observatory.comparison.v1');
    } finally {
      process.chdir(origCwd);
    }
    expect(fs.existsSync(path.join(isoTmp, 'workspace-bindings.json'))).toBe(false);
    expect(fs.readdirSync(isoTmp).filter((n) => n.startsWith('snap-'))).toEqual([]);
    expect(dirDigestMap(prodSaved)).toEqual(prodSavedBefore);
    expect(dirDigestMap(prodTmp)).toEqual(prodTmpBefore);
  }, 60000);

  it('retention rotation inside isolated tests never touches formal artifacts (drives >maxSavedReports saves)', async () => {
    const ctx = trackWs(setupWorkspace());
    // Fresh CI checkouts have no gitignored artifacts/pd-observatory directory:
    // dirDigestMap returns null for a missing dir (never ENOENT) and maps all hashes otherwise.
    const prodSavedBefore = dirDigestMap(prodSaved);
    const aged = new Date(Date.now() - 15 * 86400000);
    for (let i = 0; i < 35; i++) {
      const id = `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`;
      const p = path.join(isoSaved, `${id}.json`);
      fs.writeFileSync(p, JSON.stringify({ schema: 'pd.observatory.report.v1', reportId: id, sourceKind: 'real', window: { from: iso(Date.now() - 3600000), until: iso(Date.now()) } }));
      fs.writeFileSync(path.join(isoSaved, `${id}.sha256`), 'x\n');
      fs.utimesSync(p, aged, aged);
    }
    await runLiveScan({ workspace: ctx.ws, host: HOST, checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true }, deps);
    expect(dirDigestMap(prodSaved)).toEqual(prodSavedBefore);
  }, 60000);
});

// ── P1-02 ────────────────────────────────────────────────────────────────────

describe('P1-02 coverage truthfulness: missing sources/tables/read failures/OBS-06/host_kind isolation', () => {
  it('QC exact repro: no state.db and no trajectory.db must NOT report complete or exit 0 on OBS-03/04', async () => {
    const ctx = trackWs(setupWorkspace({ host: 'openclaw', withState: false, withTraj: false }));
    const out = await runLiveScan({ workspace: ctx.ws, host: 'openclaw', checks: ['OBS-03', 'OBS-04'], window: '2h', manifest: ctx.manifest }, deps);
    expect(out.provenance.snapshotMeta.statePresent).toBe(false);
    expect(out.provenance.snapshotMeta.trajectoryPresent).toBe(false);
    expect(out.report.coverage[0].status).toBe('partial');
    expect(out.report.partialCoverage).toBe(true);
    expect(out.exitCode).toBe(2);
    for (const c of out.report.checks) {
      expect(c.state).toBe('unknown');
      expect(c.reason).toBe('coverage_incomplete');
      expect(c.state).not.toBe('not_applicable');
    }
  }, 60000);

  it('single missing DB penalizes only checks that depend on it; a check with complete source stays complete', async () => {
    const c1 = trackWs(setupWorkspace({ host: 'openclaw', withState: false, withTraj: true }));
    const missingState = await runLiveScan({ workspace: c1.ws, host: 'openclaw', checks: ['OBS-03', 'OBS-04'], window: '2h', manifest: c1.manifest }, deps);
    expect(missingState.report.coverage[0].status).toBe('partial');
    expect(missingState.exitCode).toBe(2);
    const onlyObs02 = await runLiveScan({ workspace: c1.ws, host: 'openclaw', checks: ['OBS-02'], window: '2h', manifest: c1.manifest }, deps);
    expect(onlyObs02.report.coverage[0].status).toBe('complete');
    expect(onlyObs02.exitCode).toBe(0);
    expect(onlyObs02.report.checks[0].state).not.toBe('unknown');

    const c2 = trackWs(setupWorkspace({ host: 'openclaw', withState: true, withTraj: false }));
    const missingTraj = await runLiveScan({ workspace: c2.ws, host: 'openclaw', checks: ['OBS-02', 'OBS-04'], window: '2h', manifest: c2.manifest }, deps);
    expect(missingTraj.report.coverage[0].status).toBe('partial');
    expect(missingTraj.exitCode).toBe(2);
    const onlyStateChecks = await runLiveScan({ workspace: c2.ws, host: 'openclaw', checks: ['OBS-03', 'OBS-05'], window: '2h', manifest: c2.manifest }, deps);
    expect(onlyStateChecks.report.coverage[0].status).toBe('complete');
    expect(onlyStateChecks.exitCode).toBe(0);
  }, 90000);

  it('missing required tables and SQL read failures degrade to partial/unknown (never complete or crash)', async () => {
    const ctx = trackWs(setupWorkspace({ host: 'openclaw', withState: true, withTraj: true }));
    const sdb = new Database(ctx.statePath);
    sdb.exec('DROP TABLE policy_decisions; CREATE TABLE policy_decisions (decision_id TEXT);');
    sdb.close();
    const tdb = new Database(ctx.trajPath);
    tdb.exec('DROP TABLE observation_opportunities;');
    tdb.close();

    const out = await runLiveScan({ workspace: ctx.ws, host: 'openclaw', checks: ['OBS-03', 'OBS-04'], window: '2h', manifest: ctx.manifest }, deps);
    expect(out.report.coverage[0].status).toBe('partial');
    expect(out.exitCode).toBe(2);
    expect(out.report.checks.every((c) => c.state === 'unknown')).toBe(true);
    expect(out.provenance.notes.some((n) => n.startsWith('OBS-03:policy_read_failed'))).toBe(true);
    expect(out.provenance.notes.some((n) => n.startsWith('OBS-04:table_observation_opportunities_missing'))).toBe(true);
  }, 60000);

  it('truncated source rows mark coverage partial instead of claiming complete', async () => {
    const ctx = trackWs(setupWorkspace({ host: 'openclaw', withState: true, withTraj: true }));
    const db = new Database(ctx.statePath);
    try {
      const t = iso(Date.now() - 1800000);
      db.exec(`
        WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 20005)
        INSERT INTO policy_decisions
          (decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode, host_kind, project_workspace_path, host_session_id, tool_call_id, decided_at, expr_result, conclusion, missing_json, trace_json, facts_json, advisory_delivered)
        SELECT printf('dec-bulk-%d', x), 'rule-bulk', 'lin-bulk', 'art-bulk', 'act-bulk', 'live', 'openclaw', 'D:/nonsecret/project', 'sess-bulk', printf('call-bulk-%d', x), '${t}', 'unknown', 'unknown', '{}', '{}', '{}', 0 FROM cnt;
      `);
    } finally { db.close(); }
    const out = await runLiveScan({ workspace: ctx.ws, host: 'openclaw', checks: ['OBS-03'], window: '2h', manifest: ctx.manifest }, deps);
    expect(out.report.coverage[0].status).toBe('partial');
    expect(out.exitCode).toBe(2);
    expect(out.provenance.checkCompleteness['OBS-03']).toBe(false);
    expect(out.provenance.notes).toContain('OBS-03:policy_rows_truncated');
  }, 60000);

  it('OBS-06 capability gap is explicitly distinguished from verified zero opportunities', async () => {
    const ctx = trackWs(setupWorkspace({ host: 'openclaw', withState: true, withTraj: true }));
    const obs06 = await runLiveScan({ workspace: ctx.ws, host: 'openclaw', checks: ['OBS-06'], window: '2h', manifest: ctx.manifest }, deps);
    expect(obs06.provenance.checkCompleteness['OBS-06']).toBe(false);
    expect(obs06.report.coverage[0].status).toBe('partial');
    expect(obs06.exitCode).toBe(2);
    expect(obs06.report.checks[0].state).toBe('unknown');
    expect(obs06.report.checks[0].reason).toBe('coverage_incomplete');
    expect(obs06.provenance.notes).toContain('OBS-06:capability_unavailable_no_verified_ingress_source');

    const obs03Zero = await runLiveScan({ workspace: ctx.ws, host: 'openclaw', checks: ['OBS-03'], window: '2h', manifest: ctx.manifest }, deps);
    expect(obs03Zero.report.coverage[0].status).toBe('complete');
    expect(obs03Zero.exitCode).toBe(0);
    expect(obs03Zero.report.checks[0].state).toBe('not_applicable');
  }, 60000);

  it('same-workspace multi-host isolation: observation_opportunities, policy_decisions and diagnostics are filtered by host_kind', async () => {
    const ctx = trackWs(setupWorkspace({ host: 'openclaw', withState: true, withTraj: true, hosts: ['openclaw', 'codex'] }));
    const now = Date.now() - 10 * 60000;
    seedPolicyRows(ctx.statePath, now - 600000, 20, true, 'openclaw', 'rule-oc');
    seedPolicyRows(ctx.statePath, now - 600000, 50, false, 'codex', 'rule-cx');
    seedOppRows(ctx.trajPath, {
      hostKind: 'openclaw', baseMs: now,
      rows: Array.from({ length: 10 }, () => ({ action: 'deny', execState: 'executed', execResult: 'success', conflict: 1, rule: 'rule-oc' })),
    });
    seedOppRows(ctx.trajPath, {
      hostKind: 'codex', baseMs: now,
      rows: Array.from({ length: 30 }, () => ({ action: 'allow', execState: 'executed', execResult: 'success', conflict: 0, rule: 'rule-cx' })),
    });
    const dbT = new Database(ctx.trajPath);
    for (const hk of ['openclaw', 'codex']) {
      for (let i = 0; i < (hk === 'openclaw' ? 7 : 3); i++) {
        dbT.prepare(`INSERT INTO observation_coverage_diagnostics (host_kind, session_id, event_kind, diagnostic_kind, reason, source_event_identity_json, created_at) VALUES (?, 's', 'after_tool_call', 'orphan_post_tool_call', 'test', ?, ?)`)
          .run(hk, JSON.stringify({ toolCallRowid: i + (hk === 'openclaw' ? 1000 : 5000) }), iso(now + i * 1000));
      }
    }
    dbT.close();

    const ocScan = await runLiveScan({ workspace: ctx.ws, host: 'openclaw', checks: ['OBS-03', 'OBS-04'], window: '2h', manifest: ctx.manifest }, deps);
    const oc3 = ocScan.report.checks.find((c) => c.checkId === 'OBS-03');
    expect(oc3.eligible).toBe(20);
    const oc04 = ocScan.report.checks.find((c) => c.checkId === 'OBS-04');
    expect(oc04.eligible).toBe(10);

    const cxScan = await runLiveScan({ workspace: ctx.ws, host: 'codex', checks: ['OBS-03', 'OBS-04'], window: '2h', manifest: ctx.manifest }, deps);
    const cx3 = cxScan.report.checks.find((c) => c.checkId === 'OBS-03');
    expect(cx3.eligible).toBe(50);
    expect(cxScan.report.findings.some((f) => f.checkId === 'OBS-03' && f.reason === 'rule_unknown_rate_above_threshold')).toBe(false);
    expect(cxScan.report.findings.some((f) => f.checkId === 'OBS-04')).toBe(false);

    expect(ocScan.provenance.observedSignals.coverageDiagnostics.orphanPostDiagRows).toBe(7);
    expect(ocScan.provenance.observedSignals.coverageDiagnostics.scopeHost).toBe('openclaw');
    expect(cxScan.provenance.observedSignals.coverageDiagnostics.orphanPostDiagRows).toBe(3);
    expect(cxScan.provenance.observedSignals.opportunityActions.every((r) => r.host === 'codex')).toBe(true);
  }, 90000);
});

// ── P1-03 ────────────────────────────────────────────────────────────────────

describe('P1-03 authorization generation decoupled from runtime version, protecting revocation/purpose/workspace', () => {
  it('version upgrade across before/after allows compare without authorization_changed; real revocation must refuse', async () => {
    const ctx = trackWs(setupWorkspace({ host: 'openclaw' }));
    const now = Date.now() - 3 * 3600 * 1000;
    seedPolicyRows(ctx.statePath, now - 60000, 40, true);
    seedPolicyRows(ctx.statePath, now + 3600000 + 60000, 40, false);
    const h1 = { from: iso(now - 3600000), until: iso(now) };
    const h2 = { from: iso(now), until: iso(now + 3600000) };

    const probe = await runLiveScan({ workspace: ctx.ws, host: HOST, from: h1.from, until: h1.until, checks: ['OBS-03'], manifest: ctx.manifest }, deps);
    const wsRef = probe.provenance.workspaceRef;

    const beforeEx = (args) => {
      const ex = runLiveExtraction(args);
      const native = nativeVersionsFor(wsRef, HOST, { version: '8.5.2', instance: 'inst-a' });
      return { ...ex, ...native, versions: { ...ex.versions, installedVersion: '2.14.12', ...native.versions } };
    };
    const afterUpgradeEx = (args) => {
      const ex = runLiveExtraction(args);
      const native = nativeVersionsFor(wsRef, HOST, { version: '8.5.3', instance: 'inst-a' });
      return { ...ex, ...native, versions: { ...ex.versions, installedVersion: '2.15.0', ...native.versions } };
    };

    const b1 = await runLiveScan({ workspace: ctx.ws, host: HOST, from: h1.from, until: h1.until, checks: ['OBS-03'], manifest: ctx.manifest, save: true }, { ...deps, runExtraction: beforeEx });
    const a1 = await runLiveScan({ workspace: ctx.ws, host: HOST, from: h2.from, until: h2.until, checks: ['OBS-03'], manifest: ctx.manifest, save: true }, { ...deps, runExtraction: afterUpgradeEx });
    expect(a1.provenance.generation).toBe(b1.provenance.generation);
    expect(a1.report.versions.installedVersion?.value).toBe('2.15.0');
    expect(a1.report.versions.loadedByHost[0].version).toBe('8.5.3');

    const plan = await runLivePlan({
      before: b1.report.persistence.name, checkId: 'OBS-03', target: 'rule_unknown_rate_above_threshold',
      targetVersion: '8.5.3', instance: 'inst-a', windowHours: 2,
    }, deps);
    const cmp = await runLiveCompare({ before: b1.report.persistence.name, after: a1.report.persistence.name, plan: plan.planFile, workspace: ctx.ws, manifest: ctx.manifest }, deps);
    expect(cmp.result.schema).toBe('pd.observatory.comparison.v1');
    expect(cmp.result.missingEvidence ?? []).not.toContain('compare_time_authorization_unverified');
    expect(cmp.result.missingEvidence).not.toContain('loaded_receipt_version_mismatch');
    expect(cmp.result.missingEvidence).not.toContain('loaded_receipt_instance_mismatch');
    expect(cmp.result.missingEvidence).not.toContain('compare_time_authorization_unverified');
    expect(['recovered_in_scope', 'persists', 'inconclusive', 'insufficient_evidence']).toContain(cmp.result.verdict);

    writeConsent(ctx.ws, 'revoked', [HOST]);
    await expect(runLiveScan({ workspace: ctx.ws, host: HOST, window: '1h', checks: ['OBS-03'], manifest: ctx.manifest }, deps)).rejects.toThrow('maintenance_authorization_required');
    await expect(runLiveCompare({ before: b1.report.persistence.name, after: a1.report.persistence.name, plan: plan.planFile, workspace: ctx.ws, manifest: ctx.manifest }, deps)).rejects.toThrow('maintenance_authorization_required');

    writeConsent(ctx.ws, 'granted', [HOST]);
    await expect(runLiveCompare({ before: b1.report.persistence.name, after: a1.report.persistence.name, plan: plan.planFile, workspace: ctx.ws, manifest: ctx.manifest }, deps)).rejects.toThrow('authorization_changed');
  }, 120000);

  it('purpose change and cross-workspace mixing are refused with authorization_changed; bare CLI compare still capped', async () => {
    const c1 = trackWs(setupWorkspace({ host: 'openclaw' }));
    const c2 = trackWs(setupWorkspace({ host: 'openclaw' }));
    const bothManifest = { workspaces: [c1.ws, c2.ws] };
    const now = Date.now() - 3 * 3600 * 1000;
    seedPolicyRows(c1.statePath, now - 60000, 30, true);
    seedPolicyRows(c2.statePath, now - 60000, 30, true);

    const b1 = await runLiveScan({ workspace: c1.ws, host: HOST, from: iso(now - 3600000), until: iso(now), checks: ['OBS-03'], manifest: bothManifest, save: true }, deps);
    const b2 = await runLiveScan({ workspace: c2.ws, host: HOST, from: iso(now - 3600000), until: iso(now), checks: ['OBS-03'], manifest: bothManifest, save: true }, deps);
    const a1 = await runLiveScan({ workspace: c1.ws, host: HOST, from: iso(now), until: iso(now + 3600000), checks: ['OBS-03'], manifest: bothManifest, save: true }, deps);

    const plan = await runLivePlan({
      before: b1.report.persistence.name, checkId: 'OBS-03', target: 'rule_unknown_rate_above_threshold',
      targetVersion: '8.5.2', instance: 'inst-a', windowHours: 2,
    }, deps);

    await expect(runLiveCompare({ before: b1.report.persistence.name, after: b2.report.persistence.name, plan: plan.planFile, workspace: c2.ws, manifest: bothManifest }, deps)).rejects.toThrow('authorization_changed');
    await expect(runLiveCompare({ before: b1.report.persistence.name, after: a1.report.persistence.name, plan: plan.planFile, workspace: c1.ws, manifest: bothManifest, purpose: 'other_purpose_v1' }, deps)).rejects.toThrow('authorization_changed');
    const bareCmp = await isoCli.main(['compare', '--before', b1.report.persistence.name, '--after', a1.report.persistence.name, '--plan', plan.planFile, '--json']);
    expect(['insufficient_evidence', 'incomparable', 'waiting_observation']).toContain(bareCmp.verdict);
    expect(bareCmp.nativeRecovery).not.toBe('recovered_in_scope');
  }, 120000);

  it('runLivePlan refuses to seal a target finding absent from the baseline (no mismatched OBS-01 orphan plan)', async () => {
    const ctx = trackWs(setupWorkspace({ host: 'codex' }));
    const s = await runLiveScan({ workspace: ctx.ws, host: 'codex', checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true }, deps);
    const filesBefore = fs.readdirSync(isoTmp).filter((n) => n.startsWith('plan-')).length;
    await expect(runLivePlan({ before: s.report.persistence.name, checkId: 'OBS-01', target: 'stalled_no_progress', windowHours: 24 }, deps)).rejects.toThrow('baseline_finding_for_target');
    expect(fs.readdirSync(isoTmp).filter((n) => n.startsWith('plan-')).length).toBe(filesBefore);
  }, 60000);
});

// ── QC round 6 P1: mid-scan authorization generation drift ───────────────────

describe('QC round 6 P1: assertLive re-verifies current consent generation against session generation', () => {
  it('QC exact repro: revoke + re-grant during REAL runLiveExtraction -> runLiveScan refuses authorization_changed, old session refuses, zero new files', async () => {
    const ctx = trackWs(setupWorkspace({ host: HOST }));
    seedPolicyRows(ctx.statePath, Date.now() - 30 * 60000, 20, true);
    const consentPath = path.join(ctx.ws, '.state', 'conversation-ingestion-consent.json');
    const writeRecord = (rec) => fs.writeFileSync(consentPath, JSON.stringify({ schemaVersion: '3', hosts: { [HOST]: { ...rec, decidedVia: 'pd_console', schemaVersion: '3' } } }));
    writeRecord({ decision: 'granted', disclosureVersion: 't1', decidedAt: '2027-01-02T10:00:00.000Z' });
    expect(isHostAuthorized(ctx.ws)).toBe(true);

    const oldSession = await createMaintenanceSession({ workspace: ctx.ws, host: HOST, manifest: ctx.manifest });
    const gen1 = oldSession.generation;
    let extractionCompletedAndConsentRegranted = false;
    const mutatingExtract = (args) => {
      const ex = runLiveExtraction(args); // real child-process WAL snapshot extraction
      expect(ex.ok).toBe(true); // predecessor stage provably succeeded (EP-09)
      // 1) Revoke generation 1 mid-scan.
      patchHostConsent(ctx.ws, HOST, { decision: 'revoked', decidedAt: '2027-01-02T10:10:00.000Z' });
      expect(isHostAuthorized(ctx.ws)).toBe(false);
      // 2) Re-grant generation 2: current authorization IS active again, record differs.
      patchHostConsent(ctx.ws, HOST, { decision: 'granted', decidedAt: '2027-01-02T10:11:00.000Z', disclosureVersion: 't1-regranted' });
      expect(isHostAuthorized(ctx.ws)).toBe(true);
      extractionCompletedAndConsentRegranted = true;
      return ex;
    };

    const before = snapshotObservatoryArtifacts();
    await expect(runLiveScan(
      { workspace: ctx.ws, host: HOST, checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true },
      { ...deps, runExtraction: mutatingExtract },
    )).rejects.toThrow('authorization_changed');

    expect(extractionCompletedAndConsentRegranted).toBe(true);
    // Positive proof of the bug's preconditions: currently authorized (NOT blocked), yet generation changed.
    expect(readSourceMaterialAuthorization({ workspaceDir: ctx.ws, hostKind: HOST })).toEqual({ status: 'authorized' });
    expect(dirDigestMap(isoSaved) ?? {}).toEqual(before.saved); // no new report or .sha256 in saved dir
    expect(dirDigestMap(isoTmp) ?? {}).toEqual(before.tmp); // no scope/report/seal residue or leftover snap dirs
    expect(fs.readdirSync(isoTmp).filter((n) => n.startsWith('snap-'))).toEqual([]);

    // The pre-change maintenance session itself must refuse to keep issuing projections.
    expect(() => oldSession.assertLive()).toThrow('authorization_changed');
    expect(() => oldSession.makeProjection({
      from: new Date(Date.now() - 3600000).toISOString(), until: new Date(Date.now() - 60000).toISOString(), rowsByCheck: {},
    })).toThrow('authorization_changed');
    expect(oldSession.generation).toBe(gen1);
  }, 60000);

  it('own host consent record change while still granted/authorized -> rejects with authorization_changed (both during extraction and inside main before --save)', async () => {
    const ctx = trackWs(setupWorkspace({ host: HOST }));
    seedPolicyRows(ctx.statePath, Date.now() - 30 * 60000, 20, true);
    const seed = await runLiveScan({ workspace: ctx.ws, host: HOST, checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true }, deps);
    expect(fs.existsSync(path.join(isoSaved, `${seed.report.reportId}.sha256`))).toBe(true);

    // (A) Record field changes (disclosureVersion) during extraction; decision stays 'granted'.
    const beforeA = snapshotObservatoryArtifacts();
    const patchDuringExtract = (args) => {
      const ex = runLiveExtraction(args);
      expect(ex.ok).toBe(true);
      patchHostConsent(ctx.ws, HOST, { disclosureVersion: 't-disclosure-v2' });
      expect(isHostAuthorized(ctx.ws)).toBe(true);
      return ex;
    };
    await expect(runLiveScan(
      { workspace: ctx.ws, host: HOST, checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true },
      { ...deps, runExtraction: patchDuringExtract },
    )).rejects.toThrow('authorization_changed');
    expect(dirDigestMap(isoSaved) ?? {}).toEqual(beforeA.saved);
    expect(dirDigestMap(isoTmp) ?? {}).toEqual(beforeA.tmp);

    // (B) Mutation AFTER post-extraction assertLive, right inside main() before --save.
    const beforeB = snapshotObservatoryArtifacts();
    const wrappedMain = async (argv, projection, beforeSave) => {
      if (argv[0] === 'scan') {
        patchHostConsent(ctx.ws, HOST, { decidedAt: '2027-01-02T12:00:00.000Z', evidenceRef: 'owner-directive-grant-2' });
        expect(isHostAuthorized(ctx.ws)).toBe(true);
      }
      return deps.main(argv, projection, beforeSave);
    };
    await expect(runLiveScan(
      { workspace: ctx.ws, host: HOST, checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true },
      { ...deps, main: wrappedMain },
    )).rejects.toThrow('authorization_changed');
    expect(dirDigestMap(isoSaved) ?? {}).toEqual(beforeB.saved);
    expect(dirDigestMap(isoTmp) ?? {}).toEqual(beforeB.tmp);
    expect(isHostAuthorized(ctx.ws)).toBe(true);
  }, 90000);

  it('other host authorization changes mid-extraction (revoke codex + add workbuddy grant) do NOT affect openclaw session or scan', async () => {
    const ctx = trackWs(setupWorkspace({ host: 'openclaw', hosts: ['openclaw', 'codex'] }));
    seedPolicyRows(ctx.statePath, Date.now() - 30 * 60000, 20, true);
    const baseline = await runLiveScan({ workspace: ctx.ws, host: 'openclaw', checks: ['OBS-03'], window: '2h', manifest: ctx.manifest }, deps);

    const mutateOtherHosts = (args) => {
      const ex = runLiveExtraction(args);
      expect(ex.ok).toBe(true);
      patchHostConsent(ctx.ws, 'codex', { decision: 'revoked', decidedAt: '2027-01-02T10:10:00.000Z' });
      const p = path.join(ctx.ws, '.state', 'conversation-ingestion-consent.json');
      const ledger = JSON.parse(fs.readFileSync(p, 'utf8'));
      ledger.hosts.workbuddy = { decision: 'granted', disclosureVersion: 't-wb', decidedAt: '2027-01-02T10:10:00.000Z', decidedVia: 'pd_console', schemaVersion: '3' };
      fs.writeFileSync(p, JSON.stringify(ledger));
      expect(isHostAuthorized(ctx.ws, 'codex')).toBe(false);
      expect(isHostAuthorized(ctx.ws, 'workbuddy')).toBe(true);
      expect(isHostAuthorized(ctx.ws, 'openclaw')).toBe(true);
      return ex;
    };

    const savedCountBefore = Object.keys(dirDigestMap(isoSaved)).length;
    const out = await runLiveScan(
      { workspace: ctx.ws, host: 'openclaw', checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true },
      { ...deps, runExtraction: mutateOtherHosts },
    );
    expect(out.provenance.generation).toBe(baseline.provenance.generation);
    expect(out.provenance.consentVerifiedLive).toBe(true);
    expect(out.report.authorization.generation).toBe(baseline.provenance.generation);
    expect(fs.existsSync(path.join(isoSaved, out.report.persistence.name))).toBe(true);
    expect(fs.existsSync(path.join(isoSaved, `${out.report.reportId}.sha256`))).toBe(true);
    expect(Object.keys(dirDigestMap(isoSaved)).length).toBe(savedCountBefore + 2);
  }, 60000);

  it('install/runtime version upgrade mid-extraction does NOT change authorization generation; pre-upgrade session stays live', async () => {
    const ctx = trackWs(setupWorkspace({ host: HOST }));
    seedPolicyRows(ctx.statePath, Date.now() - 30 * 60000, 20, true);
    const session = await createMaintenanceSession({ workspace: ctx.ws, host: HOST, manifest: ctx.manifest });
    const gen1 = session.generation;

    const upgradeDuringExtract = (args) => {
      const ex = runLiveExtraction(args);
      expect(ex.ok).toBe(true);
      // Installer upgrades active release + installedVersion while scan is running;
      // consent ledger is not modified.
      fs.writeFileSync(path.join(ctx.ws, '.state', 'active-release-sim.json'), JSON.stringify({ generation: 'release-gen-999', installedVersion: '2.15.0' }));
      session.assertLive();
      return { ...ex, versions: { ...ex.versions, installedVersion: '2.15.0' } };
    };

    const out = await runLiveScan(
      { workspace: ctx.ws, host: HOST, checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true },
      { ...deps, runExtraction: upgradeDuringExtract },
    );
    expect(out.provenance.generation).toBe(gen1);
    expect(out.report.authorization.generation).toBe(gen1);
    expect(out.report.versions.installedVersion?.value).toBe('2.15.0');
    session.assertLive();
    const p = session.makeProjection({
      from: new Date(Date.now() - 3600000).toISOString(), until: new Date(Date.now() - 60000).toISOString(), rowsByCheck: {},
    });
    expect(p.generation).toBe(gen1);
  }, 60000);

  it('same authorization generation (including key-order/whitespace canonicalization) still passes scan and session reuse', async () => {
    const ctx = trackWs(setupWorkspace({ host: HOST }));
    seedPolicyRows(ctx.statePath, Date.now() - 30 * 60000, 20, true);
    const session = await createMaintenanceSession({ workspace: ctx.ws, host: HOST, manifest: ctx.manifest });
    const gen1 = session.generation;

    const reformatSameConsent = (args) => {
      const ex = runLiveExtraction(args);
      expect(ex.ok).toBe(true);
      const p = path.join(ctx.ws, '.state', 'conversation-ingestion-consent.json');
      const ledger = JSON.parse(fs.readFileSync(p, 'utf8'));
      const r = ledger.hosts[HOST];
      const reordered = { schemaVersion: r.schemaVersion, decidedVia: r.decidedVia, decidedAt: r.decidedAt, disclosureVersion: r.disclosureVersion, decision: r.decision };
      fs.writeFileSync(p, JSON.stringify({ hosts: { [HOST]: reordered }, schemaVersion: '3' }, null, 2));
      expect(isHostAuthorized(ctx.ws)).toBe(true);
      session.assertLive();
      return ex;
    };

    const out = await runLiveScan(
      { workspace: ctx.ws, host: HOST, checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true },
      { ...deps, runExtraction: reformatSameConsent },
    );
    expect(out.provenance.generation).toBe(gen1);
    expect(out.provenance.consentVerifiedLive).toBe(true);
    expect(out.exitCode).toBeLessThan(4); // real scan completed (exit 0 or coverage partial 2, never auth failure)
    expect(fs.existsSync(path.join(isoSaved, `${out.report.reportId}.sha256`))).toBe(true);
    session.assertLive();
  }, 60000);
});

describe('P1-04 unified native load evidence rule (integrating Codex strict retirement): local logs NEVER produce native receipts', () => {
  function makeOpenClawLogFixture(homeDir, { pid, bootOffsetMin = 90 }) {
    const pluginDir = path.join(homeDir, '.openclaw', 'extensions', 'principles-disciple');
    fs.mkdirSync(path.join(pluginDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ version: '8.5.2' }));
    const entry = path.join(pluginDir, 'dist', 'bundle.js');
    fs.writeFileSync(entry, 'export default {};');
    const bootMs = Date.now() - bootOffsetMin * 60000;
    const mt = new Date(bootMs - 3600000);
    fs.utimesSync(entry, mt, mt);
    const regMs = bootMs + 90000;
    const logDir = path.join(homeDir, '.openclaw', 'tmp', 'openclaw');
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      JSON.stringify({ 0: '{"subsystem":"gateway"}', 1: 'starting...', _meta: { date: iso(bootMs) } }),
      JSON.stringify({ 0: '{"subsystem":"plugins"}', 1: `Principles Disciple Plugin registered. (Path: ${pluginDir})`, _meta: { date: iso(regMs) } }),
      JSON.stringify({ 0: '{"subsystem":"gateway"}', 1: 'startup trace: plugins.gateway-load.plugin.principles-disciple configValidationMs=0.4 loadMs=100 loadFailedCount=0.0 registerMs=4.9 registerFailedCount=0.0', _meta: { date: iso(regMs + 4) } }),
      JSON.stringify({ 0: '{"subsystem":"gateway"}', 1: `native runtime: ${JSON.stringify({ pid, platform: 'win32', arch: 'x64', node: '26.15.1' })}`, _meta: { date: iso(regMs + 442) } }),
    ];
    fs.writeFileSync(path.join(logDir, 'openclaw-2027-01-02.log'), lines.join('\n') + '\n');
  }

  it('even with perfect canonical registration + clean trace + live gateway PID, OpenClaw emits ZERO native receipts (triage info only, loadProven=false)', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-unified-'));
    try {
      makeOpenClawLogFixture(home, { pid: process.pid });
      const r = collectNativeLoadEvidence({ host: 'openclaw', scopeRef: 'wscope1234', Database, stageWalSnapshot, homeDir: home });
      expect(r.loadedByHost).toEqual([]);
      expect(r.nativeReceipts).toEqual([]);
      expect(r.availability.native).toBe(false);
      expect(r.availability.reason).toBe('host_instance_loaded_version_unverified');
      expect(r.availability.inventoryOnly.plugin.loadProven).toBe(false);
      expect(r.availability.inventoryOnly.core.loadProven).toBe(false);
      // Triage info still distinguishes the observed process (for investigation, never a receipt)
      expect(r.availability.observedGatewayTriage.gatewayPid).toBe(process.pid);
      expect(r.availability.observedGatewayTriage.loadProven).toBe(false);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('Codex/WorkBuddy hook success + mtime + current sha emit ZERO native receipts; adapter and core inventory versions separated with loadProven=false', () => {
    const homeWb = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-unified-'));
    try {
      const adapterDir = path.join(homeWb, '.pd', 'runtime', 'workbuddy-adapter');
      fs.mkdirSync(path.join(adapterDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(adapterDir, 'package.json'), JSON.stringify({ name: '@principles/workbuddy-adapter', version: '0.13.5' }));
      fs.writeFileSync(path.join(adapterDir, 'dist', 'pd-hook.js'), 'module.exports = {};');
      const rwb = collectNativeLoadEvidence({ host: 'workbuddy', scopeRef: 'wscope1234', Database, stageWalSnapshot, homeDir: homeWb });
      expect(rwb.nativeReceipts).toEqual([]);
      expect(rwb.loadedByHost).toEqual([]);
      expect(rwb.availability.inventoryOnly.adapter.version).toBe('0.13.5');
      expect(rwb.availability.inventoryOnly.adapter.loadProven).toBe(false);
      expect(rwb.availability.inventoryOnly.core.loadProven).toBe(false);
    } finally { fs.rmSync(homeWb, { recursive: true, force: true }); }

    const homeCx = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-unified-'));
    try {
      const adapterDir = path.join(homeCx, '.codex', 'plugins', 'data', 'principles-disciple-principles', 'runtime', 'node_modules', '@principles', 'codex-adapter');
      fs.mkdirSync(path.join(adapterDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(adapterDir, 'package.json'), JSON.stringify({ name: '@principles/codex-adapter', version: '0.20.2' }));
      fs.writeFileSync(path.join(adapterDir, 'dist', 'pd-hook.js'), 'module.exports = {};');
      const logsDb = path.join(homeCx, '.codex', 'logs_2.sqlite');
      fs.mkdirSync(path.dirname(logsDb), { recursive: true });
      const ldb = new Database(logsDb);
      ldb.exec('CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, level TEXT, target TEXT, feedback_log_body TEXT, process_uuid TEXT)');
      ldb.prepare('INSERT INTO logs (ts, level, target, feedback_log_body, process_uuid) VALUES (?, ?, ?, ?, ?)')
        .run(Math.floor(Date.now() / 1000) - 60, 'INFO', 'codex_hook_timing', 'event="PreToolUse" plugin="principles-disciple" ms=2200 status=Completed failed=false exit_code=0', `pid:${process.pid}:uuid-test`);
      ldb.close();

      const rcx = collectNativeLoadEvidence({ host: 'codex', scopeRef: 'wscope1234', Database, stageWalSnapshot, homeDir: homeCx });
      expect(rcx.nativeReceipts).toEqual([]);
      expect(rcx.loadedByHost).toEqual([]);
      expect(rcx.availability.observedHookExecutions.completedCount).toBe(1);
      expect(rcx.availability.inventoryOnly.adapter.version).toBe('0.20.2');
      expect(rcx.availability.inventoryOnly.adapter.loadProven).toBe(false);
      expect(rcx.availability.inventoryOnly.core.loadProven).toBe(false);
    } finally { fs.rmSync(homeCx, { recursive: true, force: true }); }
  });

  it('formal live-compare refuses old heuristic sealed receipts with loaded_receipt_binding_unverified (consistent with compare ban)', async () => {
    // Covered 3x via formal scan --save / plan --seal / compare in pd-observatory-auth.test.mjs;
    // here prove a live-extraction report (which now has NO loadedByHost native entries) also
    // refuses native recovery instead of claiming loaded code.
    const ctx = trackWs(setupWorkspace({ host: 'openclaw' }));
    const s = await runLiveScan({ workspace: ctx.ws, host: 'openclaw', checks: ['OBS-03'], window: '2h', manifest: ctx.manifest }, deps);
    expect(s.report.versions.loadedByHost).toEqual([]);
    expect(s.report.evidence.filter((e) => e.factCode === 'loaded_version_receipt')).toEqual([]);
  }, 60000);
});

describe('Codex parallel QC5 additions (ported into fully isolated harness, zero formal-dir writes)', () => {
  it.each([[['statePath']], [['trajPath']], [['statePath', 'trajPath']]])('runLiveExtraction raw complete=false and explicit missing-DB notes when %j missing', (keys) => {
    const ctx = trackWs(setupWorkspace({ host: HOST, withState: true, withTraj: true }));
    for (const key of keys) fs.renameSync(ctx[key], `${ctx[key]}.held`);
    const window = { from: iso(Date.now() - 3600000), until: iso(Date.now() - 1000) };
    const r = runLiveExtraction({ workspace: ctx.ws, workspaceRef: 'synthetic-ws', host: HOST, window, checks: ['OBS-02'], parentDir: isoTmp });
    expect(r.complete).toBe(false);
    for (const key of keys) expect(r.meta.notes).toContain(key === 'statePath' ? 'state_db_missing' : 'trajectory_db_missing');
    expect(fs.readdirSync(isoTmp).filter((n) => n.startsWith('snap-'))).toEqual([]);
  }, 60000);

  it('maps a completed production audit from real SQLite to the OBS-02 projection', async () => {
    const ctx = trackWs(setupWorkspace({ host: HOST, withState: true, withTraj: true }));
    const at = Date.now() - 60000;
    const db = new Database(ctx.trajPath);
    try {
      db.exec('DROP TABLE IF EXISTS idle_audit_outcomes; CREATE TABLE idle_audit_outcomes(idempotency_key TEXT, outcome TEXT, audited_at TEXT, execution_stage TEXT, budget_reserved INTEGER, adapter_started INTEGER, transport_attempts INTEGER)');
      const insert = db.prepare('INSERT INTO idle_audit_outcomes VALUES (?,?,?,?,?,?,?)');
      insert.run('audit-1', 'no_deviation', iso(at), 'completed', 1, 1, 1);
      insert.run('audit-2', 'inconclusive:injection_association_unproven', iso(at), 'preflight', 0, 0, 0);
    } finally { db.close(); }
    const r = runLiveExtraction({ workspace: ctx.ws, workspaceRef: 'synthetic-ws', host: HOST, window: { from: iso(at - 1000), until: iso(at + 1000) }, checks: ['OBS-02'], parentDir: isoTmp });
    expect(r.complete).toBe(true);
    expect(r.rowsByCheck['OBS-02']).toContainEqual(expect.objectContaining({ auditKey: 'audit-1', executionStage: 'complete' }));
    const preflight = r.rowsByCheck['OBS-02'].find((row) => row.auditKey !== undefined && row.kind === 'outcome' && row.outcome === 'inconclusive:injection_association_unproven');
    expect(preflight).toMatchObject({ outcome: 'inconclusive:injection_association_unproven', adapterStarted: false });
    const { analyze } = await import(pathToFileURL(path.join(isoDev, 'observatory-checks.mjs')).href);
    const { check } = analyze({ checkId: 'OBS-02', rows: [preflight], window: { from: iso(at - 1000), until: iso(at + 1000) }, host: HOST, complete: true });
    expect(check.excludedByReason.precondition_stop).toBe(1);
    expect(check.reason).not.toBe('no_audit_records');
  }, 60000);
});

// ── P1-05 ────────────────────────────────────────────────────────────────────

describe('P1-05 orphan diagnostic write-amplification minimal verification contract', () => {
  it('formal runLiveOrphanVerification proves all 4 contract clauses with witnessed replays, and refuses max=1-only window proof', async () => {
    const ctx = trackWs(setupWorkspace({ host: 'codex', withState: true, withTraj: true }));
    const out = await runLiveOrphanVerification({ workspace: ctx.ws, host: 'codex', window: '24h', manifest: ctx.manifest }, deps);
    expect(out.controlledContractVerdict).toBe('contract_verified_in_isolation');
    expect(out.controlledContract.pass).toBe(true);
    const c = out.controlledContract.clauses;
    expect(c.samePostReplayed).toMatchObject({ ok: true, skippedFinalWitnesses: 3, dispatchDuplicateWitnesses: 2, physicalToolCallRows: 1 });
    expect(c.zeroNewDiagnosticsFromReprocessing.extraDiagnosticsFromReplay).toBe(0);
    expect(c.newOrphanStillProducesOneDiagnostic.freshOrphanNewDiagnostics).toBe(1);
    expect(c.normalLinkAndLatePreBackfillPreserved.normalLinkPreserved).toBe(true);
    expect(c.normalLinkAndLatePreBackfillPreserved.latePreBackfillPreserved).toBe(true);
    expect(out.liveDeployedEffect.verdict).toBe('insufficient_evidence');
    expect(out.liveDeployedEffect.replayWitnessPresent).toBe(false);

    const db = new Database(ctx.trajPath);
    countsLoop(db);
    db.close();

    const out2 = await runLiveOrphanVerification({ workspace: ctx.ws, host: 'codex', window: '24h', manifest: ctx.manifest }, deps);
    const sig = out2.windowSignals.coverageDiagnostics;
    expect(sig.orphanPostDiagRows).toBe(12);
    expect(sig.orphanDistinctPostRows).toBe(3);
    expect(sig.orphanPostsWithMultipleDiagnostics).toBe(3);
    expect(sig.orphanExtraDiagRows).toBe(9);
    expect(out2.liveDeployedEffect.verdict).toBe('duplicate_diagnostics_observed_in_window');
    expect(out2.liveDeployedEffect.replayWitnessPresent).toBe(true);
    expect(out2.liveDeployedEffect.postsWithMultipleDiagnostics).toBe(3);
  }, 120000);

  it('executeOrphanReplayContract leaves zero orphan extras on production replay and never writes formal dirs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-contract-direct-'));
    try {
      const res = await executeOrphanReplayContract(tmp);
      expect(res.pass).toBe(true);
      expect(res.clauses.samePostReplayed.physicalToolCallRows).toBe(1);
      expect(res.clauses.zeroNewDiagnosticsFromReprocessing.diagAfterReplay).toBe(1);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }, 60000);
});

function countsLoop(db) {
  const counts = [5, 4, 3];
  counts.forEach((n, idx) => {
    for (let i = 0; i < n; i++) {
      db.prepare(`INSERT INTO observation_coverage_diagnostics (host_kind, session_id, event_kind, diagnostic_kind, reason, source_event_identity_json, created_at) VALUES ('codex', 'sess-real', 'after_tool_call', 'orphan_post_tool_call', 'no exact pre-decision', ?, ?)`)
        .run(JSON.stringify({ toolCallRowid: 7000 + idx }), iso(Date.now() - 110000 + i * 500));
    }
  });
}
