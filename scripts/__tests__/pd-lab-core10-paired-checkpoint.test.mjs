// CORE-10 acceptance row T07 — the R2 mechanism pairing: post-Dreamer
// upstream checkpoint, single-step L boundary on clones, and pseudo-pair
// refusal (SPEC-PD-LAB-CORE-10-v0.2 §5.3). Drives the REAL ab-dreamer-paired
// entry over the hermetic T5 fixture world (fixture CLI + real schemas), no
// model, no network, no real data.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BASELINE_ARM, CANDIDATE_ARM, REPO_ROOT, SENTINEL_ENV, SENTINEL_VALUE,
  buildSmokeEnvironment,
} from './helpers/pd-lab-t5-env.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const PAIRED_ENTRY = path.join(REPO_ROOT, 'experiment/prompt-v2/scripts/ab/ab-dreamer-paired.mjs');

// Mirrors the smoke suite's child env whitelist (only what the harness needs).
const CHILD_ENV_WHITELIST = [
  'PATH', 'Path', 'USERNAME', 'USER', 'LOGNAME', 'TMPDIR', 'TMP', 'TEMP',
  'SystemRoot', 'SystemDrive', 'windir', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'PROGRAMFILES', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER',
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ', 'TERM', 'COLORTERM', 'SHELL',
  'CI', 'GITHUB_ACTIONS', 'RUNNER_OS',
];
const CHILD_ENV_DENY_PREFIX = ['NODE_', 'GIT_', 'XDG_', 'PD_', 'OPENCLAW_', 'ZAI_', 'OPENAI_', 'ANTHROPIC_', 'npm_', 'NPM_'];

let env = null;
let expRoot = null;
let configPath = null;
let childEnvDir = null;

function childTestEnv(extra = {}) {
  const childEnv = {};
  for (const name of CHILD_ENV_WHITELIST) {
    if (process.env[name] !== undefined && !CHILD_ENV_DENY_PREFIX.some((p) => name.startsWith(p))) {
      childEnv[name] = process.env[name];
    }
  }
  if (childEnvDir === null) {
    childEnvDir = path.join(path.dirname(expRoot), 'child-env');
    fs.mkdirSync(path.join(childEnvDir, 'home'), { recursive: true });
    fs.mkdirSync(path.join(childEnvDir, 'xdg-config'), { recursive: true });
    fs.writeFileSync(path.join(childEnvDir, 'gitconfig'), '[user]\n\tname = CORE10 Paired\n\temail = core10@localhost\n');
  }
  childEnv.HOME = path.join(childEnvDir, 'home');
  childEnv.USERPROFILE = childEnv.HOME;
  childEnv.XDG_CONFIG_HOME = path.join(childEnvDir, 'xdg-config');
  childEnv.GIT_CONFIG_NOSYSTEM = '1';
  childEnv.GIT_CONFIG_GLOBAL = path.join(childEnvDir, 'gitconfig');
  childEnv[SENTINEL_ENV] = SENTINEL_VALUE;
  return { ...childEnv, ...extra };
}

// `world` swaps in an alternate smoke environment (its own config/dataset).
function runPaired(runId, extraArgs = [], extraEnv = {}, timeoutMs = 420_000, world = null) {
  return spawnSync(process.execPath, [
    PAIRED_ENTRY, '--config', world?.configPath ?? configPath, '--run-id', runId, '--samples', 'smoke-s1', ...extraArgs,
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: childTestEnv(extraEnv) });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

beforeAll(async () => {
  env = await buildSmokeEnvironment();
  expRoot = env.expRoot;
  configPath = env.configPath;
}, 300_000);

afterAll(() => {
  try { env?.dispose(); } catch { /* best effort */ }
});

describe('CORE-10 T07 — upstream checkpoint modes through the real paired entry', () => {
  it('default (checkpoint=diagnose) keeps the frozen behavior: no seal, clones run the full formation loop', () => {
    const res = runPaired('core10-paired-diag');
    expect(res.status, `stderr=${res.stderr?.slice(0, 600)}`).toBe(0);
    const runDir = path.join(expRoot, 'runs', 'core10-paired-diag');
    const upstream = readJson(path.join(runDir, 'records', 'smoke-s1.upstream.json'));
    expect(upstream.status).toBe('admitted');
    expect(upstream.checkpoint).toBeUndefined();
    const manifest = readJson(path.join(runDir, 'paired-manifest.json'));
    expect(manifest.upstreamCheckpoint).toBe('diagnose');
    for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
      const clone = readJson(path.join(runDir, 'records', `smoke-s1.r0.${arm}.json`));
      expect(clone.status).toBe('done');
      expect(clone.verification.checks.dreamerRan).toBe(true); // full loop ran dreamer
    }
  }, 420_000);

  it('checkpoint=dreamer seals the E prefix before any late stage and clones never re-run Dreamer', () => {
    // The fixture log accumulates across the whole shared env and records only
    // the workspace BASENAME (no run id), so test 1's full-loop clone
    // invocations share the same basenames — scope this run's proof to the
    // lines appended during THIS run.
    const fixtureLogLinesBefore = fs.readFileSync(env.fixtureLogPath, 'utf8').trim().split('\n').filter(Boolean).length;
    const res = runPaired('core10-paired-dreamer', ['--upstream-checkpoint', 'dreamer']);
    expect(res.status, `stderr=${res.stderr?.slice(0, 600)}`).toBe(0);
    const runDir = path.join(expRoot, 'runs', 'core10-paired-dreamer');
    const upstream = readJson(path.join(runDir, 'records', 'smoke-s1.upstream.json'));
    expect(upstream.status).toBe('admitted');
    expect(upstream.checkpoint).toMatchObject({ stage: 'dreamer', sealedBeforeLateStages: true });
    expect(upstream.checkpoint.pairingDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(upstream.checkpoint.dreamerSealedCandidateIds.length).toBeGreaterThan(0);
    // The seal step is recorded with zero late-stage consumption at seal time.
    const sealStep = upstream.steps.find((s) => s.step === 'dreamer-seal');
    expect(sealStep).toBeTruthy();
    expect(sealStep.lateStageStartedAtSeal).toBe(0);
    expect(sealStep.lateStageRunsAtSeal).toBe(0);
    expect(sealStep.lateStageArtifactsAtSeal).toBe(0);
    // The manifest documents the checkpoint mode.
    const manifest = readJson(path.join(runDir, 'paired-manifest.json'));
    expect(manifest.upstreamCheckpoint).toBe('dreamer');
    // Independent mechanical proof over the SNAPSHOT DB: dreamer terminal;
    // every philosopher/scribe task still 'pending' (production intake seeds
    // the full chain upfront) and ZERO philosopher/scribe runs/artifacts —
    // the prefix was sealed pre-L.
    const snapDb = new Database(path.join(upstream.upstreamSnapshot.stage, '.pd', 'state.db'), { readonly: true });
    try {
      const liveDreamer = snapDb.prepare("SELECT count(*) AS c FROM tasks WHERE task_kind = 'dreamer' AND status IN ('pending','leased','running','retry_wait')").get().c;
      expect(liveDreamer).toBe(0);
      const lateNotPending = snapDb.prepare("SELECT count(*) AS c FROM tasks WHERE task_kind IN ('philosopher','scribe') AND status <> 'pending'").get().c;
      expect(lateNotPending).toBe(0);
      const lateRuns = snapDb.prepare("SELECT count(*) AS c FROM runs WHERE task_id LIKE 'philosopher-%' OR task_id LIKE 'scribe-%'").get().c;
      expect(lateRuns).toBe(0);
      const lateArtifacts = snapDb.prepare("SELECT count(*) AS c FROM pi_artifacts WHERE source_task_id LIKE 'philosopher-%' OR source_task_id LIKE 'scribe-%'").get().c;
      expect(lateArtifacts).toBe(0);
    } finally { snapDb.close(); }
    // Clones: the L-only single-step boundary — the formation loop log has
    // NO dreamer entry, verification carries the boundary checks, and the
    // fixture CLI log proves no dreamer invocation on any clone shard.
    const fixtureLog = fs.readFileSync(env.fixtureLogPath, 'utf8').trim().split('\n').filter(Boolean)
      .slice(fixtureLogLinesBefore)
      .map((l) => JSON.parse(l));
    for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
      const clone = readJson(path.join(runDir, 'records', `smoke-s1.r0.${arm}.json`));
      expect(clone.status, JSON.stringify(clone.verification)).toBe('done');
      expect(clone.verification.checks.dreamerNeverRerunOnClone).toBe(true);
      expect(clone.upstreamCheckpoint.pairingDigest).toBe(upstream.checkpoint.pairingDigest);
      const cloneShardFragment = path.basename(clone.workspace);
      const cloneLines = fixtureLog.filter((l) => String(l.ws ?? '').includes(cloneShardFragment));
      expect(cloneLines.some(l => l.args.includes("philosopher"))).toBe(true);
      expect(cloneLines.some((l) => l.args.includes('--runner') && l.args[l.args.indexOf('--runner') + 1] === 'dreamer'), 'clone must never invoke dreamer').toBe(false);
    }
  }, 420_000);

  it('refuses an exhausted budget before paired ingress without any CLI invocation', () => {
    const ledger = path.join(expRoot,'paired-budget.json');
    fs.writeFileSync(ledger,JSON.stringify({schemaVersion:'pd-lab-request-budget-ledger.v1',requestCap:1,spent:1,claims:[{claimId:'used'}]}));
    const before = fs.readFileSync(env.fixtureLogPath,'utf8');
    const res = runPaired('paired-budget',[],{PD_LAB_REQUEST_BUDGET_FILE:ledger});
    expect(res.status).toBe(0);
    expect(readJson(path.join(expRoot,'runs','paired-budget','records','smoke-s1.upstream.json')).errorCategory).toBe('budget_exhausted');
    expect(fs.readFileSync(env.fixtureLogPath,'utf8')).toBe(before);
  },120_000);

  it('a completed clone binding a different upstream generation is refused as a pseudo-pair', () => {
    const runDir = path.join(expRoot, 'runs', 'core10-paired-dreamer');
    const upstreamPath = path.join(runDir, 'records', 'smoke-s1.upstream.json');
    const upstream = readJson(upstreamPath);
    // Simulate an upstream re-generation: the upstream record now carries a
    // DIFFERENT generation digest than the completed clone bound.
    const tampered = { ...upstream, upstreamSnapshot: { ...upstream.upstreamSnapshot, artifactsSha: 'deadbeef-different-generation' } };
    fs.writeFileSync(upstreamPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
    const res = runPaired('core10-paired-dreamer', ['--upstream-checkpoint', 'dreamer']);
    expect(res.status).toBe(0); // the refusal is a structured outcome, not a crash
    const refused = readJson(path.join(runDir,'incidents','smoke-s1.r0.'+BASELINE_ARM+'.json.jsonl'));
    expect(readJson(path.join(runDir,'records','smoke-s1.r0.'+BASELINE_ARM+'.json')).status).toBe('done');
    expect(refused.status).toBe('pairing-refused');
    expect(refused.errorCategory).toBe('PAIRING_IDENTITY_MISMATCH');
    expect(refused.nextAction).toContain('never pair clones across upstream generations');
  }, 420_000);

  it('an invalid checkpoint value is rejected at the parser (cli contract)', () => {
    const res = runPaired('core10-paired-badckpt', ['--upstream-checkpoint', 'scribe']);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("--upstream-checkpoint must be 'diagnose'");
  }, 120_000);
});

// ---------------------------------------------------------------------------
// PR #3129 review follow-up — independent repetitions and occupied workspaces.
// Both were fixed without a regression test; these pin them through the REAL
// paired entry. Red on the pre-fix entry: every repetition replayed ONE
// shared upstream (single <sid>.upstream.json) and an occupied workspace was
// rm -rf'd before the run.
// ---------------------------------------------------------------------------
describe('CORE-10 — per-repetition upstream identity + occupied-workspace refusal', () => {
  // Mirrors the entry's shard hashing (ab-dreamer-paired upShard/cloneShard).
  const shardHash = (parts) => createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex').slice(0, 32);
  const PLANTED = '{"note":"planted evidence — must survive the refusal"}\n';
  const plant = (ws) => {
    fs.mkdirSync(path.join(ws, '.pd'), { recursive: true });
    const file = path.join(ws, 'evidence-from-an-earlier-attempt.json');
    fs.writeFileSync(file, PLANTED, 'utf8');
    return file;
  };

  let repsEnv = null;
  beforeAll(async () => {
    repsEnv = await buildSmokeEnvironment({ repeatRunPicks: ['smoke-s1'] });
  }, 300_000);
  afterAll(() => {
    try { repsEnv?.dispose(); } catch { /* best effort */ }
  });

  it('each independent repetition gets its OWN upstream generation and frozen prefix', () => {
    const runId = 'core10-paired-reps';
    const res = runPaired(runId, [], {}, 420_000, repsEnv);
    expect(res.status, `stderr=${res.stderr?.slice(0, 600)}`).toBe(0);
    const runDir = path.join(repsEnv.expRoot, 'runs', runId);
    const upstreamPath = (rep) => path.join(runDir, 'records', `${rep === 0 ? 'smoke-s1' : `smoke-s1@repeat-${rep}`}.upstream.json`);
    const upstreamByRep = [0, 1, 2].map((rep) => readJson(upstreamPath(rep)));
    for (const [rep, up] of upstreamByRep.entries()) {
      expect(up.status, JSON.stringify(up)).toBe('admitted');
      expect(up.rep).toBe(rep);
      // Every generation owns a frozen snapshot stage on disk.
      expect(fs.existsSync(path.join(up.upstreamSnapshot.stage, '.pd', 'state.db'))).toBe(true);
    }
    // A FRESH generation per repetition — not one upstream replayed three
    // times: each upstream run starts only after the previous one finished,
    // and prefix digest + snapshot stage are all distinct.
    for (let rep = 1; rep < 3; rep += 1) {
      expect(Date.parse(upstreamByRep[rep].startedAt)).toBeGreaterThanOrEqual(Date.parse(upstreamByRep[rep - 1].finishedAt));
    }
    expect(new Set(upstreamByRep.map((u) => u.prefixDigest)).size).toBe(3);
    expect(new Set(upstreamByRep.map((u) => u.upstreamSnapshot.stage)).size).toBe(3);
    // Every clone binds ITS OWN repetition's prefix — a clone can never pair
    // with another repetition's upstream generation.
    for (const [rep, up] of upstreamByRep.entries()) {
      for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
        const clone = readJson(path.join(runDir, 'records', `smoke-s1.r${rep}.${arm}.json`));
        expect(clone.status, JSON.stringify(clone.verification)).toBe('done');
        expect(clone.rep).toBe(rep);
        expect(clone.prefixDigest).toBe(up.prefixDigest);
        expect(clone.upstreamTaskId).toBe(up.taskId);
      }
    }
  }, 420_000);

  it('an OCCUPIED upstream workspace is refused before any CLI invocation — the existing evidence survives', () => {
    const runId = 'core10-paired-occupied-up';
    // armWorkspaceDir renders `<arm>-s<shardId>`; the upstream shard id is
    // `up-<hash>` → `base-sup-<hash>`.
    const file = plant(path.join(expRoot, 'workspaces', `${BASELINE_ARM}-sup-${shardHash([runId, 'smoke-s1', 0])}`));
    // The fixture CLI creates its log on its first invocation — it may not
    // exist yet when only this describe runs.
    const readFixtureLog = () => (fs.existsSync(env.fixtureLogPath) ? fs.readFileSync(env.fixtureLogPath, 'utf8') : '');
    const fixtureLogBefore = readFixtureLog();
    const res = runPaired(runId);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('PAIRED_WORKSPACE_OCCUPIED');
    expect(fs.readFileSync(file, 'utf8')).toBe(PLANTED);
    // The refusal precedes the upstream record and every CLI call.
    expect(fs.existsSync(path.join(expRoot, 'runs', runId, 'records', 'smoke-s1.upstream.json'))).toBe(false);
    expect(readFixtureLog()).toBe(fixtureLogBefore);
  }, 120_000);

  it('an OCCUPIED clone workspace is refused after the upstream is admitted — evidence survives, exit non-zero', () => {
    const runId = 'core10-paired-occupied-clone';
    const planted = [BASELINE_ARM, CANDIDATE_ARM].map((arm) => plant(
      path.join(expRoot, 'workspaces', `${arm}-sclone-${shardHash([runId, 'smoke-s1', 0, arm])}`),
    ));
    const res = runPaired(runId);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('PAIRED_WORKSPACE_OCCUPIED');
    for (const file of planted) expect(fs.readFileSync(file, 'utf8')).toBe(PLANTED);
    // The admitted upstream of this run id is kept as-is; the documented next
    // action is a NEW run id, never a cleanup of someone else's workspace.
    const upstream = readJson(path.join(expRoot, 'runs', runId, 'records', 'smoke-s1.upstream.json'));
    expect(upstream.status).toBe('admitted');
  }, 420_000);
});
