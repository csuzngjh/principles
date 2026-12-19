// CORE-10 acceptance row T07 — the R2 mechanism pairing: post-Dreamer
// upstream checkpoint, single-step L boundary on clones, and pseudo-pair
// refusal (SPEC-PD-LAB-CORE-10-v0.2 §5.3). Drives the REAL ab-dreamer-paired
// entry over the hermetic T5 fixture world (fixture CLI + real schemas), no
// model, no network, no real data.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BASELINE_ARM, CANDIDATE_ARM, REPO_ROOT, SENTINEL_ENV, SENTINEL_VALUE,
  buildSmokeEnvironment,
} from './helpers/pd-lab-t5-env.mjs';
import { verifyTimePointWorkspace, forbiddenTimePointTexts } from '../dev/pd-lab/time-point-workspace.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const PAIRED_ENTRY = path.join(REPO_ROOT, 'experiment/prompt-v2/scripts/ab/ab-dreamer-paired.mjs');
const AB_RUN_ENTRY = path.join(REPO_ROOT, 'experiment/prompt-v2/scripts/ab/ab-run.mjs');
// Mirrors the entry's shard hashing (ab-dreamer-paired upShard/cloneShard).
const shardHash = (parts) => createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex').slice(0, 32);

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

// ---------------------------------------------------------------------------
// PR #3129 second independent review — the four P1 findings, each driven
// through the REAL paired entry over the hermetic world. Every refusal below
// was ACCEPTED by the reviewed head a5d04eb5d: memory (or a non-paired table)
// added to the sealed prefix still produced a "strict pair", a paired resume
// reused results written under another registration / budget / build / seed,
// and the upstream workspace still held sessions dated after the cutoff.
// ---------------------------------------------------------------------------
const readLog = (world) => (fs.existsSync(world.fixtureLogPath) ? fs.readFileSync(world.fixtureLogPath, 'utf8') : '');
const lastIncident = (runDir, arm) => fs.readFileSync(path.join(runDir, 'incidents', `smoke-s1.r0.${arm}.json.jsonl`), 'utf8')
  .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).at(-1);
const treeDigest = (dir) => Object.fromEntries(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  .map((f) => [f, createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]));
const sha256File = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

describe('CORE-10 review 2 — T07: the seal covers EVERY upstream input, verified at restore and before execution', () => {
  const RUN = 'core10-seal-complete';
  let world = null;
  beforeAll(async () => { world = await buildSmokeEnvironment(); }, 300_000);
  afterAll(() => { try { world?.dispose(); } catch { /* best effort */ } });
  const runDir = () => path.join(world.expRoot, 'runs', RUN);
  const recordPath = (name) => path.join(runDir(), 'records', name);

  it('the seal lists every non-harness file and both clones bind the same sealed content digest', () => {
    const res = runPaired(RUN, [], {}, 420_000, world);
    expect(res.status, `stderr=${res.stderr?.slice(0, 600)}`).toBe(0);
    const upstream = readJson(recordPath('smoke-s1.upstream.json'));
    expect(upstream.snapshot.files).toEqual(expect.arrayContaining(['.pd/state.db', '.state/trajectory.db']));
    expect(upstream.snapshot.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(upstream.snapshot.entries)).toEqual([...upstream.snapshot.files]);
    for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
      const clone = readJson(recordPath(`smoke-s1.r0.${arm}.json`));
      expect(clone.status, JSON.stringify(clone.verification)).toBe('done');
      expect(clone.sealedContentDigest).toBe(upstream.snapshot.contentDigest);
      expect(clone.prefixDigest).toBe(upstream.prefixDigest);
      expect(clone.unit).toEqual({ kind: 'paired-clone', runId: RUN, sampleId: 'smoke-s1', rep: 0, arm, checkpoint: 'diagnose' });
    }
  }, 420_000);

  it('NEGATIVE memory-only: memory injected into the sealed prefix after one arm ran refuses the other arm BEFORE execution', () => {
    const upstream = readJson(recordPath('smoke-s1.upstream.json'));
    const baseRecord = recordPath(`smoke-s1.r0.${BASELINE_ARM}.json`);
    const candRecord = recordPath(`smoke-s1.r0.${CANDIDATE_ARM}.json`);
    const baseBefore = fs.readFileSync(baseRecord, 'utf8');
    // The candidate has to run again against the modified prefix: its own
    // record and clone workspace are gone (an interrupted arm).
    const candWs = path.join(world.expRoot, 'workspaces', path.basename(readJson(candRecord).workspace));
    fs.rmSync(candWs, { recursive: true, force: true });
    fs.rmSync(candRecord);
    fs.mkdirSync(path.join(upstream.upstreamSnapshot.stage, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(upstream.upstreamSnapshot.stage, 'memory', 'MEMORY.md'),
      '# injected after the baseline arm ran\na later correction the baseline never saw\n', 'utf8');
    const fixtureBefore = readLog(world);
    const res = runPaired(RUN, [], {}, 420_000, world);
    expect(res.status).toBe(0); // a structured refusal, not a crash
    expect(lastIncident(runDir(), CANDIDATE_ARM)).toMatchObject({
      status: 'pairing-refused', errorCategory: 'PAIRING_IDENTITY_MISMATCH', reason: 'UNSEALED_CONTENT_PRESENT', arm: CANDIDATE_ARM,
    });
    expect(lastIncident(runDir(), CANDIDATE_ARM).detail).toEqual(['memory/MEMORY.md']);
    // Refused BEFORE execution: no CLI call, no clone workspace, no candidate record.
    expect(readLog(world)).toBe(fixtureBefore);
    expect(fs.existsSync(candWs)).toBe(false);
    expect(fs.existsSync(candRecord)).toBe(false);
    // The baseline arm's completed result is untouched — never re-paired against other content.
    expect(fs.readFileSync(baseRecord, 'utf8')).toBe(baseBefore);
    // The injected memory stays where it is: it is the evidence of the refusal.
    expect(fs.existsSync(path.join(upstream.upstreamSnapshot.stage, 'memory', 'MEMORY.md'))).toBe(true);
  }, 420_000);

  it('NEGATIVE a table the old pairing digest never covered changed in the sealed prefix → SEALED_CONTENT_CHANGED', () => {
    const upstream = readJson(recordPath('smoke-s1.upstream.json'));
    const stage = upstream.upstreamSnapshot.stage;
    // Back to the sealed content, then change a row of trajectory.db — a file
    // the old digest (four state.db tables) did not look at.
    fs.rmSync(path.join(stage, 'memory'), { recursive: true, force: true });
    const db = new Database(path.join(stage, '.state', 'trajectory.db'));
    try {
      db.prepare('INSERT INTO sessions (session_id, started_at, updated_at) VALUES (?, ?, ?)')
        .run('sess-smoke-tampered', '2025-12-16T00:00:00.000Z', '2025-12-16T00:00:00.000Z');
    } finally { db.close(); }
    const fixtureBefore = readLog(world);
    const res = runPaired(RUN, [], {}, 420_000, world);
    expect(res.status).toBe(0);
    expect(lastIncident(runDir(), CANDIDATE_ARM)).toMatchObject({ reason: 'SEALED_CONTENT_CHANGED', arm: CANDIDATE_ARM });
    expect(lastIncident(runDir(), CANDIDATE_ARM).detail).toEqual(['.state/trajectory.db']);
    expect(readLog(world)).toBe(fixtureBefore);
  }, 420_000);
});

describe('CORE-10 review 2 — T06: ONE identity authority guards resume and reuse', () => {
  const RUN = 'core10-identity';
  let world = null;
  let baseConfig = null;
  let ledgerA = null;
  const writeLedger = (name, createdAt) => {
    const file = path.join(world.envRoot, name);
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 'pd-lab-request-budget-ledger.v1', requestCap: 40, spent: 0, claims: [], createdAt }));
    return file;
  };
  // A LEGITIMATE change: the digests the loader verifies are re-bound, so
  // preflight passes and only the identity differs. Variants derive from the
  // base config (the dataset on disk is the base run's seed-A dataset).
  const configVariant = (name, mutate, base = null) => {
    const cfg = readJson(base ?? baseConfig);
    mutate(cfg);
    const file = path.join(world.envRoot, `config-${name}.json`);
    fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    return file;
  };
  const withSeed = (cfg, seed) => {
    const dataset = readJson(world.datasetPath);
    dataset.core10 = { seed, comparisonId: 'cmp-1' };
    dataset.samples = dataset.samples.map((s) => ({ ...s, sourceGroupId: `sg-${s.experimentPainId}` }));
    fs.writeFileSync(world.datasetPath, `${JSON.stringify(dataset, null, 2)}\n`, 'utf8');
    cfg.dataset.sha256 = sha256File(world.datasetPath);
  };
  const rerun = (config, extraEnv = {}) => spawnSync(process.execPath, [
    PAIRED_ENTRY, '--config', config, '--run-id', RUN, '--samples', 'smoke-s1',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 420_000, maxBuffer: 64 * 1024 * 1024,
    env: childTestEnv({ PD_LAB_REQUEST_BUDGET_FILE: ledgerA, ...extraEnv }) });
  const persisted = () => ({ records: treeDigest(path.join(world.expRoot, 'runs', RUN, 'records')),
    manifest: sha256File(path.join(world.expRoot, 'runs', RUN, 'paired-manifest.json')), log: readLog(world) });
  const incidentFile = () => path.join(world.expRoot, 'runs', RUN, 'incidents', 'identity-mismatch.jsonl');
  const incidents = () => (fs.existsSync(incidentFile())
    ? fs.readFileSync(incidentFile(), 'utf8').trim().split('\n').filter(Boolean) : []);

  beforeAll(async () => {
    world = await buildSmokeEnvironment();
    // The base run carries a non-trivial budget identity and a frozen arm-order seed.
    baseConfig = configVariant('seed-a', (cfg) => withSeed(cfg, 'core10-seed-A'), world.configPath);
    ledgerA = writeLedger('ledger-a.json', '2026-12-19T00:00:00.000Z');
    const res = rerun(baseConfig);
    expect(res.status, `stderr=${res.stderr?.slice(0, 800)}`).toBe(0);
    for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
      expect(readJson(path.join(world.expRoot, 'runs', RUN, 'records', `smoke-s1.r0.${arm}.json`)).status).toBe('done');
    }
  }, 420_000);
  afterAll(() => { try { world?.dispose(); } catch { /* best effort */ } });

  // Every refusal: non-zero exit, the named drift, an incident record, and
  // NOT ONE other byte changed — no manifest rewrite, no record overwrite, no CLI call.
  const expectRefused = (run, drift) => {
    const before = persisted();
    const incidentsBefore = incidents().length;
    const res = run();
    expect(res.status).not.toBe(0);
    expect(res.stderr, 'the refusal must come from the identity guard, not from an earlier gate').toContain('RUN_IDENTITY_MISMATCH');
    expect(res.stderr).toContain(`(changed: ${drift}`);
    expect(res.stderr).toContain('[nextAction: use a new --run-id');
    expect(incidents().length).toBe(incidentsBefore + 1);
    expect(JSON.parse(incidents().at(-1))).toMatchObject({ entry: 'ab-dreamer-paired', runId: RUN, errorCategory: 'RUN_IDENTITY_MISMATCH' });
    expect(incidents().at(-1)).toContain(`(changed: ${drift}`);
    const after = persisted();
    expect(after.records).toEqual(before.records);
    expect(after.manifest).toBe(before.manifest);
    expect(after.log).toBe(before.log);
  };

  it('resuming under the SAME identity reuses every result with zero CLI calls', () => {
    const before = persisted();
    const res = rerun(baseConfig);
    expect(res.status, `stderr=${res.stderr?.slice(0, 800)}`).toBe(0);
    expect(persisted().records).toEqual(before.records);
    expect(persisted().log).toBe(before.log);
    expect(incidents()).toEqual([]);
  }, 420_000);

  it('NEGATIVE preregistration changed (digest legitimately re-bound) → the whole invocation is refused', () => {
    const prereg2 = path.join(world.envRoot, 'PREREGISTRATION-2.md');
    fs.writeFileSync(prereg2, `${fs.readFileSync(world.preregPath, 'utf8')}\nAmended after the first run.\n`, 'utf8');
    const config = configVariant('prereg', (cfg) => {
      cfg.preregistration = { file: prereg2, sha256: sha256File(prereg2) };
    });
    expectRefused(() => rerun(config), 'configSha256, preregistrationSha256)');
  }, 420_000);

  it('NEGATIVE a new budget ledger (same cap, new file) → refused; dropping the ledger is the same drift', () => {
    const ledgerB = writeLedger('ledger-b.json', '2026-12-19T06:00:00.000Z');
    expectRefused(() => rerun(baseConfig, { PD_LAB_REQUEST_BUDGET_FILE: ledgerB }), 'budget.ledgerCreatedAt, budget.ledgerPath)');
    const runWithoutLedger = () => spawnSync(process.execPath, [PAIRED_ENTRY, '--config', baseConfig, '--run-id', RUN, '--samples', 'smoke-s1'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 420_000, env: childTestEnv() });
    expectRefused(runWithoutLedger, 'budget.ledgerCreatedAt, budget.ledgerPath, budget.requestCap)');
  }, 420_000);

  it('NEGATIVE frozen arm-order seed changed (dataset re-bound) → refused', () => {
    const config = configVariant('seed-b', (cfg) => withSeed(cfg, 'core10-seed-B'));
    expectRefused(() => rerun(config), 'configSha256, datasetSha256)');
  }, 420_000);

  it('NEGATIVE arm build changed (new commit, config expects the new head) → refused', () => {
    const worktree = readJson(world.configPath).arms[CANDIDATE_ARM].worktree;
    const originalHead = world.armHeads[CANDIDATE_ARM];
    try {
      execFileSync('git', ['-C', worktree, '-c', 'user.email=t5@test.invalid', '-c', 'user.name=t5', 'commit', '--allow-empty', '-qm', 'rebuild'], { encoding: 'utf8' });
      const head = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      expect(head).not.toBe(originalHead);
      // The dataset is back to the base run's bytes, so the arm build is the only drift.
      const config = configVariant('arm-head', (cfg) => {
        withSeed(cfg, 'core10-seed-A');
        cfg.arms[CANDIDATE_ARM].expectedHead = head;
      });
      expectRefused(() => rerun(config), `arms.${CANDIDATE_ARM}.expectedHead, arms.${CANDIDATE_ARM}.head, configSha256)`);
    } finally {
      // The synthetic arm worktree is this test's own fixture; put it back.
      execFileSync('git', ['-C', worktree, 'reset', '-q', '--hard', originalHead], { encoding: 'utf8' });
    }
  }, 420_000);
});

describe('CORE-10 review 2 — T04: the workspace is a per-event, per-time-point view', () => {
  const CUTOFF = '2026-01-01T00:00:00Z';
  const FUTURE = 'T17-FUTURE-CORRECTION';
  let world = null;
  beforeAll(async () => { world = await buildSmokeEnvironment(); }, 300_000);
  afterAll(() => { try { world?.dispose(); } catch { /* best effort */ } });
  const runAb = (config, runId, samples, env = world) => spawnSync(process.execPath, [
    AB_RUN_ENTRY, '--config', config, '--run-id', runId, '--samples', samples, '--shard-id', '0', '--reps', '1',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 420_000, maxBuffer: 64 * 1024 * 1024, env: childTestEnv() });
  const record = (runId, name, env = world) => readJson(path.join(env.expRoot, 'runs', runId, 'records', name));
  const control = (value) => fs.writeFileSync(path.join(world.expRoot, 'workspaces', 't5-fixture-control.json'), JSON.stringify(value));
  const sessionsOf = (dbFile) => {
    const db = new Database(dbFile, { readonly: true });
    try { return db.prepare('SELECT session_id FROM sessions ORDER BY session_id').all().map((r) => r.session_id); } finally { db.close(); }
  };
  // From the workspace's real read boundary: every cell of both databases and
  // every file, scanned for the entries that become visible only after the cutoff.
  const forbidden = () => forbiddenTimePointTexts(readJson(world.datasetPath).samples[0].timePoint);
  const leaks = (ws) => verifyTimePointWorkspace({ workspace: ws, cutoff: CUTOFF, forbiddenTexts: forbidden(), phase: 'after-run' }).problems;

  it('the snapshot holds other and later conversations; each paired upstream workspace holds only its own event\'s', () => {
    expect(sessionsOf(path.join(world.snapDir, 'trajectory.db'))).toEqual(['sess-smoke-0002', 'sess-smoke-future']);
    const res = runPaired('core10-time-point', ['--samples', 'smoke-s1,smoke-s2'], {}, 420_000, world);
    expect(res.status, `stderr=${res.stderr?.slice(0, 600)}`).toBe(0);
    const unbound = record('core10-time-point', 'smoke-s1.upstream.json');
    const bound = record('core10-time-point', 'smoke-s2.upstream.json');
    expect([unbound.status, bound.status]).toEqual(['admitted', 'admitted']);
    // Verified from the read boundary BEFORE the first CLI call of each phase.
    for (const [up, session] of [[unbound, null], [bound, 'sess-smoke-0002']]) {
      expect(up.workspaceIsolation).toMatchObject({ ok: true, problems: [], phase: 'materialized', eventSession: session, forbiddenTexts: 1 });
      expect(up.workspaceIsolation.scanned.databases.sort()).toEqual(['.pd/state.db', '.state/trajectory.db']);
      expect(up.workspaceIsolationAfterRun).toMatchObject({ ok: true, phase: 'after-run' });
    }
    // The reviewer's probe: the unbound sample can no longer see the bound
    // sample's session, and neither sees the session dated after the cutoff.
    const upstreamWs = (runId, sid) => path.join(world.expRoot, 'workspaces', `${BASELINE_ARM}-sup-${shardHash([runId, sid, 0])}`);
    expect(sessionsOf(path.join(upstreamWs('core10-time-point', 'smoke-s1'), '.state', 'trajectory.db'))).toEqual([]);
    expect(sessionsOf(path.join(upstreamWs('core10-time-point', 'smoke-s2'), '.state', 'trajectory.db'))).toEqual(['sess-smoke-0002']);
    // Every clone finished on an isolated workspace.
    for (const sid of ['smoke-s1', 'smoke-s2']) {
      for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
        const clone = record('core10-time-point', `${sid}.r0.${arm}.json`);
        expect(clone.status, JSON.stringify(clone.verification)).toBe('done');
        expect(clone.workspaceIsolation).toMatchObject({ ok: true, phase: 'after-run' });
      }
    }
    // After the whole run no workspace of this world holds a future entry text.
    for (const name of fs.readdirSync(path.join(world.expRoot, 'workspaces'))) {
      const ws = path.join(world.expRoot, 'workspaces', name);
      if (fs.existsSync(path.join(ws, '.pd', 'state.db'))) expect(leaks(ws), name).toEqual([]);
    }
  }, 420_000);

  it('the normal run (ab-run) materializes the same per-event view for every arm workspace', () => {
    const res = runAb(world.configPath, 'core10-time-point-ab', 'smoke-s1,smoke-s2');
    expect(res.status, `stderr=${res.stderr?.slice(0, 600)}`).toBe(0);
    for (const [sid, session] of [['smoke-s1', null], ['smoke-s2', 'sess-smoke-0002']]) {
      for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
        const rec = record('core10-time-point-ab', `${sid}.${arm}.json`);
        expect(rec.status, JSON.stringify(rec.verification?.errors)).toBe('done');
        expect(rec.workspaceIsolation).toMatchObject({ ok: true, problems: [], eventSession: session });
        expect(rec.workspaceIsolationAfterRun).toMatchObject({ ok: true });
        expect(rec.verification.checks.timePointIsolationHeld).toBe(true);
        const ws = path.join(world.expRoot, 'workspaces', rec.workspaceName);
        expect(sessionsOf(path.join(ws, '.state', 'trajectory.db')), `${sid}/${arm}`).toEqual(session ? [session] : []);
        expect(leaks(ws), `${sid}/${arm}`).toEqual([]);
      }
    }
  }, 420_000);

  it('NEGATIVE a snapshot table that cannot be placed in time → refused before any CLI call, retrospective analysis only', async () => {
    const untimed = await buildSmokeEnvironment({ untimedStateTable: true });
    try {
      const fixtureBefore = readLog(untimed);
      const paired = runPaired('core10-untimed', [], {}, 420_000, untimed);
      expect(paired.status).toBe(0); // a structured refusal, not a crash
      const upstream = record('core10-untimed', 'smoke-s1.upstream.json', untimed);
      expect(upstream).toMatchObject({ status: 'upstream-failed', errorCategory: 'time_point_isolation_impossible' });
      expect(upstream.error).toContain('t5_untimed_facts');
      expect(upstream.nextAction).toContain('retrospective analysis');
      const normal = runAb(untimed.configPath, 'core10-untimed-ab', 'smoke-s1', untimed);
      expect(normal.status).toBe(0);
      expect(record('core10-untimed-ab', 'smoke-s1.base.json', untimed)).toMatchObject({ status: 'failed', errorCategory: 'time_point_isolation_impossible' });
      // Not one CLI call in either entry, and no half-built workspace database.
      expect(readLog(untimed)).toBe(fixtureBefore);
      const ws = path.join(untimed.expRoot, 'workspaces', `${BASELINE_ARM}-sup-${shardHash(['core10-untimed', 'smoke-s1', 0])}`);
      expect(fs.existsSync(path.join(ws, '.pd', 'state.db'))).toBe(false);
    } finally {
      try { untimed.dispose(); } catch { /* best effort */ }
    }
  }, 420_000);

  it('NEGATIVE a row born before the cutoff but rewritten after it → refused before any CLI call (real schema table)', async () => {
    const stale = await buildSmokeEnvironment({ staleStateRow: true });
    try {
      const fixtureBefore = readLog(stale);
      const paired = runPaired('core10-stale-row', [], {}, 420_000, stale);
      expect(paired.status).toBe(0); // a structured refusal, not a crash
      const upstream = record('core10-stale-row', 'smoke-s1.upstream.json', stale);
      expect(upstream).toMatchObject({ status: 'upstream-failed', errorCategory: 'time_point_isolation_impossible' });
      expect(upstream.error).toContain('pi_artifacts');
      const normal = runAb(stale.configPath, 'core10-stale-row-ab', 'smoke-s1', stale);
      expect(normal.status).toBe(0);
      expect(record('core10-stale-row-ab', 'smoke-s1.base.json', stale)).toMatchObject({ status: 'failed', errorCategory: 'time_point_isolation_impossible' });
      // Not one CLI call in either entry, and no half-built workspace database.
      expect(readLog(stale)).toBe(fixtureBefore);
      const ws = path.join(stale.expRoot, 'workspaces', `${BASELINE_ARM}-sup-${shardHash(['core10-stale-row', 'smoke-s1', 0])}`);
      expect(fs.existsSync(path.join(ws, '.pd', 'state.db'))).toBe(false);
    } finally {
      try { stale.dispose(); } catch { /* best effort */ }
    }
  }, 420_000);

  it('NEGATIVE a run that pulls later information into the workspace is a terminal failure — normal run, paired upstream and paired clone', () => {
    const text = `${FUTURE} pulled in by the runtime`;
    try {
      // Normal run: only the leaking arm fails.
      control({ leakFutureTextArms: [{ marker: 'smoke-s1', arm: CANDIDATE_ARM, text }] });
      expect(runAb(world.configPath, 'core10-leak-ab', 'smoke-s1').status).toBe(0);
      expect(record('core10-leak-ab', `smoke-s1.${BASELINE_ARM}.json`).status).toBe('done');
      const leaking = record('core10-leak-ab', `smoke-s1.${CANDIDATE_ARM}.json`);
      expect(leaking).toMatchObject({ status: 'failed', errorCategory: 'time_point_isolation_violated' });
      expect(leaking.verification.ok).toBe(false);
      expect(leaking.verification.checks.timePointIsolationHeld).toBe(false);
      expect(leaking.workspaceIsolationAfterRun.problems).toContain('FORBIDDEN_TEXT: memory/runtime-injected.md');
      // Paired upstream: a contaminated prefix is never sealed.
      control({ leakFutureTextArms: [{ marker: 'smoke-s1', arm: BASELINE_ARM, text }] });
      expect(runPaired('core10-leak-up', [], {}, 420_000, world).status).toBe(0);
      const upstream = record('core10-leak-up', 'smoke-s1.upstream.json');
      expect(upstream).toMatchObject({ status: 'upstream-failed', errorCategory: 'time_point_isolation_violated' });
      expect(upstream.upstreamSnapshot).toBeUndefined();
      expect(fs.existsSync(path.join(world.expRoot, 'upstream-snapshots', 'core10-leak-up'))).toBe(false);
      // Paired clone: the leaking arm fails, the other arm is done.
      control({ leakFutureTextArms: [{ marker: 'smoke-s1', arm: CANDIDATE_ARM, text }] });
      expect(runPaired('core10-leak-clone', [], {}, 420_000, world).status).toBe(0);
      expect(record('core10-leak-clone', `smoke-s1.r0.${BASELINE_ARM}.json`).status).toBe('done');
      const clone = record('core10-leak-clone', `smoke-s1.r0.${CANDIDATE_ARM}.json`);
      expect(clone).toMatchObject({ status: 'failed', errorCategory: 'time_point_isolation_violated' });
      expect(clone.workspaceIsolation.phase).toBe('after-run');
      expect(clone.workspaceIsolation.problems).toContain('FORBIDDEN_TEXT: memory/runtime-injected.md');
    } finally {
      fs.rmSync(path.join(world.expRoot, 'workspaces', 't5-fixture-control.json'), { force: true });
    }
  }, 420_000);
});
