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
import { runLiveScan, runLiveCompare, runLivePlan, runLiveOrphanVerification, runLiveExtraction, executeOrphanReplayContract } from '../dev/observatory-live.mjs';
import { collectNativeLoadEvidence } from '../dev/observatory-load-evidence.mjs';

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
    const prodCountBefore = fs.readdirSync(prodSaved).length;
    const aged = new Date(Date.now() - 15 * 86400000);
    for (let i = 0; i < 35; i++) {
      const id = `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`;
      const p = path.join(isoSaved, `${id}.json`);
      fs.writeFileSync(p, JSON.stringify({ schema: 'pd.observatory.report.v1', reportId: id, sourceKind: 'real', window: { from: iso(Date.now() - 3600000), until: iso(Date.now()) } }));
      fs.writeFileSync(path.join(isoSaved, `${id}.sha256`), 'x\n');
      fs.utimesSync(p, aged, aged);
    }
    await runLiveScan({ workspace: ctx.ws, host: HOST, checks: ['OBS-03'], window: '2h', manifest: ctx.manifest, save: true }, deps);
    expect(fs.readdirSync(prodSaved).length).toBe(prodCountBefore);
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

// ── P1-04 ────────────────────────────────────────────────────────────────────

describe('P1-04 native loading evidence: process-bound instance for OpenClaw, no over-inference for Codex/WorkBuddy', () => {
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
    const traceMs = regMs + 4;
    const pidMs = regMs + 442;
    const logDir = path.join(homeDir, '.openclaw', 'tmp', 'openclaw');
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      JSON.stringify({ 0: '{"subsystem":"gateway"}', 1: 'starting...', _meta: { date: iso(bootMs) } }),
      JSON.stringify({ 0: '{"subsystem":"plugins"}', 1: `Principles Disciple Plugin registered. (Path: ${pluginDir})`, _meta: { date: iso(regMs) } }),
      JSON.stringify({ 0: '{"subsystem":"gateway"}', 1: 'startup trace: plugins.gateway-load.plugin.principles-disciple configValidationMs=0.4 loadMs=100 loadFailedCount=0.0 registerMs=4.9 registerFailedCount=0.0', _meta: { date: iso(traceMs) } }),
      JSON.stringify({ 0: '{"subsystem":"gateway"}', 1: `native runtime: ${JSON.stringify({ pid, platform: 'win32', arch: 'x64', node: '26.15.1' })}`, _meta: { date: iso(pidMs) } }),
    ];
    fs.writeFileSync(path.join(logDir, 'openclaw-2027-01-02.log'), lines.join('\n') + '\n');
  }

  it('OpenClaw instance binds native gateway PID + boot start, distinguishing process restarts on the same plugin path', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], { stdio: 'ignore', windowsHide: true });
    const homeA = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-a-'));
    const homeB = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-b-'));
    const homeC = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-c-'));
    try {
      await new Promise((r) => setTimeout(r, 300));
      const pidA = process.pid;
      const pidB = child.pid;
      makeOpenClawLogFixture(homeA, { pid: pidA });
      const ra = collectNativeLoadEvidence({ host: 'openclaw', scopeRef: 'wscope1234', homeDir: homeA });
      expect(ra.nativeReceipts).toHaveLength(1);
      expect(ra.loadedByHost[0].instance).toContain(String(pidA));
      expect(ra.nativeReceipts[0].instance).toBe(ra.loadedByHost[0].instance);
      expect(ra.availability.components.core.loadProven).toBe(true);

      makeOpenClawLogFixture(homeB, { pid: pidB });
      const rb = collectNativeLoadEvidence({ host: 'openclaw', scopeRef: 'wscope1234', homeDir: homeB });
      expect(rb.loadedByHost[0].instance).toContain(String(pidB));
      expect(rb.loadedByHost[0].instance).not.toBe(ra.loadedByHost[0].instance);

      makeOpenClawLogFixture(homeC, { pid: pidA, bootOffsetMin: 30 });
      const rc = collectNativeLoadEvidence({ host: 'openclaw', scopeRef: 'wscope1234', homeDir: homeC });
      expect(rc.loadedByHost[0].instance).not.toBe(ra.loadedByHost[0].instance);
    } finally {
      try { child.kill('SIGKILL'); } catch {}
      for (const d of [homeA, homeB, homeC]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
    }
  });

  it('OpenClaw refuses dead PID or non-canonical path or entry modified after load', () => {
    let deadPid = 55000;
    for (; deadPid < 65000; deadPid++) {
      try { process.kill(deadPid, 0); } catch (e) { if (e && e.code === 'ESRCH') break; }
    }
    const homeDead = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-dead-'));
    const homeFake = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-fake-'));
    try {
      makeOpenClawLogFixture(homeDead, { pid: deadPid });
      const rd = collectNativeLoadEvidence({ host: 'openclaw', scopeRef: 'wscope1234', homeDir: homeDead });
      expect(rd.nativeReceipts).toEqual([]);
      expect(rd.loadedByHost).toEqual([]);

      makeOpenClawLogFixture(homeFake, { pid: process.pid });
      const logFile = path.join(homeFake, '.openclaw', 'tmp', 'openclaw', 'openclaw-2027-01-02.log');
      const txt = fs.readFileSync(logFile, 'utf8');
      fs.writeFileSync(logFile, txt.replace(/\(Path: [^)]+\)/, '(Path: D:\\other\\fake-plugin)'));
      const rf = collectNativeLoadEvidence({ host: 'openclaw', scopeRef: 'wscope1234', homeDir: homeFake });
      expect(rf.nativeReceipts).toEqual([]);

      const entry = path.join(homeFake, '.openclaw', 'extensions', 'principles-disciple', 'dist', 'bundle.js');
      const future = new Date(Date.now() + 3600000);
      fs.utimesSync(entry, future, future);
      const txt2 = fs.readFileSync(logFile, 'utf8');
      const canonicalDir = path.join(homeFake, '.openclaw', 'extensions', 'principles-disciple');
      fs.writeFileSync(logFile, txt2.replace(/\(Path: [^)]+\)/, `(Path: ${canonicalDir})`));
      const rm = collectNativeLoadEvidence({ host: 'openclaw', scopeRef: 'wscope1234', homeDir: homeFake });
      expect(rm.nativeReceipts).toEqual([]);
    } finally {
      fs.rmSync(homeDead, { recursive: true, force: true });
      fs.rmSync(homeFake, { recursive: true, force: true });
    }
  });

  it('Codex/WorkBuddy hook success + mtime + current sha never emit native receipts (inventory-only downgrade, core loadProven=false)', () => {
    const homeWb = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-home-'));
    try {
      const adapterDir = path.join(homeWb, '.pd', 'runtime', 'workbuddy-adapter');
      fs.mkdirSync(path.join(adapterDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(adapterDir, 'package.json'), JSON.stringify({ name: '@principles/workbuddy-adapter', version: '0.13.5' }));
      const entry = path.join(adapterDir, 'dist', 'pd-hook.js');
      fs.writeFileSync(entry, 'module.exports = {};');
      const t = Date.now() - 60000;
      const mt = new Date(t - 3600000);
      fs.utimesSync(entry, mt, mt);
      const wrapperDir = path.join(homeWb, '.workbuddy', 'plugins', 'cache', 'principles-disciple-market', 'principles-disciple', '0.2.2', 'scripts');
      fs.mkdirSync(wrapperDir, { recursive: true });
      const wrapperPath = path.join(wrapperDir, 'wrapper.cjs');
      fs.writeFileSync(wrapperPath, '// wrapper\n');
      const dayDir = path.join(homeWb, '.workbuddy', 'logs', '2027-01-02');
      fs.mkdirSync(dayDir, { recursive: true });
      const d = new Date(t);
      const local = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
      const lines = [
        `[${local}] [Info] [pid=${process.pid}] [HookExecutor] spawn pid=42424 shell=C:\\bash.exe timeout=30000ms cmd=node "${wrapperPath}" PreToolUse`,
        `[${local}] [Warning] [pid=${process.pid}] [cbc-kw=HOOK] [HookExecutor] abnormal exit pid=42424 code=0 elapsed=1200ms timedOut=false cmd=node "/c/.../principles-disci`,
      ];
      fs.writeFileSync(path.join(dayDir, 'proj__abc123.log'), lines.join('\n') + '\n');

      const rwb = collectNativeLoadEvidence({ host: 'workbuddy', scopeRef: 'wscope1234', Database, stageWalSnapshot, homeDir: homeWb });
      expect(rwb.nativeReceipts).toEqual([]);
      expect(rwb.loadedByHost).toEqual([]);
      expect(rwb.availability.native).toBe(false);
      expect(rwb.availability.inventoryOnly.adapter.version).toBe('0.13.5');
      expect(rwb.availability.inventoryOnly.adapter.loadProven).toBe(false);
      expect(rwb.availability.inventoryOnly.core.loadProven).toBe(false);
      expect(rwb.availability.inventoryOnly.core.version).not.toBe('0.13.5');
    } finally { fs.rmSync(homeWb, { recursive: true, force: true }); }

    const homeCx = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-home-'));
    try {
      const adapterDir = path.join(homeCx, '.codex', 'plugins', 'data', 'principles-disciple-principles', 'runtime', 'node_modules', '@principles', 'codex-adapter');
      fs.mkdirSync(path.join(adapterDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(adapterDir, 'package.json'), JSON.stringify({ name: '@principles/codex-adapter', version: '0.20.2' }));
      const entry = path.join(adapterDir, 'dist', 'pd-hook.js');
      fs.writeFileSync(entry, 'module.exports = {};');
      const tSec = Math.floor((Date.now() - 60000) / 1000);
      const mt = new Date((tSec - 3600) * 1000);
      fs.utimesSync(entry, mt, mt);
      const logsDb = path.join(homeCx, '.codex', 'logs_2.sqlite');
      fs.mkdirSync(path.dirname(logsDb), { recursive: true });
      const ldb = new Database(logsDb);
      ldb.exec('CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, level TEXT, target TEXT, feedback_log_body TEXT, process_uuid TEXT)');
      ldb.prepare('INSERT INTO logs (ts, level, target, feedback_log_body, process_uuid) VALUES (?, ?, ?, ?, ?)')
        .run(tSec, 'INFO', 'codex_hook_timing', 'event="PreToolUse" plugin="principles-disciple" ms=2200 status=Completed failed=false exit_code=0', `pid:${process.pid}:uuid-test`);
      ldb.close();

      const rcx = collectNativeLoadEvidence({ host: 'codex', scopeRef: 'wscope1234', Database, stageWalSnapshot, homeDir: homeCx });
      expect(rcx.nativeReceipts).toEqual([]);
      expect(rcx.loadedByHost).toEqual([]);
      expect(rcx.availability.native).toBe(false);
      expect(rcx.availability.observedHookExecutions.completedCount).toBe(1);
      expect(rcx.availability.inventoryOnly.adapter.version).toBe('0.20.2');
      expect(rcx.availability.inventoryOnly.adapter.loadProven).toBe(false);
      expect(rcx.availability.inventoryOnly.core.loadProven).toBe(false);
    } finally { fs.rmSync(homeCx, { recursive: true, force: true }); }
  });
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
