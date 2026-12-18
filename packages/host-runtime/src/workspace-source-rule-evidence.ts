import {createHash} from 'node:crypto';
import Database from 'better-sqlite3';
import {resolveTrajectoryDbPath} from '@principles/core/runtime/storage-paths';
import {
  sourceRuleOwnerReview,sourceRuleWorkerRuntime,
  type GovernanceHostKind,type SqliteConnection,type ToolSemanticRegistry,
} from '@principles/core/runtime';
import {evaluatePolicy} from '@principles/core/runtime/internalization/rule-policy-gate';
import {createConsentLedgerSourceMaterialAuthorization} from './source-material-authorization.js';
import {resolveWorkspaceHostToolSemantics} from './host-tool-semantic-resolver.js';
import {replayNativeDecisionPointFromRows,readPolicyReplayTrajectoryRows} from './rule-policy-replay-evidence.js';
import {loadModeStateFact} from './mode-state-facts.js';
import {currentSourceRuleForwardScope,SOURCE_RULE_QUALITY_POST_CAPTURE_KIND} from './workspace-source-rule-forward-scope.js';

/** Existing native trajectory reference, not a nearest timestamp guess. */
export function sourceToolCallForPrivatePolicy(refs:readonly string[]):number|null {
  const match=refs.filter(ref=>/^tool_call:[1-9]\d*$/.test(ref));
  if(match.length!==1)return null;
  const [ref]=match;
  if(!ref)return null;
  const id=Number(ref.slice('tool_call:'.length));
  return Number.isSafeInteger(id)?id:null;
}

// Reuse the existing host-scoped forward grant only when its stated
// authorized use is independent rule quality. An unrelated pilot cannot
// start a provider or supply qualifying evidence. Synthetic scope still
// requires the existing isolated fixture nonce and workspace digest.
type Advance = Parameters<typeof sourceRuleWorkerRuntime.advance>[0];
type SourceRuleAssociationFact = Parameters<Advance['qualify']>[0];
type IndependentNativeRuleEvidenceReader = Advance['evidence'];
type IndependentNativeRuleCase = NonNullable<ReturnType<IndependentNativeRuleEvidenceReader['read']>>['cases'][number];
type CurrentForwardScope=NonNullable<ReturnType<typeof currentSourceRuleForwardScope>>;

const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const searchRowLimit=500;
const searchSessionLimit=20;
const completeSessionRowLimit=200;

interface NativeActionInterval {
  readonly id:number;readonly turnId:string;readonly before:string;readonly after:string;
}

function canonicalInstant(value:string):boolean{
  const millis=Date.parse(value);
  return Number.isFinite(millis)&&new Date(millis).toISOString()===value;
}

/** PostToolUse alone or a linked tool without its exact event-scoped Pre snapshot is not a pre-action fact. */
function readNativeActionIntervals(scope:{workspaceDir:string;host:GovernanceHostKind;project:string;sessionId:string;
  semantics:ToolSemanticRegistry;grant:CurrentForwardScope}){
  const {workspaceDir,host,project,sessionId,semantics,grant}=scope;
  const db=new Database(resolveTrajectoryDbPath(workspaceDir),{readonly:true,fileMustExist:true});
  try{
    db.pragma('busy_timeout = 100');
    return db.transaction(()=>{
    const rows=db.prepare(`
      SELECT c.id AS id,c.turn_id AS turnId,o.pre_received_at AS before,o.execution_evidence_at AS after
      FROM tool_calls c JOIN observation_opportunities o ON o.tool_call_rowid=c.id
      JOIN environment_snapshots s ON s.opportunity_id=o.opportunity_id AND s.capture_kind='before_tool_call'
      JOIN environment_snapshots p ON p.opportunity_id=o.opportunity_id AND p.capture_kind=?
      WHERE c.host_kind=? AND c.project_dir=? AND c.session_id=?
        AND json_extract(s.payload_json,'$.authorizationGenerationDigest')=?
        AND json_extract(p.payload_json,'$.authorizationGenerationDigest')=?
        AND p.host_kind=c.host_kind AND p.session_id=c.session_id AND p.captured_at=o.execution_evidence_at
        AND o.host_kind=c.host_kind AND o.host_session_id=c.session_id AND o.turn_id=c.turn_id
        AND o.native_tool_call_id=c.tool_use_id AND o.tool_name=c.tool_name AND o.execution_result=c.outcome
        AND o.identity_status='complete' AND o.correlation_status='linked_exact' AND o.execution_state='executed'
        AND o.conflict_count=0 AND o.invalid_reason IS NULL AND c.created_at=o.execution_evidence_at
        AND s.host_kind=c.host_kind AND s.session_id=c.session_id AND s.captured_at=o.pre_received_at
      ORDER BY c.id LIMIT ?
    `).all(SOURCE_RULE_QUALITY_POST_CAPTURE_KIND,host,project,sessionId,grant.generationDigest,grant.generationDigest,completeSessionRowLimit+1) as NativeActionInterval[];
    if(rows.length>completeSessionRowLimit)return null;
    const result=new Map<number,NativeActionInterval>();
    for(const row of rows){
      if(result.has(row.id)||!row.turnId||!canonicalInstant(row.before)||!canonicalInstant(row.after)||row.before>=row.after
        ||Date.parse(row.before)<grant.effectiveAtMs||Date.parse(row.after)>=grant.expiresAtMs)return null;
      result.set(row.id,row);
    }
    const open=db.prepare(`
      SELECT o.tool_name AS toolName,o.pre_received_at AS before
      FROM observation_opportunities o
      WHERE o.host_kind=? AND o.host_session_id=? AND o.tool_call_rowid IS NULL
        AND NOT (o.pd_action='deny' AND o.execution_state='not_executed_pd_blocked' AND o.conflict_count=0)
      ORDER BY o.pre_received_at LIMIT ?
    `).all(host,sessionId,completeSessionRowLimit+1) as {toolName:string;before:string}[];
    if(open.length>completeSessionRowLimit)return null;
    // An unpaired Pre does not carry a reliable project column. In the same
    // host/session treat a possible write as relevant; a proven read/search
    // or other non-write cannot change the facts. A known partial Pre or a
    // failed snapshot is still uncertainty, never evidence the write was absent.
    const pendingWrites=open.filter(entry=>{
      const kind=semantics.resolve(entry.toolName);
      return kind==='write'||kind==='other';
    });
    if(pendingWrites.some(entry=>!canonicalInstant(entry.before)))return null;
    return {result,pendingWrites};
    }).deferred();
  }finally{db.close();}
}

function caseRowId(ref:string):number|null{
  const match=/^native-trajectory-v1:([1-9]\d*):[a-f0-9]{64}$/.exec(ref);
  const rowId=Number(match?.[1]);
  return Number.isSafeInteger(rowId)?rowId:null;
}

export function createWorkspaceSourceRuleEvidence(workspaceDir:string,connection:SqliteConnection):
  IndependentNativeRuleEvidenceReader & {hasCurrentReviewedBoundary:(fact:SourceRuleAssociationFact)=>boolean} {
  const authorization=createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  return {
    readCurrentForwardScopeGeneration:host=>currentSourceRuleForwardScope(workspaceDir,host)?.generationDigest??null,
    hasCurrentReviewedBoundary(fact){
      try{
        const {nativeSource,reference}=sourceRuleWorkerRuntime.readObservationBoundary(connection,fact,fact);
        return nativeSource!==null&&authorization.isHostSourceMaterialAuthorized(nativeSource.host).authorized
          &&currentSourceRuleForwardScope(workspaceDir,nativeSource.host)!==null&&reference!==null;
      }catch{return false;}
    },
    read(input){
      try{
        if(input.workspaceDir!==workspaceDir||input.allowedHosts.length!==1)return null;
        const [host]=input.allowedHosts;
        if(!host)return null;
        if(!authorization.isHostSourceMaterialAuthorized(host).authorized)return null;
        const grant=currentSourceRuleForwardScope(workspaceDir,host);
        if(!grant)return null;
        const {reference:referencePolicy}=sourceRuleWorkerRuntime.readObservationBoundary(connection,input);
        const sourceId=sourceToolCallForPrivatePolicy(input.sourceEvidenceRefs);
        if(!referencePolicy||sourceId===null)return null;
        const {rows:[source]}=readPolicyReplayTrajectoryRows(workspaceDir,{hostKinds:[host],toolCallId:sourceId});
        if(!source)return null;
        const semantics=resolveWorkspaceHostToolSemantics(workspaceDir);
        if(!semantics.ok)return null;
        const scope={hostKinds:[host],projectDir:source.projectDir};
        const ignored=(sessionId:string)=>sessionId===source.sessionId||input.generationSessionDigests.includes(sha(sessionId));
        const desired=input.caseOccurrenceIds?new Set(input.caseOccurrenceIds):null;
        let sessions:readonly string[];
        if(desired){
          if(desired.size!==3)return null;
          const exact=[];
          for(const ref of desired){
            const rowId=caseRowId(ref);
            if(rowId===null)return null;
            const {rows:[row]}=readPolicyReplayTrajectoryRows(workspaceDir,{...scope,toolCallId:rowId});
            if(!row||ignored(row.sessionId))return null;
            exact.push(row.sessionId);
          }
          if(new Set(exact).size!==3)return null;
          sessions=exact;
        }else{
          const latest=readPolicyReplayTrajectoryRows(workspaceDir,{...scope,maxRows:searchRowLimit,newestFirst:true}).rows;
          sessions=[...new Set(latest.map(row=>row.sessionId).filter(id=>!ignored(id)))].slice(0,searchSessionLimit);
        }
        const options={toolSemantics:semantics.registry};
        const selected=new Map<string,IndependentNativeRuleCase>();
        const ranked=new Map<string,IndependentNativeRuleCase[]>();
        for(const sessionId of sessions){
          // The recent search never defines the facts. Replay a complete
          // individual session, or leave that cohort unknown.
          const {rows}=readPolicyReplayTrajectoryRows(workspaceDir,{...scope,sessionId,maxRows:completeSessionRowLimit+1});
          if(rows.length>completeSessionRowLimit)continue;
          const snapshot=readNativeActionIntervals({workspaceDir,host,project:source.projectDir,sessionId,semantics:semantics.registry,grant});
          if(!snapshot)continue;
          const {result:intervals,pendingWrites}=snapshot;
          // Missing Pre or a still-running overlap makes the historical count
          // and the state at that boundary unknown, not a negative example.
          if(intervals===null||intervals.size!==rows.length||rows.some(row=>!intervals.has(row.id)))continue;
          const group=sha(JSON.stringify([host,source.projectDir,sessionId]));
          for(const row of rows){
            if(!row.toolUseId||row.outcome!=='success'||rows.filter(other=>other.toolUseId===row.toolUseId).length!==1)continue;
            const interval=intervals.get(row.id);
            if(!interval)continue;
            if(pendingWrites.some(open=>open.before<=interval.before)||rows.some(other=>{
              if(other.id===row.id)return false;
              const competing=intervals.get(other.id);
              return !competing||(competing.before<=interval.before&&competing.after>=interval.before);
            }))continue;
            const occurrence=`native-trajectory-v1:${row.id}:${sha(JSON.stringify([group,row.toolUseId,interval.turnId,interval.before,interval.after,grant.generationDigest]))}`;
            if(desired&&!desired.has(occurrence))continue;
            // Replay takes the current row's timestamp as the fact cutoff.
            // Prior rows keep their verified completion time; the current row
            // is pegged to the Pre authority, not the later Post callback.
            const history=rows.map(entry=>entry.id===row.id?{...entry,createdAt:interval.before}:entry);
            const replay=replayNativeDecisionPointFromRows({rows:history,toolCallId:row.id,policy:referencePolicy,options});
            if(!replay||replay.input.action.canonicalKind!=='write')continue;
            const modeState=loadModeStateFact({governanceDb:connection,projectRoot:row.projectDir,hostKind:host,
              hostSessionId:row.sessionId,governanceWorkspaceDir:workspaceDir,pdBin:null,beforeToolCallId:String(row.id),
              beforeNativeOccurrenceAt:interval.before,ruleIds:[]});
            if(modeState.status==='unavailable')continue;
            const judged=evaluatePolicy({policy:referencePolicy,input:replay.input,facts:replay.facts,modeState,
              enforcement:{start:'remind',escalateAfterReminders:null,waiverQuota:0},
              env:{locale:'en',platform:process.platform,ruleId:'private-quality',effectiveExemptPrefixes:[]}});
            if(!['obligation_unmet','trigger_false','obligation_satisfied'].includes(judged.reason))continue;
            const sample={hostKind:host,nativeOccurrenceId:occurrence,independenceGroup:group,input:replay.input,facts:replay.facts,modeState};
            if(desired){
              selected.set(occurrence,sample);break;
            }else{
              const existing=ranked.get(judged.reason)??[];
              if(existing.length<8&&!existing.some(item=>item.independenceGroup===group)){
                existing.push(sample);
                ranked.set(judged.reason,existing);
              }
            }
          }
        }
        let cases=[...selected.values()];
        if(!desired){
          outer:for(const positive of ranked.get('obligation_unmet')??[]){
            for(const negative of ranked.get('trigger_false')??[]){
              for(const complete of ranked.get('obligation_satisfied')??[]){
                if(new Set([positive.independenceGroup,negative.independenceGroup,complete.independenceGroup]).size===3){
                  cases=[positive,negative,complete];break outer;
                }
              }
            }
          }
        }
        if(cases.length!==3||!authorization.isHostSourceMaterialAuthorized(host).authorized
          ||currentSourceRuleForwardScope(workspaceDir,host)?.generationDigest!==grant.generationDigest)return null;
        return {workspaceDir,sourceDigest:input.sourceDigest,principleVersion:input.principleVersion,
          principleDigest:input.principleDigest,artifactDigest:input.artifactDigest,forwardScopeGenerationDigest:grant.generationDigest,referencePolicy,cases};
      }catch{return null;}
    },
  };
}

/** Used by real Console and CLI on their own workspace connection. */
export function createWorkspaceSourceRuleGovernance(workspaceDir:string){
  return(connection:SqliteConnection)=>sourceRuleOwnerReview.composeCurrentEvidence({
    sourceMaterialAuthorization:createConsentLedgerSourceMaterialAuthorization(workspaceDir),
    independentEvidence:createWorkspaceSourceRuleEvidence(workspaceDir,connection),
  })(connection);
}
