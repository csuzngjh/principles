/** RulePolicy challenger lifecycle: system trial start, trial status, and same-call comparison. */
import { createHash, randomUUID } from 'node:crypto';
import {
  SqliteActivationSafetyStore,
  SqliteConnection,
  buildPromotionEvidenceSnapshot,
  computeArtifactDigest,
  mapPiArtifactRow,
  verifyPiArtifactRowDigest,
  type OwnerPromotionActor,
  type OwnerPromotionRequest,
  type PromotionEvidenceSnapshot,
  type PromotionFailedCheck,
  type PromotionReadinessResult,
} from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  compareChallengerDecisions,
  describePolicyChallengerRuleDiff,
  evaluateChallengerTrial,
  type ChallengerRuleDiff,
  type ChallengerTrialStatus,
  type PolicyChallengerComparison,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import { validateRulePolicyArtifactContent, validatePolicyEnforcement, policyKindNotEvaluableOf, policyEnforcementConstraintOf, type PolicyEnforcement, type PolicyEnforcementConstraint } from '@principles/core/runtime/internalization/rule-policy-gate';
import { effectiveChallengerSourceStatus, loadActivePolicies, type ActivePolicy } from './rule-policy-active.js';
import { policyEnforcementHostFor } from './rule-policy-enforcement-host.js';

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function text(value: unknown): string | null { return typeof value === 'string' && value.trim().length > 0 ? value : null; }
function artifactDigest(row: Record<string, unknown>): string {
  return computeArtifactDigest(mapPiArtifactRow({
    artifact_id: String(row.artifact_id), artifact_kind: String(row.artifact_kind), source_task_id: String(row.source_task_id),
    source_principle_id: typeof row.source_principle_id === 'string' ? row.source_principle_id : null,
    source_rule_id: typeof row.source_rule_id === 'string' ? row.source_rule_id : null,
    lineage_artifact_ids: String(row.lineage_artifact_ids), validation_status: String(row.validation_status),
    content_json: String(row.content_json), created_at: String(row.created_at), updated_at: String(row.updated_at),
  }));
}
export function policyActivationIdentity(ruleId: string, artifactId: string): { activationId: string; targetRef: string; idempotencyKey: string } {
  const version = createHash('sha256').update(artifactId, 'utf8').digest('hex');
  return { activationId: `act_code_${ruleId}_${version}`, targetRef: `impl://${ruleId}_${version}`, idempotencyKey: `${artifactId}::code_tool_hook` };
}

export interface ChallengerSyncResult { readonly started: readonly string[]; readonly skipped: readonly { artifactId: string; reason: string }[]; }

/** Start challenger trials for Refiner-produced candidates whose source artifact is still current live. */
export async function syncPolicyChallengerCandidates(workspaceDir: string, now = new Date().toISOString()): Promise<ChallengerSyncResult> {
  const connection = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: false });
  try {
    const { active } = loadActivePolicies(connection);
    const live = active.filter((policy) => policy.mode === 'live');
    const rows: unknown = connection.getDb().prepare(`SELECT * FROM pi_artifacts WHERE validation_status = 'pending' ORDER BY created_at ASC`).all();
    if (!Array.isArray(rows)) throw new Error('policy_challenger_candidate_rows_invalid');
    const started: string[] = [];
    const skipped: { artifactId: string; reason: string }[] = [];
    const safety = new SqliteActivationSafetyStore(connection);
    const challengerLineages = new Set(active
      .filter(policy => policy.mode === 'challenger' && effectiveChallengerSourceStatus(safety, policy.activationId) !== 'retired')
      .map(policy => policy.ruleLineageId));
    for (const row of rows) {
      if (!isRecord(row) || typeof row.artifact_id !== 'string' || typeof row.content_json !== 'string') continue;
      const artifactId = row.artifact_id;
      let parsed: unknown;
      try { parsed = JSON.parse(row.content_json); } catch { skipped.push({ artifactId, reason: 'artifact_content_invalid' }); continue; }
      const validated = validateRulePolicyArtifactContent(parsed);
      if (!validated.ok) { skipped.push({ artifactId, reason: 'policy_artifact_invalid' }); continue; }
      const contract = isRecord(validated.content.inputContract) ? validated.content.inputContract : {};
      const sourceArtifactId = text(contract.refinementOfArtifactId);
      if (sourceArtifactId === null) continue;
      const source = live.find((policy) => policy.artifactId === sourceArtifactId && policy.ruleLineageId === validated.content.ruleLineageId);
      if (source === undefined) { skipped.push({ artifactId, reason: 'source_not_current_live' }); continue; }
      if (challengerLineages.has(source.ruleLineageId)) { skipped.push({ artifactId, reason: 'challenger_already_active' }); continue; }
      const lifecycle: unknown = connection.getDb().prepare(`SELECT COUNT(*) AS n FROM activations WHERE artifact_id = ? AND channel = 'code_tool_hook'`).get(artifactId);
      if (isRecord(lifecycle) && lifecycle.n !== 0) { skipped.push({ artifactId, reason: 'activation_lifecycle_exists' }); continue; }
      const identity = policyActivationIdentity(validated.content.ruleId, artifactId);
      try {
        await safety.startPolicyChallenger({
          ...identity,
          artifactId,
          artifactDigest: artifactDigest(row),
          enforcement: source.enforcement,
          activatedAt: now,
          note: `RulePolicy challenger trial for ${source.artifactId}`,
        });
      } catch (error) {
        if (error instanceof Error && error.name === 'PolicyEnforcementRefusedError') {
          skipped.push({ artifactId, reason: 'policy_enforcement_incompatible' });
          continue;
        }
        if (!(error instanceof Error) || (error.message !== 'source_not_current_live' && error.message !== 'challenger_already_active')) throw error;
        skipped.push({ artifactId, reason: error.message });
        continue;
      }
      challengerLineages.add(source.ruleLineageId);
      started.push(artifactId);
    }
    return { started, skipped };
  } finally { connection.close(); }
}

export interface PolicyChallengerStatus {
  readonly activationId: string;
  readonly artifactId: string;
  readonly artifactDigest: string;
  readonly controlVersion: number;
  readonly ruleLineageId: string;
  readonly activatedAt: string;
  readonly enforcement: PolicyEnforcement;
  readonly suggestedEnforcement: PolicyEnforcement | null;
  readonly sourceStatus: 'current' | 'retired' | 'unavailable';
  readonly currentLive: { readonly activationId: string; readonly artifactId: string; readonly enforcement: PolicyEnforcement } | null;
  /** The Refiner's change summary carried by the candidate artifact input contract. */
  readonly changeSummary: string | null;
  /** Human-readable old/new rule diff for the approval card; null when no current live version exists. */
  readonly ruleDiff: ChallengerRuleDiff | null;
  readonly trial: ChallengerTrialStatus;
  readonly comparison: PolicyChallengerComparison;
}

function readActiveChallengers(connection: SqliteConnection): readonly { activationId: string; artifactId: string; activatedAt: string }[] {
  const rows: unknown = connection.getDb().prepare(`SELECT activation_id, artifact_id, activated_at FROM activations WHERE channel = 'code_tool_hook' AND action = 'code_tool_hook_challenger_activate' AND deactivated_at IS NULL ORDER BY activated_at ASC`).all();
  if (!Array.isArray(rows)) return [];
  return rows.filter(isRecord).map((row) => ({ activationId: String(row.activation_id), artifactId: String(row.artifact_id), activatedAt: String(row.activated_at) }));
}

/** Same bounded cohort for readiness and display. Trial end is exclusive, now inclusive. */
function trialRows(ledger: SqliteDecisionLedgerStore, policy: ActivePolicy, { activatedAt, now }: { activatedAt: string; now: string }) {
  const since = new Date(activatedAt);
  const bounds = evaluateChallengerTrial({ activatedAt: since.toISOString(), now: since.toISOString(), applicableJudgments: 0 });
  if (bounds.complete) throw new Error('challenger_trial_bounds_invalid');
  const end = since.getTime() + bounds.remainingMs;
  const budget = bounds.remainingJudgments;
  const cutoff = Date.parse(now);
  if (!Number.isFinite(cutoff)) throw new Error('challenger_clock_invalid');
  const rows = ledger.listDecisionsForRuleLineageInWindow(policy.ruleLineageId, since)
    .filter(row => Date.parse(row.decidedAt) < end && Date.parse(row.decidedAt) <= cutoff)
    .reverse();
  const candidate = rows.filter(row => row.mode === 'challenger' && row.activationId === policy.activationId
    && row.artifactId === policy.artifactId && row.ruleId === policy.ruleId).slice(0, budget);
  const last = candidate.length === budget ? candidate.at(-1)?.decidedAt : undefined;
  return { candidate, live: rows.filter(row => row.mode === 'live' && (last === undefined || row.decidedAt <= last)) };
}

/** Read the active challenger trials and their same-call live/challenger comparison. */
export function readPolicyChallengerStatuses(workspaceDir: string, now = new Date().toISOString()): readonly PolicyChallengerStatus[] {
  const connection = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const { active } = loadActivePolicies(connection);
    const ledger = new SqliteDecisionLedgerStore(connection);
    const safety = new SqliteActivationSafetyStore(connection);
    const statuses: PolicyChallengerStatus[] = [];
    for (const row of readActiveChallengers(connection)) {
      const policy = active.find((item) => item.activationId === row.activationId && item.mode === 'challenger');
      if (policy === undefined) continue;
      const cohort = trialRows(ledger, policy, { activatedAt: row.activatedAt, now });
      const artifactRow: unknown = connection.getDb().prepare(`
        SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
               lineage_artifact_ids, validation_status, content_json, created_at, updated_at
        FROM pi_artifacts WHERE artifact_id = ?
      `).get(row.artifactId);
      if (!isRecord(artifactRow) || typeof artifactRow.content_json !== 'string') continue;
      const control: unknown = connection.getDb().prepare('SELECT version FROM activation_control_states WHERE activation_id = ?').get(row.activationId);
      if (!isRecord(control) || typeof control.version !== 'number') continue;
      let parsedContent: unknown;
      try { parsedContent = JSON.parse(artifactRow.content_json); } catch { continue; }
      const validated = validateRulePolicyArtifactContent(parsedContent);
      if (!validated.ok) continue;
      const contract = isRecord(validated.content.inputContract) ? validated.content.inputContract : {};
      const sourceArtifactId = text(contract.refinementOfArtifactId);
      const sourceStatus = effectiveChallengerSourceStatus(safety, policy.activationId);
      const currentLive = sourceArtifactId === null || sourceStatus !== 'current' ? undefined
        : active.find(item => item.mode === 'live' && item.artifactId === sourceArtifactId && item.ruleLineageId === policy.ruleLineageId);
      const suggested = validatePolicyEnforcement(contract.suggestedEnforcement);
      statuses.push({
        activationId: row.activationId,
        artifactId: row.artifactId,
        artifactDigest: artifactDigest(artifactRow),
        controlVersion: control.version,
        ruleLineageId: policy.ruleLineageId,
        activatedAt: row.activatedAt,
        enforcement: policy.enforcement,
        suggestedEnforcement: suggested.ok ? suggested.enforcement : null,
        sourceStatus,
        currentLive: currentLive === undefined ? null : { activationId: currentLive.activationId, artifactId: currentLive.artifactId, enforcement: currentLive.enforcement },
        changeSummary: text(contract.changeSummary),
        ruleDiff: currentLive === undefined ? null : describePolicyChallengerRuleDiff(currentLive.policy, validated.content.rulePolicy, 'en'),
        trial: evaluateChallengerTrial({ activatedAt: row.activatedAt, now, applicableJudgments: cohort.candidate.length }),
        comparison: compareChallengerDecisions(
          [...cohort.live.filter(item => item.artifactId === currentLive?.artifactId && item.activationId === currentLive.activationId), ...cohort.candidate],
          ledger.listLabelsForRuleInWindow(policy.ruleLineageId, new Date(row.activatedAt))
            .filter(label => Date.parse(label.createdAt) <= Date.parse(now)),
        ),
      });
    }
    return statuses;
  } finally { connection.close(); }
}

// ── Owner decision readiness evaluators ─────────────────────────────────────

function unavailableShadowSummary(): PromotionEvidenceSnapshot['shadowSummary'] {
  return {
    observed: null, matched: null, wouldBlock: null, wouldAllow: null,
    requireApproval: null, autoCorrect: null, errors: null, neutralControl: null,
    firstObservedAt: null, lastObservedAt: null,
    unavailableReason: 'policy_trial_evidence_is_in_decision_ledger_not_rulecode_shadow_telemetry',
  };
}

function artifactSnapshot(row: Record<string, unknown>) {
  return mapPiArtifactRow({
    artifact_id: String(row.artifact_id), artifact_kind: String(row.artifact_kind), source_task_id: String(row.source_task_id),
    source_principle_id: typeof row.source_principle_id === 'string' ? row.source_principle_id : null,
    source_rule_id: typeof row.source_rule_id === 'string' ? row.source_rule_id : null,
    lineage_artifact_ids: String(row.lineage_artifact_ids), validation_status: String(row.validation_status),
    content_json: String(row.content_json), created_at: String(row.created_at), updated_at: String(row.updated_at),
  });
}

/**
 * What an Owner's enforcement is judged against for this artifact in this
 * workspace: its evaluation point and the delivery channels proven here (the
 * artifact's sealed snapshot only while no host has declared itself). Absent
 * when the artifact carries no readable policy.
 */
function enforcementConstraintOf(
  content: unknown,
  workspaceDir: string,
  checks: { checkId: string; status: 'passed' | 'failed'; reasonCode?: string }[],
): PolicyEnforcementConstraint | undefined {
  const sealed = policyEnforcementConstraintOf(content);
  if (sealed === null) return undefined;
  const host = policyEnforcementHostFor(workspaceDir, sealed.host);
  if (!host.ok) {
    checks.push({ checkId: 'host_capability_declaration_readable', status: 'failed', reasonCode: host.reason });
    return undefined;
  }
  return { ...sealed, host: host.host };
}

function readinessResult(input: {
  readonly request: OwnerPromotionRequest;
  readonly evaluationId: string;
  readonly checks: readonly { checkId: string; status: 'passed' | 'failed'; reasonCode?: string }[];
  readonly artifact?: ReturnType<typeof artifactSnapshot>;
  readonly ownerIdentity?: OwnerPromotionActor;
  readonly hostRuntimeVersion: string;
  readonly policyEnforcement?: PolicyEnforcementConstraint;
}): PromotionReadinessResult {
  const failedChecks: PromotionFailedCheck[] = input.checks.filter((item) => item.status === 'failed')
    .map((item) => ({ checkId: item.checkId, reasonCode: item.reasonCode ?? 'hard_check_failed' }));
  const snapshot = buildPromotionEvidenceSnapshot({
    activationId: input.request.activationId,
    evaluationId: input.evaluationId,
    checks: [...input.checks],
    ...(input.artifact === undefined ? { expectedArtifactDigest: input.request.expectedArtifactDigest } : { artifact: input.artifact }),
    ownerIdentity: input.ownerIdentity ?? null,
    hostRuntimeVersion: input.hostRuntimeVersion,
    shadowSummary: unavailableShadowSummary(),
  });
  return {
    status: failedChecks.length === 0 ? 'ready' : 'blocked',
    evaluationId: input.evaluationId,
    artifactId: input.artifact?.artifactId ?? input.request.expectedArtifactId,
    artifactDigest: input.artifact === undefined ? input.request.expectedArtifactDigest : computeArtifactDigest(input.artifact),
    evidenceSnapshot: snapshot,
    failedChecks,
    requiresPolicyEnforcement: true,
    criteria: input.checks.map((item) => ({
      criterionId: item.checkId,
      kind: 'hard_check' as const,
      status: item.status,
      ...(item.reasonCode === undefined ? {} : { reasonCode: item.reasonCode }),
    })),
    ...(input.policyEnforcement === undefined ? {} : { policyEnforcement: input.policyEnforcement }),
  };
}

// eslint-disable-next-line @typescript-eslint/max-params -- tiny internal tuple helper; grouping would obscure every hard-check call site.
function pushCheck(list: { checkId: string; status: 'passed' | 'failed'; reasonCode?: string }[], checkId: string, ok: boolean, reasonCode: string): void {
  list.push(ok ? { checkId, status: 'passed' } : { checkId, status: 'failed', reasonCode });
}

/** Readiness for replacing live with a completed challenger. */
export async function evaluatePolicyChallengerPromotionReadiness(
  input: { readonly workspaceDir: string; readonly ownerIdentity?: OwnerPromotionActor; readonly now?: string },
  request: OwnerPromotionRequest,
): Promise<PromotionReadinessResult> {
  const evaluationId = `policy-challenger-readiness-${randomUUID()}`;
  const checks: { checkId: string; status: 'passed' | 'failed'; reasonCode?: string }[] = [];
  const connection = new SqliteConnection({ workspaceDir: input.workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const row: unknown = connection.getDb().prepare(`
      SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
             lineage_artifact_ids, validation_status, content_json, created_at, updated_at
      FROM pi_artifacts WHERE artifact_id = ?
    `).get(request.expectedArtifactId);
    if (!isRecord(row) || typeof row.content_json !== 'string') {
      pushCheck(checks, 'policy_artifact_valid', false, 'artifact_missing');
      return readinessResult({ request, evaluationId, checks, ownerIdentity: input.ownerIdentity, hostRuntimeVersion: 'rule-policy-challenger-trial-v1' });
    }
    const snapshot = artifactSnapshot(row);
    const actualDigest = computeArtifactDigest(snapshot);
    pushCheck(checks, 'evidence_binding', actualDigest === request.expectedArtifactDigest, 'artifact_digest_mismatch');
    let content: unknown;
    try { content = JSON.parse(row.content_json); } catch { content = null; }
    const validated = validateRulePolicyArtifactContent(content);
    pushCheck(checks, 'policy_artifact_valid', validated.ok, 'policy_artifact_invalid');
    // A challenger for a kind production cannot evaluate (communicate) can never be promoted:
    // refuse at approval time with the same named reason generation and refinement use.
    if (validated.ok) {
      const notEvaluableKind = policyKindNotEvaluableOf(validated.content.rulePolicy);
      pushCheck(checks, 'policy_kind_evaluable', notEvaluableKind === null, notEvaluableKind === null ? 'policy_kind_not_evaluable' : `policy_kind_not_evaluable:${notEvaluableKind}`);
    } else {
      pushCheck(checks, 'policy_kind_evaluable', false, 'policy_artifact_invalid');
    }
    const { active } = loadActivePolicies(connection);
    const challenger = active.find((policy) => policy.activationId === request.activationId && policy.artifactId === request.expectedArtifactId && policy.mode === 'challenger');
    pushCheck(checks, 'activation_eligibility', challenger !== undefined, 'challenger_activation_not_active_or_bound');
    const control: unknown = connection.getDb().prepare(`SELECT enforcement, version FROM activation_control_states WHERE activation_id = ?`).get(request.activationId);
    pushCheck(checks, 'control_state_version', isRecord(control) && control.enforcement === 'eligible' && control.version === request.expectedControlVersion, 'control_state_changed');
    const trialDecision: unknown = connection.getDb().prepare(`
      SELECT COUNT(*) AS count FROM activation_decisions
      WHERE activation_id = ? AND artifact_id = ? AND artifact_digest = ? AND decision = 'continue_observing'
        AND principal_kind = 'system_safety' AND reason_code = 'policy_challenger_trial_start'
    `).get(request.activationId, request.expectedArtifactId, request.expectedArtifactDigest);
    pushCheck(checks, 'challenger_trial_binding', isRecord(trialDecision) && trialDecision.count === 1, 'system_trial_binding_missing');
    let sourceArtifactId: string | null = null;
    if (validated.ok) {
      const contract = isRecord(validated.content.inputContract) ? validated.content.inputContract : {};
      sourceArtifactId = text(contract.refinementOfArtifactId);
    }
    const live = sourceArtifactId === null || challenger === undefined
      ? undefined
      : active.find((policy) => policy.mode === 'live' && policy.artifactId === sourceArtifactId && policy.ruleLineageId === challenger.ruleLineageId);
    pushCheck(checks, 'current_live_binding', live !== undefined && challenger !== undefined
      && effectiveChallengerSourceStatus(new SqliteActivationSafetyStore(connection), challenger.activationId) === 'current', 'source_not_current_live');
    if (challenger !== undefined) {
      const activatedRow: unknown = connection.getDb().prepare('SELECT activated_at FROM activations WHERE activation_id = ? AND deactivated_at IS NULL').get(request.activationId);
      const activatedAt = isRecord(activatedRow) && typeof activatedRow.activated_at === 'string' ? activatedRow.activated_at : input.now ?? new Date().toISOString();
      const trial = evaluateChallengerTrial({
        activatedAt,
        now: input.now ?? new Date().toISOString(),
        applicableJudgments: trialRows(new SqliteDecisionLedgerStore(connection), challenger, { activatedAt, now: input.now ?? new Date().toISOString() }).candidate.length,
      });
      pushCheck(checks, 'challenger_trial_complete', trial.complete, 'challenger_trial_incomplete');
    } else {
      pushCheck(checks, 'challenger_trial_complete', false, 'challenger_trial_incomplete');
    }
    return readinessResult({ request, evaluationId, checks, artifact: snapshot, ownerIdentity: input.ownerIdentity, hostRuntimeVersion: 'rule-policy-challenger-trial-v1', policyEnforcement: enforcementConstraintOf(content, input.workspaceDir, checks) });
  } finally { connection.close(); }
}

/** Deterministic activation identity for a rollback re-activation. */
export function policyRollbackActivationIdentity(ruleId: string, artifactId: string, idempotencyKey: string): { activationId: string; targetRef: string } {
  const base = policyActivationIdentity(ruleId, artifactId);
  const suffix = createHash('sha256').update(idempotencyKey, 'utf8').digest('hex').slice(0, 16);
  return { activationId: `${base.activationId}_rollback_${suffix}`, targetRef: base.targetRef };
}

/** Readiness for rollback to a previously Owner-approved version. */
export async function evaluatePolicyRollbackPromotionReadiness(
  input: { readonly workspaceDir: string; readonly ownerIdentity?: OwnerPromotionActor },
  request: OwnerPromotionRequest,
): Promise<PromotionReadinessResult> {
  const evaluationId = `policy-rollback-readiness-${randomUUID()}`;
  const checks: { checkId: string; status: 'passed' | 'failed'; reasonCode?: string }[] = [];
  const rollback = request.rollbackActivation;
  const connection = new SqliteConnection({ workspaceDir: input.workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const row: unknown = connection.getDb().prepare(`
      SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
             lineage_artifact_ids, validation_status, content_json, created_at, updated_at
      FROM pi_artifacts WHERE artifact_id = ?
    `).get(request.expectedArtifactId);
    if (!isRecord(row) || typeof row.content_json !== 'string' || rollback === undefined) {
      pushCheck(checks, 'rollback_binding', false, rollback === undefined ? 'rollback_binding_missing' : 'artifact_missing');
      return readinessResult({ request, evaluationId, checks, ownerIdentity: input.ownerIdentity, hostRuntimeVersion: 'rule-policy-rollback-v1' });
    }
    const snapshot = artifactSnapshot(row);
    const digest = verifyPiArtifactRowDigest(row, row.content_json, request.expectedArtifactDigest);
    pushCheck(checks, 'evidence_binding', digest.outcome === 'verified', `artifact_digest_${digest.outcome}`);
    let targetContent: unknown;
    try { targetContent = JSON.parse(row.content_json); } catch { targetContent = null; }
    const targetValidated = validateRulePolicyArtifactContent(targetContent);
    pushCheck(checks, 'policy_artifact_valid', targetValidated.ok, 'policy_artifact_invalid');
    const currentRow: unknown = connection.getDb().prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(rollback.currentArtifactId);
    let sameLineage = false;
    if (targetValidated.ok && isRecord(currentRow) && typeof currentRow.content_json === 'string') {
      try {
        const currentValidated = validateRulePolicyArtifactContent(JSON.parse(currentRow.content_json));
        sameLineage = currentValidated.ok
          && currentValidated.content.ruleLineageId === targetValidated.content.ruleLineageId
          && currentValidated.content.rulePolicy.principleId === targetValidated.content.rulePolicy.principleId;
      } catch { sameLineage = false; }
    }
    pushCheck(checks, 'rollback_lineage_binding', sameLineage, 'rollback_target_not_in_current_lineage');
    pushCheck(checks, 'rollback_target_not_current', rollback.currentArtifactId !== request.expectedArtifactId, 'rollback_target_is_current');
    const approved: unknown = connection.getDb().prepare(`
      SELECT COUNT(*) AS count FROM activation_decisions
      WHERE artifact_id = ? AND artifact_digest = ? AND decision = 'promote_live' AND principal_kind = 'configured_owner'
    `).get(request.expectedArtifactId, request.expectedArtifactDigest);
    pushCheck(checks, 'rollback_target_previously_approved', isRecord(approved) && typeof approved.count === 'number' && approved.count > 0, 'target_owner_approval_missing');
    const currentActive: unknown = connection.getDb().prepare(`
      SELECT COUNT(*) AS count FROM activations
      WHERE activation_id = ? AND artifact_id = ? AND action = 'code_tool_hook_live_activate' AND deactivated_at IS NULL
    `).get(rollback.currentActivationId, rollback.currentArtifactId);
    pushCheck(checks, 'rollback_current_live_binding', isRecord(currentActive) && currentActive.count === 1, 'current_live_activation_mismatch');
    const targetActive: unknown = connection.getDb().prepare(`
      SELECT COUNT(*) AS count FROM activations WHERE artifact_id = ? AND deactivated_at IS NULL
    `).get(request.expectedArtifactId);
    pushCheck(checks, 'rollback_target_not_active', isRecord(targetActive) && targetActive.count === 0, 'target_already_active');
    if (targetValidated.ok) {
      const expected = policyRollbackActivationIdentity(targetValidated.content.ruleId, request.expectedArtifactId, request.idempotencyKey);
      pushCheck(checks, 'rollback_activation_identity', expected.activationId === request.activationId && expected.targetRef === rollback.targetRef, 'rollback_activation_identity_mismatch');
    } else {
      pushCheck(checks, 'rollback_activation_identity', false, 'policy_artifact_invalid');
    }
    pushCheck(checks, 'rollback_seeded_control_version', request.expectedControlVersion === 1, 'rollback_control_version_must_be_one');
    return readinessResult({ request, evaluationId, checks, artifact: snapshot, ownerIdentity: input.ownerIdentity, hostRuntimeVersion: 'rule-policy-rollback-v1', policyEnforcement: enforcementConstraintOf(targetContent, input.workspaceDir, checks) });
  } finally { connection.close(); }
}
