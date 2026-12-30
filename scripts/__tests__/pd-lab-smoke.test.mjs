// PD-Lab v0.3 T5 (PRI-1256) — hermetic mechanical smoke over the REAL entries.
//
// Proves the A/B harness command/record/recovery/offline-analysis WIRING by
// driving the real CLI entries as child processes against a fully isolated
// synthetic environment (constructed by helpers/pd-lab-t5-env.mjs):
//
//   lab:preflight (ab-preflight.mjs)
//     → lab:run (ab-grid.mjs spawns ab-run.mjs per shard, --parallel 2)
//       → every sample × every arm through the FIXTURE pd-cli
//         (real pain-record / diagnose-run / internalization-run-once
//         parameter+JSON contract, SQLite created by the REAL schema modules
//         of each arm's own built dist, stage payloads that pass the REAL
//         TypeBox output schemas ab-run validates, and the production
//         commit contract — artifacts+commits+one candidate per
//         recommendation, transactionally)
//     → lab:metrics → lab:blindpack → synthetic Judge Protocol judgments
//     → lab:summary → lab:card (build-decision-input)
//
// plus the mandated negative controls (CF-16 second preflight, CF-04
// expectedHead, CF-11 blob manifest/blob, CF-14 preregistration digest,
// CF-15 experimentId binding) and the resume/idempotency checks (RF-05,
// HT-04): completed units are never re-executed, the failed unit resumes
// with its attempt history retained, and a current config cannot forge the
// identity of an existing run.
//
// Terminal coverage (PRI-1256 r3 contract remediation): the suite drives
// every legitimate terminal the CURRENT production chain can produce —
// done, done-deferred, done-admission-refused, failed→done — through the
// REAL orchestration. `done-no-candidate` is RETIRED as a producible
// terminal (classifyTerminal fail-closes to `incomplete` when a verified
// chain persists zero candidates — the commit contract always writes >=1),
// and the suite proves that gate end-to-end via candidate-anomaly
// injections. `done-no-candidate` can still appear ONLY in legacy-shaped
// records written by EARLIER harness versions — the compat test below
// plants a SYNTHETIC one (labeled as such; no real historical records of
// this experiment format exist) and verifies resume honors it untouched.
//
// Atomic-commit coverage (r3 §3): the fixture's Stage C publish mirrors
// commitDiagnosticianAndFinalize — artifact + commit + candidates +
// pi_artifact + terminal task/run updates in ONE transaction; a test-only
// failCommitOnce control injects a fault at each stage inside it and the
// suite asserts full rollback + clean idempotent retry.
//
// Subprocess env isolation (r3 §4): every spawned child runs under a
// minimal env WHITELIST + the test sentinel — real provider keys, tokens,
// model config and production workspace pointers can never propagate; a
// canary test proves the boundary.
//
// Hermeticity: no real model, no network, no real credentials (modelEnv is
// a test sentinel whose presence only is checked), no production data — the
// experimentRoot lives under the OS temp dir, the synthetic arm worktrees
// live under the checkout's gitignored `.tmp/` (so the fixture CLI resolves
// better-sqlite3/typebox from the checkout's own node_modules), and every
// write stays inside the synthetic tree. `lab:eval` is deliberately NOT
// executed (no judge model).
//
// BOUNDARY (HANDOFF T5): this suite proves harness mechanics only. It does
// NOT prove that the real PD runtime improves host behavior — that remains
// NOT PROVEN and belongs to the authorized pilots (T6/T7a).
//
// NOTE — file format: `.test.mjs` (the sibling T3b suites established this
// for suites that drive child processes; vitest's include collects it).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import os from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BASELINE_ARM, CANDIDATE_ARM, EXPERIMENT_ID, REPO_ROOT, RUN_ID, SENTINEL_ENV, SENTINEL_VALUE,
  buildSmokeEnvironment, sha256Buf,
} from './helpers/pd-lab-t5-env.mjs';

import { replaySyntheticTrace, runCli as frozenCli } from '../dev/pd-lab/core10-frozen-index.mjs';

async function verifyTrace(rows, label) {
  const { CORE_PRINCIPLES } = await import('../../packages/principles-core/dist/runtime/core-principles/core-principle-registry.js');
  const {samples,card} = readJson(path.join(expRoot,'inputs','dataset.json'));
  const trace = {samples,card,registry:CORE_PRINCIPLES,rows:rows.map(({record,prior}) => ({record,prior,
    requests:fs.readFileSync(path.join(expRoot,'workspaces',record.workspaceName,'fixture-requests.jsonl'),'utf8')
      .trim().split('\n').map(s => JSON.parse(s))}))};
  const root = path.join(expRoot,'runs',RUN_ID,label);
  fs.mkdirSync(root);
  writeJson(path.join(root,'trace.json'),trace);
  const cardResult = replaySyntheticTrace(trace);
  writeJson(path.join(root,'conclusions.json'),cardResult);
  const indexFile = path.join(root,'frozen-index.json');
  expect(await frozenCli(['build','--evidence-dir',root],{write:s => fs.writeFileSync(indexFile,s)})).toBe(0);
  const check = () => frozenCli(['verify','--evidence-dir',root,'--index',indexFile],{write:() => {}});
  expect(await check()).toBe(0);
  expect(fs.readFileSync(indexFile,'utf8')).not.toMatch(/smoke-s|T17-FUTURE|synthetic-t5/);
  expect(cardResult.stopConclusion.outcome).toBe('INCONCLUSIVE');
  const corrupted = structuredClone(trace);
  corrupted.rows[0].requests[0].input += 'tampered';
  expect(() => replaySyntheticTrace(corrupted)).toThrow('TRACE_BINDING');
  // PR #3129 second review (P1-03), through the REAL ab-grid → ab-run trace:
  // the replay refuses what the old id-only check accepted. Each corruption
  // is applied to a copy of the real captured requests.
  const {requests, record} = trace.rows[0];
  const refuses = (mutate, code) => {
    const copy = structuredClone(trace);
    mutate(copy.rows[0].requests);
    expect(() => replaySyntheticTrace(copy), code).toThrow(code);
  };
  const stageOf = (list, stage) => list.find((r) => r.stage === stage);
  // ids-only: every statement removed, every id kept.
  refuses((list) => {
    const distiller = stageOf(list, 'distiller');
    distiller.systemPrompt = distiller.systemPrompt.replace(/^(\s*T-\d{2}): .+$/gm, '$1');
    distiller.system = [distiller.systemPrompt, distiller.message].join('\n');
    expect(distiller.system).toMatch(/T-01/); // the pre-fix check (every id present) passes
    expect(distiller.systemPrompt).not.toContain(requests.find((r) => r.stage === 'distiller').registry[0].statement);
  }, 'EXPOSURE_MISMATCH');
  // The arm build's registry is not the frozen registry.
  refuses((list) => {
    for (const r of list) r.registry = r.registry.map((row, i) => (i === 0 ? { ...row, statement: `${row.statement} (edited)` } : row));
  }, 'EXPOSURE_MISMATCH');
  // A later-stage call fed an unrelated input, or bound to another artifact.
  refuses((list) => { stageOf(list, 'distiller').input = 'an unrelated sample: someone else reported a different pain'; }, 'STAGE_INPUT_UNBOUND');
  refuses((list) => { stageOf(list, 'philosopher').priorArtifactId = `art-t5-dreamer-${record.newTaskId}-foreign`; }, 'STAGE_INPUT_UNBOUND');
  refuses((list) => { stageOf(list, 'scribe').priorSha256 = 'f'.repeat(64); }, 'STAGE_INPUT_UNBOUND');
  // The real trace binds every call to the previous stage's persisted output.
  const persisted = (prefix) => record.artifacts.formationArtifacts.find((a) => a.source_task_id.startsWith(prefix)).artifact_id;
  expect(stageOf(requests, 'philosopher').input).toBe(persisted('dreamer-'));
  expect(stageOf(requests, 'scribe').input).toBe(persisted('philosopher-'));
  return cardResult;
}

// Mirror of ab-run's resume set: 'done-no-candidate' is honored ONLY as a
// persisted historical record — the classifier can no longer produce it.
const COMPLETED_TERMINAL_STATUSES = ['done', 'done-admission-refused', 'done-no-candidate', 'done-deferred'];
const Database = createRequire(import.meta.url)('better-sqlite3');

const sha256Text = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

let env = null; // { envRoot, repoTmp, expRoot, snapDir, configPath, preregPath, armHeads, fixtureLogPath, dispose }
let expRoot = null;
let snapDir = null;
let configPath = null;
let preregPath = null;
let fixtureLogPath = null;

/**
 * Minimal env WHITELIST for every test-spawned child (PRI-1256 r3 §4):
 * the harness entries only need the OS/runtime essentials plus the test
 * sentinel — inheriting process.env wholesale would leak real provider
 * keys, tokens and production workspace pointers into the experiment.
 * Anything not listed is invisible to the child; the negative canary test
 * below proves the boundary end-to-end.
 */
const CHILD_ENV_WHITELIST = [
  // process/system basics
  'PATH', 'Path', 'USERNAME', 'USER', 'LOGNAME',
  'TMPDIR', 'TMP', 'TEMP',
  // Windows essentials
  'SystemRoot', 'SystemDrive', 'windir', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'PROGRAMFILES', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER',
  // locale / terminal
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ', 'TERM', 'COLORTERM', 'SHELL',
  // CI runner essentials
  'CI', 'GITHUB_ACTIONS', 'GITHUB_WORKSPACE', 'RUNNER_OS', 'RUNNER_TEMP',
  'RUNNER_TOOL_CACHE', 'RUNNER_WORKSPACE', 'RUNNER_DEBUG',
];
// NEVER inherited — prefixes that steer Node module loading/preloading, Git
// behavior, provider/model routing, or production workspace pointers. Any
// var the child legitimately needs from these families is set explicitly by
// the harness below (e.g. GIT_CONFIG_NOSYSTEM/GIT_CONFIG_GLOBAL), never
// leaked from the host.
const CHILD_ENV_DENY_PREFIX = [
  'NODE_', 'GIT_', 'XDG_',
  'OPENAI_', 'ANTHROPIC_', 'ZHIPU_', 'DEEPSEEK_', 'GEMINI_', 'ZAI_',
  'PD_', 'OPENCLAW_', 'AWS_', 'AZURE_', 'GCP_', 'GOOGLE_',
  'OPENROUTER_', 'TOGETHER_', 'MISTRAL_', 'COHERE_', 'HF_', 'HUGGING',
  'npm_', 'NPM_', 'BABEL_', 'VITE_', 'NODEJS_',
];

let childEnvDir = null;
function childTestEnv() {
  const env = {};
  for (const name of CHILD_ENV_WHITELIST) {
    if (process.env[name] !== undefined
        && !CHILD_ENV_DENY_PREFIX.some((p) => name.startsWith(p))) {
      env[name] = process.env[name];
    }
  }
  // Per-experiment isolated dirs: the child's HOME / XDG_CONFIG_HOME / Git
  // global config all live inside this test's private env root — never the
  // host's. They sit OUTSIDE experimentRoot on purpose: the config loader
  // derives forbidden roots from HOME ($HOME/.pd/.openclaw/.codex) and would
  // reject the experiment if HOME lived inside it.
  if (childEnvDir === null) {
    childEnvDir = path.join(path.dirname(expRoot), 'child-env'); // envRoot = dirname(expRoot)
    fs.mkdirSync(path.join(childEnvDir, 'home'), { recursive: true });
    fs.mkdirSync(path.join(childEnvDir, 'xdg-config'), { recursive: true });
    // A self-contained Git identity so `git commit` works without any host
    // config file (GIT_CONFIG_NOSYSTEM/GIT_CONFIG_GLOBAL set explicitly).
    fs.writeFileSync(path.join(childEnvDir, 'gitconfig'),
      '[user]\n\tname = PD-Lab T5 Smoke\n\temail = t5-smoke@localhost\n');
  }
  env.HOME = path.join(childEnvDir, 'home');
  env.USERPROFILE = env.HOME;
  env.XDG_CONFIG_HOME = path.join(childEnvDir, 'xdg-config');
  env.GIT_CONFIG_NOSYSTEM = '1';                          // no host system gitconfig
  env.GIT_CONFIG_GLOBAL = path.join(childEnvDir, 'gitconfig'); // our own file only
  env[SENTINEL_ENV] = SENTINEL_VALUE;
  return env;
}

function runEntry(entryRel, args, { timeoutMs = 300_000 } = {}) {
  return spawnSync(process.execPath, [path.join(REPO_ROOT, entryRel), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: childTestEnv(),
  });
}

function expectOk(res, label) {
  if (res.status !== 0) {
    throw new Error(`${label} exited ${res.status}\n--- stdout ---\n${res.stdout ?? ''}\n--- stderr ---\n${res.stderr ?? ''}`);
  }
  return res;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Parse the fixture CLI invocation log: [{cmd, ws, args, at}] in exec order. */
function readFixtureLog() {
  return fs.readFileSync(fixtureLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function fixtureLogBytes() {
  return fs.readFileSync(fixtureLogPath);
}

function armOfLogLine(line) {
  return String(line.ws ?? '').split('-')[0];
}

function markerOfLogLine(line) {
  const i = line.args.indexOf('--reason');
  const reason = i >= 0 ? String(line.args[i + 1] ?? '') : '';
  const m = reason.match(/smoke-s\d+/);
  return m ? m[0] : null;
}

/** Independent recomputation of ab-lib armOrderFor (GLOBAL sample index). */
function expectedArmOrder(runId, globalSampleIndex) {
  const h = parseInt(sha256Text(runId).slice(0, 8), 16);
  const flip = (h + globalSampleIndex) % 2;
  return flip === 0 ? [BASELINE_ARM, CANDIDATE_ARM] : [CANDIDATE_ARM, BASELINE_ARM];
}

/**
 * Independent recomputation of the input digest (TECH §7 ingress contract).
 * Written as a SECOND implementation here — the check never calls
 * buildIngressArgs, so it verifies the harness against the spec, not against
 * itself. The digest binds the PARAMETERIZED CLI INPUT subset
 * {reason(<=500 chars), source, score, session_id, host} — not the full
 * sample fidelity (text/diagnosisTarget/evidenceRefs are outside the digest).
 */
function ingressParamDigest({ reason, source, score, session_id, host }) {
  return sha256Text(JSON.stringify({ reason, source, score, session_id, host }));
}

/** What the harness computes at run time (ab-lib buildIngressArgs evidence). */
function expectedRuntimeIngressDigest(painEvent) {
  const p = painEvent;
  const rawReason = String(p.reason ?? p.text ?? '');
  const reason = rawReason.length > 500 ? rawReason.slice(0, 500) : rawReason;
  const hasSession = typeof p.session_id === 'string' && p.session_id !== '';
  const host = hasSession && String(p.host_kind ?? '').trim().toLowerCase() === 'openclaw' ? 'openclaw' : null;
  return ingressParamDigest({
    reason,
    source: String(p.source ?? 'manual'),
    score: typeof p.score === 'number' ? p.score : null,
    // The runtime evidence keeps the raw string — '' stays ''.
    session_id: typeof p.session_id === 'string' ? p.session_id : null,
    host,
  });
}

/** What the dataset froze into sample.inputDigest (pd-lab-t5-env.mjs). */
function expectedDatasetInputDigest(painEvent) {
  const p = painEvent;
  const hasSession = typeof p.session_id === 'string' && p.session_id !== '';
  const host = hasSession && String(p.host_kind ?? '').trim().toLowerCase() === 'openclaw' ? 'openclaw' : null;
  return ingressParamDigest({
    reason: String(p.reason ?? '').slice(0, 500),
    source: p.source,
    score: typeof p.score === 'number' ? p.score : null,
    // The dataset normalizes an empty session to null — a different (older)
    // but equally deterministic encoding of the same CLI input.
    session_id: hasSession ? p.session_id : null,
    host,
  });
}

function recordPath(sampleId, arm) {
  return path.join(expRoot, 'runs', RUN_ID, 'records', `${sampleId}.${arm}.json`);
}

/** The state.db of the unit's per-shard arm workspace (record.shardId). */
function workspaceStateDb(rec) {
  return new Database(
    path.join(expRoot, 'workspaces', rec.workspaceName, '.pd', 'state.db'),
    { readonly: true },
  );
}

/** Parse the fixture's `pd diagnose run --json` stdout the record retained. */
function diagnoseJson(rec) {
  const step = rec.steps.find((s) => s.step === 'diagnose-run');
  expect(step, 'record carries a diagnose-run step').toBeTruthy();
  return JSON.parse(step.stdoutTail.slice(step.stdoutTail.indexOf('{')));
}

/**
 * §2.3 persisted-commit integrity — verified against the REAL-schema
 * state.db in the unit's per-shard arm workspace (never only the fixture's
 * own JSON): one diagnostician_output artifact + one commits row + ONE
 * candidate per committed recommendation, all linkable and all consistent.
 */
function verifyPersistedCommit(rec, { candidateStatus }) {
  const routerTask = `diag_router-${rec.newTaskId}`;
  const stageIds = [rec.newTaskId, `diag_rootcause-${rec.newTaskId}`, `diag_distiller-${rec.newTaskId}`, routerTask];
  const db = workspaceStateDb(rec);
  try {
    const arts = db.prepare(`SELECT * FROM artifacts WHERE task_id = ?`).all(routerTask);
    const commits = db.prepare(`SELECT * FROM commits WHERE task_id = ?`).all(routerTask);
    const candidates = db.prepare(`SELECT * FROM principle_candidates WHERE task_id IN (?,?,?,?)`).all(...stageIds);
    const routerRun = db.prepare(
      `SELECT * FROM runs WHERE task_id = ? AND execution_status = 'succeeded' ORDER BY attempt_number LIMIT 1`,
    ).get(routerTask);
    expect(routerRun, 'a succeeded router run exists').toBeTruthy();
    expect(arts, 'exactly one committed output artifact').toHaveLength(1);
    expect(arts[0].artifact_kind).toBe('diagnostician_output');
    expect(arts[0].run_id).toBe(routerRun.run_id);
    expect(commits, 'exactly one commits row').toHaveLength(1);
    expect(commits[0].artifact_id).toBe(arts[0].artifact_id);
    expect(commits[0].run_id).toBe(routerRun.run_id);
    const committed = JSON.parse(arts[0].content_json);
    // ONE candidate per recommendation — no succeeded router without its
    // candidates, no candidate without a valid source artifact.
    expect(candidates).toHaveLength(committed.recommendations.length);
    const committedRefs = committed.recommendations.map((r) => r.recommendationRef);
    for (const cand of candidates) {
      expect(cand.artifact_id).toBe(arts[0].artifact_id);
      expect(cand.source_run_id).toBe(routerRun.run_id);
      expect(cand.task_id).toBe(routerTask);
      const rec0 = JSON.parse(cand.source_recommendation_json);
      expect(committedRefs).toContain(rec0.recommendationRef);
      expect(cand.recommendation_kind).toBe(rec0.kind);
      if (candidateStatus !== undefined) expect(cand.status).toBe(candidateStatus);
    }
    return { artifact: arts[0], commit: commits[0], candidates, committed };
  } finally { db.close(); }
}

beforeAll(async () => {
  env = await buildSmokeEnvironment();
  expRoot = env.expRoot;
  snapDir = env.snapDir;
  configPath = env.configPath;
  preregPath = env.preregPath;
  fixtureLogPath = env.fixtureLogPath;
}, 300_000);

afterAll(() => {
  if (env) env.dispose();
});

describe('PD-Lab v0.3 T5 hermetic mechanical smoke (PRI-1256)', () => {
  it('lab:preflight passes on the synthetic environment (loader + generic checks)', () => {
    const res = expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]), 'lab:preflight');
    const report = JSON.parse(res.stdout);
    expect(report.ok).toBe(true);
    expect(report.experimentId).toBe(EXPERIMENT_ID);
    expect(report.preregistrationStatus).toBe('VERIFIED');
    expect(report.configSha256).toBe(sha256Buf(fs.readFileSync(configPath)));
    const failedChecks = report.checks.filter((c) => !c.ok);
    expect(failedChecks).toEqual([]);
  }, 180_000);

  it('lab:run drives the real ab-grid → ab-run orchestration over both arms × both samples (multi-shard)', () => {
    // Deterministic controls (control file next to the workspaces — read by
    // the fixture CLI, not the harness): one injected first-diagnose failure
    // (recovered next test), one all-defer diagnosis, one admission refusal —
    // the legitimate terminals the CURRENT production chain can produce.
    writeJson(path.join(expRoot, 'workspaces', 't5-fixture-control.json'), {
      failDiagnoseOnce: [{ marker: 'smoke-s2', arm: CANDIDATE_ARM }],
      deferArms: [{ marker: 'smoke-s1', arm: CANDIDATE_ARM }],
      refuseAdmissionArms: [{ marker: 'smoke-s2', arm: BASELINE_ARM }],
    });

    // --parallel 2: 2 samples → shard0=[smoke-s1], shard1=[smoke-s2]; this IS
    // the multi-shard E2E — real ab-grid fan-out, per-shard workspaces
    // (<arm>-s<shardId>), per-shard run-manifests, disjoint samples.
    const res = expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
      ['--config', configPath, '--run-id', RUN_ID, '--parallel', '2']), 'lab:run');
    expect(res.stdout).toContain('GRID OK');

    const runDir = path.join(expRoot, 'runs', RUN_ID);
    const configSha = sha256Buf(fs.readFileSync(configPath));
    const config = readJson(configPath);

    // grid-manifest identity (TECH §7 digest set).
    const grid = readJson(path.join(runDir, 'grid-manifest.json'));
    expect(grid.runId).toBe(RUN_ID);
    expect(grid.ok).toBe(true);
    expect(grid.arms).toEqual([BASELINE_ARM, CANDIDATE_ARM]);
    expect(grid.roles).toEqual({ baseline: BASELINE_ARM, candidate: CANDIDATE_ARM });
    expect(grid.experimentId).toBe(EXPERIMENT_ID);
    expect(grid.configSha256).toBe(configSha);
    expect(grid.preregistrationStatus).toBe('VERIFIED');
    expect(grid.preregistrationSha256).toBe(config.preregistration.sha256);
    expect(grid.armsHeads[BASELINE_ARM]).toBe(env.armHeads[BASELINE_ARM]);
    expect(grid.armsHeads[CANDIDATE_ARM]).toBe(env.armHeads[CANDIDATE_ARM]);

    // grid shard fan-out (§5): contiguous split, one ab-run child per shard.
    expect(grid.parallel).toBe(2);
    expect(grid.shards).toEqual([
      { index: 0, samples: ['smoke-s1'], exitCode: 0 },
      { index: 1, samples: ['smoke-s2'], exitCode: 0 },
    ]);

    // run-manifest: ONE per shard — per-arm heads + derived-config digests.
    const manifestFiles = fs.readdirSync(runDir).filter((f) => f.startsWith('run-manifest.'));
    expect(manifestFiles).toHaveLength(2);
    for (const f of manifestFiles) {
      const manifest = readJson(path.join(runDir, f));
      expect(manifest.experimentId).toBe(EXPERIMENT_ID);
      expect(manifest.configSha256).toBe(configSha);
      expect(manifest.roles).toEqual({ baseline: BASELINE_ARM, candidate: CANDIDATE_ARM });
      for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
        expect(manifest.arms[arm].head).toBe(env.armHeads[arm]);
        expect(manifest.arms[arm].expectedHead).toBe(env.armHeads[arm]);
        expect(manifest.arms[arm].derivedConfigSha256).toMatch(/^[0-9a-f]{64}$/);
      }
    }

    // Terminal statuses: the PRODUCIBLE closed set through the REAL
    // orchestration — s1 base done, s1 cand done-deferred (all-defer
    // recommendations still commit candidates), s2 base
    // done-admission-refused (candidates committed; intake refused → the
    // PRI-1222 exit-1 path), s2 cand failed (injected first diagnose
    // failure — recovered in the next test).
    const s1Base = readJson(recordPath('smoke-s1', BASELINE_ARM));
    const s1Cand = readJson(recordPath('smoke-s1', CANDIDATE_ARM));
    const s2Base = readJson(recordPath('smoke-s2', BASELINE_ARM));
    const s2Cand = readJson(recordPath('smoke-s2', CANDIDATE_ARM));
    expect(s1Base.status).toBe('done');
    expect(s1Cand.status).toBe('done-deferred');
    expect(s2Base.status).toBe('done-admission-refused');
    expect(s2Cand.status).toBe('failed');
    expect(s2Cand.errorCategory).toBe('diagnose_failed');
    // The actual lab:run consumer reads and exposes persisted synthetic
    // request receipts. It never substitutes grid IDs for actual requests.
    expect(s1Base.sharedEvidenceParity).toBe('MATCHED');
    expect(s1Cand.sharedEvidenceParity).toBe('MATCHED');
    expect(s2Cand.sharedEvidenceParity).toBe('NOT_EVALUATED');
    expect(s1Base.fourWayDigests.sharedEvidenceDigest).toBe(s1Cand.fourWayDigests.sharedEvidenceDigest);
    for (const record of [s1Base, s1Cand, s2Base]) {
      const request = fs.readFileSync(path.join(expRoot, 'workspaces', record.workspaceName, 'fixture-requests.jsonl'), 'utf8')
        .trim().split('\n').map(JSON.parse).find((r) => r.stage === 'rootcause');
      expect(record.fourWayDigests.finalRequestDigest).toBe(`sha256:${createHash('sha256').update(JSON.stringify(request), 'utf8').digest('hex')}`);
      expect(record.requestEvidenceReceipts).toHaveLength(1);
    }

    expect(COMPLETED_TERMINAL_STATUSES).toContain(s1Base.status);
    expect(COMPLETED_TERMINAL_STATUSES).toContain(s1Cand.status);
    expect(COMPLETED_TERMINAL_STATUSES).toContain(s2Base.status);
    expect(s1Base.verification.ok).toBe(true);
    expect(s1Cand.verification.ok).toBe(true);
    expect(s1Cand.verification.legitimateTerminal).toBe('deferred');
    expect(s2Base.verification.ok).toBe(true);
    expect(s2Base.verification.legitimateTerminal).toBe('admission-refused');
    expect(s2Base.admissionRefused).toHaveLength(1);
    // The failed unit carries NO verified-ok block (a failure is not a
    // success — rc-9: the failure is named by status + errorCategory).
    expect(s2Cand.verification?.ok ?? false).toBe(false);

    // Shard assignment: s1 → shard 0, s2 → shard 1 (each unit's record names
    // its shard; workspaces are <arm>-s<shardId>, isolated per shard).
    expect(s1Base.shardId).toBe('0');
    expect(s1Cand.shardId).toBe('0');
    expect(s2Base.shardId).toBe('1');
    expect(s2Cand.shardId).toBe('1');
    for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
      const names = ['smoke-s1','smoke-s2'].map(sid => readJson(recordPath(sid,arm)).workspaceName);
      expect(new Set(names).size).toBe(2);
      for (const name of names) expect(fs.existsSync(path.join(expRoot,'workspaces',name,'.pd','state.db'))).toBe(true);
    }

    // §2.3 persisted-commit integrity (REAL-schema state.db, not fixture
    // JSON): one diagnostician_output artifact + commits row + one candidate
    // per committed recommendation — for EVERY unit whose chain succeeded,
    // INCLUDING the deferred and refused ones.
    const s1bCommit = verifyPersistedCommit(s1Base, { candidateStatus: 'consumed' });
    const s1cCommit = verifyPersistedCommit(s1Cand, { candidateStatus: 'consumed' });
    expect(s1cCommit.candidates[0].recommendation_kind).toBe('defer');
    const s2bCommit = verifyPersistedCommit(s2Base, { candidateStatus: 'pending' });
    // The failed unit persisted NOTHING (refusal-before-side-effect: no
    // artifact, no commit, no candidate can be certified after the fact).
    {
      const db = workspaceStateDb(s2Cand);
      try {
        const stageIds = [s2Cand.newTaskId, `diag_rootcause-${s2Cand.newTaskId}`, `diag_distiller-${s2Cand.newTaskId}`, `diag_router-${s2Cand.newTaskId}`];
        expect(db.prepare(`SELECT COUNT(*) AS c FROM principle_candidates WHERE task_id IN (?,?,?,?)`).get(...stageIds).c).toBe(0);
        expect(db.prepare(`SELECT COUNT(*) AS c FROM artifacts WHERE task_id IN (?,?,?,?)`).get(...stageIds).c).toBe(0);
        expect(db.prepare(`SELECT COUNT(*) AS c FROM commits WHERE task_id IN (?,?,?,?)`).get(...stageIds).c).toBe(0);
      } finally { db.close(); }
    }

    // §3 Fixture JSON ↔ persisted truth: intake.candidates reports the
    // candidates actually committed to the workspace DB — never an empty
    // list over real candidates.
    for (const [rec, commit] of [[s1Base, s1bCommit], [s1Cand, s1cCommit], [s2Base, s2bCommit]]) {
      const diag = diagnoseJson(rec);
      expect(diag.status).toBe('succeeded');
      expect(diag.diagnosisSucceeded).toBe(true);
      const intakeIds = [...new Set(diag.intake.candidates.map((c) => c.candidateId))].sort();
      expect(intakeIds).toEqual(commit.candidates.map((c) => c.candidate_id).sort());
    }
    expect(diagnoseJson(s2Base).intake.candidates.every((c) => c.status === 'intake_failed')).toBe(true);
    expect(diagnoseJson(s1Cand).intake.candidates.every((c) => c.status === 'consumed')).toBe(true);

    // §4 inputDigest binds the PARAMETERIZED CLI input of each sample:
    // rec.inputDigest is the dataset-frozen digest; rec.ingress.inputDigest
    // is the digest ab-run recomputes for the args it invoked. Both are
    // recomputed here INDEPENDENTLY (no shared code with buildIngressArgs).
    const dataset = readJson(path.join(expRoot, 'inputs', 'dataset.json'));
    const painBySid = Object.fromEntries(dataset.samples.map((s) => [s.experimentPainId, s]));
    for (const [rec, sid] of [[s1Base, 'smoke-s1'], [s1Cand, 'smoke-s1'], [s2Base, 'smoke-s2'], [s2Cand, 'smoke-s2']]) {
      const sample = painBySid[sid];
      expect(sample.inputDigest).toBe(expectedDatasetInputDigest(sample.painEvent));
      expect(rec.inputDigest).toBe(sample.inputDigest);
      expect(rec.ingress.inputDigest).toBe(expectedRuntimeIngressDigest(sample.painEvent));
    }
    // Negative control: a different parameterized input → a different digest.
    const s1Event = painBySid['smoke-s1'].painEvent;
    expect(expectedRuntimeIngressDigest({ ...s1Event, score: 5 })).not.toBe(expectedRuntimeIngressDigest(s1Event));

    // Ingress contract evidence recorded per sample.
    expect(s1Base.ingress.ingressMode).toBe('unbound');
    expect(s1Base.ingress.inputArgsSummary.host).toBeNull();
    expect(s1Base.ingress.inputArgsSummary.hasSession).toBe(false);
    expect(s2Cand.ingress.ingressMode).toBe('bound');
    expect(s2Cand.ingress.inputArgsSummary.host).toBe('openclaw');
    expect(s2Cand.ingress.inputArgsSummary.hasSession).toBe(true);
    for (const rec of [s1Base, s1Cand, s2Base, s2Cand]) {
      expect(rec.ingress.reasonTruncated).toBe(false);
      expect(rec.inputDigest).toMatch(/^[0-9a-f]{64}$/);
    }

    // fixture CLI actually invoked, with the EXACT contract argument vector.
    const log = readFixtureLog();
    const painLines = log.filter((l) => l.cmd === 'pain record');
    expect(painLines).toHaveLength(4); // one per sample × arm
    for (const line of painLines) {
      const marker = markerOfLogLine(line);
      expect(['smoke-s1', 'smoke-s2']).toContain(marker);
      const i = line.args.indexOf('--reason');
      expect(line.args[i + 1].length).toBeLessThanOrEqual(500);
      expect(line.args).toContain('--score');
      const hasSession = line.args.includes('--session');
      if (marker === 'smoke-s1') {
        expect(hasSession).toBe(false);
        expect(line.args).not.toContain('--host');
        expect(line.args[line.args.indexOf('--score') + 1]).toBe('4');
        expect(line.args[line.args.indexOf('--source') + 1]).toBe('manual');
      } else {
        expect(hasSession).toBe(true);
        expect(line.args[line.args.indexOf('--session') + 1]).toBe('sess-smoke-0002');
        expect(line.args[line.args.indexOf('--host') + 1]).toBe('openclaw');
        expect(line.args[line.args.indexOf('--score') + 1]).toBe('3');
      }
    }

    // Global sample index decides the arm order (CF-12): the FIRST pain
    // record per sample follows expectedArmOrder(runId, globalIndex).
    const firstArmByMarker = {};
    for (const line of painLines) {
      const marker = markerOfLogLine(line);
      if (!(marker in firstArmByMarker)) firstArmByMarker[marker] = armOfLogLine(line);
    }
    expect(firstArmByMarker['smoke-s1']).toBe(expectedArmOrder(RUN_ID, 0)[0]);
    expect(firstArmByMarker['smoke-s2']).toBe(expectedArmOrder(RUN_ID, 1)[0]);

    // Data integrity: pain_events in the arm workspace carries the bound
    // attribution for s2 (score from painEvent.score, host by host_kind).
    const trajDb = new Database(path.join(expRoot, 'workspaces', s2Cand.workspaceName, '.state', 'trajectory.db'), { readonly: true });
    try {
      const row = trajDb.prepare('SELECT session_id, source, score, reason, host_kind FROM pain_events WHERE reason LIKE \'%smoke-s2%\'').get();
      expect(row.session_id).toBe('sess-smoke-0002');
      expect(row.host_kind).toBe('openclaw');
      expect(row.score).toBe(3);
    } finally { trajDb.close(); }

    // Attempt history after the injected failure: exactly ONE failed attempt
    // for the s2 candidate unit (no succeeded diagnose run yet).
    const stateDb = new Database(path.join(expRoot, 'workspaces', s2Cand.workspaceName, '.pd', 'state.db'), { readonly: true });
    try {
      const taskId = s2Cand.newTaskId;
      const runs = stateDb.prepare('SELECT execution_status, attempt_number FROM runs WHERE task_id = ? ORDER BY attempt_number').all(taskId);
      expect(runs).toEqual([{ execution_status: 'failed', attempt_number: 1 }]);
    } finally { stateDb.close(); }
  }, 600_000);

  it('T17 recovery: completed units are not re-executed; the failed unit resumes with attempt history retained', async () => {
    const runDir = path.join(expRoot, 'runs', RUN_ID);
    const completedBefore = {
      'smoke-s1.base': fs.readFileSync(recordPath('smoke-s1', BASELINE_ARM)),
      'smoke-s1.cand': fs.readFileSync(recordPath('smoke-s1', CANDIDATE_ARM)),
      'smoke-s2.base': fs.readFileSync(recordPath('smoke-s2', BASELINE_ARM)),
    };
    const logBefore = readFixtureLog();
    const priorFailed = readJson(recordPath('smoke-s2', CANDIDATE_ARM));

    const first = {record:readJson(recordPath('smoke-s1',BASELINE_ARM))};
    const beforeTrace = await verifyTrace([first,{record:priorFailed}],'before-retry');
    expect(beforeTrace.discoveries).toEqual(['Y1','UNKNOWN']);
    expect(beforeTrace.firstChangedPositions.u1).toBe('rootcause');
    fs.rmSync(path.join(expRoot, 'workspaces', 't5-fixture-control.json'));
    const res = expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
      ['--config', configPath, '--run-id', RUN_ID, '--parallel', '2']), 'lab:run (recovery)');
    expect(res.stdout).toContain('GRID OK');

    // Completed units: byte-identical records, zero fixture calls.
    for (const [name, before] of Object.entries(completedBefore)) {
      const [sampleId, arm] = name.split('.');
      expect(fs.readFileSync(recordPath(sampleId, arm))).toEqual(before);
    }
    const logAfter = readFixtureLog();
    const delta = logAfter.slice(logBefore.length);
    expect(delta.some((l) => l.cmd === 'pain record')).toBe(false);

    // The failed unit resumed its ORIGINAL task (no unbound re-record).
    const resumed = readJson(recordPath('smoke-s2', CANDIDATE_ARM));
    expect(resumed.status).toBe('done');
    expect(resumed.verification.ok).toBe(true);
    expect(resumed.resumedFromTaskId).toBe(priorFailed.newTaskId);
    expect(resumed.newTaskId).toBe(priorFailed.newTaskId);
    const recoveryManifests = fs.readdirSync(runDir).filter((f) => f.startsWith('run-manifest.'));
    const currentParity = recoveryManifests.map((f) => readJson(path.join(runDir, f)).evidenceParity?.['smoke-s2:0']).find(Boolean);
    expect(currentParity?.status).toBe('MATCHED');
    const afterTrace = await verifyTrace([first,{record:resumed,prior:priorFailed}],'after-retry');
    expect(afterTrace.judgments).toHaveLength(4);
    expect(afterTrace.receipts.some(r => r.attempt===2)).toBe(true);

    // Fixture call delta: exactly one diagnose re-attempt + the formation
    // loop's three run-once calls for the resumed unit — nothing else.
    const resumedTaskDiagnose = delta.filter((l) => l.cmd === 'diagnose run'
      && l.args.includes('--task-id') && l.args[l.args.indexOf('--task-id') + 1] === resumed.newTaskId);
    expect(resumedTaskDiagnose).toHaveLength(1);
    expect(delta.filter((l) => l.cmd === 'runtime internalization' && armOfLogLine(l) === CANDIDATE_ARM)).toHaveLength(3);
    expect(delta.filter((l) => l.cmd === 'diagnose run' && armOfLogLine(l) === BASELINE_ARM)).toHaveLength(0);

    // Attempt history retained (HT-04): failed attempt 1 + succeeded
    // attempt 2 for the resumed task; tasks.attempt_count = 2.
    const stateDb = new Database(path.join(expRoot, 'workspaces', resumed.workspaceName, '.pd', 'state.db'), { readonly: true });
    try {
      const runs = stateDb.prepare('SELECT execution_status, attempt_number, error_category FROM runs WHERE task_id = ? ORDER BY attempt_number').all(resumed.newTaskId);
      expect(runs).toEqual([
        { execution_status: 'failed', attempt_number: 1, error_category: 'synthetic_injected' },
        { execution_status: 'succeeded', attempt_number: 2, error_category: null },
      ]);
      const task = stateDb.prepare('SELECT status, attempt_count FROM tasks WHERE task_id = ?').get(resumed.newTaskId);
      expect(task.status).toBe('succeeded');
      // attempt_count counts every mutation bump (creation + both diagnose
      // attempts); the AUTHORITATIVE attempt history is the runs table above.
      expect(task.attempt_count).toBeGreaterThanOrEqual(2);
    } finally { stateDb.close(); }

    // The re-run's grid manifest reports a fully successful grid.
    const grid = readJson(path.join(runDir, 'grid-manifest.json'));
    expect(grid.ok).toBe(true);

    // §2.3 post-recovery: the resumed unit now carries the full production
    // commit shape too (consumed candidate + dreamer seed).
    const resumedCommit = verifyPersistedCommit(resumed, { candidateStatus: 'consumed' });
    expect(resumedCommit.candidates).toHaveLength(1);
    expect(resumedCommit.candidates[0].recommendation_kind).toBe('principle');
  }, 600_000);

  it('PRI-1284: lab:run forwards --formation-depth to every shard child', () => {
    // The ab-run child records the received depth verbatim on each unit's
    // internalization-loop step; an unforwarded flag lands as null. A clean
    // run at depth 1 must still terminate legitimately (depth-reached or
    // chain-terminal → formationComplete) — never budget-exhausted.
    const depthRunId = `${RUN_ID}-depth`;
    fs.rmSync(path.join(expRoot, 'workspaces', 't5-fixture-control.json'), { force: true });
    try {
      const res = expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
        ['--config', configPath, '--run-id', depthRunId, '--parallel', '1', '--formation-depth', '1']), 'lab:run --formation-depth 1');
      expect(res.stdout).toContain('GRID OK');

      const depthRecordPath = (sid, arm) => path.join(expRoot, 'runs', depthRunId, 'records', `${sid}.${arm}.json`);
      for (const sid of ['smoke-s1', 'smoke-s2']) {
        for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
          const rec = readJson(depthRecordPath(sid, arm));
          const loop = rec.steps.find((s) => s.step === 'internalization-loop');
          expect(loop, `${sid}.${arm} must reach the formation loop`).toBeTruthy();
          expect(loop.formationDepth).toBe(1);
          expect(['depth-reached', 'chain-terminal']).toContain(loop.formationOutcome);
          expect(loop.formationComplete).toBe(true);
        }
      }
    } finally {
      // This suite pins the runs/ directory listing exactly — remove the
      // auxiliary run dir so later fail-closed assertions stay unaffected.
      fs.rmSync(path.join(expRoot, 'runs', depthRunId), { recursive: true, force: true });
    }
  }, 600_000);

  it('lab:metrics produces layer-1 metrics for the real run', () => {
    const res = expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-metrics.mjs',
      ['--config', configPath, '--run-id', RUN_ID]), 'lab:metrics');
    expect(res.stdout).toContain('layer1-metrics.json');
    const metrics = readJson(path.join(expRoot, 'runs', RUN_ID, 'layer1-metrics.json'));
    expect(metrics.arms).toEqual({ baseline: BASELINE_ARM, candidate: CANDIDATE_ARM });
    for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
      expect(metrics.full[arm].samples).toBe(2);
      expect(metrics.full[arm].pipelineCompletionRate).toEqual({ numerator: 2, denominator: 2, value: 1 });
      expect(metrics.full[arm].invalidFileCount).toBe(0);
    }
    expect(metrics.pairs.fullChain.recordPairs).toBe(2);
  }, 180_000);

  it('lab:blindpack builds blinded packages from the real records', () => {
    const res = expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-blindpack.mjs',
      ['--config', configPath, '--run-id', RUN_ID]), 'lab:blindpack');
    expect(res.stdout).toMatch(/packages=\d+/);
    const packDir = path.join(expRoot, 'runs', RUN_ID, 'blindpack');
    const pack = readJson(path.join(packDir, 'packages.json'));
    const blindMap = readJson(path.join(packDir, 'blindmap.json'));
    expect(pack.runId).toBe(RUN_ID);
    expect(pack.count).toBe(pack.packages.length);
    expect(Object.keys(blindMap.map)).toHaveLength(pack.packages.length);
    // The three diagnosis stages pair both samples in both arms (s2-cand was
    // recovered by the resume run above, so its router artifacts exist).
    const byStagePair = {};
    for (const p of pack.packages) byStagePair[`${p.stage}/${p.source}/${p.sid}`] = true;
    for (const stage of ['rootcause', 'distiller', 'router']) {
      expect(byStagePair[`${stage}/full-chain/smoke-s1`]).toBe(true);
      expect(byStagePair[`${stage}/full-chain/smoke-s2`]).toBe(true);
    }
    // Formation stages exist only where intake consumed an ACTIONABLE
    // candidate (production skips defer/implementation kinds): s1 only in the
    // baseline arm (candidate deferred), s2 only in the candidate arm
    // (baseline admission-refused) — so NO full-chain dreamer pair exists for
    // either sample. The arm-aware missing list is operator-visible evidence.
    for (const stage of ['dreamer', 'philosopher', 'scribe']) {
      expect(byStagePair[`${stage}/full-chain/smoke-s1`]).toBeUndefined();
      expect(byStagePair[`${stage}/full-chain/smoke-s2`]).toBeUndefined();
    }
    const armMissingOf = (sid, stage) =>
      blindMap.missing.find((m) => m.source === 'full-chain' && m.sid === sid && m.stage === stage)?.missingArm;
    for (const stage of ['dreamer', 'philosopher', 'scribe']) {
      expect(armMissingOf('smoke-s1', stage)).toBe(CANDIDATE_ARM);
      expect(armMissingOf('smoke-s2', stage)).toBe(BASELINE_ARM);
    }
  }, 180_000);

  it('synthetic Judge Protocol judgments complete the offline chain: lab:summary + lab:card', () => {
    const runDir = path.join(expRoot, 'runs', RUN_ID);
    const blindMap = readJson(path.join(runDir, 'blindpack', 'blindmap.json')).map;
    const pack = readJson(path.join(runDir, 'blindpack', 'packages.json'));

    // Judge the router-stage packages: smoke-s1 → candidate better,
    // smoke-s2 → reference better (both traceable below in the card).
    const routerPackages = pack.packages.filter((p) => p.stage === 'router' && p.source === 'full-chain');
    expect(routerPackages).toHaveLength(2);
    const evalsDir = path.join(runDir, 'evals');
    fs.mkdirSync(evalsDir, { recursive: true });
    const judgments = [];
    const decisionBlindMap = {};
    for (const pkg of routerPackages) {
      const bm = blindMap[pkg.evalId];
      const candidateIsA = bm.armA === CANDIDATE_ARM;
      // smoke-s1 → CANDIDATE_BETTER, smoke-s2 → REFERENCE_BETTER.
      const candidateWins = pkg.sid === 'smoke-s1';
      const displayVerdict = candidateWins
        ? (candidateIsA ? 'A_BETTER' : 'B_BETTER')
        : (candidateIsA ? 'B_BETTER' : 'A_BETTER');
      writeJson(path.join(evalsDir, `${pkg.evalId}.json`), {
        evalId: pkg.evalId, stage: pkg.stage, source: pkg.source, sid: pkg.sid,
        verdict: {
          A: { weightedTotal: (displayVerdict === 'A_BETTER' ? 4.5 : 3.5), veto: false },
          B: { weightedTotal: (displayVerdict === 'B_BETTER' ? 4.5 : 3.5), veto: false },
          pairwise: { preferred: displayVerdict === 'A_BETTER' ? 'A' : 'B', confidence: 0.8, reason: 'synthetic judge protocol record (T5 smoke)' },
        },
      });
      judgments.push({
        judgmentId: `j-${pkg.evalId}`,
        assignmentKey: `cfg-candidate+${pkg.sid}@v1+opp-1+rep-1+ref-1`,
        judgeProtocolRef: 'jp-t5@1',
        comparisonInputDigest: `sha256:${sha256Text(pkg.outputA + '\n' + pkg.outputB)}`,
        displayVerdict,
        attempt: 1,
        judgeSlotId: `slot-${pkg.sid}`,
      });
      decisionBlindMap[`j-${pkg.evalId}`] = candidateIsA
        ? { A: 'candidate', B: 'reference' }
        : { A: 'reference', B: 'candidate' };
    }
    const judgmentsPath = path.join(env.envRoot, 'judgments.json');
    writeJson(judgmentsPath, judgments);
    const decisionBlindMapPath = path.join(env.envRoot, 'decision-blindmap.json');
    writeJson(decisionBlindMapPath, { map: decisionBlindMap });

    // lab:summary over the synthetic judgments.
    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-blind-summary.mjs',
      ['--config', configPath, '--run-id', RUN_ID]), 'lab:summary');
    const summaryDoc = readJson(path.join(runDir, 'blind-summary.json'));
    expect(summaryDoc.summary.packages).toBe(2);
    expect(summaryDoc.summary.roles).toEqual({ [BASELINE_ARM]: 'baseline', [CANDIDATE_ARM]: 'candidate' });
    expect(summaryDoc.summary.pairwise.decided).toBe(2);
    expect(summaryDoc.summary.pairwise.tie).toBe(0);
    expect(summaryDoc.summary.pairwise[`${CANDIDATE_ARM}Preferred`]).toBe(1);
    expect(summaryDoc.summary.pairwise[`${BASELINE_ARM}Preferred`]).toBe(1);

    // lab:card (build-decision-input) → decision-input.json.
    const sourceGroups = readJson(path.join(env.envRoot, 'source-groups.json'));
    const outDir = path.join(env.envRoot, 'decision');
    const cardRes = expectOk(runEntry('scripts/dev/pd-lab/build-decision-input.mjs', [
      '--plan', path.join(env.envRoot, 'plan.json'),
      '--judgments', judgmentsPath,
      '--blindmap', decisionBlindMapPath,
      '--source-groups', path.join(env.envRoot, 'source-groups.json'),
      '--out-dir', outDir,
    ]), 'lab:card');
    expect(cardRes.stdout).toContain('status=ESTIMABLE');

    const decision = readJson(path.join(outDir, 'decision-input.json'));
    expect(decision.status).toBe('ESTIMABLE');
    expect(decision.counts.planned).toBe(2);
    expect(decision.counts.resolved).toBe(2);
    expect(decision.counts.unknown).toBe(0);
    // Traceable: one candidate win + one reference win → 50.
    expect(decision.pointEstimate).toBe(50);
    expect(decision.missingBounds).toEqual({ lower: 50, upper: 50 });
    // plannedGroups equals the synthetic source-group count (HANDOFF T5).
    expect(decision.decision.plannedGroups).toBe(Object.keys(sourceGroups.groups).length);
    expect(decision.decision.plannedGroups).toBe(2);
    expect(decision.decision.definiteWins).toBe(1);
    expect(decision.decision.definiteLosses).toBe(1);
    expect(decision.decision.outcome).toBe('INCONCLUSIVE'); // n=2 < 6: no rejection possible at α=0.05
    expect(decision.decision.unknownsCouldChangeVerdict).toBe(false);

    const comparisons = readJson(path.join(outDir, 'final-comparisons.json'));
    expect(comparisons).toHaveLength(2);
    const verdictByCase = Object.fromEntries(comparisons.map((fc) => [fc.assignmentKey.split('+')[1].split('@')[0], fc.verdict]));
    expect(verdictByCase['smoke-s1']).toBe('CANDIDATE_BETTER');
    expect(verdictByCase['smoke-s2']).toBe('REFERENCE_BETTER');
  }, 180_000);

  it('CF-16: lab:run re-preflights from the CURRENT files and refuses before ANY side effect', () => {
    const freshRunId = 'smoke-run-cf16';
    const logBefore = fixtureLogBytes();
    const runsRoot = path.join(expRoot, 'runs');
    const runsBefore = fs.readdirSync(runsRoot).sort();

    // Variant A — preregistration tampered after lab:preflight, config SHA
    // unchanged: the second preflight (inside lab:run) must refuse.
    const preregBefore = fs.readFileSync(preregPath);
    fs.appendFileSync(preregPath, '\n<!-- tampered after preflight (CF-16) -->\n');
    const resA = runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
      ['--config', configPath, '--run-id', freshRunId, '--parallel', '1']);
    expect(resA.status).not.toBe(0);
    expect(resA.stderr).toContain('digest_mismatch');
    expect(resA.stderr).toContain('preregistration');
    fs.writeFileSync(preregPath, preregBefore);

    // Variant B — the config itself made invalid: refusal at load, before
    // anything else.
    const configBefore = fs.readFileSync(configPath);
    fs.writeFileSync(configPath, '{ this is not json');
    const resB = runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
      ['--config', configPath, '--run-id', freshRunId, '--parallel', '1']);
    expect(resB.status).not.toBe(0);
    expect(resB.stderr).toContain('not valid JSON');
    fs.writeFileSync(configPath, configBefore);

    // Zero side effects: no run directory, no grid manifest, and the fixture
    // CLI was never invoked (byte-identical log).
    expect(fs.existsSync(path.join(runsRoot, freshRunId))).toBe(false);
    expect(fs.readdirSync(runsRoot).sort()).toEqual(runsBefore);
    expect(fixtureLogBytes()).toEqual(logBefore);

    // The refusal was purely file-state-driven: restored bytes pass again.
    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]), 'lab:preflight after CF-16 restore');
  }, 300_000);

  it('CF-04: a wrong expectedHead fails preflight without creating tasks', () => {
    const configBefore = fs.readFileSync(configPath);
    const config = readJson(configPath);
    config.arms[CANDIDATE_ARM].expectedHead = 'b'.repeat(40);
    writeJson(configPath, config);
    const res = runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]);
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout);
    expect(report.ok).toBe(false);
    const headCheck = report.checks.find((c) => c.name === `arm-head-matches-expected:${CANDIDATE_ARM}`);
    expect(headCheck.ok).toBe(false);
    // Refusal stage: the run scene is untouched (no new run directory).
    const runsRoot = path.join(expRoot, 'runs');
    expect(fs.readdirSync(runsRoot).sort()).toEqual(['smoke-run-1']);
    fs.writeFileSync(configPath, configBefore);
  }, 180_000);

  it('CF-11: blob manifest digest mismatch AND corrupted blob content each fail closed', () => {
    const manifestPath = path.join(snapDir, 'blob-manifest.json');
    const manifestBefore = fs.readFileSync(manifestPath);
    const blobPath = path.join(snapDir, 'blobs', 'blob-smoke-1');
    const blobBefore = fs.readFileSync(blobPath);

    // Variant A — manifest bytes change without updating the pinned digest.
    fs.appendFileSync(manifestPath, ' ');
    const resA = runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]);
    expect(resA.status).toBe(1);
    expect(resA.stderr).toContain('snapshot.sha256.blobManifest');
    expect(resA.stderr).toContain('digest_mismatch');
    fs.writeFileSync(manifestPath, manifestBefore);

    // Variant B — manifest digest matches but a referenced blob's content
    // does not match the manifest entry.
    fs.writeFileSync(blobPath, 'corrupted blob content (CF-11)');
    const resB = runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]);
    expect(resB.status).toBe(1);
    expect(resB.stderr).toContain('snapshot.blobManifest.files[0]');
    expect(resB.stderr).toContain('digest_mismatch');
    fs.writeFileSync(blobPath, blobBefore);

    // Restored snapshot passes again (refusal was content-driven).
    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]), 'lab:preflight after CF-11 restore');
  }, 300_000);

  it('CF-14/CF-15: preregistration digest mismatch, missing file, and experimentId mismatch each fail closed', () => {
    const configBefore = fs.readFileSync(configPath);
    const preregBefore = fs.readFileSync(preregPath);

    // CF-14a — declared digest does not match the file's raw bytes.
    const config = readJson(configPath);
    config.preregistration.sha256 = 'f'.repeat(64);
    writeJson(configPath, config);
    const resA = runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]);
    expect(resA.status).toBe(1);
    expect(resA.stderr).toContain('[preregistration]');
    expect(resA.stderr).toContain('digest_mismatch');
    fs.writeFileSync(configPath, configBefore);

    // CF-14b — the preregistration file is missing entirely.
    const preregMoved = `${preregPath}.moved`;
    fs.renameSync(preregPath, preregMoved);
    const resB = runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]);
    expect(resB.status).toBe(1);
    expect(resB.stderr).toContain('file_missing');
    fs.renameSync(preregMoved, preregPath);

    // CF-15 — front-matter experimentId differs from the config (digest
    // recomputed so ONLY the binding check can fail).
    const config2 = readJson(configPath);
    fs.writeFileSync(preregPath, preregBefore.toString('utf8').replace(`experimentId: ${EXPERIMENT_ID}`, 'experimentId: pri1256-t5-wrong'));
    config2.preregistration.sha256 = sha256Buf(fs.readFileSync(preregPath));
    writeJson(configPath, config2);
    const resC = runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]);
    expect(resC.status).toBe(1);
    expect(resC.stderr).toContain('experiment_id_mismatch');

    fs.writeFileSync(preregPath, preregBefore);
    fs.writeFileSync(configPath, configBefore);
    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs', ['--config', configPath]), 'lab:preflight after CF-14/15 restore');
  }, 300_000);

  it('legacy-shaped record resume compatibility: a synthetic done-no-candidate record is honored byte-identically, never fabricated by the success path', () => {
    // PRI-1256 r4-A — EVIDENCE PROVENANCE: `done-no-candidate` is NOT
    // producible by the current production chain (V2 minItems 1 + atomic
    // commit). No REAL historical record of this experiment format exists
    // in git history or shipped fixtures — the terminal was introduced by
    // this experiment's own tooling. This is therefore a SYNTHETIC
    // COMPATIBILITY FIXTURE: a hand-planted record carrying the
    // legacy-shaped terminal. It proves the RESUME SEMANTICS only (a
    // persisted record is honored byte-identically and never re-executed),
    // NOT that such a record was ever produced by a real run — and the new
    // execution path below still proves it can never fabricate one.
    const compatRunId = 'smoke-run-compat';
    const compatRecordsDir = path.join(expRoot, 'runs', compatRunId, 'records');
    fs.mkdirSync(compatRecordsDir, { recursive: true });
    // A compatible terminal still needs a real, bound unit identity.
    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-run.mjs',
      ['--config',configPath,'--run-id',compatRunId,'--shard-id','0','--samples','smoke-s1']), 'seed bound unit');
    const planted = {};
    for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
      const file = path.join(compatRecordsDir, `smoke-s1.${arm}.json`);
      writeJson(file, {
        ...readJson(file),
        status: 'done-no-candidate',
        verification: { ok: true, legitimateTerminal: 'no-candidate', checks: {} },
        finishedAt: '2026-11-20T00:00:00.000Z',
      });
      planted[`smoke-s1.${arm}`] = fs.readFileSync(file);
    }
    const logBefore = readFixtureLog();
    const res = expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
      ['--config', configPath, '--run-id', compatRunId, '--parallel', '1']), 'lab:run (compat)');
    expect(res.stdout).toContain('GRID OK');

    // Planted historical records honored byte-identically: ZERO fixture
    // invocations for the smoke-s1 units (no re-execution).
    for (const [name, before] of Object.entries(planted)) {
      const [sid, arm] = name.split('.');
      expect(fs.readFileSync(path.join(compatRecordsDir, `${sid}.${arm}.json`))).toEqual(before);
    }
    const delta = readFixtureLog().slice(logBefore.length);
    expect(delta.filter((l) => l.cmd === 'pain record' && markerOfLogLine(l) === 'smoke-s1')).toHaveLength(0);

    // The non-planted units ran the normal success path (the control file
    // was removed in the recovery test): both reach `done` — the suite
    // NEVER manufactures done-no-candidate on a fresh execution path
    // (A4: current-path classification vs. the resume-only compat path are
    // strictly separated — resume honors the persisted terminal, while a
    // new run must pass candidate-completeness verification).
    for (const arm of [BASELINE_ARM, CANDIDATE_ARM]) {
      const rec = readJson(path.join(compatRecordsDir, `smoke-s2.${arm}.json`));
      expect(rec.status).toBe('done');
      expect(rec.verification.ok).toBe(true);
      expect(rec.verification.legitimateTerminal).toBeNull();
    }
    const compatGrid = readJson(path.join(expRoot, 'runs', compatRunId, 'grid-manifest.json'));
    expect(compatGrid.ok).toBe(true);
  }, 300_000);

  it('env isolation: children see ONLY the whitelist + sentinel — provider keys, tokens, model config and workspace pointers never propagate', () => {
    // Negative control (§4.2): inject FAKE canaries into the parent env, then
    // prove a spawned child cannot see any of them while Node/Git/SQLite and
    // the sentinel still work. No real credentials are used anywhere.
    const CANARIES = {
      OPENAI_API_KEY: 'canary-fake-openai-key',
      ANTHROPIC_API_KEY: 'canary-fake-anthropic-key',
      ZHIPU_API_KEY: 'canary-fake-zhipu-key',
      DEEPSEEK_API_KEY: 'canary-fake-deepseek-key',
      GEMINI_API_KEY: 'canary-fake-gemini-key',
      ZAI_API_KEY: 'canary-fake-zai-key',
      T5_FAKE_PROVIDER_TOKEN: 'canary-fake-provider-token',
      OPENAI_BASE_URL: 'https://canary.invalid/v1',
      ANTHROPIC_BASE_URL: 'https://canary.invalid/v2',
      DEEPSEEK_BASE_URL: 'https://canary.invalid/v3',
      GEMINI_BASE_URL: 'https://canary.invalid/v4',
      // model/provider config
      OPENAI_MODEL: 'canary-model-name',
      PD_MODEL_NAME: 'canary-pd-model',
      // Node / Git steering knobs — must never reach the child
      NODE_OPTIONS: '--require /canary/preload.js',
      NODE_PATH: '/canary/node_modules',
      GIT_EXEC_PATH: '/canary/git-exec',
      GIT_CONFIG_GLOBAL: '/canary/gitconfig',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'canary@host.invalid',
      GIT_CONFIG_KEY_1: 'core.editor',
      GIT_CONFIG_VALUE_1: 'canary-editor',
      // workspace pointers + home/config dirs
      PD_WORKSPACE_DIR: '/canary-fake-production-workspace',
      OPENCLAW_WORKSPACE_DIR: '/canary-fake-openclaw-workspace',
      PD_STATE_DIR: '/canary-fake-state-dir',
      HOME: '/canary-home',
      XDG_CONFIG_HOME: '/canary-xdg',
    };
    const saved = {};
    for (const name of Object.keys(CANARIES)) {
      saved[name] = process.env[name];
      process.env[name] = CANARIES[name];
    }
    try {
      const MUST_BE_UNSET = ['NODE_OPTIONS', 'NODE_PATH', 'GIT_EXEC_PATH',
        'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
        'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1'];
      const probe = spawnSync(process.execPath, ['-e', `
        const names = ${JSON.stringify(Object.keys(CANARIES))};
        const canary = ${JSON.stringify(CANARIES)};
        const leaked = names.filter((n) => process.env[n] === canary[n]);
        const unset = ${JSON.stringify(MUST_BE_UNSET)};
        const wronglySet = unset.filter((n) => process.env[n] !== undefined);
        const Database = require('better-sqlite3');
        const d = new Database(':memory:');
        d.exec('CREATE TABLE t (a INTEGER); INSERT INTO t VALUES (1)');
        console.log(JSON.stringify({
          leaked, wronglySet,
          sentinel: process.env.${'PD_LAB_T5_MODEL_ENV_SENTINEL'} ?? null,
          home: process.env.HOME ?? null,
          xdg: process.env.XDG_CONFIG_HOME ?? null,
          gitGlobal: process.env.GIT_CONFIG_GLOBAL ?? null,
          gitNoSystem: process.env.GIT_CONFIG_NOSYSTEM ?? null,
          sqliteRows: d.prepare('SELECT COUNT(*) AS c FROM t').get().c,
        }));
      `], { env: childTestEnv(), cwd: REPO_ROOT, encoding: 'utf8' });
      expect(probe.status, `env probe failed: ${probe.stderr}`).toBe(0);
      const out = JSON.parse(probe.stdout.trim());
      expect(out.leaked).toEqual([]);
      expect(out.wronglySet).toEqual([]);
      expect(out.sentinel).toBe(SENTINEL_VALUE);
      expect(out.sqliteRows).toBe(1); // SQLite works under the whitelist env
      // HOME/XDG/gitconfig are redirected into this test's private env root
      // (outside experimentRoot so HOME-derived forbidden roots can't overlap it).
      const childEnvBase = path.join(path.dirname(expRoot), 'child-env');
      expect(out.home).toBe(path.join(childEnvBase, 'home'));
      expect(out.xdg).toBe(path.join(childEnvBase, 'xdg-config'));
      expect(out.gitGlobal).toBe(path.join(childEnvBase, 'gitconfig'));
      expect(out.gitNoSystem).toBe('1');

      // Real Git operations under the whitelist env: the child reads ONLY the
      // experiment-scoped gitconfig (its identity, not the host's), while
      // init/commit still work.
      const probeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 't5-git-probe-'));
      const envC = childTestEnv();
      expect(spawnSync('git', ['-C', probeRepo, 'init'], { env: envC, encoding: 'utf8' }).status).toBe(0);
      fs.writeFileSync(path.join(probeRepo, 'f.txt'), 'x');
      expect(spawnSync('git', ['-C', probeRepo, 'add', '-A'], { env: envC, encoding: 'utf8' }).status).toBe(0);
      const commit = spawnSync('git', ['-C', probeRepo, 'commit', '-m', 'probe'], { env: envC, encoding: 'utf8' });
      expect(commit.status, `git commit failed: ${commit.stderr}`).toBe(0);
      const whoami = spawnSync('git', ['config', '--global', 'user.email'], { env: envC, encoding: 'utf8' });
      expect(whoami.stdout.trim()).toBe('t5-smoke@localhost');
      // The host-injected git-config canaries are invisible too.
      const editor = spawnSync('git', ['config', 'core.editor'], { env: envC, encoding: 'utf8' });
      expect(editor.stdout.trim()).not.toBe('canary-editor');
      const email = spawnSync('git', ['config', 'user.email'], { env: envC, encoding: 'utf8' });
      expect(email.stdout.trim()).not.toBe('canary@host.invalid');
      fs.rmSync(probeRepo, { recursive: true, force: true });

      // A REAL entry still passes end-to-end under the polluted parent env:
      // preflight runs and sees NO inherited workspace-pointer hazards.
      const pre = expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-preflight.mjs',
        ['--config', configPath]), 'lab:preflight under canary-polluted parent env');
      const report = JSON.parse(pre.stdout);
      expect(report.ok).toBe(true);
      expect(report.env?.inheritedHazards ?? {}).toEqual({});
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, 300_000);

  it.each([
    ['artifact'],
    ['commit'],
    ['candidate'],
    ['piArtifact'],
    ['finalize'],
  ])('atomic commit: injected failure at %s rolls back the whole Stage C unit; the retry completes without duplicates', (stage) => {
    const txRunId = `smoke-run-tx-${stage}`;
    const controlPath = path.join(expRoot, 'workspaces', 't5-fixture-control.json');
    writeJson(controlPath, { failCommitOnce: [{ marker: 'smoke-s1', arm: BASELINE_ARM, stage }] });

    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
      ['--config', configPath, '--run-id', txRunId, '--parallel', '1']), `lab:run (tx-${stage} injected)`);

    const recPath = path.join(expRoot, 'runs', txRunId, 'records', `smoke-s1.${BASELINE_ARM}.json`);
    const recFail = readJson(recPath);
    expect(recFail.status).toBe('failed');
    expect(recFail.errorCategory).toBe('diagnose_failed');

    // Post-rollback persisted truth (real-schema DB): the ENTIRE Stage C
    // unit vanished — no artifact, no commit, no candidate, no router
    // pi_artifact, no pain_diagnosis, no 'succeeded' task or run. The
    // earlier stages DID commit independently (production-faithful: each
    // stage finalizes in its own transaction).
    const taskId = recFail.newTaskId;
    const routerTask = `diag_router-${taskId}`;
    const stageIds = [taskId, `diag_rootcause-${taskId}`, `diag_distiller-${taskId}`, routerTask];
    const wsDb = path.join(expRoot, 'workspaces', recFail.workspaceName, '.pd', 'state.db');
    {
      const db = new Database(wsDb, { readonly: true });
      try {
        expect(db.prepare('SELECT COUNT(*) AS c FROM artifacts WHERE task_id = ?').get(routerTask).c).toBe(0);
        expect(db.prepare('SELECT COUNT(*) AS c FROM commits WHERE task_id = ?').get(routerTask).c).toBe(0);
        expect(db.prepare('SELECT COUNT(*) AS c FROM principle_candidates WHERE task_id IN (?,?,?,?)').get(...stageIds).c).toBe(0);
        expect(db.prepare('SELECT COUNT(*) AS c FROM pi_artifacts WHERE source_task_id = ?').get(routerTask).c).toBe(0);
        expect(db.prepare('SELECT COUNT(*) AS c FROM pain_diagnoses WHERE task_id = ?').get(taskId).c).toBe(0);
        expect(db.prepare('SELECT COUNT(*) AS c FROM runs WHERE task_id IN (?,?) AND execution_status = \'succeeded\'').get(taskId, routerTask).c).toBe(0);
        // Exactly one recorded FAILED attempt — the anomaly is observable.
        expect(db.prepare('SELECT COUNT(*) AS c FROM runs WHERE task_id = ? AND execution_status = \'failed\'').get(routerTask).c).toBe(1);
        // Prior stages committed independently and stay intact.
        for (const st of [`diag_rootcause-${taskId}`, `diag_distiller-${taskId}`]) {
          expect(db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(st).status).toBe('succeeded');
          expect(db.prepare('SELECT COUNT(*) AS c FROM pi_artifacts WHERE source_task_id = ?').get(st).c).toBe(1);
        }
      } finally { db.close(); }
    }

    // Retry (control removed): the unit resumes its task and commits
    // cleanly — exactly ONE artifact/commit/candidate, no duplicates.
    fs.rmSync(controlPath);
    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
      ['--config', configPath, '--run-id', txRunId, '--parallel', '1']), `lab:run (tx-${stage} retry)`);
    const recDone = readJson(recPath);
    expect(recDone.status).toBe('done');
    expect(recDone.verification.ok).toBe(true);
    expect(recDone.newTaskId).toBe(taskId);
    expect(recDone.resumedFromTaskId).toBe(taskId);
    verifyPersistedCommit(recDone, { candidateStatus: 'consumed' });
    {
      const db = new Database(wsDb, { readonly: true });
      try {
        expect(db.prepare('SELECT COUNT(*) AS c FROM commits WHERE task_id = ?').get(routerTask).c).toBe(1);
        expect(db.prepare('SELECT execution_status, attempt_number FROM runs WHERE task_id = ? ORDER BY attempt_number')
          .all(routerTask)).toEqual([
            { execution_status: 'failed', attempt_number: 1 },
            { execution_status: 'succeeded', attempt_number: 2 },
          ]);
      } finally { db.close(); }
    }
  }, 600_000);

  it('candidate persistence is required: a chain that verifies with ZERO candidates classifies incomplete — never done-* (E2E through real orchestration)', () => {
    // `skipCandidatesArms` makes the fixture's commit unit publish artifact +
    // commit but ZERO candidates — a persistence anomaly the current chain
    // could only produce through a defect. The harness must NOT certify it.
    // Scenario A: plain missing candidates on s2.base → incomplete.
    const incRunA = 'smoke-run-inc-a';
    const controlPath = path.join(expRoot, 'workspaces', 't5-fixture-control.json');
    writeJson(controlPath, { candidateAnomalyArms: [{ marker: 'smoke-s2', arm: BASELINE_ARM, mode: 'none' }] });
    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
      ['--config', configPath, '--run-id', incRunA, '--parallel', '1']), 'lab:run (missing-candidate anomaly)');
    const recA = readJson(path.join(expRoot, 'runs', incRunA, 'records', `smoke-s2.${BASELINE_ARM}.json`));
    expect(recA.status).toBe('incomplete');
    expect(recA.verification.ok).toBe(false);
    expect(recA.verification.checks.candidatesPresent).toBe(false);
    expect(recA.verification.checks.candidatesComplete).toBe(false);
    expect(recA.verification.checks.routerTaskSucceeded).toBe(true);
    expect(recA.verification.legitimateTerminal).toBeNull();

    // Scenario B: ALL-defer recommendations still certify nothing without
    // candidates — defer cannot rescue the anomaly into done-deferred.
    const incRunB = 'smoke-run-inc-b';
    writeJson(controlPath, {
      deferArms: [{ marker: 'smoke-s2', arm: BASELINE_ARM }],
      candidateAnomalyArms: [{ marker: 'smoke-s2', arm: BASELINE_ARM, mode: 'none' }],
    });
    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
      ['--config', configPath, '--run-id', incRunB, '--parallel', '1']), 'lab:run (defer + missing-candidate anomaly)');
    const recB = readJson(path.join(expRoot, 'runs', incRunB, 'records', `smoke-s2.${BASELINE_ARM}.json`));
    expect(recB.status).toBe('incomplete');
    expect(recB.verification.ok).toBe(false);
    expect(recB.verification.legitimateTerminal).toBeNull();
    fs.rmSync(controlPath);

    // Sanity: the OTHER units in run A completed normally — the anomaly
    // gating is per-unit, not a global failure.
    const okRec = readJson(path.join(expRoot, 'runs', incRunA, 'records', `smoke-s1.${BASELINE_ARM}.json`));
    expect(okRec.status).toBe('done');
  }, 600_000);

  it('candidate completeness is verified 1:1 — partial, duplicated and mis-linked candidate sets classify incomplete (E2E through REAL ab-grid/ab-run orchestration)', () => {
    // PRI-1256 r4-C2: drive every (recommendations -> persisted candidates)
    // cell of the required matrix through the real pipeline. The fixture
    // emits 3 recommendations (recommendationCountArms) and, when armed, a
    // candidateAnomalyArms mode perturbs ONLY the persisted rows — the
    // committed artifact still carries all 3 recommendations.
    const controlPath = path.join(expRoot, 'workspaces', 't5-fixture-control.json');
    const recFile = (runId) => path.join(expRoot, 'runs', runId, 'records', `smoke-s1.${BASELINE_ARM}.json`);
    const count3 = { marker: 'smoke-s1', arm: BASELINE_ARM, count: 3 };
    const anom = (mode) => ({ marker: 'smoke-s1', arm: BASELINE_ARM, mode });
    const scenarios = [
      // 3 recommendations -> 3 correctly-linked candidates: done.
      ['smoke-run-cc-33', { recommendationCountArms: [count3] }, 'done', true],
      // 3 -> 2 / 1 / 0 persisted candidates: incomplete.
      ['smoke-run-cc-32', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('missing-tail')] }, 'incomplete', false],
      ['smoke-run-cc-31', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('only-first')] }, 'incomplete', false],
      ['smoke-run-cc-30', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('none')] }, 'incomplete', false],
      // 3 -> 3 rows but duplicated linkage / wrong linkage: incomplete.
      ['smoke-run-cc-dup', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('duplicate-link')] }, 'incomplete', false],
      ['smoke-run-cc-bad', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('wrong-link')] }, 'incomplete', false],
      // P2-01 (r5): ownership / dual-write / content-tampering anomalies —
      // every anchor correct EXCEPT the one under test: incomplete.
      ['smoke-run-cc-task', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('wrong-task')] }, 'incomplete', false],
      ['smoke-run-cc-pi', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('divergent-pi')] }, 'incomplete', false],
      ['smoke-run-cc-tamp', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('tampered-rec')] }, 'incomplete', false],
      // P2-02 (r6): an EXTRA candidate whose task_id alone escapes the four
      // stage ids — the widened task_id|artifact_id|source_run_id query must
      // still surface it to linkage verification: incomplete.
      ['smoke-run-cc-extra', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('extra-foreign-task-candidate')] }, 'incomplete', false],
      // P2-02 (r6): fully unrelated experiment residue in the same state.db
      // must NOT leak into this unit's verification: done.
      ['smoke-run-cc-hist', { recommendationCountArms: [count3], candidateAnomalyArms: [anom('unrelated-history')] }, 'done', true],
      // all-defer + complete candidates: done-deferred (legitimate).
      ['smoke-run-cc-def', { recommendationCountArms: [count3], deferArms: [{ marker: 'smoke-s1', arm: BASELINE_ARM }] }, 'done-deferred', true],
      // admission refused + complete candidates: done-admission-refused.
      ['smoke-run-cc-refc', { recommendationCountArms: [count3], refuseAdmissionArms: [{ marker: 'smoke-s1', arm: BASELINE_ARM }] }, 'done-admission-refused', true],
      // admission refused + INCOMPLETE candidates: incomplete (refusal
      // can never bypass the persistence-integrity check).
      ['smoke-run-cc-refi', { recommendationCountArms: [count3], refuseAdmissionArms: [{ marker: 'smoke-s1', arm: BASELINE_ARM }], candidateAnomalyArms: [anom('missing-tail')] }, 'incomplete', false],
    ];
    try {
      for (const [runId, control, expected, complete] of scenarios) {
        writeJson(controlPath, control);
        expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
          ['--config', configPath, '--run-id', runId, '--parallel', '1']), `lab:run ${runId}`);
        const rec = readJson(recFile(runId));
        expect(rec.status, `${runId} status`).toBe(expected);
        expect(rec.verification.checks.candidatesComplete, `${runId} completeness`).toBe(complete);
        if (expected === 'incomplete') {
          expect(rec.verification.ok).toBe(false);
          expect(rec.verification.legitimateTerminal).toBeNull();
          expect(rec.verification.checks.routerTaskSucceeded).toBe(true);
          expect(rec.verification.candidateProblems?.length ?? 0).toBeGreaterThan(0);
        } else if (expected === 'done-admission-refused') {
          expect(rec.verification.legitimateTerminal).toBe('admission-refused');
          expect(rec.admissionRefused).not.toBeNull();
        } else if (expected === 'done-deferred') {
          expect(rec.verification.ok).toBe(true);
          expect(rec.verification.legitimateTerminal).toBe('deferred');
        } else {
          expect(rec.verification.ok).toBe(true);
        }
        if (runId === 'smoke-run-cc-extra') {
          // The widened query must actually SURFACE the foreign-task extra
          // candidate (artifact_id + source_run_id anchors match) so linkage
          // verification can reject it — prove it was read, not just that
          // the status flipped.
          expect(rec.artifacts.candidates.some((c) => c.candidate_id.endsWith('-extra'))).toBe(true);
          expect(rec.verification.candidateProblems.join(' ')).toContain('extra');
        }
        if (runId === 'smoke-run-cc-hist') {
          // Unrelated history must NOT have been pulled into this unit.
          expect(rec.artifacts.candidates.some((c) => c.candidate_id.includes('foreign'))).toBe(false);
        }
      }
    } finally { fs.rmSync(controlPath, { force: true }); }
  }, 900_000);

  it('a current config cannot forge the identity of an existing run (manifest identity gate)', () => {
    const gridPath = path.join(expRoot, 'runs', RUN_ID, 'grid-manifest.json');
    const gridBefore = fs.readFileSync(gridPath);
    const grid = readJson(gridPath);
    grid.configSha256 = '0'.repeat(64);
    writeJson(gridPath, grid);
    const res = runEntry('experiment/prompt-v2/scripts/ab/ab-metrics.mjs', ['--config', configPath, '--run-id', RUN_ID]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('configSha256');
    fs.writeFileSync(gridPath, gridBefore);
    expectOk(runEntry('experiment/prompt-v2/scripts/ab/ab-metrics.mjs', ['--config', configPath, '--run-id', RUN_ID]), 'lab:metrics after identity restore');
  }, 180_000);
  it('lab:run blocks a pair whose actual fixture request evidence differs, retaining the failed records', () => {
    const controlPath = path.join(expRoot, 'workspaces', 't5-fixture-control.json');
    const prior = fs.existsSync(controlPath) ? fs.readFileSync(controlPath) : null;
    const driftRun = 'smoke-evidence-drift';
    try {
      writeJson(controlPath, { evidenceDriftArms: [{ marker: 'smoke-s1', arm: CANDIDATE_ARM }] });
      const result = runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
        ['--config', configPath, '--run-id', driftRun, '--parallel', '2']);
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain('SHARED_EVIDENCE_MISMATCH');
      const runRoot = path.join(expRoot, 'runs', driftRun);
      expect(readJson(path.join(runRoot, 'grid-manifest.json')).ok).toBe(false);
      const pair = [BASELINE_ARM, CANDIDATE_ARM].map((arm) =>
        readJson(path.join(runRoot, 'records', `smoke-s1.${arm}.json`)));
      expect(pair[0].fourWayDigests.sharedEvidenceDigest).not.toBe(pair[1].fourWayDigests.sharedEvidenceDigest);
      for (const record of pair) {
        expect(record.sharedEvidenceParity).toBe('MISMATCH');
        expect(record.status).toBe('failed');
        expect(record.errorCategory).toBe('shared_evidence_parity_failed');
      }
    } finally {
      if (prior !== null) fs.writeFileSync(controlPath, prior);
      else fs.rmSync(controlPath, { force: true });
    }
  }, 180_000);

  it('lab:run accepts formal pipeline-only qualification and rejects stale expectedVersion before creating runs', () => {
    const beforeConfig = fs.readFileSync(configPath);
    const cfg = JSON.parse(beforeConfig);
    const datasetPath = cfg.dataset.file;
    const beforeDataset = fs.readFileSync(datasetPath);
    const controlPath = path.join(expRoot, 'workspaces', 't5-fixture-control.json');
    const prior = fs.existsSync(controlPath) ? fs.readFileSync(controlPath) : null;
    try {
      const doc = JSON.parse(beforeDataset);
      doc.datasetVersion = 'synthetic-v2';
      writeJson(datasetPath, doc);
      cfg.dataset.sha256 = sha256Buf(fs.readFileSync(datasetPath));
      cfg.dataset.expectedVersion = 'synthetic-stale';
      cfg.requiredPaths = ['PIPELINE_REPLAY'];
      cfg.qualification = { status: 'EXPLORATORY_ONLY', qualificationScope: 'PIPELINE_ONLY_EXPLORATORY', requiredPaths: ['PIPELINE_REPLAY'] };
      writeJson(configPath, cfg);
      const staleRun = 'smoke-stale-dataset';
      const stale = runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
        ['--config', configPath, '--run-id', staleRun]);
      expect(stale.status).not.toBe(0);
      expect(stale.stdout + stale.stderr).toContain('STALE_DATASET_VERSION');
      expect(fs.existsSync(path.join(expRoot, 'runs', staleRun))).toBe(false);
      cfg.dataset.expectedVersion = 'synthetic-v2';
      writeJson(configPath, cfg);
      writeJson(controlPath, {});
      const qualified = runEntry('experiment/prompt-v2/scripts/ab/ab-grid.mjs',
        ['--config', configPath, '--run-id', 'smoke-qualified-pipeline', '--parallel', '2']);
      expect(qualified.status, qualified.stdout + qualified.stderr).toBe(0);
      expect(qualified.stdout).toContain('GRID OK');
    } finally {
      fs.writeFileSync(configPath, beforeConfig);
      fs.writeFileSync(datasetPath, beforeDataset);
      if (prior !== null) fs.writeFileSync(controlPath, prior);
      else fs.rmSync(controlPath, { force: true });
    }
  }, 180_000);

});
