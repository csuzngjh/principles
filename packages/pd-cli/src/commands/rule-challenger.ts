/**
 * Owner-facing RulePolicy challenger governance commands.
 * Approval and rollback use RuleCodeOwnerDecisionService; rejection uses the dedicated
 * atomic challenger rejection path. No path can make a candidate live without an
 * authenticated configured_owner promote_live decision.
 */
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Command } from 'commander';
import {
  RuntimeStateManager,
  SqliteActivationSafetyStore,
  RuleCodeOwnerDecisionService,
  SqlitePIArtifactStore,
  SqliteConnection,
  computeArtifactDigest,
  isFeatureEnabled,
  resolveOwnerIdentity,
  defaultOwnerIdentityHomeDir,
  type ActivationDecisionRecord,
  type OwnerPromotionActor,
  type OwnerPromotionResult,
  type PromotionRollbackActivationBinding,
} from '@principles/core/runtime';
import {
  evaluatePolicyChallengerPromotionReadiness,
  evaluatePolicyRollbackPromotionReadiness,
  loadActivePolicies,
  policyRollbackActivationIdentity,
  readPolicyChallengerStatuses,
} from '@principles/host-runtime';
import { validateRulePolicyArtifactContent, validatePolicyEnforcement, type PolicyEnforcement } from '@principles/core/runtime/internalization/rule-policy-gate';
import { authorizeGovernanceAction } from 'principles-disciple/governance-audit';
import { emitResult } from '../services/cli-output.js';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { loadPdConfig, computeFlagsFromLoadResult } from '../services/pd-config-loader.js';

interface BaseOptions { workspace?: string; json?: boolean }
interface StatusOptions extends BaseOptions { activationId?: string }
interface ApproveOptions extends BaseOptions {
  activationId?: string; confirm?: boolean; dryRun?: boolean; note?: string; reasonCode?: string;
  enforcementStart?: string; escalateAfterReminders?: string; waiverQuota?: string;
}
interface RejectOptions extends BaseOptions { activationId?: string; reason?: string; reasonCode?: string }
interface RollbackOptions extends BaseOptions {
  targetArtifactId?: string; currentArtifactId?: string; confirm?: boolean; dryRun?: boolean; note?: string; reasonCode?: string;
  enforcementStart?: string; escalateAfterReminders?: string; waiverQuota?: string;
}
interface VersionsOptions extends BaseOptions { lineageId?: string }

type Output = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: string | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function emit(json: boolean, output: Output, failed = false): void {
  emitResult(output, {
    json,
    formatText: (value) => {
      if (value.status === 'refused') return `Error: ${String(value.reason)}\n→ ${String(value.nextAction)}`;
      if (value.command === 'status') return JSON.stringify(value, null, 2);
      return `${String(value.decision ?? value.status)}: ${String(value.activationId ?? value.targetArtifactId ?? '')}\n${String(value.summary ?? '')}${value.nextAction === undefined ? '' : `\n→ ${String(value.nextAction)}`}`;
    },
  });
  if (failed) process.exitCode = 1;
}

// eslint-disable-next-line @typescript-eslint/max-params -- the optional structured payload is part of every refusal.
function refuse(json: boolean, reason: string, nextAction: string, extra: Output = {}): void {
  emit(json, { status: 'refused', reason, nextAction, ...extra }, true);
}

function workspaceOf(value: string | undefined): { ok: true; workspaceDir: string } | { ok: false; message: string } {
  try {
    return { ok: true, workspaceDir: value === undefined ? resolveWorkspaceDir() : path.resolve(value) };
  } catch (error: unknown) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

function ownerActor(): { ok: true; actor: OwnerPromotionActor } | { ok: false } {
  const identity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
  if (!identity.ownerId || !identity.credentialId) return { ok: false };
  const operatorId = process.env.USERNAME?.trim() || process.env.USER?.trim();
  return {
    ok: true,
    actor: {
      principal: { kind: 'configured_owner', ownerId: identity.ownerId },
      authentication: { method: 'cli_owner_credential', credentialId: identity.credentialId },
      ...(operatorId ? { operator: { kind: 'local_user', operatorId } } : {}),
    },
  };
}

function parseEnforcement(opts: { enforcementStart?: string; escalateAfterReminders?: string; waiverQuota?: string }): { ok: true; enforcement: PolicyEnforcement } | { ok: false; reason: string } {
  const start = nonEmpty(opts.enforcementStart);
  const escalateRaw = nonEmpty(opts.escalateAfterReminders);
  const quotaRaw = nonEmpty(opts.waiverQuota);
  if (start === null || escalateRaw === null || quotaRaw === null) return { ok: false, reason: 'enforcement_explicit_choice_required' };
  // pushback is a legal Owner choice for an exact turn_end policy; the promotion service
  // judges every level against the artifact and the workspace's proven host channels.
  if (!['observe', 'remind', 'block', 'pushback'].includes(start)) return { ok: false, reason: 'enforcement_start_invalid' };
  const quota = Number.parseInt(quotaRaw, 10);
  const escalate = escalateRaw === 'never' ? null : Number.parseInt(escalateRaw, 10);
  const candidate = { start, escalateAfterReminders: escalate, waiverQuota: quota };
  const validated = validatePolicyEnforcement(candidate);
  return validated.ok ? { ok: true, enforcement: validated.enforcement } : { ok: false, reason: `enforcement_invalid:${validated.errors.join(';')}` };
}

async function promotionService(input: {
  workspaceDir: string;
  evaluator: 'challenger' | 'rollback';
  actor: OwnerPromotionActor;
  action: 'promote' | 'rollback';
  activationId: string;
  reasonCode: string;
}): Promise<{ service: RuleCodeOwnerDecisionService; close: () => Promise<void> }> {
  let manager: RuntimeStateManager | null = null;
  const flags = computeFlagsFromLoadResult(loadPdConfig(input.workspaceDir));
  const service = new RuleCodeOwnerDecisionService({
    ownerLiveDecisionEnabled: () => isFeatureEnabled(flags, 'rulecode_owner_live_decision'),
    safetyControlsEnabled: () => isFeatureEnabled(flags, 'rulecode_safety_controls'),
    evaluateReadiness: async (request) => input.evaluator === 'challenger'
      ? evaluatePolicyChallengerPromotionReadiness({ workspaceDir: input.workspaceDir, ownerIdentity: input.actor }, request)
      : evaluatePolicyRollbackPromotionReadiness({ workspaceDir: input.workspaceDir, ownerIdentity: input.actor }, request),
    commitPromotion: async (commit) => {
      manager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir: input.workspaceDir, readonly: false });
      await manager.initialize();
      const activeManager = manager;
      return authorizeGovernanceAction(
        path.join(input.workspaceDir, '.pd'),
        { action: input.action, activationId: input.activationId, actor: 'cli', reasonCode: input.reasonCode, outcome: 'authorized' },
        () => new SqliteActivationSafetyStore(activeManager.connection).commitPromotion(commit),
      );
    },
    newDecisionId: () => `decision-${randomUUID()}`,
    now: () => new Date().toISOString(),
  });
  return { service, close: async () => { if (manager !== null) await manager.close(); } };
}

function promotionOutput(result: OwnerPromotionResult, json: boolean): void {
  if (!result.ok) {
    emit(json, { status: 'refused', reason: result.reasonCode, nextAction: result.nextAction, failedChecks: result.failedChecks, criteria: result.criteria, ...(result.enforcement === undefined ? {} : { enforcement: result.enforcement }) }, true);
    return;
  }
  emit(json, {
    status: 'ok', decision: result.decision, activationId: result.activationId,
    ...(result.decision === 'would_promote' ? { evidenceSnapshotDigest: result.evidenceSnapshotDigest, readinessEvaluationId: result.readinessEvaluationId } : { decisionId: result.decisionId, promotedAt: result.promotedAt }),
    summary: result.decision === 'would_promote' ? 'Validation passed without mutation.' : 'Owner promotion committed atomically.',
    nextAction: result.decision === 'would_promote' ? 'Re-run with --confirm after reviewing the evidence snapshot.' : 'Inspect `pd rule challenger status` or activation history for the resulting live binding.',
  });
}

export async function handleRuleChallengerStatus(opts: StatusOptions): Promise<void> {
  const json = opts.json ?? false;
  const workspace = workspaceOf(opts.workspace);
  if (!workspace.ok) { refuse(json, 'workspace_unavailable', 'Pass --workspace <dir> for the initialized governance workspace.', { detail: workspace.message }); return; }
  try {
    const statuses = readPolicyChallengerStatuses(workspace.workspaceDir);
    const selected = opts.activationId === undefined ? statuses : statuses.filter((status) => status.activationId === opts.activationId);
    if (opts.activationId !== undefined && selected.length === 0) {
      refuse(json, 'challenger_not_active', 'Run `pd rule challenger status` to list active trials; rejected or approved challengers no longer accept trial decisions.');
      return;
    }
    emit(json, { status: 'ok', command: 'status', challengers: selected, count: selected.length });
  } catch (error: unknown) {
    refuse(json, 'challenger_status_failed', 'Check state.db integrity and retry; the command is read-only.', { detail: error instanceof Error ? error.message : String(error) });
  }
}

export async function handleRuleChallengerApprove(opts: ApproveOptions): Promise<void> {
  const json = opts.json ?? false;
  const activationId = nonEmpty(opts.activationId);
  if (activationId === null) { refuse(json, 'activation_id_required', 'Pass --activation-id from `pd rule challenger status`.'); return; }
  if (opts.confirm === true && opts.dryRun === true) { refuse(json, 'dry_run_confirm_mutually_exclusive', 'Choose either --dry-run or --confirm.'); return; }
  if (opts.confirm !== true && opts.dryRun !== true) { refuse(json, 'confirmation_required', 'Use --dry-run to validate or --confirm to replace the live rule.'); return; }
  const note = nonEmpty(opts.note);
  if (note === null || note.length > 500) { refuse(json, 'note_required', 'Pass --note <1-500 chars> explaining the Owner approval decision.'); return; }
  const enforcement = parseEnforcement(opts);
  if (!enforcement.ok) { refuse(json, enforcement.reason, 'Explicitly pass --enforcement-start, --escalate-after-reminders and --waiver-quota after reviewing the current live values.'); return; }
  const actorResult = ownerActor();
  if (!actorResult.ok) { refuse(json, 'owner_authentication_required', 'Register the Owner identity; challenger replacement is an Owner governance write with no break-glass path.'); return; }
  const workspace = workspaceOf(opts.workspace);
  if (!workspace.ok) { refuse(json, 'workspace_unavailable', 'Pass --workspace <dir> for the initialized governance workspace.', { detail: workspace.message }); return; }
  try {
    const status = (readPolicyChallengerStatuses(workspace.workspaceDir)).find((item) => item.activationId === activationId);
    if (status === undefined) { refuse(json, 'challenger_not_active', 'Only an active challenger trial can be approved; run status and choose a current activation.'); return; }
    const reasonCode = nonEmpty(opts.reasonCode) ?? 'challenger_trial_completed';
    const idempotencyKey = `pd-rule-challenger-approve:${activationId}`;
    const { service, close } = await promotionService({ workspaceDir: workspace.workspaceDir, evaluator: 'challenger', actor: actorResult.actor, action: 'promote', activationId, reasonCode });
    try {
      const result = await service.promote({
        activationId,
        expectedArtifactId: status.artifactId,
        expectedArtifactDigest: status.artifactDigest,
        expectedControlVersion: status.controlVersion,
        idempotencyKey,
        reasonCode,
        note,
        enforcement: enforcement.enforcement,
        confirmed: opts.confirm === true,
        dryRun: opts.dryRun === true,
      }, actorResult.actor);
      promotionOutput(result, json);
    } finally { await close(); }
  } catch (error: unknown) {
    refuse(json, 'challenger_approve_failed', 'Inspect the structured error; no partial promotion should be assumed. Re-run status before retrying.', { detail: error instanceof Error ? error.message : String(error) });
  }
}

export async function handleRuleChallengerReject(opts: RejectOptions): Promise<void> {
  const json = opts.json ?? false;
  const activationId = nonEmpty(opts.activationId);
  const reason = nonEmpty(opts.reason);
  if (activationId === null) { refuse(json, 'activation_id_required', 'Pass --activation-id from `pd rule challenger status`.'); return; }
  if (reason === null || reason.length > 500) { refuse(json, 'rejection_reason_required', 'Pass --reason <1-500 chars>; this text is fed into the next Refiner round.'); return; }
  const actorResult = ownerActor();
  if (!actorResult.ok) { refuse(json, 'owner_authentication_required', 'Register the Owner identity; challenger rejection is an Owner governance write with no break-glass path.'); return; }
  const workspace = workspaceOf(opts.workspace);
  if (!workspace.ok) { refuse(json, 'workspace_unavailable', 'Pass --workspace <dir> for the initialized governance workspace.', { detail: workspace.message }); return; }
  const connection = new SqliteConnection({ workspaceDir: workspace.workspaceDir, readonly: false, bootstrapIfMissing: false });
  try {
    const status = (readPolicyChallengerStatuses(workspace.workspaceDir)).find((item) => item.activationId === activationId);
    if (status === undefined) { refuse(json, 'challenger_not_active', 'Only an active challenger trial can be rejected; run status before retrying.'); return; }
    const reasonCode = nonEmpty(opts.reasonCode) ?? 'owner_rejected_challenger';
    const decidedAt = new Date().toISOString();
    const decision: ActivationDecisionRecord = {
      decisionId: `decision-${randomUUID()}`,
      subject: { kind: 'activation', activationId, artifactId: status.artifactId, artifactDigest: status.artifactDigest },
      decision: 'reject_after_shadow',
      principal: actorResult.actor.principal,
      authentication: actorResult.actor.authentication,
      ...(actorResult.actor.operator === undefined ? {} : { operator: actorResult.actor.operator }),
      reasonCode,
      note: reason,
      evidenceSnapshotId: null,
      decidedAt,
    };
    const idempotencyKey = `pd-rule-challenger-reject:${activationId}`;
    const committed = await authorizeGovernanceAction(
      path.join(workspace.workspaceDir, '.pd'),
      { action: 'reject', activationId, actor: 'cli', reasonCode, outcome: 'authorized' },
      () => new SqliteActivationSafetyStore(connection).rejectPolicyChallenger(decision, idempotencyKey),
    );
    emit(json, { status: 'ok', decision: 'rejected', activationId: committed.activationId, artifactId: status.artifactId, decisionId: committed.decisionId, deactivatedAt: committed.deactivatedAt, summary: 'Challenger deactivated; live rule unchanged.', nextAction: 'The rejection reason is now available to the next Refiner input.' });
  } catch (error: unknown) {
    refuse(json, 'challenger_reject_failed', 'No partial rejection should be assumed. Run status before retrying.', { detail: error instanceof Error ? error.message : String(error) });
  } finally { connection.close(); }
}

async function readArtifact(connection: SqliteConnection, artifactId: string) {
  const artifact = await new SqlitePIArtifactStore(connection).getArtifactById(artifactId);
  if (artifact === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(artifact.contentJson); } catch { return null; }
  const validated = validateRulePolicyArtifactContent(parsed);
  return validated.ok ? { artifact, content: validated.content, digest: computeArtifactDigest(artifact) } : null;
}

export async function handleRuleRollback(opts: RollbackOptions): Promise<void> {
  const json = opts.json ?? false;
  const targetArtifactId = nonEmpty(opts.targetArtifactId);
  const currentArtifactId = nonEmpty(opts.currentArtifactId);
  if (targetArtifactId === null || currentArtifactId === null) { refuse(json, 'rollback_artifacts_required', 'Pass --target-artifact-id and --current-artifact-id; inspect the version chain before rollback.'); return; }
  if (opts.confirm === true && opts.dryRun === true) { refuse(json, 'dry_run_confirm_mutually_exclusive', 'Choose either --dry-run or --confirm.'); return; }
  if (opts.confirm !== true && opts.dryRun !== true) { refuse(json, 'confirmation_required', 'Use --dry-run to validate or --confirm to replace the live rule.'); return; }
  const note = nonEmpty(opts.note);
  if (note === null || note.length > 500) { refuse(json, 'note_required', 'Pass --note <1-500 chars> explaining the Owner rollback decision.'); return; }
  const enforcement = parseEnforcement(opts);
  if (!enforcement.ok) { refuse(json, enforcement.reason, 'Explicitly pass enforcement values; rollback never silently reuses old enforcement.'); return; }
  const actorResult = ownerActor();
  if (!actorResult.ok) { refuse(json, 'owner_authentication_required', 'Register the Owner identity; rollback is an Owner governance write with no break-glass path.'); return; }
  const workspace = workspaceOf(opts.workspace);
  if (!workspace.ok) { refuse(json, 'workspace_unavailable', 'Pass --workspace <dir> for the initialized governance workspace.', { detail: workspace.message }); return; }
  const connection = new SqliteConnection({ workspaceDir: workspace.workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const target = await readArtifact(connection, targetArtifactId);
    if (target === null) { refuse(json, 'rollback_target_invalid', 'The target artifact must exist and contain a valid RulePolicy artifact.'); return; }
    const {active} = loadActivePolicies(connection);
    const current = active.find((policy) => policy.mode === 'live' && policy.artifactId === currentArtifactId && policy.ruleLineageId === target.content.ruleLineageId);
    if (current === undefined) { refuse(json, 'current_live_mismatch', 'The named current artifact is not the sole active live artifact in the target lineage.'); return; }
    // The unique current activation id (not just the artifact pair) is part of the key:
    // a ping-pong (v2→v1→v2→v1) must never replay the first v2→v1 decision as a success.
    const idempotencyKey = `pd-rule-rollback:${targetArtifactId}:${current.activationId}`;
    const identity = policyRollbackActivationIdentity(target.content.ruleId, targetArtifactId, idempotencyKey);
    const reasonCode = nonEmpty(opts.reasonCode) ?? 'owner_rollback_to_approved_version';
    const { service, close } = await promotionService({ workspaceDir: workspace.workspaceDir, evaluator: 'rollback', actor: actorResult.actor, action: 'rollback', activationId: identity.activationId, reasonCode });
    try {
      const result = await service.promote({
        activationId: identity.activationId,
        expectedArtifactId: targetArtifactId,
        expectedArtifactDigest: target.digest,
        expectedControlVersion: 1,
        idempotencyKey,
        reasonCode,
        note,
        enforcement: enforcement.enforcement,
        rollbackActivation: { currentActivationId: current.activationId, currentArtifactId, targetRef: identity.targetRef } satisfies PromotionRollbackActivationBinding,
        confirmed: opts.confirm === true,
        dryRun: opts.dryRun === true,
      }, actorResult.actor);
      promotionOutput(result, json);
    } finally { await close(); }
  } catch (error: unknown) {
    refuse(json, 'rollback_failed', 'No partial rollback should be assumed. Inspect activation history before retrying.', { detail: error instanceof Error ? error.message : String(error) });
  } finally { connection.close(); }
}

export async function handleRuleVersions(opts: VersionsOptions): Promise<void> {
  const json = opts.json ?? false;
  const lineageId = nonEmpty(opts.lineageId);
  if (lineageId === null) { refuse(json, 'lineage_id_required', 'Pass --lineage-id from a rule artifact or challenger status output.'); return; }
  const workspace = workspaceOf(opts.workspace);
  if (!workspace.ok) { refuse(json, 'workspace_unavailable', 'Pass --workspace <dir> for the initialized governance workspace.', { detail: workspace.message }); return; }
  const connection = new SqliteConnection({ workspaceDir: workspace.workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const rows: unknown = connection.getDb().prepare(`
      SELECT artifact_id, validation_status, content_json, created_at FROM pi_artifacts
      WHERE json_extract(content_json, '$.ruleLineageId') = ?
      ORDER BY json_extract(content_json, '$.meta.versionSequence') ASC, created_at ASC
    `).all(lineageId);
    if (!Array.isArray(rows)) throw new Error('version_query_invalid');
    const {active} = loadActivePolicies(connection);
    const approvedRows: unknown = connection.getDb().prepare(`
      SELECT DISTINCT artifact_id FROM activation_decisions WHERE decision = 'promote_live' AND principal_kind = 'configured_owner'
    `).all();
    const approved = new Set(Array.isArray(approvedRows) ? approvedRows.filter(isRecord).map((row) => String(row.artifact_id)) : []);
    const versions = rows.filter(isRecord).map((row) => {
      let versionSequence: unknown;
      try {
        const content: unknown = JSON.parse(String(row.content_json));
        versionSequence = isRecord(content) && isRecord(content.meta) ? content.meta.versionSequence : null;
      } catch { versionSequence = null; }
      const artifactId = String(row.artifact_id);
      const activation = active.find((policy) => policy.artifactId === artifactId);
      return {
        artifactId,
        versionSequence,
        validationStatus: String(row.validation_status),
        createdAt: String(row.created_at),
        ownerApproved: approved.has(artifactId),
        activeMode: activation?.mode ?? null,
        activationId: activation?.activationId ?? null,
      };
    });
    emit(json, { status: 'ok', command: 'versions', lineageId, versions, count: versions.length });
  } catch (error: unknown) {
    refuse(json, 'versions_failed', 'Check state.db integrity and retry; the command is read-only.', { detail: error instanceof Error ? error.message : String(error) });
  } finally { connection.close(); }
}

export function registerRuleChallengerCommands(rule: Command): void {
  const challenger = rule.command('challenger').description('RulePolicy challenger trial governance');
  challenger.command('status')
    .description('List active RulePolicy challenger trials and live/challenger comparison')
    .option('--activation-id <id>', 'Show one challenger activation')
    .option('-w, --workspace <path>', 'Governance workspace directory')
    .option('--json', 'Output exactly one JSON object')
    .action(async (opts: StatusOptions) => { await handleRuleChallengerStatus(opts); });
  challenger.command('approve')
    .description('Approve a completed challenger trial and atomically replace the current live version')
    .option('--activation-id <id>', 'Challenger activation id')
    .option('--note <text>', 'Owner decision note (1-500 chars)')
    .option('--enforcement-start <mode>', 'observe|remind|block|pushback (pushback only for a rule checked after the turn)')
    .option('--escalate-after-reminders <n|never>', 'never or integer 1-5')
    .option('--waiver-quota <n>', 'integer 0-3')
    .option('--reason-code <code>', 'Owner decision reason code', 'challenger_trial_completed')
    .option('--confirm', 'Commit the replacement')
    .option('--dry-run', 'Validate without mutation')
    .option('-w, --workspace <path>', 'Governance workspace directory')
    .option('--json', 'Output exactly one JSON object')
    .action(async (opts: ApproveOptions) => { await handleRuleChallengerApprove(opts); });
  challenger.command('reject')
    .description('Reject an active challenger trial; live remains unchanged and the reason feeds the next Refiner round')
    .option('--activation-id <id>', 'Challenger activation id')
    .option('--reason <text>', 'Owner rejection reason (1-500 chars)')
    .option('--reason-code <code>', 'Owner rejection reason code', 'owner_rejected_challenger')
    .option('-w, --workspace <path>', 'Governance workspace directory')
    .option('--json', 'Output exactly one JSON object')
    .action(async (opts: RejectOptions) => { await handleRuleChallengerReject(opts); });

  rule.command('rollback')
    .description('Rollback a rule lineage to a previously Owner-approved version')
    .option('--target-artifact-id <id>', 'Previously approved artifact to restore')
    .option('--current-artifact-id <id>', 'Currently live artifact expected by the Owner')
    .option('--note <text>', 'Owner decision note (1-500 chars)')
    .option('--enforcement-start <mode>', 'observe|remind|block|pushback (pushback only for a rule checked after the turn)')
    .option('--escalate-after-reminders <n|never>', 'never or integer 1-5')
    .option('--waiver-quota <n>', 'integer 0-3')
    .option('--reason-code <code>', 'Owner decision reason code', 'owner_rollback_to_approved_version')
    .option('--confirm', 'Commit the rollback')
    .option('--dry-run', 'Validate without mutation')
    .option('-w, --workspace <path>', 'Governance workspace directory')
    .option('--json', 'Output exactly one JSON object')
    .action(async (opts: RollbackOptions) => { await handleRuleRollback(opts); });

  rule.command('versions')
    .description('List the retained RulePolicy version chain for rollback review')
    .option('--lineage-id <id>', 'Rule lineage id')
    .option('-w, --workspace <path>', 'Governance workspace directory')
    .option('--json', 'Output exactly one JSON object')
    .action(async (opts: VersionsOptions) => { await handleRuleVersions(opts); });
}
