/**
 * PD-SPEC-001 A/B executor — remediated (Owner directive Phase 4); config-
 * driven + ingress contract per PD-Lab v0.3 T3b (PRI-1254, TECH §7).
 *
 * Drives the REAL production chain per arm per shard:
 *   pd pain record (ingress; TECH §7 ingress contract)
 *   → pd diagnose run (Stage A/B/C + candidate intake + dreamer seeding)
 *   → pd runtime internalization run-once --runner dreamer|philosopher|scribe
 *
 * T3b ingress contract (TECH §7):
 *   - --score takes painEvent.score (NEVER confidence — different semantics);
 *   - --reason truncated to <=500 chars BEFORE the CLI (MAX_REASON_LENGTH is
 *     a hard CLI rejection) and the truncation is recorded per sample;
 *   - session binding failure records the terminal state
 *     'ingress_binding_failed' — NO automatic unbound re-record (that would
 *     change the research subject's input category);
 *   - --host follows the sample's host_kind + session evidence; an empty
 *     host_kind never masquerades as openclaw (PT-05);
 *   - every sample records its ingressMode, input digest, truncation and
 *     binding facts; credentials are never recorded.
 * Terminal states: done / done-admission-refused / done-deferred
 * (legitimate research outcomes, NOT harness failures) / incomplete /
 * failed / ingress_binding_failed. `done-no-candidate` is retired as a
 * producible terminal (PRI-1256 r3): the current commit contract always
 * persists >=1 candidate on success, so a chain that verifies without
 * candidates is `incomplete`. The terminal survives ONLY inside already
 * persisted historical records, which the resume set below still honors.
 *
 * The run manifest records the TECH §7 digest set (experimentId,
 * configSha256, preregistrationStatus/Sha256, per-arm heads + derived-config
 * digests, dataset + snapshot digests) — replacing the hardcoded heads.v1/v2.
 * Before the FIRST run-record write / child process, the generic preflight
 * is RE-RUN from the current files (CF-16 — never a stale preflight result).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  bootstrapConfigContext, currentConfig, configArms, armWorktree, runPd, loadDataset,
  runDir, plannedArmOrder, materializeWorkspace, childEnv, sha256, sha256File,
  unitWorkspaceDir, preflightChecks, assertWorkspaceIsolation, manifestIdentity, executionIdentity, assertRunIdentity,
  writeJsonFileSyncAtomic, readJsonFileRetrying, computeFourWayDigests, assertSharedEvidenceParity,
} from './ab-lib.mjs';
// SPEC-PD-LAB-CORE-10 v0.3 §6.2: the canonical budget ledger engine lives in
// core (same implementation the pd-cli child attaches to); the lab-side
// send authorization (sendQualifiedRequest / sendCalibrationRequest) is in
// scripts/dev/pd-lab/research-send-authorization.mjs.
import { attachRunBudget, core10TransportMode } from './ab-lib.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const USAGE = 'usage: node ab-run.mjs --config <experiment-config.json> --run-id <id> [--samples S1,S2] [--arms <armA>,<armB>] [--shard-id <id>] [--max-formation-loops N] [--reps N] [--formation-depth N]';

function parsePositiveIntFlag(flag, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer — got ${JSON.stringify(raw)} (a non-numeric value would silently produce NaN budgets, e.g. zero reps or a dead depth comparison)`);
  }
  return n;
}

function parseArgs(argv) {
  const out = { samples: null, arms: null, shardId: 'solo', maxFormationLoops: 24, reps: null, formationDepth: null, requireRequestDigests: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--run-id') out.runId = argv[++i];
    else if (a === '--samples') out.samples = argv[++i].split(',');
    else if (a === '--arms') out.arms = argv[++i].split(',');
    else if (a === '--shard-id') out.shardId = argv[++i];
    else if (a === '--max-formation-loops') out.maxFormationLoops = parsePositiveIntFlag('--max-formation-loops', argv[++i]);
    else if (a === '--reps') out.reps = parsePositiveIntFlag('--reps', argv[++i]);
    else if (a === '--formation-depth') out.formationDepth = parsePositiveIntFlag('--formation-depth', argv[++i]);
    else if (a === '--require-request-digests') out.requireRequestDigests = true;
    else if (a !== '--config' && !(i > 0 && argv[i - 1] === '--config')) throw new Error(`unknown arg: ${a}`);
  }
  if (!out.runId) throw new Error('--run-id is required');
  return out;
}

// PRI-1284 r2 (review): normalize `--flag=value` into `--flag value` — the
// equals form used to fall through every lookup silently (rc-9), changing
// real behavior without a word. Same normalization as ab-grid.
const argv = [process.argv[0], process.argv[1], ...process.argv.slice(2).flatMap((a) => {
  if (a.startsWith('--') && a.includes('=')) {
    const eq = a.indexOf('=');
    return [a.slice(0, eq), a.slice(eq + 1)];
  }
  return [a];
})];

const config = bootstrapConfigContext(argv, USAGE);
const args = parseArgs(argv);

// Arms come from the config; --arms (when given) must be exactly the
// configured pair (any order) — never a default, never an unknown arm.
const configuredArms = configArms();
const arms = args.arms ?? configuredArms;
{
  const sorted = (xs) => [...xs].sort();
  if (args.arms && (sorted(args.arms).join(',') !== sorted(configuredArms).join(',') || args.arms.length !== 2)) {
    throw new Error(`--arms must be exactly the configured arm pair (${configuredArms.join(',')} in any order) — got ${args.arms.join(',')}`);
  }
}

// CF-16: re-run the generic preflight from the CURRENT files BEFORE the
// first run-record write or child process. bootstrapConfigContext already
// re-loaded the config (fresh digests); preflightChecks adds HEAD/dist/
// modelEnv/derived-diff on top. Any failure exits non-zero here.
const preflight = preflightChecks();
if (!preflight.ok) {
  console.error('preflight failed BEFORE any run record was written:');
  for (const c of preflight.checks.filter((x) => !x.ok)) console.error(`  - ${c.name}: ${JSON.stringify(c.detail).slice(0, 400)}`);
  process.exit(1);
}

const dataset = loadDataset(); // fail-closed: full fidelity, EVERY sample probed
const dir = runDir(args.runId); // validates runId (pattern + strict under-runs + reparse fence)
const recordsDir = path.join(dir, 'records');
fs.mkdirSync(recordsDir, { recursive: true });

// For approved generation, only the child transport charges attempts.
const requestBudget = attachRunBudget('ab-run:' + args.runId + ':' + args.shardId);

// Global sample index (CF-12): arm order must be a function of the sample's
// position in the FULL dataset, never the shard-local list position.
const globalIndexById = new Map(dataset.samples.map((s, i) => [s.experimentPainId, i]));
const sampleById = new Map(dataset.samples.map((s) => [s.experimentPainId, s]));

// Manifest FIRST (visibility), then workspaces (per-artifact atomic placement).
const shardId = sha256((args.samples ?? ['ALL']).join(',') + '|' + args.shardId).slice(0, 8);
const manifestPath = path.join(dir, `run-manifest.${shardId}.json`);
const cfg = currentConfig();
// The identity block comes from the one authority both execution entries
// share (ab-lib manifestIdentity): it is what resume verifies and what every
// unit record binds to.
const identity = manifestIdentity();
// `manifest.arms` accumulates run state (derived config digests per unit), so
// it is a COPY of the identity's arm block — never the identity object itself.
const manifest = {
  runId: args.runId,
  shard: args.samples ?? 'ALL',
  shardId: args.shardId,
  startedAt: new Date().toISOString(),
  ...identity,
  arms: structuredClone(identity.arms),
};
// CORE-10 §9.3: the experiment identity this invocation runs under
// (registration, dataset, snapshot, arm builds, request budget). Every unit
// record binds to it; a record written under another identity is foreign.
const execIdentity = executionIdentity(requestBudget, identity);
// PRI-1284 r2 (review): the effective budget belongs to the RUN, not to this
// invocation. On resume, read the budget the first writer recorded: an
// omitted flag adopts it (the grid launcher forwards nothing and the shard
// still runs the original budget); an explicitly different value is refused
// BEFORE the manifest is rewritten or any workspace/record side effect —
// ab-metrics aggregates every record under the run id, so a mixed budget
// would silently corrupt the comparison.
// (readJsonFileRetrying, never existsSync-then-read: an existsSync check ahead
// of the read would be a file-system race and would also break when the
// manifest appears between the two calls; ENOENT simply means first write for
// this run id. Torn content from a pre-atomic writer is retried briefly; a
// manifest that STAYS unreadable is caught here and refused by the identity
// guard below with the structured RUN_IDENTITY_MISMATCH — zero side effects
// before it, no silent budget fallback.)
let priorManifest = null;
try {
  priorManifest = readJsonFileRetrying(manifestPath);
} catch { /* unreadable manifest: refused by the identity guard below */ }
const priorBudget = priorManifest?.budget ?? null;
if (priorBudget) {
  for (const key of ['reps', 'formationDepth']) {
    if (args[key] !== null && args[key] !== priorBudget[key]) {
      console.error(`budget mismatch on resume: this run's manifest recorded ${key}=${priorBudget[key]}, invocation passed ${args[key]} — refusing to mix budgets under one run id; use a new --run-id for a different budget`);
      process.exit(1);
    }
    if (args[key] === null) args[key] = priorBudget[key] ?? null;
  }
}
manifest.budget = { reps: args.reps, formationDepth: args.formationDepth };

const samples = dataset.samples.filter((s) => (args.samples ? args.samples.includes(s.experimentPainId) : true));
const repeatPicks = dataset.repeatRunPicks ?? [];
// Recovery fix 2026-11-22: the frozen dataset carries repeatRunPicks
// (S07/S10/S12/S02/S14 -> 3 reps per arm), but this experiment's frozen
// design is ONE run per sample per arm (8 chains, requestCap 64). --reps N
// caps the rep set explicitly instead of silently burning the quota on
// surplus reps.
const repsFor = (sid) => {
  const datasetReps = repeatPicks.includes(sid) ? [0, 1, 2] : [0];
  return args.reps === null ? datasetReps : datasetReps.filter((r) => r < args.reps);
};

// CORE-10 §9.3 (T06): a persisted record that does not bind to THIS invocation's
// execution identity (registration / dataset incl. the arm-order seed / arm
// heads / request budget) is FOREIGN — whichever shard wrote it, since
// ab-metrics aggregates every record under the run id. An invocation that
// cannot finish under this run id must not spend budget or leave partial
// state, so the whole invocation is refused BEFORE the manifest is rewritten,
// a workspace is touched or a single CLI call is made. The guard is the one
// authority both execution entries share (ab-lib assertRunIdentity); the
// per-unit check in runSampleArm stays as the last line of defence.
const unitOf = (sample, arm, rep) => ({ runId: args.runId, arm, shardId: args.shardId, sampleId: sample.experimentPainId, rep });
const unitDigestOf = (unit) => sha256(JSON.stringify([
  unit, execIdentity, sampleById.get(unit.sampleId), manifest.arms[unit.arm]?.head, manifest.budget, arms,
]));
assertRunIdentity({ runId: args.runId, recordsDir, executionIdentity: execIdentity, digestOf: unitDigestOf, entry: 'ab-run' });

manifest.updatedAt = new Date().toISOString();
// Atomic (tmp + rename): sibling shards scan every manifest of the run id
// while this shard is starting — they must never read torn content.
writeJsonFileSyncAtomic(manifestPath, manifest);

function recordPath(sampleId, arm, rep) {
  const suffix = rep > 0 ? `.rep${rep}` : '';
  return path.join(recordsDir, `${sampleId}.${arm}${suffix}.json`);
}

/**
 * CORE-10 §4.3.3: freeze one unit's state.db (plus WAL sidecars) into
 * `<runDir>/units/` so the next unit's workspace wipe cannot destroy this
 * unit's evidence. Returns the run-relative path recorded on the unit record.
 */
function archiveUnitDb(ws, arm, sampleId, rep) {
  const suffix = rep > 0 ? `.rep${rep}` : '';
  const unitsDir = path.join(runDir(args.runId), 'units');
  fs.mkdirSync(unitsDir, { recursive: true });
  const base = `${sampleId}.${arm}${suffix}.state.db`;
  for (const ext of ['', '-wal', '-shm']) {
    const src = `${ws}/.pd/state.db${ext}`;
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(unitsDir, `${base}${ext}`));
  }
  return path.join('units', base);
}

/** Single conditional UPDATE (CAS) — only EXPIRED leases of THIS chain's tasks. */
function reapExpiredLeases(ws, taskId, nowIso) {
  const db = new Database(ws + '/.pd/state.db');
  try {
    const info = db.prepare(
      `UPDATE tasks SET status = 'retry_wait', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE task_id IN (?,?,?,?) AND status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
    ).run(nowIso, taskId, `diag_rootcause-${taskId}`, `diag_distiller-${taskId}`, `diag_router-${taskId}`, nowIso);
    return info.changes;
  } finally { db.close(); }
}

function collectArtifacts(ws, taskId) {
  const state = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true, fileMustExist: true });
  try {
    const stageIds = [taskId, `diag_rootcause-${taskId}`, `diag_distiller-${taskId}`, `diag_router-${taskId}`];
    const arts = state.prepare('SELECT artifact_id, artifact_kind, source_task_id, content_json, created_at FROM pi_artifacts WHERE source_task_id IN (?,?,?,?) ORDER BY created_at').all(...stageIds);
    const base = taskId.replace(/^diagnosis_/, '');
    // The committed diagnostician_output artifact anchors the
    // recommendation->candidate linkage check (PRI-1256 r4).
    const commitArtifact = state.prepare(
      `SELECT artifact_id, run_id, task_id, artifact_kind, content_json FROM artifacts WHERE task_id = ? AND artifact_kind = 'diagnostician_output' ORDER BY created_at LIMIT 1`,
    ).get(`diag_router-${taskId}`) ?? null;
    const routerRun = state.prepare("SELECT run_id FROM runs WHERE task_id = ? AND execution_status = 'succeeded' ORDER BY attempt_number DESC LIMIT 1").get(`diag_router-${taskId}`) ?? null;
    // PRI-1256 r6 (P2-02): the candidate query spans ALL THREE production
    // anchors — the four stage task_ids, the current commit artifact and
    // the actual succeeded router run — so an extra candidate whose
    // task_id alone is wrong can no longer escape verification. Missing
    // anchors widen nothing (fail-closed): no placeholder conditions are
    // fabricated for an absent commit artifact or succeeded run.
    const candWhere = ['task_id IN (?,?,?,?)'];
    const candParams = [...stageIds];
    if (commitArtifact) { candWhere.push('artifact_id = ?'); candParams.push(commitArtifact.artifact_id); }
    if (routerRun) { candWhere.push('source_run_id = ?'); candParams.push(routerRun.run_id); }
    const cands = state.prepare(`SELECT candidate_id, task_id, status, recommendation_kind, abstracted_principle, title, artifact_id, source_run_id, source_recommendation_json FROM principle_candidates WHERE ${candWhere.join(' OR ')}`).all(...candParams);
    const candIds = cands.map((c) => c.candidate_id);
    let formationTasks = [];
    if (candIds.length > 0) {
      const like = candIds.map(() => 'task_id LIKE ?').join(' OR ');
      formationTasks = state.prepare(`SELECT task_id, task_kind, status, attempt_count, last_error, created_at FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe') AND (${like}) ORDER BY created_at`).all(...candIds.map((id) => `%${id}%`));
    }
    const formationArtStmt = state.prepare('SELECT artifact_id, artifact_kind, source_task_id, content_json, created_at FROM pi_artifacts WHERE source_task_id IN (' + formationTasks.map(() => '?').join(',') + ') ORDER BY created_at');
    const formationArts = formationTasks.length > 0 ? formationArtStmt.all(...formationTasks.map((t) => t.task_id)) : [];
    const diagRow = state.prepare('SELECT pain_id, task_id, category, confidence FROM pain_diagnoses WHERE task_id = ?').get(taskId) ?? null;
    const runs = state.prepare('SELECT task_id, execution_status, attempt_number, error_category, started_at, ended_at, LENGTH(output_payload) AS out_len FROM runs WHERE task_id IN (?,?,?,?) ORDER BY task_id, attempt_number').all(...stageIds);
    return { stageArtifacts: arts, candidates: cands, formationTasks, formationArtifacts: formationArts, painDiagnosis: diagRow, runs, commitArtifact, routerRun };
  } finally { state.close(); }
}

// TypeBox validation is loaded LAZILY from each arm's own dist (the arm gates
// its own artifacts; loading at module top level would require the dist to
// exist before --config validation could even run).
const schemaCache = new Map();
async function schemasFor(arm) {
  if (schemaCache.has(arm)) return schemaCache.get(arm);
  const coreDist = (p) => 'file://' + path.join(armWorktree(arm), 'packages/principles-core/dist', p).replace(/\\/g, '/');
  const { Value } = require('@sinclair/typebox/value');
  const rootcause = (await import(coreDist('runtime/diagnostician/diag-rootcause-output.js'))).DiagRootCauseOutputV1Schema;
  const distiller = (await import(coreDist('runtime/diagnostician/diag-distiller-output.js'))).DiagDistillerOutputV1Schema;
  const envelope = await import(coreDist('runtime/diagnostician-output.js'));
  const loaded = { Value, rootcause, distiller, routerEnvelope: envelope.readDiagnosticianOutputFromEnvelope };
  schemaCache.set(arm, loaded);
  return loaded;
}

/** Schema-validate the terminal artifact of each stage (arm's own dist gates). */
async function validateStageArtifacts(arm, artifacts, taskId) {
  const schemas = await schemasFor(arm);
  const errors = [];
  const byStage = { rootcause: [], distiller: [], router: [] };
  for (const a of artifacts.stageArtifacts ?? []) {
    for (const stage of ['rootcause', 'distiller', 'router']) {
      if (a.source_task_id.startsWith(`diag_${stage}-`)) byStage[stage].push(a);
    }
  }
  for (const [stage, arts] of Object.entries(byStage)) {
    const last = arts[arts.length - 1];
    if (!last) { errors.push(`${stage}: no artifact`); continue; }
    let parsed;
    try { parsed = JSON.parse(last.content_json); } catch { errors.push(`${stage}: artifact JSON unparseable`); continue; }
    if (stage === 'router') {
      const out = schemas.routerEnvelope(parsed);
      if (!out) errors.push('router: artifact failed envelope schema validation');
    } else {
      const schema = schemas[stage];
      if (!schemas.Value.Check(schema, parsed)) {
        const msgs = [...schemas.Value.Errors(schema, parsed)].slice(0, 3).map((e) => `${e.path}: ${e.message}`);
        errors.push(`${stage}: schema invalid — ${msgs.join('; ')}`);
      }
    }
    last.schemaValidated = true;
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Ingress contract (TECH §7 / T3b §5.8) — shared helpers re-exported from
// ab-lib so every ingress site (ab-run chain + paired upstream) follows the
// SAME contract: score (never confidence), reason<=500 + truncation record,
// session-binding failure is a sample failure, host by host_kind evidence.
// ---------------------------------------------------------------------------

import { projectedIngress, classifyTerminal, detectDeferOnly, verifyCandidateLinkage, eventSessionOf } from './ab-lib.mjs';
import { verifyTimePointWorkspace, forbiddenTimePointTexts } from '../../../../scripts/dev/pd-lab/time-point-workspace.mjs';

/**
 * The closed set of completed terminals resume may honor from a PERSISTED
 * record (TECH §7 终态语义 + PRI-1256 r3): 'done-no-candidate' stays ONLY
 * for pre-existing historical records — classifyTerminal can no longer
 * produce it, so it can never appear on a fresh run record.
 */
const COMPLETED_TERMINAL_STATUSES = ['done', 'done-admission-refused', 'done-no-candidate', 'done-deferred'];

/**
 * CORE-10 unit identity: one execution unit = (run, arm, shard, sample, rep)
 * bound to the exact inputs that produce it (config digest, dataset digest,
 * sample, arm head, budget, request cap + ledger generation). A persisted
 * record that carries a DIFFERENT digest is foreign to this unit — it can
 * neither be resumed as this unit's result nor be overwritten by it.
 */
function unitIdentity(sample, arm, rep) {
  const unit = unitOf(sample, arm, rep);
  const ws = unitWorkspaceDir(unit);
  const unitDigest = unitDigestOf(unit);
  const repPath = recordPath(sample.experimentPainId, arm, rep);
  const prior = fs.existsSync(repPath) ? JSON.parse(fs.readFileSync(repPath, 'utf8')) : null;
  const matches = prior?.unitDigest === unitDigest && prior.workspaceName === path.basename(ws)
    && prior.experimentPainId === unit.sampleId && prior.rep === rep && prior.arm === arm && prior.shardId === args.shardId;
  return { unit, ws, unitDigest, repPath, prior, matches };
}

// Reused completed records are immutable, even when their counterpart
// produces its first receipt on a later invocation.
const reusedCompletedRecords = new WeakSet();
async function runSampleArm(sample, arm, rep) {
  const { unit, ws, unitDigest, repPath, prior, matches } = unitIdentity(sample, arm, rep);
  if (prior?.unitDigest && !matches) throw new Error('UNIT_IDENTITY_MISMATCH: use a new run id');
  const taskProof = path.join(ws, 'unit-task.json');
  const resumedTaskId = matches && prior.newTaskId ? prior.newTaskId : null;
  assertWorkspaceIsolation(ws, {phase:'unit:pre-resume'});
  if (resumedTaskId) {
    if (!fs.existsSync(path.join(ws,'.pd','state.db'))) throw new Error('UNIT_STATE_MISSING');
    const proof = JSON.parse(fs.readFileSync(taskProof, 'utf8'));
    if (proof.unitDigest !== unitDigest || proof.taskId !== resumedTaskId) throw new Error('UNIT_TASK_MISMATCH');
  }
  const record = {
    experimentPainId: sample.experimentPainId, arm, armRole: arm === cfg.baselineArm ? 'baseline' : 'candidate', rep, shardId: args.shardId,
    unitDigest, unit, executionIdentity: execIdentity, workspaceName:path.basename(ws), runId:args.runId,
    armOrder:plannedArmOrder(dataset,sample,rep,args.runId,arms),
    originalPainId: sample.originalPainId,
    inputDigest: sample.inputDigest,
    steps: [], status: 'running', startedAt: new Date().toISOString(),
    ...(resumedTaskId ? { resumedFromTaskId: resumedTaskId } : {}),
  };
  const log = (step, data) => { record.steps.push({ step, at: new Date().toISOString(), ...data }); fs.writeFileSync(repPath, JSON.stringify(record, null, 2) + '\n', 'utf8'); };
  const fail = (category, message, extra = {}) => {
    record.status = record.status === 'incomplete' ? 'incomplete' : 'failed';
    record.errorCategory = category;
    record.error = message;
    Object.assign(record, extra);
    record.finishedAt = new Date().toISOString();
    fs.writeFileSync(repPath, JSON.stringify(record, null, 2) + '\n', 'utf8');
    return record;
  };
  // A replaced record's PRIOR content is archived before any rewrite.
  const archivePrior = () => {
    if (!prior) return;
    const history = path.join(dir,'attempts');
    fs.mkdirSync(history,{recursive:true});
    fs.appendFileSync(path.join(history,path.basename(repPath)+'.jsonl'),JSON.stringify(prior)+'\n');
  };
  try {
    // 0) Workspace. A time-point sample gets the per-event view visible at
    // its cutoff (CORE-10 §4.3, T04), verified from the workspace's own read
    // boundary BEFORE any CLI call. A sample that cannot be isolated is a
    // terminal refusal: retrospective analysis only, never a prospective run.
    const eventSession = eventSessionOf(sample);
    let materialized;
    try {
      materialized = materializeWorkspace(arm, {workspaceDir:ws, force:!resumedTaskId, timePoint: sample.timePoint ?? null, eventSession});
    } catch (err) {
      if (err?.code !== 'TIME_POINT_ISOLATION_IMPOSSIBLE') throw err;
      return fail('time_point_isolation_impossible', err.message,
        {nextAction:'the sample cannot be placed at its time point — keep it to retrospective analysis, do not run it prospectively'});
    }
    manifest.arms[arm].derivedConfigSha256 ??= materialized.configSha256;
    manifest.arms[arm].unitConfigs ??= {};
    manifest.arms[arm].unitConfigs[path.basename(ws)] = materialized.configSha256;
    if (sample.timePoint) {
      const forbiddenTexts = forbiddenTimePointTexts(sample.timePoint);
      const isolation = verifyTimePointWorkspace({
        workspace: ws, cutoff: sample.timePoint.cutoff, forbiddenTexts, eventSession,
        // A resumed workspace already holds the run's own rows, dated by the
        // real clock: only the future-text scan applies to it.
        phase: resumedTaskId ? 'after-run' : 'materialized',
      });
      record.workspaceIsolation = {cutoff: sample.timePoint.cutoff, forbiddenTexts: forbiddenTexts.length, ...isolation};
      if (!isolation.ok) {
        archivePrior();
        return fail('time_point_isolation_violated',
          'the workspace holds information from after the cutoff: ' + isolation.problems.slice(0, 5).join('; '),
          {nextAction:'the unit saw or produced later information — exclude it from the prospective analysis and investigate the snapshot'});
      }
    }
    if (matches && resumedTaskId && COMPLETED_TERMINAL_STATUSES.includes(prior.status) && prior.verification?.ok === true) {
      reusedCompletedRecords.add(prior);
      return prior;
    }
    archivePrior();
    // 1) Ingress (resume reuses the ingressed task — never re-records the pain).
    let newTaskId = resumedTaskId;
    if (!newTaskId) {
      const { argv: recArgs, evidence } = projectedIngress(sample);
      record.ingress = evidence; // evidence FIRST: even a failed ingress keeps its facts
      // CORE-10 §4.3.1 (T03): a reason the CLI limit truncates is not a
      // faithful parameterized input — the dropped tail may carry key
      // requirements/IDs/times/anchors and same-prefix samples collapse onto
      // one inputDigest (red-proven). Preregistration-bound runs refuse such
      // samples BEFORE any CLI invocation; legacy batch replays keep the
      // historical truncate-with-facts behavior (the loader normalizes
      // `legacy` to a {batch} object or null — truthiness of the object is
      // the exemption).
      const isLegacyBatch = Boolean(cfg.legacy && cfg.legacy.batch);
      if (evidence.faithfulness.unsupportedFields.length && !isLegacyBatch) {
        return fail('ingress_input_not_faithful', 'Unsupported event fields: ' + evidence.faithfulness.unsupportedFields.join(','),
          {status:'ingress_input_not_faithful', nextAction:'bind verified historical evidence before replay'});
      }
      if (evidence.faithfulness?.tailNotRepresentable === true && !isLegacyBatch) {
        record.ingressMode = 'ingress_input_not_faithful';
        log('ingress-input-not-faithful', {
          basis: 'reason exceeds the CLI limit; the dropped tail is not representable in the parameterized input',
          originalSha256: evidence.faithfulness.originalSha256,
          sentSha256: evidence.faithfulness.sentSha256,
          originalLength: evidence.reasonOriginalLength,
          sentLength: evidence.reasonSentLength,
        });
        return fail('ingress_input_not_faithful',
          `reason of ${evidence.reasonOriginalLength} chars exceeds the CLI limit of ${evidence.reasonSentLength} — the dropped tail may carry key requirements/IDs/times/anchors; sample refused before any write`,
          { status: 'ingress_input_not_faithful', nextAction: 'shorten the dataset reason to <=500 chars at preparation time, or run with a legacy batch config for historical replay' });
      }
      // PRI-1254 r2 (review P1-02): a session-bound sample whose host cannot
      // be SAFELY expressed on the real CLI (unknown/codex-without-lineage —
      // omitting --host would hard-default the CLI to openclaw) fails closed
      // BEFORE any CLI invocation: no write, no attribution guess, no unbound
      // re-record, session preserved in the evidence record.
      if (evidence.hostDecision?.failClosed === true) {
        record.ingressMode = 'ingress_host_unresolvable';
        log('ingress-host-unresolvable', { basis: evidence.hostDecision.basis, hasSession: evidence.inputArgsSummary.hasSession });
        return fail('ingress_host_unresolvable',
          `cannot express a session-bound ingress for ${JSON.stringify(evidence.hostDecision.basis)} — the CLI would silently attribute openclaw; sample refused before any write`,
          { status: 'failed' });
      }
      log('ingress', { mode: evidence.ingressMode, code: null, stdoutTail: null, stderrTail: null });
      // CORE-10 §9.3: the pain-record call may run the whole inline diagnosis
      // chain (diagnostician_async_cli) — it is model-facing and charges too.
      if (requestBudget && core10TransportMode(cfg) !== 'approved-real') {
        const verdict = requestBudget.claim({ purpose: `ingress:${sample.experimentPainId}` });
        if (!verdict.ok) {
          return fail('budget_exhausted', verdict.reasonCode, { status: 'budget_refused', nextAction: verdict.nextAction });
        }
        log('budget-claim', { purpose: `ingress:${sample.experimentPainId}`, spent: verdict.spent, requestCap: verdict.requestCap });
      }
      const ingress = await runPd(arm, recArgs, { workspaceDir: ws });
      // Full-trajectory contract: a binding failure is a SAMPLE failure —
      // never auto-re-record without the session (that changes the input
      // category of the research subject; TECH §7 / T3b §5.8C).
      if (ingress.code !== 0 && /session_not_found|sentinel/i.test(ingress.stdout + ingress.stderr)) {
        record.ingress.bindingFailure = {
          reason: 'session_not_found|sentinel',
          stdoutTail: ingress.stdout.slice(-1500),
          stderrTail: ingress.stderr.slice(-800),
        };
        record.ingressMode = 'ingress_binding_failed';
        log('ingress-binding-failed', { code: ingress.code, stdoutTail: ingress.stdout.slice(-1500), stderrTail: ingress.stderr.slice(-800) });
        return fail('ingress_binding_failed', 'session binding failed — the sample is NOT re-recorded without its session (input category must not change)', { status: 'ingress_binding_failed' });
      }
      record.ingressMode = evidence.ingressMode;
      log('ingress', { mode: evidence.ingressMode, code: ingress.code, stdoutTail: ingress.stdout.slice(-3000), stderrTail: ingress.stderr.slice(-1500) });
      try {
        const j = JSON.parse(ingress.stdout.slice(ingress.stdout.indexOf('{')));
        newTaskId = j.taskId ?? j.task_id ?? (j.pain ? j.pain.taskId : null) ?? (j.diagnosis ? j.diagnosis.taskId : null);
        record.ingressJson = j;
      } catch { /* stdout tail retained in log */ }
      // Recovery fix 2026-11-22 (intent ON/OFF pilot): `pain record` can exit 1
      // with status "degraded" while the diagnosis chain itself COMPLETED and
      // the stdout carries the real taskId — the reuse gate parked a duplicate
      // candidate for Owner review (reuse_review_required), which is a
      // legitimate research state, not an ingress failure. Discarding the
      // taskId here forced surplus re-records of the same pain.
      const ingressStatus = record.ingressJson?.status;
      if (newTaskId && ingress.code !== 0 && ingressStatus === 'degraded') {
        log('ingress-degraded-usable', {
          status: ingressStatus,
          message: String(record.ingressJson?.message ?? '').slice(0, 300),
          note: 'diagnosis chain completed; degradation = reuse gate parked a duplicate candidate — treated as a completed ingress',
        });
      } else if (ingress.code !== 0 || !newTaskId) {
        return fail('ingress_failed', `ingress exit=${ingress.code}, taskId=${newTaskId ?? 'none'}`);
      }
    } else {
      log('ingress', { mode: 'resumed', reusedTaskId: newTaskId });
    }
    record.newTaskId = newTaskId;
    if (!resumedTaskId) fs.writeFileSync(taskProof, JSON.stringify({unitDigest,taskId:newTaskId}));
    else record.ingress = prior.ingress;

    // 2) Diagnosis chain with lease-reaper CAS + one lease_conflict retry.
    // Recovery fix 2026-11-22 (intent ON/OFF pilot): `pain record` runs the
    // WHOLE diagnosis chain inline (internalization_auto_consumer). When the
    // ingress JSON already reports a completed chain (furthestStage reached,
    // parent task + router succeeded in the arm DB), the manual `diagnose run`
    // is redundant and can only fail lease acquisition ("Task is succeeded,
    // expected pending/retry_wait"). Skip it and synthesize the diag evidence
    // from the ingress JSON instead of waiting 10 minutes for a doomed retry.
    const chainAlreadyDiagnosed = (() => {
      const wsDbPre = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true });
      try {
        const parent = wsDbPre.prepare('SELECT status FROM tasks WHERE task_id = ?').get(newTaskId)?.status;
        const router = wsDbPre.prepare('SELECT status FROM tasks WHERE task_id = ?').get(`diag_router-${newTaskId}`)?.status;
        return { parent, router, done: parent === 'succeeded' && router === 'succeeded' };
      } finally { wsDbPre.close(); }
    })();
    let diag;
    if (chainAlreadyDiagnosed.done) {
      log('diagnose-run', {
        code: 0,
        skipped: 'already_succeeded',
        parentStatus: chainAlreadyDiagnosed.parent,
        routerStatus: chainAlreadyDiagnosed.router,
        note: 'pain record completed the diagnosis chain inline; redundant diagnose run skipped',
      });
      diag = { code: 0, stdout: JSON.stringify(record.ingressJson ?? { status: 'succeeded', taskId: newTaskId }), stderr: '' };
    } else {
      const reapNow = () => reapExpiredLeases(ws, newTaskId, new Date().toISOString());
      const reaped = reapNow();
      if (reaped > 0) log('lease-reap', { reaped });
      // CORE-10 §9.3: atomic pre-deduction BEFORE the model-facing call.
      if (requestBudget && core10TransportMode(cfg) !== 'approved-real') {
        const verdict = requestBudget.claim({ purpose: `diagnose:${newTaskId}` });
        if (!verdict.ok) {
          return fail('budget_exhausted', verdict.reasonCode, { status: 'budget_refused', nextAction: verdict.nextAction });
        }
        log('budget-claim', { purpose: `diagnose:${newTaskId}`, spent: verdict.spent, requestCap: verdict.requestCap });
      }
      diag = await runPd(arm, ['diagnose', 'run', '--task-id', newTaskId], { timeoutMs: 3 * 60 * 60_000, workspaceDir: ws });
      // A lease_conflict against an ALREADY-succeeded task is the spurious
      // inline-consumer condition — verify from the DB BEFORE burning the
      // 10-minute retry sleep; only a genuinely held lease waits and retries.
      if (diag.code !== 0 && /lease_conflict/i.test(diag.stdout + diag.stderr)) {
        const recheck = (() => {
          const wsDbRe = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true });
          try {
            return {
              parent: wsDbRe.prepare('SELECT status FROM tasks WHERE task_id = ?').get(newTaskId)?.status,
              router: wsDbRe.prepare('SELECT status FROM tasks WHERE task_id = ?').get(`diag_router-${newTaskId}`)?.status,
            };
          } finally { wsDbRe.close(); }
        })();
        if (recheck.parent === 'succeeded' && recheck.router === 'succeeded') {
          log('diagnose-already-succeeded', recheck);
          diag = { code: 0, stdout: JSON.stringify(record.ingressJson ?? { status: 'succeeded', taskId: newTaskId }), stderr: '' };
        } else {
          await new Promise((r2) => setTimeout(r2, 10 * 60_000));
          const reaped2 = reapNow();
          log('lease-reap-retry', { reaped: reaped2 });
          if (requestBudget && core10TransportMode(cfg) !== 'approved-real') {
            const retry = requestBudget.claim({purpose:'diagnosis-retry:' + newTaskId});
            if (!retry.ok) return fail('budget_exhausted', retry.reasonCode, {status:'budget_refused',nextAction:retry.nextAction});
          }
          diag = await runPd(arm, ['diagnose', 'run', '--task-id', newTaskId], { timeoutMs: 3 * 60 * 60_000, workspaceDir: ws });
          if (diag.code !== 0 && /lease_conflict/i.test(diag.stdout + diag.stderr)) {
            const recheck2 = (() => {
              const wsDbRe2 = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true });
              try {
                return {
                  parent: wsDbRe2.prepare('SELECT status FROM tasks WHERE task_id = ?').get(newTaskId)?.status,
                  router: wsDbRe2.prepare('SELECT status FROM tasks WHERE task_id = ?').get(`diag_router-${newTaskId}`)?.status,
                };
              } finally { wsDbRe2.close(); }
            })();
            if (recheck2.parent === 'succeeded' && recheck2.router === 'succeeded') {
              log('diagnose-already-succeeded-after-retry', recheck2);
              diag = { code: 0, stdout: JSON.stringify(record.ingressJson ?? { status: 'succeeded', taskId: newTaskId }), stderr: '' };
            }
          }
        }
      }
    }
    // Use the Stage A runner's actual persisted invocation receipts. A
    // missing receipt remains unevaluated, never a fabricated matching digest.
    const evidenceDb = new Database(path.join(ws, '.pd', 'state.db'), { readonly: true });
    try {
      const fields = evidenceDb.prepare('PRAGMA table_info(runs)').all().map((row) => row.name);
      const runs = fields.includes('input_payload') ? evidenceDb.prepare(
        fields.includes('attempt_number')
          ? 'SELECT run_id, input_payload FROM runs WHERE task_id = ? ORDER BY attempt_number ASC, run_id ASC'
          : 'SELECT run_id, input_payload FROM runs WHERE task_id = ? ORDER BY run_id ASC',
      ).all(`diag_rootcause-${newTaskId}`) : [];
      const validDigest = (v) => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v);
      record.requestEvidenceReceipts = runs.flatMap((run) => {
        let payload;
        try { payload = JSON.parse(run.input_payload); } catch { return []; }
        if (!payload || !['timePointProjectionDigest', 'sharedEvidenceDigest', 'finalRequestDigest'].every((key) => validDigest(payload[key]))) return [];
        return [{ runId: run.run_id, timePointProjectionDigest: payload.timePointProjectionDigest,
          sharedEvidenceDigest: payload.sharedEvidenceDigest, finalRequestDigest: payload.finalRequestDigest }];
      });
      if (record.requestEvidenceReceipts.length > 0 && record.requestEvidenceReceipts.length === runs.length) {
        const rawSourceDigest = computeFourWayDigests({rawSource: { snapshotSha256: cfg.snapshot.sha256, sample }}).rawSourceDigest;
        record.fourWayDigests = { rawSourceDigest, ...record.requestEvidenceReceipts.at(-1) };
      } else {
        record.requestEvidenceStatus = 'NOT_EVALUATED';
      }
    } finally { evidenceDb.close(); }
    log('diagnose-run', { code: diag.code, stdoutTail: diag.stdout.slice(-5000), stderrTail: diag.stderr.slice(-2000) });
    if (diag.code !== 0) {
      // PRI-1222: diagnose exits 1 when intake refused a candidate even though
      // the diagnosis chain succeeded — legitimate terminal (done-admission-refused).
      const intakeNow = (() => { try { return JSON.parse(diag.stdout).intake; } catch { return null; } })();
      const intakeCandsNow = intakeNow?.candidates ?? [];
      const diagOkNow = /"status":\s*"succeeded"/.test(diag.stdout);
      const allRefusedNow = intakeCandsNow.length > 0 && intakeCandsNow.every((c) => c.status === 'intake_failed');
      if (diagOkNow && allRefusedNow) {
        log('admission-refused', { exitCode: diag.code, refused: intakeCandsNow.map((c) => c.error ?? c.status) });
      } else {
        let category = 'diagnose_failed';
        if (/rate_limit/i.test(diag.stdout + diag.stderr)) category = 'provider_rate_limited';
        else if (/timed out|timeout/i.test(diag.stdout + diag.stderr)) category = 'provider_timeout';
        else if (/lease_conflict/i.test(diag.stdout + diag.stderr)) category = 'lease_conflict';
        return fail(category, `diagnose run exit=${diag.code}`);
      }
    }

    // 3) Formation: round-robin ALL THREE runner kinds.
    // Recovery fix 2026-11-22 (intent ON/OFF pilot): run-once leases the
    // workspace-oldest READY task of the kind, workspace-WIDE — and wakeOnce
    // skips non-ready candidates (retry_wait pending, blocked,
    // admission-refused), so an "oldest live task is ours" pre-check does
    // NOT bound what actually gets leased (PR #2750 review P1-2). Isolation
    // is therefore enforced INSIDE selection: every run-once invocation
    // carries --only-candidates <this chain's candidate ids>, and the CLI's
    // skipCandidate excludes every foreign task regardless of queue order.
    // The optional --formation-depth N stops after N complete candidate
    // chains (dreamer->philosopher->scribe) for upstream request-budget
    // control.
    const wsDb = path.join(ws, '.pd', 'state.db');
    const chainFormationSnapshot = () => {
      const sdb = new Database(wsDb, { readonly: true });
      try {
        const stageIds = [newTaskId, `diag_rootcause-${newTaskId}`, `diag_distiller-${newTaskId}`, `diag_router-${newTaskId}`];
        const cands = sdb.prepare(`SELECT candidate_id FROM principle_candidates WHERE task_id IN (?,?,?,?)`).all(...stageIds).map((c) => c.candidate_id);
        const like = cands.length > 0 ? `(${cands.map(() => 'task_id LIKE ?').join(' OR ')}) AND` : '1=0 AND';
        const rows = sdb.prepare(
          `SELECT task_id, task_kind, status, updated_at FROM tasks WHERE task_kind IN ('dreamer','philosopher','scribe') AND ${like} TRUE`,
        ).all(...cands.map((id) => `%${id}%`));
        const byTaskId = new Map(rows.map((r) => [r.task_id, r]));
        return { cands, byTaskId };
      } finally { sdb.close(); }
    };
    const loopLog = [];
    // PRI-1284 (PR #2750 review P1-3): the loop's exit REASON is part of the
    // terminal contract — three distinguishable states:
    //   'chain-terminal'    — formation finished: no live chain task remains;
    //   'depth-reached'     — the preregistered --formation-depth bound hit,
    //                         a by-design early stop;
    //   'budget-exhausted'  — the loop budget ran out while chain tasks were
    //                         still executable: NOT a completed unit, must
    //                         classify `incomplete` (and stay resumable —
    //                         `incomplete` is not in COMPLETED_TERMINAL_STATUSES).
    let formationOutcome = 'budget-exhausted';
    for (let i = 0; i < args.maxFormationLoops; i++) {
      const snap = chainFormationSnapshot();
      const chainTasks = [...snap.byTaskId.values()];
      const liveChain = chainTasks.filter((t) => ['pending', 'leased', 'running', 'retry_wait'].includes(t.status));
      const scribeSucceeded = chainTasks.filter((t) => t.task_kind === 'scribe' && t.status === 'succeeded').length;
      if (liveChain.length === 0) {
        loopLog.push({ i, note: 'chain-terminal', chainTasks: chainTasks.length });
        formationOutcome = 'chain-terminal';
        break;
      }
      if (args.formationDepth !== null && scribeSucceeded >= args.formationDepth) {
        loopLog.push({ i, note: 'formation-depth-reached', scribeSucceeded, remainingLive: liveChain.length });
        formationOutcome = 'depth-reached';
        break;
      }
      let ranWork = false;
      for (const runner of ['dreamer', 'philosopher', 'scribe']) {
        // Cheap skip only: don't invoke run-once when this chain has no live
        // task of the kind. Isolation itself is NOT decided here — it is
        // enforced inside wakeOnce selection by --only-candidates.
        const chainLiveOfKind = liveChain.filter((t) => t.task_kind === runner && ['pending', 'retry_wait'].includes(t.status));
        if (chainLiveOfKind.length === 0) continue;
        // Depth semantics: while a candidate chain of this arm is mid-flight
        // (a live philosopher/scribe exists), do NOT start another dreamer —
        // round-robin would otherwise launch every candidate's dreamer before
        // the first scribe lands and depth-1 could not bound the call count.
        if (runner === 'dreamer' && args.formationDepth !== null) {
          const midFlight = liveChain.some((t) => (t.task_kind === 'philosopher' || t.task_kind === 'scribe') && ['pending', 'leased', 'running', 'retry_wait'].includes(t.status));
          // A dreamer that left 'pending' (leased/running/succeeded/failed/
          // retry_wait) counts as a STARTED candidate chain; depth bounds how
          // many chains may ever start, so at most `depth` candidate chains
          // consume upstream requests in this arm.
          const startedChains = chainTasks.filter((t) => t.task_kind === 'dreamer' && t.status !== 'pending').length;
          if (midFlight || startedChains >= args.formationDepth) {
            loopLog.push({ i, runner, skipped: 'depth_in_flight', midFlight, startedChains });
            continue;
          }
        }
        // The allowlist rides INSIDE selection (PRI-1284): run-once may
        // legitimately return no_ready_tasks (e.g. our chain's tasks are all
        // in retry_wait backoff) while foreign tasks sit ahead — that is a
        // poll-again signal, never a foreign lease.
        // CORE-10 §9.3: atomic pre-deduction BEFORE the model-facing call.
        if (requestBudget && core10TransportMode(cfg) !== 'approved-real') {
          const verdict = requestBudget.claim({ purpose: `run-once:${runner}` });
          if (!verdict.ok) {
            return fail('budget_exhausted', verdict.reasonCode, { status: 'budget_refused', nextAction: verdict.nextAction, formationOutcome: 'budget-exhausted' });
          }
          log('budget-claim', { purpose: `run-once:${runner}`, spent: verdict.spent, requestCap: verdict.requestCap });
        }
        const once = await runPd(arm, ['runtime', 'internalization', 'run-once', '--runner', runner, '--only-candidates', snap.cands.join(',')], { timeoutMs: 30 * 60_000, workspaceDir: ws });
        let j = null;
        try { j = JSON.parse(once.stdout.slice(once.stdout.indexOf('{'))); } catch { /* raw */ }
        const decision = j?.decision ?? 'unknown';
        loopLog.push({ i, runner, code: once.code, decision, reason: j?.reason ?? null, taskId: j?.taskId ?? null });
        if (decision === 'leased' || decision === 'would_lease') ranWork = true;
      }
      if (!ranWork) {
        // Chain tasks are leased/running elsewhere (e.g. a live consumer) or
        // blocked on ordering — poll again on the next round.
        await new Promise((r2) => setTimeout(r2, 15_000));
      }
    }
    // Reconcile the exit state against a FINAL snapshot: tasks that were
    // leased/running when the budget ended may have completed meanwhile — a
    // chain with zero live tasks at this point IS finished.
    const finalSnap = chainFormationSnapshot();
    const finalLiveChain = [...finalSnap.byTaskId.values()].filter((t) => ['pending', 'leased', 'running', 'retry_wait'].includes(t.status));
    if (formationOutcome === 'budget-exhausted' && finalLiveChain.length === 0) {
      formationOutcome = 'chain-terminal';
    }
    const formationComplete = formationOutcome !== 'budget-exhausted';
    record.formationOutcome = formationOutcome;
    log('internalization-loop', { rounds: loopLog.length, formationDepth: args.formationDepth, formationOutcome, formationComplete, chainTasks: [...finalSnap.byTaskId.values()].map((t) => ({ kind: t.task_kind, status: t.status })), tail: loopLog.slice(-10) });

    // 4) Collect + STRICT terminal verification.
    record.artifacts = collectArtifacts(ws, newTaskId);
    // CORE-10 §4.3.3 (T06): archive THIS unit's database into the run dir
    // before the next unit wipes the shared shard workspace — metrics and
    // audits must read the unit's own frozen state, never the last writer's.
    record.unitDbRel = archiveUnitDb(ws, arm, sample.experimentPainId, rep);
    const chainDb = new Database(wsDb, { readonly: true });
    const finalRouter = chainDb.prepare('SELECT status FROM tasks WHERE task_id = ?').get(`diag_router-${newTaskId}`)?.status;
    const routerRun = record.artifacts.routerRun;
    chainDb.close();
    record.finalRouterStatus = finalRouter;
    const verification = { checks: {}, ok: false };
    const intake = (() => { try { return JSON.parse(diag.stdout).intake; } catch { return null; } })();
    const intakeCandidates = intake?.candidates ?? [];
    const allRefused = intakeCandidates.length > 0 && intakeCandidates.every((c) => c.status === 'intake_failed');
    record.admissionRefused = allRefused ? intakeCandidates.map((c) => ({ candidateId: c.candidateId, error: c.error })) : null;
    verification.admissionRefused = record.admissionRefused;
    const diagnoseStatusSucceeded = /"status":\s*"succeeded"/.test(diag.stdout);
    verification.checks.diagnoseOk = diag.code === 0 || diagnoseStatusSucceeded || allRefused;
    verification.checks.routerTaskSucceeded = finalRouter === 'succeeded';
    verification.checks.routerRunSucceeded = Boolean(routerRun);
    const schemaCheck = await validateStageArtifacts(arm, record.artifacts, newTaskId);
    verification.checks.stageArtifactsSchemaValid = schemaCheck.ok;
    verification.errors = schemaCheck.errors;

    // Legitimate defer / admission-refused classification (TECH §7 终态语义)
    // — shared, testable classifier in ab-lib. Candidates are REQUIRED for
    // every completed terminal: a verified chain with zero candidates is a
    // persistence anomaly → `incomplete`, never done-* (PRI-1256 r3).
    const candidateCount = record.artifacts.candidates?.length ?? 0;
    // Review 0006: the committer creates candidates for defer recommendations
    // too, so an all-defer diagnosis has candidateCount > 0 — classify defer
    // from the router artifact REGARDLESS of candidate presence.
    const deferOnly = finalRouter === 'succeeded'
      ? detectDeferOnly(record.artifacts.stageArtifacts) : false;
    verification.checks.candidatesPresent = candidateCount > 0;
    // PRI-1256 r4/r5 (P2-01): presence alone is not enough — the persisted
    // candidates must correspond 1:1 (recommendationRef + verbatim content +
    // kind + task_id/artifact_id/source_run_id anchors) to the committed
    // recommendations; the commit artifact must be bound to the ACTUAL
    // succeeded router run and identical to the router pi_artifact (Stage C
    // dual-write). Any deviation is a persistence anomaly -> fail-closed
    // `incomplete`.
    const routerPiArtifact = (record.artifacts.stageArtifacts ?? [])
      .filter((a) => a.source_task_id === `diag_router-${newTaskId}`).pop() ?? null;
    const linkage = verifyCandidateLinkage(record.artifacts.commitArtifact, record.artifacts.candidates, {
      piArtifact: routerPiArtifact,
      succeededRouterRunId: routerRun?.run_id ?? null,
    });
    verification.checks.candidatesComplete = linkage.ok;
    if (linkage.problems.length > 0) verification.candidateProblems = linkage.problems.slice(0, 8);
    // PRI-1284 (P1-3): formation completion is part of the terminal
    // contract — a budget-exhausted formation loop can never certify a
    // done-family terminal.
    verification.checks.formationComplete = formationComplete;
    // T04 (CORE-10 §4.3): the isolation must also HOLD after the run. A unit
    // that pulled later information into its workspace while executing cannot
    // count as a prospective time-point result, whatever its chain terminal.
    if (sample.timePoint) {
      const after = verifyTimePointWorkspace({
        workspace: ws, cutoff: sample.timePoint.cutoff,
        forbiddenTexts: forbiddenTimePointTexts(sample.timePoint), eventSession, phase: 'after-run',
      });
      record.workspaceIsolationAfterRun = after;
      verification.checks.timePointIsolationHeld = after.ok;
      if (!after.ok) {
        verification.errors = [...(verification.errors ?? []),
          'time-point isolation violated after the run: ' + after.problems.slice(0, 5).join('; ')];
      }
    }
    const isolationHeld = verification.checks.timePointIsolationHeld ?? true;
    const terminal = classifyTerminal({
      diagnoseOk: verification.checks.diagnoseOk,
      routerTaskSucceeded: verification.checks.routerTaskSucceeded,
      routerRunSucceeded: verification.checks.routerRunSucceeded,
      stageArtifactsSchemaValid: verification.checks.stageArtifactsSchemaValid,
      candidatesComplete: linkage.ok,
      admissionRefused: Boolean(allRefused),
      deferOnly,
      formationComplete,
    });
    verification.legitimateTerminal = terminal.legitimateTerminal;
    verification.ok = terminal.ok && isolationHeld;
    record.verification = verification;
    record.artifactsSha256 = sha256(JSON.stringify({
      stageArtifacts: (record.artifacts.stageArtifacts ?? []).map((a) => a.artifact_id),
      candidates: (record.artifacts.candidates ?? []).map((c) => c.candidate_id),
      formationArtifacts: (record.artifacts.formationArtifacts ?? []).map((a) => a.artifact_id),
    }));
    record.status = isolationHeld ? terminal.status : 'failed';
    if (!isolationHeld) record.errorCategory = 'time_point_isolation_violated';
    record.finishedAt = new Date().toISOString();
    fs.writeFileSync(repPath, JSON.stringify(record, null, 2) + '\n', 'utf8');
    return record;
  } catch (err) {
    record.status = 'failed';
    record.errorCategory = 'harness_exception';
    record.error = String(err?.message ?? err);
    record.finishedAt = new Date().toISOString();
    fs.writeFileSync(repPath, JSON.stringify(record, null, 2) + '\n', 'utf8');
    return record;
  }
}

(async () => {
  for (let si = 0; si < samples.length; si++) {
    const sample = samples[si];
    // GLOBAL sample index (CF-12): the sample's position in the FULL dataset,
    // invariant under any shard split.
    const globalIndex = globalIndexById.get(sample.experimentPainId);
    if (globalIndex === undefined) throw new Error(`sample ${sample.experimentPainId} not present in the full dataset samples list`);
    for (const rep of repsFor(sample.experimentPainId)) {
      const order = plannedArmOrder(dataset,sample,rep,args.runId,arms);
      const pair = [];
      for (const arm of order) {
        if (!arms.includes(arm)) continue;
        console.log(`[${new Date().toISOString()}] ${sample.experimentPainId} rep${rep} ${arm} (shard ${args.shardId}) …`);
        const r = await runSampleArm(sample, arm, rep);
        pair.push(r);
        console.log(`  -> ${r.status}${r.errorCategory ? ' (' + r.errorCategory + ')' : ''}`);
      }
      if (pair.length === 2) {
        const receipts = pair.map((r) => r.requestEvidenceReceipts ?? []);
        let parity = 'NOT_EVALUATED';
        if (pair.every((r) => r.fourWayDigests)) {
          try {
            assertSharedEvidenceParity(pair[0].fourWayDigests, pair[1].fourWayDigests);
            if (receipts.some((list) => list.some((r) => r.sharedEvidenceDigest !== list[0].sharedEvidenceDigest))) {
              throw new Error('SHARED_EVIDENCE_MISMATCH: evidence differed within retry attempts');
            }
            parity = 'MATCHED';
          } catch { parity = 'MISMATCH'; }
        }
        const blockedParity = parity === 'MISMATCH'
          || ((args.requireRequestDigests || cfg.qualification) && parity !== 'MATCHED');
        manifest.evidenceParity ??= {};
        manifest.evidenceParity[`${sample.experimentPainId}:${rep}`] = {
          status: parity,
          arms: Object.fromEntries(pair.map((r) => [r.arm, r.fourWayDigests ?? null])),
        };
        writeJsonFileSyncAtomic(manifestPath, manifest);
        for (const r of pair) {
          if (reusedCompletedRecords.has(r)) continue;
          r.sharedEvidenceParity = parity;
          if (blockedParity) {
            r.statusBeforeEvidenceCheck = r.status;
            r.status = 'failed';
            r.errorCategory = 'shared_evidence_parity_failed';
          }
          fs.writeFileSync(recordPath(sample.experimentPainId, r.arm, rep), JSON.stringify(r, null, 2) + '\n', 'utf8');
        }
        if (blockedParity) {
          throw new Error(`SHARED_EVIDENCE_${parity}: actual adapter receipt unavailable or differs for ${sample.experimentPainId}`);
        }
      }
    }
  }
  manifest.updatedAt = new Date().toISOString();
  writeJsonFileSyncAtomic(manifestPath, manifest);
  console.log('run complete ->', dir);
})();
