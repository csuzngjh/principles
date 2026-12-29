import { recordInitialPromptFailure, readInitialPromptReceipt, clearInitialPromptReceipt, promptRecoveryEligible, type InitialPromptReceipt } from './initial-prompt-recovery.js';
import { Value } from '@sinclair/typebox/value';
import { approvalReviewMaterial, type ApprovalReviewMaterial } from './approval-review-material.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  ApprovalListFilter,
  ApprovalListResult,
  ApprovalDecisionResult,
  ApprovalRecord,
  ApprovalStatus,
  ApprovalReviewGuard,
  LedgerIdentityLookupDeps,
} from '@principles/core/runtime';
import {
  SqliteConnection,
  SqliteApprovalQueueStore,
  SqliteActivationStateStore,
  SqlitePIArtifactStore,
  ActivationDispatcher,
  PromptWriter,
  DeferArchiveWriter,
  RuleHostWriter,
  ApprovalCompletionService,
  ApprovalQueue,
  mapConfidenceToLabel,
  isArtifactRevisionOf,
  detectPromptReplacementTarget,
  detectRuleReplacementTarget,
  buildOwnerRevisionArtifact,
  PrincipleTreeLedgerAdapter,
  MVP_CHANNELS,
  computeArtifactDigest,
  sourceRuleOwnerReview,
} from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import type { ApprovalWithContext, ActivationDecision, DispatchInput, PIArtifactSnapshot } from '@principles/core/runtime';
import { resolveLedgerPrincipleId } from './principle-id-resolution.js';
import { createArtifactPrincipleResolutionDeps } from './artifact-principle-resolver.js';
import { loadPdConfig, getPrinciplesOutputLanguage } from '../config/pd-config-store.js';
import { errorMessage } from '../utils/response.js';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';
import {
  resolveWorkspaceHostToolSemantics,
  checkPromptArtifactDeliverabilityById,
  operatorDeclaredBudgetResolution,
  resolveLivePromptInjectionProjection,
  runtimeBudgetObservationToResolution,
  selectConsoleRuntimeBudgetFacts,
  type PromptArtifactDeliverability,
  type PromptInjectionTargetHost,
  createWorkspaceSourceRuleGovernance,
} from '@principles/host-runtime';
import { PROMPT_BUDGET_HOST_KINDS, type PromptBudgetResolution } from '@principles/core/runtime';

const MVP_PROVEN_CHANNELS: ReadonlySet<string> = new Set<string>(MVP_CHANNELS);

const EMPTY_STATS = { pending: 0, approved: 0, rejected: 0, cancelled: 0 } as const;

function isMissingTableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes('no such table');
}

function isActivationSuccess(activation: ActivationDecision): boolean {
  return activation.decision === 'activated' || activation.decision === 'already_activated';
}

/**
 * PRI-1017 (SPEC §6.5 rules 1/8): name the budget basis a forecast ACTUALLY
 * ran under. Every case is spelled out — silence reads as "the console is not
 * bound to the runtime", and on an unconfirmed route a per-host number
 * without its own basis lets one host's observation look like another host's
 * confirmation.
 */
function describeBudgetBasis(
  hostKind: PromptInjectionTargetHost,
  facts: Pick<ReturnType<typeof selectConsoleRuntimeBudgetFacts>, 'perHost' | 'stalePerHost'>,
  declared?: PromptBudgetResolution,
): string {
  const used = facts.perHost.get(hostKind);
  if (used !== undefined) {
    return used.capacityStatus === 'confirmed'
      ? `budget basis=runtime_observation (${hostKind}, observed at ${used.observedAt})`
      // A usable observation can itself be the runtime's honest fallback (the
      // host supplied no trusted capacity). The number is then the fixed
      // budget, not a host window — say so.
      : `budget basis=runtime_observation_fallback (${hostKind}, runtime reason=${used.fallbackReason ?? 'unknown'}, observed at ${used.observedAt})`;
  }
  // PRI-1020: the Owner's declared window backing this forecast — name it as
  // a declaration, never as a runtime fact.
  if (declared !== undefined) {
    return `budget basis=operator_declared (${hostKind}, context window declared as ${declared.contextWindowTokens ?? 'unknown'} tokens in .pd/config.yaml)`;
  }
  const stale = facts.stalePerHost.get(hostKind);
  if (stale !== undefined) {
    return `budget basis=fixed_fallback (the runtime budget observation for ${hostKind} is stale — older than 24h and NOT used as the current budget)`;
  }
  // No observation at all: the number is the console's fixed fallback.
  return `budget basis=fixed_fallback (no runtime budget observation for ${hostKind})`;
}

export class ApprovalDetailStorageUnavailable extends Error {
  constructor() {
    super('Approval data is unavailable. Retry after the workspace state is available.');
  }
}

type UnsupportedChannelResult = { ok: false; error: 'unsupported_channel'; channel: string };
type ChannelGuardedDecisionResult = ApprovalDecisionResult | UnsupportedChannelResult;

/** R-B3 propose-revision result: reviewable diff + queued approval, or a structured refusal. */
export type ProposePromptRevisionResult =
  | {
    ok: true;
    /** true = an equivalent pending revision approval already existed (idempotent replay). */
    alreadyPending: boolean;
    newArtifactId: string;
    approvalId: string;
    supersededActivationId: string;
    oldStatement: string;
    newStatement: string;
    title: string;
    diff: { intentContract?: unknown; note?: string };
    deliverability?: { status: string; reason?: string; costChars?: number; budget?: number; route?: string };
  }
  | {
    ok: false;
    error: 'not_found' | 'activation_not_live_prompt' | 'artifact_unavailable' | 'revision_validation_failed' | 'revision_enqueue_failed';
    reason?: string;
    nextAction?: string;
    activationId?: string;
    artifactId?: string;
  };

export type ApproveWithActivationResult =
  | { ok: true; record: ApprovalRecord; activation?: ActivationDecision; warning?: string }
  | { ok: false, error: 'already_decided'; status: ApprovalStatus }
  | { ok: false; error: 'not_found' }
  // SIA v1.2 (SPEC §10.3): the server refused a confirmed-but-unresolved
  // strategic conflict. The approval stays pending; nothing was written.
  | { ok: false; error: 'strategic_conflict_unconfirmed'; reason: string; nextAction: string; status?: never }
  | { ok: false; error: 'stale_review'; reason: string; nextAction: string; status?: never }
  | { ok: false; error: 'unsupported_channel'; channel: string }
  | { ok: false; error: 'activation_failed'; reason: string; approvalRolledBack: boolean; nextAction?: string }
  | { ok: false; error: 'prompt_replacement_refused'; reason: string; nextAction: string }
  | { ok: false; error: 'rule_replacement_refused'; reason: string; nextAction: string }
  /**
   * A RulePolicy (code_tool_hook) approval needs the authenticated Owner
   * principal so the activation commits with its digest-binding decision.
   * Refused BEFORE any write; the approval stays pending.
   */
  | { ok: false; error: 'owner_identity_required'; reason: string; nextAction: string }
  /**
   * PD_PROMPT_CAPACITY_V1 R-B2: the prompt-channel write gate refused BEFORE
   * any governance write. The approval stays pending, the artifact stays
   * untouched, no live activation and no ledger upgrade happens.
   */
  | {
    ok: false;
    error: 'prompt_capacity_refused';
    reason: string;
    nextAction: string;
    capacity: {
      category: 'single_item_exceeds_budget' | 'route_unconfirmed' | 'content_unconfirmed';
      route?: 'legacy_trim' | 'shared_render';
      hostKind?: 'openclaw' | 'codex' | 'workbuddy';
      budget?: number;
      costChars?: number;
      overByChars?: number;
      perHost?: { hostKind: 'openclaw' | 'codex' | 'workbuddy'; tierFit: 'fits_all_tiers' | 'model_dependent' | 'exceeds_max_tier'; costChars: number }[];
    };
  }
  /**
   * The submit-time precheck passed, then the material or its ledger identity
   * moved before the approval write. Nothing was written, so this is NOT a
   * permanent refusal: the card must be reloaded and re-judged. Kept distinct
   * from `prompt_capacity_refused` so the Owner is never told "never approvable"
   * for a state that merely changed.
   */
  | { ok: false; error: 'precheck_stale'; reason: string; nextAction: string };

/**
 * The artifact bytes and resolved identity the submit-time precheck measured.
 * The approval write runs on a later connection, so it must be able to prove
 * the verdict still describes the same material before it is durable.
 */
interface PromptPrecheckSnapshot {
  artifactId: string;
  artifactUpdatedAt: string;
  contentJson: string;
  resolvedPrincipleId?: string;
}

type PromptCapacityPrecheckResult =
  | { ok: true; snapshot?: PromptPrecheckSnapshot }
  | Extract<ApproveWithActivationResult, { ok: false; error: 'prompt_capacity_refused' }>;

export type ReopenApprovalResult =  | { ok: true; record: ApprovalRecord; alreadyPending: boolean }
  | { ok: false; error: 'not_found' }
  | { ok: false; error: 'unsupported_channel'; channel: string }
  | { ok: false; error: 'not_reopenable'; status: ApprovalStatus };

function stateDbExists(workspaceDir: string): boolean {
  return fs.existsSync(resolveStateDbPath(workspaceDir));
}

export class ApprovalsConsoleModel {
  private readonly workspaceDir: string;

  constructor(
    workspaceDir: string,
    private readonly readVerifiedSourceRuleIdentity?: LedgerIdentityLookupDeps['readVerifiedSourceRuleIdentity'],
    private readonly composeMachineRuleProof?: (connection:SqliteConnection)=>Pick<LedgerIdentityLookupDeps,
      'readVerifiedSourceRuleIdentity'|'machineSourceDecisionAuthority'>,
  ) {
    this.workspaceDir = workspaceDir;
  }

  private createReadContext(): { queue: ApprovalQueue; connection: SqliteConnection } {
    const connection = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    const store = new SqliteApprovalQueueStore(connection);
    return { queue: new ApprovalQueue(store), connection };
  }

  private createWriteContext(): { queue: ApprovalQueue; store: SqliteApprovalQueueStore; connection: SqliteConnection } {
    const connection = new SqliteConnection({ workspaceDir: this.workspaceDir });
    const piArtifactStore = new SqlitePIArtifactStore(connection);
    const ledgerIdentity = sourceRuleOwnerReview.workspaceIdentity({
      workspaceDir: this.workspaceDir, connection,
      getArtifactById: (id) => piArtifactStore.getArtifactById(id),
      readVerifiedSourceRuleIdentity: this.readVerifiedSourceRuleIdentity,
      ...(this.composeMachineRuleProof??createWorkspaceSourceRuleGovernance(this.workspaceDir))(connection),
    });
    const store = new SqliteApprovalQueueStore(connection, ledgerIdentity);
    return { queue: new ApprovalQueue(store), store, connection };
  }

  async listApprovals(filter?: ApprovalListFilter): Promise<ApprovalListResult> {
    if (!stateDbExists(this.workspaceDir)) {
      return { items: [], total: 0, stats: { ...EMPTY_STATS } };
    }
    const allItems = await this.readSafeList(filter);
    if (!allItems) {
      return { items: [], total: 0, stats: { ...EMPTY_STATS } };
    }
    const mvpItems = allItems.filter((record) => MVP_PROVEN_CHANNELS.has(record.channel));
    const total = mvpItems.length;
    const page = filter?.page ?? 1;
    const pageSize = filter?.pageSize ?? 0;
    const pageItems = pageSize > 0 ? mvpItems.slice((page - 1) * pageSize, page * pageSize) : mvpItems;
    const enriched = pageItems.map((record) => ({
      ...record,
      confidenceLabel: mapConfidenceToLabel(record.confidence),
    }));
    const mvpStats = { pending: 0, approved: 0, rejected: 0, cancelled: 0 };
    for (const item of mvpItems) {
      const key = item.status;
      if (Object.hasOwn(mvpStats, key)) {
        mvpStats[key]++;
      }
    }
    return {
      items: enriched,
      total,
      stats: mvpStats,
    };
  }

  async getApprovalDetail(approvalId: string): Promise<(ApprovalWithContext & { isMvpProven: boolean; writeGuardVersion: 'approval-review'; initialShadowPending?: true; initialPromptPending?: true; review: { expectedReview: ApprovalReviewGuard; material: ApprovalReviewMaterial } }) | null> {
    if (!stateDbExists(this.workspaceDir)) throw new ApprovalDetailStorageUnavailable();
    const { queue, connection } = this.createReadContext();
    const db = connection.getDb();
    db.exec('BEGIN');
    try {
      const record = await queue.getById(approvalId);
      if (!record) { db.exec('COMMIT'); return null; }
      const artifact = await new SqlitePIArtifactStore(connection).getArtifactById(record.artifactId);
      // PRI-1139: the guard minted here carries the version-neutral
      // 'approval-review'; the core guard schema still accepts the pre-cutover
      // spelling submitted by in-flight older clients.
      const common = { schemaVersion: 'approval-review' as const, approvalId, artifactId: record.artifactId, channel: record.channel };
      const expectedReview: ApprovalReviewGuard = artifact
        ? { ...common, artifactState: 'present', artifactDigest: computeArtifactDigest(artifact) }
        : { ...common, artifactState: 'missing' };
      const outputLanguage = getPrinciplesOutputLanguage(this.workspaceDir);
      const material = approvalReviewMaterial({ artifactId: record.artifactId, channel: record.channel, contentJson: artifact?.contentJson ?? null, locale: outputLanguage.ok ? outputLanguage.outputLanguage : 'zh-CN' });
      // Structural readiness only: the write path independently rechecks current Owner, source and evidence.
      const initialShadowPending = record.status === 'approved' && record.channel === 'code_tool_hook'
        && record.decidedBy !== undefined && artifact !== null && expectedReview.artifactState === 'present'
        && record.artifactDigest === expectedReview.artifactDigest && sourceRuleOwnerReview.isMachineArtifact(artifact.contentJson)
        && sourceRuleOwnerReview.preserveRecordedDecision(connection, record.artifactId)
        && db.prepare("SELECT 1 FROM activations WHERE artifact_id = ? AND channel = 'code_tool_hook' LIMIT 1").get(record.artifactId) === undefined;
      const receipt = record.status === 'approved' && record.channel === 'prompt' ? readInitialPromptReceipt({workspace:this.workspaceDir},connection,record) : undefined;
      const identity = receipt && artifact && expectedReview.artifactState === 'present' && expectedReview.artifactDigest === record.artifactDigest
        ? await resolveLedgerPrincipleId(artifact,createArtifactPrincipleResolutionDeps(connection,new SqlitePIArtifactStore(connection),this.workspaceDir)) : undefined;
      const initialPromptPending = promptRecoveryEligible(this.workspaceDir,receipt,identity?.status === 'resolved' ? identity.principleId : undefined);
      db.exec('COMMIT');
      return { ...record, ...(initialPromptPending ? {initialPromptPending:true as const} : {}), ...(initialShadowPending ? { initialShadowPending: true as const } : {}), confidenceLabel: mapConfidenceToLabel(record.confidence), isMvpProven: MVP_PROVEN_CHANNELS.has(record.channel),
        writeGuardVersion: 'approval-review', review: { expectedReview, material } };
    } catch (error) { try { db.exec('ROLLBACK'); } catch { /* Preserve the original read failure. */ } throw error;
    } finally { connection.close(); }
  }

  async approve(
    approvalId: string,
    decidedBy: string,
    options?: { note?: string; targetHost?: PromptInjectionTargetHost; intentReviewed?: boolean; reviewedArtifactId?: string; retryActivation?: boolean; expectedReview?: ApprovalReviewGuard; shadowOwnerDecision?: DispatchInput['shadowOwnerDecision'] },
  ): Promise<ApproveWithActivationResult> {
    const note = options?.note;
    let targetHost = options?.targetHost;
    if (!stateDbExists(this.workspaceDir)) {
      return { ok: false, error: 'not_found' };
    }
    const reviewed = options?.expectedReview ? await this.getApprovalDetail(approvalId) : null;
    const existing = options?.expectedReview ? reviewed : await this.readSafeGetById(approvalId);
    if (!existing) return { ok: false, error: 'not_found' };
    if (options?.expectedReview && !Value.Equal(reviewed?.review.expectedReview, options?.expectedReview)) return { ok: false, error: 'stale_review', reason: 'The reviewed approval material changed.', nextAction: 'Reload this approval before deciding again.' };
    if (!MVP_PROVEN_CHANNELS.has(existing.channel)) {
      return { ok: false, error: 'unsupported_channel', channel: existing.channel };
    }
    if (existing.channel === 'code_tool_hook' && existing.status === 'approved' && options?.retryActivation === true) {
      return this.resumeInitialMachineShadow(existing, options);
    }
    let recovery: InitialPromptReceipt | undefined;
    if (existing.channel === 'prompt' && existing.status === 'approved' && options?.retryActivation && options.expectedReview) {
      const {connection} = this.createReadContext();
      try { recovery=readInitialPromptReceipt({workspace:this.workspaceDir},connection,existing); }
      finally { connection.close(); }
      if (!reviewed?.initialPromptPending || !recovery) return {ok:false,error:'stale_review',reason:'Initial activation is no longer pending.',nextAction:'Refresh to see the current state.'};
      targetHost = recovery.host;
    }
    // RulePolicy shadow approval: the activation must commit together with the
    // Owner's digest-binding decision, which needs the authenticated Owner
    // identity (resolveOwnerIdentity — never fabricated). Refuse BEFORE any
    // write so the approval stays pending and no rollback is needed.
    if (existing.channel === 'code_tool_hook' && existing.status === 'pending' && options?.shadowOwnerDecision === undefined) {
      return {
        ok: false,
        error: 'owner_identity_required',
        reason: 'owner_identity_required: approving a rule into shadow records the Owner decision that binds the approved artifact content, and no Owner identity is registered.',
        nextAction: 'Register the Owner identity in Console Settings (or set PD_OWNER_ID and PD_OWNER_CREDENTIAL_ID), then approve again. The approval stays pending.',
      };
    }
    // PD_PROMPT_CAPACITY_V1 R-B2/R-B3: for a PENDING prompt approval —
    // (1) the route-aware single-artifact capacity precheck BEFORE any
    // governance write (re-reads the CURRENT artifact and route/config at
    // submit time — a stale preview never authorizes the write, AC-08;
    // refusal keeps the approval pending, the artifact, no activation, no
    // ledger upgrade), then (2) replacement detection: approving an artifact
    // that is a REVISION of a live prompt activation means version
    // replacement — pass the single supersede target through so the
    // activation commit replaces the old version atomically (detection fails
    // closed on ambiguity). Already-decided rows reach their terminal-state
    // error (409) untouched by both gates.
    let supersedeActivationId: string | undefined;
    let supersedeArtifactId: string | undefined;
    let precheckSnapshot: PromptPrecheckSnapshot | undefined;
    if (existing.channel === 'prompt' && (existing.status === 'pending' || (existing.status === 'approved' && options?.retryActivation === true))) {
      const precheck = await this.precheckPromptCapacity(existing.artifactId, targetHost);
      if (precheck.ok === false) return precheck;
      precheckSnapshot = precheck.snapshot;
      const { connection } = this.createReadContext();
      try {
        const piArtifactStore = new SqlitePIArtifactStore(connection);
        const detection = await detectPromptReplacementTarget({
          approvalArtifactId: existing.artifactId,
          getArtifactById: async (id) => piArtifactStore.getArtifactById(id),
          listPromptActivations: async () => new SqliteActivationStateStore(connection).listPromptActivations(),
          listReplacementSupersedeActivationIds: async () => new SqliteActivationStateStore(connection).listPromptReplacementSupersedeActivationIds(),
        });
        if (!detection.ok) {
          return {
            ok: false,
            error: 'prompt_replacement_refused',
            reason: detection.error,
            nextAction: detection.nextAction,
          };
        }
        supersedeActivationId = detection.target?.supersededActivationId;
        supersedeArtifactId = detection.target?.supersededArtifactId;
        if (recovery && (recovery.supersedes !== supersedeActivationId || recovery.principleId !== precheckSnapshot?.resolvedPrincipleId)) {
          return {ok:false,error:'stale_review',reason:'The original activation target changed.',nextAction:'Refresh to see the current state.'};
        }
        if (existing.status === 'pending' && detection.target !== null && (options?.intentReviewed !== true || options.reviewedArtifactId !== existing.artifactId)) {
          return { ok: false, error: 'prompt_replacement_refused', reason: 'revision_intent_review_required', nextAction: 'review the old and new statements and retained intent fields, then confirm intent review on the existing approval action' };
        }
      } finally {
        try { connection.close(); } catch { /* best-effort */ }
      }
    }
    // SPEC-RULECODE-APPROVED-REVISION-001 §B: approving a revised RuleCode
    // artifact replaces its superseded shadow in the SAME transaction as the
    // new activation (no stop-old-then-start-new window). Detection is
    // fail-closed on ambiguity and refuses to shadow an already-live rule.
    if (existing.channel === 'code_tool_hook' && (existing.status === 'pending' || (existing.status === 'approved' && options?.retryActivation === true))) {
      const { connection } = this.createReadContext();
      try {
        const ruleArtifactStore = new SqlitePIArtifactStore(connection);
        const detection = await detectRuleReplacementTarget({
          approvalArtifactId: existing.artifactId,
          getArtifactById: async (id: string) => ruleArtifactStore.getArtifactById(id),
          listRuleActivations: async () => new SqliteActivationStateStore(connection).listCodeToolHookActivations(),
        });
        if (!detection.ok) {
          // An unreadable NEW artifact is not a replacement decision: the
          // activation path already reports it with a precise reason and the
          // established status code. Only replacement-specific refusals stop here.
          if (!detection.error.startsWith('rule_replacement_artifact_unreadable')) {
            return { ok: false, error: 'rule_replacement_refused', reason: detection.error, nextAction: detection.nextAction };
          }
        } else {
          supersedeActivationId = detection.target?.supersededActivationId;
          supersedeArtifactId = detection.target?.supersededArtifactId;
        }
      } finally {
        try { connection.close(); } catch { /* best-effort */ }
      }
    }
    // P1 review: the precheck above measured a read snapshot; this write runs
    // on a later connection. Re-prove the snapshot first so a lineage/ledger/
    // artifact change in between yields the distinct `precheck_stale` result
    // (reload and re-judge) instead of a wrong allow or a false permanent block.
    if (precheckSnapshot !== undefined) {
      const stale = await this.verifyPromptPrecheckFreshness(precheckSnapshot);
      if (stale !== undefined) return stale;
    }
    const { queue: writeQueue, store: writeStore, connection: writeConnection } = this.createWriteContext();
    let approvalResult: ApprovalDecisionResult;
    let preserveMachineDecision=false;
    try {
      const authOwner=options?.shadowOwnerDecision;
      const snapshot=authOwner?await new SqlitePIArtifactStore(writeConnection).getArtifactById(existing.artifactId):null;
      const guard=options?.expectedReview;
      const supportedReviewedPrompt=authOwner&&snapshot&&existing.channel==='prompt'&&existing.status==='pending'
        &&guard?.artifactState==='present'&&guard.artifactId===snapshot.artifactId
        &&sourceRuleOwnerReview.canCaptureReviewedPrompt(snapshot.contentJson);
      const approvedBy=authOwner&&snapshot&&(sourceRuleOwnerReview.isMachineArtifact(snapshot.contentJson)||supportedReviewedPrompt)?authOwner.ownerId:decidedBy;
      approvalResult = existing.channel === 'prompt' && existing.status === 'approved' && options?.retryActivation === true
        ? { ok: true, record: existing }
        : supportedReviewedPrompt && authOwner && guard?.artifactState === 'present'
          ? await writeStore.approve(approvalId, authOwner.ownerId, note, guard, { exactOwnerReviewedPrompt: true })
          : await writeQueue.approve(approvalId, approvedBy, note, options?.expectedReview);
      if(approvalResult.ok){
        preserveMachineDecision=sourceRuleOwnerReview.preserveRecordedDecision(writeConnection,approvalResult.record.artifactId);
      }
    } finally {
      try { writeConnection.close(); } catch { /* best-effort */ }
    }
    if (!approvalResult.ok) {
      if (approvalResult.error === 'stale_review') return approvalResult;
      if (approvalResult.error === 'strategic_conflict_unconfirmed') {
        return { ok: false, error: approvalResult.error, reason: approvalResult.reason, nextAction: approvalResult.nextAction };
      }
      if (approvalResult.error === 'already_decided') {
        return { ok: false, error: 'already_decided', status: approvalResult.status };
      }
      return { ok: false, error: 'not_found' };
    }

    const activation = await this.dispatchActivationAfterApproval(approvalResult.record, approvalResult.record.decidedBy ?? 'unknown', { supersedeActivationId, supersedeArtifactId, shadowOwnerDecision: options?.shadowOwnerDecision, initialPrompt: recovery });

    // Prompt failures retain the Owner decision; other channels preserve their existing rollback contract.
    if (!isActivationSuccess(activation)) {
      // eslint-disable-next-line no-restricted-syntax -- 'in' required for discriminated union narrowing (ActivationDecision)
      const detail = 'reason' in activation ? activation.reason : activation.decision;
      if (existing.status === 'pending' && existing.channel === 'prompt' && precheckSnapshot?.resolvedPrincipleId
        && activation.decision === 'refused' && ['activation_record_failed','prompt_replacement_failed'].includes(activation.reason)) {
        const recorded=recordInitialPromptFailure(this.workspaceDir,approvalResult.record,{principleId:precheckSnapshot.resolvedPrincipleId,host:targetHost,supersedes:supersedeActivationId});
        // Only retry once for SQLite contention on this specific write. All gates run again;
        // retryActivation takes the approved path and never rewrites the decision.
        if (recorded && options?.expectedReview && /cause=(?:database is locked|database is busy)$/iu.test(activation.nextAction ?? '')) {
          try { return await this.approve(approvalId,decidedBy,{...options,retryActivation:true}); }
          catch { /* The database can still be busy. The saved receipt remains discoverable. */ }
        }
        return {ok:false,error:'activation_failed',reason:detail,approvalRolledBack:false,
          nextAction:recorded ? 'Your approval is saved. Continue activation from the Workbench once the workspace is available.'
            : 'Your approval is saved. A recovery receipt could not be saved; check the workspace storage.'};
      }
      if(preserveMachineDecision){
        return {ok:false,error:'activation_failed',reason:'系统没有启动观察，你的批准已保留。',approvalRolledBack:false,
          nextAction:'来源证据和权限重新核实之前，这条规则不会启动。你不需要重新关联或批准。'};
      }
      if (existing.channel === 'prompt') {
        return { ok: false, error: 'activation_failed', reason: detail, approvalRolledBack: false,
          nextAction: `Approval remains approved. Retry with pd runtime activation approve --approval-id ${approvalId} --retry-activation${targetHost === undefined ? '' : ` --target-host ${targetHost}`}.` };
      }
      let approvalRolledBack = false;
      try {
        const { queue: rollbackQueue, connection: rollbackConnection } = this.createWriteContext();
        try {
          const rollbackResult = await rollbackQueue.resetToPending(approvalId);
          approvalRolledBack = rollbackResult.ok;
        } finally {
          try { rollbackConnection.close(); } catch { /* best-effort */ }
        }
      } catch { /* best-effort rollback */ }
      // Carry the dispatcher's nextAction (it names the concrete cause for a
      // replacement failure); without it the Owner only sees a stable code.
      const activationNextAction = 'nextAction' in activation && typeof activation.nextAction === 'string'
        ? activation.nextAction : undefined;
      return { ok: false, error: 'activation_failed', reason: detail, approvalRolledBack,
        ...(activationNextAction !== undefined ? { nextAction: activationNextAction } : {}) };
    }

    if (recovery) clearInitialPromptReceipt(this.workspaceDir,approvalResult.record);
    // Bug-O L3b fix: after a successful activation, upgrade the corresponding
    // ledger principle from 'candidate' to 'active'. The activation is already
    // committed to SQLite; a ledger failure here is non-fatal and surfaced as
    // a warning (rc-9-no-silent-fallback) — the owner is informed that the
    // ledger state may be out of sync and can be repaired separately.
    //
    // CodeRabbit review fix: use approvalResult.record.artifactId (post-approve
    // source of truth) instead of the pre-read `existing.artifactId`. If
    // editApproval() changed the artifact pointer between read and write, the
    // pre-read value would bind the ledger upgrade to the wrong artifact while
    // the returned record points to the new one.
    let ledgerWarning: string | undefined;
    if (isActivationSuccess(activation)) {
      ledgerWarning = await this.upgradeLedgerPrinciple(approvalResult.record.artifactId);
    }

    // PRI-890 (PRI-768 v6-02): after a successful prompt-channel activation,
    // verify the new activation actually fits the prompt injection budget.
    // The prompt surface renders active activations under a hard char cap;
    // when the budget is saturated the newest Owner approval may not reach
    // agent behavior on THIS turn. Surface it as a non-fatal warning (rc-9)
    // instead — the activation stays committed. PR-1894: whether "not on this
    // turn" means "queued behind rotation" or genuinely starved depends on the
    // selection policy, which checkPromptInjectionBudget now reports honestly.
    let injectionWarning: string | undefined;
    if (isActivationSuccess(activation) && existing.channel === 'prompt') {
      // isActivationSuccess is not a type predicate; the success variants all
      // carry activationId (activation-types.ts) — narrow with `in` (rc-2).
      if ('activationId' in activation) {
        injectionWarning = await this.checkPromptInjectionBudget(activation.activationId, targetHost);
      }
    }

    const warnings = [ledgerWarning, injectionWarning].filter((w): w is string => w !== undefined);
    return { ok: true, record: approvalResult.record, activation, warning: warnings.length > 0 ? warnings.join('; ') : undefined };
  }

  /**
   * PD_PROMPT_CAPACITY_V1 R-B2: run the shared host-runtime deliverability
   * precheck for a prompt-channel approval artifact. Returns the refusal
   * result when the single item cannot be delivered or the facts cannot be
   * confirmed; returns undefined when the write may proceed.
   */
  private async precheckPromptCapacity(
    artifactId: string,
    targetHost?: PromptInjectionTargetHost,
  ): Promise<PromptCapacityPrecheckResult> {
    let deliverability: PromptArtifactDeliverability;
    let snapshot: PromptPrecheckSnapshot | undefined;
    try {
      // The capacity precheck must bill the entry under the identity it will
      // ACTUALLY activate as. Legacy scribe artifacts predate the identity
      // column, but their ledger principle is still reachable through the
      // candidate lineage — the dispatcher resolves it that way. Without this,
      // the precheck refused such artifacts as `artifact_missing_principle_id`
      // even though activation would have succeeded.
      let resolvedPrincipleId: string | undefined;
      let identityUnresolvedReason: string | undefined;
      const { connection } = this.createReadContext();
      try {
        const piArtifactStore = new SqlitePIArtifactStore(connection);
        const artifact = await piArtifactStore.getArtifactById(artifactId);
        if (artifact !== null) {
          const resolution = await resolveLedgerPrincipleId(
            artifact,
            createArtifactPrincipleResolutionDeps(connection, piArtifactStore, this.workspaceDir),
          );
          if (resolution.status === 'resolved') {
            resolvedPrincipleId = resolution.principleId;
            snapshot = {
              artifactId: artifact.artifactId,
              artifactUpdatedAt: artifact.updatedAt,
              contentJson: artifact.contentJson,
              resolvedPrincipleId: resolution.principleId,
            };
          } else identityUnresolvedReason = resolution.reason;
        }
      } finally {
        try { connection.close(); } catch { /* best-effort */ }
      }
      // The activation boundary would refuse this identity too. Refusing here
      // keeps the approval from being written and then failing activation; the
      // reason matches what the Owner must repair (or they reject instead).
      if (identityUnresolvedReason !== undefined) {
        // An unreadable ledger is a TRANSIENT failure, not missing provenance.
        // Emitting `artifact_content_unresolved` here would tell the Owner the
        // record can never be approved; the honest code is retry-after-repair.
        const transientLedgerFailure = identityUnresolvedReason.includes('ledger_unavailable');
        return {
          ok: false,
          error: 'prompt_capacity_refused',
          reason: `${transientLedgerFailure ? 'authority_unreadable' : 'artifact_content_unresolved'}: ${identityUnresolvedReason}`,
          nextAction: transientLedgerFailure
            ? 'repair the principle ledger readability, then retry the approval'
            : 'repair this material\'s source identity or reject the approval',
          capacity: { category: 'content_unconfirmed' },
        };
      }
      deliverability = await checkPromptArtifactDeliverabilityById({
        workspaceDir: this.workspaceDir,
        artifactId,
        targetHost,
        // PRI-1137 final review P2: this precheck measures the artifact THIS
        // owner decision is about to stamp `authority="owner"` on — billing
        // the pre-approval default (system_policy) overstated the entry by
        // the attribute delta and could refuse a borderline-fitting entry.
        authority: 'owner',
        ...(resolvedPrincipleId !== undefined ? { resolvedPrincipleId } : {}),
      });
    } catch (error) {
      // rc-9: a crashed precheck is NOT a pass — refuse with the reason.
      const message = errorMessage(error);
      return {
        ok: false,
        error: 'prompt_capacity_refused',
        reason: `prompt_capacity_precheck_failed: ${message}`,
        nextAction: 'check the workspace .pd/state.db readability and retry the approval',
        capacity: { category: 'content_unconfirmed' },
      };
    }
    const success = (): PromptCapacityPrecheckResult =>
      ({ ok: true, ...(snapshot !== undefined ? { snapshot } : {}) });
    if (deliverability.status === 'deliverable') return success();
    // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6.3: model_dependent is NOT a
    // refusal — the entry fits within the supported budget range and whether
    // it injects depends on the runtime model. The approval proceeds; the
    // honest uncertainty is already visible on the pre-approval badge
    // (promptBudgetTierFit) and the activation status surface.
    if (deliverability.status === 'model_dependent') return success();
    if (deliverability.status === 'undeliverable') {
      return {
        ok: false,
        error: 'prompt_capacity_refused',
        reason: `single_item_exceeds_budget: this principle's own serialized entry is ${deliverability.costChars} chars > the ${deliverability.budget}-char budget on the ${deliverability.route === 'shared_render' ? 'shared full-render' : 'list-entry'} route${deliverability.hostKind !== undefined ? ` (host ${deliverability.hostKind})` : ''} — approving it could never inject it`,
        nextAction: deliverability.nextAction,
        capacity: {
          category: 'single_item_exceeds_budget',
          route: deliverability.route,
          ...(deliverability.hostKind !== undefined ? { hostKind: deliverability.hostKind } : {}),
          budget: deliverability.budget,
          costChars: deliverability.costChars,
          overByChars: deliverability.overByChars,
        },
      };
    }
    return {
      ok: false,
      error: 'prompt_capacity_refused',
      reason: deliverability.reason,
      nextAction: deliverability.nextAction,
      capacity: {
        category: deliverability.reason.startsWith('route_unconfirmed') ? 'route_unconfirmed' : 'content_unconfirmed',
        ...(deliverability.perHost !== undefined
          ? { perHost: deliverability.perHost.map((entry) => ({ hostKind: entry.hostKind, tierFit: entry.tierFit, costChars: entry.costChars })) }
          : {}),
      },
    };
  }

  /**
   * P1 review: the precheck measures one read snapshot, the approval write runs
   * on another connection. Re-resolve on a fresh read snapshot immediately
   * before the write and refuse with a DISTINCT `precheck_stale` result when
   * the material or its ledger identity moved. This never turns a transient
   * change into a permanent "cannot approve" verdict and never writes an
   * approval whose measured identity/mission no longer holds.
   */
  private async verifyPromptPrecheckFreshness(
    snapshot: PromptPrecheckSnapshot,
  ): Promise<Extract<ApproveWithActivationResult, { ok: false; error: 'precheck_stale' }> | undefined> {
    const stale = (reason: string, nextAction: string) => ({
      ok: false as const,
      error: 'precheck_stale' as const,
      reason,
      nextAction,
    });
    const { connection } = this.createReadContext();
    try {
      const piArtifactStore = new SqlitePIArtifactStore(connection);
      const artifact = await piArtifactStore.getArtifactById(snapshot.artifactId);
      if (artifact === null) {
        return stale(
          'artifact_unavailable: the material disappeared after the precheck',
          'reload this approval; the card will show the current availability',
        );
      }
      if (artifact.updatedAt !== snapshot.artifactUpdatedAt || artifact.contentJson !== snapshot.contentJson) {
        return stale(
          'artifact_replaced: the material content changed after the precheck',
          'reload this approval and review the new material before approving',
        );
      }
      const resolution = await resolveLedgerPrincipleId(
        artifact,
        createArtifactPrincipleResolutionDeps(connection, piArtifactStore, this.workspaceDir),
      );
      if (resolution.status !== 'resolved') {
        const transient = resolution.reason.includes('ledger_unavailable');
        return stale(
          `${transient ? 'authority_unreadable' : 'artifact_content_unresolved'}: ${resolution.reason}`,
          transient
            ? 'repair the principle ledger readability, then reload and retry'
            : 'reload this approval; its source identity no longer resolves, then reject or repair it',
        );
      }
      if (snapshot.resolvedPrincipleId !== undefined && resolution.principleId !== snapshot.resolvedPrincipleId) {
        return stale(
          `ledger_identity_changed: the material now resolves to ${resolution.principleId} instead of ${snapshot.resolvedPrincipleId}`,
          'reload this approval and review it against the current identity before approving',
        );
      }
      return undefined;
    } catch (error) {
      return stale(
        `precheck_freshness_unreadable: ${errorMessage(error)}`,
        'check the workspace .pd/state.db readability, then reload and retry',
      );
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  }

  /**
   * PRI-890 (PRI-768 v6-02): recompute the production prompt injection
   * projection and report whether `activationId` made it into the injected
   * set. PD_PROMPT_CAPACITY_V1: the projection follows the host-fact-bound
   * route (resolveLivePromptInjectionProjection), an oversized activation is
   * explained as OVERSIZED rather than folded into generic budget exclusion
   * (AC-02), and an unconfirmed route yields an explicit
   * `injection_capacity_unconfirmed` warning instead of a guessed FIFO or
   * rotation story (AC-01). Budget exclusion remains a warning, never a
   * failure — the activation is committed and the Owner decides whether to
   * retire older principles.
   */
  private async checkPromptInjectionBudget(activationId: string, targetHost?: PromptInjectionTargetHost): Promise<string | undefined> {
    let resolution;
    let budgetFacts: ReturnType<typeof selectConsoleRuntimeBudgetFacts>;
    // PRI-1020: declared bases per host (Owner's promptBudget config), used
    // when a host has no fresh runtime observation. Scoped here so the basis
    // descriptions at the call sites below see the same facts the projection
    // ran under.
    let declaredBudgetByHost = new Map<PromptInjectionTargetHost, PromptBudgetResolution>();
    // PRI-1017: the post-approval forecast runs under the workspace's most
    // recent runtime budget OBSERVATION for the target host (per-host for
    // unconfirmed routes), so the warning describes the budget the last real
    // injection used — SPEC §6.1's same-budget rule. The read model degrades
    // to "no observation" on unreadable logs; a projection failure below stays
    // a traceable warning because the activation is already committed.
    try {
      budgetFacts = selectConsoleRuntimeBudgetFacts({
        workspaceDir: this.workspaceDir,
        ...(targetHost !== undefined ? { targetHost } : {}),
      });
      const perHostBudget = new Map(
        [...budgetFacts.perHost].map(([hostKind, observation]) => [hostKind, runtimeBudgetObservationToResolution(observation)] as const),
      );
      // PRI-1020: no fresh observation ⇒ the Owner's declared basis, same as
      // the grouped/activations surfaces; a fresh observation still wins.
      const configLoad = loadPdConfig(this.workspaceDir);
      const declaredConfig = configLoad.ok ? configLoad.effective.config.promptBudget : undefined;
      for (const hostKind of PROMPT_BUDGET_HOST_KINDS) {
        if (perHostBudget.has(hostKind)) continue;
        const declared = operatorDeclaredBudgetResolution(declaredConfig, hostKind);
        if (declared !== undefined) {
          perHostBudget.set(hostKind, declared);
          declaredBudgetByHost.set(hostKind, declared);
        }
      }
      resolution = await resolveLivePromptInjectionProjection({
        workspaceDir: this.workspaceDir,
        ...(targetHost !== undefined ? { targetHost } : {}),
        ...(budgetFacts.selected !== undefined
          ? { promptBudget: runtimeBudgetObservationToResolution(budgetFacts.selected) }
          : {}),
        ...(perHostBudget.size > 0
          ? { perHostPromptBudget: Object.fromEntries(perHostBudget) }
          : {}),
      });
    } catch (error) {
      const message = errorMessage(error);
      return `injection_budget_check_failed: could not recompute the prompt injection projection from the runtime budget observation (${message}); the activation is committed but its injection status is unverified. nextAction=check .pd/state.db and event log readability and re-run pd runtime activation list`;
    }
    if (resolution.status === 'unconfirmed') {
      // Each per-host forecast ran under ITS OWN budget basis (observation,
      // runtime fallback, stale fallback, or no observation) — the headline
      // numbers must never imply a single host's confirmation covers them all.
      return `injection_capacity_unconfirmed: the activation is committed but this workspace's effective injection route cannot be confirmed (${resolution.decision.unconfirmedReason ?? 'unknown reason'}); per-host forecasts: ${resolution.perHost.map((entry) => `${entry.hostKind}=${entry.projection.route} (${entry.projection.usedChars}c/${entry.projection.budget}c${entry.projection.truncated ? ', truncated' : ''}) ${describeBudgetBasis(entry.hostKind, budgetFacts, declaredBudgetByHost.get(entry.hostKind))}`).join('; ')}. nextAction=${resolution.decision.nextAction ?? 'pass an explicit target host (openclaw|codex|workbuddy)'}`;
    }
    const {projection} = resolution;
    if (projection.injectedActivationIds.includes(activationId)) {
      return undefined;
    }
    // Never let a stale observation masquerade as the current budget in the
    // warning: name the basis the forecast actually ran under.
    const decidedHost = resolution.decision.hostKind;
    const budgetBasisNote = decidedHost === undefined ? '' : ` ${describeBudgetBasis(decidedHost, budgetFacts, declaredBudgetByHost.get(decidedHost))}`;
    const projectionDetail = projection.warnings.length > 0 ? ` projection warnings: ${projection.warnings.join(' | ')}` : '';
    // AC-02/R-A3: oversized is independent of `truncated` — say WHY first.
    if (projection.oversizedActivationIds.includes(activationId)) {
      const scopeNote = projection.route === 'shared_render'
        ? 'the full directive render of this single principle exceeds the cap'
        : 'its own list entry exceeds the cap';
      return `injection_oversized: the activation is committed but ${scopeNote} (${projection.budget} chars, measured in UTF-16 units on the ${projection.route} route) — it can never enter the prompt as written, regardless of rotation or free capacity.${budgetBasisNote} nextAction=shorten the statement via the activations page "modify to injectable version" entry, or deactivate this activation`;
    }
    if (!projection.truncated) {
      // Not included and the budget did NOT truncate — the projection skipped
      // this activation for another reason (e.g. artifact resolution). Report
      // that instead of blaming the budget.
      return `injection_excluded_non_budget: the activation is committed but excluded from the prompt injection projection for a non-budget reason.${projectionDetail} nextAction=inspect the artifact/activation pair via pd runtime activation list`;
    }
    // PR-1894: fair rotation is the live plugin-local policy (PRI-904). An
    // activation that SOME round does inject is rotated out of the current
    // window, not starved — report that bounded fact instead of the old FIFO
    // starvation claim. Final review P1-1: the decision branches on the
    // THREE-STATE production rotation — an unbound multi-host workspace is
    // 'unknown', which must never be read as "all hosts are FIFO" (P1-4).
    const rotation = projection.productionRotation;
    if (rotation.state === 'rotates' && projection.eventuallyInjectedActivationIds.includes(activationId)) {
      const window = projection.eligibleCount;
      return `injection_budget_queued: the activation is committed but sits outside the CURRENT prompt injection window (${projection.budget}c; ${projection.injectedActivationIds.length} of ${window} eligible activations injected this round; production selection policy fair_rotation_v1).${budgetBasisNote} Fair rotation advances the window by one position per RECORDED user turn, so while the session's user-turn records keep succeeding this principle will enter agent behavior within at most ${window} consecutive user turns — a round that degrades to FIFO (missing sessionId / failed user_turns write / unreadable ordinal) does not advance the window, and deactivating older principles is NOT required. nextAction=none; verify presence via the activations page or the prompt injection telemetry`;
    }
    if (rotation.state === 'unknown') {
      // Final review P1-4: no single host is bound, so NO single
      // queue-vs-starved conclusion exists. Report the per-host judgments
      // (each entry ran under ITS OWN budget basis) instead of a blended
      // permanent-queue claim. The entry format avoids "word: " after "; "
      // so the UI warning splitter never cuts mid-message.
      const perHostNotes = (resolution.perHost ?? []).map((entry) => {
        const p = entry.projection;
        const reach = p.productionRotation.state === 'rotates'
          ? (p.eventuallyInjectedActivationIds.includes(activationId)
            ? `queued behind fair_rotation_v1 and enters within at most ${p.eligibleCount} recorded user turns`
            : 'not reachable in any rotation round (its own entry exceeds the budget)')
          : p.productionRotation.state === 'does_not_rotate'
            ? 'FIFO by activated_at — stays out until capacity frees up'
            : 'rotation not attributable';
        return `${entry.hostKind}=${reach} (${p.usedChars}c/${p.budget}c ${describeBudgetBasis(entry.hostKind, budgetFacts, declaredBudgetByHost.get(entry.hostKind))})`;
      }).join('; ');
      const unknownCause = rotation.reason === 'host_facts_unreadable'
        ? 'workspace host facts are unreadable'
        : 'this workspace binds no single host';
      return `injection_budget_rotation_unknown: the activation is committed but the prompt injection budget (${projection.budget}c) is full and ${unknownCause}, so a single queue-vs-starved conclusion cannot be drawn for the whole workspace. per-host judgment: ${perHostNotes}. nextAction=pass an explicit target host (openclaw|codex|workbuddy) for a binding verdict, or review the per-host capacity details on the focus page`;
    }
    // PR-1894: report the PRODUCTION policy, not the policy this forecast
    // happened to run. The console holds no session round key, so its own
    // projection is always `legacy_fifo_prefix_v1` even on a route where
    // production rotates — labelling that value "the current production
    // selection policy" would reintroduce exactly the lie this fix removes.
    const policyNote = rotation.state === 'rotates'
      ? 'production selection policy fair_rotation_v1'
      : 'production selection policy legacy_fifo_prefix_v1 (FIFO by activated_at)';
    // On a rotating route the only unreachable entries are oversized ones, so
    // say WHY rather than implying a positional problem that rotation solves.
    const unreachableNote = rotation.state === 'rotates'
      ? ' (this forecast ran without a round key, so the window shown is the legacy FIFO prefix; the entry is unreachable because it exceeds the budget on its own, not because of its position)'
      : '';
    return `injection_budget_excluded: the activation is committed but the prompt injection budget (${projection.budget}c) is full and this activation is not reachable under the ${policyNote}; ${projection.injectedActivationIds.length}/${projection.eligibleCount} eligible injected${unreachableNote}.${budgetBasisNote} This principle will NOT enter agent behavior until capacity frees up. nextAction=review the activations page and deactivate superseded principles`;
  }

  /**
   * Bug-O L3b fix: upgrade the ledger principle linked to `artifactId` from
   * 'candidate' to 'active'. Called by {@link approve} after a successful
   * activation. Non-fatal on failure — the activation is already committed;
   * ledger failure is surfaced as a warning string (rc-9).
   *
   * PRI-768 v5 follow-up (F4): the id is resolved through
   * {@link resolveLedgerPrincipleId} — direct ids are validated against the
   * ledger before use, and title-only artifacts are resolved through the
   * candidate lineage instead of flowing an unvalidated draft title into
   * `ledger.activatePrinciple` (which cannot succeed for non-UUID keys).
   */
  private async upgradeLedgerPrinciple(artifactId: string): Promise<string | undefined> {
    const stateDir = path.join(this.workspaceDir, '.state');
    const { connection } = this.createReadContext();
    try {
      const piArtifactStore = new SqlitePIArtifactStore(connection);
      const artifact = await piArtifactStore.getArtifactById(artifactId);
      if (!artifact) {
        // rc-9: surface the reason instead of silently returning.
        return `ledger_activate_skipped: artifact ${artifactId} not found in artifact store`;
      }
      // Starting the machine rule's shadow never changes the principle’s own status.
      if (sourceRuleOwnerReview.isMachineArtifact(artifact.contentJson)) return undefined;
      // PRI-768 v5 follow-up (F4): extractPrincipleId's title fallback used to
      // flow straight into ledger.activatePrinciple, which always failed
      // ("Cannot update missing principle <title>") because ledger keys are
      // UUIDs. Resolve through the shared resolver, which validates direct
      // ids against the ledger and otherwise walks the candidate lineage
      // (scribe → dreamer seed → candidateId → derivedFromPainIds).
      const ledger = new PrincipleTreeLedgerAdapter({ stateDir });
      const resolution = await resolveLedgerPrincipleId(artifact, createArtifactPrincipleResolutionDeps(connection, piArtifactStore, this.workspaceDir));
      if (resolution.status === 'unresolved') {
        return `ledger_activate_skipped: artifact ${artifactId} — ${resolution.reason}`;
      }
      const result = ledger.activatePrinciple(resolution.principleId);
      if (!result.ok) {
        // Reason is already prefixed with `ledger_activate_failed:`.
        return result.reason;
      }
      return undefined;
    } catch (err) {
      // CodeRabbit review fix: read-side failures (getArtifactById, missing
      // table, connection errors) must NOT propagate upward and fail the
      // approval flow after activation is already committed. The activation
      // succeeded; ledger upgrade is a non-fatal post-step. Surface the error
      // as a warning so the owner can repair the ledger separately (rc-9).
      const message = errorMessage(err);
      return `ledger_activate_failed: ${message}`;
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  }

  /**
   * Edit a pending approval's artifact to a new version (P1 #2 fix).
   *
   * Before this method existed, ApprovalQueue.edit() was dead code — no
   * Console/CLI/OpenClaw entry point called it. Owners could only approve
   * or reject, not edit. This method makes the edit capability reachable
   * from the Console route and CLI command.
   *
   * P1 #2 (adversarial review): validates the new artifact exists, has
   * passed validation (validationStatus === 'validated'), and has lineage
   * consistent with the original approval (same task, explicit artifact
   * lineage, or shared source principle). Previously
   * the method accepted any newArtifactId without checking existence,
   * validation status, or lineage — allowing an owner to point an approval
   * at an arbitrary, unvalidated, or lineage-mismatched artifact.
   */
  async editApproval(
    input: { approvalId: string; editedBy: string; newArtifactId: string; editReason: string; expectedReview?: ApprovalReviewGuard },
  ): Promise<
    | { ok: true; record: ApprovalRecord }
    | { ok: false; error: 'not_found' | 'already_decided' | 'artifact_not_found' | 'artifact_not_validated' | 'artifact_lineage_mismatch'; status?: ApprovalStatus; reason?: string }
    | { ok: false; error: 'stale_review'; reason: string; nextAction: string; status?: never }
  > {
    const { approvalId, editedBy, newArtifactId, editReason } = input;
    if (!stateDbExists(this.workspaceDir)) {
      return { ok: false, error: 'not_found' };
    }
    const reviewed = input.expectedReview ? await this.getApprovalDetail(approvalId) : null;
    const existing = input.expectedReview ? reviewed : await this.readSafeGetById(approvalId);
    if (!existing) return { ok: false, error: 'not_found' };
    if (input.expectedReview && !Value.Equal(reviewed?.review.expectedReview, input.expectedReview)) return { ok: false, error: 'stale_review', reason: 'The reviewed approval material changed.', nextAction: 'Reload this approval before deciding again.' };
    if (existing.status !== 'pending') {
      return { ok: false, error: 'already_decided', status: existing.status };
    }

    // P1 #2: validate the new artifact before swapping the approval pointer.
    const { queue, connection } = this.createWriteContext();
    try {
      const piArtifactStore = new SqlitePIArtifactStore(connection);
      const newArtifact = await piArtifactStore.getArtifactById(newArtifactId);
      if (!newArtifact) {
        return { ok: false, error: 'artifact_not_found', reason: `Artifact ${newArtifactId} does not exist in the artifact store` };
      }
      if (newArtifact.validationStatus !== 'validated') {
        return { ok: false, error: 'artifact_not_validated', reason: `Artifact ${newArtifactId} has validationStatus '${newArtifact.validationStatus}', must be 'validated'` };
      }
      // A revision may be produced by a new task, but it must reference the
      // original artifact or its source principle.
      const originalArtifact = await piArtifactStore.getArtifactById(existing.artifactId);
      if (!originalArtifact) {
        return {
          ok: false,
          error: 'artifact_lineage_mismatch',
          reason: `Original artifact ${existing.artifactId} does not exist; revision lineage cannot be verified`,
        };
      }
      if (!isArtifactRevisionOf(newArtifact, originalArtifact)) {
        return {
          ok: false,
          error: 'artifact_lineage_mismatch',
          reason: `Artifact ${newArtifactId} does not reference ${originalArtifact.artifactId} or its source principle`,
        };
      }

      const editResult = await queue.edit({
        expectedNewArtifactDigest: input.expectedReview ? computeArtifactDigest(newArtifact) : undefined,
        expectedReview: input.expectedReview,
        approvalId,
        editedBy,
        newArtifactId,
        editReason,
        now: new Date().toISOString(),
      });
      if (!editResult.ok) {
        if (editResult.error === 'stale_review') return editResult;
        if (editResult.error === 'already_decided') {
          return { ok: false, error: 'already_decided', status: editResult.status };
        }
        return { ok: false, error: 'not_found' };
      }
      return { ok: true, record: editResult.record };
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  }

  /** Continue the same immutable Owner decision, never issue a new approval or replace a shadow. */
  private async resumeInitialMachineShadow(record: ApprovalRecord, options: {
    expectedReview?: ApprovalReviewGuard;
    targetHost?: PromptInjectionTargetHost;
    shadowOwnerDecision?: DispatchInput['shadowOwnerDecision'];
  }): Promise<ApproveWithActivationResult> {
    const { connection } = this.createReadContext();
    try {
      if (!sourceRuleOwnerReview.preserveRecordedDecision(connection, record.artifactId)) {
        return { ok: false, error: 'already_decided', status: record.status };
      }
    } finally { connection.close(); }
    const owner = options.shadowOwnerDecision;
    if (!owner || owner.ownerId !== record.decidedBy) {
      return { ok: false, error: 'owner_identity_required',
        reason: 'Only the Owner who approved this rule can continue its first observation.',
        nextAction: 'The existing approval has not changed.' };
    }
    const review = options.expectedReview;
    if (review?.artifactState !== 'present' || review.approvalId !== record.approvalId
      || review.artifactId !== record.artifactId || review.channel !== record.channel
      || !record.artifactDigest || review.artifactDigest !== record.artifactDigest) {
      return { ok: false, error: 'stale_review', reason: 'The approved rule is no longer the reviewed version.',
        nextAction: 'Reload the original approval. No new decision has been recorded.' };
    }
    const activation = await this.dispatchActivationAfterApproval(record, owner.ownerId, {
      shadowOwnerDecision: owner, resumeInitial: { assertedHost: options.targetHost },
    });
    if (activation.decision === 'activated' && activation.action === 'code_tool_hook_shadow_activate') {
      return { ok: true, record, activation };
    }
    return { ok: false, error: 'activation_failed', approvalRolledBack: false,
      reason: 'The original approval is saved. First observation could not start.',
      nextAction: 'Check the existing observation status. The system will not reopen a stopped rule.' };
  }

  private async dispatchActivationAfterApproval(
    existing: ApprovalRecord,
    decidedBy: string,
    replacement?: {
      supersedeActivationId?: string; supersedeArtifactId?: string;
      shadowOwnerDecision?: DispatchInput['shadowOwnerDecision'];
      resumeInitial?: { assertedHost?: PromptInjectionTargetHost };
      initialPrompt?: InitialPromptReceipt;
    },
  ): Promise<ActivationDecision> {
    const { connection } = this.createWriteContext();
    try {
      const piArtifactStore = new SqlitePIArtifactStore(connection);
      const artifactReadModel = {
        getArtifactById: async (id: string): Promise<PIArtifactSnapshot | null> => {
          const rec = await piArtifactStore.getArtifactById(id);
          if (!rec) return null;
          return {
            artifactId: rec.artifactId,
            artifactKind: rec.artifactKind,
            sourceTaskId: rec.sourceTaskId,
            sourcePrincipleId: rec.sourcePrincipleId,
            sourceRuleId: rec.sourceRuleId,
            lineageArtifactIds: rec.lineageArtifactIds,
            validationStatus: rec.validationStatus,
            contentJson: rec.contentJson,
            createdAt: rec.createdAt,
            updatedAt: rec.updatedAt,
          };
        },
      };
      const machineProof=(this.composeMachineRuleProof??createWorkspaceSourceRuleGovernance(this.workspaceDir))(connection);
      const recovery = replacement?.initialPrompt;
      const activationStateStore = new SqliteActivationStateStore(connection,machineProof?.machineSourceDecisionAuthority,
        recovery && existing.artifactDigest ? {artifactId:existing.artifactId,digest:existing.artifactDigest,
          stillEligible:()=>promptRecoveryEligible(this.workspaceDir,readInitialPromptReceipt({workspace:this.workspaceDir},connection,existing),recovery.principleId)} : undefined);
      const ledgerIdentity = sourceRuleOwnerReview.workspaceIdentity({
        workspaceDir: this.workspaceDir, connection,
        getArtifactById: artifactReadModel.getArtifactById,
        readVerifiedSourceRuleIdentity: this.readVerifiedSourceRuleIdentity,
        ...machineProof,
      });
      const approvalQueueStore = new SqliteApprovalQueueStore(connection, ledgerIdentity);
      // PRI-634-F R3 (SPEC P1-1): the Console resolves tool semantics through
      // the SAME workspace host-declaration resolver as the CLI — never guess
      // a host, never validate against the bare baseline. A code_tool_hook
      // approval whose provenance is unresolvable refuses BEFORE dispatch
      // (fail loud, same reason string as the CLI); e2e seed environments
      // must persist a host declaration like any real host would.
      const toolSemantics = resolveWorkspaceHostToolSemantics(this.workspaceDir);
      if (existing.channel === 'code_tool_hook' && !toolSemantics.ok) {
        return {
          decision: 'refused' as const,
          reason: toolSemantics.reason,
          nextAction: toolSemantics.nextAction,
          channel: existing.channel,
        };
      }
      // Wire all three MVP-Core writers, including RuleHostWriter for code_tool_hook.
      // This fixes the P0 breakpoint where code_tool_hook approvals could not activate.
      const dispatcher = new ActivationDispatcher(
        artifactReadModel,
        activationStateStore,
        {
          writers: [
            new PromptWriter(),
            new RuleHostWriter(),
            new DeferArchiveWriter(),
          ],
          approvalQueueStore,
          ledgerIdentity,
        },
      );

      // Use the formal ApprovalCompletionService (Contract B) instead of the
      // demo "approve → direct writer" pattern. The service validates approval
      // status, enforces idempotency, and dispatches with rolloutDecision='approved'.
      const completionService = new ApprovalCompletionService(
        approvalQueueStore,
        dispatcher,
        activationStateStore,
      );
      const completionResult = await completionService.completeApproval({
        approvalId: existing.approvalId,
        actor: { kind: 'human', userId: decidedBy },
        now: new Date().toISOString(),
        ...(replacement?.shadowOwnerDecision !== undefined ? { shadowOwnerDecision: {
          ...replacement.shadowOwnerDecision,
          ...(replacement.resumeInitial !== undefined && toolSemantics.ok ? {
            resumeInitialMachineShadow: { ...replacement.resumeInitial, declaredWorkspaceHosts: toolSemantics.hostKinds },
          } : {}),
        } } : {}),
        ...(replacement?.supersedeActivationId !== undefined
          ? { supersedeActivationId: replacement.supersedeActivationId, supersedeArtifactId: replacement.supersedeArtifactId, supersedeDecidedBy: decidedBy }
          : {}),
      });

      if (!completionResult.ok) {
        return {
          decision: 'refused' as const,
          reason: `approval_completion_failed: ${completionResult.reason}`,
          nextAction: completionResult.nextAction,
          channel: existing.channel,
          riskLevel: existing.riskLevel,
        };
      }

      return completionResult.decision;
    } catch (dispatchErr) {
      const dispatchMsg = errorMessage(dispatchErr);
      return {
        decision: 'refused' as const,
        reason: `activation_dispatch_failed: ${dispatchMsg}`,
        nextAction: 'check dispatcher writers and artifact store, then retry approval',
        channel: existing.channel,
        riskLevel: existing.riskLevel,
      };
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  }

  // eslint-disable-next-line @typescript-eslint/max-params -- preserve the existing model contract with an additive optional review guard
  async reject(approvalId: string, decidedBy: string, reason: string, expectedReview?: ApprovalReviewGuard): Promise<ChannelGuardedDecisionResult> {
    if (!stateDbExists(this.workspaceDir)) {
      return { ok: false, error: 'not_found' };
    }
    const reviewed = expectedReview ? await this.getApprovalDetail(approvalId) : null;
    const existing = expectedReview ? reviewed : await this.readSafeGetById(approvalId);
    if (!existing) return { ok: false, error: 'not_found' };
    if (expectedReview && !Value.Equal(reviewed?.review.expectedReview, expectedReview)) return { ok: false, error: 'stale_review', reason: 'The reviewed approval material changed.', nextAction: 'Reload this approval before deciding again.' };
    if (!MVP_PROVEN_CHANNELS.has(existing.channel)) {
      return { ok: false, error: 'unsupported_channel', channel: existing.channel };
    }
    const { queue, connection } = this.createWriteContext();
    try {
      return await queue.reject(approvalId, decidedBy, reason, expectedReview);
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  }

  /**
   * EP002-R4 follow-up: reopen a terminal approval so the Owner can decide
   * again in the Console. The concrete gap: an APPROVED activation was
   * deliberately deactivated (J4 revocation) and the Owner wants the
   * intervention back — but `approve` only acts on pending rows and dispatch
   * only re-enqueues (a no-op on the existing approved row), leaving the
   * standing approval unreachable from every production surface.
   *
   * The store's `resetToPending` (approved → pending, decision fields
   * cleared) is the existing single-writer mechanism — this method just
   * exposes it. INV-04 (authorization is temporal) is preserved: reopening
   * does NOT re-activate anything; the Owner must make a fresh Console
   * approve decision, which re-dispatches through the full verified chain.
   */
  async reopenApproval(approvalId: string): Promise<ReopenApprovalResult> {
    if (!stateDbExists(this.workspaceDir)) {
      return { ok: false, error: 'not_found' };
    }
    const existing = await this.readSafeGetById(approvalId);
    if (!existing) return { ok: false, error: 'not_found' };
    if (!MVP_PROVEN_CHANNELS.has(existing.channel)) {
      return { ok: false, error: 'unsupported_channel', channel: existing.channel };
    }
    if (existing.status === 'pending') {
      // Already actionable — nothing to reopen. Not an error from the
      // Owner's point of view: the approval is ready for a fresh decision.
      return { ok: true, record: existing, alreadyPending: true };
    }
    const { queue, connection } = this.createWriteContext();
    try {
      const result = await queue.resetToPending(approvalId);
      if (!result.ok) {
        if (result.error === 'not_found') return { ok: false, error: 'not_found' };
        return { ok: false, error: 'not_reopenable', status: existing.status };
      }
      const reopened = await this.readSafeGetById(approvalId);
      if (!reopened) return { ok: false, error: 'not_found' };
      return { ok: true, record: reopened, alreadyPending: false };
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  }

  /** Returns null when the approvals table does not exist. */
  private async readSafeGetById(approvalId: string): Promise<ApprovalRecord | null> {
    const { queue, connection } = this.createReadContext();
    try {
      return await queue.getById(approvalId);
    } catch (err) {
      if (isMissingTableError(err)) return null;
      throw err;
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  }

  /** Returns null when the approvals table does not exist. */
  private async readSafeList(filter?: ApprovalListFilter): Promise<ApprovalRecord[] | null> {
    const { queue, connection } = this.createReadContext();
    try {
      return await queue.listAll({ status: filter?.status, channel: filter?.channel });
    } catch (err) {
      if (isMissingTableError(err)) return null;
      throw err;
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  }

  /**
   * PD_PROMPT_CAPACITY_V1 R-B3: Owner-initiated "modify to injectable version"
   * entry on a LIVE prompt activation. Produces a NEW artifact version (the
   * old approved artifact stays immutable), re-validates through the real
   * scribe content contract, enqueues a NORMAL pending approval for it (the
   * Owner reviews the diff + intent fields on the focus page and approves —
   * the approve path then performs the atomic replacement). Duplicate requests
   * are idempotent: an existing pending revision approval is returned as-is.
   */
  async proposePromptRevision(input: {
    activationId: string;
    statement: string;
    editedBy: string;
    targetHost?: PromptInjectionTargetHost;
  }): Promise<ProposePromptRevisionResult> {
    if (!stateDbExists(this.workspaceDir)) {
      return { ok: false, error: 'not_found' };
    }
    const now = new Date().toISOString();
    const { connection } = this.createWriteContext();
    try {
      const activationStore = new SqliteActivationStateStore(connection);
      const artifactStore = new SqlitePIArtifactStore(connection);
      const livePrompt = (await activationStore.listPromptActivations())
        .find((activation) => activation.activationId === input.activationId && activation.deactivatedAt === null);
      if (!livePrompt) {
        return { ok: false, error: 'activation_not_live_prompt', activationId: input.activationId };
      }
      const oldArtifact = await artifactStore.getArtifactById(livePrompt.artifactId);
      if (!oldArtifact) {
        return { ok: false, error: 'artifact_unavailable', artifactId: livePrompt.artifactId };
      }
      const oldSnapshot: PIArtifactSnapshot = {
        artifactId: oldArtifact.artifactId,
        artifactKind: oldArtifact.artifactKind,
        sourceTaskId: oldArtifact.sourceTaskId,
        ...(oldArtifact.sourcePrincipleId !== null && oldArtifact.sourcePrincipleId !== undefined ? { sourcePrincipleId: oldArtifact.sourcePrincipleId } : {}),
        ...(oldArtifact.sourceRuleId !== null && oldArtifact.sourceRuleId !== undefined ? { sourceRuleId: oldArtifact.sourceRuleId } : {}),
        lineageArtifactIds: oldArtifact.lineageArtifactIds,
        validationStatus: oldArtifact.validationStatus,
        contentJson: oldArtifact.contentJson,
        createdAt: oldArtifact.createdAt,
        updatedAt: oldArtifact.updatedAt,
      };

      // Idempotency: a PENDING approval for another artifact version of this
      // same principle already exists → return it (no second artifact, no
      // second approval). Rejected/approved history does not block a new try.
      const queueStore = new SqliteApprovalQueueStore(connection);
      const pendingApprovals = (await new ApprovalQueue(queueStore).listAll({ status: 'pending', channel: 'prompt' }));
      for (const pending of pendingApprovals) {
        if (pending.artifactId === oldSnapshot.artifactId) continue;
        const pendingArtifact = await artifactStore.getArtifactById(pending.artifactId);
        if (!pendingArtifact) continue;
        const pendingSnapshot: PIArtifactSnapshot = {
          artifactId: pendingArtifact.artifactId,
          artifactKind: pendingArtifact.artifactKind,
          sourceTaskId: pendingArtifact.sourceTaskId,
          ...(pendingArtifact.sourcePrincipleId !== null && pendingArtifact.sourcePrincipleId !== undefined ? { sourcePrincipleId: pendingArtifact.sourcePrincipleId } : {}),
          ...(pendingArtifact.sourceRuleId !== null && pendingArtifact.sourceRuleId !== undefined ? { sourceRuleId: pendingArtifact.sourceRuleId } : {}),
          lineageArtifactIds: pendingArtifact.lineageArtifactIds,
          validationStatus: pendingArtifact.validationStatus,
          contentJson: pendingArtifact.contentJson,
          createdAt: pendingArtifact.createdAt,
          updatedAt: pendingArtifact.updatedAt,
        };
        if (isArtifactRevisionOf(pendingSnapshot, oldSnapshot)) {
          return {
            ok: true,
            alreadyPending: true,
            newArtifactId: pending.artifactId,
            approvalId: pending.approvalId,
            supersededActivationId: livePrompt.activationId,
            oldStatement: '',
            newStatement: '',
            title: '',
            diff: { note: 'a pending revision approval already exists for this principle' },
          };
        }
      }

      // Build + validate the new version through the REAL content contract.
      const build = await buildOwnerRevisionArtifact({
        oldArtifact: oldSnapshot,
        newStatement: input.statement,
        editedBy: input.editedBy,
        now,
      });
      if (!build.ok) {
        return { ok: false, error: 'revision_validation_failed', reason: build.error, nextAction: build.nextAction };
      }
      await artifactStore.upsertArtifact({
        artifactId: build.draft.artifactId,
        artifactKind: 'principle',
        sourceTaskId: build.draft.sourceTaskId,
        ...(build.draft.sourcePrincipleId !== undefined ? { sourcePrincipleId: build.draft.sourcePrincipleId } : {}),
        sourceRuleId: undefined,
        lineageArtifactIds: build.draft.lineageArtifactIds,
        validationStatus: 'pending',
        contentJson: build.draft.contentJson,
        createdAt: now,
        updatedAt: now,
      });
      const validated = await artifactStore.updateValidationStatus(build.draft.artifactId, 'validated');
      if (!validated) {
        return { ok: false, error: 'revision_validation_failed', reason: 'updateValidationStatus returned false', nextAction: 'check pi_artifacts store integrity' };
      }

      // Enqueue the NORMAL approval through the dispatcher (identity gate +
      // writer canActivate — same authority as every other prompt approval).
      const dispatcher = new ActivationDispatcher(
        {
          getArtifactById: async (id: string): Promise<PIArtifactSnapshot | null> => {
            const rec = await artifactStore.getArtifactById(id);
            if (!rec) return null;
            return {
              artifactId: rec.artifactId,
              artifactKind: rec.artifactKind,
              sourceTaskId: rec.sourceTaskId,
              ...(rec.sourcePrincipleId !== null && rec.sourcePrincipleId !== undefined ? { sourcePrincipleId: rec.sourcePrincipleId } : {}),
              ...(rec.sourceRuleId !== null && rec.sourceRuleId !== undefined ? { sourceRuleId: rec.sourceRuleId } : {}),
              lineageArtifactIds: rec.lineageArtifactIds,
              validationStatus: rec.validationStatus,
              contentJson: rec.contentJson,
              createdAt: rec.createdAt,
              updatedAt: rec.updatedAt,
            };
          },
        },
        activationStore,
        {
          writers: [new PromptWriter()],
          approvalQueueStore: queueStore,
          ledgerIdentity: {
            getCandidateKind: (candidateId: string): unknown => {
              const row: unknown = connection.getDb().prepare('SELECT recommendation_kind FROM principle_candidates WHERE candidate_id = ?').get(candidateId);
              return row !== null && typeof row === 'object' && Object.hasOwn(row, 'recommendation_kind') ? Reflect.get(row, 'recommendation_kind') : undefined;
            },
            ledger: new PrincipleTreeLedgerAdapter({ stateDir: `${this.workspaceDir}/.state` }),
            getArtifactById: async (id: string) => {
              const rec = await artifactStore.getArtifactById(id);
              return rec
                ? {
                  artifactId: rec.artifactId,
                  artifactKind: rec.artifactKind,
                  sourceTaskId: rec.sourceTaskId,
                  ...(rec.sourcePrincipleId !== null && rec.sourcePrincipleId !== undefined ? { sourcePrincipleId: rec.sourcePrincipleId } : {}),
                  ...(rec.sourceRuleId !== null && rec.sourceRuleId !== undefined ? { sourceRuleId: rec.sourceRuleId } : {}),
                  lineageArtifactIds: rec.lineageArtifactIds,
                  validationStatus: rec.validationStatus,
                  contentJson: rec.contentJson,
                  createdAt: rec.createdAt,
                  updatedAt: rec.updatedAt,
                }
                : null;
            },
          },
        },
      );
      const enqueued = await dispatcher.dispatch({
        artifactId: build.draft.artifactId,
        channel: 'prompt',
        rolloutDecision: 'require_approval',
        actor: { kind: 'human', userId: input.editedBy },
        now,
        confirm: true,
      });
      if (enqueued.decision !== 'queued_for_approval') {
        // rc-9: the artifact stays (pending approval never happened); report why.
        const reason = 'reason' in enqueued ? enqueued.reason : enqueued.decision;
        return { ok: false, error: 'revision_enqueue_failed', reason: String(reason), nextAction: 'check the ledger membership of this principle, then retry' };
      }

      // Route-aware capacity prediction for the NEW statement (review aid).
      let deliverability: Awaited<ReturnType<typeof checkPromptArtifactDeliverabilityById>> | undefined;
      try {
        deliverability = await checkPromptArtifactDeliverabilityById({
          workspaceDir: this.workspaceDir,
          artifactId: build.draft.artifactId,
          ...(input.targetHost !== undefined ? { targetHost: input.targetHost } : {}),
        });
      } catch {
        deliverability = undefined;
      }

      return {
        ok: true,
        alreadyPending: false,
        newArtifactId: build.draft.artifactId,
        approvalId: enqueued.approvalId,
        supersededActivationId: livePrompt.activationId,
        oldStatement: build.oldStatement,
        newStatement: input.statement.trim(),
        title: build.title,
        diff: {
          intentContract: build.intentContract,
        },
        ...(deliverability !== undefined ? { deliverability } : {}),
      };
    } finally {
      try { connection.close(); } catch { /* best-effort */ }
    }
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this -- lifecycle interface; connections are request-scoped
  dispose(): void {
    // Connections are opened and closed per-request; no persistent state.
  }
}
