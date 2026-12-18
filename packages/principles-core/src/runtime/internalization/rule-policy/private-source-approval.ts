import { createHash } from 'node:crypto';
import { getChannelRiskLevel, type PIArtifactSnapshot } from '../../activation/activation-types.js';
import { candidateIdFromDreamerSeed, type LedgerIdentityLookupDeps, type MachineSourceRuleDecisionAuthority, type WorkspaceMachineSourceRuleComposition } from '../../activation/ledger-identity.js';
import { computeArtifactDigest } from '../../activation/promotion-evidence-snapshot.js';
import { SqliteApprovalQueueStore } from '../../activation/sqlite-approval-store.js';
import { computeRuleCandidateReviewDigest } from '../../principle-tree/rule-candidate-binding.js';
import { isPiArtifactRow, mapPiArtifactRow, SqlitePIArtifactStore } from '../../store/artifact/sqlite-pi-artifact-store.js';
import { usingSourceRuleQualityDraft } from '../../store/candidate/sqlite-source-rule-private-draft.js';
import { withRecordedSourceRuleAssociation } from '../../store/candidate/sqlite-source-rule-association.js';
import type { SourceMaterialHostKind } from '../../source-material-authorization.js';
import type { CandidateIdentityReceipt } from '../../types/rule-candidate-binding.js';
import { gradePrivateSourcePolicy, type IndependentNativeRuleEvidence } from './private-source-quality.js';
import { validateRulePolicyArtifactContent } from './policy-artifact.js';

type PrivateApprovalScope = Parameters<typeof usingSourceRuleQualityDraft>[0];
type QualityDraft = Parameters<Parameters<typeof usingSourceRuleQualityDraft>[1]>[0];
export interface IndependentNativeRuleEvidenceReader {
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
  readonly summary:string;
} | null {
  const { fact } = draft.design;
  const { workspaceDir } = scope.connection;
  const exposure: unknown = draft.artifact.inputContract && typeof draft.artifact.inputContract === 'object'
    ? Reflect.get(draft.artifact.inputContract,'generationSessionDigests') : null;
  if (!Array.isArray(exposure) || !exposure.every(value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value))) return null;
  const evidence = scope.independentEvidence.read({ workspaceDir, sourceDigest: fact.sourceDigest,
    principleId: fact.principleId, principleVersion: fact.principleVersion,
    principleDigest: fact.principleDigest, artifactDigest: draft.artifactDigest,allowedHosts:draft.design.consentHosts,
    sourceEvidenceRefs:draft.design.evidenceRefs,generationSessionDigests:exposure });
  if (evidence === null) return null;
  const quality = gradePrivateSourcePolicy({ workspaceDir,draft,evidence });
  if (quality.status !== 'passed') return null;
  const dreamerId = draft.design.dreamerArtifactId;
  if (!dreamerId) return null;
  const dreamer = scope.connection.getDb().prepare(`
    SELECT t.diagnostic_json FROM pi_artifacts p JOIN tasks t ON t.task_id=p.source_task_id
    WHERE p.artifact_id=? AND t.task_kind='dreamer' AND t.status='succeeded'
  `).get(dreamerId) as { diagnostic_json:string | null } | undefined;
  if (candidateIdFromDreamerSeed(dreamer?.diagnostic_json) !== fact.candidateId) return null;
  const association = createHash('sha256').update(computeRuleCandidateReviewDigest([
    fact,draft.artifactDigest,quality.independentEvidenceDigest,dreamerId,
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
      obligation:{...draft.artifact.rulePolicy.obligation,label:evidence.referencePolicy.obligation.label},
      messages:evidence.referencePolicy.messages,
      suggestedEnforcement:{start:'observe',escalateAfterReminders:null,waiverQuota:0}},
    identityResolution:receipt,sourceTrace:{dreamerArtifactId:dreamerId},
    // The evidence pack and private draft stay out of the Owner's artifact.
    inputContract: { sourceEvidenceRefs: draft.design.evidenceRefs },
  });
  return envelope.ok ? { receipt,artifactId,ruleId,dreamerId,contentJson:JSON.stringify(envelope.content),
    caseIds:evidence.cases.map(sample=>sample.nativeOccurrenceId).sort(),
    independentDigest:quality.independentEvidenceDigest,generationDigests:exposure,summary:envelope.content.rulePolicy.messages.why,
  } : null;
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
      if (isPiArtifactRow(prior)) {
        artifact = mapPiArtifactRow(prior);
        if (artifact.contentJson !== candidate.contentJson || artifact.sourceTaskId !== scope.scribeTaskId) return waiting;
      } else {
        // Deliberately first-rule only: never overwrite a prior version or an Owner's work.
        if (db.prepare("SELECT 1 FROM pi_artifacts WHERE artifact_kind='rule' AND (source_task_id=? OR source_principle_id=?)")
          .get(scope.scribeTaskId,candidate.receipt.principleId)) return waiting;
        store.upsertArtifactSync({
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
        effectDescription:'A rule draft is ready for your review. It cannot change live behavior without your approval and a separate enable decision.',
      },now);
      return { status:queued.status === 'pending' ? 'pending_owner' : 'already_submitted',approvalId:queued.approvalId };
    }) ?? waiting;
  } catch { return waiting; }
}

type DurableReviewReceipt = {
  scribe_task_id:string; candidate_id:string; source_fact_digest:string; formal_artifact_digest:string;
  private_artifact_digest:string; independent_evidence_digest:string; consent_epoch:string; source_hosts_json:string;
  case_refs_json:string; generation_sessions_json:string;
};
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
function withCurrentFormalRuleReview<T>(input:SourceGovernancePorts, artifact:PIArtifactSnapshot, use:(receipt:CandidateIdentityReceipt)=>T):T|null {
  const db=input.connection.getDb();
  const validated=validateRulePolicyArtifactContent(JSON.parse(artifact.contentJson));
  if(!validated.ok) return null;
  const claimed = validated.content.identityResolution;
  if (claimed?.basis!=='source_declared_relation') return null;
  const receipt=db.prepare('SELECT * FROM source_rule_review_receipts WHERE artifact_id=?').get(artifact.artifactId) as DurableReviewReceipt|undefined;
  if (!receipt || receipt.candidate_id!==claimed.candidateId || receipt.scribe_task_id!==artifact.sourceTaskId
    || receipt.formal_artifact_digest!==computeArtifactDigest(artifact)) return null;
  const hosts=readStringList(receipt.source_hosts_json);
  const caseIds=readStringList(receipt.case_refs_json);
  const generation=readStringList(receipt.generation_sessions_json);
  if (!hosts || !hosts.every(isHost) || !caseIds || !generation) return null;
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
      const contract=validated.content.inputContract;
      const evidenceRefs:unknown=contract&&typeof contract==='object'?Reflect.get(contract,'sourceEvidenceRefs'):null;
      if(!Array.isArray(evidenceRefs)||!evidenceRefs.every(ref=>typeof ref==='string'))return null;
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
  return {withVerifiedArtifact:(artifact,write)=>withCurrentFormalRuleReview(input,artifact,write)};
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
