/** The private Scribe result is never a PIArtifact, an approval, or a runnable rule. */
import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { ScribeOutputV1Schema, type ScribeOutputV1 } from '../../internalization/scribe-output.js';
import { DiagnosticianRecommendationV2Schema } from '../../diagnostician-output.js';
import { readRouterContextReceipt } from '../../internalization/router-context-evidence.js';
import { hostKindFromGovernanceSourceRef, isGovernanceSourceRef, type SourceMaterialAuthorizationPort, type SourceMaterialHostKind } from '../../source-material-authorization.js';
import { assertLeaseFenceInTransaction, type LeaseFence } from '../lifecycle/lease-fence.js';
import { SqliteFencedTaskLifecycle } from '../lifecycle/fenced-task-writer.js';
import { withCurrentSourceRuleAssociation, withRecordedSourceRuleAssociation, type SourceRuleAssociationFact } from './sqlite-source-rule-association.js';
import type { SqliteConnection } from '../sqlite-connection.js';
import { validateRulePolicyArtifactContent, type RulePolicyArtifactContent } from '../../internalization/rule-policy/policy-artifact.js';
import { readOwnerReviewedRuleBoundary, sourceRuleBehaviorBoundaryDigest } from '../../internalization/rule-policy/owner-reviewed-rule-boundary.js';
import { runPolicyTests } from '../../internalization/rule-policy/policy-testing.js';
import type { ReplayReport } from '../../internalization/rule-policy/policy-replay.js';
import { FACT_CATALOG_VERSION } from '../../internalization/rule-policy/fact-catalog.js';
import { COGNITIVE_ACT_REGISTRY_VERSION } from '../../internalization/rule-policy/cognitive-acts.js';

const DDL = `
CREATE TABLE IF NOT EXISTS source_rule_private_drafts (
  task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  fact_digest TEXT NOT NULL,
  consent_generation TEXT NOT NULL,
  source_hosts TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  content_json TEXT,
  phase TEXT NOT NULL CHECK (phase IN ('dispatch_started','awaiting_quality','expired_or_withdrawn'))
);
CREATE TABLE IF NOT EXISTS source_rule_private_policies (
  task_id TEXT PRIMARY KEY REFERENCES source_rule_private_drafts(task_id) ON DELETE CASCADE,
  design_digest TEXT NOT NULL,
  content_json TEXT
);
CREATE TABLE IF NOT EXISTS source_rule_review_receipts (
  artifact_id TEXT PRIMARY KEY REFERENCES pi_artifacts(artifact_id) ON DELETE CASCADE,
  scribe_task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL,
  source_fact_digest TEXT NOT NULL,
  formal_artifact_digest TEXT NOT NULL,
  private_artifact_digest TEXT NOT NULL,
  independent_evidence_digest TEXT NOT NULL,
  consent_epoch TEXT NOT NULL,
  source_hosts_json TEXT NOT NULL,
  case_refs_json TEXT NOT NULL,
  generation_sessions_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS source_rule_quality_resume (
  task_id TEXT PRIMARY KEY REFERENCES source_rule_private_drafts(task_id) ON DELETE CASCADE,
  source_digest TEXT NOT NULL, consent_epoch TEXT NOT NULL, exact_boundary_digest TEXT NOT NULL,
  provider_result_digest TEXT NOT NULL, dreamer_artifact_id TEXT NOT NULL,
  generation_sessions_json TEXT NOT NULL, verified_totals_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS source_rule_worker_cursor (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), after_id TEXT NOT NULL, turn INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS source_rule_private_policy_on_source_clear
AFTER UPDATE OF content_json ON source_rule_private_drafts
WHEN NEW.content_json IS NULL
BEGIN
  UPDATE source_rule_private_policies SET content_json=NULL WHERE task_id=NEW.task_id;
END;
`;
/** Its no-replay receipt must survive normal preserve-data rebuilds. */
export function ensureSourceRulePrivateDraftSchema(connection: SqliteConnection): void {
  connection.getDb().exec(DDL);
}

/** Consent, lineage and lease; no caller-provided approval or expected test result. */
export type SourceRuleDraftQuality = 'independent' | 'standard_replay';

type DraftContext = {
  readonly qualityKind?: SourceRuleDraftQuality;
  readonly connection: SqliteConnection;
  readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
  readonly fact: SourceRuleAssociationFact;
  readonly evidenceSourceRefs: readonly string[];
  readonly fence: LeaseFence;
  readonly runId: string;
};
type DraftState = 'started' | 'awaiting_quality' | 'not_started' | 'already_dispatched';
const PRIVATE_DRAFT_LIFETIME_MS = 24 * 60 * 60 * 1000;

function sha(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function hostsForRefs(refs: readonly string[]): readonly SourceMaterialHostKind[] | null {
  const hosts = new Set<SourceMaterialHostKind>();
  for (const ref of refs) {
    if (!isGovernanceSourceRef(ref)) continue;
    const host = hostKindFromGovernanceSourceRef(ref);
    if (host === null) return null;
    hosts.add(host);
  }
  return [...hosts].sort();
}

export function sourceRulePrivateDraftAlreadyDispatched(connection: SqliteConnection, taskId: string): boolean {
  const db = connection.getDb();
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_rule_private_drafts'").get() !== undefined
    && db.prepare('SELECT 1 FROM source_rule_private_drafts WHERE task_id=?').get(taskId) !== undefined;
}

function usingDraftAuthority<T>(input: DraftContext, use: (generation: string, hosts: readonly SourceMaterialHostKind[]) => T): T | null {
  const hosts = hostsForRefs(input.evidenceSourceRefs);
  if (hosts === null) return null;
  const underConsent = (generation: string): T | null => withCurrentSourceRuleAssociation({
    connection: input.connection, candidateId: input.fact.candidateId, sourceMaterialAuthorization: input.sourceMaterialAuthorization,
  }, result => {
    if (result.status === 'waiting' || sha(result.fact) !== sha(input.fact)) return null;
    assertLeaseFenceInTransaction(input.connection.getDb(), input.fence, new Date().toISOString());
    return use(generation, hosts);
  });
  if (hosts.length === 0) return underConsent('no_governed_source');
  return input.sourceMaterialAuthorization.withCurrentDraftConsent?.(hosts, underConsent) ?? null;
}

/** Exactly one uncertain/started dispatch can ever exist for the Scribe task. */
export function startSourceRulePrivateDraft(input: DraftContext): DraftState {
  return usingDraftAuthority(input, (generation, hosts) => {
    const db = input.connection.getDb();
    ensureSourceRulePrivateDraftSchema(input.connection);
    const insert = db.prepare(`
      INSERT INTO source_rule_private_drafts (task_id,run_id,fact_digest,consent_generation,source_hosts,expires_at,phase)
      VALUES (?,?,?,?,?,?,'dispatch_started') ON CONFLICT(task_id) DO NOTHING
    `).run(input.fence.taskId,input.runId,sha(input.fact),generation,JSON.stringify(hosts),new Date(Date.now()+PRIVATE_DRAFT_LIFETIME_MS).toISOString());
    return insert.changes === 1 ? 'started' : 'already_dispatched';
  }) ?? 'not_started';
}

/** Save the real Scribe draft + terminal wait, but never expose ordinary output/artifact refs. */
export function finishSourceRulePrivateDraft(input: DraftContext, contentJson: string): DraftState {
  return usingDraftAuthority(input, (generation) => {
    const db = input.connection.getDb();
    const row = db.prepare('SELECT diagnostic_json FROM tasks WHERE task_id=?').get(input.fence.taskId) as { diagnostic_json: string | null };
    const metadata: unknown = JSON.parse(row.diagnostic_json ?? '{}');
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return 'not_started';
    const updated = db.prepare(`
      UPDATE source_rule_private_drafts SET phase='awaiting_quality', content_json=?
      WHERE task_id=? AND run_id=? AND fact_digest=? AND consent_generation=?
      AND phase='dispatch_started' AND expires_at>=?
    `).run(contentJson,input.fence.taskId,input.runId,sha(input.fact),generation,new Date().toISOString());
    if (updated.changes !== 1) return 'not_started';
    new SqliteFencedTaskLifecycle(input.connection).markNeedsHumanReviewSync({
      fence: input.fence, runId: input.runId, errorCategory: null, failureReason: 'source_rule_awaiting_independent_quality',
      diagnosticJson: JSON.stringify({ ...metadata, identityPreflight: {
        reason: 'source_rule_awaiting_independent_quality', detail: 'verified_source_private_draft',
        ...(input.qualityKind === undefined ? {} : { qualityKind: input.qualityKind }),
        generated: true, modelRequests: 1, stage: 'awaiting_independent_quality', candidateId:input.fact.candidateId,
      } }),
    });
    return 'awaiting_quality';
  }) ?? 'not_started';
}

/** Purge expired/withdrawn bodies, keeping only the no-replay receipt. No body is read. */
export function clearSourceRulePrivateDraftBodies(input: {
  readonly connection: SqliteConnection;
  readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
  /** Revocation-triggered cleanup narrows to the affected host. */
  readonly sourceHost?: SourceMaterialHostKind;
}): number {
  const db = input.connection.getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_rule_private_drafts'").get()) return 0;
  const now = new Date().toISOString();
  const rows = db.prepare(`
    SELECT task_id,consent_generation,source_hosts,expires_at FROM source_rule_private_drafts
    WHERE phase='awaiting_quality' AND content_json IS NOT NULL
    AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(source_hosts) WHERE value = ?))
    ORDER BY expires_at LIMIT 32
  `).all(input.sourceHost ?? null,input.sourceHost ?? null) as {
    task_id: string; consent_generation: string; source_hosts: string; expires_at: string;
  }[];
  let purged = 0;
  for (const row of rows) {
    let ids: unknown;
    try { ids = JSON.parse(row.source_hosts); } catch { ids = null; }
    if (!Array.isArray(ids) || !ids.every(id => id === 'codex' || id === 'openclaw' || id === 'workbuddy')) {
      // Unknown attribution cannot permit retention past the authorized lifetime.
      if (row.expires_at < now) purged += db.prepare(`
        UPDATE source_rule_private_drafts SET content_json=NULL,phase='expired_or_withdrawn'
        WHERE task_id=? AND phase='awaiting_quality' AND content_json IS NOT NULL
      `).run(row.task_id).changes;
      continue;
    }
    const knownWithdrawal = ids.some(id => {
      const current = input.sourceMaterialAuthorization.isHostSourceMaterialAuthorized(id);
      return !current.authorized && (current.reason === 'consent_revoked' || current.reason === 'consent_not_granted');
    });
    const generation = ids.length === 0 ? 'no_governed_source'
      : input.sourceMaterialAuthorization.withCurrentDraftConsent?.(ids, current => current) ?? null;
    // A busy/unreadable consent lock is not proof of a revocation. Deny access,
    // but don't destroy a valid draft during a transient loss of authority.
    if (row.expires_at >= now && !knownWithdrawal && (generation === null || generation === row.consent_generation)) continue;
    // A new content generation cannot be removed by an old cleanup run.
    purged += db.prepare(`
      UPDATE source_rule_private_drafts SET content_json=NULL,phase='expired_or_withdrawn'
      WHERE task_id=? AND consent_generation=? AND phase='awaiting_quality' AND content_json IS NOT NULL
    `).run(row.task_id,row.consent_generation).changes;
  }
  return purged;
}

/** Verified input to a later private Artificer; never exposed to Console or an approval browser. */
export interface SourcePrivateScribeDesign {
  readonly scribeTaskId: string;
  readonly scribeRunId: string;
  readonly qualityKind: SourceRuleDraftQuality;
  readonly fact: SourceRuleAssociationFact;
  readonly designDigest: string;
  readonly consentGeneration: string;
  readonly consentHosts: readonly SourceMaterialHostKind[];
  readonly output: ScribeOutputV1;
  readonly evidenceRefs: readonly string[];
}

type PrivateScribeScope = {
  readonly connection: SqliteConnection;
  readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
  readonly scribeTaskId: string;
  readonly candidateId: string;
};

function verifiedEvidenceRefs(connection:SqliteConnection,fact:SourceRuleAssociationFact):readonly string[]|null{
  const db=connection.getDb();
  const artifact=db.prepare('SELECT content_json FROM artifacts WHERE artifact_id=? AND task_id=? AND run_id=?')
    .get(fact.artifactId,fact.taskId,fact.runId) as {content_json:string}|undefined;
  const persisted=db.prepare('SELECT source_recommendation_json FROM principle_candidates WHERE candidate_id=?')
    .get(fact.candidateId) as {source_recommendation_json:string}|undefined;
  if(!artifact||!persisted)return null;
  try{
    const receipt=readRouterContextReceipt(JSON.parse(artifact.content_json),fact);
    const recommendation:unknown=JSON.parse(persisted.source_recommendation_json);
    return receipt.status==='available'&&Value.Check(DiagnosticianRecommendationV2Schema,recommendation)
      &&recommendation.kind==='rule'&&recommendation.principleAssociation.status==='linked'
      &&recommendation.principleAssociation.evidenceRefs.every(ref=>receipt.receipt.evidenceRefs.includes(ref))
      ?recommendation.principleAssociation.evidenceRefs:null;
  }catch{return null;}
}

export type SourceRuleNativeToolScopeInspection =
  | { readonly ok: true; readonly host: SourceMaterialHostKind; readonly toolCallId: number }
  | { readonly ok: false; readonly reason: 'native_scope_missing' | 'native_host_ambiguous' | 'native_tool_call_not_unique' };

/** Structured inspection splitting missing evidence, host ambiguity, and non-unique tool call refs. */
export function inspectSourceRuleNativeToolScope(
  connection: SqliteConnection,
  fact: SourceRuleAssociationFact,
): SourceRuleNativeToolScopeInspection {
  const refs = verifiedEvidenceRefs(connection, fact);
  if (!refs || refs.length === 0) return { ok: false, reason: 'native_scope_missing' };
  const hosts = hostsForRefs(refs);
  if (hosts === null || hosts.length > 1) return { ok: false, reason: 'native_host_ambiguous' };
  if (hosts.length === 0) return { ok: false, reason: 'native_scope_missing' };
  const [host] = hosts;
  const matches = refs.filter(ref => /^tool_call:[1-9]\d*$/.test(ref));
  if (!host || matches.length !== 1) return { ok: false, reason: 'native_tool_call_not_unique' };
  const [tool] = matches;
  if (!tool) return { ok: false, reason: 'native_tool_call_not_unique' };
  const toolCallId = Number(tool.slice('tool_call:'.length));
  return Number.isSafeInteger(toolCallId)
    ? { ok: true, host, toolCallId }
    : { ok: false, reason: 'native_tool_call_not_unique' };
}

/** Metadata only: the native scope of the already verified source declaration. */
export function readSourceRuleNativeToolScope(connection:SqliteConnection,fact:SourceRuleAssociationFact):
  {host:SourceMaterialHostKind;toolCallId:number}|null{
  const result = inspectSourceRuleNativeToolScope(connection, fact);
  return result.ok ? { host: result.host, toolCallId: result.toolCallId } : null;
}

function usingPrivateScribeDesign<T>(input: PrivateScribeScope, use: (design: SourcePrivateScribeDesign) => T): T | null {
  const db = input.connection.getDb();
  if (!sourceRulePrivateDraftAlreadyDispatched(input.connection, input.scribeTaskId)) return null;
  const metadata = db.prepare(`
    SELECT source_hosts FROM source_rule_private_drafts WHERE task_id=? AND phase='awaiting_quality'
  `).get(input.scribeTaskId) as { source_hosts: string } | undefined;
  if (!metadata) return null;
  let hosts: unknown;
  try { hosts = JSON.parse(metadata.source_hosts); } catch { return null; }
  if (!Array.isArray(hosts) || !hosts.every(host => host === 'codex' || host === 'openclaw' || host === 'workbuddy')) return null;
  const underConsent = (generation: string): T | null => withRecordedSourceRuleAssociation({
    connection: input.connection, candidateId: input.candidateId, sourceMaterialAuthorization: input.sourceMaterialAuthorization,
  }, source => {
    if (source.status !== 'already_recorded') return null;
    // Query the body ONLY after the current source/fact and scope were established.
    const row = db.prepare(`
      SELECT d.content_json, d.run_id, json_extract(t.diagnostic_json, '$.identityPreflight.qualityKind') AS quality_kind FROM source_rule_private_drafts d
      JOIN tasks t ON t.task_id=d.task_id JOIN runs r ON r.run_id=d.run_id AND r.task_id=t.task_id
      WHERE d.task_id=? AND d.fact_digest=? AND d.consent_generation=? AND d.source_hosts=?
      AND d.phase='awaiting_quality' AND d.expires_at>=? AND t.status='needs_human_review'
      AND CASE WHEN json_valid(t.diagnostic_json) THEN
        json_extract(t.diagnostic_json, '$.identityPreflight.reason')='source_rule_awaiting_independent_quality' ELSE 0 END
    `).get(input.scribeTaskId,sha(source.fact),generation,metadata.source_hosts,new Date().toISOString()) as {
      content_json: string | null; run_id: string; quality_kind: unknown;
    } | undefined;
    if (!row?.content_json || (row.quality_kind !== null && row.quality_kind !== 'independent' && row.quality_kind !== 'standard_replay')) return null;
    let output: unknown;
    try { output=JSON.parse(row.content_json); } catch { return null; }
    if (!Value.Check(ScribeOutputV1Schema, output) || output.taskId !== input.scribeTaskId) return null;
    const evidenceRefs=verifiedEvidenceRefs(input.connection,source.fact);
    if(!evidenceRefs)return null;
    return use({
      scribeTaskId: input.scribeTaskId, scribeRunId: row.run_id, qualityKind: row.quality_kind === 'standard_replay' ? 'standard_replay' : 'independent', fact: source.fact, designDigest: sha(output), output,
      consentGeneration:generation, consentHosts:hosts,
      evidenceRefs,
    });
  });
  if (hosts.length === 0) return underConsent('no_governed_source');
  return input.sourceMaterialAuthorization.withCurrentDraftConsent?.(hosts, underConsent) ?? null;
}


export function readVerifiedSourcePrivateScribeDesign(input: PrivateScribeScope): SourcePrivateScribeDesign | null {
  return usingPrivateScribeDesign(input, design => design);
}

const hexDigest=/^[a-f0-9]{64}$/;
const replayNumberFields=[
  'sessionsWithApplicableActions','sessionsFirstTriggered','triggerShare','judgementTriggerShare',
  'judgementTriggerApplicableJudgements','judgementTriggerTriggeredJudgements','judgementTriggerExcludedSessions',
  'judgementTriggerBudgetShare','judgementTriggerBudgetApplicableJudgements','judgementTriggerBudgetTriggeredJudgements',
  'unknownShare','targetUnprovenShare','applicableJudgements','unknownJudgements','targetUnprovenJudgements',
] as const;

/** Only known completed validated results can leave a body-free continuation receipt. */
function saveQualityResume(connection:SqliteConnection,design:SourcePrivateScribeDesign,result:{
  readonly artifact:RulePolicyArtifactContent;readonly body:string;
}):void{
  const {artifact,body}=result;
  if (design.qualityKind !== 'independent') return;
  const reference=readOwnerReviewedRuleBoundary(connection,design.fact);
  const dreamerId=design.output.sourceTrace.dreamerArtifactId;
  const contract=artifact.inputContract;
  const exposure:unknown=contract&&typeof contract==='object'?Reflect.get(contract,'generationSessionDigests'):null;
  if(!reference||!dreamerId||!Array.isArray(exposure)||exposure.length===0||exposure.length>1024
    ||!exposure.every(hash=>typeof hash==='string'&&hexDigest.test(hash)))return;
  const boundary=sourceRuleBehaviorBoundaryDigest(reference);
  if(boundary!==sourceRuleBehaviorBoundaryDigest(artifact.rulePolicy))return;
  const report=artifact.generationReport;
  const {replay}=report.final;
  if(!replay.sourceCaseTriggered||replay.sourceCaseMissingFactIds.length!==0)return;
  const totals={rounds:report.rounds,strictness:report.strictness,triggerBudget:report.triggerBudget,
    replay:Object.fromEntries(replayNumberFields.flatMap(key=>typeof replay[key]==='number'?[[key,replay[key]]]:[])),
    judgementTriggerBasis:replay.judgementTriggerBasis,
    simulatedEnforcement:{start:replay.simulatedEnforcement.start,escalateAfterReminders:replay.simulatedEnforcement.escalateAfterReminders,
      waiverQuota:replay.simulatedEnforcement.waiverQuota},
    simulatedEnforcementSource:replay.simulatedEnforcementSource,
  };
  connection.getDb().prepare(`
    INSERT INTO source_rule_quality_resume(task_id,source_digest,consent_epoch,exact_boundary_digest,
      provider_result_digest,dreamer_artifact_id,generation_sessions_json,verified_totals_json)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(task_id) DO NOTHING
  `).run(design.scribeTaskId,sha(design.fact),design.consentGeneration,boundary,
    createHash('sha256').update(body).digest('hex'),dreamerId,JSON.stringify(exposure),JSON.stringify(totals));
}

type PrivatePolicyAttempt = PrivateScribeScope & { readonly designDigest: string };

/** A crashed/unknown provider attempt never becomes a second dispatch on restart. */
export function claimPrivateSourcePolicyDraft(input: PrivatePolicyAttempt): boolean {
  return usingPrivateScribeDesign(input, design => {
    if (input.designDigest !== design.designDigest) return false;
    return input.connection.getDb().prepare(`
      INSERT INTO source_rule_private_policies(task_id,design_digest) VALUES(?,?)
      ON CONFLICT(task_id) DO NOTHING
    `).run(input.scribeTaskId,input.designDigest).changes === 1;
  }) ?? false;
}

/** Save only a validated non-executable payload, subject to the same current authority. */
export function finishPrivateSourcePolicyDraft(input: PrivatePolicyAttempt, artifact: RulePolicyArtifactContent): boolean {
  const validated = validateRulePolicyArtifactContent(artifact);
  if (!validated.ok || validated.content.identityResolution || validated.content.sourceTrace) return false;
  return usingPrivateScribeDesign(input, design => {
    if (design.designDigest !== input.designDigest || validated.content.rulePolicy.principleId !== design.fact.principleId) return false;
    const content=JSON.stringify(validated.content);
    const stored=input.connection.getDb().prepare(`
      UPDATE source_rule_private_policies SET content_json=?
      WHERE task_id=? AND design_digest=? AND content_json IS NULL
    `).run(content,input.scribeTaskId,input.designDigest).changes===1;
    if(stored)saveQualityResume(input.connection,design,{artifact:validated.content,body:content});
    return stored;
  }) ?? false;
}

/** Exact still-authorized private bytes, not a PIArtifact and never usable by RuleHost. */
export interface PrivateSourcePolicyDraft {
  readonly artifact: RulePolicyArtifactContent;
  readonly artifactDigest: string;
  readonly design: SourcePrivateScribeDesign;
}
/** Compose a bounded read or enqueue with the exact same consent/source snapshot. */
export function usingPrivateSourcePolicyDraft<T>(input: PrivateScribeScope, use: (draft: PrivateSourcePolicyDraft) => T): T | null {
  return usingPrivateScribeDesign(input, design => {
    const row = input.connection.getDb().prepare(`
      SELECT content_json FROM source_rule_private_policies WHERE task_id=? AND design_digest=?
    `).get(input.scribeTaskId,design.designDigest) as { content_json: string | null } | undefined;
    if (!row?.content_json) return null;
    let raw: unknown;
    try { raw = JSON.parse(row.content_json); } catch { return null; }
    const parsed = validateRulePolicyArtifactContent(raw);
    return parsed.ok && !parsed.content.identityResolution && !parsed.content.sourceTrace
      && parsed.content.rulePolicy.principleId === design.fact.principleId
      ? use({ design, artifact: parsed.content, artifactDigest: createHash('sha256').update(row.content_json).digest('hex') })
      : null;
  });
}


export function readPrivateSourcePolicyDraft(input: PrivateScribeScope): PrivateSourcePolicyDraft | null {
  return usingPrivateSourcePolicyDraft(input, draft => draft);
}

type CompactQualityDraft = Omit<PrivateSourcePolicyDraft,'design'>&{
  readonly design:Pick<SourcePrivateScribeDesign,'fact'|'consentGeneration'|'consentHosts'|'evidenceRefs'|'qualityKind'> & {readonly dreamerArtifactId:string|null};
};

/** Resume quality evaluation without recovering or resending any model payload. */
export function usingSourceRuleQualityDraft<T>(input:PrivateScribeScope,use:(draft:CompactQualityDraft)=>T):T|null{
  const live=usingPrivateSourcePolicyDraft(input,draft=>use({...draft,design:{...draft.design,
    dreamerArtifactId:draft.design.output.sourceTrace.dreamerArtifactId??null}}));
  if(live!==null)return live;
  const {connection}=input;
  const db=connection.getDb();
  const scope=db.prepare(`
    SELECT d.source_hosts FROM source_rule_private_drafts d JOIN source_rule_quality_resume c ON c.task_id=d.task_id
    WHERE d.task_id=? AND d.phase='expired_or_withdrawn' AND d.content_json IS NULL AND d.expires_at<?
  `).get(input.scribeTaskId,new Date().toISOString()) as {source_hosts:string}|undefined;
  if(!scope)return null;
  const hosts:unknown=JSON.parse(scope.source_hosts);
  if(!Array.isArray(hosts)||hosts.length!==1||!hosts.every(host=>host==='openclaw'||host==='codex'||host==='workbuddy'))return null;
  return input.sourceMaterialAuthorization.withCurrentDraftConsent?.(hosts,consentGeneration=>
    withRecordedSourceRuleAssociation(input,source=>{
      if(source.status!=='already_recorded')return null;
      const receipt=db.prepare(`
        SELECT c.exact_boundary_digest,c.provider_result_digest,c.dreamer_artifact_id,c.generation_sessions_json,c.verified_totals_json
        FROM source_rule_quality_resume c JOIN source_rule_private_drafts d ON d.task_id=c.task_id
        JOIN tasks t ON t.task_id=d.task_id JOIN source_rule_private_policies p ON p.task_id=d.task_id
        WHERE c.task_id=? AND c.source_digest=? AND c.consent_epoch=? AND d.consent_generation=c.consent_epoch
          AND d.source_hosts=? AND d.phase='expired_or_withdrawn' AND d.content_json IS NULL AND d.expires_at<?
          AND p.content_json IS NULL AND t.status='needs_human_review'
          AND CASE WHEN json_valid(t.diagnostic_json) THEN
            json_extract(t.diagnostic_json,'$.identityPreflight.candidateId')=?
            AND json_extract(t.diagnostic_json,'$.identityPreflight.reason')='source_rule_awaiting_independent_quality'
            AND COALESCE(json_extract(t.diagnostic_json,'$.identityPreflight.qualityKind'),'independent')='independent' ELSE 0 END
      `).get(input.scribeTaskId,sha(source.fact),consentGeneration,scope.source_hosts,new Date().toISOString(),input.candidateId) as {
        exact_boundary_digest:string;provider_result_digest:string;dreamer_artifact_id:string;generation_sessions_json:string;verified_totals_json:string;
      }|undefined;
      const reference=readOwnerReviewedRuleBoundary(connection,source.fact);
      const evidenceRefs=verifiedEvidenceRefs(connection,source.fact);
      if(!receipt||!reference||!evidenceRefs||sourceRuleBehaviorBoundaryDigest(reference)!==receipt.exact_boundary_digest
        ||!hexDigest.test(receipt.provider_result_digest))return null;
      const exposure:unknown=JSON.parse(receipt.generation_sessions_json);
      const totals:unknown=JSON.parse(receipt.verified_totals_json);
      if(!Array.isArray(exposure)||!exposure.length||exposure.length>1024||!exposure.every(id=>typeof id==='string'&&hexDigest.test(id))
        ||!totals||typeof totals!=='object')return null;
      const replay:unknown=Reflect.get(totals,'replay');
      if(!replay||typeof replay!=='object')return null;
      const metrics=Object.fromEntries(replayNumberFields.flatMap(key=>typeof Reflect.get(replay,key)==='number'?[[key,Reflect.get(replay,key)]]:[]));
      const ruleId=`policy_${createHash('sha256').update(source.fact.principleId+':1').digest('hex').slice(0,16)}`;
      const lineage=`private-resume-${receipt.provider_result_digest}`;
      const artifact=validateRulePolicyArtifactContent({
        ruleId,ruleLineageId:lineage,rulePolicy:reference,factCatalogVersion:FACT_CATALOG_VERSION,actRegistryVersion:COGNITIVE_ACT_REGISTRY_VERSION,
        meta:{ruleId,ruleLineageId:lineage,versionSequence:1},
        inputContract:{generationSessionDigests:exposure},
        generationReport:{rounds:Reflect.get(totals,'rounds'),strictness:Reflect.get(totals,'strictness'),
          triggerBudget:Reflect.get(totals,'triggerBudget'),attempts:[],final:{
            test:runPolicyTests(reference,[],{locale:'en',platform:process.platform,ruleId,effectiveExemptPrefixes:[]}),matrixFailures:[],
            replay:{...metrics,sourceCaseTriggered:true,sourceCaseMissingFactIds:[],
              judgementTriggerBasis:Reflect.get(totals,'judgementTriggerBasis'),
              simulatedEnforcement:Reflect.get(totals,'simulatedEnforcement'),
              simulatedEnforcementSource:Reflect.get(totals,'simulatedEnforcementSource'),
              firstTriggers:[],samples:[],
            } satisfies Partial<ReplayReport>,
          }},
      });
      if(!artifact.ok)return null;
      return use({artifact:artifact.content,artifactDigest:receipt.provider_result_digest,design:{
        fact:source.fact,qualityKind:'independent',consentGeneration,consentHosts:hosts,evidenceRefs,dreamerArtifactId:receipt.dreamer_artifact_id,
      }});
    }))??null;
}

/** Old cards remain audit records; only a system replacement uses this note. */
export const SOURCE_RULE_FORWARD_REPLACED_NOTE = 'Replaced with new independently verified evidence before any Owner decision.';

interface SourceRuleWorkerPosition {
  scribeTaskId:string; candidateId:string; readyAt:string; resumeOnly:number; previouslyReviewed:number;
}

/** Bounded restart-stable selection; no draft bodies or active task state read. */
export function sourceRuleWorkerWindow(connection:SqliteConnection,now:string,
  forward:{codex:string|null;workbuddy:string|null;openclaw:string|null}):readonly SourceRuleWorkerPosition[] {
  const db=connection.getDb();
  const row=db.prepare('SELECT after_id FROM source_rule_worker_cursor WHERE singleton=1').get() as {after_id:string}|undefined;
  return db.prepare(`
    SELECT d.task_id AS scribeTaskId,
      json_extract(t.diagnostic_json,'$.identityPreflight.candidateId') AS candidateId,t.updated_at AS readyAt,
      CASE WHEN d.phase='expired_or_withdrawn' THEN 1 ELSE 0 END AS resumeOnly,
      EXISTS(SELECT 1 FROM source_rule_review_receipts r WHERE r.scribe_task_id=d.task_id) AS previouslyReviewed
    FROM source_rule_private_drafts d JOIN tasks t ON t.task_id=d.task_id
    LEFT JOIN source_rule_private_policies p ON p.task_id=d.task_id
    LEFT JOIN source_rule_quality_resume q ON q.task_id=d.task_id
    WHERE ((d.phase='awaiting_quality' AND d.expires_at>=@now AND (p.task_id IS NULL OR p.content_json IS NOT NULL))
      OR(d.phase='expired_or_withdrawn' AND q.task_id IS NOT NULL AND p.content_json IS NULL)) AND t.status='needs_human_review'
    AND CASE WHEN json_valid(t.diagnostic_json) THEN
      json_extract(t.diagnostic_json,'$.identityPreflight.reason')='source_rule_awaiting_independent_quality'
      AND json_type(t.diagnostic_json,'$.identityPreflight.candidateId')='text'
    ELSE 0 END
    AND NOT EXISTS (
      SELECT 1 FROM source_rule_review_receipts r
      LEFT JOIN approvals a ON a.artifact_id=r.artifact_id AND a.channel='code_tool_hook'
      LEFT JOIN pi_artifacts ap ON ap.artifact_id=r.artifact_id
      WHERE r.scribe_task_id=d.task_id AND NOT COALESCE(CASE
        WHEN a.status='cancelled' AND a.decided_by IS NULL AND a.decision_note=@replaced
          AND NOT EXISTS(SELECT 1 FROM activations act WHERE act.artifact_id=r.artifact_id) THEN 1
        WHEN a.status='pending' AND a.decided_by IS NULL AND a.decided_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM activations act WHERE act.artifact_id=r.artifact_id)
          AND json_valid(ap.content_json) THEN
            json_type(ap.content_json,'$.inputContract.forwardScopeGenerationDigest')='text'
            AND length(json_extract(ap.content_json,'$.inputContract.forwardScopeGenerationDigest'))=64
            AND CASE r.source_hosts_json WHEN '["codex"]' THEN @codex WHEN '["workbuddy"]' THEN @workbuddy WHEN '["openclaw"]' THEN @openclaw ELSE NULL END
              <> json_extract(ap.content_json,'$.inputContract.forwardScopeGenerationDigest')
        ELSE 0 END,0)
    )
    ORDER BY (d.task_id<=@afterId),d.task_id LIMIT 8
  `).all({now,afterId:row?.after_id??'',...forward,replaced:SOURCE_RULE_FORWARD_REPLACED_NOTE}) as SourceRuleWorkerPosition[];
}

export function markSourceRuleWorkerExamined(connection:SqliteConnection,scribeTaskId:string):void {
  connection.getDb().prepare(`
    INSERT INTO source_rule_worker_cursor(singleton,after_id) VALUES(1,?)
    ON CONFLICT(singleton) DO UPDATE SET after_id=excluded.after_id
  `).run(scribeTaskId);
}


/** At most one of every three busy cycles is used by the private lane. */
export function takeSourceRuleWorkerSlot(connection:SqliteConnection,ordinaryReady:boolean):boolean {
  if(!ordinaryReady)return true;
  const turn=connection.getDb().prepare(`
    INSERT INTO source_rule_worker_cursor(singleton,after_id,turn) VALUES(1,'',1)
    ON CONFLICT(singleton) DO UPDATE SET turn=(turn+1)%3 RETURNING turn
  `).pluck().get();
  return turn===0;
}
