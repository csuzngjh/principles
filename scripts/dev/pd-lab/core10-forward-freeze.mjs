import { fork } from 'node:child_process';
// Opt-in Lab preload. Never imported by an installed product entry point.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { channel } from 'node:diagnostics_channel';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { inspectForwardObservationAuthorization } from '@principles/core/runtime/forward-observation-scope';
import { runSnapshotPipeline } from '../../../experiment/prompt-v2/scripts/snapshot-and-discover.mjs';
import { assertRevocationsFresh } from './decision-revocations.mjs';

const digest = b => createHash('sha256').update(b).digest('hex');
function check(ok, reason) {
  if (!ok) throw new Error('CORE10_FREEZE_REFUSED ' + reason);
}
function pinned(file, expected) {
  check(typeof file === 'string' && path.isAbsolute(file), 'path');
  const bytes = fs.readFileSync(file);
  check(digest(bytes) === expected, 'digest');
  return JSON.parse(bytes.toString('utf8'));
}
function permission(event, file, sha) {
  const plan = pinned(file,sha);
  const grant = inspectForwardObservationAuthorization(event.workspace,event.host);
  check(grant.ok && grant.generationDigest === event.generation && event.generation === plan.generation &&
    plan.host === event.host && plan.workspace === fs.realpathSync.native(event.workspace) &&
    plan.purpose === 'core10-forward-freeze' && (grant.mode === 'synthetic_fixture' || grant.purpose === plan.purpose), 'grant');
  check(Number.isSafeInteger(plan.limit) && plan.limit > 0 && path.isAbsolute(plan.out) &&
    path.isAbsolute(plan.revocations) && fs.realpathSync.native(plan.out) === plan.out, 'destination');
  const relative = path.relative(fs.realpathSync.native(event.workspace),plan.out);
  check(relative.startsWith('..'+path.sep) || path.isAbsolute(relative), 'destination inside source');
  const ids = [];
  for (const scope of ['d3','d6']) {
    const ref = plan[scope];
    const d = pinned(ref.file,ref.sha256);
    check(d.kind === 'owner-decision' && d.scope === scope && d.approved === true && d.withdrawn === false &&
      !Object.hasOwn(d,'withdrawnAt') && !Object.hasOwn(d,'withdrawalRef') &&
      typeof d.approvalEvidence === 'string' && d.approvalEvidence.trim() &&
      typeof d.retainUntil === 'string' && Date.parse(d.retainUntil) > Date.now() &&
      typeof d.decisionId === 'string' && d.decisionId.trim() && d.host === plan.host && d.workspace === plan.workspace &&
      d.generation === plan.generation && d.purpose === plan.purpose && d.out === plan.out && d.limit === plan.limit &&
      d.revocations === plan.revocations && d.fullFidelity === true && typeof d.effectiveAt === 'string' &&
      typeof d.expiresAt === 'string' && Date.parse(d.effectiveAt) <= Date.now() && Date.now() < Date.parse(d.expiresAt),scope);
    ids.push(d.decisionId);
  }
  check(ids[0] !== ids[1], 'distinct decisions');
  if (grant.mode === 'real_pilot') {
    check(plan.revocations === fileURLToPath(new URL('./decision-revocations.json',import.meta.url)), 'registry');
  }
  assertRevocationsFresh(plan.revocations,grant.decisionId ? [...ids,grant.decisionId] : ids);
  return {plan,ids};
}
function reserve(plan) {
  for (let i=1;i<=plan.limit;i++) {
    const dir = path.join(plan.out,'capture-'+i);
    try { fs.mkdirSync(dir,{mode:0o700}); return dir; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  throw new Error('CORE10_FREEZE_QUOTA');
}
function readOpportunity(trajectory,event) {
  const db = new Database(trajectory,{readonly:true,fileMustExist:true,timeout:50});

  try {
    return db.prepare(`SELECT o.pre_received_at,e.captured_at,e.host_version,e.runtime_version,e.model_config_digest,
      e.agent_config_digest,e.repo_commit,e.workspace_state_digest,e.feature_flags_digest
      FROM observation_opportunities o JOIN environment_snapshots e USING(opportunity_id)
      WHERE o.opportunity_id=? AND o.host_kind=? AND o.identity_status='complete'
      AND o.gate_decision_at IS NULL AND e.capture_kind='before_tool_call' AND e.session_id=o.host_session_id AND e.host_kind=o.host_kind`).get(event.opportunityId,event.host);
  } finally { db.close(); }
}
async function freeze(event,file,sha,deadline) {
  const {plan,ids} = permission(event,file,sha);
  // A missing fact in the committed event cannot be recovered by copying it.
  // Recheck the frozen row below to reject races after this read-only gate.
  const live = readOpportunity(resolveTrajectoryDbPath(event.workspace),event);
  check(live && live.captured_at === live.pre_received_at &&
    Object.values(live).every(value=>typeof value==='string' && value.trim()),'incomplete environment');
  check(Date.now() < deadline,'deadline before reservation');
  const dir = reserve(plan);
  permission(event,file,sha);
  // Incomplete slots stay charged and quarantined. Only receipt.json marks success.
  const outDir = path.join(dir,'version');
  const result = await runSnapshotPipeline({sourceWorkspace:event.workspace,outDir,d3Ref:ids[0],d6Ref:ids[1]});
  check(result.ok && result.published,'unstable');
  const snap = path.join(outDir,'snapshot');
  const bytes = fs.readFileSync(path.join(snap,'snapshot-manifest.json'));
  const manifest = JSON.parse(bytes.toString('utf8'));
  const cutoff = manifest.capture.consistentAt;
  const trajectory = fs.readFileSync(path.join(snap,'trajectory.db'));
  check(digest(trajectory) === manifest.components.trajectoryDb.sha256 && manifest.components.trajectoryDb.wal === 'ABSENT'
    && manifest.consistencyStatus === 'CONSISTENT_WITHIN_WINDOW' && Number.isFinite(Date.parse(cutoff)), 'manifest');
  // Do not create WAL/SHM sidecars inside the sealed tree.
  const row = readOpportunity(trajectory,event);
  check(row && Date.parse(row.pre_received_at)<=Date.parse(cutoff) && row.captured_at===row.pre_received_at,'event');
  const missing = Object.keys(row).filter(k=>!row[k]);
  const receipt = {opportunityId:event.opportunityId,cutoff,manifestSha256:digest(bytes),d3:ids[0],d6:ids[1],
    planSha256:sha,missing,status:missing.length?'INCOMPLETE':'PENDING_REVIEW'};
  permission(event,file,sha);
  fs.writeFileSync(path.join(dir,'receipt.tmp'),JSON.stringify(receipt),{flag:'wx',mode:0o600});
  return dir;
}

// Backup, hashing and SQLite never run on the hook event loop. Only the
// waiting parent can publish. A late or orphaned child cannot release a sample.
async function boundedFreeze(event,file,sha,limitMs) {
  const started = performance.now();
  const deadline = Date.now() + limitMs;
  const {workspace,host,opportunityId,generation} = event;
  const env = {};
  for (const key of ['PATH','Path','SystemRoot','TEMP','TMP','TMPDIR','PD_FORWARD_SYNTHETIC_FIXTURE_NONCE']) {
    if (process.env[key]) env[key]=process.env[key];
  }
  const child = fork(fileURLToPath(import.meta.url),['--capture-child'],{
    env,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,
  });
  let timer;
  try {
    const dir = await new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(new Error('CORE10_FREEZE_TIMEOUT')),limitMs);
      child.once('error',reject);
      child.once('exit',()=>reject(new Error('CORE10_FREEZE_INCOMPLETE')));
      child.once('message',resolve);
      child.send({event:{workspace,host,opportunityId,generation},file,sha,deadline});
    });
    check(typeof dir==='string' && performance.now()-started < limitMs,'timeout');
    const {plan}=permission(event,file,sha);
    check(path.dirname(dir)===plan.out && /^capture-[1-9][0-9]*$/.test(path.basename(dir)) &&
      fs.realpathSync.native(dir)===dir && performance.now()-started < limitMs,'publication');
    fs.renameSync(path.join(dir,'receipt.tmp'),path.join(dir,'receipt.json'));
  } finally {
    clearTimeout(timer);
    if (child.exitCode===null) child.kill('SIGKILL');
    child.unref();
  }
}
if (process.argv[2]==='--capture-child' && process.send && process.argv[1]===fileURLToPath(import.meta.url)) {
  process.once('disconnect',()=>process.exit(1));
  process.once('message',async ({event,file,sha,deadline})=>{
    try { process.send(await freeze(event,file,sha,deadline)); }
    catch { process.exitCode=1; process.disconnect(); }
  });
}

export function subscribeForwardFreeze(file,sha,limitMs=500) {
  check(Number.isInteger(limitMs) && limitMs>0 && limitMs<=2000,'deadline');
  const boundary = channel('pd.forward.pre-gate.committed');
  let busy = false;
  const observe = event => {
    if (!Array.isArray(event?.pending)) return;
    // Never queue a later snapshot for a missed decision point.
    if (busy) {
      event.pending.push(Promise.reject(new Error('CORE10_FREEZE_BUSY')));
      return;
    }
    busy = true;
    event.pending.push(boundedFreeze(event,file,sha,limitMs).finally(()=>{busy=false;}));
  };
  boundary.subscribe(observe);
  return () => boundary.unsubscribe(observe);
}
if (process.env.PD_LAB_FREEZE_PLAN) {
  try {
    subscribeForwardFreeze(process.env.PD_LAB_FREEZE_PLAN,process.env.PD_LAB_FREEZE_SHA256,
      Number(process.env.PD_LAB_FREEZE_TIMEOUT_MS ?? 500));
  } catch {
    console.error('CORE10_FREEZE_DISABLED: invalid deadline, expected 1..2000 ms');
  }
}
