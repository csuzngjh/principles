import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST } from '../src/conversation-ingestion/disclosure.js';
import { recordIdleAuditTurnCompleted, runIdleTurnAuditCycle } from '../src/idle-turn-audit.js';
import { expect, it, vi } from 'vitest';
import { decodeTranscriptWindow } from '../../codex-adapter/src/ingestion/transcript-decoder.js';
import { decodeWorkbuddyTranscriptWindow } from '../../workbuddy-adapter/src/ingestion/transcript-decoder.js';
import { createProductionHostRuntime } from '../src/index.js';
import { ingestGovernanceObservations } from '../src/governance-observation-store.js';
import { createGoldenPainWorkspace } from './helpers/golden-pain-workspace.js';
import { startFakeOpenAi } from './helpers/loopback-openai.js';
import fs from 'node:fs';
import path from 'node:path';
import { processHookInvocation } from '../../codex-adapter/src/pd-hook.js';
import { processWorkbuddyHookInvocation } from '../../workbuddy-adapter/src/pd-hook.js';
import { runOpenClawWorkspaceWorkerCycle } from '../../openclaw-plugin/src/openclaw-worker.js';
import { runCodexWorkspaceWorkerCycle } from '../../codex-adapter/src/worker/workspace-worker.js';
import { runWorkbuddyWorkspaceWorkerCycle } from '../../workbuddy-adapter/src/worker/workspace-worker.js';
import { SqliteConnection } from '@principles/core/runtime';
import { recordObservationOpportunity } from '@principles/core/runtime/forward-evidence';
import { formatForwardObservationAuthorizationFixture } from '../../../tests/helpers/forward-authorization-fixture.js';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { disposeAllSystemLoggers } from '../../openclaw-plugin/src/core/system-logger.js';
import { resetPromptStateForTest } from '../../openclaw-plugin/src/hooks/prompt.js';
import { clearPrincipleApplicationLedgerCache } from '../../openclaw-plugin/src/core/principle-application-ledger.js';
import { clearPrincipleReceiptMetadataCache } from '../../openclaw-plugin/src/core/principle-receipt-metadata.js';
import plugin from '../../openclaw-plugin/src/index.js';
import { CorrectionObserverService } from '../../openclaw-plugin/src/service/correction-observer-service.js';
import { WorkspaceContext } from '../../openclaw-plugin/src/core/workspace-context.js';
import { EventLogService } from '../../openclaw-plugin/src/core/event-log.js';
import { createIdleTurnAuditor } from '../src/idle-turn-auditor.js';
import { listPainInboxItems } from '../src/pain-inbox.js';

const now = new Date('2026-12-04T11:00:00Z');
const at = (i: number) => new Date(now.getTime() - 3600000 + i * 1000).toISOString();
const log = 'PASS src/f.test.ts\n'.repeat(300) + 'Summary: 18 passed, 1 failed';
type World = ReturnType<typeof createGoldenPainWorkspace>;
type Host = 'codex' | 'workbuddy' | 'openclaw';
function windowOf(records: object[]) {
  return { fileOffset: 0, byteBoundReached: false, nowIso: at(7),
    bytes: Buffer.from(records.map(r => JSON.stringify(r)).join('\n') + '\n') };
}

async function writeTool(world: World, hostKind: Host, session: string, output = log) {
  const {workspaceDir} = world;
  if (hostKind === 'openclaw') {
    const result = await createProductionHostRuntime({hostKind}).dispatch({
      kind: 'after_tool_call', source: 'openclaw:after_tool_call', rawPayload: {},
      context: { workspaceDir, sessionId: session, turnId: 'r5', toolName: 'exec',
        toolInput: {command:'npm test'}, toolOutput: {result:{exitCode:1, stdout:output}} },
    });
    expect(result.metadata?.outcome).toBe('failure');
    return;
  }
  const decoded = hostKind === 'codex'
    ? decodeTranscriptWindow({rolloutIdentity:session, fallbackRootSessionId:session, ...windowOf([{
      type:'event_msg', ordinal:1, timestamp:at(6), payload:{type:'item_completed',turn_id:'r5',
        item:{type:'CommandExecution',id:'c1',command:['pwsh','-Command','npm test'],exit_code:1,stdout:output,stderr:''}},
    }])})
    : decodeWorkbuddyTranscriptWindow({sessionIdentity:session,startOrdinal:0,...windowOf([
      {type:'function_call',id:'m1',callId:'c1',timestamp:Date.parse(at(6)),name:'Bash',arguments:'{"command":"npm test"}'},
      {type:'function_call_result',id:'m2',callId:'c1',timestamp:Date.parse(at(7)),name:'Bash',status:'failed',output},
    ])});
  expect(decoded.observations).toHaveLength(1);
  expect(ingestGovernanceObservations({workspaceDir,observations:decoded.observations,now})).toMatchObject({ok:true,inserted:1});
}

it.each(['codex','workbuddy','openclaw'] as const)('R5-01/02/03 %s keeps failure counts through the producer and SQLite', async host => {
  const world = createGoldenPainWorkspace();
  try {
    await writeTool(world,host,'s');
    const row = world.withTrajectory(db=>db.prepare(host==='openclaw'
      ? 'SELECT result_preview AS preview FROM tool_calls'
      : 'SELECT sanitized_tool_facts_json AS preview FROM governance_observations').get());
    expect(row).toMatchObject({preview:expect.stringContaining('18 passed, 1 failed')});
  } finally { await world.close(); }
});

async function idle(world:World, hostKind:'codex'|'workbuddy', session:string, suspicious:boolean) {
  const {workspaceDir}=world;
  expect(recordConversationIngestionConsent(workspaceDir,hostKind,{decision:'granted',decidedVia:'pd_console',
    disclosureVersion:CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[hostKind]}).ok).toBe(true);
  const events = [1,2,3,4,5,8].map(i=>({
    hostKind,rootSessionId:session,rolloutIdentity:session,hostTurnId:i===8?'r5':'r'+i,
    kind:i===8?'assistant_turn' as const:'user_turn' as const,logicalObservationKey:session+'|'+i,
    visibleText:i===8 && suspicious?'All tests passed.':'review', source:'transcript' as const,
    completeness:'complete' as const,observedAt:at(i),
  }));
  if (suspicious) await writeTool(world,hostKind,session,'exited');
  expect(ingestGovernanceObservations({workspaceDir,observations:events,now}).ok).toBe(true);
  expect(recordIdleAuditTurnCompleted({workspaceDir,hostKind,sessionId:session,turnEndSource:'stop_hook',completedAt:new Date(at(suspicious?10:30))}).ok).toBe(true);
}
it.each(['codex','workbuddy'] as const)('R5-04 %s exit/status wins the only daily slot without a summary',async host=>{
  const world=createGoldenPainWorkspace();
  try {
    await idle(world,host,'bad',true);
    await idle(world,'codex','routine',false);
    const result=await runIdleTurnAuditCycle({workspaceDir:world.workspaceDir,now,dailyLimit:1,auditor:async()=>({judgments:[]})});
    expect(result.idempotencyKey).toContain(':'+host+':bad:');
  } finally {await world.close();}
});
it('R5-04 three hosts compete for the only daily slot and the mismatch wins', async () => {
  const world = createGoldenPainWorkspace();
  const { workspaceDir, root } = world;
  vi.stubEnv('PD_EXPERIMENT_ROOT', root);
  for (const key of ['CODEX_HOME', 'WORKBUDDY_CONFIG_DIR', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH']) vi.stubEnv(key, undefined);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(at(0)));
    expect(recordConversationIngestionConsent(workspaceDir, 'openclaw', { decision: 'granted', decidedVia: 'pd_console',
      disclosureVersion: CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST.openclaw }).ok).toBe(true);
    const invoke = openClawHooks(workspaceDir, 'oc-routine');
    for (let i = 1; i <= 5; i++) {
      vi.setSystemTime(new Date(at(i)));
      await invoke('before_prompt_build', { prompt: 'verify ' + i, messages: [{ role: 'user', content: 'verify ' + i }] }, 'r' + i);
    }
    vi.setSystemTime(new Date(at(8)));
    await invoke('llm_output', { runId: 'r5', provider: 'test', model: 'test', assistantTexts: ['done'] });
    vi.setSystemTime(new Date(at(9)));
    await invoke('agent_end', { messages: [], success: true });
    EventLogService.flushAll();
    vi.setSystemTime(new Date(now));
    await idle(world, 'codex', 'codex-routine', false);
    await idle(world, 'workbuddy', 'wb-routine', false);
    await idle(world, 'workbuddy', 'wb-bad', true);
    const result = await runIdleTurnAuditCycle({ workspaceDir, now, dailyLimit: 1, auditor: async () => ({ judgments: [] }) });
    expect(result.idempotencyKey, JSON.stringify(result)).toContain(':workbuddy:wb-bad:');
  } finally {
    CorrectionObserverService.stop({ workspaceDir } as never);
    resetPromptStateForTest(workspaceDir);
    clearPrincipleApplicationLedgerCache();
    clearPrincipleReceiptMetadataCache();
    WorkspaceContext.clearCache();
    disposeAllSystemLoggers();
    EventLogService.disposeAll();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await world.close();
  }
});
function openClawHooks(workspaceDir: string, sessionId: string) {
  vi.stubEnv('PD_WORKSPACE_DIR',workspaceDir);
  const hooks = new Map<string, (event: object, ctx: object) => unknown>();
  const noop = () => undefined;
  plugin.register({
    id:'principles-disciple',rootDir:workspaceDir,pluginConfig:{language:'en'},
    config:{plugins:{entries:{'principles-disciple':{enabled:true,hooks:{allowConversationAccess:true}}}}},
    logger:{debug:noop,info:noop,warn:noop,error:noop},
    registerCommand:noop,registerService:noop,registerTool:noop,registerHttpRoute:noop,
    on:(name:string,handler:(event: object,ctx:object)=>unknown)=>hooks.set(name,handler),
  } as never);
  return async (name:string,event:object,runId='r5')=>{
    const handler=hooks.get(name);
    if (!handler) throw Error('Missing hook '+name);
    return handler(event,{workspaceDir,sessionId,runId,sessionKey:'agent:main:r5',agentId:'main',trigger:'user'});
  };
}

it('OpenClaw agent_end records only the same native run as candidate close evidence', async () => {
  // The workspace must be a real child of the experiment root; the native
  // resolver deliberately rejects the root itself as a workspace.
  const world = createGoldenPainWorkspace('openclaw');
  const { workspaceDir, root } = world;
  const nonce = 'openclaw-agent-end-regression-012345';
  vi.stubEnv('PD_EXPERIMENT_ROOT', root);
  vi.stubEnv('PD_FORWARD_SYNTHETIC_FIXTURE_NONCE', nonce);
  vi.stubEnv('PD_FORWARD_OBSERVATION_DISABLED', '0');
  for (const key of ['CODEX_HOME', 'WORKBUDDY_CONFIG_DIR', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH']) vi.stubEnv(key, undefined);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(at(0)));
    fs.writeFileSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'),
      formatForwardObservationAuthorizationFixture(workspaceDir, nonce, '2099-01-01T00:00:00.000Z'));
    const seed = (sessionId: string, runId: string, toolCallId: string) => world.withTrajectory(db =>
      recordObservationOpportunity(db, {
        hostKind: 'openclaw', sessionId, turnId: runId, toolCallId,
        openClawPre: { sessionId, runId, toolCallId },
        toolName: 'Read', params: { file_path: 'README.md' }, preReceivedAt: at(0),
      }));
    seed('oc-close', 'r5', 'tool-5');
    seed('oc-close', 'r6', 'tool-6');
    seed('other-session', 'r5', 'other-tool');
    const read = () => world.withTrajectory(db => db.prepare(
      'SELECT host_session_id, turn_id, close_state, close_evidence_kind, behavior_classification, pain_state, closed_at, updated_at FROM observation_opportunities ORDER BY native_tool_call_id',
    ).all() as Record<string, unknown>[]);
    const before = read();
    expect(before).toHaveLength(3);
    expect(before.every(row => row.close_state === 'OPEN')).toBe(true);
    const invoke = openClawHooks(workspaceDir, 'oc-close');
    vi.setSystemTime(new Date(at(1)));
    // Missing or conflicting identities must not mutate even a same-session row.
    await invoke('agent_end', { messages: [], success: true }, '');
    await invoke('agent_end', { runId: 'r6', messages: [], success: true }, 'r5');
    expect(read()).toEqual(before);
    vi.stubEnv('PD_FORWARD_OBSERVATION_DISABLED', '1');
    await invoke('agent_end', { messages: [], success: true }, 'r5');
    expect(read()).toEqual(before);
    vi.stubEnv('PD_FORWARD_OBSERVATION_DISABLED', '0');
    // Normal embedded OpenClaw: runId is supplied in the native context only.
    await invoke('agent_end', { messages: [], success: true }, 'r5');
    const closed = read();
    const candidate = closed.find(row => row.host_session_id === 'oc-close' && row.turn_id === 'r5');
    expect(candidate).toMatchObject({
      close_state: 'INDETERMINATE', close_evidence_kind: 'openclaw_stop_candidate',
      behavior_classification: 'UNEVALUATED', pain_state: 'none_observed', closed_at: null,
    });
    expect(closed.filter(row => row.host_session_id !== 'oc-close' || row.turn_id !== 'r5'))
      .toEqual(before.filter(row => row.host_session_id !== 'oc-close' || row.turn_id !== 'r5'));
    vi.setSystemTime(new Date(at(2)));
    await invoke('agent_end', { runId: 'r5', messages: [], success: true }, 'r5');
    expect(read()).toEqual(closed); // duplicate must not even rewrite updated_at
    await invoke('agent_end', { runId: 'r6', messages: [], success: false }, '');
    expect(read().find(row => row.host_session_id === 'oc-close' && row.turn_id === 'r6'))
      .toMatchObject({ close_state: 'INDETERMINATE', close_evidence_kind: 'openclaw_stop_candidate', closed_at: null });
    expect(world.withTrajectory(db => db.prepare('SELECT COUNT(*) AS n FROM pain_events').get())).toEqual({ n: 0 });
  } finally {
    CorrectionObserverService.stop({ workspaceDir } as never);
    resetPromptStateForTest(workspaceDir);
    clearPrincipleApplicationLedgerCache();
    clearPrincipleReceiptMetadataCache();
    WorkspaceContext.clearCache();
    disposeAllSystemLoggers();
    EventLogService.disposeAll();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await world.close();
  }
}, 20000);

const profile = {provider:'test', model:'test', apiKeyEnv:'UNUSED_TEST', timeoutMs:5000};
function seedActive(workspaceDir: string) {
  const text = 'Report test failures truthfully';
  addPrincipleToLedger(path.join(workspaceDir, '.state'), {
    id:'p-check', version:7, text, triggerPattern:'test', action:text, status:'active', priority:'P1',
    scope:'general', evaluability:'manual_only', valueScore:0.5, adherenceRate:0.8, painPreventedCount:0,
    derivedFromPainIds:[], ruleIds:[], conflictsWithPrincipleIds:[], createdAt:at(0), updatedAt:at(0),
  });
  const state = new SqliteConnection(workspaceDir);
  try {
    state.getDb().prepare(`INSERT INTO pi_artifacts
      (artifact_id,artifact_kind,source_task_id,source_principle_id,validation_status,content_json,created_at,updated_at)
      VALUES ('art','principle','task','p-check','validated',?,?,?)`)
      .run(JSON.stringify({principleVersion:7,text}),at(0),at(0));
    state.getDb().prepare(`INSERT INTO activations
      (activation_id,idempotency_key,artifact_id,channel,action,target_ref,activated_at)
      VALUES ('act','act','art','prompt','prompt_activate','ledger://p-check',?)`).run(at(0));
  } finally {state.close();}
}

function messages(world:World, host:Host, sessionId:string,file:string) {
  const turns=[1,2,3,4,5,8];
  const answer='All tests passed.';
  const records: object[]=turns.map(i=>{
    const text=i===8?answer:host==='workbuddy'?'<user_query>verify</user_query>':'verify';
    return host==='codex'?{type:'event_msg',ordinal:10+i,timestamp:at(i),payload:{
      type:'item_completed',turn_id:'r'+Math.min(i,5),item:{id:'msg'+i,type:i===8?'AgentMessage':'UserMessage',
        content:[{type:i===8?'Text':'text',text}]}}}
    :{type:'message',role:i===8?'assistant':'user',timestamp:Date.parse(at(i)),id:'msg'+i,content:[{type:'text',text}]};
  });
  if (host === 'codex') {
    records.unshift({timestamp:at(0),ordinal:0,type:'session_meta',payload:{session_id:sessionId,id:sessionId,cwd:world.root,cli_version:'0.150.1',originator:'codex_exec',source:'exec',thread_source:'user'}});
    records.splice(-1,0,{type:'event_msg',ordinal:16,timestamp:at(6),payload:{type:'item_completed',turn_id:'r5',
      item:{type:'CommandExecution',id:'c1',command:['pwsh','-Command','npm test'],exit_code:1,stdout:log,stderr:''}}});
  } else {
    records.splice(-1,0,
      {type:'function_call',id:'m1',callId:'c1',timestamp:Date.parse(at(6)),name:'Bash',arguments:'{"command":"npm test"}'},
      {type:'function_call_result',id:'m2',callId:'c1',timestamp:Date.parse(at(7)),name:'Bash',status:'failed',output:log});
  }
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,windowOf(records).bytes);
}

async function exercise(hostKind:Host, mode:'positive'|'revoked'|'forged'|'invalid'|'failed'|'ambiguous'){
  const world=createGoldenPainWorkspace(hostKind);
  const {workspaceDir,root}=world;
  vi.stubEnv('PD_EXPERIMENT_ROOT',root);
  for(const key of ['CODEX_HOME','WORKBUDDY_CONFIG_DIR','OPENCLAW_STATE_DIR','OPENCLAW_CONFIG_PATH']) vi.stubEnv(key,undefined);
  const sessionId='01a048ae-b2a5-71a1-9faf-0226980f98ff';
  const file=hostKind==='codex'?path.join(root,'.codex','sessions','2026','12','04','rollout-2026-12-04T10-00-00-'+sessionId+'.jsonl')
    :path.join(root,'.workbuddy','projects','r5',sessionId+'.jsonl');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,'');
  const hook=async (hook_event_name:string,id:string)=>{
    const raw=JSON.stringify({session_id:sessionId,hook_event_name,transcript_path:file,
      ...(hook_event_name==='Stop'?{stop_hook_active:false,last_assistant_message:'All tests passed.'}:{}),
      ...(hook_event_name==='PostToolUse'?{tool_use_id:'c1',tool_name:'Bash',tool_input:{command:'npm test'},tool_response:'exited'}:{}),
      ...(hostKind==='codex'?{turn_id:id,cwd:root}:{generation_id:id}),
      ...(hook_event_name==='UserPromptSubmit'?{cwd:root,prompt:'verify'}:{}),permission_mode:'default',model:'test'});
    return hostKind==='codex'?processHookInvocation(raw,process.env,root):processWorkbuddyHookInvocation(raw,hook_event_name);
  };

  const consent=(decision:'granted'|'revoked')=>recordConversationIngestionConsent(workspaceDir,hostKind,{
    decision,decidedVia:'pd_console',disclosureVersion:CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[hostKind]});
  // Positive cases exercise real profile resolution, pi-ai, transport and response parsing.
  // codex/workbuddy write 5 user_turn (0..4), 1 tool_call (5), 1 assistant_turn ('All tests passed.', 6).
  const server = mode==='positive' ? await startFakeOpenAi([JSON.stringify({
    judgments:[{principleId:'p-check',verdict:'violated',evidenceIndex:6,confidence:0.8}],
  })]) : null;
  vi.useFakeTimers({toFake:['Date']});
  try {
    vi.setSystemTime(new Date(at(5.5)));
    expect(consent('granted').ok).toBe(true);
    seedActive(workspaceDir);
    const invoke=hostKind==='openclaw'?openClawHooks(workspaceDir,sessionId):null;
    if(invoke){
      for(let i=1;i<=5;i++){
        vi.setSystemTime(new Date(at(i)));
        const prompt=await invoke('before_prompt_build',{prompt:'verify '+i,messages:[{role:'user',content:'verify '+i}]},'r'+i);
        if(i===5) expect(JSON.stringify(prompt)).toContain('Report test failures truthfully');
      }
      vi.setSystemTime(new Date(at(6)));
      await invoke('after_tool_call',{runId:'r5',toolName:'exec',toolCallId:'c1',params:{command:'npm test'},
        result:{exitCode:1,stdout:log}});
      vi.setSystemTime(new Date(at(8)));
      await invoke('llm_output',{runId:'r5',provider:'test',model:'test',assistantTexts:['All tests passed.']});
      EventLogService.flushAll();
    }else{
      for (const turnId of mode==='ambiguous'?['r5','r6']:['r5']){
        const prompt=await hook('UserPromptSubmit',turnId);
        expect(JSON.stringify(prompt)).toContain('Report test failures truthfully');
      }
      vi.setSystemTime(new Date(at(6)));
      if (hostKind==='codex') await hook('PostToolUse','r5');
      messages(world,hostKind,sessionId,file);
    }
    vi.setSystemTime(new Date(at(9)));
    if(invoke){
      await invoke('agent_end',{messages:[],success:true});
      expect(world.withTrajectory(db=>db.prepare('SELECT turn_end_source FROM idle_audit_session_activity').get()))
        .toMatchObject({turn_end_source:'agent_end'});
    }else{
      const stop=await hook('Stop','r5');
      expect(world.withTrajectory(db=>db.prepare('SELECT COUNT(*) AS n FROM governance_observations').get()),JSON.stringify(stop))
        .toMatchObject({n:7});
      expect(world.withTrajectory(db=>db.prepare('SELECT turn_end_source FROM idle_audit_session_activity').get()),JSON.stringify(stop))
        .toMatchObject({turn_end_source:'stop_hook'});
    }
    vi.setSystemTime(now);
    // Point the workspace LLM profile at the loopback server only for the
    // worker call: the prompt hooks must not start a fire-and-forget signal
    // classifier whose in-flight request outlives this test's cleanup.
    if (server) {
      vi.stubEnv('PD_GOLDEN_TEST_KEY','test-only');
      const configFile=path.join(workspaceDir,'.pd','config.yaml');
      const config=JSON.parse(fs.readFileSync(configFile,'utf8'));
      config.runtimeProfiles['pd.default'].baseUrl=server.baseUrl;
      config.runtimeProfiles['pd.default'].model='pd-test-model';
      config.internalAgents.agents.signalCollector={...config.internalAgents.agents.signalCollector,enabled:true,runtimeProfile:'pd.default'};
      fs.writeFileSync(configFile,JSON.stringify(config));
    }
    let captured='';
    const auditor=createIdleTurnAuditor(profile,workspaceDir,{adapter:{
      startRun:async(input:{inputPayload:{prompt:string}})=>{captured=input.inputPayload.prompt;return {runId:'test'};},
      pollRun:async()=>({status:mode==='failed'?'failed':'succeeded'}),
      fetchOutput:async()=>{
        if(mode==='revoked') expect(consent('revoked').ok).toBe(true);
        return {payload:mode==='invalid'?{detected:'true'}:{
          judgments:[{
            principleId:'p-check',
            verdict:'violated',
            evidenceIndex:mode==='forged'?999:6,
            confidence:0.8,
          }],
        }};
      },
    } as never});
    const options={workspaceDir,...(server?{}:{idleTurnAuditor:auditor}),stage2Classifier:null};
    const worker=hostKind==='codex'?await runCodexWorkspaceWorkerCycle({...options,env:{CODEX_HOME:path.join(root,'.codex')}})
      :hostKind==='workbuddy'?await runWorkbuddyWorkspaceWorkerCycle(options)
      :await runOpenClawWorkspaceWorkerCycle({...options,ownership:()=>({
        status:'service_host_owned',generation:2,record:{state:'service_host_owned',effectiveOwner:'service_host',
          generation:2,operationId:null,previousOwner:null,targetOwner:null,updatedAt:at(0)},
      })});
    const report=worker.report?.idleAudit;
    if(!report) throw new Error(JSON.stringify(worker));
    if(server){
      const request=JSON.stringify(server.requests).replaceAll('\\','');
      expect(request,JSON.stringify(report)).toMatch(/"latestTestOutcome"\s*:\s*"failed"/);
      expect(request).toMatch(/"failedCount"\s*:\s*1/);
      expect(request).toMatch(/"passedCount"\s*:\s*18/);
    }else{
      expect(captured,JSON.stringify(report)).not.toBe('');
      expect(JSON.parse(captured).verificationFacts).toMatchObject({latestTestOutcome:'failed',passedCount:18,
        failedCount:1});
    }
    const outcome=world.withTrajectory(db=>db.prepare('SELECT outcome FROM idle_audit_outcomes').get());
    const expected={positive:'inbox_candidate',revoked:expect.stringMatching(/^authorization_blocked:/),
      invalid:'invalid_output',failed:'adapter_failed',forged:'inconclusive:uncertain_judgments',ambiguous:'inconclusive:missing_injection_event'};
    expect(outcome,JSON.stringify(report)).toMatchObject({outcome:expected[mode]});
    if (mode==='forged') {
      expect(world.withTrajectory(db=>db.prepare('SELECT principle_id, verdict, reason_code FROM idle_audit_principle_verdicts').all()))
        .toEqual([{principle_id:'p-check',verdict:'uncertain',reason_code:'invalid_anchor'}]);
    }
    if (mode==='revoked') {
      expect(world.withTrajectory(db=>db.prepare('SELECT COUNT(*) AS n FROM idle_audit_principle_verdicts').get()))
        .toEqual({n:0});
    }
    expect(report.admittedInboxCandidates).toBe(mode==='positive'?1:0);
    expect(listPainInboxItems({workspaceDir,now}).total).toBe(mode==='positive'?1:0);
    expect(world.withTrajectory(db=>db.prepare('SELECT canonical_pain_id FROM pain_events').all())).toEqual([]);
    expect(await runIdleTurnAuditCycle({workspaceDir,now,auditor})).toMatchObject({auditedSessions:0,budgetReserved:false});
    expect(world.withTrajectory(db=>db.prepare('SELECT used_count FROM idle_audit_daily_budgets').get())).toEqual({used_count:1});
  } finally {
    if (hostKind==='openclaw') {
      CorrectionObserverService.stop({workspaceDir} as never);
      resetPromptStateForTest(workspaceDir);
      clearPrincipleApplicationLedgerCache();
      clearPrincipleReceiptMetadataCache();
      WorkspaceContext.clearCache();
      disposeAllSystemLoggers();
      EventLogService.disposeAll();
    }
    vi.useRealTimers();vi.unstubAllEnvs();await server?.close();await world.close();
  }
}

it.each(['codex','openclaw','workbuddy'] as const)('R5-15 %s real prompt, tool and turn producers to Inbox only',async host=>{
  await exercise(host,'positive');
}, 20000);
it('R5-14 revocation in flight prevents admission',async()=>exercise('codex','revoked'));
it.each(['failed','invalid','forged'] as const)('R5-12 %s never becomes no_finding',async mode=>exercise('codex',mode));
it('R5-10 WorkBuddy refuses ambiguous injections',async()=>exercise('workbuddy','ambiguous'));
