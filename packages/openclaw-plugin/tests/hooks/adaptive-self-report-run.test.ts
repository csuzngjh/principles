import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getDefaultPdConfig, SqliteActivationStateStore, SqliteConnection } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  buildActivePrinciplePromptContext, recordConversationIngestionConsent,
  resolveCurrentAuthorizedActivationByPrincipleId,
} from '@principles/host-runtime';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { clearPrincipleApplicationLedgerCache } from '../../src/core/principle-application-ledger.js';
import { clearSession, flushAllSessions, initPersistence } from '../../src/core/session-tracker.js';
import { handleLlmOutput } from '../../src/hooks/llm.js';
import { handleBeforePromptBuild, beginAdaptivePromptInvocation } from '../../src/hooks/prompt.js';
import { rememberAdaptivePrincipleResolution } from '../../src/hooks/adaptive-principle-resolution.js';
import { primeOpenclawTestDatabases } from '../test-utils.js';

const dirs: string[] = [];
const sessions = ['session-same-project','session-different'];
const pid = 'P-AUDIT-ADAPTIVE';
const v1 = {activationId:'act-v1', artifactId:'art-v1', text:'Original requirement: read the changed documentation before replying.'};
const v2 = {activationId:'act-v2', artifactId:'art-v2', text:'Revised requirement: run the documentation checker before replying.'};
const log = {info:vi.fn(),warn:vi.fn(),error:vi.fn(),debug:vi.fn()};
const entry = {hooks:{allowConversationAccess:true}};

afterEach(() => {
  clearPrincipleApplicationLedgerCache();
  WorkspaceContext.clearCache();
  for (const dir of dirs.splice(0)) {
    for (const sid of sessions) clearSession(sid,dir);
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

function createWorkspace() {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pd-adaptive-run-audit-'));
  dirs.push(dir);
  primeOpenclawTestDatabases(dir);
  const c = getDefaultPdConfig();
  c.features = {...c.features, principle_receipt_self_report:{category:'quiet',enabled:true}};
  fs.writeFileSync(path.join(dir,'.pd','config.yaml'),JSON.stringify(c));
  expect(recordConversationIngestionConsent(dir,'openclaw',{decision:'granted',decidedVia:'owner_directive',disclosureVersion:'test-v1',evidenceRef:'isolated-run-audit'}).ok).toBe(true);
  initPersistence(path.join(dir,'.state'));
  return dir;
}

async function activate(workspaceDir:string, version:typeof v1, n:number) {
  // Repository test setup: a validated, explicitly approved fixture artifact.
  // The real runtime reads/revalidates it. This is not an authentication test.
  const conn=new SqliteConnection({workspaceDir});
  try {
    const db=conn.getDb();
    const at=new Date().toISOString();
    db.prepare(`INSERT INTO pi_artifacts (artifact_id,artifact_kind,source_task_id,source_principle_id,lineage_artifact_ids,validation_status,content_json,created_at,updated_at)
      VALUES (?, 'principle', ?, ?, '[]', 'validated', ?, ?, ?)`).run(version.artifactId,`task-${n}`,pid,JSON.stringify({principleId:pid,principleVersion:n,text:version.text}),at,at);
    db.prepare(`INSERT INTO approvals (approval_id,artifact_id,channel,risk_level,status,confidence,requested_at,decided_at,decided_by)
      VALUES (?, ?, 'prompt', 'low', 'approved', 1, ?, ?, 'fixture-owner')`).run(`approval-${n}`,version.artifactId,at,at);
    const store=new SqliteActivationStateStore(conn);
    if(n===2) expect(await store.deactivateActivation(v1.activationId,at)).toBe(true);
    await store.recordActivation({activationId:version.activationId,idempotencyKey:`${version.artifactId}::prompt`,artifactId:version.artifactId,channel:'prompt',action:'prompt_activate',targetRef:`ledger://${pid}`,activatedAt:at,deactivatedAt:null});
  } finally {conn.close();}
}

async function inject(workspaceDir:string,sessionId:string,runId:string, version:typeof v1) {
  const adaptiveActivation = {enabled:true,workspaceDir,principleId:pid,softTimeoutMs:15000,expiresAt:new Date(Date.now()+60000).toISOString()};
  const ctx={workspaceDir,sessionId,runId,trigger:'user',api:{logger:log,pluginConfig:{adaptiveActivation},pluginEntry:entry}};
  const current=await resolveCurrentAuthorizedActivationByPrincipleId({workspaceDir,principleId:pid});
  expect(current).toMatchObject({ok:true,activationId:version.activationId,artifactId:version.artifactId});
  if(!current.ok) throw new Error('approved fixture unresolved');
  const target={activationId:current.activationId,artifactId:current.artifactId};
  const hookInvocationId=beginAdaptivePromptInvocation(ctx as never,target,'shared');
  rememberAdaptivePrincipleResolution(hookInvocationId,{principleId:pid,...target});
  const selected=await buildActivePrinciplePromptContext({workspaceDir,adaptivePriority:target,hookInvocationId,deadlineAt:Date.now()+10000});
  expect(selected.adaptivePacking).toMatchObject({targetActivationId:version.activationId,targetArtifactId:version.artifactId,targetBody:expect.any(String)});
  const delivered=await handleBeforePromptBuild({prompt:'Please update and check the local documentation.',messages:[],currentUserMessage:'Check the local documentation',currentUserMessageId:runId} as never,ctx as never,selected);
  expect(delivered?.prependSystemContext).toContain(version.text);
  WorkspaceContext.fromHookContext(ctx).eventLog.flush();
}
function complete(workspaceDir:string,sessionId:string,runId:string|undefined, text:string){
  handleLlmOutput({assistantTexts:[text],runId,provider:'fixture',model:'fixed-local'} as never,{workspaceDir,sessionId,pluginConfig:entry,logger:log} as never);
}
function readRows(workspaceDir:string){
  const db=new SqliteConnection({workspaceDir,readonly:true,bootstrapIfMissing:false});
  try {
    return {
      receipt:db.getDb().prepare(`SELECT session_id, activation_id
        FROM principle_applications WHERE principle_id=? AND kind='self_reported'`).all(pid),
      deliveries:db.getDb().prepare(`SELECT activation_id,json_extract(native_refs_json,'$.sessionId') AS session_id,
        json_extract(native_refs_json,'$.runId') AS run_id,
        json_extract(payload_json,'$.confirmation') AS confirmation FROM intervention_evidence_records
        WHERE principle_id=? AND record_kind='delivery' ORDER BY activation_id`).all(pid),
      claims:db.getDb().prepare(`SELECT activation_id,json_extract(native_refs_json,'$.sessionId') AS session_id,
        json_extract(native_refs_json,'$.runId') AS run_id,
        json_extract(payload_json,'$.proofMethod') AS proof_method,
        json_extract(content_ref_json,'$.artifactId') AS artifact_id FROM intervention_evidence_records
        WHERE principle_id=? AND record_kind='application' ORDER BY activation_id`).all(pid),
    };
  } finally {db.close();}
}
function cold(workspaceDir:string) {
  flushAllSessions();
  for(const sid of sessions) clearSession(sid,workspaceDir);
  clearPrincipleApplicationLedgerCache();
  WorkspaceContext.clearCache();
  initPersistence(path.join(workspaceDir,'.state'));
}

it.each(['positive','late original after revision','cold replay late original after revision','other session same run id','two revisions in same run','no native receipt','no native run','first self-report stays immutable'] as const)(
  'native prompt/LLM receipt linkage %s', async lane=>{
    const dir=createWorkspace();
    await activate(dir,v1,1);
    await inject(dir,sessions[0],'original-run',v1);
    const first=readRows(dir);
    expect(first.deliveries).toEqual([{activation_id:'act-v1',session_id:sessions[0],run_id:'original-run',confirmation:'submitted'}]);
    const text = `📌 应用了你的原则「${pid}」：先阅读了已修改的本地说明文档`;
    if (lane === 'first self-report stays immutable') {
      complete(dir, sessions[0], 'original-run', text);
    }
    const beforeReplacement = readRows(dir);
    if (lane !== 'positive') {
      await activate(dir, v2, 2);
      const replacementRun = lane === 'two revisions in same run' ? 'original-run' : 'replacement-run';
      await inject(dir, sessions[0], replacementRun, v2);
      expect(readRows(dir).deliveries).toEqual([
        { activation_id: 'act-v1', session_id: sessions[0], run_id: 'original-run', confirmation: 'submitted' },
        { activation_id: 'act-v2', session_id: sessions[0], run_id: replacementRun, confirmation: 'submitted' },
      ]);
    }
    const sessionId = lane === 'other session same run id' ? sessions[1] : sessions[0];
    const outputRun = lane === 'no native run' ? undefined
      : lane === 'no native receipt' ? 'unsubmitted-run'
        : lane === 'first self-report stays immutable' ? 'replacement-run' : 'original-run';
    if (lane === 'cold replay late original after revision') cold(dir);
    complete(dir, sessionId, outputRun, text);
    const initial = readRows(dir);
    const trajectory = new Database(resolveTrajectoryDbPath(dir), { readonly: true });
    try {
      if (outputRun) {
        const outcomes = trajectory.prepare('SELECT task_id,outcome FROM task_outcomes WHERE session_id=?').all(sessionId);
        expect(outcomes).toContainEqual({ task_id: outputRun, outcome: 'completed' });
      }
    } finally {
      trajectory.close();
    }
    cold(dir);
    complete(dir, sessionId, outputRun, text);
    expect(readRows(dir)).toEqual(initial);
    if (lane === 'other session same run id' || lane === 'two revisions in same run'
      || lane === 'no native receipt' || lane === 'no native run') {
      expect(initial.receipt).toEqual([]);
      expect(initial.claims).toEqual([]);
    } else {
      expect(initial.receipt).toEqual([{ session_id: sessionId, activation_id: 'act-v1' }]);
      expect(initial.claims).toMatchObject([{
        session_id: sessionId,
        activation_id: 'act-v1',
        artifact_id: 'art-v1',
        proof_method: 'agent_claimed',
      }]);
      if (lane === 'first self-report stays immutable') {
        expect(initial.receipt).toEqual(beforeReplacement.receipt);
        expect(initial.claims).toEqual(beforeReplacement.claims);
      }
    }
  },
);
