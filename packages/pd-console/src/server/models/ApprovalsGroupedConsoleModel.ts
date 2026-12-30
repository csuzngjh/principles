import { listInitialPromptReceiptKeys, readInitialPromptReceipt, promptRecoveryEligible } from './initial-prompt-recovery.js';
import {
  SqliteConnection,
  SqliteApprovalQueueStore,
  SqlitePIArtifactStore,
  ApprovalQueue,
  RUNTIME_PRINCIPLE_BUDGET,
  detectPromptReplacementTarget,
  computeArtifactDigest,
  SqliteActivationStateStore,
  readStrategicConflictView,
} from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import {
  checkPromptArtifactDeliverability,
  hostRotationCapability,
  operatorDeclaredBudgetResolution,
  resolveLivePromptInjectionProjection,
  RUNTIME_BUDGET_OBSERVATION_STALE_REASON,
  runtimeBudgetObservationToResolution,
  selectConsoleRuntimeBudgetFacts,
  type PromptInjectionTargetHost,
} from '@principles/host-runtime';
import { PROMPT_BUDGET_HOST_KINDS } from '@principles/core/runtime';
import { loadLedger } from '@principles/core/principle-tree-ledger';
import { renderRulePolicyCard, rulePolicyCardHostFromArtifact, validateRulePolicyArtifactContent } from '@principles/core/runtime/internalization/rule-policy-gate';
import { rulePolicyGenerationWarningsFromArtifact } from './rule-policy-generation-warnings.js';
import type { ApprovalRecord, PIArtifactRecord, StrategicConflictView } from '@principles/core/runtime';
import { loadPdConfig, getPrinciplesOutputLanguage } from '../config/pd-config-store.js';
import { errorMessage } from '../utils/response.js';
import {
  createArtifactPrincipleResolutionDeps,
} from './artifact-principle-resolver.js';
import { resolveLedgerPrincipleId } from './principle-id-resolution.js';
import type { PromptInjectionBudgetStatus } from '../../shared/prompt-injection-contract.js';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Type guard: non-null object (not array). Replaces `as Record<string, unknown>` assertions. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseContent(contentJson: string): unknown {
  try { return JSON.parse(contentJson); } catch { return null; }
}

function readStatement(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (isRecord(value.principleDraft) && typeof value.principleDraft.statement === 'string') return value.principleDraft.statement;
  return typeof value.text === 'string' ? value.text : null;
}

export type ApprovalApproveBlockCode =
  | 'identity_unresolved'
  | 'artifact_unavailable'
  | 'budget_exceeded'
  | 'route_unconfirmed'
  | 'authority_unreadable'
  | 'content_unconfirmed'
  /**
   * SIA v1.2 (TECH §8.3/§8.5): a CONFIRMED strategic conflict has no effective
   * resolution for this exact contract. Computed by the SAME server function
   * `SqliteApprovalStore.approve()` runs, so the card can never promise an
   * approval the write path refuses.
   */
  | 'strategic_conflict_unconfirmed'
  /**
   * PRI-1238: the gate's specific refusal codes for boundary conflicts
   * (non-negotiables / stop-escalation → `owner_boundary_conflict`) and
   * core-principle conflicts (`core_principle_conflict`). Surfaced from the
   * strategic view's own blockCode so the Owner copy names the real fence;
   * neither can be lifted by a confirm_drift decision.
   */
  | 'owner_boundary_conflict'
  | 'core_principle_conflict';

export interface ApprovalApproveBlock {
  code: ApprovalApproveBlockCode;
  /** Machine-readable server reason (technical details; not the card copy). */
  reason: string;
  /** The server precheck's executable next step. */
  nextAction: string;
}

export interface ApprovalGroup {
  principleId: string;
  principleTitle: string;
  /** Human-readable description extracted from the first record's artifact contentJson.
   *  Wave 7: replaces raw fake principleId as card title so Owner can actually
   *  review the candidate content instead of staring at an internal ID. */
  candidateDescription?: string;
  status: 'pending' | 'approved' | 'rejected';
  /**
   * PR-1894: whether this candidate's own serialized prompt entry fits the
   * injection budget on its own. `false` means the entry is oversized, so fair
   * rotation can NEVER inject it — the pre-approval badge must not promise it
   * will come around. Computed server-side with the production serializer
   * (the client has no access to the escaped, serialized size).
   * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: `true` now means "fits within the
   * supported budget range" — see `promptBudgetTierFit` for whether that is
   * unconditional (fits every tier) or model-dependent.
   */
  fitsPromptBudget?: boolean;
  /**
   * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6.3: honest tier classification of
   * the candidate's own serialized entry against the supported
   * [min, max] budget range. `model_dependent` = fits only on
   * larger-context models — the badge must qualify rotation promises, not
   * promise unconditionally. `unconfirmed` mirrors the precheck's honest
   * unknown.
   */
  promptBudgetTierFit?: 'fits_all_tiers' | 'model_dependent' | 'exceeds_max_tier' | 'unconfirmed';
  revisionReviewUnavailable?: boolean;
  revisionReview?: { artifactId: string; artifactDigest: string; oldStatement: string; newStatement: string; intentFields: Record<string, string> };
  /**
   * PRI-940: the pinned artifact no longer exists in pi_artifacts (typically
   * superseded by a newer scribe revision). There is no contentJson, so
   * `candidateDescription` is unavailable and `principleTitle` degrades to the
   * synthesized `unlinked:<artifactId>` grouping key — a machine id that must
   * never be rendered as a title. Absent when the artifact is readable. rc-9:
   * the UI shows a visible degradation note instead of going silently blank.
   */
  artifactUnavailable?: boolean;
  records: {
    id: string;
    artifactId: string;
    channel: string;
    createdAt: string;
    /**
     * Why THIS record cannot be approved from the review card right now. The
     * server's approve precheck refuses the same conditions, so the card must
     * not offer a button whose only outcome is a failure. Absent when approval
     * is available. Computed per artifact: a group can hold several pending
     * records, and a block proved for one of them must never fence its
     * siblings. Rejecting stays legal — that is the Owner's exit for a record
     * that can never be approved (the history is kept, not hidden).
     */
    initialPromptPending?: true;
    approveBlock?: ApprovalApproveBlock;
    /**
     * This record's own revision review is incomplete (the group flag also
     * covers the multi-pending ambiguity, so readers must not use it to block
     * an intact sibling approval).
     */
    revisionReviewUnavailable?: boolean;
    /**
     * SIA v1.2: the strategic assessment carried by THIS record's V2 contract
     * (relevance / conflictStatus / conflict targets) plus whether a confirmed
     * conflict is effectively resolved. Absent for V1 artifacts. Read-only
     * projection of the same predicate the approval write path enforces.
     *
     * REVIEW FIX (PR #2652 P1-5): the verdict is per-approval, never per-group.
     * Two pending artifacts in one candidate group can have different conflict
     * states; a group-level copy fenced the sibling with the first artifact's
     * verdict.
     */
    strategicConflict?: StrategicConflictView;
  }[];
}

export interface ApprovalsGroupedResponse {
  groups: ApprovalGroup[];
  generatedAt: string;
  /** Present when data is degraded/missing rather than genuinely empty */
  note?: string;
  /** PRI-908: prompt-channel injection budget status for the pre-approval forecast. */
  promptInjection?: PromptInjectionBudgetStatus;
}

function isMissingTableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes('no such table');
}

/**
 * Wave 7: Extract a human-readable description from a PIArtifact's contentJson.
 *
 * The artifact kinds have different contentJson shapes �?this function unifies
 * them into a single description string the Owner can actually read to make a
 * review decision, instead of staring at a fabricated principleId.
 *
 * Supported shapes:
 * - rule_policy:    RulePolicyV2 P-8 card renderer
 * - principle/demo: contentJson.text
 * - scribe:         contentJson.principleDraft.title + .statement
 * - philosopher:    contentJson.principleCandidate.title
 * - dreamer:        contentJson.candidates[0].betterDecision
 *
 * Returns null if no readable description can be extracted.
 */
function extractCandidateDescription(contentJson: string, locale: 'zh-CN' | 'en' = 'zh-CN'): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const obj = parsed;

  // RulePolicy artifact: use the same P-8 card renderer as evaluator review.
  const policy = validateRulePolicyArtifactContent(obj);
  if (policy.ok) {
    const card = renderRulePolicyCard(policy.content.rulePolicy, policy.content.rulePolicy.suggestedEnforcement, rulePolicyCardHostFromArtifact(policy.content), locale, rulePolicyGenerationWarningsFromArtifact(policy.content, locale));
    return `${card.title} — ${card.summary}`;
  }

  // principle artifact (demo shape): text field
  if (typeof obj.text === 'string' && obj.text.trim().length > 0) return obj.text.trim();

  // scribe artifact: principleDraft.title + .statement
  if (isRecord(obj.principleDraft)) {
    const draft = obj.principleDraft;
    const title = typeof draft.title === 'string' ? draft.title.trim() : '';
    const statement = typeof draft.statement === 'string' ? draft.statement.trim() : '';
    if (title && statement) return `${title} — ${statement}`;
    if (title) return title;
    if (statement) return statement;
  }

  // philosopher artifact: principleCandidate.title
  if (isRecord(obj.principleCandidate)) {
    const cand = obj.principleCandidate;
    if (typeof cand.title === 'string' && cand.title.trim().length > 0) return cand.title.trim();
  }

  // dreamer artifact: candidates[0].betterDecision
  if (Array.isArray(obj.candidates) && obj.candidates.length > 0) {
    const [first] = obj.candidates;
    if (isRecord(first)) {
      const c = first;
      if (typeof c.betterDecision === 'string' && c.betterDecision.trim().length > 0) {
        return c.betterDecision.trim();
      }
    }
  }

  return null;
}

/**
 * PR-1894 → PD_PROMPT_CAPACITY_V1 R-A2 → SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001:
 * classify this candidate's own prompt entry against the SUPPORTED budget
 * range (not one fixed number — approval time cannot know the executing
 * model).
 *
 * The judgment comes from the ONE shared host-runtime precheck
 * (`checkPromptArtifactDeliverability`): the REAL resolved principle id (not a
 * fixed 36-char UUID allowance — a title-derived id can only be longer), the
 * effective route's own serializer (list entry vs full directive render incl.
 * the self-report footer), and an honest `unconfirmed` verdict when the route
 * or the artifact content cannot be confirmed. `unconfirmed` is also the
 * conservative answer when the precheck itself fails — an unknown size must
 * never become a rotation promise (rc-9).
 */
/**
 * Map the precheck's honest verdict onto the review card's "cannot approve"
 * signal. `deliverable` and `model_dependent` are approvable; everything else
 * is refused by the approve precheck, so the card must not offer the action.
 * The code only selects owner-facing copy — the raw reason and nextAction ride
 * along for the technical-details layer.
 */
function approveBlockFromDeliverability(
  deliverability: Awaited<ReturnType<typeof checkPromptArtifactDeliverability>>,
): ApprovalApproveBlock | undefined {
  if (deliverability.status === 'deliverable' || deliverability.status === 'model_dependent') return undefined;
  if (deliverability.status === 'undeliverable') {
    return { code: 'budget_exceeded', reason: deliverability.reason, nextAction: deliverability.nextAction };
  }
  const { reason } = deliverability;
  if (deliverability.perHost && deliverability.perHost.length > 0
    && deliverability.perHost.every((entry) => entry.tierFit === 'exceeds_max_tier')) {
    return { code: 'budget_exceeded', reason, nextAction: deliverability.nextAction };
  }
  if (reason.startsWith('route_unconfirmed')) {
    return { code: 'route_unconfirmed', reason, nextAction: deliverability.nextAction };
  }
  if (reason.includes('artifact_unavailable')) {
    return { code: 'artifact_unavailable', reason, nextAction: deliverability.nextAction };
  }
  // A readable-store / unreadable-ledger failure is TRANSIENT: the identity may
  // resolve after repair. Telling the Owner "this can never be approved" would
  // be false and would push them to reject real history.
  if (reason.includes('ledger_unavailable')) {
    return { code: 'authority_unreadable', reason, nextAction: deliverability.nextAction };
  }
  if (reason.includes('artifact_missing_principle_id') || reason.includes('artifact_content_unresolved')) {
    return { code: 'identity_unresolved', reason, nextAction: deliverability.nextAction };
  }
  if (reason.includes('authority') || reason.includes('read_failed')) {
    return { code: 'authority_unreadable', reason, nextAction: deliverability.nextAction };
  }
  return { code: 'content_unconfirmed', reason, nextAction: deliverability.nextAction };
}

async function candidatePromptBudgetForecast(input: {
  workspaceDir: string;
  artifact: PIArtifactRecord | null;
  resolvedPrincipleId: string | null;
  /** Resolution failure reason when the ledger identity could not be named. */
  identityUnresolvedReason?: string;
  targetHost?: PromptInjectionTargetHost;
}): Promise<{
  tierFit: NonNullable<ApprovalGroup['promptBudgetTierFit']>;
  block?: ApprovalApproveBlock;
}> {
  const { workspaceDir, artifact, resolvedPrincipleId, identityUnresolvedReason, targetHost } = input;
  const deliverability = await checkPromptArtifactDeliverability({
    workspaceDir,
    targetHost,
    // The review card's approve button runs the owner-authority precheck, so
    // the forecast must measure the SAME post-approval entry. Measuring the
    // pre-decision default here could promise an approval gate that then
    // refuses (or vice versa) at the boundary.
    authority: 'owner',
    artifact: artifact
      ? {
        artifactId: artifact.artifactId,
        artifactKind: artifact.artifactKind,
        contentJson: artifact.contentJson,
        validationStatus: artifact.validationStatus,
        ...(artifact.sourcePrincipleId !== null ? { sourcePrincipleId: artifact.sourcePrincipleId } : {}),
        // Legacy scribe artifacts were written before the identity column was
        // stamped. Their real identity is the ledger principle reachable
        // through the candidate lineage — the same authority the activation
        // dispatcher uses. Passing it keeps this precheck from refusing a
        // record that would activate successfully.
        ...(resolvedPrincipleId !== null ? { resolvedPrincipleId } : {}),
      }
      : null,
  });
  // Route/artifact unconfirmed: aggregate the per-host tier verdicts
  // MONOTONICALLY. The list route bills ~700 fewer chars than the shared
  // route for the same entry (fixed wrapper delta), so "shared exceeds but
  // list does not" is REACHABLE. Collapsing that to exceeds_max_tier would
  // tell an OpenClaw owner their entry can never inject when a large-window
  // list-route host could carry it. Only when EVERY applicable host exceeds
  // is "oversized everywhere" true; any disagreement leaves the honest
  // model_dependent. Without per-host facts, do not promise at all.
  const tierFit = deliverability.status === 'deliverable'
    ? 'fits_all_tiers'
    : deliverability.status === 'model_dependent'
      ? 'model_dependent'
      : deliverability.status === 'undeliverable'
        ? 'exceeds_max_tier'
        : (deliverability.perHost && deliverability.perHost.length > 0
          ? (deliverability.perHost.every((entry) => entry.tierFit === 'exceeds_max_tier')
            ? 'exceeds_max_tier'
            : deliverability.perHost.every((entry) => entry.tierFit === 'fits_all_tiers')
              ? 'fits_all_tiers'
              : 'model_dependent')
          : 'unconfirmed');
  const block = approveBlockFromDeliverability(deliverability);
  // A prompt approval is only executable when the activation boundary can
  // name its ledger principle. `resolvedPrincipleId === null` means the direct
  // column already failed ledger membership AND the candidate lineage is
  // unresolved, so activation would refuse even if the deliverability precheck
  // accepted the stale column. Surface the identity failure as the block.
  if (artifact !== null && resolvedPrincipleId === null) {
    // An UNREADABLE ledger is not data drift: the identity may resolve after
    // the ledger is repaired, so the honest verdict is "refresh later", not the
    // permanent "never approvable" copy reserved for genuinely unlinked rows.
    if (identityUnresolvedReason?.includes('ledger_unavailable') === true) {
      return {
        tierFit,
        block: {
          code: 'authority_unreadable',
          reason: identityUnresolvedReason,
          nextAction: 'repair the principle ledger readability, then reload this page',
        },
      };
    }
    return {
      tierFit,
      block: {
        code: 'identity_unresolved',
        reason: identityUnresolvedReason ?? 'artifact has no ledger-valid identity (direct column not in ledger, candidate lineage unresolved)',
        nextAction: 'repair this material\'s source identity or reject the approval',
      },
    };
  }
  return { tierFit, ...(block !== undefined ? { block } : {}) };
}

export class ApprovalsGroupedConsoleModel {
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
  }

  async getApprovalsGrouped(targetHost?: PromptInjectionTargetHost): Promise<ApprovalsGroupedResponse> {
    const stateDbPath = resolveStateDbPath(this.workspaceDir);
    if (!fs.existsSync(stateDbPath)) {
      return { groups: [], generatedAt: new Date().toISOString(), note: 'state.db not found — workspace may not be initialized' };
    }

    const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    try {
      const store = new SqliteApprovalQueueStore(conn);
      const queue = new ApprovalQueue(store);
      const artifactStore = new SqlitePIArtifactStore(conn);

      let allApprovals: ApprovalRecord[];
      try {
        allApprovals = await queue.listAll();
      } catch (err) {
        if (isMissingTableError(err)) {
          return { groups: [], generatedAt: new Date().toISOString(), note: 'approval table not found — workspace may not be initialized' };
        }
        throw err;
      }

      // Build artifactId �?sourcePrincipleId map AND artifactId �?candidateDescription map.
      // Wave 7: candidateDescription lets FocusPage show human-readable content
      // instead of a fabricated principleId.
      //
      // PRI-768 v5 follow-up (F3): sourcePrincipleId is null for most scribe
      // artifacts, which used to collapse every group to `unlinked:<id>` and
      // dead-end the owner decision UI. When the column is missing, fall back
      // to the shared lineage resolver (scribe �?dreamer seed �?candidateId �?      // ledger derivedFromPainIds) so groups bind to the REAL ledger id.
      const artifactPrincipleMap = new Map<string, string | null>();
      const artifactDescriptionMap = new Map<string, string | null>();
      // PR-1894: per-artifact "does this entry fit the budget alone" fact, so
      // the pre-approval badge never promises rotation for an entry that is
      // oversized (rotation cannot rescue a per-entry overflow).
      const artifactFitsBudgetMap = new Map<string, NonNullable<ApprovalGroup['promptBudgetTierFit']>>();
      const artifactApproveBlockMap = new Map<string, ApprovalApproveBlock>();
      const revisionReviewUnavailable = new Set<string>();
      const revisionReviews = new Map<string, NonNullable<ApprovalGroup['revisionReview']>>();
      // PRI-940: which approval artifacts are MISSING from the store (superseded
      // or pruned) — those cards have no contentJson, so the UI must degrade
      // visibly instead of rendering the `unlinked:` machine id as a title.
      const artifactUnavailableMap = new Map<string, boolean>();
      // SIA v1.2: per-artifact strategic assessment computed read-only with the
      // SAME server predicate the approval write path enforces (TECH §8.5).
      const artifactStrategicMap = new Map<string, StrategicConflictView>();
      const stateDir = path.join(this.workspaceDir, '.state');
      const outputLanguage = getPrinciplesOutputLanguage(this.workspaceDir);
      const keys = listInitialPromptReceiptKeys(this.workspaceDir);
      const initialReceipts = new Map(allApprovals.map(item=>[item.approvalId, keys.size ? readInitialPromptReceipt({workspace:this.workspaceDir,keys},conn,item) : undefined]));
      const recoveryArtifacts = new Set(allApprovals.filter(item => initialReceipts.get(item.approvalId)).map(item => item.artifactId));
      const recoveryDigests = new Map<string,string>();
      const resolutionDeps = createArtifactPrincipleResolutionDeps(conn, artifactStore, this.workspaceDir);
      for (const approval of allApprovals) {
        if (!artifactPrincipleMap.has(approval.artifactId)) {
          try {
            const artifact: PIArtifactRecord | null = await artifactStore.getArtifactById(approval.artifactId);
            // Keep the resolution STATUS, not just the id: an unreadable ledger
            // and a genuinely unlinked artifact have the same null id but must
            // not share the same Owner-facing verdict.
            const resolution = artifact ? await resolveLedgerPrincipleId(artifact, resolutionDeps) : null;
            const mappedId = resolution?.status === 'resolved' ? resolution.principleId : null;
            if (artifact && recoveryArtifacts.has(artifact.artifactId)) recoveryDigests.set(artifact.artifactId,computeArtifactDigest(artifact));
            const identityUnresolvedReason = resolution?.status === 'unresolved' ? resolution.reason : undefined;
            artifactPrincipleMap.set(approval.artifactId, mappedId);
            if (artifact?.contentJson) {
              artifactDescriptionMap.set(approval.artifactId, extractCandidateDescription(artifact.contentJson, outputLanguage.ok ? outputLanguage.outputLanguage : 'zh-CN'));
            } else {
              artifactDescriptionMap.set(approval.artifactId, null);
            }
            if (artifact !== null) {
              artifactStrategicMap.set(approval.artifactId, readStrategicConflictView({
                db: conn.getDb(),
                artifactId: artifact.artifactId,
                contentJson: artifact.contentJson,
                artifactDigest: computeArtifactDigest(artifact),
              }));
            }
            if (artifact?.artifactKind === 'principle' && approval.channel === 'prompt' && approval.status === 'pending') {
              const detection = await detectPromptReplacementTarget({
                approvalArtifactId: artifact.artifactId,
                getArtifactById: (id) => artifactStore.getArtifactById(id),
                listPromptActivations: () => new SqliteActivationStateStore(conn).listPromptActivations(),
                listReplacementSupersedeActivationIds: () => new SqliteActivationStateStore(conn).listPromptReplacementSupersedeActivationIds(),
              });
              const current = parseContent(artifact.contentJson);
              const newStatement = readStatement(current);
              if (isRecord(current) && newStatement !== null) {
                for (const parentId of detection.ok && detection.target ? [detection.target.supersededArtifactId] : []) {
                  const prior = await artifactStore.getArtifactById(parentId);
                  if (prior?.artifactKind !== 'principle') continue;
                  const parent = parseContent(prior.contentJson);
                  const oldStatement = readStatement(parent);
                  if (oldStatement === null) continue;
                  const intentFields: Record<string, string> = {};
                  if (isRecord(current.intentContract)) {
                    for (const key of ['ownerIntent', 'targetBehavior', 'forbiddenBehavior', 'evidenceSource', 'validationExpectation']) {
                      const value = current.intentContract[key];
                      if (typeof value === 'string') intentFields[key] = value;
                    }
                  }
                  revisionReviews.set(artifact.artifactId, { artifactId: artifact.artifactId, artifactDigest: computeArtifactDigest(artifact), oldStatement, newStatement, intentFields });
                  break;
                }
              }
              if (!detection.ok || (detection.target !== null && !revisionReviews.has(artifact.artifactId))) revisionReviewUnavailable.add(artifact.artifactId);
            }
            const forecast = await candidatePromptBudgetForecast({
              workspaceDir: this.workspaceDir,
              artifact,
              resolvedPrincipleId: mappedId,
              ...(identityUnresolvedReason !== undefined ? { identityUnresolvedReason } : {}),
              targetHost,
            });
            artifactFitsBudgetMap.set(approval.artifactId, forecast.tierFit);
            if (forecast.block !== undefined) artifactApproveBlockMap.set(approval.artifactId, forecast.block);
            artifactUnavailableMap.set(approval.artifactId, artifact === null);
          } catch (err) {
            if (isMissingTableError(err)) {
              artifactPrincipleMap.set(approval.artifactId, null);
              artifactDescriptionMap.set(approval.artifactId, null);
              artifactFitsBudgetMap.set(approval.artifactId, 'unconfirmed');
              artifactApproveBlockMap.set(approval.artifactId, {
                code: 'artifact_unavailable',
                reason: 'approval_artifact_store_unreadable',
                nextAction: 'check the workspace .pd/state.db readability, then reload',
              });
              artifactUnavailableMap.set(approval.artifactId, true);
            } else {
              throw err;
            }
          }
        }
      }

      // Load ledger for principle titles
      let principleTitles = new Map<string, string>();
      try {
        const ledger = loadLedger(stateDir);
        for (const [id, principle] of Object.entries(ledger.tree.principles)) {
          principleTitles.set(id, principle.text);
        }
      } catch {
        // Ledger not available �?will fall back to principleId
      }

      // Group by principleId (null �?"unlinked")
      const groupMap = new Map<string, {
        id: string;
        artifactId: string;
        channel: string;
        createdAt: string;
        status: 'pending' | 'approved' | 'rejected';
        initialPromptPending?: true;
        approveBlock?: ApprovalApproveBlock;
        revisionReviewUnavailable?: boolean;
      }[]>();

      for (const approval of allApprovals) {
        const mappedPrincipleId = artifactPrincipleMap.get(approval.artifactId);
        const principleId = mappedPrincipleId ?? `unlinked:${approval.artifactId}`;

        if (!groupMap.has(principleId)) {
          groupMap.set(principleId, []);
        }
        const records = groupMap.get(principleId);
        if (!records) continue;

        // Only a pending PROMPT record uses the prompt precheck; a rule or
        // archive record is not gated by prompt deliverability. Approved /
        // rejected records are history and must not be retro-labelled.
        // The verdict is attached to the RECORD that was measured: a sibling
        // pending record in the same group must not inherit this fence.
        // SIA v1.2: a confirmed-but-unresolved strategic conflict blocks ANY
        // channel — the server refuses the write on every approval channel.
        // REVIEW FIX (PR #2652 P1-5): this verdict belongs to THIS approval's
        // artifact; a sibling pending record must never inherit it.
        const recordStrategic = artifactStrategicMap.get(approval.artifactId);
        const strategicView = approval.status === 'pending' ? recordStrategic : undefined;
        // PRI-1238 (CodeRabbit PR #2684 review): gate.code is ALWAYS the
        // generic 'strategic_conflict_unconfirmed' — the gate names the
        // specific class only inside its REASON text. The specific Owner copy
        // is therefore projected here from the view's OWN conflicts list,
        // mirroring the gate's `isExemptableConflict` rule
        // (strategic-conflict-gate.ts:72-75). This is presentation ONLY: the
        // gate owns whether the approval is blocked and what clears it; this
        // projection only selects the i18n copy, and the C6 browser suite
        // pins it against the real server fence.
        const specificCode = (() => {
          const confirmed = (strategicView?.conflicts ?? []).filter((c) => c.status === 'confirmed');
          if (confirmed.some((c) => c.against === 'core_principle')) return 'core_principle_conflict' as const;
          if (confirmed.some((c) => c.against === 'owner_intent'
            && (c.ref === 'non_negotiables' || c.ref === 'stop_escalation'))) return 'owner_boundary_conflict' as const;
          return undefined;
        })();
        const strategicBlock: ApprovalApproveBlock | undefined = strategicView !== undefined && !strategicView.resolved
          ? {
            code: specificCode ?? 'strategic_conflict_unconfirmed',
            reason: strategicView.reason ?? 'no_effective_resolution',
            nextAction: strategicView.nextAction ?? 'resolve the confirmed strategic conflict for this contract, then approve again',
          }
          : undefined;
        const promptBlock = approval.status === 'pending' && approval.channel === 'prompt'
          ? artifactApproveBlockMap.get(approval.artifactId)
          : undefined;
        const recordApproveBlock = strategicBlock ?? promptBlock;
        const initialPromptPending = approval.artifactDigest !== undefined
          && recoveryDigests.get(approval.artifactId) === approval.artifactDigest
          && promptRecoveryEligible(this.workspaceDir,initialReceipts.get(approval.approvalId),mappedPrincipleId);
        records.push({
          ...(initialPromptPending ? {initialPromptPending:true as const} : {}),
          id: approval.approvalId,
          artifactId: approval.artifactId,
          channel: approval.channel,
          createdAt: approval.requestedAt,
          status: approval.status === 'approved' || approval.status === 'rejected'
            ? approval.status
            : 'pending',
          ...(recordApproveBlock !== undefined ? { approveBlock: recordApproveBlock } : {}),
          ...(recordStrategic !== undefined ? { strategicConflict: recordStrategic } : {}),
          ...(revisionReviewUnavailable.has(approval.artifactId) ? { revisionReviewUnavailable: true } : {}),
        });
      }

      const groups: ApprovalGroup[] = [];
      for (const [principleId, records] of groupMap) {
        const statuses = records.map((r) => r.status);
        let status: 'pending' | 'approved' | 'rejected';
        if (statuses.every((s) => s === 'approved')) {
          status = 'approved';
        } else if (statuses.every((s) => s === 'rejected')) {
          status = 'rejected';
        } else {
          status = 'pending';
        }

        const principleTitle = principleTitles.get(principleId) ?? principleId;
        const firstArtifactId = records.find((record) => record.status === 'pending')?.artifactId ?? records[0]?.artifactId;
        const candidateDescription = firstArtifactId
          ? (artifactDescriptionMap.get(firstArtifactId) ?? undefined)
          : undefined;

        groups.push({
          principleId,
          principleTitle,
          candidateDescription,
          status,
          // PR-1894: undefined-safe — absent when the artifact could not be
          // read, which the UI treats as "do not promise rotation".
          // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: the boolean stays the
          // rotation-promise signal (true = within the supported budget
          // range); the tier fit carries the honest fits-everywhere vs
          // model-dependent distinction.
          ...(firstArtifactId !== undefined && artifactFitsBudgetMap.has(firstArtifactId)
            ? {
              fitsPromptBudget: artifactFitsBudgetMap.get(firstArtifactId) === 'fits_all_tiers'
                || artifactFitsBudgetMap.get(firstArtifactId) === 'model_dependent',
              promptBudgetTierFit: artifactFitsBudgetMap.get(firstArtifactId),
            }
            : {}),
          // PRI-940: absent when the pinned artifact is readable — same
          // spread style as fitsPromptBudget so the wire contract stays
          // unchanged for healthy cards.
          ...(firstArtifactId !== undefined && artifactUnavailableMap.get(firstArtifactId) === true
            ? { artifactUnavailable: true }
            : {}),
          ...(firstArtifactId === undefined ? {} : { revisionReview: revisionReviews.get(firstArtifactId) }),
          ...(records.some((record) => record.status === 'pending' && revisionReviewUnavailable.has(record.artifactId))
            || (new Set(records.filter((record) => record.status === 'pending').map((record) => record.artifactId)).size > 1 && records.some((record) => revisionReviews.has(record.artifactId)))
            ? { revisionReviewUnavailable: true } : {}),
          records,
        });
      }

      return {
        groups,
        generatedAt: new Date().toISOString(),
        ...(await this.readPromptInjectionBudgetStatus(targetHost)),
      };
    } finally {
      try { conn.close(); } catch { /* best-effort */ }
    }
  }

  /**
   * PRI-908: recompute the production prompt injection projection so the
   * focus page can forecast "approved → effective" BEFORE the Owner decides.
   * PR #1844 follow-up: the forecast follows the workspace's REAL injection
   * route; PD_PROMPT_CAPACITY_V1 AC-01 additionally binds that route to host
   * facts (declarations ∪ pain evidence) or an explicit request-level target
   * host — a Codex workspace is never forecast on the list route, and when
   * the applicable hosts disagree the payload says `capacityStatus:
   * 'unconfirmed'` with per-host forecasts instead of guessing. Advisory
   * only: a projection failure omits the field — the approve-time precheck
   * (B1) remains the fail-loud gate (rc-9), so this must never fail the
   * grouped read.
   *
   * PRI-1017: the forecast now runs under the workspace's most recent
   * RUNTIME BUDGET OBSERVATION (the budget the last real injection used,
   * read from the existing `runtime_v2_prompt_activations_injected` events)
   * instead of the console's own parameterless fallback — SPEC
   * §6.1 forbids the injection and the console forecasting under different
   * budgets. The observation is a PAST fact: `budgetObservedAt` travels with
   * the payload so the UI labels it as such. No observation, an observation
   * for a different host, or an observation past the freshness bound ⇒ the
   * honest fixed-fallback projection (with `runtime_budget_observation_stale`
   * when a stale observation exists). No second budget state is created:
   * the events remain the single runtime record and this is a read model.
   */
  private async readPromptInjectionBudgetStatus(targetHost?: PromptInjectionTargetHost): Promise<{ promptInjection?: PromptInjectionBudgetStatus }> {
    try {
      const facts = selectConsoleRuntimeBudgetFacts({
        workspaceDir: this.workspaceDir,
        ...(targetHost !== undefined ? { targetHost } : {}),
      });
      const perHostBudget = new Map(
        [...facts.perHost].map(([hostKind, observation]) => [hostKind, runtimeBudgetObservationToResolution(observation)] as const),
      );
      // PRI-1020: a host with NO fresh runtime observation falls back to the
      // Owner's declared basis (.pd/config.yaml promptBudget) instead of the
      // fixed 2000 — resolved through the same tier-0 policy branch the real
      // injection uses, so forecast and injection can never disagree. A fresh
      // observation still wins (it is what the runtime actually did last).
      const configLoad = loadPdConfig(this.workspaceDir);
      const declaredConfig = configLoad.ok ? configLoad.effective.config.promptBudget : undefined;
      const declaredHosts = new Set<PromptInjectionTargetHost>();
      for (const hostKind of PROMPT_BUDGET_HOST_KINDS) {
        if (perHostBudget.has(hostKind)) continue;
        const declared = operatorDeclaredBudgetResolution(declaredConfig, hostKind);
        if (declared !== undefined) {
          perHostBudget.set(hostKind, declared);
          declaredHosts.add(hostKind);
        }
      }
      const resolution = await resolveLivePromptInjectionProjection({
        workspaceDir: this.workspaceDir,
        ...(targetHost !== undefined ? { targetHost } : {}),
        ...(facts.selected !== undefined
          ? { promptBudget: runtimeBudgetObservationToResolution(facts.selected) }
          : {}),
        ...(perHostBudget.size > 0
          ? { perHostPromptBudget: Object.fromEntries(perHostBudget) }
          : {}),
      });
      if (resolution.status === 'unconfirmed') {
        // The numbers still come from the flag-based view so the badge can
        // show SOMETHING, but capacityStatus marks them not authoritative.
        // PRI-1017: each per-host forecast runs under THAT host's own
        // observation (or its own fallback) — no host's window is smuggled
        // into another host's number, and the headline reference is never
        // presented as the current host's actual budget (the banner says so).
        // The top-level numbers are a legacy REFERENCE view only (required
        // fields for old consumers). Under `capacityStatus: 'unconfirmed'`
        // they bind to no host, so the UI must never present them as the
        // current host's actual budget — every host's own basis is in
        // `perHost`, including its own fallback reason.
        const reference = resolution.perHost[0]?.projection;
        return {
          promptInjection: {
            budget: reference?.budget ?? RUNTIME_PRINCIPLE_BUDGET,
            usedChars: reference?.usedChars ?? 0,
            truncated: reference?.truncated ?? false,
            capacityStatus: 'unconfirmed',
            unconfirmedReason: resolution.decision.unconfirmedReason ?? 'effective injection route cannot be confirmed',
            nextAction: resolution.decision.nextAction ?? 'pass an explicit target host (openclaw|codex|workbuddy)',
            perHost: resolution.perHost.map((entry) => {
              const observation = facts.perHost.get(entry.hostKind);
              // PRI-1020: the stale marker explains a FALLBACK that ignored a
              // too-old observation; it must not contradict a declared basis
              // that was actually used.
              const declaredUsed = observation === undefined && declaredHosts.has(entry.hostKind);
              const stale = observation === undefined && !declaredUsed
                ? facts.stalePerHost.get(entry.hostKind)
                : undefined;
              return {
                hostKind: entry.hostKind,
                route: entry.projection.route,
                usedChars: entry.projection.usedChars,
                truncated: entry.projection.truncated,
                budget: entry.projection.budget,
                // Final review P1-3: THIS host's own rotation state (static
                // host capability) — an unbound workspace shows per-host
                // behavior instead of one blended aggregate.
                rotation: hostRotationCapability(entry.hostKind).state,
                ...(entry.projection.budgetCapacitySource !== undefined ? { budgetCapacitySource: entry.projection.budgetCapacitySource } : {}),
                ...(entry.projection.budgetCapacityStatus !== undefined ? { budgetCapacityStatus: entry.projection.budgetCapacityStatus } : {}),
                ...(observation !== undefined ? { budgetObservedAt: observation.observedAt } : {}),
                ...(stale !== undefined
                  ? { budgetFallbackReason: RUNTIME_BUDGET_OBSERVATION_STALE_REASON }
                  : entry.projection.budgetFallbackReason !== undefined
                    ? { budgetFallbackReason: entry.projection.budgetFallbackReason }
                    : {}),
              };
            }),
          },
        };
      }
      const {projection} = resolution;
      // Bind the observation to the host the route actually resolved to — not
      // to a request parameter that may be absent (single-host workspace) or
      // to whichever host happens to appear first.
      const decidedHost = resolution.decision.hostKind;
      const usedObservation = decidedHost !== undefined ? facts.perHost.get(decidedHost) : undefined;
      const declaredHeadlineUsed = decidedHost !== undefined && usedObservation === undefined && declaredHosts.has(decidedHost);
      const staleObservation = decidedHost !== undefined && usedObservation === undefined && !declaredHeadlineUsed
        ? facts.stalePerHost.get(decidedHost)
        : undefined;
      return {
        promptInjection: {
          budget: projection.budget,
          usedChars: projection.usedChars,
          truncated: projection.truncated,
          // PR-1894: the badge must describe what the PRODUCTION route will do,
          // not which policy this session-less forecast happened to run.
          // Final review P1-1: three-state — unbound workspaces carry
          // 'unknown', never a flattened "all hosts are FIFO".
          productionRotation: projection.productionRotation.state,
          eligibleCount: projection.eligibleCount,
          capacityStatus: 'confirmed',
          ...(resolution.decision.hostKind !== undefined ? { hostKind: resolution.decision.hostKind } : {}),
          route: projection.route,
          unit: projection.unit,
          budgetScope: projection.budgetScope,
          ...(projection.fullRenderChars !== undefined ? { fullRenderChars: projection.fullRenderChars } : {}),
          oversizedActivationIds: projection.oversizedActivationIds,
          oversizedDiagnosticTruncated: projection.oversizedDiagnosticTruncated,
          // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §7: budget provenance — when
          // a runtime budget OBSERVATION backs this forecast (PRI-1017) the
          // numbers are the ones the last real injection used; otherwise this
          // is the fixed-budget view and the UI labels it as such.
          ...(projection.budgetCapacitySource !== undefined ? { budgetCapacitySource: projection.budgetCapacitySource } : {}),
          ...(projection.budgetCapacityStatus !== undefined ? { budgetCapacityStatus: projection.budgetCapacityStatus } : {}),
          ...(projection.budgetContextWindowTokens != null ? { budgetContextWindowTokens: projection.budgetContextWindowTokens } : {}),
          ...(projection.budgetFallbackReason !== undefined ? { budgetFallbackReason: projection.budgetFallbackReason } : {}),
          // A stale observation is NOT a current fact: the honest reason code
          // replaces the generic absence code so the UI can say why the
          // runtime's last budget was not used.
          ...(staleObservation !== undefined ? { budgetFallbackReason: RUNTIME_BUDGET_OBSERVATION_STALE_REASON } : {}),
          ...(usedObservation !== undefined ? { budgetObservedAt: usedObservation.observedAt } : {}),
          // PRI-1137: with ONE shared route, a workspace binding no single
          // host still carries per-host budget facts. The headline is the
          // route-confirmed reference view; each host keeps its OWN basis
          // (observation / declaration / honest fallback) so attribution
          // survives the route unification.
          ...(resolution.perHost !== undefined
            ? {
              perHost: resolution.perHost.map((entry) => {
                const observation = facts.perHost.get(entry.hostKind);
                const declaredUsed = observation === undefined && declaredHosts.has(entry.hostKind);
                const stale = observation === undefined && !declaredUsed
                  ? facts.stalePerHost.get(entry.hostKind)
                  : undefined;
                return {
                  hostKind: entry.hostKind,
                  route: entry.projection.route,
                  usedChars: entry.projection.usedChars,
                  truncated: entry.projection.truncated,
                  budget: entry.projection.budget,
                  // Final review P1-3: per-host rotation state, same meaning
                  // as the unconfirmed branch — a static host capability.
                  rotation: hostRotationCapability(entry.hostKind).state,
                  ...(entry.projection.budgetCapacitySource !== undefined ? { budgetCapacitySource: entry.projection.budgetCapacitySource } : {}),
                  ...(entry.projection.budgetCapacityStatus !== undefined ? { budgetCapacityStatus: entry.projection.budgetCapacityStatus } : {}),
                  ...(observation !== undefined ? { budgetObservedAt: observation.observedAt } : {}),
                  ...(stale !== undefined
                    ? { budgetFallbackReason: RUNTIME_BUDGET_OBSERVATION_STALE_REASON }
                    : entry.projection.budgetFallbackReason !== undefined
                      ? { budgetFallbackReason: entry.projection.budgetFallbackReason }
                      : {}),
                };
              }),
            }
            : {}),
        },
      };
    } catch (err: unknown) {
      // rc-9: degradation is observable to operators even though it stays
      // invisible in the UI payload (the badge is advisory only).
      const message = errorMessage(err);
      console.warn(`[pd-console] prompt injection forecast unavailable, omitting promptInjection: ${message}`);
      return {};
    }
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this -- lifecycle interface; connections are request-scoped
  dispose(): void {
    // Connections are opened and closed per-request; no persistent state.
  }
}
