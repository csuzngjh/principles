/**
 * PD-SPEC-001 round 2 — Experiment A: Dreamer standalone PAIRED A/B (SPEC §7.2).
 *
 * Design: the ONLY experiment variable is the Dreamer systemPrompt (V2 control
 * vs V2.1 treatment). Everything upstream of Dreamer must therefore be
 * BYTE-IDENTICAL across arms:
 *
 *   upstream phase (control arm dist, v2c — diagnostician prompts are identical
 *   in both arms by fingerprint proof):
 *     per sample: fresh workspace → pd pain record → pd diagnose run
 *     (Stage A/B/C + intake). If the admission gate refuses all candidates,
 *     the sample has NO Dreamer input → recorded as not-applicable (SPEC §4.4
 *     legitimate terminal state; never fabricated, never replaced with
 *     synthetic input).
 *
 *   paired phase (per sample × rep × arm):
 *     restore the post-diagnosis upstream workspace (state.db + wal/shm +
 *     trajectory + memory; config re-derived for the new path) into a
 *     per-(sample, rep, arm) workspace → run the formation loop (dreamer →
 *     philosopher → scribe round-robin) with the ARM's own dist → strict
 *     terminal verification (all formation tasks succeeded + Dreamer artifact
 *     passes DreamerOutputV1Schema from the arm's own dist + chain quiescent).
 *
 * Because the clone starts from the SAME post-diagnosis state, Dreamer's
 * predecessorOutput/contextRefs/taskId set is identical across arms per
 * (sample, rep); the candidate uuids are identical too, so per-chain pairing
 * is exact (sid, rep, candidateId).
 *
 * Reps: dataset.repeatRunPicks (5 representative samples) run 3 reps; every
 * other Dreamer-capable sample runs rep0 only. Reps observe stability — they
 * are NOT independent pain samples.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  bootstrapConfigContext, configArms, armRoles, armWorktree, baselineArmId, candidateArmId,
  experimentRoot, runPd, loadDataset, runDir, plannedArmOrder,
  materializeWorkspace, materializeWorkspaceFiles, childEnv, sha256, sha256File, armWorkspaceDir, assertWorkspaceIsolation,
  deriveExperimentConfig, projectedIngress, preflightChecks, eventSessionOf,
  manifestIdentity, executionIdentity, assertRunIdentity, writeJsonFileSyncAtomic,
} from './ab-lib.mjs';
import { writeFileIfAbsent } from './atomic-file.mjs';
// v0.3 §6.2: canonical budget ledger engine lives in core (shared with the
// pd-cli child); lab-side send authorization is research-send-authorization.mjs.
import { createRequestBudget } from '@principles/core/runtime/request-budget';
import { verifyTimePointWorkspace, forbiddenTimePointTexts } from '../../../../scripts/dev/pd-lab/time-point-workspace.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { Value } = require('@sinclair/typebox/value');

// CORE-10 §9.3: shared request-budget ledger (execution-side controlled via
// PD_LAB_REQUEST_BUDGET_FILE); null when unset (enforcement off).
const requestBudgetRef = process.env.PD_LAB_REQUEST_BUDGET_FILE
  ? createRequestBudget({ ledgerPath: process.env.PD_LAB_REQUEST_BUDGET_FILE, owner: `ab-dreamer-paired:${process.pid}` })
  : null;

// Formation output schemas are validated from EACH ARM'S OWN dist — the arm
// gates its own artifacts (same pattern as round-1 ab-run).
async function loadArmSchemas(worktree) {
  const coreDist = (p) => 'file://' + path.join(worktree, 'packages/principles-core/dist', p).replace(/\\/g, '/');
  const [dreamer, philosopher, scribe] = await Promise.all([
    import(coreDist('runtime/internalization/dreamer-output.js')),
    import(coreDist('runtime/internalization/philosopher-output.js')),
    import(coreDist('runtime/internalization/scribe-output.js')),
  ]);
  return {
    dreamer: dreamer.DreamerOutputV1Schema,
    philosopher: philosopher.PhilosopherOutputV1Schema,
    scribe: scribe.ScribeOutputV1Schema,
  };
}

function parseArgs(argv) {
  const out = { arms: null, maxFormationLoops: 24, samples: null, upstreamCheckpoint: 'diagnose' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--run-id') out.runId = argv[++i];
    else if (a === '--arms') out.arms = argv[++i].split(',');
    else if (a === '--samples') out.samples = argv[++i].split(',');
    else if (a === '--max-formation-loops') out.maxFormationLoops = Number(argv[++i]);
    else if (a === '--upstream-checkpoint') {
      out.upstreamCheckpoint = argv[++i];
      if (!['diagnose', 'dreamer'].includes(out.upstreamCheckpoint)) {
        throw new Error(`--upstream-checkpoint must be 'diagnose' (frozen default: copy after diagnosis) or 'dreamer' (CORE-10 §5.3: seal after Dreamer completes, before Philosopher reads), got ${JSON.stringify(out.upstreamCheckpoint)}`);
      }
    } else if (a === '--config') { ++i; /* consumed by bootstrapConfigContext */ }
    else throw new Error(`unknown arg: ${a}`);
  }
  if (!out.runId) throw new Error('--run-id is required');
  return out;
}

bootstrapConfigContext(process.argv, 'usage: node ab-dreamer-paired.mjs --config <experiment-config.json> --run-id <id> [--samples S1,S2] [--arms <armA>,<armB>] [--max-formation-loops N]');
const args = parseArgs(process.argv);
{
  const configured = configArms();
  if (args.arms && ([...args.arms].sort().join(',') !== [...configured].sort().join(',') || args.arms.length !== 2)) {
    throw new Error(`--arms must be exactly the configured arm pair (${configured.join(',')} in any order)`);
  }
  args.arms = args.arms ?? configured;
}
const baselineArm = baselineArmId();
const candidateArm = candidateArmId();
// PRI-1254 r2 (review 0005): the paired entry drives REAL child processes
// (upstream diagnosis + per-arm formation) — the full generic preflight must
// pass BEFORE any workspace materialization, record write or child spawn.
{
  const pre = preflightChecks();
  if (!pre.ok) {
    console.error('paired preflight failed BEFORE any side effect:');
    for (const c of pre.checks.filter((x) => !x.ok)) console.error(`  - ${c.name}: ${JSON.stringify(c.detail).slice(0, 400)}`);
    process.exit(1);
  }
}
const dataset = loadDataset();
const dir = runDir(args.runId); // validateRunId + create (TECH §4.5)
const recordsDir = path.join(dir, 'records');
fs.mkdirSync(recordsDir, { recursive: true });

// CORE-10 §9.3 (resume identity). The experiment identity this invocation runs
// under comes from the one authority both execution entries share (ab-lib
// executionIdentity), and every persisted record of this run id binds to it.
// A record or manifest written under another registration, dataset, arm build
// or budget is foreign: the WHOLE invocation is refused before the manifest
// is rewritten, a workspace is touched or a single CLI call is made — an
// earlier result can never be reused under a changed experiment.
const identity = manifestIdentity();
const execIdentity = executionIdentity(requestBudgetRef, identity);
const unitDigestOf = (unit) => sha256(JSON.stringify([unit, execIdentity]));
assertRunIdentity({ runId: args.runId, recordsDir, executionIdentity: execIdentity, digestOf: unitDigestOf, entry: 'ab-dreamer-paired' });
const manifestPath = path.join(dir, 'paired-manifest.json');

const armSchemas = {};
for (const arm of args.arms) armSchemas[arm] = await loadArmSchemas(armWorktree(arm));

const roles = armRoles();
const manifest = {
  runId: args.runId,
  experiment: 'PD-SPEC-001 round 2 — Experiment A (Dreamer standalone paired A/B)',
  startedAt: new Date().toISOString(),
  ...identity,
  arms: Object.fromEntries(Object.entries(identity.arms).map(([armId, info]) => [armId, { ...info, role: roles[armId] }])),
  // CORE-10 §5.3: the upstream checkpoint point ('diagnose' = frozen default;
  // 'dreamer' = the E prefix is sealed after Dreamer completes and before
  // Philosopher reads, then split into L=0/L=1 branches).
  upstreamCheckpoint: args.upstreamCheckpoint,
  budget: { upstreamCheckpoint: args.upstreamCheckpoint, ...execIdentity.budget },
  pairing: 'upstream diagnosis runs ONCE per sample in the control arm dist; the post-diagnosis workspace is cloned per (sample, rep, arm) so predecessorOutput/contextRefs/candidate uuids are identical across arms',
  upstream: {}, // prefix key -> { taskId, status, intake, artifactsSha }
};
manifest.updatedAt = new Date().toISOString();
writeJsonFileSyncAtomic(manifestPath, manifest);

// ---------------------------------------------------------------------------
// workspace helpers
// ---------------------------------------------------------------------------

const upShard = (sid,rep) => 'up-' + sha256(JSON.stringify([args.runId,sid,rep])).slice(0,32);
const cloneShard = (sid,rep,arm) => 'clone-' + sha256(JSON.stringify([args.runId,sid,rep,arm])).slice(0,32);

const prefixKey = (sid,rep) => rep === 0 ? sid : sid + '@repeat-' + rep;
function prefixFolder(sid,rep) {
  const folder = path.join(experimentRoot(),'upstream-snapshots',args.runId,'rep-'+rep,sid);
  assertWorkspaceIsolation(folder,{phase:'paired:prefix'});
  return folder;
}

// --- Complete upstream seal (CORE-10 §5.3) ----------------------------------
// Everything the arm runtime can read as upstream state is sealed: every
// table of every database, memory, and any other file. Only harness
// bookkeeping is exempt and nothing else is. A pair is valid only while the
// sealed stage AND both clones hold exactly the sealed content, so two arms
// that received different upstream information can never be accepted as a
// strict pair.
const HARNESS_FILES = new Set([
  '.pd/config.yaml', // re-derived for each clone path
  '.materialize-provenance.json', // harness file-identity bookkeeping
  'unit-task.json',
  'fixture-requests.jsonl', // the fixture CLI's own request log (synthetic world)
]);
const isHarnessFile = (rel) => HARNESS_FILES.has(rel) || rel.endsWith('.lock') || rel.endsWith('-shm');

function listWorkspaceFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) continue; // never follow a link out of the workspace
      if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  walk(root, '');
  return out.sort();
}

// Logical digest of every table in a SQLite file: identical content yields an
// identical digest whatever the WAL/shm sidecar state. null when the file is
// not a readable database (the caller then hashes its bytes).
function logicalDatabaseDigest(file) {
  let db;
  try { db = new Database(file, { readonly: true, fileMustExist: true }); } catch { return null; }
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name);
    const perTable = {};
    for (const table of tables) {
      const quoted = `"${table.replace(/"/g, '""')}"`;
      let rows;
      try { rows = db.prepare(`SELECT * FROM ${quoted} ORDER BY rowid`).all(); } catch { rows = db.prepare(`SELECT * FROM ${quoted}`).all(); } // WITHOUT ROWID
      perTable[table] = sha256(JSON.stringify(rows, (_, value) => (typeof value === 'bigint' ? `${value}n` : value)));
    }
    return sha256(JSON.stringify(perTable));
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* best effort */ }
  }
}

/** Digest of exactly `paths` inside `folder`: databases logically, other files by bytes. */
function contentDigest(folder, paths) {
  const entries = {};
  for (const rel of paths) {
    const file = path.join(folder, rel);
    if (!fs.existsSync(file)) { entries[rel] = 'MISSING'; continue; }
    entries[rel] = rel.endsWith('.db') ? (logicalDatabaseDigest(file) ?? `bytes:${sha256File(file)}`) : `bytes:${sha256File(file)}`;
  }
  return { entries, digest: sha256(JSON.stringify(entries)) };
}

// What a clone binds to: the E-prefix rows (candidates, tasks, runs,
// artifacts), the COMPLETE sealed upstream content, the seeded candidate set
// and the unit — written once at seal time and recomputed at restore time.
const cloneBindingDigest = (prefix, seededIds, sample, rep) => sha256(JSON.stringify([
  prefix.pairingDigest, prefix.contentDigest, seededIds, sample, manifest.datasetSha256, args.runId, rep,
]));

function snapshotUpstream(sid,rep) {
  const src = armWorkspaceDir(baselineArm, upShard(sid,rep));
  const stage = prefixFolder(sid,rep);
  fs.mkdirSync(path.dirname(stage),{recursive:true});
  fs.mkdirSync(stage); // never replace a frozen or interrupted snapshot
  const files = listWorkspaceFiles(src).filter((rel) => !isHarnessFile(rel));
  for (const rel of files) {
    const target = path.join(stage, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(src, rel), target);
  }
  // Copy fidelity: the seal must equal the upstream workspace it seals.
  const content = contentDigest(stage, files);
  if (content.digest !== contentDigest(src, files).digest) {
    throw new Error(`SEAL_COPY_MISMATCH: the sealed prefix does not equal the upstream workspace (${sid} rep ${rep}) [nextAction: seal again from a quiescent upstream]`);
  }
  return { ...inspectPrefix(stage), snapshot: { files, entries: content.entries, contentDigest: content.digest } };
}

function inspectPrefix(stage) {
  const db = new Database(path.join(stage, '.pd', 'state.db'), { readonly: true });
  try {
    const arts = db.prepare("SELECT artifact_id, source_task_id, artifact_kind, content_json FROM pi_artifacts WHERE source_task_id LIKE 'diag_%' ORDER BY artifact_id").all();
    const result = { stage, artifactsSha: sha256(JSON.stringify(arts)), artifactCount: arts.length };
    // CORE-10 §5.3 (dreamer checkpoint): the sealed E prefix's own evidence —
    // dreamer formation artifacts + the ordered candidate identity set. The
    // digest covers BOTH so a clone restored against a different upstream
    // generation (candidates reordered, dreamer output rewritten) is
    // detectable — a pseudo-pair must be refused, never silently paired.
    const cands = db.prepare('SELECT candidate_id FROM principle_candidates ORDER BY candidate_id').all();
    const dreamerArts = db.prepare("SELECT artifact_id, source_task_id, artifact_kind, content_json FROM pi_artifacts WHERE source_task_id LIKE 'dreamer-%' ORDER BY artifact_id").all();
    result.candidateIds = cands.map((c) => c.candidate_id);
    result.dreamerArtifactsSha = sha256(JSON.stringify(dreamerArts));
    result.pairingDigest = sha256(JSON.stringify({
      artifactsSha: result.artifactsSha,
      dreamerArtifactsSha: result.dreamerArtifactsSha,
      candidateIds: result.candidateIds,
      candidates: db.prepare('SELECT * FROM principle_candidates ORDER BY rowid').all(),
      tasks: db.prepare('SELECT * FROM tasks ORDER BY task_id').all(),
      runs: db.prepare('SELECT * FROM runs ORDER BY rowid').all(),
      artifacts: db.prepare('SELECT * FROM pi_artifacts ORDER BY artifact_id').all(),
      checkpoint: args.upstreamCheckpoint,
    }));
    return result;
  } finally { db.close(); }
}

function restoreClone(stage, snapshot, arm, sid, rep) {
  const ws = armWorkspaceDir(arm, cloneShard(sid, rep, arm));
  assertWorkspaceIsolation(ws, {phase:'paired:pre-reset'});
  if (fs.existsSync(ws)) throw new Error('PAIRED_WORKSPACE_OCCUPIED: preserve evidence and use a new run id');
  // Exactly the sealed content, nothing else.
  for (const rel of snapshot.files) {
    const target = path.join(ws, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(stage, rel), target);
  }
  // PRI-1254 r2 (review 0004): the clone must ALSO install the arm's declared
  // workspaceFiles — a clone that skips them silently drops the declared
  // intervention inputs (same digest/escape/symlink fences as materialize).
  const installed = materializeWorkspaceFiles(arm, ws).map((f) => String(f.target).split(path.sep).join('/'));
  // A declared intervention input may not overwrite a sealed upstream input:
  // that would be a second, undeclared experiment variable in a strict pair.
  const overlap = installed.filter((rel) => snapshot.files.includes(rel));
  if (overlap.length > 0) {
    throw new Error(`PAIRING_INPUT_OVERLAP: declared workspace file(s) replace sealed upstream input(s): ${overlap.join(', ')} [nextAction: move the intervention input to a path the upstream does not own]`);
  }
  // Config MUST be re-derived for the new workspace path (workspace.default) —
  // done by the caller via deriveExperimentConfig(ws) after restore.
  return { ws, harnessFiles: new Set([...HARNESS_FILES, ...installed]) };
}

// ---------------------------------------------------------------------------
// upstream phase
// ---------------------------------------------------------------------------

function reapExpiredLeases(ws, taskId, nowIso) {
  const db = new Database(path.join(ws, '.pd', 'state.db'));
  try {
    const info = db.prepare(
      `UPDATE tasks SET status = 'retry_wait', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE task_id IN (?,?,?,?) AND status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
    ).run(nowIso, taskId, `diag_rootcause-${taskId}`, `diag_distiller-${taskId}`, `diag_router-${taskId}`, nowIso);
    return info.changes;
  } finally { db.close(); }
}

// An interrupted ('running') record is archived before it is rewritten, so the
// earlier attempt stays reviewable — the same attempts/ discipline as ab-run.
function archiveAttempt(recordPath, record) {
  const history = path.join(dir,'attempts');
  fs.mkdirSync(history,{recursive:true});
  fs.appendFileSync(path.join(history,path.basename(recordPath)+'.jsonl'),JSON.stringify(record)+'\n');
}

async function runUpstream(sample,rep) {
  const sid = sample.experimentPainId;
  const unit = {kind:'paired-upstream', runId:args.runId, sampleId:sid, rep, checkpoint:args.upstreamCheckpoint};
  const upPath = path.join(recordsDir, prefixKey(sid,rep)+'.upstream.json');
  let prior = null;
  if (fs.existsSync(upPath)) { try { prior = JSON.parse(fs.readFileSync(upPath,'utf8')); } catch { prior = null; } }
  // The identity of every persisted record was verified invocation-wide, so a
  // terminal record here belongs to THIS experiment and may be reused.
  if (prior && prior.status && prior.status !== 'running') return prior;
  if (prior) archiveAttempt(upPath, prior);

  const record = {
    experimentPainId: sid, rep, status: 'running', steps: [], startedAt: new Date().toISOString(),
    unit, unitDigest: unitDigestOf(unit), executionIdentity: execIdentity,
  };
  const save = () => fs.writeFileSync(upPath, JSON.stringify(record, null, 2) + '\n', 'utf8');
  const stop = (category, reason, nextAction) => {
    Object.assign(record, {status:'upstream-failed',errorCategory:category,error:reason,nextAction,finishedAt:new Date().toISOString()});
    save();
    return record;
  };

  // Fresh upstream workspace per sample (fail on collision — shard isolation).
  // The upstream phase runs in the BASELINE arm's dist (roles from config).
  const ws = armWorkspaceDir(baselineArm, upShard(sid,rep));
  assertWorkspaceIsolation(ws, {phase:'paired:pre-reset'});
  if (fs.existsSync(ws)) throw new Error('PAIRED_WORKSPACE_OCCUPIED: preserve evidence and use a new run id');
  // CORE-10 §4.3 (T04): a time-point sample gets the per-event view visible at
  // its cutoff, verified from the workspace's own read boundary BEFORE any
  // CLI call. A sample that cannot be isolated is refused: retrospective
  // analysis only, never a prospective run.
  const eventSession = eventSessionOf(sample);
  try {
    materializeWorkspace(baselineArm, { shardId: upShard(sid,rep), timePoint: sample.timePoint ?? null, eventSession });
  } catch (err) {
    if (err?.code !== 'TIME_POINT_ISOLATION_IMPOSSIBLE') throw err;
    return stop('time_point_isolation_impossible', err.message,
      'the sample cannot be placed at its time point — keep it to retrospective analysis, do not run it prospectively');
  }
  if (sample.timePoint) {
    const forbiddenTexts = forbiddenTimePointTexts(sample.timePoint);
    const isolation = verifyTimePointWorkspace({workspace: ws, cutoff: sample.timePoint.cutoff, forbiddenTexts, eventSession});
    record.workspaceIsolation = {cutoff: sample.timePoint.cutoff, forbiddenTexts: forbiddenTexts.length, ...isolation};
    if (!isolation.ok) {
      return stop('time_point_isolation_violated',
        'the upstream workspace holds information from after the cutoff: ' + isolation.problems.slice(0, 5).join('; '),
        'the sample saw later information — exclude it from the prospective analysis and investigate the snapshot');
    }
  }

  // TECH §7 ingress contract (shared buildIngressArgs): score not confidence,
  // reason<=500 with truncation recorded, host by host_kind evidence, and a
  // session binding failure is a SAMPLE failure — never an auto-unbound
  // re-record (input category must not change).
  const { argv: recArgs, evidence } = projectedIngress(sample);
  record.ingress = evidence;
  if (evidence.faithfulness.tailNotRepresentable || evidence.faithfulness.unsupportedFields.length) {
    return stop('ingress_input_not_faithful','historical input cannot be represented');
  }
  // PRI-1254 r2 (review P1-02): session-bound + unexpressible host → refuse
  // BEFORE any CLI invocation (no write, no openclaw default, no re-record).
  if (evidence.hostDecision?.failClosed === true) {
    record.ingressMode = 'ingress_host_unresolvable';
    record.status = 'upstream-failed';
    record.errorCategory = 'ingress_host_unresolvable';
    record.finishedAt = new Date().toISOString();
    record.steps.push({ step: 'ingress-host-unresolvable', at: new Date().toISOString(), basis: evidence.hostDecision.basis });
    save();
    return record;
  }
  if (requestBudgetRef && !requestBudgetRef.claim({purpose:'paired-ingress:'+sid}).ok) return stop('budget_exhausted','REQUEST_BUDGET_EXHAUSTED');
  let ingress = await runPd(baselineArm, recArgs, { shardId: upShard(sid,rep) });
  if (ingress.code !== 0 && /session_not_found|sentinel/i.test(ingress.stdout + ingress.stderr)) {
    record.ingress.bindingFailure = { reason: 'session_not_found|sentinel', stdoutTail: ingress.stdout.slice(-1500) };
    record.ingressMode = 'ingress_binding_failed';
    record.status = 'upstream-failed';
    record.errorCategory = 'ingress_binding_failed';
    record.finishedAt = new Date().toISOString();
    record.steps.push({ step: 'ingress-binding-failed', at: new Date().toISOString(), code: ingress.code });
    save();
    return record;
  } else {
    record.ingressMode = evidence.ingressMode;
  }
  record.steps.push({ step: 'ingress', at: new Date().toISOString(), mode: record.ingressMode, code: ingress.code, stdoutTail: ingress.stdout.slice(-2000) });
  save();
  let newTaskId = null;
  try {
    const j = JSON.parse(ingress.stdout.slice(ingress.stdout.indexOf('{')));
    newTaskId = j.taskId ?? j.task_id ?? (j.pain ? j.pain.taskId : null) ?? (j.diagnosis ? j.diagnosis.taskId : null);
  } catch { /* tail retained */ }
  if (ingress.code !== 0 || !newTaskId) {
    record.status = 'upstream-failed';
    record.errorCategory = 'ingress_failed';
    record.finishedAt = new Date().toISOString();
    save();
    return record;
  }
  record.taskId = newTaskId;

  reapExpiredLeases(ws, newTaskId, new Date().toISOString());
  if (requestBudgetRef && !requestBudgetRef.claim({purpose:'paired-diagnose:'+sid}).ok) return stop('budget_exhausted','REQUEST_BUDGET_EXHAUSTED');
  const diag = await runPd(baselineArm, ['diagnose', 'run', '--task-id', newTaskId], { timeoutMs: 3 * 60 * 60_000, shardId: upShard(sid,rep) });
  record.steps.push({ step: 'diagnose-run', at: new Date().toISOString(), code: diag.code, stdoutTail: diag.stdout.slice(-4000) });
  save();

  const intake = (() => { try { return JSON.parse(diag.stdout).intake; } catch { return null; } })();
  const intakeCandidates = intake?.candidates ?? [];
  // Intake statuses: 'dreamer_seeded' = admitted with a seeded dreamer task
  // (formation will run); 'consumed' = consumed without formation; 'intake_failed'
  // = admission-gate refusal (SPEC §4.4 legitimate terminal state).
  const dreamerSeededIds = [...new Set(intakeCandidates.filter((c) => c.status === 'dreamer_seeded').map((c) => c.candidateId))];
  const hasDreamerInput = dreamerSeededIds.length > 0;
  record.intake = { candidates: intakeCandidates.length, dreamerSeeded: dreamerSeededIds.length, statuses: intakeCandidates.map((c) => c.status) };

  const dbPath = path.join(ws, '.pd', 'state.db');
  const routerStatus = new Database(dbPath, { readonly: true });
  const router = routerStatus.prepare('SELECT status FROM tasks WHERE task_id = ?').get(`diag_router-${newTaskId}`);
  routerStatus.close();

  if (hasDreamerInput && (diag.code === 0 || /"status":\s*"succeeded"/.test(diag.stdout)) && router?.status === 'succeeded') {
    // CORE-10 §5.3 (--upstream-checkpoint dreamer): seal the E prefix — run
    // Dreamer to terminal in the upstream workspace and snapshot BEFORE any
    // Philosopher/Scribe task exists. The seal check is mechanical: zero
    // late-stage tasks in the DB at snapshot time; a violation refuses the
    // sample (the prefix was NOT sealed, so the mechanism comparison would
    // be contaminated).
    if (args.upstreamCheckpoint === 'dreamer') {
      const seal = await sealDreamerPhase(ws, dreamerSeededIds, record);
      if (!seal.ok) {
        record.status = 'upstream-failed';
        record.errorCategory = seal.reasonCode;
        record.error = seal.error;
        record.finishedAt = new Date().toISOString();
        save();
        return record;
      }
    }
    // CORE-10 §4.3 (T04): the prefix that is about to be sealed must hold
    // nothing from after the cutoff — verified on the upstream workspace
    // itself, so a contaminated prefix can never become a pair's common input.
    if (sample.timePoint) {
      const isolation = verifyTimePointWorkspace({workspace: ws, cutoff: sample.timePoint.cutoff,
        forbiddenTexts: forbiddenTimePointTexts(sample.timePoint), phase: 'after-run'});
      record.workspaceIsolationAfterRun = isolation;
      if (!isolation.ok) {
        record.status = 'upstream-failed';
        record.errorCategory = 'time_point_isolation_violated';
        record.error = 'the upstream run pulled information from after the cutoff into the prefix: ' + isolation.problems.slice(0, 5).join('; ');
        record.nextAction = 'the prefix is contaminated — exclude the sample from the prospective analysis and investigate the runtime';
        record.finishedAt = new Date().toISOString();
        save();
        return record;
      }
    }
    const snap = snapshotUpstream(sid,rep);
    record.upstreamSnapshot = { stage: snap.stage, artifactsSha: snap.artifactsSha, artifactCount: snap.artifactCount };
    record.snapshot = snap.snapshot; // every sealed upstream input and its digest
    record.dreamerSeededCandidateIds = dreamerSeededIds;
    record.prefixDigest = cloneBindingDigest({ pairingDigest: snap.pairingDigest, contentDigest: snap.snapshot.contentDigest }, dreamerSeededIds, sample, rep);
    if (args.upstreamCheckpoint === 'dreamer') {
      record.checkpoint = {
        stage: 'dreamer',
        sealedBeforeLateStages: true,
        dreamerSealedCandidateIds: dreamerSeededIds,
        dreamerArtifactsSha: snap.dreamerArtifactsSha,
        pairingDigest: snap.pairingDigest,
      };
    }
    record.status = 'admitted';
  } else if (intakeCandidates.length > 0 && !hasDreamerInput) {
    record.status = 'no-dreamer-input'; // SPEC §4.4: legitimate terminal state
  } else {
    record.status = 'upstream-failed';
    record.errorCategory = diag.code !== 0 ? 'diagnose_failed' : 'router_not_succeeded';
  }
  record.finishedAt = new Date().toISOString();
  save();
  return record;
}

// ---------------------------------------------------------------------------
// paired phase
// ---------------------------------------------------------------------------

/**
 * CORE-10 §5.3 (--upstream-checkpoint dreamer): run Dreamer to terminal in
 * the upstream workspace and verify the seal — when the phase ends, NO
 * philosopher/scribe task may have consumed the prefix (they would have read
 * the un-sealed state). Mechanical pre-write check on the DB.
 *
 * Production intake seeds the FULL formation chain upfront (dreamer,
 * philosopher, scribe — all 'pending'), so the seal invariant is "no
 * late-stage task has STARTED and no philosopher/scribe run/artifact row
 * exists", not "no late-stage rows exist".
 */
async function sealDreamerPhase(ws, dreamerSeededIds, record) {
  const dreamerLoopLog = [];
  const liveDreamer = () => {
    const db = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true });
    try {
      const like = dreamerSeededIds.map(() => 'task_id LIKE ?').join(' OR ');
      return db.prepare(`SELECT count(*) AS c FROM tasks WHERE task_kind = 'dreamer' AND status IN ('pending','leased','running','retry_wait') AND (${like})`).all(...dreamerSeededIds.map((id) => `%${id}%`))[0].c;
    } finally { db.close(); }
  };
  const lateStageConsumption = () => {
    const db = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true });
    try {
      const params = dreamerSeededIds.map((id) => `%${id}%`);
      const like = (col) => dreamerSeededIds.map(() => `${col} LIKE ?`).join(' OR ');
      return {
        started: db.prepare(`SELECT count(*) AS c FROM tasks WHERE task_kind IN ('philosopher','scribe') AND status <> 'pending' AND (${like('task_id')})`).all(...params)[0].c,
        runs: db.prepare(`SELECT count(*) AS c FROM runs WHERE (task_id LIKE 'philosopher-%' OR task_id LIKE 'scribe-%') AND (${like('task_id')})`).all(...params)[0].c,
        artifacts: db.prepare(`SELECT count(*) AS c FROM pi_artifacts WHERE (source_task_id LIKE 'philosopher-%' OR source_task_id LIKE 'scribe-%') AND (${like('source_task_id')})`).all(...params)[0].c,
      };
    } finally { db.close(); }
  };
  const preSeal = lateStageConsumption();
  if (preSeal.started > 0 || preSeal.runs > 0 || preSeal.artifacts > 0) {
    return { ok: false, reasonCode: 'dreamer_seal_violated_late_stage_present', error: `philosopher/scribe already consumed the prefix before the Dreamer seal (started=${preSeal.started}, runs=${preSeal.runs}, artifacts=${preSeal.artifacts})` };
  }
  for (let i = 0; i < args.maxFormationLoops; i++) {
    if (liveDreamer() === 0) break;
    // Budget hook (CORE-10 §9.3): dreamer calls in the upstream are
    // model-facing and charge the shared ledger when configured.
    if (requestBudgetRef) {
      const verdict = requestBudgetRef.claim({ purpose: `paired-upstream-dreamer:${record.experimentPainId}` });
      if (!verdict.ok) {
        return { ok: false, reasonCode: 'budget_exhausted', error: verdict.reasonCode };
      }
    }
    /* eslint-disable-next-line no-await-in-loop */
    const once = await runPd(baselineArm, ['runtime', 'internalization', 'run-once', '--runner', 'dreamer'], { timeoutMs: 30 * 60_000, shardId: upShard(record.experimentPainId,record.rep) });
    let j = null;
    try { j = JSON.parse(once.stdout.slice(once.stdout.indexOf('{'))); } catch { /* raw */ }
    dreamerLoopLog.push({ i, code: once.code, decision: j?.decision ?? 'unknown', reason: j?.reason ?? null });
  }
  const lateAfter = lateStageConsumption();
  if (lateAfter.started > 0 || lateAfter.runs > 0 || lateAfter.artifacts > 0) {
    return { ok: false, reasonCode: 'dreamer_seal_violated_late_stage_present', error: `philosopher/scribe consumed the prefix during the Dreamer seal window (started=${lateAfter.started}, runs=${lateAfter.runs}, artifacts=${lateAfter.artifacts})` };
  }
  if (liveDreamer() > 0) {
    return { ok: false, reasonCode: 'dreamer_seal_budget_exhausted', error: `dreamer tasks still live after ${args.maxFormationLoops} rounds — prefix not sealed` };
  }
  record.steps.push({ step: 'dreamer-seal', at: new Date().toISOString(), rounds: dreamerLoopLog.length, tail: dreamerLoopLog.slice(-6), lateStageStartedAtSeal: lateAfter.started, lateStageRunsAtSeal: lateAfter.runs, lateStageArtifactsAtSeal: lateAfter.artifacts });
  return { ok: true };
}

function collectPairedArtifacts(ws, taskId) {
  const state = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true, fileMustExist: true });
  try {
    const stageIds = [taskId, `diag_rootcause-${taskId}`, `diag_distiller-${taskId}`, `diag_router-${taskId}`];
    const cands = state.prepare('SELECT candidate_id, task_id, status, recommendation_kind, title FROM principle_candidates WHERE task_id IN (?,?,?,?)').all(...stageIds);
    const candIds = cands.map((c) => c.candidate_id);
    let formationTasks = [];
    if (candIds.length > 0) {
      const like = candIds.map(() => 'task_id LIKE ?').join(' OR ');
      formationTasks = state.prepare(`SELECT task_id, task_kind, status, attempt_count, last_error, created_at FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe') AND (${like}) ORDER BY created_at`).all(...candIds.map((id) => `%${id}%`));
    }
    const fmtIds = formationTasks.map((t) => t.task_id);
    const formationArts = fmtIds.length > 0
      ? state.prepare(`SELECT artifact_id, artifact_kind, source_task_id, content_json, created_at FROM pi_artifacts WHERE source_task_id IN (${fmtIds.map(() => '?').join(',')}) ORDER BY created_at`).all(...fmtIds)
      : [];
    const runs = state.prepare('SELECT task_id, execution_status, attempt_number, started_at, ended_at FROM runs WHERE task_id IN (' + [...stageIds, ...fmtIds].map(() => '?').join(',') + ') ORDER BY started_at').all(...stageIds, ...fmtIds);
    return { candidates: cands, formationTasks, formationArtifacts: formationArts, runs };
  } finally { state.close(); }
}

function validateFormationArtifacts(artifacts, schemasForArm) {
  const errors = [];
  const byKind = { dreamer: [], philosopher: [], scribe: [] };
  for (const a of artifacts.formationArtifacts ?? []) {
    for (const kind of ['dreamer', 'philosopher', 'scribe']) {
      if (a.source_task_id.startsWith(`${kind}-`)) byKind[kind].push(a);
    }
  }
  const perTaskFinal = {};
  for (const [kind, arts] of Object.entries(byKind)) {
    for (const a of arts) {
      (perTaskFinal[a.source_task_id] ??= { kind, last: a });
      perTaskFinal[a.source_task_id].last = a; // ordered by created_at
    }
  }
  for (const [taskId2, { kind, last }] of Object.entries(perTaskFinal)) {
    let parsed;
    try { parsed = JSON.parse(last.content_json); } catch { errors.push(`${taskId2}: JSON unparseable`); continue; }
    // Dreamer/philosopher/scribe artifacts may be wrapped by the runner
    // (payload envelope). Validate the innermost document that has `valid`.
    const doc = parsed?.output ?? parsed;
    const schema = schemasForArm[kind];
    if (!schema) { errors.push(`${taskId2}: no schema for ${kind}`); continue; }
    if (!Value.Check(schema, doc)) {
      const msgs = [...Value.Errors(schema, doc)].slice(0, 3).map((e) => `${e.path}: ${e.message}`);
      errors.push(`${taskId2}: ${kind} schema invalid — ${msgs.join('; ')}`);
    }
    last.schemaValidated = true;
    last.schemaKind = kind;
  }
  return { ok: errors.length === 0, errors, byKindCounts: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.length])) };
}

async function runPairedArm(sample, rep, arm, upstream) {
  const sid = sample.experimentPainId;
  const unit = {kind:'paired-clone', runId:args.runId, sampleId:sid, rep, arm, checkpoint:args.upstreamCheckpoint};
  const recPath = path.join(recordsDir, `${sid}.r${rep}.${arm}.json`);
  let prior = null;
  if (fs.existsSync(recPath)) { try { prior = JSON.parse(fs.readFileSync(recPath,'utf8')); } catch { prior = null; } }
  const stage = prefixFolder(sid,rep);
  const refuse = (reason, detail = []) => {
    const result = {experimentPainId:sid, arm, rep, status:'pairing-refused', errorCategory:'PAIRING_IDENTITY_MISMATCH',
      reason, detail, nextAction:'use a new run id; never pair clones across upstream generations or modified upstream content'};
    const incidents = path.join(dir,'incidents');
    fs.mkdirSync(incidents,{recursive:true});
    fs.appendFileSync(path.join(incidents,path.basename(recPath)+'.jsonl'),JSON.stringify(result)+'\n');
    return result;
  };
  // Row-level binding of the E prefix (candidates, tasks, runs, artifacts).
  const rowsMatch = folder => {
    const now = inspectPrefix(folder);
    const ids = upstream.dreamerSeededCandidateIds;
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => now.candidateIds.includes(id))) return false;
    const binding = cloneBindingDigest({ pairingDigest: now.pairingDigest, contentDigest: upstream.snapshot?.contentDigest }, ids, sample, rep);
    return upstream.prefixDigest === binding && upstream.upstreamSnapshot?.stage === stage &&
      upstream.upstreamSnapshot.artifactsSha === now.artifactsSha &&
      (args.upstreamCheckpoint !== 'dreamer' || (upstream.checkpoint?.sealedBeforeLateStages === true &&
        upstream.checkpoint.pairingDigest === now.pairingDigest &&
        upstream.checkpoint.dreamerArtifactsSha === now.dreamerArtifactsSha &&
        JSON.stringify(upstream.checkpoint.dreamerSealedCandidateIds) === JSON.stringify(ids)));
  };
  // Content-level binding of the COMPLETE seal: every sealed input must be
  // present with identical content and — `exact` — nothing else may be in the
  // folder apart from harness files and the arm's declared inputs. This is
  // what refuses a memory file (or any other upstream input) added to the
  // sealed prefix after one arm already ran.
  const sealed = upstream.snapshot;
  const contentMatches = (folder, { exact = false, allowedExtra = new Set() } = {}) => {
    if (!Array.isArray(sealed?.files) || typeof sealed?.contentDigest !== 'string') return { ok: false, reason: 'NO_SEAL', detail: [] };
    const now = contentDigest(folder, sealed.files);
    if (now.digest !== sealed.contentDigest) {
      const changed = sealed.files.filter((rel) => now.entries[rel] !== sealed.entries[rel]);
      return { ok: false, reason: 'SEALED_CONTENT_CHANGED', detail: changed.slice(0, 8) };
    }
    if (exact) {
      const extra = listWorkspaceFiles(folder).filter((rel) => !sealed.files.includes(rel) && !isHarnessFile(rel) && !allowedExtra.has(rel));
      if (extra.length) return { ok: false, reason: 'UNSEALED_CONTENT_PRESENT', detail: extra.slice(0, 8) };
    }
    return { ok: true };
  };
  if (upstream.rep !== rep || upstream.experimentPainId !== sid || !rowsMatch(stage)) return refuse('PREFIX_ROWS_CHANGED');
  // Verified at RESTORE time: the sealed stage itself must be untouched.
  const stageSeal = contentMatches(stage, { exact: true });
  if (!stageSeal.ok) return refuse(stageSeal.reason, stageSeal.detail);
  if (prior?.status === 'done' && prior.verification?.ok === true) {
    if (prior.prefixDigest !== upstream.prefixDigest || prior.upstreamArtifactsSha !== upstream.upstreamSnapshot.artifactsSha ||
        prior.arm !== arm || prior.rep !== rep || prior.experimentPainId !== sid ||
        JSON.stringify(prior.upstreamCheckpoint) !== JSON.stringify(upstream.checkpoint)) return refuse('CLONE_BINDING_CHANGED');
    return prior;
  }
  if (prior) archiveAttempt(recPath, prior);
  const { ws, harnessFiles } = restoreClone(stage, sealed, arm, sid, rep);
  // Verified on the RESTORED CLONE before anything is derived on top of it. A
  // refused clone is left in place: it is the evidence of what was restored.
  const restored = contentMatches(ws, { exact: true, allowedExtra: harnessFiles });
  if (!restored.ok) return refuse(restored.reason, restored.detail);
  fs.writeFileSync(path.join(ws, '.pd', 'config.yaml'), deriveExperimentConfig(ws, arm), 'utf8');

  const record = {
    prefixDigest: upstream.prefixDigest, armOrder:plannedArmOrder(dataset,sample,rep,args.runId,args.arms),
    experimentPainId: sid, rep, arm, upstreamTaskId: upstream.taskId,
    unit, unitDigest: unitDigestOf(unit), executionIdentity: execIdentity,
    upstreamArtifactsSha: upstream.upstreamSnapshot.artifactsSha,
    sealedContentDigest: sealed.contentDigest,
    ...(upstream.checkpoint ? { upstreamCheckpoint: upstream.checkpoint } : {}),
    workspace: path.relative(experimentRoot(), ws),
    steps: [], status: 'running', startedAt: new Date().toISOString(),
  };
  const save = () => fs.writeFileSync(recPath, JSON.stringify(record, null, 2) + '\n', 'utf8');

  const chainState = () => {
    const sdb = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true });
    try {
      const live = sdb.prepare("SELECT count(*) AS c FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe') AND status IN ('pending','leased','running','retry_wait')").get().c;
      const byKind = sdb.prepare("SELECT task_kind, status, count(*) AS c FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe') GROUP BY task_kind, status").all();
      return { liveInternalization: live, byKind };
    } finally { sdb.close(); }
  };

  // Verified at EXECUTION time: nothing may change between the restore and
  // the first late-stage call (the derived config is harness bookkeeping).
  const beforeRun = contentMatches(ws, { exact: true, allowedExtra: harnessFiles });
  if (!beforeRun.ok) {
    Object.assign(record, {status:'pairing-refused', errorCategory:'PAIRING_IDENTITY_MISMATCH',
      error:beforeRun.reason, detail:beforeRun.detail, finishedAt:new Date().toISOString()});
    save();
    return refuse(beforeRun.reason, beforeRun.detail);
  }

  const loopLog = [];
  // CORE-10 §5.3 single-step boundary: with the dreamer checkpoint the clone
  // carries the SEALED E prefix (dreamer tasks already terminal) and runs
  // ONLY the late stage (L) — philosopher/scribe. The E stage must not run
  // again on the clone, or the "same E prefix split into L=0/L=1" design
  // collapses.
  const cloneRunners = args.upstreamCheckpoint === 'dreamer' ? ['philosopher', 'scribe'] : ['dreamer', 'philosopher', 'scribe'];
  for (let i = 0; i < args.maxFormationLoops; i++) {
    const st = chainState();
    if (st.liveInternalization === 0) { loopLog.push({ i, note: 'terminal' }); break; }
    for (const runner of cloneRunners) {
      // Budget hook (CORE-10 §9.3): clone formation calls are model-facing.
      if (requestBudgetRef) {
        const verdict = requestBudgetRef.claim({ purpose: `paired-clone-${runner}:${sid}` });
        if (!verdict.ok) {
          record.status = 'budget-refused';
          record.errorCategory = 'budget_exhausted';
          record.error = verdict.reasonCode;
          record.nextAction = verdict.nextAction;
          record.finishedAt = new Date().toISOString();
          save();
          return record;
        }
      }
      /* eslint-disable-next-line no-await-in-loop */
      const once = await runPd(arm, ['runtime', 'internalization', 'run-once', '--runner', runner], { timeoutMs: 30 * 60_000, shardId: cloneShard(sid, rep, arm) });
      let j = null;
      try { j = JSON.parse(once.stdout.slice(once.stdout.indexOf('{'))); } catch { /* raw */ }
      loopLog.push({ i, runner, code: once.code, decision: j?.decision ?? 'unknown', reason: j?.reason ?? null });
    }
  }
  record.steps.push({ step: 'formation-loop', at: new Date().toISOString(), rounds: loopLog.length, tail: loopLog.slice(-10) });
  save();

  record.artifacts = collectPairedArtifacts(ws, upstream.taskId);
  const sdb = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true });
  let allTerminal = { fmt: 0, ok: 0, review: 0, failed: 0 };
  let byKindStatus = {};
  try {
    const rows = sdb.prepare("SELECT task_kind, status, count(*) AS c FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe') GROUP BY task_kind, status").all();
    byKindStatus = rows;
    // Terminal-state accounting (SPEC §4.4 discipline):
    //  - 'succeeded' = ran and produced schema-valid artifacts;
    //  - 'needs_human_review' = PD governance gate set at dispatch time (0
    //    attempts) — a LEGITIMATE terminal state, never a harness failure;
    //    it is cloned upstream state, symmetric across arms, and disclosed;
    //  - 'failed' = a real pipeline failure — verification fails.
    const fmt = sdb.prepare("SELECT count(*) AS c FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe')").get().c;
    const ok = sdb.prepare("SELECT count(*) AS c FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe') AND status = 'succeeded'").get().c;
    const review = sdb.prepare("SELECT count(*) AS c FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe') AND status = 'needs_human_review'").get().c;
    const failed = sdb.prepare("SELECT count(*) AS c FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe') AND status = 'failed'").get().c;
    allTerminal = { fmt, ok, review, failed };
  } finally { sdb.close(); }

  const schemaCheck = validateFormationArtifacts(record.artifacts, armSchemas[arm]);
  const verification = {
    checks: {
      chainQuiescent: chainState().liveInternalization === 0,
      noFailedFormationTasks: allTerminal.failed === 0,
      ranTasksSucceeded: (allTerminal.ok + allTerminal.review) === allTerminal.fmt,
      formationArtifactsSchemaValid: schemaCheck.ok,
      // With the dreamer checkpoint the clone's E stage is the SEALED
      // upstream prefix — the clone's formation loop must NOT have invoked
      // dreamer again, and the late stage must have run.
      ...(args.upstreamCheckpoint === 'dreamer'
        ? {
            dreamerNeverRerunOnClone: !loopLog.some((entry) => entry.runner === 'dreamer'),
            lateStageRan: loopLog.some((entry) => entry.runner === 'philosopher' || entry.runner === 'scribe'),
          }
        : {
            dreamerRan: (record.artifacts.formationArtifacts ?? []).some((a) => a.source_task_id.startsWith('dreamer-')),
          }),
    },
    needsHumanReviewTasks: allTerminal.review,
    errors: schemaCheck.errors,
  };
  verification.ok = Object.values(verification.checks).every(Boolean);
  record.verification = verification;
  record.byKindStatus = byKindStatus;
  record.dreamerCandidateCounts = (record.artifacts.formationArtifacts ?? [])
    .filter((a) => a.source_task_id.startsWith('dreamer-'))
    .map((a) => {
      try { const d = JSON.parse(a.content_json); return { taskId: a.source_task_id, count: (d?.output ?? d)?.candidates?.length ?? null, valid: (d?.output ?? d)?.valid ?? null }; }
      catch { return { taskId: a.source_task_id, count: null, valid: null }; }
    });
  record.artifactsSha256 = sha256(JSON.stringify({
    candidates: (record.artifacts.candidates ?? []).map((c) => c.candidate_id),
    formationArtifacts: (record.artifacts.formationArtifacts ?? []).map((a) => a.artifact_id),
  }));
  // CORE-10 §4.3 (T04): after the run, no future entry text may have appeared
  // anywhere in the clone (the run's own rows are dated by the real clock, so
  // only the text scan applies). A violation is a terminal failure.
  if (sample.timePoint) {
    const isolation = verifyTimePointWorkspace({workspace: ws, cutoff: sample.timePoint.cutoff,
      forbiddenTexts: forbiddenTimePointTexts(sample.timePoint), phase: 'after-run'});
    record.workspaceIsolation = isolation;
    if (!isolation.ok) {
      verification.errors.push(`time-point isolation violated after the run: ${isolation.problems.slice(0, 3).join('; ')}`);
      verification.ok = false;
      record.errorCategory = 'time_point_isolation_violated';
    }
  }
  record.status = record.errorCategory === 'time_point_isolation_violated' ? 'failed' : verification.ok ? 'done' : 'incomplete';
  record.finishedAt = new Date().toISOString();
  save();
  return record;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------


const repeatPicks = dataset.repeatRunPicks ?? [];
const repsFor = (sid) => (repeatPicks.includes(sid) ? [0, 1, 2] : [0]);

(async () => {
  const samples = dataset.samples
    .filter((s) => (args.samples ? args.samples.includes(s.experimentPainId) : true))
    .map((s) => ({ ...s, _stageAOnly: s.sampleCategory === 'stage-a-only' }));

  for (let si = 0; si < samples.length; si++) {
    const sample = samples[si];
    const sid = sample.experimentPainId;
    if (sample._stageAOnly) {
      const p = path.join(recordsDir, `${sid}.upstream.json`);
      const unit = {kind:'paired-upstream', runId:args.runId, sampleId:sid, rep:0, checkpoint:args.upstreamCheckpoint, stageAOnly:true};
      writeFileIfAbsent(
        p,
        JSON.stringify({ experimentPainId: sid, status: 'stage-a-only-no-dreamer-input', note: 'frozen dataset marks this sample Stage-A-only — no Dreamer upstream exists; not fabricated (SPEC §7.2)',
          unit, unitDigest: unitDigestOf(unit), executionIdentity: execIdentity }, null, 2) + '\n',
      );
      console.log(`[${sid}] stage-A-only → N/A`);
      continue;
    }
    for (const rep of repsFor(sid)) {
      const upstream = await runUpstream(sample,rep);
      manifest.upstream[prefixKey(sid,rep)] = { taskId: upstream.taskId ?? null, status: upstream.status, intake: upstream.intake ?? null, artifactsSha: upstream.upstreamSnapshot?.artifactsSha ?? null };
      manifest.updatedAt = new Date().toISOString();
      writeJsonFileSyncAtomic(manifestPath, manifest);
      console.log(`[${new Date().toISOString()}] ${sid} upstream: ${upstream.status}${upstream.intake ? ` (candidates=${upstream.intake.candidates}, dreamerSeeded=${upstream.intake.dreamerSeeded})` : ''}`);
      if (upstream.status !== 'admitted') continue;

      const order = plannedArmOrder(dataset,sample,rep,args.runId,args.arms);
      for (const arm of order) {
        if (!args.arms.includes(arm)) continue;
        console.log(`  ${sid} rep${rep} ${arm} …`);
        const r = await runPairedArm(sample, rep, arm, upstream);
        console.log(`  -> ${r.status}${r.verification?.ok ? '' : ' (verification FAILED)'}`);
      }
    }
  }
  manifest.updatedAt = new Date().toISOString();
  writeJsonFileSyncAtomic(manifestPath, manifest);
  console.log('paired run complete ->', dir);
})();
