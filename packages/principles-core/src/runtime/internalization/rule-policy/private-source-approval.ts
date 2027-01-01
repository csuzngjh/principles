import { createHash } from 'node:crypto';
import { getChannelRiskLevel, type PIArtifactSnapshot, type ShadowOwnerDecisionInput } from '../../activation/activation-types.js';
import { candidateIdFromDreamerSeed, type LedgerIdentityLookupDeps, type MachineSourceRuleDecisionAuthority, type WorkspaceMachineSourceRuleComposition } from '../../activation/ledger-identity.js';
import { computeArtifactDigest } from '../../activation/promotion-evidence-snapshot.js';
import { SqliteApprovalQueueStore } from '../../activation/sqlite-approval-store.js';
import { computeRuleCandidateReviewDigest } from '../../principle-tree/rule-candidate-binding.js';
import { isPiArtifactRow, mapPiArtifactRow, SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { SOURCE_RULE_FORWARD_REPLACED_NOTE, usingSourceRuleQualityDraft } from '../../store/candidate/sqlite-source-rule-private-draft.js';
import { withRecordedSourceRuleAssociation } from '../../store/candidate/sqlite-source-rule-association.js';
import type { SourceMaterialHostKind } from '../../source-material-authorization.js';
import type { CandidateIdentityReceipt } from '../../types/rule-candidate-binding.js';
import { gradePrivateSourcePolicy, type IndependentNativeRuleEvidence } from './private-source-quality.js';
import type { RulePolicyV2 } from './rule-policy.js';
import { validateRulePolicyArtifactContent } from './policy-artifact.js';

type PrivateApprovalScope = Parameters<typeof usingSourceRuleQualityDraft>[0];
type QualityDraft = Parameters<Parameters<typeof usingSourceRuleQualityDraft>[1]>[0];
export interface IndependentNativeRuleEvidenceReader {
  /** Read the exact current generation from the existing host authority. */
  readCurrentForwardScopeGeneration?(host: SourceMaterialHostKind): string | null;
  /** Standard source replay: an exact native source digest, never independent evidence. */
  readStandardSourceEvidence?(input:{
    readonly workspaceDir:string;readonly allowedHosts:readonly SourceMaterialHostKind[];
    readonly sourceEvidenceRefs:readonly string[];readonly policy:RulePolicyV2;
  }):string|null;
  /** Trusted local current view; never dispatches another model, writes, or calls the user. */
  read(input: {
    readonly workspaceDir: string;
    readonly sourceDigest: string;
    readonly principleId: string;
    readonly principleVersion: number;
    readonly principleDigest: string;
    readonly artifactDigest: string;
    readonly allowedHosts: readonly SourceMaterialHostKind[];
    readonly sourceEvidenceRefs: readonly string[];
    readonly generationSessionDigests: readonly string[];
    /** Re-open the frozen exact selection; never substitute new cases. */
    readonly caseOccurrenceIds?: readonly string[];
  }): IndependentNativeRuleEvidence | null;
}
type PrivateRuleGovernance = PrivateApprovalScope & { readonly independentEvidence: IndependentNativeRuleEvidenceReader };
type ApprovalDecision = { readonly status: 'system_waiting' } | {
  readonly status: 'pending_owner' | 'already_submitted';
  readonly approvalId: string;
};
const waiting: ApprovalDecision = { status: 'system_waiting' };

function formalCandidate(scope: PrivateRuleGovernance, draft: QualityDraft): {
  readonly receipt: CandidateIdentityReceipt;
  readonly artifactId: string;
  readonly contentJson: string;
  readonly dreamerId: string;
  readonly ruleId: string;
  readonly caseIds: readonly string[];
  readonly independentDigest: string;
  readonly generationDigests: readonly string[];
  readonly forwardScopeGenerationDigest?: string;
  readonly summary:string;
} | null {
  const { fact } = draft.design;
  const { workspaceDir } = scope.connection;
  const exposure: unknown = draft.artifact.inputContract && typeof draft.artifact.inputContract === 'object'
    ? Reflect.get(draft.artifact.inputContract,'generationSessionDigests') : null;
  if (!Array.isArray(exposure) || !exposure.every(value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value))) return null;
  let independentDigest = '';
  let standardDigest:string|undefined;
  let forwardScope:string|undefined;
  let cases:readonly string[]=[];
  let reference:RulePolicyV2|undefined;
  const [host,otherHost] = draft.design.consentHosts;
  if(draft.design.qualityKind==='standard_replay'){
    // A scoped experiment must never be downgraded to an ordinary card.
    // The private result was produced by the shared deterministic assessment;
    // re-prove the actual source independently of the persisted model result.
    if(!host||otherHost||scope.independentEvidence.readCurrentForwardScopeGeneration?.(host)
      ||draft.artifact.generationReport.final.replay.sourceCaseMissingFactIds.length!==0)return null;
    const digest=scope.independentEvidence.readStandardSourceEvidence?.({workspaceDir,allowedHosts:draft.design.consentHosts,
      sourceEvidenceRefs:draft.design.evidenceRefs,policy:draft.artifact.rulePolicy});
    if(!digest||!/^[a-f0-9]{64}$/.test(digest))return null;
    standardDigest=digest;
  }else{
    const evidence = scope.independentEvidence.read({ workspaceDir, sourceDigest: fact.sourceDigest,
      principleId: fact.principleId, principleVersion: fact.principleVersion,
      principleDigest: fact.principleDigest, artifactDigest: draft.artifactDigest,allowedHosts:draft.design.consentHosts,
      sourceEvidenceRefs:draft.design.evidenceRefs,generationSessionDigests:exposure });
    if(evidence===null)return null;
    forwardScope=evidence.forwardScopeGenerationDigest;
    if (scope.independentEvidence.readCurrentForwardScopeGeneration && (
      !host || otherHost || !forwardScope || !/^[a-f0-9]{64}$/.test(forwardScope)
      || scope.independentEvidence.readCurrentForwardScopeGeneration(host) !== forwardScope)) return null;
    const quality=gradePrivateSourcePolicy({ workspaceDir,draft,evidence });
    if(quality.status!=='passed')return null;
    independentDigest=quality.independentEvidenceDigest;
    cases=evidence.cases.map(sample=>sample.nativeOccurrenceId).sort();
    reference=evidence.referencePolicy;
  }
  const dreamerId = draft.design.dreamerArtifactId;
  if (!dreamerId) return null;
  const dreamer = scope.connection.getDb().prepare(`
    SELECT t.diagnostic_json FROM pi_artifacts p JOIN tasks t ON t.task_id=p.source_task_id
    WHERE p.artifact_id=? AND t.task_kind='dreamer' AND t.status='succeeded'
  `).get(dreamerId) as { diagnostic_json:string | null } | undefined;
  if (candidateIdFromDreamerSeed(dreamer?.diagnostic_json) !== fact.candidateId) return null;
  const association = createHash('sha256').update(computeRuleCandidateReviewDigest([
    fact,draft.artifactDigest,standardDigest===undefined?independentDigest:['standard_replay',standardDigest],dreamerId,
  ])).digest('hex');
  const receipt: CandidateIdentityReceipt = {
    basis:'source_declared_relation', candidateId:fact.candidateId, principleId:fact.principleId,
    sourceAssociationDigest:association,
  };
  const artifactId = `pi-machine-source-rule-${association}`;
  const ruleId = `policy_${createHash('sha256').update(fact.principleId + ':1').digest('hex').slice(0,16)}`;
  const envelope = validateRulePolicyArtifactContent({
    ...draft.artifact, ruleId, ruleLineageId:artifactId, meta:{ruleId,ruleLineageId:artifactId,versionSequence:1},
    rulePolicy:{...draft.artifact.rulePolicy,
      ...(reference===undefined?{}:{obligation:{...draft.artifact.rulePolicy.obligation,label:reference.obligation.label},
        messages:reference.messages}),
      suggestedEnforcement:{start:'observe',escalateAfterReminders:null,waiverQuota:0}},
    identityResolution:receipt,sourceTrace:{dreamerArtifactId:dreamerId},
    // The evidence pack and private draft stay out of the Owner's artifact.
    inputContract: {
      sourceEvidenceRefs: draft.design.evidenceRefs,
      ...(standardDigest===undefined?{}:{sourceRuleQuality:'standard_replay',standardSourceDigest:standardDigest}),
      ...(forwardScope === undefined ? {} : { forwardScopeGenerationDigest:forwardScope }),
    },
  });
  return envelope.ok ? { receipt,artifactId,ruleId,dreamerId,contentJson:JSON.stringify(envelope.content),
    caseIds:cases,
    independentDigest,generationDigests:exposure,
    ...(forwardScope === undefined ? {} : { forwardScopeGenerationDigest:forwardScope }),
    summary:envelope.content.rulePolicy.messages.why,
  } : null;
}

type ReplacementContext = {
  readonly scope:PrivateRuleGovernance;
  readonly draft:QualityDraft;
  readonly candidate:NonNullable<ReturnType<typeof formalCandidate>>;
};

function storedForwardGeneration(content:string):string|null {
  try {
    const parsed=validateRulePolicyArtifactContent(JSON.parse(content));
    if(!parsed.ok||parsed.content.identityResolution?.basis!=='source_declared_relation')return null;
    const contract=parsed.content.inputContract;
    const generation:unknown=contract&&typeof contract==='object'?Reflect.get(contract,'forwardScopeGenerationDigest'):null;
    return typeof generation==='string'&&/^[a-f0-9]{64}$/.test(generation)?generation:null;
  } catch {return null;}
}

/** A prior human decision, historical activation, unknown provenance or different source stops replacement. */
type ReplaceableReview = {approvalId:string;artifactId:string};
function replaceablePendingReview({scope,draft,candidate}:ReplacementContext):ReplaceableReview|undefined|null {
  const db=scope.connection.getDb();
  const rows:unknown[]=db.prepare(`
    SELECT p.*,r.formal_artifact_digest AS receipt_digest,r.source_fact_digest AS receipt_source,
      r.candidate_id AS receipt_candidate,r.consent_epoch AS receipt_consent,r.source_hosts_json AS receipt_hosts,
      a.approval_id,a.status AS approval_status,a.decided_by,a.decided_at,a.decision_note,
      EXISTS(SELECT 1 FROM activations v WHERE v.artifact_id=p.artifact_id) AS was_activated
    FROM pi_artifacts p
    LEFT JOIN source_rule_review_receipts r ON r.artifact_id=p.artifact_id
    LEFT JOIN approvals a ON a.artifact_id=p.artifact_id AND a.channel='code_tool_hook'
    WHERE p.artifact_kind='rule' AND (p.source_task_id=? OR p.source_principle_id=?)
    AND NOT COALESCE(a.status='cancelled' AND a.decided_by IS NULL
      AND r.scribe_task_id=? AND a.decision_note=?
      AND NOT EXISTS(SELECT 1 FROM activations v WHERE v.artifact_id=p.artifact_id),0)
    LIMIT 2
  `).all(scope.scribeTaskId,candidate.receipt.principleId,scope.scribeTaskId,SOURCE_RULE_FORWARD_REPLACED_NOTE);
  if(rows.length===0)return undefined;
  const [old]=rows;
  if(rows.length!==1||!isPiArtifactRow(old)||!candidate.forwardScopeGenerationDigest)return null;
  const oldArtifact=mapPiArtifactRow(old);
  const oldGeneration=storedForwardGeneration(oldArtifact.contentJson);
  const field=(key:string):unknown=>Reflect.get(old,key);
  const approvalId=field('approval_id');
  if(!oldGeneration||oldGeneration===candidate.forwardScopeGenerationDigest||oldArtifact.sourceTaskId!==scope.scribeTaskId
    ||oldArtifact.sourcePrincipleId!==candidate.receipt.principleId||field('receipt_digest')!==computeArtifactDigest(oldArtifact)
    ||field('receipt_candidate')!==scope.candidateId||field('receipt_source')!==computeRuleCandidateReviewDigest(draft.design.fact)
    ||field('receipt_consent')!==draft.design.consentGeneration||field('receipt_hosts')!==JSON.stringify(draft.design.consentHosts)
    ||field('approval_status')!=='pending'||field('decided_by')!==null||field('decided_at')!==null||field('was_activated')!==0
    ||typeof approvalId!=='string'||!approvalId)return null;
  return {approvalId,artifactId:oldArtifact.artifactId};
}

/** Use the existing artifact revision slot without overwriting the preceding audited row. */
function appendVerifiedReviewRevision(connection:PrivateRuleGovernance['connection'],input:{
  old:ReplaceableReview;candidate:ReplacementContext['candidate'];now:string;
}):void {
  const {old,candidate,now}=input;
  const db=connection.getDb();
  const inserted=db.prepare(`
    INSERT INTO pi_artifacts (artifact_id,artifact_kind,source_task_id,source_principle_id,source_rule_id,
      lineage_artifact_ids,validation_status,content_json,created_at,updated_at,revision_epoch)
    SELECT ?, 'rule', p.source_task_id, p.source_principle_id,p.source_rule_id, ?, 'validated', ?, ?, ?, p.revision_epoch+1
    FROM pi_artifacts p WHERE p.artifact_id=? AND p.artifact_kind='rule' AND p.source_rule_id=?
      AND p.revision_epoch=(SELECT MAX(current.revision_epoch) FROM pi_artifacts current
        WHERE current.source_task_id=p.source_task_id AND current.artifact_kind='rule')
  `).run(candidate.artifactId,JSON.stringify([candidate.dreamerId]),candidate.contentJson,now,now,old.artifactId,candidate.ruleId);
  if(inserted.changes!==1)throw new Error('machine_source_rule_revision_no_longer_current');
}

/** The existing validated artifact and pending queue entry are committed together, or neither exists. */
export function enqueueIndependentlyVerifiedSourceRule(scope: PrivateRuleGovernance): ApprovalDecision {
  try {
    return usingSourceRuleQualityDraft<ApprovalDecision>(scope, draft => {
      const candidate = formalCandidate(scope,draft);
      if (!candidate) return waiting;
      const db = scope.connection.getDb();
      const prior: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id=?').get(candidate.artifactId);
      const store = new SqlitePIArtifactStore(scope.connection);
      const approval = new SqliteApprovalQueueStore(scope.connection);
      const channel = 'code_tool_hook';
      const now = new Date().toISOString();
      let artifact: PIArtifactSnapshot;
      let superseded:ReplaceableReview|undefined;
      if (isPiArtifactRow(prior)) {
        artifact = mapPiArtifactRow(prior);
        if (artifact.contentJson !== candidate.contentJson || artifact.sourceTaskId !== scope.scribeTaskId) return waiting;
      } else {
        // Outside the exact automatically replaceable pending case, this
        // remains first-rule only and does not modify the Owner's work.
        const replacement=replaceablePendingReview({scope,draft,candidate});
        if(replacement===null)return waiting;
        superseded=replacement;
        if(replacement) appendVerifiedReviewRevision(scope.connection,{old:replacement,candidate,now});
        else store.upsertArtifactSync({
          artifactId:candidate.artifactId,artifactKind:'rule',sourceTaskId:scope.scribeTaskId,
          sourceRuleId:candidate.ruleId,sourcePrincipleId:candidate.receipt.principleId,
          validationStatus:'validated',contentJson:candidate.contentJson,lineageArtifactIds:[candidate.dreamerId],
          createdAt:now,updatedAt:now,
        });
        const persisted: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id=?').get(candidate.artifactId);
        if (!isPiArtifactRow(persisted)) throw new Error('machine_source_artifact_not_persisted');
        artifact = mapPiArtifactRow(persisted);
      }
      const digest = computeArtifactDigest(artifact);
      db.prepare(`
        INSERT INTO source_rule_review_receipts
          (artifact_id,scribe_task_id,candidate_id,source_fact_digest,formal_artifact_digest,private_artifact_digest,
           independent_evidence_digest,consent_epoch,source_hosts_json,case_refs_json,generation_sessions_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(artifact_id) DO NOTHING
      `).run(artifact.artifactId,scope.scribeTaskId,draft.design.fact.candidateId,computeRuleCandidateReviewDigest(draft.design.fact),
        digest,draft.artifactDigest,candidate.independentDigest,draft.design.consentGeneration,
        JSON.stringify(draft.design.consentHosts),JSON.stringify(candidate.caseIds),JSON.stringify(candidate.generationDigests));
      const frozen: unknown = db.prepare('SELECT formal_artifact_digest FROM source_rule_review_receipts WHERE artifact_id=?').pluck().get(artifact.artifactId);
      if (frozen !== digest) throw new Error('machine_source_review_receipt_changed');
      const queued = approval.enqueueSync({
        artifactId:artifact.artifactId,expectedArtifactDigest:digest,channel,
        riskLevel:getChannelRiskLevel(channel),summary:candidate.summary,
        effectDescription:candidate.independentDigest===''
          ? 'Source replay and deterministic rule checks passed; independent validation is not claimed. Approval only starts observation (shadow); enforcement requires a separate enable decision.'
          : 'A rule draft is ready for your review. It cannot change live behavior without your approval and a separate enable decision.',
      },now);
      if(candidate.forwardScopeGenerationDigest!==undefined){
        const [host]=draft.design.consentHosts;
        if(!host||scope.independentEvidence.readCurrentForwardScopeGeneration?.(host)!==candidate.forwardScopeGenerationDigest){
          throw new Error('machine_source_review_scope_no_longer_current');
        }
      }
      if(superseded!==undefined){
        if(queued.status!=='pending')throw new Error('machine_source_replacement_not_pending');
        const retired=db.prepare(`
          UPDATE approvals SET status='cancelled',decided_at=?,decision_note=?
          WHERE approval_id=? AND artifact_id=? AND status='pending' AND decided_by IS NULL AND decided_at IS NULL
            AND NOT EXISTS(SELECT 1 FROM activations v WHERE v.artifact_id=approvals.artifact_id)
        `).run(now,SOURCE_RULE_FORWARD_REPLACED_NOTE,superseded.approvalId,superseded.artifactId);
        if(retired.changes!==1)throw new Error('machine_source_prior_review_changed');
      }
      return { status:queued.status === 'pending' ? 'pending_owner' : 'already_submitted',approvalId:queued.approvalId };
    }) ?? waiting;
  } catch { return waiting; }
}

type DurableReviewReceipt = {
  scribe_task_id:string; candidate_id:string; source_fact_digest:string; formal_artifact_digest:string;
  private_artifact_digest:string; independent_evidence_digest:string; consent_epoch:string; source_hosts_json:string;
  case_refs_json:string; generation_sessions_json:string;
};
function isDurableReviewReceipt(value: unknown): value is DurableReviewReceipt {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = [
    'scribe_task_id', 'candidate_id', 'source_fact_digest', 'formal_artifact_digest', 'private_artifact_digest',
    'consent_epoch', 'source_hosts_json', 'case_refs_json', 'generation_sessions_json',
  ] as const satisfies readonly (keyof DurableReviewReceipt)[];
  return typeof Reflect.get(value,'independent_evidence_digest')==='string' && keys.every(key => {
    const field: unknown = Reflect.get(value, key);
    return Object.hasOwn(value, key) && typeof field === 'string' && field.length > 0;
  });
}

type SourceGovernancePorts = Omit<PrivateRuleGovernance,'scribeTaskId'|'candidateId'>;

function readStringList(text:string): readonly string[] | null {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every(item=>typeof item==='string' && item.length>0) ? value : null;
  } catch { return null; }
}

function isHost(value:string): value is SourceMaterialHostKind {
  return value==='openclaw'||value==='codex'||value==='workbuddy';
}

/** Remove a definitively withdrawn pending decision, without acting as an Owner. */
function withdrawPendingSourceRule(connection:SourceGovernancePorts['connection'],artifact:PIArtifactSnapshot):void {
  connection.getDb().prepare(`
    UPDATE approvals SET status='cancelled',decided_at=?,decision_note='Source evidence was withdrawn or changed. The system can check a new verified source.'
    WHERE artifact_id=? AND channel='code_tool_hook' AND status='pending'
  `).run(new Date().toISOString(),artifact.artifactId);
}

/** No dependency on the private body or its lifetime; exact still-authorized proof only. */
function withCurrentFormalRuleReview<T>(input:SourceGovernancePorts & { resumeInitial?: ShadowOwnerDecisionInput['resumeInitialMachineShadow'] }, artifact:PIArtifactSnapshot, use:(receipt:CandidateIdentityReceipt)=>T):T|null {
  const db=input.connection.getDb();
  const validated=validateRulePolicyArtifactContent(JSON.parse(artifact.contentJson));
  if(!validated.ok) return null;
  const claimed = validated.content.identityResolution;
  if (claimed?.basis!=='source_declared_relation') return null;
  const receipt: unknown = db.prepare('SELECT * FROM source_rule_review_receipts WHERE artifact_id=?').get(artifact.artifactId);
  if (!isDurableReviewReceipt(receipt) || receipt.candidate_id!==claimed.candidateId || receipt.scribe_task_id!==artifact.sourceTaskId
    || receipt.formal_artifact_digest!==computeArtifactDigest(artifact)) return null;
  const hosts=readStringList(receipt.source_hosts_json);
  const caseIds=readStringList(receipt.case_refs_json);
  const generation=readStringList(receipt.generation_sessions_json);
  if (!hosts || !hosts.every(isHost) || !caseIds || !generation) return null;
  const contract=validated.content.inputContract;
  const qualityMarker:unknown=contract&&typeof contract==='object'?Reflect.get(contract,'sourceRuleQuality'):undefined;
  const standardDigest:unknown=contract&&typeof contract==='object'?Reflect.get(contract,'standardSourceDigest'):undefined;
  const standard=qualityMarker==='standard_replay';
  if(standard){
    if(validated.content.generationReport.final.replay.sourceCaseMissingFactIds.length!==0||receipt.independent_evidence_digest!==''||caseIds.length!==0||hosts.length!==1||typeof standardDigest!=='string'
      ||!/^[a-f0-9]{64}$/.test(standardDigest)||(contract!==null&&typeof contract==='object'&&Object.hasOwn(contract,'forwardScopeGenerationDigest')))return null;
  }else if(qualityMarker!==undefined||standardDigest!==undefined||!receipt.independent_evidence_digest||caseIds.length<3)return null;
  if (input.resumeInitial !== undefined) {
    const [approvedHost] = hosts;
    // The continuation scope comes from the durable evidence, not the request.
    // A co-installed host is not interchangeable with the reviewed source.
    if (hosts.length !== 1 || approvedHost === undefined || !input.resumeInitial.declaredWorkspaceHosts.includes(approvedHost)
      || (input.resumeInitial.assertedHost !== undefined && input.resumeInitial.assertedHost !== approvedHost)) return null;
  }
  const withdrawn=hosts.some(host=>{
    const current=input.sourceMaterialAuthorization.isHostSourceMaterialAuthorized(host);
    return !current.authorized && (current.reason==='consent_revoked'||current.reason==='consent_not_granted');
  });
  if(withdrawn) { withdrawPendingSourceRule(input.connection,artifact);return null; }
  const assess = (epoch:string):T|null => {
    if(epoch!==receipt.consent_epoch) {withdrawPendingSourceRule(input.connection,artifact);return null;}
    return withRecordedSourceRuleAssociation({connection:input.connection,candidateId:claimed.candidateId,
      sourceMaterialAuthorization:input.sourceMaterialAuthorization},source=>{
      if(source.status!=='already_recorded') {
        if(source.status==='waiting'&&['source_fact_no_longer_matches','source_principle_revision_unproved','existing_owner_binding_history'].includes(source.reason)) {
          withdrawPendingSourceRule(input.connection,artifact);
        }
        return null;
      }
      const {fact}=source;
      if(computeRuleCandidateReviewDigest(fact)!==receipt.source_fact_digest) {withdrawPendingSourceRule(input.connection,artifact);return null;}
      const persisted:unknown=db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id=?').get(artifact.artifactId);
      if(!isPiArtifactRow(persisted)||computeArtifactDigest(mapPiArtifactRow(persisted))!==receipt.formal_artifact_digest)return null;
      const {workspaceDir}=input.connection;
      const evidenceRefs:unknown=contract&&typeof contract==='object'?Reflect.get(contract,'sourceEvidenceRefs'):null;
      if(!Array.isArray(evidenceRefs)||!evidenceRefs.every(ref=>typeof ref==='string'))return null;
      if(standard){
        const sourceDigest=input.independentEvidence.readStandardSourceEvidence?.({workspaceDir,allowedHosts:hosts,
          sourceEvidenceRefs:evidenceRefs,policy:validated.content.rulePolicy});
        if(!sourceDigest||sourceDigest!==standardDigest)return null;
        return use(claimed);
      }
      const evidence=input.independentEvidence.read({workspaceDir,sourceDigest:fact.sourceDigest,principleId:fact.principleId,
        principleVersion:fact.principleVersion,principleDigest:fact.principleDigest,artifactDigest:receipt.private_artifact_digest,
        allowedHosts:hosts,sourceEvidenceRefs:evidenceRefs,generationSessionDigests:generation,caseOccurrenceIds:caseIds});
      if(!evidence) return null; // transient unavailable, not proof of withdrawal
      if(JSON.stringify(evidence.cases.map(sample=>sample.nativeOccurrenceId).sort())!==JSON.stringify(caseIds)) return null;
      const quality=gradePrivateSourcePolicy({workspaceDir,evidence,draft:{artifact:{...validated.content,
        inputContract:{generationSessionDigests:generation}},artifactDigest:receipt.private_artifact_digest,design:{fact,consentHosts:hosts}}});
      if(quality.status==='failed'||(quality.status==='passed'&&quality.independentEvidenceDigest!==receipt.independent_evidence_digest)) {
        withdrawPendingSourceRule(input.connection,artifact);return null;
      }
      return quality.status==='passed'?use(claimed):null;
    });
  };
  return hosts.length===0?assess('no_governed_source'):input.sourceMaterialAuthorization.withCurrentDraftConsent?.(hosts,assess)??null;
}

/** Same durable receipt for the existing actual Owner approval and completion. */
export function nativeSourceRuleIdentityReader(input:SourceGovernancePorts):
  NonNullable<LedgerIdentityLookupDeps['readVerifiedSourceRuleIdentity']> {
  return async (candidateId,artifact)=>{
    let receipt:CandidateIdentityReceipt|null=null;
    try {receipt=withCurrentFormalRuleReview(input,artifact,current=>current.candidateId===candidateId?current:null);}
    catch { /* Damaged or temporarily unavailable evidence never authorizes. */ }
    return receipt===null
      ? {status:'unresolved',reason:'source_relation_stale',nextAction:'wait_for_current_rule_evidence'}
      : {status:'resolved',checkedAt:new Date().toISOString(),...receipt};
  };
}

/** Keep the verified source epoch and the artifact snapshot until the Owner's commit settles. */
export function nativeMachineSourceRuleDecisionAuthority(input:SourceGovernancePorts):MachineSourceRuleDecisionAuthority {
  return {withVerifiedArtifact:(artifact,write,resumeInitial)=>withCurrentFormalRuleReview({ ...input, resumeInitial },artifact,write)};
}



/** All production caller surfaces share proof and transaction boundaries when an authoritative reader is available. */
export function nativeSourceRuleGovernanceComposition(input:Omit<SourceGovernancePorts,'connection'>):WorkspaceMachineSourceRuleComposition {
  return connection=>{
    const scope={...input,connection};
    return {
      readVerifiedSourceRuleIdentity:nativeSourceRuleIdentityReader(scope),
      machineSourceDecisionAuthority:nativeMachineSourceRuleDecisionAuthority(scope),
    };
  };
}
