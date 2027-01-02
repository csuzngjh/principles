import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { SqliteConnection } from '@principles/core/runtime';
import { applyTrajectorySchemaBase } from '@principles/core/runtime/trajectory-schema';
import { runLiveScan, runLiveCompare, runLivePlan } from '../dev/observatory-live.mjs';
import * as cli from '../dev/pd-observatory.mjs';

const require = createRequire(import.meta.url);
const deps = { main: cli.main, exitForScan: cli.exitForScan, exitForCompare: cli.exitForCompare };

const HOST = 'openclaw';
const iso = (ms) => new Date(ms).toISOString();
const fileSha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function writeConsent(ws, decision) {
  const dir = path.join(ws, '.state');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rec = decision === null ? {} : { decision, disclosureVersion: 't1', decidedAt: new Date().toISOString(), decidedVia: 'pd_console', schemaVersion: '3' };
  fs.writeFileSync(path.join(dir, 'conversation-ingestion-consent.json'), JSON.stringify({ schemaVersion: '3', hosts: decision === null ? {} : { [HOST]: rec } }));
}

function setupWorkspace() {
  const ws = fs.mkdtempSync('D:/Code/.pd-tmp/obs-live-ws-');
  fs.mkdirSync(path.join(ws, '.pd'), { recursive: true });
  const sc = new SqliteConnection({ workspaceDir: ws });
  sc.getDb().close();
  // applyTrajectorySchemaBase creates tables on a database handle; initialize via SqliteConnection on trajectory path is
  // heavier than needed, so create trajectory via better-sqlite3 exec of schema using principles-core's initializer if available.
  const trajPath = path.join(ws, '.state', 'trajectory.db');
  fs.mkdirSync(path.dirname(trajPath), { recursive: true });
  try {
    const { SqliteTrajectoryConnection } = require('@principles/core/runtime');
    if (SqliteTrajectoryConnection) {
      const tc = new SqliteTrajectoryConnection({ workspaceDir: ws });
      tc.getDb().close();
    }
  } catch { /* fall back to schema base below */ }
  const Database = require('better-sqlite3');
  const tdb = new Database(trajPath);
  try {
    if (typeof applyTrajectorySchemaBase === 'function') applyTrajectorySchemaBase(tdb);
    tdb.pragma('journal_mode = WAL');
  } finally { tdb.close(); }
  writeConsent(ws, 'granted');
  const manifest = { workspaces: [ws] };
  return { ws, manifest, trajPath, statePath: path.join(ws, '.pd', 'state.db') };
}

function seedPolicyRows(statePath, baseMs, count = 40, unknown = false) {
  const Database = require('better-sqlite3');
  const db = new Database(statePath);
  try {
    const ins = db.prepare(`INSERT INTO policy_decisions
      (decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode, host_kind, project_workspace_path, host_session_id, tool_call_id, decided_at, expr_result, conclusion, missing_json, trace_json, facts_json, advisory_delivered)
      VALUES (?, ?, ?, ?, ?, 'live', ?, ?, ?, ?, ?, ?, ?, '{}', ?, '{}', 0)`);
    for (let i = 0; i < count; i++) {
      const t = iso(baseMs + i * 60000);
      const trace = JSON.stringify(unknown ? { unknownFacts: [{ id: 'action.commandClasses', reason: 'command_dynamic_unresolved' }] } : { unknownFacts: [] });
      ins.run(`dec-${i}-${baseMs}`, 'rule-live-test', 'lin-1', 'art-v1', 'act-1', HOST, 'D:/nonsecret/project', `sess-${i % 4}`, `call-${i}-${Math.round(baseMs)}`, t, unknown ? 'unknown' : 'false', unknown ? 'unknown' : 'observe', trace);
    }
  } finally { db.close(); }
}

describe('PD Observatory M5 live maintenance wiring (isolated workspaces)', () => {
  let ctx = null;
  beforeEach(() => { ctx = setupWorkspace(); });
  afterEach(() => {
    // test-owned temp workspace only
    try { fs.rmSync(ctx.ws, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
  });

  it('refuses workspaces not registered in the installer binding manifest', async () => {
    await expect(runLiveScan({ workspace: ctx.ws, host: HOST }, { ...deps, manifest: { workspaces: [] } })).rejects.toThrow('maintenance_authorization_required');
  });

  it('scans an authorized bound workspace through WAL snapshot extraction without modifying source DBs, saves sealed real reports, and compares them', async () => {
    const base = Date.now() - 6 * 3600 * 1000;
    seedPolicyRows(ctx.statePath, base, 40, true);
    const stateShaBefore = fileSha(ctx.statePath);
    const win24 = { window: '24h' };
    const beforeOut = await runLiveScan({ workspace: ctx.ws, host: HOST, ...win24, manifest: ctx.manifest, activeGen: 1, save: true }, deps);
    expect(beforeOut.report.sourceKind).toBe('real');
    expect(beforeOut.report.coverage[0].status).toBe('complete');
    // production source DB bytes untouched by snapshot reads
    expect(fileSha(ctx.statePath)).toBe(stateShaBefore);
    // seal sidecar written
    expect(fs.existsSync(path.join('artifacts/pd-observatory', `${beforeOut.report.reportId}.sha256`))).toBe(true);

    // second, later non-overlapping window after time shift simulated by explicit window offsets? windowOf forbids future windows,
    // so shift the seeded data to an earlier window and use two adjacent 1h windows that both precede now.
    const now = Date.now() - 2 * 3600 * 1000;
    const h1 = { from: iso(now - 3600 * 1000), until: iso(now) };
    const h2 = { from: iso(now), until: iso(now + 3600 * 1000) };
    seedPolicyRows(ctx.statePath, now + 60000, 50, false);
    const b1 = await runLiveScan({ workspace: ctx.ws, host: HOST, from: h1.from, until: h1.until, manifest: ctx.manifest, activeGen: 1, save: true }, deps);
    const a1 = await runLiveScan({ workspace: ctx.ws, host: HOST, from: h2.from, until: h2.until, manifest: ctx.manifest, activeGen: 1, save: true }, deps);
    const { planFile } = await runLivePlan({
      before: b1.report.persistence.name, checkId: 'OBS-03', target: 'rule_unknown_rate_above_threshold',
      targetVersion: '8.5.2', instance: 'oc-inst-test', windowHours: 2, name: `plan-live-${Date.now()}.json`,
    }, deps);

    // Same live authorization epoch: compare passes authorization verification (verdict computed, not an exception)
    const cmpOk = await runLiveCompare({ before: b1.report.persistence.name, after: a1.report.persistence.name, plan: planFile, manifest: ctx.manifest, activeGen: 1 }, deps);
    expect(cmpOk.result.schema).toBe('pd.observatory.comparison.v1');

    // Consent revocation: live scan and live compare are refused IMMEDIATELY
    writeConsent(ctx.ws, 'revoked');
    await expect(runLiveScan({ workspace: ctx.ws, host: HOST, window: '24h', manifest: ctx.manifest, activeGen: 1 }, deps)).rejects.toThrow('maintenance_authorization_required');
    await expect(runLiveCompare({ before: b1.report.persistence.name, after: a1.report.persistence.name, plan: planFile, manifest: ctx.manifest, activeGen: 1 }, deps)).rejects.toThrow('maintenance_authorization_required');

    // Restore consent but mutate ledger bytes => new generation epoch; old reports must NOT silently compare
    writeConsent(ctx.ws, 'granted');
    await expect(runLiveCompare({ before: b1.report.persistence.name, after: a1.report.persistence.name, plan: planFile, manifest: ctx.manifest, activeGen: 1 }, deps)).rejects.toThrow('authorization_changed');
  }, 120000);

  it('live-compare refuses tampered report content (digest sidecar) with report_digest_mismatch', async () => {
    const b = await runLiveScan({ workspace: ctx.ws, host: HOST, window: '2h', manifest: ctx.manifest, activeGen: 1, save: true }, deps);
    const a = await runLiveScan({ workspace: ctx.ws, host: HOST, window: '1h', manifest: ctx.manifest, activeGen: 1, save: true }, deps);
    const { planFile } = await runLivePlan({ before: b.report.persistence.name, checkId: 'OBS-05', windowHours: 24, name: `plan-tamper-${Date.now()}.json` }, deps);
    const savedDir = path.join(process.cwd(), 'artifacts', 'pd-observatory');
    // find actual artifacts dir via b.report.persistence or repo root
    const rootSaved = path.resolve('artifacts', 'pd-observatory');
    const dir = fs.existsSync(rootSaved) ? rootSaved : savedDir;
    const afterPath = path.join(dir, a.report.persistence.name);
    const orig = fs.readFileSync(afterPath, 'utf8');
    try {
      const edited = JSON.parse(orig);
      edited.thresholdsVersion = 'edited-thresholds';
      fs.writeFileSync(afterPath, JSON.stringify(edited));
      await expect(runLiveCompare({ before: b.report.persistence.name, after: a.report.persistence.name, plan: planFile, manifest: ctx.manifest, activeGen: 1 }, deps)).rejects.toThrow('report_digest_mismatch');
      // missing sidecar
      fs.writeFileSync(afterPath, orig);
      const sealPath = path.join(dir, `${a.report.reportId}.sha256`);
      const sealBody = fs.readFileSync(sealPath, 'utf8');
      fs.unlinkSync(sealPath);
      await expect(runLiveCompare({ before: b.report.persistence.name, after: a.report.persistence.name, plan: planFile, manifest: ctx.manifest, activeGen: 1 }, deps)).rejects.toThrow('report_seal_missing');
      fs.writeFileSync(sealPath, sealBody);
    } finally {
      fs.writeFileSync(afterPath, orig);
    }
  }, 120000);
});

import { collectNativeLoadEvidence } from '../dev/observatory-load-evidence.mjs';

describe('native loading evidence collector contract (isolated host logs)', () => {
  let fakeHome = null;
  beforeEach(() => { fakeHome = fs.mkdtempSync('D:/Code/.pd-tmp/obs-fakehome-'); });
  afterEach(() => { try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch {} });

  function setupWorkBuddyLogs({ loadedAtMs, exitCode = '0', timedOut = 'false', mtimeOffsetMs = -60000 }) {
    const adapterDir = path.join(fakeHome, '.pd', 'runtime', 'workbuddy-adapter');
    fs.mkdirSync(path.join(adapterDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(adapterDir, 'package.json'), JSON.stringify({ name: '@principles/workbuddy-adapter', version: '0.13.5' }));
    const entry = path.join(adapterDir, 'dist', 'pd-hook.js');
    fs.writeFileSync(entry, 'module.exports = {};');
    const mt = new Date(loadedAtMs + mtimeOffsetMs);
    fs.utimesSync(entry, mt, mt);

    const wrapperDir = path.join(fakeHome, '.workbuddy', 'plugins', 'cache', 'principles-disciple-market', 'principles-disciple', '0.2.2', 'scripts');
    fs.mkdirSync(wrapperDir, { recursive: true });
    const wrapperPath = path.join(wrapperDir, 'wrapper.cjs');
    fs.writeFileSync(wrapperPath, '// stub wrapper path for log format test\n');

    const dayDir = path.join(fakeHome, '.workbuddy', 'logs', '2027-01-02');
    fs.mkdirSync(dayDir, { recursive: true });
    const d = new Date(loadedAtMs);
    const local = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
    // Spawn line carries the full wrapper path; exit line has cmd= truncated by the host (just like the real host).
    const lines = [
      `[${local}] [Info] [pid=${process.pid}] [HookExecutor] spawn pid=42424 shell=C://bash.exe timeout=30000ms cmd=node "${wrapperPath}" PreToolUse`,
      `[${local}] [Warning] [pid=${process.pid}] [cbc-kw=HOOK] [HookExecutor] abnormal exit pid=42424 code=${exitCode} elapsed=1200ms timedOut=${timedOut} cmd=node "/c/Users/.../principles-disci`,
    ];
    fs.writeFileSync(path.join(dayDir, 'proj__abc123.log'), lines.join('\n') + '\n');
  }

  it('WorkBuddy: pairs truncated host exit lines with wrapper spawns and returns a bound native receipt', () => {
    const t = Date.now() - 10000;
    setupWorkBuddyLogs({ loadedAtMs: t });
    const res = collectNativeLoadEvidence({ host: 'workbuddy', scopeRef: 'wscope1234', Database: null, stageWalSnapshot: null, homeDir: fakeHome });
    expect(res.availability.native).toBe(true);
    expect(res.loadedByHost).toHaveLength(1);
    const entry = res.loadedByHost[0];
    expect(entry).toMatchObject({ host: 'workbuddy', version: '0.13.5', trust: 'native', scopeRef: 'wscope1234' });
    expect(res.nativeReceipts[0]).toMatchObject({ ref: entry.evidenceRef, factCode: 'loaded_version_receipt', instance: entry.instance, host: 'workbuddy', version: '0.13.5', scopeRef: 'wscope1234' });
  });

  it('WorkBuddy negative controls: refuses when entry bytes were replaced after load, on non-zero exit, or on timed-out exit', () => {
    const t = Date.now() - 10000;
    setupWorkBuddyLogs({ loadedAtMs: t, mtimeOffsetMs: 120000 }); // modified AFTER load
    expect(collectNativeLoadEvidence({ host: 'workbuddy', scopeRef: 'wscope1234', homeDir: fakeHome }).nativeReceipts).toEqual([]);

    setupWorkBuddyLogs({ loadedAtMs: t, exitCode: '1', mtimeOffsetMs: -60000 }); // non-zero exit
    expect(collectNativeLoadEvidence({ host: 'workbuddy', scopeRef: 'wscope1234', homeDir: fakeHome }).nativeReceipts).toEqual([]);

    setupWorkBuddyLogs({ loadedAtMs: t, timedOut: 'true', mtimeOffsetMs: -60000 }); // timed out
    expect(collectNativeLoadEvidence({ host: 'workbuddy', scopeRef: 'wscope1234', homeDir: fakeHome }).nativeReceipts).toEqual([]);
  });

  it('OpenClaw: binds only canonical plugin dir with a matching load-failed=0 registration trace; rejects foreign paths', () => {
    const t = Date.now() - 20000;
    const pluginDir = path.join(fakeHome, '.openclaw', 'extensions', 'principles-disciple');
    fs.mkdirSync(path.join(pluginDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ version: '8.5.2' }));
    fs.writeFileSync(path.join(pluginDir, 'dist', 'bundle.js'), 'export default {};');
    const entry = path.join(pluginDir, 'dist', 'bundle.js');
    const mt = new Date(t - 3600000);
    fs.utimesSync(entry, mt, mt);

    const logDir = path.join(fakeHome, '.openclaw', 'tmp', 'openclaw');
    fs.mkdirSync(logDir, { recursive: true });
    const iso = new Date(t).toISOString();
    const reg = JSON.stringify({ 1: `Principles Disciple Plugin registered. (Path: ${pluginDir})`, _meta: { date: iso } });
    const trace = JSON.stringify({ 1: 'startup trace: plugins.gateway-load.plugin.principles-disciple configValidationMs=0.4 loadFailedCount=0.0 registerFailedCount=0.0', _meta: { date: iso } });
    fs.writeFileSync(path.join(logDir, 'openclaw-2027-01-02.log'), reg + '\n' + trace + '\n');

    const ok = collectNativeLoadEvidence({ host: 'openclaw', scopeRef: 'wscope1234', homeDir: fakeHome });
    expect(ok.loadedByHost[0]).toMatchObject({ version: '8.5.2', trust: 'native' });
    expect(ok.nativeReceipts[0].factCode).toBe('loaded_version_receipt');

    // non-canonical path in a spoofed log line must be refused
    const fakeDir = path.join(fakeHome, 'fake-plugin');
    fs.mkdirSync(fakeDir, { recursive: true });
    const spoof = JSON.stringify({ 1: `Principles Disciple Plugin registered. (Path: ${fakeDir})`, _meta: { date: new Date(t + 10000).toISOString() } });
    fs.writeFileSync(path.join(logDir, 'openclaw-2027-01-03.log'), spoof + '\n' + trace + '\n');
    const bad = collectNativeLoadEvidence({ host: 'openclaw', scopeRef: 'wscope1234', homeDir: fakeHome });
    expect(bad.loadedByHost[0]?.loadedAt).toBe(ok.loadedByHost[0].loadedAt); // spoofed newer event ignored
  });
});
