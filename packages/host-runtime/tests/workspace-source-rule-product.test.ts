/** Ordinary source-linked rule production path: real state/trajectory, runners,
 * quality checks and approval. Only the two model responses are synthetic. */
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import {expect,it,vi} from 'vitest';
import {addPrincipleToLedger} from '@principles/core/principle-tree-ledger';
import {
  ActivationDispatcher, ApprovalCompletionService, RuleHostWriter, SqliteActivationStateStore,
  SqliteApprovalQueueStore, SqliteDiagnosticianCommitter, TestDoubleRuntimeAdapter,
  SqliteActivationSafetyStore, RuleCodeOwnerDecisionService, PromotionReadinessReader, REQUIRED_PROMOTION_CHECK_IDS, buildPromotionEvidenceSnapshot,
  applyTrajectorySchemaBase, computeArtifactDigest, createPITaskDiagnosticJson, createRuntimeStateHandle,
  getDefaultPdConfig, sourceRuleOwnerReview, sourceRuleWorkerRuntime, storeEmitter,
  type DiagnosticianOutputV2, type GovernanceHostKind, type OwnerPromotionActor,
} from '@principles/core/runtime';
import {buildForwardObservationRealAuthorization} from '@principles/core/runtime/forward-observation-scope';
import {resolveTrajectoryDbPath} from '@principles/core/runtime/storage-paths';
import {createProductionHostRuntime} from '../src/index.js';
import {saveHostToolDeclaration} from '../src/host-tool-declaration.js';
import {createConsentLedgerSourceMaterialAuthorization} from '../src/source-material-authorization.js';
import {recordConversationIngestionConsent} from '../src/conversation-ingestion/consent.js';
import {createWorkspaceSourceRuleEvidence,createWorkspaceSourceRuleGovernance} from '../src/workspace-source-rule-evidence.js';
import {executePrivateSourceArtificer,executeSelectedInternalizationTask} from '../src/internalization-task-executor.js';

const principleId='a0000000-0000-4000-8000-000000000092';
const text='Investigate impact before editing a second distinct file in the session.';
const refs:Record<GovernanceHostKind,string>={
  codex:'governance_observation:codex|native-session|native-turn|user',
  workbuddy:'governance_observation:wb|native-session|native-turn',
  openclaw:'governance_observation:openclaw|native-session|native-turn|user',
};
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const diag='fixture-diagnosis',run='fixture-diagnosis-run',dreamer='fixture-dreamer',philosopher='fixture-philosopher',scribe='fixture-scribe';
const dreamerArtifact='fixture-dreamer-artifact',philoArtifact='fixture-philosopher-artifact';

function draftPolicy(invalid=false){
  const test=(id:string,origin:string,count:number,expected:string)=>({id,origin,description:id,facts:{'session.writeTargets':count},expect:expected});
  return {kind:'policy',rationale:'Investigate multiple targets first.',policy:{
    version:2,principleId:'model-cannot-set-id',appliesTo:['write'],
    trigger:{cmp:'>=',left:{fact:'session.writeTargets'},right:{const:invalid?20:2}},
    obligation:{label:'Investigate impact',acts:['investigate'],customChecks:[],freshAfter:'session',scope:{enforce:false},requireEvidenceCrossCheck:false},
    suggestedEnforcement:{start:'observe',escalateAfterReminders:null,waiverQuota:0},extraExemptPrefixes:[],
    messages:{why:text},
    tests:[test('source','source',9,'trigger'),test('yes-1','positive',2,'trigger'),test('yes-2','positive',3,'trigger'),
      test('no-1','negative',1,'no_trigger'),test('no-2','negative',0,'no_trigger')],
  }};
}

async function fixture(host:GovernanceHostKind,options:{invalidPolicy?:boolean;revokeDuringModel?:boolean}={}){
  const workspaceDir=mkdtempSync(join(tmpdir(),'pd-source-rule-product-'));
  const handle=await createRuntimeStateHandle({workspaceDir});
  const {stateManager}=handle;
  const now=new Date().toISOString();
  const stateDir=join(workspaceDir,'.state');
  try{
    mkdirSync(join(workspaceDir,'.pd'),{recursive:true});
    const config=getDefaultPdConfig();
    if(!config.features.code_rule_capability||!config.features.internalization_full_chain)throw new Error('Default capabilities missing');
    config.features.code_rule_capability.enabled=true;
    config.features.internalization_full_chain.enabled=true;
    writeFileSync(join(workspaceDir,'.pd','config.yaml'),JSON.stringify(config));
    expect(recordConversationIngestionConsent(workspaceDir,host,{decision:'granted',decidedVia:'pd_console',disclosureVersion:'fixture-v1'})).toMatchObject({ok:true});
    expect(saveHostToolDeclaration(workspaceDir,{version:1,hostKind:host,declaredAt:now,mappings:[{rawToolName:'edit',canonicalKind:'write'}]})).toMatchObject({ok:true});
    const trajectory=new Database(resolveTrajectoryDbPath(workspaceDir));
    applyTrajectorySchemaBase(trajectory); trajectory.close();
    const runtime=createProductionHostRuntime({hostKind:host,projectDir:workspaceDir});
    for(const ordinal of [1,2]){
      const sessionId='native-session',turnId='native-run-'+ordinal,toolCallId='native-call-'+ordinal;
      const context={workspaceDir,sessionId,turnId,toolCallId,toolName:'edit',toolInput:{file_path:'synthetic-'+ordinal+'.ts'}};
      await runtime.dispatch({kind:'before_tool_call',context:{...context,...(host==='openclaw'?{openClawPre:{sessionId,runId:turnId,toolCallId}}:{})},
        rawPayload:{fixture:true},source:host+':before_tool_call'});
      const post=await runtime.dispatch({kind:'after_tool_call',context:{...context,toolOutput:{result:{exitCode:0},durationMs:1}},
        rawPayload:{fixture:true},source:host+':after_tool_call'});
      expect(post.metadata).toMatchObject({outcome:'success'});
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    const read=new Database(resolveTrajectoryDbPath(workspaceDir),{readonly:true});
    const nativeId:unknown=read.prepare("SELECT id FROM tool_calls WHERE tool_use_id='native-call-2' AND host_kind=?").pluck().get(host);
    expect(read.prepare("SELECT correlation_status FROM observation_opportunities WHERE native_tool_call_id='native-call-2' AND host_kind=?").pluck().get(host)).toBe('linked_exact');
    read.close();
    if(typeof nativeId!=='number')throw new Error('Actual native tool row missing');
    const sourceRefs=[refs[host],'tool_call:'+nativeId];
    const output:DiagnosticianOutputV2={
      schemaVersion:'diagnostician-output-v2',valid:true,diagnosisId:diag,summary:text,rootCause:'A second file was edited without investigating its impact.',
      confidence:0.94,violatedPrinciples:[],evidence:sourceRefs.map(sourceRef=>({sourceRef,note:text})),
      recommendations:[
        {kind:'rule',recommendationRef:'rule-1',description:text,triggerPattern:'Second distinct file',action:'Investigate impact',
          principleAssociation:{status:'linked',relation:'implements',target:{type:'recommendation_ref',recommendationRef:'principle-1'},rationale:'Same diagnosis',evidenceRefs:sourceRefs}},
        {kind:'principle',recommendationRef:'principle-1',description:text,abstractedPrinciple:text},
      ],
    };
    await stateManager.createTask({taskId:diag,taskKind:'diag_router',status:'succeeded',inputRef:'fixture-owner-correction',maxAttempts:1,attemptCount:1});
    await stateManager.runStore.createRun({runId:run,taskId:diag,runtimeKind:'test-double',startedAt:now,attemptNumber:1,executionStatus:'succeeded',outputPayload:JSON.stringify(output)});
    const receipt={schemaVersion:'router-context-v2',taskId:diag,runId:run,outputSchemaRef:'diagnostician-output',contextHash:'fixture-round',
      messageDigest:digest('message'),systemPromptDigest:digest('system'),predecessorDigests:[{artifactId:'root',contentDigest:digest('root')},{artifactId:'distiller',contentDigest:digest('distiller')}],
      evidenceRefs:sourceRefs,canonicalPrinciples:{status:'available',principles:[]}};
    await new SqliteDiagnosticianCommitter(stateManager.connection).commit({taskId:diag,runId:run,output,idempotencyKey:diag,contentJson:JSON.stringify({...output,trustedContextReceipt:receipt})});
    const candidates=await stateManager.getCandidatesByTaskId(diag);
    const rule=candidates.find(c=>c.rawRecommendationKind==='rule'),target=candidates.find(c=>c.rawRecommendationKind==='principle');
    if(!rule||!target)throw new Error('Real diagnosis commit failed');
    await stateManager.appendAdmissionEvaluation(rule.candidateId,{evaluationId:'fixture-admission',decision:'admitted',reason:'fixture',nextAction:'none',
      evaluatedAt:now,policyVersion:'fixture',provenance:'host_context_bound',inputEvidenceCount:2,ownerStatementPresent:true,recommendationKind:'rule',
      confidence:0.94,materialFingerprint:digest(diag),materialSummary:{inputEvidenceCount:2,outputEvidenceCount:2,ownerStatementPresent:true}});
    addPrincipleToLedger(stateDir,{id:principleId,version:1,text,status:'candidate',triggerPattern:'',action:'',
      priority:'P1',scope:'general',evaluability:'deterministic',valueScore:0,adherenceRate:0,painPreventedCount:0,derivedFromPainIds:[target.candidateId],
      ruleIds:[],conflictsWithPrincipleIds:[],createdAt:now,updatedAt:now});
    const diagnostic=(deps:string[])=>createPITaskDiagnosticJson({dependencyTaskIds:deps,channel:'code_tool_hook',timeoutMs:300_000,
      correlationId:rule.candidateId,inputArtifactRefs:[],outputArtifactRefs:[],pipelineMode:'full_chain'});
    await stateManager.createTask({taskId:dreamer,taskKind:'dreamer',status:'succeeded',attemptCount:1,maxAttempts:3,
      diagnosticJson:JSON.stringify({...JSON.parse(diagnostic([diag])),candidateId:rule.candidateId,sourceArtifactId:rule.artifactId,sourceTaskId:diag,sourceRunId:run})});
    await stateManager.createTask({taskId:philosopher,taskKind:'philosopher',status:'succeeded',attemptCount:1,maxAttempts:3,diagnosticJson:diagnostic([dreamer])});
    await stateManager.createTask({taskId:scribe,taskKind:'scribe',status:'pending',attemptCount:0,maxAttempts:3,diagnosticJson:diagnostic([philosopher])});
    const common={artifactKind:'principle' as const,validationStatus:'validated' as const,createdAt:now,updatedAt:now};
    await stateManager.piArtifactStore.upsertArtifact({...common,artifactId:'fixture-router-artifact',sourceTaskId:diag,lineageArtifactIds:[],
      contentJson:JSON.stringify({...output,trustedContextReceipt:receipt})});
    await stateManager.piArtifactStore.upsertArtifact({...common,artifactId:dreamerArtifact,sourceTaskId:dreamer,lineageArtifactIds:[],
      contentJson:JSON.stringify({valid:true,taskId:dreamer,candidates:[],contextRefs:sourceRefs,generatedAt:now})});
    await stateManager.piArtifactStore.upsertArtifact({...common,artifactId:philoArtifact,sourceTaskId:philosopher,lineageArtifactIds:[dreamerArtifact],
      contentJson:JSON.stringify({taskId:philosopher,sourceDreamerArtifactId:dreamerArtifact,thesis:text,principleCandidate:{title:text,rationale:text,scope:'File writes',confidence:0.9},risks:[],generatedAt:now})});
    const auth=createConsentLedgerSourceMaterialAuthorization(workspaceDir);
    const evidence=createWorkspaceSourceRuleEvidence(workspaceDir,stateManager.connection);
    const commonRunner={stateManager,workspaceDir,eventEmitter:storeEmitter,artifactStore:stateManager.piArtifactStore,
      runnerOptions:{owner:'fixture-worker',runtimeKind:'test-double',timeoutMs:1000}};
    const scribeAdapter=new TestDoubleRuntimeAdapter({onFetchOutput:runId=>({runId,payload:{
      taskId:scribe,sourcePhilosopherArtifactId:philoArtifact,principleDraft:{title:text,statement:text,rationale:text,applicability:['File writes'],antiPatterns:['Skipping investigation'],confidence:0.9},
      risks:[],sourceTrace:{philosopherArtifactId:philoArtifact,dreamerArtifactId:dreamerArtifact},generatedAt:now,
      intentContract:{ownerIntent:text,targetBehavior:text,forbiddenBehavior:'Edit several files without investigating.',evidenceSource:text,validationExpectation:text},
      executionConditions:{version:1,requiredFacts:[]},
    }})});
    const scribeSends=vi.spyOn(scribeAdapter,'startRun');
    const runScribe=()=>executeSelectedInternalizationTask({...commonRunner,taskKind:'scribe',taskId:scribe,runtimeAdapter:scribeAdapter,
      sourceRuleDraftQuality:evidence.draftQuality});
    const ruleAdapter=new TestDoubleRuntimeAdapter({onFetchOutput:runId=>{
      if(options.revokeDuringModel)recordConversationIngestionConsent(workspaceDir,host,{decision:'revoked',decidedVia:'pd_console',disclosureVersion:'fixture-v1'});
      return {runId,payload:draftPolicy(options.invalidPolicy)};
    }});
    const policySends=vi.spyOn(ruleAdapter,'startRun');
    const advance=()=>sourceRuleWorkerRuntime.advance({connection:stateManager.connection,sourceMaterialAuthorization:auth,now:new Date().toISOString(),
      ordinaryReady:false,isCapabilityEnabled:()=>true,qualify:evidence.draftQuality,evidence,
      generate:async work=>(await executePrivateSourceArtificer({...commonRunner,runtimeAdapter:ruleAdapter,evidenceScope:{hostKinds:[host],sourceToolCallId:nativeId},work}))==='private_policy_saved'});
    const close=async()=>{await handle.close();rmSync(workspaceDir,{recursive:true,force:true});};
    return {workspaceDir,stateManager,host,nativeId,rule,runScribe,advance,scribeSends,policySends,evidence,auth,close};
  }catch(error){await handle.close();rmSync(workspaceDir,{recursive:true,force:true});throw error;}
}

it.each(['openclaw','codex','workbuddy'] as const)('ordinary %s: source fact, real private generation, review and Owner shadow',async host=>{
  const f=await fixture(host);
  try{
    expect(existsSync(join(f.workspaceDir,'.state','forward-observation-authorization.json'))).toBe(false);
    expect(await f.runScribe()).toMatchObject({status:'waiting'});
    expect(f.scribeSends).toHaveBeenCalledTimes(1);
    expect(await f.stateManager.piArtifactStore.listBySourceTaskId(scribe)).toHaveLength(0);
    const db=f.stateManager.connection.getDb();
    expect(db.prepare('SELECT count(*) FROM source_rule_association_facts').pluck().get()).toBe(1);
    expect(await f.advance()).toMatchObject({taskId:scribe});
    expect(f.policySends).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT count(*) FROM approvals').pluck().get()).toBe(1);
    expect(db.prepare('SELECT count(*) FROM activations').pluck().get()).toBe(0);
    expect(db.prepare('SELECT independent_evidence_digest,case_refs_json FROM source_rule_review_receipts').get()).toEqual({independent_evidence_digest:'',case_refs_json:'[]'});
    const [artifact]=await f.stateManager.piArtifactStore.listBySourceTaskId(scribe);
    if(!artifact)throw new Error('Real approval artifact did not materialize');
    expect(JSON.parse(artifact.contentJson).inputContract).toMatchObject({sourceRuleQuality:'standard_replay',standardSourceDigest:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect(await f.advance()).toBeNull();
    expect(f.policySends).toHaveBeenCalledTimes(1);
    const machine=createWorkspaceSourceRuleGovernance(f.workspaceDir)(f.stateManager.connection);
    const getArtifactById=(id:string)=>f.stateManager.piArtifactStore.getArtifactById(id);
    const identity=sourceRuleOwnerReview.workspaceIdentity({workspaceDir:f.workspaceDir,connection:f.stateManager.connection,getArtifactById,...machine});
    const approvals=new SqliteApprovalQueueStore(f.stateManager.connection,identity);
    const approvalId='apr_code_tool_hook_'+artifact.artifactId;
    const guard={schemaVersion:'approval-review' as const,approvalId,artifactId:artifact.artifactId,channel:'code_tool_hook' as const,
      artifactState:'present' as const,artifactDigest:computeArtifactDigest(artifact)};
    expect(await approvals.approve(approvalId,'fixture-owner',undefined,guard)).toMatchObject({ok:true});
    const activationStore=new SqliteActivationStateStore(f.stateManager.connection,machine.machineSourceDecisionAuthority);
    const dispatcher=new ActivationDispatcher({getArtifactById},activationStore,{writers:[new RuleHostWriter()],approvalQueueStore:approvals,ledgerIdentity:identity});
    const completion=new ApprovalCompletionService(approvals,dispatcher,activationStore);
    const result=await completion.completeApproval({approvalId,actor:{kind:'human',userId:'fixture-owner'},now:new Date().toISOString(),
      shadowOwnerDecision:{ownerId:'fixture-owner',authenticationMethod:'local_owner_session',credentialId:'fixture-owner',note:'Approve observation only'}});
    expect(result).toMatchObject({ok:true});
    expect(db.prepare('SELECT action,promoted_at FROM activations').all()).toEqual([{action:'code_tool_hook_shadow_activate',promoted_at:null}]);
    const [shadow]=await activationStore.listCodeToolHookActivations();
    if(!shadow)throw new Error('No real shadow');
    const safetyStore=new SqliteActivationSafetyStore(f.stateManager.connection,machine.machineSourceDecisionAuthority);
    const actor:OwnerPromotionActor={principal:{kind:'configured_owner',ownerId:'fixture-owner'},
      authentication:{method:'local_owner_session',credentialId:'fixture-owner'}};
    // Use the genuine promotion reader/service and durable store. Host health
    // checks and elapsed synthetic shadow sample summary are fixture inputs,
    // not claims about actual vendor traffic.
    const now=new Date(Date.now()+26*60*60*1000).toISOString();
    let evalCount=0;
    const reader=new PromotionReadinessReader({
      listCodeToolHookActivations:()=>activationStore.listCodeToolHookActivations(false),
      getArtifactById,computeArtifactDigest,validateProductionArtifact:artifact=>new RuleHostWriter().canActivate(artifact),
      collectHostChecks:async()=>REQUIRED_PROMOTION_CHECK_IDS.filter(id=>!['activation_eligibility','lineage_binding','production_compile_load','golden_trace'].includes(id))
        .map(checkId=>({checkId,status:'passed' as const})),
      buildEvidenceSnapshot:(checks,value,evaluationId)=>buildPromotionEvidenceSnapshot({activationId:shadow.activationId,evaluationId,checks,
        artifact:value,expectedArtifactDigest:guard.artifactDigest,ownerIdentity:actor,hostRuntimeVersion:host+'-fixture',
        shadowSummary:{observed:24,matched:6,wouldBlock:0,wouldAllow:24,requireApproval:0,autoCorrect:0,errors:0,neutralControl:18,
          firstObservedAt:shadow.activatedAt,lastObservedAt:now},now:()=>now,newSnapshotId:()=> 'fixture-snapshot-'+evalCount}),
      newEvaluationId:()=> 'fixture-evaluation-'+ ++evalCount,
    });
    const enable=new RuleCodeOwnerDecisionService({ownerLiveDecisionEnabled:()=>true,safetyControlsEnabled:()=>true,
      readPromotionReceipt:query=>safetyStore.readPromotionReceipt(query),evaluateReadiness:request=>reader.evaluate(request),
      commitPromotion:input=>safetyStore.commitPromotion(input),newDecisionId:()=> 'fixture-enable',now:()=>now});
    const request={activationId:shadow.activationId,expectedArtifactId:artifact.artifactId,expectedArtifactDigest:guard.artifactDigest,
      expectedControlVersion:1,idempotencyKey:'fixture-enable-key',reasonCode:'explicit_ready_review',confirmed:false,
      enforcement:{start:'observe',escalateAfterReminders:null,waiverQuota:0}};
    expect(await enable.promote(request,actor)).toMatchObject({ok:false,reasonCode:'confirmation_required'});
    expect(db.prepare('SELECT action FROM activations').pluck().get()).toBe('code_tool_hook_shadow_activate');
    expect(await enable.promote({...request,confirmed:true},actor)).toMatchObject({ok:true,decision:'promoted'});
    expect(db.prepare('SELECT action FROM activations').pluck().get()).toBe('code_tool_hook_live_activate');
  }finally{await f.close();}
},30_000);

it.each(['wrong-host','missing-native','revoked','invalid-model','revoked-midflight'] as const)('ordinary lane refuses %s without false approval',async mode=>{
  const f=await fixture('openclaw',{invalidPolicy:mode==='invalid-model',revokeDuringModel:mode==='revoked-midflight'});
  try{
    if(mode==='wrong-host'||mode==='missing-native'){
      const trajectory=new Database(resolveTrajectoryDbPath(f.workspaceDir));
      try{trajectory.prepare(mode==='wrong-host'?"UPDATE tool_calls SET host_kind='codex' WHERE id=?":"UPDATE tool_calls SET tool_use_id=NULL WHERE id=?").run(f.nativeId);}
      finally{trajectory.close();}
    }else if(mode==='revoked'){
      expect(recordConversationIngestionConsent(f.workspaceDir,f.host,{decision:'revoked',decidedVia:'pd_console',disclosureVersion:'fixture-v1'})).toMatchObject({ok:true});
    }
    await f.runScribe();
    await f.advance();
    const providerExpected=mode==='invalid-model'||mode==='revoked-midflight';
    expect(f.scribeSends).toHaveBeenCalledTimes(providerExpected?1:0);
    expect(f.policySends).toHaveBeenCalledTimes(providerExpected?1:0);
    const db=f.stateManager.connection.getDb();
    expect(db.prepare('SELECT count(*) FROM approvals').pluck().get()).toBe(0);
    expect(db.prepare('SELECT count(*) FROM activations').pluck().get()).toBe(0);
    // A revoke/regrant cannot publish a prior uncertain response.
    if(mode==='revoked-midflight'){
      expect(recordConversationIngestionConsent(f.workspaceDir,f.host,{decision:'granted',decidedVia:'pd_console',disclosureVersion:'fixture-v1'})).toMatchObject({ok:true});
      expect(await f.advance()).toBeNull();
      expect(f.policySends).toHaveBeenCalledTimes(1);
    }
  }finally{await f.close();}
},30_000);

it('ordinary durable review rechecks the real source and consent epoch, including after a regrant',async()=>{
  const f=await fixture('codex');
  try{
    await f.runScribe();
    await f.advance();
    const [artifact]=await f.stateManager.piArtifactStore.listBySourceTaskId(scribe);
    if(!artifact)throw new Error('No genuine approval artifact');
    const machine=createWorkspaceSourceRuleGovernance(f.workspaceDir)(f.stateManager.connection);
    const getArtifactById=(id:string)=>f.stateManager.piArtifactStore.getArtifactById(id);
    const identity=sourceRuleOwnerReview.workspaceIdentity({workspaceDir:f.workspaceDir,connection:f.stateManager.connection,getArtifactById,...machine});
    const approvals=new SqliteApprovalQueueStore(f.stateManager.connection,identity);
    const approvalId='apr_code_tool_hook_'+artifact.artifactId;
    const trajectory=new Database(resolveTrajectoryDbPath(f.workspaceDir));
    try{
      const original:unknown=trajectory.prepare('SELECT params_json FROM tool_calls WHERE id=?').pluck().get(f.nativeId);
      if(typeof original!=='string')throw new Error('Missing native source');
      trajectory.prepare('UPDATE tool_calls SET params_json=? WHERE id=?').run(JSON.stringify({file_path:'changed.ts'}),f.nativeId);
      expect(await approvals.approve(approvalId,'fixture-owner')).toMatchObject({ok:false,error:'stale_review'});
      trajectory.prepare('UPDATE tool_calls SET params_json=? WHERE id=?').run(original,f.nativeId);
      const contract=JSON.parse(artifact.contentJson).inputContract;
      trajectory.prepare(`INSERT INTO tool_calls (session_id,tool_name,outcome,params_json,created_at,tool_use_id,project_dir,host_kind,turn_id)
        VALUES ('native-session','edit','success','{"file_path":"later.ts"}',?,'future-call',?,'codex','future-turn')`)
        .run(new Date(Date.now()+1000).toISOString(),f.workspaceDir);
      expect(f.evidence.readStandardSourceEvidence?.({workspaceDir:f.workspaceDir,allowedHosts:[f.host],
        sourceEvidenceRefs:contract.sourceEvidenceRefs,policy:JSON.parse(artifact.contentJson).rulePolicy})).toBe(contract.standardSourceDigest);
    }finally{trajectory.close();}
    expect(recordConversationIngestionConsent(f.workspaceDir,f.host,{decision:'revoked',decidedVia:'pd_console',disclosureVersion:'fixture-v1'})).toMatchObject({ok:true});
    expect(recordConversationIngestionConsent(f.workspaceDir,f.host,{decision:'granted',decidedVia:'pd_console',disclosureVersion:'fixture-v1'})).toMatchObject({ok:true});
    expect(await approvals.approve(approvalId,'fixture-owner')).toMatchObject({ok:false,error:'stale_review'});
    expect(f.stateManager.connection.getDb().prepare('SELECT count(*) FROM activations').pluck().get()).toBe(0);
  }finally{await f.close();}
},30_000);

it.each(['openclaw','codex','workbuddy'] as const)('explicit %s independent pilot never falls back to ordinary when the reference is absent',async host=>{
  const f=await fixture(host);
  try{
    writeFileSync(join(f.workspaceDir,'.state','forward-observation-authorization.json'),JSON.stringify(buildForwardObservationRealAuthorization({
      workspaceDir:f.workspaceDir,decisionId:'fixture-pilot',hostKinds:[host],purpose:'pd_source_rule_independent_quality',
      effectiveAt:new Date(Date.now()-60_000).toISOString(),expiresAt:new Date(Date.now()+60_000).toISOString(),
    })));
    expect(await f.runScribe()).toMatchObject({status:'waiting'});
    expect(f.scribeSends).toHaveBeenCalledTimes(0);
    expect(f.evidence.readCurrentForwardScopeGeneration?.(host)).toMatch(/^[a-f0-9]{64}$/);
    expect(await f.advance()).toBeNull();
    expect(f.policySends).toHaveBeenCalledTimes(0);
    expect(f.stateManager.connection.getDb().prepare('SELECT count(*) FROM approvals').pluck().get()).toBe(0);
  }finally{await f.close();}
},30_000);
