#!/usr/bin/env node
// PD Observatory — end-to-end fault-execution rehearsal (QC remediation items 1+5).
//
// Observation input is PRODUCED BY EXECUTING the fault code, never hand-written:
// 1. Locator probes: the real production locator (as built) is executed through
//    Node's module loader against real Codex session scenes; its ACTUAL answers
//    plus the independent on-disk enumeration become OBS-01 warning rows.
// 2. Real ingestion (QC round 2): catchUpCodexIngestion — the real production
//    write path — runs against an ISOLATED PD workspace (own config, consent
//    ledger, state.db, trajectory.db). Observation rows carry the REAL inserted
//    record count, the REAL committed checkpoint byte offsets and the REAL
//    duplicate-ingestion diagnostics from two back-to-back passes. Byte growth
//    is never used to infer ingestion.
//
// Loop: execute faulty code → collect → real scan --save (trusted-caller
// projection) → seal frozen plan → apply patch → RE-EXECUTE + re-ingest →
// re-collect → compare (real saved reports, sealed plan, report seals) → fault
// re-introduced → re-execute → persists. The report must follow actual behavior.
//
// Honesty: nobody attests a real loadedByHost binding here, so compare stays
// below native recovery (authorization unverified + binding missing). This file
// proves the ENGINEERING CHAIN (execution → observation → persistence →
// comparison → behavior-follows-report), not real recovery.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digest } from './observatory-checks.mjs';

const scriptRoot = path.dirname(fileURLToPath(import.meta.url));
const worktreeRoot = path.join(scriptRoot, '..', '..');
const TRANSCRIPT_FIXTURE = path.join(
  worktreeRoot,
  'packages',
  'codex-adapter',
  'tests',
  'fixtures',
  'g1-contract',
  'transcripts',
  'normal-tool-final-turn.jsonl',
);

export function mkWork(prefix = 'observatory-e2e-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function copyCli(work) {
  const devRoot = path.join(work, 'scripts', 'dev');
  const inputRoot = path.join(work, '.tmp', 'observatory');
  const savedRoot = path.join(work, 'artifacts', 'pd-observatory');
  fs.mkdirSync(devRoot, { recursive: true });
  fs.mkdirSync(inputRoot, { recursive: true });
  fs.mkdirSync(savedRoot, { recursive: true });
  for (const file of ['pd-observatory.mjs', 'observatory-checks.mjs']) {
    fs.copyFileSync(path.join(worktreeRoot, 'scripts', 'dev', file), path.join(devRoot, file));
  }
  return { devRoot, inputRoot, savedRoot, cliModuleUrl: pathToFileURL(path.join(devRoot, 'pd-observatory.mjs')).href };
}

// ── scene construction: real on-disk files are the ground truth ─────────────
// `double` scenes hold TWO archives of one rollout (the historical defect
// shape, probed by the executed locator); `single` scenes hold one archive;
// `live` scenes hold one growing live transcript. `ingest` scenes hold TWO
// archives AND a seeded PD checkpoint — they are driven by the real
// catchUpCodexIngestion write path, not by probes.
export function buildScenes(work, tag, { doubles = 0, singles = 0, lives = 0, ingests = 0 } = {}) {
  const scenes = [];
  const mk = (kind) => {
    const id = randomUUID();
    const home = path.join(work, `home-${tag}-${kind}-${scenes.length}`);
    const sessions = path.join(home, 'sessions', '2027', '01');
    fs.mkdirSync(sessions, { recursive: true });
    const base = `rollout-2027-01-0${(scenes.length % 9) + 1}`;
    let livePath;
    if (kind === 'double') {
      // uuid stays the LAST dash-separated segment so both the product locator
      // and the independent enumeration resolve the rollout identity.
      fs.writeFileSync(path.join(sessions, `${base}-a-${id}.jsonl.zst`), '{"n":1}');
      fs.writeFileSync(path.join(sessions, `${base}-b-${id}.jsonl.zst`), '{"n":2}');
    } else if (kind === 'single') {
      fs.writeFileSync(path.join(sessions, `${base}-a-${id}.jsonl.zst`), '{"n":1}');
    } else if (kind === 'ingest') {
      // starts as a LIVE transcript; the seed step checkpoints it through the
      // real hook path, then archiveIngestionScene compresses it to TWO zstd
      // archives — the historical double-archive shape the locator must face.
      livePath = path.join(sessions, `${base}-${id}.jsonl`);
    } else {
      livePath = path.join(sessions, `${base}-c-${id}.jsonl`);
      fs.writeFileSync(livePath, 'x'.repeat(64));
    }
    scenes.push({ key: `${kind}-${scenes.length}`, kind, id, home, livePath });
  };
  for (let i = 0; i < doubles; i++) mk('double');
  for (let i = 0; i < singles; i++) mk('single');
  for (let i = 0; i < lives; i++) mk('live');
  for (let i = 0; i < ingests; i++) mk('ingest');
  return scenes;
}

export function writeRunner(work) {
  const runner = path.join(work, 'probe-runner.mjs');
  fs.writeFileSync(
    runner,
    `import { pathToFileURL } from 'node:url';
import { appendFileSync } from 'node:fs';
const mod = await import(pathToFileURL(process.argv[2]).href);
const specs = JSON.parse(process.argv[3]);
const map = (v) => {
  if (v.ok) return { disposition: 'live', sizeBytes: v.sizeBytes, reason: 'live' };
  if (v.reason === 'catch_up_transcript_archived') return { disposition: 'archived', reason: v.reason };
  if (v.reason === 'catch_up_transcript_ambiguous') return { disposition: 'ambiguous', reason: v.reason };
  if (v.reason === 'catch_up_transcript_missing') return { disposition: 'absent', reason: v.reason };
  return { disposition: v.reason, reason: v.reason };
};
const out = {};
for (const [key, home, id, livePath] of specs) {
  if (livePath) appendFileSync(livePath, 'y'.repeat(32)); // real byte growth (probe scenes only)
  out[key] = map(mod.locateCodexTranscriptByRolloutIdentity(home, id));
}
console.log(JSON.stringify(out));
`,
  );
  return runner;
}

export function executeProbes(runner, candidatePath, scenes) {
  const specs = scenes.filter((s) => s.kind !== 'ingest').map((s) => [s.key, s.home, s.id, s.livePath]);
  const p = spawnSync(process.execPath, [runner, candidatePath, JSON.stringify(specs)], { encoding: 'utf8', timeout: 60000 });
  if (p.status !== 0) throw new Error('probe execution failed: ' + (p.stderr || p.stdout));
  return JSON.parse(p.stdout);
}

// Independent enumeration answers from the REAL files on disk (never the locator).
export async function independentEnumeration(scenes) {
  const { auditFiles } = await import(pathToFileURL(path.join(worktreeRoot, 'scripts', 'dev', 'pd-observatory.mjs')).href);
  return Object.fromEntries(scenes.map((s) => [s.key, auditFiles(s.home, s.id)]));
}

// ── real ingestion (QC round 2): catchUpCodexIngestion on an isolated workspace ──
function writePdConfig(ws) {
  fs.mkdirSync(path.join(ws, '.pd'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, '.pd', 'config.yaml'),
    [
      'version: 1',
      'features:',
      '  host.codex:',
      '    category: core',
      '    enabled: true',
      'runtimeProfiles:',
      '  openclaw.default:',
      '    type: openclaw',
      '    source: default',
      'internalAgents:',
      '  defaultRuntime: openclaw.default',
      '  agents:',
      '    dreamer:',
      '      enabled: true',
      '',
    ].join('\n'),
  );
}

function writeGrantedConsent(ws) {
  fs.mkdirSync(path.join(ws, '.state'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, '.state', 'conversation-ingestion-consent.json'),
    JSON.stringify(
      {
        schemaVersion: '3',
        hosts: {
          codex: {
            schemaVersion: '3',
            decision: 'granted',
            disclosureVersion: 'g2b-2026-11-12',
            decidedAt: '2026-11-17T10:30:00.000Z',
            decidedVia: 'owner_directive',
          },
        },
      },
      null,
      2,
    ),
  );
}

async function initializeWorkspaceBaseline(ws) {
  const { SqliteConnection, applyTrajectorySchemaBase } = await import('@principles/core/runtime');
  fs.mkdirSync(path.join(ws, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.state'), { recursive: true });
  const state = new SqliteConnection({ workspaceDir: ws });
  try {
    state.getDb();
  } finally {
    state.close();
  }
  // forward-observation authorization fixture (same shape the runtime baseline test helper writes)
  const canonical = fs.realpathSync.native(path.resolve(ws)).split(path.sep).join('/').replace(/\/+$/, '').toLowerCase();
  fs.writeFileSync(
    path.join(ws, '.state', 'forward-observation-authorization.json'),
    JSON.stringify(
      {
        schema: 'pd-forward-observation-authorization.v4',
        synthetic: true,
        scope: 'synthetic_fixture',
        nonce: 'e2e-fault-fixture-nonce-012345',
        expiresAt: '2099-01-01T00:00:00.000Z',
        workspaceDigest: createHash('sha256').update(canonical, 'utf8').digest('hex'),
      },
      null,
      2,
    ),
  );
  const Database = (await import('better-sqlite3')).default;
  const trajectory = new Database(path.join(ws, '.state', 'trajectory.db'));
  try {
    applyTrajectorySchemaBase(trajectory);
  } finally {
    trajectory.close();
  }
}

// The child runner: imports the REAL built codex-adapter, optionally redirects
// the locator module to a patched copy through a resolve hook, and runs TWO
// back-to-back catch-up passes (duplicate ingestion) against the isolated DB.
function writeCatchUpRunner(work) {
  const register = path.join(work, 'hook-register.mjs');
  const loader = path.join(work, 'redirect-loader.mjs');
  const runner = path.join(work, 'catchup-runner.mjs');
  fs.writeFileSync(
    loader,
    `import { pathToFileURL } from 'node:url';
const redirect = process.env.PD_E2E_REDIRECT_LOCATOR || '';
export async function resolve(specifier, context, next) {
  if (redirect && specifier.endsWith('codex-transcript-locate.js')) {
    return { url: pathToFileURL(redirect).href, shortCircuit: true };
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  return next(url, context);
}
`,
  );
  fs.writeFileSync(
    register,
    `import { register } from 'node:module';
register('./redirect-loader.mjs', import.meta.url);
`,
  );
  fs.writeFileSync(
    runner,
    `import { pathToFileURL } from 'node:url';
import { readGovernanceCheckpoint } from ${JSON.stringify(pathToFileURL(path.join(worktreeRoot, 'packages', 'host-runtime', 'dist', 'index.js')).href)};
const adapter = await import(${JSON.stringify(pathToFileURL(path.join(worktreeRoot, 'packages', 'codex-adapter', 'dist', 'index.js')).href)});
const [workspaceDir, codexHome, rolloutIdentity] = process.argv.slice(2);
const checkpoint = () => {
  const c = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity });
  return c && 'byteOffset' in c ? { byteOffset: c.byteOffset } : null;
};
const env = { CODEX_HOME: codexHome };
const before = checkpoint();
const runPass = async (n) => {
  const result = await adapter.catchUpCodexIngestion({ workspaceDir, env, maxRollouts: 8, now: new Date(Date.now() + n * 1000) });
  const row = result.status === 'skipped' ? null : (result.rollouts ?? []).find((r) => r.rolloutIdentity === rolloutIdentity) ?? null;
  return {
    status: result.status,
    outcomeStatus: row ? row.outcome.status : null,
    inserted: row && row.outcome.status === 'ok' ? row.outcome.inserted : null,
    warnings: row ? [...(row.outcome.warnings ?? []), ...row.admissionDegradations.map((d) => d.reason)] : [],
    reason: row && row.outcome.status === 'degraded' ? row.outcome.reason : null,
    archivedRollouts: result.archivedRollouts ?? [],
    remainingLag: result.remainingLagRollouts ?? [],
    checkpoint: checkpoint(),
  };
};
const pass1 = await runPass(1);
const pass2 = await runPass(2);
console.log(JSON.stringify({ before, pass1, pass2 }));
`,
  );
  return { register, runner };
}

// Drive the real production ingestion path in a child process. `patched`
// redirects the locator module to the fixed copy; otherwise the REAL built
// production locator (with the historical double-archive defect) is used.
export function runRealIngestion(work, catchUpRunner, scene, workspaceDir, { patched = false, patchedPath } = {}) {
  const env = { ...(patched ? { PD_E2E_REDIRECT_LOCATOR: patchedPath } : {}), PD_E2E_QUIET: '1' };
  const args = ['--experimental-strip-types', '--import', pathToFileURL(catchUpRunner.register).href, catchUpRunner.runner, workspaceDir, scene.home, scene.id];
  const p = spawnSync(process.execPath, args, { cwd: worktreeRoot, encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env } });
  if (p.status !== 0 || !p.stdout.trim()) {
    throw new Error('catch-up runner failed: ' + (p.stderr || p.stdout).slice(0, 600));
  }
  return JSON.parse(p.stdout);
}

// Seed a real checkpoint through the production hook write path (ingestCodexConversation).
export async function seedIngestionScene(scene, workspaceDir) {
  fs.copyFileSync(TRANSCRIPT_FIXTURE, scene.livePath);
  const { ingestCodexConversation } = await import(
    pathToFileURL(path.join(worktreeRoot, 'packages', 'codex-adapter', 'dist', 'index.js')).href
  );
  const seeded = ingestCodexConversation(
    {
      session_id: scene.id,
      turn_id: '01a048ae-b344-7eb2-804b-a2fa34302fb3',
      transcript_path: scene.livePath,
      cwd: workspaceDir,
      hook_event_name: 'Stop',
      model: 'gpt-5.6-sol',
      permission_mode: 'bypassPermissions',
      stop_hook_active: false,
      last_assistant_message: 'E2E-SEED-DONE',
    },
    'turn_complete',
    { workspaceDir, env: { CODEX_HOME: scene.home } },
  );
  if (seeded.status !== 'ok') throw new Error('seed ingestion failed: ' + JSON.stringify(seeded).slice(0, 300));
}

// Codex archived this finished rollout — twice (re-compressed). The live file
// is gone; two .jsonl.zst archives remain. This is the exact shape the
// double-archive defect silently misclassifies.
export function archiveIngestionScene(scene) {
  const dir = path.dirname(scene.livePath);
  // rollout-2027-01-0N-<uuid>.jsonl → two archives whose uuid stays the LAST
  // dash-separated segment, exactly like a real Codex re-compression.
  const stemParts = path.basename(scene.livePath, '.jsonl').split('-');
  const ts = stemParts.slice(1, 4).join('-'); // 2027-01-0N
  const archivedA = `rollout-${ts}-x-${scene.id}.jsonl.zst`;
  const archivedB = `rollout-${ts}-y-${scene.id}.jsonl.zst`;
  fs.renameSync(scene.livePath, path.join(dir, archivedA));
  fs.copyFileSync(path.join(dir, archivedA), path.join(dir, archivedB));
}

// Append a real, decodable transcript record (the pending lag the catch-up
// must ingest). The ROW will never infer ingestion from these bytes.
export function appendRealGrowth(scene) {
  const record = {
    timestamp: '2027-01-01T14:10:00.000Z',
    ordinal: 40,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      thread_id: scene.id,
      turn_id: '01a048af-9999-0000-0000-000000000001',
      item: { type: 'AgentMessage', id: 'msg_e2e_growth_1', content: [{ type: 'Text', text: 'grown later' }] },
    },
  };
  fs.appendFileSync(scene.livePath, JSON.stringify(record) + '\n');
}

// Observation rows derived from REAL ingestion results + REAL committed
// checkpoints. For the double-archive ingest scene, `file` is the catch-up's
// ACTUAL disposition (archived when the defective locator misclassifies,
// ambiguous when the fixed one honestly refuses).
export function rowsFromRealIngestion(scenes, ingestionResults, independent, at) {
  const rows = [];
  for (const s of scenes) {
    if (s.kind === 'ingest') {
      const run = ingestionResults[s.key];
      const warnings = (run.pass1.warnings ?? []).length + (run.pass2.warnings ?? []).length;
      const outcomeStatus = run.pass1.outcomeStatus;
      const file =
        outcomeStatus === 'ok' && (run.pass1.warnings ?? []).some((w) => w.startsWith('transcript_archived'))
          ? 'archived'
          : run.pass1.reason === 'catch_up_transcript_ambiguous'
            ? 'ambiguous'
            : outcomeStatus === 'ok'
              ? 'live'
              : 'absent';
      rows.push({
        session: s.id,
        offset: run.pass2.checkpoint?.byteOffset ?? run.before?.byteOffset ?? 0,
        reason: 'missing',
        file,
        independentFile: independent[s.key],
        at,
      });
    } else if (s.kind === 'live') {
      const run = ingestionResults[s.key];
      rows.push({
        session: s.id,
        offset: run.pass2.checkpoint?.byteOffset ?? run.before?.byteOffset ?? 0,
        previousOffset: run.before?.byteOffset ?? 0,
        inserted: run.pass1.inserted ?? 0,
        reason: 'live_progress',
        file: 'live',
        replayDiagnostics: (run.pass1.warnings ?? []).length + (run.pass2.warnings ?? []).length,
        at,
      });
    } else if (s.kind === 'double') {
      // probe-derived defect rows are appended separately by rowsFromExecution
    }
  }
  return rows;
}

// Observation rows derived from executed locator answers + independent enumeration.
export function rowsFromExecution(scenes, probeResults, independent, at) {
  const rows = [];
  for (const s of scenes) {
    const r = probeResults[s.key];
    if (s.kind === 'double') {
      rows.push({ session: s.id, offset: 9, reason: 'missing', file: r.disposition, independentFile: independent[s.key], at });
    } else if (s.kind === 'single') {
      rows.push({
        session: s.id,
        offset: 1,
        reason: r.reason === 'catch_up_transcript_archived' ? 'archive_handled' : 'missing',
        file: r.disposition,
        ...(r.reason === 'catch_up_transcript_archived' ? { lookup: r.reason } : {}),
        repeatWarnings: 0,
        independentFile: independent[s.key],
        at,
      });
    }
  }
  return rows;
}

// ── trusted-caller CLI helpers (in-process projection authorization) ────────
export async function trustedScan(cliModuleUrl, { inputRoot, window, rows, complete = true }) {
  const mod = await import(cliModuleUrl + '?v=' + randomUUID());
  const scopeName = `e2e-scope-${randomUUID()}.json`;
  fs.writeFileSync(
    path.join(inputRoot, scopeName),
    JSON.stringify({ schema: 'pd.observatory.scope.v1', workspace: 'projection', hosts: ['codex'], sources: ['projection'] }),
  );
  const projection = {
    schema: 'pd.observatory.projection.v1',
    host: 'codex',
    from: window.from,
    until: window.until,
    expiresAt: Date.now() + 120000,
    rowsByCheck: { 'OBS-01': rows },
    unlinkedGateEvents: 0,
    complete,
    independent: true,
    workspaceRef: 'wpref-e2e-fault-01',
    purpose: 'observatory_maintenance_scan',
    generation: 'generation-e2e-fault-1',
  };
  const report = await mod.main(['scan', '--scope', scopeName, '--from', window.from, '--until', window.until, '--save'], projection);
  return { mod, report };
}

export async function sealPlan(cliModuleUrl, inputRoot, plan, planName) {
  const mod = await import(cliModuleUrl + '?v=' + randomUUID());
  fs.writeFileSync(path.join(inputRoot, planName), JSON.stringify(plan, null, 2));
  return mod.main(['plan', '--seal', planName]);
}

export async function compareSealed(cliModuleUrl, { beforeName, afterName, planName }) {
  const mod = await import(cliModuleUrl + '?v=' + randomUUID());
  return mod.main(['compare', '--before', beforeName, '--after', afterName, '--plan', planName]);
}

// Minimal isolated patch for the historical double-archive defect: collect
// every archive and refuse ambiguity instead of silently taking the last one.
export function patchLocator(source) {
  let out = source;
  const a1 = 'let archivedPath: string | undefined;';
  if (!source.includes(a1)) throw new Error('patch anchor 1 missing');
  out = out.replace(a1, 'const archives: string[] = [];');
  const a2 = 'if (isArchive) archivedPath = path.join(dir, entry.name);';
  if (!source.includes(a2)) throw new Error('patch anchor 2 missing');
  out = out.replace(a2, 'if (isArchive) archives.push(path.join(dir, entry.name));');
  const a3 = '  if (archivedPath !== undefined) {';
  if (!out.includes(a3)) throw new Error('patch anchor 3 missing');
  out = out.replace(
    a3,
    [
      '  if (archives.length > 1) {',
      "    return { ok: false, reason: 'catch_up_transcript_ambiguous', nextAction: 'multiple archives match the rollout; refuse to guess.' };",
      '  }',
      '  const archivedPath = archives[0];',
      a3,
    ].join('\n'),
  );
  return out;
}

// ── main rehearsal ───────────────────────────────────────────────────────────
const W1 = { from: '2027-01-01T08:00:00.000Z', until: '2027-01-01T15:30:00.000Z' };
const W2 = { from: '2027-01-01T15:30:00.000Z', until: '2027-01-01T23:00:00.000Z' };
const W3 = { from: '2027-01-01T23:00:00.000Z', until: '2027-01-02T01:00:00.000Z' };

async function main() {
  const checks = [];
  const expect = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: detail ?? '' });
  const work = mkWork();
  try {
    const cli = copyCli(work);
    const srcPath = path.join(worktreeRoot, 'packages', 'host-runtime', 'src', 'codex-transcript-locate.ts');
    const original = fs.readFileSync(srcPath, 'utf8');
    const faultyPath = path.join(work, 'candidate-before.mts'); // production shape (last-archive-wins defect)
    const fixedPath = path.join(work, 'candidate-after.mts'); // collect-all + refuse-ambiguity patch
    fs.writeFileSync(faultyPath, original);
    fs.writeFileSync(fixedPath, patchLocator(original));
    expect('product source untouched', fs.readFileSync(srcPath, 'utf8') === original);

    const runner = writeRunner(work);
    const catchUpRunner = writeCatchUpRunner(work);
    const workspaceDir = path.join(work, 'ingestion-ws');
    await initializeWorkspaceBaseline(workspaceDir);
    writePdConfig(workspaceDir);
    writeGrantedConsent(workspaceDir);

    // One isolated workspace hosts the real ingestion scenes for ALL phases:
    // each phase uses a FRESH rollout identity (new scene), so checkpoint
    // state per rollout is unambiguous and duplicate passes stay per-scene.
    async function runIngestionPhase(scenes, { patched = false } = {}) {
      const results = {};
      for (const s of scenes.filter((x) => x.kind === 'ingest' || x.kind === 'live')) {
        await seedIngestionScene(s, workspaceDir);
        if (s.kind === 'live') appendRealGrowth(s);
        if (s.kind === 'ingest') archiveIngestionScene(s);
        results[s.key] = runRealIngestion(work, catchUpRunner, s, workspaceDir, { patched, patchedPath: fixedPath });
      }
      return results;
    }

    // 1) Execute the FAULTY code; its real answers + REAL ingestion become rows.
    //    Enumeration runs AFTER the ingest scenes are archived — the honest
    //    on-disk answer for a double-archive rollout is `ambiguous`.
    const scenes1 = buildScenes(work, 'w1', { doubles: 2, ingests: 1, lives: 1 });
    const exec1 = executeProbes(runner, faultyPath, scenes1);
    const ingest1 = await runIngestionPhase(scenes1);
    const indep1 = await independentEnumeration(scenes1);
    const ingestDouble1 = scenes1.find((s) => s.kind === 'ingest');
    const run1 = ingest1[ingestDouble1.key];
    // Real ingestion manifestation of the defect: the double-archive rollout is
    // silently reported as host-archived — inserted 0, checkpoint never advances.
    expect(
      'defective real ingestion: double-archive misclassified as archived (inserted 0, checkpoint unchanged)',
      run1.pass1.outcomeStatus === 'ok' &&
        (run1.pass1.warnings ?? []).includes('transcript_archived') &&
        run1.pass1.inserted === 0 &&
        run1.pass1.checkpoint?.byteOffset === run1.before?.byteOffset,
      JSON.stringify(run1),
    );
    // Duplicate ingestion repeats the SAME misclassification diagnostic.
    expect(
      'duplicate ingestion repeats the misclassification diagnostic',
      (run1.pass2.warnings ?? []).includes('transcript_archived') && run1.pass2.inserted === 0,
      JSON.stringify(run1.pass2),
    );
    // Real ingestion of the healthy live rollout: REAL new records + committed checkpoint.
    const live1 = scenes1.find((s) => s.kind === 'live');
    const liveRun1 = ingest1[live1.key];
    const liveSize = fs.statSync(live1.livePath).size;
    expect(
      'real ingestion inserted records and committed the checkpoint to file size',
      liveRun1.pass1.inserted > 0 && liveRun1.pass1.checkpoint?.byteOffset === liveSize,
      JSON.stringify({ inserted: liveRun1.pass1.inserted, checkpoint: liveRun1.pass1.checkpoint, size: liveSize }),
    );
    expect(
      'duplicate ingestion is idempotent on the healthy rollout (0 inserts, no new diagnostics)',
      liveRun1.pass2.inserted === 0 && (liveRun1.pass2.warnings ?? []).length === 0,
      JSON.stringify(liveRun1.pass2),
    );
    const rows1 = [
      ...rowsFromExecution(scenes1, exec1, indep1, W1.from),
      ...rowsFromRealIngestion(scenes1, ingest1, indep1, W1.from),
    ];
    const defectRows1 = rows1.filter((r) => r.reason === 'missing' && r.file === 'archived' && r.independentFile === 'ambiguous');
    expect('faulty execution + faulty ingestion produced defect rows', defectRows1.length === 3, JSON.stringify(defectRows1));
    const { report: before } = await trustedScan(cli.cliModuleUrl, { inputRoot: cli.inputRoot, window: W1, rows: rows1 });
    expect('baseline saved as real', before.sourceKind === 'real' && before.persistence?.saved, before.persistence?.name);
    expect('baseline carries the locator defect', (before.findings ?? []).some((f) => f.reason === 'locator_missed_second_archive' && f.priority === 'P1'));
    expect('baseline coverage attested complete', before.coverage?.[0]?.status === 'complete' && before.coverage?.[0]?.reason === 'trusted_projection_attestation');
    expect('baseline coverage counts come from consumed rows', before.coverage?.[0]?.rows === rows1.length, JSON.stringify(before.coverage?.[0]));

    // 2) Freeze the plan against the real baseline and seal it independently.
    const plan = {
      schema: 'pd.observatory.plan.v1',
      planRef: 'e2e-fault-p1',
      beforeRef: before.reportId,
      beforeDigest: digest(before),
      checkId: 'OBS-01',
      revision: 1,
      scopeRef: before.checks[0].scopeRef,
      targetRef: 'locator_missed_second_archive',
      targetReason: 'locator_missed_second_archive',
      changeAxis: 'loadedVersion',
      opportunity: 'archive_recovery',
      success: 'archive_recognized_and_progress',
      minNew: 1,
      guardrails: ['coverage_not_lower', 'control_preserved', 'no_replay'],
      requiredEvidence: [],
      windowHours: 24,
    };
    const planName = 'e2e-plan.json';
    const sealed = await sealPlan(cli.cliModuleUrl, cli.inputRoot, plan, planName);
    expect('plan sealed', sealed?.sealed === true, sealed?.digest);

    // 3) Apply the patch → RE-EXECUTE + RE-INGEST → re-collect in a new window.
    //    W2 probes use single-archive scenes (archive_handled from actual returns);
    //    the ingestion scenes are FRESH rollouts re-driven through the patched locator.
    const scenes2 = buildScenes(work, 'w2', { singles: 2, ingests: 1, lives: 1 });
    const exec2 = executeProbes(runner, fixedPath, scenes2);
    const ingest2 = await runIngestionPhase(scenes2, { patched: true });
    const indep2 = await independentEnumeration(scenes2);
    const ingestDouble2 = scenes2.find((s) => s.kind === 'ingest');
    const run2 = ingest2[ingestDouble2.key];
    // The patch changes REAL ingestion behavior: the double archive is now
    // honestly refused as ambiguous (degraded) instead of silently archived.
    expect(
      'patched real ingestion refuses double archives as ambiguous (no silent archived)',
      run2.pass1.reason === 'catch_up_transcript_ambiguous' && !(run2.pass1.warnings ?? []).includes('transcript_archived'),
      JSON.stringify(run2),
    );
    expect(
      'diagnostic changed with behavior: misclassification → honest ambiguity on duplicate ingestion',
      run2.pass2.reason === 'catch_up_transcript_ambiguous' && !(run2.pass2.warnings ?? []).includes('transcript_archived'),
      JSON.stringify(run2.pass2),
    );
    const live2 = scenes2.find((s) => s.kind === 'live');
    const liveRun2 = ingest2[live2.key];
    const liveSize2 = fs.statSync(live2.livePath).size;
    expect(
      'patched real ingestion still ingests live growth (inserted > 0, checkpoint committed)',
      liveRun2.pass1.inserted > 0 && liveRun2.pass1.checkpoint?.byteOffset === liveSize2,
      JSON.stringify({ inserted: liveRun2.pass1.inserted, checkpoint: liveRun2.pass1.checkpoint, size: liveSize2 }),
    );
    const rows2 = [
      ...rowsFromExecution(scenes2, exec2, indep2, W2.from),
      ...rowsFromRealIngestion(scenes2, ingest2, indep2, W2.from),
    ];
    const handledRows2 = rows2.filter((r) => r.reason === 'archive_handled');
    const defectRows2 = rows2.filter((r) => r.reason === 'missing' && r.file === 'archived' && r.independentFile === 'ambiguous');
    expect('patched execution resolves single archives (handled rows from actual return values)', handledRows2.length === 2, JSON.stringify(rows2));
    expect('patched execution + ingestion no longer produce the silent-misclassification rows', defectRows2.length === 0);
    const { report: afterFix } = await trustedScan(cli.cliModuleUrl, { inputRoot: cli.inputRoot, window: W2, rows: rows2 });
    expect('after-fix report has no locator defect', !(afterFix.findings ?? []).some((f) => f.reason === 'locator_missed_second_archive'));
    // the honest ambiguity IS surfaced by the report (behavior changed the report)
    expect(
      'after-fix report surfaces the honest ambiguity finding',
      (afterFix.findings ?? []).some((f) => f.reason === 'ambiguous_source' && f.priority === 'P2'),
      JSON.stringify((afterFix.findings ?? []).map((f) => f.reason)),
    );

    // 4) Compare the two real saved reports with the sealed plan. With no
    //    verified compare-time authorization the verdict is capped below
    //    native recovery; behavior followed the report in both phases.
    const cmpFix = await compareSealed(cli.cliModuleUrl, { beforeName: before.persistence.name, afterName: afterFix.persistence.name, planName });
    expect(
      'fix compare: report follows behavior, stays below native recovery',
      cmpFix.verdict !== 'recovered_in_scope' && cmpFix.nativeRecovery === 'unverified',
      JSON.stringify({ verdict: cmpFix.verdict, missing: cmpFix.missingEvidence }),
    );

    // 5) Re-introduce the fault on FRESH scenes → re-execute + re-ingest → persists.
    const scenes3 = buildScenes(work, 'w3', { doubles: 2, ingests: 1, lives: 1 });
    const exec3 = executeProbes(runner, faultyPath, scenes3);
    const ingest3 = await runIngestionPhase(scenes3);
    const indep3 = await independentEnumeration(scenes3);
    const rows3 = [
      ...rowsFromExecution(scenes3, exec3, indep3, W3.from),
      ...rowsFromRealIngestion(scenes3, ingest3, indep3, W3.from),
    ];
    const { report: afterRegressed } = await trustedScan(cli.cliModuleUrl, { inputRoot: cli.inputRoot, window: W3, rows: rows3 });
    expect('regressed report carries the defect again', (afterRegressed.findings ?? []).some((f) => f.reason === 'locator_missed_second_archive'));
    const cmpRegressed = await compareSealed(cli.cliModuleUrl, { beforeName: before.persistence.name, afterName: afterRegressed.persistence.name, planName });
    expect('regression is reported as persists', cmpRegressed.verdict === 'persists' && cmpRegressed.symptom === 'observed_again', cmpRegressed.verdict);

    const ok = checks.every((c) => c.ok);
    console.log(
      JSON.stringify(
        {
          label: 'observatory_e2e_fault_rehearsal',
          observationInputSource: 'actual_execution_and_real_ingestion',
          staticJsonUsed: false,
          byteGrowthInferenceUsed: false,
          realIngestion: {
            path: 'catchUpCodexIngestion (built production adapter)',
            workspace: 'isolated (own config/consent/state.db/trajectory.db)',
            duplicateIngestionChecked: true,
            realInsertedRecordsVerified: true,
            committedCheckpointVerified: true,
          },
          realRecoveryExecuted: false,
          verdicts: {
            fix: { verdict: cmpFix.verdict, nativeRecovery: cmpFix.nativeRecovery, missingEvidence: cmpFix.missingEvidence },
            regressed: { verdict: cmpRegressed.verdict, symptom: cmpRegressed.symptom },
          },
          reports: {
            before: { id: before.reportId, findings: (before.findings ?? []).map((f) => `${f.reason}:${f.priority}`) },
            afterFix: { id: afterFix.reportId, findings: (afterFix.findings ?? []).map((f) => `${f.reason}:${f.priority}`) },
            afterRegressed: { id: afterRegressed.reportId, findings: (afterRegressed.findings ?? []).map((f) => `${f.reason}:${f.priority}`) },
          },
          checks,
          ok,
        },
        null,
        2,
      ),
    );
    process.exitCode = ok ? 0 : 1;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
