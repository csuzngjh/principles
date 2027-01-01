import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type Database from 'better-sqlite3';
import { openWorkspaceTrajectoryDatabase } from './workspace-database.js';
import {
  sourceRuleOwnerReview,sourceRuleWorkerRuntime,
  type GovernanceHostKind,type SqliteConnection,type ToolSemanticRegistry,
} from '@principles/core/runtime';
import {evaluatePolicy,FACT_CATALOG,referencedFactIds,simulatePolicyReplay,type RulePolicyV2} from '@principles/core/runtime/internalization/rule-policy-gate';
import {inspectForwardObservationAuthorization} from '@principles/core/runtime/forward-observation-scope';
import {createConsentLedgerSourceMaterialAuthorization} from './source-material-authorization.js';
import {resolveWorkspaceHostToolSemantics} from './host-tool-semantic-resolver.js';
import {replayNativeDecisionPointFromRows,readPolicyReplayTrajectoryRows,type PolicyReplayTrajectoryRow} from './rule-policy-replay-evidence.js';
import {loadModeStateFact} from './mode-state-facts.js';
import {currentSourceRuleForwardScope,SOURCE_RULE_QUALITY_POST_CAPTURE_KIND} from './workspace-source-rule-forward-scope.js';

const FORWARD_QUALITY_PURPOSE = 'pd_source_rule_independent_quality';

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
const exactNativeLinks = `
      SELECT c.id AS id,c.turn_id AS turnId,o.pre_received_at AS before,o.execution_evidence_at AS after
      FROM tool_calls c JOIN observation_opportunities o ON o.tool_call_rowid=c.id
      JOIN environment_snapshots s ON s.opportunity_id=o.opportunity_id AND s.capture_kind='before_tool_call'
      JOIN environment_snapshots p ON p.opportunity_id=o.opportunity_id AND p.capture_kind=@postKind
      WHERE c.host_kind=@host AND c.project_dir=@project AND c.session_id=@sessionId
        AND json_extract(s.payload_json,'$.authorizationGenerationDigest')=@generation
        AND json_extract(p.payload_json,'$.authorizationGenerationDigest')=@generation
        AND p.host_kind=c.host_kind AND p.session_id=c.session_id AND p.captured_at=o.execution_evidence_at
        AND o.host_kind=c.host_kind AND o.host_session_id=c.session_id AND o.turn_id=c.turn_id
        AND o.native_tool_call_id=c.tool_use_id AND o.tool_name=c.tool_name AND o.execution_result=c.outcome
        AND o.identity_status='complete' AND o.correlation_status='linked_exact' AND o.execution_state='executed'
        AND o.conflict_count=0 AND o.invalid_reason IS NULL AND c.created_at=o.execution_evidence_at
        AND s.host_kind=c.host_kind AND s.session_id=c.session_id AND s.captured_at=o.pre_received_at
    `;

/**
 * Recheck a frozen occurrence against a complete causal prefix, not against
 * the length of the session today. Only positively linked, same-grant
 * actions wholly after its Post can be omitted. Unpaired or malformed rows
 * and ambiguous identifiers remain visible to the usual fail-closed checks.
 */
const frozenNativeWindow = `
  WITH exact AS (${exactNativeLinks}),
  unique_link AS (
    SELECT id,min(turnId) AS turnId,min(before) AS before,min(after) AS after
    FROM exact GROUP BY id HAVING count(*)=1
  ),
  frozen AS (
    SELECT u.after AS after FROM unique_link u WHERE u.id=@frozenId
  ),
  unique_identity AS (
    SELECT tool_use_id FROM tool_calls WHERE host_kind=@host AND project_dir=@project AND session_id=@sessionId
      AND typeof(tool_use_id)='text' AND tool_use_id<>''
    GROUP BY tool_use_id HAVING count(*)=1
  )
  SELECT c.id,c.tool_name AS toolName,c.outcome,c.params_json AS paramsJson,c.created_at AS createdAt,
    c.tool_use_id AS toolUseId,u.turnId,u.before,u.after
  FROM tool_calls c LEFT JOIN unique_link u ON u.id=c.id
  LEFT JOIN unique_identity i ON i.tool_use_id=c.tool_use_id CROSS JOIN frozen f
  WHERE c.host_kind=@host AND c.project_dir=@project AND c.session_id=@sessionId
    AND NOT COALESCE(u.before>f.after AND u.before<u.after AND u.before>=@effectiveAt AND u.after<@expiresAt AND u.after<=@observedAt
      AND strftime('%Y-%m-%dT%H:%M:%fZ',u.before)=u.before
      AND strftime('%Y-%m-%dT%H:%M:%fZ',u.after)=u.after
      AND u.turnId<>'' AND i.tool_use_id IS NOT NULL
      AND CASE WHEN json_valid(c.params_json) THEN json_type(c.params_json)='object' ELSE 0 END,0)
  ORDER BY c.id LIMIT @limit
`;

function readNativeActionIntervals(scope:{workspaceDir:string;host:GovernanceHostKind;project:string;sessionId:string;
  semantics:ToolSemanticRegistry;grant:CurrentForwardScope;frozenId?:number;trajectorySnapshot?:Database.Database;observedAt?:string}){
  const {workspaceDir,host,project,sessionId,semantics,grant,frozenId,trajectorySnapshot,observedAt}=scope;
  if(frozenId!==undefined&&(!trajectorySnapshot||observedAt===undefined))return null;
  const db=trajectorySnapshot??openWorkspaceTrajectoryDatabase(workspaceDir,{readonly:true,busyTimeoutMs:100});
  try{
    const read=()=>{
    const params={postKind:SOURCE_RULE_QUALITY_POST_CAPTURE_KIND,host,project,sessionId,
      generation:grant.generationDigest,limit:completeSessionRowLimit+1};
    const rows:unknown[]=frozenId===undefined
      ? db.prepare(`${exactNativeLinks} ORDER BY c.id LIMIT @limit`).all(params)
      : db.prepare(frozenNativeWindow).all({...params,frozenId,observedAt,
        effectiveAt:new Date(grant.effectiveAtMs).toISOString(),expiresAt:new Date(grant.expiresAtMs).toISOString()});
    if(rows.length>completeSessionRowLimit)return null;
    const result=new Map<number,NativeActionInterval>();
    const history:PolicyReplayTrajectoryRow[]|null=frozenId===undefined?null:[];
    for(const row of rows){
      if(row===null||typeof row!=='object'||Array.isArray(row)
        ||!('id' in row)||typeof row.id!=='number'||!Number.isSafeInteger(row.id)
        ||!('turnId' in row)||typeof row.turnId!=='string'||!row.turnId
        ||!('before' in row)||typeof row.before!=='string'||!canonicalInstant(row.before)
        ||!('after' in row)||typeof row.after!=='string'||!canonicalInstant(row.after)
        ||result.has(row.id)||row.before>=row.after
        ||Date.parse(row.before)<grant.effectiveAtMs||Date.parse(row.after)>=grant.expiresAtMs)return null;
      result.set(row.id,{id:row.id,turnId:row.turnId,before:row.before,after:row.after});
      if(history!==null){
        if(!('toolName' in row)||typeof row.toolName!=='string'||!('outcome' in row)||typeof row.outcome!=='string'
          ||!('paramsJson' in row)||typeof row.paramsJson!=='string'||!('createdAt' in row)||typeof row.createdAt!=='string'
          ||!canonicalInstant(row.createdAt)||(observedAt!==undefined&&row.createdAt>observedAt)
          ||!('toolUseId' in row)||(row.toolUseId!==null&&typeof row.toolUseId!=='string'))return null;
        history.push({id:row.id,sessionId,toolName:row.toolName,outcome:row.outcome,paramsJson:row.paramsJson,
          createdAt:row.createdAt,projectDir:project,hostKind:host,...(row.toolUseId?{toolUseId:row.toolUseId}:{})});
      }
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
    return {result,pendingWrites,history};
    };
    return trajectorySnapshot?read():db.transaction(read).deferred();
  }finally{if(!trajectorySnapshot)db.close();}
}

function readFrozenSession(db:Database.Database,host:GovernanceHostKind,toolCallId:number):{sessionId:string;projectDir:string}|null {
  const row:unknown=db.prepare(`
    SELECT id, session_id, project_dir, host_kind, tool_name, outcome, params_json, created_at
    FROM tool_calls WHERE host_kind=? AND id=?
  `).get(host,toolCallId);
  if(row===null||typeof row!=='object'||Array.isArray(row))return null;
  const id:unknown=Reflect.get(row,'id');
  if(typeof id!=='number'||!Number.isSafeInteger(id)||id!==toolCallId||Reflect.get(row,'host_kind')!==host
    ||!['tool_name','outcome','params_json','created_at'].every(key=>typeof Reflect.get(row,key)==='string'))return null;
  const sessionId:unknown=Reflect.get(row,'session_id');
  const projectDir:unknown=Reflect.get(row,'project_dir');
  return typeof sessionId==='string'&&sessionId.length>0&&typeof projectDir==='string'&&projectDir.length>0?{sessionId,projectDir}:null;
}

function classifySqliteFailure(err: unknown): 'schema_table_missing' | 'storage_busy' | 'storage_unreadable' {
  const msg = err instanceof Error ? err.message : String(err);
  if (/no such table|no such column/i.test(msg)) return 'schema_table_missing';
  if (/SQLITE_BUSY|database is locked/i.test(msg)) return 'storage_busy';
  return 'storage_unreadable';
}

type NativeSourceInspection =
  | { readonly ok: true; readonly row: PolicyReplayTrajectoryRow }
  | { readonly ok: false; readonly reason: 'schema_table_missing' | 'storage_busy' | 'storage_unreadable' | 'native_row_missing' | 'native_identity_ambiguous'; readonly detail?: string };

function inspectUniqueNativeSource(workspaceDir: string, host: GovernanceHostKind, id: number): NativeSourceInspection {
  let rows: readonly PolicyReplayTrajectoryRow[];
  try {
    ({ rows } = readPolicyReplayTrajectoryRows(workspaceDir, { hostKinds: [host], toolCallId: id }));
  } catch (err) {
    return { ok: false, reason: classifySqliteFailure(err), detail: err instanceof Error ? err.message : String(err) };
  }
  const [row] = rows;
  if (!row) return { ok: false, reason: 'native_row_missing', detail: `${host}:${id}` };
  if (!row.toolUseId || !row.projectDir || !row.sessionId || row.sessionId === 'openclaw:session-unavailable' || !canonicalInstant(row.createdAt)) {
    return { ok: false, reason: 'native_identity_ambiguous', detail: `${host}:${id}:incomplete_native_fields` };
  }
  let db: Database.Database | undefined;
  try {
    db = openWorkspaceTrajectoryDatabase(workspaceDir, { readonly: true, busyTimeoutMs: 100 });
    const copies = db.prepare('SELECT count(*) FROM tool_calls WHERE host_kind=? AND session_id=? AND tool_use_id=?')
      .pluck().get(host, row.sessionId, row.toolUseId);
    if (copies !== 1) {
      return { ok: false, reason: 'native_identity_ambiguous', detail: `${host}:${id}:duplicate_tool_use_id` };
    }
    const conflicts = db.prepare(`SELECT count(*) FROM observation_opportunities
      WHERE host_kind=? AND host_session_id=? AND native_tool_call_id=?
        AND (conflict_count<>0 OR invalid_reason IS NOT NULL OR correlation_status IN ('ambiguous','evidence_withdrawn'))`)
      .pluck().get(host, row.sessionId, row.toolUseId);
    if (conflicts !== 0) {
      return { ok: false, reason: 'native_identity_ambiguous', detail: `${host}:${id}:opportunity_conflict` };
    }
    return { ok: true, row };
  } catch (err) {
    return { ok: false, reason: classifySqliteFailure(err), detail: err instanceof Error ? err.message : String(err) };
  } finally {
    try { db?.close(); } catch { /* best-effort */ }
  }
}

/** Ordinary product evidence is the exact native source, not a pilot case or a guessed ID. */
function readUniqueNativeSource(workspaceDir:string,host:GovernanceHostKind,id:number):PolicyReplayTrajectoryRow|null{
  const inspected = inspectUniqueNativeSource(workspaceDir, host, id);
  return inspected.ok ? inspected.row : null;
}

const allSourceFacts=new Set(Object.values(FACT_CATALOG).map(fact=>fact.id));

function standardSourceDigest(input:{workspaceDir:string;host:GovernanceHostKind;id:number;policy:RulePolicyV2}):string|null{
  const {workspaceDir,host,id,policy}=input;
  const source=readUniqueNativeSource(workspaceDir,host,id);
  if(!source)return null;
  const semantics=resolveWorkspaceHostToolSemantics(workspaceDir);
  if(!semantics.ok)return null;
  const {rows}=readPolicyReplayTrajectoryRows(workspaceDir,{hostKinds:[host],projectDir:source.projectDir,
    sessionId:source.sessionId,timeWindow:{fromMs:0,throughMs:Date.parse(source.createdAt)},maxRows:10_000});
  if(rows.length===10_000||!isDeepStrictEqual(rows.find(row=>row.id===id),source))return null;
  const replay=replayNativeDecisionPointFromRows({rows,toolCallId:id,policy,
    options:{toolSemantics:semantics.registry,neededFactIds:allSourceFacts}});
  if(!replay)return null;
  const sourceTests=policy.tests.filter(test=>test.origin==='source');
  if(!sourceTests.length||sourceTests.some(test=>test.expect!=='trigger'||!isDeepStrictEqual(test.facts,replay.facts)))return null;
  for(const key of referencedFactIds(policy)){
    const value=replay.facts[key];
    if(value===undefined||(typeof value==='object'&&!Array.isArray(value)&&value!==null&&Object.hasOwn(value,'unknown')))return null;
  }
  // Use the exact ordinary generation replay semantics (simulation, not
  // a new actual observation or claim of an independent Pre/Post oracle).
  const report=simulatePolicyReplay(policy,[{sessionId:source.sessionId,calls:[replay]}],
    {locale:'en',platform:process.platform,ruleId:'source-rule-standard',effectiveExemptPrefixes:replay.effectiveExemptPrefixes??[]});
  return report.sourceCaseTriggered&&report.sourceCaseMissingFactIds.length===0
    &&report.judgementTriggerApplicableJudgements===1&&report.judgementTriggerTriggeredJudgements===1
    &&report.unknownJudgements===0?sha(JSON.stringify(['standard-source-replay-v1',source,replay.facts])):null;
}

function caseRowId(ref:string):number|null{
  const match=/^native-trajectory-v1:([1-9]\d*):[a-f0-9]{64}$/.exec(ref);
  const rowId=Number(match?.[1]);
  return Number.isSafeInteger(rowId)?rowId:null;
}

export type SourceRuleQualityBlockReason =
  | 'schema_table_missing'
  | 'storage_busy'
  | 'storage_unreadable'
  | 'native_scope_missing'
  | 'native_host_ambiguous'
  | 'native_tool_call_not_unique'
  | 'native_row_missing'
  | 'native_identity_ambiguous'
  | 'source_material_unauthorized'
  | 'scope_conflict'
  | 'forward_authorization_unavailable'
  | 'independent_boundary_missing';

export type SourceRuleDraftQualityAssessment =
  | { readonly ok: true; readonly quality: NonNullable<ReturnType<Advance['qualify']>> }
  | { readonly ok: false; readonly reason: SourceRuleQualityBlockReason; readonly detail?: string };

export function createWorkspaceSourceRuleEvidence(workspaceDir:string,connection:SqliteConnection):
  IndependentNativeRuleEvidenceReader & {
    draftQuality:(fact:SourceRuleAssociationFact)=>ReturnType<Advance['qualify']>;
    assessDraftQuality:(fact:SourceRuleAssociationFact)=>SourceRuleDraftQualityAssessment;
  } {
  const authorization=createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  const assessDraftQuality=(fact:SourceRuleAssociationFact):SourceRuleDraftQualityAssessment=>{
    try{
      const {nativeSource,nativeScopeInspection,reference}=sourceRuleWorkerRuntime.readObservationBoundary(connection,fact,fact);
      if(!nativeSource){
        const scopeReason = nativeScopeInspection && !nativeScopeInspection.ok
          ? nativeScopeInspection.reason
          : 'native_scope_missing';
        return { ok: false, reason: scopeReason };
      }
      if(!authorization.isHostSourceMaterialAuthorized(nativeSource.host).authorized){
        return{ok:false,reason:'source_material_unauthorized',detail:nativeSource.host};
      }
      const {host,toolCallId}=nativeSource;
      if(currentSourceRuleForwardScope(workspaceDir,host)!==null){
        return reference===null
          ?{ok:false,reason:'independent_boundary_missing',detail:host}
          :{ok:true,quality:'independent'};
      }
      const ordinary=inspectForwardObservationAuthorization(workspaceDir,host);
      if(!ordinary.ok){
        return{ok:false,reason:'forward_authorization_unavailable',detail:ordinary.reason};
      }
      if(ordinary.mode==='real_pilot'&&ordinary.purpose!==FORWARD_QUALITY_PURPOSE){
        return{ok:false,reason:'scope_conflict',detail:String(ordinary.purpose??'other_real_pilot')};
      }
      if(ordinary.mode!=='local_owner_default'){
        return{ok:false,reason:'forward_authorization_unavailable',detail:ordinary.mode};
      }
      const nativeCheck = inspectUniqueNativeSource(workspaceDir, host, toolCallId);
      if(!nativeCheck.ok){
        return{ok:false,reason:nativeCheck.reason,...(nativeCheck.detail!==undefined?{detail:nativeCheck.detail}:{})};
      }
      return{ok:true,quality:'standard_replay'};
    }catch(err){
      return{ok:false,reason:classifySqliteFailure(err),detail:err instanceof Error?err.message:String(err)};
    }
  };
  return {
    readCurrentForwardScopeGeneration:host=>currentSourceRuleForwardScope(workspaceDir,host)?.generationDigest??null,
    assessDraftQuality,
    draftQuality(fact){
      const result=assessDraftQuality(fact);
      return result.ok?result.quality:null;
    },
    readStandardSourceEvidence(input){
      try{
        if(input.workspaceDir!==workspaceDir||input.allowedHosts.length!==1)return null;
        const [host]=input.allowedHosts;
        const id=sourceToolCallForPrivatePolicy(input.sourceEvidenceRefs);
        if(!host||id===null||!authorization.isHostSourceMaterialAuthorized(host).authorized)return null;
        const ordinary=inspectForwardObservationAuthorization(workspaceDir,host);
        if(!ordinary.ok||ordinary.mode!=='local_owner_default')return null;
        return standardSourceDigest({workspaceDir,host,id,policy:input.policy});
      }catch{return null;}
    },
    read(input){
      const observedAt=input.caseOccurrenceIds===undefined?undefined:new Date().toISOString();
      const assemble=(trajectorySnapshot?:Database.Database):ReturnType<IndependentNativeRuleEvidenceReader['read']>=>{
        if(input.workspaceDir!==workspaceDir||input.allowedHosts.length!==1)return null;
        const [host]=input.allowedHosts;
        if(!host)return null;
        if(!authorization.isHostSourceMaterialAuthorized(host).authorized)return null;
        const grant=currentSourceRuleForwardScope(workspaceDir,host);
        if(!grant)return null;
        const {reference:referencePolicy}=sourceRuleWorkerRuntime.readObservationBoundary(connection,input);
        const sourceId=sourceToolCallForPrivatePolicy(input.sourceEvidenceRefs);
        if(!referencePolicy||sourceId===null)return null;
        const source=trajectorySnapshot?readFrozenSession(trajectorySnapshot,host,sourceId)
          :readPolicyReplayTrajectoryRows(workspaceDir,{hostKinds:[host],toolCallId:sourceId}).rows[0];
        if(!source)return null;
        const semantics=resolveWorkspaceHostToolSemantics(workspaceDir);
        if(!semantics.ok)return null;
        const scope={hostKinds:[host],projectDir:source.projectDir};
        const ignored=(sessionId:string)=>sessionId===source.sessionId||input.generationSessionDigests.includes(sha(sessionId));
        const desired=input.caseOccurrenceIds?new Set(input.caseOccurrenceIds):null;
        let sessions:readonly {sessionId:string;frozenId?:number}[];
        if(desired){
          if(desired.size!==3||!trajectorySnapshot)return null;
          const exact=[];
          for(const ref of desired){
            const rowId=caseRowId(ref);
            if(rowId===null)return null;
            const row=readFrozenSession(trajectorySnapshot,host,rowId);
            if(!row||row.projectDir!==source.projectDir||ignored(row.sessionId))return null;
            exact.push({sessionId:row.sessionId,frozenId:rowId});
          }
          if(new Set(exact.map(row=>row.sessionId)).size!==3)return null;
          sessions=exact;
        }else{
          const latest=readPolicyReplayTrajectoryRows(workspaceDir,{...scope,maxRows:searchRowLimit,newestFirst:true}).rows;
          sessions=[...new Set(latest.map(row=>row.sessionId).filter(id=>!ignored(id)))].slice(0,searchSessionLimit).map(sessionId=>({sessionId}));
        }
        const options={toolSemantics:semantics.registry};
        const selected=new Map<string,IndependentNativeRuleCase>();
        const ranked=new Map<string,IndependentNativeRuleCase[]>();
        for(const {sessionId,frozenId} of sessions){
          // New selection keeps its complete-session gate. Frozen rechecks
          // read the proven prefix and exact intervals in one SQLite snapshot.
          const fullSession=frozenId===undefined
            ? readPolicyReplayTrajectoryRows(workspaceDir,{...scope,sessionId,maxRows:completeSessionRowLimit+1}).rows : null;
          if(fullSession&&fullSession.length>completeSessionRowLimit)continue;
          const snapshot=readNativeActionIntervals({workspaceDir,host,project:source.projectDir,sessionId,semantics:semantics.registry,grant,
            ...(frozenId===undefined?{}:{frozenId}),...(trajectorySnapshot===undefined?{}:{trajectorySnapshot}),
            ...(observedAt===undefined?{}:{observedAt})});
          if(!snapshot)continue;
          const {result:intervals,pendingWrites,history:frozenHistory}=snapshot;
          const rows=frozenHistory??fullSession;
          if(rows===null)continue;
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
      };
      let trajectorySnapshot:Database.Database|undefined;
      try{
        if(input.caseOccurrenceIds===undefined)return assemble();
        trajectorySnapshot=openWorkspaceTrajectoryDatabase(workspaceDir,{readonly:true,busyTimeoutMs:100});
        return trajectorySnapshot.transaction(assemble).deferred(trajectorySnapshot);
      }catch{return null;}
      finally{trajectorySnapshot?.close();}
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
