import * as path from 'path';
import { createHash, randomUUID } from 'node:crypto';
import type { Command } from 'commander';
import {
  RuntimeStateManager,
  ActivationDispatcher,
  PromptWriter,
  DeferArchiveWriter,
  RuleHostWriter,
  SqliteActivationStateStore,
  SqliteApprovalQueueStore,
  SqlitePIArtifactStore,
  PrincipleTreeLedgerAdapter,
  ApprovalQueue,
  ApprovalCompletionService,
  isArtifactRevisionOf,
  extractEvidenceRefs,
  extractPrincipleId,
  isFeatureEnabled,
  RuleCodeOwnerDecisionService,
  PromotionReadinessReader,
  SqliteActivationSafetyStore,
  collectOpenClawPromotionChecks,
  summarizeRuleCodeShadowEvents,
  readPolicyShadowSummary,
  buildPromotionEvidenceSnapshot,
  detectPromptReplacementTarget,
  detectRuleReplacementTarget,
  resolveLedgerActivationId,
  sourceRuleOwnerReview,
} from '@principles/core/runtime';
import type { LedgerIdentityLookupDeps, SqliteConnection } from '@principles/core/runtime';
import {
  checkPromptArtifactDeliverabilityById,
  collectRuleCodeEventEntries,
  linkAdaptiveBehaviorEvidence,
  RUNTIME_EVENT_LOG_CANDIDATE_DIRS,
  reconcileAdaptiveJournal,
  createWorkspaceSourceRuleGovernance,
} from '@principles/host-runtime';

/**
 * I3 upgrade (Owner review of PR #1856, P1): ledger-aware identity deps for
 * the dispatcher. Membership is verified against the ledger SSOT at
 * <workspace>/.state (the same dir intake used to mint the principle UUID)
 * BEFORE the approval record is enqueued and BEFORE the activation commit.
 * Candidate lineage reuses the artifact read model plus raw diagnostic_json
 * reads off the shared SQLite connection.
 */
function buildLedgerIdentityDeps(
  workspaceDir: string,
  connection: SqliteConnection,
  getArtifactById: (artifactId: string) => Promise<PIArtifactSnapshot | null>,
): LedgerIdentityLookupDeps {
  return sourceRuleOwnerReview.workspaceIdentity({ workspaceDir, connection, getArtifactById });
}

/**
 * Post-activation ledger upgrade — the CLI twin of the Console's
 * `ApprovalsConsoleModel.upgradeLedgerPrinciple`. A committed activation says
 * the principle is live; the ledger entry must say so too. Only the Console
 * entry performed this step, so a CLI approval left
 * `principle_training_state.json` at 'candidate' while `activations` said live.
 * Both entries resolve the approved artifact through the SAME core resolver
 * the dispatcher used for the commit, then apply the same upgrade.
 *
 * Non-fatal by contract: the activation is already committed, so a failure is
 * returned as an observable warning (rc-9) instead of thrown or rolled back.
 *
 * `activationAlreadyCommitted` marks a RETRY: the dispatcher committed this
 * activation in an earlier run, so nothing was decided just now and the
 * ledger may only be repaired from a state still waiting for it. Whatever
 * the Owner decided since — an archive, a deprecation — is kept and reported;
 * the pre-PR CLI preserved it by never touching the ledger at all.
 */
async function upgradeLedgerPrincipleAfterActivation(input: {
  workspaceDir: string;
  connection: SqliteConnection;
  getArtifactById: (artifactId: string) => Promise<PIArtifactSnapshot | null>;
  artifactId: string;
  activationAlreadyCommitted: boolean;
}): Promise<string | undefined> {
  try {
    const artifact = await input.getArtifactById(input.artifactId);
    if (!artifact) {
      return `ledger_activate_skipped: artifact ${input.artifactId} not found in artifact store`;
    }
    const identity = buildLedgerIdentityDeps(input.workspaceDir, input.connection, input.getArtifactById);
    const resolution = await resolveLedgerActivationId(artifact, identity);
    if (resolution.status === 'unresolved') {
      return `ledger_activate_skipped: artifact ${input.artifactId} - ${resolution.reason}`;
    }
    const ledger = new PrincipleTreeLedgerAdapter({ stateDir: `${input.workspaceDir}/.state` });
    const result = input.activationAlreadyCommitted
      ? ledger.completeActivation(resolution.principleId)
      : ledger.activatePrinciple(resolution.principleId);
    return result.ok ? undefined : result.reason;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `ledger_activate_failed: ${message}`;
  }
}
import { resolveOwnerIdentity, defaultOwnerIdentityHomeDir } from '@principles/core/runtime';
import type {
  ActivationDecision,
  PIArtifactSnapshot,
  RolloutActivationDecision,
  ApprovalDecisionResult,
  ApprovalCompletionResult,
} from '@principles/core/runtime';
import type { PIArtifactRecord, ActivationStatusRecord, PromotionEvidenceSnapshot, PromotionReadinessResult } from '@principles/core/runtime';
import { declaredPolicyEnforcementHost, evaluateRuleActivation, resolvePromotionHostLiveness } from '@principles/host-runtime';
import { probeCliRecoveryReachability } from './recovery-reachability-probe.js';
import { authorizeGovernanceAction, writeGovernanceAction } from 'principles-disciple/governance-audit';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { loadPdConfig, computeFlagsFromLoadResult } from '../services/pd-config-loader.js';
import { resolveWorkspaceToolSemantics } from '../services/workspace-tool-semantics.js';
import { isRulePolicyArtifactContent } from '@principles/core/runtime/internalization/rule-policy-gate';

/**
 * Type guard for parsed JSON objects (rc-2-no-as-bypass).
 * Replaces `as Record<string, unknown>` casts on untrusted contentJson.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value);
}

/** The four levels an Owner may name for a rule. */
function isEnforcementStart(value: unknown): value is 'observe' | 'remind' | 'block' | 'pushback' {
  return value === 'observe' || value === 'remind' || value === 'block' || value === 'pushback';
}

function unavailableShadowSummary(unavailableReason?: string): PromotionEvidenceSnapshot['shadowSummary'] {
  return {
    observed: null, matched: null, wouldBlock: null, wouldAllow: null,
    requireApproval: null, autoCorrect: null, errors: null, neutralControl: null,
    firstObservedAt: null, lastObservedAt: null,
    ...(unavailableReason !== undefined ? { unavailableReason } : {}),
  };
}

/**
 * PRI-577: RuleCode event telemetry candidate directories, in priority order.
 *
 * Runtime convention is `.pd/logs`, but the v1 EventLog writer
 * (openclaw-plugin `src/core/event-log.ts`) still emits `events_*.jsonl` under
 * `.state/logs`. No production code ever created `.pd/logs`, so scanning only
 * that path made every shadow metric report "unavailable" while 2500+ real
 * evaluations sat unread in `.state/logs`. Readers scan both candidates until
 * the writer migrates (ERR-031: every reader derives from the host-runtime
 * constant `RUNTIME_EVENT_LOG_CANDIDATE_DIRS` — console, CLI and the
 * PRI-1017 budget-observation reader share ONE list, so they cannot drift).
 */
export const RULECODE_EVENT_LOG_CANDIDATE_DIRS: readonly string[] = RUNTIME_EVENT_LOG_CANDIDATE_DIRS;

// 5B: the scan itself lives in host-runtime so the CLI and the Console Owner
// review cannot drift. Kept as a re-export because existing tests import it
// from this module.
export { collectRuleCodeEventEntries };
export type { CollectedRuleCodeEventEntries } from '@principles/host-runtime';

/** Exported for PRI-577 regression tests and reuse by promote evidence assembly. */
export function readShadowSummaryForActivation(workspaceDir: string, activationId: string, targetHostKind?: string): PromotionEvidenceSnapshot['shadowSummary'] {
  const { entries, sourceDirsFound } = collectRuleCodeEventEntries(workspaceDir);
  if (sourceDirsFound === 0) return unavailableShadowSummary();
  // SPEC-RULECODE-HOST-PROMOTION-001 B3: per-host attribution — with a
  // resolved promotion host, only that host's samples count toward the
  // threshold (legacy unattributed rows count toward none).
  return summarizeRuleCodeShadowEvents(entries, activationId, targetHostKind);
}

/** Read code shadow telemetry, but make the RulePolicy shape mismatch explicit instead of null-as-zero. */
export function readShadowSummaryForArtifactActivation(input: { workspaceDir: string; activationId: string; artifactContentJson?: string; targetHostKind?: string }): PromotionEvidenceSnapshot['shadowSummary'] {
  if (input.artifactContentJson !== undefined) {
    try {
      const content: unknown = JSON.parse(input.artifactContentJson);
      if (isRulePolicyArtifactContent(content)) return readPolicyShadowSummary({ workspaceDir: input.workspaceDir, activationId: input.activationId, targetHostKind: input.targetHostKind });
    } catch { /* malformed artifacts are rejected by validateProductionArtifact before promotion readiness */ }
  }
  return readShadowSummaryForActivation(input.workspaceDir, input.activationId, input.targetHostKind);
}

interface ActivationDispatchOptions {
  workspace?: string;
  artifactId?: string;


  channel?: string;
  dryRun?: boolean;
  confirm?: boolean;
  json?: boolean;
}

function mapRolloutDecision(reviewDecision: string | undefined): RolloutActivationDecision {
  // P0-E (MVP_CORE_LOOP_CONTRACT INV-04): needs_revision 绝不映射 require_approval。
  // 旧映射让"需修改"的评审结论伪装成正常审批进入 approval 队列(审计 ISSUE-027)。
  // needs_revision 的出边是 revision loop(自动 reopen 修订目标),由
  // rollout-reviewer-runner.handleRevisionRouting / auto-consumer 承担;
  // CLI dispatch 对 needs_revision artifact 一律 refuse(structured reason + nextAction)。
  if (!reviewDecision) return 'require_approval';
  if (reviewDecision === 'approve_rollout') return 'auto_activate';
  if (reviewDecision === 'reject') return 'reject';
  return 'require_approval';
}

/** 提取 artifact 上的原始 review decision(未映射),用于 needs_revision 拒绝分支 */
function extractRawRolloutReviewDecision(artifact: PIArtifactRecord): string | null {
  try {
    const parsed = JSON.parse(artifact.contentJson) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      const review = parsed.review as Record<string, unknown> | undefined;
      if (review && typeof review.decision === 'string') {
        return review.decision;
      }
      if (typeof parsed.rolloutDecision === 'string') {
        return parsed.rolloutDecision;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function extractRolloutDecisionFromArtifact(artifact: PIArtifactRecord): RolloutActivationDecision {
  return mapRolloutDecision(extractRawRolloutReviewDecision(artifact) ?? undefined);
}

function toSnapshot(record: PIArtifactRecord): PIArtifactSnapshot {
  return {
    artifactId: record.artifactId,
    artifactKind: record.artifactKind,
    sourceTaskId: record.sourceTaskId,
    sourcePrincipleId: record.sourcePrincipleId,
    sourceRuleId: record.sourceRuleId,
    lineageArtifactIds: record.lineageArtifactIds,
    validationStatus: record.validationStatus,
    contentJson: record.contentJson,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function formatTextOutput(result: ActivationDecision): string {
  const lines: string[] = [];
  switch (result.decision) {
    case 'would_activate':
      lines.push(`Activation: would_activate`);
      lines.push(`  activationId: ${result.activationId}`);
      lines.push(`  action: ${result.action}`);
      lines.push(`  targetRef: ${result.targetRef}`);
      break;
    case 'activated':
      lines.push(`Activation: activated`);
      lines.push(`  activationId: ${result.activationId}`);
      lines.push(`  action: ${result.action}`);
      lines.push(`  targetRef: ${result.targetRef}`);
      break;
    case 'already_activated':
      lines.push(`Activation: already_activated`);
      lines.push(`  activationId: ${result.activationId}`);
      lines.push(`  action: ${result.action}`);
      lines.push(`  targetRef: ${result.targetRef}`);
      break;
    case 'refused':
      lines.push(`Activation: refused`);
      lines.push(`  reason: ${result.reason}`);
      if (result.riskLevel) lines.push(`  riskLevel: ${result.riskLevel}`);
      if (result.channel) lines.push(`  channel: ${result.channel}`);
      break;
    case 'invalid_artifact':
      lines.push(`Activation: invalid_artifact`);
      lines.push(`  reason: ${result.reason}`);
      break;
  }
  return lines.join('\n');
}

function isNegativeDecision(decision: ActivationDecision['decision']): boolean {
  return decision === 'refused' || decision === 'invalid_artifact';
}

function activationDecisionDiagnostic(decision: ActivationDecision, key: 'reason' | 'nextAction'): string | undefined {
  const value: unknown = Reflect.get(decision, key);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export async function handleRuntimeActivationDispatch(opts: ActivationDispatchOptions): Promise<void> {
  if (opts.dryRun && opts.confirm) {
    console.error('Error: --dry-run and --confirm are mutually exclusive');
    process.exitCode = 1;
    return;
  }

  if (!opts.artifactId) {
    console.error('Error: --artifact-id is required');
    process.exitCode = 1;
    return;
  }

  const confirm = opts.confirm === true;
  const channel = (opts.channel ?? 'prompt') as 'prompt' | 'defer_archive' | 'skill' | 'code_tool_hook';

  const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  // PRI-634-F R2 (review P1): code_tool_hook activation resolves the host
  // tool registry from DURABLE workspace provenance (the declaration the
  // host persisted). Refuse — never guess a host, never silently skip the
  // reliability validation — when it is unavailable.
  const toolSemanticsResolution = resolveWorkspaceToolSemantics(workspaceDir);
  if (channel === 'code_tool_hook' && !toolSemanticsResolution.ok) {
    const refused: ActivationDecision = {
      decision: 'refused',
      reason: toolSemanticsResolution.reason,
      nextAction: toolSemanticsResolution.nextAction,
      channel,
    };
    if (opts.json) {
      console.log(JSON.stringify(refused, null, 2));
    } else {
      console.log(formatTextOutput(refused));
      console.log('  nextAction: ' + toolSemanticsResolution.nextAction);
    }
    process.exitCode = 1;
    return;
  }
  try {
    await stateManager.initialize();
    const artifactRecord = await stateManager.piArtifactStore.getArtifactById(opts.artifactId);
    if (!artifactRecord) {
      const result: ActivationDecision = { decision: 'invalid_artifact', reason: 'artifact_not_found' };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatTextOutput(result));
      }
      process.exitCode = 1;
      return;
    }

    const artifactSnapshot = toSnapshot(artifactRecord);

    // P0-E: needs_revision artifact 不允许手动 dispatch 入 approval (INV-04)。
    // 出边是 revision loop: auto-consumer 会自动 reopen 修订目标;
    // 手动场景给出结构化 next action (cli-6)。
    const rawReviewDecision = extractRawRolloutReviewDecision(artifactRecord);
    if (rawReviewDecision === 'needs_revision') {
      const refused: ActivationDecision = {
        decision: 'refused',
        reason: 'rollout_needs_revision_not_dispatchable',
        nextAction: 'Revision is handled by the automatic revision loop (rollout_reviewer reopens scribe/artificer). Inspect: pd runtime internalization list --json; advance manually: pd runtime internalization run-once --runner rollout_reviewer',
        channel,
        riskLevel: channel === 'code_tool_hook' ? 'high' : channel === 'skill' ? 'medium' : 'low',
      };
      if (opts.json) {
        console.log(JSON.stringify(refused, null, 2));
      } else {
        console.log(formatTextOutput(refused));
        console.log('  nextAction: ' + refused.nextAction);
      }
      process.exitCode = 1;
      return;
    }

    const rolloutDecision = extractRolloutDecisionFromArtifact(artifactRecord);

    const artifactReadModel = {
      getArtifactById: async (id: string): Promise<PIArtifactSnapshot | null> => {
        if (id === opts.artifactId) return artifactSnapshot;
        const rec = await stateManager.piArtifactStore.getArtifactById(id);
        return rec ? toSnapshot(rec) : null;
      },
    };

    const activationStateStore = new SqliteActivationStateStore(stateManager.connection);
    const approvalQueueStore = new SqliteApprovalQueueStore(stateManager.connection);
    // Wire all three MVP-Core writers, including RuleHostWriter for code_tool_hook.
    // PRI-408: fixes P0 breakpoint where code_tool_hook channel could not activate.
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
        ledgerIdentity: buildLedgerIdentityDeps(workspaceDir, stateManager.connection, artifactReadModel.getArtifactById),
      },
    );

    const result = await dispatcher.dispatch({
      artifactId: opts.artifactId,
      channel,
      rolloutDecision,
      actor: { kind: 'system', source: 'rollout_reviewer' },
      now: new Date().toISOString(),
      confirm,
    });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatTextOutput(result));
    }

    if (isNegativeDecision(result.decision)) {
      process.exitCode = 1;
    }
  } finally {
    await stateManager.close();
  }
}

// ── Deactivate Command (PRI-408 Contract E) ─────────────────────────────────

interface ActivationDeactivateOptions {
  workspace?: string;
  activationId?: string;
  reasonCode?: string;
  json?: boolean;
  /**
   * SPEC-RULECODE-HOST-PROMOTION-001 R4/P1: non-destructive validation path
   * for the recovery reachability probe. Runs the REAL entry through real
   * parsing, workspace binding, and target-resolution preconditions, then
   * returns BEFORE the governance audit write and BEFORE any store mutation.
   * Mutually exclusive with an actual deactivation by construction: the
   * dry-run branch never reaches the deactivate call.
   */
  dryRun?: boolean;
}

export interface DeactivateResult {
  ok: boolean;
  activationId: string;
  deactivatedAt?: string;
  reason?: string;
  nextAction?: string;
}

export async function handleRuntimeActivationDeactivate(opts: ActivationDeactivateOptions): Promise<void> {
  if (!opts.activationId) {
    const result: DeactivateResult = {
      ok: false,
      activationId: '',
      reason: 'activation_id_required',
      nextAction: 'Provide --activation-id <id> from `pd activation list`',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`Error: --activation-id is required`);
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
    return;
  }

  const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  // SPEC R4/P1: the dry-run branch initializes the workspace READ-ONLY and
  // returns before the governance audit write and before any store mutation —
  // a reachability probe must leave zero governance traces.
  if (opts.dryRun === true) {
    const stateManagerDryRun = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir, readonly: true });
    let dryRunResult: DeactivateResult;
    try {
      await stateManagerDryRun.initialize();
      const targetExists = stateManagerDryRun.connection.getDb()
        .prepare('SELECT 1 FROM activations WHERE activation_id = ? LIMIT 1')
        .get(opts.activationId) !== undefined;
      dryRunResult = {
        ok: true,
        activationId: opts.activationId,
        reason: 'dry_run_ok',
        nextAction: targetExists
          ? 'Dry run only — nothing was deactivated. Re-run without --dry-run to deactivate.'
          : 'Dry run only — nothing was deactivated. The activation id does not exist in this workspace (expected for a reachability probe).',
      };
      if (opts.json) {
        console.log(JSON.stringify({ ...dryRunResult, dryRun: true, workspaceDir, targetExists }, null, 2));
      } else {
        console.log(`Dry run: validation ok — ${opts.activationId}`);
        console.log(`  reason: ${dryRunResult.reason}`);
        console.log(`  nextAction: ${dryRunResult.nextAction}`);
      }
    } catch (err: unknown) {
      dryRunResult = {
        ok: false,
        activationId: opts.activationId,
        reason: `dry_run_failed: ${err instanceof Error ? err.message : String(err)}`,
        nextAction: 'Check workspace directory and DB integrity. Try `pd runtime diagnostics`.',
      };
      if (opts.json) console.log(JSON.stringify(dryRunResult, null, 2));
      else {
        console.error(`Error: ${dryRunResult.reason}`);
        console.error(`Next action: ${dryRunResult.nextAction}`);
      }
    } finally {
      await stateManagerDryRun.close();
    }
    if (!dryRunResult.ok) process.exitCode = 1;
    return;
  }
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();
    const activationStateStore = new SqliteActivationStateStore(stateManager.connection);
    const deactivatedAt = new Date().toISOString();

    try {
      writeGovernanceAction(path.join(workspaceDir, '.pd'), {
        action: 'deactivate',
        activationId: opts.activationId,
        actor: 'cli',
        reasonCode: opts.reasonCode?.trim() || 'cli_deactivate_requested',
        outcome: 'authorized',
      });
    } catch (auditErr: unknown) {
      const message = auditErr instanceof Error ? auditErr.message : String(auditErr);
      const result: DeactivateResult = {
        ok: false,
        activationId: opts.activationId,
        reason: `governance_audit_failed: ${message}`,
        nextAction: 'Restore access to .pd/logs and retry; the activation was not changed.',
      };
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.error(`Error: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      return;
    }

    // Idempotent deactivate: returns false if already deactivated or not found.
    // Both cases are safe to call repeatedly (Contract E: rollback must be idempotent).
    const success = await activationStateStore.deactivateActivation(opts.activationId, deactivatedAt);

    const result: DeactivateResult = success
      ? { ok: true, activationId: opts.activationId, deactivatedAt }
      : {
          ok: false,
          activationId: opts.activationId,
          reason: 'not_found_or_already_deactivated',
          nextAction: 'Check activation ID with `pd activation list`, or it may already be deactivated',
        };

    if (opts.json) {
      // Strict JSON mode: exactly one parseable JSON object on stdout
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (success) {
        console.log(`Deactivated: ${opts.activationId}`);
        console.log(`  deactivatedAt: ${deactivatedAt}`);
      } else {
        console.log(`Not deactivated: ${opts.activationId}`);
        console.log(`  reason: ${result.reason}`);
        console.log(`  nextAction: ${result.nextAction}`);
      }
    }

    if (!success) {
      process.exitCode = 1;
    }
  } catch (err: unknown) {
    // P2 #5: initialize/DB exceptions must not break --json contract.
    const errMsg = err instanceof Error ? err.message : String(err);
    const result: DeactivateResult = {
      ok: false,
      activationId: opts.activationId,
      reason: `initialize_failed: ${errMsg}`,
      nextAction: 'Check workspace directory and DB integrity. Try `pd runtime diagnostics`.',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`Error: ${result.reason}`);
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
  } finally {
    await stateManager.close();
  }
}

export interface ActivationPromoteOptions {
  workspace?: string;
  activationId?: string;
  dryRun?: boolean;
  confirm?: boolean;
  json?: boolean;
  artifactId?: string;
  artifactDigest?: string;
  controlVersion?: number;
  enforcementStart?: string;
  escalateAfterReminders?: string;
  waiverQuota?: number;
  idempotencyKey?: string;
  reasonCode?: string;
  note?: string;
}

export interface ActivationPromoteResult {
  ok: boolean;
  decision: 'would_promote' | 'promoted' | 'refused';
  activationId: string;
  promotedAt?: string;
  reason?: string;
  reasonCode?: string;
  summary?: string;
  failedChecks?: { checkId: string; reasonCode: string }[];
  nextAction?: string;
  /** Explainable projection: every required hard check and every measured evidence dimension. */
  criteria?: PromotionReadinessResult['criteria'];
}

type PromotionCriteriaEntry = NonNullable<PromotionReadinessResult['criteria']>[number];

/**
 * Render the explainable projection for the human-readable output. The JSON
 * output keeps the structured entries; this text is the same information in
 * one line per criterion so an operator can see which check failed and how far
 * the evidence still is without opening the readiness code.
 */
function formatPromotionCriteria(criteria: readonly PromotionCriteriaEntry[]): string[] {
  return criteria.map(entry => {
    const marker = entry.status === 'passed' ? '[PASS]' : entry.status === 'failed' ? '[FAIL]' : '[----]';
    const head = `  ${marker} ${entry.criterionId}`;
    if (entry.kind === 'evidence') {
      const current = entry.current === null || entry.current === undefined ? 'no measurement' : String(entry.current);
      const shortfall = entry.shortfall === undefined ? '' : ` (shortfall ${entry.shortfall})`;
      return `${head}: ${current} / ${entry.threshold}${shortfall}`;
    }
    if (entry.reasonCode !== undefined) return `${head}: ${entry.reasonCode}`;
    if (entry.status === 'not_evaluated') return `${head}: not evaluated`;
    return head;
  });
}

export async function handleRuntimeActivationPromote(opts: ActivationPromoteOptions): Promise<void> {
  const activationId = opts.activationId?.trim() ?? '';
  const refuse = (reason: string, nextAction: string, details?: { summary?: string; failedChecks?: { checkId: string; reasonCode: string }[]; criteria?: PromotionReadinessResult['criteria'] }): void => {
    const result: ActivationPromoteResult = {
      ok: false, decision: 'refused', activationId, reason, reasonCode: reason, nextAction,
      summary: details?.summary, failedChecks: details?.failedChecks, criteria: details?.criteria,
    };
    if (opts.json) console.log(JSON.stringify(result));
    else {
      console.error(`Promotion refused: ${reason}`);
      if (details?.summary) console.error(details.summary);
      if (details?.criteria && details.criteria.length > 0) {
        console.error('Criteria:');
        for (const line of formatPromotionCriteria(details.criteria)) console.error(line);
      }
      console.error(`Next action: ${nextAction}`);
    }
    process.exitCode = 1;
  };

  if (!activationId) {
    refuse('activation_id_required', 'Provide --activation-id from `pd activation list --channel code_tool_hook`.');
    return;
  }
  if (opts.dryRun === true && opts.confirm === true) {
    refuse('dry_run_confirm_mutually_exclusive', 'Choose either --dry-run or --confirm.');
    return;
  }

  let stateManager: RuntimeStateManager | undefined;
  try {
    const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
    const flags = computeFlagsFromLoadResult(loadPdConfig(workspaceDir));
    // PRI-634-F R2: workspace-provenance registry — readiness evaluates with
    // the same tool semantics as dispatch (readiness is a read-model probe,
    // so unresolvable provenance degrades to legacy rather than refusing).
    const readinessToolSemantics = resolveWorkspaceToolSemantics(workspaceDir);
    const workspaceToolSemantics = readinessToolSemantics.ok ? readinessToolSemantics.registry : undefined;
    // PRI-813: the promotion host contract comes from the workspace's REAL
    // host declarations. A Codex (or multi-host) workspace resolves fail
    // closed with a null contract — the promotion checks then report
    // runtime_compatibility / runtime_shadow_evidence as NOT passed instead
    // of silently inheriting the OpenClaw capability claim.
    const promotionHost = resolvePromotionHostLiveness(workspaceDir);
    // ADR-0022 (PRI-578): single resolver — env > ~/.pd/owner.json > none
    const identity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
    const { ownerId, credentialId } = identity;
    // The Console has no token credential: a registered Owner identity is the
    // only precondition for acting as the configured Owner. Local break-glass
    // remains the fallback when no identity is registered.
    const operatorId = process.env.USERNAME?.trim() || process.env.USER?.trim();
    const actor = ownerId && credentialId
      ? {
          principal: { kind: 'configured_owner' as const, ownerId },
          authentication: { method: 'cli_owner_credential' as const, credentialId },
          ...(operatorId ? { operator: { kind: 'local_user' as const, operatorId } } : {}),
        }
      : {
          principal: { kind: 'break_glass' as const, reason: 'local_no_auth_emergency' as const },
          authentication: { method: 'local_break_glass' as const },
        };
    const getStateManager = async (): Promise<RuntimeStateManager> => {
      if (!stateManager) {
        stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir, readonly: opts.dryRun === true });
        await stateManager.initialize();
      }
      return stateManager;
    };
    const preflightOwnerAuthenticated = actor.principal.kind === 'configured_owner' && actor.authentication.method === 'cli_owner_credential';
    if (isFeatureEnabled(flags, 'rulecode_owner_live_decision') && isFeatureEnabled(flags, 'rulecode_safety_controls') && preflightOwnerAuthenticated) {
      const preflightManager = await getStateManager();
      const preflightActivation = (await new SqliteActivationStateStore(preflightManager.connection).listCodeToolHookActivations(false)).find(record => record.activationId === activationId);
      const preflightArtifact = preflightActivation === undefined ? null : await preflightManager.piArtifactStore.getArtifactById(preflightActivation.artifactId);
      if (preflightArtifact !== null) {
        try {
          const content: unknown = JSON.parse(preflightArtifact.contentJson);
          if (isRulePolicyArtifactContent(content)) {
            const policy = isRecord(content) && isRecord(content.rulePolicy) ? content.rulePolicy : null;
            const suggestion = policy && isRecord(policy.suggestedEnforcement) ? policy.suggestedEnforcement.start : undefined;
            const suggested = isEnforcementStart(suggestion) ? suggestion : 'unknown';
            const selected = isEnforcementStart(opts.enforcementStart) ? opts.enforcementStart : 'unset';
            // SPEC-PD-RULE-POLICY-IMPACT-001 R1: a level the host has no channel for is no longer approved
            // and degraded to observe; the Console states which levels this rule can act with.
            refuse('console_promotion_required', '请在 Console 激活页完成上线', {
              summary: `策略建议 ${suggested}，本次输入 ${selected}。以 Console 确认为准。工具前的提醒只有 Codex 能送达；OpenClaw 和 WorkBuddy 不能选提醒档。`,
            });
            return;
          }
        } catch { /* malformed artifacts are handled by readiness validation below */ }
      }
    }
    const service = new RuleCodeOwnerDecisionService({
      ownerLiveDecisionEnabled: () => isFeatureEnabled(flags, 'rulecode_owner_live_decision'),
      safetyControlsEnabled: () => isFeatureEnabled(flags, 'rulecode_safety_controls'),
      readPromotionReceipt: async input => {
        const manager = await getStateManager();
        return new SqliteActivationSafetyStore(manager.connection).readPromotionReceipt(input);
      },
      evaluateReadiness: async request => {
        const manager = await getStateManager();
        const activationStore = new SqliteActivationStateStore(manager.connection);
        const writer = new RuleHostWriter();
        const reader = new PromotionReadinessReader({
          listCodeToolHookActivations: () => activationStore.listCodeToolHookActivations(false),
          getArtifactById: artifactId => manager.piArtifactStore.getArtifactById(artifactId),
          computeArtifactDigest: artifact => `sha256:${createHash('sha256').update(JSON.stringify(artifact), 'utf8').digest('hex')}`,
          validateProductionArtifact: artifact => writer.canActivate(artifact),
          collectHostChecks: async artifact => {
            const liveArtifacts: PIArtifactSnapshot[] = [];
            const activations = await activationStore.listCodeToolHookActivations(false);
            for (const active of activations) {
              if (active.action !== 'code_tool_hook_live_activate' || active.deactivatedAt !== null) continue;
              const liveArtifact = await manager.piArtifactStore.getArtifactById(active.artifactId);
              if (liveArtifact) liveArtifacts.push(liveArtifact);
            }
            return collectOpenClawPromotionChecks(artifact, {
              ownerIdentityConfigured: actor.principal.kind === 'configured_owner'
                && actor.authentication.method === 'cli_owner_credential',
              safetyControlsEnabled: isFeatureEnabled(flags, 'rulecode_safety_controls'),
              hostContract: promotionHost.ok ? promotionHost.hostContract : null,
              // SPEC-RULECODE-HOST-PROMOTION-001 B: bind the check to the
              // resolver's contract version — a wrong-host contract fails
              // runtime_compatibility instead of passing as-is.
              ...(promotionHost.ok ? { expectedHostContractVersion: promotionHost.hostRuntimeVersion } : {}),
              existingLiveArtifacts: liveArtifacts,
              // Review R3/P1 + R4/P1: composition through the production
              // boundary + per-evaluation PER-CAPABILITY reachability. The
              // CLI process proves the two CLI-channel capabilities with real
              // subprocesses (status listing; deactivate --dry-run) and
              // reports the console-channel capabilities as explicitly NOT
              // verified — promoting through the CLI therefore fails
              // emergency_controls (fail closed) until the Owner Console
              // process supplies its own channel evidence.
              projectDir: workspaceDir,
              ...(workspaceToolSemantics ? { toolSemantics: workspaceToolSemantics } : {}),
              recoveryReachability: await (async () => {
                const capabilities = await probeCliRecoveryReachability(workspaceDir, activationId);
                return {
                  source: 'cli-status-probe' as const,
                  ok: capabilities.every(capability => capability.ok),
                  workspaceMatched: capabilities.every(capability => capability.workspaceMatched),
                  capabilities,
                };
              })(),
              validateProductionArtifact: value => writer.canActivate(value),
            });
          },
          buildEvidenceSnapshot: (checks, artifact, evaluationId) => {
            return buildPromotionEvidenceSnapshot({
              activationId,
              evaluationId,
              checks,
              artifact,
              expectedArtifactDigest: request.expectedArtifactDigest,
              ownerIdentity: actor,
              hostRuntimeVersion: promotionHost.ok ? promotionHost.hostRuntimeVersion : promotionHost.reason,
              shadowSummary: readShadowSummaryForArtifactActivation({ workspaceDir, activationId, artifactContentJson: artifact?.contentJson, targetHostKind: promotionHost.ok ? promotionHost.hostKind : undefined }),
            });
          },
          newEvaluationId: () => `readiness-${randomUUID()}`,
          // The Owner's level is judged against the channels this workspace has proven.
          policyEnforcementHost: () => declaredPolicyEnforcementHost(workspaceDir),
        });
        return reader.evaluate(request);
      },
      commitPromotion: async input => {
        const manager = await getStateManager();
        return authorizeGovernanceAction(
          path.join(workspaceDir, '.pd'),
          {
            action: 'promote',
            activationId,
            actor: 'cli',
            reasonCode: opts.reasonCode?.trim() ?? '',
            outcome: 'authorized',
          },
          () => new SqliteActivationSafetyStore(manager.connection,
            createWorkspaceSourceRuleGovernance(workspaceDir)(manager.connection).machineSourceDecisionAuthority).commitPromotion(input),
        );
      },
      newDecisionId: () => `decision-${randomUUID()}`,
      now: () => new Date().toISOString(),
    });
    const enforcement = opts.enforcementStart === undefined && opts.escalateAfterReminders === undefined && opts.waiverQuota === undefined
      ? undefined
      : {
        start: opts.enforcementStart,
        escalateAfterReminders: opts.escalateAfterReminders === 'never' ? null : Number(opts.escalateAfterReminders),
        waiverQuota: opts.waiverQuota,
      };
    const result = await service.promote({
      activationId,
      expectedArtifactId: opts.artifactId?.trim() ?? '',
      expectedArtifactDigest: opts.artifactDigest?.trim() ?? '',
      expectedControlVersion: opts.controlVersion ?? 0,
      idempotencyKey: opts.idempotencyKey?.trim() ?? '',
      reasonCode: opts.reasonCode?.trim() ?? '',
      note: opts.note,
      ...(enforcement !== undefined ? { enforcement } : {}),
      confirmed: opts.confirm === true,
      dryRun: opts.dryRun === true,
    }, actor);
    if (!result.ok) {
      refuse(result.reasonCode, result.nextAction, { summary: result.summary, failedChecks: result.failedChecks, criteria: result.criteria });
      return;
    }
    if (result.decision === 'would_promote') {
      const output: ActivationPromoteResult = {
        ok: true, decision: 'would_promote', activationId: result.activationId,
        summary: `Readiness ${result.readinessEvaluationId} passed without mutation.`,
        nextAction: `Re-run with --confirm using evidence snapshot ${result.evidenceSnapshotDigest}.`,
        criteria: result.criteria,
      };
      if (opts.json) console.log(JSON.stringify(output));
      else {
        console.log(`Would promote: ${result.activationId}`);
        if (output.criteria && output.criteria.length > 0) {
          console.log('Criteria:');
          for (const line of formatPromotionCriteria(output.criteria)) console.log(line);
        }
      }
      return;
    }
    const output: ActivationPromoteResult = { ok: true, decision: 'promoted', activationId: result.activationId, promotedAt: result.promotedAt };
    if (opts.json) console.log(JSON.stringify(output));
    else console.log(`Promoted live: ${result.activationId}`);
  } catch (err: unknown) {
    refuse(
      `promotion_failed: ${err instanceof Error ? err.message : String(err)}`,
      'Check workspace configuration and database integrity; no promotion was applied.',
    );
  } finally {
    await stateManager?.close();
  }
}

// ── List Activations Command (PRI-408 Contract D — observability) ────────────

interface ActivationListOptions {
  workspace?: string;
  channel?: string;
  includeDeactivated?: boolean;
  json?: boolean;
}

export interface ActivationNextActionInput {
  deactivatedAt: string | null;
  contextVersion?: 'v1' | 'v2' | undefined;
  mode: 'shadow' | 'live' | undefined;
  activationId: string;
}

export interface ActivationStatusDerivation {
  status: 'active' | 'deactivated' | 'suspended_by_flag';
  nextAction: string | undefined;
}

/**
 * Derive owner-facing status + nextAction for an activation record.
 *
 * Extract as a pure function so the CLI hints can be regression-tested.
 * Shadow activations point at the Owner decision contract instead of
 * advertising a raw lifecycle mutation that can bypass review evidence.
 */
export function deriveActivationStatusAndNextAction(
  input: ActivationNextActionInput,
): ActivationStatusDerivation {
  const { deactivatedAt, mode, activationId } = input;
  if (deactivatedAt) {
    return { status: 'deactivated', nextAction: undefined };
  }
  if (mode === 'shadow') {
    return {
      status: 'active',
      nextAction: 'Keep shadow; promotion requires an authenticated Owner decision, immutable evidence bindings, and a passing Promotion Readiness result.',
    };
  }
  if (mode === 'live') {
    return {
      status: 'active',
      nextAction: `pd activation deactivate --activation-id ${activationId}`,
    };
  }
  return { status: 'active', nextAction: undefined };
}

export async function handleRuntimeActivationList(opts: ActivationListOptions): Promise<void> {
  // P2 #5 fix: fail loud on invalid channel instead of silently listing all.
  const VALID_CHANNELS = new Set(['prompt', 'code_tool_hook', undefined]);
  if (opts.channel !== undefined && !VALID_CHANNELS.has(opts.channel)) {
    const result = {
      ok: false,
      reason: `invalid_channel: ${opts.channel}`,
      nextAction: 'Use one of: prompt, code_tool_hook, or omit --channel to list all',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`Error: invalid channel "${opts.channel}"`);
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
    return;
  }

  const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();
    const activationStateStore = new SqliteActivationStateStore(stateManager.connection);

    // P2 #5 fix: pass includeDeactivated to the store so channel-specific queries
    // also return deactivated records when requested. Previously the SQL hardcoded
    // `WHERE deactivated_at IS NULL`, making --include-deactivated a no-op for
    // channel-filtered queries.
    let records;
    if (opts.channel === 'prompt') {
      records = await activationStateStore.listPromptActivations(opts.includeDeactivated ?? false);
    } else if (opts.channel === 'code_tool_hook') {
      records = await activationStateStore.listCodeToolHookActivations(opts.includeDeactivated ?? false);
    } else {
      records = await activationStateStore.listAllActivations();
    }

    // For listAllActivations, still apply the includeDeactivated filter at the
    // caller level since listAllActivations() does not take the parameter.
    const filtered = opts.includeDeactivated
      ? records
      : records.filter(r => r.deactivatedAt === null);

    // F9-1: Validate artifact_id → pi_artifacts.artifact_id reference for each
    // activation. A dangling reference means the activation cannot function
    // (the host cannot load policy data, dispatcher cannot verify
    // lineage). Emit degraded status with reason + nextAction instead of
    // silently returning corrupted records (rc-9-no-silent-fallback,
    // rc-6-lineage-consistency; related ERR: ERR-002).
    const {piArtifactStore} = stateManager;
    const uniqueArtifactIds = new Set(filtered.map(r => r.artifactId));
    const danglingArtifactIds = new Set<string>();
    // PRI-491: Map artifactId to { contextVersion, evidenceRefs } extracted
    // from contentJson. rc-1/rc-2: contentJson is parsed as unknown and
    // type-narrowed; never `as`-cast without prior typeof check.
    const artifactMetadata = new Map<string, { contextVersion: 'v1' | 'v2'; evidenceRefs: string[] | null; principleId: string | null }>();
    for (const artifactId of uniqueArtifactIds) {
      try {
        const artifact = await piArtifactStore.getArtifactById(artifactId);
        if (!artifact) {
          danglingArtifactIds.add(artifactId);
          continue;
        }
        // PRI-491: Parse contentJson to extract contextVersion + evidenceRefs.
        // rc-1: treat parsed JSON as unknown; rc-2: narrow with typeof before use.
        let parsedContent: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(artifact.contentJson);
          if (isRecord(parsed)) {
            parsedContent = parsed;
          }
        } catch {
          // Malformed contentJson - treat as no metadata (not dangling, just unreadable)
        }
        const requiresCtxV2 = parsedContent !== null
          && Object.hasOwn(parsedContent, 'requiresContextVersion')
          && parsedContent.requiresContextVersion === 2;
        const contextVersion: 'v1' | 'v2' = requiresCtxV2 ? 'v2' : 'v1';
        const evidenceRefs = parsedContent !== null ? extractEvidenceRefs(parsedContent) : null;
        // PRI-500: extract principleId to match Console's ActivationRecord field.
        // Uses extractPrincipleId (4-step fallback) so dreamer artifacts whose
        // sourcePrincipleId was stripped still resolve via contentJson.
        const principleId = extractPrincipleId(toSnapshot(artifact));
        artifactMetadata.set(artifactId, { contextVersion, evidenceRefs, principleId });
      } catch {
        // Treat lookup failure as dangling - fail loud rather than silent (rc-9).
        danglingArtifactIds.add(artifactId);
      }
    }
    const hasDangling = danglingArtifactIds.size > 0;

    // PRI-491: Enriched activation record with owner-observable fields.
    // mode/status/contextVersion/evidenceRefs/nextAction let the owner
    // understand rule state without reading SQLite or logs.
    interface AnnotatedActivation extends ActivationStatusRecord {
      principleId?: string;
      mode?: 'shadow' | 'live';
      status: 'active' | 'deactivated' | 'suspended_by_flag';
      contextVersion?: 'v1' | 'v2';
      evidenceRefs?: string[];
      evidenceSummary?: string;
      nextAction?: string;
      warning?: string;
      /** code_tool_hook only: would the production gate evaluate this rule right now? */
      evaluable?: boolean;
      /** Present when evaluable is false: the gate's own skip reason (e.g. policy_digest_unbound). */
      reason?: string;
    }
    const annotated: AnnotatedActivation[] = filtered.map(r => {
      // Derive mode from action (shadow_activate -> shadow, live_activate -> live)
      const mode: 'shadow' | 'live' | undefined = r.action === 'code_tool_hook_shadow_activate'
        ? 'shadow'
        : r.action === 'code_tool_hook_live_activate'
          ? 'live'
          : undefined;

      // Look up artifact metadata (contextVersion, evidenceRefs)
      const meta = artifactMetadata.get(r.artifactId);
      const contextVersion = meta?.contextVersion;
      const evidenceRefs = meta?.evidenceRefs ?? undefined;
      const evidenceSummary = evidenceRefs && evidenceRefs.length > 0
        ? `${evidenceRefs.length} evidence ref(s): ${evidenceRefs.slice(0, 3).join(', ')}${evidenceRefs.length > 3 ? '...' : ''}`
        : undefined;

      // Derive status: deactivated > active
      const { status, nextAction } = deriveActivationStatusAndNextAction({
        deactivatedAt: r.deactivatedAt,
        contextVersion,
        mode,
        activationId: r.activationId,
      });

      const record: AnnotatedActivation = {
        ...r,
        principleId: meta?.principleId ?? 'unlinked',
        mode,
        status,
        contextVersion,
        evidenceRefs,
        evidenceSummary,
        nextAction,
      };
      if (danglingArtifactIds.has(r.artifactId)) {
        record.warning = `artifact_id "${r.artifactId}" does not exist in pi_artifacts - activation is orphaned`;
      }
      if (r.channel === 'code_tool_hook') {
        // Same verdict source as the production gate (shared decision join +
        // verifyPiArtifactRowDigest) — a rule that is armed but not evaluable
        // must be visible here, not silently skipped at enforcement time.
        const verdict = r.deactivatedAt === null
          ? evaluateRuleActivation(stateManager.connection.getDb(), r.activationId, r.artifactId)
          : { evaluable: false as const, reason: 'deactivated' };
        record.evaluable = verdict.evaluable;
        if (!verdict.evaluable) record.reason = verdict.reason;
      }
      return record;
    });

    if (opts.json) {
      // Strict JSON mode: exactly one parseable JSON object on stdout.
      // When dangling references are detected, emit degraded status with
      // reason + nextAction so operators can act on the corruption (rc-9,
      // cli-6-output-next-action).
      const payload: Record<string, unknown> = { activations: annotated };
      if (hasDangling) {
        payload.status = 'degraded';
        payload.reason = `${danglingArtifactIds.size} activation(s) reference non-existent artifact_id(s): ${Array.from(danglingArtifactIds).join(', ')}`;
        payload.nextAction = 'Run `pd runtime internalization integrity` for full chain diagnostics. Consider deactivating orphaned activations via `pd runtime activation deactivate` or restoring the missing artifacts.';
      } else {
        payload.status = 'ok';
      }
      console.log(JSON.stringify(payload, null, 2));
    } else {
      if (annotated.length === 0) {
        console.log('No active activations found.');
      } else {
        for (const r of annotated) {
          // PRI-491: Text output shows mode/status/contextVersion so the owner
          // can tell at a glance whether a rule will block now.
          const statusLabel = r.deactivatedAt
            ? `[DEACTIVATED ${r.deactivatedAt}]`
            : r.status === 'suspended_by_flag'
              ? `[SUSPENDED by flag]`
              : `[ACTIVE]`;
          const modeLabel = r.mode ? ` (${r.mode})` : '';
          console.log(`${statusLabel}${modeLabel} ${r.activationId}`);
          console.log(`  principleId: ${r.principleId ?? 'unlinked'}`);
          console.log(`  artifactId: ${r.artifactId}`);
          console.log(`  channel: ${r.channel}`);
          console.log(`  action: ${r.action}`);
          console.log(`  targetRef: ${r.targetRef}`);
          console.log(`  activatedAt: ${r.activatedAt}`);
          if (r.promotedAt) {
            console.log(`  promotedAt: ${r.promotedAt}`);
          }
          if (r.contextVersion) {
            console.log(`  contextVersion: ${r.contextVersion}`);
          }
          if (r.evidenceSummary) {
            console.log(`  evidence: ${r.evidenceSummary}`);
          }
          if (r.nextAction) {
            console.log(`  nextAction: ${r.nextAction}`);
          }
          if (r.evaluable === false) {
            console.log(`  evaluable: no (${r.reason ?? 'unknown'})`);
          }
          if (r.warning) {
            console.log(`  WARNING: ${r.warning}`);
          }
          console.log('');
        }
        if (hasDangling) {
          console.error(`Warning: ${danglingArtifactIds.size} activation(s) reference non-existent artifact_id(s).`);
          console.error(`Next action: Run \`pd runtime internalization integrity\` for full chain diagnostics. Consider deactivating orphaned activations or restoring missing artifacts.`);
        }
      }
    }
  } catch (err: unknown) {
    // P2 #5: initialize/DB exceptions must not break --json contract.
    const errMsg = err instanceof Error ? err.message : String(err);
    const result = {
      ok: false,
      reason: `initialize_failed: ${errMsg}`,
      nextAction: 'Check workspace directory and DB integrity. Try `pd runtime diagnostics`.',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`Error: ${result.reason}`);
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
  } finally {
    await stateManager.close();
  }
}

// ── Edit Pending Approval Command (P1 #2 fix — Owner edit entry point) ──────

interface ActivationEditOptions {
  workspace?: string;
  approvalId?: string;
  newArtifactId?: string;
  editReason?: string;
  json?: boolean;
}

export interface EditApprovalResult {
  ok: boolean;
  approvalId?: string;
  newArtifactId?: string;
  previousArtifactId?: string;
  editedAt?: string;
  reason?: string;
  nextAction?: string;
}

export async function handleRuntimeActivationEdit(opts: ActivationEditOptions): Promise<void> {
  if (!opts.approvalId) {
    const result: EditApprovalResult = {
      ok: false,
      reason: 'approval_id_required',
      nextAction: 'Provide --approval-id <id> from Console approvals page',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error('Error: --approval-id is required');
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
    return;
  }

  if (!opts.newArtifactId) {
    const result: EditApprovalResult = {
      ok: false,
      reason: 'new_artifact_id_required',
      nextAction: 'Create a new artifact first (e.g. via pd candidate intake), then pass its ID with --new-artifact-id',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error('Error: --new-artifact-id is required');
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
    return;
  }

  if (!opts.editReason) {
    const result: EditApprovalResult = {
      ok: false,
      reason: 'edit_reason_required',
      nextAction: 'Provide --edit-reason explaining why the artifact is being revised',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error('Error: --edit-reason is required');
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
    return;
  }

  const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();
    const approvalStore = new SqliteApprovalQueueStore(stateManager.connection);
    const artifactStore = new SqlitePIArtifactStore(stateManager.connection);
    const now = new Date().toISOString();

    // P1 #2: validate the new artifact before swapping the approval pointer.
    // The new artifact must exist, be validated, and have lineage consistent
    // with the original approval's artifact (same sourceTaskId).
    const existingApproval = await approvalStore.getById(opts.approvalId);
    if (!existingApproval) {
      const result: EditApprovalResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: 'not_found',
        nextAction: 'Check the approval ID on Console approvals page',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Edit refused: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      await stateManager.close();
      return;
    }
    if (existingApproval.status !== 'pending') {
      const result: EditApprovalResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: 'already_decided',
        nextAction: `Approval is already decided (status: ${existingApproval.status}). Only pending approvals can be edited.`,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Edit refused: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      await stateManager.close();
      return;
    }

    const newArtifact = await artifactStore.getArtifactById(opts.newArtifactId);
    if (!newArtifact) {
      const result: EditApprovalResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: 'artifact_not_found',
        nextAction: `Artifact ${opts.newArtifactId} does not exist. Create it first via pd candidate intake.`,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Edit refused: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      await stateManager.close();
      return;
    }
    if (newArtifact.validationStatus !== 'validated') {
      const result: EditApprovalResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: `artifact_not_validated: ${newArtifact.validationStatus}`,
        nextAction: `Artifact ${opts.newArtifactId} has validationStatus '${newArtifact.validationStatus}'. Run the production gate to validate it first.`,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Edit refused: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      await stateManager.close();
      return;
    }
    const originalArtifact = await artifactStore.getArtifactById(existingApproval.artifactId);
    if (!originalArtifact || !isArtifactRevisionOf(newArtifact, originalArtifact)) {
      const result: EditApprovalResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: 'artifact_lineage_mismatch',
        nextAction: originalArtifact
          ? `Artifact ${opts.newArtifactId} must reference ${originalArtifact.artifactId} or its source principle.`
          : `Original artifact ${existingApproval.artifactId} is missing; restore it before editing this approval.`,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Edit refused: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      await stateManager.close();
      return;
    }

    let editResult;
    try {
      editResult = await approvalStore.edit({
        approvalId: opts.approvalId,
        editedBy: 'operator',
        newArtifactId: opts.newArtifactId,
        editReason: opts.editReason,
        now,
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const result: EditApprovalResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: `edit_failed: ${errMsg}`,
        nextAction: 'Check workspace DB integrity and that the approval + new artifact exist',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Edit failed: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      return;
    }

    if (!editResult.ok) {
      const result: EditApprovalResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: editResult.error,
        nextAction: editResult.error === 'not_found'
          ? 'Check the approval ID on Console approvals page'
          : `Approval is already decided (status: ${editResult.status ?? 'unknown'}). Only pending approvals can be edited.`,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Edit refused: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      return;
    }

    const result: EditApprovalResult = {
      ok: true,
      approvalId: editResult.record.approvalId,
      newArtifactId: editResult.record.artifactId,
      previousArtifactId: editResult.record.previousArtifactId ?? undefined,
      editedAt: editResult.record.editedAt ?? now,
    };

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Approval edited: ${result.approvalId}`);
      console.log(`  newArtifactId: ${result.newArtifactId}`);
      if (result.previousArtifactId) {
        console.log(`  previousArtifactId: ${result.previousArtifactId}`);
      }
      console.log(`  editedAt: ${result.editedAt}`);
      console.log('Next action: review the new artifact, then run `pd activation approve --approval-id <id>` to approve and dispatch');
    }
  } catch (err: unknown) {
    // P2 #5: initialize/DB exceptions must not break --json contract.
    const errMsg = err instanceof Error ? err.message : String(err);
    const result: EditApprovalResult = {
      ok: false,
      approvalId: opts.approvalId,
      reason: `initialize_failed: ${errMsg}`,
      nextAction: 'Check workspace directory and DB integrity. Try `pd runtime diagnostics`.',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`Error: ${result.reason}`);
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
  } finally {
    await stateManager.close();
  }
}

// ── Approve Command (Bug-M fix: CLI closed loop) ──────────────────────────────
//
// Bug-M root cause: `pd activation` had dispatch/list/edit/deactivate but no
// `approve`. Owners who completed `dispatch → edit` via CLI had to switch to
// Console to approve. This handler closes the CLI loop by reusing the same
// ApprovalQueue + ApprovalCompletionService that the Console model uses,
// without depending on the pd-console package (which is a private Web UI).

interface ActivationApproveOptions {
  workspace?: string;
  approvalId?: string;
  decidedBy?: string;
  note?: string;
  json?: boolean;
  /** PD_PROMPT_CAPACITY_V1 R-A1/R-B2: request-level target host for the prompt capacity precheck. */
  targetHost?: 'openclaw' | 'codex' | 'workbuddy';
  retryActivation?: boolean;
  confirmIntent?: boolean;
}

interface ApproveResult {
  ok: boolean;
  approvalId: string;
  activationId?: string;
  decision?: string;
  reason?: string;
  nextAction?: string;
  approvalRolledBack?: boolean;
  /** Structured dispatcher diagnostic preserved for --json consumers. */
  activationReason?: string;
  activationNextAction?: string;
  /**
   * rc-9: the activation is committed but the ledger principle could not be
   * upgraded to 'active' — the ledger may be out of sync with `activations`.
   */
  ledgerWarning?: string;
}

export async function handleActivationApprove(
  opts: ActivationApproveOptions,
  readVerifiedSourceRuleIdentity?: LedgerIdentityLookupDeps['readVerifiedSourceRuleIdentity'],
  composeMachineRuleProof?: (connection:SqliteConnection)=>Pick<LedgerIdentityLookupDeps,
    'readVerifiedSourceRuleIdentity'|'machineSourceDecisionAuthority'>,
): Promise<void> {
  if (!opts.approvalId) {
    const result: ApproveResult = {
      ok: false,
      approvalId: '',
      reason: 'approval_id_required',
      nextAction: 'Provide --approval-id <id>. Run `pd approval list` to see pending approvals.',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error('Error: --approval-id is required');
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
    return;
  }

  const decidedBy = opts.decidedBy ?? 'cli-operator';
  // PD_PROMPT_CAPACITY_V1 R-A1: request-level target host must be a known
  // host kind — validated before ANY read or write (cli-2/cli-5).
  if (opts.targetHost !== undefined && opts.targetHost !== 'openclaw' && opts.targetHost !== 'codex' && opts.targetHost !== 'workbuddy') {
    const result: ApproveResult = {
      ok: false,
      approvalId: opts.approvalId,
      reason: `invalid_target_host: ${opts.targetHost}`,
      nextAction: 'Pass --target-host openclaw, --target-host codex, or --target-host workbuddy, or omit it to use workspace host facts.',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`Error: ${result.reason}`);
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
    return;
  }
  // CodeRabbit review fix (cli-1-strict-json): declare stateManager outside
  // try so the finally block can close it, but resolve workspace INSIDE try
  // so resolveWorkspaceDir() failures are caught and routed through --json.
  let stateManager: RuntimeStateManager | null = null;

  try {
    const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
    stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });
    await stateManager.initialize();
    const sqliteConn = stateManager.connection;
    const piArtifactStore = new SqlitePIArtifactStore(sqliteConn);
    const artifactReadModel = {
      getArtifactById: async (id: string): Promise<PIArtifactSnapshot | null> => {
        const rec = await piArtifactStore.getArtifactById(id);
        return rec ? toSnapshot(rec) : null;
      },
    };
    const machineProof=(composeMachineRuleProof??createWorkspaceSourceRuleGovernance(workspaceDir))(sqliteConn);
    const ledgerIdentity = sourceRuleOwnerReview.workspaceIdentity({
      workspaceDir, connection: sqliteConn, getArtifactById: artifactReadModel.getArtifactById,
      readVerifiedSourceRuleIdentity,
      ...machineProof,
    });
    const approvalQueueStore = new SqliteApprovalQueueStore(sqliteConn, ledgerIdentity);
    const queue = new ApprovalQueue(approvalQueueStore);

    // PRI-634-F R2 (review P1): a code_tool_hook approval completing into an
    // activation must resolve the host tool registry from workspace
    // provenance — refuse BEFORE the approval write when unavailable, so no
    // half-approved state is created and the operator gets a nextAction.
    const pendingApproval = await queue.getById(opts.approvalId);
    const approvalChannel = pendingApproval?.channel;
    const approveToolSemantics = resolveWorkspaceToolSemantics(workspaceDir);
    if (approvalChannel === 'code_tool_hook' && !approveToolSemantics.ok) {
      const result: ApproveResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: approveToolSemantics.reason,
        nextAction: approveToolSemantics.nextAction,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`approvalId: ${result.approvalId}`);
        console.log(`  reason:    ${result.reason}`);
        console.log(`  nextAction: ${result.nextAction}`);
      }
      process.exitCode = 1;
      return;
    }
    // RulePolicy shadow approval: the activation commits together with the
    // Owner's digest-binding decision, so the authenticated Owner identity
    // (env > ~/.pd/owner.json, the same resolver as every other CLI Owner
    // action) is required. Refuse BEFORE the approval write (cli-5): the
    // approval stays pending and nothing is mutated.
    let shadowOwnerDecision: { ownerId: string; credentialId: string; authenticationMethod: 'cli_owner_credential' } | undefined;
    if (approvalChannel === 'code_tool_hook') {
      const ownerIdentity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
      if (ownerIdentity.ownerId !== null && ownerIdentity.credentialId !== null) {
        shadowOwnerDecision = { ownerId: ownerIdentity.ownerId, credentialId: ownerIdentity.credentialId, authenticationMethod: 'cli_owner_credential' };
      } else if (pendingApproval?.status === 'pending') {
        const result: ApproveResult = {
          ok: false,
          approvalId: opts.approvalId,
          reason: `owner_identity_required: approving a rule into shadow records the Owner decision that binds the approved artifact content, and no Owner identity is available (${ownerIdentity.error ?? ownerIdentity.source}).`,
          nextAction: 'Register the Owner identity (Console Settings, or set PD_OWNER_ID and PD_OWNER_CREDENTIAL_ID), then re-run `pd runtime activation approve`. The approval stays pending.',
        };
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.error(`Error: ${result.reason}`);
          console.error(`Next action: ${result.nextAction}`);
        }
        process.exitCode = 1;
        return;
      }
    }
    // R-B3: set when the approved artifact is a revision of a live prompt
    // activation (version replacement); consumed by the completion service.
    let supersedeActivationId: string | undefined;
    let supersedeArtifactId: string | undefined;

    // PD_PROMPT_CAPACITY_V1 R-B2: prompt-channel approvals pass the SAME
    // route-aware single-artifact capacity precheck as the Console (one
    // shared host-runtime implementation), BEFORE any governance write. The
    // precheck re-reads the CURRENT approval artifact and route/config at
    // submit time; refusal keeps the approval pending with a structured
    // reason + nextAction (cli-5: failed validation performs no mutation).
    if (approvalChannel === 'prompt' && (pendingApproval?.status === 'pending' || (pendingApproval?.status === 'approved' && opts.retryActivation === true))) {
      let deliverability;
      try {
        deliverability = await checkPromptArtifactDeliverabilityById({
          workspaceDir,
          artifactId: pendingApproval.artifactId,
          ...(opts.targetHost !== undefined ? { targetHost: opts.targetHost } : {}),
          // PRI-1137 final review P2: this approve decision stamps
          // `authority="owner"` on the artifact — bill that annotation, not
          // the pre-approval system_policy default.
          authority: 'owner',
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        deliverability = { status: 'unconfirmed' as const, reason: `prompt_capacity_precheck_failed: ${errMsg}`, nextAction: 'check the workspace .pd/state.db readability and retry the approval' };
      }
      // SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6.3: model_dependent is NOT a
      // refusal — the entry fits within the supported budget range and its
      // injectability depends on the runtime model. The approval proceeds
      // with an observable notice (rc-9); only undeliverable/unconfirmed
      // refuse as before. cli-1: in --json mode stdout stays exactly the
      // machine-readable result — the notice goes to stderr there.
      if (deliverability.status === 'model_dependent') {
        const notice = `prompt_capacity_model_dependent: this principle's own serialized entry is ${deliverability.costChars} chars — it fits the supported ${deliverability.budgetMinChars}..${deliverability.budgetMaxChars} budget range only on larger-context models; it may be excluded at runtime on smaller-context models. ${deliverability.nextAction}`;
        if (opts.json) {
          console.error(notice);
        } else {
          console.log(`notice: ${notice}`);
        }
      } else if (deliverability.status !== 'deliverable') {
        const detail = deliverability.status === 'undeliverable'
          ? `single_item_exceeds_budget: this principle's own serialized entry is ${deliverability.costChars} chars > the ${deliverability.budget}-char maximum supported budget on the ${deliverability.route === 'shared_render' ? 'shared full-render' : 'list-entry'} route${deliverability.hostKind !== undefined ? ` (host ${deliverability.hostKind})` : ''} — approving it could never inject it`
          : deliverability.reason;
        const perHostNote = deliverability.status === 'unconfirmed' && deliverability.perHost !== undefined
          ? ` per-host fit: ${deliverability.perHost.map((entry) => `${entry.hostKind}=${entry.tierFit}(${entry.costChars}c)`).join(', ')}`
          : '';
        const result: ApproveResult = {
          ok: false,
          approvalId: opts.approvalId,
          reason: `prompt_capacity_refused: ${detail}${perHostNote}`,
          nextAction: deliverability.nextAction,
        };
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(`approvalId: ${result.approvalId}`);
          console.log(`  reason:    ${result.reason}`);
          console.log(`  nextAction: ${result.nextAction}`);
        }
        process.exitCode = 1;
        return;
      }

      // PD_PROMPT_CAPACITY_V1 R-B3: approving a REVISION of a live prompt
      // activation means version replacement — detect the supersede target
      // through the same core helper the Console uses (fails closed on
      // ambiguity) and pass it into the completion service so the commit is
      // atomic (new activation + supersede decision + old deactivation).
      const detection = await detectPromptReplacementTarget({
        approvalArtifactId: pendingApproval.artifactId,
        getArtifactById: async (artifactId) => {
          const rec = await new SqlitePIArtifactStore(sqliteConn).getArtifactById(artifactId);
          return rec ? toSnapshot(rec) : null;
        },
        listPromptActivations: async () => new SqliteActivationStateStore(sqliteConn).listPromptActivations(),
        listReplacementSupersedeActivationIds: async () => new SqliteActivationStateStore(sqliteConn).listPromptReplacementSupersedeActivationIds(),
      });
      if (!detection.ok) {
        const result: ApproveResult = {
          ok: false,
          approvalId: opts.approvalId,
          reason: `prompt_replacement_refused: ${detection.error}`,
          nextAction: detection.nextAction,
        };
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(`approvalId: ${result.approvalId}`);
          console.log(`  reason:    ${result.reason}`);
          console.log(`  nextAction: ${result.nextAction}`);
        }
        process.exitCode = 1;
        return;
      }
      supersedeActivationId = detection.target?.supersededActivationId;
        supersedeArtifactId = detection.target?.supersededArtifactId;
      if (pendingApproval.status === 'pending' && detection.target !== null && opts.confirmIntent !== true) {
        const result: ApproveResult = { ok: false, approvalId: opts.approvalId, reason: 'revision_intent_review_required', nextAction: `Review the complete old/new statement and intent fields with pd artifact show ${detection.target.supersededArtifactId} --workspace ${JSON.stringify(workspaceDir)} --json and pd artifact show ${pendingApproval.artifactId} --workspace ${JSON.stringify(workspaceDir)} --json (or Console Focus), then pass --confirm-intent with this approval.` };
        if (opts.json) console.log(JSON.stringify(result, null, 2));
        else console.error(`Error: ${result.reason}; nextAction=${result.nextAction}`);
        process.exitCode = 1;
        return;
      }
    }

    // SPEC-RULECODE-APPROVED-REVISION-001 §B: approving a revised RulePolicy
    // artifact replaces its superseded shadow in the SAME transaction as the
    // new activation (mirroring ApprovalsConsoleModel). Detection fails closed
    // on ambiguity and refuses to silently downgrade a live rule.
    if (pendingApproval !== null && approvalChannel === 'code_tool_hook' && (pendingApproval.status === 'pending' || (pendingApproval.status === 'approved' && opts.retryActivation === true))) {
      const detection = await detectRuleReplacementTarget({
        approvalArtifactId: pendingApproval.artifactId,
        getArtifactById: async (artifactId) => {
          const rec = await new SqlitePIArtifactStore(sqliteConn).getArtifactById(artifactId);
          return rec ? toSnapshot(rec) : null;
        },
        listRuleActivations: async () => new SqliteActivationStateStore(sqliteConn).listCodeToolHookActivations(),
      });
      if (!detection.ok) {
        // An unreadable NEW artifact is not a replacement decision: the
        // activation path already reports it with a precise reason. Only
        // replacement-specific refusals stop here.
        if (!detection.error.startsWith('rule_replacement_artifact_unreadable')) {
          const result: ApproveResult = {
            ok: false,
            approvalId: opts.approvalId,
            reason: `rule_replacement_refused: ${detection.error}`,
            nextAction: detection.nextAction,
          };
          if (opts.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(`approvalId: ${result.approvalId}`);
            console.log(`  reason:    ${result.reason}`);
            console.log(`  nextAction: ${result.nextAction}`);
          }
          process.exitCode = 1;
          return;
        }
      } else {
        supersedeActivationId = detection.target?.supersededActivationId;
        supersedeArtifactId = detection.target?.supersededArtifactId;
      }
    }

    // A first machine-source approval must bind the configured authenticated
    // Owner, never a CLI display label; ordinary historical rows are unchanged.
    const machineArtifact=shadowOwnerDecision&&pendingApproval?await artifactReadModel.getArtifactById(pendingApproval.artifactId):null;
    const approvedBy=shadowOwnerDecision&&machineArtifact&&sourceRuleOwnerReview.isMachineArtifact(machineArtifact.contentJson)
      ?shadowOwnerDecision.ownerId:decidedBy;
    // Step 1: approve the pending approval record.
    let approvalResult: ApprovalDecisionResult;
    try {
      approvalResult = pendingApproval?.status === 'approved' && opts.retryActivation === true
        ? { ok: true, record: pendingApproval }
        : await queue.approve(opts.approvalId, approvedBy, opts.note);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const result: ApproveResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: `approve_write_failed: ${errMsg}`,
        nextAction: 'Check workspace DB integrity. Try `pd runtime diagnostics`.',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Error: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      return;
    }

    if (!approvalResult.ok) {
      // Preserve structured pre-write refusal; it is NOT an existing decision.
      const reason = approvalResult.error === 'not_found'
        ? 'approval_not_found'
        : approvalResult.error === 'already_decided'
          ? `already_decided: status is ${approvalResult.status}`
          : `${approvalResult.error}: ${approvalResult.reason}`;
      const nextAction = approvalResult.error === 'not_found'
        ? 'Check the approval ID. Run `pd approval list` to see pending approvals.'
        : approvalResult.error === 'already_decided'
          ? 'Only pending approvals can be approved. The approval is already decided.'
          : approvalResult.nextAction;
      const result: ApproveResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason,
        nextAction,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Error: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      return;
    }

    const preserveMachineDecision=sourceRuleOwnerReview.preserveRecordedDecision(sqliteConn,approvalResult.record.artifactId);
    // Step 2: dispatch activation via ApprovalCompletionService (handles
    // idempotency, feature flag, and rollback on failure).
    const activationStateStore = new SqliteActivationStateStore(sqliteConn,machineProof?.machineSourceDecisionAuthority);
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
    const completionService = new ApprovalCompletionService(
      approvalQueueStore,
      dispatcher,
      activationStateStore,
    );

    let completionResult: ApprovalCompletionResult;
    try {
      completionResult = await completionService.completeApproval({
        approvalId: opts.approvalId,
        actor: { kind: 'human', userId: approvedBy },
        now: new Date().toISOString(),
        ...(shadowOwnerDecision !== undefined ? { shadowOwnerDecision } : {}),
        ...(supersedeActivationId !== undefined ? { supersedeActivationId, supersedeArtifactId, supersedeDecidedBy: approvalResult.record.decidedBy ?? 'unknown' } : {}),
      });
    } catch (err) {
      // Prompt failures preserve the approved Owner decision; retry runs the
      // current capacity gate again. Other channels keep their existing rollback.
      const errMsg = err instanceof Error ? err.message : String(err);
      let approvalRolledBack = false;
      if (approvalChannel !== 'prompt'&&!preserveMachineDecision) {
        try {
          const rollbackResult = await queue.resetToPending(opts.approvalId);
          approvalRolledBack = rollbackResult.ok;
        } catch { /* best-effort rollback */ }
      }
      const result: ApproveResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: preserveMachineDecision?'machine_source_observation_not_started':`activation_completion_failed: ${errMsg}`,
        nextAction: preserveMachineDecision
          ? '你的批准已保留，规则没有启动。来源证据和权限需重新核实，不需要重新关联或批准。'
          : approvalRolledBack
          ? 'Approval rolled back to pending. Fix the issue and re-run `pd activation approve --approval-id <id>`.'
          : `Approval remains 'approved'. Run \`pd runtime activation approve --approval-id ${opts.approvalId} --retry-activation\` to retry activation.`,
        approvalRolledBack,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Error: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      return;
    }

    if (!completionResult.ok || (completionResult.decision.decision !== 'activated' && completionResult.decision.decision !== 'already_activated')) {
      // Service orchestration success is not activation success: refusals
      // must be failed CLI results, with the prompt Owner decision retained.
      let approvalRolledBack = false;
      if (approvalChannel !== 'prompt'&&!preserveMachineDecision) {
        try {
          const rollbackResult = await queue.resetToPending(opts.approvalId);
          approvalRolledBack = rollbackResult.ok;
        } catch { /* best-effort rollback */ }
      }
      const decisionReason = completionResult.ok ? activationDecisionDiagnostic(completionResult.decision, 'reason') : undefined;
      const decisionNextAction = completionResult.ok ? activationDecisionDiagnostic(completionResult.decision, 'nextAction') : undefined;
      const result: ApproveResult = {
        ok: false,
        approvalId: opts.approvalId,
        reason: preserveMachineDecision?'machine_source_observation_not_started':`activation_failed: ${!completionResult.ok ? completionResult.reason : completionResult.decision.decision}`,
        nextAction: preserveMachineDecision
          ? '你的批准已保留，规则没有启动。来源证据和权限需重新核实，不需要重新关联或批准。'
          : approvalRolledBack
          ? `Approval rolled back to pending. ${!completionResult.ok ? completionResult.nextAction : 'Inspect the activation refusal and retry.'}`
          : `Approval remains 'approved'. Retry with pd runtime activation approve --approval-id ${opts.approvalId} --retry-activation${opts.targetHost === undefined ? '' : ` --target-host ${opts.targetHost}`}.`,
        approvalRolledBack,
        ...(!completionResult.ok || decisionReason !== undefined ? { activationReason: !completionResult.ok ? completionResult.reason : decisionReason } : {}),
        ...(!completionResult.ok || decisionNextAction !== undefined ? { activationNextAction: !completionResult.ok ? completionResult.nextAction : decisionNextAction } : {}),
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Error: ${result.reason}`);
        console.error(`Next action: ${result.nextAction}`);
      }
      process.exitCode = 1;
      return;
    }

    // Step 3: success — surface activation result. The ledger upgrade uses the
    // post-approve record's artifactId (the source of truth after an edit), and
    // also runs on a retry of an already-committed activation so it repairs a
    // ledger left at 'candidate' by an earlier approval — without overriding a
    // lifecycle decision the Owner made since.
    const approvedArtifact = await artifactReadModel.getArtifactById(approvalResult.record.artifactId);
    // Starting the machine rule's shadow never changes the principle’s own status.
    const ledgerWarning = approvedArtifact && sourceRuleOwnerReview.isMachineArtifact(approvedArtifact.contentJson)
      ? undefined : await upgradeLedgerPrincipleAfterActivation({
      workspaceDir,
      connection: sqliteConn,
      getArtifactById: artifactReadModel.getArtifactById,
      artifactId: approvalResult.record.artifactId,
      activationAlreadyCommitted: completionResult.decision.decision === 'already_activated',
    });
    const result: ApproveResult = {
      ok: true,
      approvalId: opts.approvalId,
      activationId: completionResult.activationId,
      decision: completionResult.decision.decision,
      nextAction: 'pd activation list',
      ...(ledgerWarning !== undefined ? { ledgerWarning } : {}),
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Approval approved: ${result.approvalId}`);
      console.log(`  activationId: ${result.activationId ?? 'N/A'}`);
      console.log(`  decision: ${result.decision}`);
      if (ledgerWarning !== undefined) console.log(`  warning: ${ledgerWarning}`);
      console.log(`Next action: ${result.nextAction}`);
    }
  } catch (err: unknown) {
    // P2 #5: initialize/DB exceptions must not break --json contract.
    const errMsg = err instanceof Error ? err.message : String(err);
    const result: ApproveResult = {
      ok: false,
      approvalId: opts.approvalId ?? '',
      reason: `initialize_failed: ${errMsg}`,
      nextAction: 'Check workspace directory and DB integrity. Try `pd runtime diagnostics`.',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error(`Error: ${result.reason}`);
      console.error(`Next action: ${result.nextAction}`);
    }
    process.exitCode = 1;
  } finally {
    // stateManager may be null if resolveWorkspaceDir() threw before assignment.
    await stateManager?.close();
  }
}

// ── Commander Wiring (CLI gate rule 7: test the real command wiring) ─────────
//
// Extracted so parser-level tests can exercise the actual flag registration
// without importing all of `index.ts`. Mirrors `registerRunRuleHostCommand`.

export function registerRuntimeActivationPromoteCommand(parent: Command): Command {
  return parent
    .command('promote')
    .description('Promote a code_tool_hook activation from shadow observation to live blocking')
    .requiredOption('--activation-id <id>', 'Shadow activation ID to promote')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--dry-run', 'Validate eligibility without changing activation state')
    .option('--confirm', 'Confirm promotion to live blocking')
    .option('--artifact-id <id>', 'Expected artifact ID from Owner review')
    .option('--artifact-digest <digest>', 'Expected artifact digest from Owner review')
    .option('--control-version <n>', 'Expected activation control version', (value) => Number.parseInt(value, 10))
    .option('--enforcement-start <level>', 'RulePolicy Owner enforcement start: observe, remind, block or pushback (pushback only for a rule checked after the turn)')
    .option('--escalate-after-reminders <n|never>', 'RulePolicy reminder count before block, or never')
    .option('--waiver-quota <n>', 'RulePolicy waiver quota for the session (0-3)', (value) => Number.parseInt(value, 10))
    .option('--idempotency-key <key>', 'Idempotency key for the Owner decision')
    .option('--reason <code>', 'Owner decision reason code')
    .option('--note <text>', 'Required CLI Owner review note')
    .option('--json', 'Output raw JSON')
    .action(async (opts) => {
      await handleRuntimeActivationPromote({
        activationId: opts.activationId,
        workspace: opts.workspace,
        dryRun: opts.dryRun,
        confirm: opts.confirm,
        json: opts.json,
        artifactId: opts.artifactId,
        artifactDigest: opts.artifactDigest,
        controlVersion: opts.controlVersion,
        enforcementStart: opts.enforcementStart,
        escalateAfterReminders: opts.escalateAfterReminders,
        waiverQuota: opts.waiverQuota,
        idempotencyKey: opts.idempotencyKey,
        reasonCode: opts.reason,
        note: opts.note,
      });
    });
}

// PRI-493: Extracted helpers for parser-level flag-wiring tests (cli-7).
// Mirrors registerRuntimeActivationPromoteCommand — single source of truth
// shared with index.ts. Flag typos in production surface at parseAsync time.

export function registerRuntimeActivationDeactivateCommand(parent: Command): Command {
  return parent
    .command('deactivate')
    .description('Deactivate an activation by activation ID')
    .requiredOption('--activation-id <id>', 'Activation ID to deactivate')
    .option('--reason-code <code>', 'Structured governance reason code (default: cli_deactivate_requested)')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--json', 'Output raw JSON')
    .option('--dry-run', 'Validate the deactivation entry without deactivating (recovery reachability probe; no audit write, no mutation)')
    .action(async (opts) => {
      await handleRuntimeActivationDeactivate({
        activationId: opts.activationId,
        dryRun: opts.dryRun,
        workspace: opts.workspace,
        reasonCode: opts.reasonCode,
        json: opts.json,
      });
    });
}

export function registerRuntimeActivationListCommand(parent: Command): Command {
  return parent
    .command('list')
    .description('List all activations for a workspace')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('-c, --channel <channel>', 'Filter by channel (prompt|code_tool_hook)')
    .option('--include-deactivated', 'Include deactivated records in output')
    .option('--json', 'Output raw JSON')
    .action(async (opts) => {
      await handleRuntimeActivationList({
        workspace: opts.workspace,
        channel: opts.channel,
        includeDeactivated: opts.includeDeactivated,
        json: opts.json,
      });
    });
}

export function registerRuntimeActivationDispatchCommand(parent: Command): Command {
  return parent
    .command('dispatch')
    .description('Dispatch a rollout-reviewed artifact: queues Owner approval (activation requires approval; PRI-811 Phase B)')
    .option('-a, --artifact-id <id>', 'PIArtifact ID to activate')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('-c, --channel <channel>', 'Activation channel (prompt|defer_archive)', 'prompt')
    .option('--dry-run', 'Dry-run mode (default, no writes)')
    .option('--confirm', 'Confirm and write the approval-queue entry')
    .option('--json', 'Output raw JSON')
    .action(async (opts) => {
      await handleRuntimeActivationDispatch({
        workspace: opts.workspace,
        artifactId: opts.artifactId,
        channel: opts.channel,
        dryRun: opts.dryRun,
        confirm: opts.confirm,
        json: opts.json,
      });
    });
}

export function registerRuntimeActivationApproveCommand(parent: Command): Command {
  return parent
    .command('approve')
    .description('Approve a pending approval and dispatch its activation')
    .requiredOption('-a, --approval-id <id>', 'Approval ID to approve')
    .option('--decided-by <user>', 'Reviewer name (default: cli-operator)')
    .option('--note <text>', 'Optional approval note')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--json', 'Output raw JSON')
    .option('--target-host <host>', 'Request-level target host for the prompt capacity precheck (openclaw|codex|workbuddy); omit to use workspace host facts')
    .option('--retry-activation', 'Retry activation of an already approved record without changing its Owner decision')
    .option('--confirm-intent', 'Confirm that the revised statement preserves the reviewed Owner intent')
    .action(async (opts) => {
      await handleActivationApprove({
        approvalId: opts.approvalId,
        decidedBy: opts.decidedBy,
        note: opts.note,
        workspace: opts.workspace,
        json: opts.json,
        ...(typeof opts.targetHost === 'string' && opts.targetHost.length > 0 ? { targetHost: opts.targetHost } : {}),
        retryActivation: opts.retryActivation === true,
        confirmIntent: opts.confirmIntent === true,
      });
    });
}

export interface RuntimeActivationJournalOptions {
  workspace?: string;
  since?: string;
  until?: string;
  host?: string;
  maxInvocations?: string;
  maxDateFiles?: string;
  maxFileBytes?: string;
  maxTerminalVariants?: string;
}

/**
 * PRI-1109: thin CLI wrapper over the read-only reconciler in
 * @principles/host-runtime. All semantic decisions live in the library; this
 * handler only parses options, prints the library's single JSON document to
 * stdout, routes diagnostics to stderr, and sets the exit code.
 */
export async function handleRuntimeActivationJournal(opts: RuntimeActivationJournalOptions): Promise<void> {
  const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  const limits: {
    maxInvocations?: number;
    maxDateFilesPerDir?: number;
    maxFileBytes?: number;
    maxTerminalVariantsPerInvocation?: number;
  } = {};
  if (opts.maxInvocations !== undefined) limits.maxInvocations = Number(opts.maxInvocations);
  if (opts.maxDateFiles !== undefined) limits.maxDateFilesPerDir = Number(opts.maxDateFiles);
  if (opts.maxFileBytes !== undefined) limits.maxFileBytes = Number(opts.maxFileBytes);
  if (opts.maxTerminalVariants !== undefined) limits.maxTerminalVariantsPerInvocation = Number(opts.maxTerminalVariants);

  const result = reconcileAdaptiveJournal({
    workspaceDir,
    ...(opts.since !== undefined ? { since: opts.since } : {}),
    ...(opts.until !== undefined ? { until: opts.until } : {}),
    ...(opts.host !== undefined ? { host: opts.host } : {}),
    limits,
  });

  if (!result.ok) {
    // cli-1-strict-json: stdout carries exactly one machine-readable document.
    console.log(JSON.stringify(result, null, 2));
    console.error(`[activation journal] ${result.error.code}: ${result.error.message}`);
    console.error(`[activation journal] nextAction: ${result.error.nextAction}`);
    process.exitCode = 2;
    return;
  }

  const {report} = result;
  console.log(JSON.stringify(report, null, 2));
  console.error(
    `[activation journal] effective window: ${report.request.window.start} ~ ${report.request.window.end}`
      + ` (endIsNow=${report.request.window.endIsNow}, clampedByRetention=${report.request.window.clampedByRetention})`,
  );
  console.error(
    `[activation journal] coverage=${report.coverage.status} filesRead=${report.coverage.filesRead}`
      + ` invocations=${report.totals.uniqueInvocations ?? 'unknown'}`,
  );
  if (report.coverage.status === 'unavailable') {
    console.error('[activation journal] no readable log directory: result is unknown, not zero invocations');
    process.exitCode = 3;
    return;
  }
  if (report.outputTruncated) {
    console.error('[activation journal] output truncated: reported counts are lower bounds');
  }
}

export function registerRuntimeActivationJournalCommand(parent: Command): Command {
  return parent
    .command('journal')
    .description('Read-only reconciliation of adaptive_delivery journal records (never writes, never runs a model)')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--since <iso>', 'Explicit window start (ISO timestamp; default: 7 days before the window end)')
    .option('--until <iso>', 'Explicit window end (ISO timestamp; default: now)')
    .option('--host <host>', 'Host identity to reconcile', 'openclaw')
    .option('--max-invocations <n>', 'Maximum invocations emitted (default: 1000)')
    .option('--max-date-files <n>', 'Maximum date files read per log directory (default: 9)')
    .option('--max-file-bytes <n>', 'Maximum bytes read per file (default: 4194304)')
    .option('--max-terminal-variants <n>', 'Maximum terminal variants per invocation (default: 5)')
    .action(async (opts) => {
      await handleRuntimeActivationJournal({
        workspace: opts.workspace,
        since: opts.since,
        until: opts.until,
        host: opts.host,
        maxInvocations: opts.maxInvocations,
        maxDateFiles: opts.maxDateFiles,
        maxFileBytes: opts.maxFileBytes,
        maxTerminalVariants: opts.maxTerminalVariants,
      });
    });
}

export interface RuntimeActivationLinkOptions {
  workspace?: string;
  since?: string;
  until?: string;
  host?: string;
  json?: boolean;
  maxInvocations?: string;
  maxDateFiles?: string;
  maxFileBytes?: string;
  maxEventLines?: string;
  maxTrajectoryRows?: string;
}

/**
 * PRI-1114: thin CLI wrapper over the read-only behavior linkage in
 * @principles/host-runtime. All association semantics live in the library.
 * stdout carries exactly one JSON document; diagnostics go to stderr.
 */
export async function handleRuntimeActivationLink(opts: RuntimeActivationLinkOptions): Promise<void> {
  const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  const limits: {
    maxInvocations?: number;
    maxDateFilesPerDir?: number;
    maxFileBytes?: number;
    maxEventLogLines?: number;
    maxTrajectoryRows?: number;
  } = {};
  if (opts.maxInvocations !== undefined) limits.maxInvocations = Number(opts.maxInvocations);
  if (opts.maxDateFiles !== undefined) limits.maxDateFilesPerDir = Number(opts.maxDateFiles);
  if (opts.maxFileBytes !== undefined) limits.maxFileBytes = Number(opts.maxFileBytes);
  if (opts.maxEventLines !== undefined) limits.maxEventLogLines = Number(opts.maxEventLines);
  if (opts.maxTrajectoryRows !== undefined) limits.maxTrajectoryRows = Number(opts.maxTrajectoryRows);

  const result = linkAdaptiveBehaviorEvidence({
    workspaceDir,
    ...(opts.since !== undefined ? { since: opts.since } : {}),
    ...(opts.until !== undefined ? { until: opts.until } : {}),
    ...(opts.host !== undefined ? { host: opts.host } : {}),
    limits,
  });

  if (!result.ok) {
    console.log(JSON.stringify(result, null, 2));
    console.error(`[activation link] ${result.error.code}: ${result.error.message}`);
    console.error(`[activation link] nextAction: ${result.error.nextAction}`);
    process.exitCode = 2;
    return;
  }

  const {report} = result;
  console.log(JSON.stringify(report, null, 2));
  console.error(
    `[activation link] window: ${report.request.window.start} ~ ${report.request.window.end}`
      + ` invocations=${report.totals.invocations} strong_run=${report.totals.byAssociation.strong_run}`,
  );
  console.error(
    `[activation link] coverage complete=${report.coverage.complete}`
      + ` journal=${report.coverage.journal.status}`
      + ` trajectory=${report.coverage.trajectory.status}`,
  );
  if (report.coverage.journal.status === 'unavailable') {
    console.error('[activation link] no readable journal directory: association is unknown, not absent');
    process.exitCode = 3;
  }
}

export function registerRuntimeActivationLinkCommand(parent: Command): Command {
  return parent
    .command('link')
    .description('Read-only linkage of interventions to run-level actions, corrections and task outcomes (never writes, never runs a model)')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--since <iso>', 'Explicit window start (ISO timestamp; default: 7 days before the window end)')
    .option('--until <iso>', 'Explicit window end (ISO timestamp; default: now)')
    .option('--host <host>', 'Host identity to link', 'openclaw')
    .option('--max-invocations <n>', 'Maximum invocations emitted (default: 1000)')
    .option('--max-date-files <n>', 'Maximum date files read per log directory (default: 9)')
    .option('--max-file-bytes <n>', 'Maximum bytes read per file (default: 4194304)')
    .option('--max-event-lines <n>', 'Maximum EventLog lines parsed (default: 20000)')
    .option('--max-trajectory-rows <n>', 'Maximum trajectory rows read (default: 5000)')
    .option('--json', 'Output the JSON document (this read-only command always emits JSON)')
    .action(async (opts) => {
      await handleRuntimeActivationLink({
        workspace: opts.workspace,
        since: opts.since,
        until: opts.until,
        host: opts.host,
        json: opts.json,
        maxInvocations: opts.maxInvocations,
        maxDateFiles: opts.maxDateFiles,
        maxFileBytes: opts.maxFileBytes,
        maxEventLines: opts.maxEventLines,
        maxTrajectoryRows: opts.maxTrajectoryRows,
      });
    });
}
