import { createHash } from 'node:crypto';
import { resolvePdPath } from '../../store/storage-paths.js';
import { getLedgerFilePathPublic, readLedgerFileState, withLock } from '../../../principle-tree-ledger.js';
import { computeArtifactDigest } from '../../activation/promotion-evidence-snapshot.js';
import { isPiArtifactRow, mapPiArtifactRow } from '../../store/artifact/sqlite-pi-artifact-store.js';
import type { SourceRuleAssociationFact } from '../../store/candidate/sqlite-source-rule-association.js';
import type { SqliteConnection } from '../../store/sqlite-connection.js';
import type { PolicyTestCase, RulePolicyV2 } from './rule-policy.js';
import { computeRuleCandidateReviewDigest } from '../../principle-tree/rule-candidate-binding.js';

type ApprovedBehaviorBoundary = {
  readonly schema:'owner-reviewed-rule-boundary.v1';
  readonly family:'record_investigation_before_nth_pd_known_write_target';
  readonly threshold:number;
};

function statementFrom(snapshot:unknown): string|null {
  if(!snapshot||typeof snapshot!=='object')return null;
  const draft:unknown=Reflect.get(snapshot,'principleDraft');
  const statement:unknown=draft&&typeof draft==='object'?Reflect.get(draft,'statement'):Reflect.get(snapshot,'text');
  return typeof statement==='string'?statement:null;
}

/** Recognize only a complete, unambiguous supported sentence, not a substring or an LLM claim. */
export function interpretOwnerReviewedRuleBoundary(statement:string):ApprovedBehaviorBoundary|null {
  const text=statement.trim().normalize('NFC');
  const match=/^(?:本次写入计入后，若本次会话内 PD 可确认的不同写入目标总数达到或超过\s*([2-9]|1[0-9]|20)（含再次写入已计入的目标），写入前须已在本次会话记录影响调查。|If this write leaves at least ([2-9]|1[0-9]|20) distinct PD-recorded file targets, even on a reused target, this session must already have an impact investigation record before writing\.)$/.exec(text);
  return match===null?null:{schema:'owner-reviewed-rule-boundary.v1',family:'record_investigation_before_nth_pd_known_write_target',threshold:Number(match[1]??match[2])};
}

export function ownerReviewedRuleBoundaryInArtifact(contentJson:string):ApprovedBehaviorBoundary|null {
  try{
    const statement=statementFrom(JSON.parse(contentJson));
    return statement===null?null:interpretOwnerReviewedRuleBoundary(statement);
  }catch{return null;}
}

export function ensureOwnerReviewedRuleBoundarySchema(connection:SqliteConnection):void {
  connection.getDb().exec(`
    CREATE TABLE IF NOT EXISTS owner_reviewed_rule_boundaries (
      principle_id TEXT NOT NULL, principle_version INTEGER NOT NULL,
      principle_digest TEXT NOT NULL, approval_id TEXT NOT NULL REFERENCES approvals(approval_id) ON DELETE CASCADE,
      artifact_digest TEXT NOT NULL, behavior_contract_json TEXT NOT NULL CHECK(json_valid(behavior_contract_json)),
      PRIMARY KEY(principle_id,principle_version)
    )
  `);
}

/**
 * An explicit Owner prompt approval can yield an independently checkable rule
 * boundary for the exact principle they actually reviewed. No added click,
 * permission, manual association, code approval or live rule.
 */
type OwnerReviewedRuleBoundaryInput = {
  readonly connection:SqliteConnection;readonly approvalId:string;
  readonly authenticatedOwnerId:string;readonly reviewedArtifactDigest:string;
};

export function withOwnerReviewedRuleBoundaryLock<T>(connection: SqliteConnection, work: () => T): T {
  return withLock(getLedgerFilePathPublic(resolvePdPath(connection.workspaceDir, 'STATE_DIR')), work);
}

/** Caller holds the ledger lock before opening its SQLite write transaction. */
export function captureOwnerReviewedRuleBoundaryInTransaction(input: OwnerReviewedRuleBoundaryInput): boolean {
  const {connection}=input;
  const stateDir=resolvePdPath(connection.workspaceDir,'STATE_DIR');
  const db=connection.getDb();
  if(!input.authenticatedOwnerId||!/^sha256:[a-f0-9]{64}$/.test(input.reviewedArtifactDigest))return false;
  const row:unknown=db.prepare(`
    SELECT p.* FROM approvals a JOIN pi_artifacts p ON p.artifact_id=a.artifact_id
    WHERE a.approval_id=? AND a.channel='prompt' AND a.status='approved'
    AND a.decided_by=? AND a.artifact_digest=? AND p.artifact_kind='principle'
  `).get(input.approvalId,input.authenticatedOwnerId,input.reviewedArtifactDigest);
  if(!isPiArtifactRow(row))return false;
  const artifact=mapPiArtifactRow(row);
  const principleId=artifact.sourcePrincipleId;
  if(artifact.validationStatus!=='validated'||!principleId||computeArtifactDigest(artifact)!==input.reviewedArtifactDigest)return false;
  const statement=statementFrom(JSON.parse(artifact.contentJson));
  const boundary=statement===null?null:interpretOwnerReviewedRuleBoundary(statement);
  if(!boundary)return false;
  const snapshot=readLedgerFileState(stateDir);
  if(snapshot.availability.status==='unreadable')throw new Error('Reviewed principle ledger unavailable');
  const p=snapshot.ledger.tree.principles[principleId];
  if(!p||p.version!==1||p.scope!=='general'||p.text!==statement||!['candidate','probation','active'].includes(p.status))return false;
  const digest=createHash('sha256').update(JSON.stringify([p.id,p.version,p.text,p.triggerPattern,p.action])).digest('hex');
  db.prepare(`
    INSERT INTO owner_reviewed_rule_boundaries(principle_id,principle_version,principle_digest,approval_id,artifact_digest,behavior_contract_json)
    VALUES(?,?,?,?,?,?) ON CONFLICT(principle_id,principle_version) DO NOTHING
  `).run(principleId,p.version,digest,input.approvalId,input.reviewedArtifactDigest,JSON.stringify(boundary));
  const matches = db.prepare(`
    SELECT 1 FROM owner_reviewed_rule_boundaries
    WHERE principle_id=? AND principle_version=? AND principle_digest=? AND behavior_contract_json=?
  `).get(principleId,p.version,digest,JSON.stringify(boundary))!==undefined;
  if (!matches) throw new Error('Existing reviewed boundary no longer matches the principle');
  return true;
}

export function captureOwnerReviewedRuleBoundary(input: OwnerReviewedRuleBoundaryInput): boolean {
  try {
    return withOwnerReviewedRuleBoundaryLock(input.connection, () =>
      input.connection.getDb().transaction(() => captureOwnerReviewedRuleBoundaryInTransaction(input)).immediate());
  } catch { return false; }
}

type BoundaryScope=Pick<SourceRuleAssociationFact,'principleId'|'principleVersion'|'principleDigest'>;

/** Reads the old approved snapshot, never a generated draft's proposed obligation. */
export function readOwnerReviewedRuleBoundary(connection:SqliteConnection,scope:BoundaryScope):RulePolicyV2|null {
  const db=connection.getDb();
  const row:unknown=db.prepare(`
    SELECT p.*, b.behavior_contract_json, b.artifact_digest AS observed_digest
    FROM owner_reviewed_rule_boundaries b JOIN approvals a ON a.approval_id=b.approval_id
      JOIN pi_artifacts p ON p.artifact_id=a.artifact_id
    WHERE b.principle_id=? AND b.principle_version=? AND b.principle_digest=?
      AND a.status='approved' AND a.channel='prompt' AND a.artifact_digest=b.artifact_digest
  `).get(scope.principleId,scope.principleVersion,scope.principleDigest);
  if(!isPiArtifactRow(row))return null;
  const artifact=mapPiArtifactRow(row);
  if(artifact.validationStatus!=='validated'||computeArtifactDigest(artifact)!==Reflect.get(row,'observed_digest'))return null;
  let visibleStatement:string|null;
  try{visibleStatement=statementFrom(JSON.parse(artifact.contentJson));}catch{return null;}
  const boundary=visibleStatement===null?null:interpretOwnerReviewedRuleBoundary(visibleStatement);
  if(visibleStatement===null||!boundary||JSON.stringify(boundary)!==Reflect.get(row,'behavior_contract_json'))return null;
  const {threshold}=boundary;
  const make=(id:string,origin:PolicyTestCase['origin'],count:number):PolicyTestCase=>({
    id,origin,description:'Owner-reviewed write boundary',facts:{'session.writeTargets':count},expect:count>=threshold?'trigger':'no_trigger',
  });
  return {
    version:2,principleId:scope.principleId,appliesTo:['write'],
    trigger:{cmp:'>=',left:{fact:'session.writeTargets'},right:{const:threshold}},
    obligation:{label:'Record an impact investigation',acts:['investigate'],customChecks:[],freshAfter:'session',scope:{enforce:false},requireEvidenceCrossCheck:false},
    suggestedEnforcement:{start:'observe',escalateAfterReminders:null,waiverQuota:0},extraExemptPrefixes:[],
    messages:{why:visibleStatement},
    tests:[make('reference-source','source',threshold),make('reference-yes','positive',threshold),
      make('reference-yes-more','positive',threshold+1),make('reference-no','negative',threshold-1),make('reference-no-start','negative',0)],
  };
}

/** Behavioral identity excludes copy, model-generated tests, and presentation labels. */
export function sourceRuleBehaviorBoundaryDigest(policy:RulePolicyV2):string {
  const {label:_label,...obligation}=policy.obligation;
  return computeRuleCandidateReviewDigest({
    appliesTo:[...policy.appliesTo].sort(),trigger:policy.trigger,
    extraExemptPrefixes:[...policy.extraExemptPrefixes].sort(),
    obligation:{...obligation,acts:[...obligation.acts].sort(),
      customChecks:[...obligation.customChecks].sort((a,b)=>a.id.localeCompare(b.id))},
  });
}
