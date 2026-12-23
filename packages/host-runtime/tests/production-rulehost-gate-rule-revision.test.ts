import { randomUUID, createHash } from 'node:crypto';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import {
  ActivationDispatcher, PromotionReadinessReader, REQUIRED_PROMOTION_CHECK_IDS, RuleCodeOwnerDecisionService, RuleHostWriter,
  SqliteActivationSafetyStore, SqliteActivationStateStore, SqliteApprovalQueueStore, SqlitePIArtifactStore,
  SqliteConnection, RuntimeStateManager, SqliteDiagnosticianCommitter, computeArtifactDigest, buildPromotionEvidenceSnapshot, readPolicyShadowSummary,
} from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { MOCK_ROUTER_OUTPUTS } from '../../principles-core/src/runtime/adapter/split-pipeline-fixtures.js';
import { makeWorkspaceLedgerIdentityDeps } from '../../principles-core/src/runtime/activation/ledger-identity.js';
import {
  evaluatePolicyChallengerPromotionReadiness, readPolicyChallengerStatuses, syncPolicyChallengerCandidates
} from '../src/rule-policy-challenger.js';
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
import { rulePolicyHostCapabilities } from '../src/rule-policy-host-defaults.js';
import { bashEvent, createWorkspace, handWrittenPolicy, removeWorkspace, SESSION, writeEvent } from './helpers/rule-policy-gate-fixture.js';

const PRINCIPLE='bc3dc31b-1226-450d-9dcb-a2a12fdc5aaa';
const LINEAGE='workspace-review-oriented-rule';
const OWNER={ownerId:'isolated-owner',credentialId:'isolated-cli-owner',authenticationMethod:'cli_owner_credential' as const};
const actor={principal:{kind:'configured_owner' as const,ownerId:OWNER.ownerId},
  authentication:{method:'cli_owner_credential' as const,credentialId:OWNER.credentialId},
  operator:{kind:'local_user' as const,operatorId:OWNER.ownerId}};
const initialClock=Date.now()-10*3600_000;
const iso=()=>new Date().toISOString();
const at=(ms:number)=>vi.setSystemTime(new Date(initialClock+ms));
const hour=3600_000;
const enforcement={start:'remind' as const,escalateAfterReminders:1,waiverQuota:0};
const externalChecks=REQUIRED_PROMOTION_CHECK_IDS.filter(id=>!['activation_eligibility','lineage_binding','production_compile_load','golden_trace'].includes(id));

// The two scenarios share setup but diverge completely after the baseline is
// armed (the isolation branch returns before the promotion path), so they are
// distinct tests over one scenario body — the titles say what each one proves.
const revisionScenario = async (mode: 'ordinary promotion' | 'temporary isolation')=>{
  vi.stubGlobal('fetch',vi.fn(()=>{throw new Error('no external calls');}));
  at(0);
  const w=createWorkspace();
  let conn=w.connection;
  try{
    // Seed ordinary prior formation through real state APIs, not a forged
    // identity receipt or raw activation row.
    const formation=new RuntimeStateManager({workspaceDir:w.gov});
    await formation.initialize();
    const dreamerArtifactId='pi-dreamer-audit-before-rule';
    let candidateId:string;
    try{
      const taskId='diag-router-for-joined-rule-lifecycle';
      const runId='fixture-candidate-run';
      const output={...MOCK_ROUTER_OUTPUTS.R6,recommendations:MOCK_ROUTER_OUTPUTS.R6.recommendations.filter(row=>row.kind==='principle').slice(0,1)};
      await formation.createTask({taskId,taskKind:'diag_router',status:'succeeded',attemptCount:1,maxAttempts:3});
      await formation.runStore.createRun({runId,taskId,runtimeKind:'test-double',attemptNumber:1,executionStatus:'succeeded',startedAt:iso(),outputPayload:JSON.stringify(output)});
      await new SqliteDiagnosticianCommitter(conn).commit({runId,taskId,output,idempotencyKey:'fixture-lineage-commit'});
      const candidates=await formation.getCandidatesByTaskId(taskId);
      expect(candidates).toHaveLength(1);
      candidateId=candidates[0]!.candidateId;
      const dreamerTaskId='dreamer-seed-before-rule-lifecycle';
      await formation.createTask({taskId:dreamerTaskId,taskKind:'dreamer',status:'succeeded',attemptCount:1,maxAttempts:3,
        diagnosticJson:JSON.stringify({candidateId})});
      await formation.piArtifactStore.upsertArtifact({artifactId:dreamerArtifactId,artifactKind:'principle',
        sourceTaskId:dreamerTaskId,lineageArtifactIds:[],validationStatus:'validated',
        contentJson:JSON.stringify({statement:'Review before different activities.'}),createdAt:iso(),updatedAt:iso()});
    }finally{await formation.close();}
    addPrincipleToLedger(path.join(w.gov,'.state'),{id:PRINCIPLE,version:1, text:'Review before beginning materially different tasks.',
      triggerPattern:'Owner updates the kind of activity',action:'Verify first',status:'candidate',priority:'P1',
      scope:'general',evaluability:'deterministic',valueScore:0,adherenceRate:0,painPreventedCount:0,
      derivedFromPainIds:[candidateId],ruleIds:[],conflictsWithPrincipleIds:[],createdAt:iso(),updatedAt:iso()});
    const ruleId=(version:number)=>'review-revision-'+version;
    const makeGate=(hostKind:'codex'|'workbuddy'|'openclaw')=>createProductionRuleHostGate({hostKind,projectDir:w.project,
      rulePolicy:{pdBinary:{trusted:['/opt/pd-test/bin/pd'],source:'path_lookup'},advisoryChannelAvailable:rulePolicyHostCapabilities(hostKind).hasAdvisoryChannel}});
    const approveIntoShadow=async(version:number,kind:'write'|'execute')=>{
      const artifactId='artifact-'+ruleId(version);
      const store=new SqlitePIArtifactStore(conn);
      const activation=new SqliteActivationStateStore(conn);
      const writer=new RuleHostWriter();
      const label=version===1?'Revision one verifies edits':'Revision two verifies local commands';
      const policy=handWrittenPolicy({label,appliesTo:['write','execute'],triggerKind:kind,customChecks:[]});
      policy.principleId=PRINCIPLE;
      await store.upsertArtifact({artifactId,artifactKind:'rule',sourceTaskId:'formation-evaluator-'+version,sourcePrincipleId:PRINCIPLE,
        sourceRuleId:ruleId(version),lineageArtifactIds:version===1?[dreamerArtifactId]:[dreamerArtifactId,'artifact-'+ruleId(1)],
        validationStatus:'validated',contentJson:JSON.stringify({ruleId:ruleId(version),ruleLineageId:LINEAGE,rulePolicy:policy,
          meta:{ruleId:ruleId(version),ruleLineageId:LINEAGE,versionSequence:version},sourceTrace:{dreamerArtifactId},factCatalogVersion:1,actRegistryVersion:1,
          // The generator seals the host it wrote this rule for; promotion refuses a reminder
          // level for a host that cannot deliver one, and this rule is promoted for Codex.
          inputContract:{hostCapabilities:{hasAdvisoryChannel:true}},generationReport:{
      rounds: 1,
      strictness: 'medium',
      triggerBudget: 0.25,
      attempts: [{ round: 1, failures: [] }],
      final: {
        test: { total: 0, passed: 0, failed: 0, results: [] },
        matrixFailures: [],
        replay: {
          sourceCaseTriggered: true,
          sourceCaseMissingFactIds: [],
          sessionsWithApplicableActions: 0,
          sessionsFirstTriggered: 0,
          triggerShare: 0,
          judgementTriggerShare: 0,
          judgementTriggerApplicableJudgements: 0,
          judgementTriggerTriggeredJudgements: 0,
          judgementTriggerExcludedSessions: 0,
          unknownShare: 0,
          targetUnprovenShare: 0,
          applicableJudgements: 0,
          unknownJudgements: 0,
          targetUnprovenJudgements: 0,
          simulatedEnforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
          simulatedEnforcementSource: 'suggested',
          firstTriggers: [],
          samples: [],
        },
      },
    }}),
        createdAt:iso(),updatedAt:iso()});
      const deps=makeWorkspaceLedgerIdentityDeps({workspaceDir:w.gov,connection:conn,getArtifactById:id=>store.getArtifactById(id)});
      const approvals=new SqliteApprovalQueueStore(conn,deps);
      const dispatcher=new ActivationDispatcher(store,activation,{writers:[writer],approvalQueueStore:approvals,ledgerIdentity:deps});
      const base={artifactId,channel:'code_tool_hook' as const,actor:{kind:'human' as const,userId:OWNER.ownerId},now:iso(),confirm:true};
        const queued=await dispatcher.dispatch({...base,rolloutDecision:'require_approval'});
        expect(queued.decision,JSON.stringify(queued)).toBe('queued_for_approval');
        if(queued.decision!=='queued_for_approval')throw new Error('Could not queue the artifact');
        const approved=await approvals.approve(queued.approvalId,OWNER.ownerId);
        expect(approved,JSON.stringify(approved)).toMatchObject({ok:true});
        const shadow=await dispatcher.dispatch({...base,rolloutDecision:'approved',approvalId:queued.approvalId,shadowOwnerDecision:{...OWNER,targetHostKind:'codex'}});
        expect(shadow.decision,JSON.stringify(shadow)).toBe('activated');
        if(shadow.decision!=='activated')throw new Error('Could not activate shadow');
        const artifact=await store.getArtifactById(artifactId);
        if(!artifact)throw new Error('Missing approved artifact');
        return {artifact,activationId:shadow.activationId,ruleId:ruleId(version),label,approvalId:queued.approvalId};
    };
    const shadowEvidence=(row:Awaited<ReturnType<typeof approveIntoShadow>>,host='codex')=>
      readPolicyShadowSummary({workspaceDir:w.gov,activationId:row.activationId,now:iso(),targetHostKind:host});
    const readinessAndService=(row:Awaited<ReturnType<typeof approveIntoShadow>>)=>{
      const store=new SqlitePIArtifactStore(conn);
      const activation=new SqliteActivationStateStore(conn);
      const safety=new SqliteActivationSafetyStore(conn);
      const writer=new RuleHostWriter();
      const digest=computeArtifactDigest(row.artifact);
      const reader=new PromotionReadinessReader({
        listCodeToolHookActivations:()=>activation.listCodeToolHookActivations(true),getArtifactById:id=>store.getArtifactById(id),
        computeArtifactDigest,validateProductionArtifact:value=>writer.canActivate(value),
        // External platform reachability is a fixture, not a claim about Codex desktop.
        // Real activation eligibility, lineage, production compile, shadow history,
        // maturity criteria, owner service, transactional promotion, and gate are used.
        collectHostChecks:async()=>externalChecks.map(checkId=>({checkId,status:'passed' as const})),
        buildEvidenceSnapshot:(checks,artifact,evaluationId)=>buildPromotionEvidenceSnapshot({checks,activationId:row.activationId,
          evaluationId,artifact,expectedArtifactDigest:digest,ownerIdentity:actor,hostRuntimeVersion:'fixture-codex-pre-tool@1',
          shadowSummary:shadowEvidence(row),now:iso}),
        newEvaluationId:()=>randomUUID(),
      });
      const input={activationId:row.activationId,expectedArtifactId:row.artifact.artifactId,expectedArtifactDigest:digest,
        expectedControlVersion:1,idempotencyKey:'promote-'+row.ruleId,reasonCode:'owner_accepts_shadow_evidence',
        note:'Owner reviewed the revision and its actual applicable and neutral evidence.',enforcement,confirmed:true};
      const service=new RuleCodeOwnerDecisionService({ownerLiveDecisionEnabled:()=>true,safetyControlsEnabled:()=>true,
        evaluateReadiness:request=>reader.evaluate(request),commitPromotion:value=>safety.commitPromotion(value),newDecisionId:()=>randomUUID(),now:iso});
      return {input,service,reader,digest};
    };
    const addValidChallenger = async (source: Awaited<ReturnType<typeof approveIntoShadow>>, versionSequence:number) => {
      const refArtId='art-challenger-audit-'+versionSequence;
      const content=JSON.parse(source.artifact.contentJson);
      const refRuleId='policy_'+createHash('sha256').update(`${PRINCIPLE}:${versionSequence}`).digest('hex').slice(0,16);
      const store=new SqlitePIArtifactStore(conn);
      await store.upsertArtifact({artifactId:refArtId,artifactKind:'principle',sourceTaskId:'local-refiner-fixture-'+versionSequence,sourcePrincipleId:PRINCIPLE,sourceRuleId:refRuleId,
        lineageArtifactIds:[source.artifact.artifactId],validationStatus:'pending',contentJson:JSON.stringify({...content,ruleId:refRuleId,
          meta:{...content.meta,ruleId:refRuleId,versionSequence},inputContract:{...content.inputContract,refinementOfArtifactId:source.artifact.artifactId,suggestedEnforcement:enforcement}}),
        createdAt:iso(),updatedAt:iso()});
      return refArtId;
    };
    const reminder=async(gate:ReturnType<typeof makeGate>,event:ReturnType<typeof writeEvent>,row:Awaited<ReturnType<typeof approveIntoShadow>>)=>{
      const result=await gate(event);
      expect(result.decision,JSON.stringify(result)).toBe('allow');
      expect(result.metadata?.advisory).toContain(row.label);
      const delivered=new SqliteDecisionLedgerStore(conn).markAdvisoryDelivered({hostKind:'codex',projectWorkspacePath:w.project,
        hostSessionId:SESSION,toolCallId:event.context.toolCallId!,ruleIds:[row.ruleId]});
      expect(delivered).toEqual([row.ruleId]);
      return result;
    };

    const original=await approveIntoShadow(1,'write');
    const gateBefore=makeGate('codex');
    at(20_000);
    for(let i=0;i<4;i++)await gateBefore(writeEvent(w,'fixture/pre-1-'+i+'.txt',SESSION,'v1-shadow-write-'+i));
    await gateBefore(bashEvent(w,'git status','v1-shadow-neutral'));
    expect(shadowEvidence(original)).toMatchObject({observed:5,matched:4,neutralControl:1});
    at(4*hour+25_000);
    const v1=readinessAndService(original);
    const ready1=await v1.reader.evaluate(v1.input);
    expect(ready1.status,JSON.stringify(ready1)).toBe('ready');
    const promoted1=await v1.service.promote(v1.input,actor);
    expect(promoted1,JSON.stringify(promoted1)).toMatchObject({ok:true,decision:'promoted'});
    const v1Challenger=await addValidChallenger(original,3);
    expect((await syncPolicyChallengerCandidates(w.gov,iso())).started).toEqual([v1Challenger]);
    const [v1Trial] = readPolicyChallengerStatuses(w.gov,iso());
    if(!v1Trial) throw new Error('Expected the V1 challenger trial');
    expect(v1Trial.currentLive?.artifactId).toBe(original.artifact.artifactId);
    await reminder(gateBefore,writeEvent(w,'fixture/live-v1.txt',SESSION,'v1-live-reminder'),original);
    const v1Blocked=await gateBefore(writeEvent(w,'fixture/live-v1-next.txt',SESSION,'v1-live-escalated'));
    expect(v1Blocked.decision,JSON.stringify(v1Blocked)).toBe('deny');
    if(mode==='temporary isolation'){
      const safety=new SqliteActivationSafetyStore(conn);
      const [challenger]=readPolicyChallengerStatuses(w.gov,iso());
      if(!challenger)throw new Error('Expected an active trial on the live baseline');
      const challengeCount=()=>conn.getDb().prepare("SELECT COUNT(*) FROM policy_decisions WHERE artifact_id=? AND mode='challenger'")
        .pluck().get(challenger.artifactId);
      const beforePause=challengeCount();
      const subject={kind:'activation' as const,activationId:original.activationId,artifactId:original.artifact.artifactId,artifactDigest:v1.digest};
      const isolation=await safety.safetyIsolate({decisionId:'fixture-authoritative-safety-isolate-v1',subject,decision:'safety_isolate',
        principal:{kind:'system_safety',policyVersion:'rulecode-circuit-v1'},authentication:{method:'system'},
        reasonCode:'circuit_tripped',note:null,evidenceSnapshotId:null,decidedAt:iso()},2);
      expect(safety.readPolicyChallengerSourceStatus(challenger.activationId)).toBe('unavailable');
      await gateBefore(writeEvent(w,'fixture/during-isolation.txt',SESSION,'isolated-ordinary-write'));
      expect(challengeCount()).toBe(beforePause);
      at(4*hour+30_000);
      const restored=await safety.recoverToShadow({decisionId:'fixture-owner-restore-v1-shadow',subject,decision:'recover_to_shadow',
        principal:actor.principal,authentication:{method:'local_owner_session',credentialId:OWNER.credentialId},operator:actor.operator,reasonCode:'owner_recovers_rule',
        note:'Inspect the same previously approved policy in shadow before resuming.',evidenceSnapshotId:null,decidedAt:iso()},
      {expectedControlVersion:isolation.version,newActivationId:'restored-baseline-shadow',idempotencyKey:'fixture-recover-v1'});
      const restoredRule={...original,activationId:restored.shadowActivationId};
      expect(safety.readPolicyChallengerSourceStatus(challenger.activationId)).toBe('unavailable');
      for(let i=0;i<4;i++)await gateBefore(writeEvent(w,'fixture/recover-shadow-'+i+'.txt',SESSION,'recover-shadow-'+i));
      await gateBefore(bashEvent(w,'git status','recover-shadow-neutral'));
      expect(shadowEvidence(restoredRule)).toMatchObject({observed:5,matched:4,neutralControl:1});
      expect(challengeCount()).toBe(beforePause);
      at(8*hour+45_000);
      const recovered=readinessAndService(restoredRule);
      const request={...recovered.input,idempotencyKey:'fixture-repromote-the-same-baseline'};
      expect((await recovered.reader.evaluate(request)).status).toBe('ready');
      expect(await recovered.service.promote(request,actor)).toMatchObject({ok:true,decision:'promoted'});
      expect(safety.readPolicyChallengerSourceStatus(challenger.activationId)).toBe('current');
      await gateBefore(writeEvent(w,'fixture/after-recover.txt',SESSION,'after-isolation-policy-write'));
      expect(challengeCount()).toBe(Number(beforePause)+1);
      expect(conn.getDb().prepare("SELECT COUNT(*) FROM activation_decisions WHERE artifact_id=? AND decision='supersede'")
        .pluck().get(challenger.artifactId)).toBe(0);
      expect(globalThis.fetch).not.toHaveBeenCalled();
      return;
    }
    const oldLedgerBefore=()=>conn.getDb().prepare("SELECT * FROM policy_decisions WHERE artifact_id=? ORDER BY decision_id").all(original.artifact.artifactId);
    // V2 review is a new authorized shadow under the same principle (separate
    // formation task). The old live activation is not downgraded by approval.
    at(4*hour+35_000);
    const revised=await approveIntoShadow(2,'execute');
    const v2=readinessAndService(revised);
    expect(shadowEvidence(revised)).toMatchObject({observed:0,matched:0,neutralControl:0});
    expect((await v2.reader.evaluate(v2.input)).status).toBe('evidence_insufficient');
    const foreignGate=makeGate('workbuddy');
    await foreignGate(bashEvent(w,'git status','workbuddy-is-not-codex-sample'));
    expect(shadowEvidence(revised)).toMatchObject({observed:0});
    expect(shadowEvidence(revised,'workbuddy')).toMatchObject({observed:1,matched:1});
    const v2OnlyBeforePromote=await gateBefore(bashEvent(w,'git status','v2-not-live-yet'));
    expect(v2OnlyBeforePromote.decision).toBe('allow');
    expect(v2OnlyBeforePromote.metadata?.advisory).toBeUndefined();
    for(let i=0;i<3;i++)await gateBefore(bashEvent(w,'git status','v2-shadow-exec-'+i));
    await gateBefore(writeEvent(w,'fixture/v2-neutral.txt',SESSION,'v2-shadow-neutral'));
    expect(shadowEvidence(revised)).toMatchObject({observed:5,matched:4,neutralControl:1});
    const historical=oldLedgerBefore();
    at(8*hour+40_000);
    const ready2=await v2.reader.evaluate(v2.input);
    expect(ready2.status,JSON.stringify(ready2)).toBe('ready');
    expect(await v2.service.promote(v2.input,actor)).toMatchObject({ok:true,decision:'promoted'});
    const sameRequestAfterPromotion=await v2.service.promote(v2.input,actor);
    expect(sameRequestAfterPromotion).toMatchObject({ok:false,reasonCode:'promotion_safety_gate_blocked'});
    if(!sameRequestAfterPromotion.ok) expect(sameRequestAfterPromotion.failedChecks).toContainEqual(
      {checkId:'activation_eligibility',reasonCode:'active_shadow_activation_required'});


    // The retirement row is a system lifecycle record (same attribution as the
    // trial's start), not an Owner decision; the Owner promotion stays linked
    // through decision_id and the note.
    const retiredAudit = () => conn.getDb().prepare(`SELECT decision_id,decision,reason_code,note,principal_kind,owner_id,policy_version,authentication_method
      FROM activation_decisions WHERE artifact_id=? AND reason_code='challenger_source_superseded'`).get(v1Challenger);
    const v2Root = conn.getDb().prepare("SELECT decision_id FROM activation_decisions WHERE activation_id=? AND decision='promote_live'")
      .pluck().get(revised.activationId);
    expect(retiredAudit()).toMatchObject({decision:'supersede', reason_code:'challenger_source_superseded', principal_kind:'system_safety',
      owner_id:null, policy_version:'rule-policy-challenger-trial-v1', authentication_method:'system',
      decision_id:`${v2Root}:end-challenger:${v1Trial.activationId}`, note:`Trial baseline retired by Owner decision ${v2Root}.`});
    conn.close();
    conn=new SqliteConnection({workspaceDir:w.gov,bootstrapIfMissing:false});
    conn.getDb();
    expect(readPolicyChallengerStatuses(w.gov,iso()).find(x=>x.artifactId===v1Challenger)).toBeUndefined();
    const readiness=await evaluatePolicyChallengerPromotionReadiness({workspaceDir:w.gov,ownerIdentity:actor},{
      activationId:v1Trial.activationId,expectedArtifactId:v1Trial.artifactId,expectedArtifactDigest:v1Trial.artifactDigest,
      expectedControlVersion:v1Trial.controlVersion,idempotencyKey:'inactive-baseline-dry-read',reasonCode:'challenger_trial_completed',
      note:'Observe the native readiness contract only.',confirmed:false,dryRun:true,
    });
    expect(readiness.failedChecks.map(row=>row.reasonCode)).toContain('source_not_current_live');
    const candidate2=await addValidChallenger(revised,4);
    at(8*hour+41_000);
    const candidate3=await addValidChallenger(revised,5);
    const competing=await Promise.all([syncPolicyChallengerCandidates(w.gov,iso()),syncPolicyChallengerCandidates(w.gov,iso())]);
    expect(competing.flatMap(row=>row.started)).toEqual([candidate2]);
    expect(competing.flatMap(row=>row.skipped)).toContainEqual({artifactId:candidate3,reason:'challenger_already_active'});
    expect((await syncPolicyChallengerCandidates(w.gov,iso())).started).toHaveLength(0);
    const activeChallenger=readPolicyChallengerStatuses(w.gov,iso()).filter(x=>x.sourceStatus==='current');
    expect(activeChallenger.map(x=>[x.artifactId,x.currentLive?.artifactId])).toEqual([[candidate2,revised.artifact.artifactId]]);
    const oldSampleCount=()=>conn.getDb().prepare("SELECT COUNT(*) FROM policy_decisions WHERE artifact_id=? AND mode='challenger'").pluck().get(v1Challenger);
    const beforeV2Use=oldSampleCount();
    expect(beforeV2Use).toBe(8);
    const coldGate=makeGate('codex');
    const oldOnly=await coldGate(writeEvent(w,'fixture/after-replace-old-only.txt',SESSION,'after-old-only'));
    expect(oldOnly.decision,JSON.stringify(oldOnly)).toBe('allow');
    expect(oldOnly.metadata?.advisory).toBeUndefined();
    // Without an advisory channel WorkBuddy cannot accumulate a delivered
    // reminder, even using this deliberately identical opaque session ID.
    const wb=await makeGate('workbuddy')(bashEvent(w,'git status','after-workbuddy-no-advisory'));
    expect(wb.decision).toBe('allow');
    expect(wb.metadata?.advisory).toBeUndefined();
    expect(wb.warnings?.join(',')).toContain('advisory_channel_unavailable');
    const oc=await makeGate('openclaw')(bashEvent(w,'git status','after-openclaw-no-advisory'));
    expect(oc.decision).toBe('allow');
    expect(oc.metadata?.advisory).toBeUndefined();
    expect(oc.warnings?.join(',')).toContain('advisory_channel_unavailable');
    await reminder(coldGate,bashEvent(w,'git status','after-new-reminder'),revised);
    const newEscalated=await coldGate(bashEvent(w,'git status','after-new-escalated'));
    expect(newEscalated.decision,JSON.stringify(newEscalated)).toBe('deny');
    expect(newEscalated.reason).toContain(revised.label);
    expect(oldLedgerBefore()).toEqual(historical);
    const afterV2Use=oldSampleCount();
    expect(afterV2Use).toBe(beforeV2Use);
    const db=conn.getDb();
    expect(db.prepare("SELECT COUNT(*) FROM activations WHERE artifact_id=?").pluck().get(candidate2)).toBe(1);
    expect(db.prepare("SELECT COUNT(*) FROM activations WHERE artifact_id=?").pluck().get(v1Challenger)).toBe(1);
    expect(db.prepare("SELECT COUNT(*) FROM activation_decisions WHERE artifact_id=? AND decision='reject_after_shadow'").pluck().get(v1Challenger)).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM policy_decisions WHERE artifact_id=? AND mode='challenger'").pluck().get(candidate2)).toBeGreaterThan(0);
    const promotions=db.prepare(`SELECT d.decision,d.artifact_id,d.artifact_digest,d.owner_id,d.decided_at,
      s.artifact_digest AS snapshot_artifact_digest,s.shadow_summary FROM activation_decisions d
      LEFT JOIN activation_evidence_snapshots s ON d.evidence_snapshot_id=s.snapshot_id
      WHERE d.decision IN ('promote_live','supersede') AND d.reason_code<>'challenger_source_superseded' ORDER BY d.decided_at,d.decision`).all();
    expect(promotions).toEqual([
      expect.objectContaining({decision:'promote_live',artifact_id:original.artifact.artifactId,artifact_digest:v1.digest,snapshot_artifact_digest:v1.digest,owner_id:OWNER.ownerId}),
      expect.objectContaining({decision:'promote_live',artifact_id:revised.artifact.artifactId,artifact_digest:v2.digest,snapshot_artifact_digest:v2.digest,owner_id:OWNER.ownerId}),
      expect.objectContaining({decision:'supersede',artifact_id:original.artifact.artifactId,artifact_digest:v1.digest,owner_id:OWNER.ownerId}),
    ]);
    expect(db.prepare("SELECT artifact_id FROM activations WHERE deactivated_at IS NULL AND action='code_tool_hook_live_activate'").all()).toEqual([{artifact_id:revised.artifact.artifactId}]);
    const builtVsStored = db.prepare(`
      SELECT d.activation_id,d.readiness_evaluation_id,d.evidence_snapshot_digest,d.owner_id,
             d.authentication_method,d.credential_id,s.artifact_digest,s.snapshot_digest,s.safety_gate_results,
             s.lineage_refs,s.host_runtime_version,s.shadow_summary,s.configuration_version,s.created_at
      FROM activation_decisions d JOIN activation_evidence_snapshots s ON s.snapshot_id=d.evidence_snapshot_id
      WHERE d.decision='promote_live' ORDER BY d.decided_at
    `).all() as Array<Record<string,string>>;
    expect(builtVsStored).toHaveLength(2);
    for(const persisted of builtVsStored){
      const storedChecks=JSON.parse(persisted.safety_gate_results) as Array<{checkId:string;status:'passed'|'failed'}>;
      expect(storedChecks.map(check=>check.checkId)).toEqual([...REQUIRED_PROMOTION_CHECK_IDS]);
      expect(storedChecks.every(check=>check.status==='passed')).toBe(true);
      expect(persisted.authentication_method).toBe('cli_owner_credential');
      const inputFromSqlite={activationId:persisted.activation_id,evaluationId:persisted.readiness_evaluation_id,
        expectedArtifactDigest:persisted.artifact_digest,lineageRefs:JSON.parse(persisted.lineage_refs),
        hostRuntimeVersion:persisted.host_runtime_version,shadowSummary:JSON.parse(persisted.shadow_summary),
        configurationVersion:persisted.configuration_version,now:()=>persisted.created_at,
        ownerIdentity:{principalKind:'configured_owner' as const,actorId:persisted.owner_id,
          authenticationMethod:'cli_owner_credential' as const,credentialId:persisted.credential_id}};
      const fromStoredOrder=buildPromotionEvidenceSnapshot({...inputFromSqlite,checks:storedChecks}).snapshotDigest;
      expect(persisted.evidence_snapshot_digest).toBe(persisted.snapshot_digest);
      expect.soft(fromStoredOrder, 'the stored checks must reproduce the Owner promotion snapshot').toBe(persisted.snapshot_digest);
    }
    const finalRows=db.prepare(`SELECT tool_call_id,artifact_id,activation_id,rule_lineage_id,host_kind,conclusion,advisory_delivered
      FROM policy_decisions WHERE mode='live' AND tool_call_id LIKE 'after-%' ORDER BY tool_call_id`).all() as {tool_call_id:string;artifact_id:string;activation_id:string;rule_lineage_id:string;host_kind:string;conclusion:string;advisory_delivered:number}[];
    expect(finalRows.length).toBeGreaterThanOrEqual(4);
    expect(finalRows.every(row=>row.artifact_id===revised.artifact.artifactId&&row.activation_id===revised.activationId&&row.rule_lineage_id===LINEAGE)).toBe(true);
    expect(finalRows.filter(row=>row.conclusion==='remind')).toEqual([expect.objectContaining({tool_call_id:'after-new-reminder',host_kind:'codex',advisory_delivered:1})]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  }finally{
    if(conn!==w.connection)conn.close();
    removeWorkspace(w);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
};
it('binds challenger observations to the current live baseline and retires the trial when an Owner promotion replaces it',
  async () => { await revisionScenario('ordinary promotion'); },45_000);
it('pauses challenger sampling while the baseline is safety-isolated and resumes without retiring the trial',
  async () => { await revisionScenario('temporary isolation'); },45_000);
