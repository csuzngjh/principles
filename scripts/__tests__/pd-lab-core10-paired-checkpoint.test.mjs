// CORE-10 acceptance row T07 — the R2 mechanism pairing: post-Dreamer
// upstream checkpoint, single-step L boundary on clones, and pseudo-pair
// refusal (SPEC-PD-LAB-CORE-10-v0.2 §5.3). Drives the REAL ab-dreamer-paired
// entry over the hermetic T5 fixture world (fixture CLI + real schemas), no
// model, no network, no real data.
import { spawnSync } from 'node:child_process';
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

function runPaired(runId, extraArgs = [], extraEnv = {}, timeoutMs = 420_000) {
  return spawnSync(process.execPath, [
    PAIRED_ENTRY, '--config', configPath, '--run-id', runId, '--samples', 'smoke-s1', ...extraArgs,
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
