/** RulePolicy refinement trigger scan: derives queue work from the decision ledger; never activates output. */
// Refiner retries are scoped to the resolved model binding.
import { createHash } from 'node:crypto';
import {
  SqliteConnection,
  SqliteActivationSafetyStore,
  createPITaskDiagnosticJson,
  resolveRuntimeConfigForAgent,
  isRuntimeConfigError,
  hydratePITaskRecord,
  type RuntimeStateManager,
} from '@principles/core/runtime';
import {
  SqliteDecisionLedgerStore,
  STRICTNESS_TRIGGER_BUDGETS,
  computePolicyMetrics,
  shouldRefine,
  type ShouldRefineResult,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import { effectiveChallengerSourceStatus, loadActivePolicies } from './rule-policy-active.js';
import { loadPdConfigForPlugin } from './pd-config.js';
import { readPolicyAppealsInWindow } from './rule-policy-appeals.js';
import { readOwnerRejectionReasons } from './rule-policy-refiner-evidence.js';

export interface PolicyRefinementScanResult {
  readonly scanned: number;
  readonly enqueued: readonly string[];
  readonly suppressed: readonly { readonly ruleLineageId: string; readonly reason: string }[];
}

// Derive the hold from the last classified failure in the task ledger. An
// Owner retry on the same task updates that record; no second health store.
function dependencyHold(manager: RuntimeStateManager, prefix: string, artifact: string): string | null | 1 {
  const db = manager.connection.getDb();
  const row: unknown = db.prepare(`
    WITH history AS (
      SELECT t.status, t.task_id, t.updated_at, t.rowid AS seq,
        COALESCE((SELECT error_category FROM runs WHERE task_id=t.task_id
          ORDER BY started_at DESC, rowid DESC LIMIT 1),
          CASE WHEN json_valid(t.diagnostic_json) THEN json_extract(t.diagnostic_json,'$.terminal_failure.errorCategory') END,
          t.last_error) AS category
      FROM tasks t WHERE t.task_kind='policy_refiner'
    )
    SELECT status, task_id, EXISTS (
      SELECT 1 FROM tasks p WHERE p.task_kind='policy_refiner' AND p.task_id GLOB ?
        AND (p.rowid > history.seq OR p.status IN ('pending','leased','retry_wait'))
    ) AS probe_exists FROM history
    WHERE status='succeeded' OR (status='failed' AND category IN ('runtime_unavailable','provider_auth'))
    ORDER BY updated_at DESC, seq DESC LIMIT 1
  `).get(prefix + '*');
  // Each workspace has a single configured Refiner binding. After repair,
  // use one ordinary task with one attempt as the probe, never a second paid call.
  let probe = false;
  if (row !== undefined) {
    if (!row || typeof row !== 'object' || !Object.hasOwn(row, 'status') || !Object.hasOwn(row, 'task_id')) {
      throw new Error('invalid_refiner_dependency_state');
    }
    const id: unknown = Reflect.get(row, 'task_id');
    if (typeof id !== 'string') throw new Error('invalid_refiner_task_id');
    if (Reflect.get(row, 'status') === 'failed') {
      if (id.startsWith(prefix)) return 'refiner_runtime_repair_required';
      if (Reflect.get(row, 'probe_exists') === 1) return 'refiner_repair_probe_pending_or_failed';
      probe = true;
    }
  }
  const invalid = db.prepare(`
    SELECT 1 FROM tasks t WHERE task_kind='policy_refiner' AND input_ref=? AND status='failed'
      AND task_id GLOB ? AND COALESCE((SELECT error_category FROM runs WHERE task_id=t.task_id
        ORDER BY started_at DESC, rowid DESC LIMIT 1),
        CASE WHEN json_valid(diagnostic_json) THEN json_extract(diagnostic_json,'$.terminal_failure.errorCategory') END,
        last_error)='input_invalid' LIMIT 1
  `).get(artifact, prefix + '*');
  return invalid ? 'refiner_input_repair_required' : probe ? 1 : null;
}

/** Scan active live policies and enqueue one pending refiner task per triggered lineage. */
export async function scanPolicyRefinementTriggers(workspaceDir: string, stateManager: RuntimeStateManager): Promise<PolicyRefinementScanResult> {
  const connection = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const allActivePolicies = loadActivePolicies(connection).active;
    const activePolicies = allActivePolicies.filter((policy) => policy.mode === 'live');
    const safety = new SqliteActivationSafetyStore(connection);
    const occupyingChallengers = new Set(allActivePolicies
      .filter(policy => policy.mode === 'challenger' && effectiveChallengerSourceStatus(safety, policy.activationId) !== 'retired')
      .map(policy => policy.ruleLineageId));
    const ledger = new SqliteDecisionLedgerStore(connection);
    const { effective } = loadPdConfigForPlugin(workspaceDir);
    const strictness = effective.config.workspace?.strictness ?? 'medium';
    const runtime = resolveRuntimeConfigForAgent(effective, 'artificer', {
      ignoreAgentEnabled: true, getEnvVar: name => process.env[name],
    });
    // Configuration identity is non-secret. Never persist credential values or provider messages.
    if (isRuntimeConfigError(runtime)) {
      return { scanned: activePolicies.length, enqueued: [], suppressed: activePolicies.map(active => ({
        ruleLineageId: active.ruleLineageId, reason: 'refiner_runtime_' + runtime.reason,
      })) };
    }
    const binding = [runtime.runtimeProfileId, runtime.provider, runtime.model, runtime.baseUrl, runtime.apiKeyEnv];
    const prefix = 'policy-refiner-' + createHash('sha256').update(JSON.stringify(binding)).digest('hex').slice(0, 20) + '-';
    const now = new Date();
    const since = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    const existing = await stateManager.listTasks({ taskKind: 'policy_refiner', statuses: ['pending', 'leased', 'retry_wait'], limit: 1000 });
    const pendingArtifacts = new Set<string>();
    for (const task of existing) {
      const pi = hydratePITaskRecord(task);
      const ref = pi?.inputArtifactRefs.find((item) => item.artifactType === 'rule_policy')?.ref;
      if (typeof ref === 'string') pendingArtifacts.add(ref);
    }
    const enqueued: string[] = [];
    const suppressed: { ruleLineageId: string; reason: string }[] = [];
    for (const active of activePolicies) {
      if (pendingArtifacts.has(active.artifactId)) {
        suppressed.push({ ruleLineageId: active.ruleLineageId, reason: 'refinement_already_queued' });
        continue;
      }
      const decisions = ledger.listDecisionsForRuleVersionInWindow(active.ruleId, 'live', since);
      const labels = ledger.listLabelsForRuleInWindow(active.ruleLineageId, since);
      const appeals = readPolicyAppealsInWindow(connection, active.ruleId, since);
      const applicableCount = ledger.countApplicableJudgements(active.ruleId, active.mode, { since, until: now });
      const metrics = computePolicyMetrics({
        decisions,
        applicableCount,
        labels,
        appeals,
        now,
      });
      const challengerActive = occupyingChallengers.has(active.ruleLineageId);
      const decision: ShouldRefineResult = shouldRefine({ metrics, strictnessBudget: STRICTNESS_TRIGGER_BUDGETS[strictness], challengerActive });
      if (!decision.refine) {
        if (applicableCount === null) {
          suppressed.push({ ruleLineageId: active.ruleLineageId, reason: 'policy_metrics_history_incomplete' });
        }
        continue;
      }
      // A calendar tick is not new evidence. A terminal failure remains stopped until
      // a changed binding or reviewed evidence can justify another bounded attempt.
      const rejections = readOwnerRejectionReasons(connection, active.ruleLineageId);
      const revision = JSON.stringify([
        active.artifactId, strictness, binding, decision.reasons,
        [...new Set(labels.map(label => JSON.stringify([label.targetKind, label.targetId, label.label])))].sort(),
        [...new Set(appeals.map(appeal => JSON.stringify([appeal.hostKind, appeal.projectWorkspacePath, appeal.hostSessionId, appeal.appealedAt])))].sort(),
        rejections,
      ]);
      const taskId = `${prefix}${createHash('sha256').update(revision).digest('hex').slice(0, 24)}`;
      const created = await stateManager.withWriteTransaction(async () => {
        const hold = dependencyHold(stateManager, prefix, active.artifactId);
        if (typeof hold === 'string') return hold;
        if (await stateManager.getTask(taskId) !== null) return false;
        const inflight = await stateManager.listTasks({ taskKind: 'policy_refiner', statuses: ['pending', 'leased', 'retry_wait'], limit: 1000 });
        if (inflight.some(task => task.inputRef === active.artifactId)) return false;
        await stateManager.createTask({
          taskId,
          taskKind: 'policy_refiner',
          inputRef: active.artifactId,
          status: 'pending',
          attemptCount: 0,
          maxAttempts: hold === 1 ? 1 : 3,
          diagnosticJson: createPITaskDiagnosticJson({
            dependencyTaskIds: [],
            channel: 'code_tool_hook',
            timeoutMs: 300000,
            inputArtifactRefs: [{ artifactType: 'rule_policy', ref: active.artifactId }],
            outputArtifactRefs: [],
          }),
        });
        return true;
      });
      if (typeof created === 'string') {
        suppressed.push({ ruleLineageId: active.ruleLineageId, reason: created });
        continue;
      }
      if (!created) {
        suppressed.push({ ruleLineageId: active.ruleLineageId, reason: 'refinement_revision_already_attempted' });
        continue;
      }
      enqueued.push(taskId);
    }
    return { scanned: activePolicies.length, enqueued, suppressed };
  } finally { connection.close(); }
}
